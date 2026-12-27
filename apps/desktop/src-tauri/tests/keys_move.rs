//! How the app moves its keys out of the login keychain (src/keys.rs move_token, move_kind, move_at_start), reads and
//! deletes them while the move is not done (HelperTokens, AndOldKeys), and answers the Bridge's keys requests only with this start's line key (bridge_answer), with the helper and the old
//! places in memory: no keychain is touched.
//!
//! It brings its own main function and prints "✓ name" or "✖ name" for each check, also to the file
//! WINDOW_TEST_REPORT names (scripts/mutation-check.mjs reads that one), so a patch to src/keys.rs can be named here.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{channel, Receiver, Sender},
        Arc, Mutex,
    },
    time::Duration,
};

/// What keys.rs needs of the app's bridge module, and no more.
#[allow(dead_code)]
mod bridge {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct Unreadable;

    pub trait TokenStore: Send + Sync {
        fn load(&self) -> Result<Option<String>, Unreadable>;
        fn store(&self, token: &str) -> bool;
        fn remove(&self);
    }

    #[derive(Default)]
    pub struct Keychain {
        _nothing: (),
    }

    impl Keychain {
        pub fn find(&self) -> Result<Option<String>, Unreadable> {
            Err(Unreadable)
        }
        pub fn delete_item(&self) {}
    }

    impl TokenStore for Keychain {
        fn load(&self) -> Result<Option<String>, Unreadable> {
            Err(Unreadable)
        }
        fn store(&self, _: &str) -> bool {
            false
        }
        fn remove(&self) {}
    }
}

#[allow(dead_code)]
#[path = "../src/bridge_lines.rs"]
mod bridge_lines;

#[allow(dead_code)]
#[path = "../src/keys.rs"]
mod keys;

use bridge::{TokenStore, Unreadable};
use keys::{
    answer_and_free, bridge_answer, busy_answer, listed_accounts, move_at_start, move_kind,
    move_token, AndOldKeys, Answer, HelperTokens, Keys, Kind, Move, OldItems, OldPlace, OldPlaces,
    Request, BRIDGE_KEYS_LINE_MAX, BRIDGE_KEYS_PREFIX, DUMP_MAX, MOST_MOVE_TRIES,
    OLD_USER_MCP_SERVICE,
};

/// Each kind's items, by account.
type Items = Arc<Mutex<HashMap<(&'static str, String), Vec<u8>>>>;

/// The helper's keys in memory, as the helper answers: the Claude API key is never read out.
/// `lands` false: a store says ok but keeps nothing.
#[derive(Clone)]
struct Helper {
    items: Items,
    asked: Arc<Mutex<Vec<String>>>,
    lands: bool,
}

impl Helper {
    fn new() -> Self {
        Self {
            items: Arc::default(),
            asked: Arc::default(),
            lands: true,
        }
    }
    fn holds(&self, kind: Kind, account: &str) -> Option<Vec<u8>> {
        self.items
            .lock()
            .unwrap()
            .get(&(kind.word(), account.to_string()))
            .cloned()
    }
    fn put(&self, kind: Kind, account: &str, value: &str) {
        self.items.lock().unwrap().insert(
            (kind.word(), account.to_string()),
            value.as_bytes().to_vec(),
        );
    }
    fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }
}

