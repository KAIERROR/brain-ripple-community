import Foundation
import Security

/// The desktop app's side of the helper: one line of setup, then the two buttons, all on the stdin the app
/// keeps open. Nothing the Bridge, a page or the Agent can reach leads here (E-10). When the app goes, its
/// end of the pipe closes, and the browser and the clear text go with it.
///
///   app → helper   {"socket":…,"token":…,"fill":true,"userId":…,"workspaceId":…}   first, once
///                  {"op":"takeover"}   {"op":"handback"}
///   helper → app   {"ready":true}   or   {"error":"setup"} and the end
///                  {"state":"agent"|"person"}   {"state":"stopped","reason":"secret_in_page"}
struct AgentApp {
    struct Setup: Equatable {
        let socket: String
        let token: String
        /// Does the Agent's command sandbox run? Without it nothing is filled or listed (D-2).
        let fill: Bool
        let owner: PairedOwner

        /// Exactly these five fields.
        static func parse(_ line: Data) -> Setup? {
            guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any], object.count == 5,
                  let socket = object["socket"] as? String, socket.hasPrefix("/"), let token = object["token"] as? String,
                  let fill = object["fill"] as? NSNumber, CFGetTypeID(fill) == CFBooleanGetTypeID(),
                  let user = object["userId"] as? String, let workspace = object["workspaceId"] as? String,
                  let owner = PairedOwner(workspaceID: workspace, userID: user) else { return nil }
            return Setup(socket: socket, token: token, fill: fill.boolValue, owner: owner)
        }
    }

    /// Runs until the app closes its end, or says something that is not in the list above.
    static func run(input: Int32, output: Int32, start: @escaping (PairedOwner) -> Result<AgentProcess, AgentRefusal>, vault: (PairedOwner) -> VaultItemSource) -> Int32 {
        // Its own queue: the app not reading must not hold up the browser's lock.
        let writer = DispatchQueue(label: "agent.app.write")
        func tell(_ object: [String: Any]) {
            guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
            writer.async { _ = AgentLines.write(data + [10], to: output) }
        }
        var lines = AgentLines(input)
        guard let setup = lines.next(longest: 4096).flatMap(Setup.parse) else { tell(["error": "setup"]); writer.sync {}; return 1 }
        let items = vault(setup.owner)
        let browser = AgentBrowser(start: { start(setup.owner) }, items: items, list: { VaultIndex.list(items.load(VaultIndex.number), for: $0) }, mayFill: setup.fill,
                                   state: { state in tell(state == .stopped ? ["state": state.rawValue, "reason": "secret_in_page"] : ["state": state.rawValue]) })
        guard let server = AgentServer(path: setup.socket, token: setup.token, browser: browser) else { tell(["error": "setup"]); writer.sync {}; return 1 }
        tell(["ready": true])
        reading: while let line = lines.next(longest: 4096) {
            switch (try? JSONSerialization.jsonObject(with: line)) as? [String: String] {
            case ["op": "takeover"]: browser.takeOver()
            case ["op": "handback"]: browser.handBack()
            default: break reading
            }
        }
        server.close()
        browser.end()
        return 0
    }

    /// The group this program was signed for; a helper without one reads no item (`VaultKeychain`).
    static func accessGroup() -> String {
        guard let task = SecTaskCreateFromSelf(nil) else { return "" }
        return (SecTaskCopyValueForEntitlement(task, "keychain-access-groups" as CFString, nil) as? [String])?.first ?? ""
    }
}
