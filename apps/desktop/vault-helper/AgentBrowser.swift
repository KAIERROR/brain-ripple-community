import Foundation

/// A running browser: its process and its pipe.
protocol AgentProcess: AnyObject {
    var pid: Int32 { get }
    /// Does the folder still keep the browser from writing down what is in its fields (F-4)?
    var keepsNothing: Bool { get }
    /// Its way to the network.
    var wall: AgentWall { get }
    /// One message to the browser, any thread.
    func write(_ data: Data)
    /// Starts reading. `bytes` answers false when the browser must be closed; `ended` comes once, last.
    func read(_ bytes: @escaping (Data) -> Bool, ended: @escaping () -> Void)
    /// Ends the browser. May be called twice.
    func close()
}

/// Why there is no browser. The app has its own words for each; no path and no system error goes along.
enum AgentRefusal: String, Error {
    case chromeMissing = "chrome_missing", chromeUnusable = "chrome_unusable"
    /// The browser's folder: installing Chrome again would not help.
    case folderUnusable = "profile_unusable"
}

final class AgentBrowser {
    /// `secret_in_page` is the only reason for a stop; the app shows its own words for it (E-10).
    enum State: String { case agent, person, stopped }

    private let start: () -> Result<AgentProcess, AgentRefusal>
    private let items: VaultItemSource
    /// The items for a site, without their passwords (E-3). Asked by the address of the tab's main frame.
    private let list: (String) -> [[String: Any]]
    /// D-2: without the command sandbox the browser's folder is not protected, so nothing is filled or listed.
    private let mayFill: Bool
    private let state: (State) -> Void
    private let now: () -> Date

    private let lock = NSLock()
    private var tabs = AgentTabs()
    private var fuse = AgentFuse()
    private var running: Running?
    /// The browser of a connection that ended, until its process is gone. Nobody is told about it any more.
    private var closing: Running?
    private var tell: ([String: Any]) -> Void = { _ in }
    private var connection = 0
    private var lanes: [String: DispatchQueue] = [:]
    /// `open` and `newTab`, one at a time.
    private let browserLane = DispatchQueue(label: "agent.browser")
    private let lanePool = DispatchQueue(label: "agent.tabs", attributes: .concurrent)
    private var pending = 0
    static let mostPending = 64

    private final class Running {
        let process: AgentProcess
        let pipe: AgentPipe
        var targets: [String: String] = [:] // session → target
        /// Before that, its only page is the one with which the wall is checked.
        var isWalled = false
        /// How each navigation began, by document (E-8).
        var kinds: [String: String] = [:]
        /// Every site seen in a tab's document, its frames included, for the last check.
        var frames: [String: Set<String>] = [:]
        var dialogs: [String: String] = [:] // session → kind of the dialog that is open
        var asking: [String: Bool] = [:]
        /// Frames of another site have sessions of their own, under the session of what they are in. Only for `shows`.
        var inner: [String: [String]] = [:]
        /// Not nil while `newTab` waits to learn which new tab is its own.
        var arriving: [(target: String, session: String)]?
        init(_ process: AgentProcess) {
            self.process = process
            pipe = AgentPipe(write: process.write)
        }
    }

    init(start: @escaping () -> Result<AgentProcess, AgentRefusal>, items: VaultItemSource, list: @escaping (String) -> [[String: Any]], mayFill: Bool,
         state: @escaping (State) -> Void = { _ in }, now: @escaping () -> Date = Date.init) {
        self.start = start
        self.items = items
        self.list = list
        self.mayFill = mayFill
        self.state = state
        self.now = now
    }

    // MARK: The Bridge's connection

    /// A connection began; what is told from now on goes to it. A stop stays (E-10).
    func connected(_ tell: @escaping ([String: Any]) -> Void) {
        lock.withLock { self.tell = tell; connection += 1 }
    }

