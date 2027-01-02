//! What the `this_bridge` command does before the app has read its keychain (src/computer_use_app.rs). The command needs
//! a real window and a real keychain, so these checks read its source; what it answers is tested next to it. No window
//! is opened and no keychain is read. It prints "✓ name" or "✖ name" for each check, also to the file
//! WINDOW_TEST_REPORT names (scripts/mutation-check.mjs reads that one), and fails when any check does.

/// The source from `start` to `end`, without white space.
fn part(start: &str, end: &str) -> String {
    include_str!("../src/computer_use_app.rs")
        .split(start)
        .nth(1)
        .and_then(|rest| rest.split(end).next())
        .unwrap_or_default()
        .split_whitespace()
        .collect()
}

fn check(holds: bool, source: &str) -> Result<(), String> {
    if holds {
        Ok(())
    } else {
        Err(format!("the source is now: {source}"))
    }
}

fn checks() -> Vec<(&'static str, Result<(), String>)> {
    let command = part("\npub fn this_bridge(", "\n}\n");
    let answer = part("\n    fn this_bridge(&self)", "\n    }\n");
    vec![
        (
            "a page that may not ask is refused before anything else",
            check(
                command.ends_with(
                    "{if!crate::may_know_bridge(&window){returnErr(\"refused\");}state.this_bridge()",
                ),
                &command,
            ),
        ),
        (
            "asking which Mac this is never waits for the keychain",
            check(
                !answer.is_empty()
                    && !answer.contains("ensure_loaded")
                    && !answer.contains("get_or_init")
                    && !answer.contains("self.pairing()"),
                &answer,
            ),
        ),
        (
            "until the keychain is read the answer is not_ready, not an unpaired Mac",
            check(
                answer.contains("{self.loaded.get().ok_or(\"not_ready\")?;Ok(ThisBridge{"),
                &answer,
            ),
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
