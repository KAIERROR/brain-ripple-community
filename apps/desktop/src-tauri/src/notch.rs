#![cfg_attr(not(target_os = "macos"), allow(dead_code))]
use crate::settings::NotchSettings;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

/// Outer parts beside the camera housing (collapsed): left says what runs, right how many wait (design 4-1).
pub const WING: f64 = 150.0;
/// Screens without a notch: a bar at the top centre (design 4-5).
pub const BAR: (f64, f64) = (300.0, 32.0);
pub const BAR_GAP: f64 = 6.0;
/// Fallback when a screen reports no menu bar height.
pub const MENU_BAR: f64 = 24.0;
pub const EXPANDED_WIDTH: f64 = 460.0;
pub const EXPANDED_HEIGHT: (f64, f64) = (120.0, 560.0);
pub const SETTLE: Duration = Duration::from_millis(1000);
pub const CLICK_FRESH: Duration = Duration::from_millis(500);
/// Points the page's click, the mouse-down and the mouse-up may differ by.
pub const SAME_SPOT: f64 = 4.0;

/// What the page may show.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Content {
    Full,
    /// Sharing or recording the screen: only "N 件等你", no titles, commands or names; no approving here.
    CountOnly,
    /// Locked screen: nothing.
    Hidden,
}

pub fn content(settings: &NotchSettings, sharing: bool, locked: bool) -> Content {
    if locked {
        Content::Hidden
    } else if sharing && settings.hide_when_sharing {
        Content::CountOnly
    } else {
        Content::Full
    }
}

/// A screen in macOS coordinates (origin bottom left, points).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Screen {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// Height of the camera housing; 0 without a notch.
    pub safe_top: f64,
    pub left_aux: f64,
    pub right_aux: f64,
    pub built_in: bool,
    /// Height of the menu bar on this screen, 0 when unknown.
    pub menu_bar: f64,
}

impl Screen {
    pub fn has_notch(&self) -> bool {
        self.safe_top > 0.0 && self.left_aux + self.right_aux < self.width
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Built-in screen first (it has the notch). External screens only when allowed; then the main screen (first).
pub fn pick_screen(screens: &[Screen], external_displays: bool) -> Option<Screen> {
    screens
        .iter()
        .find(|screen| screen.has_notch())
        .or_else(|| screens.iter().find(|screen| screen.built_in))
        .or_else(|| external_displays.then(|| screens.first()).flatten())
        .copied()
}

/// Where the panel goes. Collapsed it hugs the notch; expanded it hangs below it, centred.
pub fn frame(screen: &Screen, expanded: bool, wanted_height: f64) -> Rect {
    let top = screen.y + screen.height;
    let centre = |width: f64| screen.x + (screen.width - width) / 2.0;
    let (collapsed_width, collapsed_height, offset) = if screen.has_notch() {
        let notch = screen.width - screen.left_aux - screen.right_aux;
        (notch + 2.0 * WING, screen.safe_top, 0.0)
    } else {
        let menu_bar = if screen.menu_bar > 0.0 {
            screen.menu_bar
        } else {
            MENU_BAR
        };
        (BAR.0, BAR.1, menu_bar + BAR_GAP)
    };
    let (width, height) = if expanded {
        let content = wanted_height.clamp(EXPANDED_HEIGHT.0, EXPANDED_HEIGHT.1);
        // Under the notch the card starts below the camera housing.
        (
            collapsed_width.max(EXPANDED_WIDTH).min(screen.width),
            content
                + if screen.has_notch() {
                    screen.safe_top
                } else {
                    0.0
                },
        )
    } else {
        (collapsed_width, collapsed_height)
    };
    Rect {
        x: centre(width),
        y: top - offset - height,
        width,
        height,
    }
}

/// A point in a window, in points, from the top-left of its content (what the page calls clientX/clientY).
#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    fn near(self, other: Point) -> bool {
        (self.x - other.x).abs() <= SAME_SPOT && (self.y - other.y).abs() <= SAME_SPOT
    }
}

/// What the event watcher (macos.rs) sees, in order. `human`: from the mouse or trackpad; events a program posts
/// carry that program's process id.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Input {
    Down {
        window: isize,
        at: Point,
        human: bool,
    },
    Up {
        window: isize,
        at: Point,
        human: bool,
    },
    /// A key going down or (`up`) coming back up in this app. `repeat`: macOS sent it again for a held key.
    Key {
        window: isize,
        key: Key,
        up: bool,
        repeat: bool,
        human: bool,
    },
    /// Any other mouse event (other buttons, drags, moves, scrolls).
    Mouse { human: bool },
}

/// The keys that press a focused button: Return on the way down, Space on the way back up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    Space,
    Return,
    Other,
}

/// The person's own Return (going down) or Space (coming back up) in one window: what made a focused button click
/// without a mouse.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct KeyPress {
    pub window: isize,
    pub at: Instant,
}

/// One whole press: the mouse-down and the mouse-up that ended it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Click {
    pub down_window: isize,
    pub down: Point,
    pub window: isize,
    pub up: Point,
    /// When the mouse-up came.
    pub at: Instant,
    /// Both halves came from the mouse or trackpad.
    pub human: bool,
}

