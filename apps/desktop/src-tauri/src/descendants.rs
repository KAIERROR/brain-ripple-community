use std::{
    collections::{BTreeSet, HashSet},
    thread,
    time::{Duration, Instant},
};

/// How long the programs that an ended one left get to end by themselves, before SIGKILL.
const GROUP_ENDS_ITSELF: Duration = Duration::from_secs(2);
/// How long SIGKILL may take.
const GROUP_IS_KILLED: Duration = Duration::from_secs(1);
/// How often one search lists all programs, while each list shows new ones.
const LISTS: usize = 10;

/// A running program. macOS gives each one an `id` that no later program gets, unlike its pid.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Debug)]
pub struct Listed {
    pid: libc::pid_t,
    id: u64,
    /// The `id` of the program that started it, also when that one has ended since.
    parent: u64,
    group: libc::pid_t,
    /// It runs as the person who runs the app.
    ours: bool,
}

/// What ending programs needs from the computer.
pub trait System {
    /// All running programs. None when one of them could not be read.
    fn list(&mut self) -> Option<Vec<Listed>>;
    /// The program that has `pid` now.
    fn look(&mut self, pid: libc::pid_t) -> Option<Listed>;
    /// True while a program in `group` runs. One that has ended and is not reaped yet does not count. None when that
    /// could not be read.
    fn group_runs(&mut self, group: libc::pid_t) -> Option<bool>;
    /// To one program, or to a whole group (its number, negative).
    fn signal(&mut self, target: libc::pid_t, signal: libc::c_int);
}

/// What one program started, and what those started, in whatever group they are.
#[derive(Debug)]
pub struct Descendants {
    root: u64,
    /// The `id`s found so far and the root's, so that what an ended one started is still found.
    known: HashSet<u64>,
}

impl Descendants {
    /// `pid` is a child that is not reaped yet. None when it cannot be read.
    pub fn of(system: &mut dyn System, pid: libc::pid_t) -> Option<Self> {
        let root = system.look(pid)?.id;
        Some(Self {
            root,
            known: HashSet::from([root]),
        })
    }

    /// Those that run now. Lists again until a list shows no new one.
    fn running(&mut self, system: &mut dyn System) -> Option<Vec<Listed>> {
        let mut listed = Vec::new();
        for _ in 0..LISTS {
            listed = system.list()?;
            let before = self.known.len();
            loop {
                let known = self.known.len();
                for program in &listed {
                    if self.known.contains(&program.parent) {
                        self.known.insert(program.id);
                    }
                }
                if self.known.len() == known {
                    break;
                }
            }
            if self.known.len() == before {
                break;
            }
        }
        let root = self.root;
        listed.retain(|one| one.id != root && self.known.contains(&one.id));
        Some(listed)
    }
}

/// The descendants that run now. When that could not be read, they are given up: none gets a signal any more.
pub fn find(system: &mut dyn System, descendants: &mut Option<Descendants>) -> Vec<Listed> {
    let running = descendants
        .as_mut()
        .and_then(|descendants| descendants.running(system));
    if running.is_none() {
        *descendants = None;
    }
    running.unwrap_or_default()
}

/// True for a program of the app's own user that still has the pid and the group it was listed with.
fn is_still(system: &mut dyn System, listed: &Listed) -> bool {
    let Some(now) = system.look(listed.pid) else {
        return false;
    };
    now.ours && now.id == listed.id && now.group == listed.group
}

/// Signals `group`, and the `running` programs outside it: a whole group when the program that leads it is one of them,
/// else each by itself. Each is read again first, because its pid may belong to another program by now.
fn tell(system: &mut dyn System, group: libc::pid_t, running: &[Listed], signal: libc::c_int) {
    system.signal(-group, signal);
    let others: BTreeSet<_> = running
        .iter()
        .map(|program| program.group)
        .filter(|other| *other != group)
        .collect();
    for other in others {
        let members: Vec<_> = running.iter().filter(|one| one.group == other).collect();
        let leader = members.iter().find(|one| one.pid == other);
        let all_ours = members.iter().all(|one| one.ours);
        if all_ours && leader.is_some_and(|leader| is_still(system, leader)) {
            system.signal(-other, signal);
            continue;
        }
        for one in members {
            if is_still(system, one) {
                system.signal(one.pid, signal);
            }
        }
    }
}