    /// The connection, or the app, ended (D-4): the browser closes and the clear text is forgotten.
    func disconnected() {
        let process = lock.withLock { () -> AgentProcess? in
            tell = { _ in }
            connection += 1
            fuse.clear()
            // Now, not when the process is gone: the next connection must not reach these tabs.
            if let running { closing = running }
            running = nil
            lanes = [:]
            _ = tabs.browserEnded()
            return closing?.process
        }
        process?.close()
    }

    /// The helper ends: waits until the browser is gone, which `AgentChild` sees to within a few seconds.
    func end() {
        disconnected()
        waitForClosing()
    }
    private func waitForClosing() {
        for _ in 0..<500 where lock.withLock({ closing != nil }) { usleep(10_000) }
    }

    /// `object` is `{"id": number, "request": {…}}`. Returns at once; the answer comes through `tell`.
    func handle(_ object: [String: Any]) {
        let connection = lock.withLock { self.connection }
        guard let number = object["id"] as? Int else { return }
        guard object.count == 2, let body = object["request"] as? [String: Any], let request = AgentRequest.parse(body),
              lock.withLock({
                  guard pending < Self.mostPending else { return false }
                  pending += 1
                  return true
              }) else { return answer(number, nil, connection) }
        lane(for: request).async { [self] in
            switch request {
            case let .fill(body, tab): fill(body, tab, number, connection)
            case .open:
                let (result, refusal) = open()
                answer(number, result, connection, refusal)
            default: answer(number, carryOut(request), connection)
            }
            lock.withLock { pending -= 1 }
        }
    }

    private func lane(for request: AgentRequest) -> DispatchQueue {
        switch request {
        case .status: return lanePool
        case .open, .newTab: return browserLane
        case let .closeTab(tab), let .click(tab, _, _), let .cdp(_, tab, _), let .fill(_, tab), let .items(tab), let .secretField(tab, _, _):
            return lock.withLock {
                // Only tabs that exist get a lane of their own, so made-up names cost nothing.
                guard tabs.tab(tab) != nil else { return lanePool }
                if let lane = lanes[tab] { return lane }
                let lane = DispatchQueue(label: "agent.tab", target: lanePool)
                lanes[tab] = lane
                return lane
            }
        }
    }

    private func answer(_ number: Int, _ result: [String: Any]?, _ connection: Int, _ refusal: AgentRefusal? = nil) {
        lock.withLock { answerLocked(number, result, connection, refusal) }
    }
    private func answerLocked(_ number: Int, _ result: [String: Any]?, _ connection: Int, _ refusal: AgentRefusal? = nil) {
        guard connection == self.connection else { return }
        tell(result.map { ["id": number, "result": $0] } ?? ["id": number, "error": refusal?.rawValue ?? "failed"])
    }

    // MARK: Requests

    private func carryOut(_ request: AgentRequest) -> [String: Any]? {
        switch request {
        // Also while it closes: the Bridge keeps computer use away from this process until it is gone.
        case .status: return ["pid": lock.withLock { (running ?? closing).map { Int($0.process.pid) } } ?? NSNull()]
        case let .newTab(url): return newTab(url)
        case let .closeTab(tab):
            guard let (grant, browser) = granted(.close, tab) else { return nil }
            return browser.pipe.call("Target.closeTarget", ["targetId": grant.target])?["success"] as? Bool == true ? [:] : nil
        case let .click(tab, doc, node): return click(tab, doc, node)
        case let .cdp(command, tab, doc): return forward(command, tab, doc)
        case let .items(tab):
            guard mayFill, let (grant, _) = granted(.items, tab), let url = lock.withLock({ tabs.tab(tab)?.url }) else { return nil }
            let found = list(url)
            return lock.withLock { tabs.holds(grant) } ? ["items": found] : nil
        case let .secretField(tab, doc, node): return secretField(tab, doc, node)
        case .open, .fill: return nil // Their own functions below.
        }
    }

    private func granted(_ use: AgentTabs.Use, _ tab: String, _ doc: Int? = nil) -> (AgentTabs.Grant, Running)? {
        lock.withLock {
            guard let running, let grant = tabs.grant(use, tabID: tab, doc: doc) else { return nil }
            return (grant, running)
        }
    }

