import Foundation

struct AgentFuse {
    /// Shorter passwords are not compared: they would hit by chance.
    static let shortest = 8

    private struct Secret { let origins: [VaultOrigin]; let forms: Set<String>; let until: Date? }
    private var secrets: [Secret] = []

    mutating func arm(_ text: String, field: VaultField, origins: [VaultOrigin], until: Date?) {
        switch field {
        case .username: return
        case .password: guard text.count >= Self.shortest else { return }
        case .totp: break
        }
        let forms = Self.forms(of: text)
        if !secrets.contains(where: { $0.forms == forms && $0.origins == origins && $0.until == until }) {
            secrets.append(Secret(origins: origins, forms: forms, until: until))
        }
    }

    mutating func clear() { secrets = [] }

    /// Is there anything to compare now?
    func isArmed(now: Date) -> Bool { secrets.contains { $0.until.map { $0 > now } ?? true } }

    /// Is there anything to compare on a page with these frames?
    func watches(_ frames: [String], now: Date) -> Bool {
        secrets.contains { secret in secret.until.map { $0 > now } ?? true && frames.contains { frame in secret.origins.contains { $0.admits(frameURL: frame) } } }
    }

    /// `frames`: the addresses of every frame of the page the value comes from.
    mutating func hits(_ value: Any, frames: [String], now: Date) -> Bool {
        secrets.removeAll { $0.until.map { $0 <= now } ?? false }
        let forms = secrets.filter { secret in frames.contains { frame in secret.origins.contains { $0.admits(frameURL: frame) } } }
            .reduce(into: Set<String>()) { $0.formUnion($1.forms) }
        return !forms.isEmpty && Self.find(forms, in: value)
    }

    /// Looks at decoded strings, keys included, so how the browser escaped its JSON does not matter.
    private static func find(_ forms: Set<String>, in value: Any) -> Bool {
        if let text = value as? String {
            let plain = text.precomposedStringWithCanonicalMapping
            // Literal: without it, Foundation also treats other characters as equal and is much slower.
            return forms.contains { plain.range(of: $0, options: .literal) != nil || plain.range(of: $0, options: [.literal, .caseInsensitive]) != nil && $0.contains("%") }
        }
        if let list = value as? [Any] { return list.contains { find(forms, in: $0) } }
        if let object = value as? [String: Any] { return object.contains { find(forms, in: $0.key) || find(forms, in: $0.value) } }
        if let number = value as? NSNumber { return forms.contains(number.stringValue) }
        return false
    }

    /// The ways a page commonly writes a text: as it is, in JSON, in HTML, in an address, in base64.
    static func forms(of text: String) -> Set<String> {
        let text = text.precomposedStringWithCanonicalMapping
        var forms: Set<String> = [text]
        for options: JSONSerialization.WritingOptions in [.fragmentsAllowed, [.fragmentsAllowed, .withoutEscapingSlashes]] {
            if let data = try? JSONSerialization.data(withJSONObject: text, options: options) { forms.insert(String(String(decoding: data, as: UTF8.self).dropFirst().dropLast())) }
        }
        // JSON as PHP and Python write it by default: everything beyond ASCII as \uXXXX.
        let ascii = forms.map { form in form.utf16.map { $0 < 128 ? String(UnicodeScalar(UInt8($0))) : String(format: "\\u%04x", $0) }.joined() }
        forms.formUnion(ascii)
        let html = text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
        forms.insert(html)
        for quote in ["&quot;", "&#34;"] { for tick in ["'", "&#39;", "&#x27;", "&apos;"] {
            forms.insert(html.replacingOccurrences(of: "\"", with: quote).replacingOccurrences(of: "'", with: tick))
        } }
        // encodeURIComponent, a sent form (space as +), encodeURI, and everything but letters and digits.
        let letters = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        for kept in ["-_.!~*'()", "*-._", "-_.~", "-_.!~*'();/?:@&=+$,#", ""] {
            guard let encoded = text.addingPercentEncoding(withAllowedCharacters: letters.union(CharacterSet(charactersIn: kept))) else { continue }
            forms.insert(encoded)
            forms.insert(encoded.replacingOccurrences(of: "%20", with: "+"))
        }
        let base64 = Data(text.utf8).base64EncodedString()
        let bare = base64.replacingOccurrences(of: "=", with: "")
        forms.formUnion([bare, bare.replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")])
        return forms.filter { !$0.isEmpty }
    }
}
