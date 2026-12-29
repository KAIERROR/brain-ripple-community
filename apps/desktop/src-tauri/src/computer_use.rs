use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::Path,
    time::{Duration, Instant},
};

pub const LINE_PREFIX: &str = "COMPUTER_USE ";
pub const ACTIVE_EVENT: &str = "computer-use://active";
/// Contract `computerUseHoldMs`.
pub const HOLD: Duration = Duration::from_millis(1500);
/// Brain Ripple's own bundle id (K-5): never a Computer Use target.
pub const BRAIN_RIPPLE: &str = "com.belltech.brainripple";
/// Keychains and password managers, our own vault helper included, whatever the settings say; the same
/// list the Bridge refuses (apps/bridge/src/computer-use.ts).
pub const PASSWORD_APPS: &[(&str, &str)] = &[
    ("com.apple.keychainaccess", "鑰匙圈存取"),
    ("com.apple.Passwords", "密碼"),
    ("com.agilebits.onepassword7", "1Password 7"),
    ("com.1password.1password", "1Password"),
    ("com.bitwarden.desktop", "Bitwarden"),
    ("com.lastpass.LastPass", "LastPass"),
    ("com.dashlane.Dashlane", "Dashlane"),
    ("org.keepassxc.keepassxc", "KeePassXC"),
    ("com.enpass.Enpass", "Enpass"),
    ("com.belltech.brainripple.vault", "Brain Ripple 密碼庫"),
];

// ---- While a step runs -----------------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct Active {
    pub active: bool,
    pub agent_name: Option<String>,
    pub app: Option<String>,
}

fn short(text: Option<String>, max: usize) -> Option<String> {
    text.map(|text| text.chars().filter(|c| !c.is_control()).take(max).collect())
}

pub const KEY_MISMATCH_LINE: &str = "DESKTOP_KEY_MISMATCH";
/// App → page: `{ repair_needed: bool }` when that changes (also `this_bridge().repair_needed`).
pub const REPAIR_EVENT: &str = "desktop-key://repair-needed";

/// What a Bridge stdout line means for Computer Use.
#[derive(Debug, PartialEq, Eq)]
pub enum BridgeLine {
    Step(Active),
    KeyMismatch,
}

pub fn parse_bridge_line(line: &str) -> Option<BridgeLine> {
    if line.trim_end_matches('\r') == KEY_MISMATCH_LINE {
        return Some(BridgeLine::KeyMismatch);
    }
    parse_line(line).map(BridgeLine::Step)
}

/// What the person and the Bridge see while a re-pairing is needed, or in a build that can't run Computer Use yet:
/// the switch reads as off.
pub fn forced_off(mut settings: Settings, off: bool) -> Settings {
    if off {
        settings.status.enabled = false;
    }
    settings
}

/// What this build can do: without Computer Use (`supported` false) the switch stays off and the page hides the
/// permission section.
pub fn for_build(mut settings: Settings, supported: bool) -> Settings {
    settings.status.supported = supported;
    forced_off(settings, !supported)
}

pub fn may_open_settings(supported: bool) -> Result<(), &'static str> {
    if supported {
        Ok(())
    } else {
        Err("unsupported")
    }
}

pub const TRUSTED_EXECUTABLES: bool = false;

pub fn supported_in_this_build(debug: bool) -> bool {
    debug || TRUSTED_EXECUTABLES
}

/// The switch can't be turned on in a build without Computer Use (desktopError `unsupported`: the page shows
/// 「這個版本還不支援」). Turning it off, and every other change, still works.
pub fn check_build(update: &Update, supported: bool) -> Result<(), &'static str> {
    if update.enabled == Some(true) && !supported {
        return Err("unsupported");
    }
    Ok(())
}

/// While this Mac needs to be paired again the switch can't be turned on: the person turns it on, and confirms it, after
/// pairing. Turning it off, and every other change, still works.
pub fn check_pairing(update: &Update, repair_needed: bool) -> Result<(), &'static str> {
    if update.enabled == Some(true) && repair_needed {
        return Err("refused");
    }
    Ok(())
}

