import Foundation

// Real connections, all of them inside this machine: what the proxy would open on the public network goes to `Site`.

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}
private func soon(_ what: () -> Bool) -> Bool {
    for _ in 0..<1000 { if what() { return true }; usleep(5000) }
    return what()
}

private let own = AgentAddress([127, 0, 0, 1])!, open = AgentAddress([93, 184, 216, 34])!
private let router = AgentAddress([192, 168, 1, 1])!, neighbour = AgentAddress([93, 184, 217, 5])!, wide = AgentAddress(ipv6: "2606:4700::1111")!

/// Listens at 127.0.0.1 and hands each connection over, on a thread of its own.
private func listening(_ serve: @escaping (Int32) -> Void) -> UInt16 {
    let listener = socket(AF_INET, SOCK_STREAM, 0)
    var address = sockaddr_in(), size = socklen_t(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    let bound = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, size) == 0 && listen(listener, 64) == 0 && getsockname(listener, $0, &size) == 0 } }
    guard bound else { print("✖ the test cannot listen"); exit(1) }
    Thread.detachNewThread {
        while case let client = accept(listener, nil, nil), client >= 0 {
            _ = fcntl(client, F_SETNOSIGPIPE, 1)
            Thread.detachNewThread { serve(client); close(client) }
        }
    }
    return UInt16(bigEndian: address.sin_port)
}

/// Can somebody else listen at this port now?
private func isTaken(_ port: UInt16) -> Bool {
    let file = socket(AF_INET, SOCK_STREAM, 0)
    defer { close(file) }
    var on: Int32 = 1
    setsockopt(file, SOL_SOCKET, SO_REUSEADDR, &on, 4)
    setsockopt(file, SOL_SOCKET, SO_REUSEPORT, &on, 4)
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = port.bigEndian
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    return withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(file, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } } != 0
}

/// One end of a connection. Waits at most ten seconds for anything.
private final class Line {
    private let file: Int32
    private(set) var text = "", ended = false
    init(_ file: Int32) {
        self.file = file
        _ = fcntl(file, F_SETFL, 0)
        _ = fcntl(file, F_SETNOSIGPIPE, 1)
        var wait = timeval(tv_sec: 10, tv_usec: 0)
        setsockopt(file, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
    }
    convenience init(to port: UInt16) { self.init(AgentProxy.dial(own, port) ?? -1) }
    func send(_ text: String) { _ = text.withCString { Darwin.send(file, $0, strlen($0), 0) } }
    /// Everything up to `mark`, or up to the end.
    @discardableResult func read(until mark: String? = nil) -> String {
        var bytes = [UInt8](repeating: 0, count: 65536)
        while !(mark.map { text.contains($0) } ?? false) {
            let count = recv(file, &bytes, bytes.count, 0)
            if count <= 0 { ended = count == 0; break }
            text += String(decoding: bytes[..<count], as: UTF8.self)
        }
        return text
    }
    func finish() { shutdown(file, SHUT_WR) }
    func close() { Darwin.close(file) }
}

/// A web server that keeps what it was sent.
private final class Site {
    private(set) var port: UInt16 = 0
    private let guardian = NSLock()
    private var got: [String] = []
    var seen: [String] { guardian.withLock { got } }
    func forget() { guardian.withLock { got = [] } }
    init() {
        port = listening { [self] file in
            let line = Line(file)
            let head = line.read(until: "\r\n\r\n")
            guard head.contains("\r\n\r\n") else { return }
            if head.contains(" /hold") {
                guardian.withLock { got.append(head) }
                let all = line.read() // Until the other side ends.
                return guardian.withLock { got.append("after: " + all.dropFirst(head.count)) }
            }
            if head.contains("Content-Length: 5") { line.read(until: "\r\n\r\nhello") }
            guardian.withLock { got.append(line.text) }
            line.send(head.contains(" /asks ") ? "HTTP/1.1 407 No\r\nProxy-Authenticate: Basic realm=\"x\"\r\nContent-Length: 0\r\n\r\n" : "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfine")
        }
    }
}

/// A network of the test's own.
private final class Net {
    let site = Site()
    private let guardian = NSLock()
    private var names: [String] = [], places: [String] = []
    var looked: [String] { guardian.withLock { names } }
    var dialled: [String] { guardian.withLock { places } }
    func forget() { guardian.withLock { names = []; places = [] }; site.forget() }
    var knowsItself = true
    var accept: (Int32) -> Int32 = { Darwin.accept($0, nil, nil) }

