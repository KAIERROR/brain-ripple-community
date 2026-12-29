#[cfg(target_os = "macos")]
use std::{
    ffi::CString,
    os::unix::{
        ffi::OsStrExt,
        io::{FromRawFd, RawFd},
    },
};
use std::{
    ffi::OsString,
    fs::File,
    io::{self, Read},
    os::unix::process::ExitStatusExt,
    path::Path,
    process::ExitStatus,
    thread,
};

use crate::descendants::{end_group, find, Descendants, ThisMac};

/// The programs the app starts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Program {
    /// The Bridge's Node (from the runtime copy outside the app, runtime.rs).
    BridgeNode,
    /// The login shell read for PATH (shell_path.rs).
    LoginShell,
    /// `claude` / `codex` asked for their login state (engine.rs).
    EngineCheck,
    /// cua-driver, inside the app (cua_host.rs).
    CuaDriver,
    /// The vault helper, which opens the Agent's browser (agent_browser.rs).
    AgentBrowser,
}

#[cfg(any(target_os = "macos", test))]
pub fn disclaims(program: Program) -> bool {
    match program {
        Program::CuaDriver => false,
        Program::BridgeNode
        | Program::LoginShell
        | Program::EngineCheck
        | Program::AgentBrowser => true,
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    fn responsibility_spawnattrs_setdisclaim(
        attrs: *mut libc::posix_spawnattr_t,
        disclaim: libc::c_int,
    ) -> libc::c_int;
}

/// What to start.
pub struct Launch<'a> {
    /// Which program, for the macOS disclaim; nothing else reads it.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub program: Program,
    pub path: &'a Path,
    pub args: Vec<OsString>,
    /// The whole environment of the child.
    pub env: Vec<(OsString, OsString)>,
    pub stdin: bool,
    pub stdout: bool,
    pub stderr: bool,
    /// Its own process group (pgid = its pid). When the program has ended, however it ended, `Process` ends what is
    /// left in that group before it says so.
    pub new_group: bool,
    /// With `new_group`: also end what the program started in other groups (descendants.rs). Start it `suspended`, so that
    /// it cannot have ended before it is known.
    pub descendants: bool,
    pub suspended: bool,
}

impl<'a> Launch<'a> {
    pub fn new(program: Program, path: &'a Path) -> Self {
        Self {
            program,
            path,
            args: Vec::new(),
            env: Vec::new(),
            stdin: false,
            stdout: false,
            stderr: false,
            new_group: false,
            descendants: false,
            suspended: false,
        }
    }
}

/// A started program.
#[derive(Debug)]
pub struct Process {
    pid: libc::pid_t,
    /// Started with `new_group`: its pid is also the number of its group.
    leads_group: bool,
    descendants: Option<Descendants>,
    all_ended: bool,
    pub stdin: Option<File>,
    pub stdout: Option<File>,
    pub stderr: Option<File>,
    exit: Option<ExitStatus>,
}

#[cfg(target_os = "macos")]
fn cstring(bytes: &[u8]) -> io::Result<CString> {
    CString::new(bytes).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL in argument"))
}

#[cfg(target_os = "macos")]
/// A pipe whose both ends close on exec; the child's end is dup2'ed onto 0, 1 or 2 (which clears that flag).
fn pipe() -> io::Result<(RawFd, RawFd)> {
    let mut fds = [0; 2];
    // SAFETY: fds has room for two descriptors.
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for fd in fds {
        // SAFETY: fd was just opened.
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    Ok((fds[0], fds[1]))
}

#[cfg(target_os = "macos")]
fn check(code: libc::c_int) -> io::Result<()> {
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(code))
    }
}

/// Starts `launch`. Fails without starting anything when disclaim cannot be set.
pub fn spawn(launch: Launch<'_>) -> io::Result<Process> {
    #[cfg(target_os = "macos")]
    return spawn_macos(launch);
    // The desktop app ships for macOS only; elsewhere (CI checks) there are no app permissions to disclaim, so a plain
    // spawn with the same environment, stdio and process group rules.
    #[cfg(not(target_os = "macos"))]
    spawn_plain(launch)
}

