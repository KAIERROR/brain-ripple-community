use ed25519_dalek::{Signature, Signer, SigningKey};
use serde::{Deserialize, Serialize};

const KEY_SERVICE: &str = "brain-ripple.desktop-key";
const PAIRING_SERVICE: &str = "brain-ripple.desktop-pairing";
#[cfg(target_os = "macos")]
const KEY_ACCOUNT: &str = "default";
const MESSAGE_VERSION: &str = "brain-ripple/desktop-confirm/v1";
const SEAL_VERSION: &str = "brain-ripple/keychain/v1";

pub fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, byte)| n | u32::from(*byte) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(char::from(ALPHABET[(n >> (18 - 6 * i) & 63) as usize]));
        }
    }
    out
}

fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    let value = |byte: u8| match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    };
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    for chunk in text.as_bytes().chunks(4) {
        if chunk.len() == 1 {
            return None;
        }
        let n = chunk.iter().enumerate().try_fold(0u32, |n, (i, byte)| {
            Some(n | u32::from(value(*byte)?) << (18 - 6 * i))
        })?;
        for i in 0..chunk.len() - 1 {
            out.push((n >> (16 - 8 * i) & 0xff) as u8);
        }
    }
    Some(out)
}

/// A private key seed. Not Debug, not Serialize.
pub struct Seed([u8; 32]);

impl Seed {
    #[cfg(test)]
    pub fn for_test(byte: u8) -> Self {
        Self([byte; 32])
    }

    pub fn generate() -> Option<Self> {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).ok()?;
        Some(Self(seed))
    }

    fn key(&self) -> SigningKey {
        SigningKey::from_bytes(&self.0)
    }

    /// Contract `desktopKey`: 32 bytes, base64url without padding (43 characters).
    pub fn public_key(&self) -> String {
        base64url(self.key().verifying_key().as_bytes())
    }

    /// Contract `desktopProof`: the 64-byte signature, base64url without padding (86 characters).
    pub fn sign(&self, message: &str) -> String {
        base64url(&self.key().sign(message.as_bytes()).to_bytes())
    }

    /// Kept in the keychain, created by this app (macOS then trusts only this app for it).
    pub fn save(&self) -> Result<(), &'static str> {
        keychain_write(KEY_SERVICE, base64url(&self.0).as_bytes())
    }

    pub fn seal(&self, service: &str, content: &str) -> Vec<u8> {
        let signature = self.sign(&seal_message(service, content));
        serde_json::to_vec(&Sealed {
            content: content.to_owned(),
            signature,
        })
        .unwrap_or_default()
    }

    /// The content, only when this key signed it for this service; None for anything else (unsigned, another key,
    /// another item's content, unreadable).
    pub fn unseal(&self, service: &str, stored: &[u8]) -> Option<String> {
        let sealed: Sealed = serde_json::from_slice(stored).ok()?;
        let signature = Signature::from_slice(&base64url_decode(&sealed.signature)?).ok()?;
        self.key()
            .verifying_key()
            .verify_strict(
                seal_message(service, &sealed.content).as_bytes(),
                &signature,
            )
            .ok()?;
        Some(sealed.content)
    }

    pub fn load() -> Option<Self> {
        let stored = keychain_read(KEY_SERVICE)?;
        let bytes = base64url_decode(std::str::from_utf8(&stored).ok()?)?;
        Some(Self(bytes.try_into().ok()?))
    }
}

pub fn delete() -> Result<(), &'static str> {
    let seed = keychain_delete(KEY_SERVICE);
    let pairing = keychain_delete(PAIRING_SERVICE);
    seed.and(pairing)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    content: String,
    signature: String,
}

fn seal_message(service: &str, content: &str) -> String {
    format!("{SEAL_VERSION}\n{service}\n{content}")
}

#[cfg(target_os = "macos")]
pub fn keychain_read(service: &str) -> Option<Vec<u8>> {
    security_framework::passwords::get_generic_password(service, KEY_ACCOUNT).ok()
}

#[cfg(target_os = "macos")]
pub fn keychain_write(service: &str, bytes: &[u8]) -> Result<(), &'static str> {
    keychain_delete(service)?;
    security_framework::passwords::set_generic_password(service, KEY_ACCOUNT, bytes)
        .map_err(|_| "refused")
}

