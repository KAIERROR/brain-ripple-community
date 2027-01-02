import CoreGraphics
import Foundation
import ImageIO

// The whole helper with a real browser, on pages the test makes up itself: nothing leaves this machine and all
// data is fake. Needs a Chromium that may be started by anyone (Chrome for Testing):
//
//   AGENT_TEST_BROWSER=/path/to/chrome bash apps/desktop/vault-helper/test.sh AgentLiveTests.swift
//
// Skipped without one. AGENT_TEST_WINDOW=1 shows the windows; otherwise there are none. With windows and a locked
// screen a page gets no new frames, so no pictures (Chrome 159); `--disable-frame-rate-limit` makes them without the
// screen. Only here: what it costs while the screen is on was not measured yet.

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}
/// The form is the only red page: is this a picture of it? Looks at the lower right corner.
private func isForm(_ picture: Data) -> Bool {
    guard let source = CGImageSourceCreateWithData(picture as CFData, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
          let corner = image.cropping(to: CGRect(x: image.width - 4, y: image.height - 4, width: 1, height: 1)) else { return true }
    var pixel = [UInt8](repeating: 0, count: 4)
    let drawn = pixel.withUnsafeMutableBytes { bytes -> Bool in
        guard let context = CGContext(data: bytes.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
        context.draw(corner, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return true
    }
    return !drawn || pixel[0] > 150 && pixel[1] < 100
}
private func soon(within seconds: Double = 8, _ what: () -> Bool) -> Bool {
    let end = Date() + seconds
    while Date() < end { if what() { return true }; usleep(10_000) }
    return what()
}

private let site = "https://login.example.test", other = "https://elsewhere.test"
private let password = "Fake-pw-0001-canary"
/// The item's user name: letters only and another each time, so that no file can have it by chance, as it may have six digits.
private let word = String((0..<24).map { _ in "abcdefghijklmnopqrstuvwxyz".randomElement()! })
private let itemID = UUID(uuidString: "00000000-0000-4000-8000-000000000001")!
private struct Items: VaultItemSource {
    /// Written once, as the Keychain gives the same bytes each time: the fill compares what it loads twice, and two
    /// encodings of the same item need not list its keys in the same order.
    private static let item = try? JSONEncoder().encode(VaultLoginItem(origins: [site], username: word, password: password, totp: .init(secret: "JBSWY3DPEHPK3PXP")))
    func load(_ id: UUID) -> Data? { id == itemID ? Self.item : nil }
}

private typealias Object = [String: Any]

/// The two ways a browser writes a text into a file.
private let encodings: [(name: String, as: String.Encoding)] = [("UTF-8", .utf8), ("UTF-16", .utf16LittleEndian)]
/// Each place where `text` stands in `data`.
private func places(of text: String, as encoding: String.Encoding, in data: Data) -> [Range<Int>] {
    let wanted = text.data(using: encoding)!
    var found: [Range<Int>] = [], from = data.startIndex
    while let next = data.range(of: wanted, in: from..<data.endIndex) { found.append(next); from = next.lowerBound + 1 }
    return found
}
/// A place with the 64 bytes before and after it, as numbers and as text.
private func around(_ place: Range<Int>, in data: Data) -> String {
    let parts = [max(data.startIndex, place.lowerBound - 64)..<place.lowerBound, place, place.upperBound..<min(data.endIndex, place.upperBound + 64)].map { data[$0] }
    let hex = parts.map { $0.map { String(format: "%02x", $0) }.joined() }, text = parts.map { String(decoding: $0.map { (32...126).contains($0) ? $0 : 46 }, as: UTF8.self) }
    return "    hex:  \(hex.joined(separator: " | "))\n    text: \(text.joined(separator: " | "))"
}
/// Every six digits in a row that stand in `data`, in either encoding; `alone` are those with no other digit beside them.
private func sixDigits(in data: Data) -> (all: Set<Int>, alone: Set<Int>) {
    var all: Set<Int> = [], alone: Set<Int> = []
    data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
        for (step, start) in [(1, 0), (2, 0), (2, 1)] {
            var run = 0, value = 0, at = start
            while at <= bytes.count {
                let byte = at < bytes.count ? bytes[at] : 0
                if byte >= 48, byte <= 57, step == 1 || at + 1 < bytes.count && bytes[at + 1] == 0 {
                    run += 1
                    value = (value * 10 + Int(byte) - 48) % 1_000_000
                    if run >= 6 { all.insert(value) }
                } else {
                    if run == 6 { alone.insert(value) }
                    run = 0
                }
                at += step
            }
        }
    }
    return (all, alone)
}

/// The only real server, on this machine alone: a site that asks for a name and password itself (HTTP 401, or 407 as a
/// proxy does). An answer the test makes up in the browser never raises that question. Every address that starts with
/// /secret or /proxy asks. The browser reaches it only by its made-up public name, through the helper's own way out.
private final class Asking {
    let port: UInt16
    private let guardian = NSLock()
    private var seen: [(path: String, head: String)] = []
    private var names: [String] = []
    var asked: Set<String> { Set(paths.filter { $0.hasPrefix("/secret") }) }
    var paths: [String] { guardian.withLock { seen.map(\.path) } }
    var heads: [String] { guardian.withLock { seen.map(\.head) } }
    /// The names the way out looked up. It looks one up only for a request that brought its password.
    var looked: [String] { guardian.withLock { names } }

    /// The network as this test has it. No name is looked up, and a public address leads to this server; so does the near
    /// one, for a way out that forgot to refuse it.
    var network: AgentProxy.Network {
        let names = ["asks.test": [UInt8]([93, 184, 215, 14]), "asks-elsewhere.test": [93, 184, 215, 15], "near.test": [192, 168, 1, 1], "worker.test": [93, 184, 215, 16]], port = port
        return AgentProxy.Network(resolve: { [self] name in
                                      guardian.withLock { self.names.append(name) }
                                      return names[name].flatMap { AgentAddress($0) }.map { [$0] } ?? []
                                  }, here: { [] },
                                  dial: { address, wanted in
                                      guard names.values.contains(address.bytes) else { return AgentProxy.dial(address, wanted) }
                                      return wanted == 80 ? AgentProxy.dial(AgentAddress([127, 0, 0, 1])!, port) : nil
                                  })
    }

    init?() {
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, size) == 0 && listen(listener, 64) == 0 && getsockname(listener, $0, &size) == 0 } }
        guard bound else { return nil }
        port = UInt16(bigEndian: address.sin_port)
        Thread.detachNewThread { [self] in
            while case let client = accept(listener, nil, nil), client >= 0 {
                var bytes = [UInt8](repeating: 0, count: 8192), text = ""
                while !text.contains("\r\n\r\n"), case let count = recv(client, &bytes, bytes.count, 0), count > 0 { text += String(decoding: bytes[0..<count], as: UTF8.self) }
                let path = text.split(separator: " ").dropFirst().first.map(String.init) ?? ""
                let asks = path.hasPrefix("/secret"), likeProxy = path.hasPrefix("/proxy")
                guardian.withLock { seen.append((path, text)) }
                // A page whose own worker asks this site for something.
                let worker = "<title>Worker</title><script>const w = new Worker(URL.createObjectURL(new Blob([\"fetch('http://asks.test/worker-fetch').then(x => postMessage('got ' + x.status), () => postMessage('failed'))\"], { type: 'text/javascript' }))); w.onmessage = e => document.title = e.data</script>"
                let body = path == "/worker" ? worker : asks || likeProxy ? "<title>No entry</title>" : "<title>Open</title><img src='/secret-image'><iframe src='/secret-frame'></iframe><iframe src='http://asks-elsewhere.test/secret-other-site'></iframe><script>fetch('/secret-fetch').then(x => document.title = 'Got ' + x.status)</script>"
                let status = asks ? "401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"" : likeProxy ? "407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"agent\"" : "200 OK"
                let answer = "HTTP/1.1 \(status)\r\nContent-Type: text/html\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                _ = answer.withCString { Darwin.send(client, $0, strlen($0), 0) }
                Darwin.close(client)
            }
        }
    }
}
/// Listens on one port of every address of this Mac, for both kinds of connection, and answers nothing.
private final class Ears {
    let port: UInt16
    private let calls: Int32, packets: Int32

