import Foundation

/// The Bridge's way in (D-4): a unix socket in a folder of this user alone, and a token made for this start.
/// The app makes both and hands them to the Bridge on its stdin, never in an argument or the environment.
/// As for the desktop driver (cua_host.rs): the token is the first line, and there is one connection.
/// Here the socket stays after it, because a stop must outlive the connection (E-10): a Bridge that
/// starts again comes back to the same helper.
final class AgentServer {
    /// How long a connection may take to send the token.
    static let patience = 5
    /// The longest request. A fill, a key or 20 000 letters fit easily.
    static let longest = 1 << 20

    private let browser: AgentBrowser
    private let token: [UInt8]
    private let path: String
    private let file: Int32
    private let lock = NSLock()
    private var busy = false

    /// nil when the folder is not private or the socket cannot be made.
    init?(path: String, token: String, browser: AgentBrowser) {
        var info = stat()
        let folder = (path as NSString).deletingLastPathComponent
        guard token.utf8.count >= 32, lstat(folder, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { return nil }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let name = Array(path.utf8)
        guard name.count < MemoryLayout.size(ofValue: address.sun_path) else { return nil }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: name) }
        let file = socket(AF_UNIX, SOCK_STREAM, 0)
        guard file >= 0 else { return nil }
        _ = fcntl(file, F_SETFD, FD_CLOEXEC)
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(file, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard bound == 0, chmod(path, 0o600) == 0, listen(file, 4) == 0 else { Darwin.close(file); return nil }
        self.file = file
        self.browser = browser
        self.token = Array(token.utf8)
        self.path = path
        Thread { [self] in while accept() {} }.start()
    }

    /// Nobody can connect any more. The process ends after this, and what is open with it.
    func close() { unlink(path) }

    private func accept() -> Bool {
        let peer = Darwin.accept(file, nil, nil)
        guard peer >= 0 else { return errno == EINTR || errno == ECONNABORTED }
        _ = fcntl(peer, F_SETFD, FD_CLOEXEC)
        _ = fcntl(peer, F_SETNOSIGPIPE, 1)
        var user: uid_t = 0, group: gid_t = 0
        // A second connection is turned away, with or without the token.
        guard getpeereid(peer, &user, &group) == 0, user == getuid(), lock.withLock({ defer { busy = true }; return !busy }) else {
            Darwin.close(peer)
            return true
        }
        Thread { [self] in
            serve(peer)
            lock.withLock { busy = false }
        }.start()
        return true
    }

    private func serve(_ peer: Int32) {
        var lines = AgentLines(peer)
        var wait = timeval(tv_sec: Self.patience, tv_usec: 0)
        setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        guard let first = lines.next(longest: 200), same(Array(first), token) else { Darwin.close(peer); return }
        wait.tv_sec = 0
        setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        // A Bridge that stops reading loses the connection rather than filling this process's memory.
        wait.tv_sec = 30
        setsockopt(peer, SOL_SOCKET, SO_SNDTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))

        let writer = DispatchQueue(label: "agent.bridge.write")
        browser.connected { message in
            guard let data = try? JSONSerialization.data(withJSONObject: message, options: .withoutEscapingSlashes) else { return }
            writer.async { if !AgentLines.write(data + [10], to: peer) { shutdown(peer, SHUT_RDWR) } }
        }
        while let line = lines.next(longest: Self.longest) {
            // Something that is not a request: the other side is not the Bridge this was made for.
            guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { break }
            browser.handle(object)
        }
        browser.disconnected()
        shutdown(peer, SHUT_RDWR)
        writer.sync {}
        Darwin.close(peer)
    }

    /// Takes the same time wherever the first difference is.
    private func same(_ one: [UInt8], _ other: [UInt8]) -> Bool {
        one.count == other.count && zip(one, other).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }
}

/// Lines from a file or a socket, each of a limited length.
struct AgentLines {
    private let file: Int32
    private var buffer = Data()
    init(_ file: Int32) { self.file = file }

    /// The next line without its end; nil at the end, after an error, or when the line is too long.
    mutating func next(longest: Int) -> Data? {
        var searched = 0
        var chunk = [UInt8](repeating: 0, count: 1 << 16)
        while true {
            if let end = buffer[(buffer.startIndex + searched)...].firstIndex(of: 10) {
                let line = Data(buffer[buffer.startIndex..<end])
                buffer = Data(buffer[(end + 1)...])
                return line.count <= longest ? line : nil
            }
            searched = buffer.count
            guard searched <= longest else { return nil }
            let count = read(file, &chunk, chunk.count)
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { return nil }
            buffer.append(contentsOf: chunk[0..<count])
        }
    }

    static func write(_ data: Data, to file: Int32) -> Bool {
        data.withUnsafeBytes { bytes in
            var sent = 0
            while sent < bytes.count {
                let count = Darwin.write(file, bytes.baseAddress! + sent, bytes.count - sent)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { return false }
                sent += count
            }
            return true
        }
    }
}
