import Foundation
import Network
@testable import LKUpPushKit

/// A tiny HTTP/1.1 server on the loopback interface (`NWListener`), for the connector's tests: it records
/// each request and answers with a scripted reply, as one body or as chunks with a pause between them.
final class LoopbackServer {
    struct Request {
        let method: String
        let target: String
        /// Header names in lower case.
        let headers: [String: String]
        let body: Data
    }

    struct Reply {
        var status = 200
        var headers: [String: String] = [:]
        /// Streamed as chunked transfer encoding with `pause` between chunks; empty = no body.
        var chunks: [Data] = []
        var pause: TimeInterval = 0.02
        /// Keep the connection open after the last chunk (the stream never ends on its own).
        var holdOpen = false
        /// Never answer at all.
        var silent = false

        static func stream(_ chunks: [String], holdOpen: Bool = false) -> Reply {
            Reply(
                headers: ["Content-Type": "text/event-stream", "Cache-Control": "no-cache"],
                chunks: chunks.map { Data($0.utf8) },
                holdOpen: holdOpen
            )
        }

        static func status(_ code: Int, headers: [String: String] = [:]) -> Reply {
            Reply(status: code, headers: headers)
        }
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "loopback-server")
    private let lock = NSLock()
    private var recorded: [Request] = []
    private var open: [NWConnection] = []
    private var reply: (Request) -> Reply

    init(reply: @escaping (Request) -> Reply) throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        listener = try NWListener(using: parameters)
        self.reply = reply
    }

    var requests: [Request] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }

    var openConnections: Int {
        lock.lock()
        defer { lock.unlock() }
        return open.filter { $0.state != .cancelled }.count
    }

    /// Starts listening and returns `http://127.0.0.1:<port>`.
    func start() async throws -> URL {
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        return try await withCheckedThrowingContinuation { continuation in
            var resumed = false
            listener.stateUpdateHandler = { [weak self] state in
                guard let self, !resumed else { return }
                switch state {
                case .ready:
                    resumed = true
                    continuation.resume(returning: URL(string: "http://127.0.0.1:\(self.listener.port!.rawValue)")!)
                case .failed(let error):
                    resumed = true
                    continuation.resume(throwing: error)
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
    }

    func stop() {
        listener.cancel()
        lock.lock()
        let connections = open
        lock.unlock()
        for connection in connections { connection.cancel() }
    }

    // MARK: - Connections

    private func accept(_ connection: NWConnection) {
        lock.lock()
        open.append(connection)
        lock.unlock()
        connection.start(queue: queue)
        read(connection, buffer: Data())
    }

    private func read(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, complete, error in
            guard let self else { return }
            var buffer = buffer
            if let data { buffer.append(data) }
            if let request = Self.parse(buffer) {
                self.lock.lock()
                self.recorded.append(request)
                self.lock.unlock()
                self.answer(connection, to: request)
            } else if complete || error != nil {
                connection.cancel()
            } else {
                self.read(connection, buffer: buffer)
            }
        }
    }

    /// A complete request (head and, with `Content-Length`, the whole body), or nil while bytes are missing.
    private static func parse(_ buffer: Data) -> Request? {
        guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
        var lines = head.components(separatedBy: "\r\n")
        let first = lines.removeFirst().split(separator: " ")
        guard first.count >= 2 else { return nil }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[line.startIndex..<colon].lowercased()
            headers[name] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let length = headers["content-length"].flatMap { Int($0) } ?? 0
        let body = buffer[end.upperBound...]
        guard body.count >= length else { return nil }
        return Request(method: String(first[0]), target: String(first[1]), headers: headers, body: Data(body.prefix(length)))
    }

    private func answer(_ connection: NWConnection, to request: Request) {
        lock.lock()
        let script = reply(request)
        lock.unlock()
        if script.silent { return }
        var head = "HTTP/1.1 \(script.status) \(Self.reason(script.status))\r\n"
        for (name, value) in script.headers { head += "\(name): \(value)\r\n" }
        if script.chunks.isEmpty {
            head += "Content-Length: 0\r\nConnection: close\r\n\r\n"
            connection.send(content: Data(head.utf8), completion: .contentProcessed { _ in
                connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in })
            })
        } else {
            head += "Transfer-Encoding: chunked\r\n\r\n"
            connection.send(content: Data(head.utf8), completion: .contentProcessed { [weak self] _ in
                self?.send(script, from: 0, on: connection)
            })
        }
    }

    private func send(_ script: Reply, from index: Int, on connection: NWConnection) {
        guard index < script.chunks.count else {
            if script.holdOpen { return }
            connection.send(content: Data("0\r\n\r\n".utf8), completion: .contentProcessed { _ in
                connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in })
            })
            return
        }
        let chunk = script.chunks[index]
        var frame = Data(String(chunk.count, radix: 16).utf8)
        frame.append(Data("\r\n".utf8))
        frame.append(chunk)
        frame.append(Data("\r\n".utf8))
        connection.send(content: frame, completion: .contentProcessed { [weak self] _ in
            self?.queue.asyncAfter(deadline: .now() + script.pause) {
                self?.send(script, from: index + 1, on: connection)
            }
        })
    }

    private static func reason(_ status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 204: return "No Content"
        case 302: return "Found"
        case 401: return "Unauthorized"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 410: return "Gone"
        case 426: return "Upgrade Required"
        case 429: return "Too Many Requests"
        case 503: return "Service Unavailable"
        default: return "Status"
        }
    }
}

/// Collects what a connector reports, from any thread, and waits for it.
final class EventLog {
    private let lock = NSLock()
    private var items: [StreamEvent] = []

    func record(_ event: StreamEvent) {
        lock.lock()
        items.append(event)
        lock.unlock()
    }

    var events: [StreamEvent] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }

    /// Waits until `condition` holds for the events so far, or `timeout` passes.
    @discardableResult
    func wait(timeout: TimeInterval = 8, until condition: ([StreamEvent]) -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition(events) { return true }
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        return condition(events)
    }
}