    func network() -> AgentProxy.Network {
        AgentProxy.Network(resolve: { [self] name in
            let times = guardian.withLock { () -> Int in names.append(name); return names.filter { $0 == name }.count }
            switch name {
            case "site.test", "gone.test": return [open]
            case "two.test": return [wide, open]
            case "mixed.test": return [open, router]
            case "wide.test": return [open, AgentAddress(ipv6: "fd00::1")!]
            case "near.test": return [router]
            case "home.test": return [neighbour]
            case "odd.test": return nil
            case "turns.test": return times == 1 ? [open] : [router]
            default: return []
            }
        }, here: { [self] in knowsItself ? [AgentNetwork(own.bytes, 8), AgentNetwork([93, 184, 217, 1], 24)] : nil },
        dial: { [self] address, port in
            guardian.withLock { places.append("\(address.text) \(port)") }
            return address == wide || port == 81 ? nil : AgentProxy.dial(own, site.port)
        }, accept: { [self] in accept($0) })
    }
}

private func challenge(_ port: UInt16, request: String, source: String = "Proxy", origin: String? = nil, scheme: String = "basic") -> [String: Any] {
    ["requestId": request, "request": ["url": "http://site.test/"], "authChallenge": ["source": source, "origin": origin ?? "http://127.0.0.1:\(port)", "scheme": scheme, "realm": "agent"]]
}
private func credentials(_ proxy: AgentProxy) -> String {
    let answer = proxy.answer(challenge(proxy.port, request: UUID().uuidString))
    return "Basic " + Data("\(answer["username"] ?? ""):\(answer["password"] ?? "")".utf8).base64EncodedString()
}

private let refused = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"

@main
private struct AgentProxyTests {
    static func main() {
        let net = Net()
        guard let proxy = AgentProxy(network: net.network()), let other = AgentProxy(network: net.network()) else { print("✖ the proxy starts"); exit(1) }
        let key = credentials(proxy), pass = "Proxy-Authorization: \(key)\r\n", secret = proxy.answer(challenge(proxy.port, request: "secret"))["password"] ?? ""
        func ask(_ text: String) -> String { let line = Line(to: proxy.port); defer { line.close() }; line.send(text); return line.read() }
        func get(_ url: String, _ more: String = "") -> String { ask("GET \(url) HTTP/1.1\r\nHost: x\r\n\(pass)\(more)\r\n") }

        password(proxy, other, net, key, secret, ask)
        requests(proxy, net, pass, secret, ask, get)
        refusals(net, pass, ask, get)
        lines(net, pass, ask)
        checks(net)
        ends(net)
        watches(net)
        proxy.close()
        proxy.close()
        other.close()
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }

