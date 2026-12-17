import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

/// Fake data only: no real site, account or seed.
private final class FakeItems: VaultItemSource {
    var items: [UUID: Data] = [:]
    /// What the person does right after an item was read.
    var afterLoad: () -> Void = {}
    func load(_ id: UUID) -> Data? { defer { afterLoad() }; return items[id] }
}

private let passwordInput = VaultFieldElement(tag: "input", type: "password", contentEditable: false)
private let textInput = VaultFieldElement(tag: "input", type: "text", contentEditable: false)
private let searchInput = VaultFieldElement(tag: "input", type: "search", contentEditable: false)
private let textArea = VaultFieldElement(tag: "textarea", type: "", contentEditable: false)
private let editableDiv = VaultFieldElement(tag: "div", type: "", contentEditable: true)

private final class FakePage: VaultPage {
    /// Frame URLs and elements answered in turn; the last one repeats.
    var frames: [String?]
    var elements: [VaultFieldElement?]
    var typed: [String] = []
    var typedFields: [VaultField] = []
    var accepts = true
    init(_ frames: [String?], _ elements: [VaultFieldElement?] = [passwordInput]) {
        self.frames = frames
        self.elements = elements
    }

    func frameURL(tabID: String, fieldRef: String) -> String? {
        frames.count > 1 ? frames.removeFirst() : frames.first ?? nil
    }

    func element(tabID: String, fieldRef: String) -> VaultFieldElement? {
        elements.count > 1 ? elements.removeFirst() : elements.first ?? nil
    }

    func insert(_ text: String, tabID: String, fieldRef: String, frameURL: String, field: VaultField) -> Bool {
        guard accepts else { return false }
        typed.append(text)
        typedFields.append(field)
        return true
    }
}

private let password = "fake-Passw0rd-not-real"
private let item = UUID()

private func items(origins: [String] = ["https://login.example.test"], totp: VaultLoginItem.TOTPSeed? = nil) -> FakeItems {
    let source = FakeItems()
    let stored = VaultLoginItem(origins: origins, username: "fake.user@example.test", password: password, totp: totp)
    source.items[item] = try! JSONEncoder().encode(stored)
    return source
}

private func request(_ field: String = "password", item id: UUID = item, extra: String = "", op: String = "fill") -> Data {
    Data("{\"op\":\"\(op)\",\"itemId\":\"\(id.uuidString)\",\"field\":\"\(field)\",\"tabId\":\"tab-1\",\"fieldRef\":\"e12\"\(extra)}".utf8)
}

