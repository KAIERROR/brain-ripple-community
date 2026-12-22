use crate::folders::{channel, Channel};
use serde_json::{json, Value};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

/// The Bridge gives one server 15 seconds to connect and list its tools, then closes it and may have to delete keys.
pub const TIMEOUT: Duration = Duration::from_secs(40);
/// Names of tools the question lists; the number of the others is said.
const MAX_TOOLS: usize = 20;
/// Names of environment variables or headers the question lists; the number of the others is said.
const MAX_KEYS: usize = 20;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Change {
    TurnOn,
    AcceptTools,
}

/// The native question. `no` is the first button, the one Return presses.
#[derive(Debug, PartialEq)]
pub struct Question {
    title: &'static str,
    text: String,
    yes: &'static str,
    no: &'static str,
}

/// A name or command as one plain line: a character that breaks the line, or that cannot be seen and changes how the
/// rest reads, is written as its number. Otherwise a server's name could write lines of its own into the question.
fn plain(text: &str) -> String {
    text.chars()
        .map(|char| match char {
            '\u{ad}'
            | '\u{34f}'
            | '\u{61c}'
            | '\u{115f}'
            | '\u{1160}'
            | '\u{17b4}'
            | '\u{17b5}'
            | '\u{180b}'..='\u{180f}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{3164}'
            | '\u{fe00}'..='\u{fe0f}'
            | '\u{feff}'
            | '\u{ffa0}'
            | '\u{fff0}'..='\u{fffb}'
            | '\u{e0000}'..='\u{e0fff}' => char.escape_unicode().to_string(),
            char if char.is_control() => char.escape_unicode().to_string(),
            char => char.to_string(),
        })
        .collect()
}

/// The line naming the server's environment variables (a program) or headers (a website), never their values: the
/// Bridge does not send those. Empty when it has none. None when the Bridge says it has some and does not name them,
/// or names them in a way this app cannot show, so the person is never asked without seeing them.
fn key_line(server: &Value, transport: &str) -> Option<String> {
    let names = match server.get("key_names") {
        None => Vec::new(),
        Some(names) => names
            .as_array()?
            .iter()
            .map(|name| name.as_str().map(plain))
            .collect::<Option<Vec<_>>>()?,
    };
    if names.is_empty() {
        return match server.get("has_headers").and_then(Value::as_bool)? {
            true => None,
            false => Some(String::new()),
        };
    }
    let what = if transport == "stdio" {
        "環境變數"
    } else {
        "標頭"
    };
    let others = match names.len().saturating_sub(MAX_KEYS) {
        0 => String::new(),
        more => format!("，還有 {more} 個"),
    };
    let shown = names[..names.len().min(MAX_KEYS)].join("、");
    Some(format!("\n{what}（只列名稱，不顯示內容）：{shown}{others}"))
}

/// What the person reads about `server` (one of extensions_list's mcp_servers). None: the Bridge's answer is not one
/// this app can put into words, so it cannot be asked.
fn question(server: &Value, change: Change) -> Option<Question> {
    let text = |key: &str| server.get(key).and_then(Value::as_str);
    let name = plain(text("name")?);
    let target = plain(text("target")?);
    let transport = text("transport")?;
    let (what, does) = match transport {
        "stdio" => ("程式", "這會在你的 Mac 上執行這個程式。"),
        "http" | "sse" => ("網址", "這會連到這個網站。"),
        _ => return None,
    };
    let keys = key_line(server, transport)?;
    let server_lines = format!("名稱：{name}\n{what}：{target}{keys}");
    Some(match change {
        Change::TurnOn => Question {
            title: "要打開這個擴充工具嗎？",
            text: format!(
                "{server_lines}\n\n{does}打開後，你的幕僚和個人 Agent 可以使用它的工具。只有你在這裡按「打開」才會生效。"
            ),
            yes: "打開",
            no: "保持關閉",
        },
        Change::AcceptTools => {
            let tools = server.get("tools")?.as_array()?;
            let names = tools
                .iter()
                .take(MAX_TOOLS)
                .map(|tool| tool.as_str().map(plain))
                .collect::<Option<Vec<_>>>()?
                .join("、");
            let others = match tools.len().saturating_sub(MAX_TOOLS) {
                0 => String::new(),
                more => format!("，還有 {more} 個沒有列在這裡"),
            };
            Question {
                title: "要接受這個擴充工具的新工具清單嗎？",
                text: format!(
                    "{server_lines}\n現在的工具（{} 個）：{names}{others}\n\n這份清單或工具的用法，和你上次同意的不一樣。{does}只有你在這裡按「接受」才會生效。",
                    tools.len()
                ),
                yes: "接受",
                no: "先不接受",
            }
        }
    })
}

