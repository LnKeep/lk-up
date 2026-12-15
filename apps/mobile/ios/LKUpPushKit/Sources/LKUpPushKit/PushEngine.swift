import Foundation

/// What the provider connects with: read from the app group and the keychain at each (re)start
/// (contracts §180.1 (d)). `url` is the server's base address, `pin` the stored SPKI fingerprint of its CA,
/// `cursor` the id of the last frame delivered, `generation` the number the app bumps whenever the token,
/// the server or the person changes.
public struct PushConfig: Equatable {
    public let url: URL
    public let token: String
    public let pin: String
    public let cursor: String?
    public let generation: Int

    public init(url: URL, token: String, pin: String, cursor: String?, generation: Int) {
        self.url = url
        self.token = token
        self.pin = pin
        self.cursor = cursor
        self.generation = generation
    }
}

public enum StoreRead: Equatable {
    case config(PushConfig)
    /// No token, no server or no pin: nothing to connect with (`no_token`).
    case missing
    /// Not readable now — the keychain item is unreadable before the first unlock after a reboot. Tried
    /// again at the next tick.
    case locked
}

/// What `status()` reports of the provider; the raw values are the strings the web app reads (§180.3).
public enum PushPhase: String, Equatable {
    case off
    case connecting
    case connected
    case reconnecting
    case stopped
}

/// The app group and the keychain as the engine sees them: `LocalPushShared.swift` in the extension is the
/// real one, the tests' is in memory. Every call is made on the engine's context.
public protocol PushStore: AnyObject {
    func read() -> StoreRead
    /// The last frame delivered. Ignored when the app has meanwhile moved on to another `generation`.
    func saveCursor(_ id: String, generation: Int)
    /// After `token_gone`: the item is deleted so that the app mints a new token at its next opening.
    func deleteToken()
    func writeState(_ phase: PushPhase, reason: StopReason?)
    /// `fg_until`: the end of the lease the app writes while its page is in front (§180.1 (e)).
    func foregroundUntil() -> Date?
}

/// The provider's loop (contracts §180.2): connect, read, and on the end of a stream ask the policy what
/// next. The same rules as the Android service's `NotifyEngine`, driven by events instead of a thread:
/// `start`, `stop` and `tick` are `NEAppPushProvider`'s `start()`, `stop(with:completionHandler:)` and
/// `handleTimerEvent()`; `reload` is the Darwin notification the app posts after a change.
///
/// - The backlog (everything before `ready`) is held and posted at `ready`, oldest first, only its newest
///   alerting; a stream that breaks before `ready` loses it and the cursor is not moved, so the next
///   connect asks again.
/// - A frame is handled once per engine life (the last `seenMax` ids), moves the cursor and is acked —
///   also inside the foreground lease, when it is not posted at all (the open app shows it).
/// - The response head must come within 8 s and the stream must show a byte within 60 s (more than twice
///   the 25 s keep-alive), else the connection is dropped and the policy decides.
/// - A refusal that is final ends the work with its reason; the engine then stays started and idle until
///   iOS stops the provider or the app changes the configuration (a new `generation`, a token that was
///   missing): a provider cannot end itself.
///
/// Every entry point may be called from any thread; the work runs on the scheduler's context.
public final class PushEngine {
    public static let headTimeout: TimeInterval = 8
    public static let silenceTimeout: TimeInterval = 60
    public static let seenMax = 500

    private enum Phase: Equatable {
        /// Not started, or stopped by iOS.
        case idle
        /// The keychain was not readable; the next tick tries again.
        case locked
        /// Ended for good with a reason.
        case stopped(StopReason)
        /// The request is out; the head has not come.
        case connecting
        /// The head came and the stream is being read.
        case streaming
        /// Waiting out the back-off.
        case waiting
    }

    private let store: PushStore
    private let connector: StreamConnector
    private let acker: AckSender
    private let sink: FrameSink
    private let scheduler: Scheduler
    private let policy: ReconnectPolicy
    private let version: String
    private var acks: AckBatcher!

    private var phase = Phase.idle
    private var config: PushConfig?
    private var cursor: String?
    private var attempt = 0
    private var connection: StreamHandle?
    private var parser: SseParser?
    private var headTimer: TimerToken?
    private var silenceTimer: TimerToken?
    private var retryTimer: TimerToken?
    private var retryAt: Date?
    private var headDeadline: Date?
    private var gotHead = false
    private var readyAt: Date?
    private var lastByteAt = Date.distantPast
    private var backlog: [Frame] = []
    private var seen = Set<String>()
    private var seenOrder: [String] = []

