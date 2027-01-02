import Foundation
import Security

/// What stands between the Agent's browser and the network.
protocol AgentWall: AnyObject {
    /// Does the browser really send everything through it? Asked once, before any other page is open.
    func holds(_ pipe: AgentPipe) -> Bool
    /// The answer to a question for a user name and a password (`Fetch.authRequired`). Waits for nothing.
    func answer(_ params: [String: Any]) -> [String: String]
    /// Is the browser connected to nothing but the wall? Asked when it opened, and before the App opens a tab or sends it to an address. No ends it.
    func isClean() -> Bool
    /// After the browser is gone. May be called twice.
    func close()
}

/// The only way out for the Agent's browser. It opens connections to the public network and to nothing else: not to this
/// Mac, not to what stands next to it. The address it checked is the address it connects to, so a name that gives
/// another address the second time changes nothing.
///
/// Every program of this Mac can reach its port, so it asks for a password that only this browser gets, over the private
/// pipe. Nothing here is ever written down: no name, no address, no password.
final class AgentProxy: AgentWall {
    /// How it reaches the network. The app always uses `system`; no argument and no variable changes that.
    struct Network {
        /// Every address of a name, or nil when one of them could not be understood.
        var resolve: (String) -> [AgentAddress]? = AgentProxy.resolve
        var here: () -> [AgentNetwork]? = AgentNetwork.here
        /// A connection to this address and no other, or nil.
        var dial: (AgentAddress, UInt16) -> Int32? = AgentProxy.dial
        var accept: (Int32) -> Int32 = { Darwin.accept($0, nil, nil) }
    }

    /// Chrome opens 32 to a proxy, and as many again for WebSocket. Each takes two open files, of 256 a program may have.
    static let mostConnections = 96
    static let longestHead = 128 << 10
    private static let user = "agent"
    private static let refused = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    private static let unknown = "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"agent\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    private static let connected = "HTTP/1.1 200 Connection established\r\n\r\n"

    let port: UInt16
    /// Seconds for each of the two pages in `holds`. Only a test has less.
    var patience: Double = 10
    private let network: Network
    private let password: String
    private let credentials: [UInt8]
    private let listener: Int32
    /// Closing the second one wakes the thread that listens.
    private let stopped: Int32, stop: Int32

    private let lock = NSLock()
    private var isClosed = false, isBroken = false
    private var onBroken: () -> Void = {}
    private var connections = 0
    /// Open now, so that `close` can end them. A file leaves this list before it is closed.
    private var files: Set<Int32> = []
    private var answered: Set<String> = []
    private var expected: AgentTarget.Host?
    private var watched: AgentConnections?
    private var timer: DispatchSourceTimer?

