import Foundation
import os

/// What was done in the vault: the number of the item, the action, its result, and the time, which the system adds.
enum VaultRecord {
    static func line(_ action: VaultOwner.Action, _ id: UUID, _ result: VaultOwner.Result) -> String {
        "\(action.rawValue) \(id.uuidString.lowercased()) \(result.rawValue)"
    }
    static func write(_ action: VaultOwner.Action, _ id: UUID, _ result: VaultOwner.Result) {
        Logger(subsystem: "ai.belld.brain-ripple.vault", category: "owner").notice("\(line(action, id, result), privacy: .public)")
    }
}
