use crate::{
    cua_host::{self, CuaHost},
    runtime,
    spawn::{self, Launch, Program},
};
use std::{
    ffi::{c_void, OsString},
    fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

/// $TMPDIR/brain-ripple-tcc/, only this account may open it (screenshots show the screen).
fn out_dir() -> PathBuf {
    let dir = std::env::temp_dir().join("brain-ripple-tcc");
    let _ = fs::remove_dir_all(&dir);
    let _ = std::os::unix::fs::DirBuilderExt::mode(&mut fs::DirBuilder::new(), 0o700).create(&dir);
    dir
}

/// What the end of the chain runs (node → /bin/sh → tools). Prints one JSON line.
const PROBE: &str = r#"
const { execFileSync } = require('node:child_process');
const png = process.argv[1];
const sh = (cmd, timeout = 20000) => {
  try { return execFileSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout }).trim(); }
  catch (e) { return 'error ' + String(e.status ?? '') + ': ' + String(e.stderr || e.message).trim().slice(0, 200); }
};
const out = {
  preflight: sh(`osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices"); ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]); ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]); JSON.stringify({screen_recording: $.CGPreflightScreenCaptureAccess(), accessibility: $.AXIsProcessTrusted()})'`),
  screencapture_bytes: sh(`rm -f "${png}"; screencapture -x "${png}" && stat -f %z "${png}"`, 60000),
  system_events: sh(`osascript -e 'with timeout of 90 seconds' -e 'tell application "System Events" to get name of first application process whose frontmost is true' -e 'end timeout'`, 100000),
};
console.log(JSON.stringify(out));
"#;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
    static kAXTrustedCheckOptionPrompt: *const c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFDictionaryCreate(
        allocator: *const c_void,
        keys: *const *const c_void,
        values: *const *const c_void,
        count: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> *const c_void;
    fn CFRelease(object: *const c_void);
    static kCFBooleanTrue: *const c_void;
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
}

/// What the shell at the end of the Codex chain runs (E2), between markers because Codex may print too.
fn shell_probe(png: &str) -> String {
    format!(
        r#"p=$(osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices"); ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]); ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]); JSON.stringify({{screen_recording: $.CGPreflightScreenCaptureAccess(), accessibility: $.AXIsProcessTrusted()}})' 2>&1)
s=$(rm -f "{png}"; screencapture -x "{png}" 2>&1 && stat -f %z "{png}")
e=$(osascript -e 'with timeout of 90 seconds' -e 'tell application "System Events" to get name of first application process whose frontmost is true' -e 'end timeout' 2>&1)
printf '{START}preflight=%s screencapture_bytes=%s system_events=%s{END}' "$p" "$s" "$e""#
    )
}

const START: &str = "__BR_TCC_START__";
const END: &str = "__BR_TCC_END__";

fn between_markers(out: &str) -> String {
    out.rfind(START)
        .map(|start| &out[start + START.len()..])
        .and_then(|rest| rest.find(END).map(|end| rest[..end].to_string()))
        .unwrap_or_else(|| {
            format!(
                "no answer: {}",
                out.trim().chars().take(200).collect::<String>()
            )
        })
}

/// Puts this test app in the Accessibility list with macOS's own prompt.
fn ask_for_accessibility() {
    // SAFETY: a one-entry CFDictionary of CF constants, released after the call.
    unsafe {
        let keys = [kAXTrustedCheckOptionPrompt];
        let values = [kCFBooleanTrue];
        let options = CFDictionaryCreate(
            std::ptr::null(),
            keys.as_ptr(),
            values.as_ptr(),
            1,
            &kCFTypeDictionaryKeyCallBacks as *const c_void,
            &kCFTypeDictionaryValueCallBacks as *const c_void,
        );
        AXIsProcessTrustedWithOptions(options);
        CFRelease(options);
    }
}

/// A file this test app carries in Contents/Resources.
fn resource(name: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let path = exe.parent()?.parent()?.join("Resources").join(name);
    path.is_file().then_some(path)
}

