//! The app's side of the vault's own window and of wiping a vault. The helper (apps/desktop/vault-helper) holds the vault,
//! shows the window, asks for Touch ID or the password, deletes, and keeps the record; nothing of the vault
//! reaches this app.
//!
//! - For a window or a wipe the helper gets one fixed argument, and whose vault it is in the first line of its stdin
//!   (VaultMode.swift). Back come fixed words only.
//! - Computer Use stands still from before the window opens until its process is gone (cua_host.rs `Pause`). No pause, no
//!   window. The Bridge reads Computer Use as off meanwhile.
//! - The person's own programs that the Bridge uses (MCP servers it starts, or reaches at a loopback address) and the
//!   window take turns too (`Quiet`): while a Bridge runs, the window opens only when it says that it uses none, and it uses none until the
//!   window's process is gone.
//! - The window closes when its stdin does: signing out, another person or pairing, a Bridge that starts or ends,
//!   quitting, or this app being gone.
//! - A vault is wiped only after the server said that the person is no member any more (bridge.rs). That is written to a
//!   file first, ids only, and crossed off only when the helper said 「wiped」 and ended well. Until the file is empty no
//!   vault opens and the Agent gets no browser, here and after every restart. A file that cannot be read is not empty.

use crate::{
    agent_browser::{end, guard},
    computer_use,
    cua_host::Pause,
    desktop_key::Pairing,
    spawn::{spawn, Launch, Process, Program},
};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

/// A vault is still to be wiped, or the list of them cannot be read (contract `vaultOpenRefusal`).
pub const WIPING: &str = "vault_wiping";
/// A program of the person's own runs under the Bridge (contract `vaultOpenRefusal`).
pub const IN_USE: &str = "vault_in_use";
/// The Bridge did not say clearly, and in time, that none runs (contract `vaultOpenRefusal`).
pub const NOT_CHECKED: &str = "vault_not_checked";
/// How long until a wipe that is not done is tried again.
pub const AGAIN: Duration = Duration::from_secs(10 * 60);
/// How long the window has to say its first word.
const OPENS: Duration = Duration::from_secs(if cfg!(test) { 5 } else { 10 });
/// How long one wipe may take: the browser's folder can be large.
const WIPES: Duration = Duration::from_secs(if cfg!(test) { 5 } else { 60 });
const WIPED: &str = "{\"vault\":\"wiped\"}\n";

/// Whose vault. The helper takes exactly this as its first line.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Owner {
    user_id: String,
    workspace_id: String,
}

impl Owner {
    pub fn of(pairing: &Pairing) -> Option<Self> {
        if !pairing.valid() {
            return None;
        }
        Some(Owner {
            user_id: pairing.user_id.clone()?,
            workspace_id: pairing.tenant_id.clone()?,
        })
    }

    /// From the line a Bridge was started with (`Pairing::stdin_identity`).
    pub fn of_identity(line: &str) -> Option<Self> {
        let said: serde_json::Value = serde_json::from_str(line).ok()?;
        let text = |name: &str| said[name].as_str().map(str::to_string);
        Self::of(&Pairing {
            bridge_id: text("bridge_id")?,
            tenant_id: text("tenant_id"),
            user_id: text("user_id"),
        })
    }

    /// Ids and nothing else, also when the file was changed by hand.
    fn valid(&self) -> bool {
        Self::of(&Pairing {
            bridge_id: "brg_any".into(),
            tenant_id: Some(self.workspace_id.clone()),
            user_id: Some(self.user_id.clone()),
        })
        .is_some()
    }
}

/// The window's first word: what the page is told after a press that was not refused (contract `vaultOpened`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Said {
    Open,
    /// This build is not signed, or has no helper: no vault.
    Unsigned,
    Failed,
}

/// The person's own programs on this Mac, of which none is used while the window is open. In the app: by the Bridge.
pub trait Quiet: Send + Sync {
    /// Ok: none is in use, and none will be until `over`. Otherwise the reason (contract `vaultOpenRefusal`).
    fn ask(&self) -> Result<(), &'static str>;
    fn over(&self);
}

struct Window {
    child: Arc<Mutex<Process>>,
    /// None: it was told to close.
    stdin: Option<File>,
    owner: Owner,
}

