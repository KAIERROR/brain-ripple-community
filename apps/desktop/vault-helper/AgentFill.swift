import Foundation

/// One fill: the page side of `VaultFiller` (D-8), and the item it loads, so that the last check knows
/// which sites to compare. Made for one request and then dropped.
///
/// Step one is in the helper: `VaultFiller` compares the address the browser reports for the field's
/// frame, and nothing has been sent by then. Step two sends the text into an isolated world made in
/// that very document, bound to that very element; the same function looks once more, writes, and only
/// then tells the page. The page cannot see the function, nor replace what it calls.
final class AgentFill: VaultPage, VaultItemSource {
    private let call: (String, [String: Any]) -> [String: Any]?
    private let items: VaultItemSource
    private let doc: Int
    private let current: () -> Int?
    /// Locks the tab for this document (D-5); false when it shows another one by now.
    private let lock: () -> Bool
    private let arm: (String, VaultField, [VaultOrigin], Date?) -> Void
    private let now: () -> Date
    private var item: VaultLoginItem?
    private var field: Field?

    private struct Field { let frame: String; let loader: String; let object: String }

    /// `call` goes to the tab's own session. `current` is the tab's document number now.
    init(doc: Int, items: VaultItemSource, call: @escaping (String, [String: Any]) -> [String: Any]?, current: @escaping () -> Int?,
         lock: @escaping () -> Bool, arm: @escaping (String, VaultField, [VaultOrigin], Date?) -> Void, now: @escaping () -> Date = Date.init) {
        self.doc = doc
        self.items = items
        self.call = call
        self.current = current
        self.lock = lock
        self.arm = arm
        self.now = now
    }

    /// `<document>:<element>` (E-12), exactly as the Bridge writes it.
    static func parts(_ ref: String) -> (doc: Int, node: Int)? {
        let parts = ref.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2, parts.allSatisfy({ (1...15).contains($0.utf8.count) && $0.utf8.allSatisfy { (48...57).contains($0) } }),
              let doc = Int(parts[0]), let node = Int(parts[1]), doc > 0 else { return nil }
        return (doc, node)
    }

    func load(_ id: UUID) -> Data? {
        let data = items.load(id)
        item = data.flatMap { try? JSONDecoder().decode(VaultLoginItem.self, from: $0) }
        return data
    }

    func frameURL(tabID: String, fieldRef: String) -> String? {
        guard let at = Self.parts(fieldRef), at.doc == doc else { return nil }
        if field == nil { field = find(at.node) }
        guard let field, let frame = frames().first(where: { $0.id == field.frame }), frame.loader == field.loader, current() == doc else { return nil }
        return frame.url
    }

    func element(tabID: String, fieldRef: String) -> VaultFieldElement? {
        guard let field, let answer = run(Self.look, on: field.object, []) as? [String: Any], let tag = answer["tag"] as? String,
              let type = answer["type"] as? String, let editable = answer["editable"] as? Bool else { return nil }
        return VaultFieldElement(tag: tag, type: type, contentEditable: editable)
    }

    /// F-6: how long a filled code is looked for. Until it expires and then at least 30 seconds more, one period more
    /// when that is longer: many sites still take the code that long.
    static func watched(from now: Date, period: Double) -> Date {
        let expires = ((now.timeIntervalSince1970 / period).rounded(.down) + 1) * period
        return Date(timeIntervalSince1970: expires + max(period, 30))
    }

    func insert(_ text: String, tabID: String, fieldRef: String, frameURL: String, field kind: VaultField) -> Bool {
        guard let field, let item, let origin = VaultOrigin(frameURL: frameURL) else { return false }
        if kind != .username {
            // Lock first, then remember what to look for, then write. Locked stays locked, however this ends.
            guard lock() else { return false }
            let until = kind == .totp ? Self.watched(from: now(), period: Double(item.totp?.period ?? 30)) : nil
            arm(text, kind, item.origins.compactMap { VaultOrigin(origin: $0) }, until)
        }
        guard self.frameURL(tabID: tabID, fieldRef: fieldRef) == frameURL else { return false }
        return run(Self.write, on: field.object, [text, origin.description, kind.inputTypes.sorted()]) as? Bool == true
    }

    // MARK: Finding the field

    private struct Frame { let id: String; let loader: String; let url: String }

    private func frames() -> [Frame] {
        var found: [Frame] = []
        func walk(_ tree: [String: Any]) {
            if let frame = tree["frame"] as? [String: Any], let id = frame["id"] as? String, let loader = frame["loaderId"] as? String, let url = frame["url"] as? String {
                found.append(Frame(id: id, loader: loader, url: url))
            }
            for child in tree["childFrames"] as? [[String: Any]] ?? [] { walk(child) }
        }
        if let tree = call("Page.getFrameTree", [:])?["frameTree"] as? [String: Any] { walk(tree) }
        return found
    }

    /// The frame is the one whose own tree lists the element; exactly one does, or nothing is filled. Asking for the
    /// element in the main frame first would also find one in a frame of the same site, under the wrong document (measured).
    private func find(_ node: Int) -> Field? {
        let listing = frames().filter { frame in
            let nodes = call("Accessibility.getFullAXTree", ["frameId": frame.id])?["nodes"] as? [[String: Any]] ?? []
            return nodes.contains { $0["backendDOMNodeId"] as? Int == node }
        }
        guard listing.count == 1, let frame = listing.first,
              let world = call("Page.createIsolatedWorld", ["frameId": frame.id, "worldName": "brain-ripple-fill"])?["executionContextId"] as? Int,
              let object = (call("DOM.resolveNode", ["backendNodeId": node, "executionContextId": world])?["object"] as? [String: Any])?["objectId"] as? String
        else { return nil }
        // `frameURL` reads the frame again after this: the same loader then means the world is in that document.
        return Field(frame: frame.id, loader: frame.loader, object: object)
    }

    // MARK: In the page

    private func run(_ function: String, on object: String, _ arguments: [Any]) -> Any? {
        let answer = call("Runtime.callFunctionOn", ["objectId": object, "functionDeclaration": function, "returnByValue": true,
                                                     "arguments": arguments.map { ["value": $0] }])
        guard answer?["exceptionDetails"] == nil else { return nil }
        return (answer?["result"] as? [String: Any])?["value"]
    }

    private static let look = """
    function () {
      if (!(this instanceof Element) || !this.isConnected || this.ownerDocument !== document || self.origin !== location.origin) return null;
      return { tag: this.localName, type: this instanceof HTMLInputElement ? this.type : '', editable: this.isContentEditable === true };
    }
    """

    /// Checks, writes, and only then tells the page. No `focus()` in between: it would let the page run.
    private static let write = """
    function (text, origin, types) {
      if (!(this instanceof HTMLInputElement) || !this.isConnected || this.ownerDocument !== document) return false;
      if (self.origin !== origin || location.origin !== origin) return false;
      if (!types.includes(this.type) || this.isContentEditable || this.disabled || this.readOnly) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, text);
      this.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    """
}