/// This test app's own data folder (never the real app's), where runtime.rs puts the copies.
fn app_data() -> PathBuf {
    crate::user_home().join("Library/Application Support/com.belltech.brainripple.tcctest")
}

const PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

/// The environment the Bridge gets (bridge.rs engine_env_vars keeps only these).
fn env() -> Vec<(OsString, OsString)> {
    let mut env = vec![
        (OsString::from("PATH"), OsString::from(PATH)),
        (OsString::from("HOME"), crate::user_home().into_os_string()),
    ];
    for key in ["USER", "LOGNAME", "LANG", "TMPDIR"] {
        if let Some(value) = std::env::var_os(key) {
            env.push((key.into(), value));
        }
    }
    env
}

/// E2: the Node runs the Codex copy, which runs the shell probe (Codex's own `sandbox` command with full access: a
/// plain child, no seatbelt, so only TCC can say no). CODEX_HOME is an empty folder: no settings of the person's.
const CODEX_CHAIN: &str = r#"
const { spawnSync } = require('node:child_process');
const [codex, probe, home] = process.argv.slice(1);
const r = spawnSync(codex, ['sandbox', '-c', 'sandbox_mode="danger-full-access"', '--', '/bin/sh', '-c', probe],
  { encoding: 'utf8', timeout: 240000, cwd: home, env: { ...process.env, CODEX_HOME: home } });
console.log(String(r.stdout || '') + (r.error ? ' spawn error: ' + r.error.message : '') + ' ' + String(r.stderr || '').trim().slice(0, 200));
"#;

/// H: the outside Node runs a shell that starts the bundle's cua-driver directly and asks its `check_permissions`.
const DRIVER_DIRECT: &str = r#"
const { spawn } = require('node:child_process');
const [driver, messages] = process.argv.slice(1);
const child = spawn('/bin/sh', ['-c', 'CUA_DRIVER_RS_TELEMETRY_ENABLED=false CUA_TELEMETRY_ENABLED=false DO_NOT_TRACK=1 CUA_DRIVER_RS_UPDATE_CHECK=false "$0" mcp --direct', driver]);
let out = '', err = '';
const done = (text) => { console.log(text.split(/\s+/).join(' ').slice(0, 400)); child.kill('SIGKILL'); process.exit(0); };
setTimeout(() => done('no answer in 60s ' + err), 60000);
child.stderr.on('data', (data) => { err += data; });
child.stdout.on('data', (data) => {
  out += data;
  for (let i; (i = out.indexOf('\n')) >= 0; out = out.slice(i + 1)) {
    try {
      const message = JSON.parse(out.slice(0, i));
      if (message.id === 2) done(message.result?.content?.[0]?.text ?? JSON.stringify(message));
    } catch {}
  }
});
child.on('exit', (code) => done('exited ' + code + ' ' + err));
child.stdin.write(messages);
"#;

/// Starts `node` (a copy outside the app) disclaimed, as bridge.rs starts the Bridge, and returns what it printed.
fn run_bridge_node(node: &Path, args: Vec<OsString>) -> String {
    let mut launch = Launch::new(Program::BridgeNode, node);
    launch.args = args;
    launch.env = env();
    match spawn::output(launch) {
        Ok((_, out, err)) => format!(
            "{} {}",
            String::from_utf8_lossy(&out).trim(),
            String::from_utf8_lossy(&err)
                .trim()
                .chars()
                .take(200)
                .collect::<String>()
        )
        .trim()
        .to_string(),
        Err(error) => format!("spawn failed: {error}"),
    }
}

/// G: connects with `first_line` and says whether anything comes back to an MCP initialize.
fn without_token(socket: &str, first_line: &str) -> String {
    let Ok(mut stream) = UnixStream::connect(socket) else {
        return "rejected (no connection)".into();
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.write_all(format!("{first_line}\n{}\n", initialize()).as_bytes());
    let mut byte = [0u8; 1];
    match stream.read(&mut byte) {
        Ok(0) | Err(_) => "rejected (closed, no answer)".into(),
        Ok(_) => "CONNECTED: the socket answered without the token".into(),
    }
}

fn initialize() -> String {
    serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "brain-ripple-tcc-self-test", "version": "1"}}})
    .to_string()
}

