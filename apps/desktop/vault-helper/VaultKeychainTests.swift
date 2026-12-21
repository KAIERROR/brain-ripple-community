import Foundation
import Security

/// One check: prints ✓ or ✖ with its name (the failure-line format scripts/prove-red.mjs reads) and
/// remembers a failure, so one run reports every broken check.
private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

@main
struct VaultKeychainTests {
    static func main() {
        let item = UUID()
        let group = "EXAMPLE.ai.belld.vault.tests"
        func owner(_ workspace: String, _ user: String) -> PairedOwner { PairedOwner(workspaceID: workspace, userID: user)! }
        let first = VaultKeychain(accessGroup: group, owner: owner("tnt_a", "usr_1"))
        let otherUser = VaultKeychain(accessGroup: group, owner: owner("tnt_a", "usr_2"))
        let otherWorkspace = VaultKeychain(accessGroup: group, owner: owner("tnt_b", "usr_1"))
        let query = first.itemQuery(item)

        let service = kSecAttrService as String
        check(query[service] as? String != otherUser.itemQuery(item)[service] as? String, "isolates different users")
        check(query[service] as? String != otherWorkspace.itemQuery(item)[service] as? String, "isolates different workspaces")
        check(query[kSecAttrAccessGroup as String] as? String == group, "queries only the helper access group")
        check(query[kSecUseDataProtectionKeychain as String] as? Bool == true, "uses the data protection keychain")
        check(query[kSecAttrSynchronizable as String] as? Bool == false, "does not sync items")
        check(query[kSecAttrAccount as String] as? String == item.uuidString, "selects only the requested item")

        let accessibility = first.writeAttributes(Data())[kSecAttrAccessible as String] as? String
        check(accessibility == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String, "stores only on this unlocked device")
        let unconfigured = VaultKeychain(accessGroup: "", owner: first.owner)
        var calls: [String] = []
        var added: [String: Any] = [:]
        let fakeAdd: (CFDictionary) -> OSStatus = { query in
            calls.append("add"); added = query as? [String: Any] ?? [:]; return errSecDuplicateItem
        }
        let fakeUpdate: (CFDictionary, CFDictionary) -> OSStatus = { _, _ in calls.append("update"); return errSecSuccess }
        check(unconfigured.store(Data(), id: item, add: fakeAdd, update: fakeUpdate) == errSecParam && calls.isEmpty,
              "fails before calling Keychain when the access group is missing")
        check(first.store(Data("fake".utf8), id: item, add: fakeAdd, update: fakeUpdate) == errSecSuccess
              && calls == ["add", "update"], "updates an item that already exists")
        check(added[kSecAttrAccessGroup as String] as? String == group && added[service] as? String == query[service] as? String,
              "writes only into the helper access group, under this user and workspace")
        let read = first.readQuery(item) ?? [:]
        check(read[kSecAttrAccessGroup as String] as? String == group, "reads only from the helper access group")
        check(read[service] as? String == query[service] as? String, "reads only this user's and workspace's items")
        check(read[kSecMatchLimit as String] as? String == kSecMatchLimitOne as String, "reads one item at most")
        check(unconfigured.readQuery(item) == nil, "reads nothing when the access group is missing")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
