//! Which Computer Use choices a new pairing keeps (src/pairing_choices.rs): only those of the same person in the same
//! workspace; another workspace, another person, or a pairing after unpairing starts with everything off. The app assigns
//! the answer in ComputerUse::paired, next to the keychain, which this does not open.
//!
//! It brings its own main function, like the other tests in this folder, and prints "✓ name" or "✖ name" for each check,
//! also to the file WINDOW_TEST_REPORT names (scripts/mutation-check.mjs reads that one). No windows, no keychain.

#[allow(dead_code)]
#[path = "../src/pairing_choices.rs"]
mod pairing_choices;

use pairing_choices::{choices_after_pairing, Owner};

/// Stands in for the app's choices: the default is everything off.
#[derive(Clone, Debug, Default, PartialEq)]
struct Choices {
    enabled: bool,
    browser: bool,
    apps: Vec<&'static str>,
}

const fn owner(tenant: Option<&'static str>, user: Option<&'static str>) -> Owner<'static> {
    Owner {
        tenant_id: tenant,
        user_id: user,
    }
}

fn main() {
    let chosen = Choices {
        enabled: true,
        browser: true,
        apps: vec!["Notes"],
    };
    let alice = owner(Some("tnt_a"), Some("usr_alice"));
    let after = |before: Option<Owner>, after: Option<Owner>| {
        choices_after_pairing(before, after, chosen.clone())
    };
    let checks: [(&str, bool); 6] = [
        (
            "the same person in the same workspace keeps the choices",
            after(Some(alice), Some(alice)) == chosen,
        ),
        (
            "another workspace starts with everything off",
            after(Some(alice), Some(owner(Some("tnt_b"), Some("usr_alice")))) == Choices::default(),
        ),
        (
            "another person starts with everything off",
            after(Some(alice), Some(owner(Some("tnt_a"), Some("usr_bob")))) == Choices::default(),
        ),
        (
            "a pairing after unpairing starts with everything off",
            after(None, Some(alice)) == Choices::default(),
        ),
        (
            "a pairing that does not say who it is for starts with everything off",
            after(Some(owner(None, None)), Some(owner(None, None))) == Choices::default()
                && after(Some(alice), Some(owner(None, None))) == Choices::default(),
        ),
        (
            "no pairing after one starts with everything off",
            after(Some(alice), None) == Choices::default(),
        ),
    ];
    let mut lines = String::new();
    let mut failed = 0;
    for (name, passed) in checks {
        let mark = if passed { "✓" } else { "✖" };
        failed += usize::from(!passed);
        println!("{mark} {name}");
        lines.push_str(&format!("{mark} {name}\n"));
    }
    if let Some(report) = std::env::var_os("WINDOW_TEST_REPORT") {
        std::fs::write(report, lines).expect("write the report");
    }
    if failed > 0 {
        println!("✖ {failed} check(s) failed");
        std::process::exit(1);
    }
}
