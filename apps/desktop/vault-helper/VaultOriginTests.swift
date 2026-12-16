import Foundation

/// One check: prints ✓ or ✖ with its name (the failure-line format scripts/prove-red.mjs reads) and
/// remembers a failure, so one run reports every broken check.
private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

@main
struct VaultOriginTests {
    static func main() {
        guard let item = VaultOrigin(origin: "https://login.example.com") else {
            print("✖ reads a plain https origin"); exit(1)
        }
        check(item.description == "https://login.example.com", "keeps the origin as written, port 443 implied")
        check(VaultOrigin(origin: "https://login.example.com/") == item, "allows one trailing slash")
        check(VaultOrigin(origin: "HTTPS://Login.Example.COM:443") == item, "scheme and host compare without case; 443 is the default")
        check(VaultOrigin(origin: "https://login.example.com/path") == nil, "a stored origin has no path")

        // The frame that receives the input must be exactly this origin.
        check(item.admits(frameURL: "https://login.example.com/signin?next=/home#top"), "admits the same origin with any path")
        check(!item.admits(frameURL: "http://login.example.com/signin"), "never admits plain http")
        for frame in ["http://xlogin.example.com/signin", "ftp://xxlogin.example.com/", "wss://xxlogin.example.com/"] {
            check(!item.admits(frameURL: frame), "never admits a same-length non-https frame scheme: \(frame)")
        }
        for stored in ["http://xlogin.example.com", "ftp://xxlogin.example.com", "wss://xxlogin.example.com"] {
            check(VaultOrigin(origin: stored) == nil, "a stored origin must be https, even a same-length scheme: \(stored)")
        }
        check(!item.admits(frameURL: "https://login.example.com:8443/signin"), "a different port is a different origin")
        check(!item.admits(frameURL: "https://example.com/signin"), "the parent domain is a different origin")
        check(!item.admits(frameURL: "https://evil.login.example.com/"), "a subdomain is a different origin")
        check(!item.admits(frameURL: "https://login.example.com.evil.test/"), "no prefix matching")
        check(!item.admits(frameURL: "https://login.example.com@evil.test/"), "refuses userinfo, which hides the real host")
        let kelvin = VaultOrigin(origin: "https://\u{212A}ey.example.com")
        check(kelvin == nil, "refuses a host with a non-ASCII letter that lowercases to ASCII")
        check(!VaultOrigin(origin: "https://key.example.com")!.admits(frameURL: "https://\u{212A}ey.example.com/"),
              "never admits a frame host written with KELVIN SIGN")
        check(!item.admits(frameURL: "https://login.example.com./"), "a trailing-dot host is refused")
        check(!item.admits(frameURL: "https://login.ex%61mple.com/"), "refuses percent escapes in the host")
        check(!item.admits(frameURL: "https:/login.example.com/"), "refuses a malformed scheme")
        check(!item.admits(frameURL: "javascript:alert(1)//https://login.example.com"), "refuses other schemes")
        check(!item.admits(frameURL: "https://[::1]/"), "refuses IPv6 literals")
        check(!item.admits(frameURL: "https://login.example.com:0/"), "refuses port 0")
        check(!item.admits(frameURL: "https://login.example.com:65536/"), "refuses ports out of range")
        check(!item.admits(frameURL: "https://login.example.com: 443/"), "refuses spaces in the port")

        // Homographs: only the ASCII (punycode) form is accepted, and it matches only itself.
        guard let punycode = VaultOrigin(origin: "https://xn--pple-43d.com") else {
            print("✖ reads a punycode origin"); exit(1)
        }
        check(!punycode.admits(frameURL: "https://apple.com/"), "a punycode look-alike never matches the ASCII name")
        check(VaultOrigin(origin: "https://apple.com")?.admits(frameURL: "https://xn--pple-43d.com/") == false,
              "the ASCII name never matches a punycode look-alike")
        check(VaultOrigin(origin: "https://\u{0430}pple.com") == nil, "a Unicode host is refused, not converted")
        check(!punycode.admits(frameURL: "https://\u{0430}pple.com/"), "a Unicode frame host is refused")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
