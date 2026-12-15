import Foundation
import Testing
@testable import LKUpPushKit

@Suite struct ReconnectPolicyTests {
    private func delays(_ policy: ReconnectPolicy, _ outcome: Outcome, times: Int) -> [TimeInterval] {
        (0..<times).map { _ in
            guard case .retry(let after) = policy.next(outcome) else { return -1 }
            return after
        }
    }

    @Test func failuresBackOffFromOneSecondAndDoubleToAMinute() {
        let policy = ReconnectPolicy()
        #expect(delays(policy, .unreachable, times: 9) == [1, 2, 4, 8, 16, 32, 60, 60, 60])
    }

    @Test func aStreamThatHeldReadyForTenSecondsStartsTheBackOffOver() {
        let policy = ReconnectPolicy()
        _ = delays(policy, .unreachable, times: 4)
        #expect(policy.next(.dropped(readyFor: 10)) == .retry(after: 1))
        #expect(policy.next(.unreachable) == .retry(after: 2))
    }

    @Test func aServerThatClosesAtOnceIsNotAHealthyConnection() {
        let policy = ReconnectPolicy()
        #expect(policy.next(.dropped(readyFor: nil)) == .retry(after: 1))
        #expect(policy.next(.dropped(readyFor: 9.9)) == .retry(after: 2))
        #expect(policy.next(.dropped(readyFor: 0.2)) == .retry(after: 4))
    }

    @Test func tooManyRequestsWaitForRetryAfterWhenItIsLongerThanTheBackOff() {
        let policy = ReconnectPolicy()
        #expect(policy.next(.refused(status: 429, retryAfter: 30)) == .retry(after: 30))
        // The next failure goes on from the back-off, which the 429 advanced by one step.
        #expect(policy.next(.unreachable) == .retry(after: 2))
        #expect(policy.next(.refused(status: 429, retryAfter: 1)) == .retry(after: 4))
    }

    @Test func serverErrorsAndARestoreInProgressRetry() {
        let policy = ReconnectPolicy()
        #expect(policy.next(.refused(status: 500)) == .retry(after: 1))
        #expect(policy.next(.refused(status: 502)) == .retry(after: 2))
        #expect(policy.next(.refused(status: 503, retryAfter: 3)) == .retry(after: 4))
        #expect(policy.next(.refused(status: 400)) == .retry(after: 8))
        #expect(policy.next(.refused(status: 301)) == .retry(after: 16))
    }

    @Test func aTokenThatNoLongerWorksStopsForGood() {
        for status in [401, 403, 410] {
            #expect(ReconnectPolicy().next(.refused(status: status)) == .stop(.tokenGone), "\(status)")
        }
    }

    @Test func anOlderServerAnAppThatIsTooOldAndAPageThatIsNotAStreamStopToo() {
        #expect(ReconnectPolicy().next(.refused(status: 404)) == .stop(.unsupported))
        #expect(ReconnectPolicy().next(.refused(status: 426)) == .stop(.updateRequired))
        #expect(ReconnectPolicy().next(.refused(status: 200, notStream: true)) == .stop(.unsupported))
    }

    @Test func theJitterAppliesToTheBackOffAndNotToRetryAfter() {
        let policy = ReconnectPolicy(jitter: { $0 * 1.2 })
        #expect(policy.next(.unreachable) == .retry(after: 1.2))
        #expect(policy.next(.unreachable) == .retry(after: 2.4))
        #expect(policy.next(.refused(status: 429, retryAfter: 20)) == .retry(after: 20))
    }

    @Test func theJitteredDelayStaysBetweenOneAndSixtySeconds() {
        let low = ReconnectPolicy(jitter: { $0 * 0.8 })
        #expect(low.next(.unreachable) == .retry(after: 1))
        let high = ReconnectPolicy(jitter: { $0 * 1.2 })
        #expect(delays(high, .unreachable, times: 8).last == 60)
    }

    @Test func theRandomJitterIsWithinTwentyPercent() {
        for _ in 0..<200 {
            let value = ReconnectPolicy.randomJitter(10)
            #expect(value >= 8 && value <= 12)
        }
    }

    @Test func resetStartsAFreshSession() {
        let policy = ReconnectPolicy()
        _ = delays(policy, .unreachable, times: 5)
        policy.reset()
        #expect(policy.next(.unreachable) == .retry(after: 1))
    }

    @Test func theReasonsKeepTheNamesTheAppReads() {
        #expect(StopReason.tokenGone.rawValue == "token_gone")
        #expect(StopReason.unsupported.rawValue == "unsupported")
        #expect(StopReason.updateRequired.rawValue == "update_required")
        #expect(StopReason.noToken.rawValue == "no_token")
    }

    @Test func retryAfterIsReadInWholeSeconds() {
        #expect(ReconnectPolicy.retryAfter("30") == 30)
        #expect(ReconnectPolicy.retryAfter(" 5 ") == 5)
        #expect(ReconnectPolicy.retryAfter("0") == 0)
        #expect(ReconnectPolicy.retryAfter("-1") == nil)
        #expect(ReconnectPolicy.retryAfter("soon") == nil)
        #expect(ReconnectPolicy.retryAfter(nil) == nil)
    }
}
