//! while work is running, quitting needs ⌘Q held down; otherwise ⌘Q quits at once.
//! The app menu's Quit item has no ⌘Q shortcut, so the key reaches the page, where `quit-hold.js` times the hold
//! and calls `quit_request`. Logging out or shutting down is never blocked.
//! Reference: CopilotKit/openbot `desktop/src-tauri/src/main.rs` (`macos_quit`) and `quit-shortcut.js`, MIT.
use crate::settings::HoldToQuit;
use serde::Serialize;

/// How long ⌘Q must be held while work runs.
pub const HOLD_MS: u64 = 1000;

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum QuitDecision {
    Quit,
    /// Keep holding ⌘Q; `running` tasks would be stopped.
    Hold {
        running: usize,
        hold_ms: u64,
    },
}

pub fn decide(running: usize, mode: HoldToQuit, held: bool) -> QuitDecision {
    let needs_hold = match mode {
        HoldToQuit::Never => false,
        HoldToQuit::Always => true,
        HoldToQuit::WhenBusy => running > 0,
    };
    if !needs_hold || held {
        QuitDecision::Quit
    } else {
        QuitDecision::Hold {
            running,
            hold_ms: HOLD_MS,
        }
    }
}

/// Injected into every page of the app (see lib.rs). Holds ⌘Q, shows how many tasks would stop.
pub const HOLD_SCRIPT: &str = include_str!("quit-hold.js");

#[cfg(test)]
mod tests {
    use super::{decide, QuitDecision, HOLD_MS};
    use crate::settings::HoldToQuit::{Always, Never, WhenBusy};

    #[test]
    fn quits_at_once_without_work_or_when_the_setting_is_off() {
        assert_eq!(decide(0, WhenBusy, false), QuitDecision::Quit);
        assert_eq!(decide(3, Never, false), QuitDecision::Quit);
    }

    #[test]
    fn always_means_hold_even_without_work() {
        assert_eq!(
            decide(0, Always, false),
            QuitDecision::Hold {
                running: 0,
                hold_ms: HOLD_MS
            }
        );
    }

    #[test]
    fn needs_a_held_key_while_work_runs() {
        assert_eq!(
            decide(2, WhenBusy, false),
            QuitDecision::Hold {
                running: 2,
                hold_ms: HOLD_MS
            }
        );
        assert_eq!(decide(2, WhenBusy, true), QuitDecision::Quit);
    }

    #[test]
    fn the_page_script_listens_for_command_q_and_its_release() {
        let script = super::HOLD_SCRIPT;
        assert!(script.contains("event.metaKey"));
        assert!(script.contains("keyup"));
        assert!(script.contains("quit_request"));
    }
}