    static func password(_ proxy: AgentProxy, _ other: AgentProxy, _ net: Net, _ key: String, _ secret: String, _ ask: (String) -> String) {
        check(secret.count == 64 && credentials(other) != key && other.port != proxy.port, "each browser has a password of its own")
        check(isTaken(proxy.port), "nobody else can listen at its port")
        let none = ["response": "CancelAuth"]
        check(proxy.answer(challenge(proxy.port, request: "R1"))["response"] == "ProvideCredentials", "the proxy's own question gets the password")
        check(proxy.answer(challenge(proxy.port, request: "R1")) == none, "the same request does not get it twice")
        check(proxy.answer(challenge(proxy.port, request: "R2", source: "Server")) == none, "a site that asks gets none")
        check(proxy.answer(challenge(proxy.port, request: "R3", origin: "https://site.test")) == none && proxy.answer(challenge(proxy.port, request: "R4", origin: "http://127.0.0.1:\(other.port)")) == none
              && proxy.answer(challenge(proxy.port, request: "R5", origin: "http://127.0.0.1:\(proxy.port).site.test")) == none, "another proxy gets none")
        check(proxy.answer(challenge(proxy.port, request: "R6", scheme: "digest")) == none && proxy.answer([:]) == none && proxy.answer(["requestId": "R7", "authChallenge": ["realm": "x"]]) == none, "a question that is not whole gets none")

        for wrong in ["", "Proxy-Authorization: \r\n", "Proxy-Authorization: Basic AAAA\r\n", "Proxy-Authorization: \(credentials(other))\r\n", "Proxy-Authorization: \(key.dropLast())\r\n", "Authorization: \(key)\r\n"] {
            for start in ["GET http://site.test/ HTTP/1.1\r\n", "CONNECT site.test:443 HTTP/1.1\r\n", "GET http://127.0.0.1:1/ HTTP/1.1\r\n"] {
                let answer = ask(start + "Host: x\r\n" + wrong + "\r\n")
                check(answer.hasPrefix("HTTP/1.1 407 ") && answer.contains("\r\nProxy-Authenticate: Basic ") && !answer.contains(secret), "without the password: \(start.prefix(24)) \(wrong.prefix(28))".trimmingCharacters(in: .whitespacesAndNewlines))
            }
        }
        check(net.looked.isEmpty && net.dialled.isEmpty, "and before that no name is looked up")
    }

    static func requests(_ proxy: AgentProxy, _ net: Net, _ pass: String, _ secret: String, _ ask: (String) -> String, _ get: (String, String) -> String) {
        net.forget()
        check(get("http://Site.test/a?b=1", "Accept: */*\r\nProxy-Connection: keep-alive\r\nPROXY-X: 1\r\nConnection: keep-alive, Accept\r\nKeep-Alive: 5\r\nUpgrade: x\r\nCookie: c=é\r\n").hasSuffix("\r\n\r\nfine"), "a page over http arrives")
        let sent = net.site.seen.first ?? ""
        check(sent == "GET /a?b=1 HTTP/1.1\r\nHost: site.test\r\nAccept: */*\r\nCookie: c=é\r\nConnection: close\r\n\r\n", "the site gets the request with the host that was checked, and nothing that was for a proxy: \(sent)")
        check(!sent.contains(secret) && !sent.lowercased().contains("proxy"), "the site never sees the password")
        check(net.looked == ["site.test"] && net.dialled == ["93.184.216.34 80"], "looked up once, and connected to that address")
        net.forget()
        _ = get("http://site.test:8080?q", "")
        check(net.site.seen.first?.hasPrefix("GET /?q HTTP/1.1\r\nHost: site.test:8080\r\n") == true && net.dialled == ["93.184.216.34 8080"], "another port, and an address without a path")
        net.forget()
        check(ask("POST http://site.test/form HTTP/1.1\r\n\(pass)Content-Length: 5\r\n\r\nhello").hasSuffix("fine") && net.site.seen.first?.hasSuffix("\r\n\r\nhello") == true, "a form's content goes along")
        // A site may use the words of a proxy; the browser asks, and the answer above is no.
        check(get("http://site.test/asks", "").hasPrefix("HTTP/1.1 407 ") && net.site.seen.allSatisfy { !$0.contains(secret) }, "a site that asks like a proxy got no password")

        // What is encrypted goes through as it is.
        net.forget()
        let tunnel = Line(to: proxy.port)
        tunnel.send("CONNECT two.test:443 HTTP/1.1\r\nHost: two.test:443\r\n\(pass)\r\n")
        check(tunnel.read(until: "\r\n\r\n") == "HTTP/1.1 200 Connection established\r\n\r\n", "a way through is opened")
        tunnel.send("GET http://127.0.0.1/inside HTTP/1.1\r\nProxy-Authorization: mine\r\n\r\n")
        tunnel.finish()
        check(tunnel.read().hasSuffix("fine") && tunnel.ended && net.site.seen == ["GET http://127.0.0.1/inside HTTP/1.1\r\nProxy-Authorization: mine\r\n\r\n"], "and nothing in it is changed")
        check(net.dialled == ["93.184.216.34 443"], "IPv4 first")
        tunnel.close()

        // Much at once, both ways.
        let big = String(repeating: "0123456789abcdef", count: 1 << 14)
        let echo = listening { file in
            let line = Line(file)
            line.read(until: "END")
            line.send(line.text)
        }
        let wideNet = AgentProxy.Network(resolve: { _ in [open] }, here: { [] }, dial: { _, _ in AgentProxy.dial(own, echo) })
        if let many = AgentProxy(network: wideNet) {
            let line = Line(to: many.port)
            line.send("CONNECT a.test:443 HTTP/1.1\r\nProxy-Authorization: \(credentials(many))\r\n\r\n")
            line.read(until: "\r\n\r\n")
            line.send(big + "END")
            check(line.read(until: "END").hasSuffix("\r\n\r\n" + big + "END"), "much at once goes there and back whole")
            line.close()
            many.close()
        } else { check(false, "another proxy starts") }

        // One connection carries one request over http: the next one may be for another host.
        net.forget()
        check(ask("GET http://site.test/hold HTTP/1.1\r\n\(pass)\r\nGET http://near.test/ HTTP/1.1\r\n\r\n") == refused && net.dialled.isEmpty, "two requests at once are refused")
        let line = Line(to: proxy.port)
        line.send("GET http://site.test/hold HTTP/1.1\r\n\(pass)\r\n")
        check(soon { net.site.seen.count == 1 }, "a site that takes its time")
        line.send("GET http://near.test/ HTTP/1.1\r\n\(pass)\r\n")
        line.read()
        check(line.ended && soon { net.site.seen.count == 2 } && net.site.seen.last == "after: ", "a second request on its connection ends it, and the site gets none of it")
        line.close()
    }

