//! How long the app waits before it starts the Bridge again (src/restart.rs). No window is opened and nothing is
//! started. It prints "✓ name" or "✖ name" for each check, also to the file WINDOW_TEST_REPORT names
//! (scripts/mutation-check.mjs reads that one), and fails when any check does.

#[path = "../src/restart.rs"]
mod restart;

use restart::Restarts;
use std::time::Duration;

/// The waits in seconds after Bridges that ran this many milliseconds, one after the other.
fn waits(ran: &[u64]) -> Vec<u64> {
    let mut restarts = Restarts::default();
    ran.iter()
        .map(|ran| restarts.wait_after(Duration::from_millis(*ran)).as_secs())
        .collect()
}

fn same(ran: &[u64], expected: &[u64]) -> Result<(), String> {
    let waited = waits(ran);
    if waited == expected {
        Ok(())
    } else {
        Err(format!("{waited:?}, not {expected:?}"))
    }
}

fn checks() -> Vec<(&'static str, Result<(), String>)> {
    vec![
        (
            "each failed start waits longer",
            same(&[0, 0, 0, 0, 0, 0], &[1, 2, 4, 8, 16, 32]),
        ),
        (
            "no wait is longer than a minute",
            same(&[0; 9], &[1, 2, 4, 8, 16, 32, 60, 60, 60]),
        ),
        (
            "a Bridge that ran less than a minute is a failed start",
            same(&[900, 2_500, 59_999, 59_999], &[1, 2, 4, 8]),
        ),
        (
            "after a Bridge that ran a minute the waits begin again",
            same(&[0, 0, 0, 60_000, 0], &[1, 2, 4, 1, 2]),
        ),
    ]
}

fn main() {
    let mut lines = String::new();
    let mut failed = false;
    for (name, result) in checks() {
        let mark = match result {
            Ok(()) => "✓",
            Err(why) => {
                println!("    {why}");
                failed = true;
                "✖"
            }
        };
        println!("{mark} {name}");
        lines.push_str(&format!("{mark} {name}\n"));
    }
    if let Some(report) = std::env::var_os("WINDOW_TEST_REPORT") {
        std::fs::write(report, lines).expect("the report could not be written");
    }
    if failed {
        std::process::exit(1);
    }
}