    init?(network: Network = Network()) {
        guard let password = Self.random(32) else { return nil }
        // No `SO_REUSEADDR` and no `SO_REUSEPORT`: nobody can listen here next to it.
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        guard listener >= 0 else { return nil }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = UInt32(0x7f00_0001).bigEndian
        var length = socklen_t(MemoryLayout<sockaddr_in>.size), ends: [Int32] = [-1, -1]
        let listens = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(listener, $0, length) == 0 && Darwin.listen(listener, 128) == 0 && getsockname(listener, $0, &length) == 0
            }
        }
        guard listens, pipe(&ends) == 0 else { Darwin.close(listener); return nil }
        for file in [listener] + ends { _ = fcntl(file, F_SETFD, FD_CLOEXEC) }
        _ = fcntl(listener, F_SETFL, O_NONBLOCK)
        self.network = network
        self.password = password
        self.listener = listener
        port = UInt16(bigEndian: address.sin_port)
        credentials = Array(("Basic " + Data("\(Self.user):\(password)".utf8).base64EncodedString()).utf8)
        stopped = ends[0]
        stop = ends[1]
        Thread { [self] in accepting() }.start()
    }

    private static func random(_ count: Int) -> String? {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else { return nil }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Once, when it cannot listen any more: the browser has no way out then and must end. At once when that is already so.
    func whenBroken(_ what: @escaping () -> Void) {
        if lock.withLock({ if !isBroken { onBroken = what }; return isBroken }) { what() }
    }

    /// From now on also what the browser's processes are connected to: at once, every 0.2 seconds, and when asked.
    func watch(_ connections: AgentConnections) {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "agent.browser.connections"))
        timer.schedule(deadline: .now(), repeating: .milliseconds(200))
        timer.setEventHandler { [weak self] in _ = self?.isClean() }
        guard lock.withLock({ () -> Bool in
            guard !isClosed, watched == nil else { return false }
            (watched, self.timer) = (connections, timer)
            return true
        }) else { return }
        timer.resume()
    }

    /// Not clean, or not watched, or no way out any more: no. Not clean ends the browser as a way out that broke does.
    func isClean() -> Bool {
        guard let watched = lock.withLock({ isBroken || isClosed ? nil : watched }) else { return false }
        if watched.isClean() { return true }
        let tell = lock.withLock { () -> () -> Void in
            defer { onBroken = {} }
            isBroken = true
            return onBroken
        }
        tell()
        return false
    }

    func close() {
        let isFirst = lock.withLock { () -> Bool in
            guard !isClosed else { return false }
            isClosed = true
            onBroken = {}
            timer?.cancel()
            timer = nil
            files.forEach { shutdown($0, SHUT_RDWR) }
            return true
        }
        if isFirst { Darwin.close(stop) }
    }

    // MARK: The browser's side

    /// Two addresses that nobody else has: one that Chrome would only send elsewhere, and one that it would open by itself
    /// without `<-loopback>`. Both must arrive here, with the password. After it, Chrome also knows the password for
    /// what never asks (`Fetch.authRequired` comes for pages, not for everything).
    func holds(_ pipe: AgentPipe) -> Bool {
        guard let mark = Self.random(16), let own = AgentAddress([127, 0, 0, 1]),
              let target = pipe.call("Target.createTarget", ["url": "about:blank", "newWindow": true, "background": true], seconds: 30)?["targetId"] as? String else { return false }
        var arrived = false
        if let session = pipe.call("Target.attachToTarget", ["targetId": target, "flatten": true])?["sessionId"] as? String {
            arrived = [("http://\(mark).invalid/", AgentTarget.Host.name("\(mark).invalid")), ("http://127.0.0.1:\(port)/\(mark)", .address(own))].allSatisfy { url, host in
                lock.withLock { expected = host }
                pipe.post("Page.navigate", ["url": url], session: session)
                return Self.soon(patience) { lock.withLock { expected == nil } }
            }
            lock.withLock { expected = nil }
        }
        // Gone before the first real page: it is nobody's tab.
        guard pipe.call("Target.closeTarget", ["targetId": target]) != nil else { return false }
        return Self.soon(patience) {
            (pipe.call("Target.getTargets")?["targetInfos"] as? [[String: Any]])?.contains { $0["targetId"] as? String == target } == false
        } && arrived
    }

    private static func soon(_ seconds: Double, _ what: () -> Bool) -> Bool {
        let end = ProcessInfo.processInfo.systemUptime + seconds
        while !what() {
            guard ProcessInfo.processInfo.systemUptime < end else { return false }
            usleep(20_000)
        }
        return true
    }

    /// The password goes to this proxy and once for each request: a site that asks for one, also with the words of a proxy, gets none.
    func answer(_ params: [String: Any]) -> [String: String] {
        guard let challenge = params["authChallenge"] as? [String: Any], challenge["source"] as? String == "Proxy",
              challenge["origin"] as? String == "http://127.0.0.1:\(port)", (challenge["scheme"] as? String)?.lowercased() == "basic",
              let request = params["requestId"] as? String,
              lock.withLock({ if answered.count > 10_000 { answered = [] }; return answered.insert(request).inserted }) else { return ["response": "CancelAuth"] }
        return ["response": "ProvideCredentials", "username": Self.user, "password": password]
    }

    // MARK: Connections

    private func accepting() {
        // Its port stays taken until the browser is gone: nobody else may get what the browser still sends there.
        defer { Darwin.close(listener); Darwin.close(stopped) }
        while true {
            var ready = [pollfd(fd: listener, events: Int16(POLLIN), revents: 0), pollfd(fd: stopped, events: Int16(POLLIN), revents: 0)]
            let count = poll(&ready, 2, -1)
            if count < 0, errno == EINTR { continue }
            if count > 0, ready[1].revents != 0 { return }
            guard count > 0, ready[0].revents == Int16(POLLIN) else { break }
            let client = network.accept(listener)
            guard client >= 0 else {
                let reason = errno
                if [EINTR, EAGAIN, ECONNABORTED].contains(reason) { continue }
                if [EMFILE, ENFILE].contains(reason) { usleep(50_000); continue }
                break
            }
            Self.prepare(client)
            guard lock.withLock({ if connections < Self.mostConnections { connections += 1; return true } else { return false } }) else { Darwin.close(client); continue }
            Thread { [self] in
                if keep(client) { serve(client); release(client) } else { Darwin.close(client) }
                lock.withLock { connections -= 1 }
            }.start()
        }
        let tell = lock.withLock { () -> () -> Void in isBroken = true; return onBroken }
        tell()
        var byte: UInt8 = 0
        while Darwin.read(stopped, &byte, 1) < 0, errno == EINTR {}
    }

    private func keep(_ file: Int32) -> Bool { lock.withLock { if !isClosed { files.insert(file) }; return !isClosed } }
    private func release(_ file: Int32) {
        lock.withLock { _ = files.remove(file) }
        Darwin.close(file)
    }

    private static func prepare(_ file: Int32) {
        var on: Int32 = 1
        _ = fcntl(file, F_SETFD, FD_CLOEXEC)
        _ = fcntl(file, F_SETFL, O_NONBLOCK)
        _ = fcntl(file, F_SETNOSIGPIPE, 1)
        setsockopt(file, IPPROTO_TCP, TCP_NODELAY, &on, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(file, SOL_SOCKET, SO_KEEPALIVE, &on, socklen_t(MemoryLayout<Int32>.size))
    }

    private func serve(_ client: Int32) {
        guard let (head, rest) = Self.head(client) else { return }
        guard let request = AgentProxyRequest(head), rest.count <= request.length else { return Self.finish(client, Self.refused) }
        // Before anything is looked up: a program without the password learns nothing about the network here.
        guard isOurs(request.credentials) else { return Self.finish(client, Self.unknown) }
        lock.withLock { if expected == request.target.host { expected = nil } }
        // The same words for every reason: a page cannot learn from them what is near this Mac.
        guard let server = reach(request.target) else { return Self.finish(client, Self.refused) }
        Self.prepare(server)
        guard keep(server) else { Darwin.close(server); return }
        defer { release(server) }
        if request.connects {
            Self.pump(AgentFlow(from: client, to: server, bytes: []), AgentFlow(from: server, to: client, bytes: Array(Self.connected.utf8)), once: false)
        } else {
            Self.pump(AgentFlow(from: client, to: server, bytes: request.head + rest, left: request.length - rest.count), AgentFlow(from: server, to: client, bytes: []), once: true)
        }
    }

    /// Takes as long for a wrong one as for the right one.
    private func isOurs(_ given: String?) -> Bool {
        let given = Array((given ?? "").utf8)
        return given.count == credentials.count && zip(given, credentials).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }

    private func reach(_ target: AgentTarget) -> Int32? {
        let found: [AgentAddress]?
        switch target.host {
        case let .address(address): found = [address]
        case let .name(name): found = network.resolve(name)
        }
        // One address that is not public is enough to refuse the name.
        guard let found, !found.isEmpty, let here = network.here(), found.allSatisfy({ $0.isPublic(outside: here) }) else { return nil }
        for address in (found.filter { $0.family == AF_INET } + found.filter { $0.family == AF_INET6 }).prefix(3) {
            if let server = network.dial(address, target.port) { return server }
        }
        return nil
    }

    // MARK: The network as it is

    static func resolve(_ name: String) -> [AgentAddress]? {
        var found: [AgentAddress] = []
        for family in [AF_INET, AF_INET6] {
            var hints = addrinfo(), first: UnsafeMutablePointer<addrinfo>?
            hints.ai_family = family
            hints.ai_socktype = SOCK_STREAM
            // With its last dot: no other ending is tried. Many names have addresses of one kind only.
            guard getaddrinfo(name + ".", nil, &hints, &first) == 0 else { continue }
            defer { freeaddrinfo(first) }
            var next = first
            while let entry = next?.pointee {
                guard let address = AgentAddress(entry.ai_addr) else { return nil }
                found.append(address)
                next = entry.ai_next
            }
        }
        return found
    }

    static func dial(_ address: AgentAddress, _ port: UInt16) -> Int32? {
        let file = socket(address.family, SOCK_STREAM, 0)
        guard file >= 0 else { return nil }
        prepare(file)
        guard connect(file, address, port), peer(file) == address else { Darwin.close(file); return nil }
        return file
    }

    private static func connect(_ file: Int32, _ address: AgentAddress, _ port: UInt16) -> Bool {
        // `sockaddr_in` and `sockaddr_in6`: length, family, port, then the address in its place.
        let isShort = address.family == AF_INET
        var place: [UInt8] = [0, UInt8(address.family), UInt8(port >> 8), UInt8(port & 0xff)]
        place += [UInt8](repeating: 0, count: isShort ? 0 : 4)
        place += address.bytes
        place += [UInt8](repeating: 0, count: isShort ? 8 : 4)
        place[0] = UInt8(place.count)
        let reason = place.withUnsafeBytes { Darwin.connect(file, $0.baseAddress!.assumingMemoryBound(to: sockaddr.self), socklen_t($0.count)) == 0 ? 0 : errno }
        if reason == 0 { return true }
        guard reason == EINPROGRESS, isReady(file, POLLOUT, until: ProcessInfo.processInfo.systemUptime + 10) else { return false }
        var error: Int32 = 0, length = socklen_t(MemoryLayout<Int32>.size)
        return getsockopt(file, SOL_SOCKET, SO_ERROR, &error, &length) == 0 && error == 0
    }

    /// Whom the system really connected to.
    private static func peer(_ file: Int32) -> AgentAddress? {
        var place = sockaddr_storage(), length = socklen_t(MemoryLayout<sockaddr_storage>.size)
        return withUnsafeMutablePointer(to: &place) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getpeername(file, $0, &length) == 0 ? AgentAddress($0) : nil }
        }
    }

    // MARK: Bytes

    private static func isReady(_ file: Int32, _ events: Int32, until end: Double) -> Bool {
        while true {
            let left = end - ProcessInfo.processInfo.systemUptime
            guard left > 0 else { return false }
            var ready = pollfd(fd: file, events: Int16(events), revents: 0)
            let count = poll(&ready, 1, Int32(left * 1000) + 1)
            if count > 0 { return true }
            if count < 0, errno != EINTR { return false }
        }
    }

    /// The lines of a request up to its empty line, and what already came after it. Chrome also opens connections before it
    /// needs them; one that has begun to speak gets less time.
    private static func head(_ client: Int32) -> ([UInt8], [UInt8])? {
        var got: [UInt8] = [], buffer = [UInt8](repeating: 0, count: 16 << 10)
        var end = ProcessInfo.processInfo.systemUptime + 60
        while isReady(client, POLLIN, until: end) {
            let count = recv(client, &buffer, buffer.count, 0)
            if count < 0, errno == EAGAIN || errno == EINTR { continue }
            guard count > 0 else { return nil }
            if got.isEmpty { end = ProcessInfo.processInfo.systemUptime + 10 }
            let from = max(0, got.count - 3)
            got += buffer[..<count]
            if got.count > 3, let stop = (from...(got.count - 4)).first(where: { got[$0] == 13 && got[$0 + 1] == 10 && got[$0 + 2] == 13 && got[$0 + 3] == 10 }) {
                return stop <= longestHead ? (Array(got[..<(stop + 2)]), Array(got[(stop + 4)...])) : nil
            }
            guard got.count <= longestHead else { return nil }
        }
        return nil
    }

    /// A last answer. What the browser still sends is read for a moment: closing on it would take the answer away again.
    private static func finish(_ client: Int32, _ answer: String) {
        let bytes = Array(answer.utf8)
        guard Darwin.send(client, bytes, bytes.count, 0) == bytes.count else { return }
        shutdown(client, SHUT_WR)
        var buffer = [UInt8](repeating: 0, count: 16 << 10)
        let end = ProcessInfo.processInfo.systemUptime + 2
        while isReady(client, POLLIN, until: end) {
            let count = recv(client, &buffer, buffer.count, 0)
            guard count > 0 || count < 0 && (errno == EAGAIN || errno == EINTR) else { return }
        }
    }

    /// Both ways, without looking at anything. `once`: one request and its answer, never a second one, because the next
    /// request on the same connection may be for another host and would have to be checked.
    private static func pump(_ up: AgentFlow, _ down: AgentFlow, once: Bool) {
        var up = up, down = down
        var buffer = [UInt8](repeating: 0, count: 64 << 10)
        while true {
            up.endWhenEmpty()
            down.endWhenEmpty()
            if up.isDone && down.isDone || once && (up.isDone || down.isDone) { return }
            var ready = [up.takes, up.gives, down.takes, down.gives]
            // One side has ended: the other gets a minute of silence. While both are open there is no limit, as for a WebSocket.
            let count = poll(&ready, 4, up.isDone || down.isDone ? 60_000 : -1)
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { return }
            if ready[0].revents != 0, !up.take(&buffer) { return }
            if ready[1].revents != 0, !up.give() { return }
            if ready[2].revents != 0, !down.take(&buffer) { return }
            if ready[3].revents != 0, !down.give() { return }
        }
    }
}

