#[cfg(target_os = "macos")]
use crate::macos;
use crate::{
    agent_browser::{self, AgentBrowser},
    computer_use::{self, Active, BridgeLine, Prefs, Settings, Tracker, Update},
    desktop_key,
    mcp_change::Consents,
    notch::{Action, DomClick},
    person::{self, Needs},
    signing,
    vault::{self, Vault},
};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

const PREFS_SERVICE: &str = "brain-ripple.computer-use-prefs";

pub struct ComputerUse {
    tracker: Mutex<Tracker>,
    prefs: Mutex<Prefs>,
    /// This app's desktop key and pairing, read from the keychain once (`ensure_loaded`).
    seed: Mutex<Option<desktop_key::Seed>>,
    pairing: Mutex<Option<desktop_key::Pairing>>,
    loaded: OnceLock<()>,
    /// What the built-in Bridge reads (`--computer-use-settings`): signed, see computer_use::bridge_file.
    pub bridge_file: PathBuf,
    /// Files of earlier builds, never trusted: removed on start.
    legacy: Vec<PathBuf>,
    /// Made by desktop_key_new, stored by bridge_connect.
    pending_key: Mutex<Option<desktop_key::Seed>>,
    writing: Mutex<u128>,
    /// The Bridge said its key is not the one the service registered (DESKTOP_KEY_MISMATCH): Computer Use reads as off
    /// and the pages show 「需要重新配對」 until the next pairing.
    repair_needed: AtomicBool,
    /// the Agent's browser belongs to the pairing, so a change of that ends it first.
    pub agent_browser: AgentBrowser,
    /// So does the vault's window.
    pub vault: Arc<Vault>,
    /// The tools of an MCP server the person accepted last, until the server has agreed. For this pairing only.
    pub mcp_change: Consents,
}

