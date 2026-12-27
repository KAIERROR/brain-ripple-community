//! What the app reads on the Bridge's stdout before it trusts it: lines of bounded length, and a member_left status
//! only with this start's line key. No other module of the app: tests/bridge_lines.rs and tests/keys_move.rs build it
//! on its own.

use std::io::{self, BufRead};

/// Equal non-empty secrets, compared in time that does not depend on where they differ.
pub fn same_secret(given: &str, expected: &str) -> bool {
    let (given, expected) = (given.as_bytes(), expected.as_bytes());
    !expected.is_empty()
        && given.len() == expected.len()
        && given
            .iter()
            .zip(expected)
            .fold(0u8, |differ, (a, b)| differ | (a ^ b))
            == 0
}

/// One line of at most `max` bytes into `line` (without the line break). Ok(None) at the end; Ok(Some(false)) for a
/// line that was too long or not UTF-8, which is read past and dropped.
pub fn read_capped_line(
    reader: &mut impl BufRead,
    line: &mut String,
    max: usize,
) -> io::Result<Option<bool>> {
    line.clear();
    let mut bytes = Vec::new();
    let mut too_long = false;
    let mut read_any = false;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            if !read_any {
                return Ok(None);
            }
            break;
        }
        read_any = true;
        let (part, done) = match buf.iter().position(|byte| *byte == b'\n') {
            Some(at) => (&buf[..at], Some(at + 1)),
            None => (buf, None),
        };
        if !too_long && bytes.len() + part.len() <= max {
            bytes.extend_from_slice(part);
        } else {
            too_long = true;
            bytes.clear();
        }
        let used = done.unwrap_or(buf.len());
        reader.consume(used);
        if done.is_some() {
            break;
        }
    }
    if too_long {
        return Ok(Some(false));
    }
    match String::from_utf8(bytes) {
        Ok(text) => {
            *line = text;
            Ok(Some(true))
        }
        Err(_) => Ok(Some(false)),
    }
}

/// The paths a member_left status names, or None for any other line. Believed only with this start's line key: an
/// unpairing deletes the token.
pub fn member_left_line(line: &str, line_key: &str) -> Option<Vec<String>> {
    let value = line
        .strip_prefix("BRIDGE_STATUS ")
        .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())?;
    if value["member_left"] != serde_json::Value::Bool(true) {
        return None;
    }
    if !same_secret(value["line_key"].as_str().unwrap_or(""), line_key) {
        eprintln!("[bridge] refused a member_left line");
        return None;
    }
    if value["data_kept"] != serde_json::Value::Bool(true) {
        return Some(Vec::new());
    }
    let kept: Vec<String> = value["kept"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .filter(|path| !path.is_empty())
        .take(KEPT_SHOWN)
        .map(|path| path.chars().take(KEPT_PATH_CHARS).collect())
        .collect();
    Some(if kept.is_empty() {
        vec![KEPT_UNKNOWN.to_owned()]
    } else {
        kept
    })
}

pub const KEPT_SHOWN: usize = 20;
const KEPT_PATH_CHARS: usize = 1024;
pub const KEPT_UNKNOWN: &str = "（位置不明）";