#[cfg(target_os = "macos")]
pub fn keychain_delete(service: &str) -> Result<(), &'static str> {
    match security_framework::passwords::delete_generic_password(service, KEY_ACCOUNT) {
        // errSecItemNotFound also confirms that the previous identity is gone.
        Ok(()) => Ok(()),
        Err(error) if error.code() == -25300 => Ok(()),
        Err(_) => Err("refused"),
    }
}

// The native keychain is unavailable on CI's Linux build. Refuse to store keys on another backend.
#[cfg(not(target_os = "macos"))]
pub fn keychain_read(_service: &str) -> Option<Vec<u8>> {
    None
}

#[cfg(not(target_os = "macos"))]
pub fn keychain_write(_service: &str, _bytes: &[u8]) -> Result<(), &'static str> {
    Err("unsupported")
}

#[cfg(not(target_os = "macos"))]
pub fn keychain_delete(_service: &str) -> Result<(), &'static str> {
    Err("unsupported")
}

// ---- What is signed -----------------------------------------------------------------------------------------------

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// An A3 card or a level raise card.
    Approval,
    ComputerUseStep,
    /// A decision card.
    Decision,
    /// A core-tier confirmation.
    TierChange,
    Takeover,
    /// Accepting MCP tools or marking one read only: always once, answer is the op, and with the fingerprint of the
    /// content the person read. Signed by mcp_change.rs only, never by desktop_confirm.
    McpChange,
    /// Applying a change the person's own staff agent prepared: always once.
    ChangeDraft,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Once,
    ConversationApp,
    /// One MCP tool, for this conversation.
    ConversationTool,
}

/// Contract `desktopConfirm.fields` (`desktopProofFields` without bridge_id, which the app fills in).
#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Fields {
    pub kind: Kind,
    pub id: String,
    pub answer: String,
    pub scope: Scope,
    pub tenant_id: String,
    pub user_id: String,
    pub issued_at: String,
    /// McpChange only, and always there (contract `mcpChangeFingerprint`). Never read from what a page sends.
    #[serde(skip)]
    pub fingerprint: Option<String>,
}

fn id_with_prefix(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|rest| {
        (1..=64).contains(&rest.len())
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    })
}

/// An ISO date-time with an offset, as `z.iso.datetime({ offset: true })` writes it: digits, `-`, `:`, `.`, `T`,
/// `+`, `Z` only, so nothing can break the newline-separated message.
fn valid_timestamp(value: &str) -> bool {
    (20..=35).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || b"-:.T+Z".contains(&byte))
        && value.as_bytes().get(10) == Some(&b'T')
        && (value.ends_with('Z') || value[19..].contains(['+', '-']))
}

