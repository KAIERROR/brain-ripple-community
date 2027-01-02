use crate::computer_use::{self, BridgeLine};
use crate::folders::Channel;
use crate::restart::Restarts;
use crate::spawn::{self, Launch, Program};
use serde::Serialize;
use std::{
    env,
    ffi::OsString,
    fs::File,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

const TOKEN_SERVICE: &str = "brain-ripple.bridge-token";
const TOKEN_ACCOUNT: &str = "default";
const SECURITY: &str = "/usr/bin/security";
const ENGINE_ENV: &[&str] = &[
    "HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TERM",
];

/// Same shape the service hands out and the Bridge accepts.
pub fn valid_token(token: &str) -> bool {
    (32..=128).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// `BRIDGE_STATUS {"running":2}` → 2. Any other line is ignored (the Bridge's own log).
pub fn parse_status_line(line: &str) -> Option<usize> {
    let json = line.strip_prefix("BRIDGE_STATUS ")?;
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    value["running"]
        .as_u64()
        .and_then(|running| usize::try_from(running).ok())
}

/// What a status line says of local work that is not known to have ended (`unfinished`) and of this Mac's pairing
/// (`pairing_rejected`). None: the line does not say, which is not a "no".
fn local_work_line(line: &str) -> (Option<bool>, Option<bool>) {
    let value = line
        .strip_prefix("BRIDGE_STATUS ")
        .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())
        .unwrap_or_default();
    (
        value["unfinished"].as_bool(),
        value["pairing_rejected"].as_bool(),
    )
}

pub fn member_left_line(line: &str) -> Option<Vec<String>> {
    let value = line
        .strip_prefix("BRIDGE_STATUS ")
        .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())?;
    if value["member_left"] != serde_json::Value::Bool(true) {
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

/// Why the last local task did not start in its working folder, and which folder that is about. Only for the app's own
/// page (`bridge_blocked`): `BridgeStatus` and events also reach the page of the server.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct BlockedFolder {
    pub why: String,
    pub path: String,
}

/// The reasons that the page has a sentence of its own for. With any other one it shows the path and a general sentence.
const BLOCKED_WHY: [&str; 3] = ["git", "head", "authorized"];

/// What a status line says of the working folder. None: the line does not say. Some(None): nothing is in the way.
fn blocked_folder_line(line: &str) -> Option<Option<BlockedFolder>> {
    let value = line
        .strip_prefix("BRIDGE_STATUS ")
        .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())?;
    let blocked = value.get("blocked_folder")?;
    let path = blocked["path"].as_str().filter(|path| !path.is_empty());
    let why = blocked["why"]
        .as_str()
        .filter(|why| BLOCKED_WHY.contains(why))
        .unwrap_or("other");
    Some(path.map(|path| BlockedFolder {
        why: why.to_owned(),
        path: path.chars().take(KEPT_PATH_CHARS).collect(),
    }))
}

const KEPT_SHOWN: usize = 20;
const KEPT_PATH_CHARS: usize = 1024;
pub const KEPT_UNKNOWN: &str = "（位置不明）";

/// `v22.11.0` → 22.
pub fn node_major(version: &str) -> Option<u32> {
    version
        .trim()
        .strip_prefix('v')?
        .split('.')
        .next()?
        .parse()
        .ok()
}

/// The Bridge and the engines it starts get the login-shell PATH (crate::shell_path), not the short PATH an app
/// opened from Finder or at login has.
fn engine_env(command: &mut Command) -> &mut Command {
    command
        .env_clear()
        .envs(
            ENGINE_ENV
                .iter()
                .filter_map(|key| env::var_os(key).map(|value| (*key, value))),
        )
        .env("PATH", crate::shell_path::path())
        .env("HOME", crate::user_home())
}

/// The same environment as [`engine_env`], as a list for spawn.rs.
fn engine_env_vars() -> Vec<(OsString, OsString)> {
    let mut vars: Vec<(OsString, OsString)> = ENGINE_ENV
        .iter()
        .filter(|key| !matches!(**key, "PATH" | "HOME"))
        .filter_map(|key| env::var_os(key).map(|value| (OsString::from(key), value)))
        .collect();
    vars.push(("PATH".into(), crate::shell_path::path().into()));
    vars.push(("HOME".into(), crate::user_home().into_os_string()));
    vars
}

fn find_node() -> Option<PathBuf> {
    env::split_paths(crate::shell_path::path())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("node"))
        .filter(|file| file.is_file())
        .find(|node| {
            engine_env(&mut Command::new(node))
                .arg("--version")
                .stdin(Stdio::null())
                .output()
                .ok()
                .and_then(|output| node_major(&String::from_utf8_lossy(&output.stdout)))
                .is_some_and(|major| major >= 22)
        })
}

/// The keychain could not be read (locked, access refused, `security` missing): not the same as "no token".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unreadable;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenProblem {
    /// Locked keychain or refused access: reading again later can work.
    Unreadable,
    /// A value without the token's shape: unlocking does not help, only clearing it and pairing again.
    Damaged,
}

impl TokenProblem {
    /// What the menu bar and the pages say, and when to read again (`None`: only after a restart).
    fn phase(self) -> (Phase, Option<Duration>) {
        match self {
            Self::Unreadable => (Phase::KeychainUnreadable, Some(Duration::from_secs(30))),
            Self::Damaged => (Phase::TokenDamaged, None),
        }
    }
}

impl From<Unreadable> for TokenProblem {
    fn from(_: Unreadable) -> Self {
        Self::Unreadable
    }
}

/// `security find-generic-password` exits with 44 (errSecItemNotFound) when there is no such item.
const NOT_FOUND: i32 = 44;

pub trait TokenStore: Send + Sync {
    fn load(&self) -> Result<Option<String>, Unreadable>;
    /// Stores `token` (already validated). True when the store reports success.
    fn store(&self, token: &str) -> bool;
    fn remove(&self);
}

/// The macOS keychain through `/usr/bin/security`: the token goes in on stdin (`security -i`), never on a command
/// line. `keychain` is for tests only (a throwaway keychain file); the app uses the default keychain.
pub struct Keychain {
    program: PathBuf,
    keychain: Option<PathBuf>,
}

/// A path that stays one word on a `security -i` line: no whitespace, quotes, backslashes or control characters.
fn plain_path(path: &Path) -> bool {
    path.to_str().is_some_and(|text| {
        !text.is_empty()
            && !text
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '\\'))
    })
}

impl Default for Keychain {
    fn default() -> Self {
        Self {
            program: PathBuf::from(SECURITY),
            keychain: None,
        }
    }
}

impl TokenStore for Keychain {
    fn load(&self) -> Result<Option<String>, Unreadable> {
        let output = Command::new(&self.program)
            .args([
                "find-generic-password",
                "-s",
                TOKEN_SERVICE,
                "-a",
                TOKEN_ACCOUNT,
                "-w",
            ])
            .args(&self.keychain)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(|_| Unreadable)?;
        let token = String::from_utf8(output.stdout)
            .map_err(|_| Unreadable)?
            .trim()
            .to_string();
        keychain_read(output.status.code(), token)
    }

    fn store(&self, token: &str) -> bool {
        if !self.keychain.as_deref().is_none_or(plain_path) {
            return false;
        }
        let Ok(mut child) = Command::new(&self.program)
            .arg("-i")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            return false;
        };
        // The keychain path is only set by tests, which pick a plain temp path.
        let keychain = self
            .keychain
            .as_ref()
            .map(|path| format!(" {}", path.display()))
            .unwrap_or_default();
        let line = format!(
            "add-generic-password -U -s {TOKEN_SERVICE} -a {TOKEN_ACCOUNT} -l \"Brain Ripple Bridge\" -w {token}{keychain}\n"
        );
        let written = child
            .stdin
            .take()
            .is_some_and(|mut stdin| stdin.write_all(line.as_bytes()).is_ok());
        child.wait().is_ok_and(|status| status.success()) && written
    }

    fn remove(&self) {
        let _ = Command::new(&self.program)
            .args([
                "delete-generic-password",
                "-s",
                TOKEN_SERVICE,
                "-a",
                TOKEN_ACCOUNT,
            ])
            .args(&self.keychain)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// What `security find-generic-password` reported: only exit 44 means no token; any other failure is `Unreadable`.
fn keychain_read(code: Option<i32>, token: String) -> Result<Option<String>, Unreadable> {
    match code {
        Some(0) => Ok(Some(token)),
        Some(NOT_FOUND) => Ok(None),
        _ => Err(Unreadable),
    }
}

#[cfg(debug_assertions)]
impl Keychain {
    /// A keychain file of its own instead of the default keychain, for tests/real_keychain.rs.
    pub fn in_file(keychain: PathBuf) -> Self {
        Self {
            program: PathBuf::from(SECURITY),
            keychain: Some(keychain),
        }
    }
}

pub fn read_token(store: &dyn TokenStore) -> Result<Option<String>, TokenProblem> {
    match store.load()? {
        Some(token) if valid_token(&token) => Ok(Some(token)),
        Some(_) => Err(TokenProblem::Damaged),
        None => Ok(None),
    }
}

pub fn may_pair(
    existing: Result<Option<String>, TokenProblem>,
    phase: Phase,
) -> Result<(), &'static str> {
    match existing {
        Ok(None) => Ok(()),
        Ok(Some(_)) if phase == Phase::MemberLeftDataKept => Err(MEMBER_LEFT_KEPT_PAIR),
        Ok(Some(_)) => Err(
            "這台 Mac 已經配對。要換帳號，請先從選單「Brain Ripple → 伺服器與桌面設定…」中斷配對。",
        ),
        Err(TokenProblem::Unreadable) => {
            Err("讀不到鑰匙圈，沒有配對。請確認鑰匙圈已解鎖，再試一次。")
        }
        Err(TokenProblem::Damaged) => Err(TOKEN_DAMAGED_PAIR),
    }
}

/// Same words as desktop-settings.tsx tokenDamagedPairText.
pub const TOKEN_DAMAGED_PAIR: &str = "這台 Mac 存的配對權杖壞了，沒有配對。請先從選單「Brain Ripple → 伺服器與桌面設定…」按「清除權杖」，再回來這裡配對。";

/// Same words as desktop-settings.tsx memberLeftKeptPairText.
pub const MEMBER_LEFT_KEPT_PAIR: &str = "你已離開這個工作區，這台 Mac 還有本機工作資料沒刪掉。要重新配對，請先從選單「Brain Ripple → 伺服器與桌面設定…」按「中斷配對」（那裡會列出沒刪掉的資料），再回來這裡配對。";

/// Only a token of the right shape is stored (it goes into the `security -i` line), and saving counts only when the
/// same token reads back.
pub fn save_token(store: &dyn TokenStore, token: &str) -> Result<(), &'static str> {
    if !valid_token(token) {
        return Err("這不是電腦連線的配對權杖。");
    }
    if store.store(token) && read_token(store) == Ok(Some(token.to_string())) {
        Ok(())
    } else {
        Err("無法存進鑰匙圈。")
    }
}

