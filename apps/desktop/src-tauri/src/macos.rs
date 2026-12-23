use crate::notch::{Click, ClickTracker, Input, Key, KeyPress, Point, Rect, Screen};
use objc2::{msg_send, rc::Retained, runtime::AnyObject, MainThreadMarker};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventType, NSScreen};
use objc2_foundation::{NSDictionary, NSNumber, NSPoint, NSRect, NSSize, NSString};
use std::{ffi::c_void, ptr::NonNull, sync::Mutex, time::Instant};

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> *const c_void;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayIsBuiltin(display: u32) -> u32;
    fn CGDisplayIsInMirrorSet(display: u32) -> u32;
    fn CGEventGetIntegerValueField(event: *const c_void, field: u32) -> i64;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: *const c_void);
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

/// (screen recording, accessibility) for this app, without asking.
pub fn computer_use_permissions() -> (bool, bool) {
    // SAFETY: plain CoreGraphics / ApplicationServices queries with no arguments.
    unsafe { (CGPreflightScreenCaptureAccess(), AXIsProcessTrusted()) }
}

/// Puts this app in the Screen Recording list (macOS shows its own prompt once). The grant counts after a restart.
pub fn request_screen_recording() {
    // SAFETY: as above; the answer is read again through `computer_use_permissions`.
    let _ = unsafe { CGRequestScreenCaptureAccess() };
}

/// kCGEventSourceUnixProcessID: the process that made the event; 0 for the mouse and trackpad.
const SOURCE_PROCESS: u32 = 41;

fn display_id(screen: &NSScreen) -> u32 {
    let description = screen.deviceDescription();
    description
        .objectForKey(&NSString::from_str("NSScreenNumber"))
        .and_then(|value| value.downcast::<NSNumber>().ok())
        .map_or(0, |number| number.unsignedIntValue())
}

pub fn screens(mtm: MainThreadMarker) -> Vec<Screen> {
    NSScreen::screens(mtm)
        .iter()
        .map(|screen| {
            let frame = screen.frame();
            let visible = screen.visibleFrame();
            let insets = screen.safeAreaInsets();
            let left = screen.auxiliaryTopLeftArea();
            let right = screen.auxiliaryTopRightArea();
            let id = display_id(&screen);
            Screen {
                x: frame.origin.x,
                y: frame.origin.y,
                width: frame.size.width,
                height: frame.size.height,
                safe_top: insets.top,
                left_aux: left.size.width,
                right_aux: right.size.width,
                built_in: id != 0 && unsafe { CGDisplayIsBuiltin(id) } != 0,
                menu_bar: (frame.origin.y + frame.size.height)
                    - (visible.origin.y + visible.size.height),
            }
        })
        .collect()
}

/// The session dictionary has "CGSSessionScreenIsLocked" only while the screen is locked.
pub fn locked() -> bool {
    let dictionary = unsafe { CGSessionCopyCurrentDictionary() };
    if dictionary.is_null() {
        return false;
    }
    let dictionary_ref = unsafe { &*dictionary.cast::<NSDictionary<NSString, AnyObject>>() };
    let locked = dictionary_ref
        .objectForKey(&NSString::from_str("CGSSessionScreenIsLocked"))
        .and_then(|value| value.downcast::<NSNumber>().ok())
        .is_some_and(|value| value.boolValue());
    unsafe { CFRelease(dictionary) };
    locked
}

/// Mirroring the main screen (a projector, AirPlay) counts as sharing.
pub fn mirrored() -> bool {
    unsafe { CGDisplayIsInMirrorSet(CGMainDisplayID()) != 0 }
}

/// Names of running programs (as `ps -c` shows them).
pub fn process_names() -> Vec<String> {
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0 as libc::pid_t; count as usize + 32];
    let size = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    let found = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
    pids.truncate(found.max(0) as usize);
    let mut name = [0u8; 256];
    pids.into_iter()
        .filter_map(|pid| {
            let length =
                unsafe { libc::proc_name(pid, name.as_mut_ptr().cast(), name.len() as u32) };
            (length > 0).then(|| String::from_utf8_lossy(&name[..length as usize]).into_owned())
        })
        .collect()
}

static CLICKS: Mutex<Option<ClickTracker>> = Mutex::new(None);

fn with_tracker<T>(use_it: impl FnOnce(&mut ClickTracker) -> T) -> T {
    let mut guard = CLICKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    use_it(guard.get_or_insert_with(ClickTracker::default))
}

/// The last whole press, used up: one click backs one action.
pub fn take_click() -> Option<Click> {
    with_tracker(ClickTracker::take)
}

/// The person's last Return or Space, used up: one key press backs one stop.
pub fn take_key() -> Option<KeyPress> {
    with_tracker(ClickTracker::take_key)
}

/// Return and keypad Enter (kVK_Return, kVK_ANSI_KeypadEnter) and Space (kVK_Space).
fn key_of(code: u16) -> Key {
    match code {
        36 | 76 => Key::Return,
        49 => Key::Space,
        _ => Key::Other,
    }
}

/// Where the event happened, in points from the top-left of the page: its clientX/clientY. The main window's content
/// view also covers the title bar, and the page starts below it, so this measures from the area the title bar leaves free.
/// tests/click_position.rs compares this with a real page.
fn page_point(event: &NSEvent) -> Point {
    // Near no point at all.
    let nowhere = Point {
        x: f64::NAN,
        y: f64::NAN,
    };
    let window: *mut AnyObject = unsafe { msg_send![event, window] };
    if window.is_null() {
        return nowhere;
    }
    let location = event.locationInWindow();
    let page: NSRect = unsafe { msg_send![window, contentLayoutRect] };
    if page.size.width <= 0.0 || page.size.height <= 0.0 {
        return nowhere;
    }
    Point {
        x: location.x - page.origin.x,
        y: page.origin.y + page.size.height - location.y,
    }
}

