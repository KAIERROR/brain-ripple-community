use crate::{
    desktop_key::{Fields, Kind, Pairing, Scope},
    extensions::{listed, plain, question, Question},
    folders::Channel,
    signing::reason,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

/// Contract `maxMcpTools`: the most tools the question lists. One with more cannot be accepted.
const MAX_TOOLS: usize = 200;
/// Tools on one page of the question, and how many lines of the window its tools and address may take.
const PAGE_TOOLS: usize = 20;
const PAGE_LINES: usize = 20;
/// About what one line of the window holds; a Chinese character counts as two.
const LINE: usize = 36;
/// A longer address is shown in parts, each on a page.
const ADDRESS_PART: usize = 14 * LINE;
const MAX_NAME: usize = 100;
const MAX_TARGET: usize = 2000;
/// How long the same content is signed again after an error without showing the person the two windows again.
const AGAIN: Duration = Duration::from_secs(5 * 60);

/// Contract `mcpPrepared`: what the Bridge read, what the person is shown and what is signed. Its fields are in the order
/// of their names, so that its JSON is the one `mcpChangeFingerprint` takes the fingerprint of.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Content {
    op: Op,
    server: Server,
    tools: Vec<Tool>,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Op {
    Accept,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Server {
    name: String,
    target: String,
    transport: Transport,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Transport {
    Http,
    Sse,
    Stdio,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Tool {
    schema_hash: String,
    tool: String,
}

fn hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn lower_hex(text: &str, length: usize) -> bool {
    text.len() == length
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

impl Content {
    /// The Bridge's answer, only when all of it can be shown as it is.
    fn read(value: Value) -> Result<Self, &'static str> {
        let content: Self = serde_json::from_value(value).map_err(|_| "invalid")?;
        if content.tools.len() > MAX_TOOLS {
            return Err("too_many_tools");
        }
        content.fits().then_some(content).ok_or("invalid")
    }

    fn fits(&self) -> bool {
        let Server { name, target, .. } = &self.server;
        let mut names = HashSet::new();
        (1..=MAX_NAME).contains(&name.chars().count())
            && !name.starts_with(char::is_whitespace)
            && !name.ends_with(char::is_whitespace)
            && (1..=MAX_TARGET).contains(&target.chars().count())
            && self.tools.iter().all(|Tool { schema_hash, tool }| {
                (1..=128).contains(&tool.len())
                    && tool
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
                    && lower_hex(schema_hash, 64)
                    && names.insert(tool)
            })
    }

    /// Contract `mcpChangeFingerprint`. Both are tested on mcp-fingerprints.json.
    fn fingerprint(&self) -> String {
        hex(serde_json::to_string(self).unwrap_or_default().as_bytes())
    }

    /// Contract `mcpServerKey`.
    fn server_key(&self) -> String {
        let transport = match self.server.transport {
            Transport::Http => "http",
            Transport::Sse => "sse",
            Transport::Stdio => "stdio",
        };
        let mut key = hex(format!("{transport}\n{}", self.server.target).as_bytes());
        key.truncate(32);
        key
    }
}

// ---- What the person reads -----------------------------------------------------------------------------------------

fn width(text: &str) -> usize {
    text.chars()
        .map(|char| if char.is_ascii() { 1 } else { 2 })
        .sum()
}

/// `text` as `plain` writes it, in parts of at most ADDRESS_PART.
fn parts(text: &str) -> Vec<String> {
    let mut parts = vec![String::new()];
    let mut used = 0;
    for char in text.chars() {
        let shown = plain(&char.to_string());
        let more = width(&shown);
        if used + more > ADDRESS_PART {
            parts.push(String::new());
            used = 0;
        }
        used += more;
        if let Some(last) = parts.last_mut() {
            last.push_str(&shown);
        }
    }
    parts
}

/// The pages of the question. Every part of `content` the person can tell apart is on one of them, nothing is cut, and
/// only the last one has 「接受」. `changed`: the server was on, with another list.
fn pages(content: &Content, changed: bool) -> Vec<Question> {
    let (what, does) = match content.server.transport {
        Transport::Stdio => ("程式", "這會在你的 Mac 上執行這個程式。"),
        Transport::Http | Transport::Sse => ("網址", "這會連到這個網站。"),
    };
    let address = parts(&content.server.target);
    let count = address.len();
    let rows = address
        .into_iter()
        .enumerate()
        .map(|(index, part)| match count {
            1 => (false, format!("{what}：{part}")),
            _ => (
                false,
                format!("{what}（第 {} 段，共 {count} 段）：{part}", index + 1),
            ),
        })
        .chain(
            content
                .tools
                .iter()
                .enumerate()
                .map(|(index, Tool { tool, .. })| (true, format!("{}. {tool}", index + 1))),
        );
    let mut pages: Vec<Vec<String>> = vec![Vec::new()];
    let (mut lines, mut tools) = (0, 0);
    for (is_tool, row) in rows {
        let needs = width(&row).div_ceil(LINE);
        if lines > 0 && (lines + needs > PAGE_LINES || (is_tool && tools == PAGE_TOOLS)) {
            pages.push(Vec::new());
            (lines, tools) = (0, 0);
        }
        lines += needs;
        tools += usize::from(is_tool);
        if let Some(page) = pages.last_mut() {
            page.push(row);
        }
    }
    let name = plain(&content.server.name);
    let total = match content.tools.len() {
        0 => "現在沒有工具".to_string(),
        tools => format!("工具共 {tools} 個"),
    };
    let last = pages.len();
    pages
        .into_iter()
        .enumerate()
        .map(|(index, rows)| {
            let page = index + 1;
            let end = if page < last {
                "還有下一頁。全部看完，才能在最後一頁接受。".to_string()
            } else {
                format!(
                    "{does}你的幕僚和個人 Agent 可以使用這些工具。只有你在這裡按「接受」才會生效。"
                )
            };
            let why = if changed {
                "這份清單或工具的用法，和你上次同意的不一樣。\n"
            } else {
                ""
            };
            Question {
                title: if changed {
                    "要接受這台 MCP 伺服器的新工具清單嗎？"
                } else {
                    "要接受這台 MCP 伺服器的工具嗎？"
                },
                text: format!(
                    "{why}第 {page} 頁，共 {last} 頁。{total}。\n名稱：{name}\n{}\n\n{end}",
                    rows.join("\n")
                ),
                yes: if page < last { "下一頁" } else { "接受" },
                no: if changed {
                    "先不接受"
                } else {
                    "保持關閉"
                },
            }
        })
        .collect()
}

// ---- What the person accepted --------------------------------------------------------------------------------------

/// For whom, and by which Bridge.
#[derive(Clone, Debug, PartialEq)]
pub struct Who {
    bridge_id: String,
    tenant_id: String,
    user_id: String,
}

impl Who {
    /// None: not paired, or by an earlier build that did not say for whom. Nothing is asked or signed then.
    pub fn paired(pairing: Option<Pairing>) -> Result<Self, &'static str> {
        match pairing {
            Some(Pairing {
                bridge_id,
                tenant_id: Some(tenant_id),
                user_id: Some(user_id),
            }) => Ok(Self {
                bridge_id,
                tenant_id,
                user_id,
            }),
            _ => Err("not_paired"),
        }
    }

    /// The page has to be signed in as the person this Mac is paired for.
    fn is(&self, tenant_id: &str, user_id: &str) -> Result<(), &'static str> {
        (self.tenant_id == tenant_id && self.user_id == user_id)
            .then_some(())
            .ok_or("other_account")
    }
}

#[derive(Debug)]
struct Consent {
    who: Who,
    /// The Bridge's id of the server, which the page names.
    id: String,
    content: Content,
    at: Instant,
    signed: bool,
}

#[derive(Default)]
struct Kept {
    /// Goes up whenever what was accepted is forgotten, so an answer to a question from before is not kept after it.
    round: u64,
    consent: Option<Consent>,
}

/// The one change the person accepted last, in memory only. Forgotten when the server has agreed and it is on, and when
/// any MCP server is turned off here, another question opens, or the pairing, account or server changes.
#[derive(Default)]
pub struct Consents(Mutex<Kept>);

impl Consents {
    fn kept(&self) -> MutexGuard<'_, Kept> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn forget(&self) -> u64 {
        let mut kept = self.kept();
        kept.round += 1;
        kept.consent = None;
        kept.round
    }

    fn keep(&self, round: u64, consent: Consent) -> Result<(), &'static str> {
        let mut kept = self.kept();
        if kept.round != round {
            return Err("refused");
        }
        kept.consent = Some(consent);
        Ok(())
    }

    /// What was accepted for this server, by this person on this pairing, within the time.
    fn again(&self, who: &Who, id: &str, now: Instant) -> Option<Content> {
        self.kept()
            .consent
            .as_ref()
            .filter(|consent| {
                consent.who == *who
                    && consent.id == id
                    && now.saturating_duration_since(consent.at) < AGAIN
            })
            .map(|consent| consent.content.clone())
    }

    /// The server was told that this one is off.
    fn off(&self, server_key: &str) {
        let same = self
            .kept()
            .consent
            .as_ref()
            .is_some_and(|consent| consent.content.server_key() == server_key);
        if same {
            self.forget();
        }
    }
}

