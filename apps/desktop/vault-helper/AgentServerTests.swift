import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}
private func soon(_ what: () -> Bool) -> Bool {
    for _ in 0..<1000 { if what() { return true }; usleep(5000) }
    return what()
}
private func mode(_ path: String) -> mode_t { var info = stat(); return lstat(path, &info) == 0 ? info.st_mode & 0o777 : 0 }

private struct NoItems: VaultItemSource { func load(_ id: UUID) -> Data? { nil } }
private final class Wall: AgentWall {
    func holds(_ pipe: AgentPipe) -> Bool { true }
    func answer(_ params: [String: Any]) -> [String: String] { [:] }
    func isClean() -> Bool { true }
    func close() {}
}
/// Never answers; only says when it was closed.
private final class Quiet: AgentProcess {
    let pid: Int32 = 1
    let keepsNothing = true
    let wall: AgentWall = Wall()
    private var ended: () -> Void = {}
    private(set) var closed = false
    private var bytes: (Data) -> Bool = { _ in true }
    func write(_ data: Data) {
        let id = (try! JSONSerialization.jsonObject(with: data.dropLast()) as! [String: Any])["id"]!
        DispatchQueue.global().async { _ = self.bytes(Data("{\"id\":\(id),\"result\":{}}\0".utf8)) }
    }
    func read(_ bytes: @escaping (Data) -> Bool, ended: @escaping () -> Void) { self.bytes = bytes; self.ended = ended }
    func close() { if !closed { closed = true; DispatchQueue.global().async { self.ended() } } }
}

/// A Bridge's end of the socket.
private final class Peer {
    private let file: Int32
    private var lines: AgentLines
    let isConnected: Bool
    init(_ path: String) {
        let file = socket(AF_UNIX, SOCK_STREAM, 0)
        _ = fcntl(file, F_SETNOSIGPIPE, 1)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        isConnected = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(file, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } } == 0
        var wait = timeval(tv_sec: 8, tv_usec: 0)
        setsockopt(file, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        lines = AgentLines(file)
        self.file = file
    }
    deinit { close(file) }
    func send(_ text: String) { _ = AgentLines.write(Data(text.utf8), to: file) }
    func next() -> [String: Any]? { lines.next(longest: 1 << 20).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } }
    /// Did the other side close it, without a word?
    var isEnded: Bool { var byte: UInt8 = 0; errno = 0; let count = read(file, &byte, 1); return count == 0 || count < 0 && errno == ECONNRESET }
    func hangUp() { shutdown(file, SHUT_RDWR) }
}

@main
private struct AgentServerTests {
    static func main() throws {
        // Short: a socket's path has at most 103 characters.
        let folder = "/tmp/agent-server-\(getpid())"
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(atPath: folder) }
        let path = folder + "/s.sock", token = String(repeating: "0a", count: 32)
        var processes: [Quiet] = []
        let browser = AgentBrowser(start: { let process = Quiet(); processes.append(process); return .success(process) }, items: NoItems(), list: { _ in [] }, mayFill: true)

        chmod(folder, 0o750)
        check(AgentServer(path: path, token: token, browser: browser) == nil, "a folder others may look into is refused")
        chmod(folder, 0o700)
        check(AgentServer(path: path, token: "short", browser: browser) == nil, "a short token is refused")
        check(AgentServer(path: folder + "/" + String(repeating: "x", count: 100), token: token, browser: browser) == nil, "a path that is too long is refused, not cut")
        guard let server = AgentServer(path: path, token: token, browser: browser) else { check(false, "listens"); exit(1) }
        check(mode(path) == 0o600, "the socket is for this user only")
        check(AgentServer(path: path, token: token, browser: browser) == nil, "a socket that is there is not taken over")

        // The token.
        for wrong in [String(repeating: "0b", count: 32), "", String(token.dropLast()), token + "0", String(repeating: "x", count: 5000), "{\"id\":1,\"request\":{\"op\":\"status\"}}"] {
            let peer = Peer(path)
            peer.send(wrong + "\n{\"id\":1,\"request\":{\"op\":\"status\"}}\n")
            check(peer.isEnded, "ends without a word after a wrong token of \(wrong.count) letters")
        }
        let slow = Date()
        let mute = Peer(path)
        check(mute.isEnded && Date().timeIntervalSince(slow) < 7, "ends when no token comes in time")

        // One connection.
        let bridge = Peer(path)
        bridge.send(token + "\n{\"id\":1,\"request\":{\"op\":\"status\"}}\n")
        check(bridge.next()?["id"] as? Int == 1, "the token opens the connection; a request is answered")
        let second = Peer(path)
        second.send(token + "\n")
        check(second.isEnded, "a second connection is refused, with the token too")
        bridge.send("{\"id\":2,\"request\"")
        usleep(20000)
        bridge.send(":{\"op\":\"open\"}}\n{\"id\":3,\"request\":{\"op\":\"status\"}}\n")
        check([bridge.next(), bridge.next()].compactMap { $0?["id"] as? Int }.sorted() == [2, 3], "a request in two pieces, and two in one")
        check(processes.count == 1 && !processes[0].closed, "the browser is open")
        bridge.hangUp()
        check(soon { processes[0].closed }, "the browser closes with the connection")

        // Again, with the same token; and what ends a connection.
        for (wrong, name) in [("no json\n", "something that is not JSON"), ("[1]\n", "something that is not a request"), (String(repeating: " ", count: 1 << 21), "a line without end")] {
            var peer = Peer(path)
            check(soon {
                peer.send(token + "\n{\"id\":4,\"request\":{\"op\":\"status\"}}\n")
                if peer.next()?["id"] as? Int == 4 { return true }
                peer = Peer(path)
                return false
            }, "a Bridge that starts again connects")
            peer.send(wrong)
            check(peer.isEnded, "ends after \(name)")
        }

        server.close()
        check(mode(path) == 0 && !Peer(path).isConnected, "after the end nobody connects")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
