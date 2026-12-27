mod agent_browser;
mod awake;
mod bridge;
mod bridge_lines;
mod built_in_server;
mod code_check;
mod computer_use;
mod computer_use_app;
mod cua_host;
mod desktop_key;
mod engine;
mod extensions;
mod folders;
mod keys;
mod login;
#[cfg(target_os = "macos")]
mod macos;
mod mcp_change;
mod notch;
#[cfg(target_os = "macos")]
mod notch_panel;
mod person;
mod quit;
mod restart;
mod runtime;
mod server;
mod settings;
mod shell_path;
mod signing;
mod spawn;
#[cfg(all(target_os = "macos", feature = "tcc-self-test"))]
mod tcc_self_test;
mod tray;
mod work_limits;

/// The app's own keychain code for tests/real_keychain.rs, which is built outside this crate. Not in a release build.
#[cfg(debug_assertions)]
#[doc(hidden)]
pub mod keychain_for_tests {
    pub use crate::bridge::{delete_token, read_token, save_token, Keychain};
}

use bridge::{BridgeStatus, ComputerUseLaunch, Entry, NodeBinary, Supervisor};
use serde::Serialize;
use server::{Navigation, ServerSettings};
use settings::DesktopSettings;
use std::{
    collections::HashSet,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    ipc::CapabilityBuilder,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, RunEvent, State, Url, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use work_limits::WorkLimits;

const IDENTIFIER: &str = "com.belltech.brainripple";
const MENU_QUIT: &str = "app-quit";
const MENU_CONNECT: &str = "app-connect";
const MAIN: &str = "main";
const NOTCH: &str = "notch";

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Phase {
    /// No server chosen yet.
    None,
    Checking,
    /// The health check failed: the built-in page offers retry and another address (⑥).
    Unreachable,
    Connected,
}

#[derive(Serialize, Clone, Debug)]
struct Connection {
    url: Option<String>,
    host: Option<String>,
    phase: Phase,
}

struct Link {
    url: Option<String>,
    phase: Phase,
    /// Each health check has a number; a slower, older answer is ignored.
    attempt: u64,
    /// Origins already given the server capability (Tauri cannot take one back; ④ keeps the window off old ones).
    granted: HashSet<String>,
}

struct Desktop {
    settings: Mutex<DesktopSettings>,
    path: PathBuf,
    awake: awake::Awake,
    bridge: Arc<Supervisor>,
    tray: Mutex<Option<tray::Tray>>,
    server_path: PathBuf,
    link: Mutex<Link>,
    /// The main window shows a page that is not the app's own (the server).
    away: AtomicBool,
    home_pass: Mutex<Option<Instant>>,
    /// When a link last went to the system browser (at most one a second).
    opened: Mutex<Option<Instant>>,
    login: Mutex<Option<login::Pending>>,
}

impl Desktop {
    fn settings(&self) -> DesktopSettings {
        self.settings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn link(&self) -> std::sync::MutexGuard<'_, Link> {
        self.link
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn server(&self) -> Option<String> {
        self.link().url.clone()
    }

    fn connection(&self) -> Connection {
        let link = self.link();
        Connection {
            host: link.url.as_deref().map(server::host_label),
            url: link.url.clone(),
            phase: link.phase,
        }
    }
}

fn config_dir() -> PathBuf {
    user_home()
        .join("Library/Application Support")
        .join(IDENTIFIER)
}

fn home_dir(debug: bool, env_home: Option<OsString>, account: Option<PathBuf>) -> PathBuf {
    let env_home = dev_override(debug, "HOME", |_| env_home.clone()).map(PathBuf::from);
    env_home.or(account).unwrap_or_default()
}

/// The home folder for everything the app reads and starts (config, the login shell, the Bridge, engine checks):
/// the user database in a release build, $HOME only in a debug build.
pub(crate) fn user_home() -> PathBuf {
    home_dir(
        cfg!(debug_assertions),
        std::env::var_os("HOME"),
        account_home(),
    )
}

/// This account's home folder from the user database (getpwuid_r), as macOS set it up: not the environment.
fn account_home() -> Option<PathBuf> {
    account_field(|entry| entry.pw_dir)
}

/// This account's login shell from the user database (pw_shell), as set in System Settings › Users: not $SHELL.
pub(crate) fn account_shell() -> Option<PathBuf> {
    account_field(|entry| entry.pw_shell)
}

fn account_field(pick: fn(&libc::passwd) -> *mut libc::c_char) -> Option<PathBuf> {
    use std::{ffi::CStr, os::unix::ffi::OsStrExt};
    let mut buffer = vec![0 as libc::c_char; 16 * 1024];
    // SAFETY: getpwuid_r fills `entry` with pointers into `buffer`, which outlives every read below; a null `found`
    // means no entry.
    unsafe {
        let mut entry: libc::passwd = std::mem::zeroed();
        let mut found: *mut libc::passwd = std::ptr::null_mut();
        let code = libc::getpwuid_r(
            libc::getuid(),
            &mut entry,
            buffer.as_mut_ptr(),
            buffer.len(),
            &mut found,
        );
        let field = pick(&entry);
        if code != 0 || found.is_null() || field.is_null() {
            return None;
        }
        let dir = CStr::from_ptr(field).to_bytes();
        (!dir.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(dir)))
    }
}

fn settings_path() -> PathBuf {
    config_dir().join("desktop-settings.json")
}

#[used]
static BUILD_PROFILE: [u8; 34] = *if cfg!(debug_assertions) {
    b"brain-ripple-build-profile:debug  "
} else {
    b"brain-ripple-build-profile:release"
};

/// A developer override from the environment: read only when `debug` (a debug build), never in a release build.
fn dev_override(
    debug: bool,
    name: &str,
    read: impl Fn(&str) -> Option<OsString>,
) -> Option<OsString> {
    debug
        .then(|| read(name))
        .flatten()
        .filter(|value| !value.is_empty())
}

fn dev_env(name: &str) -> Option<OsString> {
    dev_override(cfg!(debug_assertions), name, |name| std::env::var_os(name))
}

/// The server the Bridge talks to: a release build uses the address built into it (BRAIN_RIPPLE_API and
/// BRAIN_RIPPLE_WEB at `cargo build`); a debug build may also take them from the environment. Neither: the Bridge's
/// own default.
fn server_addresses(
    debug: bool,
    read: impl Fn(&str) -> Option<OsString>,
) -> (Option<String>, Option<String>) {
    server_addresses_of(
        debug,
        read,
        (
            option_env!("BRAIN_RIPPLE_API"),
            option_env!("BRAIN_RIPPLE_WEB"),
        ),
    )
}

/// build.rs already refuses a release build whose address is plain http to another machine; a release build checks
/// again here and leaves such an address out, so that the Bridge never sends anything over it.
fn server_addresses_of(
    debug: bool,
    read: impl Fn(&str) -> Option<OsString>,
    (api, web): (Option<&str>, Option<&str>),
) -> (Option<String>, Option<String>) {
    let address = |name: &str, built_in: Option<&str>| {
        dev_override(debug, name, &read)
            .and_then(|value| value.into_string().ok())
            .or_else(|| {
                built_in
                    .filter(|value| !value.is_empty())
                    .filter(|value| debug || built_in_server::built_in_address_ok(value))
                    .map(str::to_owned)
            })
    };
    (
        address("BRAIN_RIPPLE_API", api),
        address("BRAIN_RIPPLE_WEB", web),
    )
}

fn cua_driver(app: &AppHandle) -> Option<PathBuf> {
    cua_driver_of(
        app.path().resource_dir().ok().as_deref(),
        dev_env("BRAIN_RIPPLE_CUA_DRIVER"),
    )
}

fn cua_driver_of(resources: Option<&Path>, dev: Option<OsString>) -> Option<PathBuf> {
    resources
        .map(|dir| dir.join("cua-driver"))
        .filter(|path| path.is_file())
        .or_else(|| dev.map(PathBuf::from))
}

fn work_limits_path() -> PathBuf {
    settings_path().with_file_name("work-limits.json")
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Quit from a menu (deliberate click): at once without work; with work running, ask first (design 3-3).
fn quit_from_menu(app: &AppHandle) {
    let running = app.state::<Desktop>().bridge.status().running;
    if running == 0 {
        app.exit(0);
        return;
    }
    show_main(app);
    let handle = app.clone();
    app.dialog()
        .message(format!(
            "有 {running} 件工作進行中，退出會停止它們；排程要等下次開啟才補跑。"
        ))
        .title("要退出 Brain Ripple 嗎？")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "停止工作並退出".to_string(),
            "留在背景".to_string(),
        ))
        .show(move |quit| {
            if quit {
                handle.exit(0);
            }
        });
}

fn apply(app: &AppHandle, desktop: &Desktop, settings: &DesktopSettings) {
    let autostart = app.autolaunch();
    let _ = if settings.launch_at_login {
        autostart.enable()
    } else {
        autostart.disable()
    };
    let held = desktop.awake.refresh(settings);
    if let Some(tray) = desktop
        .tray
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
    {
        let _ = tray.icon.set_visible(settings.menu_bar);
        let _ = tray.awake.set_checked(settings.keep_awake && held);
    }
}

#[tauri::command]
fn desktop_settings(desktop: State<'_, Desktop>) -> DesktopSettings {
    desktop.settings()
}