impl Keys for Helper {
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
            .push(format!("{op} {} {account}", kind.word()));
        let mut items = self.items.lock().unwrap();
        let key = (kind.word(), account.to_string());
        match request {
            Request::Read if kind == Kind::ClaudeApiKey => Answer::Failed,
            Request::Read => items
                .get(&key)
                .map_or(Answer::None, |value| Answer::Value(value.clone())),
            Request::Same(value) => match items.get(&key) {
                Some(kept) if kept == value => Answer::Same,
                Some(_) => Answer::Differ,
                None => Answer::None,
            },
            Request::Store(value) => {
                if self.lands {
                    items.insert(key, value.to_vec());
                }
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

/// The old pairing token in memory; `stuck` keeps it after a delete, `locked` reads and deletes nothing. Counts its
/// reads.
#[derive(Default)]
struct OldToken {
    token: Mutex<Option<String>>,
    reads: Mutex<u32>,
    stuck: bool,
    locked: Mutex<bool>,
}

impl OldToken {
    fn holding(token: &str) -> Self {
        Self {
            token: Mutex::new(Some(token.into())),
            ..Self::default()
        }
    }
    fn held(&self) -> Option<String> {
        self.token.lock().unwrap().clone()
    }
}

impl OldPlace for OldToken {
    fn read(&self) -> Result<Option<String>, Unreadable> {
        *self.reads.lock().unwrap() += 1;
        if *self.locked.lock().unwrap() {
            return Err(Unreadable);
        }
        Ok(self.held())
    }
    fn delete(&self) {
        if !self.stuck && !*self.locked.lock().unwrap() {
            *self.token.lock().unwrap() = None;
        }
    }
}

impl OldPlace for &OldToken {
    fn read(&self) -> Result<Option<String>, Unreadable> {
        (**self).read()
    }
    fn delete(&self) {
        (**self).delete();
    }
}

/// An old token whose first read says that it has the token, then waits until a delete ended, half a second at most.
struct SlowOld {
    token: OldToken,
    read: Mutex<Option<Sender<()>>>,
    deleted: Mutex<Receiver<()>>,
}

impl OldPlace for SlowOld {
    fn read(&self) -> Result<Option<String>, Unreadable> {
        let token = self.token.read();
        let first = self.read.lock().unwrap().take();
        if let Some(read) = first {
            let _ = read.send(());
            let ended = self.deleted.lock().unwrap();
            let _ = ended.recv_timeout(Duration::from_millis(500));
        }
        token
    }
    fn delete(&self) {
        self.token.delete();
    }
}

/// One old service in memory, every account; `stuck` keeps items after a delete, `locked` reads and deletes nothing.
#[derive(Default)]
struct OldService {
    items: Mutex<BTreeMap<String, Vec<u8>>>,
    stuck: bool,
    locked: bool,
}

impl OldService {
    fn holding(items: &[(&str, &str)]) -> Self {
        let old = Self::default();
        for (account, value) in items {
            old.items
                .lock()
                .unwrap()
                .insert(account.to_string(), value.as_bytes().to_vec());
        }
        old
    }
    fn held(&self, account: &str) -> Option<Vec<u8>> {
        self.items.lock().unwrap().get(account).cloned()
    }
}

impl OldItems for OldService {
    fn accounts(&self) -> Result<Vec<Option<String>>, Unreadable> {
        if self.locked {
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
        if self.locked {
            return Err(Unreadable);
        }
        Ok(self.held(account))
    }
    fn delete(&self, account: &str) {
        if !self.stuck && !self.locked {
            self.items.lock().unwrap().remove(account);
        }
    }
}

impl OldItems for &OldService {
    fn accounts(&self) -> Result<Vec<Option<String>>, Unreadable> {
        (**self).accounts()
    }
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, Unreadable> {
        (**self).read(account)
    }
    fn delete(&self, account: &str) {
        (**self).delete(account);
    }
}

/// An old service whose accounts come from a `security dump-keychain` list, as the app's own does.
struct Listed {
    dump: Vec<u8>,
    items: OldService,
}

impl OldItems for Listed {
    fn accounts(&self) -> Result<Vec<Option<String>>, Unreadable> {
        listed_accounts(&self.dump, OLD_USER_MCP_SERVICE)
    }
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, Unreadable> {
        self.items.read(account)
    }
    fn delete(&self, account: &str) {
        self.items.delete(account);
    }
}

/// One generic password in `security dump-keychain`'s list: its names only.
fn listed_item(service: &str, account: &str) -> String {
    format!("keychain: \"/x/login.keychain-db\"\nversion: 512\nclass: \"genp\"\nattributes:\n    \"acct\"<blob>=\"{account}\"\n    \"svce\"<blob>=\"{service}\"\n")
}

fn marked(helper: &Helper, kind: Kind) -> bool {
    helper.holds(Kind::Moved, kind.word()).is_some()
}

fn check(name: &str, passed: bool, lines: &mut Vec<String>) {
    let line = format!("{} {name}\n", if passed { "✓" } else { "✖" });
    print!("{line}");
    lines.push(line);
}

/// The fake keys the child run moves; none may show in what it prints.
const SECRETS: [&str; 4] = [
    "pairing-token-fake-secret",
    "sk-ant-api03-T3stOnlySecretKey",
    "sk-ant-api03-T3stOnlySecretOther",
    "mcp-fake-secret-value",
];

/// Started again as its own child: every kind of move, done, differing and stuck, so all it prints can be read.
fn child_run(dir: &std::path::Path) {
    let helper = Helper::new();
    helper.put(Kind::ClaudeApiKey, "work", SECRETS[2]);
    let token = OldToken::holding(SECRETS[0]);
    let api_keys = OldService::holding(&[("default", SECRETS[1]), ("work", SECRETS[1])]);
    let mcp = OldService {
        stuck: true,
        ..OldService::holding(&[("github.token", SECRETS[3])])
    };
    let places = OldPlaces {
        token: &token,
        api_key: &api_keys,
        user_mcp: &mcp,
    };
    let tries = dir.join("child-tries");
    for _ in 0..2 {
        let _ = move_at_start(&helper, &places, &tries);
    }
}

/// The pairing token, read and deleted while its move is not done.
fn token_until_moved(token: &str, lines: &mut Vec<String>) {
    let here = |helper: &Helper| helper.holds(Kind::BridgeToken, "default");
    let kept = Some(token.as_bytes().to_vec());

    let helper = Helper::new();
    let old = OldToken {
        locked: Mutex::new(true),
        ..OldToken::holding(token)
    };
    let store = HelperTokens::new(helper.clone(), &old);
    check(
        "a token the old place cannot give yet is not taken as no token",
        store.load() == Err(Unreadable) && here(&helper).is_none(),
        lines,
    );
    store.remove();
    check(
        "a token the old place cannot give is not said to be deleted",
        store.load() == Err(Unreadable) && old.held().as_deref() == Some(token),
        lines,
    );
    *old.locked.lock().unwrap() = false;
    check(
        "once the old place can be read the token moves at the next read",
        store.load() == Ok(Some(token.into()))
            && here(&helper) == kept
            && old.held().is_none()
            && marked(&helper, Kind::BridgeToken),
        lines,
    );

    let helper = Helper::new();
    let old = OldToken::default();
    check(
        "no token in either place is no token",
        HelperTokens::new(helper.clone(), &old).load() == Ok(None)
            && marked(&helper, Kind::BridgeToken),
        lines,
    );

    let helper = Helper::new();
    helper.put(Kind::BridgeToken, "default", "pairing-token-fake-0002");
    let old = OldToken::holding(token);
    let store = HelperTokens::new(helper.clone(), &old);
    store.remove();
    check(
        "a token deleted before it moved does not come back at the next start",
        old.held().is_none()
            && move_token(&helper, &old) == Move::Done
            && here(&helper).is_none()
            && store.load() == Ok(None),
        lines,
    );

    let helper = Helper::new();
    helper.put(Kind::BridgeToken, "default", token);
    let old = OldToken {
        stuck: true,
        ..OldToken::holding(token)
    };
    let store = HelperTokens::new(helper.clone(), &old);
    store.remove();
    check(
        "while the old token will not go the token still reads back",
        store.load() == Ok(Some(token.into())) && !marked(&helper, Kind::BridgeToken),
        lines,
    );

    let helper = Helper::new();
    let _ = move_token(&helper, &OldToken::holding(token));
    let planted = OldToken::holding("planted-by-another-program");
    let store = HelperTokens::new(helper.clone(), &planted);
    let read = store.load();
    store.remove();
    check(
        "after the mark reading and deleting leave the old place alone",
        read == Ok(Some(token.into()))
            && store.load() == Ok(None)
            && *planted.reads.lock().unwrap() == 0
            && planted.held().is_some(),
        lines,
    );

    // The Bridge reads the token on its own thread while the person unpairs.
    let helper = Helper::new();
    let (read, reading) = channel();
    let (deleted, ended) = channel();
    let store = Arc::new(HelperTokens::new(
        helper.clone(),
        SlowOld {
            token: OldToken::holding(token),
            read: Mutex::new(Some(read)),
            deleted: Mutex::new(ended),
        },
    ));
    let loading = {
        let store = store.clone();
        std::thread::spawn(move || store.load())
    };
    let started = reading.recv_timeout(Duration::from_secs(5)).is_ok();
    store.remove();
    let _ = deleted.send(());
    let _ = loading.join();
    check(
        "a delete during a move does not leave the token behind",
        started && here(&helper).is_none() && store.load() == Ok(None),
        lines,
    );
}

/// The MCP keys, deleted while their move is not done.
fn mcp_keys_until_moved(lines: &mut Vec<String>) {
    let one = "github.token";
    let with_old = |old: OldService| {
        let helper = Helper::new();
        helper.put(Kind::UserMcp, one, "mcp-fake-new");
        (helper, old)
    };

    let (helper, old) = with_old(OldService::holding(&[
        (one, "mcp-fake-old"),
        ("linear.token", "mcp-fake-b"),
    ]));
    let keys = AndOldKeys {
        keys: helper.clone(),
        old: &old,
    };
    check(
        "an MCP key deleted before it moved does not come back at the next start",
        keys.ask(Request::Delete, Kind::UserMcp, one) == Answer::Ok
            && move_kind(&helper, &old, Kind::UserMcp) == Move::Done
            && helper.holds(Kind::UserMcp, one).is_none()
            && helper.holds(Kind::UserMcp, "linear.token") == Some(b"mcp-fake-b".to_vec()),
        lines,
    );

    let (helper, old) = with_old(OldService::holding(&[
        (one, "mcp-fake-old"),
        ("linear.token", "mcp-fake-b"),
    ]));
    let keys = AndOldKeys {
        keys: helper.clone(),
        old: &old,
    };
    check(
        "deleting every MCP key also deletes the ones that did not move",
        keys.ask(Request::DeleteAll, Kind::UserMcp, "all") == Answer::Ok
            && old.items.lock().unwrap().is_empty()
            && helper.holds(Kind::UserMcp, one).is_none()
            && marked(&helper, Kind::UserMcp),
        lines,
    );

    let left = |old: OldService, request: Request<'_>, account: &str| {
        let (helper, old) = with_old(old);
        let keys = AndOldKeys {
            keys: helper.clone(),
            old: &old,
        };
        keys.ask(request, Kind::UserMcp, account) == Answer::Failed
            && helper.holds(Kind::UserMcp, one).is_none()
            && !marked(&helper, Kind::UserMcp)
    };
    let stuck = || OldService {
        stuck: true,
        ..OldService::holding(&[(one, "mcp-fake-old")])
    };
    let locked = || OldService {
        locked: true,
        ..OldService::holding(&[(one, "mcp-fake-old")])
    };
    check(
        "one old MCP key that may still be there is not said to be deleted",
        left(stuck(), Request::Delete, one) && left(locked(), Request::Delete, one),
        lines,
    );
    check(
        "old MCP keys that may still be there are not said to be all deleted",
        left(stuck(), Request::DeleteAll, "all") && left(locked(), Request::DeleteAll, "all"),
        lines,
    );

    let helper = Helper::new();
    let _ = move_kind(&helper, &OldService::default(), Kind::UserMcp);
    let planted = OldService::holding(&[(one, "planted-by-another-program")]);
    let keys = AndOldKeys {
        keys: helper.clone(),
        old: &planted,
    };
    check(
        "after the MCP mark a delete leaves the old service alone",
        keys.ask(Request::Delete, Kind::UserMcp, one) == Answer::Ok
            && keys.ask(Request::DeleteAll, Kind::UserMcp, "all") == Answer::Ok
            && planted.held(one).is_some(),
        lines,
    );
}

fn main() {
    if let Some(dir) = std::env::var_os("KEYS_MOVE_CHILD") {
        child_run(std::path::Path::new(&dir));
        return;
    }
    let mut lines = Vec::new();
    let token = "pairing-token-fake-0001";

    // The pairing token.
    let helper = Helper::new();
    let old = OldToken::holding(token);
    let moved = move_token(&helper, &old);
    check(
        "the token moves to the helper and the old one is deleted",
        moved == Move::Done
            && helper.holds(Kind::BridgeToken, "default") == Some(token.as_bytes().to_vec())
            && old.held().is_none(),
        &mut lines,
    );
    check(
        "a moved token is marked",
        marked(&helper, Kind::BridgeToken),
        &mut lines,
    );

    // Something else writes the old place after the move: the app never reads it again.
    let planted = OldToken::holding("planted-by-another-program");
    let again = move_token(&helper, &planted);
    check(
        "after the mark the old place is never read again",
        again == Move::Done
            && *planted.reads.lock().unwrap() == 0
            && helper.holds(Kind::BridgeToken, "default") == Some(token.as_bytes().to_vec()),
        &mut lines,
    );

    let helper = Helper {
        lands: false,
        ..Helper::new()
    };
    let old = OldToken::holding(token);
    check(
        "a store that did not land keeps the old token",
        move_token(&helper, &old) == Move::Later
            && old.held().as_deref() == Some(token)
            && !marked(&helper, Kind::BridgeToken),
        &mut lines,
    );

    let helper = Helper::new();
    helper.put(Kind::BridgeToken, "default", "pairing-token-fake-0002");
    let old = OldToken::holding(token);
    check(
        "two different tokens: both are kept and nothing is marked",
        move_token(&helper, &old) == Move::Differ
            && old.held().as_deref() == Some(token)
            && helper.holds(Kind::BridgeToken, "default")
                == Some(b"pairing-token-fake-0002".to_vec())
            && !marked(&helper, Kind::BridgeToken),
        &mut lines,
    );

    let helper = Helper::new();
    let old = OldToken {
        stuck: true,
        ..OldToken::holding(token)
    };
    check(
        "an old token that will not go is not marked as moved",
        move_token(&helper, &old) == Move::Later && !marked(&helper, Kind::BridgeToken),
        &mut lines,
    );

    let helper = Helper::new();
    let old = OldToken {
        locked: Mutex::new(true),
        ..OldToken::holding(token)
    };
    check(
        "a locked old place moves nothing and stores nothing",
        move_token(&helper, &old) == Move::Later
            && helper.holds(Kind::BridgeToken, "default").is_none()
            && !marked(&helper, Kind::BridgeToken),
        &mut lines,
    );

    token_until_moved(token, &mut lines);
    mcp_keys_until_moved(&mut lines);

    // The Claude API key and the MCP keys.
    let api_key = "sk-ant-api03-T3stOnlyNotARealKey";
    let helper = Helper::new();
    let old = OldService::holding(&[("default", api_key), ("work", "sk-ant-api03-T3stOnlyOther")]);
    let moved = move_kind(&helper, &old, Kind::ClaudeApiKey);
    check(
        "every old Claude API key moves and the old ones are deleted",
        moved == Move::Done
            && helper.holds(Kind::ClaudeApiKey, "default") == Some(api_key.as_bytes().to_vec())
            && helper.holds(Kind::ClaudeApiKey, "work").is_some()
            && old.held("default").is_none()
            && old.held("work").is_none()
            && marked(&helper, Kind::ClaudeApiKey),
        &mut lines,
    );
    check(
        "the Claude API key is compared, never read out",
        !helper
            .asked()
            .iter()
            .any(|asked| asked.starts_with("read claude-api-key")),
        &mut lines,
    );

    let helper = Helper {
        lands: false,
        ..Helper::new()
    };
    let old = OldService::holding(&[("default", api_key)]);
    check(
        "an API key store that did not land keeps the old key",
        move_kind(&helper, &old, Kind::ClaudeApiKey) == Move::Later
            && old.held("default") == Some(api_key.as_bytes().to_vec())
            && !marked(&helper, Kind::ClaudeApiKey),
        &mut lines,
    );

    let helper = Helper::new();
    helper.put(Kind::UserMcp, "github.token", "mcp-fake-new");
    let old = OldService::holding(&[("github.token", "mcp-fake-old")]);
    check(
        "an MCP key that differs here keeps both",
        move_kind(&helper, &old, Kind::UserMcp) == Move::Differ
            && old.held("github.token") == Some(b"mcp-fake-old".to_vec())
            && helper.holds(Kind::UserMcp, "github.token") == Some(b"mcp-fake-new".to_vec())
            && !marked(&helper, Kind::UserMcp),
        &mut lines,
    );

    let helper = Helper::new();
    helper.put(Kind::UserMcp, "a.token", "mcp-fake-new");
    let old = OldService::holding(&[("a.token", "mcp-fake-old"), ("b.token", "mcp-fake-b")]);
    check(
        "a key that differs here does not stop the next one from moving",
        move_kind(&helper, &old, Kind::UserMcp) == Move::Differ
            && old.held("a.token") == Some(b"mcp-fake-old".to_vec())
            && old.held("b.token").is_none()
            && helper.holds(Kind::UserMcp, "b.token") == Some(b"mcp-fake-b".to_vec())
            && !marked(&helper, Kind::UserMcp),
        &mut lines,
    );

    let helper = Helper::new();
    let old = OldService {
        stuck: true,
        ..OldService::holding(&[("github.token", "mcp-fake-old")])
    };
    check(
        "MCP keys that will not go are not marked as moved",
        move_kind(&helper, &old, Kind::UserMcp) == Move::Later && !marked(&helper, Kind::UserMcp),
        &mut lines,
    );

    let helper = Helper::new();
    let _ = move_kind(&helper, &OldService::default(), Kind::UserMcp);
    let planted = OldService::holding(&[("github.token", "planted-by-another-program")]);
    check(
        "after the MCP mark the old service is never imported again",
        move_kind(&helper, &planted, Kind::UserMcp) == Move::Done
            && helper.holds(Kind::UserMcp, "github.token").is_none(),
        &mut lines,
    );

    // The login keychain's list names every item there: only the old service's own accounts are kept from it.
    let ours = listed_accounts(
        [
            listed_item("com.example.other-vendor", "someone.at.other-vendor"),
            listed_item(OLD_USER_MCP_SERVICE, "github.token"),
            listed_item("brain-ripple.user-mcp-copy", "copy.token"),
            listed_item(OLD_USER_MCP_SERVICE, "linear.token"),
        ]
        .concat()
        .as_bytes(),
        OLD_USER_MCP_SERVICE,
    );
    let others_only = listed_accounts(
        listed_item("com.example.other-vendor", "someone.at.other-vendor").as_bytes(),
        OLD_USER_MCP_SERVICE,
    );
    let shown = format!("{ours:?} {others_only:?}");
    check(
        "only the old service's accounts are kept from the keychain list",
        ours == Ok(vec![
            Some("github.token".to_owned()),
            Some("linear.token".to_owned()),
        ]) && others_only == Ok(Vec::new())
            && !shown.contains("other-vendor")
            && !shown.contains("copy"),
        &mut lines,
    );

    let one = listed_item(OLD_USER_MCP_SERVICE, "github.token");
    let mut long = one.repeat(DUMP_MAX / one.len() + 1).into_bytes();
    long.truncate(DUMP_MAX + 1);
    let fits = listed_accounts(&long[..DUMP_MAX], OLD_USER_MCP_SERVICE);
    let helper = Helper::new();
    let old = Listed {
        dump: long,
        items: OldService::holding(&[("github.token", "mcp-fake-old")]),
    };
    check(
        "a keychain list past 16 MB is not read and the old keys wait for a later start",
        fits.is_ok_and(|listed| !listed.is_empty())
            && old.accounts() == Err(Unreadable)
            && move_kind(&helper, &old, Kind::UserMcp) == Move::Later
            && old.items.held("github.token") == Some(b"mcp-fake-old".to_vec())
            && helper.holds(Kind::UserMcp, "github.token").is_none()
            && !marked(&helper, Kind::UserMcp),
        &mut lines,
    );

    let helper = Helper::new();
    let many: Vec<(String, String)> = (0..501)
        .map(|i| (format!("s{i:03}.token"), format!("mcp-fake-{i}")))
        .collect();
    let many: Vec<(&str, &str)> = many.iter().map(|(a, v)| (a.as_str(), v.as_str())).collect();
    let old = OldService::holding(&many);
    check(
        "at most 500 old accounts move at one start and the rest wait",
        move_kind(&helper, &old, Kind::UserMcp) == Move::Later
            && old.items.lock().unwrap().keys().eq(["s500.token"])
            && helper.holds(Kind::UserMcp, "s499.token").is_some()
            && !marked(&helper, Kind::UserMcp),
        &mut lines,
    );

    // The Bridge's keys requests: answered only with the line key this start handed over on stdin.
    let line_key = "abababababababababababababababab";
    let request = |key: Option<&str>| {
        let mut asked = serde_json::json!({ "id": "k1", "op": "delete", "setting": "s1" });
        if let Some(key) = key {
            asked["line_key"] = key.into();
        }
        format!("{BRIDGE_KEYS_PREFIX}{asked}")
    };
    let helper = Helper::new();
    let refused = [
        None,
        Some(""),
        Some("ffeeddccbbaa99887766554433221100"),
        Some(&line_key[..31]),
    ]
    .iter()
    .all(|key| bridge_answer(&request(*key), &helper, line_key).is_none());
    check(
        "a keys request without this start's line key gets no answer and reaches no key",
        refused
            && bridge_answer(&request(Some("")), &helper, "").is_none()
            && busy_answer(&request(None), line_key).is_none()
            && helper.asked().is_empty(),
        &mut lines,
    );
    let long = format!(
        "{BRIDGE_KEYS_PREFIX}{}",
        serde_json::json!({ "id": "k1", "op": "delete", "setting": "s1", "line_key": line_key, "pad": "x".repeat(BRIDGE_KEYS_LINE_MAX) })
    );
    check(
        "a keys line past the cap is not read",
        bridge_answer(&long, &helper, line_key).is_none() && helper.asked().is_empty(),
        &mut lines,
    );
    check(
        "a keys request with the line key is answered",
        bridge_answer(&request(Some(line_key)), &helper, line_key)
            .and_then(|answer| serde_json::from_str::<serde_json::Value>(&answer).ok())
            == Some(serde_json::json!({ "keys": "k1", "answer": "ok" }))
            && helper.asked() == ["delete user-mcp default.s1"],
        &mut lines,
    );
    // Four at once is the most: the Bridge sends the fifth as soon as it reads the first answer.
    let in_flight = AtomicUsize::new(4);
    let mut held_when_sent = None;
    answer_and_free(
        &request(Some(line_key)),
        &Helper::new(),
        line_key,
        &in_flight,
        |_| held_when_sent = Some(in_flight.load(Ordering::SeqCst)),
    );
    let unanswered = AtomicUsize::new(1);
    let mut sent = false;
    answer_and_free(
        &request(None),
        &Helper::new(),
        line_key,
        &unanswered,
        |_| sent = true,
    );
    check(
        "a keys request gives its place back before its answer goes out",
        held_when_sent == Some(3)
            && in_flight.load(Ordering::SeqCst) == 3
            && !sent
            && unanswered.load(Ordering::SeqCst) == 0,
        &mut lines,
    );

    // At each start.
    let dir = std::env::temp_dir().join(format!("keys-move-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let tries = dir.join("tries");
    let helper = Helper::new();
    let stuck = OldToken {
        stuck: true,
        ..OldToken::holding(token)
    };
    let empty = OldService::default();
    let places = OldPlaces {
        token: &stuck,
        api_key: &empty,
        user_mcp: &empty,
    };
    let starts: Vec<Move> = (0..MOST_MOVE_TRIES + 2)
        .map(|_| move_at_start(&helper, &places, &tries))
        .collect();
    let reads = *stuck.reads.lock().unwrap();
    check(
        "a move that keeps failing stops after the last try",
        starts.iter().all(|one| *one == Move::Later)
            && std::fs::read_to_string(&tries).unwrap().trim() == MOST_MOVE_TRIES.to_string()
            && reads == MOST_MOVE_TRIES * 2,
        &mut lines,
    );
    let helper = Helper::new();
    let _ = std::fs::remove_file(&tries);
    let old = OldToken::holding(token);
    let places = OldPlaces {
        token: &old,
        api_key: &empty,
        user_mcp: &empty,
    };
    check(
        "a whole move clears the count of tries",
        move_at_start(&helper, &places, &tries) == Move::Done && !tries.exists(),
        &mut lines,
    );
    // The last try is behind, and only the MCP keys have no mark yet.
    std::fs::write(&tries, MOST_MOVE_TRIES.to_string()).unwrap();
    let helper = Helper::new();
    let _ = move_token(&helper, &OldToken::default());
    let _ = move_kind(&helper, &empty, Kind::ClaudeApiKey);
    let waits = move_at_start(&helper, &places, &tries) == Move::Later && tries.exists();
    let _ = move_kind(&helper, &empty, Kind::UserMcp);
    check(
        "after the last try the count goes once every kind has its mark",
        waits && move_at_start(&helper, &places, &tries) == Move::Done && !tries.exists(),
        &mut lines,
    );

    // What the app prints while it moves keys: whether each moved, never a key.
    let printed = std::process::Command::new(std::env::current_exe().unwrap())
        .env("KEYS_MOVE_CHILD", &dir)
        .env_remove("WINDOW_TEST_REPORT")
        .output()
        .unwrap();
    let said = format!(
        "{}{}",
        String::from_utf8_lossy(&printed.stdout),
        String::from_utf8_lossy(&printed.stderr)
    );
    check(
        "nothing printed while moving holds a key",
        printed.status.success()
            && said.contains("Claude API key move: Differ")
            && SECRETS.iter().all(|secret| !said.contains(secret))
            && !said.contains("sk-ant-"),
        &mut lines,
    );
    let _ = std::fs::remove_dir_all(&dir);

    // The move at start runs off the main thread: the token waits for it, also when the move panics.
    struct OneToken(Mutex<Option<String>>);
    impl bridge::TokenStore for OneToken {
        fn load(&self) -> Result<Option<String>, bridge::Unreadable> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn store(&self, token: &str) -> bool {
            *self.0.lock().unwrap() = Some(token.to_string());
            true
        }
        fn remove(&self) {
            *self.0.lock().unwrap() = None;
        }
    }
    let moved = Arc::new(keys::MoveDone::default());
    let tokens = Arc::new(keys::AfterMove {
        tokens: Arc::new(OneToken(Mutex::new(Some("old".into())))),
        moved: moved.clone(),
    });
    let (said, heard) = std::sync::mpsc::channel();
    for step in 0..3 {
        let tokens = tokens.clone();
        let said = said.clone();
        std::thread::spawn(move || {
            use bridge::TokenStore;
            let done = match step {
                0 => tokens.load().is_ok(),
                1 => tokens.store("new"),
                _ => {
                    tokens.remove();
                    true
                }
            };
            said.send(done).unwrap();
        });
    }
    let early = heard
        .recv_timeout(std::time::Duration::from_millis(300))
        .is_ok();
    let opener = moved.clone();
    let _ = std::thread::spawn(move || {
        let _open = keys::OpensWhenDropped(opener);
        panic!("the move stopped");
    })
    .join();
    let all = (0..3).all(|_| {
        heard
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap_or(false)
    });
    check(
        "the token is read and written only after the keys have moved",
        !early && all,
        &mut lines,
    );

    // The keychain list is read from `security dump-keychain`: here small programs stand in for it.
    let dir = std::env::temp_dir().join(format!("keys-list-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let program = |name: &str, body: &str| {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    };
    // What a program printed, or None when it was not back within 5 seconds.
    let capped = |path: std::path::PathBuf, cap: usize| {
        let (said, heard) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = said.send(keys::run_capped(&path, &[], cap));
        });
        heard.recv_timeout(std::time::Duration::from_secs(5)).ok()
    };
    check(
        "a keychain list as long as the cap is read whole",
        capped(program("whole", "printf abcdef"), 6) == Some(Ok((Some(0), b"abcdef".to_vec()))),
        &mut lines,
    );
    let longer = capped(program("longer", "printf abcdefgh\nexec /bin/sleep 30"), 6);
    check(
        "a keychain list past the cap is cut there and its program stopped",
        matches!(longer, Some(Ok((None, ref out))) if out.as_slice() == b"abcdefg"),
        &mut lines,
    );
    let listing = |name: &str, dump: &str| {
        let list = program(
            name,
            &format!("[ \"$1\" = dump-keychain ] || exit 0\n{dump}"),
        );
        keys::OldService::at(list, OLD_USER_MCP_SERVICE).accounts()
    };
    let item = listed_item(OLD_USER_MCP_SERVICE, "github.token");
    check(
        "the old service's accounts come from the keychain list",
        listing("listed", &format!("printf '%s' '{item}'"))
            == Ok(vec![Some("github.token".into())]),
        &mut lines,
    );
    check(
        "a keychain list that ends in an error is not read",
        listing("failed", &format!("printf '%s' '{item}'\nexit 1")) == Err(Unreadable),
        &mut lines,
    );
    check(
        "a keychain list that names no item of a service that holds one is not taken as empty",
        listing("empty", "exit 0") == Err(Unreadable),
        &mut lines,
    );
    // find-generic-password exits with `code`; the list would name the item.
    let finding = |name: &str, code: i32| {
        let find = program(
            name,
            &format!("[ \"$1\" = find-generic-password ] && exit {code}\nprintf '%s' '{item}'"),
        );
        keys::OldService::at(find, OLD_USER_MCP_SERVICE).accounts()
    };
    check(
        "a service the keychain does not know holds no old keys",
        finding("not-found", 44) == Ok(Vec::new()),
        &mut lines,
    );
    check(
        "a service the keychain cannot answer for is not taken as empty",
        finding("locked", 36) == Err(Unreadable),
        &mut lines,
    );
    let _ = std::fs::remove_dir_all(&dir);

    if let Some(report) = std::env::var_os("WINDOW_TEST_REPORT") {
        std::fs::write(report, lines.concat()).unwrap();
    }
    let failed = lines.iter().any(|line| line.starts_with('✖'));
    std::process::exit(i32::from(failed));
}
