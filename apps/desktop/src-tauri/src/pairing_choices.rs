// Computer Use choices (on or off, the browser, the apps) belong to one person in one workspace. A pairing of another
// workspace or person, or one after unpairing (nobody to compare with), starts from the defaults: everything off.
// tests/pairing_choices.rs includes this file as it is, so it uses nothing else of this crate.

/// Who a pairing is for, as the keychain keeps it. Older pairings may not know the workspace or the person.
#[derive(Clone, Copy)]
pub struct Owner<'a> {
    pub tenant_id: Option<&'a str>,
    pub user_id: Option<&'a str>,
}

/// The same person in the same workspace, both known on the pairing before.
pub fn same_person(before: Option<Owner>, after: Option<Owner>) -> bool {
    matches!((before, after), (Some(before), Some(after))
        if before.tenant_id.is_some() && before.user_id.is_some()
            && before.tenant_id == after.tenant_id && before.user_id == after.user_id)
}

/// The choices after a new pairing: kept for the same person, otherwise the defaults.
pub fn choices_after_pairing<C: Default>(
    before: Option<Owner>,
    after: Option<Owner>,
    current: C,
) -> C {
    if same_person(before, after) {
        current
    } else {
        C::default()
    }
}
