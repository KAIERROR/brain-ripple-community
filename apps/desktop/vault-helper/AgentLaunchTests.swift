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
private func mode(_ url: URL) -> mode_t { var info = stat(); return lstat(url.path, &info) == 0 ? info.st_mode & 0o777 : 0 }
/// Only says when it was closed.
private final class Wall: AgentWall {
    private let guardian = NSLock()
    private var times = 0
    var closed: Int { guardian.withLock { times } }
    func holds(_ pipe: AgentPipe) -> Bool { true }
    func answer(_ params: [String: Any]) -> [String: String] { [:] }
    func close() { guardian.withLock { times += 1 } }
}
private func owner(_ workspace: String, _ user: String) -> PairedOwner { PairedOwner(workspaceID: workspace, userID: user)! }

@main
private struct AgentLaunchTests {
    static func main() throws {
        // Each line is written when it is printed.
        setvbuf(stdout, nil, _IOLBF, 0)
        // A copy of this test stands for a browser that still runs.
        if CommandLine.arguments.last == "--stay" { sleep(60); return }
        let files = FileManager.default
        let base = files.temporaryDirectory.appendingPathComponent("agent-launch-\(getpid())", isDirectory: true)
        try files.createDirectory(at: base, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: base) }

        // The arguments.
        let arguments = AgentLaunch.arguments(folder: "/x y", proxy: 4711)
        check(arguments.contains("--remote-debugging-pipe") && !arguments.contains { $0.contains("remote-debugging-port") || $0.contains("remote-allow-origins") },
              "the browser listens on no port")
        check(arguments.contains("--user-data-dir=/x y") && !arguments.contains { $0.contains("site-isolation") || $0.contains("no-sandbox") || $0.contains("web-security") },
              "the browser's own protections stay on")
        for flag in ["--disable-sync", "--disable-extensions", "--disable-breakpad", "--disable-crash-reporter", "--disable-back-forward-cache", "--use-mock-keychain"] {
            check(arguments.contains(flag), "starts with \(flag)")
        }
        for flag in ["--proxy-server=http://127.0.0.1:4711", "--proxy-bypass-list=<-loopback>", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] {
            check(arguments.contains(flag), "has one way out: \(flag)")
        }
        check(arguments.filter { $0.contains("proxy") } == ["--proxy-server=http://127.0.0.1:4711", "--proxy-bypass-list=<-loopback>"] && !arguments.contains { $0.contains("resolver") || $0.contains("pac-url") }, "and nothing that opens another")
        check(AgentLaunch.folder(owner("tnt_belltech", "usr_1")).path == NSHomeDirectory() + "/Library/Application Support/Brain Ripple/AgentBrowser/tnt_belltech.usr_1" && AgentLaunch.apps == ["/Applications/Google Chrome.app", NSHomeDirectory() + "/Applications/Google Chrome.app"], "the program and the folder are fixed")

        // One folder for each person in each workspace.
        let places = [owner("tnt_a", "usr_1"), owner("tnt_b", "usr_1"), owner("tnt_a", "usr_2"), owner("tnt_a", "usr_A"), owner("tnt_a", "usr_a"), owner("tnt_a", "usr_-a")].map(AgentLaunch.folder)
        check(Set(places.map { $0.path.lowercased() }).count == places.count && places.allSatisfy { $0.deletingLastPathComponent() == AgentLaunch.root },
              "another workspace or another person has another folder, also on a disk that takes A for a")

        // The signature. Apple's own programs stand in for Chrome, which a build machine may not have.
        check(AgentLaunch.isSigned("/bin/ls", by: "anchor apple"), "takes a program with the right signature")
        check(!AgentLaunch.isSigned("/bin/ls", by: AgentLaunch.signer), "refuses a program of another signer")
        check(!AgentLaunch.isSigned(base.path + "/none", by: "anchor apple"), "refuses a program that is not there")
        let copy = base.appendingPathComponent("changed")
        var bytes = try Data(contentsOf: URL(fileURLWithPath: "/bin/ls"))
        bytes[bytes.count / 4] ^= 0xff
        bytes[bytes.count * 3 / 5] ^= 0xff
        try bytes.write(to: copy)
        check(!AgentLaunch.isSigned(copy.path, by: "anchor apple"), "refuses a program that was changed after it was signed")

