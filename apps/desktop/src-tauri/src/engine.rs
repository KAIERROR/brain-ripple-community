use crate::spawn::{self, Launch, Program};
use serde::Serialize;
use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::Manager;

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Claude,
    Codex,
}

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Missing,
    SignedOut,
    Personal,
    Company,
    ApiKey,
    Unsigned,
}

/// Anthropic PBC and OpenAI's Developer ID Team IDs (the Bridge checks the same: claude-exec.ts, codex.ts).
pub const ANTHROPIC_TEAM: &str = "Q6L2SF6YDW";
pub const OPENAI_TEAM: &str = "2DC432GLL2";

/// A Developer ID Application certificate of `team`, chained to Apple (same requirement as the Bridge's).
fn developer_id_requirement(team: &str) -> String {
    format!(
        "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and \
         certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"{team}\""
    )
}

/// True when `path` is signed with `team`'s Developer ID and has the hardened runtime. Runs only Apple's codesign.
pub fn signed_by(path: &Path, team: &str) -> bool {
    let verified = Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict"])
        .arg(format!("-R={}", developer_id_requirement(team)))
        .arg(path)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if !verified {
        return false;
    }
    let Ok(details) = Command::new("/usr/bin/codesign")
        .arg("-dv")
        .arg(path)
        .env_clear()
        .stdin(Stdio::null())
        .output()
    else {
        return false;
    };
    let details = String::from_utf8_lossy(&details.stderr);
    let runtime = details.lines().any(|line| {
        line.split_once("flags=0x")
            .and_then(|(_, rest)| {
                rest.split_once('(')
                    .and_then(|(_, flags)| flags.split_once(')'))
            })
            .is_some_and(|(flags, _)| flags.split(',').any(|flag| flag == "runtime"))
    });
    runtime
        && details
            .lines()
            .any(|line| line == format!("TeamIdentifier={team}"))
}

/// Which program the app may run for an engine.
#[derive(Debug, PartialEq)]
pub enum Found {
    Missing,
    Unsigned,
    Ok(PathBuf),
}

pub fn resolve(
    engine: Engine,
    trusted: bool,
    on_path: impl Fn(&str) -> Option<PathBuf>,
    bundled_codex: Option<PathBuf>,
    signed: impl Fn(&Path, &str) -> bool,
) -> Found {
    let (found, team) = match engine {
        Engine::Claude => (on_path("claude"), ANTHROPIC_TEAM),
        Engine::Codex if trusted => (bundled_codex.filter(|file| file.is_file()), OPENAI_TEAM),
        Engine::Codex => (on_path("codex"), OPENAI_TEAM),
    };
    let Some(found) = found else {
        return Found::Missing;
    };
    if !trusted {
        return Found::Ok(found);
    }
    // The file the check saw is the file that runs (no symlink swapped in between).
    let Ok(real) = found.canonicalize() else {
        return Found::Missing;
    };
    if signed(&real, team) {
        Found::Ok(real)
    } else {
        Found::Unsigned
    }
}

const ENGINE_ENV: &[&str] = &[
    "HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TERM",
];

/// The environment of an engine check: the keys above, PATH from crate::shell_path, HOME from the account.
fn engine_env() -> Vec<(OsString, OsString)> {
    let mut vars: Vec<(OsString, OsString)> = ENGINE_ENV
        .iter()
        .filter(|key| !matches!(**key, "PATH" | "HOME"))
        .filter_map(|key| env::var_os(key).map(|value| (OsString::from(key), value)))
        .collect();
    vars.push(("PATH".into(), crate::shell_path::path().clone()));
    vars.push(("HOME".into(), crate::user_home().into_os_string()));
    vars
}

impl Engine {
    fn executable(self, app: &tauri::AppHandle) -> Found {
        let trusted = !cfg!(debug_assertions);
        let bundled_codex = app
            .path()
            .resource_dir()
            .ok()
            .map(|dir| dir.join("codex/codex"))
            .filter(|file| file.is_file());
        let bundled_codex = match (self, trusted) {
            (Engine::Codex, true) => bundled_codex.and_then(|file| {
                let runtime = crate::runtime::runtime_dir(&app.path().app_data_dir().ok()?);
                crate::runtime::install(&file, "codex", &runtime).ok()
            }),
            _ => bundled_codex,
        };
        resolve(
            self,
            trusted,
            crate::shell_path::find,
            bundled_codex,
            signed_by,
        )
    }

    fn status_args(self) -> [&'static str; 2] {
        match self {
            Self::Claude => ["auth", "status"],
            Self::Codex => ["login", "status"],
        }
    }

