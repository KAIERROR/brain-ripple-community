//! The app's side of the Agent's browser. The helper (apps/desktop/vault-helper) holds the vault and opens the
//! browser; this starts it for one pairing, joins the Bridge to it, passes on the person's two buttons, and ends it.
//!
//! - The pairing, the socket and the token go over in the first line of the helper's stdin (AgentApp.swift), never in an
//!   argument, the environment or a log. `fill` is always false: nothing is filled until the Agent's command sandbox
//!   runs.
//! - stdin stays open for as long as the browser may live: when it closes, because of `stop` or because this app is gone,
//!   the helper closes the browser and ends.
//! - The Bridge never gets the helper's own token. Each Bridge start gets a socket and a token of the app (cua_host.rs);
//!   its first use of them starts the helper, only while the person who is signed in is the one this Mac is paired for,
//!   and `serve` passes the lines on. A Bridge that starts again comes back to the same helper, so a stop outlives it.
//! - A helper that ended by itself is not started again before the next start of the Bridge: until then the Bridge says
//!   「瀏覽器不能用」.
//! - 「接手」 and 「交還」 reach the helper here alone, after the app checked that a person pressed (signing.rs).

use crate::{
    cua_host::{random_hex, SOCKET_PATH_MAX},
    desktop_key::Pairing,
    spawn::{spawn, Launch, Process, Program},
};
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{self, BufRead, BufReader, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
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
/// How long the helper has to open its socket. No browser starts in that time.
const READY: Duration = Duration::from_secs(10);
/// Where the packaging puts it (apps/desktop/scripts/vault-helper.mjs), from the app's `Contents`.
const HELPER: &str = "Helpers/Brain Ripple Vault.app/Contents/MacOS/brain-ripple-vault";

/// What the page shows (contract `agentBrowserState`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Not started, or not ready yet.
    Off,
    /// The Agent may use it.
    Agent,
    /// A person uses it; the Agent sees nothing.
    Person,
    /// The helper found a password or a code of the vault on the page, and waits for a person.
    Stopped,
    /// 「瀏覽器不能用」: it ended without being asked to.
    Unavailable,
}

/// Where the helper waits. Not Debug: it holds the token.
#[derive(Clone)]
struct Endpoint {
    socket: PathBuf,
    token: String,
}

struct Running {
    child: Arc<Mutex<Process>>,
    stdin: File,
    at: Endpoint,
    state: Arc<Mutex<State>>,
    /// The Bridge's connection, for ending it at once.
    link: Option<UnixStream>,
}

#[derive(Default)]
struct Now {
    /// Workspace and person, as the page said last; None after a sign-out.
    signed_in: Option<(String, String)>,
    running: Option<Running>,
    /// The last one taken out: it must be gone before the next one opens the same browser folder.
    last: Option<Arc<Mutex<Process>>>,
    /// This Bridge used its one connection and lost it.
    spent: Arc<AtomicBool>,
}

impl Now {
    fn may_start(&self, pairing: Option<&Pairing>) -> bool {
        let Some(pairing) = pairing.filter(|pairing| pairing.valid()) else {
            return false;
        };
        matches!((&self.signed_in, &pairing.tenant_id, &pairing.user_id),
            (Some((tenant, user)), Some(of_tenant), Some(of_user)) if tenant == of_tenant && user == of_user)
    }

    fn take(&mut self) -> Ending {
        let Some(running) = self.running.take() else {
            return Ending(None);
        };
        // Both at once; `wait` sees to it that the helper listens.
        if let Some(link) = running.link {
            let _ = link.shutdown(Shutdown::Both);
        }
        drop(running.stdin);
        self.last = Some(running.child.clone());
        Ending(Some((running.child, running.at.socket)))
    }
}

/// A helper taken out: nothing reaches it any more, and it ends by itself because its stdin closes.
#[must_use = "wait() sees to it that it is gone"]
pub struct Ending(Option<(Arc<Mutex<Process>>, PathBuf)>);

impl Ending {
    /// Returns when the helper and its browser are gone: seconds when the browser hangs.
    pub fn wait(self) {
        let Some((child, socket)) = self.0 else {
            return;
        };
        end(&child);
        let _ = fs::remove_file(socket);
    }
}

/// At most one helper.
#[derive(Default)]
pub struct AgentBrowser {
    now: Mutex<Now>,
}