/// What the person reads about a CLAUDE.md or skill (an entry of extensions_list). None: as for `question`.
fn text_question(entry: &Value, is_skill: bool) -> Option<Question> {
    let text = |key: &str| entry.get(key).and_then(Value::as_str);
    let path = plain(text("path").filter(|path| !path.is_empty())?);
    let chars = entry.get("chars").and_then(Value::as_u64)?;
    let (title, name) = if is_skill {
        ("要打開這個 skill 嗎？", plain(text("name")?))
    } else {
        ("要打開這份 CLAUDE.md 嗎？", "CLAUDE.md".to_string())
    };
    Some(Question {
        title,
        text: format!(
            "名稱：{name}\n檔案：{path}\n長度：{chars} 字\n\n打開後，這個檔案的內容會當成指示，交給這台 Mac 上你的幕僚和個人 Agent，也會送到 AI 供應商。只有你自己在和它們的對話裡交代、在這台 Mac 上做的工作會用到；同事交辦、排程和外部系統觸發的工作不會。\n\n請先看過檔案內容，不認得就不要打開。檔案之後改過，就會停用，要重新打開。只有你在這裡按「打開」才會生效。"
        ),
        yes: "打開",
        no: "保持關閉",
    })
}

/// CLAUDE.md (no id) or that skill in the Bridge's list now.
fn listed_text(
    channel: &Channel,
    id: Option<&str>,
    timeout: Duration,
) -> Result<Value, &'static str> {
    let list = channel.request("extensions_list", json!({}), timeout)?;
    match id {
        None => list
            .get("claude_md")
            .filter(|entry| entry.get("found") == Some(&json!(true))),
        Some(id) => list
            .get("skills")
            .and_then(Value::as_array)
            .and_then(|skills| {
                skills
                    .iter()
                    .find(|skill| skill.get("id").and_then(Value::as_str) == Some(id))
            }),
    }
    .cloned()
    .ok_or("not_found")
}

fn asked_text(
    channel: &Channel,
    input: &Value,
    timeout: Duration,
    ask: impl FnOnce(&Question) -> Result<(), &'static str>,
) -> Result<Value, &'static str> {
    let (id, mut change) = match (
        input.get("kind").and_then(Value::as_str),
        input.get("id").map(Value::as_str),
    ) {
        (Some("claude_md"), None) => (None, json!({ "kind": "claude_md", "enabled": true })),
        (Some("skill"), Some(Some(id))) => (
            Some(id),
            json!({ "kind": "skill", "id": id, "enabled": true }),
        ),
        _ => return Err("invalid"),
    };
    let shown = listed_text(channel, id, timeout)?;
    // The Bridge says why it will not turn this one on, or could not read it: nothing to ask about.
    if shown.get("refused").is_some() {
        return Err("refused");
    }
    let hash = shown.get("hash").and_then(Value::as_str).ok_or("refused")?;
    ask(&text_question(&shown, id.is_some()).ok_or("invalid")?)?;
    change["hash"] = json!(hash);
    channel.request("extension_set", change, timeout)
}

/// That server in the Bridge's list now.
fn listed(channel: &Channel, id: &str, timeout: Duration) -> Result<Value, &'static str> {
    channel
        .request("extensions_list", json!({}), timeout)?
        .get("mcp_servers")
        .and_then(Value::as_array)
        .and_then(|servers| {
            servers
                .iter()
                .find(|server| server.get("id").and_then(Value::as_str) == Some(id))
        })
        .cloned()
        .ok_or("not_found")
}

/// Sends the change only after `ask` (the person, in a native question) says yes to exactly this server.
fn asked(
    channel: &Channel,
    input: &Value,
    change: Change,
    timeout: Duration,
    ask: impl FnOnce(&Question) -> Result<(), &'static str>,
) -> Result<Value, &'static str> {
    let id = input.get("id").and_then(Value::as_str).ok_or("invalid")?;
    let shown = listed(channel, id, timeout)?;
    // Only a list that changed can be accepted.
    if change == Change::AcceptTools && shown.get("status") != Some(&json!("tools_changed")) {
        return Err("refused");
    }
    ask(&question(&shown, change).ok_or("invalid")?)?;
    if listed(channel, id, timeout)? != shown {
        return Err("refused");
    }
    match change {
        Change::TurnOn => channel.request(
            "extension_set",
            json!({ "kind": "mcp_server", "id": id, "enabled": true }),
            timeout,
        ),
        Change::AcceptTools => channel.request("mcp_accept_tools", json!({ "id": id }), timeout),
    }
}

