import Foundation
import Security

/// What one connection attempt needs (contracts §180.2). `url` is the server's base address (https only);
/// `pin` is the stored `sha256:<base64>` SPKI fingerprint of the plant's CA; `lastEventId` is the cursor, nil
/// on the first connect after a new token or server.
public struct StreamRequest: Equatable {
    public let url: URL
    public let token: String
    public let pin: String
    public let version: String
    public let lastEventId: String?

    public init(url: URL, token: String, pin: String, version: String, lastEventId: String?) {
        self.url = url
        self.token = token
        self.pin = pin
        self.version = version
        self.lastEventId = lastEventId
    }
}

/// The answer's head: its status, content type and `Retry-After` in seconds.
public struct StreamHead: Equatable {
    public let status: Int
    public let contentType: String?
    public let retryAfter: TimeInterval?

    public init(status: Int, contentType: String?, retryAfter: TimeInterval?) {
        self.status = status
        self.contentType = contentType
        self.retryAfter = retryAfter
    }
}

/// What a connection reports, in this order: `head` once, `bytes` as they come, `end` once (the stream
/// ended, broke, or never answered). Nothing follows a `cancel()` of the handle.
public enum StreamEvent: Equatable {
    case head(StreamHead)
    case bytes(Data)
    case end
}

public protocol StreamHandle: AnyObject {
    func cancel()
}

/// One attempt: opens the stream and reports through `onEvent`, which may be called on any thread. The
/// engine owns the timers (the head within 8 s, 60 s of silence) and hops the events onto its own context.
public protocol StreamConnector: AnyObject {
    func open(_ request: StreamRequest, onEvent: @escaping (StreamEvent) -> Void) -> StreamHandle
}

/// `POST /api/notify/ack` (contracts §174.5, §180.2): fire and forget; a failure is dropped.
public protocol AckSender: AnyObject {
    func send(ids: [String], to request: AckRequest)
}

public struct AckRequest: Equatable {
    public let url: URL
    public let token: String
    public let pin: String
    public let version: String

    public init(url: URL, token: String, pin: String, version: String) {
        self.url = url
        self.token = token
        self.pin = pin
        self.version = version
    }
}

/// The trust decision, made here and nowhere else (contracts §4, §180.2): a chain is let through only when
/// one of its certificates carries the pinned SPKI fingerprint. There is no system-trust branch, as in
/// `ServerTrustEvaluator`: the pin, not the platform store, is the anchor. No pin: nothing passes.
public enum PinCheck {
    public static func accepts(chain fingerprints: [String], pin: String?) -> Bool {
        guard let pin, !pin.isEmpty else { return false }
        return fingerprints.contains(pin)
    }
}

/// The `URLSession` delegate half shared by the stream and the ack: answers a server-trust challenge
/// with `PinCheck` and refuses every other kind (client certificates and HTTP auth are not used).
class PinnedDelegate: NSObject, URLSessionDelegate {
    private let pin: String
    private let fingerprints: (SecTrust) -> [String]