#[derive(Default, Debug)]
pub struct ClickTracker {
    down: Option<(isize, Point, bool)>,
    click: Option<Click>,
    key: Option<KeyPress>,
}

impl ClickTracker {
    pub fn record(&mut self, input: Input, now: Instant) {
        match input {
            Input::Down { window, at, human } => {
                self.click = None;
                self.down = Some((window, at, human));
                self.key = self.key.filter(|_| human);
            }
            Input::Up { window, at, human } => {
                self.click = self
                    .down
                    .take()
                    .map(|(down_window, down, down_human)| Click {
                        down_window,
                        down,
                        window,
                        up: at,
                        at: now,
                        human: down_human && human,
                    });
                self.key = self.key.filter(|_| human);
            }
            Input::Key {
                window,
                key,
                up,
                repeat,
                human,
            } => {
                // A key going down voids the mouse press, as does anything a program sends; the person letting a key
                // go does not.
                if !up || !human {
                    self.down = None;
                    self.click = None;
                }
                let presses = matches!((key, up), (Key::Return, false) | (Key::Space, true));
                if !human {
                    self.key = None;
                } else if presses && !repeat {
                    self.key = Some(KeyPress { window, at: now });
                }
            }
            Input::Mouse { human: false } => {
                self.down = None;
                self.click = None;
                self.key = None;
            }
            Input::Mouse { human: true } => {}
        }
    }

    /// Used up like a click: one key press backs one stop.
    pub fn take_key(&mut self) -> Option<KeyPress> {
        self.key.take()
    }

    /// Used up: one press backs one action.
    pub fn take(&mut self) -> Option<Click> {
        self.click.take()
    }
}

/// The page's own view of the click (DOM event): `detail` is 0 when a key, VoiceOver or Accessibility press
/// triggered the button, and the point must fall inside the button.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct DomClick {
    pub detail: u32,
    pub x: f64,
    pub y: f64,
    pub rect: DomRect,
    /// The page saw the person's own Return or Space on this very button just before (a trusted key event, not held,
    /// not an input method's choice). Only a stop reads it.
    #[serde(default)]
    pub keyboard: bool,
}

#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct DomRect {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

impl DomRect {
    fn contains(self, x: f64, y: f64) -> bool {
        self.width > 0.0
            && self.height > 0.0
            && x >= self.left
            && x <= self.left + self.width
            && y >= self.top
            && y <= self.top + self.height
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Approve,
    Reject,
    Stop,
    /// Stop everyone's work in the workspace: never by keyboard alone.
    StopAll,
    /// Choose an option on a decision card (4-4); it is sent with the next click.
    Decide,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Refusal {
    NoClick,
    /// The page's click had no mouse behind it (keyboard, VoiceOver, Accessibility press).
    NotMouse,
    NotHuman,
    OtherWindow,
    Stale,
    /// Mouse-down and mouse-up were apart (a drag), or the page's click is not where the mouse-up was.
    Moved,
    OutsideButton,
    TooSoon,
    Hidden,
    OnlyInApp,
    ComputerUseRunning,
}

impl Refusal {
    /// The audit code: the same word the page receives.
    pub fn code(self) -> &'static str {
        match self {
            Refusal::NoClick => "no_click",
            Refusal::NotMouse => "not_mouse",
            Refusal::NotHuman => "not_human",
            Refusal::OtherWindow => "other_window",
            Refusal::Stale => "stale",
            Refusal::Moved => "moved",
            Refusal::OutsideButton => "outside_button",
            Refusal::TooSoon => "too_soon",
            Refusal::Hidden => "hidden",
            Refusal::OnlyInApp => "only_in_app",
            Refusal::ComputerUseRunning => "computer_use_running",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Refusal::NoClick
            | Refusal::OtherWindow
            | Refusal::Stale
            | Refusal::Moved
            | Refusal::OutsideButton => "請直接用滑鼠或觸控板按這個按鈕。",
            Refusal::NotMouse => {
                "請用滑鼠或觸控板按這個按鈕；只用鍵盤或 VoiceOver 時請改用 Touch ID 確認。"
            }
            Refusal::NotHuman => "這個點擊不是真人操作，已拒絕。",
            Refusal::TooSoon => "剛打開，請再按一次。",
            Refusal::Hidden => "畫面鎖定時不能操作。",
            Refusal::OnlyInApp => "請到 Brain Ripple 中審核。",
            Refusal::ComputerUseRunning => {
                "Agent 正在操作這台 Mac，請等它停下來再按；要停下它可以按「停止」。"
            }
        }
    }
}

impl Action {
    pub fn waits_for_computer_use(self) -> bool {
        matches!(self, Action::Approve | Action::Decide)
    }
}

/// Where the action was clicked.
pub struct Surface<'a> {
    /// The window that asked.
    pub window: isize,
    /// Some for the notch: settings, what it shows, how long it has been open.
    pub notch: Option<(&'a NotchSettings, Content, Option<Duration>)>,
}

/// How far apart a press was, in points right and down: from the mouse-down to the mouse-up, and from the mouse-up to
/// where the page says it was clicked. None: there was no whole press, or a point is not known.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Gaps {
    pub down_to_up: Option<(f64, f64)>,
    pub up_to_page: Option<(f64, f64)>,
}