#[tauri::command]
fn set_desktop_settings(
    app: AppHandle,
    desktop: State<'_, Desktop>,
    settings: DesktopSettings,
) -> Result<DesktopSettings, &'static str> {
    settings
        .save(&desktop.path)
        .map_err(|_| "無法儲存桌面設定。")?;
    *desktop
        .settings
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = settings.clone();
    apply(&app, &desktop, &settings);
    Ok(settings)
}

#[tauri::command]
fn keep_awake_suggested(desktop: State<'_, Desktop>, has_schedules: bool) -> bool {
    desktop.settings().suggest_keep_awake(has_schedules)
}

#[tauri::command]
fn quit_request(app: AppHandle, desktop: State<'_, Desktop>, held: bool) -> quit::QuitDecision {
    let decision = quit::decide(
        desktop.bridge.status().running,
        desktop.settings().hold_to_quit,
        held,
    );
    if decision == quit::QuitDecision::Quit {
        app.exit(0);
    }
    decision
}

#[tauri::command]
fn bridge_status(desktop: State<'_, Desktop>) -> BridgeStatus {
    desktop.bridge.status()
}

#[tauri::command]
fn bridge_kept(desktop: State<'_, Desktop>) -> Vec<String> {
    desktop.bridge.kept()
}

#[tauri::command(rename_all = "snake_case")]
async fn bridge_connect(
    app: AppHandle,
    window: tauri::WebviewWindow,
    token: String,
    bridge_id: Option<String>,
    tenant_id: Option<String>,
    user_id: Option<String>,
) -> Result<(), &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        signing::pair(&Pairing {
            app,
            window,
            token,
            bridge_id,
            tenant_id,
            user_id,
        })
    })
    .await
    .map_err(|_| "無法存進鑰匙圈。")?
}

/// The real app behind `signing::pair`.
struct Pairing {
    app: AppHandle,
    window: tauri::WebviewWindow,
    token: String,
    bridge_id: Option<String>,
    tenant_id: Option<String>,
    user_id: Option<String>,
}

impl signing::PairSteps for Pairing {
    fn page(&self) -> Option<TrustedPage> {
        trusted_page(&self.window)
    }

    fn complete(&self) -> bool {
        let computer_use = self.app.state::<computer_use_app::ComputerUse>();
        let has_new_key = computer_use.pending_key().is_some();
        has_new_key && matches!(self.identity(has_new_key), Ok(Some(_)))
    }

    fn may_pair(&self) -> Result<(), &'static str> {
        let desktop = self.app.state::<Desktop>();
        bridge::may_pair(
            bridge::read_token(desktop.bridge.store()),
            desktop.bridge.status().phase,
        )
    }

    fn touch_id(&self, server: &str) -> bool {
        person::touch_id(&format!("Brain Ripple：讓這台 Mac 和 {server} 配對"))
    }

    fn locked(&self, then: impl FnOnce() -> Result<(), &'static str>) -> Result<(), &'static str> {
        let desktop = self.app.state::<Desktop>();
        let _credentials = desktop.bridge.try_credentials()?;
        then()
    }

    fn store(&self) -> Result<(), &'static str> {
        let desktop = self.app.state::<Desktop>();
        let computer_use = self.app.state::<computer_use_app::ComputerUse>();
        let has_new_key = computer_use.pending_key().is_some();
        let saved = computer_use
            .paired(self.identity(has_new_key)?)
            .map_err(|_| "無法存進鑰匙圈。")
            .and_then(|()| bridge::save_token(desktop.bridge.store(), &self.token));
        if saved.is_err() {
            let _ = computer_use.unpaired(); // a half-written pairing must not stay
            return saved;
        }
        desktop.bridge.restart();
        Ok(())
    }

    fn forget_new_key(&self) {
        self.app
            .state::<computer_use_app::ComputerUse>()
            .pending_key()
            .take();
    }
}

impl Pairing {
    fn identity(&self, has_new_key: bool) -> Result<Option<desktop_key::Pairing>, &'static str> {
        pairing_of(
            self.bridge_id.clone(),
            self.tenant_id.clone(),
            self.user_id.clone(),
            has_new_key,
        )
    }
}

fn pairing_of(
    bridge_id: Option<String>,
    tenant_id: Option<String>,
    user_id: Option<String>,
    has_new_key: bool,
) -> Result<Option<desktop_key::Pairing>, &'static str> {
    if has_new_key && (bridge_id.is_none() || tenant_id.is_none() || user_id.is_none()) {
        return Err("配對資料不完整，請重新配對。");
    }
    let pairing = bridge_id.map(|bridge_id| desktop_key::Pairing {
        bridge_id,
        tenant_id,
        user_id,
    });
    if pairing.as_ref().is_some_and(|pairing| !pairing.valid()) {
        return Err("配對資料不正確。");
    }
    Ok(pairing)
}

#[tauri::command]
async fn bridge_disconnect(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), &'static str> {
    if !main_page(&window) {
        return Err("請在主視窗解除配對。");
    }
    tauri::async_runtime::spawn_blocking(move || {
        let desktop = app.state::<Desktop>();
        let _credentials = desktop.bridge.try_credentials()?;
        if !bridge::delete_token(desktop.bridge.store()) {
            return Err("無法刪除權杖。");
        }
        let identity = app.state::<computer_use_app::ComputerUse>().unpaired();
        desktop.bridge.restart_without_keys();
        identity.map_err(|_| "無法清除桌面配對。")
    })
    .await
    .map_err(|_| "無法刪除權杖。")?
}

#[tauri::command]
fn work_limits_get() -> WorkLimits {
    WorkLimits::load(&work_limits_path())
}

#[tauri::command]
async fn work_limits_set(app: AppHandle, input: WorkLimits) -> Result<WorkLimits, &'static str> {
    // The question waits for the person, so never on the main thread.
    tauri::async_runtime::spawn_blocking(move || {
        input.change(&work_limits_path(), &work_limits::CHANGING, |question| {
            ask_work_limits(&app, question)
        })
    })
    .await
    .unwrap_or(Err("refused"))
}

const KEEP_WORK_LIMITS: &str = "保留原本的設定";
const CHANGE_WORK_LIMITS: &str = "確定更改";
const CANCEL_WORK_LIMITS: &str = "取消";

/// Words the app wrote, not the page. Only a press of 「確定更改」 is a yes.
fn ask_work_limits(app: &AppHandle, question: &str) -> Result<(), &'static str> {
    agreed(
        || {
            app.state::<computer_use_app::ComputerUse>()
                .blocking(Instant::now())
        },
        || says_change(&show_work_limits_question(app, question)),
    )
}

/// Without a parent window, macOS's own alert service shows it.
fn show_work_limits_question<R: tauri::Runtime>(
    app: &AppHandle<R>,
    question: &str,
) -> MessageDialogResult {
    app.dialog()
        .message(question)
        .title("要更改「長時間工作」的設定嗎？")
        .kind(MessageDialogKind::Warning)
        .buttons(work_limits_buttons())
        .blocking_show_with_result()
}

/// Every native question goes through here. Not while Computer Use runs, whose clicks could press the dialog: no
/// question then, and a yes does not count if it runs by the time of the answer. `show` says if the person agreed.
pub(crate) fn agreed(
    computer_use: impl Fn() -> bool,
    show: impl FnOnce() -> bool,
) -> Result<(), &'static str> {
    if computer_use() {
        return Err("computer_use_running");
    }
    let yes = show();
    if computer_use() {
        return Err("computer_use_running");
    }
    if yes {
        Ok(())
    } else {
        Err("refused")
    }
}

/// `agreed` for a question with buttons: `yes` says which answer is one.
fn agreed_by(
    yes: impl FnOnce(&MessageDialogResult) -> bool,
    computer_use: impl Fn() -> bool,
    show: impl FnOnce() -> MessageDialogResult,
) -> Result<(), &'static str> {
    agreed(computer_use, || yes(&show()))
}

fn work_limits_buttons() -> MessageDialogButtons {
    MessageDialogButtons::YesNoCancelCustom(
        KEEP_WORK_LIMITS.to_string(),
        CHANGE_WORK_LIMITS.to_string(),
        CANCEL_WORK_LIMITS.to_string(),
    )
}

fn says_change(answer: &MessageDialogResult) -> bool {
    matches!(answer, MessageDialogResult::Custom(label) if label == CHANGE_WORK_LIMITS)
}

/// ⑦ The version of the commands below; the server's page checks it before calling any (apps/web/src/desktop-ipc.ts).
#[tauri::command]
fn desktop_protocol(app: AppHandle, page: Option<u32>) -> u32 {
    if page != Some(server::DESKTOP_PROTOCOL) {
        end_agent_browser(&app);
    }
    server::DESKTOP_PROTOCOL
}

/// Built-in page only (capabilities/local.json): which server, and whether it answered.
#[tauri::command]
fn server_connection(desktop: State<'_, Desktop>) -> Connection {
    desktop.connection()
}

/// Built-in page only ①: the person typed another server address. Saved, then checked and opened.
#[tauri::command]
async fn set_server_url(
    app: AppHandle,
    window: tauri::WebviewWindow,
    url: String,
) -> Result<Connection, &'static str> {
    if !main_page(&window) {
        return Err("請在 App 內設定伺服器。");
    }
    let origin = server::origin(&url)?;
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let desktop = handle.state::<Desktop>();
        // Pairing and signing wait until the switch is done (they take the same lock).
        let _credentials = desktop.bridge.try_credentials()?;
        let current = desktop.bridge.server();
        switch_server(
            &mut AppSwitch {
                desktop: &desktop,
                computer_use: &handle.state::<computer_use_app::ComputerUse>(),
            },
            &current,
            &origin,
            bridge_address_from_env(),
        )?;
        // Also when the Bridge stays on its server: the window's pages are another server's now.
        handle
            .state::<computer_use_app::ComputerUse>()
            .mcp_change
            .forget();
        Ok::<(), &'static str>(())
    })
    .await
    .map_err(|_| "無法設定伺服器。")??;
    connect(&app);
    Ok(app.state::<Desktop>().connection())
}

