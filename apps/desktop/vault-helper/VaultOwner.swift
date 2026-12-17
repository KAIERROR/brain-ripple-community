import Foundation
import Security

/// What the person can do with their logins in their own window, apart from its drawing. Seeing a password,
/// changing an item and deleting one each ask again who is there, and only then is the item read from the Keychain.
/// Everything here runs on the main thread.
final class VaultOwner {
    enum Action: String { case add, view, change, delete }
    enum Result: String { case done, cancelled, failed }

    /// Every sentence the window can say. Fixed: none holds what was typed, nor what the system answered.
    enum Say: String {
        case unreadable = "現在讀不到你的登入項目。資料沒有變動，請關掉視窗後再試一次。"
        case notConfirmed = "沒有確認是你本人，所以什麼都沒做。"
        case gone = "讀不到這個項目。請關掉視窗後再試一次。"
        case badSite = "網站要用 https:// 開頭，只寫到網站名稱，例如 https://example.com，後面不要接 /login 這類字，一行一個。不能用 IP 位址或 localhost。網址裡有中文或其他外文字母時，那一段要改填 xn-- 開頭的代碼。"
        case badName = "請取一個 60 字以內的名稱，裡面不要有帳號、密碼或驗證碼金鑰。"
        case nameTaken = "同一個網站已經有這個名稱了，請換一個。"
        case badCode = "驗證碼金鑰不對。請貼上網站給的那串英文字母和數字。"
        case noPassword = "請輸入密碼。"
        case saved = "已儲存。"
        case notSaved = "沒有儲存成功，請再試一次。"
        case deleted = "已刪除。"
        case notDeleted = "還沒刪完，請再試一次。"
    }

    /// What was typed. For a change, an empty account, password or code key means: keep the one there is. The old ones
    /// are never put into the form.
    struct Draft {
        var name = "", sites = "", username = "", password = "", codeKey = ""
    }

    /// The one item in clear, for a short time.
    struct Shown: Equatable { let id: UUID, username: String, password: String }

    static let longestShown: TimeInterval = 30
    /// The system's own question takes the focus; the window must be in front again within this time.
    static let longestWait: TimeInterval = 5

    private let vault: VaultKeychain
    private let lockFile: String
    private let confirm: VaultConfirming
    private let now: () -> Date
    private let later: (TimeInterval, @escaping () -> Void) -> Void
    private let record: (Action, UUID, Result) -> Void
    /// Is the window the one the person is typing in right now?
    var isFront: () -> Bool = { false }
    /// Something to draw again.
    var changed: () -> Void = {}

    private(set) var lines: [VaultListing] = []
    private(set) var say: Say?
    private(set) var shown: Shown?
    /// Did anything change in the vault? The app hears this one fact when the window closes.
    private(set) var hasChanged = false
    private var asking: (number: UUID, action: Action, id: UUID)?
    private var waiting: (id: UUID, until: Date)?
    private var showing = UUID()
    /// Is the vault in order? Until then nothing is shown and nothing is saved.
    private var isOpen = false

    var isAsking: Bool { asking != nil }

    init(vault: VaultKeychain, lockFile: String, confirm: VaultConfirming, now: @escaping () -> Date = Date.init,
         later: @escaping (TimeInterval, @escaping () -> Void) -> Void = { DispatchQueue.main.asyncAfter(deadline: .now() + $0, execute: $1) },
         record: @escaping (Action, UUID, Result) -> Void) {
        (self.vault, self.lockFile, self.confirm, self.now, self.later, self.record) = (vault, lockFile, confirm, now, later, record)
    }

    /// The list as it is now: names, sites and whether there is a code. No item is opened for it.
    func open() {
        isOpen = VaultIndex.tidy(lockFile: lockFile, wait: 1, numbers: vault.numbers, read: vault.read, store: store, remove: vault.delete, look: vault.look)
        refresh()
    }

    func add(_ draft: Draft) -> Bool {
        guard asking == nil else { return false }
        guard isOpen else { return refuse(.unreadable) }
        hide()
        guard let origins = check(draft) else { return false }
        guard !draft.password.isEmpty else { return refuse(.noPassword) }
        let item = VaultLoginItem(origins: origins, username: draft.username, password: draft.password, totp: Self.seed(draft.codeKey))
        return save(item, draft.name, UUID(), .add)
    }

    /// Also when only the sites change: the same password would then go to another site.
    func change(_ id: UUID, _ draft: Draft, _ done: @escaping () -> Void = {}) {
        guard asking == nil, let origins = check(draft) else { return }
        confirmed(.change, id) { [self] in
            guard let old = item(id) else { say = .gone; record(.change, id, .failed); return }
            let item = VaultLoginItem(origins: origins, username: draft.username.isEmpty ? old.username : draft.username,
                                      password: draft.password.isEmpty ? old.password : draft.password, totp: Self.seed(draft.codeKey) ?? old.totp)
            if save(item, draft.name, id, .change) { done() }
        }
    }

