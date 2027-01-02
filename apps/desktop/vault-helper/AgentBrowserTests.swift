import Foundation
import JavaScriptCore

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}
/// Waits for something another thread does; the limit is only reached when it fails.
private func soon(_ what: () -> Bool) -> Bool {
    for _ in 0..<1000 { if what() { return true }; usleep(5000) }
    return what()
}
/// A value that the test sets while a queue may be reading it.
@propertyWrapper
private final class Guarded<Value> {
    private let lock = NSLock()
    private var value: Value
    init(wrappedValue: Value) { value = wrappedValue }
    var wrappedValue: Value {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}

private let form = "https://login.example.test/"
private let home = "https://login.example.test/home"
private let password = "Fake-pw-\"0001\"&密"
private let itemID = UUID(uuidString: "00000000-0000-4000-8000-000000000001")!

// Made once: the same item is the same bytes each time it is read.
private let login = try? JSONEncoder().encode(VaultLoginItem(origins: ["https://login.example.test"], username: "someone", password: password,
                                                             totp: .init(secret: "JBSWY3DPEHPK3PXP")))
private struct Items: VaultItemSource {
    func load(_ id: UUID) -> Data? { id == itemID ? login : nil }
}

/// Its way out: takes the browser or not, and has an answer for its own question only.
private final class Wall: AgentWall {
    var takes = true
    /// What the browser is connected to: the wall alone, or not.
    var clean = true
    /// While the browser is checked.
    var during: () -> Void = {}
    func holds(_ pipe: AgentPipe) -> Bool {
        let answered = pipe.call("Test.wall") != nil
        during()
        return answered && takes
    }
    func answer(_ params: [String: Any]) -> [String: String] {
        (params["authChallenge"] as? [String: Any])?["source"] as? String == "Proxy" ? ["response": "ProvideCredentials", "password": "wall-canary"] : ["response": "CancelAuth"]
    }
    func isClean() -> Bool { clean }
    func close() {}
}

/// A browser of the test's own: answers what a method's entry says, and records everything sent.
private final class FakeBrowser: AgentProcess {
    typealias Params = [String: Any]
    let pid: Int32 = 4242
    @Guarded var keepsNothing = true
    let guarded = Wall()
    var wall: AgentWall { guarded }
    private let reader = DispatchQueue(label: "fake.browser")
    private let guardian = NSLock()
    private var record: [(method: String, params: Params, session: String?)] = []
    private var bytes: (Data) -> Bool = { _ in true }
    private var ended: () -> Void = {}
    private var isClosed = false
    /// Asked to close, the process stays until `leave`.
    @Guarded var lingers = false
    /// nil answers with an error; a missing entry with an empty result.
    @Guarded var answers: [String: (Params, String?) -> Params?] = [:]
    /// Runs before the answer to a method, on the browser's side.
    @Guarded var before: [String: (Params) -> Void] = [:]
    @Guarded var silent: Set<String> = []
    var pages = 0
    @Guarded var tree: Params = [:]
    @Guarded var field: Params = ["tag": "input", "type": "password", "editable": false]

    init() {
        answers["Target.createTarget"] = { [unowned self] _, _ in
            pages += 1
            attach("P\(pages)")
            return ["targetId": "P\(pages)"]
        }
        answers["Target.closeTarget"] = { [unowned self] params, _ in
            emit("Target.detachedFromTarget", ["sessionId": "S-" + (params["targetId"] as! String)])
            return ["success": true]
        }
        answers["Page.getFrameTree"] = { [unowned self] _, _ in ["frameTree": tree] }
        answers["Accessibility.getFullAXTree"] = { _, _ in ["nodes": [["nodeId": "1", "backendDOMNodeId": 7]]] }
        answers["Page.createIsolatedWorld"] = { _, _ in ["executionContextId": 5] }
        answers["DOM.resolveNode"] = { _, _ in ["object": ["objectId": "O"]] }
        answers["DOM.getContentQuads"] = { _, _ in ["quads": [[0, 0, 0, 0, 0, 0, 0, 0], [10, 10, 30, 10, 30, 20, 10, 20]]] }
        answers["Runtime.callFunctionOn"] = { [unowned self] params, _ in
            (params["arguments"] as! [Any]).isEmpty ? ["result": ["value": field]] : ["result": ["value": true]]
        }
        answers["Page.captureScreenshot"] = { _, _ in ["data": "aW1n"] }
    }

    func write(_ data: Data) {
        let message = try! JSONSerialization.jsonObject(with: data.dropLast()) as! Params
        let method = message["method"] as! String, params = message["params"] as! Params, session = message["sessionId"] as? String
        guardian.withLock { record.append((method, params, session)) }
        reader.async { [self] in
            before[method]?(params)
            guard !silent.contains(method) else { return }
            let result = answers[method].map { $0(params, session) } ?? [:]
            deliver(result.map { ["id": message["id"]!, "result": $0] } ?? ["id": message["id"]!, "error": ["message": "browser words"]])
        }
    }
    func read(_ bytes: @escaping (Data) -> Bool, ended: @escaping () -> Void) { self.bytes = bytes; self.ended = ended }
    func close() {
        guard guardian.withLock({ defer { isClosed = true }; return !isClosed }) else { return }
        if !lingers { leave() }
    }
    func leave() { reader.async { self.ended() } }
    var closed: Bool { guardian.withLock { isClosed } }
    var sent: [(method: String, params: Params, session: String?)] { guardian.withLock { record } }
    func sent(_ method: String) -> [Params] { sent.filter { $0.method == method }.map(\.params) }
    func clear() { guardian.withLock { record = [] } }