// ---- The steps -----------------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ask {
    id: String,
    tenant_id: String,
    user_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sign {
    id: String,
    change_id: String,
    issued_at: String,
    tenant_id: String,
    user_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Done {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OffSent {
    server_key: String,
}

fn input<Input: serde::de::DeserializeOwned>(value: Value) -> Result<Input, &'static str> {
    serde_json::from_value(value).map_err(|_| "invalid")
}

/// Contract `mcp_change_ask`. A server that is off is asked about twice: before it is opened at all, and then with the
/// tools it has. `still` fails once the page or the pairing is not the one that asked; it is checked around every page.
/// `show` asks the person, and fails while Computer Use runs.
pub fn ask(
    channel: &Channel,
    consents: &Consents,
    who: &Who,
    asked: Value,
    timeout: Duration,
    still: impl Fn() -> Result<(), &'static str>,
    mut show: impl FnMut(&Question) -> Result<(), &'static str>,
) -> Result<Value, &'static str> {
    let Ask {
        id,
        tenant_id,
        user_id,
    } = input(asked)?;
    if let Err(other) = who.is(&tenant_id, &user_id) {
        consents.forget();
        return Err(other);
    }
    if let Some(content) = consents.again(who, &id, Instant::now()) {
        return Ok(json!(content));
    }
    let round = consents.forget();
    let mut agreed = |question: &Question| {
        still()?;
        show(question)?;
        still()
    };
    let server = listed(channel, &id, timeout)?;
    let changed = server.get("enabled") == Some(&json!(true))
        && server.get("status") == Some(&json!("tools_changed"));
    if !changed {
        agreed(&question(&server).ok_or("invalid")?)?;
        if listed(channel, &id, timeout)? != server {
            return Err("refused");
        }
    }
    let content = Content::read(channel.request("mcp_prepare", json!({ "id": id }), timeout)?)?;
    for page in pages(&content, changed) {
        agreed(&page)?;
    }
    let answer = json!(content);
    consents.keep(
        round,
        Consent {
            who: who.clone(),
            id,
            content,
            at: Instant::now(),
            signed: false,
        },
    )?;
    Ok(answer)
}

