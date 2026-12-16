import Foundation

/// The private pipe to the Agent's browser (D-4). Only this class knows the browser's message numbers:
/// the Bridge has its own, and no answer, error text or event goes from here to the Bridge by itself.
///
/// `call` waits for its answer, so it never runs on the thread that calls `received`.
final class AgentPipe {
    /// A page cannot make the helper hold more than this for one message.
    static let longest = 128 << 20

    private let write: (Data) -> Void
    private let lock = NSLock()
    private var buffer = Data()
    private var lastNumber = 0
    private var waiting: [Int: Waiter] = [:]
    private(set) var ended = false
    /// Method, parameters and session of each event, in order, on the thread that calls `received`.
    var onEvent: (String, [String: Any], String?) -> Void = { _, _, _ in }

    private final class Waiter { let done = DispatchSemaphore(value: 0); var result: [String: Any]? }

    /// `write` takes one whole message and may be called from any thread.
    init(write: @escaping (Data) -> Void) { self.write = write }

    /// The browser's answer, or nil when it refused, ended, or took too long.
    func call(_ method: String, _ params: [String: Any] = [:], session: String? = nil, seconds: Double = 15) -> [String: Any]? {
        let waiter = Waiter()
        guard let number = send(method, params, session, waiter) else { return nil }
        let inTime = waiter.done.wait(timeout: .now() + seconds) == .success
        return lock.withLock {
            waiting[number] = nil
            return inTime ? waiter.result : nil
        }
    }

    /// Sent without waiting for the answer, which is dropped.
    func post(_ method: String, _ params: [String: Any] = [:], session: String? = nil) { _ = send(method, params, session, nil) }

    private func send(_ method: String, _ params: [String: Any], _ session: String?, _ waiter: Waiter?) -> Int? {
        lock.withLock {
            guard !ended else { return nil }
            lastNumber += 1
            var message: [String: Any] = ["id": lastNumber, "method": method, "params": params]
            if let session { message["sessionId"] = session }
            guard let data = try? JSONSerialization.data(withJSONObject: message) else { return nil }
            waiting[lastNumber] = waiter
            // Inside the lock: messages leave in the order of their numbers.
            write(data + [0])
            return lastNumber
        }
    }

    /// Bytes from the browser: messages end in a zero byte. False when the browser must be closed.
    func received(_ bytes: Data) -> Bool {
        buffer.append(bytes)
        while let end = buffer.firstIndex(of: 0) {
            let message = Data(buffer[buffer.startIndex..<end])
            buffer.removeSubrange(buffer.startIndex...end)
            guard let object = try? JSONSerialization.jsonObject(with: message) as? [String: Any] else { return false }
            if let number = object["id"] as? Int {
                lock.withLock {
                    guard let waiter = waiting[number] else { return }
                    waiter.result = object["result"] as? [String: Any]
                    waiter.done.signal()
                }
            } else if let method = object["method"] as? String {
                onEvent(method, object["params"] as? [String: Any] ?? [:], object["sessionId"] as? String)
            }
        }
        return buffer.count <= Self.longest
    }

    /// The browser is gone: every call that waits gets nil.
    func end() {
        lock.withLock {
            ended = true
            waiting.values.forEach { $0.done.signal() }
            waiting = [:]
        }
    }
}