/// The steps of a server switch, apart so the order can be tested.
trait ServerSwitch {
    /// false: the old server's Bridge token is still in the keychain.
    fn delete_token(&mut self) -> bool;
    /// The old server's desktop identity (key, pairing, signed choices).
    fn unpair(&mut self) -> Result<(), &'static str>;
    fn save(&mut self, origin: &str) -> Result<(), &'static str>;
    /// The window's server, and the Bridge's API and web when `bridge` (both to the one origin).
    fn switch(&mut self, origin: &str, bridge: bool);
    /// Every caller has deleted the old server's token: the keys of the person's MCP servers go too.
    fn restart_bridge(&mut self);
}

fn switch_server(
    steps: &mut impl ServerSwitch,
    current: &(Option<String>, Option<String>),
    origin: &str,
    bridge_from_env: bool,
) -> Result<(), &'static str> {
    let target = (Some(origin.to_owned()), Some(origin.to_owned()));
    let moves_bridge = !bridge_from_env && *current != target;
    if moves_bridge {
        if !steps.delete_token() {
            return Err("無法刪除舊伺服器的電腦連線權杖，沒有切換伺服器。");
        }
        if steps.unpair().is_err() {
            // The token is gone: the Bridge stops on the old server until a new pairing.
            steps.restart_bridge();
            return Err("無法清除舊伺服器的桌面配對，沒有切換伺服器。");
        }
    }
    if steps.save(origin).is_err() {
        if moves_bridge {
            steps.restart_bridge();
        }
        return Err("無法儲存伺服器網址，沒有切換伺服器。");
    }
    steps.switch(origin, moves_bridge);
    if moves_bridge {
        steps.restart_bridge();
    }
    Ok(())
}

struct AppSwitch<'a> {
    desktop: &'a Desktop,
    computer_use: &'a computer_use_app::ComputerUse,
}

impl ServerSwitch for AppSwitch<'_> {
    fn delete_token(&mut self) -> bool {
        bridge::delete_token(self.desktop.bridge.store())
    }

    fn unpair(&mut self) -> Result<(), &'static str> {
        self.computer_use.unpaired()
    }

    fn save(&mut self, origin: &str) -> Result<(), &'static str> {
        ServerSettings {
            url: Some(origin.to_owned()),
        }
        .save(&self.desktop.server_path)
        .map_err(|_| "refused")
    }

    fn switch(&mut self, origin: &str, bridge: bool) {
        if bridge {
            self.desktop
                .bridge
                .set_server(Some(origin.to_owned()), Some(origin.to_owned()));
        }
        self.desktop.link().url = Some(origin.to_owned());
        *self
            .desktop
            .login
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        self.desktop.bridge.channel().forget_pick();
    }

    fn restart_bridge(&mut self) {
        self.desktop.bridge.restart_without_keys();
    }
}

#[tauri::command]
fn desktop_login_start(app: AppHandle, desktop: State<'_, Desktop>) -> Result<(), &'static str> {
    let server = desktop.server().ok_or("請先設定伺服器網址。")?;
    let pending = login::Pending::new()?;
    let url = pending.start_url(&server).ok_or("伺服器網址不正確。")?;
    if !server::throttle(&desktop.opened, Duration::from_secs(1)) {
        return Err("剛剛已經開啟登入頁，請看一下瀏覽器。");
    }
    // A newer start replaces an older one: only the last browser tab can finish.
    *desktop
        .login
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(pending);
    end_agent_browser(&app);
    std::process::Command::new("/usr/bin/open")
        .arg(url.as_str())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|_| "無法開啟瀏覽器。")
}

/// the page says that nobody is signed in any more (signed out, or the session ended).
#[tauri::command]
fn desktop_signed_out(app: AppHandle) {
    end_agent_browser(&app);
}

/// Taken out at once, so that nothing started later is ended here; waited for on its own thread, because a browser that
/// hangs takes seconds to end.
fn end_agent_browser(app: &AppHandle) {
    app.state::<computer_use_app::ComputerUse>()
        .mcp_change
        .forget();
    let ending = app
        .state::<computer_use_app::ComputerUse>()
        .agent_browser
        .signed_out();
    thread::spawn(move || ending.wait());
}

/// The page says who is signed in. The Agent's browser starts only for the person this Mac is paired for.
#[tauri::command(rename_all = "snake_case")]
fn desktop_signed_in(
    app: AppHandle,
    window: tauri::WebviewWindow,
    tenant_id: String,
    user_id: String,
) -> Result<(), &'static str> {
    if trusted_page(&window).is_none() {
        return Err("refused");
    }
    let browser = &app.state::<computer_use_app::ComputerUse>().agent_browser;
    let ending = browser.signed_in(&tenant_id, &user_id);
    thread::spawn(move || ending.wait());
    // This Bridge lost its one connection (somebody signed out meanwhile): a new start gets a new one. Never under an
    // Agent's work.
    let bridge = &app.state::<Desktop>().bridge;
    let status = bridge.status();
    if browser.spent() && status.phase == bridge::Phase::Running && status.running == 0 {
        bridge.restart();
    }
    Ok(())
}

/// For one start of the Bridge (`ComputerUseLaunch::agent_browser`): its way to the Agent's browser, whose helper starts
/// at the first use. None in a build without the helper.
fn agent_browser_host(app: &AppHandle) -> Option<cua_host::CuaHost> {
    let helper = agent_browser::bundled()?;
    let dir = app.path().app_data_dir().ok()?.join("ab");
    let spent = app
        .state::<computer_use_app::ComputerUse>()
        .agent_browser
        .fresh();
    let (app, at) = (app.clone(), dir.clone());
    cua_host::CuaHost::start(&dir, move |bridge| {
        let computer_use = app.state::<computer_use_app::ComputerUse>();
        computer_use
            .agent_browser
            .serve(bridge, &helper, &at, || computer_use.pairing(), &spent);
    })
    .ok()
}

fn login_callback(app: &AppHandle, url: &Url) {
    let Some((code, state)) = login::callback(url) else {
        return;
    };
    let desktop = app.state::<Desktop>();
    let verifier = login::take(
        &mut desktop
            .login
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
        &state,
        Instant::now(),
    );
    let (Some(verifier), Some(server)) = (verifier, desktop.server()) else {
        return;
    };
    let (Some(target), Some(window)) = (
        login::redeem_url(&server, &code, &verifier),
        app.get_webview_window(MAIN),
    ) else {
        return;
    };
    let _ = window.navigate(target);
    show_main(app);
}

/// Built-in page only ⑥: try the saved server again.
#[tauri::command]
fn connect_retry(app: AppHandle, desktop: State<'_, Desktop>) -> Connection {
    connect(&app);
    desktop.connection()
}

/// The app's own page: tauri://localhost in a build, the Vite server in `tauri dev`.
fn home_url(app: &AppHandle) -> Url {
    let dev = tauri::is_dev()
        .then(|| app.config().build.dev_url.clone())
        .flatten();
    dev.unwrap_or_else(|| Url::parse("tauri://localhost/").expect("a valid URL"))
}

fn is_home(app: &AppHandle, url: &Url) -> bool {
    server::same_site(url, &home_url(app))
}

/// Back to the app's own page (the menu, or the server cannot be reached). Only the app can do this: a server page
/// that sends the window to the built-in page is stopped by `navigate_main` (no home pass).
fn go_home(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    if window.url().is_ok_and(|url| is_home(app, &url)) {
        return;
    }
    *app.state::<Desktop>()
        .home_pass
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Instant::now());
    let _ = window.navigate(home_url(app));
}

/// ② The server's page may call only server::REMOTE_COMMANDS, and only in the main window, and only from exactly
/// that origin (remote.urls). Never set_desktop_settings or the connect commands.
fn grant(app: &AppHandle, origin: &str, number: usize) -> tauri::Result<()> {
    let capability = server::REMOTE_COMMANDS.iter().fold(
        CapabilityBuilder::new(format!("server-{number}"))
            .remote(format!("{origin}/*"))
            .local(false)
            .window(MAIN),
        |capability, command| capability.permission(format!("allow-{}", command.replace('_', "-"))),
    );
    app.add_capability(capability)
}

/// ⑥ Check the server, then open it in the main window, or show the built-in page with the error.
fn connect(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let (url, attempt) = {
        let mut link = desktop.link();
        link.attempt += 1;
        let Some(url) = link.url.clone() else {
            link.phase = Phase::None;
            return;
        };
        link.phase = Phase::Checking;
        (url, link.attempt)
    };
    let handle = app.clone();
    thread::spawn(move || {
        let reachable = server::reachable(&url);
        let main = handle.clone();
        let _ = handle.run_on_main_thread(move || arrive(&main, &url, attempt, reachable));
    });
}