fn guard<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ComputerUse {
    /// Starts with everything off; `ensure_loaded` reads the keychain (it may show a prompt, so never on the main
    /// thread at start-up).
    pub fn new(dir: &Path) -> Self {
        Self {
            tracker: Mutex::new(Tracker::default()),
            prefs: Mutex::new(Prefs::default()),
            seed: Mutex::new(None),
            pairing: Mutex::new(None),
            loaded: OnceLock::new(),
            bridge_file: dir.join("computer-use.json"),
            legacy: vec![dir.join("computer-use-prefs.json"), dir.join("bridge.json")],
            pending_key: Mutex::new(None),
            writing: Mutex::new(0),
            repair_needed: AtomicBool::new(false),
            agent_browser: AgentBrowser::default(),
            vault: Arc::new(Vault::new(dir.join("vault-wipes.json"))),
            mcp_change: Consents::default(),
        }
    }

    pub fn ensure_loaded(&self) {
        self.loaded.get_or_init(|| {
            for file in &self.legacy {
                let _ = std::fs::remove_file(file);
            }
            let seed = desktop_key::Seed::load();
            *guard(&self.prefs) = load_prefs(
                seed.as_ref(),
                desktop_key::keychain_read(PREFS_SERVICE).as_deref(),
            );
            *guard(&self.pairing) = desktop_key::Pairing::load(seed.as_ref());
            *guard(&self.seed) = seed;
        });
    }

    pub fn pending_key(&self) -> std::sync::MutexGuard<'_, Option<desktop_key::Seed>> {
        guard(&self.pending_key)
    }

    /// A new pairing: its key (if desktop_key_new made one) goes to the keychain and the pairing is remembered.
    /// Without a new key the old one is dropped: the service binds a key to one pairing.
    pub fn paired(&self, pairing: Option<desktop_key::Pairing>) -> Result<(), &'static str> {
        self.agent_browser.stop();
        self.ensure_loaded();
        self.mcp_change.forget();
        let seed = self.pending_key().take();
        match &seed {
            Some(seed) => seed.save()?,
            None => desktop_key::delete()?,
        }
        desktop_key::Pairing::save(pairing.as_ref(), seed.as_ref())?;
        // The choices were signed with the old key (or not at all): sign them again with the new one.
        save_prefs(seed.as_ref(), &guard(&self.prefs))?;
        *guard(&self.seed) = seed;
        self.now_paired(pairing);
        self.repair_needed.store(false, Ordering::SeqCst);
        self.settings();
        Ok(())
    }

    /// The Agent's browser was the old pairing's: the callers end it first, and here one that started in between. The
    /// vault's window goes with the pairing too.
    fn now_paired(&self, pairing: Option<desktop_key::Pairing>) {
        *guard(&self.pairing) = pairing;
        self.vault.close().wait();
        self.agent_browser.stop();
    }

    /// Disconnected: no key, no pairing. Err when the keychain kept the old identity or its signed choices.
    pub fn unpaired(&self) -> Result<(), &'static str> {
        self.agent_browser.stop();
        self.ensure_loaded();
        self.mcp_change.forget();
        self.pending_key().take();
        *guard(&self.seed) = None;
        self.now_paired(None);
        self.repair_needed.store(false, Ordering::SeqCst);
        self.settings();
        let identity = desktop_key::delete();
        // Signed with the key just deleted: nothing could check them after a restart.
        let preferences = save_prefs(None, &guard(&self.prefs));
        identity.and(preferences)
    }

    pub fn repair_needed(&self) -> bool {
        self.repair_needed.load(Ordering::SeqCst)
    }

    pub fn pairing(&self) -> Option<desktop_key::Pairing> {
        self.ensure_loaded();
        guard(&self.pairing).clone()
    }

    /// The pairing the Agent's browser may run for: none while a vault is still to be wiped, because that deletes the
    /// browser's folder too.
    pub fn browser_pairing(&self) -> Option<desktop_key::Pairing> {
        self.pairing().filter(|_| self.vault.clear())
    }

    /// The server said that the person of this identity line (`stdin_identity`) is no member any more. False: their
    /// vault could not be put on the list.
    pub fn left(&self, identity: &str) -> bool {
        vault::Owner::of_identity(identity).is_none_or(|owner| self.vault.add(&owner))
    }

    /// Wipes the vaults on the list. Not finished stays on it, for the next try.
    pub fn finish_wipes(&self) -> bool {
        let helper = agent_browser::bundled();
        self.vault
            .finish(helper.as_deref(), || self.agent_browser.stop())
    }

    /// `told` signs the settings for the Bridge again: off while the window is open.
    fn open_vault(
        &self,
        quiet: Arc<dyn vault::Quiet>,
        told: impl Fn() + Send + 'static,
    ) -> Result<(), &'static str> {
        self.stdin_identity().ok_or(signing::NOT_PAIRED)?;
        let owner = self.pairing().as_ref().and_then(vault::Owner::of);
        let owner = owner.ok_or(signing::NOT_PAIRED)?;
        let still = || {
            let pairing = self.pairing();
            pairing.as_ref().and_then(vault::Owner::of).as_ref() == Some(&owner)
                && self.agent_browser.belongs_to(pairing.as_ref())
        };
        if !still() {
            return Err("not_signed_in");
        }
        let Some(helper) = agent_browser::bundled() else {
            self.vault.no_helper();
            return Ok(());
        };
        self.vault.open(&helper, owner.clone(), still, quiet, told)
    }

    /// The key and pairing that may sign for the workspace and person in `fields`. None: not paired, a pairing from
    /// before desktop keys, or one for another workspace or person.
    pub fn signer(&self, fields: &desktop_key::Fields) -> Option<signing::Signer> {
        let pairing = self.pairing().filter(|pairing| pairing.matches(fields))?;
        let public_key = guard(&self.seed).as_ref()?.public_key();
        Some(signing::Signer {
            bridge_id: pairing.bridge_id,
            public_key,
        })
    }

    /// Signs with this app's key; None when there is none.
    pub fn sign(&self, message: &str) -> Option<String> {
        self.ensure_loaded();
        guard(&self.seed).as_ref().map(|seed| seed.sign(message))
    }

    /// stdin line 2 for the Bridge (contract bridgeStdinIdentity), or None.
    pub fn stdin_identity(&self) -> Option<String> {
        self.ensure_loaded();
        let public_key = guard(&self.seed).as_ref()?.public_key();
        self.pairing()?.stdin_identity(&public_key)
    }

    pub fn blocking(&self, now: Instant) -> bool {
        guard(&self.tracker).blocking(now)
    }

    fn view(&self, now: Instant) -> Active {
        guard(&self.tracker).view(now)
    }

    /// The current settings (permissions read now). Also signs a fresh copy for the Bridge; without a key and a
    /// pairing there is no copy (the Bridge then counts Computer Use as off).
    pub fn settings(&self) -> Settings {
        self.ensure_loaded();
        let (screen_recording, accessibility) = native_permissions();
        let mut last = guard(&self.writing);
        let settings = computer_use::forced_off(
            computer_use::for_build(
                guard(&self.prefs).settings(screen_recording, accessibility),
                computer_use_available(),
            ),
            self.repair_needed(),
        );
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_millis());
        let issued_at_ms = computer_use::next_issued_at(now_ms, *last);
        // The page shows the person's own choices; the Agent has nothing while the vault's window is open.
        let for_bridge = computer_use::forced_off(settings.clone(), self.vault.pause.held());
        let file = {
            let seed = guard(&self.seed);
            let pairing = guard(&self.pairing);
            seed.as_ref().zip(pairing.as_ref()).map(|(seed, pairing)| {
                computer_use::bridge_file(
                    &for_bridge,
                    &pairing.bridge_id,
                    issued_at_ms,
                    |message| seed.sign(message),
                )
            })
        };
        match file {
            Some(bytes) => {
                if computer_use::write_atomic(&self.bridge_file, &bytes).is_ok() {
                    *last = issued_at_ms;
                }
            }
            None => {
                let _ = std::fs::remove_file(&self.bridge_file);
            }
        }
        settings
    }

    fn set_prefs(&self, update: Update) -> Result<Settings, &'static str> {
        computer_use::check_build(&update, computer_use_available())?;
        self.ensure_loaded();
        let permissions = native_permissions();
        {
            let mut prefs = guard(&self.prefs);
            let mut next = prefs.clone();
            // The bundle id was checked (letters, digits, dots, dashes) before it reaches mdfind's query.
            next.apply(update, permissions, app_name)?;
            save_prefs(guard(&self.seed).as_ref(), &next)?;
            *prefs = next;
        }
        Ok(self.settings())
    }
}

