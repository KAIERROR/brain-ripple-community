//! The app's keys in the vault helper's access group. The helper (apps/desktop/vault-helper, started with `--keys`)
//! answers only this app when it is signed, so the `security` command and the Bridge's Node read none of them.
//!
//! - One request per start of the helper: a line in, a line out, then the pipe closes. The value is only ever on
//!   those two pipes, never on a command line or in a log.
//! - The pairing token moves here from the login keychain once (`move_token`): read the old one, store it here, read
//!   it back, delete the old one, see it gone, then mark the move done here. After the mark the old place is never
//!   read again, since any program of the same user can write there.
//! - Until that mark the old place counts too: no token here is not "not paired" (`HelperTokens`), and a token or an
//!   MCP key is deleted only when it is gone from both places (`AndOldKeys`).
//! - Only a debug build may keep using the old place when there is no signed helper (`dev_store`); a release build
//!   has no such code at all, and `verify-bundle` looks for its words in the release program.

use crate::bridge_lines::same_secret;
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use serde_json::{json, Value};

use crate::bridge::{TokenStore, Unreadable};

/// The account of the one pairing token, and of the mark that the move is done.
const ACCOUNT: &str = "default";
/// The helper's answer is one short line; a longer one is not an answer.
const LONGEST_ANSWER: u64 = 6144;
/// How many starts may fail to move the token before the app stops trying and asks the person.
pub const MOST_MOVE_TRIES: u32 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    BridgeToken,
    ClaudeApiKey,
    UserMcp,
    /// The mark that the old keys have moved; kept with them, where no other program can write.
    Moved,
}

impl Kind {
    pub(crate) fn word(self) -> &'static str {
        match self {
            Self::BridgeToken => "bridge-token",
            Self::ClaudeApiKey => "claude-api-key",
            Self::UserMcp => "user-mcp",
            Self::Moved => "moved",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    Value(Vec<u8>),
    Ok,
    None,
    Failed,
    /// The helper was not started by this app signed for its group: a build that is not signed.
    Unsigned,
    /// The answers to `Same`: what is kept is that value, or another one.
    Same,
    Differ,
}

pub enum Request<'a> {
    Read,
    Store(&'a [u8]),
    Delete,
    /// Every MCP key of every profile (unpairing). The helper refuses it for any other kind.
    DeleteAll,
    /// Whether the kept value is this one, without reading it out. The only way to check the Claude API key: the helper
    /// never reads that one out (KeysStore.swift).
    Same(&'a [u8]),
}

/// The helper, or a stand-in in tests.
pub trait Keys: Send + Sync {
    fn ask(&self, request: Request<'_>, kind: Kind, account: &str) -> Answer;
}

/// The signed helper inside this app: Contents/Helpers/Brain Ripple Vault.app.
pub struct Helper {
    program: PathBuf,
    timeout: Duration,
}

impl Helper {
    pub fn new(program: PathBuf) -> Self {
        Self {
            program,
            timeout: Duration::from_secs(10),
        }
    }

    /// Next to this app's own program (Contents/MacOS/…).
    pub fn bundled() -> Option<Self> {
        let exe = std::env::current_exe().ok()?;
        let program = exe
            .parent()?
            .parent()?
            .join("Helpers/Brain Ripple Vault.app/Contents/MacOS/brain-ripple-vault");
        program.is_file().then(|| Self::new(program))
    }
}

/// The request line: names, and the value as base64 only when storing.
fn request_line(request: &Request<'_>, kind: Kind, account: &str) -> String {
    let (op, value) = match request {
        Request::Read => ("read", None),
        Request::Store(value) => ("store", Some(base64(value))),
        Request::Delete => ("delete", None),
        Request::DeleteAll => ("delete-all", None),
        Request::Same(value) => ("same", Some(base64(value))),
    };
    let mut object = json!({ "op": op, "kind": kind.word(), "account": account });
    if let Some(value) = value {
        object["value"] = Value::String(value);
    }
    object.to_string() + "\n"
}

/// The answer line. Anything that is not exactly one of the helper's answers is `Failed`.
fn parse_answer(line: &str, storing: bool) -> Answer {
    let Ok(Value::Object(object)) = serde_json::from_str::<Value>(line.trim_end_matches('\n'))
    else {
        return Answer::Failed;
    };
    let word = object.get("keys").and_then(Value::as_str);
    match (
        word,
        object.get("value").and_then(Value::as_str),
        object.len(),
    ) {
        (Some("ok"), Some(value), 2) if !storing => {
            base64_decode(value).map_or(Answer::Failed, Answer::Value)
        }
        (Some("ok"), None, 1) => Answer::Ok,
        (Some("none"), None, 1) => Answer::None,
        (Some("unsigned"), None, 1) => Answer::Unsigned,
        (Some("same"), None, 1) => Answer::Same,
        (Some("differ"), None, 1) => Answer::Differ,
        _ => Answer::Failed,
    }
}

impl Keys for Helper {
    fn ask(&self, request: Request<'_>, kind: Kind, account: &str) -> Answer {
        // Neither a store nor a comparison is answered with a value.
        let storing = matches!(request, Request::Store(_) | Request::Same(_));
        let line = request_line(&request, kind, account);
        let Ok(mut child) = Command::new(&self.program)
            .arg("--keys")
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        else {
            return Answer::Failed;
        };
        let written = child
            .stdin
            .take()
            .is_some_and(|mut stdin| stdin.write_all(line.as_bytes()).is_ok());
        // stdin is dropped here: the helper answers, sees the end and exits.
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Answer::Failed;
        };
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut answer = String::new();
            let read = BufReader::new(stdout.take(LONGEST_ANSWER)).read_line(&mut answer);
            let _ = sender.send(read.map(|_| answer));
        });
        let answer = receiver.recv_timeout(self.timeout);
        if answer.is_err() {
            let _ = child.kill();
        }
        let _ = child.wait();
        match answer {
            Ok(Ok(line)) if written => parse_answer(&line, storing),
            _ => Answer::Failed,
        }
    }
}

/// The pairing token, kept by the helper. Until it is marked moved, the old place is looked at too.
pub struct HelperTokens<K: Keys, O: OldPlace> {
    keys: K,
    old: O,
    /// One at a time: a move that has read the old token must not store it after a delete.
    one_at_a_time: std::sync::Mutex<()>,
}

impl<K: Keys, O: OldPlace> HelperTokens<K, O> {
    pub fn new(keys: K, old: O) -> Self {
        Self {
            keys,
            old,
            one_at_a_time: std::sync::Mutex::new(()),
        }
    }

    fn alone(&self) -> std::sync::MutexGuard<'_, ()> {
        self.one_at_a_time
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn held(&self) -> Result<Option<String>, Unreadable> {
        match self.keys.ask(Request::Read, Kind::BridgeToken, ACCOUNT) {
            Answer::Value(bytes) => String::from_utf8(bytes).map(Some).map_err(|_| Unreadable),
            Answer::None => Ok(None),
            _ => Err(Unreadable),
        }
    }
}

impl<K: Keys, O: OldPlace + Send + Sync> TokenStore for HelperTokens<K, O> {
    /// No token only when none is here and the old place holds none either. A token still there is moved now, so
    /// unlocking the keychain is enough; one that cannot be moved is `Unreadable`, never "not paired".
    fn load(&self) -> Result<Option<String>, Unreadable> {
        let _alone = self.alone();
        if let Some(token) = self.held()? {
            return Ok(Some(token));
        }
        let moved = move_token(&self.keys, &self.old);
        match self.held()? {
            None if moved != Move::Done => Err(Unreadable),
            now => Ok(now),
        }
    }

    fn store(&self, token: &str) -> bool {
        let _alone = self.alone();
        self.keys
            .ask(Request::Store(token.as_bytes()), Kind::BridgeToken, ACCOUNT)
            == Answer::Ok
    }

