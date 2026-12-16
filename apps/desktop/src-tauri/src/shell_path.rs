use crate::spawn::{self, Launch, Program};
#[cfg(test)]
use std::time::Instant;
use std::{
    env,
    ffi::{OsStr, OsString},
    io::Read,
    path::{Path, PathBuf},
    sync::{mpsc, OnceLock},
    thread,
    time::Duration,
};

const START: &str = "__BRAIN_RIPPLE_PATH_START__";
const END: &str = "__BRAIN_RIPPLE_PATH_END__";
/// A slow or stuck shell startup file must not hold up the app.
const SHELL_TIMEOUT: Duration = Duration::from_secs(5);

/// Where Homebrew, the official Claude Code installer, Volta, Bun and npm's global folder put programs.
fn install_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    if let Some(home) = home {
        for sub in [".local/bin", ".volta/bin", ".bun/bin", ".npm-global/bin"] {
            dirs.push(home.join(sub));
        }
    }
    dirs
}

/// The PATH the shell printed between the markers; shell startup files may print other text around it.
pub fn extract(stdout: &str) -> Option<&str> {
    let start = stdout.rfind(START)? + START.len();
    let end = start + stdout[start..].find(END)?;
    let path = stdout[start..end].trim();
    (!path.is_empty()).then_some(path)
}

/// Login-shell folders first, then the install folders, then the app's PATH. Absolute folders only, no repeats.
pub fn merged(login: Option<&str>, home: Option<&Path>, app_path: &OsStr) -> OsString {
    let mut seen = Vec::<PathBuf>::new();
    let candidates = login
        .map(|path| env::split_paths(OsStr::new(path)).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .chain(install_dirs(home))
        .chain(env::split_paths(app_path));
    for dir in candidates {
        if dir.is_absolute() && !seen.contains(&dir) {
            seen.push(dir);
        }
    }
    env::join_paths(seen).unwrap_or_else(|_| app_path.to_os_string())
}

pub fn login_shell_path(shell: &Path, home: Option<&Path>) -> Option<String> {
    login_shell_path_within(shell, home, SHELL_TIMEOUT)
}

fn login_shell_path_within(shell: &Path, home: Option<&Path>, timeout: Duration) -> Option<String> {
    let mut launch = Launch::new(Program::LoginShell, shell);
    launch.args = ["-i", "-l", "-c"].map(OsString::from).to_vec();
    launch
        .args
        .push(format!("printf '{START}%s{END}' \"$PATH\"").into());
    launch.env = ["USER", "LOGNAME", "LANG", "TMPDIR"]
        .iter()
        .filter_map(|key| env::var_os(key).map(|value| (OsString::from(key), value)))
        .collect();
    launch.env.push(("SHELL".into(), shell.into()));
    if let Some(home) = home {
        launch.env.push(("HOME".into(), home.into()));
    }
    launch.stdout = true;
    // Its own process group (pgid = its pid), so everything the startup files start can be ended together.
    launch.new_group = true;
    let mut child = spawn::spawn(launch).ok()?;
    let stdout = child.stdout.take();
    let (sender, receiver) = mpsc::channel();
    if let Some(mut stdout) = stdout {
        thread::spawn(move || {
            let mut seen = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                match stdout.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        seen.extend_from_slice(&chunk[..read]);
                        if let Some(path) = extract(&String::from_utf8_lossy(&seen)) {
                            let _ = sender.send(Some(path.to_string()));
                            return;
                        }
                    }
                }
            }
            // The pipe closed without a whole PATH.
            let _ = sender.send(None);
        });
    }
    let path = receiver.recv_timeout(timeout).ok().flatten();
    end_group(&mut child);
    path
}

/// End the shell and everything still in its process group, then collect the shell's exit status.
fn end_group(child: &mut spawn::Process) {
    if let Ok(pgid) = libc::pid_t::try_from(child.id()) {
        unsafe { libc::kill(-pgid, libc::SIGKILL) };
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn shell_of(debug: bool, env_shell: Option<OsString>, account: Option<PathBuf>) -> PathBuf {
    let usable = |shell: &PathBuf| shell.is_absolute() && shell.is_file();
    crate::dev_override(debug, "SHELL", |_| env_shell.clone())
        .map(PathBuf::from)
        .filter(usable)
        .or(account.filter(usable))
        .unwrap_or_else(|| PathBuf::from("/bin/zsh"))
}

fn user_shell() -> PathBuf {
    shell_of(
        cfg!(debug_assertions),
        env::var_os("SHELL"),
        crate::account_shell(),
    )
}

/// The PATH for every program the app starts. Worked out on first use, then kept.
pub fn path() -> &'static OsString {
    static PATH: OnceLock<OsString> = OnceLock::new();
    PATH.get_or_init(|| {
        let home = Some(crate::user_home()).filter(|home| home.is_absolute());
        let login = login_shell_path(&user_shell(), home.as_deref());
        merged(
            login.as_deref(),
            home.as_deref(),
            &env::var_os("PATH").unwrap_or_default(),
        )
    })
}

/// First `name` on `path` that is a file.
pub fn find_in(path: &OsStr, name: &str) -> Option<PathBuf> {
    env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|file| file.is_file())
}