/// A window that was told to close.
#[must_use = "wait() sees to it that it is gone"]
pub struct Closing(Option<Arc<Mutex<Process>>>);

impl Closing {
    /// Returns when its process is gone.
    pub fn wait(self) {
        if let Some(child) = self.0 {
            end(&child);
        }
    }
}

/// At most one window, and one wipe at a time.
pub struct Vault {
    file: PathBuf,
    /// Held while the file is read and written.
    list: Mutex<()>,
    /// Emptied only when the window's process is gone.
    window: Mutex<Option<Window>>,
    said: Mutex<Option<Said>>,
    wiping: Mutex<()>,
    pub pause: Arc<Pause>,
}

/// Starts the helper for `owner`. A helper that ended before it read the line has said why, or says nothing.
fn start(program: &Path, mode: &str, owner: &Owner) -> Option<(Arc<Mutex<Process>>, File, File)> {
    let line = serde_json::to_string(owner).ok()?;
    let mut launch = Launch::new(Program::Vault, program);
    launch.args = vec![mode.into()];
    launch.stdin = true;
    launch.stdout = true;
    let mut child = spawn(launch).ok()?;
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let _ = writeln!(stdin, "{line}");
    Some((Arc::new(Mutex::new(child)), stdin, stdout))
}

/// True only when the helper said that everything is gone, and ended well.
fn wipe(program: &Path, owner: &Owner) -> bool {
    let Some((child, stdin, stdout)) = start(program, "--vault-wipe", owner) else {
        return false;
    };
    let (tell, hear) = mpsc::channel();
    thread::spawn(move || {
        let mut said = String::new();
        let read = stdout.take(1024).read_to_string(&mut said);
        let _ = tell.send(read.map(|_| said));
    });
    let said = hear.recv_timeout(WIPES);
    drop(stdin);
    end(&child);
    let ended = guard(&child).try_wait();
    matches!(said, Ok(Ok(said)) if said == WIPED)
        && matches!(ended, Ok(Some(status)) if status.success())
}

impl Vault {
    pub fn new(file: PathBuf) -> Self {
        Vault {
            file,
            list: Mutex::default(),
            window: Mutex::default(),
            said: Mutex::default(),
            wiping: Mutex::default(),
            pause: Arc::default(),
        }
    }

    // ---- Wiping -----------------------------------------------------------------------------------------------------

    fn read(&self) -> io::Result<Vec<Owner>> {
        let bytes = match fs::read(&self.file) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let owners: Vec<Owner> = serde_json::from_slice(&bytes)?;
        if owners.iter().all(Owner::valid) {
            Ok(owners)
        } else {
            Err(io::ErrorKind::InvalidData.into())
        }
    }

    /// Reads the list and writes it back changed. A damaged one is left as it is.
    fn change(&self, change: impl FnOnce(&mut Vec<Owner>)) -> io::Result<()> {
        let _one = guard(&self.list);
        let mut owners = self.read()?;
        change(&mut owners);
        computer_use::write_atomic(&self.file, &serde_json::to_vec(&owners)?)
    }

    /// To be wiped from now on, until it is. False: it could not be written down.
    pub fn add(&self, owner: &Owner) -> bool {
        self.change(|owners| {
            if !owners.contains(owner) {
                owners.push(owner.clone());
            }
        })
        .is_ok()
    }

    fn owed(&self) -> io::Result<Vec<Owner>> {
        let _one = guard(&self.list);
        self.read()
    }

    /// Nothing is left to wipe. False also when that is not known.
    pub fn clear(&self) -> bool {
        self.owed().is_ok_and(|owners| owners.is_empty())
    }

    /// Wipes what is on the list. The window's process and the Agent's browser are ended first. True when nothing is
    /// left; lib.rs tries again every `AGAIN`. The helper keeps the record; here only an unfinished wipe is printed.
    pub fn finish(&self, program: Option<&Path>, stop_browser: impl Fn()) -> bool {
        let _one = guard(&self.wiping);
        let Ok(owed) = self.owed() else {
            eprintln!("[vault] wipe: the list cannot be read");
            return false;
        };
        if owed.is_empty() {
            return true;
        }
        self.close().wait();
        stop_browser();
        for owner in &owed {
            let done = program.is_some_and(|program| wipe(program, owner))
                && self
                    .change(|owners| owners.retain(|other| other != owner))
                    .is_ok();
            if !done {
                eprintln!(
                    "[vault] wipe: not finished, workspace={} user={}",
                    owner.workspace_id, owner.user_id
                );
            }
        }
        self.clear()
    }