/// Contract `mcp_change_sign`: what is signed is what the person accepted, whatever the page sent to the server.
/// Each signature waits for Touch ID or the Mac's password, also when the same content is signed again: `confirmed` asks
/// for it, and what it gives back holds off a server switch or another pairing until this is signed.
pub fn sign<Held>(
    consents: &Consents,
    who: &Who,
    asked: Value,
    now: impl Fn() -> Instant,
    computer_use_running: impl Fn() -> bool,
    confirmed: impl FnOnce(&'static str) -> Result<Held, &'static str>,
    signature: impl FnOnce(&str) -> Option<String>,
) -> Result<Value, &'static str> {
    let Sign {
        id,
        change_id,
        issued_at,
        tenant_id,
        user_id,
    } = input(asked)?;
    who.is(&tenant_id, &user_id)?;
    let accepted = || {
        if computer_use_running() {
            return Err("computer_use_running");
        }
        consents.again(who, &id, now()).ok_or("refused")
    };
    let content = accepted()?;
    let fields = Fields {
        kind: Kind::McpChange,
        id: change_id,
        answer: "accept".into(),
        scope: Scope::Once,
        tenant_id,
        user_id,
        issued_at,
        fingerprint: Some(content.fingerprint()),
    };
    if !fields.valid() {
        return Err("invalid");
    }
    let _held = confirmed(reason(&fields).ok_or("invalid")?)?;
    // The prompt can stay open for minutes: what was accepted may be off, another one or too old by now.
    if accepted()? != content {
        return Err("refused");
    }
    let proof = signature(&fields.message(&who.bridge_id)).ok_or("not_paired")?;
    if let Some(consent) = consents.kept().consent.as_mut() {
        consent.signed |= consent.content == content;
    }
    Ok(json!({ "proof": proof, "bridge_id": who.bridge_id }))
}

/// Contract `mcp_change_done`: the Bridge turns on the copy it kept, found by the fingerprint of what was accepted. Only
/// after that was signed, so never on the page's word alone.
pub fn done(
    channel: &Channel,
    consents: &Consents,
    who: &Who,
    asked: Value,
    timeout: Duration,
) -> Result<Value, &'static str> {
    let Done { id } = input(asked)?;
    let fingerprint = consents
        .kept()
        .consent
        .as_ref()
        .filter(|consent| consent.signed && consent.who == *who && consent.id == id)
        .map(|consent| consent.content.fingerprint())
        .ok_or("refused")?;
    let answer = channel.request(
        "mcp_accepted",
        json!({ "id": id, "fingerprint": fingerprint }),
        timeout,
    );
    // No answer: it can be said once more. Any other one is the end of this consent.
    if answer != Err("bridge_offline") {
        consents.forget();
    }
    answer
}

