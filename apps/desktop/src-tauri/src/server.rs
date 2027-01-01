use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::Path,
    process::{Command, Stdio},
};
use tauri::Url;

use crate::built_in_server::LOOPBACK;

pub const DESKTOP_PROTOCOL: u32 = 14;

pub const REMOTE_COMMANDS: &[&str] = &[
    "desktop_protocol",
    "desktop_login_start",
    "desktop_signed_out",
    "desktop_signed_in",
    "bridge_status",
    "bridge_connect",
    "engine_status",
    "engine_login",
    "engine_models",
    "desktop_settings",
    "keep_awake_suggested",
    "quit_request",
    "folders_list",
    "folders_saved",
    "folder_pick",
    "folder_add",
    "folder_update",
    "folder_revoke",
    "folder_log",
    "extensions_list",
    "extension_set",
    "mcp_change_ask",
    "mcp_change_sign",
    "mcp_change_done",
    "mcp_off_sent",
    "confirm_human_click",
    "confirm_with_touch_id",
    "desktop_key_new",
    "desktop_confirm",
    "this_bridge",
    // The buttons to take over and to give back are on the server's page; the app checks each press.
    "agent_browser_state",
    "agent_browser_press",
    "work_limits_get",
    "work_limits_set",
];

/// The server's origin, e.g. `https://brain.bell-tech.com`, from what the person typed (a trailing slash is fine).
pub fn origin(input: &str) -> Result<String, &'static str> {
    let input = input.trim();
    let url =
        Url::parse(input).map_err(|_| "請輸入完整網址，例如 https://brain.bell-tech.com。")?;
    let host = url.host_str().unwrap_or_default();
    if !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || host.is_empty()
        || !host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
    {
        return Err(
            "只能填伺服器的網址（例如 https://brain.bell-tech.com），不能有帳號、路徑或參數。",
        );
    }
    match url.scheme() {
        "https" => {}
        "http" if LOOPBACK.contains(&host) => {}
        _ => return Err("伺服器必須用 https；只有這台 Mac（localhost）可以用 http。"),
    }
    Ok(url.origin().ascii_serialization())
}

/// The name shown in the native title bar ①.
pub fn host_label(origin: &str) -> String {
    Url::parse(origin)
        .ok()
        .and_then(|url| {
            url.host_str().map(|host| match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_string(),
            })
        })
        .unwrap_or_default()
}

#[derive(Debug, PartialEq, Eq)]
pub enum Navigation {
    /// The app's own page (tauri://localhost, or the Vite server in development).
    BuiltIn,
    /// The window may show it.
    Allow,
    /// Opened in the system browser instead.
    External,
    /// Not opened anywhere (javascript:, file:, data: and the like).
    Deny,
}

pub fn same_site(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

pub fn navigation(url: &Url, server: Option<&str>, built_in: &[Url]) -> Navigation {
    let origin = url.origin().ascii_serialization();
    if built_in.iter().any(|page| same_site(page, url)) {
        return Navigation::BuiltIn;
    }
    if url.scheme() == "about" && url.path() == "blank" {
        return Navigation::Allow;
    }
    if server == Some(origin.as_str()) {
        return Navigation::Allow;
    }
    match url.scheme() {
        "https" | "http" | "mailto" => Navigation::External,
        _ => Navigation::Deny,
    }
}

pub fn throttle(
    last: &std::sync::Mutex<Option<std::time::Instant>>,
    gap: std::time::Duration,
) -> bool {
    let mut last = last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if last.is_some_and(|at| at.elapsed() < gap) {
        return false;
    }
    *last = Some(std::time::Instant::now());
    true
}

pub const HOME_PASS: std::time::Duration = std::time::Duration::from_secs(3);

/// ④ May the main window go to the app's own page? Always from the app's own page (reload); from any other page only
/// with a home pass the app set less than HOME_PASS ago.
pub fn may_go_home(away: bool, pass: Option<std::time::Instant>) -> bool {
    !away || pass.is_some_and(|at| at.elapsed() < HOME_PASS)
}

/// The saved server, kept apart from the behaviour settings (server.json next to desktop-settings.json).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct ServerSettings {
    pub url: Option<String>,
}

