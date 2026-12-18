import Foundation
import LocalAuthentication
import Security

// The person's window without its drawing. Run with test.sh; the Keychain and the question are fakes.

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

private let password = "Fake-pw-0001", account = "someone@example.test", site = "https://login.example.test"
private let key = "JBSWY3DPEHPK3PXP"

/// Items in memory, and which of them were read in clear.
private final class FakeKeychain {
    var data: [String: Data] = [:]
    var opened: [String] = []
    var answer = errSecSuccess

    lazy var vault = VaultKeychain(accessGroup: "EXAMPLE.vault.tests", owner: PairedOwner(workspaceID: "tnt_" + UUID().uuidString, userID: "usr_" + UUID().uuidString)!, find: { [unowned self] query, result in
        guard answer == errSecSuccess else { return answer }
        let query = query as! [String: Any], found = keys(query)
        guard let first = found.first else { return errSecItemNotFound }
        if query[kSecReturnData as String] as? Bool == true {
            opened.append(first)
            result?.pointee = data[first]! as CFData
        } else if query[kSecReturnAttributes as String] as? Bool == true {
            result?.pointee = found.map { [kSecAttrAccount as String: $0] } as CFArray
        }
        return errSecSuccess
    }, remove: { [unowned self] query in
        let found = keys(query as! [String: Any])
        found.forEach { data[$0] = nil }
        return found.isEmpty ? errSecItemNotFound : errSecSuccess
    }, add: { [unowned self] query in
        let query = query as! [String: Any], account = query[kSecAttrAccount as String] as! String
        guard data[account] == nil else { return errSecDuplicateItem }
        data[account] = query[kSecValueData as String] as? Data
        return errSecSuccess
    }, update: { [unowned self] query, change in
        let found = keys(query as! [String: Any])
        found.forEach { data[$0] = (change as! [String: Any])[kSecValueData as String] as? Data }
        return found.isEmpty ? errSecItemNotFound : errSecSuccess
    })
    // One vault only, so the mark of a wipe, under its own service, is never there.
    private func keys(_ query: [String: Any]) -> [String] {
        guard (query[kSecAttrService as String] as? String)?.hasSuffix(".leaving") != true else { return [] }
        return data.keys.filter { (query[kSecAttrAccount as String] as? String).map($0.isEqual) ?? true }
    }
}

private final class FakeConfirm: VaultConfirming {
    var asked: [VaultOwner.Action] = [], cancelled = 0
    var answer: ((Bool) -> Void)?
    func ask(_ action: VaultOwner.Action, _ answer: @escaping (Bool) -> Void) { asked.append(action); self.answer = answer }
    func cancel() { cancelled += 1 }
}

private final class Desk {
    let keychain = FakeKeychain(), confirm = FakeConfirm()
    var time = Date(timeIntervalSince1970: 1_700_000_000), timers: [(TimeInterval, () -> Void)] = [], records: [String] = [], front = true
    lazy var owner: VaultOwner = {
        let owner = VaultOwner(vault: keychain.vault, lockFile: NSTemporaryDirectory() + "vault-owner-\(UUID().uuidString).lock", confirm: confirm,
                               now: { [unowned self] in time }, later: { [unowned self] in timers.append(($0, $1)) },
                               record: { [unowned self] in records.append(VaultRecord.line($0, $1, $2)) })
        owner.isFront = { [unowned self] in front }
        return owner
    }()
    /// One saved item, the list open.
    static func withItem() -> (Desk, UUID) {
        let desk = Desk()
        desk.owner.open()
        _ = desk.owner.add(draft())
        (desk.keychain.opened, desk.records) = ([], [])
        return (desk, desk.owner.lines[0].itemID)
    }
    func item(_ id: UUID) -> VaultLoginItem? { keychain.data[id.uuidString].flatMap { try? JSONDecoder().decode(VaultLoginItem.self, from: $0) } }
    func hasOpened(_ id: UUID) -> Bool { keychain.opened.contains(id.uuidString) }
}

private func draft(name: String = "Work", sites: String = site, username: String = account, password: String = password, codeKey: String = "") -> VaultOwner.Draft {
    .init(name: name, sites: sites, username: username, password: password, codeKey: codeKey)
}

@main
private struct VaultOwnerTests {
    static func main() {
        adds()
        views()
        focus()
        changes()
        deletes()
        unreadable()
        question()
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }

