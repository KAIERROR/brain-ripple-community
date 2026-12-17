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
        let origins = item.origins.compactMap { VaultOrigin(origin: $0)?.description }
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

    /// For a tab whose main frame is at `url`: three fields for each item, and nothing about items of other sites.
    static func list(_ data: Data?, for url: String) -> [[String: Any]] {
        listings(data).filter { $0.origins.contains { VaultOrigin(origin: $0)?.admits(frameURL: url) ?? false } }.prefix(mostListed)
            .map { ["itemId": $0.itemID.uuidString.lowercased(), "name": $0.name, "hasCode": $0.hasCode] }
    }

    /// Nil when there is an index and it cannot be read.
    private static func saved(_ found: (status: OSStatus, data: Data?)) -> [VaultListing]? {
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