/// One direction of a connection.
private struct AgentFlow {
    let from: Int32
    let to: Int32
    /// Taken and not given yet.
    var bytes: [UInt8]
    /// How many more may be taken; nil: no end.
    var left: Int?
    var given = 0
    var isOpen = true, isDone = false

    var takes: pollfd { pollfd(fd: isOpen && bytes.isEmpty ? from : -1, events: Int16(POLLIN), revents: 0) }
    var gives: pollfd { pollfd(fd: bytes.isEmpty ? -1 : to, events: Int16(POLLOUT), revents: 0) }

    /// False when the connection must end.
    mutating func take(_ buffer: inout [UInt8]) -> Bool {
        let count = recv(from, &buffer, buffer.count, 0)
        if count < 0 { return errno == EAGAIN || errno == EINTR }
        if count == 0 { isOpen = false; return true }
        if let left {
            guard count <= left else { return false }
            self.left = left - count
        }
        bytes = Array(buffer[..<count])
        given = 0
        return true
    }

    mutating func give() -> Bool {
        let count = bytes.withUnsafeBytes { Darwin.send(to, $0.baseAddress! + given, $0.count - given, 0) }
        if count < 0 { return errno == EAGAIN || errno == EINTR }
        given += count
        if given == bytes.count { bytes = []; given = 0 }
        return true
    }