    public init(
        store: PushStore,
        connector: StreamConnector,
        acker: AckSender,
        sink: FrameSink,
        scheduler: Scheduler,
        policy: ReconnectPolicy = ReconnectPolicy(jitter: ReconnectPolicy.randomJitter),
        version: String
    ) {
        self.store = store
        self.connector = connector
        self.acker = acker
        self.sink = sink
        self.scheduler = scheduler
        self.policy = policy
        self.version = version
        self.acks = AckBatcher(scheduler: scheduler) { [weak self] ids in self?.sendAcks(ids) }
    }

    // MARK: - The provider's entry points

    /// `NEAppPushProvider.start()`: reads the store and connects.
    public func start() {
        scheduler.async { self.begin() }
    }

    /// `stop(with:completionHandler:)`: ends the work and writes `off`; `completion` runs when it is done.
    public func stop(completion: @escaping () -> Void = {}) {
        scheduler.async {
            self.cancelAll()
            self.phase = .idle
            self.config = nil
            self.write(.off, nil)
            completion()
        }
    }

    /// `handleTimerEvent()`: the watchdogs, then a look at the configuration. A token unreadable before the
    /// first unlock is tried again here; a changed `generation` reconnects.
    public func tick() {
        scheduler.async {
            self.checkDeadlines()
            self.checkConfiguration()
        }
    }

    /// The app changed something (the Darwin notification): re-read at once.
    public func reload() {
        scheduler.async { self.checkConfiguration() }
    }

    // MARK: - Starting

    private func begin() {
        cancelAll()
        switch readStore() {
        case .locked:
            phase = .locked
            write(.connecting, nil)
        case .missing:
            terminate(.noToken)
        case .config(let c):
            activate(c)
        }
    }

    /// A fresh session with `c`: the back-off, the delivered ids and the unsent acks belong to the old one.
    private func activate(_ c: PushConfig) {
        cancelAll()
        config = c
        cursor = c.cursor
        policy.reset()
        seen.removeAll()
        seenOrder.removeAll()
        write(.connecting, nil)
        connect()
    }

    private func connect() {
        guard let c = config else { return }
        attempt += 1
        let mine = attempt
        gotHead = false
        readyAt = nil
        backlog = []
        retryAt = nil
        phase = .connecting
        parser = SseParser { [weak self] event in self?.onSse(event, attempt: mine) }
        headDeadline = scheduler.now.addingTimeInterval(PushEngine.headTimeout)
        headTimer = scheduler.after(PushEngine.headTimeout) { [weak self] in self?.headTimedOut(mine) }
        let request = StreamRequest(url: c.url, token: c.token, pin: c.pin, version: version, lastEventId: cursor)
        connection = connector.open(request) { [weak self] event in
            guard let self else { return }
            self.scheduler.async { self.receive(event, attempt: mine) }
        }
    }

    // MARK: - Reading

    private func receive(_ event: StreamEvent, attempt mine: Int) {
        guard mine == attempt, phase == .connecting || phase == .streaming else { return }
        switch event {
        case .head(let head):
            headTimer?.cancel()
            headTimer = nil
            headDeadline = nil
            guard (200...299).contains(head.status) else {
                finish(.refused(status: head.status, retryAfter: head.retryAfter))
                return
            }
            guard PushEngine.isEventStream(head.contentType) else {
                finish(.refused(status: head.status, notStream: true))
                return
            }
            gotHead = true
            phase = .streaming
            lastByteAt = scheduler.now
            armSilence(after: PushEngine.silenceTimeout)
        case .bytes(let data):
            guard gotHead else { return }
            lastByteAt = scheduler.now
            parser?.feed(data)
        case .end:
            finish(gotHead ? .dropped(readyFor: readyAt.map { scheduler.now.timeIntervalSince($0) }) : .unreachable)
        }
    }

    static func isEventStream(_ contentType: String?) -> Bool {
        guard let contentType else { return false }
        let type = contentType.split(separator: ";", maxSplits: 1).first.map {
            $0.trimmingCharacters(in: .whitespaces).lowercased()
        }
        return type == "text/event-stream"
    }

    private func onSse(_ event: SseEvent, attempt mine: Int) {
        guard mine == attempt else { return }
        switch event.event {
        case "notification":
            guard let frame = Frames.parse(event.data) else { return }
            if seen.contains(frame.id) { return }
            if readyAt == nil { backlog.append(frame) } else { deliver(frame, alert: true) }
        case "ready":
            guard readyAt == nil else { return }
            readyAt = scheduler.now
            write(.connected, nil)
            let held = backlog
            backlog = []
            for (index, frame) in held.enumerated() { deliver(frame, alert: index == held.count - 1) }
        default:
            break
        }
    }