fn load_prefs(seed: Option<&desktop_key::Seed>, stored: Option<&[u8]>) -> Prefs {
    let content = seed
        .zip(stored)
        .and_then(|(seed, stored)| seed.unseal(PREFS_SERVICE, stored));
    Prefs::from_bytes(content.as_deref().map(str::as_bytes))
}

/// Signed with the key. Without one (not paired) they stay in memory only: nothing could check them after a restart,
/// and Computer Use needs a key anyway. Pairing signs them then.
fn save_prefs(seed: Option<&desktop_key::Seed>, prefs: &Prefs) -> Result<(), &'static str> {
    match seed {
        Some(seed) => {
            let content = String::from_utf8(prefs.to_bytes()).map_err(|_| "refused")?;
            desktop_key::keychain_write(PREFS_SERVICE, &seed.seal(PREFS_SERVICE, &content))
        }
        None => desktop_key::keychain_delete(PREFS_SERVICE),
    }
}

/// A line from the Bridge (None: its output ended). Tells the page, and again when the hold runs out.
pub fn on_line(app: &AppHandle, line: Option<BridgeLine>) {
    let state = app.state::<ComputerUse>();
    let line = match line {
        Some(BridgeLine::KeyMismatch) => {
            // Off at once: the Bridge's file is signed again with the switch off, and the pages are told.
            if !state.repair_needed.swap(true, Ordering::SeqCst) {
                state.settings();
                let _ = app.emit(
                    computer_use::REPAIR_EVENT,
                    serde_json::json!({ "repair_needed": true }),
                );
            }
            return;
        }
        Some(BridgeLine::Step(active)) => Some(active),
        None => None,
    };
    let now = Instant::now();
    let reported = line.as_ref().is_some_and(|line| line.active);
    {
        let mut tracker = guard(&state.tracker);
        match line {
            Some(line) => tracker.report(line, now),
            None => tracker.bridge_gone(now),
        }
    }
    let view = state.view(now);
    let _ = app.emit(computer_use::ACTIVE_EVENT, &view);
    if view.active && !reported {
        let handle = app.clone();
        thread::spawn(move || {
            thread::sleep(computer_use::HOLD + Duration::from_millis(50));
            let view = handle.state::<ComputerUse>().view(Instant::now());
            if !view.active {
                let _ = handle.emit(computer_use::ACTIVE_EVENT, &view);
            }
        });
    }
}

