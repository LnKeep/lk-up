import Foundation
import Testing
@testable import LKUpPushKit

// The connector against a loopback HTTP server (`NWListener`): the real `URLSession`, no TLS (the pin is
// the phone's to prove; `PinCheck` is tested on its own).
@Suite struct StreamConnectionTests {
    private func open(
        _ base: URL,
        token: String = "lkup_abc",
        lastEventId: String? = nil,
        requireHTTPS: Bool = false
    ) -> (log: EventLog, handle: StreamHandle) {
        let connector = URLSessionStreamConnector(fingerprints: { _ in [] }, requireHTTPS: requireHTTPS)
        let log = EventLog()
        let request = StreamRequest(url: base, token: token, pin: Sample.pin, version: "0.19.0", lastEventId: lastEventId)
        let handle = connector.open(request, onEvent: log.record)
        return (log, handle)
    }

    private func head(_ events: [StreamEvent]) -> StreamHead? {
        for case .head(let head) in events { return head }
        return nil
    }

    private func body(_ events: [StreamEvent]) -> Data {
        var data = Data()
        for case .bytes(let chunk) in events { data.append(chunk) }
        return data
    }

    private func ended(_ events: [StreamEvent]) -> Bool {
        events.contains(.end)
    }

    @Test func theRequestCarriesTheTokenInTheHeaderOnlyTheCursorAndTheVersion() async throws {
        let server = try LoopbackServer { _ in .stream([Sse.ready]) }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base, token: "lkup_secret-1", lastEventId: "01J-last")
        await log.wait { ended($0) }
        let request = try #require(server.requests.first)
        #expect(request.method == "GET")
        #expect(request.target == "/api/notify/stream")
        #expect(request.headers["authorization"] == "Bearer lkup_secret-1")
        #expect(request.headers["accept"] == "text/event-stream")
        #expect(request.headers["cache-control"] == "no-cache")
        #expect(request.headers["x-lkup-client"] == "0.19.0")
        #expect(request.headers["last-event-id"] == "01J-last")
        #expect(request.headers["accept-encoding"] == "identity")
        #expect(!request.target.contains("lkup_secret-1"))
        _ = handle
    }

    @Test func noCursorMeansNoLastEventIdHeader() async throws {
        let server = try LoopbackServer { _ in .stream([Sse.ready]) }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait { ended($0) }
        let request = try #require(server.requests.first)
        #expect(request.headers["last-event-id"] == nil)
        _ = handle
    }

    @Test func aPrefixOnTheServersAddressIsKept() async throws {
        let server = try LoopbackServer { _ in .stream([Sse.ready]) }
        let base = try await server.start().appendingPathComponent("lk")
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait { ended($0) }
        #expect(server.requests.first?.target == "/lk/api/notify/stream")
        _ = handle
    }

    @Test func aStreamArrivesInChunksIntoTheParserAndItsEndIsReported() async throws {
        // The frame is cut in the middle of a word and of the blank line that ends it.
        let text = Sse.frame("f1") + Sse.keepAlive + Sse.frame("f2") + Sse.ready
        let bytes = Array(text.utf8)
        let cuts = [0, 9, 31, 33, 70, bytes.count - 1, bytes.count]
        let pieces = zip(cuts, cuts.dropFirst()).map { String(decoding: bytes[$0..<$1], as: UTF8.self) }
        let server = try LoopbackServer { _ in .stream(pieces) }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait { ended($0) }
        let events = log.events
        let streamHead = try #require(head(events))
        #expect(streamHead.status == 200)
        #expect(streamHead.contentType == "text/event-stream")
        #expect(events.first == .head(streamHead))
        #expect(events.last == .end)
        var seen: [SseEvent] = []
        SseParser { seen.append($0) }.feed(body(events))
        #expect(seen.map(\.event) == ["notification", "notification", "ready"])
        #expect(seen.map(\.id) == ["f1", "f2", "f2"])
        _ = handle
    }

    @Test func aCRLFStreamReadsTheSame() async throws {
        let text = (Sse.frame("c1", eol: "\r\n") + Sse.ready.replacingOccurrences(of: "\n", with: "\r\n"))
        let server = try LoopbackServer { _ in .stream([text]) }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait { ended($0) }
        var seen: [SseEvent] = []
        SseParser { seen.append($0) }.feed(body(log.events))
        #expect(seen.map(\.event) == ["notification", "ready"])
        _ = handle
    }

    @Test func theRefusalsOfTheServerComeBackAsTheirStatus() async throws {
        for status in [401, 403, 404, 410, 426, 503] {
            let server = try LoopbackServer { _ in .status(status, headers: ["Content-Type": "application/json"]) }
            let base = try await server.start()
            let (log, handle) = open(base)
            await log.wait { ended($0) }
            #expect(head(log.events)?.status == status, "\(status)")
            #expect(head(log.events)?.contentType == "application/json")
            _ = handle
            server.stop()
        }
    }

    @Test func tooManyRequestsCarryRetryAfterInSeconds() async throws {
        let server = try LoopbackServer { _ in .status(429, headers: ["Retry-After": "7"]) }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait { ended($0) }
        #expect(head(log.events)?.status == 429)
        #expect(head(log.events)?.retryAfter == 7)
        _ = handle
    }

    @Test func aPageThatIsNotAnEventStreamIsReportedWithItsType() async throws {
        let server = try LoopbackServer { _ in
            LoopbackServer.Reply(headers: ["Content-Type": "text/html"], chunks: [Data("<html>".utf8)])
        }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait { ended($0) }
        #expect(head(log.events)?.status == 200)
        #expect(head(log.events)?.contentType == "text/html")
        _ = handle
    }

    @Test func aRedirectIsNotFollowedSoTheTokenGoesNowhereElse() async throws {
        let server = try LoopbackServer { _ in .status(302, headers: ["Location": "/elsewhere"]) }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait { ended($0) }
        #expect(head(log.events)?.status == 302)
        try await Task.sleep(nanoseconds: 200_000_000)
        #expect(server.requests.count == 1)
        _ = handle
    }

    @Test func httpIsRefusedBeforeAnythingIsSent() async throws {
        let server = try LoopbackServer { _ in .stream([Sse.ready]) }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base, requireHTTPS: true)
        await log.wait { ended($0) }
        #expect(log.events == [.end])
        try await Task.sleep(nanoseconds: 200_000_000)
        #expect(server.requests.isEmpty)
        _ = handle
    }

    @Test func anAddressNobodyAnswersIsAnEndWithoutAHead() async throws {
        // Port 1 on the loopback interface: refused at once.
        let (log, handle) = open(URL(string: "http://127.0.0.1:1")!)
        await log.wait { ended($0) }
        #expect(log.events == [.end])
        _ = handle
    }

    @Test func cancelSilencesTheConnectionAndClosesIt() async throws {
        let server = try LoopbackServer { _ in .stream([Sse.ready, Sse.keepAlive], holdOpen: true) }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait { !self.body($0).isEmpty }
        handle.cancel()
        let seen = log.events.count
        try await Task.sleep(nanoseconds: 300_000_000)
        #expect(log.events.count == seen)
        #expect(!ended(log.events))
        #expect(head(log.events)?.status == 200)
    }

    @Test func cancelBeforeTheAnswerIsQuiet() async throws {
        let server = try LoopbackServer { _ in
            var reply = LoopbackServer.Reply()
            reply.silent = true
            return reply
        }
        let base = try await server.start()
        defer { server.stop() }
        let (log, handle) = open(base)
        await log.wait(timeout: 1) { !$0.isEmpty }
        handle.cancel()
        try await Task.sleep(nanoseconds: 200_000_000)
        #expect(log.events.isEmpty)
    }

    // MARK: - The ack

    private func waitForRequests(_ server: LoopbackServer, count: Int) async {
        let deadline = Date().addingTimeInterval(8)
        while server.requests.count < count && Date() < deadline {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    @Test func theAckPostsTheIdsAsJsonWithTheSameCredential() async throws {
        let server = try LoopbackServer { _ in .status(204) }
        let base = try await server.start()
        defer { server.stop() }
        let sender = URLSessionAckSender(fingerprints: { _ in [] }, requireHTTPS: false)
        sender.send(ids: ["a", "b", "c\"d"], to: AckRequest(url: base, token: "lkup_abc", pin: Sample.pin, version: "0.19.0"))
        await waitForRequests(server, count: 1)
        let request = try #require(server.requests.first)
        #expect(request.method == "POST")
        #expect(request.target == "/api/notify/ack")
        #expect(request.headers["authorization"] == "Bearer lkup_abc")
        #expect(request.headers["content-type"] == "application/json")
        #expect(request.headers["x-lkup-client"] == "0.19.0")
        let json = try JSONSerialization.jsonObject(with: request.body) as? [String: [String]]
        #expect(json == ["ids": ["a", "b", "c\"d"]])
    }

    @Test func anAckToAServerThatRefusesIsDroppedQuietly() async throws {
        let server = try LoopbackServer { _ in .status(401) }
        let base = try await server.start()
        defer { server.stop() }
        let sender = URLSessionAckSender(fingerprints: { _ in [] }, requireHTTPS: false)
        sender.send(ids: ["a"], to: AckRequest(url: base, token: "lkup_abc", pin: Sample.pin, version: "0.19.0"))
        await waitForRequests(server, count: 1)
        #expect(server.requests.count == 1)
    }

    @Test func theAckGoesNowhereButHttps() async throws {
        let server = try LoopbackServer { _ in .status(204) }
        let base = try await server.start()
        defer { server.stop() }
        URLSessionAckSender(fingerprints: { _ in [] }).send(
            ids: ["a"],
            to: AckRequest(url: base, token: "lkup_abc", pin: Sample.pin, version: "0.19.0")
        )
        try await Task.sleep(nanoseconds: 300_000_000)
        #expect(server.requests.isEmpty)
    }
}