    private func deliver(_ frame: Frame, alert: Bool) {
        guard remember(frame.id) else { return }
        if !ForegroundLease.isActive(until: store.foregroundUntil(), now: scheduler.now) {
            sink.post(frame, alert: alert)
        }
        cursor = frame.id
        if let c = config { store.saveCursor(frame.id, generation: c.generation) }
        acks.ack(frame.id)
    }

    /// False when the id was handled in this engine's life.
    private func remember(_ id: String) -> Bool {
        guard seen.insert(id).inserted else { return false }
        seenOrder.append(id)
        if seenOrder.count > PushEngine.seenMax { seen.remove(seenOrder.removeFirst()) }
        return true
    }

    private func sendAcks(_ ids: [String]) {
        guard let c = config, phase != .idle else { return }
        acker.send(ids: ids, to: AckRequest(url: c.url, token: c.token, pin: c.pin, version: version))
    }

    // MARK: - Ending an attempt

    /// The attempt is over: drop the connection and ask the policy.
    private func finish(_ outcome: Outcome) {
        dropConnection()
        switch policy.next(outcome) {
        case .stop(let reason):
            terminate(reason)
        case .retry(let delay):
            phase = .waiting
            write(.reconnecting, nil)
            retryAt = scheduler.now.addingTimeInterval(delay)
            retryTimer = scheduler.after(delay) { [weak self] in self?.retryDue() }
        }
    }

    private func terminate(_ reason: StopReason) {
        dropConnection()
        retryTimer?.cancel()
        retryTimer = nil
        retryAt = nil
        acks.cancel()
        phase = .stopped(reason)
        if reason == .tokenGone { store.deleteToken() }
        write(.stopped, reason)
    }

    private func dropConnection() {
        connection?.cancel()
        connection = nil
        parser = nil
        backlog = []
        headTimer?.cancel()
        headTimer = nil
        headDeadline = nil
        silenceTimer?.cancel()
        silenceTimer = nil
    }

    private func cancelAll() {
        dropConnection()
        retryTimer?.cancel()
        retryTimer = nil
        retryAt = nil
        acks.cancel()
    }

    // MARK: - Timers and the tick

    private func headTimedOut(_ mine: Int) {
        guard mine == attempt, phase == .connecting else { return }
        finish(.unreachable)
    }

    private func armSilence(after seconds: TimeInterval) {
        silenceTimer?.cancel()
        silenceTimer = scheduler.after(seconds) { [weak self] in self?.silenceDue() }
    }

    private func silenceDue() {
        guard phase == .streaming else { return }
        let quiet = scheduler.now.timeIntervalSince(lastByteAt)
        if quiet >= PushEngine.silenceTimeout - 0.001 {
            finish(.dropped(readyFor: readyAt.map { scheduler.now.timeIntervalSince($0) }))
        } else {
            armSilence(after: PushEngine.silenceTimeout - quiet)
        }
    }

    private func retryDue() {
        guard phase == .waiting else { return }
        connect()
    }

    /// A timer the system held back while the process was suspended is checked by hand at each tick.
    private func checkDeadlines() {
        switch phase {
        case .connecting:
            if let deadline = headDeadline, scheduler.now >= deadline { headTimedOut(attempt) }
        case .streaming:
            silenceDue()
        case .waiting:
            if let at = retryAt, scheduler.now >= at {
                retryTimer?.cancel()
                retryTimer = nil
                retryDue()
            }
        default:
            break
        }
    }

    private func checkConfiguration() {
        switch phase {
        case .idle:
            return
        case .locked:
            begin()
        case .stopped(let reason):
            guard case .config(let c) = readStore() else { return }
            // A token that was missing or gone is back; any other stop waits for a new generation.
            if reason == .noToken || reason == .tokenGone || c.generation != config?.generation { activate(c) }
        case .connecting, .streaming, .waiting:
            switch readStore() {
            case .config(let c) where c.generation != config?.generation:
                activate(c)
            case .missing:
                terminate(.noToken)
            default:
                break
            }
        }
    }

    // MARK: - The store

    private func write(_ phase: PushPhase, _ reason: StopReason?) {
        store.writeState(phase, reason: reason)
    }

    /// The store's answer, with a server that is not an https address read as «nothing stored»: the token
    /// goes nowhere else.
    private func readStore() -> StoreRead {
        let read = store.read()
        if case .config(let c) = read, c.url.scheme?.lowercased() != "https" || c.url.host == nil { return .missing }
        return read
    }
}