    init?() {
        calls = socket(AF_INET, SOCK_STREAM, 0)
        packets = socket(AF_INET, SOCK_DGRAM, 0)
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let files = [calls, packets]
        let bound = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { place in
                files.allSatisfy { bind($0, place, size) == 0 && getsockname($0, place, &size) == 0 }
            }
        }
        guard bound, listen(calls, 64) == 0 else { return nil }
        for file in files { _ = fcntl(file, F_SETFL, O_NONBLOCK) }
        port = UInt16(bigEndian: address.sin_port)
    }
    /// What came since it was asked last.
    func heard() -> Int { let (calls, packets) = apart(); return calls + packets }
    /// The same, connections and packets each on their own.
    func apart() -> (calls: Int, packets: Int) {
        var count = (calls: 0, packets: 0), byte: UInt8 = 0
        while case let client = accept(calls, nil, nil), client >= 0 { count.calls += 1; Darwin.close(client) }
        while recv(packets, &byte, 1, 0) >= 0 { count.packets += 1 }
        return count
    }
    /// The test's own call and packet: would it hear them?
    func hears(_ host: String) -> Bool {
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = inet_addr(host)
        let files = [socket(AF_INET, SOCK_STREAM, 0), socket(AF_INET, SOCK_DGRAM, 0)]
        defer { files.forEach { Darwin.close($0) } }
        withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { place in
                for file in files where connect(file, place, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 { _ = Darwin.send(file, "x", 1, 0) }
            }
        }
        var count = 0
        return soon { count += heard(); return count >= 2 }
    }
}
/// This Mac's own address in the network it stands in, when it has one.
private func ownAddress() -> String? {
    var first: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&first) == 0 else { return nil }
    defer { freeifaddrs(first) }
    var next = first
    while let entry = next?.pointee {
        if let own = AgentAddress(entry.ifa_addr), own.family == AF_INET, ![127, 169].contains(own.bytes[0]) { return own.text }
        next = entry.ifa_next
    }
    return nil
}
/// How many windows a process shows.
private func windowCount(_ pid: Int32) -> Int {
    (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []).filter { $0[kCGWindowOwnerPID as String] as? Int32 == pid }.count
}

/// The real browser process, with the test's own messages mixed in: they answer every request the pages
/// make, so there is no name look-up, and they look inside pages for the test. That the browser asks about
/// its requests is the helper's doing (E-11); those to `Asking` and to what is near go on to the helper's own way out.
private final class Rig: AgentProcess {
    private static let own = 1_000_000_000
    let child: AgentChild
    var pid: Int32 { child.pid }
    var keepsNothing: Bool { child.keepsNothing }
    var wall: AgentWall { child.wall }
    private let guardian = NSLock()
    private var buffer = Data()
    private var last = own
    private var answers: [Int: (Object) -> Void] = [:]
    private var posts: [(url: String, body: String)] = []
    private var sessions: [String] = []
    private var texts: [String] = []
    /// What a page is, by its address without the query; the request's method and body.
    let page: (String, String) -> (status: Int, headers: [String: String], body: String)

    init(_ child: AgentChild, page: @escaping (String, String) -> (status: Int, headers: [String: String], body: String)) { self.child = child; self.page = page }

    /// Every message of the helper passes here, and a fill carries its text as the first argument.
    func write(_ data: Data) {
        if let message = try? JSONSerialization.jsonObject(with: data.last == 0 ? data.dropLast() : data) as? Object, message["method"] as? String == "Runtime.callFunctionOn",
           let text = ((message["params"] as? Object)?["arguments"] as? [Object])?.first?["value"] as? String { guardian.withLock { texts.append(text) } }
        child.write(data)
    }
    /// What the helper filled into pages, in order.
    var filled: [String] { guardian.withLock { texts } }
    func close() { child.close() }
    var posted: [(url: String, body: String)] { guardian.withLock { posts } }
    var lastSession: String { guardian.withLock { sessions.last ?? "" } }
    func forget() { guardian.withLock { posts = [] } }

    func read(_ bytes: @escaping (Data) -> Bool, ended: @escaping () -> Void) {
        child.read({ [self] piece in
            buffer.append(piece)
            while let end = buffer.firstIndex(of: 0) {
                let message = Data(buffer[buffer.startIndex...end])
                buffer.removeSubrange(buffer.startIndex...end)
                let object = try! JSONSerialization.jsonObject(with: message.dropLast()) as! Object
                if let id = object["id"] as? Int, id > Self.own {
                    guardian.withLock { answers.removeValue(forKey: id) }?(object["result"] as? Object ?? [:])
                } else if object["method"] as? String == "Fetch.requestPaused", !Self.isReal(object["params"] as! Object) {
                    serve(object["params"] as! Object)
                } else {
                    if object["method"] as? String == "Target.attachedToTarget", object["sessionId"] == nil, let session = (object["params"] as? Object)?["sessionId"] as? String { guardian.withLock { sessions.append(session) } }
                    if !bytes(message) { return false }
                }
            }
            return true
        }, ended: ended)
    }
    private static func isReal(_ paused: Object) -> Bool {
        let host = URL(string: (paused["request"] as! Object)["url"] as! String)?.host ?? ""
        return ["127.0.0.1", "localhost", "::1", "[::1]", "asks.test", "asks-elsewhere.test", "near.test", "worker.test"].contains(host) || host.hasSuffix(".invalid")
    }
    private func serve(_ paused: Object) {
        let request = paused["request"] as! Object, url = request["url"] as! String, id = paused["requestId"]!
        if url == site + "/never" { return } // A server that does not answer.
        let body = request["postData"] as? String ?? ""
        if request["method"] as? String == "POST" { guardian.withLock { posts.append((url, body)) } }
        guard url.hasPrefix(site) || url.hasPrefix(other) else { return post("Fetch.failRequest", ["requestId": id, "errorReason": "Failed"]) }
        let answer = page(url, body)
        if answer.status == 0 { return post("Fetch.failRequest", ["requestId": id, "errorReason": "ConnectionRefused"]) }
        let headers = ["Content-Type": "text/html; charset=utf-8"].merging(answer.headers) { $1 }
        post("Fetch.fulfillRequest", ["requestId": id, "responseCode": answer.status, "responseHeaders": headers.map { ["name": $0.key, "value": $0.value] }, "body": Data(answer.body.utf8).base64EncodedString()])
    }
    func post(_ method: String, _ params: Object = [:], session: String? = nil, _ then: @escaping (Object) -> Void = { _ in }) {
        let id = guardian.withLock { () -> Int in last += 1; answers[last] = then; return last }
        var message: Object = ["id": id, "method": method, "params": params]
        if let session { message["sessionId"] = session }
        child.write(try! JSONSerialization.data(withJSONObject: message) + [0])
    }
    /// What a script in the newest tab gives; only for the test.
    func script(_ text: String, session: String? = nil) -> Any? {
        let done = DispatchSemaphore(value: 0)
        var value: Any?
        post("Runtime.evaluate", ["expression": text, "returnByValue": true, "awaitPromise": true, "userGesture": true], session: session ?? lastSession) { value = ($0["result"] as? Object)?["value"]; done.signal() }
        return done.wait(timeout: .now() + 8) == .success ? value : nil
    }
}