    /// The old one first: while it may still be there nothing here is deleted, so the token still reads back and the
    /// caller says that it was not deleted (bridge.rs `delete_token`).
    fn remove(&self) {
        let _alone = self.alone();
        if !is_moved(&self.keys, Kind::BridgeToken) {
            self.old.delete();
            if self.old.read() != Ok(None) {
                return;
            }
            let _ = mark_moved(&self.keys);
        }
        let _ = self.keys.ask(Request::Delete, Kind::BridgeToken, ACCOUNT);
    }
}

/// Where the token was before: the login keychain, through `/usr/bin/security`. Only read and delete: nothing in a
/// release build writes there.
pub trait OldPlace {
    fn read(&self) -> Result<Option<String>, Unreadable>;
    fn delete(&self);
}

impl OldPlace for crate::bridge::Keychain {
    fn read(&self) -> Result<Option<String>, Unreadable> {
        self.find()
    }

    fn delete(&self) {
        self.delete_item();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Move {
    /// Moved now, or earlier (the mark is there).
    Done,
    /// Nothing moved; try again at the next start.
    Later,
    /// Both places hold a token and they differ: neither is deleted, and the person pairs again.
    Differ,
}

/// One try to move the token. Safe to run again after any stop: every step looks first.
pub fn move_token(keys: &dyn Keys, old: &dyn OldPlace) -> Move {
    match keys.ask(Request::Read, Kind::Moved, Kind::BridgeToken.word()) {
        Answer::Value(_) => return Move::Done,
        Answer::None => {}
        _ => return Move::Later,
    }
    let old_token = match old.read() {
        Ok(Some(token)) => token,
        Ok(None) => return mark_moved(keys),
        Err(Unreadable) => return Move::Later,
    };
    match keys.ask(Request::Read, Kind::BridgeToken, ACCOUNT) {
        Answer::Value(new) if new == old_token.as_bytes() => {}
        Answer::Value(_) => return Move::Differ,
        Answer::None => {
            if keys.ask(
                Request::Store(old_token.as_bytes()),
                Kind::BridgeToken,
                ACCOUNT,
            ) != Answer::Ok
            {
                return Move::Later;
            }
        }
        _ => return Move::Later,
    }
    // Read back before the old one goes: a move that did not land keeps the old one.
    if keys.ask(Request::Read, Kind::BridgeToken, ACCOUNT) != Answer::Value(old_token.into_bytes())
    {
        return Move::Later;
    }
    old.delete();
    if old.read() != Ok(None) {
        return Move::Later;
    }
    mark_moved(keys)
}

fn mark_moved(keys: &dyn Keys) -> Move {
    mark(keys, Kind::BridgeToken)
}

/// Whether the mark of this kind is there. False also when the helper does not say.
fn is_moved(keys: &dyn Keys, kind: Kind) -> bool {
    matches!(
        keys.ask(Request::Read, Kind::Moved, kind.word()),
        Answer::Value(_)
    )
}

/// The mark is one item per kind, named after it.
fn mark(keys: &dyn Keys, kind: Kind) -> Move {
    match keys.ask(Request::Store(b"1"), Kind::Moved, kind.word()) {
        Answer::Ok => Move::Done,
        _ => Move::Later,
    }
}

/// The old items of one service in the login keychain, every account of it.
pub trait OldItems {
    /// Every item the service holds, by account; None for an item whose account is not plain text. Empty only when
    /// the service holds nothing.
    fn accounts(&self) -> Result<Vec<Option<String>>, Unreadable>;
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, Unreadable>;
    fn delete(&self, account: &str);
}

/// Where the Bridge kept the Claude API key and the MCP keys (apps/bridge api-key.ts, user-mcp-keys.ts).
pub const OLD_API_KEY_SERVICE: &str = "brain-ripple.claude-api-key";
pub const OLD_USER_MCP_SERVICE: &str = "brain-ripple.user-mcp";
/// More accounts than one person's profiles and MCP settings could make: past it, something else wrote there.
const MOST_OLD_ACCOUNTS: usize = 500;

/// The same shape the helper takes (KeysStore.isAccount): letters, digits, 「.」「_」「-」, 1 to 129 bytes.
fn is_account(account: &str) -> bool {
    (1..=129).contains(&account.len())
        && account
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Moves every old item of one kind, one account at a time, in the same steps as the token. Safe to run again. An
/// account that cannot move (`Differ`, unreadable, not plain) stays where it is and the others still move; the kind is
/// marked moved only when its old service is found empty afterwards. `Differ`: one account holds another value here
/// already; both are kept.
pub fn move_kind(keys: &dyn Keys, old: &dyn OldItems, kind: Kind) -> Move {
    match keys.ask(Request::Read, Kind::Moved, kind.word()) {
        Answer::Value(_) => return Move::Done,
        Answer::None => {}
        _ => return Move::Later,
    }
    let Ok(listed) = old.accounts() else {
        return Move::Later;
    };
    let (mut differ, mut left) = (false, listed.len() > MOST_OLD_ACCOUNTS);
    for account in listed.iter().take(MOST_OLD_ACCOUNTS) {
        match account.as_deref().filter(|account| is_account(account)) {
            Some(account) => match move_account(keys, old, kind, account) {
                Move::Done => {}
                Move::Differ => differ = true,
                _ => left = true,
            },
            None => left = true,
        }
    }
    if differ {
        return Move::Differ;
    }
    if left {
        return Move::Later;
    }
    match old.accounts() {
        Ok(rest) if rest.is_empty() => mark(keys, kind),
        _ => Move::Later,
    }
}

/// One account of an old kind: Done once it reads back here and its old item is gone.
fn move_account(keys: &dyn Keys, old: &dyn OldItems, kind: Kind, account: &str) -> Move {
    let Ok(Some(value)) = old.read(account) else {
        return Move::Later;
    };
    // Compared, never read out: the helper does not read the Claude API key out to anyone.
    match keys.ask(Request::Same(&value), kind, account) {
        Answer::Same => {}
        Answer::Differ => return Move::Differ,
        Answer::None => {
            if keys.ask(Request::Store(&value), kind, account) != Answer::Ok {
                return Move::Later;
            }
        }
        _ => return Move::Later,
    }
    // Compared again before the old one goes: a move that did not land keeps the old one.
    if keys.ask(Request::Same(&value), kind, account) != Answer::Same {
        return Move::Later;
    }
    old.delete(account);
    if old.read(account) != Ok(None) {
        return Move::Later;
    }
    Move::Done
}

/// One service of the login keychain through `/usr/bin/security`. Reading an item `security` made asks nothing.
pub struct OldService {
    program: PathBuf,
    service: &'static str,
}

impl OldService {
    pub fn new(service: &'static str) -> Self {
        Self::at(PathBuf::from("/usr/bin/security"), service)
    }

    /// `new` with `program` in place of `security`.
    #[doc(hidden)]
    pub fn at(program: PathBuf, service: &'static str) -> Self {
        Self { program, service }
    }

    fn run(&self, args: &[&str]) -> Result<(Option<i32>, Vec<u8>), Unreadable> {
        let output = Command::new(&self.program)
            .args(args)
            .env_clear()
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(|_| Unreadable)?;
        Ok((output.status.code(), output.stdout))
    }

    fn run_capped(&self, args: &[&str], cap: usize) -> Result<(Option<i32>, Vec<u8>), Unreadable> {
        run_capped(&self.program, args, cap)
    }
}

/// Runs `program` and keeps at most `cap` + 1 bytes of what it prints; past `cap` the program is stopped there.
#[doc(hidden)]
pub fn run_capped(
    program: &Path,
    args: &[&str],
    cap: usize,
) -> Result<(Option<i32>, Vec<u8>), Unreadable> {
    let mut child = Command::new(program)
        .args(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| Unreadable)?;
    let mut out = Vec::new();
    let read = child.stdout.take().ok_or(Unreadable).and_then(|stdout| {
        stdout
            .take(cap as u64 + 1)
            .read_to_end(&mut out)
            .map_err(|_| Unreadable)
    });
    if read.is_err() || out.len() > cap {
        let _ = child.kill();
    }
    let status = child.wait().map_err(|_| Unreadable)?;
    read?;
    Ok((status.code(), out))
}

/// errSecItemNotFound, as `security` exits with it.
const NOT_FOUND: i32 = 44;

/// The account in `security find-generic-password`'s description of an item: the line `"acct"<blob>="…"`. An
/// account written as hex (not plain text) is not one this app made: None.
fn account_in(description: &str) -> Option<String> {
    description.lines().find_map(|line| {
        let rest = line.trim().strip_prefix("\"acct\"<blob>=\"")?;
        let account = rest.strip_suffix('"')?;
        is_account(account).then(|| account.to_string())
    })
}

/// The longest `security dump-keychain` list the app reads. Past it the old keys wait for a later start.
pub const DUMP_MAX: usize = 16 * 1024 * 1024;

/// The accounts of `service` in `security dump-keychain`'s list, which names every item of the login keychain. Only
/// that service's items are kept; nothing else of the list is kept, printed or put in an error. A list longer than
/// `DUMP_MAX` is not read: Unreadable, and one line without any item's name says so.
pub fn listed_accounts(dump: &[u8], service: &str) -> Result<Vec<Option<String>>, Unreadable> {
    if dump.len() > DUMP_MAX {
        eprintln!("brain-ripple: the login keychain list is longer than 16 MB: the old keys move at a later start");
        return Err(Unreadable);
    }
    Ok(service_accounts(
        &format!("\n{}", String::from_utf8_lossy(dump)),
        service,
    ))
}

/// The items of `service` in `security dump-keychain`'s list (names only, no secret is read): one entry for each
/// generic password of that service, its account or None when the account is not plain text.
fn service_accounts(dump: &str, service: &str) -> Vec<Option<String>> {
    let named = format!("\"svce\"<blob>=\"{service}\"");
    dump.split("\nkeychain: ")
        .filter(|item| {
            item.lines().any(|line| line.trim() == "class: \"genp\"")
                && item.lines().any(|line| line.trim() == named)
        })
        .map(account_in)
        .collect()
}

impl OldItems for OldService {
    fn accounts(&self) -> Result<Vec<Option<String>>, Unreadable> {
        // Empty only on errSecItemNotFound: nothing else proves the service holds nothing.
        match self.run(&["find-generic-password", "-s", self.service])? {
            (Some(NOT_FOUND), _) => return Ok(Vec::new()),
            (Some(0), _) => {}
            _ => return Err(Unreadable),
        }
        // find-generic-password names only the first item: the list names every one.
        // Names only (no -d): each value is read with find-generic-password, one account at a time.
        let (code, out) = self.run_capped(&["dump-keychain"], DUMP_MAX)?;
        let listed = listed_accounts(&out, self.service)?;
        drop(out);
        if code != Some(0) || listed.is_empty() {
            return Err(Unreadable);
        }
        Ok(listed)
    }

    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, Unreadable> {
        match self.run(&[
            "find-generic-password",
            "-s",
            self.service,
            "-a",
            account,
            "-w",
        ])? {
            (Some(NOT_FOUND), _) => Ok(None),
            (Some(0), mut out) => {
                if out.last() == Some(&b'\n') {
                    out.pop();
                }
                if out.is_empty() {
                    Err(Unreadable)
                } else {
                    Ok(Some(out))
                }
            }
            _ => Err(Unreadable),
        }
    }

    fn delete(&self, account: &str) {
        let _ = self.run(&["delete-generic-password", "-s", self.service, "-a", account]);
    }
}

/// A debug build with no signed helper keeps the token where it was, and says so once. A release build has no
/// such way: this function and the old store do not exist in it.
#[cfg(debug_assertions)]
pub fn dev_store(helper: Option<Helper>) -> std::sync::Arc<dyn TokenStore> {
    if let Some(helper) = helper {
        if helper.ask(Request::Read, Kind::Moved, ACCOUNT) != Answer::Unsigned {
            let old = crate::bridge::Keychain::default();
            return std::sync::Arc::new(HelperTokens::new(helper, old));
        }
    }
    eprintln!("brain-ripple: development build without a signed helper: the pairing token stays in the login keychain");
    std::sync::Arc::new(crate::bridge::Keychain::default())
}

/// The token store the app uses. Release: the signed helper, or nothing (unreadable, so the app says the keychain
/// cannot be read and pairs nothing) when the helper is missing.
pub fn token_store() -> std::sync::Arc<dyn TokenStore> {
    #[cfg(debug_assertions)]
    {
        dev_store(Helper::bundled())
    }
    #[cfg(not(debug_assertions))]
    {
        match Helper::bundled() {
            Some(helper) => std::sync::Arc::new(HelperTokens::new(
                helper,
                crate::bridge::Keychain::default(),
            )),
            None => std::sync::Arc::new(NoHelper),
        }
    }
}

/// A release build whose helper is not there.
#[cfg_attr(debug_assertions, allow(dead_code))]
struct NoHelper;

impl TokenStore for NoHelper {
    fn load(&self) -> Result<Option<String>, Unreadable> {
        Err(Unreadable)
    }
    fn store(&self, _: &str) -> bool {
        false
    }
    fn remove(&self) {}
}

/// Opens once the keys have moved at start. The move runs off the main thread, since the keychain may show a prompt.
#[derive(Default)]
pub struct MoveDone {
    done: std::sync::Mutex<bool>,
    signal: std::sync::Condvar,
}

impl MoveDone {
    pub fn open(&self) {
        *self
            .done
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
        self.signal.notify_all();
    }

    pub fn wait(&self) {
        let mut done = self
            .done
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while !*done {
            done = self
                .signal
                .wait(done)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

/// Opens `MoveDone` when the move ends, also when it panics.
pub struct OpensWhenDropped(pub std::sync::Arc<MoveDone>);

impl Drop for OpensWhenDropped {
    fn drop(&mut self) {
        self.0.open();
    }
}

/// The pairing token, read and written only after the keys have moved. The Bridge starts only after a token read.
pub struct AfterMove {
    pub tokens: std::sync::Arc<dyn TokenStore>,
    pub moved: std::sync::Arc<MoveDone>,
}

impl TokenStore for AfterMove {
    fn load(&self) -> Result<Option<String>, Unreadable> {
        self.moved.wait();
        self.tokens.load()
    }
    fn store(&self, token: &str) -> bool {
        self.moved.wait();
        self.tokens.store(token)
    }
    fn remove(&self) {
        self.moved.wait();
        self.tokens.remove()
    }
}

/// The old places of the three kinds.
pub struct OldPlaces<'a> {
    pub token: &'a dyn OldPlace,
    pub api_key: &'a dyn OldItems,
    pub user_mcp: &'a dyn OldItems,
}

/// At each start until it is done: one try to move every old key, counted in `tries` (a plain number, no secret).
/// After `MOST_MOVE_TRIES` failed starts it stops trying and leaves the old keys where they are for the person to deal
/// with; reading the token still tries to move that one (`HelperTokens`). Each kind is tried even when another one
/// fails, and each keeps its own mark.
fn tries_done(tries: &Path) -> u32 {
    std::fs::read_to_string(tries)
        .ok()
        .and_then(|text| text.trim().parse::<u32>().ok())
        .unwrap_or(0)
}

/// Whether the settings page says that keys did not move: one differs here, or the app stopped after the last try.
pub fn keys_not_moved(moved: Move, tries: &Path) -> bool {
    moved == Move::Differ || tries_done(tries) >= MOST_MOVE_TRIES
}

pub fn move_at_start(keys: &dyn Keys, old: &OldPlaces<'_>, tries: &Path) -> Move {
    let done = tries_done(tries);
    if done >= MOST_MOVE_TRIES {
        // Read or deleted since, each kind may have its mark by now: then nothing is left to tell the person.
        let kinds = [Kind::BridgeToken, Kind::ClaudeApiKey, Kind::UserMcp];
        if !kinds.iter().all(|kind| is_moved(keys, *kind)) {
            return Move::Later;
        }
        let _ = std::fs::remove_file(tries);
        return Move::Done;
    }
    let moves = [
        ("pairing token", move_token(keys, old.token)),
        (
            "Claude API key",
            move_kind(keys, old.api_key, Kind::ClaudeApiKey),
        ),
        ("MCP keys", move_kind(keys, old.user_mcp, Kind::UserMcp)),
    ];
    let moved = if moves.iter().all(|(_, one)| *one == Move::Done) {
        Move::Done
    } else if moves.iter().any(|(_, one)| *one == Move::Differ) {
        Move::Differ
    } else {
        Move::Later
    };
    match moved {
        Move::Done => {
            let _ = std::fs::remove_file(tries);
        }
        Move::Later | Move::Differ => {
            let _ = std::fs::write(tries, (done + 1).to_string());
        }
    }
    // Only whether each moved: never a key, its length or its first characters.
    for (what, one) in moves {
        eprintln!("brain-ripple: {what} move: {one:?}");
    }
    moved
}

/// The Bridge asks for its people's MCP keys on its stdout; the app answers on its stdin. Only that
/// kind, only under this app's one Bridge profile, so the Bridge reaches neither the pairing token nor the API key.
///
///   Bridge → app   BRIDGE_KEYS {"id":…,"op":"read","setting":…,"server_key":…}
///                  BRIDGE_KEYS {"id":…,"op":"store","setting":…,"server_key":…,"value":…}
///                  BRIDGE_KEYS {"id":…,"op":"delete","setting":…}
///   app → Bridge   {"keys":…,"answer":"ok"[,"value":…]|"none"|"failed"}
pub const BRIDGE_KEYS_PREFIX: &str = "BRIDGE_KEYS ";
/// A keys request is a few names and at most one stored value; a longer line is not read at all.
pub const BRIDGE_KEYS_LINE_MAX: usize = 8 * 1024;

/// The Bridge the app starts runs with the default profile (bridge.rs `bridge_args` names none).
const BRIDGE_PROFILE: &str = "default";

fn is_setting(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_server_key(text: &str) -> bool {
    text.len() == 32 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// What the Bridge stores for one setting: base64 of `{"setting","server_key","env","headers"}` (user-mcp-keys.ts).
/// True when it names this setting and this server.
fn names(value: &[u8], setting: &str, server_key: &str) -> bool {
    let Some(json) = std::str::from_utf8(value).ok().and_then(base64_decode) else {
        return false;
    };
    let Ok(Value::Object(object)) = serde_json::from_slice::<Value>(&json) else {
        return false;
    };
    object.get("setting").and_then(Value::as_str) == Some(setting)
        && object.get("server_key").and_then(Value::as_str) == Some(server_key)
}

/// A keys request with a usable id and this start's line key (the key taken out), or None: then nothing is written
/// back.
fn keys_request(line: &str, line_key: &str) -> Option<(serde_json::Map<String, Value>, String)> {
    if line.len() > BRIDGE_KEYS_LINE_MAX {
        return None;
    }
    let Value::Object(mut asked) =
        serde_json::from_str::<Value>(line.strip_prefix(BRIDGE_KEYS_PREFIX)?).ok()?
    else {
        return None;
    };
    // Only the Bridge this app started knows the key it got on stdin; any other writer is not answered.
    let given = asked.remove("line_key");
    if !same_secret(
        given.as_ref().and_then(Value::as_str).unwrap_or(""),
        line_key,
    ) {
        eprintln!("[keys] refused a keys request");
        return None;
    }
    let id = asked
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| {
            (1..=128).contains(&id.len())
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })?
        .to_string();
    Some((asked, id))
}

/// "failed" for a request that comes while enough others are still with the helper.
pub fn busy_answer(line: &str, line_key: &str) -> Option<String> {
    let (_, id) = keys_request(line, line_key)?;
    Some(json!({ "keys": id, "answer": "failed" }).to_string() + "\n")
}

/// Answers one keys request that holds a place in `in_flight`. The place is free again before the answer goes out: the
/// Bridge sends its next request as soon as it reads the answer, and that one must not be refused.
pub fn answer_and_free(
    line: &str,
    keys: &dyn Keys,
    line_key: &str,
    in_flight: &AtomicUsize,
    send: impl FnOnce(&str),
) {
    let answer = bridge_answer(line, keys, line_key);
    in_flight.fetch_sub(1, Ordering::SeqCst);
    if let Some(answer) = answer {
        send(&answer);
    }
}

/// The answer to one Bridge line, or None when it is not a keys request (see [`keys_request`]). Keys go out only for
/// the setting and the server they were stored for.
pub fn bridge_answer(line: &str, keys: &dyn Keys, line_key: &str) -> Option<String> {
    let (asked, id) = keys_request(line, line_key)?;
    let text = |name: &str| asked.get(name).and_then(Value::as_str);
    let reply = |answer: &str, value: Option<String>| {
        let mut object = json!({ "keys": id, "answer": answer });
        if let Some(value) = value {
            object["value"] = Value::String(value);
        }
        Some(object.to_string() + "\n")
    };
    let setting = text("setting").filter(|setting| is_setting(setting));
    let server_key = text("server_key").filter(|key| is_server_key(key));
    let account = setting.map(|setting| format!("{BRIDGE_PROFILE}.{setting}"));
    let answer = match (
        text("op"),
        account,
        setting,
        server_key,
        text("value"),
        asked.len(),
    ) {
        (Some("read"), Some(account), Some(setting), Some(server_key), None, 4) => {
            match keys.ask(Request::Read, Kind::UserMcp, &account) {
                Answer::Value(value) if names(&value, setting, server_key) => {
                    return reply("ok", String::from_utf8(value).ok());
                }
                // Stored for another server, or by another setting: as if nothing were there.
                Answer::Value(_) | Answer::None => "none",
                _ => "failed",
            }
        }
        (Some("store"), Some(account), Some(setting), Some(server_key), Some(value), 5)
            if names(value.as_bytes(), setting, server_key) =>
        {
            match keys.ask(Request::Store(value.as_bytes()), Kind::UserMcp, &account) {
                Answer::Ok => "ok",
                _ => "failed",
            }
        }
        (Some("delete"), Some(account), Some(_), None, None, 3) => {
            match keys.ask(Request::Delete, Kind::UserMcp, &account) {
                Answer::Ok => "ok",
                _ => "failed",
            }
        }
        _ => "failed",
    };
    reply(answer, None)
}

/// The helper for the Bridge's MCP keys. Without a signed one nothing is kept: a build that is not signed cannot hold
/// MCP keys (there is no old place to fall back on for them).
pub fn bridge_keys() -> Box<dyn Keys> {
    match Helper::bundled() {
        Some(helper) => Box::new(AndOldKeys {
            keys: helper,
            old: OldService::new(OLD_USER_MCP_SERVICE),
        }),
        None => Box::new(NoKeys),
    }
}

/// The helper, and the old service of the MCP keys until they are marked moved: an MCP key is deleted only when it is
/// gone from both, or the next start would move the old one back. Every other request is the helper's alone.
pub struct AndOldKeys<K: Keys, O: OldItems> {
    pub keys: K,
    pub old: O,
}

impl<K: Keys, O: OldItems> AndOldKeys<K, O> {
    /// Deletes one old MCP key, or all of them, and sees them gone.
    fn old_gone(&self, only: Option<&str>) -> bool {
        if is_moved(&self.keys, Kind::UserMcp) {
            return true;
        }
        if let Some(account) = only {
            self.old.delete(account);
            return self.old.read(account) == Ok(None);
        }
        let Ok(listed) = self.old.accounts() else {
            return false;
        };
        for account in listed.iter().flatten().take(MOST_OLD_ACCOUNTS) {
            if is_account(account) {
                self.old.delete(account);
            }
        }
        let gone = self.old.accounts().is_ok_and(|rest| rest.is_empty());
        if gone {
            let _ = mark(&self.keys, Kind::UserMcp);
        }
        gone
    }
}

impl<K: Keys, O: OldItems + Send + Sync> Keys for AndOldKeys<K, O> {
    fn ask(&self, request: Request<'_>, kind: Kind, account: &str) -> Answer {
        let old_gone = match request {
            Request::Delete if kind == Kind::UserMcp => self.old_gone(Some(account)),
            Request::DeleteAll if kind == Kind::UserMcp => self.old_gone(None),
            _ => true,
        };
        // The helper deletes its own also when an old one is left: as little as possible stays.
        match self.keys.ask(request, kind, account) {
            Answer::Ok if !old_gone => Answer::Failed,
            answer => answer,
        }
    }
}

struct NoKeys;

impl Keys for NoKeys {
    fn ask(&self, _: Request<'_>, _: Kind, _: &str) -> Answer {
        Answer::Failed
    }
}

/// Unpairing: every MCP key. True only when none is left, also not in the old place (`AndOldKeys`).
pub fn forget_user_mcp_keys(keys: &dyn Keys) -> bool {
    keys.ask(Request::DeleteAll, Kind::UserMcp, "all") == Answer::Ok
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding, as Foundation's `Data(base64Encoded:)` reads it.
fn base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, byte)| n | u32::from(*byte) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= chunk.len() {
                char::from(BASE64[(n >> (18 - 6 * i) & 63) as usize])
            } else {
                '='
            });
        }
    }
    out
}

fn base64_decode(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(4) {
        return None;
    }
    let body = text.trim_end_matches('=');
    if text.len() - body.len() > 2 {
        return None;
    }
    let mut out = Vec::with_capacity(body.len() * 3 / 4);
    for chunk in body.as_bytes().chunks(4) {
        if chunk.len() == 1 {
            return None;
        }
        let n = chunk.iter().enumerate().try_fold(0u32, |n, (i, byte)| {
            let value = BASE64.iter().position(|c| c == byte)? as u32;
            Some(n | value << (18 - 6 * i))
        })?;
        for i in 0..chunk.len() - 1 {
            out.push((n >> (16 - 8 * i)) as u8);
        }
    }
    (base64(&out) == text).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    /// Each kind's items, by account.
    type Items = Arc<Mutex<HashMap<(&'static str, String), Vec<u8>>>>;

    /// The helper's keys in memory; `refuse` makes one kind of request fail.
    #[derive(Default, Clone)]
    struct Memory {
        items: Items,
        refuse: Arc<Mutex<Option<&'static str>>>,
        asked: Arc<Mutex<Vec<String>>>,
    }

    impl Keys for Memory {
        fn ask(&self, request: Request<'_>, kind: Kind, account: &str) -> Answer {
            let op = match request {
                Request::Read => "read",
                Request::Store(_) => "store",
                Request::Delete => "delete",
                Request::DeleteAll => "delete-all",
                Request::Same(_) => "same",
            };
            self.asked
                .lock()
                .unwrap()
                .push(format!("{op} {}", kind.word()));
            if *self.refuse.lock().unwrap() == Some(op) {
                return Answer::Failed;
            }
            let mut items = self.items.lock().unwrap();
            let key = (kind.word(), account.to_string());
            match request {
                // As the helper: the Claude API key is never read out.
                Request::Read if kind == Kind::ClaudeApiKey => Answer::Failed,
                Request::Read => items
                    .get(&key)
                    .map_or(Answer::None, |v| Answer::Value(v.clone())),
                Request::Same(value) => match items.get(&key) {
                    Some(kept) if kept == value => Answer::Same,
                    Some(_) => Answer::Differ,
                    None => Answer::None,
                },
                Request::Store(value) => {
                    items.insert(key, value.to_vec());
                    Answer::Ok
                }
                Request::Delete => {
                    items.remove(&key);
                    Answer::Ok
                }
                Request::DeleteAll => {
                    items.retain(|(word, _), _| *word != kind.word());
                    Answer::Ok
                }
            }
        }
    }

    /// One old service in memory, every account; `stuck` keeps items after a delete.
    #[derive(Default)]
    struct OldMany {
        items: Mutex<std::collections::BTreeMap<String, Vec<u8>>>,
        stuck: bool,
        locked: Mutex<bool>,
    }

    impl OldItems for OldMany {
        fn accounts(&self) -> Result<Vec<Option<String>>, Unreadable> {
            if *self.locked.lock().unwrap() {
                return Err(Unreadable);
            }
            Ok(self
                .items
                .lock()
                .unwrap()
                .keys()
                .cloned()
                .map(Some)
                .collect())
        }
        fn read(&self, account: &str) -> Result<Option<Vec<u8>>, Unreadable> {
            if *self.locked.lock().unwrap() {
                return Err(Unreadable);
            }
            Ok(self.items.lock().unwrap().get(account).cloned())
        }
        fn delete(&self, account: &str) {
            if !self.stuck {
                self.items.lock().unwrap().remove(account);
            }
        }
    }

    fn old_many(items: &[(&str, &str)]) -> OldMany {
        let many = OldMany::default();
        for (account, value) in items {
            many.items
                .lock()
                .unwrap()
                .insert(account.to_string(), value.as_bytes().to_vec());
        }
        many
    }

    fn no_old() -> OldMany {
        OldMany::default()
    }

    /// The login keychain in memory; `stuck` keeps its item after a delete, `locked` makes reading fail.
    #[derive(Default)]
    struct Old {
        token: Mutex<Option<String>>,
        stuck: bool,
        locked: Mutex<bool>,
        deleted: Mutex<u32>,
    }

    impl OldPlace for Old {
        fn read(&self) -> Result<Option<String>, Unreadable> {
            if *self.locked.lock().unwrap() {
                return Err(Unreadable);
            }
            Ok(self.token.lock().unwrap().clone())
        }
        fn delete(&self) {
            *self.deleted.lock().unwrap() += 1;
            if !self.stuck {
                *self.token.lock().unwrap() = None;
            }
        }
    }

    fn old(token: Option<&str>) -> Old {
        Old {
            token: Mutex::new(token.map(str::to_string)),
            ..Old::default()
        }
    }

    #[test]
    fn base64_is_the_standard_one_with_padding() {
        for (bytes, text) in [
            (&b""[..], ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"\xfb\xff", "+/8="),
        ] {
            assert_eq!(base64(bytes), text);
            assert_eq!(base64_decode(text).as_deref(), Some(bytes));
        }
        for bad in ["Zg", "Zg=", "Z===", "Zm9v=", "-_8=", "Zh=="] {
            assert_eq!(base64_decode(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_request_is_names_and_only_a_stored_value() {
        let read: Value =
            serde_json::from_str(&request_line(&Request::Read, Kind::ClaudeApiKey, "default"))
                .unwrap();
        assert_eq!(
            read,
            json!({"op": "read", "kind": "claude-api-key", "account": "default"})
        );
        let line = request_line(&Request::Store(b"tok"), Kind::BridgeToken, "default");
        assert!(line.ends_with('\n') && line.matches('\n').count() == 1);
        let store: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            store,
            json!({"op": "store", "kind": "bridge-token", "account": "default", "value": "dG9r"})
        );
    }

    #[test]
    fn only_the_helpers_own_answers_count() {
        assert_eq!(
            parse_answer("{\"keys\":\"ok\",\"value\":\"dG9r\"}\n", false),
            Answer::Value(b"tok".to_vec())
        );
        assert_eq!(parse_answer("{\"keys\":\"ok\"}\n", true), Answer::Ok);
        assert_eq!(parse_answer("{\"keys\":\"none\"}\n", false), Answer::None);
        assert_eq!(parse_answer("{\"keys\":\"same\"}\n", true), Answer::Same);
        assert_eq!(
            parse_answer("{\"keys\":\"differ\"}\n", true),
            Answer::Differ
        );
        assert_eq!(
            parse_answer("{\"keys\":\"unsigned\"}\n", false),
            Answer::Unsigned
        );
        for line in [
            "",
            "{}",
            "{\"keys\":\"failed\"}",
            "{\"keys\":\"ok\",\"value\":\"dG9r\"}",
            "{\"keys\":\"ok\",\"value\":\"%%%\"}",
            "{\"keys\":\"none\",\"value\":\"dG9r\"}",
            "{\"keys\":\"ok\",\"extra\":1}",
            "[\"ok\"]",
        ] {
            let storing = line == "{\"keys\":\"ok\",\"value\":\"dG9r\"}";
            assert_eq!(parse_answer(line, storing), Answer::Failed, "{line}");
        }
    }

    #[test]
    fn the_token_is_read_stored_and_removed_through_the_helper() {
        let store = HelperTokens::new(Memory::default(), old(None));
        assert_eq!(store.load(), Ok(None));
        assert!(store.store("tok_1"));
        assert_eq!(store.load(), Ok(Some("tok_1".into())));
        store.remove();
        assert_eq!(store.load(), Ok(None));
        *store.keys.refuse.lock().unwrap() = Some("read");
        assert_eq!(
            store.load(),
            Err(Unreadable),
            "a refused read is not \"not paired\""
        );
    }

    #[test]
    fn the_old_token_moves_once_and_the_old_place_is_never_read_again() {
        let keys = Memory::default();
        let before = old(Some("tok_old"));
        assert_eq!(move_token(&keys, &before), Move::Done);
        assert_eq!(
            HelperTokens::new(keys.clone(), old(None)).load(),
            Ok(Some("tok_old".into()))
        );
        assert_eq!(before.read(), Ok(None));
        // Another program of the same user writes a token into the old place afterwards: it is not taken.
        *before.token.lock().unwrap() = Some("tok_planted".into());
        *before.locked.lock().unwrap() = true;
        assert_eq!(move_token(&keys, &before), Move::Done);
        assert_eq!(
            HelperTokens::new(keys.clone(), old(None)).load(),
            Ok(Some("tok_old".into()))
        );
        assert_eq!(*before.deleted.lock().unwrap(), 1);
    }

    #[test]
    fn nothing_old_is_marked_moved_at_once() {
        let keys = Memory::default();
        assert_eq!(move_token(&keys, &old(None)), Move::Done);
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "bridge-token"),
            Answer::Value(b"1".to_vec())
        );
        assert_eq!(
            keys.ask(Request::Read, Kind::BridgeToken, ACCOUNT),
            Answer::None
        );
    }

    #[test]
    fn the_old_token_stays_until_the_new_one_reads_back() {
        let keys = Memory::default();
        *keys.refuse.lock().unwrap() = Some("store");
        let before = old(Some("tok_old"));
        assert_eq!(move_token(&keys, &before), Move::Later);
        assert_eq!(before.read(), Ok(Some("tok_old".into())));
        assert_eq!(*before.deleted.lock().unwrap(), 0);
        // Fixed at the next start: the same steps again, from the top.
        *keys.refuse.lock().unwrap() = None;
        assert_eq!(move_token(&keys, &before), Move::Done);
        assert_eq!(before.read(), Ok(None));
    }

    #[test]
    fn a_locked_old_place_or_an_unreadable_mark_moves_nothing() {
        let keys = Memory::default();
        let before = old(Some("tok_old"));
        *before.locked.lock().unwrap() = true;
        assert_eq!(move_token(&keys, &before), Move::Later);
        *before.locked.lock().unwrap() = false;
        *keys.refuse.lock().unwrap() = Some("read");
        assert_eq!(move_token(&keys, &before), Move::Later);
        assert_eq!(*before.deleted.lock().unwrap(), 0);
        assert_eq!(keys.items.lock().unwrap().len(), 0);
    }

    #[test]
    fn an_old_token_that_will_not_go_is_not_marked_moved() {
        let keys = Memory::default();
        let before = Old {
            stuck: true,
            ..old(Some("tok_old"))
        };
        assert_eq!(move_token(&keys, &before), Move::Later);
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "bridge-token"),
            Answer::None
        );
        // Run again: the new one is the same, so it is not stored twice, and the old one is deleted again.
        assert_eq!(move_token(&keys, &before), Move::Later);
        assert_eq!(*before.deleted.lock().unwrap(), 2);
    }

    #[test]
    fn two_different_tokens_are_both_kept() {
        let keys = Memory::default();
        assert_eq!(
            keys.ask(Request::Store(b"tok_new"), Kind::BridgeToken, ACCOUNT),
            Answer::Ok
        );
        let before = old(Some("tok_old"));
        assert_eq!(move_token(&keys, &before), Move::Differ);
        assert_eq!(before.read(), Ok(Some("tok_old".into())));
        assert_eq!(
            keys.ask(Request::Read, Kind::BridgeToken, ACCOUNT),
            Answer::Value(b"tok_new".to_vec())
        );
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "bridge-token"),
            Answer::None
        );
    }