pub fn watch_clicks() {
    let block = block2::RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
        let event_ref = unsafe { event.as_ref() };
        let source = unsafe {
            let cg: *const c_void = msg_send![event_ref, CGEvent];
            if cg.is_null() {
                -1
            } else {
                CGEventGetIntegerValueField(cg, SOURCE_PROCESS)
            }
        };
        let human = source == 0;
        let kind = event_ref.r#type();
        let input = if kind == NSEventType::LeftMouseDown {
            Input::Down {
                window: event_ref.windowNumber(),
                at: page_point(event_ref),
                human,
            }
        } else if kind == NSEventType::LeftMouseUp {
            Input::Up {
                window: event_ref.windowNumber(),
                at: page_point(event_ref),
                human,
            }
        } else if kind == NSEventType::KeyDown || kind == NSEventType::KeyUp {
            let up = kind == NSEventType::KeyUp;
            Input::Key {
                window: event_ref.windowNumber(),
                key: key_of(event_ref.keyCode()),
                up,
                repeat: !up && event_ref.isARepeat(),
                human,
            }
        } else {
            Input::Mouse { human }
        };
        with_tracker(|tracker| tracker.record(input, Instant::now()));
        event.as_ptr()
    });
    let mask = NSEventMask::LeftMouseDown
        | NSEventMask::LeftMouseUp
        | NSEventMask::KeyDown
        | NSEventMask::KeyUp
        | NSEventMask::RightMouseDown
        | NSEventMask::RightMouseUp
        | NSEventMask::OtherMouseDown
        | NSEventMask::OtherMouseUp
        | NSEventMask::LeftMouseDragged
        | NSEventMask::RightMouseDragged
        | NSEventMask::OtherMouseDragged
        | NSEventMask::MouseMoved
        | NSEventMask::ScrollWheel;
    let monitor: Option<Retained<AnyObject>> =
        unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &block) };
    // Lives as long as the app.
    std::mem::forget(monitor);
}

/// Ask for Touch ID, or the Mac login password when Touch ID is off or locked out. Blocks until the person answers;
/// call it off the main thread. False when cancelled, failed or unavailable.
pub fn touch_id(reason: &str) -> bool {
    use objc2_local_authentication::{LAContext, LAPolicy};
    use std::sync::mpsc;
    let policy = LAPolicy::DeviceOwnerAuthentication;
    let context = unsafe { LAContext::new() };
    if unsafe { context.canEvaluatePolicy_error(policy) }.is_err() {
        return false;
    }
    let (sender, receiver) = mpsc::channel();
    let reply = block2::RcBlock::new(
        move |ok: objc2::runtime::Bool, _error: *mut objc2_foundation::NSError| {
            let _ = sender.send(ok.as_bool());
        },
    );
    unsafe {
        context.evaluatePolicy_localizedReason_reply(policy, &NSString::from_str(reason), &reply)
    };
    receiver.recv().unwrap_or(false)
}

/// Window number of a Tauri window (what NSEvent reports).
pub fn window_number(ns_window: *mut c_void) -> isize {
    if ns_window.is_null() {
        return -1;
    }
    unsafe { msg_send![ns_window.cast::<AnyObject>(), windowNumber] }
}

/// Keep the panel out of screenshots, recordings and screen sharing where macOS honours it (NSWindowSharingNone).
pub fn hide_from_capture(ns_window: *mut c_void) {
    if !ns_window.is_null() {
        let _: () = unsafe { msg_send![ns_window.cast::<AnyObject>(), setSharingType: 0usize] };
    }
}

pub fn set_frame(ns_window: *mut c_void, rect: Rect) {
    if ns_window.is_null() {
        return;
    }
    let frame = NSRect::new(
        NSPoint::new(rect.x, rect.y),
        NSSize::new(rect.width, rect.height),
    );
    let _: () = unsafe {
        msg_send![ns_window.cast::<AnyObject>(), setFrame: frame, display: true, animate: false]
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_made_click_carries_its_process_id() {
        // CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDown, (0,0), kCGMouseButtonLeft)
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGEventCreateMouseEvent(
                source: *const c_void,
                kind: u32,
                point: NSPoint,
                button: u32,
            ) -> *const c_void;
        }
        let event =
            unsafe { CGEventCreateMouseEvent(std::ptr::null(), 1, NSPoint::new(0.0, 0.0), 0) };
        assert!(!event.is_null());
        let source = unsafe { CGEventGetIntegerValueField(event, SOURCE_PROCESS) };
        unsafe { CFRelease(event) };
        assert_eq!(source, i64::from(std::process::id()));
    }

    #[test]
    fn lists_running_programs_and_reads_the_session() {
        let names = process_names();
        assert!(names
            .iter()
            .any(|name| name == "launchd" || name.starts_with("brain_ripple")));
        let _ = locked();
    }

    #[test]
    #[ignore = "needs an unlocked screen: docs/ci/manual-checks.md"]
    fn reads_an_unlocked_session() {
        assert!(!locked());
    }

    #[test]
    #[ignore = "needs a locked screen: docs/ci/manual-checks.md"]
    fn reads_a_locked_session() {
        assert!(locked());
    }
}