    /// Only from the browser's side (`answers`, `before`, `does`).
    func emit(_ method: String, _ params: Params, _ session: String? = nil) {
        var message: Params = ["method": method, "params": params]
        if let session { message["sessionId"] = session }
        deliver(message)
    }
    private func deliver(_ message: Params) {
        // In two pieces: a message may arrive cut anywhere.
        let data = try! JSONSerialization.data(withJSONObject: message) + [0]
        _ = bytes(data.prefix(9))
        if !bytes(Data(data.dropFirst(9))) { close() }
    }
    func attach(_ target: String) {
        emit("Target.attachedToTarget", ["sessionId": "S-\(target)", "waitingForDebugger": true, "targetInfo": ["targetId": target, "type": "page", "url": "about:blank"]])
    }
    func page(_ target: String, _ loader: String, _ url: String, kind: String? = "differentDocument", unreachable: Bool = false, type: String = "Navigation") {
        if let kind { emit("Page.frameStartedNavigating", ["frameId": target, "loaderId": loader, "url": url, "navigationType": kind], "S-\(target)") }
        var frame: Params = ["id": target, "loaderId": loader, "url": url]
        if unreachable { frame["unreachableUrl"] = url }
        tree = ["frame": frame]
        emit("Page.frameNavigated", ["frame": frame, "type": type], "S-\(target)")
    }
    func does(_ work: @escaping () -> Void) { reader.sync(execute: work) }
    func title(_ target: String, _ url: String, _ title: String) {
        does { [self] in answers["Target.getTargetInfo"] = { _, _ in ["targetInfo": ["targetId": target, "url": url, "title": title]] } }
    }
}

/// A Bridge of the test's own.
private final class Bridge {
    let fake = FakeBrowser()
    @Guarded var states: [AgentBrowser.State] = []
    @Guarded private(set) var starts = 0
    @Guarded var refusal: AgentRefusal? = nil
    @Guarded var whileListed: () -> Void = {}
    private let guardian = NSLock()
    private var got: [[String: Any]] = []
    private var number = 0
    private(set) var browser: AgentBrowser!
    @Guarded var clock = Date(timeIntervalSince1970: 1_000_000)

    init(mayFill: Bool = true) {
        browser = AgentBrowser(start: { [unowned self] in starts += 1; return refusal.map { .failure($0) } ?? .success(fake) }, items: Items(),
                               list: { [unowned self] in whileListed(); return [["itemId": itemID.uuidString, "name": "Work", "site": $0]] }, mayFill: mayFill,
                               state: { [unowned self] in states.append($0) }, now: { [unowned self] in clock })
        connect()
    }
    func connect() { browser.connected { [unowned self] message in guardian.withLock { got.append(message) } } }
    var told: [[String: Any]] { guardian.withLock { got } }
    var events: [String] { told.compactMap(Self.brief) }
    func forget() { guardian.withLock { got = [] } }
    static func brief(_ message: [String: Any]) -> String? {
        guard let event = message["event"] as? String else { return nil }
        return ([event] + ["tabId", "docId", "url", "title"].compactMap { message[$0].map { "\($0)" } } + (message["locked"] as? Bool == true ? ["locked"] : [])).joined(separator: " ")
    }

    func send(_ request: [String: Any]) -> Int {
        number += 1
        browser.handle(["id": number, "request": request])
        return number
    }
    func answers(_ number: Int) -> [[String: Any]] { told.filter { $0["id"] as? Int == number } }
    /// The result, or nil when it failed.
    func ask(_ request: [String: Any]) -> [String: Any]? {
        let number = send(request)
        guard soon({ !answers(number).isEmpty }) else { check(false, "no answer to \(request)"); return nil }
        return answers(number)[0]["result"] as? [String: Any]
    }
    func cdp(_ method: String, _ params: [String: Any] = [:], doc: Int? = nil, tab: String = "t1") -> [String: Any]? {
        var request: [String: Any] = ["op": "cdp", "method": method, "params": params, "tabId": tab]
        if let doc { request["docId"] = doc }
        return ask(request)
    }
    func fill(_ field: String = "password", ref: String = "2:7", tab: String = "t1") -> String? {
        ask(["op": "fill", "itemId": itemID.uuidString, "field": field, "tabId": tab, "fieldRef": ref])?["outcome"] as? String
    }
    /// The browser open, with tab t1 on the form as document 2.
    static func onForm(mayFill: Bool = true) -> Bridge {
        let bridge = Bridge(mayFill: mayFill)
        _ = bridge.ask(["op": "open"])
        _ = bridge.ask(["op": "newTab", "url": form])
        bridge.fake.does { bridge.fake.page("P1", "L1", form) }
        bridge.forget()
        return bridge
    }
}

@main
private struct AgentBrowserTests {
    static func main() {
        // Each line is written when it is printed.
        setvbuf(stdout, nil, _IOLBF, 0)
        openAndTabs()
        commands()
        secretFields()
        origins()
        fills()
        stops()
        turns()
        connections()
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }

