import Foundation
import Security

/// Whose vault and whose Agent browser: the two ids the server gave this Mac at pairing, in exactly the shape of
/// packages/contracts/src/ids.ts, and nothing else.
struct VaultOwner: Equatable {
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
}

/// The signed helper's storage boundary. The caller supplies its paired user and workspace
/// from trusted desktop state, never from a request submitted by the model.
struct VaultKeychain {
    let accessGroup: String
    let owner: VaultOwner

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
        store(item, id: id, add: { SecItemAdd($0, nil) }, update: SecItemUpdate)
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
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return (status, status == errSecSuccess ? result as? Data : nil)
    }
}