    fn login_args(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["auth", "login"],
            Self::Codex => &["login"],
        }
    }

    fn parse_status(self, success: bool, stdout: &[u8], stderr: &[u8]) -> Status {
        match self {
            Self::Claude => {
                let Ok(value) = serde_json::from_slice::<serde_json::Value>(stdout) else {
                    return Status::SignedOut;
                };
                let method = value["authMethod"].as_str();
                let provider = value["apiProvider"].as_str();
                if matches!(method, Some("console" | "apiKey" | "api_key"))
                    || provider.is_some_and(|provider| provider != "firstParty")
                {
                    return Status::ApiKey;
                }
                if !success || value["loggedIn"].as_bool() != Some(true) {
                    return Status::SignedOut;
                }
                if method != Some("claude.ai") {
                    return Status::ApiKey;
                }
                match value["subscriptionType"].as_str() {
                    Some("team" | "enterprise") => Status::Company,
                    _ => Status::Personal,
                }
            }
            Self::Codex => {
                let reports = [stdout, stderr].map(String::from_utf8_lossy);
                if success
                    && reports.iter().any(|report| {
                        report
                            .lines()
                            .any(|line| line.trim() == "Logged in using ChatGPT")
                    })
                {
                    Status::Personal
                } else if reports.iter().any(|report| {
                    report
                        .lines()
                        .any(|line| line.trim().starts_with("Logged in using an API key"))
                }) {
                    Status::ApiKey
                } else {
                    Status::SignedOut
                }
            }
        }
    }
}

#[tauri::command]
pub async fn engine_status(app: tauri::AppHandle, engine: Engine) -> Result<Status, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let executable = match engine.executable(&app) {
            Found::Missing => return Ok(Status::Missing),
            Found::Unsigned => return Ok(Status::Unsigned),
            Found::Ok(executable) => executable,
        };
        let mut launch = Launch::new(Program::EngineCheck, &executable);
        launch.args = engine.status_args().map(OsString::from).to_vec();
        launch.env = engine_env();
        let (status, stdout, stderr) = spawn::output(launch).map_err(|_| "無法檢查登入狀態。")?;
        Ok(engine.parse_status(status.success(), &stdout, &stderr))
    })
    .await
    .map_err(|_| "無法檢查登入狀態。")?
}

static LAST_LOGIN: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

#[tauri::command]
pub async fn engine_login(app: tauri::AppHandle, engine: Engine) -> Result<(), &'static str> {
    if !crate::server::throttle(&LAST_LOGIN, std::time::Duration::from_secs(5)) {
        return Err("剛剛已開啟終端機，請稍候再試。");
    }
    tauri::async_runtime::spawn_blocking(move || {
        let executable = match engine.executable(&app) {
            Found::Ok(executable) => executable,
            Found::Missing => return Err("請先安裝官方 CLI。"),
            Found::Unsigned => return Err("這不是官方簽章的版本，請用官方安裝程式重新安裝。"),
        };
        // Only the enum selects a command. AppleScript quotes every argument before passing it to Terminal.
        let script = r#"on run argv
set commandText to "/usr/bin/env -i"
repeat with argument in argv
  set commandText to commandText & " " & quoted form of (contents of argument)
end repeat
tell application "Terminal"
  do script commandText
  activate
end tell
end run"#;
        let mut launch = Launch::new(Program::EngineCheck, Path::new("/usr/bin/osascript"));
        launch.args = ["-e", script, "--"].map(OsString::from).to_vec();
        launch.args.extend(ENGINE_ENV.iter().filter_map(|key| {
            let value = if *key == "PATH" {
                Some(crate::shell_path::path().clone())
            } else {
                env::var_os(key)
            };
            value.map(|value| {
                let mut assignment = OsString::from(format!("{key}="));
                assignment.push(value);
                assignment
            })
        }));
        launch.args.push(executable.into_os_string());
        launch
            .args
            .extend(engine.login_args().iter().map(OsString::from));
        launch.env = engine_env();
        let (status, _, _) = spawn::output(launch).map_err(|_| "無法開啟終端機。")?;
        if status.success() {
            Ok(())
        } else {
            Err("無法開啟終端機。你可以在終端機執行畫面上的指令。")
        }
    })
    .await
    .map_err(|_| "無法開啟終端機。")?
}

#[tauri::command]
pub fn engine_models(engine: Engine) -> &'static [&'static str] {
    match engine {
        Engine::Claude => &["sonnet", "opus"],
        Engine::Codex => &["gpt-5.6-sol"],
    }
}