/// True only when the store says no token is left afterwards (read back; unreadable is not gone).
pub fn delete_token(store: &dyn TokenStore) -> bool {
    store.remove();
    read_token(store) == Ok(None)
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    NotPaired,
    KeychainUnreadable,
    TokenDamaged,
    NoNode,
    Starting,
    Running,
    Restarting,
    Stopped,
    MemberLeft,
    MemberLeftDataKept,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct BridgeStatus {
    pub phase: Phase,
    pub running: usize,
    pub keys_left: bool,
    /// The server refuses this Mac's pairing, and local work from before may still be running: a restart of the Mac ends it.
    pub work_may_run: bool,
}

/// Where the Bridge program is: the bundled `bridge/bridge.mjs`, or in a dev build the repo's TypeScript; and the Node
/// that runs it.
#[derive(Clone)]
pub struct Entry {
    pub script: PathBuf,
    pub strip_types: bool,
    pub node: NodeBinary,
    pub codex: Option<PathBuf>,
    pub runtime: Option<PathBuf>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct NodeRun {
    pub path: PathBuf,
    pub pin: Option<String>,
}

/// A bundled Node runs only from its runtime copy and only with a pin (its cdhash in the signed app); without either
/// it does not run at all. A debug build may run a Node from PATH (no pin) or an unsigned bundled one.
pub fn node_run(
    binary: &NodeBinary,
    runtime: Option<&Path>,
    debug: bool,
    install: &dyn Fn(&Path, &str, &Path) -> Option<PathBuf>,
    cdhash: &dyn Fn(&Path) -> Option<String>,
) -> Option<NodeRun> {
    match binary {
        NodeBinary::Bundled(bundled) => {
            if !bundled.is_file() {
                return None;
            }
            let path = install(bundled, "node", runtime?)?;
            let pin = cdhash(bundled);
            if pin.is_none() && !debug {
                return None;
            }
            Some(NodeRun { path, pin })
        }
        NodeBinary::FromPath => find_node().map(|path| NodeRun { path, pin: None }),
    }
}

pub fn codex_run(
    codex: Option<&Path>,
    runtime: Option<&Path>,
    install: &dyn Fn(&Path, &str, &Path) -> Option<PathBuf>,
    cdhash: &dyn Fn(&Path) -> Option<String>,
) -> Option<(PathBuf, String)> {
    let codex = codex?;
    let pin = cdhash(codex)?;
    Some((install(codex, "codex", runtime?)?, pin))
}

fn install_copy(source: &Path, name: &str, runtime: &Path) -> Option<PathBuf> {
    crate::runtime::install(source, name, runtime).ok()
}

pub const BUNDLED_BRIDGE_SHA256: &str = env!("BRAIN_RIPPLE_BRIDGE_SHA256");

pub fn script_is_pinned(script: &Path, pin: &str, sha: &dyn Fn(&Path) -> Option<String>) -> bool {
    !pin.is_empty() && sha(script).is_some_and(|sha| sha == pin)
}

#[cfg(target_os = "macos")]
fn running_is_pinned(pid: u32, pin: &str) -> bool {
    crate::code_check::audit_token(pid)
        .ok()
        .is_some_and(|token| crate::code_check::running_has_cdhash(&token, pin).is_ok())
}

#[cfg(not(target_os = "macos"))]
fn running_is_pinned(_pid: u32, _pin: &str) -> bool {
    false
}

/// How the Bridge's Node is started: with disclaim (spawn.rs `disclaims`), stdin for the token, stdout for its status,
/// suspended until `admit` has checked it, and in its own group, so that every Claude it started ends with it. Codex and
/// the commands an Agent runs have groups of their own and end with it too.
fn bridge_launch(node: &Path) -> Launch<'_> {
    let mut start = Launch::new(Program::BridgeNode, node);
    start.stdin = true;
    start.stdout = true;
    start.new_group = true;
    start.descendants = true;
    start.suspended = true;
    start
}

fn start_bridge(
    node: &Path,
    pin: Option<&str>,
    args: Vec<OsString>,
    env: Vec<(OsString, OsString)>,
    pinned: &dyn Fn(u32, &str) -> bool,
) -> std::io::Result<spawn::Process> {
    let mut start = bridge_launch(node);
    start.args = args;
    start.env = env;
    spawn::spawn(start).and_then(|child| admit(child, pin, pinned))
}

pub fn admit(
    mut child: spawn::Process,
    pin: Option<&str>,
    pinned: &dyn Fn(u32, &str) -> bool,
) -> std::io::Result<spawn::Process> {
    match pin {
        Some(pin) if !pinned(child.id(), pin) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(std::io::Error::other(
                "the running Node is not the pinned one",
            ))
        }
        _ => match child.resume() {
            Ok(()) => Ok(child),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(error)
            }
        },
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NodeBinary {
    Bundled(PathBuf),
    /// Debug builds without a bundled one: Node 22+ from the login shell's PATH.
    FromPath,
}

fn node_flags(binary: &NodeBinary) -> &'static [&'static str] {
    match binary {
        NodeBinary::Bundled(_) => &["--disable-sigusr1"],
        NodeBinary::FromPath => &[],
    }
}

type Listener = Arc<dyn Fn(BridgeStatus) + Send + Sync>;
/// A Computer Use line, or None when the Bridge's output ended (it exited or is restarting).
pub type ComputerUseListener = Arc<dyn Fn(Option<BridgeLine>) + Send + Sync>;

#[derive(Clone)]
pub struct ComputerUseLaunch {
    /// The cua-driver inside the app bundle, if this build has one.
    pub driver: Option<PathBuf>,
    pub cua_dir: Option<PathBuf>,
    /// Opens the socket of the Agent's browser for one start of the Bridge; None without the vault helper.
    pub agent_browser: Arc<dyn Fn() -> Option<crate::cua_host::CuaHost> + Send + Sync>,
    /// computer-use.json (contract `computerUseSettings`), rewritten by the app whenever it changes.
    pub settings: PathBuf,
    /// stdin line 2 (contract bridgeStdinIdentity), or None; read at each start.
    pub identity: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    /// The person left the workspace and the token is about to be deleted: drop the pairing's desktop key and ids,
    /// the same as bridge_disconnect does.
    pub unpaired: Arc<dyn Fn() + Send + Sync>,
}

struct Inner {
    status: BridgeStatus,
    kept: Vec<String>,
    /// Only in memory, and only while the Bridge that said it runs.
    blocked: Option<BlockedFolder>,
    child: Option<spawn::Process>,
    /// The loop has the Bridge's process and it is not in `child`: it is being started, or it has ended and what it
    /// started is ending. `shutdown` waits for that.
    held: bool,
    stopping: bool,
    wake: bool,
    /// Unpaired or moved to another server: the keys of the person's MCP servers go before anything else runs.
    forget: bool,
    /// The last thing a Bridge said of local work. The next Bridge does not change it before it has said something itself.
    unfinished: bool,
    /// The pairing that the server refuses, until it accepts one again or this Mac is paired anew.
    rejected: Option<u64>,
}

pub struct Supervisor {
    inner: Mutex<Inner>,
    signal: Condvar,
    listener: Listener,
    computer_use: ComputerUseListener,
    store: Arc<dyn TokenStore>,
    credentials: Mutex<()>,
    server: Mutex<(Option<String>, Option<String>)>,
    channel: Arc<Channel>,
}

impl Supervisor {
    pub fn new(
        listener: Listener,
        store: Arc<dyn TokenStore>,
        computer_use: ComputerUseListener,
    ) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner {
                status: BridgeStatus {
                    phase: Phase::Starting,
                    running: 0,
                    keys_left: false,
                    work_may_run: false,
                },
                kept: Vec::new(),
                blocked: None,
                child: None,
                held: false,
                stopping: false,
                wake: false,
                forget: false,
                unfinished: false,
                rejected: None,
            }),
            signal: Condvar::new(),
            listener,
            computer_use,
            store,
            credentials: Mutex::new(()),
            server: Mutex::new((None, None)),
            channel: Arc::new(Channel::default()),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Where the pairing token is kept (the keychain in the app).
    pub fn store(&self) -> &dyn TokenStore {
        self.store.as_ref()
    }

    /// Pairing, signing and server changes must not cross a Bridge launch using the old token.
    pub fn try_credentials(&self) -> Result<std::sync::MutexGuard<'_, ()>, &'static str> {
        self.credentials
            .try_lock()
            .map_err(|_| "正在更新伺服器連線，請稍後再試。")
    }

    /// The folder commands' way to the running Bridge (folders.rs).
    pub fn channel(&self) -> Arc<Channel> {
        self.channel.clone()
    }

    pub fn status(&self) -> BridgeStatus {
        self.lock().status
    }

    pub fn kept(&self) -> Vec<String> {
        let inner = self.lock();
        if inner.status.phase == Phase::MemberLeftDataKept {
            inner.kept.clone()
        } else {
            Vec::new()
        }
    }

    pub fn blocked(&self) -> Option<BlockedFolder> {
        let inner = self.lock();
        if inner.status.phase == Phase::Running {
            inner.blocked.clone()
        } else {
            None
        }
    }

    fn set(&self, phase: Phase, running: Option<usize>) {
        let status = {
            let mut inner = self.lock();
            inner.status.phase = phase;
            if let Some(running) = running {
                inner.status.running = running;
            }
            inner.status.work_may_run = inner.unfinished && inner.rejected.is_some();
            inner.status
        };
        (self.listener)(status);
    }

    /// Keeps what the Bridge of the pairing `handed` says of local work and of that pairing. The next `set` shows it.
    fn hear_local_work(&self, line: &str, handed: u64) {
        let (unfinished, rejected) = local_work_line(line);
        // The last words of a Bridge whose pairing was replaced are not about the new one. With no pairing, or one that
        // cannot be read, they count: unpairing deletes the token before that Bridge has ended.
        let replaced =
            || matches!(read_token(self.store()), Ok(Some(now)) if fingerprint(&now) != handed);
        let refused = rejected == Some(true) && !replaced();
        let mut inner = self.lock();
        if let Some(unfinished) = unfinished {
            inner.unfinished = unfinished;
        } else if refused {
            inner.unfinished = true;
        }
        if refused {
            inner.rejected = Some(handed);
        } else if rejected == Some(false) {
            inner.rejected = None;
        }
    }

    /// Which server the next start connects to (API and web origins).
    pub fn set_server(&self, api: Option<String>, web: Option<String>) {
        *self
            .server
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = (api, web);
    }

    pub fn server(&self) -> (Option<String>, Option<String>) {
        self.server
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Wakes the loop (new token, token removed) and stops the current Bridge so it restarts with the change.
    pub fn restart(&self) {
        let mut inner = self.lock();
        inner.wake = true;
        if let Some(child) = inner.child.as_mut() {
            terminate(child);
        }
        self.signal.notify_all();
    }

    /// This Mac was unpaired, or moves to another server: like `restart`, and once the Bridge has ended the keys of the
    /// person's MCP servers are deleted, also when a new pairing is saved by then.
    pub fn restart_without_keys(&self) {
        self.lock().forget = true;
        self.restart();
    }

    /// Only the loop calls this, between two Bridges, so none runs. `asked`: this Mac was just unpaired, so a command that
    /// could not run leaves the keys there and the person is told. When an app that is not paired starts, there may never
    /// have been a key: only the command's own answer counts.
    fn forget_keys(&self, entry: &Entry, debug: bool, script_pin: &str, asked: bool) {
        self.set(Phase::NotPaired, Some(0));
        let gone = forget_user_mcp(entry, debug, script_pin, FORGET_LIMIT).unwrap_or(!asked);
        self.lock().status.keys_left = !gone;
        self.set(Phase::NotPaired, Some(0));
    }

    /// Stops the Bridge for good (app quitting). Waits up to five seconds for it to release its tasks, then a moment for
    /// the programs it left (descendants.rs `end_group`).
    pub fn shutdown(&self) {
        let child = {
            let mut inner = self.lock();
            inner.stopping = true;
            self.signal.notify_all();
            let (mut inner, _) = self
                .signal
                .wait_timeout_while(inner, Duration::from_secs(5), |inner| inner.held)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.child.take()
        };
        if let Some(mut child) = child {
            terminate(&mut child);
            for _ in 0..50 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    note_what_is_left(&child);
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
            note_what_is_left(&child);
        }
    }

    /// The loop no longer has the Bridge's process: it runs now, or it and what it started have ended.
    fn let_go(&self, running: Option<spawn::Process>) {
        let mut inner = self.lock();
        inner.child = running;
        inner.held = false;
        self.signal.notify_all();
    }

    /// Waits this long, or until the app wakes the loop. False when the app quits. A restart the app asks for (a new
    /// pairing, a changed setting) comes at once, and the waits after failed starts begin again.
    fn wait(&self, restarts: &mut Restarts, timeout: Option<Duration>) -> bool {
        if self.wait_woken(timeout) {
            *restarts = Restarts::default();
        }
        !self.lock().stopping
    }

    /// Waits before the Bridge is started again, longer after each failed start.
    fn wait_to_restart(&self, restarts: &mut Restarts, ran: Duration) {
        let timeout = restarts.wait_after(ran);
        self.wait(restarts, Some(timeout));
    }

    /// True when the app woke the loop.
    fn wait_woken(&self, timeout: Option<Duration>) -> bool {
        let mut inner = self.lock();
        if !inner.wake && !inner.stopping {
            inner = match timeout {
                Some(timeout) => {
                    self.signal
                        .wait_timeout(inner, timeout)
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .0
                }
                None => self
                    .signal
                    .wait(inner)
                    .unwrap_or_else(|poisoned| poisoned.into_inner()),
            };
        }
        std::mem::take(&mut inner.wake)
    }

    /// Runs the Bridge until the app quits. Call once, from its own thread.
    pub fn run(self: Arc<Self>, entry: Entry, launch: ComputerUseLaunch) {
        self.run_with_script_pin(entry, launch, cfg!(debug_assertions), BUNDLED_BRIDGE_SHA256);
    }

    fn run_with_script_pin(
        self: Arc<Self>,
        entry: Entry,
        launch: ComputerUseLaunch,
        debug: bool,
        script_pin: &str,
    ) {
        let mut restarts = Restarts::default();
        // Keys that stayed are tried again once at each start of the app: by the Bridge when this Mac is paired, else here.
        let mut tried = false;
        loop {
            let forget = {
                let mut inner = self.lock();
                if inner.stopping {
                    break;
                }
                std::mem::take(&mut inner.forget)
            };
            if forget {
                tried = true;
                self.forget_keys(&entry, debug, script_pin, true);
            }
            let credentials = self
                .credentials
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let token = match read_token(self.store()) {
                Ok(Some(token)) => token,
                Ok(None) => {
                    drop(credentials);
                    if !std::mem::replace(&mut tried, true) {
                        self.forget_keys(&entry, debug, script_pin, false);
                    }
                    self.set(Phase::NotPaired, Some(0));
                    if !self.wait(&mut restarts, None) {
                        break;
                    }
                    continue;
                }
                // Pairing is refused meanwhile (may_pair). Only a locked keychain is worth another try on a timer.
                Err(problem) => {
                    drop(credentials);
                    let (phase, retry) = problem.phase();
                    self.set(phase, Some(0));
                    if !self.wait(&mut restarts, retry) {
                        break;
                    }
                    continue;
                }
            };
            let handed = fingerprint(&token);
            {
                let mut inner = self.lock();
                inner.rejected = inner.rejected.filter(|rejected| *rejected == handed);
            }
            // A release build prepares Node only after verifying the bundled Bridge entry.
            let sha = |path: &Path| crate::runtime::sha256_file(path).ok();
            if !debug && !script_is_pinned(&entry.script, script_pin, &sha) {
                drop(credentials);
                eprintln!("brain-ripple: the bundled Bridge is not the one this app was built with; not started");
                self.set(Phase::Restarting, Some(0));
                self.wait_to_restart(&mut restarts, Duration::ZERO);
                continue;
            }
            let cdhash = |path: &Path| crate::code_check::cdhash_of_file(path);
            let Some(node) = node_run(
                &entry.node,
                entry.runtime.as_deref(),
                debug,
                &install_copy,
                &cdhash,
            ) else {
                drop(credentials);
                self.set(Phase::NoNode, Some(0));
                if !self.wait(&mut restarts, Some(Duration::from_secs(60))) {
                    break;
                }
                continue;
            };
            self.set(Phase::Starting, Some(0));
            let codex = codex_run(
                entry.codex.as_deref(),
                entry.runtime.as_deref(),
                &install_copy,
                &cdhash,
            );
            let (api, web) = self.server();
            // Both can be slow, so before `held`: quitting waits for that.
            let args = bridge_args(
                &entry,
                &launch.settings,
                codex,
                debug,
                api.as_deref(),
                web.as_deref(),
            );
            let env = engine_env_vars();
            {
                let mut inner = self.lock();
                if inner.stopping {
                    break;
                }
                inner.held = true;
            }
            let spawned = start_bridge(
                &node.path,
                node.pin.as_deref(),
                args,
                env,
                &running_is_pinned,
            );
            let Ok(mut child) = spawned else {
                self.let_go(None);
                drop(credentials);
                self.set(Phase::Restarting, Some(0));
                self.wait_to_restart(&mut restarts, Duration::ZERO);
                continue;
            };
            let identity = (launch.identity)();
            let cua = match (&identity, &launch.driver, &launch.cua_dir) {
                (Some(_), Some(driver), Some(dir)) => {
                    let driver = driver.clone();
                    crate::cua_host::CuaHost::start(dir, move |stream| {
                        crate::cua_host::drive(stream, &driver, crate::cua_host::CUA_DRIVER_PINS)
                    })
                    .ok()
                }
                _ => None,
            };
            // The Agent's browser is part of Computer Use, so never without it.
            let agent_browser = cua.as_ref().and_then(|_| (launch.agent_browser)());
            let cua_line = cua
                .as_ref()
                .map(|cua| cua.stdin_line(agent_browser.as_ref()));
            // Asked here because the lines above can wait for the keychain, longer than quitting waits for this Bridge.
            if self.lock().stopping {
                let _ = child.kill();
                let _ = child.wait();
                note_what_is_left(&child);
                self.let_go(None);
                break;
            }
            // Lines 2 and 3 are this pairing's public identity and the cua-driver socket, each empty when there is none
            // (no Computer Use).
            if let Some(stdin) =
                hand_over_token(&mut child, &token, identity.as_deref(), cua_line.as_deref())
            {
                // Kept open: the folder commands follow on the same pipe.
                self.channel.attach(Box::new(stdin));
            }
            drop(token);
            let stdout = child.stdout.take();
            // This Bridge tries the keys again, and names the ones that stay under Skills 與 MCP.
            self.lock().status.keys_left = false;
            self.let_go(Some(child));
            tried = true;
            drop(credentials);
            self.set(Phase::Running, Some(0));
            let started = Instant::now();
            let mut left: Option<Vec<String>> = None;
            if let Some(stdout) = stdout {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    if self.channel.deliver(&line) {
                        continue;
                    }
                    if let Some(kept) = member_left_line(&line) {
                        left = Some(kept);
                    }
                    if let Some(blocked) = blocked_folder_line(&line) {
                        self.lock().blocked = blocked;
                    }
                    self.hear_local_work(&line, handed);
                    if let Some(running) = parse_status_line(&line) {
                        self.set(Phase::Running, Some(running));
                    } else if let Some(line) = computer_use::parse_bridge_line(&line) {
                        (self.computer_use)(Some(line));
                    }
                }
            }
            self.channel.detach();
            // The next Bridge may have another pairing, and another person.
            self.lock().blocked = None;
            (self.computer_use)(None);
            let child = {
                let mut inner = self.lock();
                inner.held = inner.child.is_some();
                inner.child.take()
            };
            if let Some(mut child) = child {
                let _ = child.wait();
                note_what_is_left(&child);
                self.let_go(None);
            }
            let ran = started.elapsed();
            drop((cua, agent_browser));
            if self.lock().stopping {
                break;
            }
            if let Some(paths) = left {
                let kept = !paths.is_empty();
                let credentials = self
                    .credentials
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if !kept
                    && matches!(read_token(self.store()), Ok(Some(now)) if fingerprint(&now) == handed)
                {
                    (launch.unpaired)();
                    let _ = delete_token(self.store());
                }
                drop(credentials);
                let phase = if kept {
                    Phase::MemberLeftDataKept
                } else {
                    Phase::MemberLeft
                };
                self.lock().kept = paths;
                self.set(phase, Some(0));
                if !self.wait(&mut restarts, None) {
                    break;
                }
                restarts = Restarts::default();
                continue;
            }
            self.set(Phase::Restarting, Some(0));
            self.wait_to_restart(&mut restarts, ran);
        }
        self.set(Phase::Stopped, Some(0));
    }
}

