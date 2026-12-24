use crate::{agreed, computer_use_app::ComputerUse, notch::DomClick, person};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::Write,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

pub const REPLY_PREFIX: &str = "BRIDGE_REPLY ";
pub const MAX_LINE: usize = 64 * 1024;
pub const TIMEOUT: Duration = Duration::from_secs(10);
/// The Bridge's whitelist (desktop-folders.ts folderCommandNames, extensions.ts extensionCommandNames); nothing else is
/// ever sent.
pub const BRIDGE_COMMANDS: &[&str] = &[
    "folders_list",
    "folder_check",
    "folder_add",
    "folder_update",
    "folder_revoke",
    "folder_log",
    "extensions_list",
    "extension_set",
    "mcp_prepare",
    "mcp_accepted",
    "mcp_off_sent",
];
/// desktopError: what the page may receive.
const ERRORS: &[&str] = &[
    "not_found",
    "refused",
    "in_use",
    "no_permission",
    "bridge_offline",
    "local_not_allowed",
    "invalid",
    "unsupported",
    "vault_open",
    "off_waiting",
    "too_many_tools",
    "not_paired",
    "other_account",
];

/// desktop.ts folderDataLevel, lowest first.
const DATA_LEVELS: &[&str] = &["public", "internal", "confidential"];

/// What a folder_update `input` would widen on `current` (that folder in folders_list), as the native dialog says
/// it. Empty when it only narrows or keeps. A value this app does not know counts as widening.
pub fn widening(current: &Value, input: &Value) -> Vec<&'static str> {
    let changed = |key: &str| {
        input
            .get(key)
            .filter(|value| Some(*value) != current.get(key))
    };
    let rank = |value: Option<&Value>| {
        value
            .and_then(Value::as_str)
            .and_then(|level| DATA_LEVELS.iter().position(|known| *known == level))
    };
    let mut out = Vec::new();
    if changed("access").is_some_and(|access| access != "read") {
        out.push("改成可讀寫");
    }
    if changed("agents").is_some_and(|agents| agents != "staff") {
        out.push("讓個人代理也能使用");
    }
    if let Some(level) = changed("max_data_level") {
        match (rank(current.get("max_data_level")), rank(Some(level))) {
            (Some(now), Some(next)) if next < now => {}
            _ => out.push("提高資料等級上限"),
        }
    }
    out
}

/// `BRIDGE_REPLY {"id":"r1",…}` → ("r1", the answer). Every other line (the Bridge's log, BRIDGE_STATUS, noise
/// that happens to be JSON) is None.
pub fn parse_reply_line(line: &str) -> Option<(String, Value)> {
    let json = line.strip_prefix(REPLY_PREFIX)?;
    let value: Value = serde_json::from_str(json).ok()?;
    let id = value.get("id")?.as_str()?.to_string();
    Some((id, value))
}

/// The answer's output, or a desktopError code (anything unexpected is `invalid`).
pub fn reply_result(value: Value) -> Result<Value, &'static str> {
    if value.get("ok") == Some(&Value::Bool(true)) {
        return Ok(value.get("output").cloned().unwrap_or(Value::Null));
    }
    let code = value.get("error").and_then(Value::as_str).unwrap_or("");
    Err(ERRORS
        .iter()
        .copied()
        .find(|known| *known == code)
        .unwrap_or("invalid"))
}

type Waiters = HashMap<String, mpsc::Sender<Value>>;

/// The request side of the pipe: the Bridge's stdin while it runs, and who waits for which answer.
/// What folder_add may add next, and which folder_pick may still set it.
#[derive(Default)]
struct Pick {
    round: u64,
    path: Option<String>,
}

#[derive(Default)]
pub struct Channel {
    stdin: Mutex<Option<Box<dyn Write + Send>>>,
    waiting: Mutex<Waiters>,
    next: AtomicU64,
    /// The path folder_pick last returned without a refusal; folder_add uses it up.
    picked: Mutex<Pick>,
}

impl Channel {
    fn waiters(&self) -> std::sync::MutexGuard<'_, Waiters> {
        self.waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn input(&self) -> std::sync::MutexGuard<'_, Option<Box<dyn Write + Send>>> {
        self.stdin
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn pick(&self) -> std::sync::MutexGuard<'_, Pick> {
        self.picked
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn forget_pick(&self) -> u64 {
        let mut pick = self.pick();
        pick.round += 1;
        pick.path = None;
        pick.round
    }

