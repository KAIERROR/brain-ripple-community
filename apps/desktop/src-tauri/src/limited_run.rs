//! Runs an outside program that the app waits for (`security`, `codesign`, `pmset` and the like) with a time limit
//! and an output limit, so that a program that hangs or prints without end cannot hold the app.
//!
//! scripts/desktop-commands.mjs fails for a `Command::new` in src/ outside this file beyond the count that
//! scripts/desktop-commands-baseline.json gives its file. The baseline holds the older calls and the programs that
//! keep running beside the app (the Bridge, the engine).
//!
//! It needs nothing but std, so tests/limited_run.rs builds it on its own.

use std::{
    ffi::OsStr,
    io::Read,
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

/// How long the program may take, and how many bytes of output the caller takes from it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub time: Duration,
    pub output: usize,
}

/// Why a run gave no answer. The program is stopped in each case but `NotStarted`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failed {
    /// The program could not be started.
    NotStarted,
    /// It did not end within the time limit.
    TooSlow,
    /// It printed more than the output limit.
    TooLong,
    /// Its output could not be read.
    Unread,
}

/// A program that ended in time: its exit code (None when a signal ended it) and all it printed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ran {
    pub code: Option<i32>,
    pub output: Vec<u8>,
}

/// Runs `program` with `args` and nothing of the app's environment, no input, and its error output dropped. Waits
/// at most `limits.time` in all, and keeps at most `limits.output` bytes of what it prints.
pub fn run<S: AsRef<OsStr>>(program: &Path, args: &[S], limits: Limits) -> Result<Ran, Failed> {
    let started = Instant::now();
    let mut child = Command::new(program)
        .args(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| Failed::NotStarted)?;
    let Some(stdout) = child.stdout.take() else {
        stop(&mut child);
        return Err(Failed::Unread);
    };
    // Read on a thread of its own: a read that never ends cannot hold this one past the limit.
    let cap = limits.output;
    let (sender, read) = mpsc::channel();
    thread::spawn(move || {
        let mut out = Vec::new();
        let result = stdout
            .take(cap as u64 + 1)
            .read_to_end(&mut out)
            .map(|_| out);
        let _ = sender.send(result);
    });
    let output = match read.recv_timeout(limits.time) {
        Ok(Ok(output)) => output,
        Ok(Err(_)) => {
            stop(&mut child);
            return Err(Failed::Unread);
        }
        Err(_) => {
            stop(&mut child);
            return Err(Failed::TooSlow);
        }
    };
    if output.len() > cap {
        stop(&mut child);
        return Err(Failed::TooLong);
    }
    // Its output is closed; the program still gets only what is left of the time to end.
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Ok(Ran {
                    code: status.code(),
                    output,
                })
            }
            Ok(None) if started.elapsed() < limits.time => thread::sleep(Duration::from_millis(10)),
            _ => {
                stop(&mut child);
                return Err(Failed::TooSlow);
            }
        }
    }
}

fn stop(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::{run, Failed, Limits, Ran};
    use std::{path::Path, time::Duration};

    const LIMITS: Limits = Limits {
        time: Duration::from_secs(10),
        output: 100,
    };

    #[test]
    fn a_program_that_ends_in_time_gives_its_exit_code_and_output() {
        assert_eq!(
            run(
                Path::new("/bin/sh"),
                &["-c", "printf hello; exit 3"],
                LIMITS
            ),
            Ok(Ran {
                code: Some(3),
                output: b"hello".to_vec(),
            })
        );
    }

    #[test]
    fn a_program_that_is_not_there_is_not_started() {
        let none: [&str; 0] = [];
        assert_eq!(
            run(Path::new("/nonexistent/limited-run-program"), &none, LIMITS),
            Err(Failed::NotStarted)
        );
    }
}
