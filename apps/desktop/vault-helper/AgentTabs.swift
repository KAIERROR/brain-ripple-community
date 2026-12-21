import Foundation

/// What the Bridge is told unasked. A locked tab says only that it is there: no address, no title.
enum AgentEvent: Equatable {
    case tab(id: String, doc: Int, locked: Bool, url: String, title: String)
    case document(id: String, doc: Int, url: String, title: String)
    case gone(id: String)
    case lockAll

    var object: [String: Any] {
        switch self {
        case let .tab(id, doc, locked, url, title):
            return ["event": "tab", "tabId": id, "docId": doc, "locked": locked, "url": url, "title": title]
        case let .document(id, doc, url, title): return ["event": "document", "tabId": id, "docId": doc, "url": url, "title": title]
        case let .gone(id): return ["event": "gone", "tabId": id]
        case .lockAll: return ["event": "lock_all"]
        }
    }
}

struct AgentTabs {
    struct Tab {
        var id: String
        let target: String
        let session: String
        var doc: Int
        var url: String
        var title: String
        var locked: Bool
        /// Was it ever locked? Then an old document may hold what was typed.
        var sealed: Bool
        /// Opened by a page and still without a document of its own (F-2).
        var fresh: Bool
        /// Locked because it began to go back or reload (F-1). What it then shows is told, once.
        var returning = false
        /// Does the Bridge know this tab under `id`?
        var told: Bool
        /// Goes up with every lock and every document: a read that began before is dropped.
        var epoch = 0
        /// Documents this tab has shown: the same one again is never a new page (E-7).
        var seen: [String]
        /// Not nil while a fill runs: its documents wait until the fill was answered (E-7).
        var held: [Arrival]?
        var unsaid = false
    }

    struct Arrival { let doc: Int; let url: String; let opens: Bool }

    /// What a request was allowed on; checked again before its answer leaves.
    struct Grant: Equatable { let target: String; let session: String; let doc: Int; let epoch: Int; let locked: Bool }

    enum Use: Equatable { case read, act, navigate(String), click, fill, close, items }

    private(set) var byTarget: [String: Tab] = [:]
    private(set) var personUses = false
    private(set) var stopped = false
    private var lastDoc = 0
    private var lastTab = 0
    private var quiet: Bool { personUses || stopped }

    private mutating func nextDoc() -> Int { lastDoc += 1; return lastDoc }
    private mutating func nextTab() -> String { lastTab += 1; return "t\(lastTab)" }

    func tab(_ id: String) -> Tab? { byTarget.values.first { $0.id == id } }
    private var ordered: [Tab] { byTarget.values.sorted { $0.doc < $1.doc } }

    // MARK: From the browser

    /// `ours`: opened by `newTab`. Any other tab starts locked while some tab is (E-6): who opened it cannot
    /// be relied on (`noopener`).
    mutating func attached(target: String, session: String, loader: String, url: String, ours: Bool) -> [AgentEvent] {
        guard byTarget[target] == nil else { return [] }
        let locked = stopped || (!ours && byTarget.values.contains(where: \.locked))
        var tab = Tab(id: nextTab(), target: target, session: session, doc: nextDoc(), url: url, title: "",
                      locked: locked, sealed: locked, fresh: !ours, told: false, seen: [loader])
        tab.told = !quiet
        byTarget[target] = tab
        return quiet ? [] : [Self.announce(tab)]
    }

    /// F-1: the main frame begins to go back, forward, reload, or somewhere of a kind that is not known. In a tab that
    /// was ever locked, nothing that is under way or asked for now may still be answered: waiting for the new
    /// document would be too late. If it never comes, the tab stays locked.
    mutating func returns(target: String) -> [AgentEvent] {
        guard var tab = byTarget[target], tab.sealed || tab.fresh else { return [] }
        let news = !tab.locked && !quiet && tab.held == nil
        tab.returning = tab.returning || !tab.locked
        tab.locked = true
        tab.sealed = true
        tab.epoch += 1
        byTarget[target] = tab
        return news ? [Self.announce(tab)] : []
    }

    /// The main frame shows another document. `opens`: the browser said it is a different document, loaded
    /// anew, from the web, without an error.
    mutating func navigated(target: String, loader: String, url: String, opens: Bool) -> [AgentEvent] {
        guard var tab = byTarget[target] else { return [] }
        let arrival = Arrival(doc: nextDoc(), url: url, opens: opens && AgentURL.isWeb(url) && !tab.seen.contains(loader))
        tab.seen = tab.seen.suffix(499) + [loader]
        // A tab that was closed and opened again may have been filled by anyone (F-2).
        if tab.fresh && !opens || Self.hasNoSite(url) { tab.sealed = true }
        tab.fresh = false
        tab.doc = arrival.doc
        tab.url = url
        tab.title = ""
        tab.unsaid = false
        tab.epoch += 1
        let waits = tab.held != nil
        if waits { tab.held?.append(arrival) }
        byTarget[target] = tab
        return waits ? [] : settle(target, arrival)
    }

    /// Empty, or made by a page in a sandbox: another page may write into it, and its address does not say which site
    /// that is. The last check has nothing to compare with, so the tab locks until it shows a web page.
    private static func hasNoSite(_ url: String) -> Bool { url.hasPrefix("about:") || url.hasPrefix("blob:null") }