    static func openAndTabs() {
        for (refusal, word) in [(AgentRefusal.chromeMissing, "chrome_missing"), (.chromeUnusable, "chrome_unusable"), (.folderUnusable, "profile_unusable")] {
            let none = Bridge()
            none.refusal = refusal
            let number = none.send(["op": "open"])
            check(soon { !none.answers(number).isEmpty } && none.answers(number)[0]["error"] as? String == word && none.answers(number)[0].count == 2, "no browser: open says \(word) and nothing else")
        }
        let bridge = Bridge(), fake = bridge.fake
        check(bridge.ask(["op": "status"])?["pid"] is NSNull, "status without a browser has no process")
        check(bridge.ask(["op": "newTab", "url": form]) == nil, "no tab before the browser is open")
        check(bridge.ask(["op": "open"])?["pid"] as? Int == 4242 && bridge.ask(["op": "status"])?["pid"] as? Int == 4242, "open answers the process number")
        check(fake.sent("Browser.setDownloadBehavior").first?["behavior"] as? String == "deny", "downloads are refused")
        check(fake.sent("Fetch.enable").count == 1 && fake.sent("Fetch.enable")[0]["handleAuthRequests"] as? Bool == true && fake.sent("Fetch.enable")[0]["patterns"] == nil, "the browser asks the helper before it asks a person for a site's password")
        // newTab: the tab first, then the answer; it opens empty and then goes to the page.
        let number = bridge.send(["op": "newTab", "url": form])
        check(soon { bridge.told.contains { $0["id"] as? Int == number } } && bridge.events == ["tab t1 1 about:blank "]
              && (bridge.told.last?["result"] as? [String: Any])?["tabId"] as? String == "t1", "newTab tells the tab, then answers its name")
        check(soon { fake.sent("Page.navigate").count == 1 } && fake.sent("Target.createTarget").first?["url"] as? String == "about:blank", "the page is opened after the tab was told")
        check(fake.sent.contains { $0.method == "Runtime.runIfWaitingForDebugger" && $0.session == "S-P1" }, "a new page may run only after it was counted")
        fake.does { fake.page("P1", "L1", form) }
        fake.title("P1", form, "Sign in")
        fake.does { fake.emit("Page.loadEventFired", [:], "S-P1") }
        check(soon { bridge.events.suffix(2) == ["document t1 2 \(form) ", "tab t1 2 \(form) Sign in"] }, "a page and its title are told")
        fake.title("P1", form, "Sign in (1)")
        check(bridge.cdp("Page.getFrameTree") != nil && bridge.events.last == "tab t1 2 \(form) Sign in (1)", "a title that changed is told with the next read")
        fake.clear()
        var flood = 500
        let tab = "P\(1)", session = "S-" + tab // The fake's first tab.
        fake.does { fake.answers["Target.getTargetInfo"] = { _, _ in
            while flood > 0 { flood -= 1; fake.emit("Page.loadEventFired", [:], session) }
            return ["targetInfo": ["targetId": tab, "url": form, "title": "Sign in (2)"]]
        } }
        fake.does { fake.emit("Page.loadEventFired", [:], "S-P1") }
        let asked = soon { fake.sent("Target.getTargetInfo").count >= 2 }
        usleep(200_000)
        check(asked && fake.sent("Target.getTargetInfo").count == 2, "500 pieces of news ask for the title once more, not 500 times")
        fake.title(tab, form, "Sign in (3)")
        fake.does { fake.emit("Page.domContentEventFired", [:], session) }
        check(soon { bridge.events.last == "tab t1 2 \(form) Sign in (3)" }, "and the next news asks again")
        check(bridge.ask(["op": "open"]) != nil && bridge.starts == 1 && bridge.events.last == "tab t1 2   locked", "open again starts nothing and locks what is there")
        // Another tab that arrives while newTab waits is not taken for it.
        fake.answers["Target.createTarget"] = { _, _ in fake.attach("X"); fake.attach("P9"); return ["targetId": "P9"] }
        bridge.forget()
        check(bridge.ask(["op": "newTab", "url": home])?["tabId"] as? String == "t3" && bridge.events == ["tab t2 3   locked", "tab t3 4 about:blank "],
              "a tab a page opened at that moment starts locked, the asked one open")
        check(bridge.ask(["op": "closeTab", "tabId": "t3"]) != nil && bridge.events.last == "gone t3" && bridge.ask(["op": "closeTab", "tabId": "t3"]) == nil, "a closed tab is gone")
        // A page whose process does not answer gets no address.
        fake.answers["Runtime.runIfWaitingForDebugger"] = { _, _ in nil }
        let before = fake.sent("Page.navigate").count
        check(bridge.ask(["op": "newTab", "url": home]) == nil && fake.sent("Page.navigate").count == before, "a page gets its address only when its process answers")
        fake.answers["Runtime.runIfWaitingForDebugger"] = nil
        _ = bridge.ask(["op": "closeTab", "tabId": "t4"])
        // Dialogs.
        fake.does { fake.emit("Page.javascriptDialogOpening", ["type": "confirm", "message": "secret words"], "S-P1") }
        fake.does { fake.emit("Page.javascriptDialogOpening", ["type": "beforeunload", "message": ""], "S-P1") }
        check(soon { fake.sent("Page.handleJavaScriptDialog").map { $0["accept"] as? Bool } == [false, true] } && !bridge.told.contains { "\($0)".contains("secret words") },
              "a dialog is cancelled, leaving is allowed, and its words are not told")
        // A page ends by itself.
        bridge.forget()
        fake.does { fake.emit("Inspector.targetCrashed", [:], "S-X") }
        check(soon { bridge.events == ["gone t2"] } && bridge.ask(["op": "closeTab", "tabId": "t2"]) == nil, "a page that crashed is closed and told")
        // A site that asks for a password itself (HTTP 401), also during a person's turn: no window, and nothing is told.
        let asks = Bridge()
        _ = asks.ask(["op": "open"])
        for turn in ["R1", "R2"] {
            asks.fake.does { asks.fake.emit("Fetch.requestPaused", ["requestId": turn, "request": ["url": "https://secret.words", "postData": "secret words"]]) }
            asks.fake.does { asks.fake.emit("Fetch.authRequired", ["requestId": turn, "request": ["url": "https://secret.words"], "authChallenge": ["realm": "secret words"]]) }
            check(soon { asks.fake.sent("Fetch.continueRequest").last?["requestId"] as? String == turn && asks.fake.sent("Fetch.continueRequest").last?.count == 1 }, "a page's request goes on as it was (\(turn))")
            check(soon { let last = asks.fake.sent("Fetch.continueWithAuth").last; return last?["requestId"] as? String == turn && last?["authChallengeResponse"] as? [String: String] == ["response": "CancelAuth"] },
                  turn == "R1" ? "a site's password window is cancelled": "a site's password window is cancelled")
            if turn == "R1" { asks.browser.takeOver() }
        }
        check(!asks.told.contains { "\($0)".contains("secret") }, "what a page asked for is not told")
        // The question of its own way out is answered by that, and is told as little.
        asks.fake.does { asks.fake.emit("Fetch.authRequired", ["requestId": "R3", "authChallenge": ["source": "Proxy"]]) }
        check(soon { let last = asks.fake.sent("Fetch.continueWithAuth").last; return last?["requestId"] as? String == "R3" && last?["authChallengeResponse"] as? [String: String] == ["response": "ProvideCredentials", "password": "wall-canary"] }
              && !asks.told.contains { "\($0)".contains("canary") }, "the browser's own way out gets its password")

        // The way out is checked before there is any page, and its page is nobody's tab.
        let walled = Bridge()
        walled.fake.guarded.during = { walled.fake.does { walled.fake.attach("W"); walled.fake.page("W", "LW", "http://check.invalid/") } }
        check(walled.ask(["op": "open"]) != nil && walled.events.isEmpty, "the page of that check is not told")
        let order = walled.fake.sent.map(\.method)
        if order != ["Browser.setDownloadBehavior", "Fetch.enable", "Test.wall", "Target.setAutoAttach"] { print("  (asked in this order: \(order))") }
        check(order == ["Browser.setDownloadBehavior", "Fetch.enable", "Test.wall", "Target.setAutoAttach"], "the way out is checked before any other page")
        walled.fake.does { walled.fake.emit("Target.detachedFromTarget", ["sessionId": "S-W"]) }
        check(walled.ask(["op": "newTab", "url": home])?["tabId"] as? String == "t1" && walled.events.allSatisfy { !$0.contains("t2") }, "the first tab is the first one that was asked for")
        let open = Bridge()
        open.fake.guarded.takes = false
        let wanted = open.send(["op": "open"])
        check(soon { !open.answers(wanted).isEmpty } && open.answers(wanted)[0]["result"] == nil && "\(open.answers(wanted)[0])".contains("chrome_unusable"), "a browser with another way out is refused")
        check(soon { open.fake.closed } && open.fake.sent("Target.setAutoAttach").isEmpty && open.fake.sent("Target.createTarget").isEmpty, "and closed before it opened a page")
        let connected = Bridge()
        connected.fake.guarded.clean = false
        let refused = connected.send(["op": "open"])
        check(soon { !connected.answers(refused).isEmpty } && "\(connected.answers(refused)[0])".contains("chrome_unusable")
              && connected.fake.sent("Target.setAutoAttach").isEmpty, "a browser that is connected to anything else is refused")
        // Asked again before a new tab and before it is sent to an address.
        walled.fake.guarded.clean = false
        let tabs = walled.fake.sent("Target.createTarget").count
        check(walled.ask(["op": "newTab", "url": home]) == nil && walled.fake.sent("Target.createTarget").count == tabs, "no new tab once the browser is connected to anything else")
        // The browser ends.
        bridge.forget()
        fake.close()
        check(soon { bridge.events == ["gone t1"] } && bridge.ask(["op": "status"])?["pid"] is NSNull, "a browser that ended takes its tabs with it")
    }

