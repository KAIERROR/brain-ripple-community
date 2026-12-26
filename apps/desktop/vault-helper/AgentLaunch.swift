import Foundation
import Security

/// Starts the Agent's browser (D-1, D-2). Nothing here comes from a request: the program, its arguments,
/// its folder and its empty environment are all written down in this file.
struct AgentLaunch {
    static var apps: [String] { ["/Applications", NSHomeDirectory() + "/Applications"].map { $0 + "/Google Chrome.app" } }
    static let program = "Contents/MacOS/Google Chrome"
    /// Google's own signature, whatever the version.
    static let signer = "anchor apple generic and identifier \"com.google.Chrome\" and certificate leaf[subject.OU] = \"EQHXZ8M8AV\""
    /// Inside the app's own folder, which the Agent's command sandbox may neither read nor write.
    static var root: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Brain Ripple/AgentBrowser", isDirectory: true)
    }

    /// One folder for each person in each workspace: the next one never finds the sign-ins of the one before.
    static func folder(_ owner: PairedOwner) -> URL { root.appendingPathComponent(owner.name, isDirectory: true) }

    static func start(_ owner: PairedOwner) -> Result<AgentProcess, AgentRefusal> {
        // The signature first: a Chrome with a file missing hangs at the start and leaves a system window open.
        switch choose(apps, signer: signer) {
        case let .failure(refusal): return .failure(refusal)
        case let .success(app): return run(app + "/" + program, folder: folder(owner), signer: signer)
        }
    }

    static func run(_ program: String, folder: URL, signer: String,
                    allowed: () -> Bool = { AgentChromePolicy.allows() }) -> Result<AgentProcess, AgentRefusal> {
        guard own(folder.deletingLastPathComponent()), hasEnded(folder), prepare(folder) else { return .failure(.folderUnusable) }
        // What this Mac's organization set for every Chrome comes before any argument.
        guard allowed() else { return .failure(.chromeUnusable) }
        // The way out first: without it there is no browser.
        guard let proxy = AgentProxy() else { return .failure(.chromeUnusable) }
        guard let child = spawn(program, arguments: arguments(folder: folder.path, proxy: proxy.port), folder: folder, proxy: proxy) else {
            proxy.close()
            return .failure(.chromeUnusable)
        }
        // Again, for what really runs: the file may have been changed since.
        guard isSigned(running: child.pid, by: signer) else { child.read({ _ in false }, ended: {}); child.close(); return .failure(.chromeUnusable) }
        return .success(child)
    }

    /// The browser behind its way out: it ends at once when the way out breaks, or when one of its processes is
    /// found connected to anything else.
    static func spawn(_ program: String, arguments: [String], folder: URL, proxy: AgentProxy) -> AgentChild? {
        guard let child = AgentChild(program: program, arguments: arguments, folder: folder, wall: proxy) else { return nil }
        proxy.whenBroken { [weak child] in child?.endNow() }
        proxy.watch(AgentConnections(browser: child.pid, app: AgentConnections.app(of: program), port: proxy.port))
        return child
    }

    static func choose(_ apps: [String], signer: String) -> Result<String, AgentRefusal> {
        let there = apps.filter { FileManager.default.fileExists(atPath: $0) }
        guard !there.isEmpty else { return .failure(.chromeMissing) }
        return there.first { isSigned($0, by: signer) }.map { .success($0) } ?? .failure(.chromeUnusable)
    }

    /// A private pipe and no TCP port. `--use-mock-keychain`: no Keychain window; the folder is the protection.
    /// Everything through the proxy, also what Chrome would open by itself: this Mac (`<-loopback>`), QUIC, and what a call between browsers uses (see `settings`).
    /// Chrome is told to look up no name itself, so what a setting sends around the proxy should find no address, and not to look for devices nearby.
    static func arguments(folder: String, proxy: UInt16) -> [String] {
        ["--remote-debugging-pipe", "--user-data-dir=" + folder, "--use-mock-keychain", "--no-first-run", "--no-default-browser-check",
         "--no-startup-window", "--disable-sync", "--disable-extensions", "--disable-component-extensions-with-background-pages",
         "--disable-breakpad", "--disable-crash-reporter", "--disable-background-networking", "--disable-component-update",
         "--disable-back-forward-cache", "--disable-session-crashed-bubble", "--hide-crash-restore-bubble",
         "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
         "--proxy-server=http://127.0.0.1:\(proxy)", "--proxy-bypass-list=<-loopback>", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
         "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--disable-device-discovery-notifications",
         "--disable-features=MediaRouter,DialMediaRouteProvider,AutofillServerCommunication,Prerender2,OptimizationHints,Translate"]
    }

    /// Not the strict kind: Google's own installer leaves extended attributes that fail it (measured).
    static func isSigned(_ path: String, by requirement: String) -> Bool {
        var code: SecStaticCode?
        var rule: SecRequirement?
        guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(requirement as CFString, [], &rule) == errSecSuccess, let rule else { return false }
        return SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSCheckNestedCode), rule) == errSecSuccess
    }

    static func isSigned(running pid: Int32, by requirement: String) -> Bool {
        var code: SecCode?
        var rule: SecRequirement?
        guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid: pid] as CFDictionary, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(requirement as CFString, [], &rule) == errSecSuccess, let rule else { return false }
        return SecCodeCheckValidity(code, [], rule) == errSecSuccess
    }

    // MARK: The browser's folder

    /// A browser that still has the folder would write into it again, or take the new one's place (F-3).
    static func hasEnded(_ folder: URL, seconds: Int = 5) -> Bool {
        for attempt in 0...(seconds * 10) {
            if attempt > 0 { usleep(100_000) }
            // Chrome's own mark: a link to 「computer-process number」.
            guard let mark = try? FileManager.default.destinationOfSymbolicLink(atPath: folder.appendingPathComponent("SingletonLock").path),
                  let pid = mark.split(separator: "-").last.flatMap({ Int32($0) }) else { return true }
            var path = [CChar](repeating: 0, count: 4096)
            // A number that belongs to something else by now was left by a crash.
            guard proc_pidpath(pid, &path, 4096) > 0, String(cString: path).contains(".app/Contents/MacOS/") else { return true }
        }
        return false
    }

    /// The browser takes this for the person's home folder. Its crash files hold the memory of a page, with what was
    /// filled, and no argument turns them off (measured); in a home where nothing can be written there are none.
    static func home(_ folder: URL) -> URL { folder.appendingPathComponent("Home", isDirectory: true) }

    /// Chrome writes what was in the fields of its tabs here, in clear text: user names and codes (measured).
    private static func sessions(_ folder: URL) -> URL { folder.appendingPathComponent("Default/Sessions", isDirectory: true) }

    /// Both empty and read-only, as `prepare` left them (F-4).
    static func keepsNothing(_ folder: URL) -> Bool {
        [sessions(folder), home(folder)].allSatisfy { place in
            var info = stat()
            return lstat(place.path, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR && info.st_mode & 0o777 == 0o500 && info.st_uid == getuid()
                && (try? FileManager.default.contentsOfDirectory(atPath: place.path))?.isEmpty == true
        }
    }

    /// Every time, not only the first: what a person changed in the settings is set back.
    static func prepare(_ folder: URL) -> Bool {
        let profile = folder.appendingPathComponent("Default", isDirectory: true)
        guard own(folder), own(profile) else { return false }
        // Emptied and then read-only: sign-ins stay, because cookies are elsewhere.
        for place in [sessions(folder), home(folder)] {
            // F-3: nobody puts a link here by accident.
            guard !isLink(place) else { return false }
            fchmodat(AT_FDCWD, place.path, 0o700, AT_SYMLINK_NOFOLLOW)
            try? FileManager.default.removeItem(at: place)
            guard own(place), chmod(place.path, 0o500) == 0 else { return false }
        }
        let file = profile.appendingPathComponent("Preferences")
        let before = (try? Data(contentsOf: file)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        guard let data = try? JSONSerialization.data(withJSONObject: merge(before, settings)), (try? data.write(to: file, options: .atomic)) != nil else { return false }
        return chmod(file.path, 0o600) == 0
    }

    private static func isLink(_ place: URL) -> Bool {
        var info = stat()
        return lstat(place.path, &info) == 0 && info.st_mode & S_IFMT == S_IFLNK
    }

    /// A folder of this user alone, and not a link to somewhere else.
    static func own(_ folder: URL) -> Bool {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var info = stat()
        return lstat(folder.path, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR && info.st_uid == getuid() && chmod(folder.path, 0o700) == 0
    }

    /// No password manager and no autofill: Chrome would keep its own copy of what is filled. No earlier tabs.
    /// 2 is 「never」: a site cannot ask for these (E-11).
    static let settings: [String: Any] = [
        "credentials_enable_service": false, "credentials_enable_autosignin": false,
        "profile": ["password_manager_enabled": false, "password_manager_leak_detection": false,
                    "default_content_setting_values": ["geolocation": 2, "notifications": 2, "media_stream_camera": 2, "media_stream_mic": 2, "clipboard": 2,
                                                       "bluetooth_guard": 2, "usb_guard": 2, "serial_guard": 2, "hid_guard": 2, "file_system_write_guard": 2,
                                                       "midi_sysex": 2, "window_placement": 2, "local_fonts": 2, "idle_detection": 2, "sensors": 2]] as [String: Any],
        "autofill": ["enabled": false, "profile_enabled": false, "credit_card_enabled": false],
        "session": ["restore_on_startup": 5], "signin": ["allowed": false],
        // Calls between browsers send no UDP of their own: UDP does not go through the proxy.
        // Chrome takes this only from its settings: `--force-webrtc-ip-handling-policy` is read by the content shell alone (Chromium source).
        "webrtc": ["ip_handling_policy": "disable_non_proxied_udp"],
    ]

    private static func merge(_ old: [String: Any], _ new: [String: Any]) -> [String: Any] {
        old.merging(new) { old, new in
            guard let old = old as? [String: Any], let new = new as? [String: Any] else { return new }
            return merge(old, new)
        }
    }
}

/// The browser's process and its two pipes (file descriptors 3 and 4 on its side).
final class AgentChild: AgentProcess {
    let pid: Int32
    let wall: AgentWall
    private let folder: URL
    var keepsNothing: Bool { AgentLaunch.keepsNothing(folder) }
    private let input: Int32
    private let output: Int32
    /// Writes here, not on the caller's thread: a browser that does not read must not hold up the helper's lock.
    private let writer = DispatchQueue(label: "agent.browser.write")
    private let lock = NSLock()
    private var gone = false
    private var closing = false

    /// Nothing of this process goes along: no environment (`SSLKEYLOGFILE`, `DYLD_*`) but the home folder, no other open file.
    init?(program: String, arguments: [String], folder: URL, wall: AgentWall) {
        self.folder = folder
        self.wall = wall
        var down: [Int32] = [-1, -1], up: [Int32] = [-1, -1]
        guard pipe(&down) == 0 else { return nil }
        guard pipe(&up) == 0 else { down.forEach { Darwin.close($0) }; return nil }
        // Clear of 3 and 4 before they are put there.
        let childReads = fcntl(down[0], F_DUPFD_CLOEXEC, 20), childWrites = fcntl(up[1], F_DUPFD_CLOEXEC, 20)
        var actions: posix_spawn_file_actions_t?
        var attributes: posix_spawnattr_t?
        posix_spawn_file_actions_init(&actions)
        posix_spawnattr_init(&attributes)
        posix_spawn_file_actions_adddup2(&actions, childReads, 3)
        posix_spawn_file_actions_adddup2(&actions, childWrites, 4)
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
        posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0)
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSID))
        var argv: [UnsafeMutablePointer<CChar>?] = ([program] + arguments).map { strdup($0) }
        argv.append(nil)
        // The name by which macOS itself lets a program have another home; `HOME` does not move the crash files (measured).
        var environment: [UnsafeMutablePointer<CChar>?] = [strdup("CFFIXED_USER_HOME=" + AgentLaunch.home(folder).path), nil]
        var child: pid_t = 0
        let status = posix_spawn(&child, program, &actions, &attributes, argv, &environment)
        (argv + environment).forEach { free($0) }
        posix_spawn_file_actions_destroy(&actions)
        posix_spawnattr_destroy(&attributes)
        [down[0], up[1], childReads, childWrites].forEach { Darwin.close($0) }
        guard status == 0 else { Darwin.close(down[1]); Darwin.close(up[0]); return nil }
        pid = child
        input = down[1]
        output = up[0]
        for file in [input, output] { _ = fcntl(file, F_SETFD, FD_CLOEXEC) }
        _ = fcntl(input, F_SETNOSIGPIPE, 1)
    }

    func write(_ data: Data) {
        writer.async { [self] in
            guard !lock.withLock({ closing }) else { return }
            data.withUnsafeBytes { bytes in
                var sent = 0
                while sent < bytes.count {
                    let count = Darwin.write(input, bytes.baseAddress! + sent, bytes.count - sent)
                    if count < 0, errno == EINTR { continue }
                    guard count > 0 else { return }
                    sent += count
                }
            }
        }
    }

    func read(_ bytes: @escaping (Data) -> Bool, ended: @escaping () -> Void) {
        let thread = Thread { [self] in
            var buffer = [UInt8](repeating: 0, count: 1 << 16)
            while true {
                let count = Darwin.read(output, &buffer, buffer.count)
                if count < 0, errno == EINTR { continue }
                guard count > 0, bytes(Data(buffer[0..<count])) else { break }
            }
            close()
            var status: Int32 = 0
            while waitpid(pid, &status, 0) < 0, errno == EINTR {}
            lock.withLock { gone = true }
            Darwin.close(output)
            wall.close()
            ended()
        }
        thread.stackSize = 4 << 20
        thread.start()
    }

    /// Chrome ends by itself when its pipe closes. If it does not, the whole family is ended after a while.
    func close() {
        guard lock.withLock({ defer { closing = true }; return !closing }) else { return }
        writer.async { [self] in Darwin.close(input) }
        DispatchQueue.global().asyncAfter(deadline: .now() + 3) { [self] in
            lock.withLock { if !gone { kill(-pid, SIGKILL) } }
        }
    }

    /// Does not wait for Chrome: the whole family is ended here, also when `close` already waits for it.
    func endNow() {
        lock.withLock { if !gone { kill(-pid, SIGKILL) } }
        close()
    }
}