    func view(_ id: UUID) {
        confirmed(.view, id) { [self] in
            waiting = (id, now().addingTimeInterval(Self.longestWait))
            cameFront()
        }
    }

    func delete(_ id: UUID) {
        confirmed(.delete, id) { [self] in
            let gone = VaultIndex.delete(id, lockFile: lockFile, wait: 1, read: vault.read, store: store, remove: vault.delete, look: vault.look)
            hasChanged = true
            say = gone ? .deleted : .notDeleted
            record(.delete, id, gone ? .done : .failed)
            refresh()
        }
    }

    /// The window has the focus, at first or again: an item waiting for it is read now, not before.
    func cameFront() {
        guard let wait = waiting else { return }
        guard now() < wait.until else { return drop() }
        guard isFront() else { return }
        waiting = nil
        guard let item = item(wait.id) else { say = .gone; record(.view, wait.id, .failed); changed(); return }
        shown = Shown(id: wait.id, username: item.username, password: item.password)
        record(.view, wait.id, .done)
        let number = UUID()
        showing = number
        later(Self.longestShown) { [weak self] in
            if self?.showing == number { self?.hide() }
        }
        changed()
    }

    /// The focus went elsewhere. The system's question takes it too, but then nothing is shown yet.
    func lostFront() { if shown != nil { hide() } }

    func hide() {
        shown = nil
        showing = UUID()
        changed()
    }

    /// The screen is locked, the Mac sleeps, another user comes, or the window closes: nothing is shown, and a question
    /// answered after this does nothing.
    func leave() {
        if let asked = asking {
            asking = nil
            confirm.cancel()
            record(asked.action, asked.id, .cancelled)
        }
        drop()
        hide()
    }

    private func drop() {
        if let wait = waiting { record(.view, wait.id, .cancelled) }
        waiting = nil
    }

    /// One question, one item, one action.
    private func confirmed(_ action: Action, _ id: UUID, _ then: @escaping () -> Void) {
        guard asking == nil, lines.contains(where: { $0.itemID == id }) else { return }
        drop()
        hide()
        say = nil
        let number = UUID()
        asking = (number, action, id)
        changed()
        confirm.ask(action) { [weak self] yes in
            guard let self, asking?.number == number else { return }
            asking = nil
            if yes { then() } else { say = .notConfirmed; record(action, id, .cancelled) }
            changed()
        }
    }

    /// The sites as they are stored, or nil after saying what is wrong.
    private func check(_ draft: Draft) -> [String]? {
        say = nil
        let origins = draft.sites.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.map { VaultOrigin(origin: $0) }
        let websites = origins.compactMap { $0 }.filter(\.isWebsite).map(\.description)
        guard VaultIndex.clean(draft.name) != nil else { _ = refuse(.badName); return nil }
        guard !websites.isEmpty, websites.count == origins.count else { _ = refuse(.badSite); return nil }
        guard draft.codeKey.isEmpty || Self.seed(draft.codeKey) != nil else { _ = refuse(.badCode); return nil }
        return websites
    }

    private func refuse(_ why: Say) -> Bool { say = why; changed(); return false }

    private static func seed(_ text: String) -> VaultLoginItem.TOTPSeed? {
        let key = text.filter { !$0.isWhitespace && $0 != "-" }.uppercased()
        guard let bytes = VaultTOTP.base32(key), !bytes.isEmpty else { return nil }
        return .init(secret: key)
    }

    private func save(_ item: VaultLoginItem, _ name: String, _ id: UUID, _ action: Action) -> Bool {
        let saved = VaultIndex.save(item, name: name, id: id, lockFile: lockFile, wait: 1, read: vault.read, store: store)
        switch saved {
        case .saved: (say, hasChanged) = (.saved, true)
        case .badItem: say = .badSite
        case .badName: say = .badName
        case .nameTaken: say = .nameTaken
        case .failed: (say, hasChanged) = (.notSaved, true)
        }
        record(action, id, saved == .saved ? .done : .failed)
        refresh()
        return saved == .saved
    }

    private func refresh() {
        if isOpen, let now = VaultIndex.saved(vault.read(VaultIndex.number)) { lines = now.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending } } else {
            lines = []
            say = .unreadable
        }
        changed()
    }

    private func item(_ id: UUID) -> VaultLoginItem? { vault.load(id).flatMap { try? JSONDecoder().decode(VaultLoginItem.self, from: $0) } }
    private func store(_ data: Data, _ id: UUID) -> OSStatus { vault.store(data, id: id) }
}
