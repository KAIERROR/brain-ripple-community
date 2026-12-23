import AppKit
import Security

/// What this program is started for. Its one argument decides, and nothing said later can change it: the browser never
/// opens the window or wipes anything new, and the window has no socket, no token and no browser.
enum VaultMode: String {
    case browser = ""
    case window = "--vault-window"
    case wipe = "--vault-wipe"

    /// Exactly one known word, or none for the browser.
    static func from(_ arguments: [String]) -> VaultMode? {
        switch arguments.count {
        case 0: return .browser
        case 1: return arguments[0].isEmpty ? nil : VaultMode(rawValue: arguments[0])
        default: return nil
        }
    }
}

/// Who started this program? The window and the wipe answer only the desktop app itself, signed by the same team: the
/// Agent's command line can run this file too.
enum VaultCaller {
    static let app = "com.belltech.brainripple"

    /// Nil without a team, so a program that is not signed starts nothing.
    static func requirement(team: String) -> String? {
        guard team.count == 10, team.allSatisfy({ $0.isASCII && ($0.isUppercase || $0.isNumber) }) else { return nil }
        return "anchor apple generic and identifier \"\(app)\" and certificate leaf[subject.OU] = \"\(team)\""
    }

    static func isApp(team: String = team(), parent: () -> Int32 = getppid, signed: (Int32, String) -> Bool = AgentLaunch.isSigned(running:by:)) -> Bool {
        let pid = parent()
        guard pid > 1, let rule = requirement(team: team), signed(pid, rule) else { return false }
        return parent() == pid
    }

    /// The team this program itself is signed by.
    static func team() -> String {
        var code: SecCode?, file: SecStaticCode?, info: CFDictionary?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code, SecCodeCopyStaticCode(code, [], &file) == errSecSuccess, let file,
              SecCodeCopySigningInformation(file, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess else { return "" }
        return (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String ?? ""
    }
}

/// Whose vault: the first and only line from the app.
struct VaultSetup: Equatable {
    let owner: PairedOwner

    /// Exactly these two fields.
    static func parse(_ line: Data) -> VaultSetup? {
        guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any], object.count == 2,
              let user = object["userId"] as? String, let workspace = object["workspaceId"] as? String,
              let owner = PairedOwner(workspaceID: workspace, userID: user) else { return nil }
        return VaultSetup(owner: owner)
    }
}

/// The lock files, inside the app's own folder, which the Agent's command sandbox may neither read nor write.
enum VaultHome {
    static var folder: URL { AgentLaunch.root.deletingLastPathComponent().appendingPathComponent("Vault", isDirectory: true) }

    /// Of this user alone, and not a link.
    static func isReady(_ folder: URL = folder) -> Bool { AgentLaunch.own(folder) }

    static func lockFile(_ vault: VaultKeychain, in folder: URL = folder) -> String {
        folder.appendingPathComponent("\(vault.owner.name).lock").path
    }
}

/// The app's side of the window and the wipe: one line in, one word at a time out, and never a name, a site or a length.
///
///   app → helper   {"userId":…,"workspaceId":…}   once; the app closes its end to end the window
///   helper → app   {"vault":"open"} then {"vault":"changed"|"closed"},   {"vault":"wiped"},
///                  or {"vault":"unsigned"|"failed"} and the end
enum VaultApp {
    enum Word: String { case open, closed, changed, wiped, unsigned, failed }

    /// The wipes that did not end, first of all, whatever this program is started for. False: no vault may be used.
    static func isInOrder(_ vault: VaultKeychain, folder: URL, browser: (PairedOwner) -> Bool, record: (PairedOwner, Bool) -> Void) -> Bool {
        VaultHome.isReady(folder)
            && VaultIndex.finishWipes(vault, lockFile: { VaultHome.lockFile($0, in: folder) }, browser: browser, record: record)
    }

    /// For the Agent's browser: this person's items, or none at all while a wipe has not ended.
    static func items(_ vault: VaultKeychain, folder: URL = VaultHome.folder, browser: (PairedOwner) -> Bool = VaultApp.removeBrowser,
                      record: (PairedOwner, Bool) -> Void = VaultRecord.write(wiped:_:)) -> VaultKeychain {
        isInOrder(vault, folder: folder, browser: browser, record: record) ? vault : VaultKeychain(accessGroup: "", owner: vault.owner)
    }

    /// The browser of someone whose sign-ins are being taken away does not start again.
    static func start(_ vault: VaultKeychain, _ launch: (PairedOwner) -> Swift.Result<AgentProcess, AgentRefusal> = AgentLaunch.start) -> Swift.Result<AgentProcess, AgentRefusal> {
        vault.leaving() == errSecSuccess ? .failure(.folderUnusable) : launch(vault.owner)
    }

    static func removeBrowser(_ owner: PairedOwner) -> Bool { AgentLaunch.remove(AgentLaunch.folder(owner)) }

    /// The vault the app asks for, once everything that must hold does. Earlier wipes are ended first.
    static func begin(line: Data?, isApp: Bool, accessGroup: String, folder: URL = VaultHome.folder, browser: (PairedOwner) -> Bool = VaultApp.removeBrowser,
                      record: (PairedOwner, Bool) -> Void = VaultRecord.write(wiped:_:), make: (VaultSetup) -> VaultKeychain) -> Swift.Result<VaultKeychain, Refusal> {
        guard isApp, !accessGroup.isEmpty else { return .failure(.init(word: .unsigned)) }
        guard let setup = line.flatMap(VaultSetup.parse) else { return .failure(.init(word: .failed)) }
        let vault = make(setup)
        guard isInOrder(vault, folder: folder, browser: browser, record: record) else { return .failure(.init(word: .failed)) }
        return .success(vault)
    }
    struct Refusal: Error, Equatable { let word: Word }

    static func tell(_ word: Word, to output: Int32 = 1) {
        _ = AgentLines.write(Data("{\"vault\":\"\(word.rawValue)\"}\n".utf8), to: output)
    }

    private static func begin() -> (VaultKeychain?, AgentLines) {
        var lines = AgentLines(0)
        let group = AgentApp.accessGroup()
        switch begin(line: lines.next(longest: 4096), isApp: VaultCaller.isApp(), accessGroup: group,
                     make: { VaultKeychain(accessGroup: group, owner: $0.owner) }) {
        case let .success(vault): return (vault, lines)
        case let .failure(refusal): tell(refusal.word); return (nil, lines)
        }
    }

    static func wipe() -> Int32 {
        guard let vault = begin().0 else { return 1 }
        let gone = VaultIndex.wipe(vault, lockFile: VaultHome.lockFile(vault), browser: removeBrowser, record: VaultRecord.write(wiped:_:))
        tell(gone ? .wiped : .failed)
        return gone ? 0 : 1
    }

    static func window() -> Int32 {
        var (vault, lines) = begin()
        guard let vault else { return 1 }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let owner = VaultOwner(vault: vault, lockFile: VaultHome.lockFile(vault), confirm: VaultConfirm(), record: { VaultRecord.write($0, $1, $2) })
        let window = VaultWindow(owner: owner)
        window.ended = { tell(owner.hasChanged ? .changed : .closed); exit(0) }
        // The app says nothing more. Its end closes when it signs out, changes the account, quits or crashes.
        Thread.detachNewThread {
            _ = lines.next(longest: 4096)
            DispatchQueue.main.async { window.close() }
        }
        owner.open()
        app.activate(ignoringOtherApps: true)
        window.center()
        window.makeKeyAndOrderFront(nil)
        tell(.open)
        app.run()
        return 0
    }
}
