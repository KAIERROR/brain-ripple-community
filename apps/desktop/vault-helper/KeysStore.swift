import Foundation
import Security

/// The secrets the desktop app keeps for its Bridge: the pairing token, the Claude API key and the keys of a person's
/// own MCP servers. They live in the data protection keychain under the helper's access group, so only programs signed
/// for that group read them; the `security` command and the Bridge's Node do not.
enum KeyKind: String, CaseIterable {
    case bridgeToken = "bridge-token"
    case claudeApiKey = "claude-api-key"
    case userMcp = "user-mcp"
    /// The app's mark that the old keys have moved here: after it, the app never reads the old place again.
    case moved = "moved"

    var service: String { "ai.belld.brain-ripple.keys.\(rawValue)" }
}

/// Stores, reads and deletes one secret at a time. The Keychain calls are passed in, so tests never reach the real one.
struct KeysStore {
    /// A value is one token, one key or one base64 word of MCP keys: never longer than this.
    static let longest = 4000

    let accessGroup: String
    var find: (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus = SecItemCopyMatching
    var remove: (CFDictionary) -> OSStatus = SecItemDelete
    var add: (CFDictionary) -> OSStatus = { SecItemAdd($0, nil) }
    var update: (CFDictionary, CFDictionary) -> OSStatus = SecItemUpdate

    /// The same shape as the Bridge's profile and setting names: letters, digits, 「.」「_」「-」.
    static func isAccount(_ account: String) -> Bool {
        (1...129).contains(account.utf8.count) && account.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 46 || $0 == 95 || $0 == 45
        }
    }

    /// Whether two values are the same, in a time that does not depend on where they first differ.
    static func same(_ one: Data, _ other: Data) -> Bool {
        guard one.count == other.count else { return false }
        return zip(one, other).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }

    /// Nil without an access group or with an account that is not one, so nothing ever searches the whole Keychain.
    func query(_ kind: KeyKind, _ account: String) -> [String: Any]? {
        guard !accessGroup.isEmpty, Self.isAccount(account) else { return nil }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrAccessGroup as String: accessGroup,
            kSecAttrService as String: kind.service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false,
        ]
    }

    enum Read: Equatable { case value(Data), none, failed }

    func read(_ kind: KeyKind, _ account: String) -> Read {
        guard let query = query(kind, account) else { return .failed }
        var result: CFTypeRef?
        let wanted = query.merging([kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]) { _, new in new }
        switch find(wanted as CFDictionary, &result) {
        case errSecSuccess:
            guard let data = result as? Data, (1...Self.longest).contains(data.count) else { return .failed }
            return .value(data)
        case errSecItemNotFound: return .none
        default: return .failed
        }
    }

    /// True only when the same value reads back afterwards.
    func store(_ value: Data, _ kind: KeyKind, _ account: String) -> Bool {
        guard (1...Self.longest).contains(value.count), let query = query(kind, account) else { return false }
        let attributes: [String: Any] = [
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecValueData as String: value,
        ]
        var status = add(query.merging(attributes) { _, new in new } as CFDictionary)
        if status == errSecDuplicateItem { status = update(query as CFDictionary, attributes as CFDictionary) }
        return status == errSecSuccess && read(kind, account) == .value(value)
    }

    /// True only when the item is not there afterwards (read back: "could not be read" is not gone).
    func delete(_ kind: KeyKind, _ account: String) -> Bool {
        guard let query = query(kind, account) else { return false }
        let status = remove(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { return false }
        return read(kind, account) == Read.none
    }

    /// Every MCP key of every profile, when this Mac is unpaired. Only that kind: the pairing token and the API key are
    /// always deleted one account at a time. True only when none is found afterwards.
    func deleteAll(_ kind: KeyKind) -> Bool {
        guard kind == .userMcp, var query = query(kind, "all") else { return false }
        query.removeValue(forKey: kSecAttrAccount as String)
        let status = remove(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { return false }
        let one = query.merging([kSecMatchLimit as String: kSecMatchLimitOne]) { _, new in new }
        return find(one as CFDictionary, nil) == errSecItemNotFound
    }
}

/// The desktop app's side of the keys, on the helper's stdin and stdout. One request per line, one answer per line;
/// the value is base64 and only ever on these two pipes.
///
///   app → helper   {"op":"read"|"delete","kind":…,"account":…}   {"op":"store"|"same","kind":…,"account":…,"value":…}
///                  {"op":"delete-all","kind":"user-mcp","account":"all"}
///   helper → app   {"keys":"ok"} or {"keys":"ok","value":…}   {"keys":"same"|"differ"}   {"keys":"none"}   {"keys":"failed"}
///                  {"keys":"unsigned"} and the end, when the app did not start it or it was signed for no group
///
/// The Claude API key is never read out, not even to the app: nothing hands it to Claude Code from here yet. The app
/// stores it when it moves the old one, and asks only whether what is kept is the same ("same").
enum KeysApp {
    /// The answer to one line; nil for a line that is not a request, which ends the conversation.
    static func answer(_ line: Data, store: KeysStore) -> [String: String]? {
        guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: String],
              let op = object["op"], let kind = object["kind"].flatMap(KeyKind.init(rawValue:)), let account = object["account"]
        else { return nil }
        switch (op, object.count) {
        case ("read", 3):
            guard kind != .claudeApiKey else { return ["keys": "failed"] }
            switch store.read(kind, account) {
            case let .value(data): return ["keys": "ok", "value": data.base64EncodedString()]
            case .none: return ["keys": "none"]
            case .failed: return ["keys": "failed"]
            }
        case ("same", 4):
            guard let text = object["value"], let value = Data(base64Encoded: text) else { return nil }
            switch store.read(kind, account) {
            case let .value(data): return ["keys": KeysStore.same(data, value) ? "same" : "differ"]
            case .none: return ["keys": "none"]
            case .failed: return ["keys": "failed"]
            }
        case ("store", 4):
            guard let text = object["value"], let value = Data(base64Encoded: text) else { return nil }
            return ["keys": store.store(value, kind, account) ? "ok" : "failed"]
        case ("delete", 3):
            return ["keys": store.delete(kind, account) ? "ok" : "failed"]
        case ("delete-all", 3) where account == "all":
            return ["keys": store.deleteAll(kind) ? "ok" : "failed"]
        default:
            return nil
        }
    }

    /// Answers until the app closes its end or says something that is not a request.
    static func run(input: Int32, output: Int32, isApp: Bool, accessGroup: String,
                    make: (String) -> KeysStore = { KeysStore(accessGroup: $0) }) -> Int32 {
        func tell(_ object: [String: String]) -> Bool {
            guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return false }
            return AgentLines.write(data + [10], to: output)
        }
        guard isApp, !accessGroup.isEmpty else { _ = tell(["keys": "unsigned"]); return 1 }
        let store = make(accessGroup)
        var lines = AgentLines(input)
        // A store line holds at most 4000 bytes as base64 (5336) plus its names.
        while let line = lines.next(longest: 6144), let reply = answer(line, store: store) {
            guard tell(reply) else { return 1 }
        }
        return 0
    }
}