    #[test]
    fn every_old_account_of_a_kind_moves_and_then_the_old_place_is_never_read_again() {
        let keys = Memory::default();
        let before = old_many(&[
            ("default.a", "e30="),
            ("default.b", "eyJ4IjoxfQ=="),
            ("work.c", "e30="),
        ]);
        assert_eq!(move_kind(&keys, &before, Kind::UserMcp), Move::Done);
        assert!(
            before.items.lock().unwrap().is_empty(),
            "every account leaves the old place"
        );
        for (account, value) in [
            ("default.a", "e30="),
            ("default.b", "eyJ4IjoxfQ=="),
            ("work.c", "e30="),
        ] {
            assert_eq!(
                keys.ask(Request::Read, Kind::UserMcp, account),
                Answer::Value(value.as_bytes().to_vec())
            );
        }
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "user-mcp"),
            Answer::Value(b"1".to_vec())
        );
        // A key planted in the old place afterwards is not taken in.
        before
            .items
            .lock()
            .unwrap()
            .insert("default.d".into(), b"planted".to_vec());
        assert_eq!(move_kind(&keys, &before, Kind::UserMcp), Move::Done);
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.d"),
            Answer::None
        );
        // Each kind has its own mark.
        assert_eq!(
            move_kind(
                &keys,
                &old_many(&[("default", "sk-ant-x")]),
                Kind::ClaudeApiKey
            ),
            Move::Done
        );
        assert_eq!(
            keys.ask(Request::Same(b"sk-ant-x"), Kind::ClaudeApiKey, "default"),
            Answer::Same
        );
        assert_eq!(move_kind(&keys, &no_old(), Kind::ClaudeApiKey), Move::Done);
    }

    #[test]
    fn an_old_kind_stays_until_each_key_reads_back_and_its_old_item_is_gone() {
        let keys = Memory::default();
        let before = old_many(&[("default", "sk-ant-old")]);
        *keys.refuse.lock().unwrap() = Some("store");
        assert_eq!(move_kind(&keys, &before, Kind::ClaudeApiKey), Move::Later);
        assert_eq!(
            before.read("default"),
            Ok(Some(b"sk-ant-old".to_vec())),
            "kept when the store failed"
        );
        *keys.refuse.lock().unwrap() = None;
        let stuck = OldMany {
            stuck: true,
            ..old_many(&[("default", "sk-ant-old")])
        };
        assert_eq!(move_kind(&keys, &stuck, Kind::ClaudeApiKey), Move::Later);
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "claude-api-key"),
            Answer::None,
            "not marked while one stays"
        );
        *before.locked.lock().unwrap() = true;
        assert_eq!(move_kind(&keys, &before, Kind::ClaudeApiKey), Move::Later);
        *before.locked.lock().unwrap() = false;
        assert_eq!(move_kind(&keys, &before, Kind::ClaudeApiKey), Move::Done);
    }

    #[test]
    fn two_different_keys_of_one_account_are_both_kept() {
        let keys = Memory::default();
        let _ = keys.ask(Request::Store(b"new"), Kind::UserMcp, "default.a");
        let before = old_many(&[("default.a", "old")]);
        assert_eq!(move_kind(&keys, &before, Kind::UserMcp), Move::Differ);
        assert_eq!(before.read("default.a"), Ok(Some(b"old".to_vec())));
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.a"),
            Answer::Value(b"new".to_vec())
        );
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "user-mcp"),
            Answer::None
        );
    }

    #[test]
    fn an_account_that_cannot_move_keeps_only_itself_and_the_others_still_move() {
        // "default.a" differs here already; "default.b" is plain and moves anyway.
        let keys = Memory::default();
        let _ = keys.ask(Request::Store(b"new"), Kind::UserMcp, "default.a");
        let before = old_many(&[("default.a", "old"), ("default.b", "e30=")]);
        assert_eq!(move_kind(&keys, &before, Kind::UserMcp), Move::Differ);
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.b"),
            Answer::Value(b"e30=".to_vec())
        );
        assert_eq!(before.read("default.b"), Ok(None));
        assert_eq!(before.read("default.a"), Ok(Some(b"old".to_vec())));
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "user-mcp"),
            Answer::None
        );
        // An account that is not plain stays, and the next one moves.
        let keys = Memory::default();
        let before = old_many(&[("a b", "x"), ("default.c", "e30=")]);
        assert_eq!(move_kind(&keys, &before, Kind::UserMcp), Move::Later);
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.c"),
            Answer::Value(b"e30=".to_vec())
        );
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "user-mcp"),
            Answer::None
        );
    }

    #[test]
    fn every_item_of_the_service_is_listed_and_no_other() {
        let dump = "keychain: \"/x/login.keychain-db\"\nversion: 512\nclass: \"genp\"\nattributes:\n    \"acct\"<blob>=\"default.a\"\n    \"svce\"<blob>=\"brain-ripple.user-mcp\"\n\
keychain: \"/x/login.keychain-db\"\nversion: 512\nclass: \"genp\"\nattributes:\n    \"acct\"<blob>=\"other\"\n    \"svce\"<blob>=\"something-else\"\n\
keychain: \"/x/login.keychain-db\"\nversion: 512\nclass: \"inet\"\nattributes:\n    \"acct\"<blob>=\"web\"\n    \"svce\"<blob>=\"brain-ripple.user-mcp\"\n\
keychain: \"/x/login.keychain-db\"\nversion: 512\nclass: \"genp\"\nattributes:\n    \"acct\"<blob>=0x00FF  \"..\"\n    \"svce\"<blob>=\"brain-ripple.user-mcp\"\n\
keychain: \"/x/login.keychain-db\"\nversion: 512\nclass: \"genp\"\nattributes:\n    \"acct\"<blob>=\"default.b\"\n    \"svce\"<blob>=\"brain-ripple.user-mcp\"\n";
        assert_eq!(
            service_accounts(&format!("\n{dump}"), OLD_USER_MCP_SERVICE),
            [
                Some("default.a".to_owned()),
                None,
                Some("default.b".to_owned())
            ]
        );
        assert!(service_accounts(&format!("\n{dump}"), "brain-ripple.user").is_empty());
    }

    #[test]
    fn an_old_account_that_is_not_plain_moves_nothing() {
        let keys = Memory::default();
        assert_eq!(
            move_kind(&keys, &old_many(&[("a b", "x")]), Kind::UserMcp),
            Move::Later
        );
        assert_eq!(
            keys.ask(Request::Read, Kind::Moved, "user-mcp"),
            Answer::None
        );
        let found = "keychain: \"/x/login.keychain-db\"\nattributes:\n    \"acct\"<blob>=\"default.my-mcp_1\"\n    \"svce\"<blob>=\"s\"\n";
        assert_eq!(account_in(found), Some("default.my-mcp_1".into()));
        assert_eq!(account_in("    \"acct\"<blob>=0x00FF  \"..\"\n"), None);
        assert_eq!(account_in("    \"acct\"<blob>=\"a b\"\n"), None);
        assert_eq!(account_in("    \"acct\"<blob>=<NULL>\n"), None);
    }

    /// What the Bridge stores for a setting (user-mcp-keys.ts): base64 of its JSON.
    fn mcp_value(setting: &str, server_key: &str) -> String {
        base64(json!({ "setting": setting, "server_key": server_key, "env": {"TOKEN": "fake-mcp-secret"}, "headers": {} }).to_string().as_bytes())
    }

    const LINE_KEY: &str = "abababababababababababababababab";

    /// A request as the Bridge writes it: with this start's line key.
    fn ask_line(mut object: Value) -> String {
        object["line_key"] = Value::String(LINE_KEY.into());
        format!("{BRIDGE_KEYS_PREFIX}{object}")
    }

    fn answer(line: &str, keys: &dyn Keys) -> Option<String> {
        bridge_answer(line, keys, LINE_KEY)
    }

    fn reply(line: Option<String>) -> Value {
        serde_json::from_str(&line.expect("an answer")).unwrap()
    }

    const SERVER: &str = "0123456789abcdef0123456789abcdef";
    const OTHER: &str = "fedcba9876543210fedcba9876543210";

    #[test]
    fn the_bridge_gets_mcp_keys_only_for_the_setting_and_server_they_were_stored_for() {
        let keys = Memory::default();
        let value = mcp_value("s1", SERVER);
        let stored = answer(
            &ask_line(
                json!({"id": "k1", "op": "store", "setting": "s1", "server_key": SERVER, "value": value}),
            ),
            &keys,
        );
        assert_eq!(reply(stored), json!({"keys": "k1", "answer": "ok"}));
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.s1"),
            Answer::Value(value.clone().into_bytes())
        );
        let read = answer(
            &ask_line(json!({"id": "k2", "op": "read", "setting": "s1", "server_key": SERVER})),
            &keys,
        );
        assert_eq!(
            reply(read),
            json!({"keys": "k2", "answer": "ok", "value": value})
        );
        // Another server's key, or another setting's item, reads as nothing.
        let other = answer(
            &ask_line(json!({"id": "k3", "op": "read", "setting": "s1", "server_key": OTHER})),
            &keys,
        );
        assert_eq!(reply(other), json!({"keys": "k3", "answer": "none"}));
        let _ = keys.ask(
            Request::Store(mcp_value("s1", SERVER).as_bytes()),
            Kind::UserMcp,
            "default.s2",
        );
        let moved = answer(
            &ask_line(json!({"id": "k4", "op": "read", "setting": "s2", "server_key": SERVER})),
            &keys,
        );
        assert_eq!(reply(moved), json!({"keys": "k4", "answer": "none"}));
        // A value that does not name the setting and server it is stored under is not stored.
        let wrong = answer(
            &ask_line(
                json!({"id": "k5", "op": "store", "setting": "s3", "server_key": SERVER, "value": mcp_value("s1", SERVER)}),
            ),
            &keys,
        );
        assert_eq!(reply(wrong), json!({"keys": "k5", "answer": "failed"}));
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.s3"),
            Answer::None
        );
        let gone = answer(
            &ask_line(json!({"id": "k6", "op": "delete", "setting": "s1"})),
            &keys,
        );
        assert_eq!(reply(gone), json!({"keys": "k6", "answer": "ok"}));
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.s1"),
            Answer::None
        );
    }

    #[test]
    fn the_bridge_reaches_no_other_kind_of_key() {
        let keys = Memory::default();
        let _ = keys.ask(Request::Store(b"tok"), Kind::BridgeToken, ACCOUNT);
        for asked in [
            json!({"id": "k1", "op": "read", "setting": "s1", "server_key": SERVER, "kind": "bridge-token"}),
            json!({"id": "k1", "op": "read", "setting": "../default", "server_key": SERVER}),
            json!({"id": "k1", "op": "read", "setting": "s1", "server_key": "x"}),
            json!({"id": "k1", "op": "read", "setting": "s1"}),
            json!({"id": "k1", "op": "delete-all", "setting": "s1"}),
            json!({"id": "k1", "op": "delete", "setting": "s1", "server_key": SERVER}),
        ] {
            assert_eq!(
                reply(answer(&ask_line(asked.clone()), &keys)),
                json!({"keys": "k1", "answer": "failed"}),
                "{asked}"
            );
        }
        assert_eq!(
            keys.ask(Request::Read, Kind::BridgeToken, ACCOUNT),
            Answer::Value(b"tok".to_vec())
        );
        assert!(keys
            .asked
            .lock()
            .unwrap()
            .iter()
            .all(|asked| !asked.ends_with("bridge-token")
                || asked == "store bridge-token"
                || asked == "read bridge-token"));
        // Lines that are not requests with a usable id get no answer at all.
        assert_eq!(answer("BRIDGE_KEYS not json", &keys), None);
        assert_eq!(answer(&ask_line(json!({"op": "read"})), &keys), None);
        assert_eq!(
            answer(&ask_line(json!({"id": "k\n1", "op": "read"})), &keys),
            None
        );
        assert_eq!(answer(r#"[bridge] BRIDGE_KEYS {"id":"k1"}"#, &keys), None);
    }

    #[test]
    fn a_keys_request_without_this_starts_line_key_gets_no_answer_and_reaches_no_key() {
        let keys = Memory::default();
        let _ = keys.ask(
            Request::Store(mcp_value("s1", SERVER).as_bytes()),
            Kind::UserMcp,
            "default.s1",
        );
        keys.asked.lock().unwrap().clear();
        let read = json!({"id": "k1", "op": "read", "setting": "s1", "server_key": SERVER});
        let other_key = "ffeeddccbbaa99887766554433221100";
        for line_key in [
            Value::Null,
            Value::String(String::new()),
            Value::String(other_key.into()),
            Value::String(LINE_KEY[..31].into()),
            Value::String(format!("{LINE_KEY}0")),
            json!(1),
        ] {
            let mut asked = read.clone();
            asked["line_key"] = line_key.clone();
            let line = format!("{BRIDGE_KEYS_PREFIX}{asked}");
            assert_eq!(answer(&line, &keys), None, "{line_key}");
        }
        assert_eq!(answer(&format!("{BRIDGE_KEYS_PREFIX}{read}"), &keys), None);
        // No line key on this start: nothing is believed, not even an empty one.
        let mut empty = read.clone();
        empty["line_key"] = Value::String(String::new());
        assert_eq!(
            bridge_answer(&format!("{BRIDGE_KEYS_PREFIX}{empty}"), &keys, ""),
            None
        );
        // A line past the cap is not read, even with the right key.
        let mut long = read.clone();
        long["pad"] = Value::String("x".repeat(BRIDGE_KEYS_LINE_MAX));
        assert_eq!(answer(&ask_line(long), &keys), None);
        assert!(keys.asked.lock().unwrap().is_empty());
        // The same request with the key is answered.
        assert_eq!(reply(answer(&ask_line(read), &keys))["answer"], json!("ok"));
        assert_eq!(
            reply(busy_answer(
                &ask_line(json!({"id": "k9", "op": "read"})),
                LINE_KEY
            )),
            json!({"keys": "k9", "answer": "failed"})
        );
        assert_eq!(
            busy_answer(
                &format!("{BRIDGE_KEYS_PREFIX}{}", json!({"id": "k9"})),
                LINE_KEY
            ),
            None
        );
        assert!(same_secret(LINE_KEY, LINE_KEY));
        assert!(!same_secret("", ""));
        assert!(!same_secret(other_key, LINE_KEY));
    }

    #[test]
    fn a_refused_helper_is_failed_not_nothing() {
        let keys = Memory::default();
        *keys.refuse.lock().unwrap() = Some("read");
        let read = answer(
            &ask_line(json!({"id": "k1", "op": "read", "setting": "s1", "server_key": SERVER})),
            &keys,
        );
        assert_eq!(reply(read), json!({"keys": "k1", "answer": "failed"}));
    }

    #[test]
    fn unpairing_deletes_every_mcp_key_and_nothing_else() {
        let keys = Memory::default();
        let _ = keys.ask(Request::Store(b"tok"), Kind::BridgeToken, ACCOUNT);
        let _ = keys.ask(Request::Store(b"a"), Kind::UserMcp, "default.a");
        let _ = keys.ask(Request::Store(b"b"), Kind::UserMcp, "work.b");
        assert!(forget_user_mcp_keys(&keys));
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.a"),
            Answer::None
        );
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "work.b"),
            Answer::None
        );
        assert_eq!(
            keys.ask(Request::Read, Kind::BridgeToken, ACCOUNT),
            Answer::Value(b"tok".to_vec())
        );
        assert_eq!(
            request_line(&Request::DeleteAll, Kind::UserMcp, "all"),
            "{\"account\":\"all\",\"kind\":\"user-mcp\",\"op\":\"delete-all\"}\n"
        );
        *keys.refuse.lock().unwrap() = Some("delete-all");
        assert!(!forget_user_mcp_keys(&keys));
        assert!(!forget_user_mcp_keys(&NoKeys));
    }

    #[test]
    fn the_app_deletes_mcp_keys_with_the_old_service_in_view() {
        let source: String = include_str!("keys.rs").split_whitespace().collect();
        let made = source
            .split("pubfnbridge_keys()")
            .nth(1)
            .and_then(|rest| rest.split("pubstructAndOldKeys").next())
            .unwrap();
        assert!(made.contains(
            "Some(helper)=>Box::new(AndOldKeys{keys:helper,old:OldService::new(OLD_USER_MCP_SERVICE),})"
        ));
    }

    #[test]
    fn the_move_is_tried_at_most_five_starts() {
        let dir = std::env::temp_dir().join(format!("keys-tries-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tries = dir.join("tries");
        let keys = Memory::default();
        *keys.refuse.lock().unwrap() = Some("store");
        let before = old(Some("tok_old"));
        let (api, mcp) = (
            old_many(&[("default", "sk-ant-old")]),
            old_many(&[("default.a", "e30=")]),
        );
        let places = OldPlaces {
            token: &before,
            api_key: &api,
            user_mcp: &mcp,
        };
        for _ in 0..MOST_MOVE_TRIES {
            assert!(!keys_not_moved(Move::Later, &tries), "still trying");
            assert_eq!(move_at_start(&keys, &places, &tries), Move::Later);
        }
        let asked = keys.asked.lock().unwrap().len();
        *keys.refuse.lock().unwrap() = None;
        let stopped = move_at_start(&keys, &places, &tries);
        assert_eq!(stopped, Move::Later);
        assert!(
            keys.asked.lock().unwrap()[asked..]
                .iter()
                .all(|asked| asked == "read moved"),
            "no sixth try: only the marks are looked at"
        );
        assert!(
            keys_not_moved(stopped, &tries),
            "the settings page says so once the app stops trying"
        );
        std::fs::remove_file(&tries).unwrap();
        assert!(
            keys_not_moved(Move::Differ, &tries),
            "a key that differs is shown at once"
        );
        let moved = move_at_start(&keys, &places, &tries);
        assert_eq!(moved, Move::Done);
        assert!(!keys_not_moved(moved, &tries));
        assert_eq!(
            keys.ask(Request::Same(b"sk-ant-old"), Kind::ClaudeApiKey, "default"),
            Answer::Same
        );
        assert_eq!(
            keys.ask(Request::Read, Kind::UserMcp, "default.a"),
            Answer::Value(b"e30=".to_vec())
        );
        assert!(!tries.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A stand-in helper program: answers what `answer` holds, and writes down its arguments and its request.
    #[cfg(unix)]
    #[test]
    fn the_helper_program_gets_the_request_on_stdin_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("keys-helper-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let program = dir.join("helper");
        std::fs::write(
            &program,
            format!(
                "#!/bin/sh\necho \"$@\" > '{0}/args'\nenv > '{0}/env'\nhead -n 1 > '{0}/request'\nprintf '%s\\n' \"$(cat '{0}/answer')\"\n",
                dir.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let helper = Helper::new(program);
        std::fs::write(dir.join("answer"), "{\"keys\":\"ok\"}").unwrap();
        assert_eq!(
            helper.ask(Request::Store(b"tok_secret"), Kind::BridgeToken, "default"),
            Answer::Ok
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("args")).unwrap(),
            "--keys\n"
        );
        assert!(std::fs::read_to_string(dir.join("request"))
            .unwrap()
            .contains(&base64(b"tok_secret")));
        assert!(!std::fs::read_to_string(dir.join("env"))
            .unwrap()
            .contains("tok_secret"));
        std::fs::write(dir.join("answer"), "{\"keys\":\"unsigned\"}").unwrap();
        assert_eq!(
            helper.ask(Request::Read, Kind::Moved, "default"),
            Answer::Unsigned
        );
        let missing = Helper::new(dir.join("missing"));
        assert_eq!(
            missing.ask(Request::Read, Kind::BridgeToken, "default"),
            Answer::Failed
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