/// The app's name for a bundle id, from Spotlight's index of installed apps.
fn app_name(bundle_id: &str) -> Option<String> {
    let output = Command::new("/usr/bin/mdfind")
        .arg(format!("kMDItemCFBundleIdentifier == '{bundle_id}'"))
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find(|path| path.ends_with(".app"))
        .and_then(|path| Path::new(path).file_stem())
        .map(|name| name.to_string_lossy().chars().take(255).collect())
}

/// Async: the first call may wait for the keychain.
#[tauri::command]
pub async fn computer_use_get(app: AppHandle) -> Settings {
    tauri::async_runtime::spawn_blocking(move || app.state::<ComputerUse>().settings())
        .await
        .unwrap_or_else(|_| Prefs::default().settings(false, false))
}

fn computer_use_available() -> bool {
    cfg!(target_os = "macos") && computer_use::supported_in_this_build(cfg!(debug_assertions))
}

fn native_permissions() -> (bool, bool) {
    #[cfg(target_os = "macos")]
    {
        macos::computer_use_permissions()
    }
    #[cfg(not(target_os = "macos"))]
    {
        (false, false)
    }
}

/// Touch ID's sentence for a widening change: fixed here, nothing from the page or an Agent.
const WIDEN_REASON: &str = "Brain Ripple：放寬「讓 AI 操作電腦」的權限";

fn needs(update: &Update, check: impl FnOnce(&DomClick) -> Result<(), &'static str>) -> Needs {
    if !update.widens() {
        return Needs::Nothing;
    }
    person::needs(update.click.as_ref(), check)
}

#[tauri::command]
pub async fn computer_use_set(
    app: AppHandle,
    window: WebviewWindow,
    input: Update,
) -> Result<Settings, &'static str> {
    let needed = needs(&input, |click| {
        person::human_click(&app, &window, Action::Approve, click)
    });
    person::settle(needed, WIDEN_REASON).await?;
    tauri::async_runtime::spawn_blocking(move || app.state::<ComputerUse>().set_prefs(input))
        .await
        .map_err(|_| "refused")?
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Pane {
    ScreenRecording,
    Accessibility,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PaneInput {
    pane: Pane,
}

#[derive(Serialize)]
pub struct Done {
    ok: bool,
}

/// Opens the Privacy & Security pane for one permission. Screen Recording first puts the app in its list.
#[tauri::command]
pub fn open_system_settings(input: PaneInput) -> Result<Done, &'static str> {
    computer_use::may_open_settings(computer_use_available())?;
    let anchor = match input.pane {
        Pane::ScreenRecording => {
            #[cfg(target_os = "macos")]
            macos::request_screen_recording();
            "Privacy_ScreenCapture"
        }
        Pane::Accessibility => "Privacy_Accessibility",
    };
    Command::new("/usr/bin/open")
        .arg(format!(
            "x-apple.systempreferences:com.apple.preference.security?{anchor}"
        ))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()
        .filter(|status| status.success())
        .map(|_| Done { ok: true })
        .ok_or("refused")
}

#[tauri::command]
pub fn computer_use_active(state: State<'_, ComputerUse>) -> Active {
    state.view(Instant::now())
}

