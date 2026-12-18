import Foundation
import Security

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

/// Fake data only. Records what was read.
private final class Store {
    var data: [UUID: Data] = [:]
    var read: [UUID] = []
    var status = errSecSuccess
    var reading = errSecSuccess
    let lockFile = NSTemporaryDirectory() + "vault-index-\(UUID().uuidString).lock"
    deinit { unlink(lockFile) }
    func look(_ id: UUID) -> (status: OSStatus, data: Data?) { reading != errSecSuccess ? (reading, nil) : data[id].map { (errSecSuccess, $0) } ?? (errSecItemNotFound, nil) }
    func load(_ id: UUID) -> Data? { read.append(id); return data[id] }
    func store(_ item: Data, _ id: UUID) -> OSStatus { if status == errSecSuccess { data[id] = item }; return status }
    func save(_ name: String, _ item: VaultLoginItem = work, id: UUID = UUID()) -> VaultIndex.Saved { VaultIndex.save(item, name: name, id: id, lockFile: lockFile, read: look, store: store) }
    func list(_ url: String) -> [[String: Any]] { VaultIndex.list(load(VaultIndex.number), for: url) }
}
private func item(_ origins: [String] = ["https://login.example.test"], user: String = "someone", password: String = "Fake-pw-0001", seed: String? = "JBSWY3DPEHPK3PXP") -> VaultLoginItem {
    VaultLoginItem(origins: origins, username: user, password: password, totp: seed.map { .init(secret: $0) })
}
private let work = item()
private let site = "https://login.example.test/sign-in"

@main
private struct VaultIndexTests {
    static func main() {
        // The list.
        let store = Store()
        let id = UUID()
        check(store.save("Work", id: id) == .saved && store.save("Shop", item(["https://shop.example.test"], seed: nil)) == .saved, "saves items")
        store.read = []
        let listed = store.list(site)
        check(listed.count == 1 && Set(listed[0].keys) == ["itemId", "name", "hasCode"] && listed[0]["itemId"] as? String == id.uuidString.lowercased()
              && listed[0]["name"] as? String == "Work" && listed[0]["hasCode"] as? Bool == true, "lists the items of this site, three fields each")
        check(store.read == [VaultIndex.number], "listing does not open any item")
        check(store.list("https://evil.test/").isEmpty && store.list("http://login.example.test/").isEmpty && store.list("https://example.test/").isEmpty
              && store.list("about:blank").isEmpty, "another site gets nothing")
        check(!String(decoding: store.data[VaultIndex.number]!, as: UTF8.self).contains("someone") && !String(decoding: store.data[VaultIndex.number]!, as: UTF8.self).contains("Fake-pw"),
              "the index has no user name and no password")
        check((try? JSONDecoder().decode(VaultLoginItem.self, from: store.data[VaultIndex.number]!)) == nil, "the index cannot be filled as an item")
        let many = Store()
        for count in 1...25 { _ = many.save("Item \(count)") }
        check(many.list(site).count == 20, "lists 20 at most")

        // Names.
        check(VaultIndex.clean(" My\n\tbank\u{202E}\u{200B}\u{0007} ") == "My bank", "takes out line ends, control, invisible and turning characters")
        check(VaultIndex.clean("公司 信箱") == "公司 信箱", "other writing stays")
        check(VaultIndex.clean("\u{2800}公司\u{2800}\u{3164}信箱\u{115F}\u{2800}") == "公司 信箱" && VaultIndex.clean("\u{2800}\u{3164}\u{115F}") == nil,
              "the empty Braille pattern is a blank")
        let odd = Store()
        check(odd.save("Work\u{2800}mail") == .saved && odd.list(site).map { $0["name"] as? String } == ["Work mail"],
              "a name saved with the empty Braille pattern is listed as plain text")
        check(VaultIndex.clean("\u{200B}\n") == nil && VaultIndex.clean(String(repeating: "a", count: 61)) == nil && VaultIndex.clean(String(repeating: "a", count: 60)) != nil,
              "an empty name and one over 60 characters are refused")
        for name in ["pw Fake-pw-0001", "fake-PW-0001", "Fake-pw-\u{200B}0001", "Fake-pw- 0001", "someone at work", "JBSWY3DPEHPK3PXP", "jbsw y3dp ehpk 3pxp"] {
            check(store.save(name) == .badName, "refuses a name that gives the item away: \(name)")
        }
        let short = item(user: "al", password: "abc")
        check(store.save("ABC", short) == .badName && store.save("Alphabet", short) == .saved, "a very short secret is compared with the whole name")
        check(store.save("pw Fake pw", item(password: "Fake\u{2800}pw")) == .badName, "a secret with the empty Braille pattern is still found in the name")
        check(store.save("work") == .nameTaken && store.save("Work", item(["https://shop.example.test"])) == .saved, "one name once for each site")
        check(store.save("Work 2", id: id) == .saved && store.list(site).filter { $0["itemId"] as? String == id.uuidString.lowercased() }.count == 1, "saving again replaces its line")

        // Items.
        check(store.save("x1", item([])) == .badItem && store.save("x2", item(["http://a.test"])) == .badItem && store.save("x3", item(["https://a.test", "a.test"])) == .badItem
              && store.save("x4", id: VaultIndex.number) == .badItem, "refuses an item without a proper site, and the index's own number")
        let broken = Store()
        broken.status = errSecParam
        check(broken.save("Work") == .failed && broken.data.isEmpty, "a store that refuses is told")

        // The index is read and written back whole.
        let kept = Store()
        _ = kept.save("Work")
        let before = kept.data
        kept.reading = errSecInteractionNotAllowed
        check(kept.save("Mail") == .failed && kept.data == before, "an index that cannot be read is not written over")
        kept.reading = errSecSuccess
        kept.data[VaultIndex.number] = Data("not an index".utf8)
        let damaged = kept.data
        check(kept.save("Mail") == .failed && kept.data == damaged, "a damaged index is not written over")

        let shared = Store()
        let guardian = NSLock()
        DispatchQueue.concurrentPerform(iterations: 8) { count in
            // Slow between the read and the write, as two processes would be.
            _ = VaultIndex.save(work, name: "Item \(count)", id: UUID(), lockFile: shared.lockFile, wait: 30,
                                read: { id in let found = guardian.withLock { shared.look(id) }; usleep(20_000); return found },
                                store: { data, id in guardian.withLock { shared.store(data, id) } })
        }
        check(shared.list(site).count == 8, "eight saves at once keep all eight lines")

        let held = open(shared.lockFile, O_RDWR)
        check(held >= 0 && flock(held, LOCK_EX | LOCK_NB) == 0, "the lock is given back after a save")
        let unchanged = shared.data
        check(VaultIndex.save(work, name: "Late", id: UUID(), lockFile: shared.lockFile, wait: 0.1, read: shared.look, store: shared.store) == .failed
              && shared.data == unchanged, "a save that does not get its turn writes nothing")
        close(held)
        check(shared.save("Late") == .saved, "and the next one does")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