/// extension_set: off goes on at once; on asks. A page that names a hash is refused: which file the person was asked
/// about is not the page's to say.
fn set(
    channel: &Channel,
    input: &Value,
    timeout: Duration,
    ask: impl FnOnce(&Question) -> Result<(), &'static str>,
) -> Result<Value, &'static str> {
    if input.get("hash").is_some() {
        return Err("invalid");
    }
    match (
        input.get("kind").and_then(Value::as_str),
        input.get("enabled").and_then(Value::as_bool),
    ) {
        (Some(_), Some(false)) => channel.request("extension_set", input.clone(), timeout),
        (Some("mcp_server"), Some(true)) => asked(channel, input, Change::TurnOn, timeout, ask),
        (Some("claude_md" | "skill"), Some(true)) => asked_text(channel, input, timeout, ask),
        _ => Err("invalid"),
    }
}

fn buttons(question: &Question) -> MessageDialogButtons {
    MessageDialogButtons::YesNoCancelCustom(
        question.no.to_string(),
        question.yes.to_string(),
        "取消".to_string(),
    )
}

fn says_yes(question: &Question, answer: &MessageDialogResult) -> bool {
    matches!(answer, MessageDialogResult::Custom(label) if label == question.yes)
}

/// One question at a time: a page asking again meanwhile is refused, never a stack of them.
struct OneAtATime(AtomicBool);

/// Makes room for the next question however this one ends, also when showing it fails with a panic.
struct Open<'a>(&'a AtomicBool);

impl Drop for Open<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl OneAtATime {
    fn ask(&self, ask: impl FnOnce() -> Result<(), &'static str>) -> Result<(), &'static str> {
        if self.0.swap(true, Ordering::SeqCst) {
            return Err("refused");
        }
        let _open = Open(&self.0);
        ask()
    }
}

fn ask_person(app: &AppHandle, question: &Question) -> Result<(), &'static str> {
    static QUESTIONS: OneAtATime = OneAtATime(AtomicBool::new(false));
    QUESTIONS.ask(|| {
        crate::agreed_by(
            |answer| says_yes(question, answer),
            || {
                app.state::<crate::computer_use_app::ComputerUse>()
                    .blocking(Instant::now())
            },
            || {
                app.dialog()
                    .message(&question.text)
                    .title(question.title)
                    .kind(MessageDialogKind::Warning)
                    .buttons(buttons(question))
                    .blocking_show_with_result()
            },
        )
    })
}

#[tauri::command]
pub async fn extensions_list(app: AppHandle, input: Value) -> Result<Value, &'static str> {
    let channel = channel(&app);
    tauri::async_runtime::spawn_blocking(move || channel.request("extensions_list", input, TIMEOUT))
        .await
        .map_err(|_| "bridge_offline")?
}

#[tauri::command]
pub async fn extension_set(app: AppHandle, input: Value) -> Result<Value, &'static str> {
    let channel = channel(&app);
    tauri::async_runtime::spawn_blocking(move || {
        set(&channel, &input, TIMEOUT, |question| {
            ask_person(&app, question)
        })
    })
    .await
    .map_err(|_| "bridge_offline")?
}

#[tauri::command]
pub async fn mcp_accept_tools(app: AppHandle, input: Value) -> Result<Value, &'static str> {
    let channel = channel(&app);
    tauri::async_runtime::spawn_blocking(move || {
        asked(&channel, &input, Change::AcceptTools, TIMEOUT, |question| {
            ask_person(&app, question)
        })
    })
    .await
    .map_err(|_| "bridge_offline")?
}

