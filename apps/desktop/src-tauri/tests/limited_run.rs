//! How the app runs an outside program it waits for (src/limited_run.rs run): with a time limit, an output limit
//! and nothing of its own environment. Runs real programs from /bin and /usr/bin; no keychain is touched.
//!
//! It brings its own main function and prints "✓ name" or "✖ name" for each check, also to the file
//! WINDOW_TEST_REPORT names (scripts/mutation-check.mjs reads that one), so a patch to src/limited_run.rs can be
//! named here.

#[allow(dead_code, unused_imports)]
#[path = "../src/limited_run.rs"]
mod limited_run;

use limited_run::{run, Failed, Limits, Ran};
use std::{
    path::Path,
    time::{Duration, Instant},
};

const SH: &str = "/bin/sh";

/// Well past any limit below: a run that waits for it has no time limit.
const LONG: &str = "30";

fn check(name: &str, passed: bool, lines: &mut Vec<String>) {
    let line = format!("{} {name}\n", if passed { "✓" } else { "✖" });
    print!("{line}");
    lines.push(line);
}

/// Runs `script` in sh with the given limits; also says how long the run took.
fn shell(script: &str, time: Duration, output: usize) -> (Result<Ran, Failed>, Duration) {
    let started = Instant::now();
    let result = run(Path::new(SH), &["-c", script], Limits { time, output });
    (result, started.elapsed())
}

fn main() {
    let mut lines = Vec::new();

    let (result, _) = shell("printf hello; exit 3", Duration::from_secs(10), 100);
    check(
        "a program that ends in time gives its exit code and output",
        result
            == Ok(Ran {
                code: Some(3),
                output: b"hello".to_vec(),
            }),
        &mut lines,
    );

    let (result, took) = shell(
        &format!("exec /bin/sleep {LONG}"),
        Duration::from_millis(300),
        100,
    );
    check(
        "a program that prints nothing and does not end is stopped at the time limit",
        result == Err(Failed::TooSlow) && took < Duration::from_secs(5),
        &mut lines,
    );

    let (result, took) = shell(
        &format!("printf early; exec >&-; exec /bin/sleep {LONG}"),
        Duration::from_millis(300),
        100,
    );
    check(
        "a program that closes its output and keeps running is stopped at the time limit",
        result == Err(Failed::TooSlow) && took < Duration::from_secs(5),
        &mut lines,
    );

    let (result, took) = shell("exec /usr/bin/yes", Duration::from_secs(10), 1000);
    check(
        "a program that prints past the output limit is stopped there",
        result == Err(Failed::TooLong) && took < Duration::from_secs(5),
        &mut lines,
    );

    let (result, _) = shell(
        "/usr/bin/head -c 1000 /dev/zero",
        Duration::from_secs(10),
        1000,
    );
    check(
        "output of exactly the limit is kept whole",
        result
            == Ok(Ran {
                code: Some(0),
                output: vec![0; 1000],
            }),
        &mut lines,
    );

    let missing: [&str; 0] = [];
    check(
        "a program that is not there is not started",
        run(
            Path::new("/nonexistent/limited-run-program"),
            &missing,
            Limits {
                time: Duration::from_secs(1),
                output: 10,
            },
        ) == Err(Failed::NotStarted),
        &mut lines,
    );

    // HOME is set for every run of this test; the program must not see it.
    let (result, _) = shell(
        "printf '%s' \"$HOME\"; exit 0",
        Duration::from_secs(10),
        1000,
    );
    check(
        "nothing of the app's environment reaches the program",
        std::env::var_os("HOME").is_some()
            && result
                == Ok(Ran {
                    code: Some(0),
                    output: Vec::new(),
                }),
        &mut lines,
    );

    if let Some(report) = std::env::var_os("WINDOW_TEST_REPORT") {
        std::fs::write(report, lines.concat()).unwrap();
    }
    let failed = lines.iter().any(|line| line.starts_with('✖'));
    std::process::exit(i32::from(failed));
}