    /// What a field is for: yes or no, and not a word of what the page wrote on it.
    static func secretFields() {
        let bridge = Bridge.onForm(), fake = bridge.fake
        let field = { (attributes: [String]?) -> NSDictionary? in
            fake.answers["DOM.describeNode"] = { _, _ in ["node": attributes.map { ["nodeName": "INPUT", "attributes": $0] } ?? ["nodeName": "#text"]] }
            return bridge.ask(["op": "secretField", "tabId": "t1", "docId": 2, "backendNodeId": 7]) as NSDictionary?
        }
        check(field(["name", "p", "type", "password", "value", "canary"]) == ["secret": true] && field(["TYPE", "PassWord"]) == ["secret": true], "a password field is one")
        check(["one-time-code", "section-a ONE-TIME-CODE", "current-password", "username\tnew-password"].allSatisfy { field(["type", "text", "autocomplete", $0]) == ["secret": true] },
              "a field the page marks for a code or a password is one, however it writes it")
        check(["cc-number", "section-a billing CC-CSC", "cc-exp", "cc-exp-month"].allSatisfy { field(["type", "text", "autocomplete", $0]) == ["secret": true] },
              "a field the page marks for a payment card is one")
        check([[], ["type", "text"], ["type", "search", "autocomplete", "off"], ["name", "password", "placeholder", "one-time-code"], ["autocomplete", "username email"], ["name", "cc-number", "autocomplete", "acc-number"]].allSatisfy { field($0) == ["secret": false] },
              "an ordinary field is not one, whatever its name says")
        check(field(nil) == nil && fake.sent("DOM.describeNode").allSatisfy { $0.count == 1 && $0["backendNodeId"] as? Int == 7 }, "an element without attributes gets no answer")
        fake.clear()
        check(bridge.ask(["op": "secretField", "tabId": "t1", "docId": 1, "backendNodeId": 7]) == nil && fake.sent.isEmpty, "a field of the document before is not looked up")
        let shown = (fake.tree["frame"] as? [String: Any])?["id"] as? String ?? ""
        fake.before["DOM.describeNode"] = { _ in fake.page(shown, "L2", home) }
        check(field(["type", "text"]) == nil, "a page that changes during the look-up says nothing about its field")
    }

