import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}
private struct NoItems: VaultItemSource { func load(_ id: UUID) -> Data? { nil } }

/// The helper with the test in the app's place.
private final class Helper {
    private let up = Pipe(), down = Pipe()
    private var lines: AgentLines
    private let done = DispatchSemaphore(value: 0)
    private var code: Int32 = -1
    /// Whose browser the Bridge asked for.
    private(set) var owners: [PairedOwner] = []
    init() {
        lines = AgentLines(up.fileHandleForReading.fileDescriptor)
        Thread { [self] in
            code = AgentApp.run(input: down.fileHandleForReading.fileDescriptor, output: up.fileHandleForWriting.fileDescriptor, start: { owner in self.owners.append(owner); return .failure(.chromeMissing) }, vault: { _ in NoItems() })
            done.signal()
        }.start()
    }
    func send(_ line: String) { down.fileHandleForWriting.write(Data((line + "\n").utf8)) }
    func hangUp() { try? down.fileHandleForWriting.close() }
    func next() -> NSDictionary? { lines.next(longest: 4096).flatMap { try? JSONSerialization.jsonObject(with: $0) as? NSDictionary } }
    /// nil when it still runs.
    var ended: Int32? { done.wait(timeout: .now() + 8) == .success ? code : nil }
}

@main
private struct AgentAppTests {
    static func main() throws {
        let folder = "/tmp/agent-app-\(getpid())"
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(atPath: folder) }
        let workspace = "tnt_belltech", user = "usr_00000000-0000-4000-8000-000000000001"
        func setup(_ change: (inout [String: Any]) -> Void = { _ in }) -> String {
            var object: [String: Any] = ["socket": folder + "/s.sock", "token": String(repeating: "0a", count: 32), "fill": true, "userId": user, "workspaceId": workspace]
            change(&object)
            return String(decoding: try! JSONSerialization.data(withJSONObject: object), as: UTF8.self)
        }
        check(AgentApp.Setup.parse(Data(setup().utf8))?.fill == true && AgentApp.Setup.parse(Data(setup { $0["fill"] = false }.utf8))?.fill == false, "reads the setup")
        for (name, change) in [("a field too many", { $0["accessGroup"] = "x" }), ("a missing field", { $0["fill"] = nil }), ("a number for yes", { $0["fill"] = 1 }),
                               ("a user that is no number of ours", { $0["userId"] = "me" }), ("a way out of the folder", { $0["userId"] = "usr_../x" }), ("a user for a workspace", { $0["workspaceId"] = user }),
                               ("a name that is too long", { $0["userId"] = "usr_" + String(repeating: "a", count: 65) }), ("no name", { $0["workspaceId"] = "tnt_" }), ("a socket somewhere below", { $0["socket"] = "s.sock" })] as [(String, (inout [String: Any]) -> Void)] {
            check(AgentApp.Setup.parse(Data(setup(change).utf8)) == nil, "refuses \(name)")
        }

        let wrong = Helper()
        wrong.send("{}")
        check(wrong.next() == ["error": "setup"] && wrong.ended == 1, "a wrong setup ends it")
        let nowhere = Helper()
        nowhere.send(setup { $0["socket"] = folder + "/none/s.sock" })
        check(nowhere.next() == ["error": "setup"] && nowhere.ended == 1, "no place for the socket ends it")

        let helper = Helper()
        helper.send(setup())
        check(helper.next() == ["ready": true] && access(folder + "/s.sock", F_OK) == 0, "ready: the socket is there")
        helper.send("{\"op\":\"takeover\"}")
        check(helper.next() == ["state": "person"], "a person takes over")
        helper.send("{\"op\":\"handback\"}")
        check(helper.next() == ["state": "agent"], "a person gives it back")
        // The Bridge opens the browser: it is that of the person in the setup.
        let file = socket(AF_UNIX, SOCK_STREAM, 0)
        defer { close(file) }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: (folder + "/s.sock").utf8) }
        _ = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(file, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        _ = AgentLines.write(Data((String(repeating: "0a", count: 32) + "\n{\"id\":1,\"request\":{\"op\":\"open\"}}\n").utf8), to: file)
        var answers = AgentLines(file)
        _ = answers.next(longest: 4096)
        check(helper.owners == [PairedOwner(workspaceID: workspace, userID: user)!], "the browser is that of the person in the setup")
        helper.hangUp()
        check(helper.ended == 0 && access(folder + "/s.sock", F_OK) != 0, "it ends with the app, and takes the socket along")
        let odd = Helper()
        odd.send(setup())
        _ = odd.next()
        odd.send("{\"op\":\"takeover\",\"and\":\"more\"}")
        check(odd.ended == 0, "it ends when the app says something else")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
