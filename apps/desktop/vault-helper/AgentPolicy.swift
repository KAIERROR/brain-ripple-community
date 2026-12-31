import Foundation

enum AgentRequest: Equatable {
    case status
    case open
    case newTab(url: String)
    case closeTab(tabID: String)
    case click(tabID: String, docID: Int, node: Int)
    case cdp(AgentCommand, tabID: String, docID: Int?)
    case fill(Data, tabID: String)
    case items(tabID: String)
    case secretField(tabID: String, docID: Int, node: Int)

    static func parse(_ object: [String: Any]) -> AgentRequest? {
        var fields = AgentFields(object)
        guard let op = fields.text("op", max: 20) else { return nil }
        let request: AgentRequest?
        switch op {
        case "status": request = .status
        case "open": request = .open
        case "newTab": request = fields.text("url", max: AgentURL.longest).flatMap { AgentURL.mayOpen($0) ? .newTab(url: $0) : nil }
        case "closeTab": request = fields.tab().map { .closeTab(tabID: $0) }
        case "items": request = fields.tab().map { .items(tabID: $0) }
        case "click":
            guard let tab = fields.tab(), let doc = fields.number("docId"), let node = fields.number("backendNodeId") else { return nil }
            request = .click(tabID: tab, docID: doc, node: node)
        case "secretField":
            guard let tab = fields.tab(), let doc = fields.number("docId"), let node = fields.number("backendNodeId") else { return nil }
            request = .secretField(tabID: tab, docID: doc, node: node)
        case "cdp":
            guard let tab = fields.tab(), let method = fields.text("method", max: 60),
                  let params = fields.object("params"), let command = AgentCommand(method: method, params: params) else { return nil }
            let doc = fields.number("docId")
            // E-12: what acts on the page names the document it was meant for; what reads does not take one.
            guard command.actsOnDocument == (doc != nil) else { return nil }
            request = .cdp(command, tabID: tab, docID: doc)
        case "fill":
            guard let tab = object["tabId"] as? String, let body = try? JSONSerialization.data(withJSONObject: object) else { return nil }
            return .fill(body, tabID: tab)
        default: return nil
        }
        return fields.empty ? request : nil
    }
}

/// The seven CDP methods the Bridge may have forwarded, rebuilt from checked values: nothing the Bridge
/// sent is passed on as it came.
enum AgentCommand: Equatable {
    case frameTree
    case navigate(String)
    case screenshot(format: String, quality: Int?)
    case accessibilityTree(frame: String?)
    case focus(node: Int)
    case insertText(String)
    case key(type: String, key: String, code: String?, virtualKey: Int?, text: String?)

    init?(method: String, params: [String: Any]) {
        var fields = AgentFields(params)
        switch method {
        case "Page.getFrameTree": self = .frameTree
        case "Page.navigate":
            guard let url = fields.text("url", max: AgentURL.longest), AgentURL.mayOpen(url) else { return nil }
            self = .navigate(url)
        case "Page.captureScreenshot":
            guard let format = fields.text("format", max: 4), ["jpeg", "png"].contains(format) else { return nil }
            let quality = fields.number("quality")
            guard quality.map({ $0 <= 100 }) ?? true else { return nil }
            self = .screenshot(format: format, quality: quality)
        case "Accessibility.getFullAXTree": self = .accessibilityTree(frame: fields.text("frameId", max: 100))
        case "DOM.focus":
            guard let node = fields.number("backendNodeId") else { return nil }
            self = .focus(node: node)
        case "Input.insertText":
            guard let text = fields.text("text", max: 20_000) else { return nil }
            self = .insertText(text)
        case "Input.dispatchKeyEvent":
            guard let type = fields.text("type", max: 10), ["keyDown", "keyUp"].contains(type),
                  let key = fields.text("key", max: 20) else { return nil }
            self = .key(type: type, key: key, code: fields.text("code", max: 20),
                        virtualKey: fields.number("windowsVirtualKeyCode"), text: fields.text("text", max: 4))
        default: return nil
        }
        // A field left over is one this method does not take, or one of the wrong kind.
        guard fields.empty else { return nil }
    }

    /// Does it do something in the page, so that it must name the document (E-12)?
    var actsOnDocument: Bool {
        switch self {
        case .focus, .insertText, .key: return true
        case .frameTree, .navigate, .screenshot, .accessibilityTree: return false
        }
    }

    /// Sent to the browser.
    var message: (method: String, params: [String: Any]) {
        switch self {
        case .frameTree: return ("Page.getFrameTree", [:])
        case let .navigate(url): return ("Page.navigate", ["url": url])
        case let .screenshot(format, quality):
            return ("Page.captureScreenshot", quality.map { ["format": format, "quality": $0] } ?? ["format": format])
        case let .accessibilityTree(frame): return ("Accessibility.getFullAXTree", frame.map { ["frameId": $0] } ?? [:])
        case let .focus(node): return ("DOM.focus", ["backendNodeId": node])
        case let .insertText(text): return ("Input.insertText", ["text": text])
        case let .key(type, key, code, virtualKey, text):
            var params: [String: Any] = ["type": type, "key": key]
            if let code { params["code"] = code }
            if let virtualKey { params["windowsVirtualKeyCode"] = virtualKey }
            if let text { params["text"] = text }
            return ("Input.dispatchKeyEvent", params)
        }
    }
}

enum AgentURL {
    static let longest = 8192

    /// D-3: only web pages and the empty page. Read from the raw text, before any URL parser can be more
    /// forgiving than the check: the scheme is written out in front and nothing in the text may be a
    /// space or a control character, which browsers strip.
    static func mayOpen(_ text: String) -> Bool {
        guard text.utf8.count <= longest, text.unicodeScalars.allSatisfy({ $0.value > 0x20 && !(0x7f...0xa0).contains($0.value) }) else { return false }
        return text == "about:blank" || isWeb(text)
    }

    static func isWeb(_ text: String) -> Bool {
        let start = text.prefix(8).lowercased()
        return (start.hasPrefix("http://") && text.count > 7) || (start == "https://" && text.count > 8)
    }
}

/// A JSON object read field by field. Whatever nobody took stays, and refuses the request.
struct AgentFields {
    private var left: [String: Any]
    init(_ object: [String: Any]) { left = object }
    var empty: Bool { left.isEmpty }

    mutating func text(_ name: String, max: Int) -> String? {
        guard let value = left[name] as? String, value.utf8.count <= max else { return nil }
        left[name] = nil
        return value
    }

    /// A whole number from 0 up. JSON `true` is a number to Foundation, so its type is checked.
    mutating func number(_ name: String) -> Int? {
        guard let value = left[name] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
              let number = Int(exactly: value.doubleValue), (0...1_000_000_000_000_000).contains(number) else { return nil }
        left[name] = nil
        return number
    }

    mutating func object(_ name: String) -> [String: Any]? {
        guard let value = left[name] as? [String: Any] else { return nil }
        left[name] = nil
        return value
    }

    mutating func tab() -> String? {
        guard let value = left["tabId"] as? String, !value.isEmpty else { return nil }
        return text("tabId", max: 200)
    }
}