fn fingerprint(token: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    token.hash(&mut hasher);
    hasher.finish()
}

/// The most time `bridge user-mcp forget` gets: some `security` calls for each key.
const FORGET_LIMIT: Duration = Duration::from_secs(30);

/// Runs `bridge user-mcp forget` (apps/bridge cli.ts) to its end, started like the Bridge itself: the person's MCP servers
/// are off and their keys leave the keychain. Some(false): it says that a key is, or may be, still there. None: it could
/// not run, or did not end in time.
fn forget_user_mcp(entry: &Entry, debug: bool, script_pin: &str, limit: Duration) -> Option<bool> {
    let sha = |path: &Path| crate::runtime::sha256_file(path).ok();
    if !debug && !script_is_pinned(&entry.script, script_pin, &sha) {
        return None;
    }
    let cdhash = |path: &Path| crate::code_check::cdhash_of_file(path);
    let node = node_run(
        &entry.node,
        entry.runtime.as_deref(),
        debug,
        &install_copy,
        &cdhash,
    )?;
    let mut args = script_args(entry);
    args.extend(["user-mcp", "forget"].map(OsString::from));
    let mut child = start_bridge(
        &node.path,
        node.pin.as_deref(),
        args,
        engine_env_vars(),
        &running_is_pinned,
    )
    .ok()?;
    drop(child.stdin.take());
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(exit)) => {
                return match exit.code() {
                    Some(0) => Some(true),
                    Some(1) => Some(false),
                    _ => None,
                }
            }
            Ok(None) if started.elapsed() < limit => thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Node's own flags, then the Bridge program: what every way of running it starts with.
fn script_args(entry: &Entry) -> Vec<OsString> {
    let mut args: Vec<OsString> = node_flags(&entry.node).iter().map(OsString::from).collect();
    if entry.strip_types {
        args.push("--experimental-strip-types".into());
    }
    args.push(entry.script.clone().into_os_string());
    args
}

/// The Bridge's command line, as one function so a test can run it with a fake `node`. The pairing token is not on it:
/// [`hand_over_token`] writes it to stdin (`--token-stdin`).
fn bridge_args(
    entry: &Entry,
    settings: &Path,
    codex: Option<(PathBuf, String)>,
    debug: bool,
    api: Option<&str>,
    web: Option<&str>,
) -> Vec<OsString> {
    let mut args = script_args(entry);
    args.extend(["--token-stdin", "--desktop-status"].map(OsString::from));
    args.extend(["--limits-file".into(), crate::work_limits_path().into()]);
    if let Some(api) = api {
        args.extend(["--api".into(), api.into()]);
    }
    if let Some(web) = web {
        args.extend(["--web".into(), web.into()]);
    }
    args.extend(["--computer-use-settings".into(), settings.into()]);
    if !debug {
        args.push("--trusted-executables".into());
    }
    if let Some((codex, pin)) = codex {
        args.extend(["--codex-bin".into(), codex.into_os_string()]);
        args.extend(["--codex-cdhash".into(), pin.into()]);
    }
    args
}

fn hand_over_token(
    child: &mut spawn::Process,
    token: &str,
    identity: Option<&str>,
    cua: Option<&str>,
) -> Option<File> {
    let mut stdin = child.stdin.take()?;
    // One line only: anything with a line break would shift the folder channel, so it counts as none.
    let one_line = |line: &&str| !line.is_empty() && !line.contains(['\n', '\r']);
    let identity = identity.filter(one_line).unwrap_or("");
    let cua = cua
        .filter(one_line)
        .filter(|_| !identity.is_empty())
        .unwrap_or("");
    let _ = stdin.write_all(format!("{token}\n{identity}\n{cua}\n").as_bytes());
    Some(stdin)
}

/// An ended Bridge of which not everything is known to have ended.
fn note_what_is_left(bridge: &spawn::Process) {
    if !bridge.all_ended() {
        eprintln!("brain-ripple: a program the Bridge started may still run");
    }
}