    /// folder_pick's answer: its path (when not refused) is the one folder_add may add next. Any other answer, a
    /// cancelled picker or an error, leaves nothing to add. Ignored when `round` is over.
    pub fn remember_pick(&self, round: u64, answer: &Result<Value, &'static str>) {
        let mut pick = self.pick();
        if pick.round != round {
            return;
        }
        pick.path = answer
            .as_ref()
            .ok()
            .and_then(|output| output.get("picked"))
            .filter(|picked| picked.get("refusal") == Some(&Value::Null))
            .and_then(|picked| picked.get("path"))
            .and_then(Value::as_str)
            .map(str::to_string);
    }

    pub fn add(
        &self,
        input: Value,
        allowed: Result<(), &'static str>,
        timeout: Duration,
    ) -> Result<Value, &'static str> {
        let picked = self.pick().path.take();
        allowed?;
        match (picked, input.get("path").and_then(Value::as_str)) {
            (Some(picked), Some(path)) if picked == path => {
                self.request("folder_add", input, timeout)
            }
            _ => Err("refused"),
        }
    }

    /// folder_update. One that widens the folder (see `widening`, against the Bridge's current list) is passed on
    /// only when `confirm` (the person, in a native dialog) allows it; refused otherwise. Narrowing never asks.
    pub fn update(
        &self,
        input: Value,
        timeout: Duration,
        confirm: impl FnOnce(&Value, &[&'static str]) -> Result<(), &'static str>,
    ) -> Result<Value, &'static str> {
        let id = input.get("id").and_then(Value::as_str).ok_or("invalid")?;
        let list = self.request("folders_list", json!({}), timeout)?;
        let current = list
            .get("items")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
            })
            .cloned()
            .ok_or("not_found")?;
        let wider = widening(&current, &input);
        if !wider.is_empty() {
            confirm(&current, &wider)?;
        }
        self.request("folder_update", input, timeout)
    }

    pub fn attach(&self, stdin: Box<dyn Write + Send>) {
        *self.input() = Some(stdin);
    }

    /// The Bridge stopped: close its stdin and end every wait at once (they answer bridge_offline).
    pub fn detach(&self) {
        *self.input() = None;
        self.waiters().clear();
        self.forget_pick();
    }

    /// One stdout line. True when it was an answer (handed to its waiter, or dropped when nobody waits for it).
    pub fn deliver(&self, line: &str) -> bool {
        let Some((id, value)) = parse_reply_line(line) else {
            return false;
        };
        if let Some(waiter) = self.waiters().remove(&id) {
            let _ = waiter.send(value);
        }
        true
    }

    /// Sends one whitelisted command and waits for its answer (at most `timeout`).
    pub fn request(
        &self,
        command: &str,
        input: Value,
        timeout: Duration,
    ) -> Result<Value, &'static str> {
        if !BRIDGE_COMMANDS.contains(&command) {
            return Err("invalid");
        }
        self.ask(command, input, timeout)
    }

    /// Asks the Bridge to use none of the person's own programs until `release_programs`. Only the app itself asks
    /// this (desktop-channel.ts vaultCommandNames), never a page. Ok only for the Bridge's clear yes, given in time.
    pub fn hold_programs(&self, timeout: Duration) -> Result<(), &'static str> {
        let answer = self.ask("vault_hold", Value::Null, timeout);
        if answer == Ok(json!({ "held": true })) {
            return Ok(());
        }
        self.release_programs(); // a yes may still be on its way
        Err(if answer == Err("in_use") {
            crate::vault::IN_USE
        } else {
            crate::vault::NOT_CHECKED
        })
    }

    /// Does not wait: `deliver` drops the answer.
    pub fn release_programs(&self) {
        let (_, line) = self.line("vault_release", Value::Null);
        self.write(&line);
    }

    /// A new id, and the line that asks with it.
    fn line(&self, command: &str, input: Value) -> (String, String) {
        let id = format!("r{}", self.next.fetch_add(1, Ordering::Relaxed) + 1);
        let line = json!({ "id": id, "command": command, "input": input }).to_string();
        (id, line)
    }

    /// False: no Bridge took it.
    fn write(&self, line: &str) -> bool {
        self.input().as_mut().is_some_and(|stdin| {
            stdin
                .write_all(line.as_bytes())
                .and_then(|()| stdin.write_all(b"\n"))
                .and_then(|()| stdin.flush())
                .is_ok()
        })
    }

    fn ask(&self, command: &str, input: Value, timeout: Duration) -> Result<Value, &'static str> {
        let (id, line) = self.line(command, input);
        if line.len() > MAX_LINE {
            return Err("invalid");
        }
        let (sender, answer) = mpsc::channel();
        self.waiters().insert(id.clone(), sender);
        if !self.write(&line) {
            self.waiters().remove(&id);
            return Err("bridge_offline");
        }
        let value = answer.recv_timeout(timeout);
        self.waiters().remove(&id);
        reply_result(value.map_err(|_| "bridge_offline")?)
    }
}