impl Fields {
    /// The contract's shapes: no field can hold a newline or anything the message would mix up.
    pub fn valid(&self) -> bool {
        let id_ok = (1..=80).contains(&self.id.len())
            && self.id.bytes().all(|byte| byte.is_ascii_graphic());
        let answer_ok = (1..=32).contains(&self.answer.len())
            && self.answer.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-'
            });
        // 「這次對話、這個 App 都允許」 only on a Computer Use step's card, whose only signed answer is approve; one tool for
        // the conversation only on an ordinary approval card, and only its approve.
        let scope_ok = match self.scope {
            Scope::Once => true,
            Scope::ConversationApp => self.kind == Kind::ComputerUseStep,
            Scope::ConversationTool => {
                self.kind == Kind::Approval
                    && self.answer == "approve"
                    && id_with_prefix(&self.id, "apr_")
            }
        };
        let step_ok = self.kind != Kind::ComputerUseStep
            || (self.answer == "approve" && id_with_prefix(&self.id, "apr_"));
        let takeover_ok = self.kind != Kind::Takeover
            || (self.answer == "done" && id_with_prefix(&self.id, "tko_"));
        let mcp_change_ok = self.kind != Kind::McpChange
            || ((self.answer == "accept" || self.answer == "mark_readonly")
                && self.scope == Scope::Once
                && id_with_prefix(&self.id, "mcc_"));
        let fingerprint_ok = match &self.fingerprint {
            None => self.kind != Kind::McpChange,
            Some(hex) => {
                self.kind == Kind::McpChange
                    && hex.len() == 64
                    && hex
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            }
        };
        let change_draft_ok = self.kind != Kind::ChangeDraft
            || (self.answer == "apply"
                && self.scope == Scope::Once
                && id_with_prefix(&self.id, "chd_"));
        id_ok
            && answer_ok
            && scope_ok
            && step_ok
            && takeover_ok
            && mcp_change_ok
            && fingerprint_ok
            && change_draft_ok
            && id_with_prefix(&self.tenant_id, "tnt_")
            && id_with_prefix(&self.user_id, "usr_")
            && valid_timestamp(&self.issued_at)
    }

    /// Contract `desktopProofMessage`.
    pub fn message(&self, bridge_id: &str) -> String {
        let kind = match self.kind {
            Kind::Approval => "approval",
            Kind::ComputerUseStep => "computer_use_step",
            Kind::Decision => "decision",
            Kind::TierChange => "tier_change",
            Kind::Takeover => "takeover",
            Kind::McpChange => "mcp_change",
            Kind::ChangeDraft => "change_draft",
        };
        let scope = match self.scope {
            Scope::Once => "once",
            Scope::ConversationApp => "conversation_app",
            Scope::ConversationTool => "conversation_tool",
        };
        let mut lines = vec![
            MESSAGE_VERSION,
            kind,
            &self.id,
            &self.answer,
            scope,
            bridge_id,
            &self.tenant_id,
            &self.user_id,
            &self.issued_at,
        ];
        lines.extend(self.fingerprint.as_deref());
        lines.join("\n")
    }
}

// ---- Which Bridge this app runs, for whom ------------------------------------------------------------------------

/// Remembered at `bridge_connect` (not secret): the pairing's Bridge and, from the page's /api/me at pairing, the
/// workspace and person it belongs to.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Pairing {
    pub bridge_id: String,
    pub tenant_id: Option<String>,
    pub user_id: Option<String>,
}

impl Pairing {
    pub fn valid(&self) -> bool {
        valid_bridge_id(&self.bridge_id)
            && self
                .tenant_id
                .as_deref()
                .is_none_or(|id| id_with_prefix(id, "tnt_"))
            && self
                .user_id
                .as_deref()
                .is_none_or(|id| id_with_prefix(id, "usr_"))
    }

    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let pairing: Self = serde_json::from_slice(bytes).ok()?;
        pairing.valid().then_some(pairing)
    }

    pub fn from_sealed(seed: Option<&Seed>, stored: Option<&[u8]>) -> Option<Self> {
        let content = seed?.unseal(PAIRING_SERVICE, stored?)?;
        Self::from_bytes(content.as_bytes())
    }

    pub fn load(seed: Option<&Seed>) -> Option<Self> {
        Self::from_sealed(seed, keychain_read(PAIRING_SERVICE).as_deref())
    }

    /// Signed with the pairing's key. None, or no key, removes it (unpaired, a page that sent no Bridge id, or a
    /// pairing without a desktop key, which Computer Use can't use anyway).
    pub fn save(pairing: Option<&Self>, seed: Option<&Seed>) -> Result<(), &'static str> {
        match pairing.zip(seed) {
            Some((pairing, seed)) => {
                let content = serde_json::to_string(pairing).map_err(|_| "refused")?;
                keychain_write(PAIRING_SERVICE, &seed.seal(PAIRING_SERVICE, &content))
            }
            None => keychain_delete(PAIRING_SERVICE),
        }
    }

    /// The proof's workspace and person must be this pairing's (when known).
    pub fn matches(&self, fields: &Fields) -> bool {
        self.tenant_id
            .as_deref()
            .is_none_or(|id| id == fields.tenant_id)
            && self
                .user_id
                .as_deref()
                .is_none_or(|id| id == fields.user_id)
    }

    /// Contract `bridgeStdinIdentity` as one JSON line: only with a public key and all three ids, else None (the
    /// Bridge then offers no Computer Use). Public material only.
    pub fn stdin_identity(&self, public_key: &str) -> Option<String> {
        let (tenant_id, user_id) = (self.tenant_id.as_deref()?, self.user_id.as_deref()?);
        (self.valid() && public_key.len() == 43).then(|| {
            serde_json::json!({
                "desktop_public_key": public_key,
                "bridge_id": self.bridge_id,
                "tenant_id": tenant_id,
                "user_id": user_id,
            })
            .to_string()
        })
    }
}

