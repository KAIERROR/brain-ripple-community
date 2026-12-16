//! the native notch panel (tauri-nspanel, MIT OR Apache-2.0; needs `macos-private-api`, which keeps
//! the app out of the Mac App Store; fine for the internal build). The page inside is the normal web app with
//! `window.__BRAIN_RIPPLE_SURFACE__ = 'notch'`; 原型主程 builds that React content. Rules live in `notch.rs`.
use crate::{
    macos,
    notch::{self, Action, Content, Surface},
    Desktop,
};
use serde::Serialize;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, Wry};
use tauri_nspanel::{
    tauri_panel, CollectionBehavior, PanelBuilder, PanelHandle, PanelLevel, StyleMask,
};

pub const LABEL: &str = "notch";
/// Sent to the notch page whenever what it may show, or its size, changes.
pub const VIEW_EVENT: &str = "notch://view";
const SURFACE_SCRIPT: &str = "window.__BRAIN_RIPPLE_SURFACE__ = 'notch';";

tauri_panel! {
    panel!(NotchPanel {
        config: {
            // Never takes the keyboard: no shortcut can approve, and typing elsewhere is never interrupted.
            can_become_key_window: false,
            can_become_main_window: false,
            is_floating_panel: true
        }
    })
}

#[derive(Default)]
struct State_ {
    expanded_at: Option<Instant>,
    height: f64,
    /// The page has something to show (work, waiting cards, a result).
    active: bool,
    content: Option<Content>,
    has_notch: bool,
    shown: bool,
}

/// The panel is kept here rather than looked up by label (the plugin's lookup did not find it on this build).
#[derive(Default)]
pub struct Notch(Mutex<State_>, Mutex<Option<PanelHandle<Wry>>>);

impl Notch {
    fn with<T>(&self, f: impl FnOnce(&mut State_) -> T) -> T {
        f(&mut self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()))
    }

    fn panel(&self) -> Option<PanelHandle<Wry>> {
        self.1
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
pub struct View {
    pub expanded: bool,
    pub content: Content,
    pub has_notch: bool,
    /// Approve and reject may be offered here (setting on, full content).
    pub approve_here: bool,
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let panel = PanelBuilder::<_, NotchPanel>::new(app, LABEL)
        .url(WebviewUrl::App("index.html".into()))
        .title("Brain Ripple 瀏海")
        .level(PanelLevel::Status)
        .style_mask(StyleMask::empty().borderless().nonactivating_panel())
        .collection_behavior(
            CollectionBehavior::new()
                .can_join_all_spaces()
                .stationary()
                .full_screen_auxiliary()
                .ignores_cycle(),
        )
        .transparent(true)
        .opaque(false)
        .has_shadow(false)
        .hides_on_deactivate(false)
        .no_activate(true)
        .with_window(|window| {
            window
                .decorations(false)
                .visible(false)
                .focused(false)
                .skip_taskbar(true)
                .accept_first_mouse(true)
                .initialization_script(SURFACE_SCRIPT)
        })
        .build()?;
    if let Some(window) = panel.to_window() {
        macos::hide_from_capture(window.ns_window().unwrap_or(std::ptr::null_mut()));
    }
    *app.state::<Notch>()
        .1
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(panel);
    Ok(())
}

fn window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(LABEL)
}

fn view(app: &AppHandle) -> View {
    let settings = app.state::<Desktop>().settings().notch;
    app.state::<Notch>().with(|state| {
        let content = state.content.unwrap_or(Content::Full);
        View {
            expanded: state.expanded_at.is_some(),
            content,
            has_notch: state.has_notch,
            approve_here: settings.approve_in_notch && content == Content::Full,
        }
    })
}