pub fn channel(app: &AppHandle) -> Arc<Channel> {
    app.state::<crate::Desktop>().bridge.channel()
}

/// The page's `invoke(command, { input })`, passed on to the Bridge off the main thread.
async fn pass_on(
    app: AppHandle,
    command: &'static str,
    input: Value,
) -> Result<Value, &'static str> {
    let channel = channel(&app);
    tauri::async_runtime::spawn_blocking(move || channel.request(command, input, TIMEOUT))
        .await
        .map_err(|_| "bridge_offline")?
}

#[tauri::command]
pub async fn folders_list(app: AppHandle, input: Value) -> Result<Value, &'static str> {
    pass_on(app, "folders_list", input).await
}

/// Touch ID's sentences for a keyboard press (fixed here, nothing from the page or an Agent).
const PICK_REASON: &str = "Brain Ripple：選擇要授權給 Agent 的資料夾";
const ADD_REASON: &str = "Brain Ripple：授權資料夾給 Agent";

/// folder_add's click goes no further than here: the Bridge gets the folder fields only (its folderAdd is strict).
fn take_click(mut input: Value) -> (Value, Result<Option<DomClick>, &'static str>) {
    let click = match input
        .as_object_mut()
        .and_then(|fields| fields.remove("click"))
    {
        None => Ok(None),
        Some(click) => serde_json::from_value(click)
            .map(Some)
            .map_err(|_| "invalid"),
    };
    (input, click)
}

#[tauri::command]
pub async fn folder_add(
    app: AppHandle,
    window: WebviewWindow,
    input: Value,
) -> Result<Value, &'static str> {
    let channel = channel(&app);
    let (input, click) = take_click(input);
    let allowed = match click {
        Ok(click) => {
            person::settle(
                person::approve_needs(&app, &window, click.as_ref()),
                ADD_REASON,
            )
            .await
        }
        Err(code) => Err(code),
    };
    tauri::async_runtime::spawn_blocking(move || channel.add(input, allowed, TIMEOUT))
        .await
        .map_err(|_| "bridge_offline")?
}

/// The native question before a folder is widened. Only the person's click here allows it, and never while Computer
/// Use runs; one at a time (a page asking again meanwhile is refused, never a stack of dialogs).
fn person_allows(
    app: &AppHandle,
    folder: &Value,
    wider: &[&'static str],
) -> Result<(), &'static str> {
    static ASKING: AtomicBool = AtomicBool::new(false);
    if ASKING.swap(true, Ordering::SeqCst) {
        return Err("refused");
    }
    let allowed = agreed(
        || app.state::<ComputerUse>().blocking(Instant::now()),
        || show_folder_question(app, folder, wider),
    );
    ASKING.store(false, Ordering::SeqCst);
    allowed
}

fn show_folder_question(app: &AppHandle, folder: &Value, wider: &[&'static str]) -> bool {
    let path = folder
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("這個資料夾");
    app.dialog()
        .message(format!(
            "「{path}」的授權將會{}。只有你在這裡按「允許」才會生效。",
            wider.join("、")
        ))
        .title("要放寬這個資料夾的授權嗎？")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "允許".to_string(),
            "不要".to_string(),
        ))
        .blocking_show()
}

