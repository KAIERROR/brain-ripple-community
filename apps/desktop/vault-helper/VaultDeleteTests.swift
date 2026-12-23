import Foundation
import Security

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

/// A Keychain in memory, answering the queries of `VaultKeychain`. Fake data only; the real one is never asked.
private final class FakeKeychain {
    struct Key: Hashable { let group: String; let service: String; let account: String }
    var data: [Key: Data] = [:]
    var calls: [String] = []
    /// A password was read, not only looked for.
    var opened = 0
    var removing: (Key) -> Bool = { _ in true }
    var adding = errSecSuccess
    var updating = errSecSuccess
    var keepsWrites = true
    var finding = errSecSuccess
    /// Runs when the first item is taken away.
    var onRemove: () -> Void = {}

    private func matching(_ query: CFDictionary) -> [Key] {
        let query = query as! [String: Any]
        return data.keys.filter {
            $0.group == query[kSecAttrAccessGroup as String] as? String
                && (query[kSecAttrService as String] as? String).map($0.service.isEqual) ?? true
                && (query[kSecAttrAccount as String] as? String).map($0.account.isEqual) ?? true
        }
    }

    func vault(user: String = "usr_" + UUID().uuidString, workspace: String = "tnt_" + UUID().uuidString, group: String = "EXAMPLE.vault.tests") -> VaultKeychain {
        VaultKeychain(accessGroup: group, owner: PairedOwner(workspaceID: workspace, userID: user)!, find: { query, result in
            guard self.finding == errSecSuccess else { return self.finding }
            let found = self.matching(query), asked = query as! [String: Any]
            guard let first = found.first else { return errSecItemNotFound }
            if asked[kSecReturnData as String] as? Bool == true {
                self.opened += 1
                result?.pointee = self.data[first]! as CFData
            } else if asked[kSecReturnAttributes as String] as? Bool == true {
                result?.pointee = found.map { [kSecAttrAccount as String: $0.account] } as CFArray
            }
            return errSecSuccess
        }, remove: { query in
            let found = self.matching(query)
            guard !found.isEmpty else { return errSecItemNotFound }
            self.onRemove()
            for key in found where self.removing(key) {
                self.calls.append("remove " + key.account)
                self.data[key] = nil
            }
            return errSecSuccess
        }, add: { query in
            let query = query as! [String: Any]
            let key = Key(group: query[kSecAttrAccessGroup as String] as! String, service: query[kSecAttrService as String] as! String,
                          account: query[kSecAttrAccount as String] as! String)
            guard self.adding == errSecSuccess else { return self.adding }
            guard self.data[key] == nil else { return errSecDuplicateItem }
            self.data[key] = query[kSecValueData as String] as? Data
            return errSecSuccess
        }, update: { query, change in
            guard self.updating == errSecSuccess else { return self.updating }
            guard self.keepsWrites else { return errSecSuccess }
            for key in self.matching(query) {
                self.calls.append("write " + key.account)
                self.data[key] = (change as! [String: Any])[kSecValueData as String] as? Data
            }
            return errSecSuccess
        })
    }
}

private let site = "https://login.example.test"
private func item(_ origin: String = site) -> VaultLoginItem { VaultLoginItem(origins: [origin], username: "someone", password: "Fake-pw-0001", totp: nil) }

/// The Agent's browser folders and the records, both only written down here.
private final class Wiped {
    var goes = true
    var folders: [String] = []
    var records: [String] = []
    /// Runs when a folder is asked to go.
    var onRemove: () -> Void = {}
    func browser(_ owner: PairedOwner) -> Bool { onRemove(); folders.append(owner.name); return goes }
    func record(_ owner: PairedOwner, _ gone: Bool) { records.append(VaultRecord.line(wiped: owner, gone)) }
}

/// One person's vault in one workspace, with its own lock file.
private struct Person {
    let vault: VaultKeychain
    let wiped = Wiped()
    let lockFile = NSTemporaryDirectory() + "vault-delete-\(UUID().uuidString).lock"
    func save(_ name: String, _ id: UUID = UUID(), _ login: VaultLoginItem = item()) -> VaultIndex.Saved {
        VaultIndex.save(login, name: name, id: id, lockFile: lockFile, wait: 0.1, read: vault.read, store: { vault.store($0, id: $1) })
    }
    func delete(_ id: UUID) -> Bool {
        VaultIndex.delete(id, lockFile: lockFile, wait: 0.1, read: vault.read, store: { vault.store($0, id: $1) }, remove: vault.delete, look: vault.look)
    }
    func tidy() -> Bool {
        VaultIndex.tidy(lockFile: lockFile, wait: 0.1, numbers: vault.numbers, read: vault.read, store: { vault.store($0, id: $1) }, remove: vault.delete, look: vault.look)
    }
    func wipe() -> Bool { VaultIndex.wipe(vault, lockFile: lockFile, wait: 0.1, browser: wiped.browser, record: wiped.record) }
    func finishWipes(_ lockFile: (VaultKeychain) -> String) -> Bool {
        VaultIndex.finishWipes(vault, lockFile: lockFile, wait: 0.1, browser: wiped.browser, record: wiped.record)
    }
    var names: [String] { VaultIndex.list(vault.load(VaultIndex.number), for: site).compactMap { $0["name"] as? String } }
}

