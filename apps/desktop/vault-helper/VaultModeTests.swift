import Foundation
import Security

// What the helper is started for, by whom, and for which vault. Run with test.sh; no window, no Keychain.

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

@main
private struct VaultModeTests {
    static func main() {
        modes()
        callers()
        setups()
        browsers()
        records()
        program()
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }

    static func modes() {
        check(VaultMode.from([]) == .browser && VaultMode.from(["--vault-window"]) == .window && VaultMode.from(["--vault-wipe"]) == .wipe, "one word chooses what the program does")
        for (arguments, name) in [([""], "an empty word"), (["window"], "half a word"), (["--vault-window "], "a word with a space"), (["--vault-window", "--vault-wipe"], "two words"),
                                  (["--vault-window", ""], "a word and an empty one"), (["--vault-window=1"], "a word with a value"), (["-x"], "a word nobody knows")] {
            check(VaultMode.from(arguments) == nil, "chooses nothing for " + name)
        }
    }

    static func callers() {
        let team = "ABCDE12345"
        var asked: [(Int32, String)] = []
        func isApp(_ parents: [Int32], team: String = team, signed: Bool = true) -> Bool {
            var parents = parents
            asked = []
            return VaultCaller.isApp(team: team, parent: { parents.count > 1 ? parents.removeFirst() : parents[0] }, signed: { asked.append(($0, $1)); return signed })
        }
        check(isApp([70]) && asked.count == 1 && asked[0].0 == 70, "our app may start it")
        check(asked[0].1 == "anchor apple generic and identifier \"com.belltech.brainripple\" and certificate leaf[subject.OU] = \"ABCDE12345\"", "it is known by its name and our own team")
        check(!isApp([70], signed: false), "another program may not")
        check(!isApp([70, 1]), "nor a parent that has ended meanwhile")
        check(!isApp([1]) && asked.isEmpty, "nor one that ended before")
        for team in ["", "ABCDE1234", "ABCDE1234\"", "abcde12345"] { check(!isApp([70], team: team) && asked.isEmpty, "a helper signed by no team trusts nobody (\(team))") }
        var rule: SecRequirement?
        check(SecRequirementCreateWithString(VaultCaller.requirement(team: team)! as CFString, [], &rule) == errSecSuccess, "the system understands the rule")
        check(!VaultCaller.isApp(), "this test is not the app")
    }