pub(crate) fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Waits for the helper to end, and ends it when it does not.
pub(crate) fn end(child: &Mutex<Process>) {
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

pub fn bundled() -> Option<PathBuf> {
    bundled_by(&std::env::current_exe().ok()?.canonicalize().ok()?)
}

fn bundled_by(app: &Path) -> Option<PathBuf> {
    let helper = app.parent()?.parent()?.join(HELPER);
    // Not a link to somewhere else.
    (helper.canonicalize().ok()? == helper && helper.is_file()).then_some(helper)
}

/// Starts the helper at `program` for `pairing`, with its socket in `dir`.
fn start(program: &Path, dir: &Path, pairing: &Pairing) -> Option<Running> {
    let (Some(workspace), Some(user), true) =
        (&pairing.tenant_id, &pairing.user_id, pairing.valid())
    else {
        return None;
    };
    crate::runtime::private_dir(dir).ok()?;
    for old in fs::read_dir(dir).ok()?.flatten() {
        let name = old.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("ab-") && name.ends_with(".sock") {
            let _ = fs::remove_file(old.path());
        }
    }
    let at = Endpoint {
        socket: dir.join(format!("ab-{}.sock", random_hex(8).ok()?)),
        token: random_hex(32).ok()?,
    };
    if at.socket.as_os_str().len() > SOCKET_PATH_MAX {
        return None;
    }
    let mut launch = Launch::new(Program::AgentBrowser, program);
    launch.stdin = true;
    launch.stdout = true;
    let mut child = spawn(launch).ok()?;
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    // Exactly these five (AgentApp.Setup.parse).
    let setup = serde_json::json!({
        "socket": at.socket, "token": at.token, "fill": false, "userId": user, "workspaceId": workspace,
    });
    let child = Arc::new(Mutex::new(child));
    if writeln!(stdin, "{setup}").is_err() {
        drop(stdin);
        end(&child);
        return None;
    }
    let state = Arc::new(Mutex::new(State::Off));
    let (reads, says) = (child.clone(), state.clone());
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let said = serde_json::from_str::<serde_json::Value>(&line).unwrap_or_default();
            let next = match (said["ready"].as_bool(), said["state"].as_str()) {
                (Some(true), _) | (_, Some("agent")) => State::Agent,
                (_, Some("person")) => State::Person,
                (_, Some("stopped")) => State::Stopped,
                _ => continue,
            };
            *guard(&says) = next;
        }
        end(&reads);
        *guard(&says) = State::Unavailable;
    });
    Some(Running {
        child,
        stdin,
        at,
        state,
        link: None,
    })
}

/// Passes everything on both ways until one side ends, and then ends the other.
fn relay(bridge: UnixStream, helper: UnixStream) {
    fn pass(mut from: &UnixStream, mut to: &UnixStream) {
        let _ = io::copy(&mut from, &mut to);
        let _ = from.shutdown(Shutdown::Both);
        let _ = to.shutdown(Shutdown::Both);
    }
    thread::scope(|scope| {
        scope.spawn(|| pass(&bridge, &helper));
        pass(&helper, &bridge);
    });
}

impl AgentBrowser {
    /// The page says who is signed in. Anybody else's browser is taken out on this thread.
    pub fn signed_in(&self, tenant: &str, user: &str) -> Ending {
        let mut now = guard(&self.now);
        let who = Some((tenant.to_string(), user.to_string()));
        if now.signed_in == who {
            return Ending(None);
        }
        now.signed_in = who;
        now.take()
    }

    pub fn signed_out(&self) -> Ending {
        let mut now = guard(&self.now);
        now.signed_in = None;
        now.take()
    }

    /// Ends the helper, and its browser with it. Returns when the helper is gone, also one that somebody else is ending.
    pub fn stop(&self) {
        let (ending, last) = {
            let mut now = guard(&self.now);
            (now.take(), now.last.clone())
        };
        ending.wait();
        if let Some(child) = last {
            end(&child);
        }
    }

    /// The person signed in is the one this Mac is paired for.
    pub fn belongs_to(&self, pairing: Option<&Pairing>) -> bool {
        guard(&self.now).may_start(pairing)
    }

    pub fn state(&self) -> State {
        guard(&self.now)
            .running
            .as_ref()
            .map_or(State::Off, |running| *guard(&running.state))
    }