/// At pairing: a new key pair, kept in memory until `bridge_connect` stores it with the token. Contract
/// `desktop_key_new` → `{ desktop_key }` (sent with bridgePair.desktop_key).
#[tauri::command]
pub fn desktop_key_new(
    window: WebviewWindow,
    state: State<'_, ComputerUse>,
    desktop: State<'_, crate::Desktop>,
) -> Result<DesktopKey, &'static str> {
    let _credentials = desktop.bridge.try_credentials()?;
    if crate::trusted_page(&window).is_none() {
        return Err("refused");
    }
    let seed = desktop_key::Seed::generate().ok_or("refused")?;
    let desktop_key = seed.public_key();
    *state.pending_key() = Some(seed);
    Ok(DesktopKey { desktop_key })
}

#[derive(Serialize)]
pub struct DesktopKey {
    desktop_key: String,
}

#[derive(Serialize)]
pub struct ThisBridge {
    bridge_id: Option<String>,
    /// The Bridge reported DESKTOP_KEY_MISMATCH: show 「需要重新配對」.
    repair_needed: bool,
}

/// The built-in Bridge's id (null: not paired), so a page shows a computer_use card's approve only on its Mac.
#[tauri::command]
pub fn this_bridge(state: State<'_, ComputerUse>) -> ThisBridge {
    ThisBridge {
        bridge_id: state.pairing().map(|pairing| pairing.bridge_id),
        repair_needed: state.repair_needed(),
    }
}

/// Contract `desktopConfirm`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfirmInput {
    fields: desktop_key::Fields,
    click: DomClick,
}

/// The real app behind `signing::confirm` and `signing::browser_button`.
struct Signing {
    app: AppHandle,
    window: WebviewWindow,
    click: DomClick,
    /// None for a button that signs nothing.
    fields: Option<desktop_key::Fields>,
}

impl signing::Steps for Signing {
    fn page(&self) -> Option<crate::TrustedPage> {
        crate::trusted_page(&self.window)
    }

    fn signer(&self) -> Option<signing::Signer> {
        self.app
            .state::<ComputerUse>()
            .signer(self.fields.as_ref()?)
    }

    fn computer_use_running(&self) -> bool {
        self.app.state::<ComputerUse>().blocking(Instant::now())
    }

    fn drop_click(&self) {
        #[cfg(target_os = "macos")]
        let _ = macos::take_click();
    }

    fn press(&self, action: Action) -> Result<(), &'static str> {
        person::human_click(&self.app, &self.window, action, &self.click)
    }

    async fn touch_id(&self, reason: &'static str) -> bool {
        tauri::async_runtime::spawn_blocking(move || person::touch_id(reason))
            .await
            .unwrap_or(false)
    }

    fn locked<T>(&self, then: impl FnOnce() -> Result<T, &'static str>) -> Result<T, &'static str> {
        let desktop = self.app.state::<crate::Desktop>();
        let _credentials = desktop.bridge.try_credentials()?;
        then()
    }

    fn sign(&self, signer: &signing::Signer) -> Option<String> {
        self.app
            .state::<ComputerUse>()
            .sign(&self.fields.as_ref()?.message(&signer.bridge_id))
    }

    fn take_over(&self) -> Result<(), &'static str> {
        self.app.state::<ComputerUse>().agent_browser.take_over()
    }

    fn hand_back(&self) -> Result<(), &'static str> {
        self.app.state::<ComputerUse>().agent_browser.hand_back()
    }

    fn open_vault(&self) -> Result<(), &'static str> {
        let app = self.app.clone();
        let bridge = self.app.state::<crate::Desktop>().bridge.clone();
        self.app.state::<ComputerUse>().open_vault(bridge, move || {
            app.state::<ComputerUse>().settings();
        })
    }
}