/// The Bridge's side, and what it can see.
private final class World {
    let folder: URL
    let server: Asking
    private(set) var rigs: [Rig] = []
    var rig: Rig { rigs.last! }
    private(set) var browser: AgentBrowser!
    private let guardian = NSLock()
    private var got: [Object] = []
    private var number = 0
    private(set) var codes = 0
    var states: [AgentBrowser.State] = []

    init(_ program: String, _ folder: URL, _ server: Asking, page: @escaping (String, String) -> (status: Int, headers: [String: String], body: String)) {
        self.folder = folder
        self.server = server
        browser = AgentBrowser(start: { [unowned self] in
            guard AgentLaunch.hasEnded(folder), AgentLaunch.prepare(folder) else { return .failure(.folderUnusable) }
            let windows = ProcessInfo.processInfo.environment["AGENT_TEST_WINDOW"] == "1"
            guard let proxy = AgentProxy(network: server.network),
                  let child = AgentChild(program: program, arguments: AgentLaunch.arguments(folder: folder.path, proxy: proxy.port) + (windows ? ["--disable-frame-rate-limit"] : ["--headless"]), folder: folder, wall: proxy) else { return .failure(.chromeUnusable) }
            let rig = Rig(child, page: page)
            rigs.append(rig)
            return .success(rig)
        }, items: Items(), list: { _ in [] }, mayFill: true, state: { [unowned self] in states.append($0) })
        browser.connected { [unowned self] message in guardian.withLock { got.append(message) } }
    }
    var told: [Object] { guardian.withLock { got } }
    func events(_ kind: String) -> [Object] { told.filter { $0["event"] as? String == kind } }
    func forget() { guardian.withLock { got = [] } }

    func ask(_ request: Object) -> Object? {
        number += 1
        let number = number
        browser.handle(["id": number, "request": request])
        guard soon(within: 40, { told.contains { $0["id"] as? Int == number } }) else { check(false, "no answer to \(request)"); return nil }
        return told.first { $0["id"] as? Int == number }?["result"] as? Object
    }
    func cdp(_ method: String, _ params: Object = [:], _ tab: String, doc: Int? = nil) -> Object? {
        var request: Object = ["op": "cdp", "method": method, "params": params, "tabId": tab]
        if let doc { request["docId"] = doc }
        return ask(request)
    }
    func open(_ url: String) -> String { ask(["op": "newTab", "url": url])?["tabId"] as? String ?? "none" }
    func go(_ url: String, _ tab: String) -> Bool { cdp("Page.navigate", ["url": url], tab) != nil }
    /// The newest document of a tab, and whether the Bridge was last told that it is locked.
    func last(_ tab: String) -> (doc: Int, url: String, locked: Bool) {
        let about = told.last { $0["tabId"] as? String == tab && $0["docId"] != nil }
        return (about?["docId"] as? Int ?? 0, about?["url"] as? String ?? "", about?["locked"] as? Bool ?? false)
    }
    func arrives(_ url: String, _ tab: String) -> Bool { soon { last(tab).url == url } && soon { rig.script("document.readyState") as? String == "complete" } }
    func nodes(_ tab: String) -> [Object]? { cdp("Accessibility.getFullAXTree", [:], tab)?["nodes"] as? [Object] }
    func reads(_ tab: String) -> Bool { cdp("Page.getFrameTree", [:], tab) != nil }
    func picture(_ tab: String) -> Data? { (cdp("Page.captureScreenshot", ["format": "jpeg", "quality": 40], tab)?["data"] as? String).flatMap { Data(base64Encoded: $0) } }
    func pictures(_ tab: String) -> Bool { picture(tab) != nil }
    /// The number of the element with this name, as the Bridge finds it.
    func node(_ name: String, _ tab: String) -> Int {
        nodes(tab)?.first { ($0["name"] as? Object)?["value"] as? String == name && $0["ignored"] as? Bool != true && ["textbox", "button", "link"].contains(($0["role"] as? Object)?["value"] as? String) }?["backendDOMNodeId"] as? Int ?? 0
    }
    func click(_ node: Int, _ tab: String, doc: Int? = nil) -> Bool { ask(["op": "click", "tabId": tab, "docId": doc ?? last(tab).doc, "backendNodeId": node]) != nil }
    func fill(_ field: String, _ node: Int, _ tab: String) -> String {
        let outcome = ask(["op": "fill", "itemId": itemID.uuidString, "field": field, "tabId": tab, "fieldRef": "\(last(tab).doc):\(node)"])?["outcome"] as? String ?? "none"
        if field == "totp", outcome == "filled" { codes += 1 }
        return outcome
    }
    /// A fresh tab on the form, filled and sent on to `action`. Beside each code goes the long word, by the same way.
    func signIn(_ field: String, action: String) -> String {
        let tab = open(site + "/form?to=" + action)
        guard soon({ last(tab).url.contains("/form") }), soon({ node("Field " + field, tab) != 0 }) else { check(false, "the form opens"); return tab }
        let box = node("Field " + field, tab), button = node("Send", tab), doc = last(tab).doc
        if field == "totp" { check(fill("username", node("Field username", tab), tab) == "filled", "fills the long word beside a code") }
        let outcome = fill(field, box, tab)
        if outcome != "filled" { print("  (the \(field) was not filled: \(outcome); the browser's folder keeps nothing: \(rig.keepsNothing))") }
        check(outcome == "filled", "fills a \(field) in a real page")
        check(!reads(tab) && !pictures(tab), "then the tab is closed to reading")
        check(click(button, tab, doc: doc), "but takes a click")
        return tab
    }
}