    static func adds() {
        let desk = Desk(), owner = desk.owner
        owner.open()
        check(owner.lines.isEmpty && owner.say == nil, "an empty vault is an empty list")
        for (bad, say, what) in [(draft(name: " "), VaultOwner.Say.badName, "an empty name"), (draft(name: "my " + password), .badName, "a name with the password"),
                                 (draft(name: "\(account)"), .badName, "a name with the account"), (draft(sites: ""), .badSite, "no site"),
                                 (draft(sites: site + "\nhttps://localhost"), .badSite, "one bad site among good ones"), (draft(sites: site + "/login"), .badSite, "a site with a path"),
                                 (draft(codeKey: "not a key 01"), .badCode, "a code key that is none"), (draft(password: ""), .noPassword, "no password")] {
            check(!owner.add(bad) && owner.say == say && desk.keychain.data.isEmpty, "\(what) is not saved, and the window says why")
        }
        check(owner.add(draft(sites: " \(site)/ \n\nhttps://shop.example.test:8443", codeKey: "jbsw y3dp-ehpk 3pxp")) && owner.say == .saved, "a new item is saved")
        let id = owner.lines[0].itemID
        check(owner.lines == [VaultListing(itemID: id, name: "Work", origins: [site, "https://shop.example.test:8443"], hasCode: true)], "it is on the list with its sites and its code")
        check(desk.item(id)?.totp?.secret == key && desk.item(id)?.password == password, "its code key is stored without the blanks")
        check(desk.confirm.asked.isEmpty, "a new item needs no question")
        check(!owner.add(draft(name: "work")) && owner.say == .nameTaken && owner.lines.count == 1, "a second one of the same name on one site is refused")
        desk.keychain.opened = []
        owner.open()
        check(!desk.hasOpened(id) && owner.lines.count == 1, "the list opens no item")
        check(owner.hasChanged, "the app can be told that something changed")
    }

    static func views() {
        let (desk, id) = Desk.withItem(), owner = desk.owner
        owner.view(id)
        check(desk.confirm.asked == [.view] && !desk.hasOpened(id) && owner.shown == nil, "before the answer the item is not read")
        owner.delete(id)
        owner.change(id, draft(name: "Other"))
        check(!owner.add(draft(name: "Third")) && desk.confirm.asked == [.view] && owner.lines.map(\.name) == ["Work"], "while one question is open nothing else is done")
        desk.confirm.answer?(false)
        check(!desk.hasOpened(id) && owner.shown == nil && owner.say == .notConfirmed, "after a no it is not read either")
        desk.confirm.answer?(true)
        check(!desk.hasOpened(id) && owner.shown == nil, "a second answer to the same question does nothing")

        owner.view(id)
        desk.confirm.answer?(true)
        check(owner.shown == .init(id: id, username: account, password: password), "after a yes it is shown")
        check(desk.timers.last?.0 == 30, "for 30 seconds")
        let first = desk.timers.last!.1
        owner.hide()
        check(owner.shown == nil, "it can be hidden before")
        owner.view(id)
        check(desk.confirm.asked == [.view, .view, .view] && owner.shown == nil, "seeing it again asks again")
        desk.confirm.answer?(true)
        first()
        check(owner.shown != nil, "the end of an earlier time does not cut this one short")
        desk.timers.last!.1()
        check(owner.shown == nil, "when the time is over it is hidden")
        check(desk.records == ["view \(id.uuidString.lowercased()) cancelled", "view \(id.uuidString.lowercased()) done", "view \(id.uuidString.lowercased()) done"],
              "the record holds the action, the number and the result, and no more")
    }

    static func focus() {
        let (desk, id) = Desk.withItem(), owner = desk.owner
        owner.view(id)
        owner.lostFront()
        desk.front = false
        desk.confirm.answer?(true)
        check(owner.shown == nil && !desk.hasOpened(id), "confirmed, but the window is not in front: nothing is read yet")
        desk.front = true
        owner.cameFront()
        check(owner.shown != nil, "back in front it is shown")
        owner.lostFront()
        check(owner.shown == nil, "when the focus goes it is hidden")
        owner.cameFront()
        check(owner.shown == nil, "and does not come back by itself")

        desk.keychain.opened = []
        desk.front = false
        owner.view(id)
        desk.confirm.answer?(true)
        desk.time += 6
        desk.front = true
        owner.cameFront()
        check(owner.shown == nil && !desk.hasOpened(id), "a window that comes back too late must ask again")

        owner.view(id)
        desk.confirm.answer?(true)
        owner.leave()
        check(owner.shown == nil, "leaving hides it")
        desk.keychain.opened = []
        owner.view(id)
        owner.leave()
        desk.confirm.answer?(true)
        check(desk.confirm.cancelled == 1 && !desk.hasOpened(id) && owner.shown == nil && !owner.isAsking, "a question left open is taken back, and its answer does nothing")
        desk.front = false
        owner.view(id)
        desk.confirm.answer?(true)
        owner.leave()
        desk.front = true
        owner.cameFront()
        check(owner.shown == nil && !desk.hasOpened(id), "after leaving, an item that was still to be shown is not")
    }