    private mutating func settle(_ target: String, _ arrival: Arrival) -> [AgentEvent] {
        guard !quiet, var tab = byTarget[target] else { return [] }
        defer { byTarget[target] = tab }
        let returning = tab.returning
        tab.returning = false
        if arrival.opens { tab.locked = false } else if tab.locked, !returning { return [] } else if tab.sealed {
            tab.locked = true
            tab.epoch += 1
            return [Self.announce(tab)]
        }
        return [.document(id: tab.id, doc: arrival.doc, url: arrival.url, title: "")]
    }

    /// `pushState` or `#…`: the same document, so the number stays and a lock stays.
    mutating func moved(target: String, url: String) -> [AgentEvent] {
        guard var tab = byTarget[target], !tab.fresh, tab.url != url else { return [] }
        tab.url = url
        tab.unsaid = tab.held != nil
        byTarget[target] = tab
        return tab.locked || tab.held != nil || quiet ? [] : [Self.announce(tab)]
    }

    /// The title belongs to `url`. The browser may already name the page it is going to: that one is not told.
    mutating func titled(target: String, url: String, title: String) -> [AgentEvent] {
        guard var tab = byTarget[target], !tab.fresh, tab.url == url, tab.title != title else { return [] }
        tab.title = title
        tab.unsaid = tab.held != nil
        byTarget[target] = tab
        return tab.locked || tab.held != nil || quiet ? [] : [Self.announce(tab)]
    }

    mutating func closed(target: String) -> [AgentEvent] {
        guard let tab = byTarget.removeValue(forKey: target), tab.told else { return [] }
        return [.gone(id: tab.id)]
    }

    // MARK: From the Bridge

    /// May this be done in this tab now? `doc` is the document it was meant for (E-12).
    func grant(_ use: Use, tabID: String, doc: Int? = nil) -> Grant? {
        guard !personUses, let tab = tab(tabID), tab.told, doc == nil || doc == tab.doc else { return nil }
        if use != .close {
            guard !stopped else { return nil }
            if tab.locked || tab.fresh {
                switch use {
                case .click, .fill: break
                case let .navigate(url): guard AgentURL.isWeb(url) else { return nil }
                case .read, .act, .items, .close: return nil
                }
            }
        }
        return Grant(target: tab.target, session: tab.session, doc: tab.doc, epoch: tab.epoch, locked: tab.locked)
    }

    /// Is it still the same document, with no lock since? A read or a list answers only then.
    func holds(_ grant: Grant) -> Bool {
        guard !quiet, let tab = byTarget[grant.target] else { return false }
        return tab.epoch == grant.epoch && tab.doc == grant.doc && tab.locked == grant.locked
    }

    /// `open` on a browser that already runs: whoever connects does not know what was typed there (E-5).
    mutating func relock() -> [AgentEvent] {
        guard !quiet else { return [] }
        lockEach()
        for tab in ordered { byTarget[tab.target]?.told = true }
        return ordered.map(Self.announce)
    }

    /// Was the tab ever locked? Then a picture of it is compared too (F-6).
    func isSealed(_ target: String) -> Bool { byTarget[target]?.sealed ?? true }

    mutating func fillBegins(target: String) { byTarget[target]?.held = [] }

    /// Before a password or a code is written (D-5). False when the tab is no longer on that document.
    mutating func lock(target: String, doc: Int) -> Bool {
        guard !quiet, var tab = byTarget[target], tab.doc == doc else { return false }
        tab.locked = true
        tab.sealed = true
        tab.epoch += 1
        byTarget[target] = tab
        return true
    }

    mutating func fillEnds(target: String) -> [AgentEvent] {
        guard let held = byTarget[target]?.held else { return [] }
        byTarget[target]?.held = nil
        let told = held.flatMap { settle(target, $0) }
        guard let tab = byTarget[target], tab.unsaid else { return told }
        byTarget[target]?.unsaid = false
        return tab.locked || quiet ? told : told + [Self.announce(tab)]
    }

    // MARK: From the desktop app, and the last check

    /// D-7, E-10: the last check found a secret. Closes everything until a person gives the browser back.
    mutating func stop() -> [AgentEvent] {
        guard !stopped else { return [] }
        stopped = true
        lockEach()
        return [.lockAll]
    }

    mutating func takeOver() { personUses = true }

    /// Every tab counts as filled, under a new name (E-9), so nothing the Bridge knew from before still points at one.
    mutating func handBack() -> [AgentEvent] {
        guard quiet else { return [] }
        personUses = false
        stopped = false
        lockEach()
        let gone = ordered.filter(\.told).map { AgentEvent.gone(id: $0.id) }
        let tabs = ordered.map { old -> AgentEvent in
            var tab = old
            tab.id = nextTab()
            tab.told = true
            byTarget[tab.target] = tab
            return Self.announce(tab)
        }
        return gone + tabs + [.lockAll]
    }

    /// The browser ended. The numbers go on: they are never used twice while this process lives.
    mutating func browserEnded() -> [AgentEvent] {
        let gone = ordered.filter(\.told).map { AgentEvent.gone(id: $0.id) }
        byTarget = [:]
        return gone
    }

    private mutating func lockEach() {
        for target in byTarget.keys {
            byTarget[target]?.locked = true
            byTarget[target]?.sealed = true
            byTarget[target]?.epoch += 1
            // A page that came during a fill still under way would open the tab when that fill ends (E-9).
            if byTarget[target]?.held != nil { byTarget[target]?.held = [] }
        }
    }

    private static func announce(_ tab: Tab) -> AgentEvent {
        .tab(id: tab.id, doc: tab.doc, locked: tab.locked, url: tab.locked ? "" : tab.url, title: tab.locked ? "" : tab.title)
    }
}