@main
private struct VaultDeleteTests {
    static func main() {
        one()
        halfway()
        leaving()
        signIns()
        sites()
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }

    static func one() {
        let keychain = FakeKeychain(), id = UUID(), other = UUID()
        let me = Person(vault: keychain.vault())
        check(me.save("Work", id) == .saved && me.save("Mail", other) == .saved, "two items are saved")
        keychain.calls = []
        check(me.delete(id) && me.names == ["Mail"] && me.vault.look(id) == errSecItemNotFound && me.vault.look(other) == errSecSuccess, "deletes the one item and its line")
        check(keychain.calls == ["remove " + id.uuidString, "write " + VaultIndex.number.uuidString], "the password goes first, then its line")
        check(me.delete(id), "an item that is gone already counts as deleted")
        check(!me.delete(VaultIndex.number) && me.names == ["Mail"], "the index itself cannot be deleted as an item")

        keychain.opened = 0
        _ = me.vault.look(other)
        _ = me.vault.numbers()
        _ = me.vault.lookAll()
        check(keychain.opened == 0, "looking for an item does not open it")

        let held = open(me.lockFile, O_RDWR)
        check(held >= 0 && flock(held, LOCK_EX | LOCK_NB) == 0, "the lock is given back after a deletion")
        let before = keychain.data
        check(!me.delete(other) && !me.tidy() && keychain.data == before, "a deletion that does not get its turn changes nothing")
        close(held)

        let bare = keychain.vault(group: "")
        keychain.calls = []
        check(bare.delete(id) == errSecParam && bare.deleteAll() == errSecParam && bare.look(id) == errSecParam && bare.lookAll() == errSecParam && bare.numbers() == nil
              && bare.markLeaving() == errSecParam && bare.unfinished() == nil && keychain.calls.isEmpty, "without an access group nothing is looked for or deleted")
    }

    static func halfway() {
        let keychain = FakeKeychain(), id = UUID()
        let me = Person(vault: keychain.vault())
        _ = me.save("Work", id)
        _ = me.save("Mail")
        keychain.removing = { _ in false }
        check(!me.delete(id) && me.names.count == 2, "an item that is still there is not called deleted, and stays on the list")
        keychain.removing = { _ in true }
        keychain.updating = errSecInteractionNotAllowed
        check(!me.delete(id) && me.vault.look(id) == errSecItemNotFound && me.names.count == 2, "a line that cannot be written is not called deleted")
        check(!me.tidy(), "nor is it tidied then")
        keychain.updating = errSecSuccess
        keychain.keepsWrites = false
        check(!me.delete(id) && !me.tidy() && me.names.count == 2, "a line that is still there after writing is not called deleted")
        keychain.keepsWrites = true
        check(me.tidy() && me.names == ["Mail"], "the next opening takes the line of a deleted item off the list")

        let lost = UUID()
        _ = me.vault.store(Data("{}".utf8), id: lost)
        check(me.tidy() && me.vault.look(lost) == errSecItemNotFound && me.names == ["Mail"], "a password without a line does not stay behind")
        let calm = keychain.data
        check(me.tidy() && keychain.data == calm, "a vault in order is left as it is")

        let index = me.vault.itemQuery(VaultIndex.number)
        let key = keychain.data.keys.first { $0.account == index[kSecAttrAccount as String] as? String }!
        keychain.data[key] = Data("not an index".utf8)
        let damaged = keychain.data
        check(!me.tidy() && keychain.data == damaged, "behind an index that cannot be read nothing is tidied away")
        check(!me.delete(damaged.keys.first { $0 != key }.flatMap { UUID(uuidString: $0.account) }!) && keychain.data == damaged, "nor deleted")
        keychain.data = calm
        _ = me.save("Third")
        keychain.data[key] = nil
        let lostIndex = keychain.data
        check(lostIndex.count > 1 && !me.tidy() && keychain.data == lostIndex, "when the whole index is lost no password is tidied away")
        keychain.data = calm
        keychain.finding = errSecInteractionNotAllowed
        check(!me.tidy() && !me.delete(id) && keychain.data == calm, "a locked Keychain is not an empty one")
    }

