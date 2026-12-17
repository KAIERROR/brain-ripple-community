import AppKit

/// The person's own window. It is never in a picture, where the system still allows that, and nothing in it can be copied,
/// dragged out, spoken or kept for the next start. What it may do is in `VaultOwner`.
final class VaultWindow: NSWindow, NSWindowDelegate {
    private let owner: VaultOwner
    private let editor = VaultFieldEditor()
    private var form: VaultForm?
    private var watching: [(NotificationCenter, NSObjectProtocol)] = []
    var ended: () -> Void = {}

    init(owner: VaultOwner, workspace: NotificationCenter = NSWorkspace.shared.notificationCenter, system: NotificationCenter = DistributedNotificationCenter.default()) {
        self.owner = owner
        super.init(contentRect: NSRect(x: 0, y: 0, width: 560, height: 520), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: true)
        title = "登入項目"
        sharingType = .none
        isRestorable = false
        isReleasedWhenClosed = false
        tabbingMode = .disallowed
        delegate = self
        contentMinSize = NSSize(width: 460, height: 360)
        owner.isFront = { [weak self] in self?.isKeyWindow ?? false }
        owner.changed = { [weak self] in self?.draw() }
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] { leave(on: name, of: workspace) }
        leave(on: Notification.Name("com.apple.screenIsLocked"), of: system)
        draw()
    }

    private func leave(on name: Notification.Name, of center: NotificationCenter) {
        watching.append((center, center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in self?.leave() }))
    }

    /// Nobody may be there any more: what is shown and what was typed go.
    private func leave() {
        form = nil
        owner.leave()
    }

    func windowDidBecomeKey(_ notification: Notification) { owner.cameFront() }
    func windowDidResignKey(_ notification: Notification) { owner.lostFront() }
    func windowWillClose(_ notification: Notification) {
        leave()
        for (center, observer) in watching { center.removeObserver(observer) }
        watching = []
        ended()
    }

    func windowWillReturnFieldEditor(_ sender: NSWindow, to client: Any?) -> Any? {
        // The system's own for a hidden field: it already copies nothing.
        client is NSSecureTextField ? nil : editor
    }

    /// There is no menu. Only these shortcuts exist: paste, select all, close.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.modifierFlags.intersection(.deviceIndependentFlagsMask).contains(.command) else { return super.performKeyEquivalent(with: event) }
        switch event.charactersIgnoringModifiers {
        case "v": NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: self)
        case "a": NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: self)
        case "w": performClose(nil)
        default: break
        }
        return true
    }
    override func validRequestor(forSendType sendType: NSPasteboard.PasteboardType?, returnType: NSPasteboard.PasteboardType?) -> Any? { nil }

    // MARK: Drawing

    private func draw() {
        let column = NSStackView()
        column.orientation = .vertical
        column.alignment = .leading
        column.spacing = 12
        column.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        if let say = owner.say {
            let words = VaultText.plain(say.rawValue)
            words.setAccessibilityIdentifier("say")
            column.addArrangedSubview(words)
        }
        if let form {
            form.views(enabled: !owner.isAsking).forEach(column.addArrangedSubview)
        } else {
            column.addArrangedSubview(button("新增登入項目", "add") { [weak self] in self?.write(nil) })
            if owner.lines.isEmpty, owner.say != .unreadable { column.addArrangedSubview(VaultText.plain("還沒有登入項目。")) }
            owner.lines.forEach { column.addArrangedSubview(row($0)) }
        }
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.drawsBackground = false
        let paper = VaultPaper()
        paper.translatesAutoresizingMaskIntoConstraints = false
        column.translatesAutoresizingMaskIntoConstraints = false
        paper.addSubview(column)
        scroll.documentView = paper
        contentView = scroll
        NSLayoutConstraint.activate([
            column.topAnchor.constraint(equalTo: paper.topAnchor), column.bottomAnchor.constraint(equalTo: paper.bottomAnchor),
            column.leadingAnchor.constraint(equalTo: paper.leadingAnchor), column.trailingAnchor.constraint(equalTo: paper.trailingAnchor),
            paper.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
        ])
        if let first = form?.first { makeFirstResponder(first) }
    }

    private func row(_ line: VaultListing) -> NSView {
        let words = [VaultText.name(line.name)] + line.origins.map { VaultText.site($0) } + (line.hasCode ? [VaultText.small("有驗證碼")] : [])
        let buttons = NSStackView(views: [
            button("檢視", "view") { [weak self] in self?.owner.view(line.itemID) },
            button("修改", "change") { [weak self] in self?.write(line) },
            button("刪除", "delete") { [weak self] in self?.owner.delete(line.itemID) },
        ])
        let row = NSStackView(views: words + [buttons])
        row.orientation = .vertical
        row.alignment = .leading
        row.spacing = 4
        if let shown = owner.shown, shown.id == line.itemID {
            row.addArrangedSubview(VaultText.small("帳號"))
            row.addArrangedSubview(VaultSecretView(shown.username, spoken: "帳號已顯示，內容不朗讀"))
            row.addArrangedSubview(VaultText.small("密碼"))
            row.addArrangedSubview(VaultSecretView(shown.password, spoken: "密碼已顯示，內容不朗讀"))
            row.addArrangedSubview(VaultText.small("30 秒後會自動遮住，離開這個視窗也會遮住。"))
            row.addArrangedSubview(button("遮住", "hide") { [weak self] in self?.owner.hide() })
        }
        return row
    }

    private func button(_ title: String, _ name: String, _ action: @escaping () -> Void) -> NSButton {
        let button = VaultButton(title, name, action)
        button.isEnabled = !owner.isAsking
        return button
    }

    /// The form, for a new item or for `line`. Nothing of the old password, account or code key is in it.
    private func write(_ line: VaultListing?) {
        owner.hide()
        form = VaultForm(line, save: { [weak self] draft in
            guard let self else { return }
            // The form stays when something is wrong, with what was typed.
            let done = { [weak self] in
                self?.form = nil
                self?.draw()
            }
            if let line { owner.change(line.itemID, draft, done) } else if owner.add(draft) { done() }
        }, cancel: { [weak self] in
            self?.form = nil
            self?.draw()
        })
        draw()
    }
}