impl ServerSettings {
    /// A missing, unreadable or invalid file means no server yet; an invalid URL is never used.
    pub fn load(path: &Path) -> Self {
        let read: Self = fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            url: read.url.and_then(|url| origin(&url).ok()),
        }
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let temporary = path.with_extension("json.tmp");
        fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        fs::rename(temporary, path)
    }
}

/// ⑥ Is the server there? Its health check through its proxy (/healthz), 8 seconds at most. macOS's own curl, so
/// the app needs no HTTP library; only that origin's /healthz is fetched and the answer is not read.
pub fn reachable(origin: &str) -> bool {
    Command::new("/usr/bin/curl")
        .args([
            "-q",
            "--globoff",
            "-fsS",
            "-o",
            "/dev/null",
            "--max-time",
            "8",
            "--proto",
            "=https,http",
            "--",
        ])
        .arg(format!("{origin}/healthz"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins_are_https_or_this_mac_and_nothing_more() {
        assert_eq!(
            origin("https://brain.bell-tech.com").unwrap(),
            "https://brain.bell-tech.com"
        );
        assert_eq!(
            origin(" https://Brain.Bell-Tech.com/ ").unwrap(),
            "https://brain.bell-tech.com"
        );
        assert_eq!(
            origin("https://brain.example.com:8443").unwrap(),
            "https://brain.example.com:8443"
        );
        assert_eq!(
            origin("http://localhost:8080").unwrap(),
            "http://localhost:8080"
        );
        assert_eq!(
            origin("http://127.0.0.1:4310").unwrap(),
            "http://127.0.0.1:4310"
        );
        for bad in [
            "http://brain.bell-tech.com",
            "http://10.0.0.5",
            "ftp://brain.bell-tech.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:pw@brain.bell-tech.com",
            "https://brain.bell-tech.com/app",
            "https://brain.bell-tech.com/?next=x",
            "https://brain.bell-tech.com/#x",
            "brain.bell-tech.com",
            "https://*.bell-tech.com",
            "https://*",
            "http://[::1]:4310",
            "https://[2001:db8::1]",
            "",
        ] {
            assert!(origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_title_names_the_host() {
        assert_eq!(
            host_label("https://brain.bell-tech.com"),
            "brain.bell-tech.com"
        );
        assert_eq!(host_label("https://localhost:8443"), "localhost:8443");
    }

    #[test]
    fn the_window_stays_on_the_server_and_the_built_in_pages() {
        let server = Some("https://brain.bell-tech.com");
        let built_in = [Url::parse("tauri://localhost/").unwrap()];
        let go = |url: &str| navigation(&Url::parse(url).unwrap(), server, &built_in);
        assert_eq!(
            go("https://brain.bell-tech.com/api/auth/callback/google?code=x"),
            Navigation::Allow
        );
        assert_eq!(
            go("tauri://localhost/index.html#desktop"),
            Navigation::BuiltIn
        );
        assert_eq!(
            go("https://accounts.google.com/o/oauth2/v2/auth?client_id=x"),
            Navigation::External
        );
        assert_eq!(go("about:blank"), Navigation::Allow);
        // Another tauri:// host is not the app's page (tauri:// origins are opaque, so they are compared by parts).
        assert_eq!(go("tauri://evil/"), Navigation::Deny);
        assert_eq!(go("tauri://localhost:1/"), Navigation::Deny);
        // A look-alike, another port, plain http: never inside the window.
        assert_eq!(
            go("https://brain.bell-tech.com.evil.example/"),
            Navigation::External
        );
        assert_eq!(go("https://brain.bell-tech.com:444/"), Navigation::External);
        assert_eq!(go("http://brain.bell-tech.com/"), Navigation::External);
        assert_eq!(
            go("https://accounts.google.com.evil.example/"),
            Navigation::External
        );
        assert_eq!(go("http://accounts.google.com/"), Navigation::External);
        assert_eq!(go("https://github.com/KAIERROR"), Navigation::External);
        assert_eq!(go("mailto:someone@example.com"), Navigation::External);
        assert_eq!(go("file:///etc/passwd"), Navigation::Deny);
        assert_eq!(go("javascript:alert(1)"), Navigation::Deny);
        // No server chosen yet: only the built-in pages.
        let none = |url: &str| navigation(&Url::parse(url).unwrap(), None, &built_in);
        assert_eq!(none("https://brain.bell-tech.com/"), Navigation::External);
    }

    #[test]
    fn the_servers_page_gets_only_the_listed_commands() {
        let build = include_str!("../build.rs");
        let local = include_str!("../capabilities/local.json");
        for command in REMOTE_COMMANDS {
            assert!(
                build.contains(&format!("\"{command}\"")),
                "{command} is not an app command"
            );
            assert!(
                local.contains(&format!("\"allow-{}\"", command.replace('_', "-"))),
                "{command}"
            );
        }
        // Writing settings, choosing the server and anything that would hand it a URL: built-in page only.
        for local_only in [
            "set_desktop_settings",
            "set_server_url",
            "server_connection",
            "connect_retry",
            "bridge_disconnect",
            "bridge_kept",
            "bridge_blocked",
            "computer_use_get",
            "computer_use_set",
            "computer_use_active",
            "open_system_settings",
        ] {
            assert!(build.contains(&format!("\"{local_only}\"")));
            assert!(!REMOTE_COMMANDS.contains(&local_only), "{local_only}");
        }
        assert!(
            !local.contains("\"remote\""),
            "the local capability must not reach remote pages"
        );
        for remote in [
            "work_limits_get",
            "work_limits_set",
            "desktop_key_new",
            "desktop_confirm",
            "this_bridge",
        ] {
            assert!(REMOTE_COMMANDS.contains(&remote), "{remote}");
        }
        for remote in ["folders_list", "folders_saved", "folder_revoke"] {
            assert!(REMOTE_COMMANDS.contains(&remote), "{remote}");
        }
        for remote in [
            "extensions_list",
            "extension_set",
            "mcp_change_ask",
            "mcp_change_sign",
            "mcp_change_done",
            "mcp_off_sent",
        ] {
            assert!(REMOTE_COMMANDS.contains(&remote), "{remote}");
        }
        // The notch commands answer only the notch window; the server's capability is for the main window.
        assert!(!REMOTE_COMMANDS
            .iter()
            .any(|command| command.starts_with("notch_")));
        let conf = include_str!("../tauri.conf.json");
        assert!(
            conf.contains("\"frame-ancestors\": \"'none'\""),
            "tauri.conf.json CSP must keep frame-ancestors 'none'"
        );
    }

    #[test]
    fn only_the_app_sends_the_window_home_and_only_just_now() {
        let now = std::time::Instant::now();
        assert!(may_go_home(false, None), "reloading the app's own page");
        assert!(
            !may_go_home(true, None),
            "a server page sending the window home"
        );
        assert!(may_go_home(true, Some(now)), "the app's own go_home");
        let old = now
            .checked_sub(HOME_PASS + std::time::Duration::from_millis(1))
            .unwrap();
        assert!(
            !may_go_home(true, Some(old)),
            "a pass left over from earlier"
        );
    }

    #[test]
    fn outside_effects_are_spaced_out() {
        let last = std::sync::Mutex::new(None);
        let gap = std::time::Duration::from_millis(200);
        assert!(throttle(&last, gap));
        assert!(!throttle(&last, gap));
        std::thread::sleep(gap);
        assert!(throttle(&last, gap));
    }

    #[test]
    fn a_saved_server_must_still_be_valid() {
        let dir = std::env::temp_dir().join(format!("br-server-{}", std::process::id()));
        let path = dir.join("server.json");
        ServerSettings {
            url: Some("https://brain.bell-tech.com".into()),
        }
        .save(&path)
        .unwrap();
        assert_eq!(
            ServerSettings::load(&path).url.as_deref(),
            Some("https://brain.bell-tech.com")
        );
        fs::write(&path, r#"{"url":"http://evil.example"}"#).unwrap();
        assert_eq!(ServerSettings::load(&path).url, None);
        fs::write(&path, "not json").unwrap();
        assert_eq!(ServerSettings::load(&path), ServerSettings::default());
        fs::remove_dir_all(dir).unwrap();
    }
}
