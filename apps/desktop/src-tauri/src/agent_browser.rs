//! the app's side of the Agent's browser. The helper (apps/desktop/vault-helper) holds the vault and opens the
//! browser; this starts it for one pairing and ends both.
//!
//! - The pairing, the socket and the token go over in the first line of the helper's stdin (AgentApp.swift), never in an
//!   argument, the environment or a log. `fill` is always false: nothing is filled until the Agent's command sandbox
//!   runs.
//! - stdin stays open for as long as the browser may live: when it closes, because of `stop` or because this app is gone,
//!   the helper closes the browser and ends.
//! - A helper that ends by itself is told once (`State::Unavailable`, 「瀏覽器不能用」) and not started again.
//!
//! Nothing calls `start` yet, so nobody gets an Agent browser: that is (its test is below). The stops are in
//! place already: quitting, signing out, signing in as someone else, a new pairing, and no pairing.

use crate::{
    cua_host::{random_hex, SOCKET_PATH_MAX},
    desktop_key::Pairing,
    spawn::{spawn, Launch, Process, Program},
};
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant},
};

/// How long the helper has to close the browser: it gives a browser that hangs up to 5 seconds itself (AgentLaunch.swift).
const END: Duration = Duration::from_millis(if cfg!(test) { 1000 } else { 8000 });

#[cfg_attr(not(test), allow(dead_code))] //
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Ready,
    /// 「瀏覽器不能用」: it ended without being asked to.
    Unavailable,
}

/// Where the Bridge finds the helper (the third line of its stdin). Not Debug: it holds the token.
#[cfg_attr(not(test), allow(dead_code))] //
pub struct Endpoint {
    pub socket: PathBuf,
    pub token: String,
}

struct Running {
    child: Arc<Mutex<Process>>,
    stdin: File,
    stopped: Arc<AtomicBool>,
    socket: PathBuf,
}

/// At most one helper.
#[derive(Default)]
pub struct AgentBrowser {
    now: Mutex<Option<Running>>,
}

fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Waits for the helper to end, and ends it when it does not.
fn end(child: &Mutex<Process>) {
    let until = Instant::now() + END;
    loop {
        let mut child = guard(child);
        match child.try_wait() {
            Ok(None) if Instant::now() < until => {}
            Ok(None) => {
                // The browser ends too: the pipe it listens on closes with the helper.
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
            _ => return,
        }
        drop(child);
        thread::sleep(Duration::from_millis(20));
    }
}

impl AgentBrowser {
    /// Starts the helper at `program` for `pairing`, with its socket in `dir`; whatever ran before ends first. `told`
    /// is called from another thread.
    #[cfg_attr(not(test), allow(dead_code))] //
    pub fn start(
        &self,
        program: &Path,
        dir: &Path,
        pairing: &Pairing,
        told: impl Fn(State) + Send + 'static,
    ) -> Result<Endpoint, &'static str> {
        const REFUSED: &str = "瀏覽器不能用";
        let mut now = guard(&self.now);
        stop(now.take());
        let (Some(workspace), Some(user), true) =
            (&pairing.tenant_id, &pairing.user_id, pairing.valid())
        else {
            return Err(REFUSED);
        };
        crate::runtime::private_dir(dir).map_err(|_| REFUSED)?;
        let socket = dir.join(format!(
            "agent-{}.sock",
            random_hex(8).map_err(|_| REFUSED)?
        ));
        if socket.as_os_str().len() > SOCKET_PATH_MAX {
            return Err(REFUSED);
        }
        let token = random_hex(32).map_err(|_| REFUSED)?;
        let mut launch = Launch::new(Program::AgentBrowser, program);
        launch.stdin = true;
        launch.stdout = true;
        let mut child = spawn(launch).map_err(|_| REFUSED)?;
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(REFUSED);
        };
        // Exactly these five (AgentApp.Setup.parse).
        let setup = serde_json::json!({
            "socket": socket, "token": token, "fill": false, "userId": user, "workspaceId": workspace,
        });
        let child = Arc::new(Mutex::new(child));
        if writeln!(stdin, "{setup}").is_err() {
            drop(stdin);
            end(&child);
            return Err(REFUSED);
        }
        let stopped = Arc::new(AtomicBool::new(false));
        *now = Some(Running {
            child: child.clone(),
            stdin,
            stopped: stopped.clone(),
            socket: socket.clone(),
        });
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let said = serde_json::from_str::<serde_json::Value>(&line).unwrap_or_default();
                // Who uses the browser, and why it stopped, go to the two buttons.
                if said["ready"] == true {
                    told(State::Ready);
                }
            }
            end(&child);
            if !stopped.load(Ordering::SeqCst) {
                told(State::Unavailable);
            }
        });
        Ok(Endpoint { socket, token })
    }

    /// Ends the helper and its browser, and returns when both are gone. Nothing when none runs.
    pub fn stop(&self) {
        stop(guard(&self.now).take());
    }
}