impl Gaps {
    pub fn of(click: Option<Click>, dom: &DomClick) -> Self {
        let between = |from: Point, to: Point| {
            let gap = (to.x - from.x, to.y - from.y);
            (gap.0.is_finite() && gap.1.is_finite()).then_some(gap)
        };
        let page = Point { x: dom.x, y: dom.y };
        Self {
            down_to_up: click.and_then(|click| between(click.down, click.up)),
            up_to_page: click.and_then(|click| between(click.up, page)),
        }
    }
}

/// One audit line for a refused action: when, which action, where, the reason code, and how far apart the press was
/// (`Gaps`, to a tenth of a point; "unknown" without one). Nothing the person typed or saw, and not where they pressed
/// (no titles, names, positions or window numbers).
pub fn refusal_line(
    unix_secs: u64,
    action: Action,
    refusal: Refusal,
    in_notch: bool,
    gaps: Gaps,
) -> String {
    let shown = |gap: Option<(f64, f64)>| match gap {
        Some((right, down)) => {
            let tenth = |points: f64| (points * 10.0).round() / 10.0;
            serde_json::json!([tenth(right), tenth(down)])
        }
        None => "unknown".into(),
    };
    serde_json::json!({
        "at": unix_secs,
        "event": "k5.refused",
        "action": action,
        "reason": refusal.code(),
        "surface": if in_notch { "notch" } else { "app" },
        "down_to_up": shown(gaps.down_to_up),
        "up_to_page": shown(gaps.up_to_page),
    })
    .to_string()
}

/// The longest piece of the page's text the Touch ID prompt shows.
pub const TOUCH_ID_SUBJECT_MAX: usize = 40;

/// Characters that change how text looks or reads without being seen themselves: format characters (Unicode Cf:
/// zero-width, bidi overrides and isolates, the soft hyphen, tags…), the line and paragraph separators, variation
/// selectors and the blank "letters" (Hangul fillers, the braille blank).
fn invisible(c: char) -> bool {
    matches!(c as u32,
        0x00AD | 0x034F | 0x0600..=0x0605 | 0x061C | 0x06DD | 0x070F | 0x0890..=0x0891 | 0x08E2 | 0x115F..=0x1160
        | 0x180B..=0x180F | 0x200B..=0x200F | 0x2028..=0x202E | 0x2060..=0x2064 | 0x2066..=0x206F | 0x2800 | 0x3164
        | 0xFE00..=0xFE0F | 0xFEFF | 0xFFA0 | 0xFFF9..=0xFFFB | 0x110BD | 0x110CD | 0x13430..=0x1343F
        | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A | 0xE0001 | 0xE0020..=0xE007F | 0xE0100..=0xE01EF)
}

/// Combining marks of the kept scripts (Latin accents, kana voicing marks): at most one is kept after each character,
/// so a subject cannot pile marks up over the prompt's own text.
fn combining(c: char) -> bool {
    matches!(c as u32, 0x0300..=0x036F | 0x3099..=0x309A)
}

fn plain_letter(c: char) -> bool {
    c.is_ascii_alphanumeric()
        || (c.is_alphanumeric()
            && matches!(c as u32,
                0x00C0..=0x01BF | 0x01C4..=0x024F | 0x1E00..=0x1EFF
                | 0x3005..=0x3007 | 0x3041..=0x3096 | 0x309D..=0x309F | 0x30A1..=0x30FA | 0x30FC..=0x30FF
                | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x3134F
                | 0xAC00..=0xD7A3 | 0xFF10..=0xFF19 | 0xFF21..=0xFF3A | 0xFF41..=0xFF5A))
}

/// The punctuation a subject may keep besides letters, digits and spaces (no brackets or quote marks of any kind).
const SUBJECT_PUNCTUATION: &[char] = &[
    '-', '_', '.', ',', ':', '/', '#', '+', '&', '@', '!', '?', '%', '、', '，', '。', '：', '・',
    '·', '！', '？', '％',
];

pub fn touch_id_prompt(action: Action, subject: &str) -> String {
    let verb = match action {
        Action::Approve => "核准",
        Action::Reject => "退回",
        Action::Stop => "停止",
        Action::StopAll => return "Brain Ripple：停止全公司的 Agent 工作".to_string(),
        Action::Decide => "送出選擇",
    };
    let mut words = String::new();
    let mut can_mark = false;
    for c in subject.chars() {
        if invisible(c) {
            continue;
        }
        if c.is_whitespace() || c.is_control() {
            words.push(' ');
            can_mark = false;
        } else if combining(c) {
            if can_mark {
                words.push(c);
                can_mark = false;
            }
        } else if plain_letter(c) || SUBJECT_PUNCTUATION.contains(&c) {
            words.push(c);
            can_mark = true;
        }
    }
    let plain = words.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut shown = plain.chars().take(TOUCH_ID_SUBJECT_MAX).collect::<String>();
    if plain.chars().count() > TOUCH_ID_SUBJECT_MAX {
        shown.push('…');
    }
    if shown.is_empty() {
        format!("Brain Ripple：{verb}這項工作")
    } else {
        format!("Brain Ripple：{verb}「{shown}」")
    }
}