    static func leaving() {
        let keychain = FakeKeychain(), user = "usr_" + UUID().uuidString, workspace = "tnt_" + UUID().uuidString, id = UUID()
        let me = Person(vault: keychain.vault(user: user, workspace: workspace))
        let elsewhere = Person(vault: keychain.vault(user: user))
        let colleague = Person(vault: keychain.vault(workspace: workspace))
        _ = me.save("Work", id)
        _ = me.save("Mail")
        _ = elsewhere.save("Elsewhere")
        _ = colleague.save("Colleague")
        let whole = keychain.data

        // While it goes on, and after one that failed: closed.
        var during = true
        keychain.onRemove = { during = during && me.vault.load(id) == nil && me.vault.leaving() == errSecSuccess }
        keychain.removing = { $0.account != id.uuidString }
        check(!me.wipe() && me.vault.look(id) == errSecSuccess, "a wipe that leaves an item behind says so")
        check(during, "from the mark on no item can be read")
        check(me.vault.load(id) == nil && me.save("New") == .failed && me.names.isEmpty && !me.delete(id), "after a wipe that did not end the vault stays closed")
        check(elsewhere.names == ["Elsewhere"] && colleague.names == ["Colleague"], "the vaults of others, and of another workspace, stay open")
        check(me.vault.unfinished()?.map { [$0.owner.userID, $0.owner.workspaceID] } == [[user, workspace]], "the mark says whose vault and which workspace, and no more")
        keychain.onRemove = {}
        keychain.removing = { _ in true }

        // The next start, signed in somewhere else.
        check(elsewhere.finishWipes { $0.owner.userID == user ? me.lockFile : "" } && me.vault.lookAll() == errSecItemNotFound
              && me.vault.leaving() == errSecItemNotFound, "the next start ends it, whoever is signed in")
        check(elsewhere.names == ["Elsewhere"] && colleague.names == ["Colleague"] && keychain.data.count == 4, "and touches no other vault")
        check(elsewhere.wiped.folders == [me.vault.owner.name], "the sign-ins of the one who left go with it, and nobody else's")
        check(elsewhere.finishWipes { _ in me.lockFile }, "with nothing left to end it is done")

        keychain.data = whole
        check(me.wipe() && me.vault.lookAll() == errSecItemNotFound && keychain.data.count == 4 && colleague.names == ["Colleague"], "a wipe takes every item and the index of one vault")
        check(me.save("Back") == .saved && me.names == ["Back"], "someone who comes back starts with an empty vault")

        let before = keychain.data
        keychain.adding = errSecInteractionNotAllowed
        check(!me.wipe() && keychain.data == before, "without the mark nothing is wiped")
        keychain.adding = errSecSuccess
        let held = open(me.lockFile, O_RDWR)
        _ = flock(held, LOCK_EX)
        check(!me.wipe() && me.vault.look(VaultIndex.number) == errSecSuccess && me.names.isEmpty, "a wipe that does not get its turn waits for the next start, closed")
        close(held)
        keychain.finding = errSecInteractionNotAllowed
        check(!me.finishWipes { _ in me.lockFile }, "marks that cannot be read are not no marks")
    }

    static func signIns() {
        let keychain = FakeKeychain()
        let me = Person(vault: keychain.vault())
        _ = me.save("Work")
        var marked = false
        me.wiped.onRemove = { marked = me.vault.leaving() == errSecSuccess }
        me.wiped.goes = false
        check(!me.wipe() && me.vault.lookAll() == errSecItemNotFound, "while the browser's sign-ins are still there the wipe has not ended")
        check(marked && me.vault.leaving() == errSecSuccess && me.save("New") == .failed, "and the vault stays closed")
        check(!me.finishWipes { _ in me.lockFile }, "nor has it at a next start that cannot take them away either")
        me.wiped.goes = true
        check(me.finishWipes { _ in me.lockFile } && me.vault.leaving() == errSecItemNotFound && me.wiped.folders.count == 3, "the start that can ends it")

        // An item that stays does not keep the sign-ins.
        _ = me.save("Work")
        keychain.removing = { _ in false }
        check(!me.wipe() && me.wiped.folders.count == 4, "what the Keychain keeps does not keep the browser's folder")
        let name = me.vault.owner.name
        check(me.wiped.records == ["failed", "failed", "done", "failed"].map { "wipe \(name) \($0)" }, "every wipe leaves a record, also one that failed: two ids and a result")
    }

    static func sites() {
        let me = Person(vault: FakeKeychain().vault())
        for origin in ["https://localhost", "https://app.localhost:8443", "https://127.0.0.1", "https://10.0.0.8:8443", "https://2130706433", "https://0x7f.0x1", "https://[::1]",
                       "https://someone:pw@login.example.test", "https://login.example.test/path", "https://login.example.test?x", "http://login.example.test", "https://", "https://аpple.example.test"] {
            check(me.save("Site", UUID(), item(origin)) == .badItem, "no login is saved for \(origin)")
        }
        check(me.save("Site", UUID(), item("https://xn--pple-43d.example.test")) == .saved && me.save("Port", UUID(), item("https://login2.example.test:8443/")) == .saved, "a website is")
    }
}
