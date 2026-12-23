import Foundation

/// An IP address as the system has it: 4 bytes or 16.
struct AgentAddress: Hashable {
    let bytes: [UInt8]

    init?(_ bytes: [UInt8]) {
        guard bytes.count == 4 || bytes.count == 16 else { return nil }
        self.bytes = bytes
    }

    init?(_ address: UnsafeMutablePointer<sockaddr>?) {
        guard let address, let bytes = Self.bytes(address, family: Int32(address.pointee.sa_family)) else { return nil }
        self.init(bytes)
    }

    /// Four plain numbers and nothing else: `127.1`, `0177.0.0.1` and `0x7f.1` are refused, not understood.
    init?(ipv4 text: String) {
        var bytes = [UInt8](repeating: 0, count: 4)
        guard inet_pton(AF_INET, text, &bytes) == 1 else { return nil }
        self.init(bytes)
        guard self.text == text else { return nil }
    }

    /// Without its brackets. A zone (`fe80::1%en0`) is refused.
    init?(ipv6 text: String) {
        var bytes = [UInt8](repeating: 0, count: 16)
        guard !text.contains("%"), inet_pton(AF_INET6, text, &bytes) == 1 else { return nil }
        self.init(bytes)
    }

    var family: Int32 { bytes.count == 4 ? AF_INET : AF_INET6 }

    var text: String {
        var bytes = self.bytes, text = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
        return inet_ntop(family, &bytes, &text, socklen_t(text.count)) == nil ? "" : String(cString: text)
    }

    /// The address part of a socket address. What its own length leaves out is zero: the system shortens masks.
    static func bytes(_ address: UnsafeMutablePointer<sockaddr>, family: Int32) -> [UInt8]? {
        let place: Range<Int>
        switch family {
        case AF_INET: place = 4..<8
        case AF_INET6: place = 8..<24
        default: return nil
        }
        let raw = UnsafeRawPointer(address), length = Int(address.pointee.sa_len)
        return place.map { $0 < length ? raw.load(fromByteOffset: $0, as: UInt8.self) : 0 }
    }

    // MARK: The public network

    /// Everything the registries keep for something else than the public network.
    private static let reserved: [AgentNetwork] = [
        AgentNetwork([0, 0, 0, 0], 8), AgentNetwork([10, 0, 0, 0], 8), AgentNetwork([100, 64, 0, 0], 10), AgentNetwork([127, 0, 0, 0], 8),
        AgentNetwork([169, 254, 0, 0], 16), AgentNetwork([172, 16, 0, 0], 12), AgentNetwork([192, 0, 0, 0], 24), AgentNetwork([192, 0, 2, 0], 24),
        AgentNetwork([192, 88, 99, 0], 24), AgentNetwork([192, 168, 0, 0], 16), AgentNetwork([198, 18, 0, 0], 15), AgentNetwork([198, 51, 100, 0], 24),
        AgentNetwork([203, 0, 113, 0], 24), AgentNetwork([224, 0, 0, 0], 4), AgentNetwork([240, 0, 0, 0], 4),
        AgentNetwork(wide(0x2001), 23), AgentNetwork(wide(0x2001, 0x0db8), 32), AgentNetwork(wide(0x2002), 16), AgentNetwork(wide(0x3fff), 20),
    ]
    /// The only part of IPv6 that is given out for the public network.
    private static let given = AgentNetwork(wide(0x2000), 3)
    /// An IPv4 address inside an IPv6 one, for a network without IPv4 (NAT64).
    private static let translated = AgentNetwork(wide(0x0064, 0xff9b), 96)

    private static func wide(_ first: UInt16, _ second: UInt16 = 0) -> [UInt8] {
        [UInt8(first >> 8), UInt8(first & 0xff), UInt8(second >> 8), UInt8(second & 0xff)] + [UInt8](repeating: 0, count: 12)
    }

    /// Is this an address of the public network, and in none of the networks this Mac itself is part of?
    func isPublic(outside here: [AgentNetwork]) -> Bool {
        guard !here.contains(where: { $0.holds(self) }) else { return false }
        if Self.translated.holds(self) { return AgentAddress(Array(bytes.suffix(4)))?.isPublic(outside: here) == true }
        guard bytes.count == 4 || Self.given.holds(self) else { return false }
        return !Self.reserved.contains { $0.holds(self) }
    }
}

