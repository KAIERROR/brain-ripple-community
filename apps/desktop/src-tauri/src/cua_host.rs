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
        Arc, Condvar, Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant},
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
/// How long a stopped cua-driver has to be seen as stopped.
const STOP_WAIT: Duration = Duration::from_secs(2);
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

/// Computer Use stands still while the vault's window is open: a step that already runs is stopped in the middle, and no
/// cua-driver starts.
#[derive(Default)]
pub struct Pause {
    now: Mutex<Paused>,
    over: Condvar,
}

#[derive(Default)]
struct Paused {
    on: bool,
    /// Started and not reaped yet, so none of these numbers can belong to another program.
    drivers: Vec<libc::pid_t>,
}

impl Pause {
    fn lock(&self) -> MutexGuard<'_, Paused> {
        self.now
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// True once every cua-driver was seen to stand still. On false the caller must not go on.
    pub fn hold(&self) -> bool {
        let mut now = self.lock();
        now.on = true;
        now.drivers.iter().all(|pid| stands_still(*pid))
    }

    pub fn resume(&self) {
        let mut now = self.lock();
        now.on = false;
        for pid in &now.drivers {
            // SAFETY: our unreaped child.
            unsafe { libc::kill(*pid, libc::SIGCONT) };
        }
        drop(now);
        self.over.notify_all();
    }

    pub fn held(&self) -> bool {
        self.lock().on
    }

    /// One that cannot stop what runs: no child of this process has that number.
    #[cfg(test)]
    pub(crate) fn that_fails() -> Self {
        let pause = Self::default();
        pause.lock().drivers.push(libc::pid_t::MAX);
        pause
    }

    /// Starts one, after the pause when there is one. `hold` sees it from its first moment.
    fn start(&self, launch: Launch<'_>) -> io::Result<spawn::Process> {
        let mut now = self
            .over
            .wait_while(self.lock(), |now| now.on)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let child = spawn::spawn(launch)?;
        now.drivers.push(child.id() as libc::pid_t);
        Ok(child)
    }

    fn end(&self, child: &mut spawn::Process) {
        let mut now = self.lock();
        let _ = child.kill();
        let _ = child.wait();
        now.drivers.retain(|pid| *pid != child.id() as libc::pid_t);
    }
}

/// Stops our child `pid`, or ends it when it does not stop. True once it was seen stopped or ended.
fn stands_still(pid: libc::pid_t) -> bool {
    [libc::SIGSTOP, libc::SIGKILL].into_iter().any(|signal| {
        // SAFETY: our unreaped child.
        unsafe { libc::kill(pid, signal) };
        let until = Instant::now() + STOP_WAIT;
        loop {
            // SAFETY: siginfo_t is plain data, filled by waitid; WNOWAIT leaves the child to be reaped by `end`.
            let seen = unsafe {
                let mut info: libc::siginfo_t = std::mem::zeroed();
                let asked = libc::waitid(
                    libc::P_PID,
                    pid as libc::id_t,
                    &mut info,
                    libc::WSTOPPED | libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
                );
                asked == 0 && info.si_signo == libc::SIGCHLD
            };
            if seen || Instant::now() >= until {
                return seen;
            }
            thread::sleep(Duration::from_millis(5));
        }
    })
}

/// Runs cua-driver for one connection: only a file matching a pin, never during `pause`, ended when the connection ends.
pub fn drive(stream: UnixStream, driver: &Path, pins: &[&str], pause: &Pause) {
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
    let Ok(mut child) = pause.start(launch) else {
        return;
    };
    pump(stream, &mut child);
    pause.end(&mut child);
}

