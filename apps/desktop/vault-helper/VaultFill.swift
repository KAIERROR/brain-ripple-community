import Foundation


enum VaultField: String, Codable {
    case username, password, totp

    var inputTypes: Set<String> {
        switch self {
        case .password: return ["password"]
        case .username: return ["text", "email", "tel"]
        case .totp: return ["text", "tel", "number"]
        }
    }

    /// Exact comparison on purpose, no lowercasing: the page reports the element's `localName`
    /// and `type` as the browser resolved them (always lowercase ASCII), and anything else refuses.
    func accepts(_ element: VaultFieldElement) -> Bool {
        element.tag == "input" && !element.contentEditable && inputTypes.contains(element.type)
    }
}

/// What the field is right now, read from the element by the page: `localName`, the resolved
/// `type` (`input.type`, so a missing attribute reads as "text"; "" for anything but an input),
/// and `isContentEditable`.
struct VaultFieldElement: Equatable {
    let tag: String
    let type: String
    let contentEditable: Bool
}

/// The only answer a fill request gets. Plain words, no associated values, so no path can carry
/// an item's text, another site's items, or which origins an item lists.
enum VaultFillOutcome: String, Codable {
    case filled
    case badRequest = "bad_request"
    case notFound = "not_found"
    case originMismatch = "origin_mismatch"
    case noSecondFactor = "no_second_factor"
    case fieldGone = "field_gone"
    case fieldMismatch = "field_mismatch"
    case fillFailed = "fill_failed"

    /// The response body: `{"outcome":"filled"}` and nothing else.
    var response: Data { Data("{\"outcome\":\"\(rawValue)\"}".utf8) }
}

/// A login item as the helper stores it in its own Keychain item. Decoded only inside the helper.
struct VaultLoginItem: Codable {
    let origins: [String]
    let username: String
    let password: String
    let totp: TOTPSeed?

    struct TOTPSeed: Codable {
        let secret: String
        var digits: Int? = nil
        var period: Int? = nil
        var algorithm: VaultTOTP.Algorithm? = nil
    }
}

struct VaultFillRequest: Equatable {
    let itemID: UUID
    let field: VaultField
    let tabID: String
    let fieldRef: String

    private static let keys: Set<String> = ["op", "itemId", "field", "tabId", "fieldRef"]

    /// Strict on purpose: `op` must be `fill`, and an unknown key refuses the request rather than
    /// being ignored, so a later "return the value" flag cannot slip in unnoticed.
    static func parse(_ body: Data) -> VaultFillRequest? {
        guard body.count <= 4096,
              let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              Set(object.keys) == keys,
              object["op"] as? String == "fill",
              let item = (object["itemId"] as? String).flatMap(UUID.init(uuidString:)),
              let field = (object["field"] as? String).flatMap(VaultField.init(rawValue:)),
              let tab = object["tabId"] as? String, !tab.isEmpty, tab.count <= 200,
              let ref = object["fieldRef"] as? String, !ref.isEmpty, ref.count <= 200 else { return nil }
        return VaultFillRequest(itemID: item, field: field, tabID: tab, fieldRef: ref)
    }
}

/// Where items come from. `VaultKeychain` in the helper; a fake in tests.
protocol VaultItemSource {
    func load(_ id: UUID) -> Data?
}

protocol VaultPage {
    /// The full URL of the frame that owns the field right now, or nil when the field is gone.
    func frameURL(tabID: String, fieldRef: String) -> String?
    /// What the field is right now, or nil when the field is gone.
    func element(tabID: String, fieldRef: String) -> VaultFieldElement?
    func insert(_ text: String, tabID: String, fieldRef: String, frameURL: String, field: VaultField) -> Bool
}

struct VaultFiller {
    let items: VaultItemSource
    let page: VaultPage
    var now: () -> Date = Date.init

    func fill(_ body: Data) -> VaultFillOutcome {
        guard let request = VaultFillRequest.parse(body) else { return .badRequest }
        return fill(request)
    }

    func fill(_ request: VaultFillRequest) -> VaultFillOutcome {
        guard let frame = page.frameURL(tabID: request.tabID, fieldRef: request.fieldRef),
              let element = page.element(tabID: request.tabID, fieldRef: request.fieldRef) else { return .fieldGone }
        guard request.field.accepts(element) else { return .fieldMismatch }
        guard let data = items.load(request.itemID),
              let item = try? JSONDecoder().decode(VaultLoginItem.self, from: data) else { return .notFound }

        let allowed = item.origins.compactMap { VaultOrigin(origin: $0) }
        guard allowed.contains(where: { $0.admits(frameURL: frame) }) else { return .originMismatch }

        let text: String
        switch request.field {
        case .username: text = item.username
        case .password: text = item.password
        case .totp:
            guard let seed = item.totp,
                  let generator = VaultTOTP(base32: seed.secret, digits: seed.digits ?? 6, period: seed.period ?? 30,
                                            algorithm: seed.algorithm ?? .sha1) else { return .noSecondFactor }
            text = generator.code(at: now())
        }

        guard let current = page.frameURL(tabID: request.tabID, fieldRef: request.fieldRef),
              let now = page.element(tabID: request.tabID, fieldRef: request.fieldRef) else { return .fieldGone }
        guard allowed.contains(where: { $0.admits(frameURL: current) }) else { return .originMismatch }
        guard request.field.accepts(now) else { return .fieldMismatch }
        // The person may have deleted or changed the item in the meantime: no old password goes in.
        guard items.load(request.itemID) == data else { return .notFound }
        return page.insert(text, tabID: request.tabID, fieldRef: request.fieldRef, frameURL: current, field: request.field)
            ? .filled : .fillFailed
    }
}