/// Signs an answer on this Mac: the click is checked like confirm_human_click (refused while Computer Use runs),
/// then `desktopProofMessage` is signed with this app's private key for its own Bridge. The key stays in Rust.
/// Who may ask, when Touch ID is asked and what is checked again after it: signing.rs.
#[tauri::command]
pub async fn desktop_confirm(
    app: AppHandle,
    window: WebviewWindow,
    input: ConfirmInput,
) -> Result<signing::Proof, &'static str> {
    let ConfirmInput { fields, click } = input;
    let steps = Signing {
        app,
        window,
        click,
        fields: Some(fields.clone()),
    };
    signing::confirm(&steps, &fields).await
}

#[derive(Serialize)]
pub struct BrowserState {
    state: agent_browser::State,
}

/// Who uses the Agent's browser now (contract `agentBrowserState`).
#[tauri::command]
pub fn agent_browser_state(state: State<'_, ComputerUse>) -> BrowserState {
    BrowserState {
        state: state.agent_browser.state(),
    }
}

/// Contract `agentBrowserPress`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserPressInput {
    op: signing::BrowserButton,
    click: DomClick,
}

/// 「接手」 and 「交還」 of the Agent's browser, each only for a person's own press (signing.rs).
#[tauri::command]
pub async fn agent_browser_press(
    app: AppHandle,
    window: WebviewWindow,
    input: BrowserPressInput,
) -> Result<BrowserState, &'static str> {
    // 接手 is checked as a stop, and a stop may count a key press without Touch ID when the page says it saw one.
    // The app does not take the page's word here: a key press on these buttons always asks Touch ID.
    let steps = Signing {
        app: app.clone(),
        window,
        click: DomClick {
            keyboard: false,
            ..input.click
        },
        fields: None,
    };
    signing::browser_button(&steps, input.op).await?;
    Ok(agent_browser_state(app.state()))
}

/// Contract `vaultOpen`: whose vault it is comes from the pairing, never from the page.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultOpenInput {
    click: DomClick,
}

#[derive(Serialize)]
pub struct VaultOpened {
    vault: vault::Said,
}