    static func commands() {
        let bridge = Bridge.onForm(), fake = bridge.fake
        fake.tree = ["frame": ["id": "P1", "loaderId": "L1", "url": form + "?token=1"], "childFrames": [["frame": ["id": "C", "loaderId": "L9", "url": home]]]]
        let tree = bridge.cdp("Page.getFrameTree")?["frameTree"] as? [String: Any]
        check((tree?["frame"] as? [String: String]) == ["id": "P1"] && ((tree?["childFrames"] as? [[String: Any]])?.first?["frame"] as? [String: String]) == ["id": "C"],
              "the frames are numbers only, without addresses")
        check((bridge.cdp("Accessibility.getFullAXTree", ["frameId": "P1"])?["nodes"] as? [Any])?.count == 1 && bridge.cdp("Page.captureScreenshot", ["format": "jpeg"])?["data"] as? String == "aW1n",
              "a page is read")
        fake.clear()
        check(bridge.cdp("Runtime.evaluate", ["expression": "1"]) == nil && bridge.cdp("Page.navigate", ["url": "javascript:1"]) == nil && bridge.cdp("Page.getFrameTree", tab: "S-P1") == nil
              && fake.sent.isEmpty, "a refused request never reaches the browser")
        check(bridge.cdp("Input.insertText", ["text": "hi"], doc: 2) != nil && bridge.cdp("Input.insertText", ["text": "hi"], doc: 1) == nil && fake.sent("Input.insertText").count == 1,
              "typing needs the document that is there")
        check(bridge.ask(["op": "click", "tabId": "t1", "docId": 2, "backendNodeId": 7]) != nil
              && fake.sent("Input.dispatchMouseEvent").map { "\($0["type"]!) \($0["x"]!) \($0["y"]!)" } == ["mousePressed 20 15", "mouseReleased 20 15"], "a click presses and releases the middle")
        fake.clear()
        fake.before["DOM.getContentQuads"] = { _ in fake.page("P1", "L2", home) }
        check(bridge.ask(["op": "click", "tabId": "t1", "docId": 2, "backendNodeId": 7]) == nil && fake.sent("Input.dispatchMouseEvent").isEmpty, "a page that changes during the look-up is not clicked")
        fake.before = [:]
        // The browser's own words stay here.
        fake.answers["Page.navigate"] = { _, _ in ["frameId": "P1", "errorText": "net::ERR_ABORTED", "isDownload": true] }
        let number = bridge.send(["op": "cdp", "method": "Page.navigate", "params": ["url": home], "tabId": "t1"])
        check(soon { !bridge.answers(number).isEmpty } && bridge.answers(number)[0]["error"] as? String == "failed" && bridge.answers(number)[0].count == 2, "a failed navigation answers one word")
        fake.answers["Page.navigate"] = { _, _ in ["frameId": "P1", "loaderId": "L3"] }
        check(bridge.cdp("Page.navigate", ["url": home])?.isEmpty == true, "a navigation answers nothing but that it was done")
        fake.guarded.clean = false
        let pages = fake.sent("Page.navigate").count
        check(bridge.cdp("Page.navigate", ["url": home]) == nil && fake.sent("Page.navigate").count == pages, "no new address once the browser is connected to anything else")
        fake.guarded.clean = true
        // Each wrong message still gets its one answer.
        for wrong in [["id": 900], ["id": 901, "request": ["op": "status"], "extra": 1], ["id": 902, "request": "open"]] as [[String: Any]] {
            bridge.browser.handle(wrong)
            check(bridge.answers(wrong["id"] as! Int).count == 1 && bridge.answers(wrong["id"] as! Int)[0]["error"] != nil, "a wrong message gets one refusal")
        }
    }

    /// A document as the page functions see it: `location` is its address, `origin` who it is.
    final class Document {
        private let context = JSContext()!
        init(origin: String) {
            context.evaluateScript("""
            var self = { origin: '\(origin)' }, location = { origin: 'https://login.example.test' }, document = {};
            class Element { constructor() { this.isConnected = true; this.ownerDocument = document; this.localName = 'input'; this.type = 'password'; } dispatchEvent() {} }
            class HTMLInputElement extends Element { get value() { return this.text || ''; } set value(text) { this.text = text; } }
            class Event {} class InputEvent extends Event {}
            var field = new HTMLInputElement();
            """)
        }
        func becomes(_ origin: String) { context.evaluateScript("self.origin = '\(origin)'") }
        func run(_ params: [String: Any]) -> [String: Any] {
            let values = (params["arguments"] as! [[String: Any]]).map { $0["value"]! }
            let answer = context.evaluateScript("(" + (params["functionDeclaration"] as! String) + ")").invokeMethod("apply", withArguments: [context.objectForKeyedSubscript("field")!, values])!
            return answer.isNull ? ["result": ["value": NSNull()]] : ["result": ["value": answer.isObject ? answer.toDictionary()! as Any : answer.toBool() as Any]]
        }
        var text: String { context.evaluateScript("field.value").toString() }
    }

    static func origins() {
        func fill(_ document: Document, _ meanwhile: @escaping () -> Void = {}) -> String {
            let bridge = Bridge.onForm()
            bridge.fake.answers["Runtime.callFunctionOn"] = { params, _ in
                // After every look and before the text is written: only the write itself can notice.
                if !(params["arguments"] as! [Any]).isEmpty { meanwhile() }
                return document.run(params)
            }
            return bridge.fill() ?? "none"
        }
        let site = Document(origin: "https://login.example.test")
        check(fill(site) == "filled" && site.text == password, "a page of the site itself gets the password")
        let boxed = Document(origin: "null")
        let outcome = fill(boxed)
        check(outcome == "field_gone" && boxed.text.isEmpty, "a page that the site put in a sandbox is refused (\(outcome))")
        let late = Document(origin: "https://login.example.test")
        check(fill(late) { late.becomes("null") } != "filled" && late.text.isEmpty, "the origin is checked again where the password is written")
        let twice = Bridge.onForm()
        twice.fake.tree["childFrames"] = [["frame": ["id": "F1", "loaderId": "LF", "url": "https://login.example.test/inner"]]]
        check(twice.fill() == "field_gone" && twice.fake.sent("Runtime.callFunctionOn").isEmpty, "a field that two frames list is refused")
    }

