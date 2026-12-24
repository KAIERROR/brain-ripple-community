use crate::{
    desktop_key::{Fields, Kind, Scope},
    notch::{Action, Refusal},
    TrustedPage,
};
use serde::{Deserialize, Serialize};
use std::future::Future;

/// The refusal a page answers by confirming the click without a proof (contract `desktopConfirmNotPaired`).
pub const NOT_PAIRED: &str = "not_paired";

/// Which key and Bridge sign.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signer {
    pub bridge_id: String,
    pub public_key: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Proof {
    pub proof: String,
    pub bridge_id: String,
}

pub trait Steps: Sync {
    /// The page asking, or None when it may not.
    fn page(&self) -> Option<TrustedPage>;
    /// The key for the workspace and person being signed for, or None.
    fn signer(&self) -> Option<Signer>;
    fn computer_use_running(&self) -> bool;
    /// Uses up the click without counting it.
    fn drop_click(&self);
    /// Uses up the click and checks it (confirm_human_click's check).
    fn press(&self, action: Action) -> Result<(), &'static str>;
    fn touch_id(&self, reason: &'static str) -> impl Future<Output = bool> + Send;
    /// Runs `then` while no server switch or pairing can happen; refused when one is going on.
    fn locked<T>(&self, then: impl FnOnce() -> Result<T, &'static str>) -> Result<T, &'static str>;
    fn sign(&self, signer: &Signer) -> Option<String>;
    /// The person uses the Agent's browser; `not_found` when none runs.
    fn take_over(&self) -> Result<(), &'static str>;
    /// The Agent may use it again.
    fn hand_back(&self) -> Result<(), &'static str>;
    /// Opens the vault's own window, for the person this Mac is paired for and who is signed in.
    fn open_vault(&self) -> Result<(), &'static str>;
}

/// The prompt's sentence: only words written here, nothing from the page, the card or an Agent. None for a yes that lasts
/// longer than its kind may: that has no sentence, so it is not signed.
pub fn reason(fields: &Fields) -> Option<&'static str> {
    Some(match (fields.kind, fields.scope) {
        (Kind::ComputerUseStep, Scope::Once) => "Brain Ripple：讓 Agent 在這台 Mac 上操作這一步",
        (Kind::ComputerUseStep, Scope::ConversationApp) => {
            "Brain Ripple：這次對話都讓 Agent 在這台 Mac 上操作這個 App"
        }
        (Kind::Approval, Scope::ConversationTool) => {
            "Brain Ripple：這次對話都讓 Agent 使用這個外部工具"
        }
        (Kind::Approval, Scope::Once) => "Brain Ripple：核准這項工作",
        (Kind::ChangeDraft, Scope::Once) => "Brain Ripple：套用準備好的變更",
        (Kind::Decision, Scope::Once) => "Brain Ripple：送出選擇",
        (Kind::TierChange, Scope::Once) => "Brain Ripple：確認身分變更",
        (Kind::Takeover, Scope::Once) => "Brain Ripple：把畫面交還給 Agent",
        (Kind::McpChange, Scope::Once) => "Brain Ripple：確認擴充工具的變更",
        (Kind::ComputerUseStep, Scope::ConversationTool)
        | (Kind::Approval, Scope::ConversationApp)
        | (
            Kind::Decision
            | Kind::TierChange
            | Kind::Takeover
            | Kind::McpChange
            | Kind::ChangeDraft,
            Scope::ConversationApp | Scope::ConversationTool,
        ) => return None,
    })
}

fn press(steps: &impl Steps, action: Action) -> Result<(), &'static str> {
    if steps.computer_use_running() {
        steps.drop_click(); // the refused press must not count for the next one
        return Err(Refusal::ComputerUseRunning.code());
    }
    steps.press(action)
}

