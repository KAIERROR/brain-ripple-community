import Foundation
import Security

/// Whose vault and whose Agent browser: the two ids the server gave this Mac at pairing, in exactly the shape of
/// packages/contracts/src/ids.ts, and nothing else.
struct PairedOwner: Equatable {
    let workspaceID: String
    let userID: String

    init?(workspaceID: String, userID: String) {
        guard Self.isID(workspaceID, prefix: "tnt_"), Self.isID(userID, prefix: "usr_") else { return nil }
        self.workspaceID = workspaceID
        self.userID = userID
    }

    private static func isID(_ id: String, prefix: String) -> Bool {
        let rest = id.utf8.dropFirst(prefix.utf8.count)
        return id.hasPrefix(prefix) && (1...64).contains(rest.count) && rest.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 95 || $0 == 45
        }
    }

    /// One name for the two, for a folder and for the Keychain. No id holds a 「.」 or a 「=」. A Mac's disk takes `A` and
    /// `a` for the same name, so a capital is written as `=a`: two people never share one.
    var name: String {
        [workspaceID, userID].map { id in id.map { $0.isUppercase ? "=" + $0.lowercased() : String($0) }.joined() }.joined(separator: ".")
    }

    /// The two ids back from `name`, or nil when it is not one.
    init?(name: String) {
        let ids = name.split(separator: ".", omittingEmptySubsequences: false).map { part -> String in
            var id = "", capital = false
            for character in part {
                if character == "=" { capital = true; continue }
                id.append(capital ? Character(character.uppercased()) : character)
                capital = false
            }
            return id
        }
        guard ids.count == 2 else { return nil }
        self.init(workspaceID: ids[0], userID: ids[1])
        guard self.name == name else { return nil }
    }
}

/// The signed helper's storage boundary. The caller supplies its paired user and workspace
/// from trusted desktop state, never from a request submitted by the model.
struct VaultKeychain {
    let accessGroup: String
    let owner: PairedOwner
    /// The Keychain calls below, replaced in tests, which never reach the real one.
    var find: (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus = SecItemCopyMatching
    var remove: (CFDictionary) -> OSStatus = SecItemDelete
    var add: (CFDictionary) -> OSStatus = { SecItemAdd($0, nil) }
    var update: (CFDictionary, CFDictionary) -> OSStatus = SecItemUpdate

    func itemQuery(_ itemID: UUID) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrAccessGroup as String: accessGroup,
            kSecAttrService as String: "ai.belld.brain-ripple.vault.\(owner.name)",
            kSecAttrAccount as String: itemID.uuidString,
            kSecAttrSynchronizable as String: false,
        ]
    }

    func writeAttributes(_ item: Data) -> [String: Any] {
        [
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecValueData as String: item,
        ]
    }

    /// Returns only the macOS status. Call this inside the signed helper after local user authorization.
    func store(_ item: Data, id: UUID) -> OSStatus {
        store(item, id: id, add: add, update: update)
    }

    /// `store` with the Keychain calls passed in, so tests (and mutations of the access-group
    /// guard) never reach the real Keychain.
    func store(_ item: Data, id: UUID, add: (CFDictionary) -> OSStatus,
               update: (CFDictionary, CFDictionary) -> OSStatus) -> OSStatus {
        guard !accessGroup.isEmpty else { return errSecParam }

        let query = itemQuery(id)
        let attributes = writeAttributes(item)
        let status = add(query.merging(attributes) { _, replacement in replacement } as CFDictionary)
        guard status == errSecDuplicateItem else { return status }

        return update(query as CFDictionary, attributes as CFDictionary)
    }

    /// Nil without an access group, so a misconfigured helper never searches the whole Keychain.
    func readQuery(_ itemID: UUID) -> [String: Any]? {
        guard !accessGroup.isEmpty else { return nil }
        return itemQuery(itemID).merging([
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]) { _, replacement in replacement }
    }
}

extension VaultKeychain: VaultItemSource {
    func load(_ id: UUID) -> Data? { read(id).data }

    /// With the status, for `VaultIndex.save`: "not there" and "could not be read" are different answers.
    func read(_ id: UUID) -> (status: OSStatus, data: Data?) {
        guard let query = readQuery(id) else { return (errSecParam, nil) }
        // Being wiped, or nobody can say: closed, also when an earlier wipe stopped halfway.
        guard leaving() == errSecItemNotFound else { return (errSecNotAvailable, nil) }
        var result: CFTypeRef?
        let status = find(query as CFDictionary, &result)
        return (status, status == errSecSuccess ? result as? Data : nil)
    }
}

/// Taking items away. Looking asks for a status or for numbers only, so it never opens a password.
extension VaultKeychain {
    func look(_ id: UUID) -> OSStatus { status(itemQuery(id)) }

    func delete(_ id: UUID) -> OSStatus { delete(itemQuery(id)) }

    /// The numbers of all items here, the index too. Nil when they cannot be read, which is not "none".
    func numbers() -> [UUID]? { accounts(everything).map { $0.compactMap(UUID.init) } }

    /// Everything this person has in this workspace: the items and the index.
    func deleteAll() -> OSStatus { delete(everything) }
    func lookAll() -> OSStatus { status(everything) }

    /// The mark of a wipe that has not ended. It is in the Keychain and not in a file: only programs signed for this
    /// group can write it, so no other program can have a vault wiped. It holds the two ids and nothing else.
    func markLeaving() -> OSStatus {
        guard !accessGroup.isEmpty else { return errSecParam }
        let status = add(mark.merging(writeAttributes(Data([1]))) { _, replacement in replacement } as CFDictionary)
        return status == errSecDuplicateItem ? errSecSuccess : status
    }
    func leaving() -> OSStatus { status(mark) }
    func unmarkLeaving() -> OSStatus { delete(mark) }

    /// The vaults whose wipe has not ended, whoever is signed in now. Nil when that cannot be read.
    func unfinished() -> [VaultKeychain]? {
        var marks = mark
        marks[kSecAttrAccount as String] = nil
        return accounts(marks)?.compactMap { account in
            guard let owner = PairedOwner(name: account) else { return nil }
            return VaultKeychain(accessGroup: accessGroup, owner: owner, find: find, remove: remove, add: add, update: update)
        }
    }

    private var everything: [String: Any] {
        var query = itemQuery(VaultIndex.number)
        query[kSecAttrAccount as String] = nil
        return query
    }

    private var mark: [String: Any] {
        itemQuery(VaultIndex.number).merging([
            kSecAttrService as String: "ai.belld.brain-ripple.vault.leaving",
            kSecAttrAccount as String: owner.name,
        ]) { _, replacement in replacement }
    }

    private func status(_ query: [String: Any]) -> OSStatus {
        accessGroup.isEmpty ? errSecParam : find(query as CFDictionary, nil)
    }

    private func delete(_ query: [String: Any]) -> OSStatus {
        accessGroup.isEmpty ? errSecParam : remove(query as CFDictionary)
    }

    private func accounts(_ query: [String: Any]) -> [String]? {
        guard !accessGroup.isEmpty else { return nil }
        var result: CFTypeRef?
        let all = query.merging([kSecReturnAttributes as String: true, kSecMatchLimit as String: kSecMatchLimitAll]) { _, replacement in replacement }
        let status = find(all as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let found = result as? [[String: Any]] else { return nil }
        return found.compactMap { $0[kSecAttrAccount as String] as? String }
    }
}
