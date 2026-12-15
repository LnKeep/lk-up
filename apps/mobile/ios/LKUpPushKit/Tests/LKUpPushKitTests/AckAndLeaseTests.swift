import Foundation
import Testing
@testable import LKUpPushKit

@Suite struct AckBatcherTests {
    private func rig() -> (FakeScheduler, AckBatcher, () -> [[String]]) {
        let scheduler = FakeScheduler()
        var sent: [[String]] = []
        let batcher = AckBatcher(scheduler: scheduler) { sent.append($0) }
        return (scheduler, batcher, { sent })
    }

    @Test func idsWithinTheWindowGoOutTogetherAfter300Ms() {
        let (scheduler, batcher, sent) = rig()
        batcher.ack("a")
        scheduler.advance(0.2)
        batcher.ack("b")
        scheduler.advance(0.09)
        #expect(sent().isEmpty)
        scheduler.advance(0.02)
        #expect(sent() == [["a", "b"]])
    }

    @Test func aFlushOpensANewWindow() {
        let (scheduler, batcher, sent) = rig()
        batcher.ack("a")
        scheduler.advance(0.3)
        batcher.ack("b")
        scheduler.advance(0.3)
        #expect(sent() == [["a"], ["b"]])
    }

    @Test func moreThanFiftyIdsGoInBatchesOfFifty() {
        let (scheduler, batcher, sent) = rig()
        for index in 0..<120 { batcher.ack("id\(index)") }
        scheduler.advance(0.3)
        #expect(sent().map(\.count) == [50, 50, 20])
        #expect(sent().flatMap { $0 } == (0..<120).map { "id\($0)" })
    }

    @Test func cancelForgetsWhatWaits() {
        let (scheduler, batcher, sent) = rig()
        batcher.ack("a")
        batcher.cancel()
        scheduler.advance(1)
        #expect(sent().isEmpty)
        batcher.ack("b")
        scheduler.advance(0.3)
        #expect(sent() == [["b"]])
    }
}

@Suite struct ForegroundLeaseTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    @Test func theLeaseIsTwentySecondsAndTheAppRefreshesItEveryTen() {
        #expect(ForegroundLease.duration == 20)
        #expect(ForegroundLease.refresh == 10)
        #expect(ForegroundLease.until(from: now) == now.addingTimeInterval(20))
    }

    @Test func aLeaseInTheFutureHoldsAndALapsedOrMissingOneDoesNot() {
        #expect(ForegroundLease.isActive(until: now.addingTimeInterval(20), now: now))
        #expect(ForegroundLease.isActive(until: now.addingTimeInterval(0.5), now: now))
        #expect(!ForegroundLease.isActive(until: now, now: now))
        #expect(!ForegroundLease.isActive(until: now.addingTimeInterval(-3), now: now))
        #expect(!ForegroundLease.isActive(until: nil, now: now))
    }

    @Test func aLeaseFurtherAheadThanTheAppWritesIsNotOne() {
        // The clock was set back, or the value is not ours: never swallow notifications for long.
        #expect(!ForegroundLease.isActive(until: now.addingTimeInterval(3600), now: now))
        #expect(!ForegroundLease.isActive(until: now.addingTimeInterval(26), now: now))
    }
}

@Suite struct PinCheckTests {
    @Test func aChainPassesOnlyWhenOneOfItsCertificatesCarriesThePin() {
        let pin = "sha256:" + String(repeating: "B", count: 43) + "="
        let leaf = "sha256:" + String(repeating: "C", count: 43) + "="
        #expect(PinCheck.accepts(chain: [leaf, pin], pin: pin))
        #expect(PinCheck.accepts(chain: [pin], pin: pin))
        #expect(!PinCheck.accepts(chain: [leaf], pin: pin))
        #expect(!PinCheck.accepts(chain: [], pin: pin))
    }

    @Test func noPinPassesNothing() {
        // No system-trust branch: without the pin every chain is refused (contracts §4).
        #expect(!PinCheck.accepts(chain: ["sha256:x"], pin: nil))
        #expect(!PinCheck.accepts(chain: ["", "sha256:x"], pin: ""))
    }
}
