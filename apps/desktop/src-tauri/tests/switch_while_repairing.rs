//! The Computer Use switch cannot be turned on while this Mac needs to be paired again (src/computer_use.rs
//! check_pairing, src/computer_use_app.rs set_prefs). set_prefs goes on to a real keychain, so these checks read the
//! source; what the two answer is tested next to them. No window is opened and no keychain is read. It prints "✓ name"
//! or "✖ name" for each check, also to the file WINDOW_TEST_REPORT names (scripts/mutation-check.mjs reads that one),
//! and fails when any check does.

/// The part of `source` from `start` to `end`, without white space.
fn part(source: &str, start: &str, end: &str) -> String {
    source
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
    let rule = part(
        include_str!("../src/computer_use.rs"),
        "\npub fn check_pairing(",
        "\n}\n",
    );
    let store = part(
        include_str!("../src/computer_use_app.rs"),
        "\n    fn set_prefs(",
        "\n    }\n",
    );
    vec![
        (
            "turning the switch on is refused while a new pairing is needed",
            check(
                rule.ends_with(
                    "{ifupdate.enabled==Some(true)&&repair_needed{returnErr(\"refused\");}Ok(())",
                ),
                &rule,
            ),
        ),
        (
            "a change of the settings asks about the pairing before anything else",
            check(
                // Up to the first statement, without the comment above it.
                store
                    .split_once("computer_use::")
                    .is_some_and(|(before, rest)| {
                        !before.contains(';')
                            && rest.starts_with("check_pairing(&update,self.repair_needed())?;")
                    }),
                &store,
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