/// Lays its content out from the top.
private final class VaultPaper: NSView { override var isFlipped: Bool { true } }

/// The fields of one item, kept while the window is drawn again.
final class VaultForm {
    private let name = NSTextField(), site = NSTextField(), username = NSTextField()
    private let password = NSSecureTextField(), codeKey = NSSecureTextField()
    private let line: VaultListing?
    private let save: (VaultOwner.Draft) -> Void
    private let cancel: () -> Void
    var first: NSView { name }

    init(_ line: VaultListing?, save: @escaping (VaultOwner.Draft) -> Void, cancel: @escaping () -> Void) {
        (self.line, self.save, self.cancel) = (line, save, cancel)
        name.stringValue = line?.name ?? ""
        site.stringValue = line?.origins.joined(separator: "\n") ?? "https://"
        let same = line == nil ? "" : "留空就不改"
        for (field, place) in [(username, same), (password, same), (codeKey, line == nil ? "沒有就留空" : same)] { field.placeholderString = place }
        for (field, spoken) in [(name, "名稱"), (site, "網站"), (username, "帳號"), (password, "密碼"), (codeKey, "驗證碼金鑰")] {
            field.setAccessibilityLabel(spoken)
            field.isAutomaticTextCompletionEnabled = false
            field.contentType = nil
            field.allowsEditingTextAttributes = false
            field.translatesAutoresizingMaskIntoConstraints = false
            field.widthAnchor.constraint(equalToConstant: 400).isActive = true
        }
        // One site on each line.
        site.usesSingleLineMode = false
        site.cell?.wraps = true
        site.heightAnchor.constraint(equalToConstant: 60).isActive = true
    }

    func views(enabled: Bool) -> [NSView] {
        let buttons = [
            VaultButton("儲存", "save") { [unowned self] in
                save(.init(name: name.stringValue, sites: site.stringValue, username: username.stringValue, password: password.stringValue, codeKey: codeKey.stringValue))
            },
            VaultButton("取消", "cancel", cancel),
        ]
        for control in buttons + [name, site, username, password, codeKey] as [NSControl] { control.isEnabled = enabled }
        return [VaultText.name(line == nil ? "新增登入項目" : "修改登入項目"),
                VaultText.small("名稱（Agent 看得到，裡面不要有帳號或密碼）"), name,
                VaultText.small("網站（一行一個；Agent 只在網址完全相同的網站填，前面多了 www. 或 login. 就算不同網站）"), site,
                VaultText.small("帳號"), username, VaultText.small("密碼"), password,
                VaultText.small("驗證碼金鑰（網站設定兩步驟驗證時給的那串字；存好後不會再顯示）"), codeKey,
                NSStackView(views: buttons)]
    }
}

