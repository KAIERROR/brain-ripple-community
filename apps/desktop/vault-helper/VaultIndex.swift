import Foundation
import Security

/// What the Agent may know about an item: its number, the name a person gave it, and whether it has a
/// second factor (security E-1 to E-3). Kept apart from the items, so that listing never opens a password.
/// A fill still goes by the sites in the item itself.
struct VaultListing: Codable, Equatable {
    let itemID: UUID
    let name: String
    let origins: [String]
    let hasCode: Bool
}

enum VaultIndex {
    /// The index is stored like an item, under a number no item can have. As an item it does not decode, so it cannot be filled.
    static let number = UUID(uuidString: "00000000-0000-0000-0000-000000000000")!
    static let longestName = 60
    static let mostListed = 20

    enum Saved: Equatable { case saved, badItem, badName, nameTaken, failed }

    /// As it will be shown: without line ends, control characters, invisible ones, or ones that turn the writing around.
    /// The empty Braille pattern (U+2800) looks like a blank, so it is one. The Bridge refuses a whole list over one name
    /// with any of these (contracts desktop.ts vaultItemName).
    static func clean(_ name: String) -> String? {
        let words = name.precomposedStringWithCanonicalMapping.unicodeScalars.split { $0.properties.isWhitespace || $0 == "\u{2800}" }.map { word in
            String(String.UnicodeScalarView(word.filter { scalar in
                switch scalar.properties.generalCategory {
                case .control, .format, .privateUse, .unassigned: return false
                default: return !scalar.properties.isDefaultIgnorableCodePoint
                }
            }))
        }
        let text = words.filter { !$0.isEmpty }.joined(separator: " ")
        return text.isEmpty || text.count > longestName ? nil : text
    }

    /// Would the name give the item away? A very short secret is compared with the whole name only.
    static func gives(_ name: String, away item: VaultLoginItem) -> Bool {
        let plain = { (text: String) in text.precomposedStringWithCanonicalMapping.lowercased().filter { !$0.isWhitespace && $0 != "\u{2800}" } }
        let name = plain(name)
        return [item.username, item.password, item.totp?.secret ?? ""].map(plain).contains { secret in
            !secret.isEmpty && (secret.count < 4 ? name == secret : name.contains(secret))
        }
    }

    /// The item first, then its line in the index: an item without a line is only not listed.
    /// `lockFile`: one file for one user's vault. The index is read and written back whole, so of two saves at once,
    /// also from two processes, one would lose its line.
    static func save(_ item: VaultLoginItem, name: String, id: UUID, lockFile: String, wait: TimeInterval = 5,
                     read: (UUID) -> (status: OSStatus, data: Data?), store: (Data, UUID) -> OSStatus) -> Saved {
        let origins = item.origins.compactMap { VaultOrigin(origin: $0) }.filter(\.isWebsite).map(\.description)
        guard id != number, !origins.isEmpty, origins.count == item.origins.count else { return .badItem }
        guard let name = clean(name), !gives(name, away: item) else { return .badName }
        guard let lock = locked(lockFile, wait: wait) else { return .failed }
        defer { close(lock) }
        // An index that cannot be read is not an empty one: writing over it would take every other item off the list.
        guard let before = saved(read(number)) else { return .failed }
        let others = before.filter { $0.itemID != id }
        // Two of one name on one site could not be told apart when a person is asked.
        guard !others.contains(where: { $0.name.lowercased() == name.lowercased() && !Set($0.origins).isDisjoint(with: origins) }) else { return .nameTaken }
        guard let data = try? JSONEncoder().encode(item),
              let index = try? JSONEncoder().encode(others + [VaultListing(itemID: id, name: name, origins: origins, hasCode: item.totp != nil)]),
              store(data, id) == errSecSuccess, store(index, number) == errSecSuccess else { return .failed }
        return .saved
    }

    /// The password first, then its line: one without a line could not be found again. True only when both are seen to be
    /// gone. After false the line is still there, so the person can try again, or `tidy` ends it.
    static func delete(_ id: UUID, lockFile: String, wait: TimeInterval = 5, read: (UUID) -> (status: OSStatus, data: Data?),
                       store: (Data, UUID) -> OSStatus, remove: (UUID) -> OSStatus, look: (UUID) -> OSStatus) -> Bool {
        guard id != number, let lock = locked(lockFile, wait: wait) else { return false }
        defer { close(lock) }
        guard let before = saved(read(number)) else { return false }
        _ = remove(id) // It may be gone from an earlier try; only what is there now counts.
        guard look(id) == errSecItemNotFound else { return false }
        return write(before.filter { $0.itemID != id }, over: before, read: read, store: store)
    }