/// True: a keyboard or VoiceOver press, which counts only after Touch ID.
fn by_keyboard(press: Result<(), &'static str>) -> Result<bool, &'static str> {
    match press {
        Ok(()) => Ok(false),
        Err(code) if code == Refusal::NotMouse.code() => Ok(true),
        Err(code) => Err(code),
    }
}

pub async fn confirm(steps: &impl Steps, fields: &Fields) -> Result<Proof, &'static str> {
    let page = steps.page().ok_or("refused")?;
    if !fields.valid() {
        return Err("invalid");
    }
    let reason = reason(fields).ok_or("invalid")?;
    // An accepted tool list or a read-only mark lasts, and a page could ask for another one than it shows.
    if fields.kind == Kind::McpChange {
        return Err("refused");
    }
    let signer = steps.signer().ok_or(NOT_PAIRED)?;
    let action = match fields.kind {
        Kind::Decision => Action::Decide,
        Kind::Approval
        | Kind::ComputerUseStep
        | Kind::TierChange
        | Kind::Takeover
        | Kind::McpChange
        | Kind::ChangeDraft => Action::Approve,
    };
    by_keyboard(press(steps, action))?;
    // Every signature waits for Touch ID or the Mac's password, whatever it is for, also after a person's click.
    if !steps.touch_id(reason).await {
        return Err(Refusal::NotMouse.code());
    }
    steps.locked(|| {
        if steps.page() != Some(page) || steps.signer().as_ref() != Some(&signer) {
            return Err("refused");
        }
        if steps.computer_use_running() {
            return Err(Refusal::ComputerUseRunning.code());
        }
        let proof = steps.sign(&signer).ok_or("refused")?;
        if fields.kind == Kind::Takeover {
            // None runs when the Agent asked for help with something else than its browser.
            let _ = steps.hand_back();
        }
        Ok(Proof {
            proof,
            bridge_id: signer.bridge_id,
        })
    })
}

/// The two buttons of the Agent's browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserButton {
    TakeOver,
    HandBack,
}

/// 「接手」 counts like 「停止」: also while Computer Use runs. 「交還」 counts like an approve.
pub async fn browser_button(steps: &impl Steps, button: BrowserButton) -> Result<(), &'static str> {
    let page = steps.page().ok_or("refused")?;
    let (pressed, reason) = match button {
        BrowserButton::TakeOver => (
            steps.press(Action::Stop),
            "Brain Ripple：接手 Agent 的瀏覽器",
        ),
        BrowserButton::HandBack => (
            press(steps, Action::Approve),
            "Brain Ripple：把瀏覽器交還給 Agent",
        ),
    };
    if by_keyboard(pressed)? && !steps.touch_id(reason).await {
        return Err(Refusal::NotMouse.code());
    }
    if steps.page() != Some(page) {
        return Err("refused");
    }
    match button {
        BrowserButton::TakeOver => steps.take_over(),
        BrowserButton::HandBack => steps.locked(|| {
            if steps.computer_use_running() {
                return Err(Refusal::ComputerUseRunning.code());
            }
            steps.hand_back()
        }),
    }
}

/// 「打開密碼庫」: only a person's own press on the app's own page. A page of the server may not even ask, and it leaves
/// the click.
pub async fn open_vault(steps: &impl Steps) -> Result<(), &'static str> {
    let own = || steps.page() == Some(TrustedPage::Own);
    if !own() {
        return Err("refused");
    }
    if by_keyboard(press(steps, Action::Approve))?
        && !steps.touch_id("Brain Ripple：打開密碼庫").await
    {
        return Err(Refusal::NotMouse.code());
    }
    steps.locked(|| {
        if !own() {
            return Err("refused");
        }
        if steps.computer_use_running() {
            return Err(Refusal::ComputerUseRunning.code());
        }
        steps.open_vault()
    })
}

// ---- Pairing ---------------------------------------------------------------------------------------------------------

pub const NOT_FROM_HERE: &str = "請在主視窗配對。";
pub const INCOMPLETE: &str = "配對資料不完整，請重新配對。";
pub const NOT_CONFIRMED: &str = "沒有通過 Touch ID 或密碼確認，沒有配對。";

pub trait PairSteps {
    fn page(&self) -> Option<TrustedPage>;
    /// The key made by desktop_key_new and the Bridge, workspace and person are all here.
    fn complete(&self) -> bool;
    /// Refused when this Mac is already paired, or the keychain can't say.
    fn may_pair(&self) -> Result<(), &'static str>;
    /// `server`: the address this app is on, the only thing the prompt names.
    fn touch_id(&self, server: &str) -> bool;
    fn locked(&self, then: impl FnOnce() -> Result<(), &'static str>) -> Result<(), &'static str>;
    fn store(&self) -> Result<(), &'static str>;
    /// Drops the key desktop_key_new made.
    fn forget_new_key(&self);
}

pub fn pair(steps: &impl PairSteps) -> Result<(), &'static str> {
    let paired = pair_checked(steps);
    if paired.is_err() {
        steps.forget_new_key();
    }
    paired
}