pub fn find(name: &str) -> Option<PathBuf> {
    find_in(path(), name)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FINDER_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

    #[test]
    fn extracts_the_path_between_markers_despite_startup_noise() {
        let stdout = format!("welcome!\n{START}/a/bin:/b/bin{END}\nbye");
        assert_eq!(extract(&stdout), Some("/a/bin:/b/bin"));
        assert_eq!(extract("no markers"), None);
        assert_eq!(extract(&format!("{START}{END}")), None);
    }

    #[test]
    fn finder_path_gains_the_login_shell_and_install_folders() {
        let home = Path::new("/Users/someone");
        let path = merged(
            Some("/custom/bin:/usr/bin:relative"),
            Some(home),
            OsStr::new(FINDER_PATH),
        );
        let dirs: Vec<PathBuf> = env::split_paths(&path).collect();
        assert_eq!(dirs[0], PathBuf::from("/custom/bin"));
        for wanted in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/Users/someone/.local/bin",
            "/Users/someone/.volta/bin",
            "/sbin",
        ] {
            assert!(
                dirs.contains(&PathBuf::from(wanted)),
                "{wanted} missing from {dirs:?}"
            );
        }
        assert_eq!(
            dirs.iter()
                .filter(|dir| *dir == Path::new("/usr/bin"))
                .count(),
            1
        );
        assert!(!dirs.contains(&PathBuf::from("relative")));
        // The shell could not be asked: the install folders still come before the short app PATH.
        let fallback: Vec<PathBuf> =
            env::split_paths(&merged(None, Some(home), OsStr::new(FINDER_PATH))).collect();
        assert_eq!(fallback[0], PathBuf::from("/opt/homebrew/bin"));
    }

    #[test]
    fn finds_a_program_only_through_the_merged_path() {
        let dir = env::temp_dir().join(format!("br-shell-path-{}", std::process::id()));
        let bin = dir.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("claude"), "#!/bin/sh\n").unwrap();
        assert_eq!(find_in(OsStr::new(FINDER_PATH), "claude"), None);
        let path = merged(None, Some(&dir), OsStr::new(FINDER_PATH));
        assert_eq!(find_in(&path, "claude"), Some(bin.join("claude")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn asks_a_real_login_shell_and_gives_up_on_a_stuck_one() {
        let path = login_shell_path(Path::new("/bin/sh"), None).expect("sh prints its PATH");
        assert!(
            env::split_paths(OsStr::new(&path)).any(|dir| dir == Path::new("/usr/bin")),
            "{path}"
        );
        assert_eq!(
            login_shell_path(Path::new("/nonexistent/shell"), None),
            None
        );
        let stuck = env::temp_dir().join(format!("br-stuck-shell-{}", std::process::id()));
        std::fs::write(&stuck, "#!/bin/sh\nsleep 30\n").unwrap();
        std::fs::set_permissions(&stuck, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let started = Instant::now();
        assert_eq!(
            login_shell_path_within(&stuck, None, Duration::from_millis(300)),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        std::fs::remove_file(&stuck).unwrap();
        if Path::new("/bin/zsh").is_file() {
            assert!(login_shell_path(
                Path::new("/bin/zsh"),
                env::var_os("HOME").map(PathBuf::from).as_deref()
            )
            .is_some());
        }
    }

    /// A throwaway home whose ~/.zshrc is `rc`, for the real /bin/zsh.
    fn zsh_with(name: &str, rc: &str) -> PathBuf {
        let home = env::temp_dir().join(format!("br-zshrc-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(".zshrc"), rc).unwrap();
        home
    }

    fn alive(pid: libc::pid_t) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    #[test]
    fn background_jobs_and_resident_programs_in_zshrc_do_not_hold_it_up() {
        // Review round 2: `sleep 18 &` held the answer 18 s and a resident program forever, because the output was
        // read only once the pipe closed. Now: the PATH within 6 s, and nothing the startup file started is left.
        for (name, rc) in [
            (
                "background-job",
                "export PATH=/qa/bin:$PATH
sleep 60 &
echo $! > $HOME/job.pid
",
            ),
            (
                "detached-job",
                "export PATH=/qa/bin:$PATH
( sleep 60 & echo $! > $HOME/job.pid )
",
            ),
            (
                "resident-program",
                "export PATH=/qa/bin:$PATH
nohup sh -c 'while :; do sleep 1; done' &
echo $! > $HOME/job.pid
",
            ),
            (
                "prints-200kB",
                "head -c 200000 /dev/zero | tr '\\0' x
export PATH=/qa/bin:$PATH
",
            ),
        ] {
            let home = zsh_with(name, rc);
            let started = Instant::now();
            let got = login_shell_path(Path::new("/bin/zsh"), Some(&home));
            let took = started.elapsed();
            assert!(took < Duration::from_secs(6), "{name}: {took:?}");
            assert!(
                got.as_deref()
                    .is_some_and(|path| path.starts_with("/qa/bin")),
                "{name}: {got:?}"
            );
            if let Ok(pid) = std::fs::read_to_string(home.join("job.pid")) {
                let pid: libc::pid_t = pid.trim().parse().unwrap();
                // SIGKILL is delivered at once; give the kernel a moment to tear the process down.
                let gone = (0..40).any(|_| {
                    thread::sleep(Duration::from_millis(25));
                    !alive(pid)
                });
                assert!(gone, "{name}: job {pid} still running");
            }
            std::fs::remove_dir_all(&home).unwrap();
        }
    }

    #[test]
    fn a_startup_question_does_not_hold_it_up() {
        // Startup files that ask something get no input (stdin is empty) and go on.
        let home = zsh_with(
            "asks-a-question",
            "printf 'Update now? [y/N] '
read -r answer
read -q 'go?Continue? '
export PATH=/qa/bin:$PATH
",
        );
        let started = Instant::now();
        let got = login_shell_path(Path::new("/bin/zsh"), Some(&home));
        assert!(started.elapsed() < Duration::from_secs(6));
        assert!(
            got.as_deref()
                .is_some_and(|path| path.starts_with("/qa/bin")),
            "{got:?}"
        );
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn a_startup_file_that_never_finishes_falls_back_after_the_timeout() {
        let home = zsh_with(
            "never-returns",
            "sleep 17
export PATH=/qa/bin:$PATH
",
        );
        let started = Instant::now();
        let got = login_shell_path_within(
            Path::new("/bin/zsh"),
            Some(&home),
            Duration::from_millis(800),
        );
        assert_eq!(got, None);
        assert!(started.elapsed() < Duration::from_secs(3));
        // What the app then uses: the install folders before the short app PATH.
        let fallback: Vec<PathBuf> = env::split_paths(&merged(
            got.as_deref(),
            Some(&home),
            OsStr::new(FINDER_PATH),
        ))
        .collect();
        assert_eq!(fallback[0], PathBuf::from("/opt/homebrew/bin"));
        assert!(fallback.contains(&home.join(".local/bin")));
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn a_release_build_runs_the_account_shell_not_shell() {
        let evil = env::temp_dir().join(format!("br-evil-shell-{}", std::process::id()));
        std::fs::write(&evil, "#!/bin/sh\n").unwrap();
        let Some(account) = crate::account_shell() else {
            assert!(
                crate::tests::not_in_user_database(),
                "this account has a login shell"
            );
            return;
        };
        assert!(account.is_absolute(), "{account:?}");
        let zsh = PathBuf::from("/bin/zsh");
        // Release: $SHELL is never read.
        assert_eq!(
            shell_of(false, Some(evil.clone().into()), Some(zsh.clone())),
            zsh
        );
        assert_eq!(shell_of(false, Some(evil.clone().into()), None), zsh);
        // An unusable account shell falls back to /bin/zsh.
        assert_eq!(
            shell_of(false, None, Some(PathBuf::from("/nonexistent/shell"))),
            zsh
        );
        // Debug keeps the developer's $SHELL.
        assert_eq!(
            shell_of(true, Some(evil.clone().into()), Some(zsh.clone())),
            evil
        );
        std::fs::remove_file(&evil).unwrap();
        // This build's own choice: never the environment's in a release build.
        if !cfg!(debug_assertions) {
            assert_eq!(user_shell(), shell_of(false, None, Some(account)));
        }
    }

    /// Manual check on a Mac (`cargo test -- --ignored`): started with Finder's PATH, the app still finds the
    /// engines the person's login shell finds.
    #[test]
    #[ignore = "depends on what is installed on this Mac"]
    fn finder_start_finds_what_the_login_shell_finds() {
        let home = env::var_os("HOME").map(PathBuf::from);
        let login = login_shell_path(&user_shell(), home.as_deref());
        let path = merged(login.as_deref(), home.as_deref(), OsStr::new(FINDER_PATH));
        for name in ["node", "claude", "codex"] {
            let in_shell = std::process::Command::new(user_shell())
                .args(["-i", "-l", "-c", &format!("command -v {name}")])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .is_ok_and(|output| output.status.success());
            let found = find_in(&path, name);
            println!("{name}: login shell {in_shell}, app {found:?}");
            if in_shell {
                assert!(
                    found.is_some(),
                    "{name} is on the login shell PATH but not found"
                );
            }
        }
    }
}