    static func refusals(_ net: Net, _ pass: String, _ ask: (String) -> String, _ get: (String, String) -> String) {
        net.forget()
        for host in ["127.0.0.1", "127.0.0.1:8080", "[::1]", "[::ffff:127.0.0.1]", "[0:0:0:0:0:0:0:1]", "0.0.0.0", "10.0.0.1", "192.168.1.1", "169.254.169.254", "[fe80::1]", "93.184.217.9", "localhost", "printer.local", "router", "near.test", "home.test",
                     "mixed.test", "wide.test", "odd.test", "nowhere.test"] {
            let port = host.hasSuffix(":8080") ? "" : ":443"
            check(get("http://\(host)/", "") == refused && ask("CONNECT \(host)\(port) HTTP/1.1\r\n\(pass)\r\n") == refused, "\(host) is refused")
        }
        check(net.dialled.isEmpty, "and none of them was connected to, also not for a name with one public address")
        check(get("http://gone.test:81/", "") == refused, "a site that does not answer gets the same words")
        net.forget()
        check(get("http://turns.test/", "").hasSuffix("fine") && net.looked == ["turns.test"] && net.dialled == ["93.184.216.34 80"], "a name is looked up once: the address that was checked is the one that is used")
        check(get("http://turns.test/", "") == refused && net.dialled.count == 1, "and again for the next connection")
        net.knowsItself = false
        check(get("http://site.test/", "") == refused, "when this Mac's own networks cannot be read, nothing is opened")
        net.knowsItself = true
    }