/// K-5: only a real person's own press of this button, in the same window, just now. The notch adds its own limits.
pub fn check_action(
    action: Action,
    surface: &Surface<'_>,
    click: Option<Click>,
    dom: &DomClick,
    now: Instant,
) -> Result<(), Refusal> {
    if let Some((settings, content, open_for)) = surface.notch {
        if content == Content::Hidden {
            return Err(Refusal::Hidden);
        }
        // Answering a card needs the full card; stopping works from the count too (design 4-5, 4-6).
        let answering = action != Action::Stop;
        if answering && (content == Content::CountOnly || !settings.approve_in_notch) {
            return Err(Refusal::OnlyInApp);
        }
        if open_for.is_none_or(|open| open < SETTLE) {
            return Err(Refusal::TooSoon);
        }
    }
    if dom.detail == 0 {
        return Err(Refusal::NotMouse);
    }
    let click = click.ok_or(Refusal::NoClick)?;
    if click.window != surface.window || click.down_window != surface.window {
        return Err(Refusal::OtherWindow);
    }
    if !click.human {
        return Err(Refusal::NotHuman);
    }
    if now.saturating_duration_since(click.at) > CLICK_FRESH {
        return Err(Refusal::Stale);
    }
    let page = Point { x: dom.x, y: dom.y };
    if !click.down.near(click.up) || !click.up.near(page) {
        return Err(Refusal::Moved);
    }
    if !dom.rect.contains(dom.x, dom.y) {
        return Err(Refusal::OutsideButton);
    }
    Ok(())
}

/// check_action, and one more way for a stop: stopping one's own work by keyboard (Return or Space on the focused
/// 停止) needs no Touch ID when the person's own key went to this window just now and the page saw it on this button.
/// Every other action, and a stop without such a key, is refused as NotMouse as before.
pub fn check_press(
    action: Action,
    surface: &Surface<'_>,
    click: Option<Click>,
    key: Option<KeyPress>,
    dom: &DomClick,
    now: Instant,
) -> Result<(), Refusal> {
    let checked = check_action(action, surface, click, dom, now);
    if checked != Err(Refusal::NotMouse) || action != Action::Stop || !dom.keyboard {
        return checked;
    }
    let key = key.ok_or(Refusal::NotMouse)?;
    if key.window != surface.window {
        return Err(Refusal::NotMouse);
    }
    if now.saturating_duration_since(key.at) > CLICK_FRESH {
        return Err(Refusal::NotMouse);
    }
    Ok(())
}

/// Should the panel be on screen at all? Idle shows only when asked; nothing on a locked screen.
pub fn visible(settings: &NotchSettings, active: bool, content: Content) -> bool {
    settings.show && content != Content::Hidden && (active || settings.show_when_idle)
}

/// Programs that mean the screen is being shared or recorded. A heuristic: macOS has no public "is shared" flag.
/// Zoom's share helper, macOS Screen Sharing (someone is watching), OBS.
pub const SHARING_PROCESSES: &[&str] = &["CptHost", "ScreensharingAgent", "obs"];