    mutating func endWhenEmpty() {
        guard !isOpen, bytes.isEmpty, !isDone else { return }
        shutdown(to, SHUT_WR)
        isDone = true
    }
}

/// The first lines of what the browser asks for. Only the two forms that a browser sends to a proxy, written the plain way.
struct AgentProxyRequest {
    let target: AgentTarget
    /// `CONNECT`: what follows is the browser's and the server's own, and is not read.
    let connects: Bool
    /// What the server gets: never the password, never anything that was meant for a proxy, and the host that was checked.
    let head: [UInt8]
    let length: Int
    let credentials: String?

    /// Each line with its end, without the empty one.
    init?(_ lines: [UInt8]) {
        var texts: [String] = []
        for line in lines.split(separator: 10, omittingEmptySubsequences: false).dropLast() {
            guard line.last == 13, line.dropLast().allSatisfy({ $0 == 9 || $0 >= 32 && $0 != 127 }),
                  let text = String(bytes: line.dropLast(), encoding: .isoLatin1) else { return nil }
            texts.append(text)
        }
        guard let first = texts.first, !first.contains("\t") else { return nil }
        let words = first.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
        guard words.count == 3, Self.isToken(words[0]), words[2] == "HTTP/1.1" else { return nil }

        var kept: [String] = [], credentials: String?, length: Int?
        for line in texts.dropFirst() {
            guard let colon = line.firstIndex(of: ":"), Self.isToken(String(line[..<colon])) else { return nil }
            let name = line[..<colon].lowercased(), value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            switch name {
            case "proxy-authorization":
                guard credentials == nil else { return nil }
                credentials = value
            case "content-length":
                guard length == nil, let number = Int(value), number >= 0, String(number) == value else { return nil }
                length = number
                kept.append(line)
            case "transfer-encoding": return nil // Where the body ends would have to be read out of it.
            case "host", "connection", "keep-alive", "te", "trailer", "upgrade": break
            default: if !name.hasPrefix("proxy-") { kept.append(line) }
            }
        }
        self.credentials = credentials
        self.length = length ?? 0

        if words[0] == "CONNECT" {
            guard self.length == 0, let target = AgentTarget(words[1]) else { return nil }
            self.target = target
            connects = true
            head = []
        } else {
            guard words[1].hasPrefix("http://"), !words[1].contains("#") else { return nil }
            let rest = words[1].dropFirst("http://".count), end = rest.firstIndex { $0 == "/" || $0 == "?" } ?? rest.endIndex
            guard let target = AgentTarget(String(rest[..<end]), usual: 80) else { return nil }
            self.target = target
            connects = false
            let path = (rest[end...].hasPrefix("/") ? "" : "/") + rest[end...]
            let written = (["\(words[0]) \(path) HTTP/1.1", "Host: \(target.written)"] + kept + ["Connection: close"]).joined(separator: "\r\n") + "\r\n\r\n"
            guard let data = written.data(using: .isoLatin1) else { return nil }
            head = Array(data)
        }
    }

    private static let token = Set("!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz".utf8)
    private static func isToken(_ text: String) -> Bool { !text.isEmpty && text.utf8.allSatisfy { token.contains($0) } }
}