fn terminate(bridge: &mut spawn::Process) {
    bridge.note_descendants();
    let _ = Command::new("/bin/kill")
        .args(["-TERM", &bridge.id().to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(test)]
mod tests {
    use super::{
        admit, bridge_args, codex_run, delete_token, engine_env_vars, forget_user_mcp,
        hand_over_token, keychain_read, may_pair, member_left_line, node_flags, node_major,
        node_run, parse_status_line, plain_path, read_token, save_token, script_is_pinned,
        start_bridge, valid_token, BlockedFolder, BridgeStatus, ComputerUseLaunch, Entry, Keychain,
        NodeBinary, NodeRun, Phase, Supervisor, TokenProblem, TokenStore, Unreadable, ENGINE_ENV,
        KEPT_SHOWN, KEPT_UNKNOWN, MEMBER_LEFT_KEPT_PAIR, NOT_FOUND, TOKEN_DAMAGED_PAIR,
    };
    use crate::restart::backoff;
    use std::{
        path::{Path, PathBuf},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
        time::{Duration, Instant},
    };

    /// An in-memory token store; `keeps: false` reports success but keeps nothing (a keychain write that did not
    /// land); `locked: true` cannot be read (a locked keychain).
    struct MemoryStore {
        value: Mutex<Option<String>>,
        keeps: bool,
        locked: AtomicBool,
    }

    impl MemoryStore {
        fn new(value: Option<&str>, keeps: bool) -> Self {
            Self {
                value: Mutex::new(value.map(str::to_string)),
                keeps,
                locked: AtomicBool::new(false),
            }
        }
        fn value(&self) -> Option<String> {
            self.value.lock().unwrap().clone()
        }
    }

    impl TokenStore for MemoryStore {
        fn load(&self) -> Result<Option<String>, Unreadable> {
            if self.locked.load(Ordering::SeqCst) {
                Err(Unreadable)
            } else {
                Ok(self.value())
            }
        }
        fn store(&self, token: &str) -> bool {
            if self.keeps {
                *self.value.lock().unwrap() = Some(token.to_string());
            }
            true
        }
        fn remove(&self) {
            *self.value.lock().unwrap() = None;
        }
    }

    #[test]
    fn only_a_one_word_keychain_path_reaches_the_security_line() {
        assert!(plain_path(Path::new(
            "/tmp/br-keychain-1/check.keychain-db"
        )));
        for bad in [
            "/tmp/my keychains/check.keychain-db",
            "/tmp/a\tb",
            "/tmp/a\nadd-generic-password",
            "/tmp/\"x\"",
            "/tmp/'x'",
            "/tmp/a\\b",
            "",
        ] {
            assert!(!plain_path(Path::new(bad)), "{bad:?}");
        }
    }

    #[test]
    fn keychain_store_refuses_a_path_that_would_split_the_line() {
        let token = "k".repeat(43);
        let store = |keychain: &str| {
            Keychain {
                program: "/usr/bin/sort".into(),
                keychain: Some(keychain.into()),
            }
            .store(&token)
        };
        assert!(store("/tmp/br-keychain-1/check.keychain-db"));
        assert!(!store("/tmp/my keychains/check.keychain-db"));
        assert!(!store("/tmp/a\nadd-generic-password"));
    }

    #[test]
    fn a_saved_token_reads_back_and_is_gone_after_delete() {
        let store = MemoryStore::new(None, true);
        let token = "a".repeat(43);
        assert_eq!(read_token(&store), Ok(None));
        assert_eq!(save_token(&store, &token), Ok(()));
        assert_eq!(read_token(&store), Ok(Some(token.clone())));
        assert!(delete_token(&store));
        assert_eq!(read_token(&store), Ok(None));
    }

    #[test]
    fn a_token_of_the_wrong_shape_never_reaches_the_store() {
        let store = MemoryStore::new(None, true);
        let injected = format!("{} -w other", "a".repeat(40));
        assert!(save_token(&store, &injected).is_err());
        assert!(save_token(&store, "short").is_err());
        assert_eq!(store.value(), None);
        let store = MemoryStore::new(Some("not a token"), true);
        assert_eq!(read_token(&store), Err(TokenProblem::Damaged));
    }

    /// A fresh folder for one test (removed by the test when it passes).
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("br-gap21-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn lines(path: &Path) -> Vec<String> {
        std::fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn fake_security(dir: &Path) -> PathBuf {
        let program = dir.join("security");
        crate::tests::write_script(
            &program,
            &format!(
                r#"#!/bin/sh
dir='{}'
printf '%s\n' "$*" >> "$dir/argv"
case "$1" in
  -i) IFS= read -r line; printf '%s\n' "$line" >> "$dir/stdin"
      [ -f "$dir/fail" ] && exit 1
      token=${{line##* -w }}; printf '%s' "${{token%% *}}" > "$dir/stored" ;;
  find-generic-password) [ -f "$dir/stored" ] || exit 44; cat "$dir/stored"; echo ;;
  delete-generic-password) [ -f "$dir/stored" ] || exit 44; rm "$dir/stored" ;;
  *) exit 2 ;;
esac
"#,
                dir.display()
            ),
        );
        program
    }

    #[test]
    fn keychain_round_trip_through_the_security_cli_keeps_the_token_off_its_command_line() {
        let dir = scratch("keychain");
        let store = Keychain {
            program: fake_security(&dir),
            keychain: None,
        };
        let token = "k".repeat(43);
        assert_eq!(read_token(&store), Ok(None));
        assert_eq!(save_token(&store, &token), Ok(()));
        assert_eq!(read_token(&store), Ok(Some(token.clone())));
        assert!(delete_token(&store));
        assert_eq!(read_token(&store), Ok(None));

        let find = "find-generic-password -s brain-ripple.bridge-token -a default -w";
        let delete = "delete-generic-password -s brain-ripple.bridge-token -a default";
        // The default keychain: no keychain path; save = `-i`, then the read-back; delete, then the read-back.
        assert_eq!(
            lines(&dir.join("argv")),
            [find, "-i", find, find, delete, find, find]
        );
        assert!(lines(&dir.join("argv"))
            .iter()
            .all(|line| !line.contains(&token)));
        assert_eq!(
            lines(&dir.join("stdin")),
            [format!(
                "add-generic-password -U -s brain-ripple.bridge-token -a default -l \"Brain Ripple Bridge\" -w {token}"
            )]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_keychain_file_is_passed_last_and_a_failed_save_is_an_error() {
        let dir = scratch("keychain-file");
        let file = dir.join("check.keychain-db");
        let store = Keychain {
            program: fake_security(&dir),
            keychain: Some(file.clone()),
        };
        let token = "f".repeat(43);
        assert_eq!(save_token(&store, &token), Ok(()));
        let argv = lines(&dir.join("argv"));
        assert!(
            argv[1].ends_with(&format!(" -w {}", file.display())),
            "{argv:?}"
        );
        assert!(lines(&dir.join("stdin"))[0].ends_with(&format!(" -w {token} {}", file.display())));

        std::fs::write(dir.join("fail"), "").unwrap();
        assert_eq!(save_token(&store, &"g".repeat(43)), Err("無法存進鑰匙圈。"));
        assert_eq!(read_token(&store), Ok(Some(token.clone())));
        // A security program that is not there: unreadable (not "not paired"), nothing saved.
        let missing = Keychain {
            program: dir.join("no-such-program"),
            keychain: None,
        };
        assert_eq!(read_token(&missing), Err(TokenProblem::Unreadable));
        assert!(save_token(&missing, &token).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn launch() -> ComputerUseLaunch {
        ComputerUseLaunch {
            driver: None,
            cua_dir: None,
            agent_browser: Arc::new(|| None),
            settings: "/app-data/computer-use.json".into(),
            identity: Arc::new(|| None),
            unpaired: Arc::new(|| {}),
        }
    }

    #[test]
    fn lines_2_and_3_are_always_written_and_never_hold_a_line_break() {
        use crate::spawn::{Launch, Program};
        use std::io::{Read, Write};
        let id = r#"{"bridge_id":"b"}"#;
        let cua = r#"{"socket":"s"}"#;
        for (identity, socket, line2, line3) in [
            (Some(id), Some(cua), id, cua),
            (Some(id), None, id, ""),
            (None, None, "", ""),
            (None, Some(cua), "", ""),
            (Some("{\"bridge_id\":\n\"b\"}"), Some(cua), "", ""),
            (Some("{\"bridge_id\":\"b\"}\r"), None, "", ""),
            (Some(id), Some("{\"socket\":\n\"s\"}"), id, ""),
        ] {
            let mut launch = Launch::new(Program::BridgeNode, Path::new("/bin/cat"));
            launch.stdin = true;
            launch.stdout = true;
            let mut child = crate::spawn::spawn(launch).unwrap();
            let mut stdin = hand_over_token(&mut child, "token", identity, socket).unwrap();
            // Still open: the folder commands follow.
            stdin.write_all(b"folder command\n").unwrap();
            drop(stdin);
            let mut written = String::new();
            let mut stdout = child.stdout.take().unwrap();
            stdout.read_to_string(&mut written).unwrap();
            child.wait().unwrap();
            assert_eq!(
                written,
                format!("token\n{line2}\n{line3}\nfolder command\n"),
                "{identity:?} {socket:?}"
            );
        }
    }

    #[test]
    fn the_bridge_gets_only_the_listed_environment_and_the_token_only_on_stdin() {
        let dir = scratch("bridge");
        let node = dir.join("node");
        crate::tests::write_script(
            &node,
            &format!(
                "#!/bin/sh\nout='{}'\nenv > \"$out/env\"\nprintf '%s\\n' \"$@\" > \"$out/args\"\ncat > \"$out/stdin\"\n",
                dir.display()
            ),
        );
        let entry = Entry {
            script: "/app/bridge/bridge.mjs".into(),
            strip_types: false,
            node: NodeBinary::Bundled(node.clone()),
            codex: Some("/app/codex".into()),
            runtime: None,
        };
        let token = "t".repeat(43);
        let mut child = start_bridge(
            &node,
            None,
            bridge_args(
                &entry,
                &launch().settings,
                Some(("/runtime/codex".into(), "c0de".into())),
                false,
                Some("http://127.0.0.1:4000"),
                None,
            ),
            engine_env_vars(),
            &|_, _| false,
        )
        .unwrap();
        // Closes the pipe, so the script's cat ends.
        drop(hand_over_token(
            &mut child,
            &token,
            Some(r#"{"bridge_id":"b"}"#),
            Some(r#"{"socket":"s"}"#),
        ));
        assert!(child.wait().unwrap().success());

        let env = lines(&dir.join("env"));
        // sh itself adds PWD, SHLVL and _.
        let extra: Vec<&String> = env
            .iter()
            .filter(|line| {
                let key = line.split('=').next().unwrap_or_default();
                !ENGINE_ENV.contains(&key) && !["PWD", "SHLVL", "_"].contains(&key)
            })
            .collect();
        assert!(
            extra.is_empty(),
            "variables outside ENGINE_ENV reached the Bridge: {extra:?}"
        );
        assert!(
            std::env::vars().count() > env.len(),
            "the test process should have more variables than the Bridge"
        );
        let path = format!("PATH={}", crate::shell_path::path().to_string_lossy());
        assert!(env.contains(&path), "{env:?}");
        if let Ok(home) = std::env::var("HOME") {
            assert!(
                env.contains(&format!("HOME={home}")),
                "listed variables pass through"
            );
        }
        assert!(env.iter().all(|line| !line.contains(&token)));
        assert_eq!(
            lines(&dir.join("args")),
            [
                "--disable-sigusr1",
                "/app/bridge/bridge.mjs",
                "--token-stdin",
                "--desktop-status",
                "--limits-file",
                &crate::work_limits_path().to_string_lossy(),
                "--api",
                "http://127.0.0.1:4000",
                "--computer-use-settings",
                "/app-data/computer-use.json",
                "--trusted-executables",
                "--codex-bin",
                "/runtime/codex",
                "--codex-cdhash",
                "c0de"
            ]
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("stdin")).unwrap(),
            format!("{token}\n{{\"bridge_id\":\"b\"}}\n{{\"socket\":\"s\"}}\n"),
            "line 1 the token, line 2 the pairing's public identity, line 3 the cua-driver socket"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_dev_build_strips_types_and_passes_the_web_address() {
        let entry = Entry {
            script: "/repo/apps/bridge/src/cli.ts".into(),
            strip_types: true,
            node: NodeBinary::FromPath,
            codex: None,
            runtime: None,
        };
        let args = bridge_args(
            &entry,
            &launch().settings,
            None,
            true,
            None,
            Some("http://127.0.0.1:5173"),
        );
        assert_eq!(
            args,
            [
                "--experimental-strip-types",
                "/repo/apps/bridge/src/cli.ts",
                "--token-stdin",
                "--desktop-status",
                "--limits-file",
                &crate::work_limits_path().to_string_lossy(),
                "--web",
                "http://127.0.0.1:5173",
                "--computer-use-settings",
                "/app-data/computer-use.json"
            ]
        );
    }

    #[test]
    fn saving_counts_only_when_the_same_token_reads_back() {
        let store = MemoryStore::new(Some(&"b".repeat(43)), false);
        assert_eq!(save_token(&store, &"a".repeat(43)), Err("無法存進鑰匙圈。"));
    }

    #[test]
    fn only_not_found_means_no_token() {
        let token = "a".repeat(43);
        assert_eq!(keychain_read(Some(0), token.clone()), Ok(Some(token)));
        assert_eq!(keychain_read(Some(NOT_FOUND), String::new()), Ok(None));
        assert_eq!(
            keychain_read(Some(51), String::new()),
            Err(Unreadable),
            "locked or refused"
        );
        assert_eq!(keychain_read(Some(1), String::new()), Err(Unreadable));
        assert_eq!(
            keychain_read(None, String::new()),
            Err(Unreadable),
            "killed by a signal"
        );
    }

    /// A locked store is never "not paired" and never "deleted": pairing is refused and disconnect reports failure.
    #[test]
    fn a_locked_store_is_not_an_empty_one() {
        let store = MemoryStore {
            value: Mutex::new(Some("a".repeat(43))),
            keeps: true,
            locked: AtomicBool::new(true),
        };
        assert_eq!(read_token(&store), Err(TokenProblem::Unreadable));
        assert!(may_pair(read_token(&store), Phase::KeychainUnreadable).is_err());
        assert!(!delete_token(&store));
        assert!(save_token(&store, &"b".repeat(43)).is_err());
    }

    #[test]
    fn the_supervisor_tells_no_token_a_locked_keychain_and_a_damaged_token_apart() {
        use std::sync::mpsc;

        let dir = scratch("token-phases");
        let first_phase = |store: Arc<MemoryStore>, clear: bool| {
            let (tx, rx) = mpsc::channel();
            let supervisor = Supervisor::new(
                Arc::new(move |status: BridgeStatus| {
                    let _ = tx.send(status.phase);
                }),
                store.clone(),
                Arc::new(|_| {}),
            );
            let entry = Entry {
                script: dir.join("bridge.mjs"),
                strip_types: false,
                node: NodeBinary::Bundled(dir.join("no-node")),
                codex: None,
                runtime: None,
            };
            let launch = ComputerUseLaunch {
                driver: None,
                cua_dir: None,
                agent_browser: Arc::new(|| panic!("no Bridge starts without a token")),
                settings: dir.join("settings.json"),
                identity: Arc::new(|| panic!("no Bridge starts without a token")),
                unpaired: Arc::new(|| panic!("no Bridge runs, so nobody left")),
            };
            let worker = supervisor.clone();
            let worker =
                std::thread::spawn(move || worker.run_with_script_pin(entry, launch, false, ""));
            let mut phases = vec![rx.recv_timeout(Duration::from_secs(5)).unwrap()];
            if clear {
                assert!(delete_token(store.as_ref()));
                supervisor.restart();
                phases.push(rx.recv_timeout(Duration::from_secs(5)).unwrap());
            }
            supervisor.shutdown();
            worker.join().unwrap();
            phases
        };
        let locked = MemoryStore::new(Some(&"a".repeat(43)), true);
        locked.locked.store(true, Ordering::SeqCst);
        assert_eq!(
            first_phase(Arc::new(MemoryStore::new(None, true)), false),
            [Phase::NotPaired]
        );
        assert_eq!(
            first_phase(Arc::new(locked), false),
            [Phase::KeychainUnreadable]
        );
        assert_eq!(
            first_phase(Arc::new(MemoryStore::new(Some("not a token"), true)), true),
            [Phase::TokenDamaged, Phase::NotPaired]
        );
        // Only a locked keychain is read again on a timer; a damaged token waits until it is cleared.
        assert!(TokenProblem::Unreadable.phase().1.is_some());
        assert_eq!(TokenProblem::Damaged.phase().1, None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pairing_never_replaces_a_pairing() {
        assert_eq!(
            may_pair(Ok(None), Phase::NotPaired),
            Ok(()),
            "first pairing"
        );
        assert!(
            may_pair(Ok(Some("brb_x".into())), Phase::Running).is_err(),
            "a paired Mac moved to another account"
        );
        assert!(
            may_pair(Err(TokenProblem::Unreadable), Phase::KeychainUnreadable)
                .is_err_and(|words| words.contains("解鎖")),
            "keychain locked"
        );
        assert_eq!(
            may_pair(Err(TokenProblem::Damaged), Phase::TokenDamaged),
            Err(TOKEN_DAMAGED_PAIR)
        );
        assert!(TOKEN_DAMAGED_PAIR.contains("清除權杖") && !TOKEN_DAMAGED_PAIR.contains("解鎖"));
        assert_eq!(may_pair(Ok(None), Phase::MemberLeft), Ok(()));
        // Data kept, the token stays for the retry: still refused, but the words say where to disconnect.
        assert_eq!(
            may_pair(Ok(Some("brb_x".into())), Phase::MemberLeftDataKept),
            Err(MEMBER_LEFT_KEPT_PAIR)
        );
        assert!(MEMBER_LEFT_KEPT_PAIR.contains("中斷配對"));
    }

    #[test]
    fn accepts_only_a_pairing_token_shape() {
        assert!(valid_token(&"a".repeat(43)));
        assert!(valid_token("abcDEF123_-abcDEF123_-abcDEF123_-xyz"));
        assert!(!valid_token("short"));
        assert!(!valid_token(&format!("{} -w other", "a".repeat(40))));
        assert!(!valid_token(&format!("{}\nadd", "a".repeat(40))));
    }

    #[test]
    fn reads_status_lines_and_ignores_the_rest() {
        assert_eq!(parse_status_line("BRIDGE_STATUS {\"running\":2}"), Some(2));
        assert_eq!(parse_status_line("BRIDGE_STATUS {\"running\":0}"), Some(0));
        assert_eq!(parse_status_line("[bridge] tsk_1: claimed"), None);
        assert_eq!(parse_status_line("BRIDGE_STATUS nope"), None);
        let left = "BRIDGE_STATUS {\"running\":0,\"member_left\":true}";
        assert_eq!(parse_status_line(left), Some(0));
        assert_eq!(member_left_line(left), Some(vec![]));
        let kept = "BRIDGE_STATUS {\"running\":0,\"member_left\":true,\"data_kept\":true}";
        assert_eq!(member_left_line(kept), Some(vec![KEPT_UNKNOWN.to_owned()]));
        let listed = r#"BRIDGE_STATUS {"running":0,"member_left":true,"data_kept":true,"kept":["/Users/fake/a",7,"","/Users/fake/b"]}"#;
        assert_eq!(
            member_left_line(listed),
            Some(vec!["/Users/fake/a".to_owned(), "/Users/fake/b".to_owned()])
        );
        let many: Vec<String> = (0..30).map(|n| format!("/Users/fake/{n}")).collect();
        let long = serde_json::json!({ "running": 0, "member_left": true, "data_kept": true, "kept": many });
        assert_eq!(
            member_left_line(&format!("BRIDGE_STATUS {long}")).map(|paths| paths.len()),
            Some(KEPT_SHOWN)
        );
        // A list without data_kept is not "kept".
        let unkept = r#"BRIDGE_STATUS {"running":0,"member_left":true,"kept":["/Users/fake/a"]}"#;
        assert_eq!(member_left_line(unkept), Some(vec![]));
        assert_eq!(member_left_line("BRIDGE_STATUS {\"running\":0}"), None);
        assert_eq!(
            member_left_line("BRIDGE_STATUS {\"running\":0,\"member_left\":false}"),
            None
        );
        assert_eq!(member_left_line("[bridge] member_left true"), None);
    }

    #[test]
    fn reads_which_folder_is_in_the_way_and_shows_its_path_also_for_a_reason_it_does_not_know() {
        use super::{blocked_folder_line, BLOCKED_WHY, KEPT_PATH_CHARS};

        let line = |blocked: serde_json::Value| {
            format!(
                "BRIDGE_STATUS {}",
                serde_json::json!({ "blocked_folder": blocked })
            )
        };
        let read = |blocked| blocked_folder_line(&line(blocked));
        for why in BLOCKED_WHY {
            assert_eq!(
                read(serde_json::json!({ "why": why, "path": "/Users/fake/a\nb" })),
                Some(Some(BlockedFolder {
                    why: why.to_owned(),
                    path: "/Users/fake/a\nb".to_owned()
                }))
            );
        }
        for why in [serde_json::json!("new one"), serde_json::json!(7)] {
            assert_eq!(
                read(serde_json::json!({ "why": why, "path": "/Users/fake/a" })),
                Some(Some(BlockedFolder {
                    why: "other".to_owned(),
                    path: "/Users/fake/a".to_owned()
                }))
            );
        }
        for nothing in [
            serde_json::Value::Null,
            serde_json::json!({ "why": "git", "path": 7 }),
            serde_json::json!({ "why": "git", "path": "" }),
            serde_json::json!({ "why": "git" }),
        ] {
            assert_eq!(read(nothing), Some(None));
        }
        let long = "資".repeat(KEPT_PATH_CHARS + 1);
        assert_eq!(
            read(serde_json::json!({ "why": "git", "path": long }))
                .flatten()
                .map(|blocked| blocked.path.chars().count()),
            Some(KEPT_PATH_CHARS)
        );
        // The other lines do not say, which is not "nothing is in the way".
        assert_eq!(blocked_folder_line("BRIDGE_STATUS {\"running\":2}"), None);
        assert_eq!(
            blocked_folder_line("[bridge] {\"blocked_folder\":null}"),
            None
        );
        // And this line says nothing of the number of tasks.
        assert_eq!(parse_status_line(&line(serde_json::Value::Null)), None);
    }

    #[test]
    fn reads_what_a_status_line_says_of_local_work_and_takes_silence_for_silence() {
        use super::local_work_line;

        let both = r#"BRIDGE_STATUS {"running":0,"unfinished":true,"pairing_rejected":true}"#;
        assert_eq!(local_work_line(both), (Some(true), Some(true)));
        let accepted = r#"BRIDGE_STATUS {"running":1,"unfinished":false,"pairing_rejected":false}"#;
        assert_eq!(local_work_line(accepted), (Some(false), Some(false)));
        for silent in [
            r#"BRIDGE_STATUS {"running":0}"#,
            r#"BRIDGE_STATUS {"running":0,"unfinished":"true","pairing_rejected":1}"#,
            "BRIDGE_STATUS nope",
            "[bridge] {\"unfinished\":true,\"pairing_rejected\":true}",
        ] {
            assert_eq!(local_work_line(silent), (None, None), "{silent}");
        }
    }

    #[test]
    fn backs_off_up_to_a_minute_and_needs_node_22() {
        assert_eq!(backoff(0), Duration::from_secs(1));
        assert_eq!(backoff(3), Duration::from_secs(8));
        assert_eq!(backoff(30), Duration::from_secs(60));
        assert_eq!(node_major("v22.11.0\n"), Some(22));
        // A bundled Node that is missing is not replaced by one from PATH.
        let missing = std::env::temp_dir().join("br-no-such-node");
        let never = |_: &Path, _: &str, _: &Path| -> Option<PathBuf> { panic!("not copied") };
        let any = |_: &Path| Some("ab".repeat(20));
        let runtime = std::env::temp_dir();
        assert_eq!(
            node_run(
                &NodeBinary::Bundled(missing),
                Some(&runtime),
                true,
                &never,
                &any
            ),
            None
        );
        assert_eq!(node_major("v20.1.0"), Some(20));
        assert_eq!(node_major("garbage"), None);
    }

    #[test]
    fn the_bundled_node_never_opens_its_inspector_on_sigusr1() {
        assert_eq!(
            node_flags(&NodeBinary::Bundled(PathBuf::from("/x/node"))),
            &["--disable-sigusr1"]
        );
        assert!(node_flags(&NodeBinary::FromPath).is_empty());
        // With the real bundled Node, when this checkout has fetched it (build:internal): SIGUSR1 opens the inspector
        // without the flag (control) and does nothing with it. It is the Mac app's Node, so only on the Mac (a checkout
        // that fetched it and is copied into the Linux check would fail with "Exec format error").
        let node = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/node/node");
        if !cfg!(target_os = "macos") || !node.is_file() {
            return;
        }
        let inspector_after_sigusr1 = |flags: &[&str]| {
            let mut child = std::process::Command::new(&node)
                .args(flags)
                .args(["-e", "console.error('ready'); setInterval(() => {}, 100)"])
                .env_clear()
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            let stderr = child.stderr.take().unwrap();
            let (sender, receiver) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                for line in
                    std::io::BufRead::lines(std::io::BufReader::new(stderr)).map_while(Result::ok)
                {
                    let _ = sender.send(line);
                }
            });
            assert_eq!(
                receiver
                    .recv_timeout(Duration::from_secs(10))
                    .ok()
                    .as_deref(),
                Some("ready")
            );
            // SAFETY: a signal to our own child.
            unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGUSR1) };
            let opened = receiver
                .recv_timeout(Duration::from_secs(3))
                .is_ok_and(|line| line.contains("Debugger listening"));
            let _ = child.kill();
            let _ = child.wait();
            opened
        };
        assert!(
            inspector_after_sigusr1(&[]),
            "control: SIGUSR1 opens the inspector"
        );
        assert!(!inspector_after_sigusr1(node_flags(&NodeBinary::Bundled(
            node.clone()
        ))));
    }

    #[test]
    fn a_bundled_node_runs_only_from_its_copy_and_only_with_a_pin() {
        let dir = tempfile_dir("br-node-run");
        let bundled = dir.join("node");
        std::fs::write(&bundled, b"node").unwrap();
        let copy = dir.join("runtime/node-x/node");
        let install = |_: &Path, name: &str, _: &Path| -> Option<PathBuf> {
            assert_eq!(name, "node");
            Some(dir.join("runtime/node-x/node"))
        };
        let pin = |_: &Path| Some("ab".repeat(20));
        let unsigned = |_: &Path| None;
        let runtime = dir.join("runtime");
        let node = NodeBinary::Bundled(bundled.clone());
        assert_eq!(
            node_run(&node, Some(&runtime), false, &install, &pin),
            Some(NodeRun {
                path: copy.clone(),
                pin: Some("ab".repeat(20))
            })
        );
        // No pin: a release build does not run it; a debug build runs the copy unpinned.
        assert_eq!(
            node_run(&node, Some(&runtime), false, &install, &unsigned),
            None
        );
        assert_eq!(
            node_run(&node, Some(&runtime), true, &install, &unsigned),
            Some(NodeRun {
                path: copy,
                pin: None
            })
        );
        // No runtime folder, or the copy failed: it does not run from inside the app instead.
        assert_eq!(node_run(&node, None, false, &install, &pin), None);
        let fails = |_: &Path, _: &str, _: &Path| -> Option<PathBuf> { None };
        assert_eq!(node_run(&node, Some(&runtime), false, &fails, &pin), None);
        // Codex: only a pinned copy is offered.
        let codex_copy = |_: &Path, _: &str, _: &Path| Some(PathBuf::from("/rt/codex-x/codex"));
        assert_eq!(
            codex_run(Some(&bundled), Some(&runtime), &codex_copy, &pin),
            Some((PathBuf::from("/rt/codex-x/codex"), "ab".repeat(20)))
        );
        assert_eq!(
            codex_run(Some(&bundled), Some(&runtime), &codex_copy, &unsigned),
            None
        );
        assert_eq!(codex_run(Some(&bundled), None, &codex_copy, &pin), None);
        assert_eq!(codex_run(None, Some(&runtime), &codex_copy, &pin), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_running_node_without_the_pin_gets_no_token() {
        let start = || crate::spawn::spawn(super::bridge_launch(Path::new("/bin/cat"))).unwrap();
        let cat = crate::code_check::cdhash_of_file(Path::new("/bin/cat")).unwrap();
        let sleep = crate::code_check::cdhash_of_file(Path::new("/bin/sleep")).unwrap();
        // The real check (audit token + cdhash): another program's pin is refused and the child is ended.
        assert!(admit(start(), Some(&sleep), &super::running_is_pinned).is_err());
        // Its own pin passes, and only then is the token written.
        let mut child = admit(start(), Some(&cat), &super::running_is_pinned).unwrap();
        std::io::Write::write_all(child.stdin.as_mut().unwrap(), b"token\n").unwrap();
        drop(child.stdin.take());
        let mut out = String::new();
        std::io::Read::read_to_string(child.stdout.as_mut().unwrap(), &mut out).unwrap();
        assert_eq!(out, "token\n");
        child.wait().unwrap();
        // No pin (debug, Node from PATH): nothing to check.
        let mut child = admit(start(), None, &|_, _| unreachable!()).unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn only_the_bridge_this_app_was_built_with_runs() {
        let script = Path::new("/app/Resources/bridge/bridge.mjs");
        let pin = "ab".repeat(32);
        let same = |_: &Path| Some("ab".repeat(32));
        let other = |_: &Path| Some("cd".repeat(32));
        let unreadable = |_: &Path| None;
        assert!(script_is_pinned(script, &pin, &same));
        assert!(!script_is_pinned(script, &pin, &other));
        assert!(!script_is_pinned(script, &pin, &unreadable));
        // A build without a bundled Bridge has an empty pin: nothing matches it, not even an empty hash.
        assert!(!script_is_pinned(script, "", &|_: &Path| Some(
            String::new()
        )));
        // The real hash of a real file.
        let dir = tempfile_dir("bridge-pin");
        let file = dir.join("bridge.mjs");
        std::fs::write(&file, b"console.log(1)\n").unwrap();
        let real = |path: &Path| crate::runtime::sha256_file(path).ok();
        let hash = real(&file).unwrap();
        assert!(script_is_pinned(&file, &hash, &real));
        std::fs::write(&file, b"console.log(2)\n").unwrap();
        assert!(!script_is_pinned(&file, &hash, &real));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_supervisor_refuses_a_bridge_with_the_wrong_script_hash() {
        use super::{ComputerUseLaunch, Entry, Phase, Supervisor};
        use std::sync::{mpsc, Arc};

        let dir = tempfile_dir("supervisor-script-pin");
        let script = dir.join("bridge.mjs");
        std::fs::write(&script, b"// Bundled Bridge fixture\n").unwrap();
        let matching_pin = crate::runtime::sha256_file(&script).unwrap();
        let entry = Entry {
            script,
            strip_types: false,
            node: NodeBinary::Bundled(dir.join("no-node")),
            codex: None,
            runtime: None,
        };
        let launch = ComputerUseLaunch {
            driver: None,
            cua_dir: None,
            agent_browser: Arc::new(|| panic!("an unverified Bridge must never reach a browser")),
            settings: dir.join("settings.json"),
            identity: Arc::new(|| panic!("an unverified Bridge must never get an identity")),
            unpaired: Arc::new(|| panic!("an unverified Bridge cannot say the member left")),
        };
        let first_phase = |pin: String| {
            let (tx, rx) = mpsc::channel();
            let store = Arc::new(MemoryStore::new(Some(&"b".repeat(43)), true));
            let supervisor = Supervisor::new(
                Arc::new(move |status| {
                    let _ = tx.send(status.phase);
                }),
                store,
                Arc::new(|_| {}),
            );
            let worker = supervisor.clone();
            let entry = entry.clone();
            let launch = launch.clone();
            let worker =
                std::thread::spawn(move || worker.run_with_script_pin(entry, launch, false, &pin));
            let phase = rx.recv_timeout(Duration::from_secs(5));
            supervisor.shutdown();
            worker.join().unwrap();
            phase.unwrap()
        };

        // An accepted script reaches Node discovery. A mismatched or missing pin stops before it.
        assert_eq!(first_phase(matching_pin), Phase::NoNode);
        assert_eq!(first_phase("00".repeat(32)), Phase::Restarting);
        assert_eq!(first_phase(String::new()), Phase::Restarting);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_supervisor_starts_only_a_bridge_that_passed_the_pin_check() {
        let dir = tempfile_dir("start-bridge");
        let marker = dir.join("ran");
        let args = |marker: &Path| {
            vec![
                "-c".into(),
                format!("touch '{}'; echo ran", marker.display()).into(),
            ]
        };
        let refused = super::start_bridge(
            Path::new("/bin/sh"),
            Some("pin"),
            args(&marker),
            vec![],
            &|_, _| false,
        );
        assert!(
            refused.is_err(),
            "a Bridge without the pin was started anyway"
        );
        std::thread::sleep(Duration::from_millis(300));
        assert!(!marker.exists(), "the refused Bridge ran");
        let mut child = super::start_bridge(
            Path::new("/bin/sh"),
            Some("pin"),
            args(&marker),
            vec![],
            &|_, pin| pin == "pin",
        )
        .unwrap();
        drop(child.stdin.take());
        let mut out = String::new();
        std::io::Read::read_to_string(child.stdout.as_mut().unwrap(), &mut out).unwrap();
        assert_eq!(out, "ran\n", "an admitted Bridge is resumed");
        assert!(child.wait().unwrap().success());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_node_is_checked_before_it_can_exec_another_program() {
        let cat = crate::code_check::cdhash_of_file(Path::new("/bin/cat")).unwrap();
        // The "swapped copy": /bin/sh that execs the pinned program (/bin/cat) at once, started as the Bridge is.
        let mut launch = super::bridge_launch(Path::new("/bin/sh"));
        launch.args = vec!["-c".into(), "exec /bin/cat".into()];
        let child = crate::spawn::spawn(launch).unwrap();
        // Give a running child ample time to reach the exec before it is checked.
        let late = |pid: u32, pin: &str| {
            std::thread::sleep(Duration::from_millis(500));
            super::running_is_pinned(pid, pin)
        };
        assert!(
            admit(child, Some(&cat), &late).is_err(),
            "a program that execs the pinned one after starting was admitted"
        );
    }

    fn tempfile_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn run_until_member_left(
        name: &str,
        data_kept: bool,
        repaired: Option<&str>,
        locked: bool,
    ) -> (Vec<Phase>, usize, Option<String>) {
        let dir = scratch(name);
        let node = dir.join("node");
        let status = if data_kept {
            r#"{"running":0,"member_left":true,"data_kept":true,"kept":["/Users/fake/kept"]}"#
        } else {
            r#"{"running":0,"member_left":true}"#
        };
        crate::tests::write_script(
            &node,
            &format!(
                "#!/bin/sh\necho start >> '{0}/launches'\nread token\n{1}echo 'BRIDGE_STATUS {status}'\nexit 3\n",
                dir.display(),
                if repaired.is_some() || locked {
                    format!("while [ ! -f '{}/go' ]; do sleep 0.05; done\n", dir.display())
                } else {
                    String::new()
                }
            ),
        );
        let store = Arc::new(MemoryStore::new(Some(&"t".repeat(43)), true));
        let phases = Arc::new(Mutex::new(Vec::<Phase>::new()));
        let seen = phases.clone();
        // One entry for each time the desktop pairing was dropped: was the token still there?
        let unpaired = Arc::new(Mutex::new(Vec::<bool>::new()));
        let supervisor = Supervisor::new(
            Arc::new(move |status: BridgeStatus| seen.lock().unwrap().push(status.phase)),
            store.clone(),
            Arc::new(|_| {}),
        );
        let entry = Entry {
            script: "/app/bridge/bridge.mjs".into(),
            strip_types: false,
            node: NodeBinary::Bundled(node.clone()),
            codex: None,
            runtime: Some(dir.join("runtime")),
        };
        let runner = {
            let supervisor = supervisor.clone();
            let (unpaired, store) = (unpaired.clone(), store.clone());
            let launch = ComputerUseLaunch {
                unpaired: Arc::new(move || unpaired.lock().unwrap().push(store.value().is_some())),
                ..launch()
            };
            std::thread::spawn(move || supervisor.run(entry, launch))
        };
        if repaired.is_some() || locked {
            // The person pairs again (or the keychain locks) while the old Bridge is still running: the new token is
            // saved, then the old Bridge reports member_left.
            let started = Instant::now();
            while lines(&dir.join("launches")).is_empty() {
                assert!(
                    started.elapsed() < Duration::from_secs(20),
                    "the Bridge never started"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            if let Some(token) = repaired {
                assert!(save_token(store.as_ref(), token).is_ok());
            }
            if locked {
                store.locked.store(true, Ordering::SeqCst);
            }
            std::fs::write(dir.join("go"), "").unwrap();
        }
        let left = |phase: &Phase| matches!(phase, Phase::MemberLeft | Phase::MemberLeftDataKept);
        let started = Instant::now();
        while !phases.lock().unwrap().iter().any(left) {
            assert!(
                started.elapsed() < Duration::from_secs(20),
                "no member-left phase: {:?}",
                phases.lock().unwrap()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        // Longer than the first two restart delays (1 s, then 2 s): a timer retry would have started it again.
        std::thread::sleep(backoff(0) + backoff(1) + Duration::from_millis(500));
        let launches = lines(&dir.join("launches")).len();
        let token = store.value();
        let kept: &[&str] = if data_kept {
            &["/Users/fake/kept"]
        } else {
            &[]
        };
        assert_eq!(supervisor.kept(), kept, "kept folders");
        supervisor.shutdown();
        runner.join().unwrap();
        assert!(supervisor.kept().is_empty(), "kept folders after the stop");
        let phases = phases.lock().unwrap().clone();
        let expected: &[bool] = if token.is_none() { &[true] } else { &[] };
        assert_eq!(*unpaired.lock().unwrap(), expected, "desktop pairing");
        std::fs::remove_dir_all(&dir).unwrap();
        (phases, launches, token)
    }

    /// A Supervisor whose Bridge says that it runs and then ends at once, as one whose token the server refuses does.
    /// `starts(n)` waits for start number n.
    struct EndsAtOnce {
        dir: PathBuf,
        store: Arc<MemoryStore>,
        supervisor: Arc<Supervisor>,
        runner: std::thread::JoinHandle<()>,
    }

    impl EndsAtOnce {
        fn new(name: &str) -> Self {
            let dir = scratch(name);
            let node = dir.join("node");
            crate::tests::write_script(
                &node,
                &format!(
                    "#!/bin/sh\necho start >> '{}/launches'\nread token\necho 'BRIDGE_STATUS {{\"running\":0}}'\nexit 1\n",
                    dir.display()
                ),
            );
            let store = Arc::new(MemoryStore::new(Some(&"t".repeat(43)), true));
            let supervisor = Supervisor::new(Arc::new(|_| {}), store.clone(), Arc::new(|_| {}));
            let entry = Entry {
                script: "/app/bridge/bridge.mjs".into(),
                strip_types: false,
                node: NodeBinary::Bundled(node),
                codex: None,
                runtime: Some(dir.join("runtime")),
            };
            let runner = {
                let supervisor = supervisor.clone();
                std::thread::spawn(move || supervisor.run(entry, launch()))
            };
            Self {
                dir,
                store,
                supervisor,
                runner,
            }
        }

        fn starts(&self, count: usize) -> Instant {
            let began = Instant::now();
            while lines(&self.dir.join("launches")).len() < count {
                assert!(
                    began.elapsed() < Duration::from_secs(30),
                    "the Bridge was not started {count} times"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            Instant::now()
        }

        fn end(self) {
            self.supervisor.shutdown();
            self.runner.join().unwrap();
            std::fs::remove_dir_all(&self.dir).unwrap();
        }
    }

    #[test]
    fn a_bridge_that_ends_at_once_is_started_again_after_longer_and_longer_waits() {
        let bridge = EndsAtOnce::new("ends-at-once");
        let first = bridge.starts(1);
        let waited = bridge.starts(4) - first;
        bridge.end();
        // The first start is seen up to 20 ms late.
        let expected = backoff(0) + backoff(1) + backoff(2) - Duration::from_millis(200);
        assert!(waited >= expected, "the fourth start came after {waited:?}");
    }

    #[test]
    fn a_restart_the_app_asks_for_comes_at_once_and_the_waits_begin_again() {
        let bridge = EndsAtOnce::new("asked");
        bridge.starts(3);
        // The third Bridge has ended by now or is about to; the wait after it is 4 s, the one after the next would be 8 s.
        std::thread::sleep(Duration::from_millis(500));
        let asked = Instant::now();
        bridge.supervisor.restart();
        let waited = bridge.starts(5) - asked;
        bridge.end();
        assert!(
            waited < backoff(3),
            "two starts after asking took {waited:?}"
        );
    }

    /// The same while the loop waits for something else, here for a locked keychain.
    #[test]
    fn a_restart_the_app_asks_for_while_the_keychain_is_locked_begins_the_waits_again() {
        let bridge = EndsAtOnce::new("asked-locked");
        bridge.starts(3);
        // The third Bridge has its token already. The loop reads it again after 4 s; the next wait would be 8 s.
        bridge.store.locked.store(true, Ordering::SeqCst);
        let began = Instant::now();
        while bridge.supervisor.status().phase != Phase::KeychainUnreadable {
            assert!(
                began.elapsed() < Duration::from_secs(30),
                "the locked keychain was not noticed"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        bridge.store.locked.store(false, Ordering::SeqCst);
        let asked = Instant::now();
        bridge.supervisor.restart();
        let waited = bridge.starts(5) - asked;
        bridge.end();
        assert!(
            waited < backoff(3),
            "two starts after asking took {waited:?}"
        );
    }

    /// The app's own Supervisor hands a Bridge with Computer Use the way to the Agent's browser, and takes it
    /// away when that Bridge ends. Without Computer Use it is not even opened.
    #[test]
    fn each_bridge_gets_its_own_way_to_the_agents_browser_and_only_with_computer_use() {
        use crate::cua_host::CuaHost;
        for paired in [true, false] {
            let dir = scratch(if paired { "ab-paired" } else { "ab-alone" });
            let node = dir.join("node");
            // Once `go` is there this Bridge ends; the next start waits a second.
            crate::tests::write_script(
                &node,
                &format!(
                    "#!/bin/sh\nread token\nread identity\nread cua\nprintf '%s\\n' \"$cua\" >> '{0}/lines'\nwhile [ ! -f '{0}/go' ]; do sleep 0.05; done\nexit 3\n",
                    dir.display()
                ),
            );
            let store = Arc::new(MemoryStore::new(Some(&"t".repeat(43)), true));
            let supervisor = Supervisor::new(Arc::new(|_| {}), store, Arc::new(|_| {}));
            let entry = Entry {
                script: "/app/bridge/bridge.mjs".into(),
                strip_types: false,
                node: NodeBinary::Bundled(node),
                codex: None,
                runtime: Some(dir.join("runtime")),
            };
            let opened = Arc::new(Mutex::new(0));
            // A short path: the whole socket path must fit in 103 bytes.
            let sockets = PathBuf::from(format!("/tmp/br-ab-{}", std::process::id()));
            let _ = std::fs::create_dir(&sockets);
            let launch = ComputerUseLaunch {
                driver: Some("/no/cua-driver".into()),
                cua_dir: Some(sockets.join("cua")),
                agent_browser: {
                    let (opened, dir) = (opened.clone(), sockets.join("ab"));
                    Arc::new(move || {
                        *opened.lock().unwrap() += 1;
                        CuaHost::start(&dir, |_| {}).ok()
                    })
                },
                identity: Arc::new(move || paired.then(|| r#"{"bridge_id":"b"}"#.into())),
                ..launch()
            };
            let runner = {
                let supervisor = supervisor.clone();
                std::thread::spawn(move || supervisor.run(entry, launch))
            };
            let wait = |what: &str, done: &dyn Fn() -> bool| {
                let started = Instant::now();
                while !done() {
                    assert!(started.elapsed() < Duration::from_secs(20), "{what}");
                    std::thread::sleep(Duration::from_millis(20));
                }
            };
            wait("the Bridge never started", &|| {
                !lines(&dir.join("lines")).is_empty()
            });
            let line = lines(&dir.join("lines"))[0].clone();
            if paired {
                let line: serde_json::Value = serde_json::from_str(&line).unwrap();
                let browser = &line["agent_browser"];
                let socket = PathBuf::from(browser["socket"].as_str().unwrap());
                assert!(socket.exists());
                assert_ne!(browser["token"], line["token"]);
                assert_eq!(browser["token"].as_str().unwrap().len(), 64);
                std::fs::write(dir.join("go"), "").unwrap();
                wait("the socket outlived its Bridge", &|| !socket.exists());
            } else {
                assert_eq!(line, "");
                assert_eq!(*opened.lock().unwrap(), 0);
            }
            supervisor.shutdown();
            runner.join().unwrap();
            std::fs::remove_dir_all(&dir).unwrap();
            let _ = std::fs::remove_dir_all(&sockets);
        }
    }

    #[test]
    fn after_the_member_left_the_bridge_is_not_restarted_and_its_token_is_deleted() {
        let (phases, launches, token) = run_until_member_left("left", false, None, false);
        assert_eq!(launches, 1, "started again after leaving: {phases:?}");
        assert_eq!(
            token, None,
            "the revoked token must leave the store once the data is gone"
        );
        let at = phases
            .iter()
            .position(|phase| *phase == Phase::MemberLeft)
            .unwrap();
        assert_eq!(
            &phases[at..],
            &[Phase::MemberLeft, Phase::Stopped],
            "{phases:?}"
        );
        assert!(!phases.contains(&Phase::Restarting), "{phases:?}");
    }

    #[test]
    fn when_some_data_was_kept_the_token_stays_for_the_retry_and_there_is_still_no_restart() {
        let (phases, launches, token) = run_until_member_left("left-kept", true, None, false);
        assert_eq!(launches, 1, "started again after leaving: {phases:?}");
        assert_eq!(
            token,
            Some("t".repeat(43)),
            "the next launch needs the token to retry the deletion"
        );
        let at = phases
            .iter()
            .position(|phase| *phase == Phase::MemberLeftDataKept)
            .unwrap();
        assert_eq!(
            &phases[at..],
            &[Phase::MemberLeftDataKept, Phase::Stopped],
            "{phases:?}"
        );
        assert!(!phases.contains(&Phase::Restarting), "{phases:?}");
    }

    struct Unpairing {
        dir: PathBuf,
        store: Arc<MemoryStore>,
        supervisor: Arc<Supervisor>,
        runner: std::thread::JoinHandle<()>,
    }

    impl Unpairing {
        fn start(name: &str, token: Option<&str>, exit: Option<u8>) -> Self {
            let dir = scratch(name);
            let node = dir.join("node");
            if let Some(exit) = exit {
                crate::tests::write_script(
                    &node,
                    &format!(
                        "#!/bin/sh\ncase \"$*\" in *' user-mcp forget') echo forget >> '{0}/runs'; exit {exit};; esac\n\
                         trap \"echo stop >> '{0}/runs'; exit 0\" TERM\necho start >> '{0}/runs'\n\
                         while :; do sleep 0.05; done\n",
                        dir.display()
                    ),
                );
            }
            let store = Arc::new(MemoryStore::new(token, true));
            let supervisor = Supervisor::new(Arc::new(|_| {}), store.clone(), Arc::new(|_| {}));
            let entry = Entry {
                script: "/app/bridge/bridge.mjs".into(),
                strip_types: false,
                node: NodeBinary::Bundled(node),
                codex: None,
                runtime: Some(dir.join("runtime")),
            };
            let runner = {
                let supervisor = supervisor.clone();
                std::thread::spawn(move || supervisor.run(entry, launch()))
            };
            Self {
                dir,
                store,
                supervisor,
                runner,
            }
        }

        /// Waits until the fake has noted `runs` and the loop says `status`, and nothing follows on its own.
        fn expect(&self, runs: &[&str], status: BridgeStatus) {
            let started = Instant::now();
            let now = || (lines(&self.dir.join("runs")), self.supervisor.status());
            let runs: Vec<String> = runs.iter().map(|run| run.to_string()).collect();
            while now() != (runs.clone(), status) {
                assert!(
                    started.elapsed() < Duration::from_secs(20),
                    "expected {runs:?} and {status:?}, got {:?}",
                    now()
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            std::thread::sleep(Duration::from_millis(300));
            assert_eq!(lines(&self.dir.join("runs")), runs);
        }

        fn end(self) {
            self.supervisor.shutdown();
            self.runner.join().unwrap();
            std::fs::remove_dir_all(&self.dir).unwrap();
        }
    }

    fn status(phase: Phase, keys_left: bool) -> BridgeStatus {
        BridgeStatus {
            phase,
            running: 0,
            keys_left,
            work_may_run: false,
        }
    }

    /// A Supervisor whose Bridges say what the test gives them to say. Bridge number n runs until the test ends it, or
    /// until it is asked to stop: then it first says its last words.
    struct Telling {
        dir: PathBuf,
        store: Arc<MemoryStore>,
        supervisor: Arc<Supervisor>,
        runner: std::thread::JoinHandle<()>,
        shown: Arc<Mutex<Vec<BridgeStatus>>>,
    }

    impl Telling {
        fn start(name: &str) -> Self {
            let dir = scratch(name);
            let node = dir.join("node");
            crate::tests::write_script(
                &node,
                &format!(
                    "#!/bin/sh\ncase \"$*\" in *' user-mcp forget') exit 0;; esac\ncd '{}' || exit 9\nread token\n\
                     echo start >> launches\nn=$(($(wc -l < launches)))\n\
                     trap 'if [ -f \"last-$n\" ]; then cat \"last-$n\"; fi; exit 0' TERM\n\
                     while [ ! -f \"end-$n\" ]; do\n\
                     if [ -f \"say-$n\" ]; then mv \"say-$n\" said; cat said; fi\nsleep 0.05\ndone\nexit 1\n",
                    dir.display()
                ),
            );
            let store = Arc::new(MemoryStore::new(Some(&"t".repeat(43)), true));
            let shown = Arc::new(Mutex::new(Vec::<BridgeStatus>::new()));
            let seen = shown.clone();
            let supervisor = Supervisor::new(
                Arc::new(move |status: BridgeStatus| seen.lock().unwrap().push(status)),
                store.clone(),
                Arc::new(|_| {}),
            );
            let entry = Entry {
                script: "/app/bridge/bridge.mjs".into(),
                strip_types: false,
                node: NodeBinary::Bundled(node),
                codex: None,
                runtime: Some(dir.join("runtime")),
            };
            let runner = {
                let supervisor = supervisor.clone();
                std::thread::spawn(move || supervisor.run(entry, launch()))
            };
            Self {
                dir,
                store,
                supervisor,
                runner,
                shown,
            }
        }

        /// Whole at once: the script never sees half a line.
        fn put(&self, name: &str, json: &str) {
            let draft = self.dir.join("draft");
            std::fs::write(&draft, format!("BRIDGE_STATUS {json}\n")).unwrap();
            std::fs::rename(&draft, self.dir.join(name)).unwrap();
        }

        /// Waits until the app shows this phase and number of tasks, and says whether it then tells of work that may
        /// still be running. Each line of a test has its own number, so the answer is the one to that line.
        fn told(&self, phase: Phase, running: usize) -> bool {
            let began = Instant::now();
            loop {
                let now = self.supervisor.status();
                if (now.phase, now.running) == (phase, running) {
                    return now.work_may_run;
                }
                assert!(
                    began.elapsed() < Duration::from_secs(30),
                    "expected {phase:?} with {running}, got {now:?}"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        /// Bridge number `bridge` says this line, which has `running` tasks.
        fn say(&self, bridge: usize, running: usize, json: &str) -> bool {
            self.put(&format!("say-{bridge}"), json);
            self.told(Phase::Running, running)
        }

        fn end(self) {
            self.supervisor.shutdown();
            self.runner.join().unwrap();
            std::fs::remove_dir_all(&self.dir).unwrap();
        }
    }

    #[test]
    fn work_that_may_still_run_is_told_until_the_server_accepts_the_pairing_again() {
        let mac = Telling::start("work-told");
        // The Bridge has lost the server, no more: nothing is told.
        assert!(!mac.say(1, 1, r#"{"running":1,"unfinished":true}"#));
        assert!(mac.say(
            1,
            2,
            r#"{"running":2,"unfinished":true,"pairing_rejected":true}"#
        ));
        // A line that has only the number of tasks takes nothing back.
        assert!(mac.say(1, 3, r#"{"running":3}"#));
        mac.shown.lock().unwrap().clear();
        std::fs::write(mac.dir.join("end-1"), "").unwrap();
        // The next Bridge runs and has not asked the server yet.
        assert!(mac.say(2, 4, r#"{"running":4}"#));
        let shown = mac.shown.lock().unwrap().clone();
        for phase in [Phase::Restarting, Phase::Starting, Phase::Running] {
            assert!(shown.iter().any(|now| now.phase == phase), "{shown:?}");
        }
        assert!(shown.iter().all(|now| now.work_may_run), "{shown:?}");
        assert!(!mac.say(2, 5, r#"{"running":5,"pairing_rejected":false}"#));
        mac.end();
    }

    #[test]
    fn the_folder_in_the_way_is_told_only_when_asked_for_and_only_while_that_bridge_runs() {
        const BLOCKED: &str = r#"{"blocked_folder":{"why":"git","path":"/Users/fake/in-the-way"}}"#;
        // The number of tasks on the line after it says when the app has read both.
        let then =
            |line: &str, running: usize| format!("{line}\nBRIDGE_STATUS {{\"running\":{running}}}");
        let mac = Telling::start("folder-in-the-way");
        mac.say(1, 1, &then(BLOCKED, 1));
        let blocked = Some(BlockedFolder {
            why: "git".to_owned(),
            path: "/Users/fake/in-the-way".to_owned(),
        });
        assert_eq!(mac.supervisor.blocked(), blocked);
        // Every page of the app may read the status, the page of the server too.
        let status = serde_json::to_string(&mac.supervisor.status()).unwrap();
        assert!(!status.contains("in-the-way"), "{status}");
        let shown = serde_json::to_string(&*mac.shown.lock().unwrap()).unwrap();
        assert!(!shown.contains("in-the-way"), "{shown}");
        mac.say(1, 2, r#"{"running":2}"#);
        assert_eq!(mac.supervisor.blocked(), blocked);
        mac.say(1, 3, &then(r#"{"blocked_folder":null}"#, 3));
        assert_eq!(mac.supervisor.blocked(), None);

        mac.say(1, 4, &then(BLOCKED, 4));
        assert_eq!(mac.supervisor.blocked(), blocked);
        std::fs::write(mac.dir.join("end-1"), "").unwrap();
        // The next Bridge has said nothing of a folder.
        mac.say(2, 5, r#"{"running":5}"#);
        assert_eq!(mac.supervisor.blocked(), None);
        mac.end();
    }

    #[test]
    fn a_refused_pairing_with_no_word_of_local_work_counts_as_work_that_may_still_run() {
        let mac = Telling::start("work-no-word");
        assert!(mac.say(1, 1, r#"{"running":1,"pairing_rejected":true}"#));
        assert!(!mac.say(
            1,
            2,
            r#"{"running":2,"unfinished":false,"pairing_rejected":true}"#
        ));
        mac.end();
    }

    #[test]
    fn a_bridge_that_ends_without_a_refusal_tells_of_no_work() {
        let mac = Telling::start("work-crashed");
        assert!(!mac.say(1, 1, r#"{"running":1,"unfinished":true}"#));
        std::fs::write(mac.dir.join("end-1"), "").unwrap();
        assert!(!mac.say(2, 2, r#"{"running":2,"unfinished":true}"#));
        mac.end();
    }

    #[test]
    fn unpairing_does_not_hide_the_work_that_may_still_run_and_a_new_pairing_does() {
        let refused = |running: usize| {
            format!(r#"{{"running":{running},"unfinished":true,"pairing_rejected":true}}"#)
        };
        // Told before the person unpairs, or only by the last words of the Bridge that unpairing stops.
        for (name, before) in [("work-unpaired", true), ("work-last-words", false)] {
            let mac = Telling::start(name);
            if before {
                assert!(mac.say(1, 1, &refused(1)));
            } else {
                assert!(!mac.say(1, 1, r#"{"running":1}"#));
                mac.put("last-1", &refused(0));
            }
            assert!(delete_token(mac.store.as_ref()));
            mac.supervisor.restart_without_keys();
            assert!(mac.told(Phase::NotPaired, 0), "{name}");
            assert!(save_token(mac.store.as_ref(), &"n".repeat(43)).is_ok());
            mac.supervisor.restart();
            assert!(!mac.say(2, 2, r#"{"running":2}"#), "{name}");
            mac.end();
        }
    }

    #[test]
    fn a_bridge_whose_pairing_was_replaced_says_nothing_of_the_new_one() {
        let mac = Telling::start("work-replaced");
        assert!(!mac.say(1, 1, r#"{"running":1}"#));
        assert!(save_token(mac.store.as_ref(), &"n".repeat(43)).is_ok());
        assert!(!mac.say(
            1,
            2,
            r#"{"running":2,"unfinished":true,"pairing_rejected":true}"#
        ));
        mac.end();
    }

    #[test]
    fn unpairing_stops_the_bridge_then_deletes_the_keys() {
        let token = "t".repeat(43);
        for (name, exit, keys_left) in [("keys-gone", 0, false), ("keys-refused", 1, true)] {
            let mac = Unpairing::start(name, Some(&token), Some(exit));
            mac.expect(&["start"], status(Phase::Running, false));
            assert!(delete_token(mac.store.as_ref()));
            mac.supervisor.restart_without_keys();
            // Keys that the keychain did not let go never keep this Mac paired; the person is told.
            mac.expect(
                &["start", "stop", "forget"],
                status(Phase::NotPaired, keys_left),
            );
            // Pairing again starts a Bridge, which tries the keys itself.
            assert!(save_token(mac.store.as_ref(), &token).is_ok());
            mac.supervisor.restart();
            mac.expect(
                &["start", "stop", "forget", "start"],
                status(Phase::Running, false),
            );
            mac.end();
        }
    }

    #[test]
    fn a_new_pairing_saved_at_once_does_not_skip_the_keys() {
        let mac = Unpairing::start("keys-repaired", Some(&"t".repeat(43)), Some(0));
        mac.expect(&["start"], status(Phase::Running, false));
        assert!(save_token(mac.store.as_ref(), &"n".repeat(43)).is_ok());
        mac.supervisor.restart_without_keys();
        mac.expect(
            &["start", "stop", "forget", "start"],
            status(Phase::Running, false),
        );
        mac.end();
    }

    #[test]
    fn an_app_that_is_not_paired_tries_the_keys_once_when_it_starts() {
        let mac = Unpairing::start("keys-next-start", None, Some(1));
        mac.expect(&["forget"], status(Phase::NotPaired, true));
        mac.supervisor.restart();
        mac.expect(&["forget"], status(Phase::NotPaired, true));
        mac.end();
    }

    #[test]
    fn keys_that_could_not_be_tried_are_told_only_after_unpairing() {
        // No Node: nothing can run.
        let mac = Unpairing::start("keys-no-node", None, None);
        mac.expect(&[], status(Phase::NotPaired, false));
        mac.supervisor.restart_without_keys();
        mac.expect(&[], status(Phase::NotPaired, true));
        mac.end();
    }

    #[test]
    fn deleting_the_keys_has_a_time_limit_and_needs_the_bundled_bridge() {
        let dir = scratch("keys-limit");
        let node = dir.join("node");
        crate::tests::write_script(&node, "#!/bin/sh\nexec sleep 60\n");
        let entry = Entry {
            script: dir.join("bridge.mjs"),
            strip_types: false,
            node: NodeBinary::Bundled(node),
            codex: None,
            runtime: Some(dir.join("runtime")),
        };
        let started = Instant::now();
        let limit = Duration::from_millis(300);
        assert_eq!(forget_user_mcp(&entry, true, "", limit), None);
        assert!(started.elapsed() < Duration::from_secs(20));
        std::fs::write(&entry.script, b"// Bundled Bridge fixture\n").unwrap();
        let prepared = |pin: &str, runtime: &str| {
            let runtime = dir.join(runtime);
            let entry = Entry {
                runtime: Some(runtime.clone()),
                ..entry.clone()
            };
            let _ = forget_user_mcp(&entry, false, pin, limit);
            runtime.exists()
        };
        let pin = crate::runtime::sha256_file(&entry.script).unwrap();
        assert!(prepared(&pin, "its-own"));
        assert!(!prepared(&"00".repeat(32), "another"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A Bridge that starts a program, as the SDK starts Claude, and then does `rest`. The program takes a moment to end
    /// when it is told to. All of them note what they do in `runs`.
    fn bridge_with_a_program(dir: &Path, rest: &str) -> PathBuf {
        let node = dir.join("node");
        crate::tests::write_script(
            &node,
            &format!(
                "#!/bin/sh\ncd '{}' || exit 1\necho bridge >> runs\n\
                 (\n\
                 trap 'echo told >> runs; sleep 0.5; echo ended >> runs; exit' TERM\n\
                 : > ready\nsleep 20 & wait\n\
                 ) < /dev/null > /dev/null 2>&1 &\n\
                 until [ -e ready ]; do sleep 0.02; done\nrm ready\n{rest}\n",
                dir.display()
            ),
        );
        node
    }

    fn entry_of(dir: &Path, node: PathBuf) -> Entry {
        Entry {
            script: "/app/bridge/bridge.mjs".into(),
            strip_types: false,
            node: NodeBinary::Bundled(node),
            codex: None,
            runtime: Some(dir.join("runtime")),
        }
    }

    /// Runs that Bridge as the app does. Returns once `runs` begins with `first`.
    fn run_with_a_program(
        dir: &Path,
        launch: ComputerUseLaunch,
        rest: &str,
        first: &[&str],
    ) -> (Arc<Supervisor>, std::thread::JoinHandle<()>) {
        let entry = entry_of(dir, bridge_with_a_program(dir, rest));
        let store = Arc::new(MemoryStore::new(Some(&"t".repeat(43)), true));
        let supervisor = Supervisor::new(Arc::new(|_| {}), store, Arc::new(|_| {}));
        let runner = {
            let supervisor = supervisor.clone();
            std::thread::spawn(move || supervisor.run(entry, launch))
        };
        let started = Instant::now();
        while lines(&dir.join("runs")).len() < first.len() {
            assert!(started.elapsed() < Duration::from_secs(30), "{first:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(lines(&dir.join("runs"))[..first.len()], *first);
        (supervisor, runner)
    }

    #[test]
    fn what_a_bridge_started_has_ended_before_the_next_bridge_starts() {
        for (name, end) in [("exits", "exit 1"), ("killed", "kill -KILL $$")] {
            let dir = scratch(&format!("program-{name}"));
            let first = ["bridge", "told", "ended", "bridge"];
            let (supervisor, runner) = run_with_a_program(&dir, launch(), end, &first);
            supervisor.shutdown();
            runner.join().unwrap();
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[test]
    fn quitting_lets_the_bridge_finish_and_then_ends_what_it_started() {
        let dir = scratch("program-quit");
        let rest = "trap 'sleep 1; echo released >> runs; exit 0' TERM\necho waits >> runs\n\
                    while :; do sleep 0.05; done";
        let first = ["bridge", "waits"];
        let (supervisor, runner) = run_with_a_program(&dir, launch(), rest, &first);
        let started = Instant::now();
        supervisor.shutdown();
        let took = started.elapsed();
        let runs = lines(&dir.join("runs"));
        assert_eq!(runs, ["bridge", "waits", "released", "told", "ended"]);
        // A Bridge that runs is there at once: quitting waits up to five seconds for one that is just being started.
        assert!(took < Duration::from_secs(5), "{took:?}");
        runner.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Linux has no number that finds them (descendants.rs).
    #[cfg(target_os = "macos")]
    #[test]
    fn quitting_ends_what_a_program_that_the_bridge_ended_itself_left() {
        let dir = scratch("program-left");
        // As Claude and a command it runs: the command has a group of its own.
        let claude = "set -m\n\
                      (trap 'echo left told >> runs; exit' TERM; echo left >> runs; sleep 20 & wait) &\n\
                      wait\n";
        std::fs::write(dir.join("claude"), claude).unwrap();
        let rest = "sh claude < /dev/null > /dev/null 2>&1 &\nclaude=$!\n\
                    trap 'kill -KILL $claude; wait $claude; exit 0' TERM\n\
                    until grep -q left runs; do sleep 0.02; done\necho waits >> runs\n\
                    while :; do sleep 0.05; done";
        let first = ["bridge", "left", "waits"];
        let (supervisor, runner) = run_with_a_program(&dir, launch(), rest, &first);
        supervisor.shutdown();
        let runs = lines(&dir.join("runs"));
        assert!(runs.iter().any(|line| line == "left told"), "{runs:?}");
        runner.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn quitting_ends_what_a_bridge_that_does_not_end_started() {
        let dir = scratch("program-stuck");
        let rest = "trap '' TERM\necho waits >> runs\nwhile :; do sleep 0.05; done";
        let first = ["bridge", "waits"];
        let (supervisor, runner) = run_with_a_program(&dir, launch(), rest, &first);
        let started = Instant::now();
        supervisor.shutdown();
        let took = started.elapsed();
        let runs = lines(&dir.join("runs"));
        assert_eq!(runs, ["bridge", "waits", "told", "ended"]);
        // The Bridge itself still gets its five seconds.
        assert!(took >= Duration::from_secs(5), "{took:?}");
        runner.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn quitting_just_after_the_bridge_ended_waits_for_what_it_started() {
        let dir = scratch("program-late-quit");
        let first = ["bridge", "told"];
        let (supervisor, runner) = run_with_a_program(&dir, launch(), "exit 1", &first);
        supervisor.shutdown();
        assert_eq!(lines(&dir.join("runs")), ["bridge", "told", "ended"]);
        runner.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn quitting_while_the_bridge_is_being_started_ends_it_too() {
        let dir = scratch("program-early-quit");
        // The app reads the pairing's identity after the start and before the Bridge gets its token. This Bridge says so
        // when it still gets one, and does not end when asked, so that it has the time to.
        let slow = ComputerUseLaunch {
            identity: Arc::new(|| {
                std::thread::sleep(Duration::from_secs(2));
                None
            }),
            ..launch()
        };
        let rest = "trap '' TERM\necho waits >> runs\n\
                    read -r token && echo token >> runs\nsleep 20";
        let (supervisor, runner) = run_with_a_program(&dir, slow, rest, &["bridge", "waits"]);
        supervisor.shutdown();
        assert_eq!(
            lines(&dir.join("runs")),
            ["bridge", "waits", "told", "ended"]
        );
        runner.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_refused_bridge_and_one_over_its_time_limit_end_what_they_started() {
        let dir = scratch("program-refused");
        let rest = "echo waits >> runs\nsleep 20";
        let node = bridge_with_a_program(&dir, rest);
        // The copy that forget_user_mcp runs, made early: Linux refuses to run a file that is open for writing, and what
        // another test starts during the copy has it open for a moment.
        crate::runtime::install(&node, "node", &dir.join("runtime")).unwrap();
        let runs = dir.join("runs");
        // A real start is suspended until it is admitted. This one runs already, so there is something to end.
        let mut start = super::bridge_launch(&node);
        start.env = super::engine_env_vars();
        start.suspended = false;
        let child = crate::spawn::spawn(start).unwrap();
        let started = Instant::now();
        while lines(&runs).len() < 2 {
            assert!(started.elapsed() < Duration::from_secs(20));
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(admit(child, Some("another"), &|_, _| false).is_err());
        assert_eq!(lines(&runs), ["bridge", "waits", "told", "ended"]);

        std::fs::remove_file(&runs).unwrap();
        let entry = entry_of(&dir, node);
        let limit = Duration::from_secs(3);
        assert_eq!(forget_user_mcp(&entry, true, "", limit), None);
        assert_eq!(lines(&runs), ["bridge", "waits", "told", "ended"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn member_left_with_an_unreadable_keychain_deletes_no_token() {
        let (phases, launches, token) = run_until_member_left("left-locked", false, None, true);
        assert_eq!(launches, 1, "{phases:?}");
        assert_eq!(
            token,
            Some("t".repeat(43)),
            "an unreadable keychain must keep its token"
        );
        assert!(phases.contains(&Phase::MemberLeft), "{phases:?}");
    }

    #[test]
    fn set_server_moves_the_next_bridge_to_the_new_api_and_web() {
        let dir = scratch("set-server");
        let node = dir.join("node");
        crate::tests::write_script(
            &node,
            &format!(
                "#!/bin/sh\necho \"$*\" >> '{}/launches'\nread token\nexec sleep 30\n",
                dir.display()
            ),
        );
        let store = Arc::new(MemoryStore::new(Some(&"t".repeat(43)), true));
        let supervisor = Supervisor::new(Arc::new(|_| {}), store, Arc::new(|_| {}));
        supervisor.set_server(
            Some("https://old.example.test".into()),
            Some("https://old-web.example.test".into()),
        );
        let entry = Entry {
            script: "/app/bridge/bridge.mjs".into(),
            strip_types: false,
            node: NodeBinary::Bundled(node.clone()),
            codex: None,
            runtime: Some(dir.join("runtime")),
        };
        let runner = {
            let supervisor = supervisor.clone();
            std::thread::spawn(move || supervisor.run(entry, launch()))
        };
        let launched = |count: usize| {
            let started = Instant::now();
            loop {
                let seen = lines(&dir.join("launches"));
                if seen.len() >= count {
                    return seen;
                }
                assert!(
                    started.elapsed() < Duration::from_secs(20),
                    "launch {count} never came: {seen:?}"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let first = launched(1);
        assert!(
            first[0].contains("--api https://old.example.test --web https://old-web.example.test"),
            "{first:?}"
        );
        supervisor.set_server(
            Some("https://new.example.test".into()),
            Some("https://new-web.example.test".into()),
        );
        supervisor.restart();
        let second = launched(2);
        supervisor.shutdown();
        runner.join().unwrap();
        assert!(
            second[1].contains("--api https://new.example.test --web https://new-web.example.test"),
            "{second:?}"
        );
        assert!(!second[1].contains("old"), "{second:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn member_left_deletes_only_the_token_that_bridge_was_given() {
        let fresh = "n".repeat(43);
        let (phases, launches, token) =
            run_until_member_left("left-repaired", false, Some(&fresh), false);
        assert_eq!(launches, 1, "{phases:?}");
        assert_eq!(
            token,
            Some(fresh),
            "the new pairing must survive the old Bridge's member_left"
        );
        assert!(phases.contains(&Phase::MemberLeft), "{phases:?}");
    }
}