    static func changes() {
        let (desk, id) = Desk.withItem(), owner = desk.owner
        let before = desk.keychain.data
        var closed = 0
        let other = "https://other.example.test"
        owner.change(id, draft(sites: other, username: "", password: "")) { closed += 1 }
        check(desk.confirm.asked == [.change] && !desk.hasOpened(id) && desk.keychain.data == before, "also a change of only the site asks first")
        desk.confirm.answer?(false)
        check(desk.keychain.data == before && closed == 0 && owner.say == .notConfirmed, "without a yes nothing changes and the form stays")
        owner.change(id, draft(sites: other, username: "", password: "")) { closed += 1 }
        desk.confirm.answer?(true)
        check(desk.item(id)?.origins == [other] && owner.lines[0].origins == [other] && closed == 1, "after a yes the site changes")
        check(desk.item(id)?.password == password && desk.item(id)?.username == account, "what was left empty stays as it was")
        owner.change(id, draft(sites: other, username: "new", password: "Fake-pw-0002", codeKey: key))
        desk.confirm.answer?(true)
        check(desk.item(id)?.password == "Fake-pw-0002" && desk.item(id)?.username == "new" && owner.lines[0].hasCode, "what was typed replaces it")
        owner.change(id, draft(sites: other, username: "", password: ""))
        desk.confirm.answer?(true)
        check(desk.item(id)?.totp?.secret == key, "a code key left empty stays too")
        let asked = desk.confirm.asked.count
        owner.change(id, draft(sites: "http://login.example.test"))
        check(desk.confirm.asked.count == asked && owner.say == .badSite, "a bad site is refused before the question")
        owner.change(UUID(), draft())
        check(desk.confirm.asked.count == asked, "an item that is not on the list cannot be changed")
        check(owner.shown == nil, "a change never shows the old password")
    }

    static func deletes() {
        let (desk, id) = Desk.withItem(), owner = desk.owner
        owner.delete(id)
        check(desk.confirm.asked == [.delete] && desk.item(id) != nil, "deleting asks first")
        desk.confirm.answer?(false)
        check(desk.item(id) != nil && owner.lines.count == 1, "without a yes the item stays")
        owner.delete(id)
        desk.confirm.answer?(true)
        check(desk.item(id) == nil && owner.lines.isEmpty && owner.say == .deleted, "after a yes it is gone")
        check(!desk.hasOpened(id), "deleting does not read it")
        check(desk.records.map { $0.split(separator: " ").last! } == ["cancelled", "done"], "both are on the record")
    }

    static func unreadable() {
        let (desk, id) = Desk.withItem(), owner = desk.owner
        let before = desk.keychain.data
        desk.keychain.answer = errSecInteractionNotAllowed
        owner.open()
        check(owner.lines.isEmpty && owner.say == .unreadable, "a vault that cannot be read is not shown as an empty one")
        check(!owner.add(draft(name: "New")) && desk.keychain.data == before, "and nothing is written over it")
        desk.keychain.answer = errSecSuccess
        check(!owner.add(draft(name: "New")) && owner.say == .unreadable && desk.keychain.data == before, "also when it can be read again, until it is opened again")
        desk.keychain.data["\(UUID())".uppercased()] = before[id.uuidString]
        desk.keychain.data[VaultIndex.number.uuidString] = nil
        let lost = desk.keychain.data
        owner.open()
        check(owner.say == .unreadable && owner.lines.isEmpty && !owner.add(draft(name: "New")) && desk.keychain.data == lost, "a vault that lost its list stays as it is, with every password")
        desk.keychain.data = before
        owner.open()
        owner.view(id)
        desk.keychain.data[id.uuidString] = nil
        desk.confirm.answer?(true)
        check(owner.shown == nil && owner.say == .gone, "an item that went meanwhile is said to be gone")
    }

    /// The system's question, with a stand-in for it: no window of the system opens here.
    static func question() {
        final class Context: LAContext {
            var able = true, policies: [LAPolicy] = [], ended = 0, answer: ((Bool, Error?) -> Void)?
            override func canEvaluatePolicy(_ policy: LAPolicy, error: NSErrorPointer) -> Bool { able }
            override func evaluatePolicy(_ policy: LAPolicy, localizedReason: String, reply: @escaping (Bool, Error?) -> Void) { policies.append(policy); answer = reply }
            override func invalidate() { ended += 1 }
        }
        var made: [Context] = [], able = true
        let confirm = VaultConfirm(make: {
            let context = Context()
            (context.able, context.touchIDAuthenticationAllowableReuseDuration) = (able, 300)
            made.append(context)
            return context
        })
        var answers: [Bool] = []
        confirm.ask(.view) { answers.append($0) }
        confirm.ask(.delete) { answers.append($0) }
        check(made.count == 2 && made[0] !== made[1] && made[0].ended == 1, "each action gets a question of its own")
        check(made.allSatisfy { $0.touchIDAuthenticationAllowableReuseDuration == 0 }, "an earlier finger does not count")
        check(made.allSatisfy { $0.policies == [.deviceOwnerAuthentication] }, "the system asks, not the app")
        made[1].answer?(false, nil)
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
        check(answers == [false], "a no is a no")
        able = false
        confirm.ask(.view) { answers.append($0) }
        check(answers == [false, false] && made[2].policies.isEmpty, "a Mac that cannot ask gives a no")
        confirm.ask(.view) { answers.append($0) }
        able = true
        confirm.ask(.view) { answers.append($0) }
        confirm.cancel()
        check(made.last?.ended == 1, "a question can be taken back")
    }
}