/// Ends the programs left in `group`, and the `descendants` outside it. The group's leader has ended and must not be
/// reaped yet: until then no other program can get this number. SIGTERM comes first and only once, because Claude ends
/// the commands it runs only when it is asked to end. What starts after that may be part of ending.
///
/// True when all that could be found have ended. Never without `descendants`, and never when they or the group could not
/// be read or one belongs to another user: that one gets no signal.
pub fn end_group(
    system: &mut dyn System,
    group: libc::pid_t,
    descendants: &mut Option<Descendants>,
) -> bool {
    for (signal, limit) in [
        (libc::SIGTERM, GROUP_ENDS_ITSELF),
        (libc::SIGKILL, GROUP_IS_KILLED),
    ] {
        let sent = Instant::now();
        // Before the first signal: what ends with it no longer shows what it started.
        let running = find(system, descendants);
        tell(system, group, &running, signal);
        let mut none_left = false;
        while sent.elapsed() < limit {
            let running = find(system, descendants);
            let group_runs = system.group_runs(group);
            if running.is_empty() && group_runs != Some(true) {
                let known = descendants.is_some() && group_runs.is_some();
                // A program can start another and end while the list is read, so one empty list is not enough.
                if none_left || !known {
                    return known;
                }
                none_left = true;
                continue;
            }
            none_left = false;
            // Again and again: a program can start another just before it is killed.
            if signal == libc::SIGKILL {
                tell(system, group, &running, signal);
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    false
}

/// Whether a program in `group` runs, from what macOS answered to signal 0 for that group. EPERM has two meanings: all
/// have ended, or one that runs may not be signalled. Only a list of all programs tells them apart.
#[cfg(any(target_os = "macos", test))]
fn runs_in(
    group: libc::pid_t,
    answer: std::io::Result<()>,
    list: impl FnOnce() -> Option<Vec<Listed>>,
) -> Option<bool> {
    match answer {
        Ok(()) => Some(true),
        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => Some(false),
        Err(_) => list().map(|listed| listed.iter().any(|one| one.group == group)),
    }
}

pub struct ThisMac;

impl System for ThisMac {
    fn list(&mut self) -> Option<Vec<Listed>> {
        #[cfg(target_os = "macos")]
        return macos::list();
        // Linux gives a program whose parent has ended another parent, and has no such `id`.
        #[cfg(not(target_os = "macos"))]
        None
    }

    fn look(&mut self, pid: libc::pid_t) -> Option<Listed> {
        #[cfg(target_os = "macos")]
        return macos::look(pid).ok().flatten();
        #[cfg(not(target_os = "macos"))]
        {
            let _ = pid;
            None
        }
    }

    #[cfg(target_os = "macos")]
    fn group_runs(&mut self, group: libc::pid_t) -> Option<bool> {
        // SAFETY: signal 0 only asks; macOS leaves ended programs out.
        let answer = match unsafe { libc::kill(-group, 0) } {
            0 => Ok(()),
            _ => Err(std::io::Error::last_os_error()),
        };
        runs_in(group, answer, macos::list)
    }

    /// As on macOS. Linux counts ended programs in `kill(-group, 0)`, so this reads their states from /proc.
    #[cfg(not(target_os = "macos"))]
    fn group_runs(&mut self, group: libc::pid_t) -> Option<bool> {
        let in_group = |stat: String| {
            // "pid (name) state ppid pgrp ...", and the name can hold spaces and brackets.
            let mut fields = stat.rsplit(") ").next()?.split(' ');
            let state = fields.next()?;
            let pgrp: libc::pid_t = fields.nth(1)?.parse().ok()?;
            Some(pgrp == group && !matches!(state, "Z" | "X"))
        };
        let entries = std::fs::read_dir("/proc").ok()?;
        Some(entries.flatten().any(|entry| {
            let stat = std::fs::read_to_string(entry.path().join("stat"));
            stat.ok().and_then(in_group).unwrap_or(false)
        }))
    }

    fn signal(&mut self, target: libc::pid_t, signal: libc::c_int) {
        // 0 is the app's own group, -1 is every program, 1 is launchd.
        if target.abs() > 1 {
            // SAFETY: a plain system call. `end_group` and `tell` say why the target is ours.
            unsafe { libc::kill(target, signal) };
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::Listed;
    use std::{io, mem};

    /// xnu bsd/sys/proc_info_private.h: `struct proc_uniqidentifierinfo` and `struct proc_bsdinfowithuniqid`. The libc
    /// crate has neither, nor their numbers.
    const PROC_PIDUNIQIDENTIFIERINFO: libc::c_int = 17;
    const PROC_PIDT_BSDINFOWITHUNIQID: libc::c_int = 18;
    const PROC_ALL_PIDS: u32 = 1;

    #[repr(C)]
    struct Ids {
        _uuid: [u8; 16],
        id: u64,
        parent: u64,
        _versions: [i32; 2],
        _reserved: [u64; 2],
    }

    #[repr(C)]
    struct InfoWithIds {
        info: libc::proc_bsdinfo,
        ids: Ids,
    }

    const _: () = assert!(mem::size_of::<Ids>() == 56);
    const _: () = assert!(mem::size_of::<InfoWithIds>() == 192);

    /// # Safety
    /// `T` must be the plain C struct that `flavor` fills.
    unsafe fn read<T>(pid: libc::pid_t, flavor: libc::c_int) -> io::Result<T> {
        let size = mem::size_of::<T>() as libc::c_int;
        let mut info: T = mem::zeroed();
        let filled = libc::proc_pidinfo(pid, flavor, 0, (&raw mut info).cast(), size);
        match filled {
            _ if filled == size => Ok(info),
            ..=0 => Err(io::Error::last_os_error()),
            _ => Err(io::ErrorKind::InvalidData.into()),
        }
    }

    /// Another user's program: macOS tells its ids and its group, but not in one answer.
    fn look_at_another_users(pid: libc::pid_t) -> io::Result<Listed> {
        // SAFETY: the structs of these numbers.
        let (ids, info) = unsafe {
            (
                read::<Ids>(pid, PROC_PIDUNIQIDENTIFIERINFO)?,
                read::<libc::proc_bsdshortinfo>(pid, libc::PROC_PIDT_SHORTBSDINFO)?,
            )
        };
        Ok(Listed {
            pid,
            id: ids.id,
            parent: ids.parent,
            group: info.pbsi_pgid as libc::pid_t,
            ours: false,
        })
    }

    /// Ok(None): no program with this pid runs (one that has ended and is not reaped yet does not run).
    pub fn look(pid: libc::pid_t) -> io::Result<Option<Listed>> {
        // SAFETY: the struct of this number.
        let read = unsafe { read::<InfoWithIds>(pid, PROC_PIDT_BSDINFOWITHUNIQID) };
        // SAFETY: only asks for the app's own user.
        let user = unsafe { libc::getuid() };
        let found = match read {
            Ok(InfoWithIds { info, ids }) => Ok(Listed {
                pid,
                id: ids.id,
                parent: ids.parent,
                group: info.pbi_pgid as libc::pid_t,
                ours: info.pbi_uid == user && info.pbi_ruid == user,
            }),
            Err(error) if error.raw_os_error() == Some(libc::EPERM) => look_at_another_users(pid),
            Err(error) => Err(error),
        };
        match found {
            Ok(program) => Ok(Some(program)),
            Err(error) if error.raw_os_error() == Some(libc::ESRCH) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn list() -> Option<Vec<Listed>> {
        const PID: usize = mem::size_of::<libc::pid_t>();
        // SAFETY: without a buffer it only says how many bytes the pids need now.
        let bytes = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
        // Twice that, so that programs started since then fit too.
        let size = bytes.checked_mul(2)?;
        let mut pids: Vec<libc::pid_t> = vec![0; usize::try_from(size).ok()? / PID];
        let room = pids.as_mut_ptr().cast();
        // SAFETY: pids has room for `size` bytes.
        let filled = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, room, size) };
        if filled <= 0 || filled >= size {
            return None;
        }
        pids.truncate(filled as usize / PID);
        let mut programs = Vec::with_capacity(pids.len());
        for pid in pids {
            programs.extend(look(pid).ok()?);
        }
        Some(programs)
    }
}

#[cfg(test)]
mod tests {
    use super::{end_group, find, runs_in, Descendants, Listed, System, GROUP_ENDS_ITSELF};
    use std::{io, time::Duration};

    const TERM: libc::c_int = libc::SIGTERM;
    const KILL: libc::c_int = libc::SIGKILL;
    /// Has ended and is not reaped yet, so no list shows it.
    const BRIDGE: libc::pid_t = 10;

    fn id_of(pid: libc::pid_t) -> u64 {
        1000 + pid as u64
    }

    fn program(pid: libc::pid_t, parent: libc::pid_t, group: libc::pid_t) -> Listed {
        Listed {
            pid,
            id: id_of(pid),
            parent: id_of(parent),
            group,
            ours: true,
        }
    }

    fn another_users(program: Listed) -> Listed {
        Listed {
            ours: false,
            ..program
        }
    }

    type Change = Box<dyn FnOnce(&mut Fake)>;

    #[derive(Default)]
    struct Fake {
        running: Vec<Listed>,
        /// These end with SIGKILL only.
        stubborn: Vec<libc::pid_t>,
        unreadable: bool,
        group_unreadable: bool,
        /// Every list is followed by one more program.
        endless: bool,
        /// What happens right after the list with this number (the first one is 1).
        after: Vec<(usize, Change)>,
        /// What happens right after the first SIGKILL.
        killed: Option<Change>,
        lists: usize,
        sent: Vec<(libc::pid_t, libc::c_int)>,
    }

    impl System for Fake {
        fn list(&mut self) -> Option<Vec<Listed>> {
            self.lists += 1;
            assert!(self.lists < 5000, "the search does not end");
            let listed = self.running.clone();
            let unreadable = self.unreadable;
            if self.endless {
                let pid = 100 + self.lists as libc::pid_t;
                self.running.push(program(pid, BRIDGE, pid));
            }
            for (list, change) in std::mem::take(&mut self.after) {
                if list == self.lists {
                    change(self);
                } else {
                    self.after.push((list, change));
                }
            }
            (!unreadable).then_some(listed)
        }

        fn look(&mut self, pid: libc::pid_t) -> Option<Listed> {
            self.running.iter().find(|one| one.pid == pid).cloned()
        }

        fn group_runs(&mut self, group: libc::pid_t) -> Option<bool> {
            (!self.group_unreadable).then(|| self.running.iter().any(|one| one.group == group))
        }

        fn signal(&mut self, target: libc::pid_t, signal: libc::c_int) {
            self.sent.push((target, signal));
            let stubborn = &self.stubborn;
            self.running.retain(|one| {
                let told = one.ours && (one.pid == target || one.group == -target);
                !told || (signal == TERM && stubborn.contains(&one.pid))
            });
            if signal == KILL {
                if let Some(change) = self.killed.take() {
                    change(self);
                }
            }
        }
    }

    impl Fake {
        fn new(running: Vec<Listed>) -> Self {
            Self {
                running,
                ..Self::default()
            }
        }

        fn after(&mut self, list: usize, change: impl FnOnce(&mut Fake) + 'static) {
            self.after.push((list, Box::new(change)));
        }

        fn bridge(&mut self) -> Option<Descendants> {
            self.running.push(program(BRIDGE, 1, BRIDGE));
            let descendants = Descendants::of(self, BRIDGE);
            self.running.retain(|one| one.pid != BRIDGE);
            assert!(descendants.is_some());
            descendants
        }

        fn end(&mut self) -> bool {
            let mut descendants = self.bridge();
            end_group(self, BRIDGE, &mut descendants)
        }

        fn pids(&self) -> Vec<libc::pid_t> {
            self.running.iter().map(|one| one.pid).collect()
        }
    }

    /// The tests in spawn.rs count on this number (`TIME_TO_END`).
    #[test]
    fn what_is_told_to_end_gets_two_seconds() {
        assert_eq!(GROUP_ENDS_ITSELF, Duration::from_secs(2));
    }

    #[test]
    fn all_below_the_bridge_end_and_nothing_else() {
        // 20 is a Claude in the Bridge's group, 30 a command it runs, 31 a program of that command. 40 is not below it.
        let mut fake = Fake::new(vec![
            program(31, 30, 30),
            program(30, 20, 30),
            program(20, BRIDGE, BRIDGE),
            program(40, 1, 40),
        ]);
        assert!(fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM), (-30, TERM)]);
        assert_eq!(fake.pids(), [40]);
    }

    #[test]
    fn what_was_noted_ends_also_when_its_parent_has_ended() {
        let mut fake = Fake::new(vec![program(20, BRIDGE, BRIDGE), program(30, 20, 30)]);
        let mut descendants = fake.bridge();
        assert_eq!(find(&mut fake, &mut descendants).len(), 2);
        fake.running.retain(|one| one.pid != 20);
        assert!(end_group(&mut fake, BRIDGE, &mut descendants));
        assert_eq!(fake.sent, [(-BRIDGE, TERM), (-30, TERM)]);
    }

    #[test]
    fn a_group_that_another_program_leads_is_not_signalled_whole() {
        let mut fake = Fake::new(vec![program(30, BRIDGE, 50), program(50, 1, 50)]);
        assert!(fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM), (30, TERM)]);
        assert_eq!(fake.pids(), [50]);
    }

    #[test]
    fn another_users_program_gets_no_signal_and_is_not_said_to_have_ended() {
        let mut fake = Fake::new(vec![
            another_users(program(60, BRIDGE, 60)),
            program(61, 60, 60),
            program(70, BRIDGE, 70),
            another_users(program(71, 70, 70)),
        ]);
        assert!(!fake.end());
        assert_eq!(fake.sent[..3], [(-BRIDGE, TERM), (61, TERM), (70, TERM)]);
        let rest = &fake.sent[3..];
        assert!(rest.iter().all(|sent| *sent == (-BRIDGE, KILL)));
        assert_eq!(fake.pids(), [60, 71]);
    }

    #[test]
    fn a_pid_that_another_program_has_by_now_gets_no_signal() {
        let mut fake = Fake::new(vec![
            program(30, BRIDGE, 30),
            program(32, BRIDGE, 50),
            program(50, 1, 50),
        ]);
        // The second list shows nothing new, so the signals follow it.
        fake.after(2, |fake| {
            for one in &mut fake.running {
                one.id += 500;
                one.parent = id_of(1);
            }
        });
        assert!(fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM)]);
        assert_eq!(fake.pids(), [30, 32, 50]);
    }

    #[test]
    fn without_a_whole_list_only_the_bridges_group_gets_a_signal() {
        let running = vec![program(20, BRIDGE, BRIDGE), program(30, 20, 30)];
        let mut fake = Fake::new(running.clone());
        fake.unreadable = true;
        assert!(!fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM)]);
        assert_eq!(fake.pids(), [30]);
        // The same from the moment a list fails.
        let mut fake = Fake::new(running);
        fake.stubborn = vec![30];
        fake.after(2, |fake| fake.unreadable = true);
        assert!(!fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM), (-30, TERM)]);
        assert_eq!(fake.pids(), [30]);
    }

    #[test]
    fn what_starts_during_the_search_is_found_too() {
        let mut fake = Fake::new(vec![program(30, BRIDGE, 30)]);
        fake.after(1, |fake| fake.running.push(program(31, 30, 31)));
        assert!(fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM), (-30, TERM), (-31, TERM)]);
    }

    #[test]
    fn a_search_that_always_finds_more_ends() {
        let mut fake = Fake::new(Vec::new());
        fake.endless = true;
        assert!(!fake.end());
    }

    #[test]
    fn what_does_not_end_when_asked_is_killed_in_any_group() {
        let mut fake = Fake::new(vec![program(30, BRIDGE, 30)]);
        fake.stubborn = vec![30];
        assert!(fake.end());
        let both = [(-BRIDGE, TERM), (-30, TERM), (-BRIDGE, KILL), (-30, KILL)];
        assert_eq!(fake.sent, both);
    }

    #[test]
    fn what_a_program_starts_in_order_to_end_is_left_to_finish() {
        let mut fake = Fake::new(vec![program(30, BRIDGE, 30)]);
        fake.stubborn = vec![30];
        fake.after(3, |fake| fake.running.push(program(33, 30, 33)));
        fake.after(6, |fake| fake.running.clear());
        assert!(fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM), (-30, TERM)]);
    }

    #[test]
    fn one_empty_list_does_not_say_that_all_have_ended() {
        let mut fake = Fake::new(vec![program(30, BRIDGE, 30)]);
        // 30 started it just before it ended, while the third list was read.
        fake.after(3, |fake| fake.running.push(program(34, 30, 34)));
        assert!(fake.end());
        assert_eq!(fake.sent.last(), Some(&(-34, KILL)));
        assert!(fake.running.is_empty());
    }

    #[test]
    fn what_starts_in_the_group_while_it_is_killed_is_killed_too() {
        let mut fake = Fake::new(vec![program(20, BRIDGE, BRIDGE)]);
        fake.stubborn = vec![20];
        // Its starter ended before any list showed it, so only its group tells that it is the Bridge's.
        fake.killed = Some(Box::new(|fake: &mut Fake| {
            fake.running.push(program(35, 1, BRIDGE));
        }));
        assert!(fake.end());
        let all = [(-BRIDGE, TERM), (-BRIDGE, KILL), (-BRIDGE, KILL)];
        assert_eq!(fake.sent, all);
        assert!(fake.running.is_empty());
    }

    #[test]
    fn a_group_that_cannot_be_read_is_not_said_to_have_ended() {
        let mut fake = Fake::new(vec![program(20, BRIDGE, BRIDGE)]);
        fake.group_unreadable = true;
        assert!(!fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM)]);
    }

    #[test]
    fn a_group_that_may_not_be_signalled_has_ended_only_when_no_list_shows_it() {
        fn not_asked() -> Option<Vec<Listed>> {
            panic!("no list is needed")
        }
        let error = |code| Err(io::Error::from_raw_os_error(code));
        assert_eq!(runs_in(BRIDGE, Ok(()), not_asked), Some(true));
        let gone = runs_in(BRIDGE, error(libc::ESRCH), not_asked);
        assert_eq!(gone, Some(false));
        let refused = |list| runs_in(BRIDGE, error(libc::EPERM), || list);
        let elsewhere = program(50, 1, 50);
        let inside = another_users(program(60, 1, BRIDGE));
        assert_eq!(refused(Some(vec![elsewhere.clone()])), Some(false));
        assert_eq!(refused(Some(vec![elsewhere, inside])), Some(true));
        assert_eq!(refused(None), None);
    }

    #[test]
    fn without_descendants_nothing_is_searched() {
        let mut fake = Fake::new(vec![program(20, BRIDGE, BRIDGE), program(30, 20, 30)]);
        assert!(!end_group(&mut fake, BRIDGE, &mut None));
        assert_eq!(fake.lists, 0);
        assert_eq!(fake.sent, [(-BRIDGE, TERM)]);
        assert_eq!(fake.pids(), [30]);
    }

    #[test]
    fn a_group_that_its_leader_has_left_is_not_signalled_whole() {
        // 40 is in the group that 30 leads, but not below the Bridge.
        let mut fake = Fake::new(vec![
            program(30, BRIDGE, 30),
            program(40, 1, 30),
            program(50, 1, 50),
        ]);
        // The second list shows nothing new, so the signals follow it.
        fake.after(2, |fake| fake.running[0].group = 50);
        assert!(fake.end());
        assert_eq!(fake.sent, [(-BRIDGE, TERM), (-BRIDGE, KILL), (30, KILL)]);
        assert_eq!(fake.pids(), [40, 50]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_tells_who_started_a_program_and_lists_it_until_it_ends() {
        use super::ThisMac;
        let own = std::process::id() as libc::pid_t;
        let mut sleep = std::process::Command::new("/bin/sleep")
            .arg("20")
            .spawn()
            .unwrap();
        let pid = sleep.id() as libc::pid_t;
        let parent = ThisMac.look(own).unwrap();
        let child = ThisMac.look(pid).unwrap();
        assert_eq!(child.parent, parent.id);
        assert_ne!(child.id, parent.id);
        assert_eq!(child.group, parent.group);
        assert!(child.ours && parent.ours);
        let listed = ThisMac.list().unwrap();
        assert!(listed.iter().any(|one| one.id == child.id));
        // launchd belongs to another user and can be read too.
        assert!(listed.iter().any(|one| one.pid == 1 && !one.ours));
        sleep.kill().unwrap();
        sleep.wait().unwrap();
        assert!(ThisMac.look(pid).is_none_or(|now| now.id != child.id));
    }
}
