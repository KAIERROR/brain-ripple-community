//! Which server address a release build may have built in (src/built_in_server.rs), and that the app leaves any other
//! one out (server_addresses_of in src/lib.rs). No window is opened and nothing is sent. It prints "✓ name" or
//! "✖ name" for each check, also to the file WINDOW_TEST_REPORT names (scripts/mutation-check.mjs reads that one), and
//! fails when any check does.

use brain_ripple_desktop_lib::server_addresses_of;

#[allow(dead_code, unused_imports)]
#[path = "../src/built_in_server.rs"]
mod built_in_server;

use built_in_server::built_in_address_ok;

const GOOD: &[&str] = &[
    "https://brain.example.test",
    "https://brain.example.test:8443/",
    "http://localhost:4310",
    "http://127.0.0.1",
];
const HTTP_ELSEWHERE: &[&str] = &[
    "http://brain.example.test",
    "http://localhost.example.test:4310",
    "http://10.0.0.5:4310",
];
const SIGNED_PORT: &[&str] = &[
    "http://localhost:+4310",
    "http://127.0.0.1:+5173",
    "http://localhost:+80/",
];
const HTTPS_WRONG_PORT: &[&str] = &[
    "https://brain.example.test:",
    "https://brain.example.test:0",
    "https://brain.example.test:99999",
];
const HTTPS_OTHER_CHARACTERS: &[&str] = &[
    "https://user@brain.example.test",
    "https://brain.example.test/?x=1",
    "https://brain.example.test/a b",
];
const HTTP_OTHER_CHARACTERS: &[&str] = &[
    "http://localhost:4310/?x=1",
    "http://127.0.0.1/user@host",
    "http://localhost/a b",
];

/// Every one of these addresses must get this answer.
fn all(answer: bool, addresses: &[&str]) -> Result<(), String> {
    for address in addresses {
        if built_in_address_ok(address) != answer {
            return Err(format!("{address}: not {answer}"));
        }
    }
    Ok(())
}

fn release_build() -> Result<(), String> {
    let built_in = (
        Some("http://brain.example.test"),
        Some("http://127.0.0.1:5173"),
    );
    match server_addresses_of(false, |_| None, built_in) {
        (None, Some(web)) if web == "http://127.0.0.1:5173" => Ok(()),
        taken => Err(format!("{taken:?}")),
    }
}

fn checks() -> Vec<(&'static str, Result<(), String>)> {
    vec![
        ("a good address is taken", all(true, GOOD)),
        (
            "plain http to another machine is refused",
            all(false, HTTP_ELSEWHERE),
        ),
        ("a port with a sign is refused", all(false, SIGNED_PORT)),
        (
            "https with a wrong port is refused",
            all(false, HTTPS_WRONG_PORT),
        ),
        (
            "https with other characters is refused",
            all(false, HTTPS_OTHER_CHARACTERS),
        ),
        (
            "http to this Mac with other characters is refused",
            all(false, HTTP_OTHER_CHARACTERS),
        ),
        (
            "a release build leaves out plain http to another machine",
            release_build(),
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
