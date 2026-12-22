use crate::notch::{Action, DomClick, Refusal};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, WebviewWindow};

/// What a command needs before it goes on.
#[derive(Debug, PartialEq, Eq)]
pub enum Needs {
    Nothing,
    /// A keyboard or VoiceOver press of the button: Touch ID (or the Mac password) instead.
    TouchId,
    Refused(&'static str),
}

/// The page's click on the button, checked by `check` (`human_click`). No click: refused with no_click.
pub fn needs(
    click: Option<&DomClick>,
    check: impl FnOnce(&DomClick) -> Result<(), &'static str>,
) -> Needs {
    let Some(click) = click else {
        return Needs::Refused(Refusal::NoClick.code());
    };
    match check(click) {
        Ok(()) => Needs::Nothing,
        Err(code) if code == Refusal::NotMouse.code() => Needs::TouchId,
        Err(code) => Needs::Refused(code),
    }
}

/// The click check of confirm_human_click (the notch panel's). The panel is macOS only; elsewhere (the Linux test
/// build) every click is refused as unsupported, like main's check_native_click.
#[cfg(target_os = "macos")]
pub fn human_click(
    app: &AppHandle,
    window: &WebviewWindow,
    action: Action,
    click: &DomClick,
) -> Result<(), &'static str> {
    use tauri::Manager;
    let notch = app.state::<crate::notch_panel::Notch>();
    crate::notch_panel::check_click(app, window, action, click, &notch)
        .map_err(|refused| refused.code())
}

#[cfg(not(target_os = "macos"))]
pub fn human_click(
    _app: &AppHandle,
    _window: &WebviewWindow,
    _action: Action,
    _click: &DomClick,
) -> Result<(), &'static str> {
    Err("unsupported")
}

/// Touch ID (or the Mac password) with a sentence the app wrote; never passes off macOS. It blocks until the person
/// answers, so call it off the main thread.
#[cfg(target_os = "macos")]
pub fn touch_id(reason: &str) -> bool {
    one_at_a_time(|| crate::macos::touch_id(reason))
}

#[cfg(not(target_os = "macos"))]
pub fn touch_id(_reason: &str) -> bool {
    one_at_a_time(|| false)
}

fn one_at_a_time(prompt: impl FnOnce() -> bool) -> bool {
    static PROMPTING: AtomicBool = AtomicBool::new(false);
    struct Done;
    impl Drop for Done {
        fn drop(&mut self) {
            PROMPTING.store(false, Ordering::SeqCst);
        }
    }
    if PROMPTING.swap(true, Ordering::SeqCst) {
        return false;
    }
    let _done = Done;
    prompt()
}

/// The page's click on a widening button, checked with action approve.
pub fn approve_needs(app: &AppHandle, window: &WebviewWindow, click: Option<&DomClick>) -> Needs {
    approve_needs_with(click, |action, click| {
        human_click(app, window, action, click)
    })
}

fn approve_needs_with(
    click: Option<&DomClick>,
    check: impl FnOnce(Action, &DomClick) -> Result<(), &'static str>,
) -> Needs {
    needs(click, |click| check(Action::Approve, click))
}

