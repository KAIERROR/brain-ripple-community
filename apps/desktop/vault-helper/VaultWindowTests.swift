import AppKit
import Security

// The person's window as it is built. It is never put on the screen here. Run with test.sh.

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

private let password = "Fake-pw-0001", account = "someone@example.test"
private let item = UUID(uuidString: "00000000-0000-4000-8000-000000000001")!

private final class Yes: VaultConfirming {
    var answers = true
    func ask(_ action: VaultOwner.Action, _ answer: @escaping (Bool) -> Void) { if answers { answer(true) } }
    func cancel() {}
}

private extension NSView {
    var all: [NSView] { [self] + subviews.flatMap(\.all) }
}

/// A window that is built but not shown, with one saved item and two sites.
private final class Desk {
    let workspace = NotificationCenter(), system = NotificationCenter(), confirm = Yes()
    let owner: VaultOwner, window: VaultWindow
    init() {
        var data: [String: Data] = [
            item.uuidString: try! JSONEncoder().encode(VaultLoginItem(origins: ["https://login.example.test"], username: account, password: password, totp: nil)),
            VaultIndex.number.uuidString: try! JSONEncoder().encode([VaultListing(itemID: item, name: "Work", origins: ["https://login.example.test", "https://xn--pple-43d.example.test"], hasCode: true)]),
        ]
        func found(_ query: CFDictionary) -> String? {
            let query = query as! [String: Any]
            guard (query[kSecAttrService as String] as? String)?.hasSuffix(".leaving") != true else { return nil }
            return (query[kSecAttrAccount as String] as? String).flatMap { data[$0] == nil ? nil : $0 } ?? (query[kSecAttrAccount as String] == nil ? data.keys.first : nil)
        }
        let vault = VaultKeychain(accessGroup: "EXAMPLE.vault.tests", owner: PairedOwner(workspaceID: "tnt_" + UUID().uuidString, userID: "usr_" + UUID().uuidString)!, find: { query, result in
            guard let account = found(query) else { return errSecItemNotFound }
            let asked = query as! [String: Any]
            if asked[kSecReturnData as String] as? Bool == true { result?.pointee = data[account]! as CFData }
            if asked[kSecReturnAttributes as String] as? Bool == true { result?.pointee = data.keys.map { [kSecAttrAccount as String: $0] } as CFArray }
            return errSecSuccess
        }, remove: { query in found(query).map { data[$0] = nil; return errSecSuccess } ?? errSecItemNotFound }, add: { query in
            let query = query as! [String: Any]
            data[query[kSecAttrAccount as String] as! String] = query[kSecValueData as String] as? Data
            return errSecSuccess
        }, update: { query, change in found(query).map { data[$0] = (change as! [String: Any])[kSecValueData as String] as? Data; return errSecSuccess } ?? errSecItemNotFound })
        owner = VaultOwner(vault: vault, lockFile: NSTemporaryDirectory() + "vault-window-\(UUID().uuidString).lock", confirm: confirm, later: { _, _ in }, record: { _, _, _ in })
        window = VaultWindow(owner: owner, workspace: workspace, system: system)
        owner.isFront = { true }
        owner.open()
    }
    var views: [NSView] { window.contentView!.all }
    var words: [String] { views.compactMap { ($0 as? NSTextField)?.stringValue } }
    var clear: [VaultSecretView] { views.compactMap { $0 as? VaultSecretView } }
    func press(_ name: String) { views.compactMap { $0 as? VaultButton }.first { $0.accessibilityIdentifier() == name }?.performClick(nil) }
    func field(_ label: String) -> NSTextField? { views.compactMap { $0 as? NSTextField }.first { $0.accessibilityLabel() == label } }
    /// Everything another program could read out of the window.
    var spoken: String {
        views.map { view in
            let value = view.accessibilityValue().map { "\($0)" } ?? ""
            return [view.accessibilityLabel(), value, view.accessibilityTitle(), view.accessibilityHelp(), view.toolTip].compactMap { $0 }.joined(separator: " ")
        }.joined(separator: "\n")
    }
}