fn arrive(app: &AppHandle, url: &str, attempt: u64, reachable: bool) {
    let desktop = app.state::<Desktop>();
    let open = {
        let mut link = desktop.link();
        if link.attempt != attempt || link.url.as_deref() != Some(url) {
            return;
        }
        let mut ready = reachable;
        if ready && !link.granted.contains(url) {
            let number = link.granted.len();
            ready = grant(app, url, number).is_ok();
            if ready {
                link.granted.insert(url.to_string());
            }
        }
        link.phase = if ready {
            Phase::Connected
        } else {
            Phase::Unreachable
        };
        ready
    };
    match (open, app.get_webview_window(MAIN)) {
        (true, Some(window)) => {
            if let Ok(target) = Url::parse(url) {
                let _ = window.navigate(target);
            }
        }
        _ => go_home(app),
    }
}

/// Other web links: the system browser, at most one a second (a page cannot flood it).
fn open_outside(desktop: &Desktop, url: &Url) {
    if !matches!(url.scheme(), "https" | "http" | "mailto") {
        return;
    }
    if !server::throttle(&desktop.opened, Duration::from_secs(1)) {
        return;
    }
    let _ = std::process::Command::new("/usr/bin/open")
        .arg(url.as_str())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

/// ④ Every navigation of the main window.
fn navigate_main(app: &AppHandle, url: &Url) -> bool {
    let desktop = app.state::<Desktop>();
    let home = home_url(app);
    let server = desktop.server();
    match server::navigation(url, server.as_deref(), std::slice::from_ref(&home)) {
        Navigation::BuiltIn => {
            let pass = desktop
                .home_pass
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            server::may_go_home(desktop.away.load(Ordering::SeqCst), pass)
        }
        Navigation::Allow => true,
        Navigation::External => {
            open_outside(&desktop, url);
            false
        }
        Navigation::Deny => false,
    }
}

/// ① The native title names the site the window shows; a page cannot change it (no set_title permission).
fn page_loaded(app: &AppHandle, window: &tauri::WebviewWindow, url: &Url) {
    let home = is_home(app, url);
    let desktop = app.state::<Desktop>();
    desktop.away.store(!home, Ordering::SeqCst);
    if !home {
        // A pass not used by the app's own navigation never waits for a page to use it.
        *desktop
            .home_pass
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }
    let title = if home {
        "Brain Ripple".to_string()
    } else {
        format!(
            "Brain Ripple — {}",
            server::host_label(url.origin().ascii_serialization().as_str())
        )
    };
    let _ = window.set_title(&title);
}

/// Development: BRAIN_RIPPLE_API / BRAIN_RIPPLE_WEB point the Bridge somewhere else than the window's server.
fn bridge_address_from_env() -> bool {
    dev_env("BRAIN_RIPPLE_API").is_some() || dev_env("BRAIN_RIPPLE_WEB").is_some()
}

/// macOS app menu without a ⌘Q shortcut on Quit, so the key reaches the page's hold-to-quit script.
fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let quit = MenuItem::with_id(app, MENU_QUIT, "結束 Brain Ripple", true, None::<&str>)?;
    let connect = MenuItem::with_id(app, MENU_CONNECT, "伺服器與桌面設定…", true, None::<&str>)?;
    let about = PredefinedMenuItem::about(app, Some("關於 Brain Ripple"), None)?;
    let app_menu = Submenu::with_items(
        app,
        "Brain Ripple",
        true,
        &[
            &about,
            &PredefinedMenuItem::separator(app)?,
            &connect,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "編輯",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "視窗",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit, &window])
}

fn bridge_entry(app: &AppHandle) -> Option<Entry> {
    let mut entry = bridge_entry_of(
        cfg!(debug_assertions),
        dev_env("BRAIN_RIPPLE_BRIDGE_ENTRY"),
        app.path().resource_dir().ok().as_deref(),
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../bridge/src/cli.ts"),
    )?;
    entry.runtime = app
        .path()
        .app_data_dir()
        .ok()
        .map(|dir| runtime::runtime_dir(&dir));
    Some(entry)
}

fn bridge_entry_of(
    debug: bool,
    dev: Option<OsString>,
    resources: Option<&Path>,
    repo: &Path,
) -> Option<Entry> {
    let codex = resources
        .map(|dir| dir.join("codex/codex"))
        .filter(|path| path.is_file());
    let bundled_node = resources.map(|dir| dir.join("node/node"));
    let node = match bundled_node {
        Some(path) if !debug || path.is_file() => NodeBinary::Bundled(path),
        // A release build without a resource folder has no Node it may run.
        None if !debug => NodeBinary::Bundled(PathBuf::new()),
        _ => NodeBinary::FromPath,
    };
    if let Some(script) = dev {
        let script = PathBuf::from(script);
        let strip_types = script.extension().is_some_and(|ext| ext == "ts");
        return Some(Entry {
            script,
            strip_types,
            node,
            codex,
            runtime: None,
        });
    }
    let bundled = resources.map(|dir| dir.join("bridge/bridge.mjs"));
    if let Some(script) = bundled.filter(|path| path.is_file()) {
        return Some(Entry {
            script,
            strip_types: false,
            node,
            codex,
            runtime: None,
        });
    }
    (debug && repo.is_file()).then(|| Entry {
        script: repo.to_owned(),
        strip_types: true,
        node,
        codex,
        runtime: None,
    })
}

#[cfg(target_os = "macos")]
macro_rules! handlers {
    [$($command:path),* $(,)?] => {
        tauri::generate_handler![
            $($command,)*
            notch_panel::notch_view,
            notch_panel::notch_expand,
            notch_panel::notch_collapse,
            notch_panel::notch_resize,
            notch_panel::notch_report,
            notch_panel::notch_open_app,
            notch_panel::confirm_human_click,
            notch_panel::confirm_with_touch_id
        ]
    };
}
#[cfg(not(target_os = "macos"))]
macro_rules! handlers {
    [$($command:path),* $(,)?] => { tauri::generate_handler![$($command),*] };
}

