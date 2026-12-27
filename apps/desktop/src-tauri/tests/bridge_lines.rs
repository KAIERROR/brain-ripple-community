//! What the app reads on the Bridge's stdout before it trusts it (src/bridge_lines.rs): a member_left status only with
//! this start's line key, and lines of bounded length.
//!
//! It brings its own main function and prints "✓ name" or "✖ name" for each check, also to the file
//! WINDOW_TEST_REPORT names (scripts/mutation-check.mjs reads that one), so a patch to src/bridge_lines.rs can be named
//! here.

#[allow(dead_code)]
#[path = "../src/bridge_lines.rs"]
mod bridge_lines;

use bridge_lines::{member_left_line, read_capped_line, same_secret, KEPT_UNKNOWN};

const LINE_KEY: &str = "abababababababababababababababab";

fn check(name: &str, passed: bool, lines: &mut Vec<String>) {
    let line = format!("{} {name}\n", if passed { "✓" } else { "✖" });
    print!("{line}");
    lines.push(line);
}

fn status(fields: serde_json::Value) -> String {
    format!("BRIDGE_STATUS {fields}")
}

fn main() {
    let mut lines = Vec::new();

    let left =
        status(serde_json::json!({ "running": 0, "member_left": true, "line_key": LINE_KEY }));
    let kept = status(
        serde_json::json!({ "running": 0, "member_left": true, "data_kept": true, "line_key": LINE_KEY }),
    );
    check(
        "a member_left status with this start's line key is believed",
        member_left_line(&left, LINE_KEY) == Some(Vec::new())
            && member_left_line(&kept, LINE_KEY) == Some(vec![KEPT_UNKNOWN.to_owned()]),
        &mut lines,
    );

    let forged = [
        None,
        Some(""),
        Some("ffeeddccbbaa99887766554433221100"),
        Some(&LINE_KEY[..31]),
    ]
    .iter()
    .all(|key| {
        let mut fields = serde_json::json!({ "running": 0, "member_left": true });
        if let Some(key) = key {
            fields["line_key"] = (*key).into();
        }
        member_left_line(&status(fields), LINE_KEY).is_none()
    });
    check(
        "a member_left status without this start's line key is not believed",
        forged && member_left_line(&left, "").is_none(),
        &mut lines,
    );

    check(
        "only equal non-empty secrets are the same",
        same_secret(LINE_KEY, LINE_KEY)
            && !same_secret("", "")
            && !same_secret("ffeeddccbbaa99887766554433221100", LINE_KEY)
            && !same_secret(&format!("{LINE_KEY}0"), LINE_KEY),
        &mut lines,
    );

    let input = b"short\n0123456789abc\n\xff\xfe\nnext\nlast".to_vec();
    let mut reader = std::io::BufReader::with_capacity(4, &input[..]);
    let mut line = String::new();
    let mut seen = Vec::new();
    while let Ok(Some(fits)) = read_capped_line(&mut reader, &mut line, 10) {
        seen.push((fits, line.clone()));
    }
    check(
        "a stdout line past the cap or not text is dropped and the next still counts",
        seen == [
            (true, "short".to_owned()),
            (false, String::new()),
            (false, String::new()),
            (true, "next".to_owned()),
            (true, "last".to_owned()),
        ],
        &mut lines,
    );

    if let Some(report) = std::env::var_os("WINDOW_TEST_REPORT") {
        std::fs::write(report, lines.concat()).unwrap();
    }
    let failed = lines.iter().any(|line| line.starts_with('✖'));
    std::process::exit(i32::from(failed));
}