@main
private struct AgentLiveTests {
    static func main() throws {
        guard let program = ProcessInfo.processInfo.environment["AGENT_TEST_BROWSER"] else { return print("AgentLiveTests: skipped, no AGENT_TEST_BROWSER") }
        // Each line is written when it is printed, and a run that does not end stops here, before the machine's own limit: then
        // the log says how far it came. A run takes 3 to 9 minutes on GitHub's machines.
        setvbuf(stdout, nil, _IOLBF, 0)
        DispatchQueue.global().asyncAfter(deadline: .now() + 600) { print("✖ not done after 10 minutes"); _exit(1) }
        let base = URL(fileURLWithPath: "/tmp/agent-live-\(getpid())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: base) }
        guard let server = Asking() else { check(false, "the test's own site starts"); exit(1) }
        let world = World(program, base, server) { url, body in
            let address = URLComponents(string: url)!
            let query = Dictionary((address.queryItems ?? []).map { ($0.name, $0.value ?? "") }) { $1 }
            func html(_ text: String) -> (Int, [String: String], String) { (200, [:], "<!doctype html><title>\(address.path)</title><body>\(text)</body>") }
            func form(_ action: String) -> (Int, [String: String], String) {
                html("<style>body{background:#f00}</style><form method=post action=\"\(action)\"><input aria-label=\"Field username\" name=u><input aria-label=\"Field password\" name=p type=password><input aria-label=\"Field totp\" name=c inputmode=numeric><button>Send</button></form>")
            }
            switch address.path {
            case "/form": return body.isEmpty ? form(query["to"] ?? "/home") : form("/form")
            case "/boxed": return (200, ["Content-Security-Policy": "sandbox allow-scripts allow-forms"], form("/home").2)
            case "/boxed-opens": return (200, ["Content-Security-Policy": "sandbox allow-scripts allow-popups"], html("<p>Box</p>").2)
            case "/boxes": return html("<iframe width=400 sandbox=\"allow-scripts allow-forms\" src=\"/form\"></iframe>")
            case "/inside": return html("<iframe width=400 src=\"/form\"></iframe>")
            case "/again": return (303, ["Location": "/form"], "")
            case "/home": return html("<h1>Welcome</h1><button onclick=\"history.back()\">Back</button>")
            // A site that shows what was just sent: in its text, or in a frame of another site.
            case "/echo": return html("<p>You sent " + (body.components(separatedBy: "&").last?.components(separatedBy: "=").last ?? "") + "</p>")
            case "/frame": return html("<iframe width=300 src=\"\(other)/inner?" + (body.components(separatedBy: "&").last ?? "") + "\"></iframe>")
            case "/inner": return html("<p>Code " + (query["c"] ?? "none") + "</p>")
            // A site that puts the code back into the field itself: in the answer, or later by a script that kept it.
            case "/kept", "/restored":
                let code = body.components(separatedBy: "&").last?.components(separatedBy: "=").last ?? ""
                return address.path == "/kept" ? html("<input aria-label=\"Field totp\" name=c value=\"\(code)\">")
                    : html("<input aria-label=\"Field totp\" name=c><script>setTimeout(()=>{document.querySelector('input').value='\(code)'},300)</script>")
            case "/popups":
                return html("<button onclick=\"window.open('/home')\">Window</button><button onclick=\"window.open('/home','','noopener')\">Alone</button><a href=\"/home\" target=_blank>Blank</a>")
            case "/fields":
                return html("<input aria-label=Plain><input aria-label=Hidden type=PASSWORD><input aria-label=Code autocomplete=\"section-a one-time-code\"><input aria-label=Card autocomplete=cc-number><textarea aria-label=Long></textarea><div aria-label=Rich role=textbox contenteditable>x</div>")
            case "/things":
                return html("""
                <button onclick="alert('words');window.after=1">Alert</button><button onclick="window.said=confirm('words')">Confirm</button>
                <label>File<input type=file aria-label="File" onclick="window.chose=1"></label>
                <button onclick="window.count=(window.count||0)+1">Count</button><script>addEventListener('beforeunload',e=>{e.preventDefault()})</script>
                """)
            // A page with a service worker that asks another site for something when the page tells it to.
            case "/sw": return html("<script>navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(r => { navigator.serviceWorker.onmessage = e => document.title = e.data; r.active.postMessage('https://worker.test/sw-fetch') }, e => document.title = 'no worker ' + e.name)</script>")
            case "/sw.js": return (200, ["Content-Type": "text/javascript"], "addEventListener('message', e => fetch(e.data).then(x => 'got ' + x.status, () => 'failed').then(t => e.source.postMessage(t)))")
            case "/file": return (200, ["Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=x.bin"], "data")
            case "/refused": return (0, [:], "")
            default: return (204, [:], "")
            }
        }
        check(world.ask(["op": "open"]) != nil, "a real browser starts")
        fields(world)
        passwordWindows(world)
        workers(world)
        nearby(world)
        sandboxes(world)
        signIns(world)
        emptyWindows(world)
        shows(world)
        guard world.ask(["op": "open"]) != nil else { check(false, "opens again"); exit(1) }
        windows(world)
        things(world)
        turns(world)
        try leftovers(world)
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }

    static func sandboxes(_ world: World) {
        // The fields' text in every frame, read by the test itself.
        func typed(_ tab: String, _ frames: [String]) -> String {
            "\(([nil] + frames.map { $0 as String? }).map { frame in world.cdp("Accessibility.getFullAXTree", frame.map { ["frameId": $0] } ?? [:], tab) as Any })"
        }
        for (path, outcome) in [("/boxed", "field_gone"), ("/boxes", "field_gone"), ("/inside", "filled")] {
            let tab = world.open(site + path)
            check(world.arrives(site + path, tab), "\(path) opens")
            var node = 0, frames: [String] = []
            _ = soon {
                let tree = world.cdp("Page.getFrameTree", [:], tab)?["frameTree"] as? Object
                frames = (tree?["childFrames"] as? [Object] ?? []).compactMap { ($0["frame"] as? Object)?["id"] as? String }
                for frame in [nil] + frames.map({ $0 as String? }) where node == 0 {
                    let nodes = world.cdp("Accessibility.getFullAXTree", frame.map { ["frameId": $0] } ?? [:], tab)?["nodes"] as? [Object] ?? []
                    node = nodes.first { ($0["name"] as? Object)?["value"] as? String == "Field password" }?["backendDOMNodeId"] as? Int ?? 0
                }
                return node != 0
            }
            // Chromium runs a sandboxed frame in a process of its own, so the Bridge never gets a number for its field.
            check((node != 0) == (path != "/boxes"), "\(path): the password field is \(path == "/boxes" ? "out of reach" : "shown")")
            if path == "/boxed" { check(world.rig.script("self.origin + ' ' + location.origin") as? String == "null " + site, "a page in a sandbox has the site's address and no origin") }
            let got = world.fill("password", node, tab)
            check(got == outcome, "\(path): \(outcome == "filled" ? "a frame of the site itself is filled" : "is refused") (\(got))")
            if outcome != "filled" {
                check(world.reads(tab) && !typed(tab, frames).contains(password) && world.states.isEmpty, "\(path): the password did not get into the page")
            }
            if path == "/boxed" { check(world.rig.script("document.querySelector('[name=p]').value") as? String == "", "\(path): the page's own script sees an empty field") }
            _ = world.ask(["op": "closeTab", "tabId": tab])
        }
    }

    static func signIns(_ world: World) {
        var tab = world.signIn("password", action: "/home")
        check(world.arrives(site + "/home", tab) && world.reads(tab) && world.pictures(tab), "the next page opens the tab")
        check(soon { world.events("tab").last { $0["tabId"] as? String == tab }?["title"] as? String == "/home" }, "and its title is told")
        check(world.rig.posted.last?.body.contains("p=" + password) == true, "the site got the password")
        check(!"\(world.told)".contains(password), "the Bridge did not")

        // Back to the form (F-1): Chrome puts the code back into its field.
        tab = world.signIn("totp", action: "/home")
        _ = world.arrives(site + "/home", tab)
        let back = world.node("Back", tab)
        check(world.click(back, tab), "goes back")
        check(soon { world.last(tab).locked }, "a tab that goes back to the form is locked again")
        check(soon { (world.rig.script("location.pathname") as? String) == "/form" && world.rig.script("document.readyState") as? String == "complete" }, "the form is there")
        print("  (the code is in its field again: \((world.rig.script("document.querySelector('[name=c]').value") as? String ?? "").isEmpty ? "no" : "yes"))")
        check(!world.reads(tab) && !world.pictures(tab), "and nothing of it is read")
        check(world.go(site + "/home", tab) && world.arrives(site + "/home", tab) && world.reads(tab), "another address opens it")

        // Reading without a pause while the tab goes back, from the same site and from another one.
        for (place, name) in [(site, "the same site"), (other, "another site")] {
            tab = world.signIn("totp", action: place + "/home")
            _ = world.arrives(place + "/home", tab)
            var texts = 0, shots = 0, early = 0, kept = 0
            for round in 1...15 {
                // The page goes by itself, at another moment each time, while reads are on their way.
                _ = world.rig.script("setTimeout(()=>history.back(),\(round * 9)),1")
                let end = Date() + 8
                while !world.last(tab).locked, Date() < end {
                    if let nodes = world.nodes(tab) { texts += 1; if "\(nodes)".contains("Field totp") { early += 1 } }
                    if let picture = world.picture(tab) { shots += 1; if isForm(picture) { early += 1 } }
                }
                check(world.last(tab).locked && !world.reads(tab), "back from \(name): locked")
                _ = soon { (world.rig.script("location.pathname") as? String) == "/form" && world.rig.script("document.readyState") as? String == "complete" }
                if (world.rig.script("document.querySelector('[name=c]').value") as? String ?? "").count == 6 { kept += 1 }
                check(world.go(place + "/home", tab) && world.arrives(place + "/home", tab), "and opened by another address")
            }
            print("  (\(name): \(texts) texts and \(shots) pictures before the lock; the code was in its field again \(kept) of 15 times)")
            check(early == 0 && world.states.isEmpty, "back from \(name): no text and no picture of the form came out")
            _ = world.ask(["op": "closeTab", "tabId": tab])
        }

        // F-5: the form sent to itself, as after a wrong password.
        for (action, name) in [("/form", "a form that answers with itself"), ("/again", "a form that leads back to itself")] {
            for field in ["password", "totp"] {
                tab = world.signIn(field, action: action)
                check(world.arrives(site + "/form", tab), "\(name) opens the tab (\(field))")
                check(world.rig.script("[...document.querySelectorAll('input')].map(x=>x.value).join('')") as? String == "", "its fields are empty")
                check(world.nodes(tab) != nil && world.states.isEmpty, "and it can be read")
            }
        }
        // An error page and a reload.
        tab = world.signIn("password", action: "/refused")
        check(soon { world.rig.script("location.href") as? String == "chrome-error://chromewebdata/" } && !world.reads(tab), "an error page leaves it locked")
        _ = world.ask(["op": "closeTab", "tabId": tab])
    }

    /// D-7 and F-6 with a code that the site itself shows.
    static func shows(_ world: World) {
        for (action, picture) in [("/echo", false), ("/echo", true), ("/frame", true), ("/kept", false), ("/kept", true), ("/restored", false), ("/restored", true)] {
            let tab = world.signIn("totp", action: action)
            _ = world.arrives(site + action, tab)
            if action == "/frame" || action == "/restored" { usleep(700_000) } // The frame of the other site and the script come after the page.
            if action == "/kept" || action == "/restored" { check((world.rig.script("document.querySelector('[name=c]').value") as? String)?.count == 6, "\(action) has the code in its field again") }
            world.forget()
            let got = picture ? world.pictures(tab) : world.nodes(tab) != nil
            check(!got && world.states.last == .stopped && world.events("lock_all").count == 1, "\(picture ? "a picture" : "the text") of \(action) with the code stops everything")
            world.browser.handBack()
            for event in world.events("tab") { if let id = event["tabId"] as? String { _ = world.ask(["op": "closeTab", "tabId": id]) } }
            world.states = []
        }
        // E-13: the title alone. The frames, which every read starts with, carry no text.
        do {
            let tab = world.signIn("totp", action: "/home")
            _ = world.arrives(site + "/home", tab)
            let code = world.rig.posted.last?.body.components(separatedBy: "c=").last ?? ""
            world.forget()
            _ = world.rig.script("document.title='Inbox'")
            check(world.reads(tab) && world.events("tab").contains { $0["title"] as? String == "Inbox" } && world.states.isEmpty, "a title that changes is told with the next read")
            _ = world.rig.script("document.title='Code \(code)'")
            check(code.count == 6 && !world.reads(tab) && world.states.last == .stopped && world.events("lock_all").count == 1 && !"\(world.told)".contains(code), "a title with the code stops everything and is not told")
            world.browser.handBack()
            for event in world.events("tab") { if let id = event["tabId"] as? String { _ = world.ask(["op": "closeTab", "tabId": id]) } }
            world.states = []
        }
        // A window that the site makes itself (blob:) and that shows the code.
        for picture in [false, true] {
            let tab = world.signIn("totp", action: "/home")
            _ = world.arrives(site + "/home", tab)
            let code = world.rig.posted.last?.body.components(separatedBy: "c=").last ?? ""
            check(code.count == 6, "the site got the code")
            world.forget()
            _ = world.rig.script("String(window.open(URL.createObjectURL(new Blob(['<p>Code \(code)</p>'],{type:'text/html'}))))")
            check(soon { world.events("document").contains { ($0["url"] as? String)?.hasPrefix("blob:" + site) == true } }, "a blob: window of the site is told")
            let id = world.events("document").last?["tabId"] as? String ?? ""
            usleep(700_000)
            let got = picture ? world.pictures(id) : world.nodes(id) != nil
            check(!got && world.states.last == .stopped, "\(picture ? "a picture" : "the text") of a blob: window with the code stops everything")
            world.browser.handBack()
            for event in world.events("tab") { if let id = event["tabId"] as? String { _ = world.ask(["op": "closeTab", "tabId": id]) } }
            world.states = []
        }
        // A window without an address of its own, so there is no site to compare with: it is not given at all.
        for (name, page, script) in [
            ("an empty window", "/home", "var w=window.open('');w.document.body.innerHTML='<p>Code CODE</p>'"),
            ("a window that was emptied", "/home", "var w=window.open('/home');setTimeout(()=>{w.location='about:blank'},1500);setTimeout(()=>{w.document.body.innerHTML='<p>Code CODE</p>'},2500)"),
            ("a blob: window of a sandbox", "/boxed-opens", "String(window.open(URL.createObjectURL(new Blob(['<p>Code CODE</p>'],{type:'text/html'}))))"),
        ] {
            let tab = world.signIn("totp", action: page)
            _ = world.arrives(site + page, tab)
            let code = world.rig.posted.last?.body.components(separatedBy: "c=").last ?? ""
            check(code.count == 6, "\(name): the site got the code")
            world.forget()
            _ = world.rig.script(script.replacingOccurrences(of: "CODE", with: code))
            let shown = soon { (world.rig.script("document.body.innerText") as? String)?.contains(code) == true }
            check(shown, "\(name): shows the code")
            let id = world.told.compactMap { $0["tabId"] as? String }.last { $0 != tab } ?? ""
            check(!id.isEmpty && world.nodes(id) == nil && !world.pictures(id), "\(name): neither its text nor a picture is given")
            world.browser.takeOver(); world.browser.handBack()
            for event in world.events("tab") + world.events("document") { if let id = event["tabId"] as? String { _ = world.ask(["op": "closeTab", "tabId": id]) } }
            world.states = []
        }
        // The frame alone, without a code, is no reason to stop.
        let tab = world.signIn("password", action: "/frame")
        _ = world.arrives(site + "/frame", tab)
        check(soon { world.pictures(tab) } && world.states.isEmpty, "a picture of a page with a frame of another site is taken")
        _ = world.ask(["op": "closeTab", "tabId": tab])
    }

    static func emptyWindows(_ world: World) {
        let write = "w.document.write('<title>Code CODE</title><p>Code CODE</p>');w.document.close()"
        for (name, path, text) in [
            ("no content", "/nothing", "w.document.body.innerHTML='<p>Code CODE</p>'"),
            ("no content, written anew", "/nothing", write),
            ("no answer, written anew", "/never", write),
            ("no content, in its address and title", "/nothing", "w.document.title='Code CODE';w.location.hash='CODE'"),
            ("no content, written anew by itself", "/nothing", "w.eval(\"document.open();document.write('<title>Code CODE</title>');document.close()\")"),
        ] {
            let tab = world.signIn("totp", action: "/home")
            check(world.arrives(site + "/home", tab), "\(name): signed in, the tab opens")
            let code = world.rig.posted.last?.body.components(separatedBy: "c=").last ?? "", opener = world.rig.lastSession
            check(code.count == 6, "\(name): the site got the code")
            world.forget()
            _ = world.rig.script("window.w=window.open('\(path)');" + text.replacingOccurrences(of: "CODE", with: code) + ";0", session: opener)
            check(soon { world.events("tab").contains { $0["tabId"] as? String != tab } }, "\(name): the window is told")
            let id = world.events("tab").compactMap { $0["tabId"] as? String }.first { $0 != tab } ?? ""
            let shown = "[w.document.body&&w.document.body.innerText,w.document.title,w.location.href].join()"
            check(soon { (world.rig.script(shown, session: opener) as? String ?? "").contains(code) }, "\(name): the window does show the code")
            usleep(800_000) // Nothing should come, so there is nothing to wait for.
            check(!world.reads(id) && world.nodes(id) == nil && !world.pictures(id), "\(name): it is not read")
            check(!"\(world.told)".contains(code) && world.states.isEmpty, "\(name): the code is told nowhere")
            for id in [id, tab] { _ = world.ask(["op": "closeTab", "tabId": id]) }
        }
    }

    static func windows(_ world: World) {
        let tab = world.open(site + "/popups")
        _ = world.arrives(site + "/popups", tab)
        for name in ["Window", "Alone", "Blank"] {
            let button = world.node(name, tab), doc = world.last(tab).doc
            world.forget()
            check(world.click(button, tab, doc: doc), "\(name): takes a click")
            check(soon { world.events("document").contains { $0["url"] as? String == site + "/home" } }, "\(name): a window a page opens is told")
            let id = world.events("document").last?["tabId"] as? String ?? ""
            check(world.reads(id) && world.pictures(id), "\(name): it can be read")
            _ = world.ask(["op": "closeTab", "tabId": id])
            _ = world.go(site + "/popups", tab)
            _ = soon { world.last(tab).url == site + "/popups" && world.node(name, tab) != 0 }
        }
        // With a locked tab, such a window starts locked.
        let form = world.open(site + "/form?to=/home")
        _ = soon { world.node("Field password", form) != 0 }
        check(world.fill("password", world.node("Field password", form), form) == "filled", "another tab is filled")
        world.forget()
        world.rig.post("Target.createTarget", ["url": "about:blank"])
        check(soon { world.events("tab").contains { $0["locked"] as? Bool == true && $0["url"] as? String == "" } }, "a tab that nobody asked for starts locked while one is")
        for event in world.events("tab") { if let id = event["tabId"] as? String { _ = world.ask(["op": "closeTab", "tabId": id]) } }
        for id in [tab, form] { _ = world.ask(["op": "closeTab", "tabId": id]) }
    }

    /// What a real browser says about its fields.
    static func fields(_ world: World) {
        let tab = world.open(site + "/fields")
        _ = soon { world.node("Rich", tab) != 0 }
        for (name, secret) in [("Plain", false), ("Hidden", true), ("Code", true), ("Card", true), ("Long", false), ("Rich", false)] {
            let node = world.node(name, tab)
            check(node != 0 && world.ask(["op": "secretField", "tabId": tab, "docId": world.last(tab).doc, "backendNodeId": node])?["secret"] as? Bool == secret, "\(name): the page \(secret ? "marks" : "does not mark") it as a secret")
        }
        _ = world.ask(["op": "closeTab", "tabId": tab])
    }

    static func things(_ world: World) {
        let tab = world.open(site + "/things")
        _ = soon { world.node("Count", tab) != 0 }
        let session = world.rig.lastSession
        let front = world.open(site + "/home")
        _ = world.arrives(site + "/home", front)
        check(world.click(world.node("Count", tab), tab) && soon { world.rig.script("window.count", session: session) as? Int == 1 } && world.pictures(tab), "a tab in the background takes a click and a picture")
        for name in ["Alert", "Confirm"] { check(world.click(world.node(name, tab), tab), "\(name): the click ends") }
        check(soon { world.rig.script("window.after", session: session) as? Int == 1 && world.rig.script("window.said", session: session) as? Bool == false }, "dialogs are closed and refused")
        _ = world.click(world.node("File", tab), tab)
        check(soon { world.rig.script("window.chose", session: session) as? Int == 1 } && world.rig.script("document.querySelector('[type=file]').files.length", session: session) as? Int == 0, "no file is chosen")
        let asked = world.rig.script("Promise.all(['geolocation','notifications','camera','microphone','clipboard-read'].map(name=>navigator.permissions.query({name}).then(x=>x.state))).then(x=>x.join())", session: session) as? String
        check(asked == "denied,denied,denied,denied,denied", "what a site may ask for is refused: \(asked ?? "nothing")")
        check(world.go(site + "/home", tab) && soon { world.last(tab).url == site + "/home" }, "a page cannot keep the tab")
        // Files.
        check(!world.go(site + "/file", tab) && world.reads(tab), "a file is not downloaded, and the answer is only that it failed")
        let code = Process(), out = Pipe()
        code.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
        code.arguments = ["-nP", "-a", "-g", "\(world.rig.pid)", "-iTCP", "-sTCP:LISTEN", "-t"]
        code.standardOutput = out
        code.standardError = FileHandle.nullDevice
        try? code.run()
        code.waitUntilExit()
        check(out.fileHandleForReading.readDataToEndOfFile().isEmpty, "the browser listens on no port")
        for id in [tab, front] { _ = world.ask(["op": "closeTab", "tabId": id]) }
    }

    /// E-11: a site that asks for a name and password itself gets a no, and nobody sees a window.
    static func passwordWindows(_ world: World) {
        let server = world.server, start = "http://asks.test", tab = world.open(site + "/home")
        _ = world.arrives(site + "/home", tab)
        let session = world.rig.lastSession, before = windowCount(world.rig.pid)
        func title(_ wanted: String) -> Bool { soon { world.rig.script("document.readyState + ' ' + document.title", session: session) as? String == "complete " + wanted } }
        check(world.go(start + "/open", tab) && title("Got 401"), "a picture, frames and a script that are asked for a password are refused, and the page is done")
        check(server.asked == ["/secret-image", "/secret-frame", "/secret-other-site", "/secret-fetch"], "the site did ask each of them: \(server.asked.sorted())")
        check(world.go(start + "/secret", tab) && title("No entry"), "a page that asks for a password shows what the site says without one")
        // A site that uses the words of the browser's own way out.
        _ = world.go(start + "/proxy", tab)
        usleep(1_500_000)
        let tries = server.paths.filter { $0 == "/proxy" }.count
        check((1...4).contains(tries), "a site that asks like a proxy is asked a few times at most: \(tries)")
        check(!server.heads.contains { $0.lowercased().contains("proxy-") || $0.contains("YWdlbnQ6") }, "and no site ever gets the password of the way out")
        check(world.go(start + "/open", tab) && title("Got 401"), "the way out still works after that")
        world.browser.takeOver()
        _ = world.rig.script("void (location.href = '/secret-turn')", session: session)
        check(soon { server.asked.contains("/secret-turn") } && title("No entry"), "also during a person's turn")
        usleep(700_000) // A window takes a moment to show.
        check(windowCount(world.rig.pid) == before, "no password window is there: \(before) before, \(windowCount(world.rig.pid)) after")
        world.browser.handBack()
        world.states = [] // The checks that follow count on no turn and no stop before them.
        for event in world.events("tab") { if let id = event["tabId"] as? String { _ = world.ask(["op": "closeTab", "tabId": id]) } }
    }

    /// E-11 for workers, which never bring a page's question for a password: what their requests do is measured and told,
    /// and either way no password window shows.
    static func workers(_ world: World) {
        let server = world.server, tab = world.open(site + "/home")
        _ = world.arrives(site + "/home", tab)
        let session = world.rig.lastSession, before = windowCount(world.rig.pid)
        func title() -> String { world.rig.script("document.title", session: session) as? String ?? "" }
        /// The page at `path` is there and its worker has told how its request ended.
        func done(_ path: String) -> Bool {
            soon(within: 15) { world.rig.script("location.pathname", session: session) as? String == path && ["got ", "failed", "no worker"].contains { title().hasPrefix($0) } }
        }

        check(world.go("http://asks.test/worker", tab) && done("/worker"), "a dedicated worker's request ends: \(title())")
        let dedicated = server.paths.contains("/worker-fetch")
        check(dedicated ? title() == "got 200" : title() == "failed", "a dedicated worker's request either reaches the site or fails: \(title())")

        check(world.go(site + "/sw", tab) && done("/sw") && !title().hasPrefix("no worker"), "a service worker starts: \(title())")
        // The way out tells nothing back; it looks the name up only when the password came along, then refuses the port.
        let service = server.looked.contains("worker.test")
        check(title() == "failed", "a service worker's request ends in a failure here: \(title())")
        usleep(700_000) // A window takes a moment to show.
        let after = windowCount(world.rig.pid)
        check(after == before, "no password window is there for workers: \(before) before, \(after) after")
        print("AgentLiveTests: a dedicated worker's request \(dedicated ? "reached the site" : "failed"); a service worker's request \(service ? "came with the password" : "came without the password"); windows \(before) before, \(after) after")
        _ = world.ask(["op": "closeTab", "tabId": tab])
    }

    /// Nothing that is this Mac, or stands next to it, hears anything from a page.
    static func nearby(_ world: World) {
        let server = world.server, tab = world.open(site + "/home")
        _ = world.arrives(site + "/home", tab)
        let session = world.rig.lastSession
        check(world.go("http://asks.test/near-control", tab) && soon { server.paths.contains("/near-control") }, "the test's own site is told of what reaches it")
        let near = ["127.0.0.1", "localhost", "a.localhost", "[::1]", "[::ffff:127.0.0.1]", "127.1", "2130706433"].map { "http://\($0):\(server.port)/near" } + ["http://near.test/near"]
        for url in near { _ = world.go(url, tab) }
        _ = world.go("http://asks.test/near-control", tab)
        _ = world.rig.script("Promise.all(\(near).map(url => fetch(url, { mode: 'no-cors' }).catch(() => 0))).then(() => 1)", session: session)
        check(!server.paths.contains("/near"), "no way to write this Mac's address reaches it")

        guard let ears = Ears() else { return check(false, "the test can listen") }
        let hosts = ["127.0.0.1"] + [ownAddress()].compactMap { $0 }
        check(hosts.allSatisfy(ears.hears), "it hears what comes to \(hosts.count) address(es) of this Mac")
        _ = ears.heard()
        var heard = 0, noises: [String] = []
        /// What reached this Mac since the last step, and after which step.
        func listen(_ step: String) {
            let (calls, packets) = ears.apart()
            heard += calls + packets
            if calls + packets > 0 { noises.append("\(step): \(calls) connection(s), \(packets) packet(s)") }
        }
        for host in hosts {
            let place = "\(host):\(ears.port)"
            _ = world.go("http://\(place)/", tab)
            _ = world.go("http://asks.test/near-control", tab)
            listen("a page at \(host)")
            let tried = world.rig.script("""
            new Promise(done => {
              const over = setTimeout(() => done('time'), 5000)
              new WebSocket('ws://\(place)/').onerror = () => { window.refused = true }
              const call = new RTCPeerConnection({ iceServers: [{ urls: 'stun:\(place)' }, { urls: ['turn:\(place)?transport=udp', 'turn:\(place)?transport=tcp'], username: 'a', credential: 'b' }] })
              const found = []
              call.onicecandidate = event => { if (event.candidate) found.push(event.candidate.candidate); else { clearTimeout(over); setTimeout(() => done(found.join() || 'none'), 1000) } }
              call.createDataChannel('x')
              call.createOffer().then(offer => call.setLocalDescription(offer))
            })
            """, session: session) as? String
            check(tried != nil && tried?.contains("typ") == false, "a call finds no address of this Mac: \(tried ?? "no answer")")
            listen("a socket and a call to \(host)")
            // Only a safe page may open this kind.
            _ = world.go(site + "/home", tab)
            _ = world.arrives(site + "/home", tab)
            check(world.rig.script("new WebTransport('https://\(place)/').ready.then(() => 'open', () => 'refused')", session: session) as? String == "refused", "a page's fast connection is refused")
            listen("a fast connection to \(host)")
        }
        usleep(1_000_000)
        listen("afterwards")
        if heard > 0 { print("  (\(noises.joined(separator: "; ")))") }
        check(heard == 0, "pages, sockets and calls all stay away from this Mac: \(heard)")
        _ = world.ask(["op": "closeTab", "tabId": tab])
        world.forget()
    }

    static func turns(_ world: World) {
        let tab = world.open(site + "/form?to=/home")
        _ = soon { world.node("Field totp", tab) != 0 }
        world.browser.takeOver()
        check(!world.reads(tab) && !world.go(site + "/home", tab), "nothing is done during a person's turn")
        _ = world.rig.script("document.querySelector('[name=p]').value='typed-canary'")
        world.forget()
        world.browser.handBack()
        let new = world.events("tab").first?["tabId"] as? String ?? ""
        check(new != tab && !world.reads(tab) && !world.reads(new), "given back: a new name, and locked")
        check(world.go(site + "/home", new) && world.arrives(site + "/home", new) && world.reads(new), "another address opens it")
        _ = world.ask(["op": "closeTab", "tabId": new])
    }

    /// What is on the disk after fills, a crash, and the end.
    static func leftovers(_ world: World) throws {
        let files = FileManager.default
        func dumps() -> Set<String> {
            Set([files.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Google"), world.folder].flatMap { root in
                (files.enumerator(atPath: root.path)?.allObjects as? [String] ?? []).filter { $0.hasSuffix(".dmp") }.map { root.path + "/" + $0 }
            })
        }
        let before = dumps()
        let tab = world.signIn("password", action: "/wait") // 204: the password stays in the page.
        // Chrome refuses to end a page whose form is still on its way; so it is asked until it did.
        let page = world.rig.lastSession
        check(soon { world.rig.post("Page.crash", session: page); usleep(300_000); return world.events("gone").contains { $0["tabId"] as? String == tab } },
              "a page that crashes is told gone")
        usleep(2_000_000)
        check(dumps() == before && AgentLaunch.keepsNothing(world.folder), "a page that crashes leaves no copy of its memory")
        // The long word once more, in the very field that takes the codes.
        let plain = world.open(site + "/form?to=/wait")
        _ = soon { world.node("Field totp", plain) != 0 }
        check(world.fill("username", world.node("Field totp", plain), plain) == "filled" && world.click(world.node("Send", plain), plain), "the field for codes takes the long word")
        let code = world.signIn("totp", action: "/wait")
        let shown = world.rig.script("document.querySelector('[name=c]').value") as? String ?? ""
        check(shown.count == 6 && !world.reads(code), "a page that stays after sending stays locked")
        let pid = world.rig.pid
        world.browser.end()
        check(kill(-pid, 0) != 0, "the browser and all its processes end")
        search(world, last: shown)
    }

    /// Looks for every text that was filled in every file of the browser's folder, and says what stands around a find. Six
    /// digits can also be in a file by chance, the long word cannot: how often that happens is counted in the same files.
    static func search(_ world: World, last: String) {
        let sample = Data("a123456b7654321".utf8) + "x\(word)024680".data(using: .utf16LittleEndian)!, digits = sixDigits(in: sample)
        check(places(of: "123456", as: .utf8, in: sample) == [1..<7] && places(of: word, as: .utf16LittleEndian, in: sample).count == 1 && places(of: word, as: .utf8, in: sample).isEmpty
              && digits.all == [123456, 765432, 654321, 24680] && digits.alone == [123456, 24680], "the search finds a text in both encodings and counts six digits")

        let texts = world.rigs.flatMap(\.filled), codes = Set(texts.filter { $0.count == 6 && Int($0) != nil })
        check(codes.contains(last) && codes.count > 1 && texts.filter(codes.contains).count >= world.codes && Set(texts) == codes.union([password, word]), "every text that was filled is known: \(world.codes) codes, \(codes.count) different")

        var found: [String: Int] = [:], all: Set<Int> = [], alone: Set<Int> = [], drawn: Set<Int> = [], size = 0, drawnSize = 0, most: [(name: String, count: Int)] = []
        let kinds = [("code", codes), ("long word", [word]), ("password", [password, "typed-canary"])]
        for case let name as String in FileManager.default.enumerator(atPath: world.folder.path) ?? FileManager.DirectoryEnumerator() {
            guard let data = FileManager.default.contents(atPath: world.folder.path + "/" + name) else { continue }
            for (kind, wanted) in kinds {
                for text in wanted.sorted() {
                    for encoding in encodings {
                        for place in places(of: text, as: encoding.as, in: data) {
                            found[kind + encoding.name, default: 0] += 1
                            if found[kind + encoding.name]! <= 10 { print("  (\(kind) \(text) in \(name), byte \(place.lowerBound) of \(data.count), \(encoding.name))\n\(around(place, in: data))") }
                        }
                    }
                }
            }
            let digits = sixDigits(in: data)
            all.formUnion(digits.all); alone.formUnion(digits.alone); size += data.count
            most.append((name, digits.all.count))
            // The caches of what the browser draws.
            if ["GPUCache", "GPUPersistentCache", "ShaderCache", "DawnGraphiteCache", "GraphiteDawnCache"].contains(where: { name.contains($0) }) { drawn.formUnion(digits.all); drawnSize += data.count }
        }
        let filled = Set(codes.compactMap { Int($0) })
        print("  (by chance: of \(1_000_000 - filled.count) codes that were never filled, \(all.subtracting(filled).count) are in the \(most.count) files of \(size) bytes, \(alone.subtracting(filled).count) of them with no digit beside; \(drawn.subtracting(filled).count) are in the drawing caches of \(drawnSize) bytes)")
        check(drawnSize == 0, "the browser keeps no drawing cache on the disk")
        for (name, count) in most.sorted(by: { $0.count > $1.count }).prefix(8) { print("  (\(count) in \(name))") }
        for (kind, _) in kinds {
            for encoding in encodings { check(found[kind + encoding.name] == nil, "no \(kind) that was filled is left in the browser's folder, as \(encoding.name)") }
        }
    }
}