/// A `COMPUTER_USE` line → the Bridge's state. Not that prefix: None. The prefix with an unreadable body counts as
/// running (fail closed) until the next readable line.
pub fn parse_line(line: &str) -> Option<Active> {
    let json = line.strip_prefix(LINE_PREFIX)?;
    let Ok(active) = serde_json::from_str::<Active>(json.trim()) else {
        return Some(Active {
            active: true,
            agent_name: None,
            app: None,
        });
    };
    Some(Active {
        active: active.active,
        agent_name: short(active.agent_name, 100),
        app: short(active.app, 255),
    })
}

/// What Rust knows about Computer Use right now.
#[derive(Default, Debug)]
pub struct Tracker {
    /// The last state the Bridge reported (names kept for display during the hold).
    last: Active,
    /// When the last step ended (or the Bridge went away).
    ended_at: Option<Instant>,
}

impl Tracker {
    /// A line from the Bridge.
    pub fn report(&mut self, next: Active, now: Instant) {
        if next.active {
            self.ended_at = None;
            self.last = next;
        } else if self.last.active {
            self.ended_at = Some(now);
            self.last.active = false;
        }
    }

    /// The Bridge exited or its output closed: whatever it was doing ends now, and the hold still applies.
    pub fn bridge_gone(&mut self, now: Instant) {
        self.report(Active::default(), now);
    }

    /// Approve and decide clicks are refused while this is true.
    pub fn blocking(&self, now: Instant) -> bool {
        self.last.active
            || self
                .ended_at
                .is_some_and(|ended| now.saturating_duration_since(ended) < HOLD)
    }

    /// For the page (`computer_use_active`, `computer-use://active`): running through the hold.
    pub fn view(&self, now: Instant) -> Active {
        if self.blocking(now) {
            Active {
                active: true,
                ..self.last.clone()
            }
        } else {
            Active::default()
        }
    }
}

// ---- Settings --------------------------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Browser {
    /// The agent's own browser profile (cua-driver `browser_prepare`, profile `isolated_named`). Default (README
    /// decision 6).
    #[default]
    AgentProfile,
    /// The person's everyday browser, with its sign-ins.
    MyBrowser,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AppDecision {
    Ask,
    Allow,
    Deny,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Fixed {
    BrainRipple,
    Passwords,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AppEntry {
    pub bundle_id: String,
    pub name: String,
    pub decision: AppDecision,
}

/// What the person chose (kept on this Mac).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct Prefs {
    pub enabled: bool,
    pub browser: Browser,
    pub apps: Vec<AppEntry>,
}

/// Contract `macPermission`; `unknown` counts as not granted.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    Granted,
    NotGranted,
}

impl Permission {
    pub fn of(granted: bool) -> Self {
        if granted {
            Permission::Granted
        } else {
            Permission::NotGranted
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub screen_recording: Permission,
    pub accessibility: Permission,
    pub enabled: bool,
    pub browser: Browser,
    pub supported: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct AppRow {
    pub bundle_id: String,
    pub name: String,
    pub decision: AppDecision,
    pub fixed: Option<Fixed>,
}

/// Contract `computerUseSettings`: what the page shows and what the Bridge reads.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    pub status: Status,
    pub apps: Vec<AppRow>,
}

/// Contract `computerUseUpdate`.
#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct Update {
    pub enabled: Option<bool>,
    pub browser: Option<Browser>,
    pub app: Option<AppChange>,
    #[serde(default)]
    pub click: Option<crate::notch::DomClick>,
}

impl Update {
    pub fn widens(&self) -> bool {
        self.enabled == Some(true)
            || self.browser == Some(Browser::MyBrowser)
            || self
                .app
                .as_ref()
                .is_some_and(|change| change.decision == AppDecision::Allow)
    }
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct AppChange {
    pub bundle_id: String,
    pub decision: AppDecision,
}

pub fn fixed_of(bundle_id: &str) -> Option<Fixed> {
    if bundle_id == BRAIN_RIPPLE {
        Some(Fixed::BrainRipple)
    } else if PASSWORD_APPS.iter().any(|(id, _)| *id == bundle_id) {
        Some(Fixed::Passwords)
    } else {
        None
    }
}

/// A bundle id as macOS writes them (or "browser" for all browsers).
pub fn valid_bundle_id(id: &str) -> bool {
    (1..=255).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
}

impl Prefs {
    /// Anything unreadable falls back to the defaults (off, every app asks).
    pub fn from_bytes(bytes: Option<&[u8]>) -> Self {
        bytes
            .and_then(|bytes| serde_json::from_slice(bytes).ok())
            .unwrap_or_default()
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }

