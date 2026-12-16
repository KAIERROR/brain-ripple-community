use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path};

/// "按住 ⌘Q 才退出": while work runs (default), always, or never.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HoldToQuit {
    #[default]
    WhenBusy,
    Always,
    Never,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct DesktopSettings {
    pub launch_at_login: bool,
    pub restore_workspace: bool,
    pub hold_to_quit: HoldToQuit,
    pub menu_bar: bool,
    pub keep_awake: bool,
    pub keep_awake_on_battery: bool,
    pub notch: NotchSettings,
}

/// 瀏海狀態 (design 4-6). The lock screen is fixed: never content, never actions.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct NotchSettings {
    /// 在瀏海顯示 Agent 狀態 (screens without a notch get a bar at the top centre).
    pub show: bool,
    /// 空閒時也顯示.
    pub show_when_idle: bool,
    /// 在外接螢幕顯示.
    pub external_displays: bool,
    /// 可以直接在瀏海核准; off leaves view, stop and open the app.
    pub approve_in_notch: bool,
    /// 分享或錄製螢幕時隱藏內容 (count only).
    pub hide_when_sharing: bool,
}

impl Default for NotchSettings {
    fn default() -> Self {
        Self {
            show: true,
            show_when_idle: false,
            external_displays: false,
            approve_in_notch: true,
            hide_when_sharing: true,
        }
    }
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            launch_at_login: false,
            restore_workspace: true,
            hold_to_quit: HoldToQuit::WhenBusy,
            menu_bar: true,
            keep_awake: false,
            keep_awake_on_battery: false,
            notch: NotchSettings::default(),
        }
    }
}

impl DesktopSettings {
    /// Missing or unreadable settings fall back to the defaults; nothing else is read from the file.
    pub fn load(path: &Path) -> Self {
        fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    /// Written to a temporary file first, then renamed, so a crash never leaves half a file.
    pub fn save(&self, path: &Path) -> io::Result<()> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let temporary = path.with_extension("json.tmp");
        fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        fs::rename(temporary, path)
    }

    /// Suggest turning keep-awake on once the owner has schedules (they run only on this computer).
    pub fn suggest_keep_awake(&self, has_schedules: bool) -> bool {
        has_schedules && !self.keep_awake
    }
}

#[cfg(test)]
mod tests {
    use super::{DesktopSettings, HoldToQuit};

    #[test]
    fn defaults_follow_the_desktop_spec() {
        let settings = DesktopSettings::default();
        assert!(!settings.launch_at_login);
        assert!(settings.restore_workspace);
        assert_eq!(settings.hold_to_quit, HoldToQuit::WhenBusy);
        assert!(settings.menu_bar);
        assert!(!settings.keep_awake);
        assert!(!settings.keep_awake_on_battery);
        let notch = settings.notch;
        assert!(notch.show && !notch.show_when_idle && !notch.external_displays);
        assert!(notch.approve_in_notch && notch.hide_when_sharing);
    }

    #[test]
    fn saves_loads_and_falls_back_to_defaults() {
        let dir = std::env::temp_dir().join(format!("br-desktop-settings-{}", std::process::id()));
        let path = dir.join("desktop-settings.json");
        assert_eq!(DesktopSettings::load(&path), DesktopSettings::default());
        let changed = DesktopSettings {
            keep_awake: true,
            launch_at_login: true,
            ..DesktopSettings::default()
        };
        changed.save(&path).unwrap();
        assert_eq!(DesktopSettings::load(&path), changed);
        std::fs::write(&path, b"{\"keep_awake\": true, \"unknown\": 1}").unwrap();
        assert_eq!(DesktopSettings::load(&path), DesktopSettings::default());
        std::fs::write(&path, b"{\"menu_bar\": false}").unwrap();
        assert!(!DesktopSettings::load(&path).menu_bar);
        assert_eq!(
            DesktopSettings::load(&path).hold_to_quit,
            HoldToQuit::WhenBusy
        );
        std::fs::write(&path, b"{\"notch\": {\"show_when_idle\": true}}").unwrap();
        let loaded = DesktopSettings::load(&path);
        assert!(loaded.notch.show_when_idle && loaded.notch.hide_when_sharing);
        std::fs::write(&path, b"{\"hold_to_quit\": \"always\"}").unwrap();
        assert_eq!(
            DesktopSettings::load(&path).hold_to_quit,
            HoldToQuit::Always
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn suggests_keep_awake_only_with_schedules_and_when_off() {
        let off = DesktopSettings::default();
        assert!(off.suggest_keep_awake(true));
        assert!(!off.suggest_keep_awake(false));
        let on = DesktopSettings {
            keep_awake: true,
            ..off
        };
        assert!(!on.suggest_keep_awake(true));
    }
}
