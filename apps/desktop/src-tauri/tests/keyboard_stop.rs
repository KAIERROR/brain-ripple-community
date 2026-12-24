//! Stopping one's own work by keyboard (Return or Space on the focused 停止) needs no Touch ID, and nothing else does:
//! the app's side, src/notch.rs (check_press and the key tracker). No window is opened; the checks feed the tracker
//! made-up inputs. It prints "✓ name" or "✖ name" for each check, also to the file WINDOW_TEST_REPORT names
//! (scripts/mutation-check.mjs reads that one), and fails when any check does.

// notch.rs allows dead_code itself off macOS; naming it twice there is refused.
#[cfg_attr(target_os = "macos", allow(dead_code))]
#[allow(unused_imports)]
#[path = "../src/notch.rs"]
mod notch;
#[allow(dead_code, unused_imports)]
#[path = "../src/settings.rs"]
mod settings;

use notch::{
    check_press, touch_id_prompt, Action, ClickTracker, DomClick, DomRect, Input, Key, Point,
    Refusal, Surface,
};
use std::time::{Duration, Instant};

const WINDOW: isize = 7;
/// The page's view of Return or Space on the focused button: no mouse (detail 0), and the page saw the person's own key
/// on this button.
const KEYBOARD: DomClick = DomClick {
    detail: 0,
    x: 100.0,
    y: 50.0,
    rect: DomRect {
        left: 80.0,
        top: 40.0,
        width: 60.0,
        height: 24.0,
    },
    keyboard: true,
};
const NOW: Duration = Duration::ZERO;
const LOST: Result<(), Refusal> = Err(Refusal::NotMouse);

fn key(key: Key, up: bool, human: bool) -> Input {
    Input::Key {
        window: WINDOW,
        key,
        up,
        repeat: false,
        human,
    }
}
const RETURN: Input = Input::Key {
    window: WINDOW,
    key: Key::Return,
    up: false,
    repeat: false,
    human: true,
};

fn fed(inputs: &[Input], at: Instant) -> ClickTracker {
    let mut tracker = ClickTracker::default();
    for input in inputs {
        tracker.record(*input, at);
    }
    tracker
}

fn check(
    action: Action,
    tracker: &mut ClickTracker,
    at: Instant,
    later: Duration,
    dom: &DomClick,
) -> Result<(), Refusal> {
    let surface = Surface {
        window: WINDOW,
        notch: None,
    };
    check_press(
        action,
        &surface,
        tracker.take(),
        tracker.take_key(),
        dom,
        at + later,
    )
}

/// What the app answers for `action`, pressed `later` after these inputs.
fn answer(
    action: Action,
    inputs: &[Input],
    later: Duration,
    dom: &DomClick,
) -> Result<(), Refusal> {
    let at = Instant::now();
    check(action, &mut fed(inputs, at), at, later, dom)
}