/// Copies the connection to the child's stdin and its stdout back, until one of them ends. The caller ends the child.
fn pump(stream: UnixStream, child: &mut spawn::Process) {
    let (Some(mut stdin), Some(mut stdout), Ok(mut reader)) =
        (child.stdin.take(), child.stdout.take(), stream.try_clone())
    else {
        return;
    };
    let pid = child.id() as libc::pid_t;
    let (finished, output_ended) = std::sync::mpsc::channel::<()>();
    let incoming = thread::spawn(move || {
        // As `dyn`: for a socket and a pipe, Linux would copy inside the kernel, where waiting for the next bytes keeps
        // the reader of the pipe from getting the last ones.
        let from: &mut dyn Read = &mut reader;
        let _ = io::copy(from, &mut stdin);
        drop(stdin);
        // The connection ended: cua-driver gets 2 s to finish its answers, then it is ended. The pid is not reaped
        // (or reused) before `Pause::end`.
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
}

#[cfg(test)]
mod tests {
    use super::{drive, CuaHost, Pause};
    use std::{
        io::{BufRead, BufReader, Read, Write},
        os::unix::{fs::PermissionsExt, net::UnixStream},
        path::PathBuf,
        sync::{mpsc, Arc},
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
                    drive(app, cat, &pins, &Pause::default());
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

    /// A script that echoes stands in for cua-driver; `ask` is one step of the Agent.
    struct Driven {
        bridge: UnixStream,
        pause: Arc<Pause>,
        over: std::thread::JoinHandle<()>,
        dir: PathBuf,
    }

    impl Driven {
        fn new(name: &str, pause: Arc<Pause>) -> Self {
            let dir = dir(name);
            std::fs::create_dir_all(&dir).unwrap();
            let script = dir.join("cua-driver");
            crate::tests::write_script(&script, "#!/bin/sh\nexec /bin/cat\n");
            let pin = crate::runtime::sha256_file(&script).unwrap();
            let (bridge, app) = UnixStream::pair().unwrap();
            let held = pause.clone();
            Driven {
                bridge,
                pause,
                over: std::thread::spawn(move || drive(app, &script, &[pin.as_str()], &held)),
                dir,
            }
        }

        /// None: no answer within `wait`.
        fn ask(&self, line: &str, wait: Duration) -> Option<String> {
            (&self.bridge).write_all(line.as_bytes()).unwrap();
            self.hear(wait)
        }

        fn hear(&self, wait: Duration) -> Option<String> {
            self.bridge.set_read_timeout(Some(wait)).unwrap();
            let mut answer = String::new();
            let heard = BufReader::new(&self.bridge).read_line(&mut answer);
            heard.is_ok_and(|bytes| bytes > 0).then_some(answer)
        }

        fn end(self) {
            let _ = self.bridge.shutdown(std::net::Shutdown::Both);
            self.over.join().unwrap();
            assert!(self.pause.lock().drivers.is_empty());
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    const LONG: Duration = Duration::from_secs(15);
    const SHORT: Duration = Duration::from_millis(700);

    /// The step that runs now stops too, and goes on after the pause.
    #[test]
    fn a_running_step_stands_still_until_the_pause_is_over() {
        let driven = Driven::new("pause-running", Arc::default());
        assert_eq!(driven.ask("one\n", LONG).as_deref(), Some("one\n"));
        assert!(!driven.pause.held());
        assert!(driven.pause.hold());
        assert!(driven.pause.held());
        assert_eq!(driven.ask("two\n", SHORT), None, "it still works");
        driven.pause.resume();
        assert_eq!(driven.hear(LONG).as_deref(), Some("two\n"));
        driven.end();
    }

    #[test]
    fn no_driver_starts_during_the_pause() {
        let pause = Arc::new(Pause::default());
        assert!(pause.hold(), "nothing runs");
        let driven = Driven::new("pause-start", pause.clone());
        assert_eq!(driven.ask("one\n", SHORT), None);
        assert!(pause.lock().drivers.is_empty(), "it started");
        pause.resume();
        assert_eq!(driven.hear(LONG).as_deref(), Some("one\n"));
        driven.end();
    }

    /// The Bridge may go away while its cua-driver is stopped.
    #[test]
    fn a_stopped_driver_ends_with_its_connection() {
        let driven = Driven::new("pause-end", Arc::default());
        assert_eq!(driven.ask("one\n", LONG).as_deref(), Some("one\n"));
        assert!(driven.pause.hold());
        driven.end();
    }

    #[test]
    fn a_child_that_cannot_be_seen_is_no_pause() {
        assert!(!Pause::that_fails().hold());
    }
}
