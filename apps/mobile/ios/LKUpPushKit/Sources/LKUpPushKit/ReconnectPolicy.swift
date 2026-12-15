import Foundation

/// Why the provider ended its work for good (kept in the app group for `status()`; nothing is shown).
/// The raw values are the strings the web app reads (contracts §178.1 (i), §180.2).
public enum StopReason: String, Equatable {
    /// `401` / `403` / `410`: the token no longer works; the app mints another at its next opening.
    case tokenGone = "token_gone"
    /// `404`, or a `200` that is not an event stream: an older server (contracts §174, «old servers»).
    case unsupported
    /// `426`: the server wants a newer app.
    case updateRequired = "update_required"
    /// Nothing to connect with (no token, no server or no pin stored).
    case noToken = "no_token"
}

/// How one connection attempt ended.
public enum Outcome: Equatable {
    /// The stream was open and ended or broke; `readyFor` is how long it held `ready` (nil = it never did).
    case dropped(readyFor: TimeInterval?)
    /// No connection: the network, the TLS handshake, the response head or the silence watchdog failed.
    case unreachable
    /// The server answered and sent no stream. `notStream`: a 2xx of another content type.
    case refused(status: Int, retryAfter: TimeInterval? = nil, notStream: Bool = false)
}

public enum Decision: Equatable {
    case retry(after: TimeInterval)
    case stop(StopReason)
}

/// What to do after an attempt (contracts §178.1 (i), §180.2): retry after 1 s doubling to 60 s with jitter,
/// the delay reset only by a stream that held `ready` for at least `healthy` seconds (a server that closes
/// at once is not a healthy connection); `429` waits at least its `Retry-After`; `401`, `403`, `410`,
/// `404`, `426` and a non-stream `200` stop for good. Pure: the clock and the randomness are the caller's.
public final class ReconnectPolicy {
    public static let minDelay: TimeInterval = 1
    public static let maxDelay: TimeInterval = 60
    public static let healthy: TimeInterval = 10

    /// ±20 % of the delay, so that the phones of a plant do not knock together after a server restart.
    public static let randomJitter: (TimeInterval) -> TimeInterval = { $0 * Double.random(in: 0.8...1.2) }

    private let jitter: (TimeInterval) -> TimeInterval
    private var failures = 0

    /// `jitter` is applied to the back-off delay (not to a `Retry-After`) and the result is kept inside
    /// `minDelay...maxDelay`; the default applies none, for tests.
    public init(jitter: @escaping (TimeInterval) -> TimeInterval = { $0 }) {
        self.jitter = jitter
    }

    /// A new session (another token or server): the back-off starts over.
    public func reset() {
        failures = 0
    }

    public func next(_ outcome: Outcome) -> Decision {
        var retryAfter: TimeInterval = 0
        switch outcome {
        case .dropped(let readyFor):
            if let readyFor, readyFor >= ReconnectPolicy.healthy { failures = 0 }
        case .unreachable:
            break
        case .refused(let status, let after, let notStream):
            if let stop = ReconnectPolicy.stopFor(status: status, notStream: notStream) { return .stop(stop) }
            retryAfter = after ?? 0
        }
        let base = min(ReconnectPolicy.maxDelay, ReconnectPolicy.minDelay * pow(2, Double(min(failures, 20))))
        failures += 1
        let jittered = min(ReconnectPolicy.maxDelay, max(ReconnectPolicy.minDelay, jitter(base)))
        return .retry(after: max(jittered, retryAfter))
    }

    private static func stopFor(status: Int, notStream: Bool) -> StopReason? {
        if notStream { return .unsupported }
        switch status {
        case 401, 403, 410: return .tokenGone
        case 404: return .unsupported
        case 426: return .updateRequired
        default: return nil
        }
    }

    /// `Retry-After` in seconds (the form the server sends); nil otherwise.
    public static func retryAfter(_ value: String?) -> TimeInterval? {
        guard let seconds = value.flatMap({ Int($0.trimmingCharacters(in: .whitespaces)) }), seconds >= 0 else {
            return nil
        }
        return TimeInterval(seconds)
    }
}