    init(pin: String, fingerprints: @escaping (SecTrust) -> [String]) {
        self.pin = pin
        self.fingerprints = fingerprints
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              PinCheck.accepts(chain: fingerprints(trust), pin: pin)
        else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

/// `GET <url>/api/notify/stream` with the phone token (contracts §174.2, §180.2): a `URLSession` with a
/// `URLSessionDataDelegate`, not `bytes(for:).lines`, which skips empty lines, and an empty line ends an
/// event. The bytes go to the engine's parser as they arrive. `Authorization` only, never a query string
/// (§174.1 (b)). No redirects. `https://` only; `requireHTTPS: false` is for the tests' loopback server.
public final class URLSessionStreamConnector: StreamConnector {
    public static let clientHeader = "X-Lkup-Client"
    /// Above the engine's 60 s silence watchdog, so that URLSession never cuts a quiet stream first.
    static let requestTimeout: TimeInterval = 120

    private let fingerprints: (SecTrust) -> [String]
    private let requireHTTPS: Bool

    public init(fingerprints: @escaping (SecTrust) -> [String], requireHTTPS: Bool = true) {
        self.fingerprints = fingerprints
        self.requireHTTPS = requireHTTPS
    }

    public func open(_ request: StreamRequest, onEvent: @escaping (StreamEvent) -> Void) -> StreamHandle {
        let task = Attempt(request: request, fingerprints: fingerprints, onEvent: onEvent)
        guard let url = Self.endpoint(request.url, path: "api/notify/stream"),
              !requireHTTPS || url.scheme?.lowercased() == "https"
        else {
            // The token goes nowhere that is not https; the engine hears the end and backs off.
            task.fail()
            return task
        }
        var http = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.requestTimeout)
        http.httpMethod = "GET"
        http.httpShouldHandleCookies = false
        http.setValue("Bearer \(request.token)", forHTTPHeaderField: "Authorization")
        http.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        http.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        // A compressed stream would be buffered by the server or by URLSession until a block is full.
        http.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        http.setValue(request.version, forHTTPHeaderField: Self.clientHeader)
        if let last = request.lastEventId { http.setValue(last, forHTTPHeaderField: "Last-Event-ID") }
        task.start(http)
        return task
    }

    static func endpoint(_ base: URL, path: String) -> URL? {
        guard base.host != nil else { return nil }
        return base.appendingPathComponent(path)
    }

    /// One attempt: its own ephemeral session, whose delegate is this object (`URLSession` keeps the
    /// delegate until the session is invalidated, so `cancel()` and the end do that).
    private final class Attempt: PinnedDelegate, URLSessionDataDelegate, StreamHandle {
        private let onEvent: (StreamEvent) -> Void
        private let lock = NSLock()
        private var cancelled = false
        private var finished = false
        private var session: URLSession?

        init(request: StreamRequest, fingerprints: @escaping (SecTrust) -> [String], onEvent: @escaping (StreamEvent) -> Void) {
            self.onEvent = onEvent
            super.init(pin: request.pin, fingerprints: fingerprints)
        }

        func start(_ request: URLRequest) {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = URLSessionStreamConnector.requestTimeout
            configuration.urlCache = nil
            configuration.httpCookieStorage = nil
            configuration.waitsForConnectivity = false
            let queue = OperationQueue()
            queue.maxConcurrentOperationCount = 1
            let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
            lock.lock()
            let wasCancelled = cancelled
            if !wasCancelled { self.session = session }
            lock.unlock()
            if wasCancelled {
                session.invalidateAndCancel()
                return
            }
            session.dataTask(with: request).resume()
        }

        /// The attempt could not even start.
        func fail() {
            report(.end)
        }

        func cancel() {
            lock.lock()
            cancelled = true
            let session = self.session
            self.session = nil
            lock.unlock()
            session?.invalidateAndCancel()
        }

        /// Reports unless the engine cancelled or the end was already reported.
        private func report(_ event: StreamEvent) {
            lock.lock()
            let skip = cancelled || finished
            if case .end = event { finished = true }
            lock.unlock()
            if !skip { onEvent(event) }
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let http = response as? HTTPURLResponse else {
                completionHandler(.cancel)
                report(.end)
                return
            }
            let head = StreamHead(
                status: http.statusCode,
                contentType: http.value(forHTTPHeaderField: "Content-Type"),
                retryAfter: ReconnectPolicy.retryAfter(http.value(forHTTPHeaderField: "Retry-After"))
            )
            report(.head(head))
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            report(.bytes(data))
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            // The token goes to the address the person paired, nowhere else: the 3xx is the answer.
            completionHandler(nil)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            report(.end)
            session.finishTasksAndInvalidate()
        }
    }
}

/// `POST /api/notify/ack { ids }` with the same credential as the stream, a short timeout (contracts §180.2).
public final class URLSessionAckSender: AckSender {
    static let timeout: TimeInterval = 10

    private let fingerprints: (SecTrust) -> [String]
    private let requireHTTPS: Bool

    public init(fingerprints: @escaping (SecTrust) -> [String], requireHTTPS: Bool = true) {
        self.fingerprints = fingerprints
        self.requireHTTPS = requireHTTPS
    }

    public func send(ids: [String], to request: AckRequest) {
        guard let url = URLSessionStreamConnector.endpoint(request.url, path: "api/notify/ack"),
              !requireHTTPS || url.scheme?.lowercased() == "https",
              let body = try? JSONSerialization.data(withJSONObject: ["ids": ids])
        else { return }
        var http = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        http.httpMethod = "POST"
        http.httpShouldHandleCookies = false
        http.httpBody = body
        http.setValue("Bearer \(request.token)", forHTTPHeaderField: "Authorization")
        http.setValue("application/json", forHTTPHeaderField: "Content-Type")
        http.setValue(request.version, forHTTPHeaderField: URLSessionStreamConnector.clientHeader)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        let session = URLSession(
            configuration: configuration,
            delegate: PinnedDelegate(pin: request.pin, fingerprints: fingerprints),
            delegateQueue: nil
        )
        // 204 whatever the ids; a refusal or a failure is dropped (J.7 relays, a duplicate at worst).
        session.dataTask(with: http) { _, _, _ in }.resume()
        session.finishTasksAndInvalidate()
    }
}