    /// What no browser sends.
    static func lines(_ net: Net, _ pass: String, _ ask: (String) -> String) {
        net.forget()
        for text in ["GET / HTTP/1.1\r\nHost: site.test\r\n\(pass)", "GET https://site.test/ HTTP/1.1\r\n\(pass)", "GET http://site.test/ HTTP/1.0\r\n\(pass)", "GET http://site.test/ HTTP/2\r\n\(pass)", "GET http://site.test/\r\n\(pass)",
                     "GET  http://site.test/ HTTP/1.1\r\n\(pass)", "GET http://me@site.test/ HTTP/1.1\r\n\(pass)", "GET http://site.test/#a HTTP/1.1\r\n\(pass)", "GET http://site.test\\@near.test/ HTTP/1.1\r\n\(pass)", "GET http:///a HTTP/1.1\r\n\(pass)",
                     "CONNECT site.test HTTP/1.1\r\n\(pass)", "CONNECT http://site.test:443 HTTP/1.1\r\n\(pass)", "CONNECT site.test:443/ HTTP/1.1\r\n\(pass)", "connect site.test:443 HTTP/1.1\r\n\(pass)", "CONNECT site.test:443 HTTP/1.1\r\n\(pass)Content-Length: 3\r\n",
                     "G(T http://site.test/ HTTP/1.1\r\n\(pass)", "GET http://site.test/ HTTP/1.1\r\n\(pass)\(pass)", "GET http://site.test/ HTTP/1.1\r\n\(pass)No colon\r\n", "GET http://site.test/ HTTP/1.1\r\n\(pass)A : b\r\n", "GET http://site.test/ HTTP/1.1\r\n\(pass)A: b\r\n c\r\n",
                     "GET http://site.test/ HTTP/1.1\r\n\(pass)A: b\nC: d\r\n", "GET http://site.test/ HTTP/1.1\r\n\(pass)A: b\rC: d\r\n", "GET http://site.test/ HTTP/1.1\r\n\(pass)A: \u{1}\r\n",
                     "POST http://site.test/ HTTP/1.1\r\n\(pass)Transfer-Encoding: chunked\r\n", "POST http://site.test/ HTTP/1.1\r\n\(pass)Content-Length: 1\r\ncontent-length: 1\r\n", "POST http://site.test/ HTTP/1.1\r\n\(pass)Content-Length: +1\r\n", "POST http://site.test/ HTTP/1.1\r\n\(pass)Content-Length: 1, 1\r\n",
                     "POST http://site.test/ HTTP/1.1\r\n\(pass)Content-Length: -1\r\n"] {
            check(ask(text + "\r\n") == refused, "refused: \(text.replacingOccurrences(of: pass, with: "").debugDescription)")
        }
        check(ask("GET http://site.test/ HTTP/1.1\r\n\(pass)A: \(String(repeating: "a", count: AgentProxy.longestHead))\r\n\r\n").isEmpty, "a request without an end is dropped")
        check(net.looked.isEmpty && net.dialled.isEmpty, "none of them led anywhere")
    }

    /// The check of the browser itself: a browser of the test's own that sends its pages through the proxy, or not.
    static func checks(_ net: Net) {
        enum Way { case all, notThisMac, withoutPassword, nothing, staysOpen, refuses }
        func run(_ way: Way) -> (holds: Bool, sent: [String]) {
            guard let proxy = AgentProxy(network: net.network()) else { return (false, []) }
            defer { proxy.close() }
            proxy.patience = way == .all ? 10 : 0.5
            let guardian = NSLock()
            var sent: [String] = [], pipe: AgentPipe!
            let lane = DispatchQueue(label: "fake.browser")
            pipe = AgentPipe { data in
                let message = try! JSONSerialization.jsonObject(with: data.dropLast()) as! [String: Any], method = message["method"] as! String, params = message["params"] as! [String: Any]
                guardian.withLock { sent.append(method) }
                lane.async {
                    var result: [String: Any] = [:]
                    switch method {
                    case "Target.createTarget": result = way == .refuses ? [:] : ["targetId": "W"]
                    case "Target.attachToTarget": result = ["sessionId": "S-W"]
                    case "Target.getTargets": result = ["targetInfos": way == .staysOpen ? [["targetId": "W"]] : [["targetId": "other"]]]
                    case "Page.navigate":
                        let url = params["url"] as! String
                        if way == .nothing || way == .notThisMac && url.contains("127.0.0.1") { break }
                        let line = Line(to: proxy.port)
                        line.send("GET \(url) HTTP/1.1\r\n\(way == .withoutPassword ? "" : "Proxy-Authorization: \(credentials(proxy))\r\n")\r\n")
                        line.read()
                        line.close()
                    default: break
                    }
                    _ = pipe.received(try! JSONSerialization.data(withJSONObject: ["id": message["id"]!, "result": result]) + [0])
                }
            }
            return (proxy.holds(pipe), guardian.withLock { sent })
        }
        net.forget()
        let whole = run(.all)
        check(whole.holds && whole.sent.contains("Target.closeTarget") && net.dialled.isEmpty, "a browser that sends everything through the proxy is taken")
        check(!run(.notThisMac).holds, "one that opens this Mac by itself is not")
        check(!run(.withoutPassword).holds, "one that does not give the password is not")
        check(!run(.nothing).holds, "one that sends nothing is not")
        check(!run(.staysOpen).holds, "one whose first page does not go away is not")
        check(!run(.refuses).holds, "one that opens no page is not")
    }