    static func fills() {
        let bridge = Bridge.onForm(), fake = bridge.fake
        // A screenshot under way when the fill begins: same tab, so it runs before; one from another path is dropped by the grant (AgentTabsTests).
        var order: [String] = []
        fake.before["Runtime.callFunctionOn"] = { params in
            guard !(params["arguments"] as! [Any]).isEmpty else { return }
            fake.page("P1", "L2", home)
        }
        check(bridge.fill() == "filled", "fills a password")
        order = bridge.told.map { Bridge.brief($0) ?? "answer" }
        check(soon { bridge.told.count == 2 } && order.first == "answer" && bridge.events == ["document t1 3 \(home) "], "the answer comes first, then the page the fill caused")
        let written = fake.sent("Runtime.callFunctionOn").last!["arguments"] as! [[String: Any]]
        check(written[0]["value"] as? String == password && written[1]["value"] as? String == "https://login.example.test" && written[2]["value"] as? [String] == ["password"],
              "the page function gets the text, the site and the kinds it may write to")
        check(!"\(bridge.told)".contains("Fake-pw"), "nothing told to the Bridge has the password")

        // Locked after a fill.
        let second = Bridge.onForm()
        check(second.fill() == "filled" && second.events.isEmpty, "fills a password again")
        second.fake.clear()
        check(second.cdp("Page.captureScreenshot", ["format": "jpeg"]) == nil && second.cdp("Accessibility.getFullAXTree") == nil && second.cdp("Page.getFrameTree") == nil
              && second.cdp("Input.insertText", ["text": "a"], doc: 2) == nil && second.ask(["op": "items", "tabId": "t1"]) == nil && second.fake.sent.isEmpty, "after a fill the tab is not read, typed in or listed")
        check(second.ask(["op": "click", "tabId": "t1", "docId": 2, "backendNodeId": 7]) != nil, "after a fill the tab still takes a click")
        second.fake.does { second.fake.page("P1", "E", form, unreachable: true) }
        second.fake.does { second.fake.page("P1", "R", form, kind: "reload") }
        second.fake.does { second.fake.page("P1", "B", home, type: "BackForwardCacheRestore") }
        second.fake.does { second.fake.page("P1", "U", home, kind: nil) }
        check(second.events.isEmpty && second.cdp("Page.getFrameTree") == nil, "an error page, a reload, the cache and an unknown kind leave it locked")
        second.fake.does { second.fake.page("P1", "L2", home) }
        check(second.events == ["document t1 7 \(home) "] && second.cdp("Page.getFrameTree") != nil, "a new page opens it")

        // F-5: after a wrong password a site shows its form again: as the answer, or at the end of a redirect.
        let wrong = Bridge.onForm()
        _ = wrong.fill()
        wrong.fake.does { wrong.fake.page("P1", "L2", form) }
        check(wrong.events == ["document t1 3 \(form) "] && wrong.cdp("Page.getFrameTree") != nil, "a form that answers with itself opens the tab")
        _ = wrong.fill(ref: "3:7")
        wrong.forget()
        wrong.fake.does { wrong.fake.emit("Page.frameStartedNavigating", ["frameId": "P1", "loaderId": "L3", "url": form + "check", "navigationType": "differentDocument"], "S-P1") }
        wrong.fake.does { wrong.fake.page("P1", "L3", form, kind: nil) }
        check(wrong.events == ["document t1 4 \(form) "] && wrong.cdp("Page.getFrameTree") != nil, "a form that leads back to itself opens the tab")

        // Nothing is written, and the text is never sent, when a check fails.
        func refused(_ name: String, _ outcome: String, _ change: (Bridge) -> Void, field: String = "password", ref: String = "2:7", mayFill: Bool = true) {
            let bridge = Bridge.onForm(mayFill: mayFill)
            change(bridge)
            let got = bridge.fill(field, ref: ref)
            check(got == outcome && !bridge.fake.sent.contains { "\($0.params)".contains("Fake-pw") }, "\(name): \(outcome), and the text stays in the helper")
        }
        refused("another site", "origin_mismatch", { b in b.fake.does { b.fake.page("P1", "L1", "https://login.example.test.evil.test/") } }, ref: "3:7")
        refused("an older document", "field_gone", { _ in }, ref: "1:7")
        refused("a field in no frame", "field_gone", { _ in }, ref: "2:8")
        refused("a badly written field", "bad_request", { _ in }, ref: "2:7:1")
        refused("a text box", "field_mismatch", { $0.fake.field["type"] = "text" })
        refused("no command sandbox", "field_gone", { _ in }, mayFill: false)
        refused("a folder that keeps what is typed", "fill_failed", { $0.fake.keepsNothing = false })
        refused("a person's turn", "field_gone", { $0.browser.takeOver() })
        refused("a page that changes after the checks", "fill_failed", { bridge in
            var reads = 0
            bridge.fake.before["Page.getFrameTree"] = { _ in reads += 1; if reads == 4 { bridge.fake.page("P1", "L2", "https://evil.test/") } }
        })

        // F-1: going back in a tab that was filled.
        let back = Bridge.onForm()
        _ = back.fill()
        back.fake.does { back.fake.page("P1", "L2", home) }
        check(back.cdp("Page.captureScreenshot", ["format": "jpeg"]) != nil, "the next page is read")
        back.forget()
        back.fake.before["Accessibility.getFullAXTree"] = { _ in
            back.fake.emit("Page.frameStartedNavigating", ["frameId": "P1", "loaderId": "L1b", "url": form, "navigationType": "historyDifferentDocument"], "S-P1")
        }
        check(back.cdp("Accessibility.getFullAXTree") == nil && back.events == ["tab t1 3   locked"], "what is read while the tab begins to go back is dropped")
        back.fake.before = [:]
        check(back.cdp("Page.captureScreenshot", ["format": "jpeg"]) == nil, "nor is it read before the old page is there")
        back.fake.does { back.fake.page("P1", "L1b", form, kind: nil) }
        check(back.events.last == "tab t1 4   locked" && back.cdp("Page.getFrameTree") == nil, "the old page is told as locked")
        let within = Bridge.onForm()
        _ = within.fill()
        within.fake.does { within.fake.page("P1", "L2", home) }
        within.fake.does { within.fake.emit("Page.frameStartedNavigating", ["frameId": "P1", "loaderId": "L2", "url": home + "#a", "navigationType": "sameDocument"], "S-P1") }
        check(within.cdp("Page.getFrameTree") != nil, "moving within one page locks nothing")

        // A user name locks nothing.
        let name = Bridge.onForm()
        name.fake.keepsNothing = false
        name.fake.field["type"] = "text"
        check(name.fill("username") == "filled" && name.cdp("Page.getFrameTree") != nil, "a user name does not lock the tab")
    }