/// One item's text in clear. Drawn, not a text field: there is nothing to select, copy, drag, look up or read aloud.
final class VaultSecretView: NSView {
    private let text: NSAttributedString

    init(_ text: String, spoken: String) {
        self.text = NSAttributedString(string: text.isEmpty ? "（沒有）" : text, attributes: [.font: NSFont.monospacedSystemFont(ofSize: 14, weight: .regular), .foregroundColor: NSColor.labelColor])
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        let size = self.text.boundingRect(with: NSSize(width: 400, height: CGFloat.greatestFiniteMagnitude), options: .usesLineFragmentOrigin).integral.size
        widthAnchor.constraint(equalToConstant: 400).isActive = true
        heightAnchor.constraint(equalToConstant: max(size.height, 18)).isActive = true
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
        setAccessibilityLabel(spoken)
    }
    required init?(coder: NSCoder) { nil }

    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) { text.draw(with: bounds, options: .usesLineFragmentOrigin) }
    override func menu(for event: NSEvent) -> NSMenu? { nil }
}

/// The editor of every field that is not hidden: it keeps no history, corrects nothing and gives nothing away.
final class VaultFieldEditor: NSTextView {
    convenience init() {
        self.init(frame: .zero)
        isFieldEditor = true
        isRichText = false
        isContinuousSpellCheckingEnabled = false
        isGrammarCheckingEnabled = false
        isAutomaticSpellingCorrectionEnabled = false
        isAutomaticTextCompletionEnabled = false
        isAutomaticTextReplacementEnabled = false
        isAutomaticQuoteSubstitutionEnabled = false
        isAutomaticDashSubstitutionEnabled = false
        isAutomaticLinkDetectionEnabled = false
        isAutomaticDataDetectionEnabled = false
    }
    /// A text field turns this on when typing starts, so it cannot be turned on here.
    override var allowsUndo: Bool { get { false } set {} }
    override var undoManager: UndoManager? { nil }
    override var writablePasteboardTypes: [NSPasteboard.PasteboardType] { [] }
    override func copy(_ sender: Any?) {}
    override func cut(_ sender: Any?) {}
    override func menu(for event: NSEvent) -> NSMenu? { nil }
    override func quickLook(with event: NSEvent) {}
    override func validRequestor(forSendType sendType: NSPasteboard.PasteboardType?, returnType: NSPasteboard.PasteboardType?) -> Any? { nil }
}

final class VaultButton: NSButton {
    private var run: () -> Void = {}
    convenience init(_ title: String, _ name: String, _ run: @escaping () -> Void) {
        self.init(title: title, target: nil, action: #selector(pressed))
        self.run = run
        target = self
        setAccessibilityIdentifier(name)
    }
    @objc private func pressed() { run() }
}

/// Words that cannot be selected.
enum VaultText {
    static func plain(_ text: String) -> NSTextField {
        let words = NSTextField(wrappingLabelWithString: text)
        words.isSelectable = false
        // As wide as the fields, so that it also fits the smallest window.
        words.preferredMaxLayoutWidth = 400
        return words
    }
    static func name(_ text: String) -> NSTextField { styled(text, .boldSystemFont(ofSize: 14), .labelColor) }
    static func small(_ text: String) -> NSTextField { styled(text, .systemFont(ofSize: 12), .secondaryLabelColor) }

    /// A site as it is compared. One with letters of another alphabet also in those, because they can look like others.
    static func site(_ origin: String) -> NSTextField {
        guard origin.contains("xn--"), let letters = URLComponents(string: origin)?.host.flatMap(VaultIndex.clean), !origin.contains(letters) else { return small(origin) }
        return small(origin + "（含外文字母，畫面上像 \u{2068}" + letters + "\u{2069}；有些字母長得像英文，請確認是你要的網站）")
    }

    private static func styled(_ text: String, _ font: NSFont, _ color: NSColor) -> NSTextField {
        let words = plain(text)
        (words.font, words.textColor) = (font, color)
        return words
    }
}
