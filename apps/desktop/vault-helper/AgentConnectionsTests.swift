import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

private typealias Socket = AgentConnections.Socket
private let wayOut = Socket(kind: .tcp, address: [127, 0, 0, 1], port: 4711)

/// A browser of three processes as a made-up system tells it: 10 started 11, and 11 started 12.
private final class System {
    var children: [pid_t: [pid_t]] = [10: [11], 11: [12], 12: []]
    var group: [pid_t]? = [10, 11, 12]
    var sockets: [pid_t: [Socket]] = [10: [Socket(kind: .local), wayOut], 11: [], 12: [Socket(kind: .tcp)]]
    var gone: Set<pid_t> = []
    /// How often the group was asked; what it says on each time after the first.
    var asked = 0
    var later: [pid_t]?
    var app = ""

    var connections: AgentConnections {
        var connections = AgentConnections(browser: 10, app: "/Applications/Some Browser.app", port: 4711)
        connections.source = .init(children: { self.children[$0] }, group: { leader, app in
            self.app = app
            self.asked += 1
            guard leader == 10 else { return nil }
            return self.asked > 1 && self.later != nil ? self.later : self.group
        }, sockets: { self.sockets[$0] }, isGone: { self.gone.contains($0) })
        return connections
    }
}

@main
private struct AgentConnectionsTests {
    static func main() {
        check(AgentConnections.app(of: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome") == "/Applications/Google Chrome.app"
              && AgentConnections.app(of: "/x/Google Chrome for Testing.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper") == "/x/Google Chrome for Testing.app",
              "the app is the outer one")

        let clean = System()
        check(clean.connections.isClean(), "connected to the way out alone, or not yet: clean")
        check(clean.app == "/Applications/Some Browser.app", "the second count looks for the browser's own app")

        // Each socket that is not the way out.
        let others: [(Socket, String)] = [
            (Socket(kind: .other), "UDP or another kind"),
            (Socket(kind: .tcp, listens: true), "a port it listens on"),
            (Socket(kind: .tcp, address: [127, 0, 0, 1], port: 4712), "another port of this Mac"),
            (Socket(kind: .tcp, address: [10, 0, 0, 1], port: 4711), "another address"),
            (Socket(kind: .tcp, address: Array(repeating: 0, count: 15) + [1], port: 4711), "IPv6"),
            (Socket(kind: .tcp, address: [0, 0, 0, 0], port: 443), "an address of zeros with a port"),
        ]
        for (socket, name) in others {
            let system = System()
            system.sockets[12] = [Socket(kind: .tcp), socket]
            check(!system.connections.isClean(), "\(name) is not clean")
        }

        // What cannot be read.
        let unreadable = System()
        unreadable.sockets[11] = nil
        check(!unreadable.connections.isClean(), "sockets that cannot be read are not clean")
        let ended = System()
        ended.sockets[11] = nil
        ended.gone = [11]
        ended.group = [10, 12]
        check(ended.connections.isClean(), "a process that ended meanwhile is left out")
        let noChildren = System()
        noChildren.children[11] = nil
        check(!noChildren.connections.isClean(), "children that cannot be listed are not clean")
        let noGroup = System()
        noGroup.group = nil
        check(!noGroup.connections.isClean(), "a group that cannot be listed is not clean")

        // Both counts must find the same processes.
        let left = System()
        left.group = [10, 11, 12, 13]
        left.sockets[13] = []
        check(!left.connections.isClean(), "a process of the browser's group outside its tree is not clean")
        let outside = System()
        outside.group = [10, 11]
        check(!outside.connections.isClean(), "a process of its tree that is not of its app is not clean")
        let starting = System()
        starting.group = [10, 11]
        starting.later = [10, 11, 12]
        check(starting.connections.isClean() && starting.asked == 2, "a count that differs once is asked again")

        // The real system, for this test's own process.
        let system = AgentConnections.Source.system
        var path = [CChar](repeating: 0, count: 4096)
        _ = proc_pidpath(getpid(), &path, UInt32(path.count))
        let folder = (String(cString: path) as NSString).deletingLastPathComponent
        check(system.children(getpid()) == [], "this Mac tells the children of a process")
        // In a group of its own, like the browser: the group a test is started in may hold a process of another user,
        // which this user cannot read.
        check(setpgid(0, 0) == 0 && getpgrp() == getpid(), "this test leads a group of its own")
        check(system.group(getpgrp(), folder) == [getpid()], "and the processes of a group, by this user and app")
        check(system.group(getpgrp(), "/nowhere") == [], "and none of them for another app")
        check(system.sockets(getpid()) != nil, "and the sockets of a process")
        let packets = socket(AF_INET, SOCK_DGRAM, 0)
        defer { close(packets) }
        check(system.sockets(getpid())?.contains { $0.kind == .other } == true, "a UDP socket is seen")
        // A port this test listens on, and a connection to it.
        let door = socket(AF_INET, SOCK_STREAM, 0), visitor = socket(AF_INET, SOCK_STREAM, 0)
        defer { close(visitor); close(door) }
        var place = sockaddr_in()
        place.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        place.sin_family = sa_family_t(AF_INET)
        place.sin_addr.s_addr = inet_addr("127.0.0.1")
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let connected = withUnsafeMutablePointer(to: &place) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(door, $0, size) == 0 && listen(door, 1) == 0 && getsockname(door, $0, &size) == 0 && connect(visitor, $0, size) == 0
            }
        }
        let held = system.sockets(getpid()) ?? []
        check(connected && held.contains { $0.kind == .tcp && $0.listens }, "a port this process listens on is seen")
        check(connected && held.contains { $0 == Socket(kind: .tcp, address: [127, 0, 0, 1], port: UInt16(bigEndian: place.sin_port)) },
              "the other end of a connection is read")
        check(system.sockets(99_999_999) == nil, "the sockets of a process that is not there cannot be read")
        check(AgentConnections.Source.pids(PROC_PPID_ONLY, 1, ask: { _, _, _, _ in errno = EPERM; return 0 }) == nil,
              "a list the system refuses is not an empty one")
        check(AgentConnections.Source.pids(PROC_PPID_ONLY, 1, ask: { _, _, _, _ in 0 }) == [], "and an empty one is empty")
        check(system.isGone(99_999_999) && !system.isGone(getpid()), "a process that is not there is gone")

        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