    static func setups() {
        let user = "usr_" + UUID().uuidString, workspace = "tnt_" + UUID().uuidString
        let good = "{\"userId\":\"\(user)\",\"workspaceId\":\"\(workspace)\"}"
        check(VaultSetup.parse(Data(good.utf8)) == VaultSetup(owner: PairedOwner(workspaceID: workspace, userID: user)!), "takes whose vault it is")
        for (bad, name) in [("", "refuses no setup"), ("{}", "refuses an empty setup"), ("[]", "refuses a list"),
                            (good.replacingOccurrences(of: "}", with: ",\"confirmed\":true}"), "refuses a setup with more in it"),
                            (good.replacingOccurrences(of: user, with: "me"), "refuses a user that is no id"),
                            (good.replacingOccurrences(of: workspace, with: UUID().uuidString), "refuses a workspace that is no id")] {
            check(VaultSetup.parse(Data(bad.utf8)) == nil, name)
        }

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("vault-home-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        var status = errSecItemNotFound, looked = 0
        func begin(_ line: String? = good, isApp: Bool = true, group: String = "EXAMPLE.vault.tests", folder: URL = folder) -> Result<VaultKeychain, VaultApp.Refusal> {
            looked = 0
            return VaultApp.begin(line: line.map { Data($0.utf8) }, isApp: isApp, accessGroup: group, folder: folder, browser: { _ in false }, record: { _, _ in }) {
                VaultKeychain(accessGroup: group, owner: $0.owner, find: { _, _ in looked += 1; return status }, remove: { _ in errSecItemNotFound },
                              add: { _ in errSecParam }, update: { _, _ in errSecParam })
            }
        }
        func word(_ result: Result<VaultKeychain, VaultApp.Refusal>) -> VaultApp.Word? { if case let .failure(refusal) = result { return refusal.word } else { return nil } }
        check(word(begin()) == nil && looked == 1, "begins with a look for wipes that did not end")
        check((try? FileManager.default.attributesOfItem(atPath: folder.path)[.posixPermissions] as? Int) == 0o700, "the lock files are in a folder of this user alone")
        check(word(begin(isApp: false)) == .unsigned && looked == 0, "not started by our app: no vault")
        check(word(begin(group: "")) == .unsigned && looked == 0, "not signed for the group: no vault")
        check(word(begin(nil)) == .failed && word(begin("{}")) == .failed && looked == 0, "without a setup: no vault")
        status = errSecInteractionNotAllowed
        check(word(begin()) == .failed, "when earlier wipes cannot be looked for: no vault")
        let link = folder.appendingPathComponent("link")
        try? FileManager.default.createSymbolicLink(at: link, withDestinationURL: FileManager.default.temporaryDirectory)
        status = errSecItemNotFound
        check(word(begin(folder: link)) == .failed && looked == 0, "a link instead of the folder: no vault")
        let one = VaultKeychain(accessGroup: "x", owner: PairedOwner(workspaceID: workspace, userID: user)!)
        let two = VaultKeychain(accessGroup: "x", owner: PairedOwner(workspaceID: "tnt_" + UUID().uuidString, userID: user)!)
        check(VaultHome.lockFile(one) != VaultHome.lockFile(two) && VaultHome.lockFile(one).hasPrefix(VaultHome.folder.path + "/"), "each vault has its own lock file")
        check(VaultHome.folder.path.hasSuffix("/Library/Application Support/Brain Ripple/Vault"), "in the app's own folder")
    }

    /// The Agent's browser starts with the same look, and gets no item while a wipe has not ended.
    static func browsers() {
        let owner = PairedOwner(workspaceID: "tnt_a", userID: "usr_1")!, left = PairedOwner(workspaceID: "tnt_a", userID: "usr_2")!
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("vault-browser-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        var marks: Set<String> = [], status = errSecSuccess
        func vault(_ owner: PairedOwner, group: String = "EXAMPLE.vault.tests") -> VaultKeychain {
            VaultKeychain(accessGroup: group, owner: owner, find: { query, result in
                guard status == errSecSuccess else { return status }
                let query = query as! [String: Any]
                guard (query[kSecAttrService as String] as? String)?.hasSuffix(".leaving") == true else { return errSecItemNotFound }
                let found = marks.filter { $0 == query[kSecAttrAccount as String] as? String ?? $0 }
                result?.pointee = found.map { [kSecAttrAccount as String: $0] } as CFArray
                return found.isEmpty ? errSecItemNotFound : errSecSuccess
            }, remove: { query in
                marks.remove((query as! [String: Any])[kSecAttrAccount as String] as? String ?? "")
                return errSecSuccess
            }, add: { _ in errSecDuplicateItem }, update: { _, _ in errSecParam })
        }
        var goes = false, removed: [PairedOwner] = []
        func items(_ owner: PairedOwner) -> VaultKeychain {
            VaultApp.items(vault(owner), folder: folder, browser: { removed.append($0); return goes }, record: { _, _ in })
        }
        func starts(_ vault: VaultKeychain) -> Bool {
            var asked = false
            _ = VaultApp.start(vault) { _ in asked = true; return .failure(.chromeMissing) }
            return asked
        }
        check(!items(owner).accessGroup.isEmpty && removed.isEmpty && starts(vault(owner)), "the browser gets this person's items")
        marks = [left.name]
        check(items(owner).accessGroup.isEmpty && removed == [left], "while a wipe has not ended the browser gets no item")
        check(!starts(vault(left)) && starts(vault(owner)), "and that person's browser does not start")
        goes = true
        check(!items(owner).accessGroup.isEmpty && marks.isEmpty, "a wipe that ends at this start opens the vault again")
        status = errSecInteractionNotAllowed
        check(items(owner).accessGroup.isEmpty, "when wipes cannot be looked for the browser gets no item")
        check(starts(vault(owner, group: "")), "a helper that is not signed still browses")
    }

    /// The program itself, built here and not signed: it opens no window and wipes nothing. The line it gets is a whole
    /// one for the window and for the wipe, and not one for the browser.
    static func program() {
        signal(SIGPIPE, SIG_IGN)
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("vault-program-\(UUID().uuidString)", isDirectory: true)
        try! FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let built = folder.appendingPathComponent("helper").path
        let sources = try! FileManager.default.contentsOfDirectory(atPath: ".").filter { $0.hasSuffix(".swift") && !$0.hasSuffix("Tests.swift") }
        func run(_ program: String, _ arguments: [String], _ line: String = "") -> (code: Int32, said: String) {
            let process = Process(), input = Pipe(), output = Pipe()
            (process.executableURL, process.arguments, process.standardInput, process.standardOutput) = (URL(fileURLWithPath: program), arguments, input, output)
            try! process.run()
            // It may have ended already, without reading.
            try? input.fileHandleForWriting.write(contentsOf: Data(line.utf8))
            try! input.fileHandleForWriting.close()
            let said = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            process.waitUntilExit()
            return (process.terminationStatus, said)
        }
        check(run("/usr/bin/xcrun", ["swiftc", "-swift-version", "5"] + sources + ["helper/main.swift", "-o", built]).code == 0, "the program builds")
        let line = "{\"userId\":\"usr_\(UUID())\",\"workspaceId\":\"tnt_\(UUID())\"}\n"
        for (arguments, answer, name) in [([], "{\"error\":\"setup\"}\n", "started for the browser it wants the setup of a browser"),
                                          (["--vault-window"], "{\"vault\":\"unsigned\"}\n", "without our app and its signature no window opens"),
                                          (["--vault-wipe"], "{\"vault\":\"unsigned\"}\n", "without our app and its signature nothing is wiped"),
                                          (["--vault-window", "--vault-wipe"], "", "started with two words it ends"),
                                          (["--vault"], "", "started with an unknown word it ends")] as [([String], String, String)] {
            let (code, said) = run(built, arguments, line)
            check(code == 1 && said == answer, name)
        }
    }

    static func records() {
        let id = UUID()
        check(VaultRecord.line(.change, id, .failed) == "change \(id.uuidString.lowercased()) failed", "a record is an action, a number and a result")
        check(VaultRecord.line(wiped: PairedOwner(workspaceID: "tnt_a", userID: "usr_1")!, true) == "wipe tnt_a.usr_1 done", "a wipe is recorded with its two ids")
        let pipe = Pipe()
        for word in [VaultApp.Word.open, .closed, .changed, .wiped, .unsigned, .failed] { VaultApp.tell(word, to: pipe.fileHandleForWriting.fileDescriptor) }
        check(String(decoding: pipe.fileHandleForReading.availableData, as: UTF8.self)
              == ["open", "closed", "changed", "wiped", "unsigned", "failed"].map { "{\"vault\":\"\($0)\"}\n" }.joined(), "the app hears one of six words")
    }
}
