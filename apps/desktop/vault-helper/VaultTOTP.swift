import CommonCrypto
import Foundation

struct VaultTOTP {
    enum Algorithm: String, Codable {
        case sha1, sha256, sha512

        fileprivate var hmac: (CCHmacAlgorithm, Int) {
            switch self {
            case .sha1: return (CCHmacAlgorithm(kCCHmacAlgSHA1), Int(CC_SHA1_DIGEST_LENGTH))
            case .sha256: return (CCHmacAlgorithm(kCCHmacAlgSHA256), Int(CC_SHA256_DIGEST_LENGTH))
            case .sha512: return (CCHmacAlgorithm(kCCHmacAlgSHA512), Int(CC_SHA512_DIGEST_LENGTH))
            }
        }
    }

    let key: Data
    let digits: Int
    let period: Int
    let algorithm: Algorithm

    /// A base32 seed as a site shows it: case, spaces, dashes and `=` padding are ignored. Refuses
    /// an empty or malformed seed and settings outside what authenticator apps use.
    init?(base32 secret: String, digits: Int = 6, period: Int = 30, algorithm: Algorithm = .sha1) {
        guard let key = Self.base32(secret), !key.isEmpty, [6, 7, 8].contains(digits), (1...300).contains(period) else {
            return nil
        }
        self.init(key: key, digits: digits, period: period, algorithm: algorithm)
    }

    init(key: Data, digits: Int, period: Int, algorithm: Algorithm) {
        self.key = key
        self.digits = digits
        self.period = period
        self.algorithm = algorithm
    }

    /// The code for the time step that contains `date`, zero-padded to `digits`.
    func code(at date: Date) -> String {
        let seconds = max(0, Int64(date.timeIntervalSince1970.rounded(.down)))
        return code(counter: UInt64(seconds / Int64(period)))
    }

    func code(counter: UInt64) -> String {
        var message = counter.bigEndian
        let (hmacAlgorithm, length) = algorithm.hmac
        var mac = [UInt8](repeating: 0, count: length)
        key.withUnsafeBytes { keyBytes in
            CCHmac(hmacAlgorithm, keyBytes.baseAddress, key.count, &message, MemoryLayout<UInt64>.size, &mac)
        }
        let offset = Int(mac[length - 1] & 0x0f)
        let binary = (UInt32(mac[offset] & 0x7f) << 24) | (UInt32(mac[offset + 1]) << 16)
            | (UInt32(mac[offset + 2]) << 8) | UInt32(mac[offset + 3])
        var modulus: UInt32 = 1
        for _ in 0..<digits { modulus *= 10 }
        let value = String(binary % modulus)
        return String(repeating: "0", count: digits - value.count) + value
    }

    private static let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")

    /// RFC 4648 base32. Any character outside the alphabet (after dropping the separators above)
    /// refuses the whole seed instead of skipping it.
    static func base32(_ text: String) -> Data? {
        var bytes = [UInt8]()
        var buffer: UInt32 = 0
        var bits = 0
        var padding = false
        for character in text.uppercased() where character != " " && character != "-" {
            if character == "=" { padding = true; continue }
            guard !padding, let index = alphabet.firstIndex(of: character) else { return nil }
            buffer = (buffer << 5) | UInt32(index)
            bits += 5
            if bits >= 8 {
                bits -= 8
                bytes.append(UInt8((buffer >> UInt32(bits)) & 0xff))
            }
        }
        return Data(bytes)
    }
}