#[tauri::command]
pub async fn folder_update(app: AppHandle, input: Value) -> Result<Value, &'static str> {
    let channel = channel(&app);
    tauri::async_runtime::spawn_blocking(move || {
        channel.update(input, TIMEOUT, |folder, wider| {
            person_allows(&app, folder, wider)
        })
    })
    .await
    .map_err(|_| "bridge_offline")?
}

#[tauri::command]
pub async fn folder_revoke(app: AppHandle, input: Value) -> Result<Value, &'static str> {
    pass_on(app, "folder_revoke", input).await
}

#[tauri::command]
pub async fn folder_log(app: AppHandle, input: Value) -> Result<Value, &'static str> {
    pass_on(app, "folder_log", input).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PickInput {
    #[serde(default)]
    click: Option<DomClick>,
}

#[tauri::command]
pub async fn folder_pick(
    app: AppHandle,
    window: WebviewWindow,
    input: PickInput,
) -> Result<Value, &'static str> {
    let channel = channel(&app);
    let round = channel.forget_pick();
    person::settle(
        person::approve_needs(&app, &window, input.click.as_ref()),
        PICK_REASON,
    )
    .await?;
    let picker = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        picker
            .dialog()
            .file()
            .set_title("選擇要授權的資料夾")
            .blocking_pick_folder()
    })
    .await
    .map_err(|_| "invalid")?;
    let Some(picked) = picked else {
        return Ok(json!({ "picked": null }));
    };
    let path = picked.into_path().map_err(|_| "invalid")?;
    let path = path.to_str().ok_or("invalid")?.to_string();
    let answer = pass_on(app, "folder_check", json!({ "path": path })).await;
    channel.remember_pick(round, &answer);
    answer
}

#[cfg(test)]
mod tests {
    use super::{
        parse_reply_line, reply_result, take_click, widening, Channel, MAX_LINE, REPLY_PREFIX,
    };
    use crate::vault;
    use serde_json::{json, Value};
    use std::{
        io::{self, Write},
        sync::{Arc, Mutex},
        thread,
        time::Duration,
    };

    /// Records what the app writes to the Bridge's stdin.
    #[derive(Clone, Default)]
    struct Recorder(Arc<Mutex<Vec<u8>>>);
    impl Write for Recorder {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    impl Recorder {
        fn lines(&self) -> Vec<Value> {
            String::from_utf8(self.0.lock().unwrap().clone())
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }
    }

    fn attached() -> (Arc<Channel>, Recorder) {
        let channel = Arc::new(Channel::default());
        let recorder = Recorder::default();
        channel.attach(Box::new(recorder.clone()));
        (channel, recorder)
    }

    /// Answers the next request (once it is written) with the given lines, in order.
    fn bridge_answers(channel: &Arc<Channel>, recorder: &Recorder, lines: Vec<String>) {
        let channel = channel.clone();
        let recorder = recorder.clone();
        thread::spawn(move || {
            while recorder.lines().is_empty() {
                thread::sleep(Duration::from_millis(5));
            }
            for line in lines {
                channel.deliver(&line);
            }
        });
    }