    // ---- The window -------------------------------------------------------------------------------------------------

    /// Opens the window for `owner`, or leaves the one that is open. `still` is asked while nothing else can open or
    /// close it. `quiet` stands still from before the window until its process is gone. `told` runs once Computer Use
    /// stands still, and again when the pause is over.
    pub fn open(
        self: &Arc<Self>,
        program: &Path,
        owner: Owner,
        still: impl Fn() -> bool,
        quiet: Arc<dyn Quiet>,
        told: impl Fn() + Send + 'static,
    ) -> Result<(), &'static str> {
        let mut window = guard(&self.window);
        if let Some(open) = window.as_ref() {
            let same = open.stdin.is_some() && open.owner == owner;
            return if same { Ok(()) } else { Err("refused") };
        }
        if !self.clear() {
            return Err(WIPING);
        }
        if !still() {
            return Err("refused");
        }
        quiet.ask()?;
        if !self.pause.hold() {
            self.pause.resume();
            quiet.over();
            return Err("computer_use_running");
        }
        told();
        let Some((child, stdin, stdout)) = start(program, "--vault-window", &owner) else {
            *guard(&self.said) = Some(Said::Failed);
            self.pause.resume();
            quiet.over();
            told();
            return Ok(());
        };
        *guard(&self.said) = None;
        *window = Some(Window {
            child: child.clone(),
            stdin: Some(stdin),
            owner,
        });
        let vault = self.clone();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let said = match line.as_deref() {
                    Ok("{\"vault\":\"open\"}") => Said::Open,
                    Ok("{\"vault\":\"unsigned\"}") => Said::Unsigned,
                    Ok("{\"vault\":\"failed\"}") => Said::Failed,
                    Ok(_) => continue,
                    Err(_) => break,
                };
                guard(&vault.said).get_or_insert(said);
            }
            guard(&vault.said).get_or_insert(Said::Failed);
            drop(vault.close());
            end(&child);
            let mut window = guard(&vault.window);
            *window = None;
            vault.pause.resume();
            quiet.over();
            drop(window);
            told();
        });
        Ok(())
    }

    /// A build without the helper: the same to the person as one that is not signed.
    pub fn no_helper(&self) {
        *guard(&self.said) = Some(Said::Unsigned);
    }

    /// Waits for the window's first word after `open`.
    pub fn first_word(&self) -> Said {
        let until = Instant::now() + OPENS;
        loop {
            if let Some(said) = *guard(&self.said) {
                return said;
            }
            if Instant::now() >= until {
                self.close().wait();
                return Said::Failed;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Tells the window to close; it forgets everything and ends.
    pub fn close(&self) -> Closing {
        Closing(guard(&self.window).as_mut().map(|window| {
            window.stdin = None;
            window.child.clone()
        }))
    }

    /// The page says who is signed in: only that person's window stays.
    pub fn close_for_others(&self, tenant: &str, user: &str) -> Closing {
        let theirs = guard(&self.window).as_ref().is_some_and(|window| {
            window.owner.workspace_id == tenant && window.owner.user_id == user
        });
        if theirs {
            Closing(None)
        } else {
            self.close()
        }
    }

    /// This app ends: first the window, then a cua-driver that stands still may see that its connection is gone.
    pub fn quit(&self) {
        self.close().wait();
        self.pause.resume();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cua_host::random_hex;
    use std::os::unix::fs::PermissionsExt;

    const OPEN: &str =
        "echo '{\"vault\":\"open\"}'\n/bin/cat > /dev/null\necho '{\"vault\":\"closed\"}'";
    const DONE: &str = "echo '{\"vault\":\"wiped\"}'";

    fn owner(workspace: &str, user: &str) -> Owner {
        Owner {
            user_id: user.into(),
            workspace_id: workspace.into(),
        }
    }

    fn until(what: &str, is: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !is() {
            assert!(Instant::now() < end, "{what}");
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn alive(pid: i32) -> bool {
        // SAFETY: signal 0 only asks.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Stands in for the Bridge: what it was asked, and what it says.
    #[derive(Default)]
    struct Programs {
        refuse: Option<&'static str>,
        asked: Mutex<Vec<&'static str>>,
    }

    impl Quiet for Programs {
        fn ask(&self) -> Result<(), &'static str> {
            guard(&self.asked).push("ask");
            self.refuse.map_or(Ok(()), Err)
        }

        fn over(&self) {
            guard(&self.asked).push("over");
        }
    }

    /// A folder with a stand-in for the helper, which writes down what it got and then does `window` or `wipe`.
    struct World {
        dir: PathBuf,
        program: PathBuf,
        vault: Arc<Vault>,
        programs: Arc<Programs>,
    }

    impl World {
        fn new(window: &str, wipe: &str) -> Self {
            Self::pausing(window, wipe, Pause::default())
        }

        fn pausing(window: &str, wipe: &str, pause: Pause) -> Self {
            let dir = PathBuf::from("/tmp").join(format!("br-vault-{}", random_hex(6).unwrap()));
            fs::create_dir(&dir).unwrap();
            let (program, at) = (dir.join("helper"), dir.display());
            let script = format!(
                "#!/bin/sh\nat={at}\nread -r line\necho \"$* $line\" >> $at/got\n/usr/bin/env > $at/env\necho $$ >> $at/pids\nif [ \"$1\" = --vault-wipe ]; then\necho wipe >> $at/order\n{wipe}\nelse\n{window}\nfi\n"
            );
            crate::tests::write_script(&program, &script);
            let mut vault = Vault::new(dir.join("vault-wipes.json"));
            vault.pause = Arc::new(pause);
            World {
                dir,
                program,
                vault: Arc::new(vault),
                programs: Arc::default(),
            }
        }

        fn open(&self, of: &Owner) -> Result<(), &'static str> {
            let programs = self.programs.clone();
            self.vault
                .open(&self.program, of.clone(), || true, programs, || {})
        }

        /// The window is open; its process.
        fn opened(&self, of: &Owner) -> i32 {
            self.open(of).unwrap();
            assert_eq!(self.vault.first_word(), Said::Open);
            self.pids()[0]
        }

        fn finish(&self) -> bool {
            self.vault.finish(Some(&self.program), || {})
        }

        fn read(&self, name: &str) -> String {
            fs::read_to_string(self.dir.join(name)).unwrap_or_default()
        }

        fn pids(&self) -> Vec<i32> {
            let pids = self.read("pids");
            pids.lines().map(|pid| pid.parse().unwrap()).collect()
        }

        fn closed(&self) -> bool {
            guard(&self.vault.window).is_none()
        }
    }

    impl Drop for World {
        fn drop(&mut self) {
            self.vault.quit();
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn the_helper_gets_one_fixed_word_and_the_two_ids() {
        std::env::set_var("BR_VAULT_PROBE", "from the app");
        let world = World::new(OPEN, DONE);
        world.opened(&owner("tnt_a", "usr_1"));
        assert!(world.vault.add(&owner("tnt_b", "usr_2")));
        assert!(world.finish());
        assert_eq!(
            world.read("got"),
            "--vault-window {\"userId\":\"usr_1\",\"workspaceId\":\"tnt_a\"}\n--vault-wipe {\"userId\":\"usr_2\",\"workspaceId\":\"tnt_b\"}\n"
        );
        assert!(!world.read("env").contains("BR_VAULT_PROBE"));
    }

    /// Computer Use is still from before the window until its process is gone, not only until it was told to close.
    #[test]
    fn computer_use_stands_still_for_as_long_as_the_window_lives() {
        let world = World::new(
            "echo '{\"vault\":\"open\"}'\n/bin/cat > /dev/null\nexec > /dev/null\n/bin/sleep 0.4",
            DONE,
        );
        let (seen, pause) = (Arc::new(Mutex::new(vec![])), world.vault.pause.clone());
        let told = {
            let (seen, pause) = (seen.clone(), pause.clone());
            move || guard(&seen).push(pause.held())
        };
        let who = owner("tnt_a", "usr_1");
        assert!(!pause.held());
        world
            .vault
            .open(&world.program, who, || true, world.programs.clone(), told)
            .unwrap();
        assert!(pause.held());
        assert_eq!(world.vault.first_word(), Said::Open);
        let pid = world.pids()[0];
        let closing = world.vault.close();
        until("the pause is over", || {
            let held = pause.held();
            assert!(held || !alive(pid), "over before the window was gone");
            !held
        });
        closing.wait();
        until("the Bridge is told", || guard(&seen).len() == 2);
        assert_eq!(*guard(&seen), [true, false]);
        assert!(world.closed());
    }

    #[test]
    fn no_pause_no_window() {
        let world = World::pausing(OPEN, DONE, Pause::that_fails());
        assert_eq!(
            world.open(&owner("tnt_a", "usr_1")),
            Err("computer_use_running")
        );
        assert_eq!(world.read("got"), "", "it started");
        assert!(!world.vault.pause.held(), "it stays off for nothing");
        assert_eq!(*guard(&world.programs.asked), ["ask", "over"]);
    }

    /// The person hears why, and Computer Use goes on.
    #[test]
    fn no_window_while_the_persons_own_programs_run() {
        let mut world = World::new(OPEN, DONE);
        for why in [IN_USE, NOT_CHECKED] {
            world.programs = Arc::new(Programs {
                refuse: Some(why),
                ..Programs::default()
            });
            assert_eq!(world.open(&owner("tnt_a", "usr_1")), Err(why));
            assert_eq!(world.read("got"), "", "it started");
            assert!(!world.vault.pause.held() && world.closed());
        }
    }

    /// They stand still from before the window until its process is gone, not only until it was told to close.
    #[test]
    fn the_persons_programs_stand_still_for_as_long_as_the_window_lives() {
        let world = World::new(
            "echo '{\"vault\":\"open\"}'\n/bin/cat > /dev/null\nexec > /dev/null\n/bin/sleep 0.4",
            DONE,
        );
        let pid = world.opened(&owner("tnt_a", "usr_1"));
        assert_eq!(*guard(&world.programs.asked), ["ask"]);
        let closing = world.vault.close();
        until("they may go on", || {
            let over = guard(&world.programs.asked).len() == 2;
            assert!(!over || !alive(pid), "over before the window was gone");
            over
        });
        closing.wait();
        assert_eq!(*guard(&world.programs.asked), ["ask", "over"]);
    }

    #[test]
    fn a_window_that_never_starts_leaves_no_pause() {
        let mut world = World::new(OPEN, DONE);
        world.program = world.dir.join("none");
        world.open(&owner("tnt_a", "usr_1")).unwrap();
        assert_eq!(world.vault.first_word(), Said::Failed);
        assert!(!world.vault.pause.held() && world.closed());
        assert_eq!(*guard(&world.programs.asked), ["ask", "over"]);
    }

    /// Between the press and now somebody signed out, or Touch ID took a while.
    #[test]
    fn it_opens_only_while_the_person_is_still_the_same() {
        let world = World::new(OPEN, DONE);
        let who = owner("tnt_a", "usr_1");
        let programs = world.programs.clone();
        let opened = world
            .vault
            .open(&world.program, who, || false, programs, || {});
        assert_eq!(opened, Err("refused"));
        assert!(!world.vault.pause.held());
        assert_eq!(world.read("got"), "");
    }

    #[test]
    fn there_is_one_window() {
        let world = World::new(OPEN, DONE);
        let who = owner("tnt_a", "usr_1");
        world.opened(&who);
        assert_eq!(world.open(&who), Ok(()));
        assert_eq!(world.vault.first_word(), Said::Open);
        assert_eq!(world.open(&owner("tnt_a", "usr_2")), Err("refused"));
        assert_eq!(world.read("got").lines().count(), 1);
    }

    /// Fixed words only: anything else the helper says is nothing.
    #[test]
    fn the_first_word_is_one_of_three() {
        for (says, first) in [
            (OPEN, Said::Open),
            ("echo '{\"vault\":\"unsigned\"}'\nexit 1", Said::Unsigned),
            ("echo '{\"vault\":\"failed\"}'\nexit 1", Said::Failed),
            ("exit 1", Said::Failed),
            (
                "echo '{\"vault\":\"open\",\"title\":\"x\"}'\nexit 1",
                Said::Failed,
            ),
            ("exec /bin/sleep 60", Said::Failed),
        ] {
            let world = World::new(says, DONE);
            world.open(&owner("tnt_a", "usr_1")).unwrap();
            assert_eq!(world.vault.first_word(), first, "{says}");
            world.vault.close().wait();
            until("the pause is over", || !world.vault.pause.held());
        }
        let words = [Said::Open, Said::Unsigned, Said::Failed];
        assert_eq!(
            serde_json::to_string(&words).unwrap(),
            "[\"open\",\"unsigned\",\"failed\"]"
        );
    }

    #[test]
    fn it_closes_for_everybody_else_and_when_the_app_quits() {
        let world = World::new(OPEN, DONE);
        let who = owner("tnt_a", "usr_1");
        for (tenant, user) in [("tnt_a", "usr_2"), ("tnt_b", "usr_1")] {
            world.open(&who).unwrap();
            assert_eq!(world.vault.first_word(), Said::Open);
            let pid = *world.pids().last().unwrap();
            world.vault.close_for_others("tnt_a", "usr_1").wait();
            assert!(alive(pid), "the same person again, as on every page load");
            world.vault.close_for_others(tenant, user).wait();
            assert!(!alive(pid), "{tenant} {user}");
            until("it is gone", || world.closed());
        }
        world.open(&who).unwrap();
        assert_eq!(world.vault.first_word(), Said::Open);
        world.vault.quit();
        assert!(!alive(*world.pids().last().unwrap()));
        assert!(!world.vault.pause.held());
    }

    #[test]
    fn a_window_that_does_not_close_is_ended() {
        let world = World::new("echo '{\"vault\":\"open\"}'\nexec /bin/sleep 60", DONE);
        let pid = world.opened(&owner("tnt_a", "usr_1"));
        world.vault.close().wait();
        assert!(!alive(pid));
    }

    /// The window's process and the Agent's browser hold what is deleted, so both are ended first.
    #[test]
    fn a_wipe_begins_when_the_window_and_the_browser_are_gone() {
        let world = World::new(
            "echo '{\"vault\":\"open\"}'\n/bin/cat > /dev/null\n/bin/sleep 0.3\necho window >> $at/order",
            DONE,
        );
        let who = owner("tnt_a", "usr_1");
        let pid = world.opened(&who);
        assert!(world.vault.add(&who));
        let done = world.vault.finish(Some(&world.program), || {
            assert!(!alive(pid), "the window still runs");
            let order = world.read("order") + "browser\n";
            fs::write(world.dir.join("order"), order).unwrap();
        });
        assert!(done);
        assert_eq!(world.read("order"), "window\nbrowser\nwipe\n");
    }

    #[test]
    fn nothing_to_wipe_stops_nothing() {
        let world = World::new(OPEN, DONE);
        let pid = world.opened(&owner("tnt_a", "usr_1"));
        let done = world
            .vault
            .finish(Some(&world.program), || panic!("the browser was stopped"));
        assert!(done && alive(pid));
    }

    /// Only 「wiped」 and a good end cross it off. Everything else stays, over a restart too, and no vault opens.
    #[test]
    fn a_wipe_stays_until_the_helper_says_it_is_done() {
        let who = owner("tnt_a", "usr_1");
        for wipe in [
            "echo '{\"vault\":\"failed\"}'\nexit 1",
            "echo '{\"vault\":\"unsigned\"}'\nexit 1",
            "exit 0",
            "echo '{\"vault\":\"wiped\"}'\nexit 1",
            "echo '{\"vault\":\"wiped\"}'\necho '{\"vault\":\"failed\"}'",
            "exec /bin/sleep 60",
        ] {
            let world = World::new(OPEN, wipe);
            assert!(world.vault.add(&who));
            assert!(!world.finish(), "{wipe}");
            assert_eq!(world.open(&who), Err(WIPING), "{wipe}");
            assert_eq!(world.open(&owner("tnt_b", "usr_2")), Err(WIPING));
            let next = Vault::new(world.dir.join("vault-wipes.json"));
            assert_eq!(next.owed().unwrap(), std::slice::from_ref(&who), "{wipe}");
            assert!(!next.finish(None, || {}), "no helper is not done");
            assert!(!next.clear());
        }
    }

    #[test]
    fn each_vault_is_crossed_off_by_itself() {
        let world = World::new(
            OPEN,
            "case $line in *usr_1*) echo '{\"vault\":\"wiped\"}';; *) exit 1;; esac",
        );
        let (first, second) = (owner("tnt_a", "usr_1"), owner("tnt_a", "usr_2"));
        for who in [&second, &first, &second] {
            assert!(world.vault.add(who));
        }
        assert!(!world.finish());
        assert_eq!(world.vault.owed().unwrap(), [second]);
    }

    #[test]
    fn the_list_holds_ids_only_and_nobody_else_reads_it() {
        let world = World::new(OPEN, DONE);
        assert!(world.vault.clear());
        assert!(world.vault.add(&owner("tnt_a", "usr_1")));
        assert_eq!(
            world.read("vault-wipes.json"),
            "[{\"userId\":\"usr_1\",\"workspaceId\":\"tnt_a\"}]"
        );
        let file = fs::metadata(world.dir.join("vault-wipes.json")).unwrap();
        assert_eq!(file.permissions().mode() & 0o777, 0o600);
        assert!(world.finish() && world.vault.clear());
        world.opened(&owner("tnt_a", "usr_1"));
    }

    /// Not known is not empty.
    #[test]
    fn a_damaged_list_keeps_every_vault_closed_and_stays_as_it_is() {
        let who = owner("tnt_a", "usr_1");
        for damaged in [
            "",
            "{}",
            "[{\"userId\":\"usr_1\"}]",
            "[{\"userId\":\"../x\",\"workspaceId\":\"tnt_a\"}]",
            "[{\"userId\":\"usr_1\",\"workspaceId\":\"tnt_a\",\"path\":\"/\"}]",
        ] {
            let world = World::new(OPEN, DONE);
            fs::write(world.dir.join("vault-wipes.json"), damaged).unwrap();
            assert!(!world.vault.clear(), "{damaged}");
            assert!(!world.vault.add(&who), "{damaged}");
            assert!(!world.finish(), "{damaged}");
            assert_eq!(world.open(&who), Err(WIPING), "{damaged}");
            assert_eq!(world.read("vault-wipes.json"), damaged);
            assert_eq!(world.read("got"), "", "{damaged}");
        }
        let world = World::new(OPEN, DONE);
        fs::create_dir(world.dir.join("vault-wipes.json")).unwrap();
        assert_eq!(world.open(&who), Err(WIPING), "it cannot be read");
    }

    #[test]
    fn the_owner_is_the_pairings_or_nobody() {
        let line = |tenant: &str, user: &str| {
            format!("{{\"bridge_id\":\"brg_1\",\"desktop_public_key\":\"k\",\"tenant_id\":\"{tenant}\",\"user_id\":\"{user}\"}}")
        };
        assert_eq!(
            Owner::of_identity(&line("tnt_a", "usr_1")),
            Some(owner("tnt_a", "usr_1"))
        );
        let no_user = "{\"bridge_id\":\"brg_1\",\"tenant_id\":\"tnt_a\"}";
        let (swapped, path) = (line("usr_1", "tnt_a"), line("tnt_a", "usr_../x"));
        for wrong in ["", "{}", no_user, &swapped, &path] {
            assert_eq!(Owner::of_identity(wrong), None, "{wrong}");
        }
        let mut pairing = Pairing {
            bridge_id: "brg_1".into(),
            tenant_id: Some("tnt_a".into()),
            user_id: Some("usr_1".into()),
        };
        assert_eq!(Owner::of(&pairing), Some(owner("tnt_a", "usr_1")));
        pairing.tenant_id = None;
        assert_eq!(Owner::of(&pairing), None);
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
    const STATE: &str = include_str!("computer_use_app.rs");
    const BRIDGE: &str = include_str!("bridge.rs");

    /// The Bridge goes after the window, so its cua-driver never runs on while the window is still there.
    #[test]
    fn it_closes_first_when_the_app_quits() {
        let exit = body(APP, "RunEvent::Exit =>", "\n        }\n");
        let window = exit.find(".vault.quit();").expect("the window closes");
        assert!(window < exit.find(".bridge.shutdown()").unwrap(), "{exit}");
    }

    /// Signing out and starting a new sign-in both go through `end_agent_browser` (agent_browser.rs has those tests).
    #[test]
    fn it_closes_when_the_person_signs_out_or_somebody_else_signs_in() {
        let out = body(APP, "fn end_agent_browser(", "\n}\n");
        let closes = ".vault.close();thread::spawn(move||closing.wait());";
        assert!(out.contains(closes), "{out}");
        let signed_in = body(APP, "fn desktop_signed_in(", "\n}\n");
        let others = "=computer_use.vault.close_for_others(&tenant_id,&user_id);";
        assert!(signed_in.contains(others), "{signed_in}");
    }

    /// bridge.rs calls it before each Bridge starts and after it ends.
    #[test]
    fn the_app_gives_every_bridge_a_way_to_close_it() {
        let launch = body(APP, "vault_closes: {", "driver: cua_driver");
        let closes = "computer_use.vault.close().wait();";
        assert!(launch.contains(closes), "{launch}");
    }

    /// The pause that opening the window holds is the one that every cua-driver of the Bridge starts under.
    #[test]
    fn the_bridges_computer_use_stands_still_under_the_same_pause() {
        let launch = body(APP, "let launch = ComputerUseLaunch {", "vault_closes: {");
        let same = "pause:handle.state::<computer_use_app::ComputerUse>().vault.pause.clone(),";
        assert!(launch.contains(same), "{launch}");
        let start = body(BRIDGE, "let cua = match (", "let agent_browser =");
        let kept = "let(driver,pause)=(driver.clone(),launch.pause.clone());";
        assert!(start.contains(kept), "{start}");
        let under = "cua_host::drive(stream,&driver,pins,&pause)";
        assert!(start.contains(under), "{start}");
    }

    /// An earlier start may have been stopped in the middle of a wipe. The Bridge does not wait for this one.
    #[test]
    fn unfinished_wipes_begin_with_the_app_and_are_tried_again() {
        let setup = body(APP, "let wipes_handle =", "supervisor.run(entry, launch)");
        let again = ".finish_wipes();thread::sleep(vault::AGAIN);});ifletSome(entry)=";
        assert!(setup.contains(again), "{setup}");
        assert!(setup.contains("thread::spawn(move||loop{wipes_handle."));
    }

    /// Only the Bridge's 「no member any more」 asks for a wipe: nothing else in the app does.
    #[test]
    fn only_the_servers_word_that_the_person_left_asks_for_a_wipe() {
        let left = body(
            APP,
            "                    left: {",
            "\n                    },\n",
        );
        assert!(left.contains(".left(identity);"), "{left}");
        assert!(left.ends_with(".finish_wipes()});noted})"), "{left}");
        let mut asks = 0;
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        for file in fs::read_dir(source).unwrap().flatten() {
            if file.file_name() != "vault.rs" {
                let text = fs::read_to_string(file.path()).unwrap();
                let text: String = text.split_whitespace().collect();
                asks += text.matches(".vault.add(").count();
                asks += text.matches("(launch.left)(").count();
            }
        }
        assert_eq!(asks, 2, "ComputerUse::left and the supervisor");
    }

    /// The Bridge must not start a Computer Use step that would only wait.
    #[test]
    fn the_bridge_reads_computer_use_as_off_while_the_window_is_open() {
        let settings = body(STATE, "pub fn settings(&self)", "\n    }\n");
        for part in [
            "letfor_bridge=computer_use::forced_off(settings.clone(),self.vault.pause.held());",
            "computer_use::bridge_file(&for_bridge,",
        ] {
            assert!(settings.contains(part), "{settings}");
        }
    }
}