/// Each check: a name, and whether it held (with what was seen when it did not).
fn checks() -> Vec<(&'static str, Result<(), String>)> {
    let same = |seen: Result<(), Refusal>, want: Result<(), Refusal>, what: &str| {
        if seen == want {
            Ok(())
        } else {
            Err(format!("{what}: {seen:?}, want {want:?}"))
        }
    };
    let all =
        |results: Vec<Result<(), String>>| results.into_iter().collect::<Result<(), String>>();
    vec![
        (
            "a stop by the person's own Return or Space needs no Touch ID",
            all(vec![
                same(
                    answer(Action::Stop, &[RETURN], NOW, &KEYBOARD),
                    Ok(()),
                    "Return",
                ),
                same(
                    answer(
                        Action::Stop,
                        &[key(Key::Space, false, true), key(Key::Space, true, true)],
                        NOW,
                        &KEYBOARD,
                    ),
                    Ok(()),
                    "Space let go",
                ),
                same(
                    answer(
                        Action::Stop,
                        &[key(Key::Space, false, true)],
                        NOW,
                        &KEYBOARD,
                    ),
                    LOST,
                    "Space still held",
                ),
            ]),
        ),
        (
            "a key a program sent never stops without Touch ID",
            all(vec![
                same(
                    answer(
                        Action::Stop,
                        &[key(Key::Return, false, false)],
                        NOW,
                        &KEYBOARD,
                    ),
                    LOST,
                    "Return from a program",
                ),
                same(
                    answer(
                        Action::Stop,
                        &[key(Key::Space, true, false)],
                        NOW,
                        &KEYBOARD,
                    ),
                    LOST,
                    "Space from a program",
                ),
            ]),
        ),
        (
            "anything a program sends after the person's key voids it",
            all(vec![
                same(
                    answer(
                        Action::Stop,
                        &[RETURN, Input::Mouse { human: false }],
                        NOW,
                        &KEYBOARD,
                    ),
                    LOST,
                    "a mouse move from a program",
                ),
                same(
                    answer(
                        Action::Stop,
                        &[
                            RETURN,
                            Input::Down {
                                window: WINDOW,
                                at: Point { x: 100.0, y: 50.0 },
                                human: false,
                            },
                        ],
                        NOW,
                        &KEYBOARD,
                    ),
                    LOST,
                    "a mouse-down from a program",
                ),
                same(
                    answer(
                        Action::Stop,
                        &[RETURN, key(Key::Other, false, false)],
                        NOW,
                        &KEYBOARD,
                    ),
                    LOST,
                    "a key from a program",
                ),
            ]),
        ),
        (
            "a key older than half a second does not stop",
            all(vec![
                same(
                    answer(
                        Action::Stop,
                        &[RETURN],
                        Duration::from_millis(500),
                        &KEYBOARD,
                    ),
                    Ok(()),
                    "500 ms",
                ),
                same(
                    answer(
                        Action::Stop,
                        &[RETURN],
                        Duration::from_millis(501),
                        &KEYBOARD,
                    ),
                    LOST,
                    "501 ms",
                ),
            ]),
        ),
        (
            "a key in another window does not stop",
            same(
                answer(
                    Action::Stop,
                    &[Input::Key {
                        window: WINDOW + 1,
                        key: Key::Return,
                        up: false,
                        repeat: false,
                        human: true,
                    }],
                    NOW,
                    &KEYBOARD,
                ),
                LOST,
                "Return in window 8",
            ),
        ),
        (
            "a held key that repeats does not stop",
            same(
                answer(
                    Action::Stop,
                    &[Input::Key {
                        window: WINDOW,
                        key: Key::Return,
                        up: false,
                        repeat: true,
                        human: true,
                    }],
                    NOW,
                    &KEYBOARD,
                ),
                LOST,
                "a repeated Return",
            ),
        ),
        (
            "a letter or Return let go does not stop",
            all(vec![
                same(
                    answer(
                        Action::Stop,
                        &[key(Key::Other, false, true)],
                        NOW,
                        &KEYBOARD,
                    ),
                    LOST,
                    "a letter",
                ),
                same(
                    answer(
                        Action::Stop,
                        &[key(Key::Return, true, true)],
                        NOW,
                        &KEYBOARD,
                    ),
                    LOST,
                    "Return let go",
                ),
            ]),
        ),
        (
            "when the page did not see the key on this button a stop asks Touch ID",
            same(
                answer(
                    Action::Stop,
                    &[RETURN],
                    NOW,
                    &DomClick {
                        keyboard: false,
                        ..KEYBOARD
                    },
                ),
                LOST,
                "keyboard: false",
            ),
        ),
        (
            "taking over the Agent's browser by keyboard still asks Touch ID",
            {
                // 接手 is checked as a stop (src/signing.rs browser_button). src/computer_use_app.rs
                // agent_browser_press clears what the page says about the key before the check.
                let source = include_str!("../src/computer_use_app.rs");
                let command = source
                    .split("pub async fn agent_browser_press(")
                    .nth(1)
                    .and_then(|rest| rest.split("\n}\n").next())
                    .unwrap_or_default();
                let flat: String = command.split_whitespace().collect();
                if flat.contains("click:DomClick{keyboard:false,..input.click}") {
                    same(
                        answer(
                            Action::Stop,
                            &[RETURN],
                            NOW,
                            &DomClick {
                                keyboard: false,
                                ..KEYBOARD
                            },
                        ),
                        LOST,
                        "a fresh Return with keyboard: true from the page",
                    )
                } else {
                    Err("agent_browser_press passes the page's keyboard flag on".into())
                }
            },
        ),
        (
            "rejecting, approving, choosing or stopping everyone by keyboard still asks Touch ID",
            all([
                Action::Reject,
                Action::Approve,
                Action::Decide,
                Action::StopAll,
            ]
            .into_iter()
            .map(|action| {
                same(
                    answer(action, &[RETURN], NOW, &KEYBOARD),
                    LOST,
                    format!("{action:?}").as_str(),
                )
            })
            .collect()),
        ),
        ("one key press backs one stop only", {
            let at = Instant::now();
            let mut tracker = fed(&[RETURN], at);
            all(vec![
                same(
                    check(Action::Stop, &mut tracker, at, NOW, &KEYBOARD),
                    Ok(()),
                    "first",
                ),
                same(
                    check(Action::Stop, &mut tracker, at, NOW, &KEYBOARD),
                    LOST,
                    "second",
                ),
            ])
        }),
        (
            "stopping everyone still works while Computer Use runs",
            if Action::StopAll.waits_for_computer_use() || Action::Stop.waits_for_computer_use() {
                Err("a stop waits for Computer Use".into())
            } else {
                Ok(())
            },
        ),
        (
            "the Touch ID prompt for stopping everyone says so",
            match touch_id_prompt(Action::StopAll, "") {
                prompt if prompt == "Brain Ripple：停止全公司的 Agent 工作" => Ok(()),
                prompt => Err(prompt),
            },
        ),
    ]
}

fn main() {
    let mut lines = String::new();
    let mut failed = false;
    for (name, result) in checks() {
        let mark = match result {
            Ok(()) => "✓",
            Err(why) => {
                println!("    {why}");
                failed = true;
                "✖"
            }
        };
        println!("{mark} {name}");
        lines.push_str(&format!("{mark} {name}\n"));
    }
    if let Some(report) = std::env::var_os("WINDOW_TEST_REPORT") {
        std::fs::write(report, lines).expect("the report could not be written");
    }
    if failed {
        std::process::exit(1);
    }
}
