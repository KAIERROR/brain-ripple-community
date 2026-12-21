//! The app and the page must agree on where a press was. This opens the main window as the app does (tauri.conf.json) and
//! a panel like the notch, loads a page with one button in each, posts presses to its own windows only, and compares
//! src/macos.rs with the page's clientX/clientY. The mouse pointer does not move, and nothing outside this process is
//! touched.
//!
//! macOS opens windows on the main thread only, so this brings its own main function. It prints "✓ name" or "✖ name" for
//! each check, also to the file WINDOW_TEST_REPORT names (scripts/mutation-check.mjs reads that one). "✖" says only that the
//! two sides differ or that the click check refused. When a check could not be made, the run stops without that file.

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/macos.rs"]
mod macos;
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/notch.rs"]
mod notch;
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/settings.rs"]
mod settings;

#[cfg(target_os = "macos")]
fn main() {
    real_windows::run();
}

#[cfg(target_os = "macos")]
mod real_windows {
    use crate::{
        macos,
        notch::{self, Action, Click, DomClick, DomRect, Surface},
    };
    use objc2::{
        class, msg_send,
        runtime::{AnyObject, Bool, Imp, Sel},
        sel,
    };
    use objc2_foundation::{NSPoint, NSRect};
    use std::{
        fmt::Display,
        sync::mpsc::{channel, Receiver, Sender},
        sync::Mutex,
        thread::sleep,
        time::{Duration, Instant},
    };
    use tauri::{
        http::{Request, Response},
        LogicalSize, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
    };
    use tauri_nspanel::{CollectionBehavior, PanelBuilder, PanelHandle, PanelLevel, StyleMask};

    const MAIN: &str = "main";
    const NOTCH: &str = "notch";
    const LEFT_MOUSE_DOWN: usize = 1;
    const LEFT_MOUSE_UP: usize = 2;
    /// The page rounds to whole points, so the two may differ by less than one.
    const SAME: f64 = 1.0;
    /// A runner that hangs must not wait for the job's time limit.
    const LONGEST: Duration = Duration::from_secs(150);

    /// One button over the whole page. It tells its window's name, then what the click event said.
    const PAGE: &str = r#"<!doctype html><meta charset="utf-8"><title>click</title>
<style>html, body { margin: 0; height: 100% } button { position: fixed; inset: 0; width: 100%; height: 100% }</style>
<button>press</button>
<script>
const tell = (what, ...numbers) => fetch(`${location.pathname}/${what}?${numbers.join()}`);
addEventListener('mousedown', event => tell('down', event.clientX, event.clientY), true);
document.querySelector('button').addEventListener('click', event => {
  const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
  tell('click', event.detail, event.clientX, event.clientY, left, top, width, height, innerWidth, innerHeight);
});
tell('ready');
</script>"#;

    // As in src/notch_panel.rs. In its own module: the macro imports names that this one imports too.
    mod test_panel {
        tauri_nspanel::tauri_panel! {
            panel!(TestPanel {
                config: {
                    can_become_key_window: false,
                    can_become_main_window: false,
                    is_floating_panel: true
                }
            })
        }
    }
    use test_panel::TestPanel;

    /// The panel must stay alive while its window is used.
    static PANEL: Mutex<Option<PanelHandle<Wry>>> = Mutex::new(None);

    /// What a page told: "/main/click" and its numbers.
    type Told = (String, Vec<f64>);
    type Checked = Result<(), Bad>;

    enum Bad {
        /// The app and the page saw different places, or the click check refused.
        Differs(String),
        /// Nothing was compared: a page did not load, a window did not settle, a press did not arrive.
        NotChecked(String),
    }

    impl From<String> for Bad {
        fn from(why: String) -> Self {
            Bad::NotChecked(why)
        }
    }

    fn text(error: impl Display) -> String {
        error.to_string()
    }

    fn answer(told: &Mutex<Sender<Told>>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
        let path = request.uri().path().to_string();
        let page = matches!(path.as_str(), "/main" | "/notch");
        if !page {
            let numbers = request.uri().query().unwrap_or_default().split(',');
            let numbers = numbers.filter_map(|number| number.parse().ok()).collect();
            let _ = told.lock().unwrap().send((path, numbers));
        }
        let body = if page { PAGE } else { "" };
        Response::builder()
            .header("content-type", "text/html; charset=utf-8")
            .body(body.as_bytes().to_vec())
            .unwrap()
    }

    fn page(label: &str) -> WebviewUrl {
        WebviewUrl::CustomProtocol(Url::parse(&format!("clicktest://localhost/{label}")).unwrap())
    }