#[cfg(not(target_os = "macos"))]
fn spawn_plain(launch: Launch<'_>) -> io::Result<Process> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    let piped = |wanted: bool| {
        if wanted {
            Stdio::piped()
        } else {
            Stdio::null()
        }
    };
    let mut command = Command::new(launch.path);
    command
        .args(&launch.args)
        .env_clear()
        .envs(launch.env.iter().map(|(key, value)| (key, value)))
        .stdin(piped(launch.stdin))
        .stdout(piped(launch.stdout))
        .stderr(piped(launch.stderr));
    if launch.new_group {
        command.process_group(0);
    }
    let mut child = command.spawn()?;
    let file = |fd: Option<std::os::fd::OwnedFd>| fd.map(File::from);
    // The std Child is dropped without being reaped (dropping does not wait or kill); Process reaps the pid.
    let pid = child.id() as libc::pid_t;
    Ok(Process {
        pid,
        leads_group: launch.new_group,
        descendants: descendants_of(pid, launch.descendants),
        all_ended: false,
        stdin: file(child.stdin.take().map(Into::into)),
        stdout: file(child.stdout.take().map(Into::into)),
        stderr: file(child.stderr.take().map(Into::into)),
        exit: None,
    })
}

#[cfg(target_os = "macos")]
fn spawn_macos(launch: Launch<'_>) -> io::Result<Process> {
    let path = cstring(launch.path.as_os_str().as_bytes())?;
    let mut args = vec![path.clone()];
    for arg in &launch.args {
        args.push(cstring(arg.as_bytes())?);
    }
    let mut env = Vec::new();
    for (key, value) in &launch.env {
        let mut pair = key.as_bytes().to_vec();
        pair.push(b'=');
        pair.extend_from_slice(value.as_bytes());
        env.push(cstring(&pair)?);
    }
    let mut argv: Vec<*mut libc::c_char> = args.iter().map(|arg| arg.as_ptr() as *mut _).collect();
    argv.push(std::ptr::null_mut());
    let mut envp: Vec<*mut libc::c_char> = env.iter().map(|var| var.as_ptr() as *mut _).collect();
    envp.push(std::ptr::null_mut());
    let null = cstring(b"/dev/null")?;

    // (parent end, child end, child fd, parent reads)
    let mut pipes: Vec<(RawFd, RawFd, RawFd)> = Vec::new();
    let close_all = |pipes: &Vec<(RawFd, RawFd, RawFd)>| {
        for (a, b, _) in pipes {
            // SAFETY: both ends are ours.
            unsafe {
                libc::close(*a);
                libc::close(*b);
            }
        }
    };
    for (wanted, target) in [(launch.stdin, 0), (launch.stdout, 1), (launch.stderr, 2)] {
        if wanted {
            match pipe() {
                // stdin: the child reads (read end), the app writes; stdout/stderr the other way.
                Ok((read, write)) if target == 0 => pipes.push((write, read, target)),
                Ok((read, write)) => pipes.push((read, write, target)),
                Err(error) => {
                    close_all(&pipes);
                    return Err(error);
                }
            }
        }
    }

    // SAFETY: attributes and file actions are initialised before use and destroyed after posix_spawn; argv/envp are
    // NUL-terminated and outlive the call; every descriptor passed is open.
    unsafe {
        let mut actions: libc::posix_spawn_file_actions_t = std::mem::zeroed();
        let mut attrs: libc::posix_spawnattr_t = std::mem::zeroed();
        check(libc::posix_spawn_file_actions_init(&mut actions))?;
        if let Err(error) = check(libc::posix_spawnattr_init(&mut attrs)) {
            libc::posix_spawn_file_actions_destroy(&mut actions);
            close_all(&pipes);
            return Err(error);
        }
        let prepared = (|| -> io::Result<()> {
            for target in 0..3 {
                match pipes.iter().find(|(_, _, fd)| *fd == target) {
                    Some((_, child, _)) => check(libc::posix_spawn_file_actions_adddup2(
                        &mut actions,
                        *child,
                        target,
                    ))?,
                    None => check(libc::posix_spawn_file_actions_addopen(
                        &mut actions,
                        target,
                        null.as_ptr(),
                        if target == 0 {
                            libc::O_RDONLY
                        } else {
                            libc::O_WRONLY
                        },
                        0,
                    ))?,
                }
            }
            let mut flags = libc::POSIX_SPAWN_CLOEXEC_DEFAULT
                | libc::POSIX_SPAWN_SETSIGDEF
                | libc::POSIX_SPAWN_SETSIGMASK;
            if launch.new_group {
                flags |= libc::POSIX_SPAWN_SETPGROUP;
                check(libc::posix_spawnattr_setpgroup(&mut attrs, 0))?;
            }
            if launch.suspended {
                flags |= libc::POSIX_SPAWN_START_SUSPENDED;
            }
            check(libc::posix_spawnattr_setflags(
                &mut attrs,
                flags as libc::c_short,
            ))?;
            let mut defaults: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut defaults);
            libc::sigaddset(&mut defaults, libc::SIGPIPE);
            check(libc::posix_spawnattr_setsigdefault(&mut attrs, &defaults))?;
            let mut mask: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut mask);
            check(libc::posix_spawnattr_setsigmask(&mut attrs, &mask))?;
            if disclaims(launch.program) {
                check(responsibility_spawnattrs_setdisclaim(&mut attrs, 1))?;
            }
            Ok(())
        })();
        let mut pid = 0;
        let spawned = prepared.and_then(|()| {
            check(libc::posix_spawn(
                &mut pid,
                path.as_ptr(),
                &actions,
                &attrs,
                argv.as_ptr(),
                envp.as_ptr(),
            ))
        });
        libc::posix_spawnattr_destroy(&mut attrs);
        libc::posix_spawn_file_actions_destroy(&mut actions);
        if let Err(error) = spawned {
            close_all(&pipes);
            return Err(error);
        }
        let mut process = Process {
            pid,
            leads_group: launch.new_group,
            descendants: descendants_of(pid, launch.descendants),
            all_ended: false,
            stdin: None,
            stdout: None,
            stderr: None,
            exit: None,
        };
        for (parent, child, target) in pipes {
            libc::close(child);
            let file = Some(File::from_raw_fd(parent));
            match target {
                0 => process.stdin = file,
                1 => process.stdout = file,
                _ => process.stderr = file,
            }
        }
        Ok(process)
    }
}