/// MCP initialize, initialized, then cua-driver's read-only `check_permissions` (prompt false: no prompt) as id 2.
fn check_permissions_messages() -> String {
    [
        initialize(),
        serde_json::json!({"jsonrpc": "2.0", "method": "notifications/initialized"}).to_string(),
        serde_json::json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": "check_permissions", "arguments": {"prompt": false}}})
        .to_string(),
    ]
    .join("\n")
        + "\n"
}

/// F: the right token, then `check_permissions_messages`.
fn with_token(socket: &str, token: &str) -> String {
    let mut stream = match UnixStream::connect(socket) {
        Ok(stream) => stream,
        Err(error) => return format!("no connection: {error}"),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    if stream
        .write_all(format!("{token}\n{}", check_permissions_messages()).as_bytes())
        .is_err()
    {
        return "write failed".into();
    }
    let Ok(reader) = stream.try_clone() else {
        return "no reader".into();
    };
    for line in BufReader::new(reader).lines() {
        let Ok(line) = line else {
            return "no answer (closed or timed out)".into();
        };
        let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if message["id"] == 2 {
            let text = message["result"]["content"][0]["text"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| message.to_string());
            return text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(400)
                .collect();
        }
    }
    "no answer (closed)".into()
}

/// F and G through the real cua socket: the app checks the driver's pin and starts it itself (not disclaimed).
fn cua_checks(driver: &Path, dir: &Path) -> (String, String) {
    let driver = driver.to_path_buf();
    let host = match CuaHost::start(dir, move |stream| {
        cua_host::drive(
            stream,
            &driver,
            cua_host::CUA_DRIVER_PINS,
            &cua_host::Pause::default(),
        )
    }) {
        Ok(host) => host,
        Err(error) => return (format!("socket failed: {error}"), String::new()),
    };
    let line: serde_json::Value = serde_json::from_str(&host.stdin_line(None)).unwrap_or_default();
    let socket = line["socket"].as_str().unwrap_or_default().to_string();
    let token = line["token"].as_str().unwrap_or_default().to_string();
    let g = format!(
        "wrong token: {}; no token: {}",
        without_token(&socket, &"0".repeat(64)),
        without_token(&socket, &initialize())
    );
    let f = with_token(&socket, &token);
    drop(host);
    (f, g)
}

pub fn run() {
    let dir = out_dir();
    let (screen, accessibility) = crate::macos::computer_use_permissions();
    let mut lines = vec![
        "Brain Ripple TCC self-test (retest: E, E2, F, G, H)".to_string(),
        format!("app itself: screen_recording={screen} accessibility={accessibility}"),
    ];
    let files = (
        resource("node/node"),
        resource("codex/codex"),
        resource("cua-driver"),
    );
    if !(screen && accessibility) {
        if !screen {
            crate::macos::request_screen_recording();
        }
        if !accessibility {
            ask_for_accessibility();
        }
        lines.push(
            "NOT READY: turn on 「Brain Ripple TCC Test」 under System Settings → Privacy & Security → Screen Recording and \
             Accessibility, then open the app again."
                .into(),
        );
    } else if let (Some(node), Some(codex), Some(driver)) = files {
        let png = |name: &str| dir.join(name).to_string_lossy().into_owned();
        let runtime_dir = runtime::runtime_dir(&app_data());
        match (
            runtime::install(&node, "node", &runtime_dir),
            runtime::install(&codex, "codex", &runtime_dir),
        ) {
            (Ok(node), Ok(codex)) => {
                lines.push(format!(
                    "copies: {} and {} (disclaimed: {})",
                    node.display(),
                    codex.display(),
                    spawn::disclaims(Program::BridgeNode)
                ));
                let e = ["-e", PROBE, "--"]
                    .iter()
                    .map(OsString::from)
                    .chain([OsString::from(png("e.png"))])
                    .collect();
                lines.push(format!("E outside node: {}", run_bridge_node(&node, e)));
                let home = dir.join("codex-home");
                let _ = fs::create_dir_all(&home);
                let e2 = vec![
                    "-e".into(),
                    CODEX_CHAIN.into(),
                    "--".into(),
                    codex.into_os_string(),
                    shell_probe(&png("e2.png")).into(),
                    home.into_os_string(),
                ];
                lines.push(format!(
                    "E2 outside node → outside codex → sh: {}",
                    between_markers(&run_bridge_node(&node, e2))
                ));
                let h = vec![
                    "-e".into(),
                    DRIVER_DIRECT.into(),
                    "--".into(),
                    driver.clone().into_os_string(),
                    check_permissions_messages().into(),
                ];
                lines.push(format!(
                    "H outside node → sh → the bundle's cua-driver directly: {}",
                    run_bridge_node(&node, h)
                ));
            }
            (node, codex) => lines.push(format!(
                "NOT READY: copying outside the app failed: node {:?}, codex {:?}",
                node.err(),
                codex.err()
            )),
        }
        let (f, g) = cua_checks(&driver, &app_data().join("cua"));
        lines.push(format!("F cua-driver (started by the app): {f}"));
        lines.push(format!("G socket without the token: {g}"));
        lines.push(format!("captures: e.png and e2.png in {}", dir.display()));
    } else {
        lines.push(format!(
            "NOT READY: this app is missing Contents/Resources files: {files:?}"
        ));
    }
    let report = dir.join("report.txt");
    let _ = fs::write(&report, lines.join("\n") + "\n");
    let _ = Command::new("/usr/bin/open")
        .args(["-a", "TextEdit"])
        .arg(&report)
        .status();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_answer_between_startup_noise() {
        assert_eq!(
            between_markers(&format!("motd\n{START}preflight=x{END}\nbye")),
            "preflight=x"
        );
        assert!(between_markers("nothing").starts_with("no answer: nothing"));
    }

    #[test]
    #[ignore = "runs screencapture, which may ask the host for Screen Recording; run by hand"]
    fn the_shell_probe_runs_and_answers_when_disclaimed() {
        // Without the Apple event (it would ask this test's own host for Automation).
        let unit = std::env::temp_dir().join(format!("br-tcc-unit-{}.png", std::process::id()));
        let probe = shell_probe(&unit.to_string_lossy()).replace(
            r#"e=$(osascript -e 'with timeout of 90 seconds' -e 'tell application "System Events" to get name of first application process whose frontmost is true' -e 'end timeout' 2>&1)"#,
            "e=skipped",
        );
        assert!(probe.contains("e=skipped"));
        let mut launch = Launch::new(Program::LoginShell, Path::new("/bin/sh"));
        launch.args = vec!["-c".into(), probe.into()];
        launch.env = env();
        let (_, out, _) = spawn::output(launch).unwrap();
        let answer = between_markers(&String::from_utf8_lossy(&out));
        assert!(answer.starts_with("preflight={"), "{answer}");
        assert!(answer.contains("screencapture_bytes="), "{answer}");
        assert!(answer.ends_with("system_events=skipped"), "{answer}");
        let _ = fs::remove_file(&unit);
    }

    #[test]
    fn a_socket_without_the_token_gets_nothing() {
        let dir = std::env::temp_dir().join(format!("br-tcc-g-{}", std::process::id()));
        let host = CuaHost::start(&dir, |_| panic!("served without the token")).unwrap();
        let line: serde_json::Value = serde_json::from_str(&host.stdin_line(None)).unwrap();
        let socket = line["socket"].as_str().unwrap();
        assert!(without_token(socket, &"0".repeat(64)).starts_with("rejected"));
        assert!(without_token(socket, &initialize()).starts_with("rejected"));
        drop(host);
        let _ = fs::remove_dir_all(&dir);
    }
}