    pub fn run() {
        std::thread::spawn(|| {
            sleep(LONGEST);
            println!("click_position: stopped after {LONGEST:?}");
            std::process::exit(1);
        });
        let (sender, told) = channel();
        let sender = Mutex::new(sender);
        tauri::Builder::default()
            .plugin(tauri_nspanel::init())
            .register_uri_scheme_protocol("clicktest", move |_, request| answer(&sender, &request))
            .setup(move |app| {
                // The app's own window settings; only the page is another one, and the page also takes a press while the
                // window is behind others: nobody brings this process to the front.
                let windows = &app.config().app.windows;
                let main = windows.iter().find(|window| window.label == MAIN);
                let mut main = main.cloned().ok_or("tauri.conf.json has no main window")?;
                main.url = page(MAIN);
                let main = WebviewWindowBuilder::from_config(app, &main)?
                    .accept_first_mouse(true)
                    .build()?;
                let notch = notch_window(app.handle())?;
                macos::watch_clicks();
                std::thread::spawn(move || {
                    let failed = all(&main, &notch, &told).unwrap_or_else(|why| {
                        println!("click_position: stopped, {why}");
                        true
                    });
                    std::process::exit(i32::from(failed));
                });
                Ok(())
            })
            .run(tauri::generate_context!())
            .unwrap();
    }