/// Place, show or hide the panel. Main thread only. Never expands: only `notch_expand` does.
pub fn refresh(app: &AppHandle, sharing: bool, locked: bool) {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    let desktop = app.state::<Desktop>();
    let settings = desktop.settings().notch;
    let running = desktop.bridge.status().running > 0;
    let screen = notch::pick_screen(&macos::screens(mtm), settings.external_displays);
    let content = notch::content(&settings, sharing, locked);
    let before = view(app);
    let (show, frame) = app.state::<Notch>().with(|state| {
        state.content = Some(content);
        state.has_notch = screen.is_some_and(|screen| screen.has_notch());
        let show = screen.is_some() && notch::visible(&settings, state.active || running, content);
        if !show || content == Content::Hidden {
            state.expanded_at = None;
        }
        state.shown = show;
        (
            show,
            screen.map(|screen| notch::frame(&screen, state.expanded_at.is_some(), state.height)),
        )
    });
    if cfg!(debug_assertions) && std::env::var_os("BRAIN_RIPPLE_NOTCH_DEBUG").is_some() {
        eprintln!("[notch] show={show} content={content:?} screen={screen:?} frame={frame:?} panel={} window={}",
            app.state::<Notch>().panel().is_some(), window(app).is_some());
    }
    let (Some(panel), Some(window)) = (app.state::<Notch>().panel(), window(app)) else {
        return;
    };
    if show {
        if let Some(frame) = frame {
            macos::set_frame(window.ns_window().unwrap_or(std::ptr::null_mut()), frame);
        }
        panel.show();
    } else {
        panel.hide();
    }
    let after = view(app);
    if after != before {
        let _ = window.emit(VIEW_EVENT, after);
    }
}

fn refresh_now(app: &AppHandle) {
    let (sharing, locked) = signals();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || refresh(&handle, sharing, locked));
}

pub fn signals() -> (bool, bool) {
    let names = macos::process_names();
    (
        notch::sharing_from(names.iter().map(String::as_str), macos::mirrored()),
        macos::locked(),
    )
}

/// Polls sharing and the lock screen once a second (no notification exists for screen sharing).
pub fn watch(app: AppHandle) {
    std::thread::spawn(move || loop {
        refresh_now(&app);
        std::thread::sleep(Duration::from_secs(1));
    });
}

fn from_notch(window: &WebviewWindow) -> Result<(), &'static str> {
    (window.label() == LABEL)
        .then_some(())
        .ok_or("只有瀏海可以這樣做。")
}

#[tauri::command]
pub fn notch_view(app: AppHandle) -> View {
    view(&app)
}

#[tauri::command]
pub fn notch_expand(app: AppHandle, window: WebviewWindow) -> Result<View, &'static str> {
    from_notch(&window)?;
    let allowed = app.state::<Notch>().with(|state| {
        let open = state.shown && state.content != Some(Content::Hidden);
        if open && state.expanded_at.is_none() {
            state.expanded_at = Some(Instant::now());
        }
        open
    });
    if !allowed {
        return Err("瀏海目前沒有顯示。");
    }
    refresh_now(&app);
    Ok(view(&app))
}

#[tauri::command]
pub fn notch_collapse(app: AppHandle, window: WebviewWindow) -> Result<View, &'static str> {
    from_notch(&window)?;
    app.state::<Notch>().with(|state| state.expanded_at = None);
    refresh_now(&app);
    Ok(view(&app))
}

/// Height the expanded card needs (clamped).
#[tauri::command]
pub fn notch_resize(
    app: AppHandle,
    window: WebviewWindow,
    height: f64,
) -> Result<(), &'static str> {
    from_notch(&window)?;
    if !height.is_finite() {
        return Err("高度不正確。");
    }
    app.state::<Notch>().with(|state| state.height = height);
    refresh_now(&app);
    Ok(())
}

/// The page says whether there is anything to show (work running, cards waiting, a fresh result).
#[tauri::command]
pub fn notch_report(
    app: AppHandle,
    window: WebviewWindow,
    active: bool,
) -> Result<(), &'static str> {
    from_notch(&window)?;
    app.state::<Notch>().with(|state| state.active = active);
    refresh_now(&app);
    Ok(())
}

