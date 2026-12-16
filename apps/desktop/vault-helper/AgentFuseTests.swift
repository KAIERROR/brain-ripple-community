import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

/// Fake data only.
private let origins = [VaultOrigin(origin: "https://login.example.test")!]
private let site = ["https://login.example.test/home"]
private let now = Date(timeIntervalSince1970: 1_000_000)
private func fuse(_ text: String, _ field: VaultField = .password, until: Date? = nil) -> AgentFuse {
    var fuse = AgentFuse()
    fuse.arm(text, field: field, origins: origins, until: until)
    return fuse
}
private func hits(_ secret: String, _ value: Any, _ frames: [String] = site) -> Bool {
    var fuse = fuse(secret)
    return fuse.hits(value, frames: frames, now: now)
}

@main
private struct AgentFuseTests {
    static func main() {
        let secret = "p\"a&ss wörd/密碼+1"
        check(hits(secret, ["nodes": [["name": ["value": "Your password is \(secret)."]]]]), "finds the password inside a page's tree")
        check(!hits(secret, ["nodes": [["name": ["value": "Welcome"]]]]), "a page without it passes")
        let written = [
            "JSON": "p\\\"a&ss wörd/密碼+1", "JSON with escaped slashes": "p\\\"a&ss wörd\\/密碼+1", "ASCII JSON": "p\\\"a&ss w\\u00f6rd/\\u5bc6\\u78bc+1",
            "HTML": "p&quot;a&amp;ss wörd/密碼+1", "HTML with numbers": "p&#34;a&amp;ss wörd/密碼+1",
            "encodeURIComponent": "p%22a%26ss%20w%C3%B6rd%2F%E5%AF%86%E7%A2%BC%2B1", "a sent form": "p%22a%26ss+w%C3%B6rd%2F%E5%AF%86%E7%A2%BC%2B1",
            "lowercase percent escapes": "p%22a%26ss%20w%c3%b6rd%2f%e5%af%86%e7%a2%bc%2b1", "base64": Data(secret.utf8).base64EncodedString(),
            "letters and accents apart": secret.decomposedStringWithCanonicalMapping,
        ]
        for (kind, text) in written.sorted(by: { $0.key < $1.key }) { check(hits(secret, ["x": "…\(text)…"]), "finds it written as \(kind)") }
        check(hits("correct-horse", "https://login.example.test/home?pw=correct-horse&x=1"), "finds it in an address")
        check(hits("correct-horse", ["correct-horse": 1]), "finds it in a key")
        check(!hits("correct-horse", "CORRECT-HORSE"), "another case is another password")

        // Only the item's own sites, whichever frame.
        check(!hits("correct-horse", "correct-horse", ["https://evil.test/"]), "a site not in the item's list is never compared")
        check(!hits("correct-horse", "correct-horse", ["http://login.example.test/"]), "the same host without https is not compared")
        check(hits("correct-horse", "correct-horse", ["https://shop.example.test/", site[0]]), "a frame from the item's site counts")

        // What is not compared.
        check(!hits("short77", "short77"), "a password under 8 characters is not compared")
        var name = fuse("someone@example.test", .username)
        check(!name.hits("someone@example.test", frames: site, now: now), "a user name is not a secret")
        var code = fuse("123456", .totp, until: now.addingTimeInterval(10))
        check(code.hits("Code 123456", frames: site, now: now) && code.hits(["v": 123456], frames: site, now: now), "finds a code, also as a number")
        check(!code.hits("Code 123456", frames: site, now: now.addingTimeInterval(10)), "a code is compared until it expires")
        var cleared = fuse("correct-horse")
        cleared.clear()
        check(!cleared.hits("correct-horse", frames: site, now: now), "nothing is kept after clear")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