        check(AgentLaunch.choose([base.path + "/none.app"], signer: "anchor apple") == .failure(.chromeMissing), "no Chrome: says that it is missing")
        check(AgentLaunch.choose([copy.path], signer: "anchor apple") == .failure(.chromeUnusable), "a Chrome that was changed: says that it cannot be used")
        check(AgentLaunch.choose([copy.path, "/bin/ls"], signer: "anchor apple") == .success("/bin/ls"), "takes the one that is signed")
        // This test's own process has no signature of Apple's.
        check(!AgentLaunch.isSigned(running: getpid(), by: "anchor apple"), "a running program of another signer is seen")
        check(AgentLaunch.isSigned(running: 1, by: "anchor apple"), "a running program with the right signature is seen")

        // The folder.
        let folder = base.appendingPathComponent("AgentBrowser", isDirectory: true), profile = folder.appendingPathComponent("Default"), sessions = profile.appendingPathComponent("Sessions")
        check(AgentLaunch.prepare(folder) && mode(folder) == 0o700 && mode(profile) == 0o700, "the folder is for this user only")
        check(mode(sessions) == 0o500, "Chrome cannot write what was in the fields of its tabs")
        let preferences = profile.appendingPathComponent("Preferences")
        func read() throws -> [String: Any] { try JSONSerialization.jsonObject(with: Data(contentsOf: preferences)) as! [String: Any] }
        check(try read()["credentials_enable_service"] as? Bool == false && mode(preferences) == 0o600, "Chrome's password manager is off")
        func calls() throws -> String? { (try read()["webrtc"] as? [String: Any])?["ip_handling_policy"] as? String }
        check(try calls() == "disable_non_proxied_udp", "a call between browsers sends no UDP past the proxy")
        try Data("{\"credentials_enable_service\":true,\"profile\":{\"name\":\"Mine\",\"password_manager_enabled\":true},\"webrtc\":{\"ip_handling_policy\":\"default\"}}".utf8).write(to: preferences)
        chmod(sessions.path, 0o700)
        try Data("typed".utf8).write(to: sessions.appendingPathComponent("Tabs_1"))
        chmod(folder.path, 0o755)
        check(AgentLaunch.prepare(folder) && mode(folder) == 0o700, "a folder that was opened up is closed again")
        let again = try read(), kept = again["profile"] as? [String: Any]
        check(again["credentials_enable_service"] as? Bool == false && kept?["password_manager_enabled"] as? Bool == false && kept?["name"] as? String == "Mine",
              "settings that were changed are set back, others stay")
        check(try calls() == "disable_non_proxied_udp", "and so is how a call between browsers goes out")
        check(try files.contentsOfDirectory(atPath: sessions.path).isEmpty && mode(sessions) == 0o500, "what earlier tabs left is removed")
        check(AgentLaunch.keepsNothing(folder), "the folder keeps nothing")
        chmod(sessions.path, 0o700)
        check(!AgentLaunch.keepsNothing(folder), "a folder that can be written again is seen")
        try Data("typed".utf8).write(to: sessions.appendingPathComponent("Tabs_1"))
        chmod(sessions.path, 0o500)
        check(!AgentLaunch.keepsNothing(folder), "a file in it is seen")
        // The browser's home: where its crash files would go.
        let home = AgentLaunch.home(folder)
        check(AgentLaunch.prepare(folder) && mode(home) == 0o500 && AgentLaunch.keepsNothing(folder), "the browser's home cannot be written")
        chmod(home.path, 0o700)
        check(!AgentLaunch.keepsNothing(folder), "a home that can be written again is seen")
        try files.createDirectory(at: home.appendingPathComponent("Library/Crashpad"), withIntermediateDirectories: true)
        chmod(home.path, 0o500)
        check(!AgentLaunch.keepsNothing(folder), "a crash folder in it is seen")
        check(AgentLaunch.prepare(folder) && AgentLaunch.keepsNothing(folder), "and removed at the next start")
        chmod(sessions.path, 0o700)
        let elsewhere = base.appendingPathComponent("elsewhere")
        try files.createDirectory(at: elsewhere, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o500])
        chmod(sessions.path, 0o700)
        try files.removeItem(at: sessions)
        try files.createSymbolicLink(at: sessions, withDestinationURL: elsewhere)
        check(!AgentLaunch.keepsNothing(folder), "a link in its place is seen")
        check(!AgentLaunch.prepare(folder) && mode(elsewhere) == 0o500, "a link in its place: the browser does not start, and where it led stays as it was")
        try files.removeItem(at: sessions)
        check(AgentLaunch.prepare(folder) && AgentLaunch.keepsNothing(folder), "without the link it starts")
        chmod(profile.path, 0o500)
        chmod(folder.path, 0o500)
        chmod(preferences.path, 0o400)
        check(AgentLaunch.hasEnded(folder, seconds: 0), "no browser has the folder")
        chmod(folder.path, 0o700)
        // launchd stands for a program that is no browser; the test's own copy under an app's path for one that is.
        let mark = folder.appendingPathComponent("SingletonLock")
        try files.createSymbolicLink(atPath: mark.path, withDestinationPath: "my-mac.local-1")
        check(AgentLaunch.hasEnded(folder, seconds: 0), "a mark whose number is another program's by now is old")
        try files.removeItem(at: mark)
        let other = base.appendingPathComponent("Other.app/Contents/MacOS", isDirectory: true)
        try files.createDirectory(at: other, withIntermediateDirectories: true)
        try files.copyItem(at: URL(fileURLWithPath: CommandLine.arguments[0]), to: other.appendingPathComponent("Other"))
        let sleeper = Process()
        sleeper.executableURL = other.appendingPathComponent("Other")
        sleeper.arguments = ["--stay"]
        try sleeper.run()
        try files.createSymbolicLink(atPath: mark.path, withDestinationPath: "my-mac.local-\(sleeper.processIdentifier)")
        usleep(300_000)
        check(sleeper.isRunning && !AgentLaunch.hasEnded(folder, seconds: 0), "a browser that still has the folder is seen")
        sleeper.terminate()
        check(AgentLaunch.hasEnded(folder), "its end is waited for")
        let link = base.appendingPathComponent("link")
        try files.createSymbolicLink(at: link, withDestinationURL: folder)
        check(!AgentLaunch.prepare(link), "a link in place of the folder is refused")

        // Another person's browser starts with nothing of the first one's.
        let people = [owner("tnt_a", "usr_1"), owner("tnt_a", "usr_2"), owner("tnt_b", "usr_1")].map { base.appendingPathComponent("People/" + AgentLaunch.folder($0).lastPathComponent, isDirectory: true) }
        check(AgentLaunch.prepare(people[0]), "the first person's folder")
        try Data("signed in".utf8).write(to: people[0].appendingPathComponent("Default/Cookies"))
        check(people.dropFirst().allSatisfy { AgentLaunch.prepare($0) && !files.fileExists(atPath: $0.path + "/Default/Cookies") }, "the next person, or the next workspace, finds no sign-in of the one before")
        check(AgentLaunch.prepare(people[0]) && files.fileExists(atPath: people[0].path + "/Default/Cookies"), "and the first one keeps theirs")
        // A folder that can be written, so only the check for the link can refuse it.
        let turned = base.appendingPathComponent("turned"), led = base.appendingPathComponent("led")
        try files.createDirectory(at: led, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        try files.createSymbolicLink(at: turned, withDestinationURL: led)
        if case .failure(.folderUnusable) = AgentLaunch.run("/bin/cat", folder: turned.appendingPathComponent("tnt_a.usr_1"), signer: "anchor apple") { check(true, "a link in place of what holds the folders is refused") } else { check(false, "a link in place of what holds the folders is refused") }
        check(try files.contentsOfDirectory(atPath: led.path).isEmpty, "and nothing is made where it led")

        // Someone who left the workspace: the whole folder goes, with the two places that nothing can be written to.
        check(AgentLaunch.remove(people[0]) && !files.fileExists(atPath: people[0].path) && files.fileExists(atPath: people[1].path), "one person's sign-ins are taken away, and nobody else's")
        check(AgentLaunch.remove(people[0]) && AgentLaunch.remove(base.appendingPathComponent("none/tnt_a.usr_1")), "a folder that is not there is gone")
        let crashed = AgentLaunch.home(people[1])
        chmod(crashed.path, 0o700)
        try Data("memory".utf8).write(to: crashed.appendingPathComponent("crash"))
        chmod(crashed.path, 0o500)
        check(AgentLaunch.remove(people[1]) && !files.fileExists(atPath: people[1].path), "what a crash left goes too")
        try files.createSymbolicLink(at: people[1], withDestinationURL: led)
        try Data("theirs".utf8).write(to: led.appendingPathComponent("file"))
        check(!AgentLaunch.remove(people[1]) && files.fileExists(atPath: led.path + "/file"), "a link in its place is not called gone, and where it led stays as it was")
        try files.removeItem(at: led.appendingPathComponent("file"))
        check(!AgentLaunch.remove(turned.appendingPathComponent("tnt_a.usr_1")), "nor is anything behind a link in place of what holds the folders")
        let holder = Process()
        holder.executableURL = other.appendingPathComponent("Other")
        holder.arguments = ["--stay"]
        try holder.run()
        try files.createSymbolicLink(atPath: people[2].appendingPathComponent("SingletonLock").path, withDestinationPath: "my-mac.local-\(holder.processIdentifier)")
        usleep(300_000)
        check(!AgentLaunch.remove(people[2], seconds: 0) && files.fileExists(atPath: people[2].path), "while a browser has the folder it is not taken away")
        holder.terminate()
        holder.waitUntilExit()
        check(AgentLaunch.remove(people[2]), "once that browser ended it is")

        // The process: what it gets, and that it ends.
        setenv("SSLKEYLOGFILE", base.path + "/keys", 1)
        setenv("DYLD_PROBE", "1", 1)
        let script = base.appendingPathComponent("browser")
        let seen = base.appendingPathComponent("seen")
        // `env` before anything else; then sends one message, gives back what it reads, and stays until its pipe closes.
        try Data("#!/bin/sh\n/usr/bin/env > '\(seen.path)'\nls /dev/fd >> '\(seen.path)'\nprintf '{\"method\":\"hello\"}\\0' >&4\nexec /bin/cat <&3 >&4\n".utf8).write(to: script)
        chmod(script.path, 0o700)
        let secret = open(script.path, O_RDONLY) // A file this process has open: it must not go along.
        let wall = Wall()
        let child = AgentChild(program: script.path, arguments: ["--one"], folder: folder, wall: wall)
        check(child != nil, "starts a program")
        guard let child else { exit(1) }
        let guardian = NSLock()
        var got = Data(), ended = 0
        child.read({ data in guardian.withLock { got.append(data); return true } }, ended: { guardian.withLock { ended += 1 } })
        child.write(Data("ping\0".utf8))
        check(soon { guardian.withLock { String(decoding: got, as: UTF8.self) == "{\"method\":\"hello\"}\0ping\0" } }, "talks over files 3 and 4")
        let environment = (try? String(contentsOf: seen, encoding: .utf8)) ?? ""
        check(!environment.contains("SSLKEYLOGFILE") && !environment.contains("DYLD") && !environment.contains("\nHOME=") && !environment.hasPrefix("HOME=") && !environment.contains("PATH="), "the environment starts empty")
        check(environment.contains("CFFIXED_USER_HOME=" + AgentLaunch.home(folder).path + "\n"), "the browser's home is the folder that cannot be written")
        check(!environment.split(separator: "\n").contains("\(secret)") || secret < 5, "no other open file goes along")
        check(wall.closed == 0, "its way out stays open while it runs")
        child.close()
        child.close()
        check(soon { guardian.withLock { ended == 1 } } && kill(child.pid, 0) != 0, "closing the pipe ends it, once")
        check(wall.closed == 1, "then its way out is closed")
        // One that does not end by itself.
        try Data("#!/bin/sh\ntrap '' TERM HUP\nexec 3<&- 4>&-\nwhile :; do /bin/sleep 1; done\n".utf8).write(to: script)
        let stubborn = AgentChild(program: script.path, arguments: [], folder: folder, wall: Wall())
        var over = false
        stubborn?.read({ _ in true }, ended: { guardian.withLock { over = true } })
        check(soon { guardian.withLock { over } } && kill(stubborn?.pid ?? 0, 0) != 0, "one that stays is ended after a while")
        check(AgentChild(program: base.path + "/none", arguments: [], folder: folder, wall: Wall()) == nil, "a program that is not there does not start")
        // /bin/cat is Apple's: the signature of the file was fine once, what runs is of another signer.
        if case .failure(.chromeUnusable) = AgentLaunch.run("/bin/cat", folder: base.appendingPathComponent("other"), signer: AgentLaunch.signer) { check(true, "what runs is checked for its signature too") } else { check(false, "what runs is checked for its signature too") }
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
