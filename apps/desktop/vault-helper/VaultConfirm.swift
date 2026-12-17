import Foundation
import LocalAuthentication

/// Asks whether the person at this Mac is its owner. Only this program's own question counts; the app cannot say it was asked.
protocol VaultConfirming: AnyObject {
    /// `answer` comes once, on the main thread.
    func ask(_ action: VaultOwner.Action, _ answer: @escaping (Bool) -> Void)
    func cancel()
}

/// The system's own question: Touch ID, or the password of this Mac where there is no Touch ID.
final class VaultConfirm: VaultConfirming {
    private let make: () -> LAContext
    private var current: LAContext?

    init(make: @escaping () -> LAContext = { LAContext() }) { self.make = make }

    func ask(_ action: VaultOwner.Action, _ answer: @escaping (Bool) -> Void) {
        cancel()
        // A new one each time, and no finger used to unlock the Mac counts: one answer is for one action on one item.
        let context = make()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return answer(false) }
        current = context
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: Self.reason(action)) { yes, _ in
            DispatchQueue.main.async { answer(yes) }
        }
    }

    func cancel() {
        current?.invalidate()
        current = nil
    }

    /// The system writes 「Brain Ripple 正在嘗試」 before it. No name of an item: the question is also on a shared screen.
    static func reason(_ action: VaultOwner.Action) -> String {
        switch action {
        case .add: return "新增登入項目"
        case .view: return "顯示一組帳號和密碼"
        case .change: return "修改一個登入項目"
        case .delete: return "刪除一個登入項目"
        }
    }
}
