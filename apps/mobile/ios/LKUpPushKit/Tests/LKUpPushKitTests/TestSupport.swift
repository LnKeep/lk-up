import Foundation
@testable import LKUpPushKit

/// A clock and a serial context moved by hand. `async` runs at once unless a block is already running
/// (then after it, in order — as a serial queue does); `advance` fires the timers that fall due, in order.
final class FakeScheduler: Scheduler {
    private(set) var now: Date
    private var queue: [() -> Void] = []
    private var running = false
    private var timers: [FakeTimer] = []
    private var counter = 0

    init(now: Date = Date(timeIntervalSince1970: 1_800_000_000)) {
        self.now = now
    }

    final class FakeTimer: TimerToken {
        let due: Date
        let seq: Int
        let work: () -> Void
        var cancelled = false
        init(due: Date, seq: Int, work: @escaping () -> Void) {
            self.due = due
            self.seq = seq
            self.work = work
        }
        func cancel() { cancelled = true }
    }

    var pendingTimers: Int { timers.filter { !$0.cancelled }.count }

    func async(_ work: @escaping () -> Void) {
        queue.append(work)
        guard !running else { return }
        running = true
        while !queue.isEmpty { queue.removeFirst()() }
        running = false
    }

    func after(_ seconds: TimeInterval, _ work: @escaping () -> Void) -> TimerToken {
        counter += 1
        let timer = FakeTimer(due: now.addingTimeInterval(seconds), seq: counter, work: work)
        timers.append(timer)
        return timer
    }

    /// Moves the clock by `seconds`, firing every timer that falls due on the way.
    func advance(_ seconds: TimeInterval) {
        let target = now.addingTimeInterval(seconds)
        while let next = timers.filter({ !$0.cancelled && $0.due <= target.addingTimeInterval(1e-6) }).min(by: { ($0.due, $0.seq) < ($1.due, $1.seq) }) {
            timers.removeAll { $0 === next }
            now = max(now, next.due)
            async(next.work)
        }
        now = target
    }

    /// Moves the clock without firing anything: a process that was suspended and woke up late.
    func jump(_ seconds: TimeInterval) {
        now = now.addingTimeInterval(seconds)
    }
}

final class FakeStream: StreamHandle {
    let request: StreamRequest
    private let onEvent: (StreamEvent) -> Void
    private(set) var cancelled = false

    init(request: StreamRequest, onEvent: @escaping (StreamEvent) -> Void) {
        self.request = request
        self.onEvent = onEvent
    }

    func cancel() { cancelled = true }

    func head(_ status: Int = 200, type: String? = "text/event-stream", retryAfter: TimeInterval? = nil) {
        onEvent(.head(StreamHead(status: status, contentType: type, retryAfter: retryAfter)))
    }

    func send(_ text: String) { onEvent(.bytes(Data(text.utf8))) }
    func end() { onEvent(.end) }

    /// `200` + `text/event-stream` + `event: ready`.
    func open(ready: Bool = true) {
        head()
        if ready { send(Sse.ready) }
    }
}

final class FakeConnector: StreamConnector {
    private(set) var streams: [FakeStream] = []
    var requests: [StreamRequest] { streams.map(\.request) }
    var last: FakeStream { streams[streams.count - 1] }

    func open(_ request: StreamRequest, onEvent: @escaping (StreamEvent) -> Void) -> StreamHandle {
        let stream = FakeStream(request: request, onEvent: onEvent)
        streams.append(stream)
        return stream
    }
}

final class FakeAcker: AckSender {
    private(set) var sent: [(ids: [String], request: AckRequest)] = []
    func send(ids: [String], to request: AckRequest) { sent.append((ids, request)) }
    var ids: [[String]] { sent.map(\.ids) }
}

final class RecordingSink: FrameSink {
    private(set) var posted: [(frame: Frame, alert: Bool)] = []
    func post(_ frame: Frame, alert: Bool) { posted.append((frame, alert)) }
    var ids: [String] { posted.map(\.frame.id) }
    var alerts: [Bool] { posted.map(\.alert) }
}

final class MemoryStore: PushStore {
    var result: StoreRead
    var foreground: Date?
    private(set) var cursors: [(id: String, generation: Int)] = []
    private(set) var states: [(phase: PushPhase, reason: StopReason?)] = []
    private(set) var tokenDeleted = false

    init(_ result: StoreRead = .config(Sample.config())) {
        self.result = result
    }

    func read() -> StoreRead { result }
    func saveCursor(_ id: String, generation: Int) { cursors.append((id, generation)) }
    func deleteToken() {
        tokenDeleted = true
        result = .missing
    }
    func writeState(_ phase: PushPhase, reason: StopReason?) { states.append((phase, reason)) }
    func foregroundUntil() -> Date? { foreground }

    var phase: PushPhase? { states.last?.phase }
    var reason: StopReason? { states.last?.reason }
    var phases: [PushPhase] { states.map(\.phase) }
}

enum Sample {
    static let url = URL(string: "https://plant.example:8434")!
    static let pin = "sha256:" + String(repeating: "A", count: 43) + "="

    static func config(
        token: String = "lkup_token-1",
        cursor: String? = nil,
        generation: Int = 1,
        url: URL = Sample.url
    ) -> PushConfig {
        PushConfig(url: url, token: token, pin: pin, cursor: cursor, generation: generation)
    }

    static func frame(_ id: String, title: String = "Press 4", text: String = "Order assigned", link: String? = nil) -> Frame {
        Frame(id: id, kind: "assigned", title: title, text: text, link: link, createdAt: 1_800_000_000_000, siteId: nil)
    }
}

enum Sse {
    static let ready = "event: ready\ndata: {\"backlog\":0}\n\n"
    static let keepAlive = ": keep-alive\n\n"

    /// A frame as the server writes it (`id:`, `event:`, `data:`, a blank line).
    static func frame(
        _ id: String,
        title: String = "Press 4",
        text: String = "Order assigned",
        link: String? = "/work-orders/1",
        eol: String = "\n"
    ) -> String {
        var object: [String: Any] = ["id": id, "kind": "assigned", "title": title, "text": text, "created_at": 1_800_000_000_000]
        if let link { object["link"] = link }
        object["site_id"] = "site-1"
        let data = try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        let json = String(decoding: data, as: UTF8.self)
        return "id: \(id)\(eol)event: notification\(eol)data: \(json)\(eol)\(eol)"
    }
}

/// An engine wired to the fakes.
struct Rig {
    let scheduler = FakeScheduler()
    let store: MemoryStore
    let connector = FakeConnector()
    let acker = FakeAcker()
    let sink = RecordingSink()
    let engine: PushEngine

    init(_ read: StoreRead = .config(Sample.config()), jitter: @escaping (TimeInterval) -> TimeInterval = { $0 }) {
        store = MemoryStore(read)
        engine = PushEngine(
            store: store,
            connector: connector,
            acker: acker,
            sink: sink,
            scheduler: scheduler,
            policy: ReconnectPolicy(jitter: jitter),
            version: "0.19.0"
        )
    }

    /// Started, connected, `ready` seen.
    @discardableResult
    func connected() -> FakeStream {
        engine.start()
        connector.last.open()
        return connector.last
    }
}