    /// Ends what stopped halfway, before the list is shown to the person: a line whose item is gone, and an item without
    /// a line, which nobody can see or fill. `numbers`: every item there is, nil when that cannot be read. A first save
    /// that stopped leaves one item and no index; more items than that mean the index is lost, and then nothing goes.
    static func tidy(lockFile: String, wait: TimeInterval = 5, numbers: () -> [UUID]?, read: (UUID) -> (status: OSStatus, data: Data?),
                     store: (Data, UUID) -> OSStatus, remove: (UUID) -> OSStatus, look: (UUID) -> OSStatus) -> Bool {
        guard let lock = locked(lockFile, wait: wait) else { return false }
        defer { close(lock) }
        let index = read(number)
        guard let before = saved(index), let there = numbers() else { return false }
        guard index.status == errSecSuccess || there.count < 2 else { return false }
        for id in Set(there).subtracting(before.map(\.itemID)).subtracting([number]) {
            _ = remove(id)
            guard look(id) == errSecItemNotFound else { return false }
        }
        return write(before.filter { look($0.itemID) != errSecItemNotFound }, over: before, read: read, store: store)
    }

    /// Everything this person has in this workspace, for someone who is no longer a member. Only the app knows that, from
    /// the server's own answer; a lost connection or a sign-out is not it. The mark comes first: from then on nothing is
    /// read or saved, and a wipe that fails or is cut off is found by `finishWipes`. The sign-ins of the Agent's browser
    /// go too: `browser` is true once its folder is gone. False: not all is gone.
    static func wipe(_ vault: VaultKeychain, lockFile: String, wait: TimeInterval = 5, browser: (PairedOwner) -> Bool, record: (PairedOwner, Bool) -> Void) -> Bool {
        let gone = isWiped(vault, lockFile: lockFile, wait: wait, browser: browser)
        record(vault.owner, gone)
        return gone
    }

    private static func isWiped(_ vault: VaultKeychain, lockFile: String, wait: TimeInterval, browser: (PairedOwner) -> Bool) -> Bool {
        guard vault.markLeaving() == errSecSuccess, let lock = locked(lockFile, wait: wait) else { return false }
        defer { close(lock) }
        _ = vault.deleteAll()
        // Both are tried, whatever the other one does.
        let signIns = browser(vault.owner)
        guard vault.lookAll() == errSecItemNotFound, signIns else { return false }
        _ = vault.unmarkLeaving()
        return vault.leaving() == errSecItemNotFound
    }

    /// At every start, before anything else: the wipes that did not end, also of a vault nobody is signed in to now.
    static func finishWipes(_ vault: VaultKeychain, lockFile: (VaultKeychain) -> String, wait: TimeInterval = 5, browser: (PairedOwner) -> Bool,
                            record: (PairedOwner, Bool) -> Void) -> Bool {
        guard let unfinished = vault.unfinished() else { return false }
        return unfinished.map { wipe($0, lockFile: lockFile($0), wait: wait, browser: browser, record: record) }.allSatisfy { $0 }
    }

    /// For a tab whose main frame is at `url`: three fields for each item, and nothing about items of other sites.
    static func list(_ data: Data?, for url: String) -> [[String: Any]] {
        listings(data).filter { $0.origins.contains { VaultOrigin(origin: $0)?.admits(frameURL: url) ?? false } }.prefix(mostListed)
            .map { ["itemId": $0.itemID.uuidString.lowercased(), "name": $0.name, "hasCode": $0.hasCode] }
    }

    /// Read again after writing: what counts is what is there now.
    private static func write(_ lines: [VaultListing], over before: [VaultListing], read: (UUID) -> (status: OSStatus, data: Data?),
                              store: (Data, UUID) -> OSStatus) -> Bool {
        guard lines != before else { return true }
        guard let index = try? JSONEncoder().encode(lines), store(index, number) == errSecSuccess else { return false }
        return saved(read(number)) == lines
    }

    /// Nil when there is an index and it cannot be read.
    static func saved(_ found: (status: OSStatus, data: Data?)) -> [VaultListing]? {
        if found.status == errSecItemNotFound { return [] }
        guard found.status == errSecSuccess, let data = found.data else { return nil }
        return try? JSONDecoder().decode([VaultListing].self, from: data)
    }

    /// Closing the file gives the lock back, and so does the end of the process.
    private static func locked(_ path: String, wait: TimeInterval) -> Int32? {
        let file = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard file >= 0 else { return nil }
        let end = Date(timeIntervalSinceNow: wait)
        while flock(file, LOCK_EX | LOCK_NB) != 0 {
            guard errno == EWOULDBLOCK || errno == EINTR, Date() < end else { close(file); return nil }
            usleep(20_000)
        }
        return file
    }

    private static func listings(_ data: Data?) -> [VaultListing] {
        data.flatMap { try? JSONDecoder().decode([VaultListing].self, from: $0) } ?? []
    }
}