/// Contract `mcp_off_sent`.
pub fn off_sent(
    channel: &Channel,
    consents: &Consents,
    asked: Value,
    timeout: Duration,
) -> Result<Value, &'static str> {
    let OffSent { server_key } = input(asked)?;
    if !lower_hex(&server_key, 32) {
        return Err("invalid");
    }
    consents.off(&server_key);
    channel.request("mcp_off_sent", json!({ "server_key": server_key }), timeout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folders::REPLY_PREFIX;
    use std::{
        cell::{Cell, RefCell},
        io::{self, Write},
        sync::Arc,
    };

    const WAIT: Duration = Duration::from_secs(5);
    const ID: &str = "mcp_fake1";

    /// A Bridge that answers while its stdin is written: the list, what it read, and for the rest what it was asked.
    #[derive(Clone)]
    struct FakeBridge {
        channel: Arc<Channel>,
        server: Arc<Mutex<Value>>,
        prepared: Arc<Mutex<Value>>,
        /// The answer to mcp_accepted, when it is a refusal.
        refuses: Arc<Mutex<Option<&'static str>>>,
        sent: Arc<Mutex<Vec<(String, Value)>>>,
    }
    impl Write for FakeBridge {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if let Ok(line) = serde_json::from_slice::<Value>(bytes) {
                let command = line["command"].as_str().unwrap().to_string();
                let refuses = *self.refuses.lock().unwrap();
                let mut answer = match (command.as_str(), refuses) {
                    ("extensions_list", _) => {
                        json!({ "ok": true, "output": { "mcp_servers": [*self.server.lock().unwrap()] } })
                    }
                    ("mcp_prepare", _) => {
                        json!({ "ok": true, "output": *self.prepared.lock().unwrap() })
                    }
                    ("mcp_accepted", Some(error)) => json!({ "ok": false, "error": error }),
                    _ => json!({ "ok": true, "output": line["input"] }),
                };
                answer["id"] = line["id"].clone();
                self.sent
                    .lock()
                    .unwrap()
                    .push((command, line["input"].clone()));
                self.channel.deliver(&format!("{REPLY_PREFIX}{answer}"));
            }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    impl FakeBridge {
        fn with(server: Value, prepared: Value) -> Self {
            let bridge = FakeBridge {
                channel: Arc::default(),
                server: Arc::new(Mutex::new(server)),
                prepared: Arc::new(Mutex::new(prepared)),
                refuses: Arc::default(),
                sent: Arc::default(),
            };
            bridge.channel.attach(Box::new(bridge.clone()));
            bridge
        }
        fn commands(&self) -> Vec<String> {
            let sent = self.sent.lock().unwrap();
            sent.iter().map(|(command, _)| command.clone()).collect()
        }
        fn last(&self) -> (String, Value) {
            self.sent.lock().unwrap().last().cloned().unwrap()
        }
    }

    /// The server as extensions_list names it, while it is off.
    fn off() -> Value {
        json!({ "id": ID, "name": "files", "transport": "stdio", "target": "npx fake-files", "has_headers": false,
            "enabled": false, "status": "off", "tools": [], "changed": false })
    }
    fn changed() -> Value {
        let mut server = off();
        server["enabled"] = json!(true);
        server["status"] = json!("tools_changed");
        server
    }
    fn prepared(tools: &[&str]) -> Value {
        json!({ "op": "accept",
            "server": { "name": "files", "transport": "stdio", "target": "[\"npx\",\"fake-files\"]" },
            "tools": tools.iter().map(|tool| json!({ "tool": tool, "schema_hash": "a".repeat(64) })).collect::<Vec<_>>() })
    }
    fn many(count: usize) -> Value {
        let names: Vec<String> = (1..=count).map(|number| format!("t{number}")).collect();
        prepared(&names.iter().map(String::as_str).collect::<Vec<_>>())
    }
    fn read(value: Value) -> Content {
        Content::read(value).unwrap()
    }
    fn who() -> Who {
        Who {
            bridge_id: "brg_test1".into(),
            tenant_id: "tnt_test1".into(),
            user_id: "usr_test1".into(),
        }
    }
    fn asked() -> Value {
        json!({ "id": ID, "tenant_id": "tnt_test1", "user_id": "usr_test1" })
    }
    fn to_sign() -> Value {
        json!({ "id": ID, "change_id": "mcc_test1", "issued_at": "2026-12-06T08:00:00.000Z",
            "tenant_id": "tnt_test1", "user_id": "usr_test1" })
    }
    /// Asks, and answers every question with `answer(its number from 1)`. Gives back the titles and buttons too.
    fn ask_with(
        bridge: &FakeBridge,
        consents: &Consents,
        answer: impl Fn(usize) -> Result<(), &'static str>,
    ) -> (
        Result<Value, &'static str>,
        Vec<(&'static str, &'static str)>,
    ) {
        let mut shown = Vec::new();
        let result = ask(
            &bridge.channel,
            consents,
            &who(),
            asked(),
            WAIT,
            || Ok(()),
            |question| {
                shown.push((question.title, question.yes));
                answer(shown.len())
            },
        );
        (result, shown)
    }
    fn signed(consents: &Consents) -> Result<Value, &'static str> {
        sign_with(consents, to_sign(), |_| Some("proof".into()))
    }
    /// Computer Use does not run and the person passes Touch ID.
    fn sign_with(
        consents: &Consents,
        asked: Value,
        signature: impl FnOnce(&str) -> Option<String>,
    ) -> Result<Value, &'static str> {
        let passed = |_| Ok(());
        sign(
            consents,
            &who(),
            asked,
            Instant::now,
            || false,
            passed,
            signature,
        )
    }
    /// Some(_) is what the person accepted and may still be signed.
    fn kept(consents: &Consents) -> Option<Content> {
        consents.again(&who(), ID, Instant::now())
    }
    fn accepted(bridge: &FakeBridge) -> Consents {
        let consents = Consents::default();
        assert!(ask_with(bridge, &consents, |_| Ok(())).0.is_ok());
        consents
    }

    const OPEN: (&str, &str) = ("要打開這台 MCP 伺服器嗎？", "打開");
    const TOOLS: (&str, &str) = ("要接受這台 MCP 伺服器的工具嗎？", "接受");
    const NEW_TOOLS: (&str, &str) = ("要接受這台 MCP 伺服器的新工具清單嗎？", "接受");

    /// The same file is read by the contract's test (mcp-identity.test.ts).
    #[test]
    fn the_fingerprint_is_the_one_the_server_works_out() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../mcp-fingerprints.json")).unwrap();
        assert!(cases.len() >= 6);
        for case in cases {
            let content = read(case["content"].clone());
            assert_eq!(json!(content.fingerprint()), case["fingerprint"], "{case}");
            assert_eq!(json!(content.server_key()), case["server_hash"], "{case}");
            // What the page sends to the server is the same content.
            assert_eq!(json!(content), case["content"]);
        }
    }

    #[test]
    fn a_server_is_opened_only_after_the_first_question_and_kept_after_the_second() {
        let bridge = FakeBridge::with(off(), prepared(&["read", "write"]));
        let consents = Consents::default();
        // Not opened: the Bridge is not even asked to read its tools.
        for no in ["refused", "computer_use_running"] {
            let (answer, shown) = ask_with(&bridge, &consents, |_| Err(no));
            assert_eq!((answer, shown), (Err(no), vec![OPEN]));
        }
        assert!(bridge
            .commands()
            .iter()
            .all(|command| command == "extensions_list"));
        // Opened, but the list is not accepted.
        let (answer, shown) = ask_with(&bridge, &consents, |page| {
            if page == 1 {
                Ok(())
            } else {
                Err("refused")
            }
        });
        assert_eq!((answer, shown), (Err("refused"), vec![OPEN, TOOLS]));
        assert_eq!(kept(&consents), None);
        assert_eq!(signed(&consents), Err("refused"));

        let (answer, shown) = ask_with(&bridge, &consents, |_| Ok(()));
        assert_eq!(shown, vec![OPEN, TOOLS]);
        assert_eq!(answer, Ok(prepared(&["read", "write"])));
        assert_eq!(
            bridge.last(),
            ("mcp_prepare".to_string(), json!({ "id": ID }))
        );
        assert_eq!(kept(&consents), Some(read(prepared(&["read", "write"]))));
        // Nothing is on yet: the server has to agree first.
        assert!(!bridge.commands().contains(&"mcp_accepted".to_string()));
    }

    #[test]
    fn a_changed_list_of_a_server_that_is_on_is_the_only_question() {
        let bridge = FakeBridge::with(changed(), prepared(&["read"]));
        let (answer, shown) = ask_with(&bridge, &Consents::default(), |_| Ok(()));
        assert_eq!((answer, shown), (Ok(prepared(&["read"])), vec![NEW_TOOLS]));
        // Off again with a list that changed, or on with the list it had: opened with a question first.
        for (enabled, status) in [(false, "tools_changed"), (true, "ok"), (true, "error")] {
            let mut server = off();
            server["enabled"] = json!(enabled);
            server["status"] = json!(status);
            let bridge = FakeBridge::with(server, prepared(&["read"]));
            let (_, shown) = ask_with(&bridge, &Consents::default(), |_| Ok(()));
            assert_eq!(shown, vec![OPEN, TOOLS], "{enabled} {status}");
        }
    }

    #[test]
    fn a_server_that_changed_while_the_first_question_was_open_is_not_opened() {
        for (key, value, refusal) in [
            ("target", json!("npx other-program"), "refused"),
            ("name", json!("other"), "refused"),
            ("id", json!("mcp_fake2"), "not_found"),
        ] {
            let bridge = FakeBridge::with(off(), prepared(&["read"]));
            let (answer, shown) = ask_with(&bridge, &Consents::default(), |_| {
                bridge.server.lock().unwrap()[key] = value.clone();
                Ok(())
            });
            assert_eq!((answer, shown), (Err(refusal), vec![OPEN]));
            assert!(!bridge.commands().contains(&"mcp_prepare".to_string()));
        }
    }

    #[test]
    fn only_the_last_page_can_accept_and_a_no_on_any_page_keeps_nothing() {
        let content = read(many(45));
        let shown = pages(&content, false);
        assert_eq!(
            shown.iter().map(|page| page.yes).collect::<Vec<_>>(),
            ["下一頁", "下一頁", "接受"]
        );
        for (index, page) in shown.iter().enumerate() {
            let place = format!("第 {} 頁，共 3 頁。工具共 45 個。", index + 1);
            assert!(page.text.starts_with(&place), "{}", page.text);
            assert_eq!(page.no, "保持關閉");
        }
        // Every tool is on exactly one page, in the order the Bridge gave.
        let rows: Vec<String> = shown
            .iter()
            .flat_map(|page| page.text.lines())
            .filter(|line| line.contains(". t"))
            .map(str::to_string)
            .collect();
        let want: Vec<String> = (1..=45)
            .map(|number| format!("{number}. t{number}"))
            .collect();
        assert_eq!(rows, want);

        let bridge = FakeBridge::with(changed(), many(45));
        for no in 1..=3 {
            let consents = Consents::default();
            let (answer, shown) = ask_with(&bridge, &consents, |page| {
                if page == no {
                    Err("refused")
                } else {
                    Ok(())
                }
            });
            assert_eq!((answer, shown.len()), (Err("refused"), no));
            assert_eq!(kept(&consents), None, "page {no}");
        }
        let consents = Consents::default();
        assert_eq!(ask_with(&bridge, &consents, |_| Ok(())).1.len(), 3);
        assert_eq!(kept(&consents), Some(content));
    }

    #[test]
    fn a_page_holds_twenty_tools_and_no_more_than_a_window_shows() {
        assert_eq!(pages(&read(many(19)), false).len(), 1);
        assert_eq!(pages(&read(many(40)), false).len(), 3);
        let long: Vec<String> = (10..40)
            .map(|number| format!("{number}").repeat(64))
            .collect();
        let content = read(prepared(
            &long.iter().map(String::as_str).collect::<Vec<_>>(),
        ));
        let shown = pages(&content, true);
        for page in &shown {
            let lines: usize = page
                .text
                .lines()
                .map(|line| width(line).div_ceil(LINE).max(1))
                .sum();
            assert!(lines <= PAGE_LINES + 12, "{lines} lines: {}", page.text);
        }
        for tool in &long {
            let on = shown
                .iter()
                .filter(|page| page.text.contains(tool.as_str()));
            assert_eq!(on.count(), 1, "{tool}");
        }
    }

    #[test]
    fn a_list_too_long_to_read_can_not_be_accepted() {
        assert_eq!(Content::read(many(MAX_TOOLS)).map(|_| ()), Ok(()));
        let bridge = FakeBridge::with(changed(), many(MAX_TOOLS + 1));
        let consents = Consents::default();
        let (answer, shown) = ask_with(&bridge, &consents, |_| Ok(()));
        assert_eq!((answer, shown), (Err("too_many_tools"), vec![]));
        assert_eq!(kept(&consents), None);
    }

    #[test]
    fn a_long_address_is_shown_whole_in_parts() {
        let address = format!(
            "https://mcp.example.test:443/{}/end",
            "0123456789".repeat(150)
        );
        let mut long = prepared(&["read"]);
        long["server"] = json!({ "name": "files", "transport": "http", "target": address });
        let shown = pages(&read(long), false);
        let count = address.len().div_ceil(ADDRESS_PART);
        assert!(count > 1 && shown.len() > 1);
        let said: String = shown
            .iter()
            .flat_map(|page| page.text.lines())
            .filter_map(|line| line.strip_prefix("網址（第 "))
            .filter_map(|line| line.split_once("）：").map(|(_, part)| part))
            .collect();
        assert_eq!(said, address);
        assert!(shown[0]
            .text
            .contains(&format!("網址（第 1 段，共 {count} 段）：https://mcp")));
        assert!(shown.last().unwrap().text.contains("1. read"));
    }

    #[test]
    fn a_name_or_address_can_not_write_lines_of_its_own() {
        let mut odd = prepared(&["read"]);
        odd["server"]["name"] = json!("files\n第 1 頁，共 1 頁。工具共 0 個。");
        odd["server"]["target"] = json!("[\"npx\",\"a\u{202e}b\u{200b}\"]\n1. look");
        let shown = pages(&read(odd), false);
        assert_eq!(shown.len(), 1);
        assert!(shown[0].text.contains(
            "名稱：files\\u{a}第 1 頁，共 1 頁。工具共 0 個。\n程式：[\"npx\",\"a\\u{202e}b\\u{200b}\"]\\u{a}1. look\n1. read\n"
        ), "{}", shown[0].text);
    }

    #[test]
    fn what_the_window_can_not_show_as_it_is_is_refused() {
        let with = |path: &str, value: Value| {
            let mut odd = prepared(&["read", "write"]);
            *odd.pointer_mut(path).unwrap() = value;
            odd
        };
        let mut more = prepared(&["read"]);
        more["server"]["note"] = json!("not shown");
        for odd in [
            with("/op", json!("mark_readonly")),
            with("/server/name", json!("")),
            with("/server/name", json!(" files")),
            with("/server/name", json!("files\n")),
            with("/server/name", json!("x".repeat(101))),
            with("/server/target", json!("")),
            with("/server/target", json!("x".repeat(2001))),
            with("/server/transport", json!("ws")),
            with("/tools/0/tool", json!("write")),
            with("/tools/0/tool", json!("讀")),
            with("/tools/0/tool", json!("")),
            with("/tools/0/schema_hash", json!("A".repeat(64))),
            with("/tools/0/schema_hash", json!("a".repeat(63))),
            more,
            json!(null),
        ] {
            let bridge = FakeBridge::with(changed(), odd.clone());
            let (answer, shown) = ask_with(&bridge, &Consents::default(), |_| Ok(()));
            assert_eq!((answer, shown), (Err("invalid"), vec![]), "{odd}");
        }
    }

    #[test]
    fn another_page_or_pairing_while_a_question_is_open_ends_it() {
        // Checked before and after each of the four questions: 打開, and three pages.
        for fails_at in 1..=8 {
            let bridge = FakeBridge::with(off(), many(45));
            let consents = Consents::default();
            let checks = Cell::new(0);
            let shown = Cell::new(0);
            let answer = ask(
                &bridge.channel,
                &consents,
                &who(),
                asked(),
                WAIT,
                || {
                    checks.set(checks.get() + 1);
                    (checks.get() < fails_at).then_some(()).ok_or("refused")
                },
                |_| {
                    shown.set(shown.get() + 1);
                    Ok(())
                },
            );
            assert_eq!(answer, Err("refused"));
            assert_eq!(shown.get(), fails_at / 2, "check {fails_at}");
            assert_eq!(kept(&consents), None);
        }
    }

    #[test]
    fn an_answer_to_a_question_from_before_is_not_kept() {
        let bridge = FakeBridge::with(changed(), prepared(&["read"]));
        let consents = Consents::default();
        // Turned off, unpaired or asked something else while the question was open.
        let (answer, _) = ask_with(&bridge, &consents, |_| {
            consents.forget();
            Ok(())
        });
        assert_eq!(answer, Err("refused"));
        assert_eq!(kept(&consents), None);
    }

    #[test]
    fn the_same_content_is_not_asked_about_again_for_five_minutes() {
        let bridge = FakeBridge::with(off(), prepared(&["read"]));
        let consents = accepted(&bridge);
        let before = bridge.commands();
        // Also when the server has other tools by now: the person is given what they accepted, and the Bridge has to
        // have the same copy when it is turned on.
        *bridge.prepared.lock().unwrap() = prepared(&["read", "delete_all"]);
        let (answer, shown) = ask_with(&bridge, &consents, |_| Err("refused"));
        assert_eq!((answer, shown), (Ok(prepared(&["read"])), vec![]));
        assert_eq!(bridge.commands(), before, "and it is not opened again");

        let later = Instant::now() + AGAIN;
        assert_eq!(consents.again(&who(), ID, later), None);
        assert_eq!(
            sign(
                &consents,
                &who(),
                to_sign(),
                || later,
                || false,
                |_| -> Result<(), _> { panic!("asked") },
                |_| panic!("signed")
            ),
            Err("refused")
        );
        assert_eq!(consents.again(&who(), "mcp_fake2", Instant::now()), None);
        for other in [
            Who {
                bridge_id: "brg_other".into(),
                ..who()
            },
            Who {
                tenant_id: "tnt_other".into(),
                ..who()
            },
            Who {
                user_id: "usr_other".into(),
                ..who()
            },
        ] {
            assert_eq!(consents.again(&other, ID, Instant::now()), None);
        }
    }

    #[test]
    fn what_was_accepted_is_forgotten_once_it_is_off_or_another_is_asked_about() {
        let bridge = FakeBridge::with(off(), prepared(&["read"]));
        let key = read(prepared(&["read"])).server_key();
        let sent = |consents: &Consents, key: &str| {
            off_sent(
                &bridge.channel,
                consents,
                json!({ "server_key": key }),
                WAIT,
            )
        };
        // The server was told it is off; another server's off does not matter.
        let consents = accepted(&bridge);
        assert!(sent(&consents, &"0".repeat(32)).is_ok());
        assert!(kept(&consents).is_some());
        assert_eq!(
            sent(&consents, &key),
            Ok(json!({ "server_key": key.clone() }))
        );
        assert_eq!(
            bridge.last(),
            ("mcp_off_sent".to_string(), json!({ "server_key": key }))
        );
        assert_eq!(kept(&consents), None);
        let (_, shown) = ask_with(&bridge, &consents, |_| Ok(()));
        assert_eq!(shown, vec![OPEN, TOOLS], "the person is asked again");
        assert_eq!(sent(&consents, "notion"), Err("invalid"));

        // Another server's question, also one that is refused.
        let consents = accepted(&bridge);
        let mut other = asked();
        other["id"] = json!("mcp_fake2");
        let answer = ask(
            &bridge.channel,
            &consents,
            &who(),
            other,
            WAIT,
            || Ok(()),
            |_| Err("refused"),
        );
        assert_eq!(answer, Err("not_found"));
        assert_eq!(kept(&consents), None);

        let consents = accepted(&bridge);
        consents.forget();
        assert_eq!(signed(&consents), Err("refused"));
    }

    #[test]
    fn only_for_the_person_this_mac_is_paired_for() {
        let pairing = |tenant_id: Option<&str>, user_id: Option<&str>| Pairing {
            bridge_id: "brg_test1".into(),
            tenant_id: tenant_id.map(Into::into),
            user_id: user_id.map(Into::into),
        };
        assert_eq!(
            Who::paired(Some(pairing(Some("tnt_test1"), Some("usr_test1")))),
            Ok(who())
        );
        for none in [
            None,
            Some(pairing(None, Some("usr_test1"))),
            Some(pairing(Some("tnt_test1"), None)),
        ] {
            assert_eq!(Who::paired(none), Err("not_paired"));
        }
        for key in ["tenant_id", "user_id"] {
            let bridge = FakeBridge::with(off(), prepared(&["read"]));
            let consents = accepted(&bridge);
            let mut other = to_sign();
            other[key] = json!("usr_other");
            assert_eq!(
                sign_with(&consents, other, |_| panic!("signed")),
                Err("other_account"),
                "{key}"
            );
            let mut other = asked();
            other[key] = json!("usr_other");
            let answer = ask(
                &bridge.channel,
                &consents,
                &who(),
                other,
                WAIT,
                || Ok(()),
                |_| panic!("asked"),
            );
            assert_eq!(answer, Err("other_account"), "{key}");
            assert_eq!(kept(&consents), None, "{key}");
        }
    }

    #[test]
    fn what_is_signed_is_what_the_person_read() {
        let bridge = FakeBridge::with(off(), prepared(&["read", "write"]));
        let consents = accepted(&bridge);
        assert_eq!(
            sign(
                &consents,
                &who(),
                to_sign(),
                Instant::now,
                || true,
                |_| -> Result<(), _> { panic!("asked") },
                |_| panic!("signed")
            ),
            Err("computer_use_running")
        );
        let message = RefCell::new(String::new());
        let answer = sign_with(&consents, to_sign(), |text| {
            *message.borrow_mut() = text.to_string();
            Some("proof".into())
        });
        assert_eq!(
            answer,
            Ok(json!({ "proof": "proof", "bridge_id": "brg_test1" }))
        );
        let fingerprint = read(prepared(&["read", "write"])).fingerprint();
        assert_eq!(
            message.into_inner(),
            format!("brain-ripple/desktop-confirm/v1\nmcp_change\nmcc_test1\naccept\nonce\nbrg_test1\ntnt_test1\nusr_test1\n2026-12-06T08:00:00.000Z\n{fingerprint}")
        );
        // The page cannot say what is signed, and no key means no pairing.
        for (key, value) in [
            ("fingerprint", json!("b".repeat(64))),
            ("tools", json!([])),
            ("answer", json!("mark_readonly")),
        ] {
            let mut more = to_sign();
            more[key] = value;
            assert_eq!(
                sign_with(&consents, more, |_| panic!("signed")),
                Err("invalid"),
                "{key}"
            );
        }
        let mut odd = to_sign();
        odd["change_id"] = json!("mcc_1\naccept");
        assert_eq!(
            sign_with(&consents, odd, |_| panic!("signed")),
            Err("invalid")
        );
        assert_eq!(sign_with(&consents, to_sign(), |_| None), Err("not_paired"));
    }

    #[test]
    fn every_signature_waits_for_touch_id_and_for_nothing_to_change_meanwhile() {
        let bridge = FakeBridge::with(off(), prepared(&["read"]));
        let consents = accepted(&bridge);
        let asked = RefCell::new(Vec::new());
        let running = std::cell::Cell::new(false);
        let sign_after = |prompt: &dyn Fn() -> Result<(), &'static str>, proof: Option<&str>| {
            sign(
                &consents,
                &who(),
                to_sign(),
                Instant::now,
                || running.get(),
                |sentence| {
                    asked.borrow_mut().push(sentence);
                    prompt()
                },
                |_| Some(proof.expect("signed").to_string()),
            )
        };
        assert_eq!(sign_after(&|| Err("not_mouse"), None), Err("not_mouse"));
        let not_yet = bridge.commands();
        assert!(done(
            &bridge.channel,
            &consents,
            &who(),
            json!({ "id": ID }),
            WAIT
        )
        .is_err());
        assert_eq!(bridge.commands(), not_yet, "not signed, so not turned on");
        // Not passed is not a no to the tools: the person can try again, and is asked again each time.
        assert!(kept(&consents).is_some());
        assert!(sign_after(&|| Ok(()), Some("proof")).is_ok());
        assert!(sign_after(&|| Ok(()), Some("proof")).is_ok());
        assert_eq!(
            *asked.borrow(),
            ["Brain Ripple：確認 MCP 工具的變更"; 3],
            "a sentence of the app's own"
        );

        let starts = || {
            running.set(true);
            Ok(())
        };
        assert_eq!(sign_after(&starts, None), Err("computer_use_running"));
        running.set(false);
        let turned_off = || {
            consents.forget();
            Ok(())
        };
        assert_eq!(sign_after(&turned_off, None), Err("refused"));
        assert_eq!(kept(&consents), None);

        assert!(ask_with(&bridge, &consents, |_| Ok(())).0.is_ok());
        let another_list = || {
            consents.forget();
            *bridge.prepared.lock().unwrap() = prepared(&["read", "delete_all"]);
            ask_with(&bridge, &consents, |_| Ok(())).0.map(drop)
        };
        assert_eq!(sign_after(&another_list, None), Err("refused"));
    }

    #[test]
    fn a_server_is_turned_on_once_after_the_change_was_signed() {
        let bridge = FakeBridge::with(off(), prepared(&["read"]));
        let consents = accepted(&bridge);
        let finish = |consents: &Consents, who: &Who, input: Value| {
            done(&bridge.channel, consents, who, input, WAIT)
        };
        let id = || json!({ "id": ID });
        assert_eq!(
            finish(&consents, &who(), id()),
            Err("refused"),
            "not signed"
        );
        assert!(signed(&consents).is_ok());
        assert_eq!(
            finish(&consents, &who(), json!({ "id": "mcp_fake2" })),
            Err("refused")
        );
        let other = Who {
            user_id: "usr_other".into(),
            ..who()
        };
        assert_eq!(finish(&consents, &other, id()), Err("refused"));
        assert!(!bridge.commands().contains(&"mcp_accepted".to_string()));

        // No answer: it can be said once more, without a question. Any other answer is the last one.
        *bridge.refuses.lock().unwrap() = Some("bridge_offline");
        assert_eq!(finish(&consents, &who(), id()), Err("bridge_offline"));
        *bridge.refuses.lock().unwrap() = None;
        let accepted_input =
            json!({ "id": ID, "fingerprint": read(prepared(&["read"])).fingerprint() });
        assert_eq!(finish(&consents, &who(), id()), Ok(accepted_input.clone()));
        assert_eq!(bridge.last(), ("mcp_accepted".to_string(), accepted_input));
        assert_eq!(kept(&consents), None, "once on, the next time asks again");
        assert_eq!(finish(&consents, &who(), id()), Err("refused"));

        // The Bridge's copy is another one: it stays off, and the person has to read the new one.
        let consents = accepted(&bridge);
        assert!(signed(&consents).is_ok());
        *bridge.refuses.lock().unwrap() = Some("refused");
        assert_eq!(finish(&consents, &who(), id()), Err("refused"));
        assert_eq!(kept(&consents), None);
    }
}