struct AgentNetwork {
    private let address: [UInt8]
    private let mask: [UInt8]

    init(_ address: [UInt8], mask: [UInt8]) {
        self.address = address
        self.mask = mask
    }

    /// `length`: how many bits, from the left, say which network it is.
    init(_ address: [UInt8], _ length: Int) {
        self.init(address, mask: address.indices.map { UInt8(truncatingIfNeeded: 0xff00 >> min(8, max(0, length - $0 * 8))) })
    }

    func holds(_ other: AgentAddress) -> Bool {
        other.bytes.count == address.count && mask.count == address.count
            && address.indices.allSatisfy { address[$0] & mask[$0] == other.bytes[$0] & mask[$0] }
    }

    /// The networks this Mac is part of now, its own addresses included. nil when the system does not say: then nothing is opened.
    /// A device at home often has an address of the public kind, so the list of reserved ones does not find it.
    static func here() -> [AgentNetwork]? {
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0 else { return nil }
        defer { freeifaddrs(first) }
        var found: [AgentNetwork] = []
        var next = first
        while let entry = next?.pointee {
            next = entry.ifa_next
            guard let own = AgentAddress(entry.ifa_addr) else { continue } // Not an IP address.
            found.append(AgentNetwork(own.bytes, own.bytes.count * 8))
            // The mask's own family is not always filled in.
            if let mask = entry.ifa_netmask, let bytes = AgentAddress.bytes(mask, family: own.family) { found.append(AgentNetwork(own.bytes, mask: bytes)) }
            // The other end of a connection between two, as a VPN has it.
            if let other = AgentAddress(entry.ifa_dstaddr) { found.append(AgentNetwork(other.bytes, other.bytes.count * 8)) }
        }
        return found.isEmpty ? nil : found
    }
}

/// Where a request wants to go: a name or an address, and a port.
struct AgentTarget: Equatable {
    enum Host: Equatable { case name(String), address(AgentAddress) }
    let host: Host
    let port: UInt16

    /// `host:port`, or only `host` when there is a `usual` port. nil for anything that is not written the plain way, and
    /// for a name that can only be this Mac or something near it.
    init?(_ written: String, usual: UInt16? = nil) {
        let name: Substring, rest: Substring
        if written.hasPrefix("[") {
            guard let end = written.firstIndex(of: "]") else { return nil }
            name = written[written.index(after: written.startIndex)..<end]
            rest = written[written.index(after: end)...]
            guard let address = AgentAddress(ipv6: String(name)) else { return nil }
            host = .address(address)
        } else {
            let end = written.firstIndex(of: ":") ?? written.endIndex
            name = written[..<end]
            rest = written[end...]
            guard let host = Self.host(String(name).lowercased()) else { return nil }
            self.host = host
        }
        if rest.isEmpty {
            guard let usual else { return nil }
            port = usual
        } else {
            let digits = String(rest.dropFirst())
            guard rest.first == ":", let number = UInt16(digits), number > 0, String(number) == digits else { return nil }
            port = number
        }
    }

    private static let digits = Set("0123456789".utf8), usual = digits.union("abcdefghijklmnopqrstuvwxyz-_".utf8)
    private static let near = ["localhost", "local", "internal", "home.arpa"]

    private static func host(_ written: String) -> Host? {
        let name = written.hasSuffix(".") ? String(written.dropLast()) : written
        let labels = name.split(separator: ".", omittingEmptySubsequences: false)
        guard name.utf8.count <= 253, labels.count > 1, let last = labels.last,
              labels.allSatisfy({ (1...63).contains($0.utf8.count) && $0.utf8.allSatisfy { usual.contains($0) } }) else { return nil }
        // What ends in a number is an address, for a browser too.
        if last.utf8.allSatisfy({ digits.contains($0) }) || last.hasPrefix("0x") { return AgentAddress(ipv4: name).map { .address($0) } }
        guard !near.contains(where: { name == $0 || name.hasSuffix("." + $0) }) else { return nil }
        return .name(name)
    }

    /// As a request writes it: without the port that is the usual one for `http://`.
    var written: String {
        let place: String
        switch host {
        case let .name(name): place = name
        case let .address(address): place = address.bytes.count == 4 ? address.text : "[\(address.text)]"
        }
        return port == 80 ? place : "\(place):\(port)"
    }
}