#[derive(Serialize)]
pub struct Refused {
    code: &'static str,
    message: &'static str,
}

impl Refused {
    pub fn code(&self) -> &'static str {
        self.code
    }
}

/// Audit file for K-5 refusals, one JSON line each (`notch::refusal_line`), in the app's log folder.
const REFUSAL_LOG: &str = "k5-refusals.jsonl";
/// Past this size the file moves to `.1` (one old copy kept).
const REFUSAL_LOG_MAX: u64 = 1024 * 1024;

fn audit_refusal(app: &AppHandle, action: Action, refusal: notch::Refusal, in_notch: bool) {
    use std::io::Write;
    let Ok(dir) = app.path().app_log_dir() else {
        return;
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let file = dir.join(REFUSAL_LOG);
    if std::fs::metadata(&file).is_ok_and(|meta| meta.len() > REFUSAL_LOG_MAX) {
        let _ = std::fs::rename(&file, dir.join(format!("{REFUSAL_LOG}.1")));
    }
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    if let Ok(mut out) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
    {
        let _ = writeln!(
            out,
            "{}",
            notch::refusal_line(at, action, refusal, in_notch)
        );
    }
}

#[tauri::command]
pub fn confirm_human_click(
    app: AppHandle,
    window: WebviewWindow,
    action: Action,
    click: notch::DomClick,
    notch_state: State<'_, Notch>,
) -> Result<(), Refused> {
    check_click(&app, &window, action, &click, &notch_state)
}

pub fn check_click(
    app: &AppHandle,
    window: &WebviewWindow,
    action: Action,
    click: &notch::DomClick,
    notch_state: &Notch,
) -> Result<(), Refused> {
    let number = macos::window_number(window.ns_window().unwrap_or(std::ptr::null_mut()));
    let settings = app.state::<Desktop>().settings().notch;
    let notch = (window.label() == LABEL).then(|| {
        notch_state.with(|state| {
            (
                state.content.unwrap_or(Content::Hidden),
                state.expanded_at.map(|at| at.elapsed()),
            )
        })
    });
    let surface = Surface {
        window: number,
        notch: notch.map(|(content, open_for)| (&settings, content, open_for)),
    };
    let in_notch = surface.notch.is_some();
    let taken = macos::take_click();
    let now = Instant::now();
    let running = action.waits_for_computer_use()
        && app
            .state::<crate::computer_use_app::ComputerUse>()
            .blocking(now);
    if running {
        Err(notch::Refusal::ComputerUseRunning)
    } else {
        notch::check_action(action, &surface, taken, click, now)
    }
    .map_err(|refusal| {
        audit_refusal(app, action, refusal, in_notch);
        Refused {
            code: refusal.code(),
            message: refusal.message(),
        }
    })
}

#[tauri::command]
pub async fn confirm_with_touch_id(app: AppHandle, action: Action, subject: String) -> bool {
    if action.waits_for_computer_use()
        && app
            .state::<crate::computer_use_app::ComputerUse>()
            .blocking(Instant::now())
    {
        return false;
    }
    use std::sync::atomic::{AtomicBool, Ordering};
    static PROMPTING: AtomicBool = AtomicBool::new(false);
    if PROMPTING.swap(true, Ordering::SeqCst) {
        return false;
    }
    let reason = notch::touch_id_prompt(action, &subject);
    let passed = tauri::async_runtime::spawn_blocking(move || macos::touch_id(&reason))
        .await
        .unwrap_or(false);
    PROMPTING.store(false, Ordering::SeqCst);
    passed
}

/// 「在 App 中看」: bring the main window forward and fold the panel back.
#[tauri::command]
pub fn notch_open_app(app: AppHandle, window: WebviewWindow) -> Result<(), &'static str> {
    from_notch(&window)?;
    app.state::<Notch>().with(|state| state.expanded_at = None);
    crate::show_main(&app);
    refresh_now(&app);
    Ok(())
}