fn descendants_of(pid: libc::pid_t, wanted: bool) -> Option<Descendants> {
    if !wanted {
        return None;
    }
    Descendants::of(&mut ThisMac, pid)
}

impl Process {
    pub fn id(&self) -> u32 {
        self.pid as u32
    }

    /// Notes what the program has started so far. Call it before asking the program to end: one that it ends then no
    /// longer shows what it started itself.
    pub fn note_descendants(&mut self) {
        find(&mut ThisMac, &mut self.descendants);
    }

    /// With `descendants`, once the exit status is there: true when everything the program started, as far as it could
    /// be found, is known to have ended too.
    pub fn all_ended(&self) -> bool {
        self.all_ended
    }

    /// True when the program has ended. This does not reap it, so its pid stays taken.
    fn has_ended(&self, options: libc::c_int) -> io::Result<bool> {
        loop {
            // SAFETY: siginfo_t is plain data. With WNOHANG and a running child it stays zero.
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            // SAFETY: pid is our unreaped child and info has room for the answer.
            let done = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT | options,
                )
            };
            if done == 0 {
                return Ok(info.si_signo == libc::SIGCHLD);
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }

    fn reap(&mut self, options: libc::c_int) -> io::Result<Option<ExitStatus>> {
        if let Some(exit) = self.exit {
            return Ok(Some(exit));
        }
        if self.leads_group {
            if !self.has_ended(options)? {
                return Ok(None);
            }
            self.all_ended = end_group(&mut ThisMac, self.pid, &mut self.descendants);
        }
        let mut status = 0;
        loop {
            // SAFETY: pid is our child and is reaped only here.
            let done = unsafe { libc::waitpid(self.pid, &mut status, options) };
            if done == self.pid {
                let exit = ExitStatus::from_raw(status);
                self.exit = Some(exit);
                return Ok(Some(exit));
            }
            if done == 0 {
                return Ok(None);
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }

    /// The exit status once the program has ended. With `new_group` that call takes a moment longer when something is
    /// left in the group (`end_group`).
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.reap(libc::WNOHANG)
    }

    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        self.stdin = None;
        self.reap(0)
            .map(|exit| exit.expect("waitpid without WNOHANG returns the child"))
    }