    static func stops() {
        // D-7, E-13, with the password of a fill.
        func onHome(_ code: Bool = false) -> Bridge {
            let bridge = Bridge.onForm()
            if code { bridge.fake.field["type"] = "tel" }
            _ = bridge.fill(code ? "totp" : "password")
            bridge.fake.does { bridge.fake.page("P1", "L2", home) }
            bridge.forget()
            return bridge
        }
        let text = onHome()
        text.fake.answers["Accessibility.getFullAXTree"] = { _, _ in ["nodes": [["name": ["value": "pw: " + password]]]] }
        let number = text.send(["op": "cdp", "method": "Accessibility.getFullAXTree", "params": [:] as [String: Any], "tabId": "t1"])
        check(soon { !text.answers(number).isEmpty } && text.answers(number)[0]["error"] as? String == "failed" && text.events == ["lock_all"] && text.states == [.stopped],
              "a page that shows the password stops everything, with the usual refusal")
        check(text.ask(["op": "open"]) == nil && text.ask(["op": "newTab", "url": home]) == nil && text.cdp("Page.navigate", ["url": home]) == nil && text.fill() == "field_gone"
              && text.ask(["op": "status"]) != nil, "stopped: open, a new tab, another page and a fill are refused")
        text.browser.disconnected()
        text.connect()
        check(text.ask(["op": "open"]) == nil, "stopped: a new connection changes nothing")
        text.browser.handBack()
        check(text.states == [.stopped, .agent], "a person giving it back ends the stop")

        let address = onHome()
        let query = home + "?p=" + password.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        address.fake.does { address.fake.page("P1", "L3", query) }
        check(address.events == ["lock_all"], "an address with the password is not told")
        let title = onHome()
        title.fake.title("P1", home, password)
        title.fake.does { title.fake.emit("Page.domContentEventFired", [:], "S-P1") }
        check(soon { title.events == ["lock_all"] }, "a title with the password is not told")
        let later = onHome()
        later.fake.title("P1", home, password)
        check(later.cdp("Page.getFrameTree") == nil && later.events == ["lock_all"], "nor when a read is what asks for it")
        let frame = onHome()
        frame.fake.does { frame.fake.page("P1", "L3", "https://other.test/") }
        frame.fake.does { frame.fake.emit("Page.frameStartedNavigating", ["frameId": "C", "loaderId": "L4", "url": form, "navigationType": "differentDocument"], "S-P1") }
        frame.fake.answers["Accessibility.getFullAXTree"] = { _, _ in ["nodes": [["name": ["value": password]]]] }
        check(frame.cdp("Accessibility.getFullAXTree") == nil && frame.events.last == "lock_all", "a page elsewhere with a frame of the item's site is compared")
        let made = onHome()
        made.fake.does { made.fake.attach("W"); made.fake.page("W", "L3", "blob:https://login.example.test/750d99e7-20f1-40d3-98f6-0ae0d131c961") }
        made.fake.answers["Accessibility.getFullAXTree"] = { _, _ in ["nodes": [["name": ["value": password]]]] }
        check(made.cdp("Accessibility.getFullAXTree", tab: "t2") == nil && made.events.last == "lock_all", "a window the site made itself (blob:) is compared")
        for address in ["blob:https://login.example.test/750d99e7-20f1-40d3-98f6-0ae0d131c961", home] {
            let window = onHome()
            window.fake.does { window.fake.attach("W"); window.fake.page("W", "L3", address) }
            window.fake.answers["Accessibility.getFullAXTree"] = { _, _ in ["nodes": [["name": ["value": password]]]] }
            window.fake.answers["Target.setAutoAttach"] = { _, _ in [:] }
            check(window.cdp("Page.captureScreenshot", ["format": "png"], tab: "t2") == nil && window.events.last == "lock_all",
                  address == home ? "a picture of a window the site opened is compared (https)" : "a picture of a window the site opened is compared (blob:)")
        }
        let other = onHome()
        other.fake.does { other.fake.page("P1", "L3", "https://other.test/?p=" + password.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!) }
        check(other.events.count == 1 && other.events[0].hasPrefix("document"), "a site not in the item's list is not compared, so it learns nothing")

        // F-6: a picture. The frames of other sites are asked too, through sessions of their own.
        func picture(_ change: (Bridge) -> Void) -> (Bridge, Bool) {
            let bridge = onHome()
            let fake = bridge.fake
            fake.answers["Target.setAutoAttach"] = { params, session in
                if session == "S-P1", params["autoAttach"] as? Bool == true { fake.emit("Target.attachedToTarget", ["sessionId": "I1", "targetInfo": ["targetId": "F1", "type": "iframe"]], "S-P1") }
                return [:]
            }
            fake.answers["Page.getFrameTree"] = { _, session in ["frameTree": ["frame": ["id": session == "I1" ? "F1" : "P1"]]] }
            change(bridge)
            return (bridge, bridge.cdp("Page.captureScreenshot", ["format": "png"]) != nil)
        }
        let plain = picture { _ in }
        check(plain.1 && plain.0.fake.sent("Accessibility.getFullAXTree").suffix(2).compactMap { $0["frameId"] as? String } == ["P1", "F1"]
              && soon { plain.0.fake.sent("Target.setAutoAttach").last?["autoAttach"] as? Bool == false }, "a picture waits until every frame was read, those of other sites too")
        for (name, at) in [("a picture of the password in the page stops everything", "S-P1"),
                           ("a picture of the password in a frame of another site stops everything", "I1")] {
            let shown = picture { $0.fake.answers["Accessibility.getFullAXTree"] = { _, session in ["nodes": [["name": ["value": session == at ? password : ""]]]] } }
            check(!shown.1 && shown.0.events == ["lock_all"] && shown.0.states == [.stopped], name)
        }
        let unread = picture { $0.fake.answers["Accessibility.getFullAXTree"] = { _, session in session == "I1" ? nil : ["nodes": []] } }
        check(!unread.1 && unread.0.states.isEmpty, "a picture of a frame that cannot be read is dropped")
        let moved = picture { bridge in bridge.fake.before["Accessibility.getFullAXTree"] = { _ in bridge.fake.page("P1", "L5", home) } }
        check(!moved.1, "a picture is dropped when the page changes during the check")

        let code = onHome(true)
        let shown = VaultTOTP(base32: "JBSWY3DPEHPK3PXP")!.code(at: code.clock)
        code.fake.answers["Accessibility.getFullAXTree"] = { _, _ in ["nodes": [["name": ["value": shown]]]] }
        check(code.cdp("Accessibility.getFullAXTree") == nil && code.states == [.stopped], "a code that is still good is found")
        let old = onHome(true)
        old.clock += 30
        check(old.fake.sent.count > 0 && { old.fake.clear(); _ = old.cdp("Page.captureScreenshot", ["format": "png"]); return old.fake.sent("Accessibility.getFullAXTree").count == 1 }(),
              "a code is compared for one more period")
        old.clock += 30
        old.fake.answers["Accessibility.getFullAXTree"] = { _, _ in ["nodes": [["name": ["value": shown]]]] }
        check(old.cdp("Accessibility.getFullAXTree") != nil, "a code that expired is not")
        // A code of a short period is still looked for 30 seconds after it expired; a long one, one period more.
        let at = Date(timeIntervalSince1970: 1_000_000_005)
        check(AgentFill.watched(from: at, period: 10) == Date(timeIntervalSince1970: 1_000_000_040)
              && AgentFill.watched(from: at, period: 30) == Date(timeIntervalSince1970: 1_000_000_050)
              && AgentFill.watched(from: at, period: 60) == Date(timeIntervalSince1970: 1_000_000_080),
              "a code is looked for at least 30 seconds after it expired")
    }