    /// The full view: the person's choices, the browser row, and the fixed rows. The switch reads as off while a
    /// permission is missing.
    pub fn settings(&self, screen_recording: bool, accessibility: bool) -> Settings {
        let mut apps = vec![AppRow {
            bundle_id: "browser".into(),
            name: "瀏覽器".into(),
            decision: self
                .apps
                .iter()
                .find(|entry| entry.bundle_id == "browser")
                .map_or(AppDecision::Ask, |entry| entry.decision),
            fixed: None,
        }];
        apps.extend(
            self.apps
                .iter()
                .filter(|entry| {
                    entry.bundle_id != "browser" && fixed_of(&entry.bundle_id).is_none()
                })
                .map(|entry| AppRow {
                    bundle_id: entry.bundle_id.clone(),
                    name: entry.name.clone(),
                    decision: entry.decision,
                    fixed: None,
                }),
        );
        apps.push(AppRow {
            bundle_id: BRAIN_RIPPLE.into(),
            name: "Brain Ripple".into(),
            decision: AppDecision::Deny,
            fixed: Some(Fixed::BrainRipple),
        });
        apps.extend(PASSWORD_APPS.iter().map(|(id, name)| AppRow {
            bundle_id: (*id).into(),
            name: (*name).into(),
            decision: AppDecision::Deny,
            fixed: Some(Fixed::Passwords),
        }));
        Settings {
            status: Status {
                screen_recording: Permission::of(screen_recording),
                accessibility: Permission::of(accessibility),
                enabled: self.enabled && screen_recording && accessibility,
                browser: self.browser,
                supported: false,
            },
            apps,
        }
    }

    /// Apply one change. `name_of` finds an app's name from its bundle id. Refusals are contract `desktopError` codes.
    pub fn apply(
        &mut self,
        update: Update,
        permissions: (bool, bool),
        name_of: impl Fn(&str) -> Option<String>,
    ) -> Result<(), &'static str> {
        if let Some(enabled) = update.enabled {
            if enabled && !(permissions.0 && permissions.1) {
                return Err("no_permission");
            }
            self.enabled = enabled;
        }
        if let Some(browser) = update.browser {
            self.browser = browser;
        }
        if let Some(change) = update.app {
            if !valid_bundle_id(&change.bundle_id) {
                return Err("invalid");
            }
            if fixed_of(&change.bundle_id).is_some() {
                return Err("refused");
            }
            let name = if change.bundle_id == "browser" {
                "瀏覽器".to_string()
            } else {
                name_of(&change.bundle_id).ok_or("not_found")?
            };
            self.apps
                .retain(|entry| entry.bundle_id != change.bundle_id);
            self.apps.push(AppEntry {
                bundle_id: change.bundle_id,
                name,
                decision: change.decision,
            });
        }
        Ok(())
    }
}

/// How long the Bridge trusts a settings file after it was signed. The app signs a fresh one every
/// `BRIDGE_FILE_REFRESH`, so an old copy put back by another process stops counting within this window.
pub const BRIDGE_FILE_MAX_AGE: Duration = Duration::from_secs(120);
pub const BRIDGE_FILE_REFRESH: Duration = Duration::from_secs(30);
const BRIDGE_FILE_VERSION: &str = "brain-ripple/computer-use-settings/v1";
// A missed refresh or two must not make a running app's file look stale to the Bridge.
const _: () = assert!(BRIDGE_FILE_REFRESH.as_secs() * 3 <= BRIDGE_FILE_MAX_AGE.as_secs());

/// What `--computer-use-settings` points at: `{"payload": "<JSON text>", "signature": "<desktopProof>"}`.
/// - payload = `{"settings": computerUseSettings, "bridge_id": "brg_…", "issued_at_ms": <unix ms>}` as text;
/// - signature = Ed25519 (this app's desktop key) over `brain-ripple/computer-use-settings/v1\n` + payload.
///
/// The Bridge checks the signature with the public key from stdin (bridgeStdinIdentity), that bridge_id is its own
/// and that issued_at_ms is at most BRIDGE_FILE_MAX_AGE old; anything else counts as Computer Use off.
pub fn bridge_file(
    settings: &Settings,
    bridge_id: &str,
    issued_at_ms: u128,
    sign: impl Fn(&str) -> String,
) -> Vec<u8> {
    let payload = serde_json::json!({
        "settings": settings,
        "bridge_id": bridge_id,
        "issued_at_ms": issued_at_ms as u64,
    })
    .to_string();
    let signature = sign(&bridge_file_message(&payload));
    serde_json::to_vec(&serde_json::json!({ "payload": payload, "signature": signature }))
        .unwrap_or_default()
}

pub fn bridge_file_message(payload: &str) -> String {
    format!("{BRIDGE_FILE_VERSION}\n{payload}")
}

/// Written to a new temporary file with mode 600 first, then renamed over the old one, so the Bridge never reads
/// half a file and only this user can read it (contract computerUseSettingsFile). Renaming replaces a symlink rather
/// than following it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let temporary = path.with_extension("json.tmp");
    match fs::remove_file(&temporary) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(temporary, path)
}

