//! keep the computer awake so schedules can run on it (they run only on the owner's own Bridge).
//! Uses the `keepawake` crate (MIT): an IOPM "prevent idle sleep" assertion; the screen may still sleep.
//! On battery the assertion is dropped unless the owner chose "also on battery". Checked every minute.
use crate::settings::DesktopSettings;
use std::{process::Command, sync::Mutex};

/// `pmset -g ps` says which power source is in use: "Now drawing from 'Battery Power'" or "'AC Power'".
pub fn on_battery(pmset_output: &str) -> bool {
    pmset_output
        .lines()
        .next()
        .is_some_and(|line| line.contains("'Battery Power'"))
}

pub fn should_hold(settings: &DesktopSettings, on_battery: bool) -> bool {
    settings.keep_awake && (!on_battery || settings.keep_awake_on_battery)
}

fn power_on_battery() -> bool {
    Command::new("/usr/bin/pmset")
        .args(["-g", "ps"])
        .output()
        .map(|output| on_battery(&String::from_utf8_lossy(&output.stdout)))
        .unwrap_or(false)
}

#[derive(Default)]
pub struct Awake {
    guard: Mutex<Option<keepawake::KeepAwake>>,
}

impl Awake {
    /// Takes or releases the assertion to match the settings and the power source. Returns whether it is held.
    pub fn refresh(&self, settings: &DesktopSettings) -> bool {
        let hold = should_hold(settings, settings.keep_awake && power_on_battery());
        let mut guard = self
            .guard
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if hold && guard.is_none() {
            *guard = keepawake::Builder::default()
                .idle(true)
                .reason("Brain Ripple 保持喚醒，讓排程能在這台電腦上執行")
                .app_name("Brain Ripple")
                .app_reverse_domain("com.belltech.brainripple")
                .create()
                .ok();
        } else if !hold {
            *guard = None;
        }
        guard.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::{on_battery, should_hold};
    use crate::settings::DesktopSettings;

    #[cfg(target_os = "macos")]
    #[test]
    fn takes_and_releases_a_real_power_assertion() {
        use super::Awake;
        let assertions = || {
            let output = std::process::Command::new("/usr/bin/pmset")
                .args(["-g", "assertions"])
                .output()
                .unwrap();
            // This test process's own "prevent idle sleep" line (the name may be escaped in pmset's output).
            let me = format!("pid {}(", std::process::id());
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .any(|line| line.contains(&me) && line.contains("PreventUserIdleSystemSleep"))
        };
        let awake = Awake::default();
        let on = DesktopSettings {
            keep_awake: true,
            keep_awake_on_battery: true,
            ..DesktopSettings::default()
        };
        assert!(awake.refresh(&on));
        assert!(assertions());
        assert!(!awake.refresh(&DesktopSettings::default()));
        assert!(!assertions());
    }

    #[test]
    fn reads_the_power_source() {
        assert!(on_battery(
            "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging"
        ));
        assert!(!on_battery(
            "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged"
        ));
        assert!(!on_battery(""));
    }

    #[test]
    fn holds_only_when_on_and_on_battery_only_if_chosen() {
        let off = DesktopSettings::default();
        assert!(!should_hold(&off, false));
        let on = DesktopSettings {
            keep_awake: true,
            ..DesktopSettings::default()
        };
        assert!(should_hold(&on, false));
        assert!(!should_hold(&on, true));
        let battery = DesktopSettings {
            keep_awake_on_battery: true,
            ..on
        };
        assert!(should_hold(&battery, true));
    }
}
