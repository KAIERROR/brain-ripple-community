use crate::spawn::{self, Launch, Program};
use std::{
    ffi::OsString,
    fs,
    io::{self, Read, Write},
    os::unix::{
        fs::PermissionsExt,
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

/// cua-driver-rs-v0.73.1, universal `cua-driver` (apps/desktop/scripts/fetch-cua-driver.mjs; shipped unchanged).
/// The only pin: the app checks it before starting the driver (the Bridge no longer starts cua-driver).
pub const CUA_DRIVER_PINS: &[&str] =
    &["ac9a2dbf156066231f611a7f5f994b2d3681e3fd9c5e8ef2dac3f57485356998"];

const DRIVER_ENV: &[(&str, &str)] = &[
    ("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false"),
    ("CUA_TELEMETRY_ENABLED", "false"),
    ("DO_NOT_TRACK", "1"),
    ("CUA_DRIVER_RS_UPDATE_CHECK", "false"),
];

/// How long a connection has to send the token.
const TOKEN_WAIT: Duration = Duration::from_secs(2);
/// A unix socket path must fit in sockaddr_un (104 bytes on macOS, with the NUL).
pub(crate) const SOCKET_PATH_MAX: usize = 103;

/// A socket waiting for the Bridge; ended (socket removed, nothing more accepted) when dropped.
pub struct CuaHost {
    socket: PathBuf,
    token: String,
    done: Arc<AtomicBool>,
}

pub(crate) fn random_hex(bytes: usize) -> io::Result<String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|_| io::Error::other("no random bytes"))?;
    Ok(buf.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Token compare that does not stop at the first different byte.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// The first line of `stream` (at most 200 bytes, within TOKEN_WAIT) is `token`.
fn sent_token(stream: &mut UnixStream, token: &str) -> bool {
    if stream.set_read_timeout(Some(TOKEN_WAIT)).is_err() {
        return false;
    }
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    while line.len() <= 200 {
        match stream.read(&mut byte) {
            Ok(1) if byte[0] == b'\n' => {
                return stream.set_read_timeout(None).is_ok() && same(&line, token.as_bytes())
            }
            Ok(1) => line.push(byte[0]),
            _ => return false,
        }
    }
    false
}

impl CuaHost {
    /// Contract bridgeStdinCua as one JSON line; `agent_browser`: the socket of the Agent's browser.
    pub fn stdin_line(&self, agent_browser: Option<&CuaHost>) -> String {
        let named =
            |host: &CuaHost| serde_json::json!({ "socket": host.socket, "token": host.token });
        let mut line = named(self);
        if let Some(agent) = agent_browser {
            line["agent_browser"] = named(agent);
        }
        line.to_string()
    }

    /// Opens a socket in `dir` and serves the first connection that sends the token with `serve`, on its own thread.
    pub fn start(
        dir: &Path,
        serve: impl FnOnce(UnixStream) + Send + 'static,
    ) -> io::Result<CuaHost> {
        crate::runtime::private_dir(dir)?;
        // Sockets of earlier starts (an app that was killed) go first.
        for old in fs::read_dir(dir)?.flatten() {
            let name = old.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("cua-") && name.ends_with(".sock") {
                let _ = fs::remove_file(old.path());
            }
        }
        let socket = dir.join(format!("cua-{}.sock", random_hex(8)?));
        if socket.as_os_str().len() > SOCKET_PATH_MAX {
            return Err(io::Error::other("socket path too long"));
        }
        let token = random_hex(32)?;
        let listener = UnixListener::bind(&socket)?;
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
        let done = Arc::new(AtomicBool::new(false));
        let host = CuaHost {
            socket: socket.clone(),
            token: token.clone(),
            done: done.clone(),
        };
        thread::spawn(move || {
            for stream in listener.incoming() {
                if done.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut stream) = stream else { continue };
                if sent_token(&mut stream, &token) {
                    // One connection: nothing else can connect from now on.
                    done.store(true, Ordering::SeqCst);
                    let _ = fs::remove_file(&socket);
                    drop(listener);
                    serve(stream);
                    return;
                }
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
            let _ = fs::remove_file(&socket);
        });
        Ok(host)
    }
}

impl Drop for CuaHost {
    fn drop(&mut self) {
        if !self.done.swap(true, Ordering::SeqCst) {
            // Wakes the accept loop, which sees `done` and ends.
            let _ = UnixStream::connect(&self.socket);
        }
        let _ = fs::remove_file(&self.socket);
    }
}

/// Runs cua-driver for one connection: only a file matching a pin, ended when the connection ends.
pub fn drive(stream: UnixStream, driver: &Path, pins: &[&str]) {
    let pinned = crate::runtime::sha256_file(driver)
        .ok()
        .is_some_and(|sha| pins.contains(&sha.as_str()));
    if !pinned {
        eprintln!("[brain-ripple] Computer Use 不啟動：cua-driver 指紋不符。");
        return;
    }
    let mut launch = Launch::new(Program::CuaDriver, driver);
    launch.args = ["mcp", "--direct"].map(OsString::from).to_vec();
    launch.env = DRIVER_ENV
        .iter()
        .map(|(key, value)| (OsString::from(key), OsString::from(value)))
        .chain(
            ["HOME", "USER", "LOGNAME", "LANG", "TMPDIR"]
                .iter()
                .filter_map(|key| std::env::var_os(key).map(|value| (OsString::from(key), value))),
        )
        .collect();
    launch
        .env
        .push(("PATH".into(), "/usr/bin:/bin:/usr/sbin:/sbin".into()));
    launch.stdin = true;
    launch.stdout = true;
    let Ok(mut child) = spawn::spawn(launch) else {
        return;
    };
    pump(stream, &mut child);
}

/// Copies the connection to the child's stdin and its stdout back, then ends the child.
fn pump(stream: UnixStream, child: &mut spawn::Process) {
    let (Some(mut stdin), Some(mut stdout), Ok(mut reader)) =
        (child.stdin.take(), child.stdout.take(), stream.try_clone())
    else {
        let _ = child.kill();
        let _ = child.wait();
        return;
    };
    let pid = child.id() as libc::pid_t;
    let (finished, output_ended) = std::sync::mpsc::channel::<()>();
    let incoming = thread::spawn(move || {
        let _ = io::copy(&mut reader, &mut stdin);
        drop(stdin);
        // The connection ended: cua-driver gets 2 s to finish its answers, then it is ended. The pid is not reaped
        // (or reused) before `wait` below.
        if output_ended.recv_timeout(Duration::from_secs(2)).is_err() {
            // SAFETY: pid is our unreaped child.
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    });
    let mut writer = stream;
    let _ = io::copy(&mut stdout, &mut writer);
    let _ = writer.flush();
    let _ = writer.shutdown(std::net::Shutdown::Both);
    let _ = finished.send(());
    let _ = incoming.join();
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::drive;
    use super::CuaHost;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        os::unix::{fs::PermissionsExt, net::UnixStream},
        path::PathBuf,
        sync::mpsc,
        time::Duration,
    };

    fn dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("br-cua-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn parts(host: &CuaHost) -> (PathBuf, String) {
        let line: serde_json::Value = serde_json::from_str(&host.stdin_line(None)).unwrap();
        (
            PathBuf::from(line["socket"].as_str().unwrap()),
            line["token"].as_str().unwrap().to_string(),
        )
    }

    #[test]
    fn only_the_first_connection_with_the_token_reaches_the_driver() {
        let dir = dir("token");
        let (served, seen) = mpsc::channel();
        let host = CuaHost::start(&dir, move |mut stream| {
            let mut line = String::new();
            BufReader::new(stream.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            stream.write_all(format!("echo:{line}").as_bytes()).unwrap();
            served.send(()).unwrap();
        })
        .unwrap();
        let (socket, token) = parts(&host);
        assert_eq!(token.len(), 64);
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::metadata(&socket).unwrap().permissions().mode() & 0o777,
            0o600
        );
        // A wrong token, and no token at all (silent past 2 s): closed, never served. The wrong token is followed by a
        // request, so a host that let it through answers it (and the test fails instead of waiting forever).
        for first in [format!("{}\nhello\n", "0".repeat(64)), String::new()] {
            let mut wrong = UnixStream::connect(&socket).unwrap();
            wrong
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let _ = wrong.write_all(first.as_bytes());
            let mut rest = Vec::new();
            let _ = wrong.read_to_end(&mut rest);
            assert!(rest.is_empty());
        }
        assert!(seen.try_recv().is_err());
        // The right token: served; the socket is gone, so a second connection cannot be made.
        let mut right = UnixStream::connect(&socket).unwrap();
        right
            .write_all(format!("{token}\nhello\n").as_bytes())
            .unwrap();
        seen.recv_timeout(Duration::from_secs(5)).unwrap();
        let mut answer = String::new();
        right.read_to_string(&mut answer).unwrap();
        assert_eq!(answer, "echo:hello\n");
        assert!(UnixStream::connect(&socket).is_err());
        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_dropped_host_accepts_nothing() {
        let dir = dir("drop");
        let host = CuaHost::start(&dir, |_| panic!("never served")).unwrap();
        let (socket, _) = parts(&host);
        drop(host);
        assert!(UnixStream::connect(&socket).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_driver_runs_only_when_its_file_matches_a_pin() {
        // A script stands in for cua-driver (`mcp --direct` ignored): it echoes what the Bridge sends.
        let dir = dir("driver");
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("cua-driver");
        crate::tests::write_script(&script, "#!/bin/sh\nexec /bin/cat\n");
        let cat: &'static std::path::Path = Box::leak(script.into_boxed_path());
        let pin = crate::runtime::sha256_file(cat).unwrap();
        for (pins, echoed) in [(vec![pin.as_str()], "ping\n"), (vec!["0"; 1], "")] {
            let (mut bridge, app) = UnixStream::pair().unwrap();
            let pins: Vec<&str> = pins;
            let handle = {
                let pins: Vec<String> = pins.iter().map(|pin| pin.to_string()).collect();
                std::thread::spawn(move || {
                    let pins: Vec<&str> = pins.iter().map(String::as_str).collect();
                    drive(app, cat, &pins);
                })
            };
            let _ = bridge.write_all(b"ping\n");
            // The answer first, then the end of the connection: from then on the driver has only 2 s, and on a busy
            // Mac starting a new script alone can take longer.
            let mut out = String::new();
            let _ = BufReader::new(&bridge).read_line(&mut out);
            let _ = bridge.shutdown(std::net::Shutdown::Write);
            let _ = bridge.read_to_string(&mut out);
            handle.join().unwrap();
            assert_eq!(out, echoed);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