fn pair_checked(steps: &impl PairSteps) -> Result<(), &'static str> {
    let page = steps.page().ok_or(NOT_FROM_HERE)?;
    let ready = || {
        if steps.page().as_ref() != Some(&page) {
            return Err(NOT_FROM_HERE);
        }
        if page != TrustedPage::Own && !steps.complete() {
            return Err(INCOMPLETE);
        }
        steps.may_pair()
    };
    if let TrustedPage::Server(server) = &page {
        steps.locked(ready)?;
        if !steps.touch_id(server) {
            return Err(NOT_CONFIRMED);
        }
    }
    steps.locked(|| {
        ready()?;
        steps.store()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::sync::Mutex;

    const SERVER: &str = "https://brain.example";

    fn server(origin: &str) -> Option<TrustedPage> {
        Some(TrustedPage::Server(origin.into()))
    }

    fn fields(kind: Kind, scope: Scope) -> Fields {
        let (id, answer) = match kind {
            Kind::Approval | Kind::ComputerUseStep => ("apr_1", "approve"),
            Kind::Decision => ("dcc_1", "full"),
            Kind::TierChange => ("tch_1", "confirm"),
            Kind::Takeover => ("tko_1", "done"),
            Kind::McpChange => ("mcc_1", "accept"),
            Kind::ChangeDraft => ("chd_1", "apply"),
        };
        Fields {
            kind,
            id: id.into(),
            answer: answer.into(),
            scope,
            tenant_id: "tnt_a".into(),
            user_id: "usr_a".into(),
            issued_at: "2026-12-16T08:00:00.000Z".into(),
            fingerprint: (kind == Kind::McpChange).then(|| "a".repeat(64)),
        }
    }

    /// Every kind a page may ask for.
    const KINDS: [Kind; 6] = [
        Kind::Approval,
        Kind::ComputerUseStep,
        Kind::Decision,
        Kind::TierChange,
        Kind::Takeover,
        Kind::ChangeDraft,
    ];

    /// What the pretend app is like now. `during_prompt` happens while Touch ID is open.
    struct Mac {
        page: Option<TrustedPage>,
        signer: Option<Signer>,
        running: bool,
        switching: bool,
        press: Result<(), &'static str>,
        passes: bool,
        browser: Result<(), &'static str>,
        during_prompt: fn(&mut Mac),
        done: Vec<String>,
    }

    fn signer(bridge_id: &str) -> Option<Signer> {
        Some(Signer {
            bridge_id: bridge_id.into(),
            public_key: "key".into(),
        })
    }

    fn mac() -> Mac {
        Mac {
            page: server(SERVER),
            signer: signer("brg_a"),
            running: false,
            switching: false,
            press: Ok(()),
            passes: true,
            browser: Ok(()),
            during_prompt: |_| {},
            done: vec![],
        }
    }

    struct Pretend(Mutex<Mac>);

    impl Pretend {
        fn did(&self, what: impl Into<String>) {
            self.0.lock().unwrap().done.push(what.into());
        }
    }

    impl Steps for Pretend {
        fn page(&self) -> Option<TrustedPage> {
            self.0.lock().unwrap().page.clone()
        }
        fn signer(&self) -> Option<Signer> {
            self.0.lock().unwrap().signer.clone()
        }
        fn computer_use_running(&self) -> bool {
            self.0.lock().unwrap().running
        }
        fn drop_click(&self) {
            self.did("drop click");
        }
        fn press(&self, action: Action) -> Result<(), &'static str> {
            self.did(format!("press {action:?}"));
            self.0.lock().unwrap().press
        }
        async fn touch_id(&self, reason: &'static str) -> bool {
            self.did(reason);
            let mut mac = self.0.lock().unwrap();
            (mac.during_prompt)(&mut mac);
            mac.passes
        }
        fn locked<T>(
            &self,
            then: impl FnOnce() -> Result<T, &'static str>,
        ) -> Result<T, &'static str> {
            if self.0.lock().unwrap().switching {
                return Err("switching");
            }
            then()
        }
        fn sign(&self, signer: &Signer) -> Option<String> {
            self.did(format!("sign {}", signer.bridge_id));
            Some("proof".into())
        }
        fn take_over(&self) -> Result<(), &'static str> {
            self.did("take over");
            self.0.lock().unwrap().browser
        }
        fn hand_back(&self) -> Result<(), &'static str> {
            self.did("hand back");
            self.0.lock().unwrap().browser
        }
        fn open_vault(&self) -> Result<(), &'static str> {
            self.did("open vault");
            Ok(())
        }
    }

    fn run(mac: Mac, fields: &Fields) -> (Result<Proof, &'static str>, Vec<String>) {
        let pretend = Pretend(Mutex::new(mac));
        let answer = tauri::async_runtime::block_on(confirm(&pretend, fields));
        (answer, pretend.0.into_inner().unwrap().done)
    }

    fn sentence(fields: &Fields) -> &'static str {
        reason(fields).expect("a sentence for the prompt")
    }

    fn proof() -> Result<Proof, &'static str> {
        Ok(Proof {
            proof: "proof".into(),
            bridge_id: "brg_a".into(),
        })
    }

    /// Every kind is signed only after Touch ID, even for one time only and even after a person's click.
    #[test]
    fn every_kind_is_signed_only_after_touch_id_even_after_a_persons_click() {
        for page in [Some(TrustedPage::Own), server(SERVER)] {
            for kind in KINDS {
                let card = fields(kind, Scope::Once);
                let press = if kind == Kind::Decision {
                    "press Decide"
                } else {
                    "press Approve"
                };
                let clicked = |passes| Mac {
                    page: page.clone(),
                    passes,
                    ..mac()
                };
                let after: &[&str] = match kind {
                    Kind::Takeover => &["hand back"],
                    _ => &[],
                };
                let (answer, done) = run(clicked(true), &card);
                assert_eq!(answer, proof(), "{kind:?}");
                assert_eq!(
                    done[..3],
                    [press, sentence(&card), "sign brg_a"],
                    "{kind:?}"
                );
                assert_eq!(done[3..], *after, "{kind:?}");
                let (answer, done) = run(clicked(false), &card);
                assert_eq!(answer, Err("not_mouse"), "{kind:?}");
                assert_eq!(done, [press, sentence(&card)], "{kind:?}");
            }
        }
    }

    const OPEN_VAULT: &str = "Brain Ripple：打開密碼庫";

    fn open(mac: Mac) -> (Result<(), &'static str>, Vec<String>) {
        let pretend = Pretend(Mutex::new(mac));
        let answer = tauri::async_runtime::block_on(open_vault(&pretend));
        (answer, pretend.0.into_inner().unwrap().done)
    }

    fn own() -> Mac {
        Mac {
            page: Some(TrustedPage::Own),
            ..mac()
        }
    }

    #[test]
    fn a_persons_press_on_the_apps_own_page_opens_the_vault() {
        let (answer, done) = open(own());
        assert_eq!(answer, Ok(()));
        assert_eq!(done, ["press Approve", "open vault"]);
    }

    #[test]
    fn no_other_page_can_ask_for_the_vault() {
        for page in [server(SERVER), None] {
            assert_eq!(open(Mac { page, ..mac() }), (Err("refused"), vec![]));
        }
    }

    #[test]
    fn a_press_that_no_person_made_never_opens_the_vault() {
        let robot = Mac {
            press: Err("not_human"),
            ..own()
        };
        assert_eq!(
            open(robot),
            (Err("not_human"), vec!["press Approve".to_owned()])
        );
        let running = Mac {
            running: true,
            ..own()
        };
        assert_eq!(
            open(running),
            (Err("computer_use_running"), vec!["drop click".to_owned()])
        );
        let switching = Mac {
            switching: true,
            ..own()
        };
        assert_eq!(
            open(switching),
            (Err("switching"), vec!["press Approve".to_owned()])
        );
    }

    #[test]
    fn a_keyboard_press_opens_the_vault_only_after_touch_id() {
        type Change = (fn(&mut Mac), &'static str);

        let keyboard = || Mac {
            press: Err("not_mouse"),
            ..own()
        };
        let (answer, done) = open(keyboard());
        assert_eq!(answer, Ok(()));
        assert_eq!(done, ["press Approve", OPEN_VAULT, "open vault"]);
        let changes: [Change; 3] = [
            (|mac| mac.passes = false, "not_mouse"),
            (|mac| mac.page = server(SERVER), "refused"),
            (|mac| mac.running = true, "computer_use_running"),
        ];
        for (during_prompt, refusal) in changes {
            let (answer, done) = open(Mac {
                during_prompt,
                ..keyboard()
            });
            assert_eq!(answer, Err(refusal));
            assert_eq!(done, ["press Approve", OPEN_VAULT], "{refusal}");
        }
    }

    #[test]
    fn a_refused_page_or_a_mac_without_a_key_leaves_the_click() {
        let card = fields(Kind::Approval, Scope::Once);
        for running in [false, true] {
            let elsewhere = Mac {
                page: None,
                running,
                ..mac()
            };
            assert_eq!(run(elsewhere, &card), (Err("refused"), vec![]));
            let without_key = Mac {
                signer: None,
                running,
                ..mac()
            };
            assert_eq!(run(without_key, &card), (Err("not_paired"), vec![]));
        }
        let whole_conversation = fields(Kind::Approval, Scope::ConversationApp);
        assert_eq!(run(mac(), &whole_conversation), (Err("invalid"), vec![]));
    }

    /// Not for any page, however it was pressed: the click stays, nothing is asked, nothing is signed.
    #[test]
    fn no_page_gets_an_mcp_change_signed() {
        for page in [Some(TrustedPage::Own), server(SERVER)] {
            for answer in ["accept", "mark_readonly"] {
                let change = Fields {
                    answer: answer.into(),
                    ..fields(Kind::McpChange, Scope::Once)
                };
                assert!(change.valid(), "{answer}");
                // A page cannot send what the person read, so what it sends is not even a change.
                let sent = Fields {
                    fingerprint: None,
                    ..change.clone()
                };
                let on_page = Mac {
                    page: page.clone(),
                    ..mac()
                };
                assert_eq!(run(on_page, &sent), (Err("invalid"), vec![]), "{answer}");
                for press in [Ok(()), Err("not_mouse")] {
                    let now = Mac {
                        page: page.clone(),
                        press,
                        ..mac()
                    };
                    assert_eq!(
                        run(now, &change),
                        (Err("refused"), vec![]),
                        "{answer} {press:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn no_kind_is_signed_while_computer_use_runs_or_for_a_refused_click() {
        for kind in KINDS {
            let card = fields(kind, Scope::Once);
            let running = Mac {
                running: true,
                ..mac()
            };
            assert_eq!(
                run(running, &card),
                (Err("computer_use_running"), vec!["drop click".to_owned()]),
                "{kind:?}"
            );
            let robot = Mac {
                press: Err("not_human"),
                ..mac()
            };
            let (answer, done) = run(robot, &card);
            assert_eq!(answer, Err("not_human"), "{kind:?}");
            assert_eq!(done.len(), 1, "{kind:?}: {done:?}");
        }
    }

    #[test]
    fn a_keyboard_press_is_signed_only_after_touch_id() {
        let mut sentences = std::collections::BTreeSet::new();
        for kind in KINDS {
            let keyboard = |passes| Mac {
                press: Err("not_mouse"),
                passes,
                ..mac()
            };
            let card = fields(kind, Scope::Once);
            let (answer, done) = run(keyboard(true), &card);
            assert_eq!(answer, proof(), "{kind:?}");
            assert_eq!(done[1..3], [sentence(&card), "sign brg_a"], "{kind:?}");
            assert_eq!(done.len(), if kind == Kind::Takeover { 4 } else { 3 });
            assert!(sentences.insert(sentence(&card)), "{kind:?}");
            let (answer, done) = run(keyboard(false), &card);
            assert_eq!(answer, Err("not_mouse"), "{kind:?}");
            assert_eq!(done[1..], [sentence(&card)], "{kind:?}");
        }
    }

    #[test]
    fn a_computer_use_step_always_asks_touch_id() {
        for scope in [Scope::Once, Scope::ConversationApp] {
            let step = fields(Kind::ComputerUseStep, scope);
            let (answer, done) = run(mac(), &step);
            assert_eq!(answer, proof(), "{scope:?}");
            assert_eq!(done, ["press Approve", sentence(&step), "sign brg_a"]);
            let cancelled = Mac {
                passes: false,
                ..mac()
            };
            let (answer, done) = run(cancelled, &step);
            assert_eq!(answer, Err("not_mouse"), "{scope:?}");
            assert_eq!(done, ["press Approve", sentence(&step)]);
        }
        assert_ne!(
            sentence(&fields(Kind::ComputerUseStep, Scope::Once)),
            sentence(&fields(Kind::ComputerUseStep, Scope::ConversationApp))
        );
    }

    #[test]
    fn a_prepared_change_always_asks_touch_id() {
        let draft = fields(Kind::ChangeDraft, Scope::Once);
        let (answer, done) = run(mac(), &draft);
        assert_eq!(answer, proof());
        assert_eq!(done, ["press Approve", sentence(&draft), "sign brg_a"]);
        let cancelled = Mac {
            passes: false,
            ..mac()
        };
        let (answer, done) = run(cancelled, &draft);
        assert_eq!(answer, Err("not_mouse"));
        assert_eq!(done, ["press Approve", sentence(&draft)]);
    }

    #[test]
    fn a_tool_for_the_whole_conversation_always_asks_touch_id() {
        let tool = fields(Kind::Approval, Scope::ConversationTool);
        let (answer, done) = run(mac(), &tool);
        assert_eq!(answer, proof());
        assert_eq!(done, ["press Approve", sentence(&tool), "sign brg_a"]);
        let cancelled = Mac {
            passes: false,
            ..mac()
        };
        let (answer, done) = run(cancelled, &tool);
        assert_eq!(answer, Err("not_mouse"));
        assert_eq!(done, ["press Approve", sentence(&tool)]);
        let running = Mac {
            running: true,
            ..mac()
        };
        let (answer, done) = run(running, &tool);
        assert_eq!(answer, Err("computer_use_running"));
        assert_eq!(done, ["drop click"]);
        // The prompt says that the yes lasts for the conversation.
        assert_ne!(
            sentence(&tool),
            sentence(&fields(Kind::Approval, Scope::Once))
        );
    }

    #[test]
    fn a_tool_for_the_whole_conversation_is_not_signed_without_a_persons_click() {
        let tool = fields(Kind::Approval, Scope::ConversationTool);
        let robot = Mac {
            press: Err("not_human"),
            ..mac()
        };
        assert_eq!(
            run(robot, &tool),
            (Err("not_human"), vec!["press Approve".to_owned()])
        );
    }

    #[test]
    fn the_prompt_uses_the_names_the_settings_page_uses() {
        let said = |kind| sentence(&fields(kind, Scope::Once));
        assert_eq!(said(Kind::TierChange), "Brain Ripple：確認身分變更");
        assert_eq!(said(Kind::McpChange), "Brain Ripple：確認擴充工具的變更");
    }

    /// `Fields::valid` stops these first; without it there would still be nothing to say, so nothing to sign.
    #[test]
    fn a_yes_that_lasts_too_long_for_its_kind_has_no_sentence_and_is_not_signed() {
        for kind in KINDS.into_iter().chain([Kind::McpChange]) {
            for scope in [Scope::Once, Scope::ConversationApp, Scope::ConversationTool] {
                let card = fields(kind, scope);
                let known = match scope {
                    Scope::Once => true,
                    Scope::ConversationApp => kind == Kind::ComputerUseStep,
                    Scope::ConversationTool => kind == Kind::Approval,
                };
                assert_eq!(reason(&card).is_some(), known, "{kind:?} {scope:?}");
                if !known {
                    assert_eq!(
                        run(mac(), &card),
                        (Err("invalid"), vec![]),
                        "{kind:?} {scope:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn nothing_is_signed_when_the_app_changed_during_the_prompt() {
        type Change = fn(&mut Mac);
        let changes: [(Change, &str); 6] = [
            (|mac| mac.page = None, "refused"),
            (|mac| mac.page = server("https://other.example"), "refused"),
            (|mac| mac.signer = signer("brg_b"), "refused"),
            (|mac| mac.signer = None, "refused"),
            (|mac| mac.switching = true, "switching"),
            (|mac| mac.running = true, "computer_use_running"),
        ];
        for (during_prompt, code) in changes {
            for (kind, press) in [
                (Kind::ComputerUseStep, Ok(())),
                (Kind::ChangeDraft, Ok(())),
                (Kind::Approval, Err("not_mouse")),
            ] {
                let (answer, done) = run(
                    Mac {
                        press,
                        during_prompt,
                        ..mac()
                    },
                    &fields(kind, Scope::Once),
                );
                assert_eq!(answer, Err(code), "{kind:?}");
                assert_eq!(done.len(), 2, "{kind:?}: {done:?}");
            }
        }
    }

    /// The Agent asked for help with something else than its browser, so there is none to hand back.
    #[test]
    fn a_takeover_is_signed_also_without_an_agent_browser() {
        let none = Mac {
            browser: Err("not_found"),
            ..mac()
        };
        let card = fields(Kind::Takeover, Scope::Once);
        let (answer, done) = run(none, &card);
        assert_eq!(answer, proof());
        assert_eq!(
            done,
            ["press Approve", sentence(&card), "sign brg_a", "hand back"]
        );
    }

    fn run_button(mac: Mac, button: BrowserButton) -> (Result<(), &'static str>, Vec<String>) {
        let pretend = Pretend(Mutex::new(mac));
        let answer = tauri::async_runtime::block_on(browser_button(&pretend, button));
        (answer, pretend.0.into_inner().unwrap().done)
    }

    const BUTTONS: [(BrowserButton, &str, &str); 2] = [
        (BrowserButton::TakeOver, "press Stop", "take over"),
        (BrowserButton::HandBack, "press Approve", "hand back"),
    ];

    #[test]
    fn the_browsers_buttons_need_one_press_of_a_person() {
        for (button, press, does) in BUTTONS {
            let (answer, done) = run_button(mac(), button);
            assert_eq!(
                (answer, &done[..]),
                (Ok(()), &[press.into(), does.into()][..])
            );
            for refusal in ["no_click", "not_human", "stale"] {
                let robot = Mac {
                    press: Err(refusal),
                    ..mac()
                };
                let (answer, done) = run_button(robot, button);
                assert_eq!((answer, done.len()), (Err(refusal), 1), "{button:?}");
            }
            let elsewhere = Mac {
                page: None,
                ..mac()
            };
            assert_eq!(run_button(elsewhere, button), (Err("refused"), vec![]));
            let none = Mac {
                browser: Err("not_found"),
                ..mac()
            };
            assert_eq!(run_button(none, button).0, Err("not_found"));
        }
    }

    #[test]
    fn a_keyboard_press_of_them_needs_touch_id_and_the_same_page_after_it() {
        for (button, _, does) in BUTTONS {
            let keyboard = || Mac {
                press: Err("not_mouse"),
                ..mac()
            };
            let (answer, done) = run_button(keyboard(), button);
            assert_eq!((answer, done.len()), (Ok(()), 3), "{done:?}");
            assert!(done[1].starts_with("Brain Ripple："), "{done:?}");
            let refusals = [
                (
                    Mac {
                        passes: false,
                        ..keyboard()
                    },
                    "not_mouse",
                ),
                (
                    Mac {
                        during_prompt: |mac| mac.page = None,
                        ..keyboard()
                    },
                    "refused",
                ),
            ];
            for (mac, why) in refusals {
                let (answer, done) = run_button(mac, button);
                assert_eq!(answer, Err(why), "{button:?}");
                assert!(!done.contains(&does.to_owned()), "{done:?}");
            }
        }
    }

    /// 「接手」 is a stop, so it works whatever goes on; 「交還」 waits like every approve.
    #[test]
    fn only_taking_over_works_while_computer_use_runs_or_the_server_switches() {
        let running = || Mac {
            running: true,
            ..mac()
        };
        assert_eq!(run_button(running(), BrowserButton::TakeOver).0, Ok(()));
        assert_eq!(
            run_button(running(), BrowserButton::HandBack),
            (Err("computer_use_running"), vec!["drop click".to_owned()])
        );
        let switching = || Mac {
            switching: true,
            ..mac()
        };
        assert_eq!(run_button(switching(), BrowserButton::TakeOver).0, Ok(()));
        assert_eq!(
            run_button(switching(), BrowserButton::HandBack).0,
            Err("switching")
        );
        let started_meanwhile = Mac {
            press: Err("not_mouse"),
            during_prompt: |mac| mac.running = true,
            ..mac()
        };
        let (answer, done) = run_button(started_meanwhile, BrowserButton::HandBack);
        assert_eq!((answer, done.len()), (Err("computer_use_running"), 2));
    }

    // ---- Pairing ----

    struct Pairing {
        page: Option<TrustedPage>,
        complete: bool,
        may_pair: Result<(), &'static str>,
        switching: bool,
        passes: bool,
        stores: Result<(), &'static str>,
        during_prompt: fn(&mut Pairing),
        done: Vec<String>,
    }

    fn pairing() -> Pairing {
        Pairing {
            page: server(SERVER),
            complete: true,
            may_pair: Ok(()),
            switching: false,
            passes: true,
            stores: Ok(()),
            during_prompt: |_| {},
            done: vec![],
        }
    }

    struct PretendPairing(RefCell<Pairing>);

    impl PairSteps for PretendPairing {
        fn page(&self) -> Option<TrustedPage> {
            self.0.borrow().page.clone()
        }
        fn complete(&self) -> bool {
            self.0.borrow().complete
        }
        fn may_pair(&self) -> Result<(), &'static str> {
            self.0.borrow().may_pair
        }
        fn touch_id(&self, server: &str) -> bool {
            let mut now = self.0.borrow_mut();
            now.done.push(format!("ask {server}"));
            (now.during_prompt)(&mut now);
            now.passes
        }
        fn locked(
            &self,
            then: impl FnOnce() -> Result<(), &'static str>,
        ) -> Result<(), &'static str> {
            if self.0.borrow().switching {
                return Err("switching");
            }
            then()
        }
        fn store(&self) -> Result<(), &'static str> {
            self.0.borrow_mut().done.push("store".into());
            self.0.borrow().stores
        }
        fn forget_new_key(&self) {
            self.0.borrow_mut().done.push("forget".into());
        }
    }

    fn run_pairing(pairing: Pairing) -> (Result<(), &'static str>, Vec<String>) {
        let pretend = PretendPairing(RefCell::new(pairing));
        let answer = pair(&pretend);
        (answer, pretend.0.into_inner().done)
    }

    const ASK: &str = "ask https://brain.example";

    #[test]
    fn the_servers_page_pairs_only_after_touch_id() {
        let (answer, done) = run_pairing(pairing());
        assert_eq!((answer, done), (Ok(()), vec![ASK.into(), "store".into()]));
        let (answer, done) = run_pairing(Pairing {
            passes: false,
            ..pairing()
        });
        assert_eq!(answer, Err(NOT_CONFIRMED));
        assert_eq!(done, [ASK, "forget"]);
        let (answer, done) = run_pairing(Pairing {
            stores: Err("keychain"),
            ..pairing()
        });
        assert_eq!(answer, Err("keychain"));
        assert_eq!(done, [ASK, "store", "forget"]);
    }

    /// No prompt for a pairing that can't happen: already paired, something missing, another page, a switch going on.
    #[test]
    fn a_pairing_that_cannot_happen_shows_no_prompt() {
        let refused = [
            (
                Pairing {
                    may_pair: Err("paired"),
                    ..pairing()
                },
                "paired",
            ),
            (
                Pairing {
                    complete: false,
                    ..pairing()
                },
                INCOMPLETE,
            ),
            (
                Pairing {
                    page: None,
                    ..pairing()
                },
                NOT_FROM_HERE,
            ),
            (
                Pairing {
                    switching: true,
                    ..pairing()
                },
                "switching",
            ),
        ];
        for (pairing, why) in refused {
            let (answer, done) = run_pairing(pairing);
            assert_eq!(answer, Err(why));
            assert_eq!(done, ["forget"], "{why}");
        }
    }

    #[test]
    fn nothing_is_paired_when_the_app_changed_during_the_prompt() {
        type Change = fn(&mut Pairing);
        let changes: [(Change, &str); 5] = [
            (|now| now.page = None, NOT_FROM_HERE),
            (
                |now| now.page = server("https://other.example"),
                NOT_FROM_HERE,
            ),
            (|now| now.switching = true, "switching"),
            (|now| now.may_pair = Err("paired"), "paired"),
            (|now| now.complete = false, INCOMPLETE),
        ];
        for (during_prompt, why) in changes {
            let (answer, done) = run_pairing(Pairing {
                during_prompt,
                ..pairing()
            });
            assert_eq!(answer, Err(why));
            assert_eq!(done, [ASK, "forget"], "{why}");
        }
    }

    /// The app's own page: as before, no prompt, and a token alone is enough.
    #[test]
    fn the_apps_own_page_pairs_without_a_prompt() {
        for complete in [true, false] {
            let (answer, done) = run_pairing(Pairing {
                page: Some(TrustedPage::Own),
                complete,
                ..pairing()
            });
            assert_eq!((answer, done), (Ok(()), vec!["store".to_owned()]));
        }
    }
}
