import Foundation
import Security

/// One check: prints ✓ or ✖ with its name (the failure-line format scripts/prove-red.mjs reads) and
/// remembers a failure, so one run reports every broken check.
private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

/// A Keychain in memory: items by group, service and account. It never touches the real one.
private final class FakeKeychain {
    var items: [String: Data] = [:]
    var queries: [[String: Any]] = []
    var failNext: OSStatus?

    private func key(_ query: [String: Any]) -> String {
        [kSecAttrAccessGroup, kSecAttrService, kSecAttrAccount].map { query[$0 as String] as? String ?? "?" }.joined(separator: "|")
    }

    /// Without an account the query means every account of that group and service, as SecItem reads it.
    private func matching(_ query: [String: Any]) -> [String] {
        guard query[kSecAttrAccount as String] == nil else { return items[key(query)] == nil ? [] : [key(query)] }
        let prefix = key(query).dropLast(1)
        return items.keys.filter { $0.hasPrefix(prefix) }.sorted()
    }

    func store(group: String) -> KeysStore {
        KeysStore(accessGroup: group,
                  find: { [self] query, result in
                      let query = query as! [String: Any]
                      queries.append(query)
                      if let status = failNext { failNext = nil; return status }
                      guard let data = matching(query).first.flatMap({ items[$0] }) else { return errSecItemNotFound }
                      result?.pointee = data as CFData
                      return errSecSuccess
                  },
                  remove: { [self] query in
                      let query = query as! [String: Any]
                      queries.append(query)
                      let gone = matching(query)
                      gone.forEach { items.removeValue(forKey: $0) }
                      return gone.isEmpty ? errSecItemNotFound : errSecSuccess
                  },
                  add: { [self] query in
                      let query = query as! [String: Any]
                      queries.append(query)
                      guard items[key(query)] == nil else { return errSecDuplicateItem }
                      items[key(query)] = query[kSecValueData as String] as? Data
                      return errSecSuccess
                  },
                  update: { [self] query, attributes in
                      let query = query as! [String: Any]
                      queries.append(query)
                      items[key(query)] = (attributes as! [String: Any])[kSecValueData as String] as? Data
                      return errSecSuccess
                  })
    }
}

private func line(_ object: [String: String]) -> Data { try! JSONSerialization.data(withJSONObject: object) }