fn stop(running: Option<Running>) {
    let Some(running) = running else { return };
    running.stopped.store(true, Ordering::SeqCst);
    drop(running.stdin);
    end(&running.child);
    let _ = fs::remove_file(&running.socket);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{os::unix::fs::PermissionsExt, sync::mpsc};

    fn pairing(workspace: &str, user: &str) -> Pairing {
        Pairing {
            bridge_id: "brg_fake".into(),
            tenant_id: Some(workspace.into()),
            user_id: Some(user.into()),
        }
    }

    /// A folder with a stand-in for the helper: it writes down what it got, opens a "browser", and runs `then`.
    struct World {
        dir: PathBuf,
        program: PathBuf,
    }

    impl World {
        fn new(then: &str) -> Self {
            let dir = PathBuf::from("/tmp").join(format!("br-agent-{}", random_hex(6).unwrap()));
            fs::create_dir(&dir).unwrap();
            let (program, at) = (dir.join("helper"), dir.display());
            let script = format!(
                "#!/bin/sh\necho start >> {at}/starts\nprintf '%s\\n' \"$0 $*\" > {at}/args\n/usr/bin/env > {at}/env\nread -r line\nprintf '%s' \"$line\" > {at}/setup\n/bin/sleep 60 &\necho \"$$ $!\" > {at}/pids.new\n/bin/mv {at}/pids.new {at}/pids\n{then}\n"
            );
            fs::write(&program, script).unwrap();
            fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
            World { dir, program }
        }

        fn start(&self, browser: &AgentBrowser, of: &Pairing) -> (Endpoint, mpsc::Receiver<State>) {
            let (tell, told) = mpsc::channel();
            let sockets = self.dir.join("sockets");
            let endpoint = browser
                .start(&self.program, &sockets, of, move |state| {
                    let _ = tell.send(state);
                })
                .unwrap_or_else(|why| panic!("{why}"));
            (endpoint, told)
        }

        fn read(&self, name: &str) -> String {
            fs::read_to_string(self.dir.join(name)).unwrap_or_default()
        }

        /// The helper and its "browser" (the last start's).
        fn pids(&self) -> Vec<i32> {
            let pids = self.read("pids");
            pids.split_whitespace()
                .map(|pid| pid.parse().unwrap())
                .collect()
        }
    }

    impl Drop for World {
        fn drop(&mut self) {
            for pid in self.pids() {
                // SAFETY: only what this test started.
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn alive(pid: i32) -> bool {
        // SAFETY: signal 0 only asks.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    const WAIT: Duration = Duration::from_secs(10);
    /// Like the real one: ready, then until stdin closes; then it ends the browser and itself.
    const GOOD: &str = "echo '{\"ready\":true}'\n/bin/cat > /dev/null\nkill $!\nwait";

    #[test]
    fn the_first_line_is_the_pairing_and_the_token_is_nowhere_else() {
        let world = World::new(GOOD);
        let browser = AgentBrowser::default();
        std::env::set_var("BR_AGENT_PROBE", "from the app");
        let (endpoint, told) = world.start(&browser, &pairing("tnt_belltech", "usr_1"));
        assert_eq!(told.recv_timeout(WAIT), Ok(State::Ready));

        let setup: serde_json::Value = serde_json::from_str(&world.read("setup")).unwrap();
        let expected = serde_json::json!({
            "socket": endpoint.socket, "token": endpoint.token, "fill": false,
            "userId": "usr_1", "workspaceId": "tnt_belltech",
        });
        assert_eq!(setup, expected);
        assert_eq!(endpoint.token.len(), 64);

        let pid = world.pids()[0];
        assert_eq!(
            world.read("args").trim(),
            world.program.display().to_string()
        );
        // What other programs of this person can see (Linux has no -E).
        let shown = if cfg!(target_os = "macos") {
            "-Eww"
        } else {
            "-ww"
        };
        let seen = std::process::Command::new("ps")
            .args([shown, "-o", "command=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        let seen = String::from_utf8_lossy(&seen.stdout).into_owned();
        for (place, text) in [("env", world.read("env")), ("ps", seen)] {
            assert!(!text.is_empty(), "{place}");
            assert!(!text.contains(&endpoint.token), "the token is in {place}");
            assert!(
                !text.contains("BR_AGENT_PROBE"),
                "the app's environment is in {place}"
            );
        }
        // stdin stays open: the helper still runs.
        thread::sleep(Duration::from_millis(200));
        assert!(alive(pid));
        browser.stop();
    }

    /// No log either: nothing in this file prints, and what is returned or told cannot be printed with the token.
    #[test]
    fn nothing_here_writes_a_log() {
        let source = include_str!("agent_browser.rs");
        let shipped = &source[..source.find("#[cfg(test)]\nmod tests").unwrap()];
        for word in ["print!(", "println!(", "dbg!(", "log::", "format!(\"{token"] {
            assert!(!shipped.contains(word), "{word}");
        }
        assert!(
            shipped.contains("))] // \npub struct Endpoint"),
            "Endpoint must not be Debug"
        );
    }

    #[test]
    fn stop_leaves_no_process_and_tells_nothing() {
        let world = World::new(GOOD);
        let browser = AgentBrowser::default();
        let (endpoint, told) = world.start(&browser, &pairing("tnt_a", "usr_1"));
        assert_eq!(told.recv_timeout(WAIT), Ok(State::Ready));
        fs::write(&endpoint.socket, "").unwrap();
        let pids = world.pids();
        assert!(pids.iter().all(|pid| alive(*pid)));
        browser.stop();
        assert!(!pids.iter().any(|pid| alive(*pid)), "a process stayed");
        assert!(!endpoint.socket.exists());
        // Its channel closes without a word: a stop is not 「瀏覽器不能用」.
        assert_eq!(
            told.recv_timeout(WAIT),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
        browser.stop();
    }

    #[test]
    fn a_helper_that_does_not_end_is_ended() {
        let world = World::new("echo '{\"ready\":true}'\nexec /bin/sleep 60");
        let browser = AgentBrowser::default();
        let (_, told) = world.start(&browser, &pairing("tnt_a", "usr_1"));
        assert_eq!(told.recv_timeout(WAIT), Ok(State::Ready));
        browser.stop();
        assert!(!alive(world.pids()[0]));
    }

    #[test]
    fn another_persons_start_ends_the_first_one() {
        let (first, second) = (World::new(GOOD), World::new(GOOD));
        let browser = AgentBrowser::default();
        let (one, told) = first.start(&browser, &pairing("tnt_a", "usr_1"));
        assert_eq!(told.recv_timeout(WAIT), Ok(State::Ready));
        let pids = first.pids();
        let (two, told) = second.start(&browser, &pairing("tnt_a", "usr_2"));
        assert!(
            !pids.iter().any(|pid| alive(*pid)),
            "the first person's browser stayed"
        );
        assert_eq!(told.recv_timeout(WAIT), Ok(State::Ready));
        assert!(second.read("setup").contains("\"userId\":\"usr_2\""));
        assert!(one.token != two.token && one.socket != two.socket);
        browser.stop();
    }

    #[test]
    fn a_helper_that_ends_by_itself_is_told_once_and_stays_ended() {
        for then in [
            "echo '{\"ready\":true}'\nkill $!",
            "echo '{\"error\":\"setup\"}'\nkill $!\nexit 1",
        ] {
            let world = World::new(then);
            let browser = AgentBrowser::default();
            let (_, told) = world.start(&browser, &pairing("tnt_a", "usr_1"));
            let heard: Vec<State> = std::iter::from_fn(|| told.recv_timeout(WAIT).ok()).collect();
            let ready = then.contains("ready").then_some(State::Ready);
            let expected: Vec<State> = ready.into_iter().chain([State::Unavailable]).collect();
            assert_eq!(heard, expected);
            thread::sleep(Duration::from_millis(300));
            assert_eq!(world.read("starts"), "start\n", "started again");
        }
    }

    /// The real helper, built from apps/desktop/vault-helper. It opens its socket only: no browser, no Keychain.
    #[test]
    #[ignore = "manual: needs BR_VAULT_HELPER, the built helper (docs/ci/manual-checks.md)"]
    fn the_real_helper_takes_the_setup() {
        use std::os::unix::fs::FileTypeExt;
        let mut world = World::new("");
        world.program = std::env::var_os("BR_VAULT_HELPER").unwrap().into();
        let browser = AgentBrowser::default();
        let user = "usr_00000000-0000-4000-8000-000000000001";
        let (endpoint, told) = world.start(&browser, &pairing("tnt_belltech", user));
        assert_eq!(told.recv_timeout(WAIT), Ok(State::Ready));
        assert!(fs::metadata(&endpoint.socket)
            .unwrap()
            .file_type()
            .is_socket());
        let pid = guard(&guard(&browser.now).as_ref().unwrap().child).id();
        assert!(alive(pid as i32));
        browser.stop();
        assert!(!alive(pid as i32) && !endpoint.socket.exists());
    }

    #[test]
    fn without_a_whole_pairing_nothing_starts() {
        let world = World::new(GOOD);
        let browser = AgentBrowser::default();
        let mut none = pairing("tnt_a", "usr_1");
        none.tenant_id = None;
        for of in [
            none,
            pairing("tnt_a", "usr_../x"),
            pairing("usr_1", "usr_1"),
        ] {
            let started = browser.start(&world.program, &world.dir.join("s"), &of, |_| {});
            assert!(started.is_err());
        }
        let missing = world.dir.join("none");
        let of = pairing("tnt_a", "usr_1");
        assert!(browser
            .start(&missing, &world.dir.join("s"), &of, |_| {})
            .is_err());
        assert_eq!(world.read("starts"), "");
    }

    // ---- When it ends: each place, in the app's own code ----------------------------------------------------------

    /// From `start` to the end of that function, without spaces.
    fn body(source: &str, start: &str, end: &str) -> String {
        let from = source.find(start).unwrap_or_else(|| panic!("{start}"));
        let to = source[from..]
            .find(end)
            .unwrap_or_else(|| panic!("{start}"));
        source[from..from + to].split_whitespace().collect()
    }

    const APP: &str = include_str!("lib.rs");
    const PAIRINGS: &str = include_str!("computer_use_app.rs");

    #[test]
    fn it_ends_when_the_app_quits() {
        let exit = body(APP, "RunEvent::Exit =>", "\n        }\n");
        assert!(exit.contains(".agent_browser.stop();"), "{exit}");
    }

    #[test]
    fn it_ends_when_the_person_signs_out() {
        let command = body(APP, "fn desktop_signed_out(", "\n}\n");
        assert!(command.ends_with("{end_agent_browser(app);"), "{command}");
        let ends = body(APP, "fn end_agent_browser(", "\n}\n");
        assert!(ends.contains(".agent_browser.stop()"), "{ends}");
    }

    #[test]
    fn it_ends_when_someone_signs_in_again() {
        let command = body(APP, "fn desktop_login_start(", "\n}\n");
        assert!(command.contains("end_agent_browser(app);"), "{command}");
    }

    /// Another account or workspace on this Mac is a new pairing.
    #[test]
    fn it_ends_before_a_new_pairing() {
        let paired = body(PAIRINGS, "pub fn paired(", "\n    }\n");
        assert!(
            paired.contains("{self.agent_browser.stop();self.ensure_loaded();"),
            "{paired}"
        );
    }

    /// 解除配對, leaving the workspace and another server: all of them go through here.
    #[test]
    fn it_ends_before_the_pairing_goes() {
        let unpaired = body(PAIRINGS, "pub fn unpaired(", "\n    }\n");
        assert!(
            unpaired.contains("{self.agent_browser.stop();self.ensure_loaded();"),
            "{unpaired}"
        );
        for (start, end) in [
            ("async fn bridge_disconnect(", "\n}\n"),
            (
                "    fn unpair(&mut self) -> Result<(), &'static str> {\n        self.computer_use",
                "\n    }\n",
            ),
            (
                "                    unpaired: {",
                "\n                    },\n",
            ),
        ] {
            assert!(body(APP, start, end).contains(".unpaired()"), "{start}");
        }
    }

    /// connects it. Until then signing in and pairing start nothing: no code of the app calls `start`.
    #[test]
    fn nothing_in_the_app_starts_it_yet() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = 0;
        for file in fs::read_dir(source).unwrap().flatten() {
            let text: String = fs::read_to_string(file.path())
                .unwrap()
                .split_whitespace()
                .collect();
            files += 1;
            let name = file.file_name();
            assert!(
                !text.contains(concat!("agent_browser", ".start(")),
                "{name:?}"
            );
            assert!(
                name == "agent_browser.rs" || !text.contains(concat!("AgentBrowser", "::start")),
                "{name:?}"
            );
        }
        assert!(files > 20, "{files}");
    }
}