/// Ok when nothing more is needed or Touch ID passed (`reason`: Touch ID's sentence, fixed in the app, nothing from
/// the page or an Agent); the refusal code otherwise (a failed Touch ID answers not_mouse).
pub async fn settle(needed: Needs, reason: &'static str) -> Result<(), &'static str> {
    settle_with(needed, move || touch_id(reason)).await
}

async fn settle_with(
    needed: Needs,
    touch_id: impl FnOnce() -> bool + Send + 'static,
) -> Result<(), &'static str> {
    match needed {
        Needs::Nothing => Ok(()),
        Needs::Refused(code) => Err(code),
        Needs::TouchId => {
            let passed = tauri::async_runtime::spawn_blocking(touch_id)
                .await
                .unwrap_or(false);
            if passed {
                Ok(())
            } else {
                Err(Refusal::NotMouse.code())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notch::DomRect;

    fn click() -> DomClick {
        DomClick {
            detail: 1,
            x: 10.0,
            y: 10.0,
            rect: DomRect {
                left: 0.0,
                top: 0.0,
                width: 80.0,
                height: 24.0,
            },
            keyboard: false,
        }
    }

    #[test]
    fn needs_a_person_click_touch_id_for_a_keyboard_and_refuses_no_click() {
        let click = click();
        // No click: refused before anything is checked.
        assert_eq!(needs(None, |_| Ok(())), Needs::Refused("no_click"));
        // A keyboard or VoiceOver press: Touch ID.
        assert_eq!(
            needs(Some(&click), |_| Err(Refusal::NotMouse.code())),
            Needs::TouchId
        );
        // A click the check refuses: refused with its code.
        assert_eq!(
            needs(Some(&click), |_| Err(Refusal::NotHuman.code())),
            Needs::Refused("not_human")
        );
        assert_eq!(
            needs(Some(&click), |_| Err(Refusal::ComputerUseRunning.code())),
            Needs::Refused("computer_use_running")
        );
        // The person's own click: nothing more, and the check saw that very click.
        let mut seen = None;
        assert_eq!(
            needs(Some(&click), |checked| {
                seen = Some(*checked);
                Ok(())
            }),
            Needs::Nothing
        );
        assert_eq!(seen, Some(click));
    }

    #[test]
    fn a_widening_click_is_checked_as_approve() {
        let click = click();
        let mut asked = None;
        assert_eq!(
            approve_needs_with(Some(&click), |action, _| {
                asked = Some(action);
                Err(Refusal::ComputerUseRunning.code())
            }),
            Needs::Refused("computer_use_running")
        );
        assert_eq!(asked, Some(Action::Approve));
        assert_eq!(
            approve_needs_with(None, |_, _| panic!("no click: nothing to check")),
            Needs::Refused("no_click")
        );
    }

    #[test]
    fn settle_passes_only_a_person_click_or_touch_id() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        let run = |needed: Needs, passes: bool| {
            let asked = Arc::new(AtomicBool::new(false));
            let seen = asked.clone();
            let answer = tauri::async_runtime::block_on(settle_with(needed, move || {
                seen.store(true, Ordering::SeqCst);
                passes
            }));
            (answer, asked.load(Ordering::SeqCst))
        };
        assert_eq!(run(Needs::Nothing, false), (Ok(()), false));
        assert_eq!(
            run(Needs::Refused("no_click"), true),
            (Err("no_click"), false)
        );
        assert_eq!(
            run(Needs::Refused("computer_use_running"), true),
            (Err("computer_use_running"), false)
        );
        assert_eq!(run(Needs::TouchId, true), (Ok(()), true));
        assert_eq!(run(Needs::TouchId, false), (Err("not_mouse"), true));
    }

    #[test]
    fn only_one_prompt_is_open_at_a_time() {
        assert!(one_at_a_time(|| {
            assert!(!one_at_a_time(|| panic!("a second prompt opened")));
            true
        }));
        assert!(!one_at_a_time(|| false));
        assert!(one_at_a_time(|| true));
        let notch = include_str!("notch_panel.rs");
        assert!(
            !notch.contains("macos::touch_id(") && notch.contains("crate::person::touch_id("),
            "confirm_with_touch_id asks through the shared lock"
        );
    }

    #[test]
    fn each_widening_command_waits_for_the_persons_proof() {
        let body = |source: &str, name: &str| -> String {
            let start = source
                .find(&format!("fn {name}("))
                .unwrap_or_else(|| panic!("{name}"));
            let end = source[start..]
                .find("\n}\n")
                .map_or(source.len(), |end| start + end);
            source[start..end].split_whitespace().collect()
        };
        let before = |body: &str, first: &str, then: &str, name: &str| {
            let first_at = body
                .find(first)
                .unwrap_or_else(|| panic!("{name}: {first}"));
            let then_at = body.find(then).unwrap_or_else(|| panic!("{name}: {then}"));
            assert!(first_at < then_at, "{name}: {first} before {then}");
        };
        let folders = include_str!("folders.rs");
        let computer_use = include_str!("computer_use_app.rs");

        let pick = body(folders, "folder_pick");
        before(
            &pick,
            "person::settle(person::approve_needs(&app,&window,input.click.as_ref()),PICK_REASON,).await?;",
            ".dialog()",
            "folder_pick",
        );

        let add = body(folders, "folder_add");
        before(
            &add,
            "letallowed=matchclick{Ok(click)=>{person::settle(person::approve_needs(&app,&window,click.as_ref()),ADD_REASON,).await}Err(code)=>Err(code),};",
            "channel.add(input,allowed,TIMEOUT)",
            "folder_add",
        );

        let set = body(computer_use, "computer_use_set");
        before(
            &set,
            "person::human_click(&app,&window,Action::Approve,click)",
            "person::settle(needed,WIDEN_REASON).await?;",
            "computer_use_set",
        );
        before(
            &set,
            "person::settle(needed,WIDEN_REASON).await?;",
            "set_prefs(input)",
            "computer_use_set",
        );

        let person = include_str!("person.rs");
        let approve = body(person, "approve_needs");
        assert!(
            approve.contains(
                "approve_needs_with(click,|action,click|{human_click(app,window,action,click)})"
            ),
            "approve_needs asks human_click: {approve}"
        );
        let settle = body(person, "settle");
        assert!(
            settle.contains("settle_with(needed,move||touch_id(reason)).await"),
            "settle asks Touch ID: {settle}"
        );
    }
}