/// Contract `BridgeId`.
pub fn valid_bridge_id(value: &str) -> bool {
    id_with_prefix(value, "brg_")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields() -> Fields {
        Fields {
            kind: Kind::ComputerUseStep,
            id: "apr_test1".into(),
            answer: "approve".into(),
            scope: Scope::ConversationApp,
            tenant_id: "tnt_belltech".into(),
            user_id: "usr_kai1".into(),
            issued_at: "2026-12-06T08:00:00.000Z".into(),
            fingerprint: None,
        }
    }

    #[test]
    fn signs_exactly_what_node_verifies() {
        // Node: seed = 32 × 0x07; crypto.sign(null, desktopProofMessage({...fields, bridge_id: 'brg_test1'}), key)
        // and the raw public key, both base64url (Ed25519 signatures are deterministic).
        let seed = Seed([7; 32]);
        assert_eq!(
            seed.public_key(),
            "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw"
        );
        let message = fields().message("brg_test1");
        assert_eq!(
            message,
            "brain-ripple/desktop-confirm/v1\ncomputer_use_step\napr_test1\napprove\nconversation_app\nbrg_test1\ntnt_belltech\nusr_kai1\n2026-12-06T08:00:00.000Z"
        );
        let proof = seed.sign(&message);
        assert_eq!(proof, "SXwmeYS7ff5Q_2fVNEggrh0ZYrUkx4eFrM2v97ulpjT8aBVAi0jP98OQZNvzWdqS1NG9FJ7b5iYeWrM0LJ-5Aw");
        assert_eq!((seed.public_key().len(), proof.len()), (43, 86));
    }

    #[test]
    fn only_a_computer_use_step_allows_a_whole_conversation() {
        let with = |kind: &str, id: &str, answer: &str, scope| Fields {
            kind: serde_json::from_str(&format!("\"{kind}\"")).unwrap(),
            id: id.into(),
            answer: answer.into(),
            scope,
            ..fields()
        };
        for scope in [Scope::Once, Scope::ConversationApp] {
            assert!(with("computer_use_step", "apr_1", "approve", scope).valid());
            assert!(!with("computer_use_step", "apr_1", "reject", scope).valid());
            assert!(!with("computer_use_step", "lvr_1", "approve", scope).valid());
        }
        for (kind, id, answer) in [
            ("approval", "apr_1", "approve"),
            ("approval", "lvr_1", "approve"),
            ("decision", "dcc_1", "approve"),
            ("tier_change", "tch_1", "confirm"),
            ("takeover", "tko_1", "done"),
        ] {
            assert!(with(kind, id, answer, Scope::Once).valid(), "{kind}");
            assert!(
                !with(kind, id, answer, Scope::ConversationApp).valid(),
                "{kind}"
            );
        }
        // The two never read the same: an ordinary approve cannot stand for a step.
        let [step, card] = ["computer_use_step", "approval"]
            .map(|kind| with(kind, "apr_1", "approve", Scope::Once).message("brg_1"));
        assert_ne!(step, card);
    }

    #[test]
    fn only_an_approval_card_allows_one_tool_for_a_conversation() {
        let with = |kind: &str, id: &str, answer: &str| Fields {
            kind: serde_json::from_str(&format!("\"{kind}\"")).unwrap(),
            id: id.into(),
            answer: answer.into(),
            scope: serde_json::from_str("\"conversation_tool\"").unwrap(),
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            issued_at: "2026-12-05T08:00:00.000Z".into(),
            ..fields()
        };
        let card = with("approval", "apr_1", "approve");
        assert!(card.valid());
        // The same text as in packages/contracts/src/desktop.test.ts.
        assert_eq!(
            card.message("brg_1"),
            "brain-ripple/desktop-confirm/v1\napproval\napr_1\napprove\nconversation_tool\nbrg_1\ntnt_1\nusr_1\n2026-12-05T08:00:00.000Z"
        );
        for (kind, id, answer) in [
            ("approval", "apr_1", "reject"),
            ("approval", "lvr_1", "approve"),
            ("computer_use_step", "apr_1", "approve"),
            ("decision", "dcc_1", "approve"),
            ("decision", "apr_1", "approve"),
            ("tier_change", "tch_1", "confirm"),
            ("takeover", "tko_1", "done"),
            ("mcp_change", "mcc_1", "accept"),
            ("change_draft", "chd_1", "apply"),
        ] {
            assert!(!with(kind, id, answer).valid(), "{kind} {id} {answer}");
        }
    }

    #[test]
    fn signs_a_level_raise_card_like_the_server_checks_it() {
        let raise = Fields {
            kind: Kind::Approval,
            id: "lvr_raise1".into(),
            scope: Scope::Once,
            ..fields()
        };
        assert!(raise.valid());
        assert_eq!(
            raise.message("brg_test1"),
            "brain-ripple/desktop-confirm/v1\napproval\nlvr_raise1\napprove\nonce\nbrg_test1\ntnt_belltech\nusr_kai1\n2026-12-06T08:00:00.000Z"
        );
        // A refusal needs no proof, but if the page asks, it is still a plain once-answer.
        let refuse = Fields {
            answer: "reject".into(),
            ..raise.clone()
        };
        assert!(refuse.valid());
        assert!(!Fields {
            scope: Scope::ConversationApp,
            ..refuse
        }
        .valid());
    }

    #[test]
    fn signs_a_prepared_change_like_the_server_checks_it() {
        let draft = Fields {
            kind: serde_json::from_str("\"change_draft\"").unwrap(),
            id: "chd_card1".into(),
            answer: "apply".into(),
            scope: Scope::Once,
            ..fields()
        };
        assert!(draft.valid());
        assert_eq!(
            draft.message("brg_test1"),
            "brain-ripple/desktop-confirm/v1\nchange_draft\nchd_card1\napply\nonce\nbrg_test1\ntnt_belltech\nusr_kai1\n2026-12-06T08:00:00.000Z"
        );
    }

    #[test]
    fn signs_a_takeover_done_like_the_server_checks_it() {
        let done = Fields {
            kind: serde_json::from_str("\"takeover\"").unwrap(),
            id: "tko_card1".into(),
            answer: "done".into(),
            scope: Scope::Once,
            ..fields()
        };
        assert!(done.valid());
        assert_eq!(
            done.message("brg_test1"),
            "brain-ripple/desktop-confirm/v1\ntakeover\ntko_card1\ndone\nonce\nbrg_test1\ntnt_belltech\nusr_kai1\n2026-12-06T08:00:00.000Z"
        );
        let with = |change: fn(&mut Fields)| {
            let mut fields = done.clone();
            change(&mut fields);
            fields.valid()
        };
        assert!(!with(|f| f.answer = "cancel".into()));
        assert!(!with(|f| f.answer = "approve".into()));
        assert!(!with(|f| f.id = "apr_test1".into()));
        assert!(!with(|f| f.scope = Scope::ConversationApp));
    }

    #[test]
    fn fresh_keys_differ() {
        let (a, b) = (Seed::generate().unwrap(), Seed::generate().unwrap());
        assert_ne!(a.public_key(), b.public_key());
    }

    #[test]
    fn base64url_round_trips() {
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
        for length in 0..40 {
            let bytes: Vec<u8> = (0..length).map(|i| (i * 37 + 11) as u8).collect();
            assert_eq!(base64url_decode(&base64url(&bytes)).unwrap(), bytes);
        }
        assert_eq!(base64url_decode("a"), None);
        assert_eq!(base64url_decode("ab=c"), None);
    }

    #[test]
    fn only_contract_shaped_fields_are_signed() {
        assert!(fields().valid());
        let with = |change: fn(&mut Fields)| {
            let mut fields = fields();
            change(&mut fields);
            fields.valid()
        };
        assert!(!with(|f| f.id = "apr_1\nreject".into()));
        assert!(!with(|f| f.id = String::new()));
        assert!(!with(|f| f.answer = "Approve".into()));
        assert!(!with(|f| f.answer = "approve\nx".into()));
        assert!(!with(|f| f.kind = Kind::Decision));
        assert!(with(|f| {
            f.kind = Kind::Decision;
            f.scope = Scope::Once;
            f.answer = "opt_2".into();
        }));
        assert!(!with(|f| f.tenant_id = "belltech".into()));
        assert!(!with(|f| f.user_id = "usr_".into()));
        assert!(!with(|f| f.issued_at = "yesterday".into()));
        assert!(!with(|f| f.issued_at = "2026-12-06T08:00:00".into()));
        assert!(with(|f| f.issued_at = "2026-12-06T16:00:00+08:00".into()));
        assert!(!with(|f| f.issued_at = "2026-12-06T08:00:00.000Z\nx".into()));
        // An MCP change: its op as the answer, once, on an mcc_ id only.
        let mcp = |answer: &str, scope: Scope, id: &str| {
            let mut fields = fields();
            fields.fingerprint = Some("a".repeat(64));
            fields.kind = Kind::McpChange;
            fields.answer = answer.into();
            fields.scope = scope;
            fields.id = id.into();
            fields.valid()
        };
        assert!(mcp("accept", Scope::Once, "mcc_1"));
        assert!(mcp("mark_readonly", Scope::Once, "mcc_1"));
        assert!(!mcp("approve", Scope::Once, "mcc_1"));
        assert!(!mcp("accept", Scope::ConversationApp, "mcc_1"));
        assert!(!mcp("accept", Scope::Once, "apr_1"));
        // A prepared change: "apply", once, on a chd_ id only.
        let draft = |answer: &str, scope: Scope, id: &str| {
            let mut fields = fields();
            fields.kind = Kind::ChangeDraft;
            fields.answer = answer.into();
            fields.scope = scope;
            fields.id = id.into();
            fields.valid()
        };
        assert!(draft("apply", Scope::Once, "chd_1"));
        assert!(!draft("approve", Scope::Once, "chd_1"));
        assert!(!draft("apply", Scope::ConversationApp, "chd_1"));
        assert!(!draft("apply", Scope::Once, "mcc_1"));
    }

    #[test]
    fn an_mcp_change_is_signed_with_what_the_person_read_and_nothing_else_is() {
        let change = Fields {
            kind: Kind::McpChange,
            id: "mcc_1".into(),
            answer: "accept".into(),
            scope: Scope::Once,
            fingerprint: Some("ab".repeat(32)),
            ..fields()
        };
        assert!(change.valid());
        assert_eq!(
            change.message("brg_test1"),
            format!(
                "brain-ripple/desktop-confirm/v1\nmcp_change\nmcc_1\naccept\nonce\nbrg_test1\ntnt_belltech\nusr_kai1\n2026-12-06T08:00:00.000Z\n{}",
                "ab".repeat(32)
            )
        );
        for fingerprint in [
            None,
            Some(String::new()),
            Some("ab".repeat(31)),
            Some("AB".repeat(32)),
            Some(format!("{}\n", "a".repeat(63))),
            Some("g".repeat(64)),
        ] {
            assert!(
                !Fields {
                    fingerprint: fingerprint.clone(),
                    ..change.clone()
                }
                .valid(),
                "{fingerprint:?}"
            );
        }
        // No other kind has the line.
        for kind in [
            Kind::Approval,
            Kind::Decision,
            Kind::TierChange,
            Kind::Takeover,
        ] {
            let mut other = Fields {
                kind,
                scope: Scope::Once,
                ..fields()
            };
            if kind == Kind::Takeover {
                (other.id, other.answer) = ("tko_1".into(), "done".into());
            }
            assert!(other.valid(), "control {kind:?}");
            other.fingerprint = Some("ab".repeat(32));
            assert!(!other.valid(), "{kind:?}");
        }
        // A page cannot name one.
        let mut page = serde_json::json!({ "kind": "mcp_change", "id": "mcc_1", "answer": "accept", "scope": "once",
            "tenant_id": "tnt_belltech", "user_id": "usr_kai1", "issued_at": "2026-12-06T08:00:00.000Z" });
        let without: Fields = serde_json::from_value(page.clone()).unwrap();
        assert!(!without.valid());
        page["fingerprint"] = "ab".repeat(32).into();
        assert!(serde_json::from_value::<Fields>(page).is_err());
    }

    #[test]
    fn only_this_keys_signature_for_this_item_unseals() {
        let (seed, other) = (Seed([7; 32]), Seed([8; 32]));
        let sealed = seed.seal(PAIRING_SERVICE, r#"{"bridge_id":"brg_abc"}"#);
        assert_eq!(
            seed.unseal(PAIRING_SERVICE, &sealed).as_deref(),
            Some(r#"{"bridge_id":"brg_abc"}"#)
        );
        // Another key, another item, plain content, a changed content or signature: nothing.
        assert_eq!(other.unseal(PAIRING_SERVICE, &sealed), None);
        assert_eq!(
            seed.unseal("brain-ripple.computer-use-prefs", &sealed),
            None
        );
        assert_eq!(
            seed.unseal(PAIRING_SERVICE, br#"{"bridge_id":"brg_abc"}"#),
            None
        );
        let text = String::from_utf8(sealed.clone()).unwrap();
        let changed = text.replace("brg_abc", "brg_xyz");
        assert_eq!(seed.unseal(PAIRING_SERVICE, changed.as_bytes()), None);
        let forged = other.seal(PAIRING_SERVICE, r#"{"bridge_id":"brg_abc"}"#);
        assert_eq!(seed.unseal(PAIRING_SERVICE, &forged), None);
        assert_eq!(seed.unseal(PAIRING_SERVICE, b"not json"), None);

        let pairing = Pairing {
            bridge_id: "brg_abc".into(),
            tenant_id: Some("tnt_belltech".into()),
            user_id: Some("usr_kai1".into()),
        };
        let stored = seed.seal(PAIRING_SERVICE, &serde_json::to_string(&pairing).unwrap());
        assert_eq!(
            Pairing::from_sealed(Some(&seed), Some(&stored)),
            Some(pairing.clone())
        );
        assert_eq!(Pairing::from_sealed(Some(&other), Some(&stored)), None);
        assert_eq!(Pairing::from_sealed(None, Some(&stored)), None);
        let plain = serde_json::to_vec(&pairing).unwrap();
        assert_eq!(Pairing::from_sealed(Some(&seed), Some(&plain)), None);
    }

    #[test]
    fn pairing_round_trips_and_writes_the_stdin_identity() {
        let pairing = Pairing {
            bridge_id: "brg_abc".into(),
            tenant_id: Some("tnt_belltech".into()),
            user_id: Some("usr_kai1".into()),
        };
        assert_eq!(
            Pairing::from_bytes(&serde_json::to_vec(&pairing).unwrap()),
            Some(pairing.clone())
        );
        let key = Seed([7; 32]).public_key();
        let line = pairing.stdin_identity(&key).unwrap();
        assert!(!line.contains('\n'));
        let parsed: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({
                "desktop_public_key": key,
                "bridge_id": "brg_abc",
                "tenant_id": "tnt_belltech",
                "user_id": "usr_kai1",
            })
        );
        // Missing ids or key: no line at all.
        let older = Pairing {
            tenant_id: None,
            ..pairing.clone()
        };
        assert_eq!(older.stdin_identity(&key), None);
        assert_eq!(pairing.stdin_identity(""), None);
        // Proofs only for this pairing's workspace and person.
        assert!(pairing.matches(&fields()));
        assert!(!pairing.matches(&Fields {
            user_id: "usr_other".into(),
            ..fields()
        }));
        assert!(older.matches(&Fields {
            tenant_id: "tnt_other".into(),
            ..fields()
        }));
        assert_eq!(
            Pairing::from_bytes(br#"{"bridge_id":"evil\n","tenant_id":null,"user_id":null}"#),
            None
        );
        assert_eq!(
            Pairing::from_bytes(br#"{"bridge_id":"brg_a","tenant_id":"x","user_id":null}"#),
            None
        );
        assert!(valid_bridge_id("brg_1") && !valid_bridge_id("brg_") && !valid_bridge_id("usr_1"));
    }
}
