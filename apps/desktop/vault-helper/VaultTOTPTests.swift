import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

@main
struct VaultTOTPTests {
    static func main() {
        // RFC 6238 appendix B: 8 digits, 30-second steps, the three test seeds.
        let sha1 = VaultTOTP(key: Data("12345678901234567890".utf8), digits: 8, period: 30, algorithm: .sha1)
        let sha256 = VaultTOTP(key: Data("12345678901234567890123456789012".utf8), digits: 8, period: 30, algorithm: .sha256)
        let sha512 = VaultTOTP(
            key: Data("1234567890123456789012345678901234567890123456789012345678901234".utf8),
            digits: 8, period: 30, algorithm: .sha512)
        let vectors: [(Double, String, String, String)] = [
            (59, "94287082", "46119246", "90693936"),
            (1_111_111_109, "07081804", "68084774", "25091201"),
            (1_111_111_111, "14050471", "67062674", "99943326"),
            (1_234_567_890, "89005924", "91819424", "93441116"),
            (2_000_000_000, "69279037", "90698825", "38618901"),
            (20_000_000_000, "65353130", "77737706", "47863826"),
        ]
        for (time, one, two, five) in vectors {
            let date = Date(timeIntervalSince1970: time)
            check(sha1.code(at: date) == one, "RFC 6238 SHA-1 at \(Int(time))")
            check(sha256.code(at: date) == two, "RFC 6238 SHA-256 at \(Int(time))")
            check(sha512.code(at: date) == five, "RFC 6238 SHA-512 at \(Int(time))")
        }

        // RFC 4226 appendix D: six-digit HOTP values for counters 0 and 9 (leading zero kept).
        let hotp = VaultTOTP(key: Data("12345678901234567890".utf8), digits: 6, period: 30, algorithm: .sha1)
        check(hotp.code(counter: 0) == "755224", "RFC 4226 counter 0")
        check(hotp.code(counter: 9) == "520489", "RFC 4226 counter 9")

        check(VaultTOTP.base32("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ") == Data("12345678901234567890".utf8), "decodes base32")
        check(VaultTOTP.base32("gezd gnbv-gy3t qojq gezd gnbv gy3t qojq") == Data("12345678901234567890".utf8),
              "ignores case, spaces and dashes as sites print seeds")
        check(VaultTOTP.base32("MZXW6===") == Data("foo".utf8), "accepts padding")
        check(VaultTOTP.base32("MZXW6=A") == nil, "refuses text after padding")
        check(VaultTOTP.base32("MZXW1") == nil, "refuses characters outside the alphabet")
        check(VaultTOTP(base32: "") == nil, "refuses an empty seed")
        check(VaultTOTP(base32: "GEZDGNBV", digits: 4) == nil, "refuses codes shorter than authenticator apps use")
        check(VaultTOTP(base32: "GEZDGNBV", period: 0) == nil, "refuses a zero period")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
