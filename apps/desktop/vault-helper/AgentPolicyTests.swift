import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

private func parse(_ json: String) -> AgentRequest? {
    (try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]).flatMap(AgentRequest.parse)
}
private func cdp(_ method: String, _ params: String, _ doc: String = "") -> AgentRequest? {
    parse("{\"op\":\"cdp\",\"method\":\"\(method)\",\"params\":\(params),\"tabId\":\"t1\"\(doc)}")
}

@main
private struct AgentPolicyTests {
    static func main() {
        check(parse("{\"op\":\"status\"}") == .status && parse("{\"op\":\"open\"}") == .open, "takes status and open")
        check(parse("{\"op\":\"open\",\"args\":[\"--remote-debugging-port=1\"]}") == nil && parse("{\"op\":\"open\",\"path\":\"/x\"}") == nil,
              "open takes no parameters")
        check(parse("{\"op\":\"newTab\",\"url\":\"https://a.test/\"}") == .newTab(url: "https://a.test/"), "opens a web page")
        check(parse("{\"op\":\"closeTab\",\"tabId\":\"t1\"}") == .closeTab(tabID: "t1")
              && parse("{\"op\":\"items\",\"tabId\":\"t1\"}") == .items(tabID: "t1"), "takes closeTab and items")
        check(parse("{\"op\":\"items\",\"tabId\":\"t1\",\"origin\":\"https://a.test\"}") == nil, "items takes only a tab")
        check(parse("{\"op\":\"click\",\"tabId\":\"t1\",\"docId\":3,\"backendNodeId\":9}") == .click(tabID: "t1", docID: 3, node: 9)
              && parse("{\"op\":\"click\",\"tabId\":\"t1\",\"backendNodeId\":9}") == nil, "a click names its document")
        check(parse("{\"op\":\"secretField\",\"tabId\":\"t1\",\"docId\":3,\"backendNodeId\":9}") == .secretField(tabID: "t1", docID: 3, node: 9)
              && parse("{\"op\":\"secretField\",\"tabId\":\"t1\",\"backendNodeId\":9}") == nil
              && parse("{\"op\":\"secretField\",\"tabId\":\"t1\",\"docId\":3,\"backendNodeId\":9,\"depth\":1}") == nil, "a question about a field names its document, and nothing more")
        for op in ["takeover", "handback", "lock", "unlock", "evaluate", ""] {
            check(parse("{\"op\":\"\(op)\"}") == nil, "refuses the request 「\(op)」")
        }

        // The seven methods, and nothing else.
        check(cdp("Page.getFrameTree", "{}") == .cdp(.frameTree, tabID: "t1", docID: nil)
              && cdp("Page.navigate", "{\"url\":\"http://a.test/\"}") == .cdp(.navigate("http://a.test/"), tabID: "t1", docID: nil)
              && cdp("Page.captureScreenshot", "{\"format\":\"jpeg\",\"quality\":70}") == .cdp(.screenshot(format: "jpeg", quality: 70), tabID: "t1", docID: nil)
              && cdp("Accessibility.getFullAXTree", "{\"frameId\":\"F\"}") == .cdp(.accessibilityTree(frame: "F"), tabID: "t1", docID: nil),
              "takes the four methods that read or navigate")
        check(cdp("DOM.focus", "{\"backendNodeId\":4}", ",\"docId\":1") == .cdp(.focus(node: 4), tabID: "t1", docID: 1)
              && cdp("Input.insertText", "{\"text\":\"hi\"}", ",\"docId\":1") == .cdp(.insertText("hi"), tabID: "t1", docID: 1)
              && cdp("Input.dispatchKeyEvent", "{\"type\":\"keyDown\",\"key\":\"Enter\",\"code\":\"Enter\",\"windowsVirtualKeyCode\":13,\"text\":\"\\r\"}", ",\"docId\":1")
              == .cdp(.key(type: "keyDown", key: "Enter", code: "Enter", virtualKey: 13, text: "\r"), tabID: "t1", docID: 1),
              "takes the three methods that act")
        check(cdp("DOM.focus", "{\"backendNodeId\":4}") == nil && cdp("Input.insertText", "{\"text\":\"hi\"}") == nil,
              "typing without a document is refused")
        for method in ["Runtime.evaluate", "Runtime.callFunctionOn", "Target.sendMessageToTarget", "Target.exposeDevToolsProtocol", "Target.createTarget",
                       "DOM.getDocument", "DOM.setAttributeValue", "DOM.setFileInputFiles", "DOMSnapshot.captureSnapshot", "Page.createIsolatedWorld",
                       "Page.addScriptToEvaluateOnNewDocument", "Page.setDocumentContent", "Page.startScreencast", "Page.printToPDF", "Network.getCookies",
                       "Storage.getCookies", "Fetch.enable", "IO.read", "Debugger.enable", "Autofill.trigger", "Extensions.loadUnpacked",
                       "Input.dispatchMouseEvent", "page.navigate", "Page.navigate "] {
            check(cdp(method, "{}") == nil && cdp(method, "{}", ",\"docId\":1") == nil, "refuses \(method)")
        }
        check(cdp("Target.sendMessageToTarget", "{\"message\":\"{\\\"id\\\":1,\\\"method\\\":\\\"Runtime.evaluate\\\"}\",\"targetId\":\"T\"}") == nil,
              "refuses a method wrapped in sendMessageToTarget")
        check(cdp("Input.dispatchKeyEvent", "{\"type\":\"keyDown\",\"key\":\"v\",\"commands\":[\"paste\"]}", ",\"docId\":1") == nil, "refuses commands on a key")
        check(cdp("Page.captureScreenshot", "{\"format\":\"jpeg\",\"captureBeyondViewport\":true}") == nil
              && cdp("Page.navigate", "{\"url\":\"https://a.test/\",\"frameId\":\"F\"}") == nil
              && cdp("Accessibility.getFullAXTree", "{\"frameId\":7}") == nil, "refuses a parameter that is not listed or of the wrong kind")
        check(cdp("DOM.focus", "{\"backendNodeId\":true}", ",\"docId\":1") == nil && cdp("DOM.focus", "{\"backendNodeId\":1.5}", ",\"docId\":1") == nil
              && cdp("DOM.focus", "{\"backendNodeId\":-1}", ",\"docId\":1") == nil, "a number is a whole number from 0 up")
        check(parse("{\"op\":\"cdp\",\"method\":\"Page.getFrameTree\",\"params\":{},\"tabId\":\"t1\",\"sessionId\":\"S\"}") == nil,
              "refuses a browser session from the Bridge")

        // Where a tab may go (D-3).
        for url in ["javascript:alert(1)", "file:///etc/hosts", "data:text/html,x", "blob:https://a.test/1", "chrome://settings", "view-source:https://a.test/",
                    "about:srcdoc", "about:blank#x", "ftp://a.test/", "https:a.test", "http://", "https://", "java\\tscript:alert(1)", " javascript:alert(1)",
                    "https://a.test/\\u0000", "https://a.test/a b", "\\u0001https://a.test/"] {
            check(parse("{\"op\":\"newTab\",\"url\":\"\(url)\"}") == nil && cdp("Page.navigate", "{\"url\":\"\(url)\"}") == nil, "does not go to \(url)")
        }
        check(cdp("Page.navigate", "{\"url\":\"about:blank\"}") != nil && cdp("Page.navigate", "{\"url\":\"HTTPS://a.test/\"}") != nil, "goes to about:blank and https in any case")

        // What is sent is rebuilt from the checked values.
        let sent = AgentCommand.screenshot(format: "png", quality: nil).message
        check(sent.method == "Page.captureScreenshot" && sent.params.count == 1 && sent.params["format"] as? String == "png", "sends only the checked fields")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