    /// For a new start of the Bridge, which gets one connection: set when that one is gone.
    pub fn fresh(&self) -> Arc<AtomicBool> {
        let spent = Arc::new(AtomicBool::new(false));
        guard(&self.now).spent = spent.clone();
        spent
    }

    /// Only a new start of the Bridge can have an Agent browser again.
    pub fn spent(&self) -> bool {
        guard(&self.now).spent.load(Ordering::SeqCst)
    }

    /// One Bridge's connection, after its token (cua_host.rs), until one of both ends. `pairing` is asked anew each time.
    pub fn serve(
        &self,
        bridge: UnixStream,
        program: &Path,
        dir: &Path,
        pairing: impl Fn() -> Option<Pairing>,
        spent: &AtomicBool,
    ) {
        if let Some(helper) = self.connect(program, dir, &pairing) {
            relay(bridge, helper);
        }
        spent.store(true, Ordering::SeqCst);
    }

    /// A connection to the helper, started first when none runs.
    fn connect(
        &self,
        program: &Path,
        dir: &Path,
        pairing: &impl Fn() -> Option<Pairing>,
    ) -> Option<UnixStream> {
        let before = {
            let mut now = guard(&self.now);
            if !now.may_start(pairing().as_ref()) {
                return None;
            }
            let ended = |running: &Running| *guard(&running.state) == State::Unavailable;
            if now.running.as_ref().is_some_and(ended) {
                drop(now.take());
            }
            now.last.clone()
        };
        if let Some(child) = before {
            end(&child);
        }
        let (child, at, state) = {
            let mut now = guard(&self.now);
            // Again: ending the last one took a while.
            let of = pairing();
            if !now.may_start(of.as_ref()) {
                return None;
            }
            if now.running.is_none() {
                now.running = Some(start(program, dir, of.as_ref()?)?);
            }
            let running = now.running.as_ref()?;
            (
                running.child.clone(),
                running.at.clone(),
                running.state.clone(),
            )
        };
        // Without the lock: signing out must not wait for this, and ends the helper under it.
        let until = Instant::now() + READY;
        while *guard(&state) == State::Off {
            if Instant::now() >= until {
                return None;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let mut helper = UnixStream::connect(&at.socket).ok()?;
        writeln!(helper, "{}", at.token).ok()?;
        // Not when it was taken out meanwhile.
        let mut now = guard(&self.now);
        let running = now.running.as_mut()?;
        if !Arc::ptr_eq(&running.child, &child) {
            return None;
        }
        running.link = Some(helper.try_clone().ok()?);
        Some(helper)
    }

    /// 「接手」: the Agent sees and does nothing in it until `hand_back`.
    pub fn take_over(&self) -> Result<(), &'static str> {
        self.say("{\"op\":\"takeover\"}\n")
    }

    /// 「交還」. The takeover first, also when nobody pressed 「接手」: a person may have typed in the window anyway, and
    /// the helper locks the tabs and tells the Bridge only when somebody gives them back.
    pub fn hand_back(&self) -> Result<(), &'static str> {
        self.say("{\"op\":\"takeover\"}\n{\"op\":\"handback\"}\n")
    }