pub fn next_issued_at(now_ms: u128, last_ms: u128) -> u128 {
    now_ms.max(last_ms + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bridge_file_is_written_for_this_user_only() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dir = std::env::temp_dir().join(format!("br-cu-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("computer-use.json");
        fs::create_dir_all(&dir).unwrap();
        // A loose leftover temporary file and a symlink in place of the file are both replaced, not reused.
        fs::write(path.with_extension("json.tmp"), b"old").unwrap();
        fs::set_permissions(
            path.with_extension("json.tmp"),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        std::os::unix::fs::symlink(dir.join("elsewhere"), &path).unwrap();
        write_atomic(&path, b"{}").unwrap();
        let metadata = fs::symlink_metadata(&path).unwrap();
        assert!(metadata.file_type().is_file());
        assert_eq!(metadata.mode() & 0o777, 0o600);
        assert_eq!(fs::read(&path).unwrap(), b"{}");
        assert!(!dir.join("elsewhere").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn issued_at_only_moves_forward() {
        assert_eq!(next_issued_at(1_000, 0), 1_000);
        assert_eq!(next_issued_at(1_000, 1_000), 1_001);
        assert_eq!(next_issued_at(900, 1_000), 1_001);
    }

    #[test]
    fn a_key_mismatch_line_turns_computer_use_off_until_repaired() {
        assert_eq!(
            parse_bridge_line("DESKTOP_KEY_MISMATCH"),
            Some(BridgeLine::KeyMismatch)
        );
        assert_eq!(
            parse_bridge_line("DESKTOP_KEY_MISMATCH\r"),
            Some(BridgeLine::KeyMismatch)
        );
        // Only the bare line counts.
        assert_eq!(parse_bridge_line("DESKTOP_KEY_MISMATCH abc"), None);
        assert_eq!(parse_bridge_line(" DESKTOP_KEY_MISMATCH"), None);
        assert!(matches!(
            parse_bridge_line(r#"COMPUTER_USE {"active":false,"agent_name":null,"app":null}"#),
            Some(BridgeLine::Step(Active { active: false, .. }))
        ));
        let mut prefs = Prefs::default();
        prefs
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
        assert!(forced_off(prefs.settings(true, true), false).status.enabled);
        assert!(!forced_off(prefs.settings(true, true), true).status.enabled);
    }

    #[test]
    fn only_turning_the_switch_on_waits_for_a_new_pairing() {
        let on = Update {
            enabled: Some(true),
            ..Update::default()
        };
        assert_eq!(check_pairing(&on, true), Err("refused"));
        assert_eq!(check_pairing(&on, false), Ok(()));
        let others = [
            Update {
                enabled: Some(false),
                ..Update::default()
            },
            Update {
                browser: Some(Browser::MyBrowser),
                ..Update::default()
            },
            Update {
                app: Some(AppChange {
                    bundle_id: "com.apple.mail".into(),
                    decision: AppDecision::Allow,
                }),
                ..Update::default()
            },
        ];
        for update in others {
            assert_eq!(check_pairing(&update, true), Ok(()), "{update:?}");
        }
    }

    #[test]
    fn a_release_build_cant_turn_computer_use_on_until_s5d_05b() {
        let on = Update {
            enabled: Some(true),
            browser: None,
            app: None,
            click: None,
        };
        let off = Update {
            enabled: Some(false),
            browser: None,
            app: None,
            click: None,
        };
        assert!(!supported_in_this_build(false));
        assert!(supported_in_this_build(true));
        assert_eq!(check_build(&on, false), Err("unsupported"));
        assert_eq!(check_build(&off, false), Ok(()));
        assert_eq!(check_build(&on, true), Ok(()));
        let mut prefs = Prefs::default();
        prefs.apply(on, (true, true), |_| None).unwrap();
        assert!(
            !forced_off(prefs.settings(true, true), !supported_in_this_build(false))
                .status
                .enabled
        );
        let release = for_build(prefs.settings(true, true), supported_in_this_build(false));
        assert!(!release.status.supported && !release.status.enabled);
        assert_eq!(may_open_settings(false), Err("unsupported"));
        let debug = for_build(prefs.settings(true, true), supported_in_this_build(true));
        assert!(debug.status.supported && debug.status.enabled);
        assert_eq!(may_open_settings(true), Ok(()));
        // Fail closed: settings the app hasn't checked against the build say unsupported.
        assert!(!prefs.settings(true, true).status.supported);
    }

    #[test]
    fn reads_lines_and_fails_closed() {
        assert_eq!(parse_line("BRIDGE_STATUS {\"running\":1}"), None);
        let on =
            parse_line(r#"COMPUTER_USE {"active":true,"agent_name":"研究助理","app":"Safari"}"#)
                .unwrap();
        assert_eq!(
            on,
            Active {
                active: true,
                agent_name: Some("研究助理".into()),
                app: Some("Safari".into())
            }
        );
        let off =
            parse_line(r#"COMPUTER_USE {"active":false,"agent_name":null,"app":null}"#).unwrap();
        assert!(!off.active);
        assert!(parse_line("COMPUTER_USE nope").unwrap().active);
        let long = format!(
            r#"COMPUTER_USE {{"active":true,"agent_name":"{}","app":"a\nb"}}"#,
            "x".repeat(300)
        );
        let long = parse_line(&long).unwrap();
        assert_eq!(long.agent_name.unwrap().chars().count(), 100);
        assert_eq!(long.app.as_deref(), Some("ab"));
    }

    #[test]
    fn running_holds_for_a_moment_after_each_step_and_when_the_bridge_goes() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        assert!(!tracker.blocking(start));
        tracker.report(
            parse_line(r#"COMPUTER_USE {"active":true,"agent_name":"A","app":"Safari"}"#).unwrap(),
            start,
        );
        assert!(tracker.blocking(start + Duration::from_secs(600)));
        let ended = start + Duration::from_secs(1);
        tracker.report(Active::default(), ended);
        assert!(tracker.blocking(ended + Duration::from_millis(1499)));
        assert_eq!(tracker.view(ended).app.as_deref(), Some("Safari"));
        assert!(!tracker.blocking(ended + HOLD));
        assert_eq!(tracker.view(ended + HOLD), Active::default());
        // An idle report does not start a hold; a Bridge that goes away mid-step does.
        tracker.report(Active::default(), ended + Duration::from_secs(5));
        assert!(!tracker.blocking(ended + Duration::from_secs(5)));
        let again = start + Duration::from_secs(10);
        tracker.report(
            parse_line(r#"COMPUTER_USE {"active":true,"agent_name":null,"app":null}"#).unwrap(),
            again,
        );
        tracker.bridge_gone(again);
        assert!(tracker.blocking(again + Duration::from_millis(1000)));
        assert!(!tracker.blocking(again + HOLD));
    }

    #[test]
    fn settings_keep_fixed_apps_closed_and_the_switch_behind_permissions() {
        let mut prefs = Prefs::default();
        let name_of = |id: &str| (id == "com.apple.Safari").then(|| "Safari".to_string());
        assert_eq!(
            prefs.apply(
                Update {
                    enabled: Some(true),
                    ..Update::default()
                },
                (true, false),
                name_of
            ),
            Err("no_permission")
        );
        prefs
            .apply(
                Update {
                    enabled: Some(true),
                    ..Update::default()
                },
                (true, true),
                name_of,
            )
            .unwrap();
        let change = |id: &str, decision| Update {
            app: Some(AppChange {
                bundle_id: id.into(),
                decision,
            }),
            ..Update::default()
        };
        prefs
            .apply(
                change("com.apple.Safari", AppDecision::Allow),
                (true, true),
                name_of,
            )
            .unwrap();
        prefs
            .apply(
                change("com.apple.Safari", AppDecision::Deny),
                (true, true),
                name_of,
            )
            .unwrap();
        prefs
            .apply(change("browser", AppDecision::Allow), (true, true), name_of)
            .unwrap();
        assert!(prefs
            .apply(
                change(BRAIN_RIPPLE, AppDecision::Allow),
                (true, true),
                name_of
            )
            .is_err());
        assert!(prefs
            .apply(
                change("com.1password.1password", AppDecision::Allow),
                (true, true),
                name_of
            )
            .is_err());
        assert!(prefs
            .apply(
                change("com.example.missing", AppDecision::Allow),
                (true, true),
                name_of
            )
            .is_err());
        assert!(prefs
            .apply(change("bad id", AppDecision::Allow), (true, true), name_of)
            .is_err());
        // Grants live on the service now: an old page's revoke is refused as an unknown field.
        assert!(serde_json::from_str::<Update>(r#"{"revoke_grant_id":"grt_abcd"}"#).is_err());

        let view = prefs.settings(true, true);
        assert!(view.status.enabled);
        assert_eq!(view.status.browser, Browser::AgentProfile);
        assert_eq!(view.apps[0].bundle_id, "browser");
        assert_eq!(view.apps[0].decision, AppDecision::Allow);
        let safari = view
            .apps
            .iter()
            .find(|row| row.bundle_id == "com.apple.Safari")
            .unwrap();
        assert_eq!((safari.decision, safari.fixed), (AppDecision::Deny, None));
        assert!(view
            .apps
            .iter()
            .any(|row| row.fixed == Some(Fixed::BrainRipple)));
        assert_eq!(
            view.apps
                .iter()
                .filter(|row| row.fixed == Some(Fixed::Passwords))
                .count(),
            PASSWORD_APPS.len()
        );
        // A permission taken away turns the switch off for the Bridge too.
        assert!(!prefs.settings(true, false).status.enabled);
        let json = serde_json::to_value(prefs.settings(false, true)).unwrap();
        assert_eq!(json["status"]["screen_recording"], "not_granted");
        assert_eq!(json["status"]["browser"], "agent_profile");
        assert!(json.get("grants").is_none());
    }

    /// the app's list and the Bridge's list (apps/bridge/src/computer-use.ts) are the same, and both have our
    /// own vault helper: an Agent never reads or clicks its windows.
    #[test]
    fn the_bridge_refuses_the_same_password_apps() {
        let bridge = include_str!("../../../bridge/src/computer-use.ts");
        let list = bridge.split("passwordApps: readonly string[] = [").nth(1);
        let list = list.unwrap().split("];").next().unwrap();
        let code: String = list
            .lines()
            .map(|line| line.split("//").next().unwrap_or_default())
            .collect();
        let mut theirs: Vec<&str> = code.split('\'').skip(1).step_by(2).collect();
        let mut ours: Vec<&str> = PASSWORD_APPS.iter().map(|(id, _)| *id).collect();
        theirs.sort_unstable();
        ours.sort_unstable();
        assert_eq!(theirs, ours);
        assert!(ours.contains(&"com.belltech.brainripple.vault"));
    }

    /// No setting opens it: the app refuses the change, and a stored 「允許」 is not used either.
    #[test]
    fn no_setting_lets_an_agent_use_the_vault_helper() {
        let id = "com.belltech.brainripple.vault";
        assert_eq!(fixed_of(id), Some(Fixed::Passwords));
        let update: Update = serde_json::from_value(serde_json::json!({
            "app": { "bundle_id": id, "decision": "allow" },
        }))
        .unwrap();
        let mut prefs = Prefs::default();
        let name_of = |_: &str| Some("Brain Ripple".to_string());
        assert_eq!(prefs.apply(update, (true, true), name_of), Err("refused"));
        prefs.apps.push(AppEntry {
            bundle_id: id.into(),
            name: "Brain Ripple".into(),
            decision: AppDecision::Allow,
        });
        let sent = prefs.settings(true, true).apps;
        let rows: Vec<_> = sent.iter().filter(|row| row.bundle_id == id).collect();
        assert!(!rows.is_empty());
        for row in rows {
            assert_eq!(
                (row.decision, row.fixed),
                (AppDecision::Deny, Some(Fixed::Passwords))
            );
        }
    }

    #[test]
    fn prefs_round_trip_and_fall_back_to_off() {
        let prefs = Prefs {
            enabled: true,
            browser: Browser::MyBrowser,
            apps: vec![AppEntry {
                bundle_id: "com.apple.Safari".into(),
                name: "Safari".into(),
                decision: AppDecision::Allow,
            }],
        };
        assert_eq!(Prefs::from_bytes(Some(&prefs.to_bytes())), prefs);
        assert_eq!(Prefs::from_bytes(None), Prefs::default());
        assert_eq!(
            Prefs::from_bytes(Some(b"{\"enabled\": true, \"extra\": 1}")),
            Prefs::default()
        );
    }

    #[test]
    fn the_bridge_file_is_signed_and_any_change_breaks_it() {
        use ed25519_dalek::{Signature, Signer, SigningKey, Verifier};
        let key = SigningKey::from_bytes(&[9; 32]);
        let sign =
            |message: &str| crate::desktop_key::base64url(&key.sign(message.as_bytes()).to_bytes());
        let settings = Prefs::default().settings(true, true);
        let file: serde_json::Value =
            serde_json::from_slice(&bridge_file(&settings, "brg_abc", 1_765_000_000_000, sign))
                .unwrap();
        let payload = file["payload"].as_str().unwrap();
        let inner: serde_json::Value = serde_json::from_str(payload).unwrap();
        assert_eq!(inner["bridge_id"], "brg_abc");
        assert_eq!(inner["issued_at_ms"], 1_765_000_000_000u64);
        assert_eq!(inner["settings"]["status"]["enabled"], false);
        let signature = file["signature"].as_str().unwrap();
        assert_eq!(signature.len(), 86);
        let decode = |text: &str| {
            let bytes = base64_decode(text);
            Signature::from_slice(&bytes).unwrap()
        };
        let verifying = key.verifying_key();
        assert!(verifying
            .verify(bridge_file_message(payload).as_bytes(), &decode(signature))
            .is_ok());
        // Every app set to allow by another program: the signature no longer matches.
        let tampered = payload.replace("\"ask\"", "\"allow\"");
        assert_ne!(tampered, payload);
        assert!(verifying
            .verify(
                bridge_file_message(&tampered).as_bytes(),
                &decode(signature)
            )
            .is_err());
    }

    fn base64_decode(text: &str) -> Vec<u8> {
        let value = |byte: u8| match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' => 62,
            _ => 63,
        };
        let bits: Vec<u8> = text.bytes().map(value).collect();
        bits.chunks(4)
            .flat_map(|chunk| {
                let n = chunk
                    .iter()
                    .enumerate()
                    .fold(0u32, |n, (i, v)| n | u32::from(*v) << (18 - 6 * i));
                (0..chunk.len() - 1).map(move |i| (n >> (16 - 8 * i) & 0xff) as u8)
            })
            .collect()
    }
}