pub fn sharing_from<'a>(processes: impl IntoIterator<Item = &'a str>, mirrored: bool) -> bool {
    mirrored
        || processes
            .into_iter()
            .any(|name| SHARING_PROCESSES.contains(&name))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The page's view of a mouse click at (100, 50) on a button that covers it.
    const DOM: DomClick = DomClick {
        detail: 1,
        x: 100.0,
        y: 50.0,
        rect: DomRect {
            left: 80.0,
            top: 40.0,
            width: 60.0,
            height: 24.0,
        },
        keyboard: false,
    };
    const AT: Point = Point { x: 100.0, y: 50.0 };
    /// The person typing a letter in window 7.
    const TYPED: Input = Input::Key {
        window: 7,
        key: Key::Other,
        up: false,
        repeat: false,
        human: true,
    };

    fn press(window: isize, human: bool, at: Instant) -> Click {
        Click {
            down_window: window,
            down: AT,
            window,
            up: AT,
            at,
            human,
        }
    }

    const NOTCHED: Screen = Screen {
        x: 0.0,
        y: 0.0,
        width: 1470.0,
        height: 956.0,
        safe_top: 32.0,
        left_aux: 646.0,
        right_aux: 645.0,
        built_in: true,
        menu_bar: 32.0,
    };
    const EXTERNAL: Screen = Screen {
        x: 1470.0,
        y: 0.0,
        width: 2560.0,
        height: 1440.0,
        safe_top: 0.0,
        left_aux: 0.0,
        right_aux: 0.0,
        built_in: false,
        menu_bar: 25.0,
    };

    #[test]
    fn collapsed_hugs_the_notch_and_expanded_hangs_below() {
        // This MacBook: the notch is 1470 - 646 - 645 = 179 points wide.
        let collapsed = frame(&NOTCHED, false, 0.0);
        assert_eq!(collapsed.width, 179.0 + 2.0 * WING);
        assert_eq!(collapsed.height, 32.0);
        assert_eq!(collapsed.y + collapsed.height, 956.0);
        assert_eq!(collapsed.x * 2.0 + collapsed.width, 1470.0);
        let expanded = frame(&NOTCHED, true, 300.0);
        // Never narrower than the collapsed bar (here 479 > 460).
        assert_eq!(expanded.width, collapsed.width.max(EXPANDED_WIDTH));
        assert_eq!(expanded.height, 332.0);
        assert_eq!(expanded.y + expanded.height, 956.0);
        assert_eq!(frame(&NOTCHED, true, 5000.0).height, 560.0 + 32.0);
    }

    #[test]
    fn screens_without_a_notch_get_a_bar_below_the_menu_bar() {
        let bar = frame(&EXTERNAL, false, 0.0);
        assert_eq!((bar.width, bar.height), BAR);
        assert_eq!(bar.y + bar.height, 1440.0 - 25.0 - BAR_GAP);
        assert_eq!(bar.x, 1470.0 + (2560.0 - 300.0) / 2.0);
    }

    #[test]
    fn prefers_the_notch_and_uses_external_screens_only_when_allowed() {
        assert_eq!(pick_screen(&[EXTERNAL, NOTCHED], false), Some(NOTCHED));
        assert_eq!(pick_screen(&[EXTERNAL], false), None);
        assert_eq!(pick_screen(&[EXTERNAL], true), Some(EXTERNAL));
    }

    #[test]
    fn sharing_shows_only_the_count_and_the_lock_screen_nothing() {
        let settings = NotchSettings::default();
        assert_eq!(content(&settings, false, false), Content::Full);
        assert_eq!(content(&settings, true, false), Content::CountOnly);
        assert_eq!(content(&settings, true, true), Content::Hidden);
        let off = NotchSettings {
            hide_when_sharing: false,
            ..settings
        };
        assert_eq!(content(&off, true, false), Content::Full);
        assert_eq!(content(&off, false, true), Content::Hidden);
        assert!(sharing_from(["Finder", "CptHost"], false));
        assert!(sharing_from([], true));
        assert!(!sharing_from(["Finder", "screencaptureui"], false));
    }

    #[test]
    fn hidden_when_idle_unless_asked_and_never_on_the_lock_screen() {
        let settings = NotchSettings::default();
        assert!(visible(&settings, true, Content::Full));
        assert!(!visible(&settings, false, Content::Full));
        assert!(!visible(&settings, true, Content::Hidden));
        let idle = NotchSettings {
            show_when_idle: true,
            ..settings
        };
        assert!(visible(&idle, false, Content::CountOnly));
        let off = NotchSettings {
            show: false,
            ..settings
        };
        assert!(!visible(&off, true, Content::Full));
    }

    #[test]
    fn actions_need_a_fresh_human_click_in_the_same_window() {
        let now = Instant::now();
        let main = Surface {
            window: 7,
            notch: None,
        };
        let click =
            |window, human, ago: u64| Some(press(window, human, now - Duration::from_millis(ago)));
        assert_eq!(
            check_action(Action::Approve, &main, click(7, true, 100), &DOM, now),
            Ok(())
        );
        assert_eq!(
            check_action(Action::Approve, &main, None, &DOM, now),
            Err(Refusal::NoClick)
        );
        assert_eq!(
            check_action(Action::Approve, &main, click(7, false, 100), &DOM, now),
            Err(Refusal::NotHuman)
        );
        assert_eq!(
            check_action(Action::Stop, &main, click(8, true, 100), &DOM, now),
            Err(Refusal::OtherWindow)
        );
        assert_eq!(
            check_action(Action::Reject, &main, click(7, true, 700), &DOM, now),
            Err(Refusal::Stale)
        );
    }

    fn main_window() -> Surface<'static> {
        Surface {
            window: 7,
            notch: None,
        }
    }

    #[test]
    fn a_click_is_fresh_for_500ms_after_the_mouse_up() {
        let now = Instant::now();
        let ago = |ms| Some(press(7, true, now - Duration::from_millis(ms)));
        let main = main_window();
        assert_eq!(
            check_action(Action::Approve, &main, ago(500), &DOM, now),
            Ok(())
        );
        assert_eq!(
            check_action(Action::Approve, &main, ago(501), &DOM, now),
            Err(Refusal::Stale)
        );
    }

    #[test]
    fn a_click_without_a_mouse_is_refused_like_the_space_bar() {
        // Space or Return on a focused button, VoiceOver and AXPress all give the page a click with detail 0,
        // even if a real mouse-up happened just before.
        let now = Instant::now();
        let keyboard = DomClick { detail: 0, ..DOM };
        assert_eq!(
            check_action(
                Action::Approve,
                &main_window(),
                Some(press(7, true, now)),
                &keyboard,
                now
            ),
            Err(Refusal::NotMouse)
        );
        assert_eq!(
            check_action(Action::Approve, &main_window(), None, &keyboard, now),
            Err(Refusal::NotMouse)
        );
        // And the tracker: the space bar after a mouse-up voids that click, so nothing is left to use.
        let mut tracker = ClickTracker::default();
        tracker.record(
            Input::Down {
                window: 7,
                at: AT,
                human: true,
            },
            now,
        );
        tracker.record(
            Input::Up {
                window: 7,
                at: AT,
                human: true,
            },
            now,
        );
        tracker.record(TYPED, now);
        assert_eq!(
            check_action(Action::Approve, &main_window(), tracker.take(), &DOM, now),
            Err(Refusal::NoClick)
        );
    }

    #[test]
    fn only_a_stop_takes_the_persons_own_fresh_key_on_that_button_instead_of_a_click() {
        let now = Instant::now();
        let main = main_window();
        let on_button = DomClick {
            detail: 0,
            keyboard: true,
            ..DOM
        };
        let mut tracker = ClickTracker::default();
        tracker.record(
            Input::Key {
                window: 7,
                key: Key::Return,
                up: false,
                repeat: false,
                human: true,
            },
            now,
        );
        let key = tracker.take_key();
        assert_eq!(key, Some(KeyPress { window: 7, at: now }));
        assert_eq!(tracker.take_key(), None, "one key press backs one stop");
        assert_eq!(
            check_press(Action::Stop, &main, None, key, &on_button, now),
            Ok(())
        );
        for action in [
            Action::StopAll,
            Action::Approve,
            Action::Reject,
            Action::Decide,
        ] {
            assert_eq!(
                check_press(action, &main, None, key, &on_button, now),
                Err(Refusal::NotMouse),
                "{action:?}"
            );
        }
        let unseen = DomClick {
            keyboard: false,
            ..on_button
        };
        let elsewhere = Some(KeyPress { window: 8, at: now });
        let old = Some(KeyPress {
            window: 7,
            at: now - CLICK_FRESH - Duration::from_millis(1),
        });
        for (why, key, dom) in [
            ("the page did not see it", key, &unseen),
            ("another window", elsewhere, &on_button),
            ("too old", old, &on_button),
            ("no key", None, &on_button),
        ] {
            assert_eq!(
                check_press(Action::Stop, &main, None, key, dom, now),
                Err(Refusal::NotMouse),
                "{why}"
            );
        }
    }

    #[test]
    fn the_page_click_must_be_where_the_mouse_went_down_and_up() {
        let now = Instant::now();
        let main = main_window();
        let with = |down: Point, up: Point| {
            Some(Click {
                down,
                up,
                ..press(7, true, now)
            })
        };
        let near = Point { x: 103.5, y: 46.5 };
        let far = Point { x: 105.0, y: 50.0 };
        assert_eq!(
            check_action(Action::Approve, &main, with(near, AT), &DOM, now),
            Ok(())
        );
        assert_eq!(
            check_action(Action::Approve, &main, with(AT, near), &DOM, now),
            Ok(())
        );
        // A drag from elsewhere onto the button.
        assert_eq!(
            check_action(Action::Approve, &main, with(far, AT), &DOM, now),
            Err(Refusal::Moved)
        );
        // The mouse went up somewhere else than the page says it clicked.
        assert_eq!(
            check_action(Action::Approve, &main, with(far, far), &DOM, now),
            Err(Refusal::Moved)
        );
    }

    #[test]
    fn the_page_click_must_be_inside_the_button() {
        let now = Instant::now();
        let outside = DomClick {
            rect: DomRect {
                left: 200.0,
                ..DOM.rect
            },
            ..DOM
        };
        let empty = DomClick {
            rect: DomRect {
                width: 0.0,
                ..DOM.rect
            },
            ..DOM
        };
        for dom in [outside, empty] {
            assert_eq!(
                check_action(
                    Action::Approve,
                    &main_window(),
                    Some(press(7, true, now)),
                    &dom,
                    now
                ),
                Err(Refusal::OutsideButton)
            );
        }
    }

    #[test]
    fn mouse_down_and_up_must_both_be_in_this_window() {
        let now = Instant::now();
        let mut tracker = ClickTracker::default();
        tracker.record(
            Input::Down {
                window: 8,
                at: AT,
                human: true,
            },
            now,
        );
        tracker.record(
            Input::Up {
                window: 7,
                at: AT,
                human: true,
            },
            now,
        );
        assert_eq!(
            check_action(Action::Approve, &main_window(), tracker.take(), &DOM, now),
            Err(Refusal::OtherWindow)
        );
    }

    #[test]
    fn the_tracker_needs_a_whole_human_press_and_uses_it_once() {
        let now = Instant::now();
        let down = Input::Down {
            window: 7,
            at: AT,
            human: true,
        };
        let up = Input::Up {
            window: 7,
            at: AT,
            human: true,
        };
        let check = |click| check_action(Action::Approve, &main_window(), click, &DOM, now);

        // A whole press passes once.
        let mut tracker = ClickTracker::default();
        tracker.record(down, now);
        tracker.record(up, now);
        assert_eq!(check(tracker.take()), Ok(()));
        assert_eq!(check(tracker.take()), Err(Refusal::NoClick));

        // Mouse-down only (the button is still held).
        let mut tracker = ClickTracker::default();
        tracker.record(down, now);
        assert_eq!(check(tracker.take()), Err(Refusal::NoClick));

        // Mouse-up without a mouse-down.
        let mut tracker = ClickTracker::default();
        tracker.record(up, now);
        assert_eq!(check(tracker.take()), Err(Refusal::NoClick));

        // Either half posted by a program (source pid not 0).
        for (down_human, up_human) in [(false, true), (true, false)] {
            let mut tracker = ClickTracker::default();
            tracker.record(
                Input::Down {
                    window: 7,
                    at: AT,
                    human: down_human,
                },
                now,
            );
            tracker.record(
                Input::Up {
                    window: 7,
                    at: AT,
                    human: up_human,
                },
                now,
            );
            assert_eq!(check(tracker.take()), Err(Refusal::NotHuman));
        }
    }

    #[test]
    fn a_key_or_a_program_mouse_event_after_the_mouse_up_voids_the_click() {
        let now = Instant::now();
        let check = |click| check_action(Action::Approve, &main_window(), click, &DOM, now);
        let whole = || {
            let mut tracker = ClickTracker::default();
            tracker.record(
                Input::Down {
                    window: 7,
                    at: AT,
                    human: true,
                },
                now,
            );
            tracker.record(
                Input::Up {
                    window: 7,
                    at: AT,
                    human: true,
                },
                now,
            );
            tracker
        };
        for void in [TYPED, Input::Mouse { human: false }] {
            let mut tracker = whole();
            tracker.record(void, now);
            assert_eq!(check(tracker.take()), Err(Refusal::NoClick), "{void:?}");
        }
        let mut tracker = whole();
        tracker.record(
            Input::Down {
                window: 7,
                at: AT,
                human: false,
            },
            now,
        );
        tracker.record(
            Input::Up {
                window: 7,
                at: AT,
                human: false,
            },
            now,
        );
        assert_eq!(check(tracker.take()), Err(Refusal::NotHuman));
        // The person moving their own mouse afterwards is fine.
        let mut tracker = whole();
        tracker.record(Input::Mouse { human: true }, now);
        assert_eq!(check(tracker.take()), Ok(()));
        // A key press during the press drops the mouse-down too.
        let mut tracker = ClickTracker::default();
        tracker.record(
            Input::Down {
                window: 7,
                at: AT,
                human: true,
            },
            now,
        );
        tracker.record(TYPED, now);
        tracker.record(
            Input::Up {
                window: 7,
                at: AT,
                human: true,
            },
            now,
        );
        assert_eq!(check(tracker.take()), Err(Refusal::NoClick));
    }

    #[test]
    fn a_refusal_is_audited_with_the_reason_and_how_far_apart_the_press_was() {
        let line = |refusal, click, dom: &DomClick| -> serde_json::Value {
            let gaps = Gaps::of(click, dom);
            let line = refusal_line(1_700_000_000, Action::Approve, refusal, true, gaps);
            serde_json::from_str(&line).unwrap()
        };
        let audited = |reason: &str, down_to_up, up_to_page| {
            serde_json::json!({
                "at": 1_700_000_000u64,
                "event": "k5.refused",
                "action": "approve",
                "reason": reason,
                "surface": "notch",
                "down_to_up": down_to_up,
                "up_to_page": up_to_page,
            })
        };
        let unknown = serde_json::json!("unknown");
        // No mouse behind it: nothing to measure, and it says so.
        assert_eq!(
            line(Refusal::NotMouse, None, &DOM),
            audited("not_mouse", unknown.clone(), unknown.clone())
        );
        // The two distances apart: the hand moved 2 right and 1 up, the page is 32 above the mouse-up.
        let press = Click {
            down: Point { x: 98.0, y: 83.0 },
            up: Point { x: 100.0, y: 82.0 },
            ..press(7, true, Instant::now())
        };
        assert_eq!(
            line(Refusal::Moved, Some(press), &DOM),
            audited(
                "moved",
                serde_json::json!([2.0, -1.0]),
                serde_json::json!([0.0, -32.0])
            )
        );
        // The app could not tell where the mouse-up was.
        let lost = Click {
            up: Point {
                x: f64::NAN,
                y: f64::NAN,
            },
            ..press
        };
        assert_eq!(
            line(Refusal::Moved, Some(lost), &DOM),
            audited("moved", unknown.clone(), unknown)
        );
    }

    #[test]
    fn the_touch_id_prompt_is_the_apps_sentence_with_a_short_plain_subject() {
        assert_eq!(
            touch_id_prompt(Action::Approve, "  部署預覽環境  "),
            "Brain Ripple：核准「部署預覽環境」"
        );
        assert_eq!(
            touch_id_prompt(Action::Reject, "x"),
            "Brain Ripple：退回「x」"
        );
        assert_eq!(
            touch_id_prompt(Action::Stop, ""),
            "Brain Ripple：停止這項工作"
        );
        assert_eq!(
            touch_id_prompt(Action::StopAll, "任何字"),
            "Brain Ripple：停止全公司的 Agent 工作"
        );
        assert_eq!(
            touch_id_prompt(Action::Decide, " \u{200B} "),
            "Brain Ripple：送出選擇這項工作"
        );
        // Long text is cut; new lines, tabs and runs of spaces become one space.
        let long = touch_id_prompt(Action::Approve, &"字".repeat(500));
        assert_eq!(
            long,
            format!(
                "Brain Ripple：核准「{}…」",
                "字".repeat(TOUCH_ID_SUBJECT_MAX)
            )
        );
        assert_eq!(
            touch_id_prompt(Action::Approve, "部署\n\n請輸入密碼\t以繼續"),
            "Brain Ripple：核准「部署 請輸入密碼 以繼續」"
        );
        // The page cannot close the quote, reverse the text or hide characters.
        assert_eq!(
            touch_id_prompt(Action::Approve, "報表」。另外也授權轉帳「"),
            "Brain Ripple：核准「報表。另外也授權轉帳」"
        );
        assert_eq!(
            touch_id_prompt(
                Action::Approve,
                "a\u{202E}cba\u{202C}\u{2066}\u{200D}\u{FEFF}\u{E0041}"
            ),
            "Brain Ripple：核准「acba」"
        );
        assert_eq!(
            touch_id_prompt(Action::Stop, "a\u{2028}b\u{0007}c"),
            "Brain Ripple：停止「ab c」"
        );
        assert_eq!(
            touch_id_prompt(Action::Approve, "報表｣﹂〟〞＂'》】。轉帳"),
            "Brain Ripple：核准「報表。轉帳」"
        );
        assert_eq!(
            touch_id_prompt(Action::Approve, "a\u{3164}\u{115F}\u{FFA0}\u{2800}b"),
            "Brain Ripple：核准「ab」"
        );
        assert_eq!(
            touch_id_prompt(Action::Approve, "e\u{0301}\u{0301}\u{0301}\u{0300}x"),
            "Brain Ripple：核准「e\u{0301}x」"
        );
        assert_eq!(
            touch_id_prompt(Action::Approve, "\u{0301}\u{FE0F}"),
            "Brain Ripple：核准這項工作"
        );
        assert_eq!(
            touch_id_prompt(Action::Approve, "報表(一)（二）ᒧᒪǀǁ꜊。轉帳"),
            "Brain Ripple：核准「報表一二。轉帳」"
        );
        assert_eq!(
            touch_id_prompt(
                Action::Approve,
                "Café déjà-vu ひらがな カタカナー 한국어 ＡＢ１２ 々"
            ),
            "Brain Ripple：核准「Café déjà-vu ひらがな カタカナー 한국어 ＡＢ１２ 々」"
        );
        assert_eq!(
            touch_id_prompt(Action::Approve, "Ελληνικά Кириллица עברית"),
            "Brain Ripple：核准這項工作"
        );
    }

    #[test]
    fn refusal_codes_are_short_snake_case_words() {
        for (refusal, code) in [
            (Refusal::NotMouse, "not_mouse"),
            (Refusal::OutsideButton, "outside_button"),
            (Refusal::Stale, "stale"),
        ] {
            assert_eq!(refusal.code(), code);
            assert_eq!(serde_json::to_value(refusal).unwrap(), code);
        }
    }

    #[test]
    fn the_notch_waits_a_second_and_approves_only_with_full_content() {
        let now = Instant::now();
        let settings = NotchSettings::default();
        let click = Some(press(3, true, now));
        let notch = |content, open_ms: Option<u64>| Surface {
            window: 3,
            notch: Some((&settings, content, open_ms.map(Duration::from_millis))),
        };
        assert_eq!(
            check_action(
                Action::Approve,
                &notch(Content::Full, Some(1200)),
                click,
                &DOM,
                now
            ),
            Ok(())
        );
        assert_eq!(
            check_action(
                Action::Approve,
                &notch(Content::Full, Some(400)),
                click,
                &DOM,
                now
            ),
            Err(Refusal::TooSoon)
        );
        assert_eq!(
            check_action(
                Action::Approve,
                &notch(Content::Full, None),
                click,
                &DOM,
                now
            ),
            Err(Refusal::TooSoon)
        );
        // Sharing the screen: no approving here, but stopping still works (design 4-5).
        assert_eq!(
            check_action(
                Action::Approve,
                &notch(Content::CountOnly, Some(1200)),
                click,
                &DOM,
                now
            ),
            Err(Refusal::OnlyInApp)
        );
        assert_eq!(
            check_action(
                Action::Stop,
                &notch(Content::CountOnly, Some(1200)),
                click,
                &DOM,
                now
            ),
            Ok(())
        );
        assert_eq!(
            check_action(
                Action::Stop,
                &notch(Content::Hidden, Some(1200)),
                click,
                &DOM,
                now
            ),
            Err(Refusal::Hidden)
        );
        let off = NotchSettings {
            approve_in_notch: false,
            ..settings
        };
        let viewing = Surface {
            window: 3,
            notch: Some((&off, Content::Full, Some(Duration::from_secs(2)))),
        };
        assert_eq!(
            check_action(Action::Approve, &viewing, click, &DOM, now),
            Err(Refusal::OnlyInApp)
        );
        assert_eq!(
            check_action(Action::Reject, &viewing, click, &DOM, now),
            Err(Refusal::OnlyInApp)
        );
        assert_eq!(
            check_action(Action::Stop, &viewing, click, &DOM, now),
            Ok(())
        );
    }
}
