import Foundation
import Security

/// The signed helper's storage boundary. The caller supplies its paired user and workspace
/// from trusted desktop state, never from a request submitted by the model.
struct VaultKeychain {
    let accessGroup: String
    let userID: UUID
    let workspaceID: UUID

    func itemQuery(_ itemID: UUID) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrAccessGroup as String: accessGroup,
            kSecAttrService as String: "ai.belld.brain-ripple.vault.\(workspaceID.uuidString).\(userID.uuidString)",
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
