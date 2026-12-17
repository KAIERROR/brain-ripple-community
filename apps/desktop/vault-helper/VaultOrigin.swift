import Foundation

struct VaultOrigin: Equatable, CustomStringConvertible {
    let host: String
    let port: Int

    /// An origin as stored with an item: `https://host` or `https://host:port`, nothing after it
    /// except one trailing `/`.
    init?(origin text: String) {
        guard let (host, port, rest) = Self.split(text), rest.isEmpty || rest == "/" else { return nil }
        self.host = host
        self.port = port
    }

    /// The origin of the frame that receives the input, from its full URL.
    init?(frameURL text: String) {
        guard let (host, port, _) = Self.split(text) else { return nil }
        self.host = host
        self.port = port
    }

    var description: String { port == 443 ? "https://\(host)" : "https://\(host):\(port)" }

    /// May a login be saved for it? Not for this Mac itself, nor for an IP address, also one written as a single number
    /// or in hex: a browser takes every host that ends in a number for an address.
    var isWebsite: Bool {
        let last = host.split(separator: ".").last ?? ""
        return last != "localhost" && !last.hasPrefix("0x") && !last.allSatisfy(\.isNumber)
    }

    /// True only when the frame origin is exactly this origin. Call it with the origin of the
    /// frame that receives the input, again right before filling.
    func admits(frameURL text: String) -> Bool { VaultOrigin(frameURL: text) == self }

    private static let hostCharacters = Set("abcdefghijklmnopqrstuvwxyz0123456789-.")

    private static func split(_ text: String) -> (String, Int, Substring)? {
        let scheme = "https://"
        guard text.count > scheme.count, text.prefix(scheme.count).allSatisfy(\.isASCII),
              text.prefix(scheme.count).lowercased() == scheme else { return nil }
        let afterScheme = text.dropFirst(scheme.count)
        let end = afterScheme.firstIndex { "/?#".contains($0) } ?? afterScheme.endIndex
        let authority = afterScheme[..<end]
        let rest = afterScheme[end...]

        // Userinfo, percent escapes, IPv6 literals, backslashes and spaces are all refused: each
        // is a way for two different-looking texts to name the same or a surprising host.
        let parts = authority.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts[0].allSatisfy(\.isASCII) else { return nil }
        let rawHost = parts[0].lowercased()
        guard !rawHost.isEmpty, rawHost.allSatisfy({ hostCharacters.contains($0) }) else { return nil }
        let labels = rawHost.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.allSatisfy({ !$0.isEmpty && $0.count <= 63 && !$0.hasPrefix("-") && !$0.hasSuffix("-") }) else {
            return nil
        }

        var port = 443
        if parts.count == 2 {
            let digits = parts[1]
            guard !digits.isEmpty, digits.count <= 5, digits.allSatisfy({ $0.isASCII && $0.isNumber }),
                  let value = Int(digits), (1...65535).contains(value) else { return nil }
            port = value
        }
        return (rawHost, port, rest)
    }
}