#[cfg(test)]
mod tests {
    use super::{resolve, Engine, Found, Status, OPENAI_TEAM};
    #[cfg(target_os = "macos")]
    use super::{signed_by, ANTHROPIC_TEAM};
    use std::path::{Path, PathBuf};

    #[test]
    fn a_release_build_runs_only_signed_engines_and_codex_from_the_app() {
        let dir = std::env::temp_dir().join(format!("br-engine-resolve-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let claude = dir.join("claude");
        let codex = dir.join("codex");
        let bundled = dir.join("bundled-codex");
        for file in [&claude, &codex, &bundled] {
            std::fs::write(file, "#!/bin/sh\n").unwrap();
        }
        let path = |name: &str| Some(dir.join(name));
        let real = |file: &PathBuf| file.canonicalize().unwrap();
        let yes = |_: &Path, _: &str| true;
        let no = |_: &Path, _: &str| false;
        // Release: checked before running; Codex only from the app, with OpenAI's Team ID.
        assert_eq!(
            resolve(Engine::Claude, true, path, None, yes),
            Found::Ok(real(&claude))
        );
        assert_eq!(
            resolve(Engine::Claude, true, path, None, no),
            Found::Unsigned
        );
        let teams = std::cell::RefCell::new(Vec::new());
        let record = |file: &Path, team: &str| {
            teams
                .borrow_mut()
                .push((file.to_path_buf(), team.to_string()));
            true
        };
        assert_eq!(
            resolve(Engine::Codex, true, path, Some(bundled.clone()), record),
            Found::Ok(real(&bundled))
        );
        assert_eq!(
            teams.borrow().as_slice(),
            &[(real(&bundled), OPENAI_TEAM.to_string())]
        );
        assert_eq!(
            resolve(Engine::Codex, true, path, None, yes),
            Found::Missing
        );
        assert_eq!(
            resolve(Engine::Codex, true, path, Some(dir.join("absent")), yes),
            Found::Missing
        );
        // Debug: PATH as before, nothing checked.
        let never = |_: &Path, _: &str| panic!("a debug build checks nothing");
        assert_eq!(
            resolve(Engine::Codex, false, path, Some(bundled.clone()), never),
            Found::Ok(codex.clone())
        );
        assert_eq!(
            resolve(Engine::Claude, false, path, None, never),
            Found::Ok(claude.clone())
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn signed_by_refuses_scripts_apple_and_ad_hoc_binaries() {
        assert!(!signed_by(Path::new("/bin/ls"), ANTHROPIC_TEAM));
        let dir = std::env::temp_dir().join(format!("br-engine-signed-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("claude");
        std::fs::write(&script, "#!/bin/sh\necho 2.1.400\n").unwrap();
        assert!(!signed_by(&script, ANTHROPIC_TEAM));
        let copy = dir.join("adhoc-ls");
        std::fs::copy("/bin/ls", &copy).unwrap();
        let signed = std::process::Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-", "--options", "runtime"])
            .arg(&copy)
            .status()
            .unwrap();
        assert!(signed.success());
        assert!(!signed_by(&copy, ANTHROPIC_TEAM));
        // The real bundled Codex, when this checkout has fetched it (build:internal), passes as OpenAI's.
        let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/codex/codex");
        if bundled.is_file() {
            assert!(signed_by(&bundled, OPENAI_TEAM));
            assert!(!signed_by(&bundled, ANTHROPIC_TEAM));
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn claude_requires_subscription_and_only_reports_account_kind() {
        for (input, expected) in [
            (
                br#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"enterprise"}"#
                    .as_slice(),
                Status::Company,
            ),
            (
                br#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}"#
                    .as_slice(),
                Status::Personal,
            ),
            (
                br#"{"loggedIn":true,"authMethod":"console"}"#.as_slice(),
                Status::ApiKey,
            ),
            (br#"{"loggedIn":false}"#.as_slice(), Status::SignedOut),
        ] {
            assert_eq!(Engine::Claude.parse_status(true, input, b""), expected);
        }
    }

    #[test]
    fn codex_requires_explicit_chatgpt_login() {
        assert_eq!(
            Engine::Codex.parse_status(true, b"", b"Logged in using ChatGPT\n"),
            Status::Personal
        );
        assert_eq!(
            Engine::Codex.parse_status(true, b"", b"Logged in using an API key\n"),
            Status::ApiKey
        );
        assert_eq!(
            Engine::Codex.parse_status(true, b"", b"Other account"),
            Status::SignedOut
        );
    }
}
