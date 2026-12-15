import Foundation
import Testing
@testable import LKUpPushKit

@Suite struct PushEngineTests {
    // MARK: - The request

    @Test func theFirstConnectCarriesTheCredentialAndNoCursor() {
        let rig = Rig()
        rig.engine.start()
        #expect(rig.connector.requests == [
            StreamRequest(url: Sample.url, token: "lkup_token-1", pin: Sample.pin, version: "0.19.0", lastEventId: nil),
        ])
        #expect(rig.store.phases == [.connecting])
    }

    @Test func aStoredCursorGoesAsLastEventId() {
        let rig = Rig(.config(Sample.config(cursor: "01J-old")))
        rig.engine.start()
        #expect(rig.connector.last.request.lastEventId == "01J-old")
    }

    @Test func theCursorGoesWithTheNextConnect() {
        let rig = Rig()
        let first = rig.connected()
        first.send(Sse.frame("f1"))
        first.send(Sse.frame("f2"))
        first.end()
        rig.scheduler.advance(1)
        #expect(rig.connector.requests.count == 2)
        #expect(rig.connector.last.request.lastEventId == "f2")
    }

    // MARK: - Frames

    @Test func aLiveFrameIsPostedLoudAckedAndMovesTheCursor() {
        let rig = Rig()
        let stream = rig.connected()
        stream.send(Sse.frame("f1", title: "Press 4", text: "Order assigned", link: "/work-orders/1"))
        #expect(rig.sink.ids == ["f1"])
        #expect(rig.sink.alerts == [true])
        #expect(rig.sink.posted[0].frame.link == "/work-orders/1")
        #expect(rig.store.cursors.map(\.id) == ["f1"])
        #expect(rig.store.cursors.map(\.generation) == [1])
        #expect(rig.acker.sent.isEmpty)
        rig.scheduler.advance(0.3)
        #expect(rig.acker.ids == [["f1"]])
        #expect(rig.acker.sent[0].request == AckRequest(url: Sample.url, token: "lkup_token-1", pin: Sample.pin, version: "0.19.0"))
    }

    @Test func theBacklogIsHeldUntilReadyAndPostedOldestFirstWithOnlyTheNewestLoud() {
        let rig = Rig()
        rig.engine.start()
        let stream = rig.connector.last
        stream.head()
        stream.send(Sse.frame("b1") + Sse.frame("b2") + Sse.frame("b3"))
        #expect(rig.sink.posted.isEmpty)
        #expect(rig.store.cursors.isEmpty)
        stream.send(Sse.ready)
        #expect(rig.sink.ids == ["b1", "b2", "b3"])
        #expect(rig.sink.alerts == [false, false, true])
        #expect(rig.store.cursors.map(\.id) == ["b1", "b2", "b3"])
        stream.send(Sse.frame("live"))
        #expect(rig.sink.ids.last == "live")
        #expect(rig.sink.alerts.last == true)
    }

    @Test func aSecondReadyChangesNothing() {
        let rig = Rig()
        let stream = rig.connected()
        stream.send(Sse.frame("f1"))
        stream.send(Sse.ready)
        stream.send(Sse.frame("f2"))
        #expect(rig.sink.ids == ["f1", "f2"])
        #expect(rig.sink.alerts == [true, true])
    }

    @Test func aStreamThatBreaksBeforeReadyLosesItsBacklogAndDoesNotMoveTheCursor() {
        let rig = Rig()
        rig.engine.start()
        let first = rig.connector.last
        first.head()
        first.send(Sse.frame("b1") + Sse.frame("b2"))
        first.end()
        #expect(rig.sink.posted.isEmpty)
        #expect(rig.store.cursors.isEmpty)
        rig.scheduler.advance(1)
        #expect(rig.connector.requests.count == 2)
        #expect(rig.connector.last.request.lastEventId == nil)
        // The replay posts them.
        rig.connector.last.head()
        rig.connector.last.send(Sse.frame("b1") + Sse.frame("b2") + Sse.ready)
        #expect(rig.sink.ids == ["b1", "b2"])
    }

    @Test func aFrameSeenAgainAfterAReconnectIsNotPostedTwice() {
        let rig = Rig()
        let first = rig.connected()
        first.send(Sse.frame("f1"))
        first.end()
        rig.scheduler.advance(1)
        let second = rig.connector.last
        second.head()
        second.send(Sse.frame("f1") + Sse.frame("f2") + Sse.ready)
        #expect(rig.sink.ids == ["f1", "f2"])
        rig.scheduler.advance(0.3)
        #expect(rig.acker.ids.flatMap { $0 } == ["f1", "f2"])
    }

    @Test func aRepeatedIdInsideABacklogPostsOnce() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.head()
        rig.connector.last.send(Sse.frame("a") + Sse.frame("a") + Sse.frame("b") + Sse.ready)
        #expect(rig.sink.ids == ["a", "b"])
    }

    @Test func onlyTheLastFiveHundredIdsAreRemembered() {
        let rig = Rig()
        let stream = rig.connected()
        for index in 0..<(PushEngine.seenMax + 1) { stream.send(Sse.frame("id\(index)")) }
        #expect(rig.sink.posted.count == PushEngine.seenMax + 1)
        stream.send(Sse.frame("id\(PushEngine.seenMax)"))
        #expect(rig.sink.posted.count == PushEngine.seenMax + 1)
        // The oldest has been forgotten: a replay of it posts again.
        stream.send(Sse.frame("id0"))
        #expect(rig.sink.posted.count == PushEngine.seenMax + 2)
    }

    @Test func aStreamWithCRLFAndSplitChunksReadsTheSame() {
        let rig = Rig()
        rig.engine.start()
        let stream = rig.connector.last
        stream.head()
        let text = Sse.frame("c1", eol: "\r\n") + Sse.ready.replacingOccurrences(of: "\n", with: "\r\n")
        for char in text { stream.send(String(char)) }
        #expect(rig.sink.ids == ["c1"])
        #expect(rig.store.phase == .connected)
    }

    @Test func aBrokenFrameAndAnUnknownEventAreIgnored() {
        let rig = Rig()
        let stream = rig.connected()
        stream.send("event: notification\ndata: not json\n\n")
        stream.send("event: notification\ndata: {\"id\":\"x\"}\n\n")
        stream.send("event: weather\ndata: {\"id\":\"w\",\"kind\":\"k\",\"text\":\"t\",\"created_at\":1}\n\n")
        stream.send(Sse.keepAlive)
        #expect(rig.sink.posted.isEmpty)
        stream.send(Sse.frame("ok"))
        #expect(rig.sink.ids == ["ok"])
    }

    @Test func ackedFramesGoOutInBatchesOfFifty() {
        let rig = Rig()
        let stream = rig.connected()
        for index in 0..<120 { stream.send(Sse.frame("id\(index)")) }
        rig.scheduler.advance(0.3)
        #expect(rig.acker.ids.map(\.count) == [50, 50, 20])
    }

    // MARK: - Quiet while the app is in front

    @Test func insideTheLeaseNothingIsPostedButTheFrameIsAckedAndTheCursorMoves() {
        let rig = Rig()
        let stream = rig.connected()
        rig.store.foreground = rig.scheduler.now.addingTimeInterval(20)
        stream.send(Sse.frame("f1"))
        #expect(rig.sink.posted.isEmpty)
        #expect(rig.store.cursors.map(\.id) == ["f1"])
        rig.scheduler.advance(0.3)
        #expect(rig.acker.ids == [["f1"]])
    }

    @Test func aLapsedLeasePostsAgain() {
        let rig = Rig()
        let stream = rig.connected()
        rig.store.foreground = rig.scheduler.now.addingTimeInterval(20)
        stream.send(Sse.frame("f1"))
        rig.scheduler.advance(20)
        stream.send(Sse.keepAlive)
        stream.send(Sse.frame("f2"))
        #expect(rig.sink.ids == ["f2"])
    }

    @Test func theLeaseIsReadAtTheMomentOfPostingNotAtReceipt() {
        let rig = Rig()
        rig.engine.start()
        let stream = rig.connector.last
        stream.head()
        stream.send(Sse.frame("b1") + Sse.frame("b2"))
        // The app came to the front while the backlog was held.
        rig.store.foreground = rig.scheduler.now.addingTimeInterval(20)
        stream.send(Sse.ready)
        #expect(rig.sink.posted.isEmpty)
        #expect(rig.store.cursors.map(\.id) == ["b1", "b2"])
    }

    // MARK: - Back-off and stops

    @Test func failuresWaitOneTwoFourSecondsAndAStreamThatClosesAtOnceDoesNotResetTheWait() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.end()
        #expect(rig.store.phase == .reconnecting)
        rig.scheduler.advance(0.9)
        #expect(rig.connector.requests.count == 1)
        rig.scheduler.advance(0.1)
        #expect(rig.connector.requests.count == 2)
        // A stream that opens and ends within the second does not count as healthy.
        rig.connector.last.open()
        rig.connector.last.end()
        rig.scheduler.advance(1.9)
        #expect(rig.connector.requests.count == 2)
        rig.scheduler.advance(0.1)
        #expect(rig.connector.requests.count == 3)
        rig.connector.last.end()
        rig.scheduler.advance(3.9)
        #expect(rig.connector.requests.count == 3)
        rig.scheduler.advance(0.1)
        #expect(rig.connector.requests.count == 4)
    }

    @Test func aStreamThatHeldReadyLongEnoughResetsTheWait() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.end()
        rig.scheduler.advance(1)
        rig.connector.last.end()
        rig.scheduler.advance(2)
        rig.connector.last.open()
        rig.scheduler.advance(12)
        rig.connector.last.end()
        rig.scheduler.advance(1)
        #expect(rig.connector.requests.count == 4)
    }

    @Test func tooManyRequestsWaitForRetryAfter() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.head(429, type: "application/json", retryAfter: 30)
        rig.scheduler.advance(29)
        #expect(rig.connector.requests.count == 1)
        rig.scheduler.advance(1)
        #expect(rig.connector.requests.count == 2)
        #expect(rig.connector.streams[0].cancelled)
    }

    @Test func serverErrorsRetry() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.head(503, type: "text/plain")
        rig.scheduler.advance(1)
        #expect(rig.connector.requests.count == 2)
        rig.connector.last.head(500, type: nil)
        rig.scheduler.advance(2)
        #expect(rig.connector.requests.count == 3)
    }

    @Test func aTokenThatNoLongerWorksEndsTheWorkDeletesTheTokenAndDoesNotRetry() {
        for status in [401, 403, 410] {
            let rig = Rig()
            rig.engine.start()
            rig.connector.last.head(status, type: "application/json")
            #expect(rig.store.tokenDeleted, "\(status)")
            #expect(rig.store.phase == .stopped)
            #expect(rig.store.reason == .tokenGone)
            rig.scheduler.advance(3600)
            #expect(rig.connector.requests.count == 1, "\(status)")
            #expect(rig.scheduler.pendingTimers == 0)
        }
    }

    @Test func anOlderServerAnAppThatIsTooOldAndAPageThatIsNotAStreamEndTheWorkToo() {
        let cases: [(Int, String?, StopReason)] = [
            (404, "text/html", .unsupported),
            (426, "application/json", .updateRequired),
            (200, "text/html", .unsupported),
            (200, nil, .unsupported),
        ]
        for (status, type, reason) in cases {
            let rig = Rig()
            rig.engine.start()
            rig.connector.last.head(status, type: type)
            #expect(rig.store.reason == reason, "\(status) \(type ?? "-")")
            #expect(!rig.store.tokenDeleted, "\(status)")
            rig.scheduler.advance(3600)
            #expect(rig.connector.requests.count == 1)
        }
    }

    @Test func aContentTypeWithAParameterIsStillAnEventStream() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.head(200, type: "Text/Event-Stream; charset=utf-8")
        rig.connector.last.send(Sse.ready)
        #expect(rig.store.phase == .connected)
    }

    @Test func nothingStoredEndsTheWorkWithoutConnecting() {
        let rig = Rig(.missing)
        rig.engine.start()
        #expect(rig.connector.requests.isEmpty)
        #expect(rig.store.phase == .stopped)
        #expect(rig.store.reason == .noToken)
    }

    @Test func aServerThatIsNotHttpsIsReadAsNothingStored() {
        let rig = Rig(.config(Sample.config(url: URL(string: "http://plant.example:8434")!)))
        rig.engine.start()
        #expect(rig.connector.requests.isEmpty)
        #expect(rig.store.reason == .noToken)
        rig.engine.tick()
        #expect(rig.connector.requests.isEmpty)
    }

    @Test func aConnectorThatNeverAnswersTheHeadIsGivenUpAfterEightSeconds() {
        let rig = Rig()
        rig.engine.start()
        rig.scheduler.advance(7.9)
        #expect(rig.connector.requests.count == 1)
        rig.scheduler.advance(0.1)
        #expect(rig.connector.streams[0].cancelled)
        #expect(rig.store.phase == .reconnecting)
        rig.scheduler.advance(1)
        #expect(rig.connector.requests.count == 2)
    }

    @Test func sixtySecondsWithoutAByteDropsTheConnectionAndABytePushesTheWatchdogBack() {
        let rig = Rig()
        let stream = rig.connected()
        rig.scheduler.advance(50)
        stream.send(Sse.keepAlive)
        rig.scheduler.advance(59)
        #expect(!stream.cancelled)
        rig.scheduler.advance(1)
        #expect(stream.cancelled)
        #expect(rig.store.phase == .reconnecting)
        rig.scheduler.advance(1)
        #expect(rig.connector.requests.count == 2)
    }

    @Test func aTimerTheSystemHeldBackIsCaughtByTheTick() {
        let rig = Rig()
        let stream = rig.connected()
        // The process slept for two minutes; no timer has fired yet.
        rig.scheduler.jump(120)
        rig.engine.tick()
        #expect(stream.cancelled)
        #expect(rig.store.phase == .reconnecting)
        rig.scheduler.jump(2)
        rig.engine.tick()
        #expect(rig.connector.requests.count == 2)
    }

    @Test func theStateFollowsTheConnection() {
        let rig = Rig()
        rig.engine.start()
        #expect(rig.store.phase == .connecting)
        rig.connector.last.head()
        #expect(rig.store.phase == .connecting)
        rig.connector.last.send(Sse.ready)
        #expect(rig.store.phase == .connected)
        rig.connector.last.end()
        #expect(rig.store.phase == .reconnecting)
        rig.scheduler.advance(1)
        rig.connector.last.open()
        #expect(rig.store.phases == [.connecting, .connected, .reconnecting, .connected])
    }

    // MARK: - The configuration

    @Test func aNewGenerationReconnectsWithTheNewTokenAndTheStoredCursor() {
        let rig = Rig()
        let first = rig.connected()
        first.send(Sse.frame("f1"))
        rig.store.result = .config(Sample.config(token: "lkup_token-2", cursor: nil, generation: 2))
        rig.engine.reload()
        #expect(first.cancelled)
        #expect(rig.connector.requests.count == 2)
        #expect(rig.connector.last.request.token == "lkup_token-2")
        #expect(rig.connector.last.request.lastEventId == nil)
        // The new session starts fresh: an id of the old one posts again, and acks carry the new token.
        rig.connector.last.open()
        rig.connector.last.send(Sse.frame("f1"))
        #expect(rig.sink.ids == ["f1", "f1"])
        #expect(rig.store.cursors.map(\.generation) == [1, 2])
        rig.scheduler.advance(0.3)
        #expect(rig.acker.sent.map(\.request.token) == ["lkup_token-2"])
    }

    @Test func theSameGenerationChangesNothing() {
        let rig = Rig()
        let stream = rig.connected()
        rig.engine.reload()
        rig.engine.tick()
        #expect(!stream.cancelled)
        #expect(rig.connector.requests.count == 1)
    }

    @Test func aTickReconnectsAfterAGenerationChangeWhileWaiting() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.end()
        rig.store.result = .config(Sample.config(generation: 2))
        rig.engine.tick()
        #expect(rig.connector.requests.count == 2)
        #expect(rig.connector.last.request.lastEventId == nil)
        // The wait of the old session is gone: only the new request's head timer is left.
        #expect(rig.scheduler.pendingTimers == 1)
    }

    @Test func theTokenTakenAwayWhileRunningEndsTheWork() {
        let rig = Rig()
        let stream = rig.connected()
        rig.store.result = .missing
        rig.engine.reload()
        #expect(stream.cancelled)
        #expect(rig.store.reason == .noToken)
        #expect(!rig.store.tokenDeleted)
    }

    @Test func aTokenUnreadableBeforeTheFirstUnlockWaitsForTheTick() {
        let rig = Rig(.locked)
        rig.engine.start()
        #expect(rig.connector.requests.isEmpty)
        #expect(rig.store.phase == .connecting)
        rig.engine.tick()
        #expect(rig.connector.requests.isEmpty)
        rig.store.result = .config(Sample.config())
        rig.engine.tick()
        #expect(rig.connector.requests.count == 1)
    }

    @Test func aLockedReadWhileRunningIsIgnored() {
        let rig = Rig()
        let stream = rig.connected()
        rig.store.result = .locked
        rig.engine.tick()
        #expect(!stream.cancelled)
        #expect(rig.store.phase == .connected)
    }

    @Test func aMissingTokenThatAppearsStartsTheWork() {
        let rig = Rig(.missing)
        rig.engine.start()
        rig.engine.tick()
        #expect(rig.connector.requests.isEmpty)
        rig.store.result = .config(Sample.config())
        rig.engine.reload()
        #expect(rig.connector.requests.count == 1)
        #expect(rig.store.phase == .connecting)
    }

    @Test func aTokenDeletedAfterTokenGoneComesBackWithTheNextMint() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.head(410, type: nil)
        #expect(rig.store.tokenDeleted)
        rig.engine.tick()
        #expect(rig.connector.requests.count == 1)
        rig.store.result = .config(Sample.config(token: "lkup_token-3", generation: 2))
        rig.engine.reload()
        #expect(rig.connector.requests.count == 2)
        #expect(rig.connector.last.request.token == "lkup_token-3")
    }

    @Test func anOlderServerIsNotAskedAgainUntilTheConfigurationChanges() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.head(404, type: "text/html")
        rig.engine.tick()
        rig.engine.reload()
        #expect(rig.connector.requests.count == 1)
        rig.store.result = .config(Sample.config(generation: 2))
        rig.engine.reload()
        #expect(rig.connector.requests.count == 2)
    }

    // MARK: - Stopping

    @Test func stopEndsTheConnectionWritesOffAndWaitsForNothing() {
        let rig = Rig()
        let stream = rig.connected()
        stream.send(Sse.frame("f1"))
        var done = false
        rig.engine.stop { done = true }
        #expect(done)
        #expect(stream.cancelled)
        #expect(rig.store.phase == .off)
        rig.scheduler.advance(3600)
        #expect(rig.connector.requests.count == 1)
        // The ack that waited is dropped with the session, and a late event does nothing.
        #expect(rig.acker.sent.isEmpty)
        stream.send(Sse.frame("late"))
        #expect(rig.sink.ids == ["f1"])
    }

    @Test func stopDuringTheWaitEndsItQuietly() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.end()
        rig.engine.stop()
        rig.scheduler.advance(3600)
        #expect(rig.connector.requests.count == 1)
        #expect(rig.store.phase == .off)
    }

    @Test func aStoppedEngineCanBeStartedAgain() {
        let rig = Rig()
        rig.connected()
        rig.engine.stop()
        rig.engine.start()
        #expect(rig.connector.requests.count == 2)
        #expect(rig.store.phase == .connecting)
    }

    @Test func tickAndReloadOnAnEngineThatWasNeverStartedDoNothing() {
        let rig = Rig()
        rig.engine.tick()
        rig.engine.reload()
        #expect(rig.connector.requests.isEmpty)
        #expect(rig.store.states.isEmpty)
    }

    @Test func eventsOfAnEarlierAttemptAreIgnored() {
        let rig = Rig()
        rig.engine.start()
        let old = rig.connector.last
        old.end()
        rig.scheduler.advance(1)
        let current = rig.connector.last
        // The old connection speaks after its end: nothing it says counts.
        old.head()
        old.send(Sse.frame("ghost") + Sse.ready)
        #expect(rig.sink.posted.isEmpty)
        #expect(rig.store.phase == .reconnecting)
        current.open()
        #expect(rig.store.phase == .connected)
    }

    @Test func bytesBeforeTheHeadAreIgnored() {
        let rig = Rig()
        rig.engine.start()
        rig.connector.last.send(Sse.frame("early") + Sse.ready)
        #expect(rig.sink.posted.isEmpty)
        #expect(rig.store.phase == .connecting)
    }
}