    /// The same kind of window as in src/notch_panel.rs, open, and placed by the app's own code.
    fn notch_window(app: &tauri::AppHandle) -> Result<WebviewWindow, Box<dyn std::error::Error>> {
        let panel = PanelBuilder::<_, TestPanel>::new(app, NOTCH)
            .url(page(NOTCH))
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
            })
            .build()?;
        let window = panel.to_window().ok_or("the panel has no window")?;
        let screens = macos::screens(objc2::MainThreadMarker::new().ok_or("not the main thread")?);
        let screen = notch::pick_screen(&screens, true).ok_or("there is no screen")?;
        macos::set_frame(window.ns_window()?, notch::frame(&screen, true, 300.0));
        panel.show();
        *PANEL.lock().unwrap() = Some(panel);
        Ok(window)
    }

    /// Runs every check, also after two sides differed, and says whether any did. Stops when a check could not be made.
    fn all(
        main: &WebviewWindow,
        notch: &WebviewWindow,
        told: &Receiver<Told>,
    ) -> Result<bool, String> {
        let mut lines = Vec::new();
        let mut failed = false;
        let mut check = |name: &str, result: Checked| {
            let mark = match result {
                Ok(()) => "✓",
                Err(Bad::Differs(why)) => {
                    println!("    {why}");
                    failed = true;
                    "✖"
                }
                Err(Bad::NotChecked(why)) => return Err(format!("{name}: {why}")),
            };
            println!("{mark} {name}");
            lines.push(format!("{mark} {name}\n"));
            Ok(())
        };
        both_load(told)?;
        title_bar(main)?;
        check(
            "the main window: the app and the page see the same place",
            same_place(main, told, 1.0),
        )?;
        check(
            "the main window: a press on the button passes the click check",
            passes(main, told),
        )?;
        main.set_size(LogicalSize::new(900.0, 620.0))
            .map_err(text)?;
        settle(main)?;
        check(
            "the main window resized: the app and the page see the same place",
            same_place(main, told, 1.0),
        )?;
        main.set_zoom(1.2).map_err(text)?;
        settle(main)?;
        check(
            "the page zoomed: the app and the page see the same place",
            same_place(main, told, 1.2),
        )?;
        check(
            "the notch panel: the app and the page see the same place",
            same_place(notch, told, 1.0),
        )?;
        check(
            "the notch panel: a press on the button passes the click check",
            passes(notch, told),
        )?;
        main.set_zoom(1.0).map_err(text)?;
        full_screen(main)?;
        check(
            "full screen: the app and the page see the same place",
            same_place(main, told, 1.0),
        )?;
        if let Some(report) = std::env::var_os("WINDOW_TEST_REPORT") {
            std::fs::write(report, lines.concat()).map_err(text)?;
        }
        Ok(failed)
    }

    fn both_load(told: &Receiver<Told>) -> Result<(), String> {
        let mut ready = [false, false];
        let until = Instant::now() + Duration::from_secs(30);
        while ready != [true, true] {
            let left = until.saturating_duration_since(Instant::now());
            let (path, _) = told
                .recv_timeout(left)
                .map_err(|_| format!("the pages did not load, main and notch: {ready:?}"))?;
            ready[0] |= path == "/main/ready";
            ready[1] |= path == "/notch/ready";
        }
        sleep(Duration::from_millis(500));
        Ok(())
    }

    /// Runs `f` with the window's NSWindow on the main thread and gives back what it found.
    fn with_window<T: Send + 'static>(
        window: &WebviewWindow,
        f: impl FnOnce(&AnyObject) -> T + Send + 'static,
    ) -> Result<T, String> {
        let (sender, found) = channel();
        let inner = window.clone();
        window
            .run_on_main_thread(move || {
                let ns_window = inner.ns_window().unwrap().cast::<AnyObject>();
                // The window lives as long as this process.
                let _ = sender.send(f(unsafe { &*ns_window }));
            })
            .map_err(text)?;
        found.recv_timeout(Duration::from_secs(10)).map_err(text)
    }

    /// The window's whole content view, and the area the title bar leaves free: ((width, height), (width, height)).
    fn areas(window: &WebviewWindow) -> Result<((f64, f64), (f64, f64)), String> {
        with_window(window, |window| {
            let view: *mut AnyObject = unsafe { msg_send![window, contentView] };
            let whole: NSRect = unsafe { msg_send![view, bounds] };
            let free: NSRect = unsafe { msg_send![window, contentLayoutRect] };
            (
                (whole.size.width, whole.size.height),
                (free.size.width, free.size.height),
            )
        })
    }

    /// Without this the test would pass on a window that never had the problem.
    fn title_bar(window: &WebviewWindow) -> Result<(), String> {
        let (whole, free) = areas(window)?;
        if whole.1 - free.1 > notch::SAME_SPOT {
            Ok(())
        } else {
            Err(format!(
                "the title bar does not cover the content view: {whole:?}, without title bar {free:?}"
            ))
        }
    }

    /// Waits until the window has kept one size for half a second.
    fn settle(window: &WebviewWindow) -> Result<(), String> {
        let mut before = areas(window)?;
        for _ in 0..40 {
            sleep(Duration::from_millis(500));
            let now = areas(window)?;
            if now == before {
                return Ok(());
            }
            before = now;
        }
        Err("the window keeps changing its size".into())
    }

    fn full_screen(window: &WebviewWindow) -> Result<(), String> {
        window.set_fullscreen(true).map_err(text)?;
        let until = Instant::now() + Duration::from_secs(20);
        while !window.is_fullscreen().map_err(text)? {
            if Instant::now() > until {
                return Err("the window did not enter full screen".into());
            }
            sleep(Duration::from_millis(200));
        }
        // The animation.
        sleep(Duration::from_secs(2));
        settle(window)
    }

    /// What decides whether a window takes a press.
    fn state(window: &WebviewWindow, at: (f64, f64)) -> Result<String, String> {
        with_window(window, move |window| unsafe {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let active: bool = msg_send![app, isActive];
            let policy: isize = msg_send![app, activationPolicy];
            let key: bool = msg_send![window, isKeyWindow];
            let visible: bool = msg_send![window, isVisible];
            let occlusion: usize = msg_send![window, occlusionState];
            let number: isize = msg_send![window, windowNumber];
            let view = hit(window, at);
            let view = view.as_ref().map(|view| view.class().name());
            format!("active {active}, policy {policy}, key {key}, visible {visible}, occlusion {occlusion}, number {number}, view {view:?}")
        })
    }

    /// The view under a point of the window.
    unsafe fn hit(window: &AnyObject, at: (f64, f64)) -> *mut AnyObject {
        let content: *mut AnyObject = msg_send![window, contentView];
        let frame: *mut AnyObject = msg_send![content, superview];
        msg_send![frame, hitTest: NSPoint::new(at.0, at.1)]
    }

    extern "C-unwind" fn yes(_: *mut AnyObject, _: Sel) -> Bool {
        Bool::YES
    }

    /// The window says it is the key window, also when this process is not in front.
    fn say_key(window: &WebviewWindow) -> Result<(), String> {
        with_window(window, |window| unsafe {
            let own = std::ptr::from_ref(window.class()).cast_mut();
            let yes: extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool = yes;
            let yes: Imp = std::mem::transmute(yes);
            objc2::ffi::class_replaceMethod(own, sel!(isKeyWindow), yes, c"B@:".as_ptr());
            objc2::ffi::class_replaceMethod(own, sel!(isMainWindow), yes, c"B@:".as_ptr());
        })
    }

    /// Posts one half of a press to this window: `at` is in points from its bottom-left corner.
    fn post(window: &WebviewWindow, kind: usize, at: (f64, f64), way: u8) -> Result<(), String> {
        with_window(window, move |window| unsafe {
            let number: isize = msg_send![window, windowNumber];
            let info: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
            let now: f64 = msg_send![info, systemUptime];
            let event: *mut AnyObject = msg_send![
                class!(NSEvent),
                mouseEventWithType: kind,
                location: NSPoint::new(at.0, at.1),
                modifierFlags: 0usize,
                timestamp: now,
                windowNumber: number,
                context: std::ptr::null_mut::<AnyObject>(),
                eventNumber: 1isize,
                clickCount: 1isize,
                pressure: 1.0f32,
            ];
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            match way {
                3 => {
                    let _: () = msg_send![window, sendEvent: event];
                }
                4 => {
                    let view = hit(window, at);
                    let _: () = if kind == LEFT_MOUSE_DOWN {
                        msg_send![view, mouseDown: event]
                    } else {
                        msg_send![view, mouseUp: event]
                    };
                }
                _ => {
                    let _: () = msg_send![app, postEvent: event, atStart: false];
                }
            }
        })
    }

    /// One press: what the app saw and what the page told. A press the page did not see is made again; one it saw never is.
    fn press(
        window: &WebviewWindow,
        told: &Receiver<Told>,
        at: (f64, f64),
    ) -> Result<(Click, DomClick), String> {
        let clicked = format!("/{}/click", window.label());
        for way in 0..5 {
            if way == 1 {
                window.set_focus().map_err(text)?;
                sleep(Duration::from_secs(1));
            }
            if way == 2 {
                say_key(window)?;
            }
            println!("    way {way}: {}", state(window, at)?);
            while told.try_recv().is_ok() {}
            macos::take_click();
            post(window, LEFT_MOUSE_DOWN, at, way)?;
            sleep(Duration::from_millis(50));
            post(window, LEFT_MOUSE_UP, at, way)?;
            let mut answer = told.recv_timeout(Duration::from_secs(2));
            while let Ok((path, numbers)) = &answer {
                if !path.ends_with("/down") {
                    break;
                }
                println!("    {path}: {numbers:?}");
                answer = told.recv_timeout(Duration::from_secs(2));
            }
            match answer {
                Ok((path, numbers)) if path == clicked => {
                    let &[detail, x, y, left, top, width, height, ..] = numbers.as_slice() else {
                        return Err(format!("the page told {numbers:?}"));
                    };
                    let Some(click) = macos::take_click() else {
                        println!("    way {way}: page {numbers:?}, but the app saw no press");
                        continue;
                    };
                    println!(
                        "    {clicked} at {at:?}: app {:?}, page {numbers:?}",
                        click.up
                    );
                    let rect = DomRect {
                        left,
                        top,
                        width,
                        height,
                    };
                    let detail = detail as u32;
                    return Ok((click, DomClick { detail, x, y, rect }));
                }
                Ok(other) => return Err(format!("the page told {other:?}")),
                Err(_) => println!(
                    "    {clicked} at {at:?}: no answer, the app saw {:?}, once more",
                    macos::take_click().map(|click| click.up)
                ),
            }
        }
        Err(format!("the page saw no press at {at:?}"))
    }

    /// Presses near the left, near the bottom right, and just below the title bar.
    fn same_place(window: &WebviewWindow, told: &Receiver<Told>, zoom: f64) -> Checked {
        let (_, (width, height)) = areas(window)?;
        for at in [
            (200.0, height / 2.0),
            (width * 0.8 + 0.5, height * 0.1),
            (width / 2.0, height - 12.0),
        ] {
            let (app, page) = press(window, told, at)?;
            // The page counts in its own zoomed points.
            let page = (page.x * zoom, page.y * zoom);
            for app in [app.down, app.up] {
                if !((app.x - page.0).abs() < SAME * zoom && (app.y - page.1).abs() < SAME * zoom) {
                    return Err(Bad::Differs(format!(
                        "the app saw {app:?}, the page {page:?}"
                    )));
                }
            }
        }
        Ok(())
    }

    /// The whole check the app makes, with what the two sides really said. Only the mark for a real mouse is set here:
    /// this process made the press.
    fn passes(window: &WebviewWindow, told: &Receiver<Told>) -> Checked {
        let (_, (width, height)) = areas(window)?;
        let (click, page) = press(window, told, (width / 2.0, height / 2.0))?;
        let number = with_window(window, |window| -> isize {
            unsafe { msg_send![window, windowNumber] }
        })?;
        let surface = Surface {
            window: number,
            notch: None,
        };
        let click = Click {
            human: true,
            ..click
        };
        notch::check_action(Action::Approve, &surface, Some(click), &page, click.at).map_err(
            |refusal| {
                let gaps = notch::Gaps::of(Some(click), &page);
                Bad::Differs(format!("{refusal:?}: {gaps:?}"))
            },
        )
    }
}
