import Foundation

/// A timer that can be called off.
public protocol TimerToken: AnyObject {
    func cancel()
}

/// The clock and the one serial context the engine lives in (contracts §180.2): everything the engine
/// touches runs through `async` and `after`, so its state needs no lock, and a test drives it with a
/// fake that moves time by hand. The provider's is `DispatchScheduler`.
public protocol Scheduler: AnyObject {
    /// Wall-clock time: the foreground lease (`fg_until`) is written by the app against the same clock.
    var now: Date { get }
    /// Runs `work` on the engine's context, after the work already queued there.
    func async(_ work: @escaping () -> Void)
    /// Runs `work` on the engine's context after `seconds`, unless the returned timer is cancelled first.
    func after(_ seconds: TimeInterval, _ work: @escaping () -> Void) -> TimerToken
}

public final class DispatchScheduler: Scheduler {
    private let queue: DispatchQueue

    public init(queue: DispatchQueue = DispatchQueue(label: "net.linekeeper.up.push.engine")) {
        self.queue = queue
    }

    public var now: Date { Date() }

    public func async(_ work: @escaping () -> Void) {
        queue.async(execute: work)
    }

    public func after(_ seconds: TimeInterval, _ work: @escaping () -> Void) -> TimerToken {
        let item = DispatchWorkItem(block: work)
        queue.asyncAfter(deadline: .now() + max(0, seconds), execute: item)
        return WorkItemTimer(item)
    }

    private final class WorkItemTimer: TimerToken {
        private let item: DispatchWorkItem
        init(_ item: DispatchWorkItem) { self.item = item }
        func cancel() { item.cancel() }
    }
}

/// The «quiet while the app is in front» lease (contracts §180.1 (e)). The app writes `fg_until = now + 20 s`
/// into the app group while its page is visible, every 10 s, and clears it when the page goes away; the
/// extension reads it at the moment it would post. A crash in front lets the lease lapse within 20 s.
public enum ForegroundLease {
    public static let duration: TimeInterval = 20
    public static let refresh: TimeInterval = 10
    /// A lease further ahead than `duration` cannot be one the app wrote a moment ago (the clock was set
    /// back, or the value is not ours): it counts as lapsed, so a notification is never swallowed for long.
    static let slack: TimeInterval = 5

    /// What the app writes at `now`.
    public static func until(from now: Date) -> Date {
        now.addingTimeInterval(duration)
    }

    public static func isActive(until: Date?, now: Date) -> Bool {
        guard let until else { return false }
        let left = until.timeIntervalSince(now)
        return left > 0 && left <= duration + slack
    }
}

/// `POST /api/notify/ack { ids }` (contracts §174.5, §180.2): ids wait `window` after the first, then go
/// out in batches of at most `batch`. A failed send is dropped (J.7 relays; a duplicate at worst). It lives
/// on the engine's context, as `Scheduler` says.
public final class AckBatcher {
    public static let window: TimeInterval = 0.3
    public static let batch = 50

    private let scheduler: Scheduler
    private let send: ([String]) -> Void
    private var waiting: [String] = []
    private var timer: TimerToken?

    public init(scheduler: Scheduler, send: @escaping ([String]) -> Void) {
        self.scheduler = scheduler
        self.send = send
    }

    public func ack(_ id: String) {
        waiting.append(id)
        if timer != nil { return }
        timer = scheduler.after(AckBatcher.window) { [weak self] in self?.flush() }
    }

    /// Forgets what waits (the session ended; the ids belong to another token).
    public func cancel() {
        timer?.cancel()
        timer = nil
        waiting.removeAll()
    }

    private func flush() {
        timer = nil
        let ids = waiting
        waiting.removeAll()
        var start = 0
        while start < ids.count {
            let end = min(start + AckBatcher.batch, ids.count)
            send(Array(ids[start..<end]))
            start = end
        }
    }
}