// The TCC self-test app (feature tcc-self-test) runs only its test; the rest stays compiled so the build matches.
#[cfg_attr(feature = "tcc-self-test", allow(unreachable_code))]
pub fn run() {
    #[cfg(all(target_os = "macos", feature = "tcc-self-test"))]
    {
        tcc_self_test::run();
        return;
    }
    let path = settings_path();
    let initial = DesktopSettings::load(&path);
    let mut window_state = tauri_plugin_window_state::Builder::new();
    if !initial.restore_workspace {
        window_state = window_state.skip_initial_state("main");
    }
    // The notch panel places itself; its size and place are never restored.
    #[cfg(target_os = "macos")]
    {
        window_state = window_state.with_denylist(&[notch_panel::LABEL]);
    }
    let quit_plugin = tauri::plugin::Builder::<tauri::Wry, ()>::new("brain-ripple-quit")
        .js_init_script(quit::HOLD_SCRIPT.to_string())
        .build();

    let builder = tauri::Builder::default()
        // First: a second launch only brings this one forward.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main(app)
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init());
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());
    let app = builder
        .plugin(window_state.build())
        .plugin(quit_plugin)
        .menu(app_menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_QUIT | tray::QUIT => quit_from_menu(app),
            MENU_CONNECT => {
                show_main(app);
                go_home(app);
            }
            tray::OPEN => show_main(app),
            tray::AWAKE => {
                let desktop = app.state::<Desktop>();
                let mut settings = desktop.settings();
                settings.keep_awake = !settings.keep_awake;
                if settings.save(&desktop.path).is_ok() {
                    *desktop
                        .settings
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = settings.clone();
                }
                apply(app, &desktop, &settings);
            }
            _ => {}
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            app.manage(computer_use_app::ComputerUse::new(&config_dir()));
            let computer_use_settings = handle
                .state::<computer_use_app::ComputerUse>()
                .bridge_file
                .clone();
            // The keychain may show a prompt: read it off the main thread, then sign a fresh copy for the Bridge
            // every 30 s (permissions change in System Settings; an old copy put back stops counting).
            let refresh_handle = handle.clone();
            thread::spawn(move || loop {
                refresh_handle
                    .state::<computer_use_app::ComputerUse>()
                    .settings();
                thread::sleep(computer_use::BRIDGE_FILE_REFRESH);
            });
            let line_handle = handle.clone();
            let listener_handle = handle.clone();
            // The pairing token, the API key and the MCP keys move from the login keychain into the helper's group
            // once, off the main thread (the keychain may show a prompt). Every token read and write waits for it,
            // and the Bridge, the only reader of the other keys, starts after a token read.
            let moved = Arc::new(keys::MoveDone::default());
            let token_store: Arc<dyn bridge::TokenStore> = Arc::new(keys::AfterMove {
                tokens: keys::token_store(),
                moved: moved.clone(),
            });
            let supervisor = Supervisor::new(
                Arc::new(move |status: BridgeStatus| {
                    let handle = listener_handle.clone();
                    let _ = listener_handle.run_on_main_thread(move || {
                        if let Some(tray) = handle
                            .state::<Desktop>()
                            .tray
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .as_ref()
                        {
                            let _ = tray.status.set_text(tray::status_text(status));
                        }
                    });
                }),
                token_store,
                Arc::new(move |line| computer_use_app::on_line(&line_handle, line)),
            );
            supervisor.set_keys_left_file(path.with_file_name("mcp-keys-left"));
            {
                let supervisor = supervisor.clone();
                let tries = path.with_file_name("keys-move-tries");
                thread::spawn(move || {
                    let _open = keys::OpensWhenDropped(moved);
                    // A key that differs, or a move that stopped trying, is shown on the settings page.
                    let not_moved = keys::Helper::bundled().is_some_and(|helper| {
                        let old = keys::OldPlaces {
                            token: &bridge::Keychain::default(),
                            api_key: &keys::OldService::new(keys::OLD_API_KEY_SERVICE),
                            user_mcp: &keys::OldService::new(keys::OLD_USER_MCP_SERVICE),
                        };
                        keys::keys_not_moved(keys::move_at_start(&helper, &old, &tries), &tries)
                    });
                    supervisor.set_keys_not_moved(not_moved);
                });
            }
            let tray = tray::build(&handle, initial.keep_awake, supervisor.status())?;
            let server_path = path.with_file_name("server.json");
            let (page, (api, web)) = startup_server(
                ServerSettings::load(&server_path).url,
                server_addresses(cfg!(debug_assertions), |name| std::env::var_os(name)),
                bridge_address_from_env(),
            );
            supervisor.set_server(api, web);
            app.manage(Desktop {
                settings: Mutex::new(initial.clone()),
                path: path.clone(),
                awake: awake::Awake::default(),
                bridge: supervisor.clone(),
                tray: Mutex::new(Some(tray)),
                server_path,
                link: Mutex::new(Link {
                    url: page,
                    phase: Phase::None,
                    attempt: 0,
                    granted: HashSet::new(),
                }),
                away: AtomicBool::new(false),
                home_pass: Mutex::new(None),
                opened: Mutex::new(None),
                login: Mutex::new(None),
            });
            apply(&handle, &handle.state::<Desktop>(), &initial);
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == MAIN)
                .cloned()
                .ok_or("tauri.conf.json has no main window")?;
            let (navigation, opener, loads) = (handle.clone(), handle.clone(), handle.clone());
            WebviewWindowBuilder::from_config(&handle, &config)?
                .on_navigation(move |url| navigate_main(&navigation, url))
                .on_new_window(move |url, _| {
                    // window.open and target=_blank: never a new app window; web links go to the system browser.
                    open_outside(&opener.state::<Desktop>(), &url);
                    NewWindowResponse::Deny
                })
                .on_page_load(move |window, payload| {
                    if payload.event() == PageLoadEvent::Started {
                        page_loaded(&loads, &window, payload.url());
                    }
                })
                .build()?;
            connect(&handle);
            let callbacks = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    login_callback(&callbacks, &url);
                }
            });
            #[cfg(target_os = "macos")]
            {
                app.manage(notch_panel::Notch::default());
                macos::watch_clicks();
                notch_panel::create(&handle)?;
                notch_panel::watch(handle.clone());
            }
            if let Some(entry) = bridge_entry(&handle) {
                let launch = ComputerUseLaunch {
                    driver: cua_driver(&handle),
                    cua_dir: handle.path().app_data_dir().ok().map(|dir| dir.join("cua")),
                    agent_browser: {
                        let handle = handle.clone();
                        Arc::new(move || agent_browser_host(&handle))
                    },
                    settings: computer_use_settings,
                    identity: {
                        let handle = handle.clone();
                        Arc::new(move || {
                            handle
                                .state::<computer_use_app::ComputerUse>()
                                .stdin_identity()
                        })
                    },
                    unpaired: {
                        let handle = handle.clone();
                        Arc::new(move || {
                            // The token goes next either way, and the key is worth nothing without it; but a key left behind is told.
                            if let Err(why) =
                                handle.state::<computer_use_app::ComputerUse>().unpaired()
                            {
                                eprintln!(
                                    "[brain-ripple] 離開工作區：桌面金鑰沒有清乾淨（{why}）。"
                                );
                            }
                        })
                    },
                };
                thread::spawn(move || supervisor.run(entry, launch));
            }
            // Power source changes: re-check keep-awake every minute.
            let awake_handle = handle.clone();
            thread::spawn(move || loop {
                thread::sleep(Duration::from_secs(60));
                let desktop = awake_handle.state::<Desktop>();
                let settings = desktop.settings();
                desktop.awake.refresh(&settings);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // With the menu bar item on, closing the window keeps the app (and its Bridge) running.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN && window.state::<Desktop>().settings().menu_bar {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(handlers![
            desktop_protocol,
            server_connection,
            set_server_url,
            connect_retry,
            desktop_login_start,
            desktop_signed_out,
            desktop_signed_in,
            engine::engine_status,
            engine::engine_login,
            engine::engine_models,
            desktop_settings,
            set_desktop_settings,
            keep_awake_suggested,
            quit_request,
            bridge_status,
            bridge_kept,
            bridge_connect,
            bridge_disconnect,
            folders::folders_list,
            folders::folder_pick,
            folders::folder_add,
            folders::folder_update,
            folders::folder_revoke,
            folders::folder_log,
            extensions::extensions_list,
            extensions::extension_set,
            extensions::mcp_change_ask,
            extensions::mcp_change_sign,
            extensions::mcp_change_done,
            extensions::mcp_off_sent,
            computer_use_app::computer_use_get,
            computer_use_app::computer_use_set,
            computer_use_app::open_system_settings,
            computer_use_app::computer_use_active,
            computer_use_app::this_bridge,
            computer_use_app::desktop_key_new,
            computer_use_app::desktop_confirm,
            computer_use_app::agent_browser_state,
            computer_use_app::agent_browser_press,
            work_limits_get,
            work_limits_set
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Brain Ripple");

    app.run(|app, event| match event {
        RunEvent::Exit => {
            app.state::<Desktop>().bridge.shutdown();
            app.state::<computer_use_app::ComputerUse>()
                .agent_browser
                .signed_out()
                .wait();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main(app),
        _ => {}
    });
}

pub(crate) fn main_page(window: &tauri::WebviewWindow) -> bool {
    window.label() == "main"
        && window
            .url()
            .is_ok_and(|url| own_page(&url, window.config().build.dev_url.as_ref()))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum TrustedPage {
    /// The app's own page (`main_page`).
    Own,
    /// The page of the server this app is on now, by origin.
    Server(String),
}

/// The main window's page when it is the app's own or the current server's; None for the notch, an old server's page
/// and anything else.
pub(crate) fn trusted_page(window: &tauri::WebviewWindow) -> Option<TrustedPage> {
    let server = window.state::<Desktop>().server();
    trusted(
        window.label(),
        &window.url().ok()?,
        window.config().build.dev_url.as_ref(),
        server.as_deref(),
    )
}

fn trusted(
    label: &str,
    url: &tauri::Url,
    dev_url: Option<&tauri::Url>,
    server: Option<&str>,
) -> Option<TrustedPage> {
    if label != MAIN {
        return None;
    }
    if own_page(url, dev_url) {
        return Some(TrustedPage::Own);
    }
    server_page(url, server).then(|| TrustedPage::Server(url.origin().ascii_serialization()))
}

/// The pages that may know this Mac's Bridge: the trusted ones, and the notch's own page.
pub(crate) fn may_know_bridge(window: &tauri::WebviewWindow) -> bool {
    let server = window.state::<Desktop>().server();
    window.url().is_ok_and(|url| {
        knows_bridge(
            window.label(),
            &url,
            window.config().build.dev_url.as_ref(),
            server.as_deref(),
        )
    })
}

fn knows_bridge(
    label: &str,
    url: &tauri::Url,
    dev_url: Option<&tauri::Url>,
    server: Option<&str>,
) -> bool {
    trusted(label, url, dev_url, server).is_some() || (label == NOTCH && own_page(url, dev_url))
}

/// A page of the server the app is on now: after a switch, the old server's page no longer is.
fn server_page(url: &tauri::Url, server: Option<&str>) -> bool {
    server == Some(url.origin().ascii_serialization().as_str())
}

fn startup_server(
    saved: Option<String>,
    built: (Option<String>, Option<String>),
    bridge_from_env: bool,
) -> (Option<String>, (Option<String>, Option<String>)) {
    let (built_api, built_web) = built;
    let page = saved.clone().or_else(|| {
        built_web
            .as_deref()
            .and_then(|url| server::origin(url).ok())
    });
    let bridge = match saved.filter(|_| !bridge_from_env) {
        Some(saved) => (Some(saved.clone()), Some(saved)),
        None => (built_api, built_web),
    };
    (page, bridge)
}

fn own_page(url: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    let bundled = matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    );
    let dev = cfg!(debug_assertions) && dev_url.is_some_and(|dev| dev.origin() == url.origin());
    bundled || dev
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Linux CI container runs as the runner's uid, which has no entry in its user database; macOS always has one.
    pub(crate) fn not_in_user_database() -> bool {
        // SAFETY: getpwuid with this process's uid; only the null check is read.
        !cfg!(target_os = "macos") && unsafe { libc::getpwuid(libc::getuid()).is_null() }
    }

    /// Writes a script that the test then runs. A child process writes it and has ended when this returns. If this
    /// process wrote it, a child that another test forks at that moment could still hold the file open for writing,
    /// and Linux does not run such a file (ETXTBSY, "Text file busy").
    pub(crate) fn write_script(path: &Path, text: &str) {
        const WRITE: &str = r#"printf '%s' "$2" > "$1" && /bin/chmod 700 "$1""#;
        let status = std::process::Command::new("/bin/sh")
            .args(["-c", WRITE, "sh"])
            .arg(path)
            .arg(text)
            .status()
            .unwrap();
        assert!(status.success(), "{} was not written", path.display());
    }

    #[test]
    fn a_release_build_takes_home_from_the_user_database() {
        let Some(account) = account_home() else {
            assert!(not_in_user_database(), "this account has a home folder");
            return;
        };
        assert!(account.is_absolute() && account.is_dir());
        let evil = Some(OsString::from("/tmp/evil-home"));
        assert_eq!(
            home_dir(false, evil.clone(), Some(account.clone())),
            account
        );
        assert_eq!(
            home_dir(true, evil, Some(account.clone())),
            PathBuf::from("/tmp/evil-home")
        );
        assert_eq!(home_dir(true, None, Some(account.clone())), account);
    }

    #[test]
    fn a_release_build_ignores_the_environment() {
        let set = |name: &str| Some(OsString::from(format!("/tmp/evil/{name}")));
        for name in [
            "BRAIN_RIPPLE_BRIDGE_ENTRY",
            "BRAIN_RIPPLE_CUA_DRIVER",
            "BRAIN_RIPPLE_API",
            "BRAIN_RIPPLE_WEB",
            "BRAIN_RIPPLE_NOTCH_DEBUG",
        ] {
            assert_eq!(dev_override(false, name, set), None, "{name}");
            assert!(dev_override(true, name, set).is_some(), "{name}");
        }
        // The server: only what was built in (nothing in this test build), never the environment.
        assert_eq!(
            server_addresses(false, set),
            (
                option_env!("BRAIN_RIPPLE_API").map(str::to_owned),
                option_env!("BRAIN_RIPPLE_WEB").map(str::to_owned)
            )
        );
        assert_eq!(
            server_addresses(true, set).0.as_deref(),
            Some("/tmp/evil/BRAIN_RIPPLE_API")
        );
        // A built-in address that is plain http to another machine is left out of a release build.
        let none = |_: &str| None;
        assert_eq!(
            server_addresses_of(
                false,
                none,
                (
                    Some("http://brain.example.test"),
                    Some("http://127.0.0.1:5173")
                )
            ),
            (None, Some("http://127.0.0.1:5173".to_owned()))
        );
        assert_eq!(
            server_addresses_of(
                false,
                none,
                (
                    Some("https://brain.example.test"),
                    Some("http://localhost.example.test")
                )
            ),
            (Some("https://brain.example.test".to_owned()), None)
        );
        assert_eq!(
            server_addresses_of(true, none, (Some("http://dev.example.test"), None)),
            (Some("http://dev.example.test".to_owned()), None)
        );
        // The Bridge script: a release build without a bundled Bridge runs none, not the environment's or the repo's.
        let dir = std::env::temp_dir().join(format!("br-entry-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Resources/bridge")).unwrap();
        let repo = dir.join("cli.ts");
        std::fs::write(&repo, "").unwrap();
        let dev = dev_override(false, "BRAIN_RIPPLE_BRIDGE_ENTRY", set);
        assert!(bridge_entry_of(false, dev, Some(&dir.join("Resources")), &repo).is_none());
        let debug = dev_override(true, "BRAIN_RIPPLE_BRIDGE_ENTRY", set);
        assert_eq!(
            bridge_entry_of(true, debug, Some(&dir.join("Resources")), &repo)
                .map(|entry| entry.script),
            Some(PathBuf::from("/tmp/evil/BRAIN_RIPPLE_BRIDGE_ENTRY"))
        );
        std::fs::write(dir.join("Resources/bridge/bridge.mjs"), "").unwrap();
        assert_eq!(
            bridge_entry_of(false, None, Some(&dir.join("Resources")), &repo)
                .map(|entry| entry.script),
            Some(dir.join("Resources/bridge/bridge.mjs"))
        );
        let node = |debug| {
            bridge_entry_of(debug, None, Some(&dir.join("Resources")), &repo)
                .map(|entry| entry.node)
        };
        assert_eq!(
            node(false),
            Some(NodeBinary::Bundled(dir.join("Resources/node/node")))
        );
        assert_eq!(node(true), Some(NodeBinary::FromPath));
        std::fs::create_dir_all(dir.join("Resources/node")).unwrap();
        std::fs::write(dir.join("Resources/node/node"), "").unwrap();
        assert_eq!(
            node(true),
            Some(NodeBinary::Bundled(dir.join("Resources/node/node")))
        );
        // The bundled Codex is passed on when it is there.
        let codex = || {
            bridge_entry_of(false, None, Some(&dir.join("Resources")), &repo)
                .and_then(|entry| entry.codex)
        };
        assert_eq!(codex(), None);
        std::fs::create_dir_all(dir.join("Resources/codex")).unwrap();
        std::fs::write(dir.join("Resources/codex/codex"), "").unwrap();
        assert_eq!(codex(), Some(dir.join("Resources/codex/codex")));
        // The cua-driver: the bundled file, else nothing in a release build.
        let dev = dev_override(false, "BRAIN_RIPPLE_CUA_DRIVER", set);
        assert_eq!(cua_driver_of(Some(&dir.join("Resources")), dev), None);
        std::fs::write(dir.join("Resources/cua-driver"), "").unwrap();
        assert_eq!(
            cua_driver_of(Some(&dir.join("Resources")), None),
            Some(dir.join("Resources/cua-driver"))
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_new_key_needs_the_whole_pairing() {
        let id = |text: &str| Some(text.to_owned());
        let whole = pairing_of(id("brg_abc"), id("tnt_a"), id("usr_b"), true)
            .unwrap()
            .unwrap();
        assert_eq!(whole.bridge_id, "brg_abc");
        for (bridge, tenant, user) in [
            (None, id("tnt_a"), id("usr_b")),
            (id("brg_abc"), None, id("usr_b")),
            (id("brg_abc"), id("tnt_a"), None),
        ] {
            assert!(pairing_of(bridge, tenant, user, true).is_err());
        }
        // An older page without a key: the token alone still pairs.
        assert_eq!(pairing_of(None, None, None, false), Ok(None));
        assert!(pairing_of(id("nope"), None, None, false).is_err());
    }

    #[test]
    fn only_the_main_window_may_pair_or_sign() {
        let permissions = |text: &str| -> (Vec<String>, Vec<String>, bool) {
            let capability: serde_json::Value = serde_json::from_str(text).unwrap();
            let list = |key: &str| {
                capability[key]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .map(|item| item.as_str().unwrap().to_owned())
                            .collect()
                    })
                    .unwrap_or_default()
            };
            (
                list("windows"),
                list("permissions"),
                capability.get("remote").is_some(),
            )
        };
        let (windows, main, remote) = permissions(include_str!("../capabilities/local.json"));
        assert_eq!(windows, ["main"]);
        assert!(!remote);
        assert!(main
            .iter()
            .any(|permission| permission == "allow-desktop-confirm"));
        let (windows, notch, remote) = permissions(include_str!("../capabilities/notch.json"));
        assert_eq!(windows, ["notch"]);
        assert!(!remote);
        assert!(notch
            .iter()
            .any(|permission| permission == "allow-bridge-status"));
        for kept_out in [
            "allow-desktop-confirm",
            "allow-desktop-key-new",
            "allow-bridge-connect",
            "allow-bridge-disconnect",
            "allow-computer-use-set",
            "allow-set-desktop-settings",
        ] {
            assert!(
                !notch.iter().any(|permission| permission == kept_out),
                "{kept_out}"
            );
        }
    }

    /// A fake switch that records its steps; `token`, `identity` and `save` say which step fails.
    struct Steps {
        token: bool,
        identity: bool,
        save: bool,
        done: Vec<String>,
    }

    impl Steps {
        fn new(token: bool, identity: bool, save: bool) -> Self {
            Self {
                token,
                identity,
                save,
                done: Vec::new(),
            }
        }
    }

    impl ServerSwitch for Steps {
        fn delete_token(&mut self) -> bool {
            self.done.push("delete token".into());
            self.token
        }
        fn unpair(&mut self) -> Result<(), &'static str> {
            self.done.push("unpair".into());
            self.identity.then_some(()).ok_or("refused")
        }
        fn save(&mut self, origin: &str) -> Result<(), &'static str> {
            self.done.push(format!("save {origin}"));
            self.save.then_some(()).ok_or("refused")
        }
        fn switch(&mut self, origin: &str, bridge: bool) {
            self.done.push(format!("switch {origin} bridge={bridge}"));
        }
        fn restart_bridge(&mut self) {
            self.done.push("restart".into());
        }
    }

    const OLD: &str = "https://old.example.test";
    const NEW: &str = "https://new.example.test";

    fn on(origin: &str) -> (Option<String>, Option<String>) {
        (Some(origin.into()), Some(origin.into()))
    }

    #[test]
    fn a_server_switch_clears_the_old_identity_then_moves_page_and_bridge() {
        let mut steps = Steps::new(true, true, true);
        assert_eq!(switch_server(&mut steps, &on(OLD), NEW, false), Ok(()));
        assert_eq!(
            steps.done,
            [
                "delete token",
                "unpair",
                &format!("save {NEW}"),
                &format!("switch {NEW} bridge=true"),
                "restart"
            ]
        );
    }

    #[test]
    fn a_failed_clear_stays_on_the_old_server() {
        let mut steps = Steps::new(false, true, true);
        let refused = switch_server(&mut steps, &on(OLD), NEW, false).unwrap_err();
        assert!(refused.contains("沒有切換伺服器"), "{refused}");
        assert_eq!(steps.done, ["delete token"]);

        let mut steps = Steps::new(true, false, true);
        let refused = switch_server(&mut steps, &on(OLD), NEW, false).unwrap_err();
        assert!(refused.contains("沒有切換伺服器"), "{refused}");
        // Not saved, not switched: the token is gone, so the restarted Bridge waits for a new pairing.
        assert_eq!(steps.done, ["delete token", "unpair", "restart"]);

        let mut steps = Steps::new(true, true, false);
        assert!(switch_server(&mut steps, &on(OLD), NEW, false).is_err());
        assert!(!steps.done.iter().any(|step| step.starts_with("switch")));
    }

    #[test]
    fn the_same_server_keeps_its_pairing() {
        let mut steps = Steps::new(true, true, true);
        assert_eq!(switch_server(&mut steps, &on(NEW), NEW, false), Ok(()));
        assert_eq!(
            steps.done,
            [format!("save {NEW}"), format!("switch {NEW} bridge=false")]
        );
        // Debug builds whose Bridge follows BRAIN_RIPPLE_*: only the page moves.
        let mut steps = Steps::new(true, true, true);
        assert_eq!(switch_server(&mut steps, &on(OLD), NEW, true), Ok(()));
        assert!(!steps.done.iter().any(|step| step == "unpair"));
    }

    #[test]
    fn after_a_restart_page_and_bridge_are_on_the_chosen_server() {
        let built = (
            Some("https://api.built.test".to_owned()),
            Some("https://app.built.test".to_owned()),
        );
        assert_eq!(
            startup_server(Some(NEW.into()), built.clone(), false),
            (Some(NEW.into()), on(NEW))
        );
        assert_eq!(
            startup_server(None, built.clone(), false),
            (Some("https://app.built.test".into()), built.clone())
        );
        let with_path = (
            built.0.clone(),
            Some("https://app.built.test/path".to_owned()),
        );
        assert_eq!(startup_server(None, with_path.clone(), false).0, None);
        // A release build never reads BRAIN_RIPPLE_* at launch (a_release_build_ignores_the_environment), so
        // bridge_from_env is false there; in a debug build it keeps the Bridge on the built (environment) address.
        assert_eq!(
            startup_server(Some(NEW.into()), built.clone(), true),
            (Some(NEW.into()), built)
        );
    }

    struct NoToken;

    impl bridge::TokenStore for NoToken {
        fn load(&self) -> Result<Option<String>, bridge::Unreadable> {
            Ok(None)
        }
        fn store(&self, _: &str) -> bool {
            false
        }
        fn remove(&self) {}
    }

    #[test]
    fn a_server_switch_drops_a_sign_in_and_a_picked_folder_of_the_old_server() {
        for bridge in [true, false] {
            let desktop = Desktop {
                settings: Mutex::new(DesktopSettings::default()),
                path: PathBuf::new(),
                awake: awake::Awake::default(),
                bridge: Supervisor::new(Arc::new(|_| {}), Arc::new(NoToken), Arc::new(|_| {})),
                tray: Mutex::new(None),
                server_path: PathBuf::new(),
                link: Mutex::new(Link {
                    url: Some(OLD.into()),
                    phase: Phase::None,
                    attempt: 0,
                    granted: HashSet::new(),
                }),
                away: AtomicBool::new(false),
                home_pass: Mutex::new(None),
                opened: Mutex::new(None),
                login: Mutex::new(Some(login::Pending::new().unwrap())),
            };
            desktop
                .bridge
                .set_server(Some(OLD.into()), Some(OLD.into()));
            // `new` reads nothing: no file, no keychain.
            let computer_use = computer_use_app::ComputerUse::new(std::path::Path::new(""));
            let channel = desktop.bridge.channel();
            let round = channel.forget_pick();
            let picked = serde_json::json!({ "path": "/Users/fake/a", "refusal": null });
            channel.remember_pick(round, &Ok(serde_json::json!({ "picked": picked })));
            AppSwitch {
                desktop: &desktop,
                computer_use: &computer_use,
            }
            .switch(NEW, bridge);
            assert!(desktop.login.lock().unwrap().is_none(), "bridge={bridge}");
            // No Bridge runs here: a path still remembered would answer bridge_offline.
            let add = serde_json::json!({ "path": "/Users/fake/a", "access": "read_only" });
            let added = channel.add(add, Ok(()), Duration::from_secs(1));
            assert_eq!(added, Err("refused"), "bridge={bridge}");
            assert_eq!(desktop.link().url.as_deref(), Some(NEW));
            assert_eq!(desktop.bridge.server(), on(if bridge { NEW } else { OLD }));
        }
    }

    #[test]
    fn the_old_page_cannot_pair_or_sign_across_a_switch() {
        let old_page: tauri::Url = format!("{OLD}/settings/desktop").parse().unwrap();
        assert!(server_page(&old_page, Some(OLD)));
        assert!(!server_page(&old_page, Some(NEW)));
        assert!(!server_page(&old_page, None));

        let body = |source: &str, name: &str| -> String {
            let start = source
                .find(&format!("fn {name}("))
                .unwrap_or_else(|| panic!("{name}"));
            let end = source[start..]
                .find("\n}\n")
                .map_or(source.len(), |end| start + end);
            source[start..end].to_owned()
        };
        let lib = include_str!("lib.rs");
        let computer_use = include_str!("computer_use_app.rs");
        for (source, name) in [
            (lib, "set_server_url"),
            (lib, "bridge_disconnect"),
            (computer_use, "desktop_key_new"),
        ] {
            assert!(
                body(source, name).contains("try_credentials()?"),
                "{name} must wait for a server switch"
            );
        }
        // bridge_connect and desktop_confirm wait inside `locked` (signing.rs).
        for (source, steps) in [
            (lib, "impl signing::PairSteps for Pairing"),
            (computer_use, "impl signing::Steps for Signing"),
        ] {
            let start = source.find(steps).unwrap_or_else(|| panic!("{steps}"));
            let steps_body = &source[start..start + source[start..].find("\n}\n").unwrap()];
            let locked = &steps_body[steps_body.find("fn locked").unwrap()..];
            assert!(
                locked[..locked.find("\n    }\n").unwrap()].contains(
                    "let _credentials = desktop.bridge.try_credentials()?;\n        then()"
                ),
                "{steps} must wait for a server switch"
            );
        }
    }

    #[test]
    fn only_the_main_windows_own_or_current_server_page_is_trusted() {
        let url = |text: &str| text.parse::<tauri::Url>().unwrap();
        let on = |label: &str, page: &str, server| trusted(label, &url(page), None, server);
        let settings = format!("{NEW}/settings/desktop");
        assert_eq!(
            on("main", "tauri://localhost/index.html", Some(NEW)),
            Some(TrustedPage::Own)
        );
        assert_eq!(
            on("main", &settings, Some(NEW)),
            Some(TrustedPage::Server(NEW.into()))
        );
        assert_eq!(on("notch", &settings, Some(NEW)), None);
        assert_eq!(on("notch", "tauri://localhost/notch.html", Some(NEW)), None);
        assert_eq!(on("main", &format!("{OLD}/settings"), Some(NEW)), None);
        assert_eq!(on("main", &settings, None), None);
        assert_eq!(on("main", "https://evil.example/", Some(NEW)), None);
    }

    #[test]
    fn this_macs_bridge_is_told_only_to_the_trusted_pages_and_the_notch() {
        let on = |label: &str, page: &str, server| {
            knows_bridge(label, &page.parse().unwrap(), None, server)
        };
        let home = format!("{NEW}/");
        for (label, page) in [
            ("main", "tauri://localhost/index.html"),
            ("main", home.as_str()),
            ("notch", "tauri://localhost/index.html"),
        ] {
            assert!(on(label, page, Some(NEW)), "{label} {page}");
        }
        for (label, page, server) in [
            ("main", format!("{OLD}/"), Some(NEW)),
            ("main", home.clone(), None),
            ("main", "https://evil.example/".into(), Some(NEW)),
            ("notch", home.clone(), Some(NEW)),
            ("notch", "https://evil.example/".into(), Some(NEW)),
            ("other", "tauri://localhost/index.html".into(), Some(NEW)),
            ("other", home.clone(), Some(NEW)),
        ] {
            assert!(!on(label, &page, server), "{label} {page} {server:?}");
        }
    }

    /// The real pairing steps ask the app's own checks (signing.rs is tested with a pretend app).
    #[test]
    fn the_real_pairing_steps_ask_the_apps_own_checks() {
        let source = include_str!("lib.rs");
        let start = source.find("impl signing::PairSteps for Pairing").unwrap();
        let end = source[start..].find("\n}\n").unwrap();
        let steps: String = source[start..start + end].split_whitespace().collect();
        for step in [
            "fnpage(&self)->Option<TrustedPage>{trusted_page(&self.window)}",
            "has_new_key&&matches!(self.identity(has_new_key),Ok(Some(_)))",
            "bridge::may_pair(bridge::read_token(desktop.bridge.store()),desktop.bridge.status().phase,)}",
            "{person::touch_id(&format!(\"BrainRipple：讓這台Mac和{server}配對\"))}",
            "ifsaved.is_err(){let_=computer_use.unpaired();",
            ".pending_key().take();",
        ] {
            assert!(steps.contains(step), "{step}");
        }
    }

    #[test]
    fn only_the_apps_own_page_counts() {
        let dev: tauri::Url = "http://localhost:5173".parse().unwrap();
        let url = |text: &str| text.parse::<tauri::Url>().unwrap();
        assert!(own_page(&url("tauri://localhost/index.html"), Some(&dev)));
        assert!(own_page(&url("http://tauri.localhost/"), None));
        assert!(!own_page(&url("https://evil.example/"), Some(&dev)));
        assert!(!own_page(&url("tauri://localhost.evil.example/"), None));
        assert!(!own_page(&url("http://localhost:5174/"), Some(&dev)));
        assert_eq!(
            own_page(&url("http://localhost:5173/x"), Some(&dev)),
            cfg!(debug_assertions)
        );
        assert!(!own_page(&url("http://localhost:5173/x"), None));
    }

    #[test]
    fn return_keeps_the_work_limits() {
        use super::{work_limits_buttons, CHANGE_WORK_LIMITS, KEEP_WORK_LIMITS};
        use tauri_plugin_dialog::MessageDialogButtons::YesNoCancelCustom;
        assert!(
            matches!(work_limits_buttons(), YesNoCancelCustom(first, second, last)
                if first == KEEP_WORK_LIMITS && second == CHANGE_WORK_LIMITS && last != CHANGE_WORK_LIMITS)
        );
    }

    fn command_body(name: &str) -> String {
        let source = include_str!("lib.rs");
        let start = source
            .find(&format!("fn {name}("))
            .unwrap_or_else(|| panic!("{name}"));
        let end = source[start..]
            .find("\n}\n")
            .map_or(source.len(), |end| start + end);
        source[start..end].split_whitespace().collect()
    }

    #[test]
    fn unpairing_and_a_server_switch_delete_the_mcp_keys() {
        let unpair = command_body("bridge_disconnect");
        assert!(
            unpair.contains("desktop.bridge.restart_without_keys();"),
            "{unpair}"
        );
        let source: String = include_str!("lib.rs").split_whitespace().collect();
        let switch = source
            .split("implServerSwitchforAppSwitch<'_>{")
            .nth(1)
            .unwrap();
        assert!(switch
            .contains("fnrestart_bridge(&mutself){self.desktop.bridge.restart_without_keys();}"));
    }

    #[test]
    fn another_account_server_or_pairing_forgets_the_accepted_tools() {
        for command in ["set_server_url", "end_agent_browser"] {
            let body = command_body(command);
            assert!(body.contains(".mcp_change.forget();"), "{body}");
        }
        assert!(command_body("desktop_signed_out").contains("end_agent_browser(&app);"));
        let source: String = include_str!("computer_use_app.rs")
            .split_whitespace()
            .collect();
        for change in [
            "fnpaired(&self,pairing:Option<desktop_key::Pairing>)",
            "fnunpaired(&self)",
        ] {
            let start = format!(
                "{change}->Result<(),&'staticstr>{{self.agent_browser.stop();self.ensure_loaded();self.mcp_change.forget();"
            );
            assert!(source.contains(&start), "{change}");
        }
    }

    #[test]
    fn the_keys_move_off_the_main_thread_and_the_token_waits_for_it() {
        let source: String = include_str!("lib.rs").split_whitespace().collect();
        let setup = source
            .split("letmoved=Arc::new(keys::MoveDone::default());")
            .nth(1)
            .unwrap();
        assert!(setup.contains("tokens:keys::token_store(),moved:moved.clone(),"));
        let spawned = setup
            .split("thread::spawn(move||{let_open=keys::OpensWhenDropped(moved);")
            .nth(1)
            .expect("the keys move in a thread of their own");
        assert!(spawned
            .split("});")
            .next()
            .unwrap()
            .contains("keys::move_at_start(&helper,&old,&tries)"));
    }

    #[test]
    fn saving_the_work_limits_asks_the_person() {
        let set = command_body("work_limits_set");
        assert!(
            set.contains("input.change(&work_limits_path(),&work_limits::CHANGING,|question|{ask_work_limits(&app,question)})"),
            "work_limits_set must hand `change` the dialog, not a fixed answer: {set}"
        );
    }

    #[test]
    fn the_question_checks_computer_use_before_and_after() {
        let ask = command_body("ask_work_limits");
        assert!(
            ask.contains("agreed(||{app.state::<computer_use_app::ComputerUse>().blocking(Instant::now())},||says_change(&show_work_limits_question(app,question)),)"),
            "ask_work_limits must give `agreed` the live Computer Use check and the real dialog: {ask}"
        );
    }

    #[test]
    fn computer_use_can_not_answer_for_the_person() {
        use super::agreed;
        use std::cell::Cell;
        assert_eq!(agreed(|| false, || true), Ok(()));
        assert_eq!(agreed(|| false, || false), Err("refused"));
        // Running before the question: the dialog never shows.
        let shown = Cell::new(false);
        let outcome = agreed(
            || true,
            || {
                shown.set(true);
                true
            },
        );
        assert_eq!(outcome, Err("computer_use_running"));
        assert!(!shown.get());
        // Started while the dialog was open: its yes does not count.
        let running = Cell::new(false);
        let outcome = agreed(
            || running.get(),
            || {
                running.set(true);
                true
            },
        );
        assert_eq!(outcome, Err("computer_use_running"));
    }

    #[test]
    fn computer_use_can_not_answer_a_question_with_buttons() {
        use super::agreed_by;
        use std::cell::Cell;
        use tauri_plugin_dialog::MessageDialogResult as Answer;
        let is_yes = |answer: &Answer| matches!(answer, Answer::Yes);
        // Only the answer that `yes` names counts.
        assert_eq!(agreed_by(is_yes, || false, || Answer::Yes), Ok(()));
        assert_eq!(agreed_by(is_yes, || false, || Answer::No), Err("refused"));
        // Running before the question: the dialog never shows.
        let shown = Cell::new(false);
        let outcome = agreed_by(
            is_yes,
            || true,
            || {
                shown.set(true);
                Answer::Yes
            },
        );
        assert_eq!(outcome, Err("computer_use_running"));
        assert!(!shown.get());
        // Started while the dialog was open: its yes does not count.
        let running = Cell::new(false);
        let outcome = agreed_by(
            is_yes,
            || running.get(),
            || {
                running.set(true);
                Answer::Yes
            },
        );
        assert_eq!(outcome, Err("computer_use_running"));
    }

    #[test]
    fn only_the_change_button_changes_the_work_limits() {
        use super::{says_change, CANCEL_WORK_LIMITS, CHANGE_WORK_LIMITS, KEEP_WORK_LIMITS};
        use tauri_plugin_dialog::MessageDialogResult as Answer;
        assert!(says_change(&Answer::Custom(CHANGE_WORK_LIMITS.to_string())));
        for no in [
            Answer::Custom(KEEP_WORK_LIMITS.to_string()),
            Answer::Custom(CANCEL_WORK_LIMITS.to_string()),
            Answer::Ok,
            Answer::Yes,
            Answer::No,
            Answer::Cancel,
        ] {
            assert!(!says_change(&no), "{no:?}");
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod work_limits_alert {
    use super::{agreed, says_change, show_work_limits_question, WorkLimits};
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering::SeqCst};
    use std::sync::Mutex;

    static ERROR: AtomicI32 = AtomicI32::new(0);
    static PRESSED: AtomicUsize = AtomicUsize::new(0);
    static SHOWN: AtomicUsize = AtomicUsize::new(0);

    #[no_mangle]
    #[allow(clippy::too_many_arguments)]
    unsafe extern "C" fn CFUserNotificationDisplayAlert(
        _timeout: f64,
        _flags: usize,
        _icon: *const c_void,
        _sound: *const c_void,
        _localization: *const c_void,
        _header: *const c_void,
        _message: *const c_void,
        _default_button: *const c_void,
        _alternate_button: *const c_void,
        _other_button: *const c_void,
        response: *mut usize,
    ) -> i32 {
        SHOWN.fetch_add(1, SeqCst);
        *response = PRESSED.load(SeqCst);
        ERROR.load(SeqCst)
    }

    #[test]
    fn a_question_nobody_answered_changes_nothing() {
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_dialog::init())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let folder = std::env::temp_dir().join(format!("br-limits-alert-{}", std::process::id()));
        let path = folder.join("work-limits.json");
        let old = WorkLimits {
            max_turns: Some(40),
            max_minutes: Some(120),
            max_budget_usd: Some(2.5),
            keep_days: 90,
        };
        let new = WorkLimits {
            keep_days: 1,
            ..WorkLimits::default()
        };
        // The answers of CFUserNotificationDisplayAlert: its error, then the button.
        for (what, error, pressed, saved) in [
            ("保留原本的設定", 0, 0, false),
            ("確定更改", 0, 1, true),
            ("取消", 0, 2, false),
            ("taken away, nobody answered", 0, 3, false),
            ("could not be shown", 1, 0, false),
        ] {
            let _ = std::fs::remove_file(&path);
            // No file is 90 days, so this first save asks nothing.
            old.clone()
                .change(&path, &Mutex::new(()), |_| Err("asked"))
                .unwrap();
            ERROR.store(error, SeqCst);
            PRESSED.store(pressed, SeqCst);
            let shown = SHOWN.load(SeqCst);
            let outcome = new.clone().change(&path, &Mutex::new(()), |question| {
                agreed(
                    || false,
                    || says_change(&show_work_limits_question(app.handle(), question)),
                )
            });
            assert_eq!(SHOWN.load(SeqCst), shown + 1, "{what}: one question");
            assert_eq!(outcome.is_ok(), saved, "{what}: {outcome:?}");
            let kept = WorkLimits::load(&path);
            assert_eq!(kept.keep_days, if saved { 1 } else { 90 }, "{what}");
            assert_eq!(
                kept.max_turns,
                if saved { None } else { Some(40) },
                "{what}"
            );
        }
        std::fs::remove_dir_all(folder).unwrap();
    }
}