    fn say(&self, lines: &str) -> Result<(), &'static str> {
        const NONE: &str = "not_found";
        let mut now = guard(&self.now);
        let running = now.running.as_mut().ok_or(NONE)?;
        if matches!(*guard(&running.state), State::Off | State::Unavailable) {
            return Err(NONE);
        }
        running.stdin.write_all(lines.as_bytes()).map_err(|_| NONE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{os::unix::net::UnixListener, sync::mpsc};

    fn pairing(workspace: &str, user: &str) -> Pairing {
        Pairing {
            bridge_id: "brg_fake".into(),
            tenant_id: Some(workspace.into()),
            user_id: Some(user.into()),
        }
    }

    const WAIT: Duration = Duration::from_secs(10);

    fn until(what: &str, is: impl Fn() -> bool) {
        let end = Instant::now() + WAIT;
        while !is() {
            assert!(Instant::now() < end, "{what}");
            thread::sleep(Duration::from_millis(10));
        }
    }

    /// A folder with a stand-in for the helper. The script writes down what it got, opens a "browser" and waits for its
    /// socket; `open_sockets` is the server on it, which says every line back.
    struct World {
        dir: PathBuf,
        program: PathBuf,
        tokens: Mutex<mpsc::Receiver<String>>,
        over: Arc<AtomicBool>,
    }

    /// Like the real one: ready, then the two buttons until stdin closes; then it ends the browser and itself.
    const GOOD: &str = "echo '{\"ready\":true}'\nwhile read -r line; do\n  echo \"$line\" >> $at/ops\n  case $line in\n    *takeover*) echo '{\"state\":\"person\"}';;\n    *handback*) echo '{\"state\":\"agent\"}';;\n  esac\ndone\nkill $!\nwait";

    impl World {
        fn new(then: &str) -> Self {
            let dir = PathBuf::from("/tmp").join(format!("br-agent-{}", random_hex(6).unwrap()));
            fs::create_dir(&dir).unwrap();
            let (program, at) = (dir.join("helper"), dir.display());
            let script = format!(
                "#!/bin/sh\nat={at}\necho start >> $at/starts\nprintf '%s\\n' \"$0 $*\" > $at/args\n/usr/bin/env > $at/env\nread -r line\nprintf '%s' \"$line\" > $at/setup.new\n/bin/mv $at/setup.new $at/setup\n/bin/sleep 60 &\necho \"$$ $!\" > $at/pids.new\n/bin/mv $at/pids.new $at/pids\nuntil ls $at/s/ab-*.sock > /dev/null 2>&1; do /bin/sleep 0.02; done\n{then}\n"
            );
            crate::tests::write_script(&program, &script);
            let (got, tokens) = mpsc::channel();
            let over = Arc::new(AtomicBool::new(false));
            let (at, ends) = (dir.clone(), over.clone());
            thread::spawn(move || open_sockets(&at, &got, &ends));
            World {
                dir,
                program,
                tokens: Mutex::new(tokens),
                over,
            }
        }

        /// What the app does when a Bridge connects: the Bridge's end, and `serve` on its thread.
        fn bridge(&self, browser: &Arc<AgentBrowser>, of: Option<&Pairing>) -> UnixStream {
            let (ours, theirs) = UnixStream::pair().unwrap();
            ours.set_read_timeout(Some(WAIT)).unwrap();
            let (browser, program, dir) =
                (browser.clone(), self.program.clone(), self.dir.join("s"));
            let (of, spent) = (of.cloned(), browser.fresh());
            thread::spawn(move || browser.serve(theirs, &program, &dir, || of.clone(), &spent));
            ours
        }

        /// The helper runs for `who`, with a Bridge connected to it.
        fn running(&self, browser: &Arc<AgentBrowser>, who: &Pairing) -> UnixStream {
            let (tenant, user) = (who.tenant_id.as_deref(), who.user_id.as_deref());
            browser.signed_in(tenant.unwrap(), user.unwrap()).wait();
            let bridge = self.bridge(browser, Some(who));
            assert_eq!(ask(&bridge, "hello"), "helper: hello");
            bridge
        }

        fn read(&self, name: &str) -> String {
            fs::read_to_string(self.dir.join(name)).unwrap_or_default()
        }

        fn setup(&self) -> serde_json::Value {
            serde_json::from_str(&self.read("setup")).unwrap()
        }

        /// The helper and its "browser" (the last start's).
        fn pids(&self) -> Vec<i32> {
            let pids = self.read("pids");
            pids.split_whitespace()
                .map(|pid| pid.parse().unwrap())
                .collect()
        }

        fn gone(&self) -> bool {
            let socket = self.setup()["socket"].as_str().unwrap().to_string();
            !self.pids().iter().any(|pid| alive(*pid)) && !Path::new(&socket).exists()
        }
    }

    impl Drop for World {
        fn drop(&mut self) {
            self.over.store(true, Ordering::SeqCst);
            for pid in self.pids() {
                // SAFETY: only what this test started.
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    /// The server half of the stand-in: one socket for each setup line.
    fn open_sockets(dir: &Path, tokens: &mpsc::Sender<String>, over: &AtomicBool) {
        let mut last = String::new();
        while !over.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(5));
            let setup = fs::read_to_string(dir.join("setup")).unwrap_or_default();
            if setup == last {
                continue;
            }
            let said: serde_json::Value = serde_json::from_str(&setup).unwrap_or_default();
            last = setup;
            let Some(path) = said["socket"].as_str() else {
                continue;
            };
            let Ok(listener) = UnixListener::bind(path) else {
                continue;
            };
            let tokens = tokens.clone();
            thread::spawn(move || {
                for peer in listener.incoming().flatten() {
                    let tokens = tokens.clone();
                    thread::spawn(move || {
                        let mut lines = BufReader::new(peer.try_clone().unwrap()).lines();
                        let Some(Ok(token)) = lines.next() else {
                            return;
                        };
                        let _ = tokens.send(token);
                        for line in lines.map_while(Result::ok) {
                            let _ = writeln!(&peer, "helper: {line}");
                        }
                    });
                }
            });
        }
    }

    /// Asks the helper through the relay; empty when the connection is gone.
    fn ask(mut bridge: &UnixStream, line: &str) -> String {
        let _ = writeln!(bridge, "{line}");
        let mut answer = String::new();
        let _ = BufReader::new(bridge).read_line(&mut answer);
        answer.trim_end().to_string()
    }

    fn alive(pid: i32) -> bool {
        // SAFETY: signal 0 only asks.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    #[test]
    fn the_first_line_is_the_pairing_and_the_token_is_nowhere_else() {
        let world = World::new(GOOD);
        let browser = Arc::new(AgentBrowser::default());
        std::env::set_var("BR_AGENT_PROBE", "from the app");
        let _bridge = world.running(&browser, &pairing("tnt_belltech", "usr_1"));

        let token = world.tokens.lock().unwrap().recv_timeout(WAIT).unwrap();
        let setup = world.setup();
        let expected = serde_json::json!({
            "socket": setup["socket"], "token": token, "fill": false,
            "userId": "usr_1", "workspaceId": "tnt_belltech",
        });
        assert_eq!(setup, expected);
        assert_eq!(token.len(), 64);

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
            assert!(!text.contains(&token), "the token is in {place}");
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

    /// No log either: nothing in this file prints, and what holds the token cannot be printed.
    #[test]
    fn nothing_here_writes_a_log() {
        let source = include_str!("agent_browser.rs");
        let shipped = &source[..source.find("#[cfg(test)]\nmod tests").unwrap()];
        for word in ["print!(", "println!(", "dbg!(", "log::", "format!(\"{token"] {
            assert!(!shipped.contains(word), "{word}");
        }
        assert!(
            shipped.contains("#[derive(Clone)]\nstruct Endpoint"),
            "Endpoint must not be Debug"
        );
    }

    #[test]
    fn only_the_paired_person_who_is_signed_in_gets_one() {
        let world = World::new(GOOD);
        let browser = Arc::new(AgentBrowser::default());
        let paired = pairing("tnt_a", "usr_1");
        let mut half = paired.clone();
        half.tenant_id = None;
        let refused = |of: Option<&Pairing>, why: &str| {
            let bridge = world.bridge(&browser, of);
            assert_eq!(ask(&bridge, "hello"), "", "{why}");
            until("the Bridge's connection is used up", || browser.spent());
        };
        refused(Some(&paired), "nobody said who is signed in");
        for (tenant, user) in [("tnt_a", "usr_2"), ("tnt_b", "usr_1")] {
            browser.signed_in(tenant, user).wait();
            refused(Some(&paired), "somebody else is signed in");
        }
        browser.signed_in("tnt_a", "usr_1").wait();
        refused(None, "not paired");
        refused(Some(&half), "half a pairing");
        refused(Some(&pairing("tnt_a", "usr_../x")), "not an id");
        browser.signed_out().wait();
        refused(Some(&paired), "signed out");
        assert_eq!(world.read("starts"), "", "a helper started");

        world.running(&browser, &paired);
        assert_eq!(world.read("starts"), "start\n");
        browser.stop();
    }

    #[test]
    fn no_helper_no_browser() {
        let mut world = World::new(GOOD);
        world.program = world.dir.join("none");
        let browser = Arc::new(AgentBrowser::default());
        browser.signed_in("tnt_a", "usr_1").wait();
        let bridge = world.bridge(&browser, Some(&pairing("tnt_a", "usr_1")));
        assert_eq!(ask(&bridge, "hello"), "");
        assert_eq!(browser.state(), State::Off);
    }

    #[test]
    fn the_helper_is_the_one_in_the_bundle() {
        let dir = std::env::temp_dir().canonicalize().unwrap();
        let app = dir.join(format!("br-bundle-{}/Contents", random_hex(6).unwrap()));
        let program = app.join("MacOS/Brain Ripple");
        assert_eq!(bundled_by(&program), None);
        let helper = app.join(HELPER);
        fs::create_dir_all(helper.parent().unwrap()).unwrap();
        fs::write(&helper, "").unwrap();
        assert_eq!(bundled_by(&program), Some(helper.clone()));
        fs::remove_file(&helper).unwrap();
        std::os::unix::fs::symlink("/bin/sh", &helper).unwrap();
        assert_eq!(bundled_by(&program), None, "a link");
        fs::remove_dir_all(app.parent().unwrap()).unwrap();

        let source = include_str!("agent_browser.rs");
        let shipped = &source[..source.find("#[cfg(test)]\nmod tests").unwrap()];
        assert!(!shipped.contains("env::var"), "a path from the environment");
    }

    /// E-10: a stop stays with the helper, so a Bridge that starts again must come back to the same one.
    #[test]
    fn the_next_bridge_comes_back_to_the_same_helper() {
        let world = World::new(GOOD);
        let browser = Arc::new(AgentBrowser::default());
        let who = pairing("tnt_a", "usr_1");
        let first = world.running(&browser, &who);
        assert!(!browser.spent());
        drop(first);
        until("the first one is over", || browser.spent());
        let second = world.running(&browser, &who);
        assert!(!browser.spent());
        assert_eq!(world.read("starts"), "start\n");
        browser.stop();
        assert_eq!(ask(&second, "hello"), "", "still connected after the stop");
    }

    #[test]
    fn every_stop_leaves_no_process() {
        type Stop = fn(&Arc<AgentBrowser>);
        let stops: [(&str, Stop); 3] = [
            ("signing out, quitting", |browser| {
                browser.signed_out().wait()
            }),
            ("somebody else signs in", |browser| {
                browser.signed_in("tnt_a", "usr_2").wait();
            }),
            ("another pairing, or none", |browser| browser.stop()),
        ];
        for (why, stop) in stops {
            let world = World::new(GOOD);
            let browser = Arc::new(AgentBrowser::default());
            let _bridge = world.running(&browser, &pairing("tnt_a", "usr_1"));
            assert!(world.pids().iter().all(|pid| alive(*pid)), "{why}");
            stop(&browser);
            assert!(world.gone(), "{why}");
            assert_eq!(browser.state(), State::Off, "{why}");
            browser.stop();
        }
    }

    #[test]
    fn signing_out_ends_the_one_before_and_not_the_next() {
        let (first, second) = (World::new(GOOD), World::new(GOOD));
        let browser = Arc::new(AgentBrowser::default());
        let _one = first.running(&browser, &pairing("tnt_a", "usr_1"));
        let ending = browser.signed_out();
        let two = second.running(&browser, &pairing("tnt_a", "usr_2"));
        assert!(
            first.pids().iter().all(|pid| !alive(*pid)),
            "both at the same time"
        );
        ending.wait();
        assert!(first.gone());
        assert!(second.read("setup").contains("\"userId\":\"usr_2\""));
        assert_eq!(ask(&two, "hello"), "helper: hello");
        browser.stop();
    }

    /// The same person again, as on every page load: nothing changes.
    #[test]
    fn the_same_person_again_keeps_the_browser() {
        let world = World::new(GOOD);
        let browser = Arc::new(AgentBrowser::default());
        let bridge = world.running(&browser, &pairing("tnt_a", "usr_1"));
        browser.signed_in("tnt_a", "usr_1").wait();
        assert_eq!(ask(&bridge, "hello"), "helper: hello");
        browser.stop();
    }

    /// A wipe deletes the browser's folder right after `stop`.
    #[test]
    fn stop_also_waits_for_one_that_is_ending_already() {
        let world = World::new("echo '{\"ready\":true}'\nexec /bin/sleep 60");
        let browser = Arc::new(AgentBrowser::default());
        let _bridge = world.running(&browser, &pairing("tnt_a", "usr_1"));
        let ending = browser.signed_out();
        assert!(alive(world.pids()[0]));
        browser.stop();
        assert!(!alive(world.pids()[0]), "it still has the folder");
        ending.wait();
        browser.stop();
    }

    #[test]
    fn it_belongs_to_the_paired_person_who_is_signed_in() {
        let browser = AgentBrowser::default();
        let paired = pairing("tnt_a", "usr_1");
        assert!(!browser.belongs_to(Some(&paired)), "nobody is signed in");
        browser.signed_in("tnt_a", "usr_2").wait();
        assert!(!browser.belongs_to(Some(&paired)), "somebody else");
        browser.signed_in("tnt_a", "usr_1").wait();
        assert!(browser.belongs_to(Some(&paired)));
        assert!(!browser.belongs_to(None), "not paired");
    }

    #[test]
    fn a_helper_that_does_not_end_is_ended() {
        let world = World::new("echo '{\"ready\":true}'\nexec /bin/sleep 60");
        let browser = Arc::new(AgentBrowser::default());
        let _bridge = world.running(&browser, &pairing("tnt_a", "usr_1"));
        browser.stop();
        assert!(!alive(world.pids()[0]));
    }

    /// It is not started again for this Bridge, and only once for the next.
    #[test]
    fn a_helper_that_ends_by_itself_stays_ended() {
        let world = World::new("echo '{\"ready\":true}'\nread -r line\nkill $!");
        let browser = Arc::new(AgentBrowser::default());
        let who = pairing("tnt_a", "usr_1");
        world.running(&browser, &who);
        browser.take_over().unwrap(); // This one ends at the first line it hears.
        until("it is told", || browser.state() == State::Unavailable);
        assert_eq!(browser.take_over(), Err("not_found"));
        thread::sleep(Duration::from_millis(200));
        assert_eq!(world.read("starts"), "start\n", "started again");
        world.running(&browser, &who);
        assert_eq!(world.read("starts"), "start\nstart\n");
        browser.stop();
    }

    #[test]
    fn a_helper_that_never_gets_ready_is_not_waited_for_forever() {
        let world = World::new("echo '{\"error\":\"setup\"}'\n/bin/cat > /dev/null\nkill $!");
        let browser = Arc::new(AgentBrowser::default());
        browser.signed_in("tnt_a", "usr_1").wait();
        let bridge = world.bridge(&browser, Some(&pairing("tnt_a", "usr_1")));
        assert_eq!(ask(&bridge, "hello"), "");
        browser.stop();
    }

    /// The two buttons, and what the page is told. 「交還」 works without 「接手」 before it.
    #[test]
    fn the_buttons_reach_the_helper_and_its_state_comes_back() {
        let stopped = GOOD.replacen(
            "echo '{\"ready\":true}'",
            "echo '{\"ready\":true}'\necho '{\"state\":\"stopped\",\"reason\":\"secret_in_page\"}'",
            1,
        );
        for (script, first) in [(GOOD, State::Agent), (&stopped, State::Stopped)] {
            let world = World::new(script);
            let browser = Arc::new(AgentBrowser::default());
            assert_eq!(browser.hand_back(), Err("not_found"));
            let _bridge = world.running(&browser, &pairing("tnt_a", "usr_1"));
            until("the first state", || browser.state() == first);
            browser.take_over().unwrap();
            until("a person has it", || browser.state() == State::Person);
            browser.hand_back().unwrap();
            until("the Agent has it", || browser.state() == State::Agent);
            fs::remove_file(world.dir.join("ops")).unwrap();
            browser.hand_back().unwrap();
            let both = "{\"op\":\"takeover\"}\n{\"op\":\"handback\"}\n";
            until("both lines, without 「接手」", || {
                world.read("ops") == both
            });
            browser.stop();
        }
    }

    #[test]
    fn old_sockets_go_first() {
        let world = World::new(GOOD);
        let sockets = world.dir.join("s");
        crate::runtime::private_dir(&sockets).unwrap();
        fs::write(sockets.join("cua-1.sock"), "").unwrap();
        let old = sockets.join("ab-0123.sock");
        let started = || world.dir.join("starts").exists();
        fs::write(&old, "").unwrap();
        let browser = Arc::new(AgentBrowser::default());
        assert!(!started());
        let _bridge = world.running(&browser, &pairing("tnt_a", "usr_1"));
        assert!(started() && !old.exists());
        assert!(sockets.join("cua-1.sock").exists(), "the Bridge's way in");
        browser.stop();
    }

    /// The real helper, built from apps/desktop/vault-helper. It opens its socket only: no browser, no Keychain.
    #[test]
    #[ignore = "manual: needs BR_VAULT_HELPER, the built helper (docs/ci/manual-checks.md)"]
    fn the_real_helper_takes_the_setup() {
        let mut world = World::new("");
        world.program = std::env::var_os("BR_VAULT_HELPER").unwrap().into();
        let browser = Arc::new(AgentBrowser::default());
        let user = "usr_00000000-0000-4000-8000-000000000001";
        browser.signed_in("tnt_belltech", user).wait();
        let bridge = world.bridge(&browser, Some(&pairing("tnt_belltech", user)));
        assert_eq!(
            ask(&bridge, "{\"id\":1,\"request\":{\"op\":\"status\"}}"),
            "{\"id\":1,\"result\":{\"pid\":null}}"
        );
        browser.take_over().unwrap();
        until("a person has it", || browser.state() == State::Person);
        browser.hand_back().unwrap();
        until("the Agent has it", || browser.state() == State::Agent);
        let pid = guard(&guard(&browser.now).running.as_ref().unwrap().child).id();
        browser.stop();
        assert!(!alive(pid as i32));
    }

    // ---- What calls it: each place, in the app's own code ---------------------------------------------------------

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
        assert!(
            exit.contains(".agent_browser.signed_out().wait();"),
            "{exit}"
        );
    }

    #[test]
    fn it_ends_when_the_person_signs_out() {
        let command = body(APP, "fn desktop_signed_out(", "\n}\n");
        assert!(command.ends_with("{end_agent_browser(&app);"), "{command}");
        let ends = body(APP, "fn end_agent_browser(", "\n}\n");
        assert!(
            ends.contains(".agent_browser.signed_out();thread::spawn(move||ending.wait());"),
            "{ends}"
        );
    }

    #[test]
    fn it_ends_when_someone_signs_in_again() {
        let command = body(APP, "fn desktop_login_start(", "\n}\n");
        assert!(command.contains("end_agent_browser(&app);"), "{command}");
    }

    #[test]
    fn it_ends_when_the_page_has_another_version() {
        let command = body(APP, "fn desktop_protocol(", "\n}\n");
        let ends = "ifpage!=Some(server::DESKTOP_PROTOCOL){end_agent_browser(&app);}";
        assert!(command.contains(ends), "{command}");
    }

    #[test]
    fn it_ends_before_and_after_a_new_pairing() {
        for of in ["pub fn paired(", "pub fn unpaired("] {
            let changes = body(PAIRINGS, of, "\n    }\n");
            assert!(
                changes.contains("{self.agent_browser.stop();self.ensure_loaded();"),
                "{changes}"
            );
            assert!(changes.contains("self.now_paired("), "{changes}");
        }
        let now = body(PAIRINGS, "fn now_paired(", "\n    }\n");
        assert!(
            now.ends_with(
                "*guard(&self.pairing)=pairing;self.vault.close().wait();self.agent_browser.stop();"
            ),
            "{now}"
        );
    }

    /// 解除配對, leaving the workspace and another server: all of them go through `unpaired`.
    #[test]
    fn it_ends_before_the_pairing_goes() {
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

    /// The Bridge's connection is the only thing that starts one, with the helper of the bundle and the pairing of now.
    #[test]
    fn only_the_bridges_connection_starts_it() {
        let host = body(APP, "fn agent_browser_host(", "\n}\n");
        assert!(host.contains("agent_browser::bundled()?"), "{host}");
        for part in [
            "letpairing=||computer_use.browser_pairing();",
            ".serve(bridge,&helper,&at,pairing,&spent)",
        ] {
            assert!(host.contains(part), "{host}");
        }
        // Not while a vault is still to be wiped: that deletes the browser's folder.
        let of = body(PAIRINGS, "pub fn browser_pairing(", "\n    }\n");
        assert!(
            of.ends_with("{self.pairing().filter(|_|self.vault.clear())"),
            "{of}"
        );
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut serves = 0;
        for file in fs::read_dir(source).unwrap().flatten() {
            let text: String = fs::read_to_string(file.path())
                .unwrap()
                .split_whitespace()
                .collect();
            if file.file_name() != "agent_browser.rs" {
                serves += text.matches(concat!("agent_browser", ".serve(")).count();
            }
        }
        assert_eq!(serves, 1);
    }
}
