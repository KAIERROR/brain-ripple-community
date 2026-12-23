import Foundation
import os

/// What was done in the vault: the number of the item, the action, its result, and the time, which the system adds. For
/// a whole vault that is wiped: its two ids instead of a number.
enum VaultRecord {
    static func line(_ action: VaultOwner.Action, _ id: UUID, _ result: VaultOwner.Result) -> String {
        "\(action.rawValue) \(id.uuidString.lowercased()) \(result.rawValue)"
    }
    static func line(wiped owner: PairedOwner, _ gone: Bool) -> String {
        "wipe \(owner.name) \((gone ? VaultOwner.Result.done : .failed).rawValue)"
    }
    static func write(_ action: VaultOwner.Action, _ id: UUID, _ result: VaultOwner.Result) { write(line(action, id, result)) }
    static func write(wiped owner: PairedOwner, _ gone: Bool) { write(line(wiped: owner, gone)) }

    private static func write(_ line: String) {
        Logger(subsystem: "ai.belld.brain-ripple.vault", category: "owner").notice("\(line, privacy: .public)")
    }
}