@main
struct KeysStoreTests {
    static func main() {
        let group = "EXAMPLE.ai.belld.keys.tests"
        let token = Data("t".utf8 + Array(repeating: UInt8(97), count: 40))

        // Where the items go.
        let query = KeysStore(accessGroup: group).query(.bridgeToken, "default") ?? [:]
        check(query[kSecAttrAccessGroup as String] as? String == group, "keys are kept only in the helper access group")
        check(query[kSecUseDataProtectionKeychain as String] as? Bool == true, "keys use the data protection keychain")
        check(query[kSecAttrSynchronizable as String] as? Bool == false, "keys do not sync")
        check(query[kSecAttrService as String] as? String == "ai.belld.brain-ripple.keys.bridge-token", "each kind of key has its own service")
        check(Set(KeyKind.allCases.map(\.service)).count == KeyKind.allCases.count, "no two kinds share a service")
        check(KeysStore(accessGroup: "").query(.bridgeToken, "default") == nil, "without an access group nothing is searched")
        check(KeysStore(accessGroup: group).query(.userMcp, "") == nil, "an empty account is refused")
        check(KeysStore(accessGroup: group).query(.userMcp, "a b") == nil, "an account with a space is refused")
        check(KeysStore(accessGroup: group).query(.userMcp, String(repeating: "a", count: 130)) == nil, "an account longer than a profile and a setting is refused")
        check(KeysStore(accessGroup: group).query(.userMcp, "default.my-server_1") != nil, "a profile and a setting name make an account")

        // Store, read back, delete.
        let keychain = FakeKeychain()
        let store = keychain.store(group: group)
        check(store.store(token, .bridgeToken, "default"), "a token is stored and reads back")
        let written = keychain.queries.first { $0[kSecValueData as String] != nil } ?? [:]
        check(written[kSecAttrAccessible as String] as? String == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String,
              "keys are readable only on this Mac while it is unlocked")
        check(store.read(.bridgeToken, "default") == .value(token), "the stored token is read")
        check(store.read(.claudeApiKey, "default") == KeysStore.Read.none, "another kind of key is not the token")
        let newer = Data("u".utf8 + Array(repeating: UInt8(98), count: 40))
        check(store.store(newer, .bridgeToken, "default") && store.read(.bridgeToken, "default") == .value(newer), "storing again replaces the value")
        check(!store.store(Data(), .bridgeToken, "default"), "an empty value is not stored")
        check(!store.store(Data(count: KeysStore.longest + 1), .bridgeToken, "default"), "a value over the limit is not stored")
        keychain.failNext = errSecInteractionNotAllowed
        check(store.read(.bridgeToken, "default") == .failed, "a locked keychain is not the same as no key")
        check(store.delete(.bridgeToken, "default") && store.read(.bridgeToken, "default") == KeysStore.Read.none, "a deleted key is gone")
        check(store.delete(.bridgeToken, "default"), "deleting a key that is not there counts as gone")

        // A store that cannot be confirmed is not a store; a delete that cannot be confirmed is not a delete.
        var lying = keychain.store(group: group)
        lying.add = { _ in errSecSuccess }
        check(!lying.store(token, .claudeApiKey, "default"), "a store that does not read back fails")
        _ = store.store(token, .claudeApiKey, "default")
        var stuck = keychain.store(group: group)
        stuck.remove = { _ in errSecSuccess }
        check(!stuck.delete(.claudeApiKey, "default"), "a delete that leaves the key fails")

        // Unpairing: every MCP key of every profile, and nothing else.
        let many = FakeKeychain()
        let all = many.store(group: group)
        _ = all.store(token, .userMcp, "default.a")
        _ = all.store(token, .userMcp, "work.b")
        _ = all.store(token, .bridgeToken, "default")
        _ = all.store(token, .claudeApiKey, "default")
        check(all.deleteAll(.userMcp), "every MCP key is deleted at once")
        check(all.read(.userMcp, "default.a") == KeysStore.Read.none && all.read(.userMcp, "work.b") == KeysStore.Read.none,
              "MCP keys of every profile are gone")
        check(all.read(.bridgeToken, "default") == .value(token) && all.read(.claudeApiKey, "default") == .value(token),
              "deleting every MCP key keeps the token and the API key")
        check(!all.deleteAll(.bridgeToken) && !all.deleteAll(.claudeApiKey) && all.read(.bridgeToken, "default") == .value(token),
              "only MCP keys are deleted all at once")
        check(all.deleteAll(.userMcp), "deleting every MCP key when there is none counts as gone")
        _ = all.store(token, .userMcp, "default.a")
        var sticky = many.store(group: group)
        sticky.remove = { _ in errSecSuccess }
        check(!sticky.deleteAll(.userMcp), "a delete of every MCP key that leaves one fails")
        let wide = many.queries.last { $0[kSecAttrAccount as String] == nil } ?? [:]
        check(wide[kSecAttrAccessGroup as String] as? String == group && wide[kSecAttrService as String] as? String == KeyKind.userMcp.service,
              "deleting every MCP key stays in the group and the MCP service")

        // The app's pipe.
        let app = FakeKeychain().store(group: group)
        let value = token.base64EncodedString()
        check(KeysApp.answer(line(["op": "store", "kind": "bridge-token", "account": "default", "value": value]), store: app) == ["keys": "ok"],
              "the app stores a key")
        check(KeysApp.answer(line(["op": "read", "kind": "bridge-token", "account": "default"]), store: app) == ["keys": "ok", "value": value],
              "the app reads the key back")
        check(KeysApp.answer(line(["op": "same", "kind": "bridge-token", "account": "default", "value": value]), store: app) == ["keys": "same"],
              "the app learns that the key kept is the same")
        let other = Data("brt_otherOtherOtherOther".utf8).base64EncodedString()
        check(KeysApp.answer(line(["op": "same", "kind": "bridge-token", "account": "default", "value": other]), store: app) == ["keys": "differ"],
              "the app learns that the key kept differs")
        check(KeysApp.answer(line(["op": "same", "kind": "user-mcp", "account": "default.x", "value": value]), store: app) == ["keys": "none"],
              "the app learns that no key is kept")
        check(KeysStore.same(Data("abc".utf8), Data("abc".utf8)) && !KeysStore.same(Data("abc".utf8), Data("abd".utf8))
              && !KeysStore.same(Data("abc".utf8), Data("abcd".utf8)), "same compares every byte and the length")
        // The API key: stored and compared, never read out to anyone.
        check(KeysApp.answer(line(["op": "store", "kind": "claude-api-key", "account": "default", "value": value]), store: app) == ["keys": "ok"],
              "the app stores the Claude API key it moves")
        let asked = KeysApp.answer(line(["op": "read", "kind": "claude-api-key", "account": "default"]), store: app)
        check(asked == ["keys": "failed"] && !(asked?.values.contains(value) ?? false), "the Claude API key is never read out")
        check(KeysApp.answer(line(["op": "same", "kind": "claude-api-key", "account": "default", "value": value]), store: app) == ["keys": "same"],
              "the app can still see that the Claude API key it moved is the same")
        check(KeysApp.answer(line(["op": "read", "kind": "user-mcp", "account": "default.x"]), store: app) == ["keys": "none"],
              "a missing key answers none")
        check(KeysApp.answer(line(["op": "delete", "kind": "bridge-token", "account": "default"]), store: app) == ["keys": "ok"],
              "the app deletes a key")
        check(KeysApp.answer(line(["op": "delete-all", "kind": "user-mcp", "account": "all"]), store: app) == ["keys": "ok"],
              "the app deletes every MCP key")
        check(KeysApp.answer(line(["op": "delete-all", "kind": "bridge-token", "account": "all"]), store: app) == ["keys": "failed"],
              "the app cannot delete every token at once")
        check(KeysApp.answer(line(["op": "delete-all", "kind": "user-mcp", "account": "default"]), store: app) == nil,
              "delete-all names no account")
        check(KeysApp.answer(line(["op": "read", "kind": "keychain", "account": "default"]), store: app) == nil, "an unknown kind ends the pipe")
        check(KeysApp.answer(line(["op": "list", "kind": "bridge-token", "account": "default"]), store: app) == nil, "an unknown request ends the pipe")
        check(KeysApp.answer(line(["op": "read", "kind": "bridge-token", "account": "default", "extra": "x"]), store: app) == nil,
              "a request with more fields ends the pipe")
        check(KeysApp.answer(line(["op": "store", "kind": "bridge-token", "account": "default", "value": "not base64!"]), store: app) == nil,
              "a value that is not base64 ends the pipe")
        check(KeysApp.answer(Data("not json".utf8), store: app) == nil, "a line that is not JSON ends the pipe")

        // Only the signed app, with a group, gets anything.
        for (isApp, group, name) in [(false, group, "a program that is not the app"), (true, "", "a helper signed for no group")] {
            var pipe: [Int32] = [0, 0], out: [Int32] = [0, 0]
            pipe.withUnsafeMutableBufferPointer { _ = Darwin.pipe($0.baseAddress!) }
            out.withUnsafeMutableBufferPointer { _ = Darwin.pipe($0.baseAddress!) }
            _ = AgentLines.write(line(["op": "read", "kind": "bridge-token", "account": "default"]) + [10], to: pipe[1])
            close(pipe[1])
            var made = false
            let code = KeysApp.run(input: pipe[0], output: out[1], isApp: isApp, accessGroup: group,
                                   make: { made = true; return KeysStore(accessGroup: $0) })
            close(out[1])
            var reader = AgentLines(out[0])
            let said = reader.next(longest: 4096).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] }
            check(code == 1 && !made && said == ["keys": "unsigned"], "\(name) reads no key")
            close(pipe[0]); close(out[0])
        }

        exit(failures == 0 ? 0 : 1)
    }
}