@main
private struct VaultWindowTests {
    static func main() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        window()
        shown()
        form()
        narrow()
        shortcuts()
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }

    static func window() {
        let desk = Desk()
        check(desk.window.sharingType == .none, "the window asks not to be in pictures")
        check(!desk.window.isRestorable && desk.window.tabbingMode == .disallowed, "nothing of it is kept for the next start")
        check(desk.words.contains("Work") && desk.words.contains("https://login.example.test") && desk.words.contains("有驗證碼"), "a line is the name, the sites and whether there is a code")
        check(desk.words.contains { $0.contains("https://xn--pple-43d.example.test") && $0.contains("аpple.example.test") }, "a site in another alphabet is written both ways")
        check(desk.views.compactMap { $0 as? NSTextField }.allSatisfy { !$0.isSelectable }, "no words of the list can be selected")
        check(!desk.words.joined().contains(account) && !desk.spoken.contains(account), "the account is not on the list")
        var ended = 0
        desk.window.ended = { ended += 1 }
        desk.press("view")
        check(desk.owner.shown != nil, "the button shows the item")
        desk.window.close()
        check(ended == 1 && desk.owner.shown == nil, "closing the window hides it and ends the program")
    }

    static func shown() {
        let desk = Desk()
        desk.press("view")
        check(desk.clear.count == 2, "the account and the password are drawn")
        check(!desk.spoken.contains(password) && !desk.spoken.contains(account) && desk.spoken.contains("密碼已顯示，內容不朗讀"), "no other program can read them out of the window")
        check(!desk.words.joined().contains(password), "and no text field holds them")
        for view in desk.clear {
            check(!view.acceptsFirstResponder && view.menu(for: NSEvent()) == nil && view.registeredDraggedTypes.isEmpty && !view.responds(to: #selector(NSText.copy(_:)))
                  && !(view is NSDraggingSource), "there is nothing to select, copy or drag")
        }
        desk.press("hide")
        check(desk.clear.isEmpty, "the button hides them")
        for (event, center, name) in [(NSWorkspace.willSleepNotification, desk.workspace, "hidden when the Mac sleeps"), (NSWorkspace.screensDidSleepNotification, desk.workspace, "hidden when the screen goes dark"),
                                     (NSWorkspace.sessionDidResignActiveNotification, desk.workspace, "hidden when another user comes"), (Notification.Name("com.apple.screenIsLocked"), desk.system, "hidden when the screen is locked")] {
            desk.press("view")
            let before = desk.clear.count
            center.post(name: event, object: nil)
            check(before == 2 && desk.clear.isEmpty, name)
        }
        desk.press("view")
        desk.window.windowDidResignKey(Notification(name: NSWindow.didResignKeyNotification))
        check(desk.clear.isEmpty, "hidden when the window loses the focus")
        desk.press("change")
        desk.field("帳號")?.stringValue = "typed"
        desk.window.windowDidResignKey(Notification(name: NSWindow.didResignKeyNotification))
        check(desk.field("帳號")?.stringValue == "typed", "what is being typed stays while a password is copied in another app")
    }

    static func form() {
        let desk = Desk()
        desk.press("change")
        check(desk.field("名稱")?.stringValue == "Work" && desk.field("網站")?.stringValue.contains("https://login.example.test") == true, "a change starts with the name and the sites")
        check(["帳號", "密碼", "驗證碼金鑰"].allSatisfy { desk.field($0)?.stringValue == "" && desk.field($0)?.placeholderString == "留空就不改" }, "and never with the old account, password or code key")
        check(desk.field("密碼") is NSSecureTextField && desk.field("驗證碼金鑰") is NSSecureTextField, "what is secret is typed into hidden fields")
        desk.field("密碼")?.stringValue = "Fake-pw-0002"
        desk.field("網站")?.stringValue = "http://login.example.test"
        desk.press("save")
        check(desk.words.contains(VaultOwner.Say.badSite.rawValue) && desk.field("密碼")?.stringValue == "Fake-pw-0002", "when something is wrong the form stays, with what was typed")
        desk.confirm.answers = false
        desk.field("網站")?.stringValue = "https://login.example.test"
        desk.press("save")
        check(desk.views.compactMap { $0 as? VaultButton }.allSatisfy { !$0.isEnabled }, "while the question is open no button works")
        desk.system.post(name: Notification.Name("com.apple.screenIsLocked"), object: nil)
        check(desk.field("密碼") == nil, "what was typed goes too when the screen is locked")
        desk.confirm.answers = true
        desk.press("change")
        desk.field("網站")?.stringValue = "https://login.example.test"
        desk.press("save")
        check(desk.field("密碼") == nil && desk.words.contains("已儲存。"), "after saving the list is back")
        desk.press("add")
        check(desk.field("密碼")?.placeholderString != "留空就不改" && desk.field("名稱")?.stringValue == "", "a new item starts empty")
        for (label, text) in [("名稱", "Another"), ("網站", "https://new.example.test"), ("帳號", "new"), ("密碼", "Fake-pw-0003")] { desk.field(label)?.stringValue = text }
        desk.press("save")
        check(desk.owner.lines.map(\.name) == ["Another", "Work"] && desk.words.contains("Another"), "and is on the list after saving")
        desk.owner.delete(desk.owner.lines[0].itemID)
        desk.press("delete")
        check(!desk.words.contains("Work") && desk.words.contains("還沒有登入項目。"), "the button deletes")
    }

    /// At the smallest size a person can give the window, everything is still inside it and no words are cut off.
    static func narrow() {
        let desk = Desk()
        func fits(_ state: String) {
            desk.window.setContentSize(desk.window.contentMinSize)
            let scroll = desk.window.contentView as! NSScrollView
            scroll.layoutSubtreeIfNeeded()
            let paper = scroll.documentView!
            let drawn = paper.all.filter { $0 is NSTextField || $0 is VaultButton || $0 is VaultSecretView }
            let labels = drawn.compactMap { $0 as? NSTextField }.filter { !$0.isEditable }
            check(scroll.frame.width == desk.window.contentMinSize.width && paper.frame.width <= scroll.frame.width && !labels.isEmpty, "narrow, \(state): the window is at its smallest")
            for view in drawn {
                let place = view.convert(view.bounds, to: paper)
                check(place.minX >= 0 && place.maxX <= paper.bounds.maxX && place.width > 0, "narrow, \(state): inside the window: \((view as? NSControl)?.stringValue ?? "a shown login")")
            }
            for label in labels {
                let needed = label.cell!.cellSize(forBounds: NSRect(x: 0, y: 0, width: label.bounds.width, height: CGFloat.greatestFiniteMagnitude)).height
                check(label.bounds.height + 0.5 >= needed, "narrow, \(state): not cut off: \(label.stringValue)")
            }
        }
        fits("the list")
        desk.press("view")
        check(desk.clear.count == 2, "narrow: a login is shown")
        fits("a shown login")
        desk.press("add")
        fits("a new login")
        desk.press("cancel")
        desk.press("change")
        desk.field("網站")?.stringValue = "http://login.example.test"
        desk.press("save")
        check(desk.words.contains(VaultOwner.Say.badSite.rawValue), "narrow: the longest message is there")
        fits("a message over the form")
    }

    static func shortcuts() {
        let desk = Desk()
        func press(_ key: String) -> Bool {
            desk.window.performKeyEquivalent(with: NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0, windowNumber: desk.window.windowNumber, context: nil,
                                                                    characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: 0)!)
        }
        check(press("c") && press("x") && press("p") && press("s"), "copy, cut, print and save end here")

        desk.press("change")
        check(desk.window.windowWillReturnFieldEditor(desk.window, to: desk.field("密碼")) == nil, "a hidden field has the system's own editor")
        let editor = desk.window.windowWillReturnFieldEditor(desk.window, to: desk.field("名稱")) as! NSTextView
        editor.string = "Fake-text"
        editor.selectAll(nil)
        let board = NSPasteboard(name: .init("vault-window-tests-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        check(!editor.writeSelection(to: board, types: [.string]) && board.string(forType: .string) == nil && editor.writablePasteboardTypes.isEmpty, "what is in a field cannot be copied or dragged out")
        // The Services menu still asks with the old name of plain text; asked with .string, every editor says no.
        let plain = NSPasteboard.PasteboardType("NSStringPboardType")
        check(editor.menu(for: NSEvent()) == nil && editor.validRequestor(forSendType: plain, returnType: nil) == nil && desk.window.validRequestor(forSendType: plain, returnType: nil) == nil,
              "no menu and no service gets it")
        // Sending stops twice: nothing is writable, and no service is offered. Only the second stops one that writes.
        check(editor.isEditable && editor.validRequestor(forSendType: nil, returnType: plain) == nil, "no service writes in a field")
        // Typing starts the way it does on the screen: the field sets its editor up, and may turn things on.
        let field = desk.field("名稱")!
        _ = field.cell!.setUpFieldEditorAttributes(editor)
        field.cell!.select(withFrame: field.bounds, in: field, editor: editor, delegate: field, start: 0, length: 0)
        for (on, name) in [(editor.allowsUndo || editor.undoManager != nil, "no history of what is typed"), (editor.isContinuousSpellCheckingEnabled, "no spelling of what is typed"), (editor.isGrammarCheckingEnabled, "no grammar of what is typed"),
                           (editor.isAutomaticSpellingCorrectionEnabled, "no correction of what is typed"), (editor.isAutomaticTextCompletionEnabled, "no completion of what is typed"),
                           (editor.isAutomaticTextReplacementEnabled, "no replacement of what is typed"), (editor.isAutomaticDataDetectionEnabled, "no search for dates and addresses of what is typed")] {
            check(!on, name)
        }
    }
}