    static func ends(_ net: Net) {
        guard let proxy = AgentProxy(network: net.network()) else { return check(false, "a proxy starts") }
        let line = Line(to: proxy.port)
        line.send("CONNECT site.test:443 HTTP/1.1\r\nProxy-Authorization: \(credentials(proxy))\r\n\r\n")
        line.read(until: "\r\n\r\n")
        var told = 0
        proxy.whenBroken { told += 1 }
        proxy.close()
        line.read()
        check(line.ended && soon { !isTaken(proxy.port) }, "closed: what was open ends, and the port is free")
        check(told == 0, "closing is no failure")
        line.close()

        // The system takes the listening away.
        let failing = Net()
        failing.accept = { _ in errno = EBADF; return -1 }
        guard let broken = AgentProxy(network: failing.network()) else { return check(false, "a proxy starts") }
        let guardian = NSLock()
        var times = 0
        broken.whenBroken { guardian.withLock { times += 1 } }
        let caller = Line(to: broken.port)
        check(soon { guardian.withLock { times == 1 } }, "when it cannot listen any more, that is told")
        check(isTaken(broken.port), "its port stays taken: nobody can listen there in its place")
        broken.whenBroken { guardian.withLock { times += 1 } }
        check(guardian.withLock { times == 2 }, "and told at once to who asks later")
        broken.close()
        caller.close()
        check(soon { !isTaken(broken.port) }, "until the browser is gone")
        check(AgentProxy.dial(own, broken.port) == nil, "nothing answers there: no connection")
    }

    /// What the browser's processes are connected to: looked at at once and every 0.2 seconds, and when asked.
    static func watches(_ net: Net) {
        guard let unwatched = AgentProxy(network: net.network()) else { return check(false, "a proxy starts") }
        check(!unwatched.isClean(), "nothing watched: not clean")
        unwatched.close()

        guard let proxy = AgentProxy(network: net.network()) else { return check(false, "a proxy starts") }
        let guardian = NSLock()
        var sockets: [AgentConnections.Socket] = [.init(kind: .tcp, address: [127, 0, 0, 1], port: proxy.port)], looked = 0, told = 0
        var connections = AgentConnections(browser: 10, app: "/Apps/Chrome.app", port: proxy.port)
        connections.source = .init(children: { _ in [] }, group: { _, _ in [10] },
                                   sockets: { _ in guardian.withLock { looked += 1; return sockets } }, isGone: { _ in false })
        proxy.whenBroken { guardian.withLock { told += 1 } }
        proxy.watch(connections)
        check(soon { guardian.withLock { looked >= 1 } } && proxy.isClean(), "connected only to the way out: clean")
        let before = guardian.withLock { looked }
        check(soon { guardian.withLock { looked >= before + 2 } }, "and looked at again without being asked")
        guardian.withLock { sockets.append(.init(kind: .tcp, address: [93, 184, 216, 34], port: 443)) }
        check(soon { guardian.withLock { told == 1 } }, "connected to anything else: that is told without being asked")
        check(!proxy.isClean() && guardian.withLock { told == 1 }, "and it stays not clean, told once")
        proxy.close()

        guard let asked = AgentProxy(network: net.network()) else { return check(false, "a proxy starts") }
        var later = connections
        later.source.sockets = { _ in [.init(kind: .other)] }
        asked.watch(later)
        check(!asked.isClean(), "asked: not clean as soon as it is not")
        asked.close()
        check(!asked.isClean(), "closed: not clean")
    }
}