    /// Lets a program started `suspended` run (SIGCONT); nothing for one already running.
    pub fn resume(&mut self) -> io::Result<()> {
        if self.exit.is_none() {
            // SAFETY: pid is our unreaped child.
            if unsafe { libc::kill(self.pid, libc::SIGCONT) } != 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }

    /// SIGKILL, unless it already ended (its pid is not reused until it is reaped).
    pub fn kill(&mut self) -> io::Result<()> {
        if self.exit.is_none() {
            // SAFETY: pid is our unreaped child.
            unsafe { libc::kill(self.pid, libc::SIGKILL) };
        }
        Ok(())
    }
}

/// Runs `launch` to the end and returns its exit status, stdout and stderr (stdin is /dev/null).
pub fn output(mut launch: Launch<'_>) -> io::Result<(ExitStatus, Vec<u8>, Vec<u8>)> {
    launch.stdin = false;
    launch.stdout = true;
    launch.stderr = true;
    let mut process = spawn(launch)?;
    let mut stderr = process.stderr.take();
    let errors = thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(stderr) = stderr.as_mut() {
            let _ = stderr.read_to_end(&mut bytes);
        }
        bytes
    });
    let mut out = Vec::new();
    if let Some(mut stdout) = process.stdout.take() {
        let _ = stdout.read_to_end(&mut out);
    }
    let err = errors.join().unwrap_or_default();
    Ok((process.wait()?, out, err))
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::output;
    use super::{disclaims, spawn, Launch, Process, Program};
    #[cfg(target_os = "macos")]
    use std::io::Write;
    use std::{
        ffi::OsString,
        fs::File,
        io::{BufRead, BufReader, Read},
        path::Path,
        time::{Duration, Instant},
    };

    #[test]
    fn only_cua_driver_keeps_the_apps_permissions() {
        assert!(!disclaims(Program::CuaDriver));
        for program in [
            Program::BridgeNode,
            Program::LoginShell,
            Program::EngineCheck,
            Program::AgentBrowser,
        ] {
            assert!(
                disclaims(program),
                "{program:?} must be started with disclaim"
            );
        }
    }

    fn sh(script: &str) -> Launch<'static> {
        let mut launch = Launch::new(Program::LoginShell, Path::new("/bin/sh"));
        launch.args = vec![OsString::from("-c"), OsString::from(script)];
        launch
    }

    /// A shell in its own group that runs `left` beside it and, when its stdin closes, `end`. Returns once `left` has
    /// said "ready"; what both say after that is in the reader.
    fn shell_with(left: &str, end: &str) -> (Process, BufReader<File>) {
        let mut launch = sh(&format!("({left}) & read line; {end}"));
        launch.stdin = true;
        launch.stdout = true;
        launch.new_group = true;
        let mut process = spawn(launch).unwrap();
        let mut said = BufReader::new(process.stdout.take().unwrap());
        let mut line = String::new();
        said.read_line(&mut line).unwrap();
        assert_eq!(line, "ready\n");
        (process, said)
    }

    /// Takes a moment to end when it is told to. `$$` is the shell's pid, which must still be taken then.
    const ENDS_WHEN_TOLD: &str = "trap 'echo told; sleep 0.3; \
                                  if kill -0 $$; then echo left ended; else echo leader gone; fi; exit' TERM; \
                                  sleep 20 >/dev/null & echo ready; wait";

    /// How long that may take before it is killed: `GROUP_ENDS_ITSELF`, which a test in descendants.rs compares with
    /// the same number. Written out here, so that a shorter limit fails these tests too.
    const TIME_TO_END: Duration = Duration::from_secs(2);

    /// What `ENDS_WHEN_TOLD` said after "ready", and how long it took to reap the shell. On a slow computer it may be
    /// killed before it has said the last line, but never before `TIME_TO_END` is over.
    #[track_caller]
    fn assert_it_could_end(said: &str, took: Duration) {
        if said == "told\n" {
            assert!(took >= TIME_TO_END, "killed too early, after {took:?}");
        } else {
            assert_eq!(said, "told\nleft ended\n", "after {took:?}");
        }
    }

    fn rest(mut said: BufReader<File>) -> String {
        let mut rest = String::new();
        said.read_to_string(&mut rest).unwrap();
        rest
    }

    #[test]
    fn what_an_ended_program_leaves_in_its_group_ends_before_the_program_is_reaped() {
        let (mut process, said) = shell_with(ENDS_WHEN_TOLD, "exit 7");
        let started = Instant::now();
        assert_eq!(process.wait().unwrap().code(), Some(7));
        let took = started.elapsed();
        assert_it_could_end(&rest(said), took);
        // The same when the program was killed and could end nothing itself.
        let (mut process, said) = shell_with(ENDS_WHEN_TOLD, "exit 7");
        process.kill().unwrap();
        let started = Instant::now();
        assert_eq!(process.wait().unwrap().code(), None);
        let took = started.elapsed();
        assert_it_could_end(&rest(said), took);
    }

    #[test]
    fn a_program_that_leaves_nothing_is_not_waited_for() {
        let mut launch = sh("exit 0");
        launch.new_group = true;
        let mut process = spawn(launch).unwrap();
        let started = Instant::now();
        assert!(process.wait().unwrap().success());
        // It has ended but is not reaped yet while its group is asked about: it must not count as running.
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn what_ignores_the_signal_to_end_is_killed() {
        let (mut process, said) = shell_with("trap '' TERM; echo ready; sleep 20", "exit 0");
        let started = Instant::now();
        assert!(process.wait().unwrap().success());
        assert_eq!(rest(said), "");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_program_that_is_still_ending_keeps_what_it_started() {
        let (mut process, said) = shell_with(ENDS_WHEN_TOLD, "sleep 0.5; echo shell ended");
        assert_eq!(process.try_wait().unwrap(), None);
        drop(process.stdin.take());
        // Only the call that finds the shell ended waits for what it left.
        let took = loop {
            let started = Instant::now();
            if process.try_wait().unwrap().is_some() {
                break started.elapsed();
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let said = rest(said);
        let Some(left) = said.strip_prefix("shell ended\n") else {
            panic!("the shell did not say first that it ended: {said:?}");
        };
        assert_it_could_end(left, took);
    }

    /// Linux has no number that finds them (descendants.rs).
    #[cfg(target_os = "macos")]
    #[test]
    fn what_a_program_started_in_another_group_ends_with_it_only_when_wanted() {
        for descendants in [true, false] {
            // `set -m` gives what runs in the background a group of its own.
            let mut launch = sh("set -m; \
                                 (trap 'echo told; exit' TERM; echo ready; sleep 20 & wait) & \
                                 echo $!; read line");
            launch.stdin = true;
            launch.stdout = true;
            launch.new_group = true;
            launch.descendants = descendants;
            let mut process = spawn(launch).unwrap();
            let mut said = BufReader::new(process.stdout.take().unwrap());
            let mut lines = String::new();
            said.read_line(&mut lines).unwrap();
            said.read_line(&mut lines).unwrap();
            let left = lines.replace("ready", "").trim().parse::<i32>().unwrap();
            // SAFETY: getpgid only asks.
            assert_eq!(unsafe { libc::getpgid(left) }, left);
            process.wait().unwrap();
            assert_eq!(process.all_ended(), descendants);
            if !descendants {
                // SAFETY: the group this test started; it must still run.
                assert_eq!(unsafe { libc::kill(-left, libc::SIGTERM) }, 0);
            }
            assert_eq!(rest(said), "told\n");
        }
    }

    #[cfg(target_os = "macos")]
    extern "C" {
        /// libsystem: the process macOS charges `pid`'s permission requests to (TCC's "responsible" process).
        fn responsibility_get_pid_responsible_for_pid(pid: libc::pid_t) -> libc::pid_t;
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_disclaimed_child_is_responsible_for_itself() {
        // SAFETY: plain libsystem query by pid.
        let ours = unsafe { responsibility_get_pid_responsible_for_pid(std::process::id() as i32) };
        for (program, disclaimed) in [(Program::LoginShell, true), (Program::CuaDriver, false)] {
            let mut launch = Launch::new(program, Path::new("/bin/sleep"));
            launch.args = vec![OsString::from("5")];
            launch.suspended = true;
            let mut process = spawn(launch).unwrap();
            let pid = process.id() as i32;
            // SAFETY: as above, on our own child.
            let responsible = unsafe { responsibility_get_pid_responsible_for_pid(pid) };
            process.kill().unwrap();
            process.wait().unwrap();
            if disclaimed {
                assert_eq!(responsible, pid, "{program:?} is charged to the app");
            } else {
                assert_eq!(responsible, ours, "{program:?} lost the app's permissions");
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_disclaimed_child_runs_with_only_the_environment_it_is_given() {
        assert!(std::env::var_os("HOME").is_some());
        let mut launch = sh("printf '%s|%s' \"$HOME\" \"$GIVEN\"; printf oops >&2; exit 3");
        launch.env = vec![(OsString::from("GIVEN"), OsString::from("yes"))];
        let (status, out, err) = output(launch).unwrap();
        assert_eq!(String::from_utf8_lossy(&out), "|yes");
        assert_eq!(String::from_utf8_lossy(&err), "oops");
        assert_eq!(status.code(), Some(3));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_child_gets_no_open_files_of_the_app() {
        // A descriptor without close-on-exec, like a keychain handle or a socket a library opened.
        let file = std::fs::File::open("/etc/hosts").unwrap();
        // SAFETY: dup of an open descriptor; closed below.
        let leaky = unsafe { libc::dup(std::os::unix::io::AsRawFd::as_raw_fd(&file)) };
        assert!(leaky > 2);
        let (_, out, _) = output(sh(&format!(
            "[ -e /dev/fd/{leaky} ] && echo leaked || echo closed"
        )))
        .unwrap();
        // SAFETY: ours.
        unsafe { libc::close(leaky) };
        assert_eq!(String::from_utf8_lossy(&out).trim(), "closed");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn stdin_is_one_write_then_closed() {
        let mut launch = sh("read line; printf 'got:%s' \"$line\"; read more && echo more");
        launch.stdin = true;
        launch.stdout = true;
        let mut process = spawn(launch).unwrap();
        process.stdin.take().unwrap().write_all(b"token\n").unwrap();
        let mut out = String::new();
        process
            .stdout
            .take()
            .unwrap()
            .read_to_string(&mut out)
            .unwrap();
        assert_eq!(out, "got:token");
        process.wait().unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_new_group_can_be_ended_together() {
        let mut launch = sh("sleep 30 & echo $$; wait");
        launch.stdout = true;
        launch.new_group = true;
        let mut process = spawn(launch).unwrap();
        let mut line = [0u8; 16];
        let read = process.stdout.as_mut().unwrap().read(&mut line).unwrap();
        let pid: i32 = String::from_utf8_lossy(&line[..read])
            .trim()
            .parse()
            .unwrap();
        assert_eq!(pid as u32, process.id());
        // SAFETY: getpgid on our child.
        assert_eq!(unsafe { libc::getpgid(pid) }, pid);
        // SAFETY: signals our own new group.
        unsafe { libc::kill(-pid, libc::SIGTERM) };
        assert!(!process.wait().unwrap().success());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_suspended_child_runs_nothing_until_resumed() {
        let mut launch = sh("echo ran");
        launch.stdout = true;
        launch.suspended = true;
        let mut process = spawn(launch).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert_eq!(process.try_wait().unwrap(), None, "a suspended child ended");
        process.resume().unwrap();
        let mut out = String::new();
        process
            .stdout
            .take()
            .unwrap()
            .read_to_string(&mut out)
            .unwrap();
        assert_eq!(out, "ran\n");
        assert!(process.wait().unwrap().success());
    }
}