    private func open() -> ([String: Any]?, AgentRefusal?) {
        let (existing, quiet) = lock.withLock { () -> (Running?, Bool) in
            let quiet = tabs.stopped || tabs.personUses
            if running != nil, !quiet { send(tabs.relock()) }
            return (running, quiet)
        }
        guard !quiet else { return (nil, nil) }
        if let existing { return (["pid": Int(existing.process.pid)], nil) }
        let connection = lock.withLock { self.connection }
        waitForClosing() // Two browsers cannot use one folder.
        let process: AgentProcess
        switch start() {
        case let .success(started): process = started
        case let .failure(refusal): return (nil, refusal)
        }
        let browser = Running(process)
        browser.pipe.onEvent = { [weak self, weak browser] method, params, session in
            guard let self, let browser else { return }
            self.lock.withLock { self.happened(method, params, session, browser) }
        }
        lock.withLock { running = browser }
        process.read({ browser.pipe.received($0) }, ended: { [weak self] in
            browser.pipe.end()
            guard let self else { return }
            self.lock.withLock {
                if self.closing === browser { self.closing = nil }
                guard self.running === browser else { return }
                self.running = nil
                self.lanes = [:]
                self.send(self.tabs.browserEnded())
            }
        })
        // Pages only: other targets are never asked for anything. A new page waits until it was counted.
        let pages: [String: Any] = ["autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true, "filter": [["type": "page"], ["exclude": true]]]
        guard browser.pipe.call("Browser.setDownloadBehavior", ["behavior": "deny"], seconds: 30) != nil,
              browser.pipe.call("Fetch.enable", ["handleAuthRequests": true]) != nil,
              // Before any other page: with a setting or an argument that Chrome does not follow, there is no browser.
              process.wall.holds(browser.pipe),
              // And nothing of it is connected to anything else.
              process.wall.isClean(),
              lock.withLock({ browser.isWalled = true; return browser.isWalled }),
              browser.pipe.call("Target.setAutoAttach", pages) != nil,
              // The Bridge may have gone while the browser was starting; nobody would close it then.
              lock.withLock({ connection == self.connection && running === browser }) else {
            process.close()
            return (nil, .chromeUnusable)
        }
        return (["pid": Int(process.pid)], nil)
    }

    private func newTab(_ url: String) -> [String: Any]? {
        // Before anything changes: a browser that is connected to anything else ends here.
        guard lock.withLock({ running })?.process.wall.isClean() == true,
              let browser = lock.withLock({ () -> Running? in
            guard let running, !tabs.stopped, !tabs.personUses else { return nil }
            running.arriving = []
            return running
        }) else { return nil }
        // Empty first: the tab is told before its page, and the page's address goes through the same check as any other.
        // There is no window at the start, so each tab brings its own.
        let target = browser.pipe.call("Target.createTarget", ["url": "about:blank", "newWindow": true])?["targetId"] as? String
        let made = lock.withLock { () -> AgentTabs.Tab? in
            let arrived = browser.arriving ?? []
            browser.arriving = nil
            for tab in arrived { attached(tab.target, tab.session, ours: tab.target == target, browser) }
            return target.flatMap { tabs.byTarget[$0] }
        }
        guard let made, made.told else { return nil }
        // The page's process answers first: an address that reaches it while it still starts can end it (measured, Chrome 159).
        guard browser.pipe.call("Runtime.runIfWaitingForDebugger", session: made.session) != nil else { return nil }
        if url != "about:blank" { browser.pipe.post("Page.navigate", ["url": url], session: made.session) }
        return ["tabId": made.id]
    }

    private func forward(_ command: AgentCommand, _ tab: String, _ doc: Int?) -> [String: Any]? {
        let use: AgentTabs.Use
        switch command {
        case let .navigate(url): use = .navigate(url)
        case .focus, .insertText, .key: use = .act
        case .frameTree, .screenshot, .accessibilityTree: use = .read
        }
        guard let (grant, browser) = granted(use, tab, doc) else { return nil }
        if case .navigate = command, !browser.process.wall.isClean() { return nil }
        let message = command.message
        guard let result = browser.pipe.call(message.method, message.params, session: grant.session, seconds: use == .read ? 20 : 45) else { return nil }
        if case .frameTree = command { askTitle(grant.target, browser) } // The Bridge starts every read with this one.
        switch command {
        // Rule 8: that it was done or not, never the browser's words about it, nor that it was a download.
        case .navigate: return result["errorText"] == nil ? [:] : nil
        case .focus, .insertText, .key: return [:]
        case .frameTree: return lock.withLock { tabs.holds(grant) } ? (result["frameTree"] as? [String: Any]).map { ["frameTree": Self.ids($0)] } : nil
        case .screenshot:
            // F-6: a picture cannot be compared, so the text of what it shows is. Also in a tab that was never filled:
            // the site can show the code in a window it opens.
            var nodes: [Any] = []
            if lock.withLock({ tabs.isSealed(grant.target) && fuse.isArmed(now: now()) || fuse.watches(sites(grant.target), now: now()) }) {
                guard let shown = shows(grant.session, browser) else { return nil }
                nodes = shown
            }
            return lock.withLock {
                guard tabs.holds(grant) else { return nil }
                guard !fuse.hits(nodes, frames: sites(grant.target), now: now()) else { blow(); return nil }
                return (result["data"] as? String).map { ["data": $0] }
            }
        case .accessibilityTree:
            guard let nodes = result["nodes"] as? [[String: Any]] else { return nil }
            return lock.withLock {
                guard tabs.holds(grant) else { return nil }
                guard !fuse.hits(nodes, frames: sites(grant.target), now: now()) else { blow(); return nil }
                return ["nodes": nodes]
            }
        }
    }

    /// The browser tells a new title only together with other news (measured, Chrome 159), so it is asked for: when a
    /// page is there, and before it is read.
    private func askTitle(_ target: String, _ browser: Running) {
        let info = browser.pipe.call("Target.getTargetInfo", ["targetId": target])?["targetInfo"] as? [String: Any]
        guard let url = info?["url"] as? String, let title = info?["title"] as? String else { return }
        lock.withLock { if running === browser { send(tabs.titled(target: target, url: url, title: title)) } }
    }

    private func newsOfTitle(_ target: String, _ browser: Running) {
        guard browser.asking[target] == nil else { browser.asking[target] = true; return }
        browser.asking[target] = false
        lanePool.async { [self] in
            askTitle(target, browser)
            lock.withLock { if browser.asking.removeValue(forKey: target) == true { newsOfTitle(target, browser) } }
        }
    }

    /// The text of every frame in the tab, those of other sites too. Only to compare; it goes nowhere.
    /// nil when any of them cannot be read.
    private func shows(_ session: String, _ browser: Running) -> [Any]? {
        func ids(_ tree: [String: Any]) -> [String] {
            [(tree["frame"] as? [String: Any])?["id"] as? String].compactMap { $0 } + (tree["childFrames"] as? [[String: Any]] ?? []).flatMap(ids)
        }
        // Frames that run elsewhere get a session for as long as this takes, one level at a time.
        let frames: [String: Any] = ["autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true, "filter": [["type": "iframe"], ["exclude": true]]]
        defer {
            browser.pipe.post("Target.setAutoAttach", ["autoAttach": false, "waitForDebuggerOnStart": false, "flatten": true], session: session)
            lock.withLock { browser.inner = browser.inner.filter { $0.key != session } }
        }
        var found: [Any] = []
        var waiting = [session]
        while let next = waiting.popLast() {
            guard found.count < Self.mostFrames, let tree = browser.pipe.call("Page.getFrameTree", [:], session: next)?["frameTree"] as? [String: Any],
                  browser.pipe.call("Target.setAutoAttach", frames, session: next) != nil else { return nil }
            for frame in ids(tree) {
                guard let nodes = browser.pipe.call("Accessibility.getFullAXTree", ["frameId": frame], session: next, seconds: 20)?["nodes"] else { return nil }
                found.append(nodes)
            }
            waiting += lock.withLock { browser.inner[next] ?? [] }
        }
        return found
    }
    private static let mostFrames = 200

    /// Frame numbers only. The addresses stay here, so there is nothing in them to check (E-13).
    private static func ids(_ tree: [String: Any]) -> [String: Any] {
        var result: [String: Any] = ["frame": ["id": (tree["frame"] as? [String: Any])?["id"] as? String ?? ""]]
        if let children = tree["childFrames"] as? [[String: Any]] { result["childFrames"] = children.map(ids) }
        return result
    }

    /// Presses and releases the middle of an element. The answer says only that it was done.
    private func click(_ tab: String, _ doc: Int, _ node: Int) -> [String: Any]? {
        guard let (grant, browser) = granted(.click, tab, doc) else { return nil }
        let call = { (method: String, params: [String: Any]) in browser.pipe.call(method, params, session: grant.session) }
        guard call("DOM.scrollIntoViewIfNeeded", ["backendNodeId": node]) != nil,
              let quads = call("DOM.getContentQuads", ["backendNodeId": node])?["quads"] as? [[Double]],
              let middle = quads.lazy.compactMap(Self.middle).first,
              // E-12 again: the page may have changed while the element was looked up.
              lock.withLock({ tabs.holds(grant) }) else { return nil }
        let mouse: [String: Any] = ["x": middle.x, "y": middle.y, "button": "left", "clickCount": 1]
        let pressed = call("Input.dispatchMouseEvent", mouse.merging(["type": "mousePressed"]) { $1 })
        let released = call("Input.dispatchMouseEvent", mouse.merging(["type": "mouseReleased"]) { $1 })
        return pressed != nil && released != nil ? [:] : nil
    }

    /// Does the page mark this element as a field for a password, a one-time code or a payment card? The answer is yes or no:
    /// what the page wrote on the element stays here.
    private func secretField(_ tab: String, _ doc: Int, _ node: Int) -> [String: Any]? {
        guard let (grant, browser) = granted(.act, tab, doc),
              let element = browser.pipe.call("DOM.describeNode", ["backendNodeId": node], session: grant.session)?["node"] as? [String: Any],
              let attributes = element["attributes"] as? [String],
              lock.withLock({ tabs.holds(grant) }) else { return nil }
        return ["secret": Self.isSecret(attributes)]
    }

    /// `attributes`: name, value, name, value, as DevTools lists them. HTML compares both of these values without case.
    private static func isSecret(_ attributes: [String]) -> Bool {
        stride(from: 0, to: attributes.count - 1, by: 2).contains { at in
            let value = attributes[at + 1].lowercased()
            switch attributes[at].lowercased() {
            case "type": return value == "password"
            case "autocomplete": return value.split(whereSeparator: \.isWhitespace).contains { $0.hasPrefix("cc-") || ["one-time-code", "current-password", "new-password"].contains($0) }
            default: return false
            }
        }
    }

    private static func middle(_ quad: [Double]) -> (x: Double, y: Double)? {
        guard quad.count == 8 else { return nil }
        let x = stride(from: 0, to: 8, by: 2).map { quad[$0] }, y = stride(from: 1, to: 8, by: 2).map { quad[$0] }
        guard x.max()! - x.min()! >= 1, y.max()! - y.min()! >= 1 else { return nil }
        return (x.reduce(0, +) / 4, y.reduce(0, +) / 4)
    }

    /// The answer first, then the documents the fill caused (E-7).
    private func fill(_ body: Data, _ tab: String, _ number: Int, _ connection: Int) {
        let outcome: VaultFillOutcome
        var target: String?
        if let request = VaultFillRequest.parse(body), let doc = AgentFill.parts(request.fieldRef)?.doc {
            if mayFill, let (grant, browser) = granted(.fill, tab, doc) {
                target = grant.target
                lock.withLock { tabs.fillBegins(target: grant.target) }
                let page = AgentFill(doc: doc, items: items,
                                     call: { browser.pipe.call($0, $1, session: grant.session) },
                                     current: { [self] in lock.withLock { tabs.tab(tab)?.doc } },
                                     lock: { [self] in browser.process.keepsNothing && lock.withLock { tabs.lock(target: grant.target, doc: doc) } },
                                     arm: { [self] text, field, origins, until in lock.withLock { if connection == self.connection { fuse.arm(text, field: field, origins: origins, until: until) } } },
                                     now: now)
                outcome = VaultFiller(items: page, page: page, now: now).fill(request)
            } else { outcome = .fieldGone }
        } else { outcome = .badRequest }
        lock.withLock {
            answerLocked(number, ["outcome": outcome.rawValue], connection)
            if let target { send(tabs.fillEnds(target: target)) }
        }
    }

    // MARK: The desktop app (never the Bridge)

    /// A person begins to use the browser: nothing is forwarded until `handBack`.
    func takeOver() {
        lock.withLock {
            tabs.takeOver()
            if let running { for session in running.targets.keys { fileDialogs(byPerson: true, session, running) } }
            state(.person)
        }
    }

    /// A person gave it back: every tab locked and under a new name; a stop ends.
    func handBack() {
        lock.withLock {
            if let running {
                for (session, kind) in running.dialogs { dismiss(kind, session, running) }
                for session in running.targets.keys { fileDialogs(byPerson: false, session, running) }
            }
            send(tabs.handBack())
            state(.agent)
        }
    }

    // MARK: From the browser. All of it under the lock, on the reading thread: nothing here may wait.

    private func happened(_ method: String, _ params: [String: Any], _ session: String?, _ browser: Running) {
        guard running === browser else { return }
        if session == nil { return targetEvent(method, params, browser) }
        guard let session else { return }
        if method == "Target.attachedToTarget" {
            if let inner = params["sessionId"] as? String { browser.inner[session, default: []].append(inner) }
            return
        }
        guard let target = browser.targets[session] else { return }
        let frame = params["frame"] as? [String: Any]
        switch method {
        case "Page.frameStartedNavigating":
            guard let loader = params["loaderId"] as? String else { return }
            if browser.kinds.count > 2000 { browser.kinds = [:] } // Not known any more: such a document opens nothing.
            browser.kinds[loader] = params["navigationType"] as? String
            // A frame of another site runs elsewhere and shows up only here.
            guard params["frameId"] as? String == target else { return note(params["url"], target, browser) }
            // Within one document nothing is filled back in; everything else but a new page may do that.
            if !["differentDocument", "sameDocument", "historySameDocument"].contains(params["navigationType"] as? String) { send(tabs.returns(target: target)) }
        case "Page.frameNavigated":
            guard let frame, let loader = frame["loaderId"] as? String, let url = frame["url"] as? String else { return }
            guard frame["parentId"] == nil else { return note(url, target, browser) }
            browser.frames[target] = []
            note(url, target, browser)
            let opens = browser.kinds.removeValue(forKey: loader) == "differentDocument" && frame["unreachableUrl"] == nil
                && params["type"] as? String != "BackForwardCacheRestore"
            let whole = url + (frame["urlFragment"] as? String ?? "")
            send(tabs.navigated(target: target, loader: loader, url: whole, opens: opens))
        case "Page.navigatedWithinDocument":
            guard params["frameId"] as? String == target, let url = params["url"] as? String else { return }
            send(tabs.moved(target: target, url: url))
        case "Page.domContentEventFired", "Page.loadEventFired": newsOfTitle(target, browser)
        case "Page.javascriptDialogOpening":
            let kind = params["type"] as? String ?? ""
            browser.dialogs[session] = kind
            // E-11: what it says goes nowhere. During a person's turn it is theirs.
            if !tabs.personUses { dismiss(kind, session, browser) }
        case "Page.javascriptDialogClosed": browser.dialogs[session] = nil
        // A page whose process ended answers nothing more: without this, every request waits for its time limit.
        case "Inspector.targetCrashed": browser.pipe.post("Target.closeTarget", ["targetId": target])
        default: break
        }
    }

    private func targetEvent(_ method: String, _ params: [String: Any], _ browser: Running) {
        let info = params["targetInfo"] as? [String: Any]
        switch method {
        case "Target.attachedToTarget":
            guard browser.isWalled, let session = params["sessionId"] as? String, let target = info?["targetId"] as? String, info?["type"] as? String == "page" else { return }
            if browser.arriving != nil { browser.arriving?.append((target, session)) } else { attached(target, session, ours: false, browser) }
        case "Target.detachedFromTarget":
            guard let session = params["sessionId"] as? String else { return }
            browser.arriving?.removeAll { $0.session == session }
            guard let target = browser.targets.removeValue(forKey: session) else { return }
            browser.frames[target] = nil
            browser.dialogs[session] = nil
            if let id = tabs.byTarget[target]?.id { lanes[id] = nil }
            send(tabs.closed(target: target))
        // E-11, also during a person's turn and after a stop. What was asked for goes nowhere: only the wall has an answer, for itself.
        case "Fetch.requestPaused":
            guard let request = params["requestId"] as? String else { return }
            browser.pipe.post("Fetch.continueRequest", ["requestId": request])
        case "Fetch.authRequired":
            guard let request = params["requestId"] as? String else { return }
            browser.pipe.post("Fetch.continueWithAuth", ["requestId": request, "authChallengeResponse": browser.process.wall.answer(params)])
        default: break
        }
    }

    private func attached(_ target: String, _ session: String, ours: Bool, _ browser: Running) {
        browser.targets[session] = target
        browser.frames[target] = []
        send(tabs.attached(target: target, session: session, loader: "", url: "about:blank", ours: ours))
        browser.pipe.post("Page.enable", session: session)
        browser.pipe.post("Inspector.enable", session: session)
        fileDialogs(byPerson: tabs.personUses, session, browser)
        // A page in the background still takes a click and a screenshot.
        browser.pipe.post("Emulation.setFocusEmulationEnabled", ["enabled": true], session: session)
        browser.pipe.post("Runtime.runIfWaitingForDebugger", session: session)
    }

    /// The Agent does not upload (D-3): a page that asks for a file gets no window, unless a person is there.
    private func fileDialogs(byPerson: Bool, _ session: String, _ browser: Running) {
        browser.pipe.post("Page.setInterceptFileChooserDialog", ["enabled": !byPerson], session: session)
    }

    private func dismiss(_ kind: String, _ session: String, _ browser: Running) {
        browser.dialogs[session] = nil
        browser.pipe.post("Page.handleJavaScriptDialog", ["accept": kind == "beforeunload"], session: session)
    }

    /// A `blob:` address is a page that a site made itself, with the site's address in it: it is compared like the site.
    private func note(_ url: Any?, _ target: String, _ browser: Running) {
        guard let url = url as? String, let site = VaultOrigin(frameURL: url.hasPrefix("blob:") ? String(url.dropFirst(5)) : url) else { return }
        browser.frames[target, default: []].insert(site.description)
    }

    private func sites(_ target: String) -> [String] { running.map { Array($0.frames[target] ?? []) } ?? [] }

    /// E-13: an address or a title may carry a secret too. Then it is not told, and everything stops.
    private func send(_ events: [AgentEvent]) {
        for event in events {
            switch event {
            case let .tab(id, _, _, url, title), let .document(id, _, url, title):
                guard let target = tabs.tab(id)?.target else { continue }
                guard !fuse.hits([url, title], frames: sites(target), now: now()) else { return blow() }
            case .gone, .lockAll: break
            }
            tell(event.object)
        }
    }

    private func blow() {
        let events = tabs.stop()
        guard !events.isEmpty else { return }
        events.forEach { tell($0.object) }
        state(.stopped)
    }
}