    static func turns() {
        let bridge = Bridge.onForm(), fake = bridge.fake
        bridge.browser.takeOver()
        fake.does { fake.emit("Page.javascriptDialogOpening", ["type": "confirm", "message": ""], "S-P1") }
        fake.does { fake.page("P1", "L2", home) }
        check(bridge.ask(["op": "closeTab", "tabId": "t1"]) == nil && bridge.ask(["op": "open"]) == nil && bridge.cdp("Page.getFrameTree") == nil && bridge.events.isEmpty
              && fake.sent("Page.handleJavaScriptDialog").isEmpty, "during a person's turn nothing is forwarded or told, and a dialog is theirs")
        bridge.browser.handBack()
        check(bridge.events == ["gone t1", "tab t2 3   locked", "lock_all"] && bridge.states == [.person, .agent], "given back, the tab is locked under a new name")
        check(soon { fake.sent("Page.handleJavaScriptDialog").count == 1 }, "a dialog left open is closed then")
        check(fake.sent("Page.setInterceptFileChooserDialog").map { $0["enabled"] as? Bool } == [true, false, true], "only a person gets a window to choose a file")
        for word in ["takeover", "handback"] { check(bridge.ask(["op": word]) == nil && bridge.states.count == 2, "the Bridge cannot ask for 「\(word)」") }
    }

    static func connections() {
        let bridge = Bridge.onForm(), fake = bridge.fake
        fake.silent = ["Page.captureScreenshot"]
        let number = bridge.send(["op": "cdp", "method": "Page.captureScreenshot", "params": ["format": "png"], "tabId": "t1"])
        check(soon { !fake.sent("Page.captureScreenshot").isEmpty }, "a screenshot is under way")
        bridge.browser.disconnected()
        check(fake.closed, "the browser closes with the connection")
        bridge.connect()
        check(bridge.ask(["op": "status"]) != nil && bridge.answers(number).isEmpty, "an answer for the old connection does not go to the new one")
        let items = Bridge.onForm()
        check((items.ask(["op": "items", "tabId": "t1"])?["items"] as? [[String: Any]])?.first?["site"] as? String == form, "items are asked for by the page's own address")
        check(Bridge.onForm(mayFill: false).ask(["op": "items", "tabId": "t1"]) == nil, "no command sandbox: no items")
        items.whileListed = { items.fake.does { items.fake.page("P1", "L2", home) } }
        check(items.ask(["op": "items", "tabId": "t1"]) == nil, "items of a page that changed meanwhile are not told")
        let tree = Bridge.onForm()
        tree.fake.before["Page.getFrameTree"] = { _ in tree.fake.page("P1", "L2", home) }
        check(tree.cdp("Page.getFrameTree") == nil, "frames of a page that changed meanwhile are not told")

        // The browser takes a moment to close. The next connection gets nothing of it, and waits for its own.
        let next = Bridge.onForm()
        next.fake.lingers = true
        next.browser.disconnected()
        next.connect()
        next.forget()
        check(next.ask(["op": "status"])?["pid"] as? Int == 4242, "status tells the process for as long as it is there")
        check(next.cdp("Page.getFrameTree") == nil && next.ask(["op": "closeTab", "tabId": "t1"]) == nil && next.ask(["op": "newTab", "url": home]) == nil,
              "a new connection does not reach the tabs of the one before")
        let opened = next.send(["op": "open"])
        usleep(100_000)
        check(next.starts == 1 && next.answers(opened).isEmpty, "no second browser starts while the first one closes")
        next.fake.leave()
        check(soon { next.answers(opened).first?["result"] != nil } && next.starts == 2 && next.events.isEmpty, "then it starts, and nothing is told of the first one")
    }
}