@main
struct VaultFillTests {
    static func main() {
        let page = FakePage(["https://login.example.test/sign-in?next=/home"])
        let outcome = VaultFiller(items: items(), page: page).fill(request())
        check(outcome == .filled && page.typed == [password], "fills the password into a frame with the item's exact origin")
        check(page.typedFields == [.password], "tells the page which field it types, so it can check the element again")
        check(String(decoding: outcome.response, as: UTF8.self) == "{\"outcome\":\"filled\"}", "answers with the outcome word only")
        check(!String(decoding: outcome.response, as: UTF8.self).contains(password), "never answers with the password")

        let user = FakePage(["https://login.example.test/"], [textInput])
        _ = VaultFiller(items: items(), page: user).fill(request("username"))
        check(user.typed == ["fake.user@example.test"], "fills the username")
        check(user.typedFields == [.username], "tells the page it types the username, not the password")

        for frame in ["https://evil.login.example.test/", "http://login.example.test/", "https://login.example.test:8443/",
                      "https://login.example.test.evil.test/", "https://example.test/"] {
            let other = FakePage([frame])
            let result = VaultFiller(items: items(), page: other).fill(request())
            check(result == .originMismatch && other.typed.isEmpty, "refuses \(frame)")
        }

        let moved = FakePage(["https://login.example.test/", "https://evil.example.test/"])
        let movedResult = VaultFiller(items: items(), page: moved).fill(request())
        check(movedResult == .originMismatch && moved.typed.isEmpty, "checks the frame again right before typing")

        let arrived = FakePage(["https://evil.example.test/", "https://login.example.test/"])
        let arrivedResult = VaultFiller(items: items(), page: arrived).fill(request())
        check(arrivedResult == .originMismatch && arrived.typed.isEmpty, "refuses at the first check even if the frame moves to the item's origin")

        let gone = FakePage(["https://login.example.test/", nil])
        check(VaultFiller(items: items(), page: gone).fill(request()) == .fieldGone && gone.typed.isEmpty,
              "stops when the field disappears before typing")

        let unknown = FakePage(["https://login.example.test/"])
        check(VaultFiller(items: items(), page: unknown).fill(request(item: UUID())) == .notFound && unknown.typed.isEmpty,
              "answers not_found for another item without typing")

        let refused = FakePage(["https://login.example.test/"])
        refused.accepts = false
        check(VaultFiller(items: items(), page: refused).fill(request()) == .fillFailed, "reports a page that refused the text")

        // the person deletes or changes the item while it is being filled.
        for (name, left) in [("an item deleted meanwhile is not typed", nil), ("an item changed meanwhile is not typed", items(origins: ["https://login.example.test", "https://shop.example.test"]).items[item])] as [(String, Data?)] {
            let source = items(), late = FakePage(["https://login.example.test/"])
            source.afterLoad = { source.items[item] = left }
            check(VaultFiller(items: source, page: late).fill(request()) == .notFound && late.typed.isEmpty, name)
        }

        let wrongFields: [(String, VaultFieldElement, String)] = [
            ("password", searchInput, "a search box"), ("password", textArea, "a textarea"),
            ("password", editableDiv, "a contenteditable element"), ("password", textInput, "a plain text input"),
            ("password", VaultFieldElement(tag: "input", type: "PASSWORD", contentEditable: false), "a type the browser would not report"),
            ("password", VaultFieldElement(tag: "input", type: "password", contentEditable: true), "an input made contenteditable"),
            ("password", VaultFieldElement(tag: "x-secret", type: "password", contentEditable: false), "an element that is not an input"),
            ("username", searchInput, "a search box"), ("username", textArea, "a textarea"),
            ("username", editableDiv, "a contenteditable element"), ("username", passwordInput, "a password input"),
            ("totp", searchInput, "a search box"), ("totp", textArea, "a textarea"), ("totp", editableDiv, "a contenteditable element"),
        ]
        for (field, element, name) in wrongFields {
            let wrong = FakePage(["https://login.example.test/"], [element])
            let result = VaultFiller(items: items(), page: wrong).fill(request(field))
            check(result == .fieldMismatch && wrong.typed.isEmpty, "refuses to type the \(field) into \(name)")
        }
        let email = FakePage(["https://login.example.test/"], [VaultFieldElement(tag: "input", type: "email", contentEditable: false)])
        check(VaultFiller(items: items(), page: email).fill(request("username")) == .filled, "fills the username into an email input")
        let swapped = FakePage(["https://login.example.test/"], [passwordInput, searchInput])
        check(VaultFiller(items: items(), page: swapped).fill(request()) == .fieldMismatch && swapped.typed.isEmpty,
              "checks the field kind again right before typing")
        let early = FakePage(["https://login.example.test/"], [searchInput])
        check(VaultFiller(items: items(), page: early).fill(request(item: UUID())) == .fieldMismatch,
              "checks the field kind before looking up the item")
        let vanished = FakePage(["https://login.example.test/"], [passwordInput, nil])
        check(VaultFiller(items: items(), page: vanished).fill(request()) == .fieldGone && vanished.typed.isEmpty,
              "stops when the element disappears before typing")

        // TOTP: the code is generated in the helper from the stored seed (RFC 6238 SHA-1 vector, 8 digits).
        let seed = VaultLoginItem.TOTPSeed(secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", digits: 8)
        let code = FakePage(["https://login.example.test/"], [VaultFieldElement(tag: "input", type: "tel", contentEditable: false)])
        var filler = VaultFiller(items: items(totp: seed), page: code)
        filler.now = { Date(timeIntervalSince1970: 59) }
        check(filler.fill(request("totp")) == .filled && code.typed == ["94287082"], "types the current one-time code")
        let noSeed = FakePage(["https://login.example.test/"], [textInput])
        check(VaultFiller(items: items(), page: noSeed).fill(request("totp")) == .noSecondFactor && noSeed.typed.isEmpty,
              "answers no_second_factor when the item has no seed")

        // The request shape: only `fill`, only the known keys.
        let strict = FakePage(["https://login.example.test/"])
        let filler2 = VaultFiller(items: items(), page: strict)
        check(filler2.fill(request(op: "read")) == .badRequest, "refuses any operation but fill")
        check(filler2.fill(request(extra: ",\"returnValue\":true")) == .badRequest, "refuses unknown keys")
        check(filler2.fill(request("cvv")) == .badRequest, "refuses unknown fields")
        check(filler2.fill(Data("{\"op\":\"fill\"}".utf8)) == .badRequest, "refuses a request with missing keys")
        check(filler2.fill(Data("not json".utf8)) == .badRequest, "refuses a body that is not JSON")
        check(strict.typed.isEmpty, "types nothing for a refused request")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