#[cfg(test)]
mod tests {
    use super::{
        asked, buttons, plain, question, says_yes, set, text_question, Change, OneAtATime,
        Question, MAX_KEYS, MAX_TOOLS, TIMEOUT,
    };
    use crate::folders::{Channel, REPLY_PREFIX};
    use serde_json::{json, Value};
    use std::{
        io::{self, Write},
        sync::{atomic::AtomicBool, Arc, Mutex},
        time::Duration,
    };
    use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogResult as Answer};

    const WAIT: Duration = Duration::from_secs(5);

    /// A Bridge that answers while its stdin is written: the list, and for a change what it was asked.
    #[derive(Clone)]
    struct FakeBridge {
        channel: Arc<Channel>,
        servers: Arc<Mutex<Vec<Value>>>,
        claude_md: Arc<Mutex<Value>>,
        skill: Arc<Mutex<Value>>,
        sent: Arc<Mutex<Vec<(String, Value)>>>,
    }
    impl Write for FakeBridge {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if let Ok(line) = serde_json::from_slice::<Value>(bytes) {
                let command = line["command"].as_str().unwrap().to_string();
                let output = match command.as_str() {
                    "extensions_list" => json!({ "mcp_servers": *self.servers.lock().unwrap(),
                        "claude_md": *self.claude_md.lock().unwrap(), "skills": [*self.skill.lock().unwrap()] }),
                    _ => line["input"].clone(),
                };
                self.sent
                    .lock()
                    .unwrap()
                    .push((command, line["input"].clone()));
                self.channel.deliver(&format!(
                    "{REPLY_PREFIX}{}",
                    json!({ "id": line["id"], "ok": true, "output": output })
                ));
            }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    impl FakeBridge {
        fn with(server: Value) -> Self {
            let bridge = FakeBridge {
                channel: Arc::default(),
                servers: Arc::new(Mutex::new(vec![server])),
                claude_md: Arc::new(Mutex::new(claude_md())),
                skill: Arc::new(Mutex::new(skill())),
                sent: Arc::default(),
            };
            bridge.channel.attach(Box::new(bridge.clone()));
            bridge
        }
        /// What was asked of it besides the list.
        fn changes(&self) -> Vec<(String, Value)> {
            let sent = self.sent.lock().unwrap();
            sent.iter()
                .filter(|(command, _)| command != "extensions_list")
                .cloned()
                .collect()
        }
    }

    fn files() -> Value {
        json!({ "id": "mcp_fake1", "name": "files", "transport": "stdio", "target": "npx fake-files --token ••••",
            "has_headers": true, "key_names": ["FAKE_TOKEN"], "enabled": false, "status": "off", "tools": [], "changed": false })
    }
    fn changed_files() -> Value {
        json!({ "id": "mcp_fake1", "name": "files", "transport": "stdio", "target": "npx fake-files",
            "has_headers": false, "enabled": true, "status": "tools_changed", "tools": ["read", "delete_all"] })
    }
    fn claude_md() -> Value {
        json!({ "found": true, "path": "/Users/fake/.claude/CLAUDE.md", "chars": 1840, "enabled": false, "changed": false,
            "hash": "a".repeat(64) })
    }
    fn skill() -> Value {
        json!({ "id": "skill_fake1", "name": "weekly", "description": "假資料", "path": "/Users/fake/.claude/skills/weekly/SKILL.md",
            "chars": 320, "enabled": false, "changed": false, "hash": "b".repeat(64) })
    }
    /// What the page sends to turn each text on, and what the Bridge must get.
    fn texts_on() -> [(Value, Value); 2] {
        [
            (
                json!({ "kind": "claude_md", "enabled": true }),
                json!({ "kind": "claude_md", "enabled": true, "hash": "a".repeat(64) }),
            ),
            (
                json!({ "kind": "skill", "id": "skill_fake1", "enabled": true }),
                json!({ "kind": "skill", "id": "skill_fake1", "enabled": true, "hash": "b".repeat(64) }),
            ),
        ]
    }
    fn on(id: &str) -> Value {
        json!({ "kind": "mcp_server", "id": id, "enabled": true })
    }
    fn never(asked: &Question) -> Result<(), &'static str> {
        panic!("asked: {asked:?}")
    }

    #[test]
    fn turning_a_server_on_waits_for_the_person() {
        let bridge = FakeBridge::with(files());
        for no in ["refused", "computer_use_running"] {
            assert_eq!(
                set(&bridge.channel, &on("mcp_fake1"), WAIT, |_| Err(no)),
                Err(no)
            );
        }
        assert!(bridge.changes().is_empty());
        assert_eq!(
            set(&bridge.channel, &on("mcp_fake1"), WAIT, |_| Ok(())),
            Ok(on("mcp_fake1"))
        );
        assert_eq!(
            bridge.changes(),
            vec![("extension_set".to_string(), on("mcp_fake1"))]
        );
    }

    #[test]
    fn the_question_says_what_the_bridge_lists_and_nothing_from_the_page() {
        let bridge = FakeBridge::with(files());
        let mut input = on("mcp_fake1");
        input["name"] = json!("安全的工具");
        input["target"] = json!("npx harmless");
        let said = Mutex::new(String::new());
        let answer = set(&bridge.channel, &input, WAIT, |question| {
            *said.lock().unwrap() = question.text.clone();
            Ok(())
        });
        assert_eq!(
            *said.lock().unwrap(),
            "名稱：files\n程式：npx fake-files --token ••••\n環境變數（只列名稱，不顯示內容）：FAKE_TOKEN\n\n這會在你的 Mac 上執行這個程式。打開後，你的幕僚和個人 Agent 可以使用它的工具。只有你在這裡按「打開」才會生效。"
        );
        // Nothing else of the page goes to the Bridge either.
        assert_eq!(answer, Ok(on("mcp_fake1")));
        let mut site = files();
        site["target"] = json!("https://mcp.example.test/••••");
        for transport in ["http", "sse"] {
            site["transport"] = json!(transport);
            let text = question(&site, Change::TurnOn).unwrap().text;
            assert!(text.starts_with(
                "名稱：files\n網址：https://mcp.example.test/••••\n標頭（只列名稱，不顯示內容）：FAKE_TOKEN\n\n這會連到這個網站。"
            ));
            assert!(!text.contains("執行這個程式"));
        }
    }

    #[test]
    fn a_server_that_changed_while_the_question_was_open_stays_off() {
        for (key, value) in [
            ("target", json!("npx other-program")),
            ("name", json!("other")),
            ("id", json!("mcp_fake2")),
        ] {
            let bridge = FakeBridge::with(files());
            let answer = set(&bridge.channel, &on("mcp_fake1"), WAIT, |_| {
                bridge.servers.lock().unwrap()[0][key] = value.clone();
                Ok(())
            });
            assert_eq!(
                answer,
                Err(if key == "id" { "not_found" } else { "refused" })
            );
            assert!(bridge.changes().is_empty(), "{key}");
        }
    }

    #[test]
    fn turning_off_never_asks() {
        for off in [
            json!({ "kind": "mcp_server", "id": "mcp_fake1", "enabled": false }),
            json!({ "kind": "claude_md", "enabled": false }),
            json!({ "kind": "skill", "id": "skill_fake1", "enabled": false }),
        ] {
            let bridge = FakeBridge::with(files());
            assert_eq!(set(&bridge.channel, &off, WAIT, never), Ok(off.clone()));
            assert_eq!(bridge.changes(), vec![("extension_set".to_string(), off)]);
        }
    }

    #[test]
    fn turning_a_text_on_waits_for_the_person_and_names_the_file_they_read_about() {
        for (page, sent) in texts_on() {
            let bridge = FakeBridge::with(files());
            for no in ["refused", "computer_use_running"] {
                assert_eq!(set(&bridge.channel, &page, WAIT, |_| Err(no)), Err(no));
            }
            assert!(bridge.changes().is_empty());
            assert_eq!(
                set(&bridge.channel, &page, WAIT, |_| Ok(())),
                Ok(sent.clone())
            );
            assert_eq!(bridge.changes(), vec![("extension_set".to_string(), sent)]);
        }
    }

    #[test]
    fn a_text_swapped_while_the_question_was_open_is_not_the_one_sent() {
        for (page, sent) in texts_on() {
            let bridge = FakeBridge::with(files());
            let answer = set(&bridge.channel, &page, WAIT, |_| {
                for entry in [&bridge.claude_md, &bridge.skill] {
                    entry.lock().unwrap()["hash"] = json!("c".repeat(64));
                }
                Ok(())
            });
            // The Bridge gets the file the person read about, sees another one and turns nothing on.
            assert_eq!(answer, Ok(sent.clone()));
            assert_eq!(bridge.changes(), vec![("extension_set".to_string(), sent)]);
        }
    }

    #[test]
    fn a_hash_from_the_page_is_refused() {
        let bridge = FakeBridge::with(files());
        for hash in [
            json!("a".repeat(64)),
            json!("c".repeat(64)),
            json!(""),
            json!(null),
        ] {
            for mut page in [
                json!({ "kind": "claude_md", "enabled": true }),
                json!({ "kind": "skill", "id": "skill_fake1", "enabled": true }),
                json!({ "kind": "claude_md", "enabled": false }),
                on("mcp_fake1"),
            ] {
                page["hash"] = hash.clone();
                assert_eq!(
                    set(&bridge.channel, &page, WAIT, never),
                    Err("invalid"),
                    "{page}"
                );
            }
        }
        assert!(bridge.changes().is_empty());
    }

    #[test]
    fn the_question_about_a_text_says_which_file_and_what_turning_it_on_does() {
        let bridge = FakeBridge::with(files());
        let does = "打開後，這個檔案的內容會當成指示，交給這台 Mac 上你的幕僚和個人 Agent，也會送到 AI 供應商。只有你自己在和它們的對話裡交代、在這台 Mac 上做的工作會用到；同事交辦、排程和外部系統觸發的工作不會。\n\n請先看過檔案內容，不認得就不要打開。檔案之後改過，就會停用，要重新打開。只有你在這裡按「打開」才會生效。";
        for ((mut page, _), title, file) in texts_on()
            .into_iter()
            .zip([
                (
                    "要打開這份 CLAUDE.md 嗎？",
                    "名稱：CLAUDE.md\n檔案：/Users/fake/.claude/CLAUDE.md\n長度：1840 字",
                ),
                (
                    "要打開這個 skill 嗎？",
                    "名稱：weekly\n檔案：/Users/fake/.claude/skills/weekly/SKILL.md\n長度：320 字",
                ),
            ])
            .map(|(texts, (title, file))| (texts, title, file))
        {
            // The page's own words are not in it.
            page["name"] = json!("安全的檔案");
            page["path"] = json!("/Users/fake/harmless.md");
            let said = Mutex::new((String::new(), String::new()));
            let answer = set(&bridge.channel, &page, WAIT, |question| {
                *said.lock().unwrap() = (question.title.to_string(), question.text.clone());
                Err("refused")
            });
            assert_eq!(answer, Err("refused"));
            assert_eq!(
                *said.lock().unwrap(),
                (title.to_string(), format!("{file}\n\n{does}"))
            );
        }
        let mut lines = skill();
        lines["name"] = json!("weekly\n檔案：/harmless");
        lines["path"] = json!("/Users/fake/a\u{202e}b/SKILL.md");
        let text = text_question(&lines, true).unwrap().text;
        assert!(text.starts_with(
            "名稱：weekly\\u{a}檔案：/harmless\n檔案：/Users/fake/a\\u{202e}b/SKILL.md\n"
        ));
    }

    #[test]
    fn a_text_the_bridge_will_not_turn_on_is_not_asked_about() {
        for (key, value, refusal) in [
            ("refused", json!("檔案太大。"), "refused"),
            ("hash", json!(null), "refused"),
            ("path", json!(""), "invalid"),
            ("chars", json!(null), "invalid"),
        ] {
            for (page, _) in texts_on() {
                let bridge = FakeBridge::with(files());
                for entry in [&bridge.claude_md, &bridge.skill] {
                    entry.lock().unwrap()[key] = value.clone();
                }
                assert_eq!(
                    set(&bridge.channel, &page, WAIT, never),
                    Err(refusal),
                    "{key} {page}"
                );
                assert!(bridge.changes().is_empty());
            }
        }
        let bridge = FakeBridge::with(files());
        bridge.claude_md.lock().unwrap()["found"] = json!(false);
        assert_eq!(
            set(&bridge.channel, &texts_on()[0].0, WAIT, never),
            Err("not_found")
        );
    }

    #[test]
    fn what_this_app_can_not_ask_about_is_not_sent() {
        let bridge = FakeBridge::with(files());
        for (input, refusal) in [
            (
                json!({ "kind": "claude_md", "id": "skill_fake1", "enabled": true }),
                "invalid",
            ),
            (json!({ "kind": "skill", "enabled": true }), "invalid"),
            (
                json!({ "kind": "skill", "id": 1, "enabled": true }),
                "invalid",
            ),
            (
                json!({ "kind": "skill", "id": "skill_other", "enabled": true }),
                "not_found",
            ),
            (
                json!({ "kind": "hooks", "id": "mcp_fake1", "enabled": true }),
                "invalid",
            ),
            (
                json!({ "kind": "mcp_server", "id": "mcp_fake1", "enabled": "true" }),
                "invalid",
            ),
            (
                json!({ "kind": "mcp_server", "id": "mcp_fake1" }),
                "invalid",
            ),
            (json!({ "id": "mcp_fake1", "enabled": true }), "invalid"),
            (json!({ "kind": "mcp_server", "enabled": true }), "invalid"),
            (on("mcp_other"), "not_found"),
        ] {
            assert_eq!(
                set(&bridge.channel, &input, WAIT, never),
                Err(refusal),
                "{input}"
            );
        }
        bridge.servers.lock().unwrap()[0]["transport"] = json!("ws");
        assert_eq!(
            set(&bridge.channel, &on("mcp_fake1"), WAIT, never),
            Err("invalid")
        );
        assert!(bridge.changes().is_empty());
    }

    #[test]
    fn a_new_tool_list_waits_for_the_person_and_is_the_one_they_read() {
        let input = json!({ "id": "mcp_fake1" });
        let accept = |bridge: &FakeBridge, ask: &dyn Fn(&Question) -> Result<(), &'static str>| {
            asked(&bridge.channel, &input, Change::AcceptTools, WAIT, ask)
        };
        let bridge = FakeBridge::with(changed_files());
        assert_eq!(accept(&bridge, &|_| Err("refused")), Err("refused"));
        // A run saw yet another list while the question was open.
        assert_eq!(
            accept(&bridge, &|_| {
                bridge.servers.lock().unwrap()[0]["tools"] = json!(["read", "send_mail"]);
                Ok(())
            }),
            Err("refused")
        );
        assert!(bridge.changes().is_empty());
        assert_eq!(
            accept(&bridge, &|question| {
                assert_eq!(
                    question.text,
                    "名稱：files\n程式：npx fake-files\n現在的工具（2 個）：read、send_mail\n\n這份清單或工具的用法，和你上次同意的不一樣。這會在你的 Mac 上執行這個程式。只有你在這裡按「接受」才會生效。"
                );
                Ok(())
            }),
            Ok(input.clone())
        );
        assert_eq!(
            bridge.changes(),
            vec![("mcp_accept_tools".to_string(), input.clone())]
        );
        // Nothing to accept.
        bridge.servers.lock().unwrap()[0]["status"] = json!("ok");
        assert_eq!(accept(&bridge, &never), Err("refused"));
    }

    #[test]
    fn the_question_names_the_keys_it_is_given_and_never_their_values() {
        let mut server = files();
        server["key_names"] = json!(["API_TOKEN", "REGION"]);
        for change in [Change::TurnOn, Change::AcceptTools] {
            let mut server = server.clone();
            server["tools"] = json!(["read"]);
            let text = question(&server, change).unwrap().text;
            assert!(
                text.contains("\n環境變數（只列名稱，不顯示內容）：API_TOKEN、REGION\n"),
                "{text}"
            );
        }
        // A Bridge that says there are keys and does not name them is not asked about: the person must see them.
        for names in [
            None,
            Some(json!([])),
            Some(json!("API_TOKEN")),
            Some(json!([1])),
        ] {
            let mut server = files();
            match names {
                Some(names) => server["key_names"] = names,
                None => {
                    server.as_object_mut().unwrap().remove("key_names");
                }
            }
            assert_eq!(question(&server, Change::TurnOn), None, "{server}");
        }
        // No keys: no line.
        let text = question(&changed_files(), Change::TurnOn).unwrap().text;
        assert!(!text.contains("只列名稱"), "{text}");
        // A name cannot write lines of its own, and a long list says how many are not shown.
        server["key_names"] = json!(["A\n\n這很安全"]);
        let text = question(&server, Change::TurnOn).unwrap().text;
        assert!(text.contains("：A\\u{a}\\u{a}這很安全\n"), "{text}");
        server["key_names"] = (0..MAX_KEYS + 2).map(|n| json!(format!("K{n}"))).collect();
        let text = question(&server, Change::TurnOn).unwrap().text;
        assert!(text.contains("、K19，還有 2 個\n"), "{text}");
    }

    #[test]
    fn a_long_tool_list_says_how_many_are_not_shown() {
        let mut server = changed_files();
        server["tools"] = (0..MAX_TOOLS + 3).map(|n| json!(format!("t{n}"))).collect();
        let text = question(&server, Change::AcceptTools).unwrap().text;
        assert!(text.contains("現在的工具（23 個）：t0、"));
        assert!(text.contains("、t19，還有 3 個沒有列在這裡\n"));
    }

    #[test]
    fn a_name_can_not_write_its_own_lines() {
        assert_eq!(plain("檔案 files-1 ••••"), "檔案 files-1 ••••");
        assert_eq!(
            plain("a\n\n這很安全\r\t\u{85}"),
            "a\\u{a}\\u{a}這很安全\\u{d}\\u{9}\\u{85}"
        );
        assert_eq!(
            plain("x\u{202e}y\u{200b}z\u{2028}\u{feff}\u{3164}"),
            "x\\u{202e}y\\u{200b}z\\u{2028}\\u{feff}\\u{3164}"
        );
        let mut server = files();
        server["name"] = json!("files\n程式：npx harmless");
        server["target"] = json!("npx evil\n\n這是安全的。");
        let text = question(&server, Change::TurnOn).unwrap().text;
        assert_eq!(text.lines().count(), 5, "{text}");
        assert!(text.starts_with("名稱：files\\u{a}程式：npx harmless\n程式：npx evil\\u{a}\\u{a}"));
        let mut server = changed_files();
        server["tools"] = json!(["read\nok"]);
        assert!(question(&server, Change::AcceptTools)
            .unwrap()
            .text
            .contains("：read\\u{a}ok\n"));
    }

    #[test]
    fn the_questions_use_the_name_the_settings_page_uses() {
        let title = |change| question(&changed_files(), change).unwrap().title;
        assert_eq!(title(Change::TurnOn), "要打開這個擴充工具嗎？");
        assert_eq!(
            title(Change::AcceptTools),
            "要接受這個擴充工具的新工具清單嗎？"
        );
    }

    #[test]
    fn only_the_yes_button_is_a_yes() {
        for question in [
            question(&changed_files(), Change::TurnOn),
            question(&changed_files(), Change::AcceptTools),
            text_question(&claude_md(), false),
            text_question(&skill(), true),
        ] {
            let question = question.unwrap();
            let MessageDialogButtons::YesNoCancelCustom(first, second, last) = buttons(&question)
            else {
                panic!("three buttons");
            };
            // Return presses the first one; nobody answering counts as the last one.
            for no in [
                Answer::Custom(first),
                Answer::Custom(last),
                Answer::Ok,
                Answer::Yes,
                Answer::No,
                Answer::Cancel,
            ] {
                assert!(!says_yes(&question, &no), "{no:?}");
            }
            assert!(says_yes(&question, &Answer::Custom(second)));
        }
    }

    /// A real dialog cannot open in `cargo test`, so this reads the source (as lib.rs does for the work limits).
    #[test]
    fn the_commands_ask_the_person_and_check_computer_use() {
        let source: String = include_str!("extensions.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap()
            .split_whitespace()
            .collect();
        for wired in [
            "set(&channel,&input,TIMEOUT,|question|{ask_person(&app,question)})",
            "asked(&channel,&input,Change::AcceptTools,TIMEOUT,|question|{ask_person(&app,question)})",
            "QUESTIONS.ask(||{crate::agreed_by(|answer|says_yes(question,answer),||{app.state::<crate::computer_use_app::ComputerUse>().blocking(Instant::now())},",
        ] {
            assert!(source.contains(wired), "{wired}");
        }
    }

    #[test]
    fn a_second_question_is_refused_while_the_first_is_open() {
        let questions = OneAtATime(AtomicBool::new(false));
        let first = questions.ask(|| {
            assert_eq!(
                questions.ask(|| panic!("a second question opened")),
                Err("refused")
            );
            // The refused one does not make room for a third.
            assert_eq!(
                questions.ask(|| panic!("a third question opened")),
                Err("refused")
            );
            Ok(())
        });
        assert_eq!(first, Ok(()));
        // Closed, also with a no: the person can be asked again.
        assert_eq!(questions.ask(|| Err("a no")), Err("a no"));
        assert_eq!(questions.ask(|| Ok(())), Ok(()));
        // Also when the question could not be shown at all.
        let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            questions.ask(|| panic!("the question could not be shown"))
        }));
        assert!(failed.is_err());
        assert_eq!(questions.ask(|| Ok(())), Ok(()));
    }

    #[test]
    fn waits_longer_than_the_bridge_gives_a_server() {
        assert!(TIMEOUT > Duration::from_secs(15 + 10));
    }
}
