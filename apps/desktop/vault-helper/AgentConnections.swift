import Darwin
import Foundation

/// What the Agent's browser is connected to, as this Mac tells it: every process of the browser and every network socket
/// they hold. Clean means one thing only: TCP to this run's way out on 127.0.0.1, or a TCP socket that is not connected
/// yet. Anything else is not clean, also what cannot be read. Nothing here is written down: no address, no port.
struct AgentConnections {
    /// A socket of a process, as far as the wall cares.
    struct Socket: Equatable {
        enum Kind: Equatable {
            /// Not of the network: between processes of this Mac, or the system's own (Unix, route, system).
            case local
            case tcp
            /// UDP, raw, or a family this file does not know.
            case other
        }
        var kind: Kind
        var listens = false
        /// The other end, IPv4 (4 bytes) or IPv6 (16 bytes); all zero when not connected.
        var address: [UInt8] = []
        var port: UInt16 = 0
    }

    /// The system, or a test's made-up one.
    struct Source {
        /// The direct children of a process; nil when the system did not answer.
        var children: (pid_t) -> [pid_t]?
        /// The processes of this user in this process group whose program is inside the app; nil when the system did not answer.
        var group: (pid_t, String) -> [pid_t]?
        /// The sockets of a process; nil when they could not be read.
        var sockets: (pid_t) -> [Socket]?
        /// The process ended, or only its exit is left.
        var isGone: (pid_t) -> Bool
    }

    let browser: pid_t
    /// The app whose programs the browser's processes are.
    let app: String
    let port: UInt16
    var source = Source.system

    /// The app a program is in: its path up to the first part that ends in `.app`.
    static func app(of program: String) -> String {
        var parts: [Substring] = []
        for part in program.split(separator: "/", omittingEmptySubsequences: false) {
            parts.append(part)
            if part.hasSuffix(".app") { break }
        }
        return parts.joined(separator: "/")
    }

    /// Both ways of finding the browser's processes must find the same ones; each must be readable, each socket clean.
    func isClean() -> Bool {
        // A process that starts or ends between the two counts gives another answer: asked again, a few times.
        for attempt in 0..<3 {
            if attempt > 0 { usleep(10_000) }
            guard let found = processes() else { continue }
            var clean = true
            for pid in found {
                guard let sockets = source.sockets(pid) else {
                    if source.isGone(pid) { continue }
                    return false
                }
                if !sockets.allSatisfy(isAllowed) { clean = false; break }
            }
            return clean
        }
        return false
    }

    /// The browser and everything below it, also counted as the browser's process group of this user and app. Nil when
    /// they differ or one of them cannot be read.
    func processes() -> [pid_t]? {
        var tree: Set<pid_t> = [browser], waiting = [browser]
        while let pid = waiting.popLast() {
            guard let children = source.children(pid) else { return nil }
            for child in children where tree.insert(child).inserted { waiting.append(child) }
        }
        guard let group = source.group(browser, app) else { return nil }
        let living = tree.filter { !source.isGone($0) }
        guard !living.isEmpty, living == Set(group.filter { !source.isGone($0) }) else { return nil }
        return living.sorted()
    }

    func isAllowed(_ socket: Socket) -> Bool {
        switch socket.kind {
        case .local: return true
        case .other: return false
        case .tcp:
            guard !socket.listens else { return false }
            if socket.port == 0, socket.address.allSatisfy({ $0 == 0 }) { return true } // Not connected yet.
            return socket.address == [127, 0, 0, 1] && socket.port == port
        }
    }
}

extension AgentConnections.Source {
    static let system = Self(children: { Self.pids(PROC_PPID_ONLY, UInt32($0)) }, group: { leader, app in
        guard let all = Self.pids(PROC_PGRP_ONLY, UInt32(leader)) else { return nil }
        var found: [pid_t] = []
        for pid in all {
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else {
                if Self.gone(pid) { continue }
                return nil
            }
            guard info.pbi_uid == getuid() else { continue }
            var path = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
            guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else {
                if Self.gone(pid) { continue }
                return nil
            }
            if String(cString: path).hasPrefix(app + "/") { found.append(pid) }
        }
        return found
    }, sockets: { Self.sockets($0) }, isGone: { Self.gone($0) })

    /// The processes of one kind; nil when the system did not answer or the list may be cut short.
    static func pids(_ type: Int32, _ info: UInt32,
                     ask: (UInt32, UInt32, UnsafeMutableRawPointer?, Int32) -> Int32 = proc_listpids) -> [pid_t]? {
        var room = 1024
        while room <= 1 << 16 {
            var list = [pid_t](repeating: 0, count: room)
            errno = 0
            let bytes = Int(ask(UInt32(type), info, &list, Int32(room * MemoryLayout<pid_t>.size)))
            // An error is told as 0 too, like an empty list: only `errno` tells them apart.
            guard bytes > 0 || errno == 0 else { return nil }
            let count = bytes / MemoryLayout<pid_t>.size
            if count < room { return list[0..<count].filter { $0 > 0 } }
            room *= 4
        }
        return nil
    }

    private static func gone(_ pid: pid_t) -> Bool {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        if proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size { return info.pbi_status == UInt32(SZOMB) }
        return errno == ESRCH
    }

    private static func sockets(_ pid: pid_t) -> [AgentConnections.Socket]? {
        let each = MemoryLayout<proc_fdinfo>.size
        var room = 256
        var files: [proc_fdinfo] = []
        while true {
            var list = [proc_fdinfo](repeating: proc_fdinfo(), count: room)
            let bytes = Int(proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &list, Int32(room * each)))
            guard bytes > 0 else { return nil }
            if bytes / each < room { files = Array(list[0..<(bytes / each)]); break }
            guard room < 1 << 16 else { return nil }
            room *= 4
        }
        var found: [AgentConnections.Socket] = []
        for file in files where file.proc_fdtype == UInt32(PROX_FDTYPE_SOCKET) {
            var info = socket_fdinfo()
            let size = Int32(MemoryLayout<socket_fdinfo>.size)
            guard proc_pidfdinfo(pid, file.proc_fd, PROC_PIDFDSOCKETINFO, &info, size) == size else {
                if errno == EBADF { continue } // Closed since it was listed.
                return nil
            }
            found.append(kind(of: info.psi))
        }
        return found
    }

    private static func kind(of info: socket_info) -> AgentConnections.Socket {
        switch info.soi_family {
        case AF_UNIX, AF_ROUTE, AF_SYSTEM: return .init(kind: .local)
        case AF_INET, AF_INET6:
            guard info.soi_kind == Int32(SOCKINFO_TCP) else { return .init(kind: .other) }
            let tcp = info.soi_proto.pri_tcp, end = tcp.tcpsi_ini
            var address: [UInt8]
            if end.insi_vflag & UInt8(INI_IPV4) != 0 {
                var four = end.insi_faddr.ina_46.i46a_addr4
                address = withUnsafeBytes(of: &four) { Array($0) }
            } else {
                var six = end.insi_faddr.ina_6
                address = withUnsafeBytes(of: &six) { Array($0) }
            }
            return .init(kind: .tcp, listens: tcp.tcpsi_state == TSI_S_LISTEN, address: address, port: UInt16(bigEndian: UInt16(truncatingIfNeeded: end.insi_fport)))
        default: return .init(kind: .other)
        }
    }
}