    #[test]
    fn only_prefixed_lines_are_answers() {
        assert_eq!(
            parse_reply_line(r#"BRIDGE_REPLY {"id":"r1","ok":true,"output":{}}"#).map(|(id, _)| id),
            Some("r1".to_string())
        );
        for noise in [
            r#"{"id":"r1","ok":true,"output":{}}"#,
            r#"[bridge] BRIDGE_REPLY {"id":"r1","ok":true}"#,
            r#"BRIDGE_STATUS {"running":1}"#,
            r#"BRIDGE_REPLY not json"#,
            r#"BRIDGE_REPLY {"id":null,"ok":false,"error":"invalid"}"#,
            "",
        ] {
            assert_eq!(parse_reply_line(noise), None, "{noise}");
        }
    }

    #[test]
    fn stdout_noise_never_answers_a_request() {
        let (channel, recorder) = attached();
        bridge_answers(
            &channel,
            &recorder,
            vec![
                // Log lines and JSON without the prefix, even with the right id, are not answers.
                r#"{"id":"r1","ok":true,"output":{"items":["fake"]}}"#.to_string(),
                "[bridge] 可用的本機 AI：claude（個人）".to_string(),
                r#"BRIDGE_STATUS {"running":0}"#.to_string(),
                format!(r#"{REPLY_PREFIX}{{"id":"other","ok":true,"output":1}}"#),
                format!(r#"{REPLY_PREFIX}{{"id":"r1","ok":true,"output":{{"items":[]}}}}"#),
            ],
        );
        let answer = channel.request("folders_list", json!({}), Duration::from_secs(5));
        assert_eq!(answer, Ok(json!({ "items": [] })));
        assert_eq!(
            recorder.lines(),
            vec![json!({ "id": "r1", "command": "folders_list", "input": {} })]
        );
    }

    #[test]
    fn errors_reach_the_page_as_codes_only() {
        let (channel, recorder) = attached();
        bridge_answers(
            &channel,
            &recorder,
            vec![format!(
                r#"{REPLY_PREFIX}{{"id":"r1","ok":false,"error":"local_not_allowed"}}"#
            )],
        );
        assert_eq!(
            channel.request("folders_list", json!({}), Duration::from_secs(5)),
            Err("local_not_allowed")
        );
        assert_eq!(
            reply_result(json!({ "ok": false, "error": "see /Users/x" })),
            Err("invalid")
        );
        assert_eq!(reply_result(json!({ "ok": "yes" })), Err("invalid"));
    }

    #[test]
    fn only_whitelisted_commands_and_short_lines_are_sent() {
        let (channel, recorder) = attached();
        for command in [
            "run_task",
            "folder_pick",
            "bridge_connect",
            "vault_hold",
            "vault_release",
            "",
        ] {
            assert_eq!(
                channel.request(command, json!({}), Duration::from_millis(10)),
                Err("invalid")
            );
        }
        let long = "x".repeat(MAX_LINE);
        assert_eq!(
            channel.request(
                "folder_check",
                json!({ "path": long }),
                Duration::from_millis(10)
            ),
            Err("invalid")
        );
        assert!(recorder.lines().is_empty());
    }

    #[test]
    fn no_answer_in_time_or_no_bridge_is_a_failure() {
        let (channel, recorder) = attached();
        assert_eq!(
            channel.request("folders_list", json!({}), Duration::from_millis(50)),
            Err("bridge_offline")
        );
        assert_eq!(recorder.lines().len(), 1);
        // A late answer is dropped, not kept for the next request.
        assert!(channel.deliver(&format!(
            r#"{REPLY_PREFIX}{{"id":"r1","ok":true,"output":1}}"#
        )));
        assert!(channel.waiters().is_empty());

        channel.detach();
        assert_eq!(
            channel.request("folders_list", json!({}), Duration::from_secs(5)),
            Err("bridge_offline")
        );
        let fresh = Channel::default();
        assert_eq!(
            fresh.request("folders_list", json!({}), Duration::from_secs(5)),
            Err("bridge_offline")
        );
    }

    fn commands(recorder: &Recorder) -> Vec<String> {
        let lines = recorder.lines();
        let commands = lines.iter().map(|line| line["command"].as_str().unwrap());
        commands.map(String::from).collect()
    }

    /// The vault's window opens only on the Bridge's clear yes. After anything else the Bridge hears that it may go on:
    /// its yes may come too late.
    #[test]
    fn only_a_clear_yes_in_time_holds_the_persons_programs() {
        for (answer, said) in [
            (r#""ok":true,"output":{"held":true}"#, Ok(())),
            (r#""ok":false,"error":"in_use""#, Err(vault::IN_USE)),
            (
                r#""ok":false,"error":"unsupported""#,
                Err(vault::NOT_CHECKED),
            ),
            (
                r#""ok":true,"output":{"held":false}"#,
                Err(vault::NOT_CHECKED),
            ),
            (r#""ok":true"#, Err(vault::NOT_CHECKED)),
        ] {
            let (channel, recorder) = attached();
            let line = format!(r#"{REPLY_PREFIX}{{"id":"r1",{answer}}}"#);
            bridge_answers(&channel, &recorder, vec![line]);
            assert_eq!(
                channel.hold_programs(Duration::from_secs(5)),
                said,
                "{answer}"
            );
            let asked: &[&str] = if said.is_ok() {
                &["vault_hold"]
            } else {
                &["vault_hold", "vault_release"]
            };
            assert_eq!(commands(&recorder), asked, "{answer}");
        }
        let (channel, recorder) = attached();
        assert_eq!(
            channel.hold_programs(Duration::from_millis(50)),
            Err(vault::NOT_CHECKED),
            "no answer"
        );
        assert_eq!(commands(&recorder), ["vault_hold", "vault_release"]);
        channel.detach();
        assert_eq!(
            channel.hold_programs(Duration::from_secs(5)),
            Err(vault::NOT_CHECKED),
            "nobody to ask"
        );
    }

    /// Answers every request written from now on with `ok` and the request's own input as output.
    fn bridge_echoes(channel: &Arc<Channel>, recorder: &Recorder) {
        let channel = channel.clone();
        let recorder = recorder.clone();
        thread::spawn(move || {
            let mut answered = 0;
            loop {
                let lines = recorder.lines();
                for line in lines.iter().skip(answered) {
                    let id = line["id"].as_str().unwrap().to_string();
                    let input = line["input"].clone();
                    channel.deliver(&format!(
                        "{REPLY_PREFIX}{}",
                        json!({ "id": id, "ok": true, "output": input })
                    ));
                }
                answered = lines.len();
                thread::sleep(Duration::from_millis(5));
            }
        });
    }

    fn picked(path: &str, refusal: Value) -> Result<Value, &'static str> {
        Ok(json!({ "picked": { "path": path, "synced_cloud": false, "refusal": refusal } }))
    }

    /// One whole folder_pick: it starts, then its answer comes back.
    fn pick(channel: &Channel, answer: &Result<Value, &'static str>) {
        let round = channel.forget_pick();
        channel.remember_pick(round, answer);
    }

    #[test]
    fn a_pick_from_before_a_server_switch_or_a_stopped_bridge_adds_nothing() {
        let wait = Duration::from_secs(5);
        let add = || json!({ "path": "/Users/fake/專案", "access": "read_write" });
        let (channel, recorder) = attached();
        bridge_echoes(&channel, &recorder);
        pick(&channel, &picked("/Users/fake/專案", Value::Null));
        channel.forget_pick();
        assert_eq!(channel.add(add(), Ok(()), wait), Err("refused"));
        // The picker was open during the switch: its late answer sets nothing.
        let round = channel.forget_pick();
        channel.forget_pick();
        channel.remember_pick(round, &picked("/Users/fake/專案", Value::Null));
        assert_eq!(channel.add(add(), Ok(()), wait), Err("refused"));
        // The Bridge stopped and a new one started.
        pick(&channel, &picked("/Users/fake/專案", Value::Null));
        channel.detach();
        channel.attach(Box::new(recorder.clone()));
        assert_eq!(channel.add(add(), Ok(()), wait), Err("refused"));
        assert!(recorder.lines().is_empty());
    }

    #[test]
    fn folder_add_only_for_the_path_just_picked_and_only_once() {
        let (channel, recorder) = attached();
        bridge_echoes(&channel, &recorder);
        let wait = Duration::from_secs(5);
        let add = |path: &str| json!({ "path": path, "access": "read_write" });
        // Nothing picked yet: refused, and nothing reaches the Bridge.
        assert_eq!(
            channel.add(add("/Users/fake/專案"), Ok(()), wait),
            Err("refused")
        );
        // Another path than the one picked: refused, and the pick is used up.
        pick(&channel, &picked("/Users/fake/專案", Value::Null));
        assert_eq!(
            channel.add(add("/Users/fake/other"), Ok(()), wait),
            Err("refused")
        );
        assert_eq!(
            channel.add(add("/Users/fake/專案"), Ok(()), wait),
            Err("refused")
        );
        assert!(recorder.lines().is_empty());
        // The path just picked: passed on once; the same call again is refused.
        pick(&channel, &picked("/Users/fake/專案", Value::Null));
        assert_eq!(
            channel.add(add("/Users/fake/專案"), Ok(()), wait),
            Ok(add("/Users/fake/專案"))
        );
        assert_eq!(
            channel.add(add("/Users/fake/專案"), Ok(()), wait),
            Err("refused")
        );
        assert_eq!(recorder.lines().len(), 1);
        assert_eq!(recorder.lines()[0]["command"], "folder_add");
        // A refused pick, a cancelled picker or a failed check leaves nothing to add; a newer pick replaces an older.
        for answer in [
            picked("/Users/fake/專案", json!("credentials")),
            Ok(json!({ "picked": null })),
            Err("bridge_offline"),
        ] {
            pick(&channel, &picked("/Users/fake/專案", Value::Null));
            pick(&channel, &answer);
            assert_eq!(
                channel.add(add("/Users/fake/專案"), Ok(()), wait),
                Err("refused")
            );
        }
        pick(&channel, &picked("/Users/fake/a", Value::Null));
        pick(&channel, &picked("/Users/fake/b", Value::Null));
        assert_eq!(
            channel.add(add("/Users/fake/a"), Ok(()), wait),
            Err("refused")
        );
        assert_eq!(recorder.lines().len(), 1);
    }

    #[test]
    fn folder_add_only_after_the_person_click_and_the_bridge_never_sees_it() {
        let (channel, recorder) = attached();
        bridge_echoes(&channel, &recorder);
        let wait = Duration::from_secs(5);
        let path = "/Users/fake/專案";
        let add = || json!({ "path": path, "access": "read" });
        for refused in ["no_click", "not_mouse", "not_human", "computer_use_running"] {
            pick(&channel, &picked(path, Value::Null));
            assert_eq!(channel.add(add(), Err(refused), wait), Err(refused));
            // The pick is used up: a passing click right after still has nothing to add.
            assert_eq!(channel.add(add(), Ok(()), wait), Err("refused"));
        }
        assert!(recorder.lines().is_empty());
        // The person's click on the path just picked: passed on, without the click.
        let click = json!({ "detail": 1, "x": 5.0, "y": 5.0, "rect": { "left": 0.0, "top": 0.0, "width": 80.0, "height": 24.0 } });
        let (input, taken) = take_click(json!({ "path": path, "access": "read", "click": click }));
        assert_eq!(
            taken.map(|click| click.map(|click| click.detail)),
            Ok(Some(1))
        );
        assert_eq!(input, add());
        pick(&channel, &picked(path, Value::Null));
        assert_eq!(channel.add(input, Ok(()), wait), Ok(add()));
        assert_eq!(recorder.lines().len(), 1);
        assert_eq!(recorder.lines()[0]["input"], add());
        // No click field: none taken; a click of the wrong shape is invalid.
        assert_eq!(take_click(add()).1.map(|click| click.is_some()), Ok(false));
        assert_eq!(
            take_click(json!({ "path": path, "click": { "detail": 1 } }))
                .1
                .map(|_| ()),
            Err("invalid")
        );
    }

    /// A Bridge that lists one folder and echoes every other request.
    fn bridge_with_folder(channel: &Arc<Channel>, recorder: &Recorder, folder: Value) {
        let channel = channel.clone();
        let recorder = recorder.clone();
        thread::spawn(move || {
            let mut answered = 0;
            loop {
                let lines = recorder.lines();
                for line in lines.iter().skip(answered) {
                    let id = line["id"].as_str().unwrap().to_string();
                    let output = match line["command"].as_str() {
                        Some("folders_list") => json!({ "items": [folder.clone()] }),
                        _ => line["input"].clone(),
                    };
                    channel.deliver(&format!(
                        "{REPLY_PREFIX}{}",
                        json!({ "id": id, "ok": true, "output": output })
                    ));
                }
                answered = lines.len();
                thread::sleep(Duration::from_millis(5));
            }
        });
    }

    #[test]
    fn widening_a_folder_needs_the_person_and_narrowing_does_not() {
        let folder = json!({ "id": "fld_fake1", "path": "/Users/fake/專案", "access": "read",
            "agents": "staff", "max_data_level": "internal" });
        assert!(widening(&folder, &json!({ "id": "fld_fake1" })).is_empty());
        assert!(widening(
            &folder,
            &json!({ "id": "fld_fake1", "access": "read", "agents": "staff",
            "max_data_level": "public" })
        )
        .is_empty());
        assert_eq!(
            widening(&folder, &json!({ "access": "read_write" })),
            vec!["改成可讀寫"]
        );
        assert_eq!(
            widening(&folder, &json!({ "agents": "staff_and_personal" })),
            vec!["讓個人代理也能使用"]
        );
        assert_eq!(
            widening(&folder, &json!({ "max_data_level": "confidential" })),
            vec!["提高資料等級上限"]
        );
        assert_eq!(
            widening(&folder, &json!({ "max_data_level": "secret" })),
            vec!["提高資料等級上限"]
        );
        assert_eq!(
            widening(&folder, &json!({ "access": "admin" })),
            vec!["改成可讀寫"]
        );

        let (channel, recorder) = attached();
        bridge_with_folder(&channel, &recorder, folder.clone());
        let wait = Duration::from_secs(5);
        let sent = || {
            recorder
                .lines()
                .iter()
                .filter(|line| line["command"] == "folder_update")
                .count()
        };
        // The person says no: refused, nothing changes.
        let asked = Mutex::new(Vec::new());
        let wider =
            json!({ "id": "fld_fake1", "access": "read_write", "agents": "staff_and_personal" });
        let answer = channel.update(wider.clone(), wait, |current, what| {
            asked
                .lock()
                .unwrap()
                .push((current["path"].clone(), what.to_vec()));
            Err("refused")
        });
        assert_eq!(answer, Err("refused"));
        assert_eq!(sent(), 0);
        // Computer Use runs: the page hears why, and nothing changes either.
        assert_eq!(
            channel.update(wider.clone(), wait, |_, _| Err("computer_use_running")),
            Err("computer_use_running")
        );
        assert_eq!(sent(), 0);
        assert_eq!(
            asked.lock().unwrap().clone(),
            vec![(
                json!("/Users/fake/專案"),
                vec!["改成可讀寫", "讓個人代理也能使用"]
            )]
        );
        // The person allows it: passed on.
        assert_eq!(
            channel.update(wider.clone(), wait, |_, _| Ok(())),
            Ok(wider)
        );
        assert_eq!(sent(), 1);
        // Narrowing never asks.
        let narrower = json!({ "id": "fld_fake1", "max_data_level": "public" });
        assert_eq!(
            channel.update(narrower.clone(), wait, |_, _| panic!("narrowing asked")),
            Ok(narrower)
        );
        assert_eq!(sent(), 2);
        // A folder the Bridge does not list, or no id: never passed on.
        assert_eq!(
            channel.update(json!({ "id": "fld_other" }), wait, |_, _| Ok(())),
            Err("not_found")
        );
        assert_eq!(
            channel.update(json!({}), wait, |_, _| Ok(())),
            Err("invalid")
        );
        assert_eq!(sent(), 2);
    }

    /// `agreed` itself is tested in lib.rs; this pins that the dialog can only be reached through it.
    #[test]
    fn the_folder_question_checks_computer_use_before_and_after() {
        let source = include_str!("folders.rs");
        let source = &source[..source.find("#[cfg(test)]").unwrap()];
        let squeezed: String = source.split_whitespace().collect();
        assert!(
            squeezed.contains(
                "letallowed=agreed(||app.state::<ComputerUse>().blocking(Instant::now()),||show_folder_question(app,folder,wider),);"
            ),
            "person_allows must give `agreed` the live Computer Use check and the real dialog"
        );
        assert!(
            squeezed.contains(
                "channel.update(input,TIMEOUT,|folder,wider|{person_allows(&app,folder,wider)})"
            ),
            "folder_update must hand `update` the dialog, not a fixed answer"
        );
        assert_eq!(squeezed.matches("show_folder_question(").count(), 2);
        assert_eq!(squeezed.matches(".blocking_show").count(), 1);
    }

    #[test]
    fn a_stopping_bridge_ends_the_wait_at_once() {
        let (channel, recorder) = attached();
        let stopper = channel.clone();
        thread::spawn(move || {
            while recorder.lines().is_empty() {
                thread::sleep(Duration::from_millis(5));
            }
            stopper.detach();
        });
        assert_eq!(
            channel.request("folders_list", json!({}), Duration::from_secs(30)),
            Err("bridge_offline")
        );
    }
}
