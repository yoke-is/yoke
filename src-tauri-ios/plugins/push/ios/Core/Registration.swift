import Foundation

/// Main-thread state for one permission request and its subsequent APNs callback.
public final class Registration {
    public enum Outcome: Equatable { case token(String), denied, failed }
    public enum Permission: Equatable { case granted, denied, failed }
    private var generation = 0
    private var completion: ((Outcome) -> Void)?
    private var awaitingToken = false
    public init() {}

    @discardableResult public func begin(
        permission: (@escaping (Permission) -> Void) -> Void,
        register: @escaping (Int) -> Void,
        complete: @escaping (Outcome) -> Void
    ) -> Int? {
        guard completion == nil else { return nil }
        generation += 1
        let turn = generation
        completion = complete
        permission { [weak self] answer in
            guard let self = self, self.generation == turn, self.completion != nil else { return }
            guard answer != .failed else { self.finish(.failed); return }
            guard answer == .granted else { self.finish(.denied); return }
            self.awaitingToken = true
            register(turn)
        }
        return turn
    }
    public func received(_ data: Data) {
        guard awaitingToken else { return }
        // Match the relay's accepted token range, preserving every byte (including leading zeroes).
        guard (32...100).contains(data.count) else { finish(.failed); return }
        finish(.token(data.map { String(format: "%02x", $0) }.joined()))
    }
    public func failed() { if awaitingToken { finish(.failed) } }
    public func expire(_ turn: Int) {
        if generation == turn && awaitingToken { finish(.failed) }
    }
    private func finish(_ outcome: Outcome) {
        let done = completion
        completion = nil
        awaitingToken = false
        done?(outcome)
    }
}
