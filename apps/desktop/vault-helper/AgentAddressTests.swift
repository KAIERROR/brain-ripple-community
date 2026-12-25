import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}
private func address(_ text: String) -> AgentAddress? { AgentAddress(ipv4: text) ?? AgentAddress(ipv6: text) }
private func isPublic(_ text: String, _ here: [AgentNetwork] = []) -> Bool? { address(text)?.isPublic(outside: here) }

@main
private struct AgentAddressTests {
    static func main() {
        // The first and the last address of everything that is kept for something else.
        for text in ["0.0.0.0", "0.255.255.255", "10.0.0.0", "10.255.255.255", "100.64.0.0", "100.127.255.255", "127.0.0.1", "127.255.255.255", "169.254.0.0", "169.254.169.254",
                     "172.16.0.0", "172.31.255.255", "192.0.0.1", "192.0.2.1", "192.88.99.1", "192.168.0.0", "192.168.255.255", "198.18.0.0", "198.19.255.255",
                     "198.51.100.1", "203.0.113.1", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
                     "::", "::1", "::ffff:127.0.0.1", "::ffff:93.184.216.34", "::127.0.0.1", "fe80::1", "febf::1", "fc00::1", "fdff::1", "fec0::1", "ff02::1", "100::1",
                     "2001::1", "2001:1ff:ffff::1", "2001:db8::1", "2002::1", "2002:c0a8:101::1", "3fff::1", "3fff:fff::1", "4000::1",
                     "64:ff9b::127.0.0.1", "64:ff9b::192.168.1.1", "64:ff9b:1::93.184.216.34"] {
            check(isPublic(text) == false, "\(text) is not public")
        }
        for text in ["1.0.0.1", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "126.255.255.255", "128.0.0.0", "169.253.255.255", "169.255.0.0", "172.15.255.255", "172.32.0.0",
                     "192.0.1.1", "192.167.255.255", "192.169.0.0", "198.17.255.255", "198.20.0.0", "223.255.255.255", "2001:200::1", "2001:4860:4860::8888", "2606:4700::1111", "2a00::1",
                     "3ffe::1", "64:ff9b::93.184.216.34"] {
            check(isPublic(text) == true, "\(text) is public")
        }

        // The networks of this Mac: a device at home often has an address of the public kind.
        let home = [AgentNetwork([93, 184, 216, 0], 24), AgentNetwork([0x2a, 0, 0x12, 0x34] + [UInt8](repeating: 0, count: 12), 64)]
        check(isPublic("93.184.216.34", home) == false && isPublic("93.184.217.34", home) == true, "an address in the same IPv4 network is refused, the next network is not")
        check(isPublic("2a00:1234::5", home) == false && isPublic("2a00:1234:0:1::5", home) == true, "an address in the same IPv6 network is refused, the next network is not")
        check(isPublic("64:ff9b::93.184.216.34", home) == false, "also when the IPv4 address is inside an IPv6 one")
        check(AgentNetwork([10, 0, 0, 0], mask: [255, 0]).holds(AgentAddress([10, 0, 0, 1])!) == false && AgentNetwork([1, 2, 3, 4], 32).holds(AgentAddress([1, 2, 3, 4])!), "a mask of another length holds nothing, a whole one only the address")
        let own = AgentNetwork.here()
        check(own?.contains { $0.holds(AgentAddress([127, 0, 0, 1])!) } == true, "this Mac's own networks are read")

        // How the system hands an address over: its own length may leave out the end of a mask.
        var short = [UInt8](repeating: 0xee, count: 32)
        short.replaceSubrange(0..<7, with: [7, UInt8(AF_INET), 0, 0, 255, 255, 240])
        let mask = short.withUnsafeMutableBytes { AgentAddress.bytes($0.baseAddress!.assumingMemoryBound(to: sockaddr.self), family: AF_INET) }
        check(mask == [255, 255, 240, 0], "what a short mask leaves out is zero")
        var local = [UInt8](repeating: 0, count: 32)
        local[0] = 16
        local[1] = UInt8(AF_UNIX)
        check(local.withUnsafeMutableBytes { AgentAddress($0.baseAddress!.assumingMemoryBound(to: sockaddr.self)) } == nil && AgentAddress(nil) == nil, "an address of another kind is not understood")

        // Text: only the plain way.
        for text in ["127.1", "2130706433", "0x7f000001", "0177.0.0.1", "127.0.0.01", "1.2.3", "1.2.3.4.5", "1.2.3.256", " 1.2.3.4", "1.2.3.4 ", "", "fe80::1%en0", "2606:4700::1111%1", "[::1]"] {
            check(address(text) == nil, "「\(text)」 is no address")
        }

        // Where a request wants to go.
        for text in ["localhost:80", "LOCALHOST:80", "a.localhost:80", "printer.local:80", "printer.local.:80", "db.internal:443", "nas.home.arpa:80", "home.arpa:80", "router:80", "a..b:80", ".a.b:80", "a.b..:80",
                     "127.1:80", "1.2.3:80", "0x7f.0.0.1:80", "1.2.3.0x4:80", "a.b.7:80", "a.b", "a.b:", "a.b:0", "a.b:080", "a.b:65536", "a.b:+80", "a.b:80:80", "a.b:80 ", "a b.c:80", "me@a.b:80", "a.b/c:80",
                     "a%2eb.c:80", "例.test:80", "::1:80", "[::1", "[::1]", "[::1]80", "[fe80::1%25en0]:80", "[a.b]:80", "\(String(repeating: "a", count: 64)).test:80", "\(String(repeating: "a.", count: 127))test:80", ""] {
            check(AgentTarget(text) == nil, "「\(text)」 leads nowhere")
        }
        let plain = AgentTarget("Shop_1.Example.TEST.:443")
        check(plain?.host == .name("shop_1.example.test") && plain?.port == 443 && plain?.written == "shop_1.example.test:443", "a name, without its capitals and its last dot")
        check(AgentTarget("local.example.test:1") != nil && AgentTarget("mylocal.test:1") != nil && AgentTarget("xn--fsqu00a.xn--0zwm56d:1") != nil, "a name that only looks like a near one")
        check(AgentTarget("93.184.216.34:80")?.host == .address(AgentAddress([93, 184, 216, 34])!) && AgentTarget("[2606:4700::1111]:8443")?.written == "[2606:4700::1111]:8443", "an address of either kind")
        check(AgentTarget("a.test") == nil && AgentTarget("a.test", usual: 80)?.written == "a.test" && AgentTarget("a.test:8080", usual: 80)?.written == "a.test:8080", "the usual port is left out")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