/// Opens the vault's own window, only for a person's own press on the app's own page (signing.rs).
#[tauri::command]
pub async fn vault_open(
    app: AppHandle,
    window: WebviewWindow,
    input: VaultOpenInput,
) -> Result<VaultOpened, &'static str> {
    let steps = Signing {
        app: app.clone(),
        window,
        click: input.click,
        fields: None,
    };
    signing::open_vault(&steps).await?;
    tauri::async_runtime::spawn_blocking(move || app.state::<ComputerUse>().vault.first_word())
        .await
        .map(|vault| VaultOpened { vault })
        .map_err(|_| "refused")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer_use::{AppChange, AppDecision, Browser, Update};
    use crate::notch::Refusal;

    #[test]
    fn only_this_pairings_key_signs_for_its_person() {
        let fields = |tenant: &str, user: &str| desktop_key::Fields {
            kind: desktop_key::Kind::Approval,
            id: "apr_1".into(),
            answer: "approve".into(),
            scope: desktop_key::Scope::Once,
            tenant_id: tenant.into(),
            user_id: user.into(),
            issued_at: "2026-12-16T08:00:00.000Z".into(),
            fingerprint: None,
        };
        let mine = fields("tnt_a", "usr_a");
        let state = ComputerUse::new(Path::new("/nonexistent"));
        let _ = state.loaded.set(()); // the real keychain is never read here
        assert!(state.signer(&mine).is_none(), "not paired");
        *guard(&state.pairing) = Some(desktop_key::Pairing {
            bridge_id: "brg_a".into(),
            tenant_id: Some("tnt_a".into()),
            user_id: Some("usr_a".into()),
        });
        assert!(state.signer(&mine).is_none(), "paired before desktop keys");
        let seed = desktop_key::Seed::for_test(7);
        let public_key = seed.public_key();
        *guard(&state.seed) = Some(seed);
        assert_eq!(
            state.signer(&mine),
            Some(signing::Signer {
                bridge_id: "brg_a".into(),
                public_key
            })
        );
        assert!(
            state.signer(&fields("tnt_b", "usr_a")).is_none(),
            "another workspace"
        );
        assert!(
            state.signer(&fields("tnt_a", "usr_b")).is_none(),
            "another person"
        );
    }

    /// Whose vault: the pairing's, and only while that person is signed in. A vault that is still to be wiped keeps the
    /// Agent's browser away too, because both go together.
    #[test]
    fn the_vault_and_the_browser_wait_for_a_wipe() {
        let dir = PathBuf::from("/tmp").join(format!(
            "br-state-{}",
            crate::cua_host::random_hex(6).unwrap()
        ));
        let state = ComputerUse::new(&dir);
        let _ = state.loaded.set(()); // the real keychain is never read here
        struct Nobody;
        impl vault::Quiet for Nobody {
            fn ask(&self) -> Result<(), &'static str> {
                panic!("no window can open here")
            }
            fn over(&self) {}
        }
        let nobody: Arc<dyn vault::Quiet> = Arc::new(Nobody);
        assert_eq!(state.open_vault(nobody.clone(), || {}), Err("not_paired"));
        *guard(&state.pairing) = Some(desktop_key::Pairing {
            bridge_id: "brg_a".into(),
            tenant_id: Some("tnt_a".into()),
            user_id: Some("usr_a".into()),
        });
        *guard(&state.seed) = Some(desktop_key::Seed::for_test(7));
        assert_eq!(
            state.open_vault(nobody.clone(), || {}),
            Err("not_signed_in"),
            "nobody"
        );
        state.agent_browser.signed_in("tnt_a", "usr_b").wait();
        assert_eq!(
            state.open_vault(nobody.clone(), || {}),
            Err("not_signed_in"),
            "another"
        );
        state.agent_browser.signed_in("tnt_a", "usr_a").wait();
        // This test program has no helper beside it, as an unsigned build may not.
        assert_eq!(state.open_vault(nobody.clone(), || {}), Ok(()));
        assert_eq!(state.vault.first_word(), vault::Said::Unsigned);

        assert!(state.browser_pairing().is_some());
        assert!(state.left("{}"), "no person, so no vault");
        assert!(state.browser_pairing().is_some());
        assert!(state.left(&state.stdin_identity().unwrap()));
        assert!(state.browser_pairing().is_none());
        assert!(!state.finish_wipes(), "nothing here can wipe it");
        assert!(state.browser_pairing().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_real_signing_steps_ask_the_apps_own_checks() {
        let source = include_str!("computer_use_app.rs");
        let start = source.find("impl signing::Steps for Signing").unwrap();
        let end = source[start..].find("\n}\n").unwrap();
        let steps: String = source[start..start + end].split_whitespace().collect();
        for step in [
            "fnpage(&self)->Option<crate::TrustedPage>{crate::trusted_page(&self.window)}",
            "fnsigner(&self)->Option<signing::Signer>{self.app.state::<ComputerUse>().signer(self.fields.as_ref()?)}",
            "fncomputer_use_running(&self)->bool{self.app.state::<ComputerUse>().blocking(Instant::now())}",
            "let_=macos::take_click();",
            "{person::human_click(&self.app,&self.window,action,&self.click)}",
            "{tauri::async_runtime::spawn_blocking(move||person::touch_id(reason)).await.unwrap_or(false)}",
            "let_credentials=desktop.bridge.try_credentials()?;then()",
            "{self.app.state::<ComputerUse>().agent_browser.take_over()}",
            "{self.app.state::<ComputerUse>().agent_browser.hand_back()}",
            "letbridge=self.app.state::<crate::Desktop>().bridge.clone();self.app.state::<ComputerUse>().open_vault(bridge,move||{app.state::<ComputerUse>().settings();})",
        ] {
            assert!(steps.contains(step), "{step}");
        }
        for (command, calls) in [
            (
                "desktop_confirm(",
                "signing::confirm(&steps, &fields).await",
            ),
            (
                "agent_browser_press(",
                "signing::browser_button(&steps, input.op).await?;",
            ),
            // A key press on 接手 or 交還 always asks Touch ID (tests/keyboard_stop.rs).
            ("agent_browser_press(", "keyboard: false,"),
            ("vault_open(", "signing::open_vault(&steps).await?;"),
        ] {
            let command = &source[source.find(&format!("pub async fn {command}")).unwrap()..];
            let command = &command[..command.find("\n}\n").unwrap()];
            assert!(command.contains(calls), "{command}");
        }
    }

    #[test]
    fn only_a_person_may_widen_computer_use() {
        let click: DomClick = serde_json::from_value(serde_json::json!({
            "detail": 1, "x": 20.0, "y": 10.0, "rect": { "left": 0.0, "top": 0.0, "width": 80.0, "height": 24.0 }
        }))
        .unwrap();
        let app = |decision| {
            Some(AppChange {
                bundle_id: "com.apple.mail".into(),
                decision,
            })
        };
        let widening = [
            Update {
                enabled: Some(true),
                ..Update::default()
            },
            Update {
                browser: Some(Browser::MyBrowser),
                ..Update::default()
            },
            Update {
                app: app(AppDecision::Allow),
                ..Update::default()
            },
        ];
        let narrowing = [
            Update {
                enabled: Some(false),
                ..Update::default()
            },
            Update {
                browser: Some(Browser::AgentProfile),
                ..Update::default()
            },
            Update {
                app: app(AppDecision::Ask),
                ..Update::default()
            },
            Update {
                app: app(AppDecision::Deny),
                ..Update::default()
            },
        ];
        let not_human = |_: &DomClick| Err(Refusal::NotHuman.code());
        for update in narrowing {
            assert!(!update.widens());
            assert_eq!(needs(&update, not_human), Needs::Nothing);
        }
        for mut update in widening {
            assert!(update.widens());
            assert_eq!(needs(&update, |_| Ok(())), Needs::Refused("no_click"));
            update.click = Some(click);
            assert_eq!(needs(&update, not_human), Needs::Refused("not_human"));
            assert_eq!(
                needs(&update, |_| Err(Refusal::ComputerUseRunning.code())),
                Needs::Refused("computer_use_running")
            );
            assert_eq!(
                needs(&update, |_| Err(Refusal::NotMouse.code())),
                Needs::TouchId
            );
            let mut seen = None;
            assert_eq!(
                needs(&update, |checked| {
                    seen = Some(*checked);
                    Ok(())
                }),
                Needs::Nothing
            );
            assert_eq!(seen, Some(click));
        }
    }

    #[test]
    fn choices_count_only_when_this_key_signed_them() {
        let (seed, other) = (
            desktop_key::Seed::for_test(7),
            desktop_key::Seed::for_test(8),
        );
        let mut allowed = Prefs::default();
        allowed
            .apply(
                Update {
                    enabled: Some(true),
                    browser: None,
                    app: None,
                    click: None,
                },
                (true, true),
                |_| None,
            )
            .unwrap();
        assert!(allowed.settings(true, true).status.enabled);
        let content = String::from_utf8(allowed.to_bytes()).unwrap();
        let signed = seed.seal(PREFS_SERVICE, &content);
        assert!(
            load_prefs(Some(&seed), Some(&signed))
                .settings(true, true)
                .status
                .enabled
        );
        // Re-created by another program: unsigned, signed by another key, or another item's signed content.
        for stored in [
            allowed.to_bytes(),
            other.seal(PREFS_SERVICE, &content),
            seed.seal("brain-ripple.desktop-pairing", &content),
            String::from_utf8(signed.clone())
                .unwrap()
                .replace("true", "false")
                .into_bytes(),
        ] {
            let loaded = load_prefs(Some(&seed), Some(&stored));
            assert!(!loaded.settings(true, true).status.enabled);
            assert_eq!(
                serde_json::to_value(loaded.settings(true, true)).unwrap(),
                serde_json::to_value(Prefs::default().settings(true, true)).unwrap()
            );
        }
        // No key: the defaults, whatever is stored.
        assert!(
            !load_prefs(None, Some(&signed))
                .settings(true, true)
                .status
                .enabled
        );
    }
}
