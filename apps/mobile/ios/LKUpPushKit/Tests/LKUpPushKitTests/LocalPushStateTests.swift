import Foundation
import Testing
@testable import LKUpPushKit

/// The app side of the local push (contracts §180.3): the state `status()` reports, what `start()` bumps, and
/// when the `NEAppPushManager` is saved. The plugin that runs them is on the phone only.
@Suite struct LocalPushStateTests {
    // MARK: - status().state

    @Test func aBuildThatCannotIsUnavailableWhateverElseIsTrue() {
        // No app group, or a save of the manager failed: «not available on this build», nothing else is read.
        for stored in [false, true] {
            for active in [false, true] {
                for phase in [nil, "connected", "stopped"] as [String?] {
                    #expect(LocalPush.state(available: false, stored: stored, active: active, phase: phase) == .unavailable)
                }
            }
        }
    }

    @Test func nothingStoredIsOffEvenIfTheProviderRuns() {
        #expect(LocalPush.state(available: true, stored: false, active: false, phase: nil) == .off)
        #expect(LocalPush.state(available: true, stored: false, active: true, phase: "connected") == .off)
    }

    @Test func savedButNotActiveIsWaitingAndAStaleProviderStateIsNotRead() {
        // Not on a named network (or none named): iOS has not started the provider. The group still holds the
        // `connected` of its last run; it must not show.
        #expect(LocalPush.state(available: true, stored: true, active: false, phase: nil) == .waiting)
        #expect(LocalPush.state(available: true, stored: true, active: false, phase: "connected") == .waiting)
        #expect(LocalPush.state(available: true, stored: true, active: false, phase: "stopped") == .waiting)
    }

    @Test func activeReadsTheProvidersOwnState() {
        #expect(LocalPush.state(available: true, stored: true, active: true, phase: "connecting") == .connecting)
        #expect(LocalPush.state(available: true, stored: true, active: true, phase: "connected") == .connected)
        #expect(LocalPush.state(available: true, stored: true, active: true, phase: "reconnecting") == .reconnecting)
        #expect(LocalPush.state(available: true, stored: true, active: true, phase: "stopped") == .stopped)
    }

    @Test func aProviderThatHasJustStartedIsConnecting() {
        // iOS started it, it has written nothing yet — or only the `off` of its last stop, or something unknown.
        #expect(LocalPush.state(available: true, stored: true, active: true, phase: nil) == .connecting)
        #expect(LocalPush.state(available: true, stored: true, active: true, phase: "off") == .connecting)
        #expect(LocalPush.state(available: true, stored: true, active: true, phase: "nonsense") == .connecting)
    }

    @Test func theStopReasonIsKeptOnlyWithAFinalStop() {
        #expect(LocalPush.stopReason(state: .stopped, raw: "unsupported") == "unsupported")
        #expect(LocalPush.stopReason(state: .stopped, raw: "update_required") == "update_required")
        #expect(LocalPush.stopReason(state: .stopped, raw: "token_gone") == "token_gone")
        #expect(LocalPush.stopReason(state: .stopped, raw: "no_token") == "no_token")
        #expect(LocalPush.stopReason(state: .stopped, raw: "bogus") == nil)
        #expect(LocalPush.stopReason(state: .stopped, raw: nil) == nil)
        #expect(LocalPush.stopReason(state: .connected, raw: "unsupported") == nil)
        #expect(LocalPush.stopReason(state: .waiting, raw: "unsupported") == nil)
    }

    @Test func theStringsAreTheEnginesAndTheWebAppsRawValues() {
        // The group holds the engine's `PushPhase` and `StopReason`; this file reads them as text.
        let phases: [PushPhase: LocalPush.State] = [
            .connecting: .connecting, .connected: .connected, .reconnecting: .reconnecting, .stopped: .stopped,
        ]
        for (phase, state) in phases {
            #expect(phase.rawValue == state.rawValue)
            #expect(LocalPush.state(available: true, stored: true, active: true, phase: phase.rawValue) == state)
        }
        let reasons: [StopReason] = [.tokenGone, .unsupported, .updateRequired, .noToken]
        #expect(Set(reasons.map(\.rawValue)) == LocalPush.stopReasons)
        #expect(LocalPush.State.unavailable.rawValue == "unavailable")
        #expect(LocalPush.State.waiting.rawValue == "waiting")
        #expect(LocalPush.State.off.rawValue == "off")
    }

    // MARK: - start(): the address and the networks

    @Test func theAddressIsHttpsWithAHostAndNothingElse() {
        #expect(LocalPush.httpsBase("https://plant.test:8434") == "https://plant.test:8434")
        #expect(LocalPush.httpsBase("  https://plant.test:8434/// ") == "https://plant.test:8434")
        #expect(LocalPush.httpsBase("HTTPS://192.168.1.5:8434") == "HTTPS://192.168.1.5:8434")
        #expect(LocalPush.httpsBase("http://plant.test:8434") == nil)
        #expect(LocalPush.httpsBase("plant.test:8434") == nil)
        #expect(LocalPush.httpsBase("https://") == nil)
        #expect(LocalPush.httpsBase("") == nil)
        #expect(LocalPush.httpsBase("https://user:secret@plant.test") == nil)
        #expect(LocalPush.httpsBase("https://plant.test?x=1") == nil)
        #expect(LocalPush.httpsBase("https://plant.test#top") == nil)
    }

    @Test func theNetworksKeepTheirOrderWithoutEmptyOnesOrRepeats() {
        #expect(LocalPush.normalizedSsids(["Plant-Floor", "", "Plant guest", "Plant-Floor"]) == ["Plant-Floor", "Plant guest"])
        #expect(LocalPush.normalizedSsids([]) == [])
        // A network name is not trimmed: a trailing space is part of some names.
        #expect(LocalPush.normalizedSsids([" Plant "]) == [" Plant "])
    }

    // MARK: - start(): what bumps the generation

    private func stored(
        generation: Int = 3, phase: String? = "connected", reason: String? = nil, pin: String? = "pin"
    ) -> LocalPush.Stored {
        LocalPush.Stored(
            url: "https://plant.test:8434", person: "P1", pin: pin, generation: generation, phase: phase, stopReason: reason
        )
    }

    private func request(
        url: String = "https://plant.test:8434", person: String = "P1", pin: String? = "pin", newToken: Bool = false
    ) -> LocalPush.Request {
        LocalPush.Request(url: url, person: person, pin: pin, newToken: newToken)
    }

    @Test func aStartThatChangesNothingLeavesAHealthyConnectionAlone() {
        // The return to the front: the same server, person and pin, the stored token.
        #expect(LocalPush.plan(stored: stored(), request: request()) == LocalPush.Plan(clearCursor: false, generation: 3))
        #expect(
            LocalPush.plan(stored: stored(phase: "reconnecting"), request: request())
                == LocalPush.Plan(clearCursor: false, generation: 3)
        )
        // A stop that the app mints its way out of is not a retry by itself.
        #expect(
            LocalPush.plan(stored: stored(phase: "stopped", reason: "no_token"), request: request())
                == LocalPush.Plan(clearCursor: false, generation: 3)
        )
    }

    @Test func aFirstStartBumpsFromNothing() {
        #expect(
            LocalPush.plan(stored: LocalPush.Stored(), request: request()) == LocalPush.Plan(clearCursor: true, generation: 1)
        )
    }

    @Test func aNewTokenServerOrPersonClearsTheCursorAndBumps() {
        #expect(
            LocalPush.plan(stored: stored(), request: request(newToken: true))
                == LocalPush.Plan(clearCursor: true, generation: 4)
        )
        #expect(
            LocalPush.plan(stored: stored(), request: request(url: "https://other.test:8434"))
                == LocalPush.Plan(clearCursor: true, generation: 4)
        )
        #expect(
            LocalPush.plan(stored: stored(), request: request(person: "P2"))
                == LocalPush.Plan(clearCursor: true, generation: 4)
        )
    }

    @Test func aMovedPinBumpsButKeepsTheCursor() {
        // The provider reads the pin at a (re)start only; the person and the token are the same.
        #expect(
            LocalPush.plan(stored: stored(), request: request(pin: "new pin"))
                == LocalPush.Plan(clearCursor: false, generation: 4)
        )
        #expect(
            LocalPush.plan(stored: stored(pin: nil), request: request(pin: nil))
                == LocalPush.Plan(clearCursor: false, generation: 3)
        )
        #expect(
            LocalPush.plan(stored: stored(pin: ""), request: request(pin: nil))
                == LocalPush.Plan(clearCursor: false, generation: 3)
        )
    }

    @Test func aProviderEndedForAnOlderServerOrAppIsTriedOnceMoreAtEachStart() {
        for reason in ["unsupported", "update_required"] {
            #expect(
                LocalPush.plan(stored: stored(phase: "stopped", reason: reason), request: request())
                    == LocalPush.Plan(clearCursor: false, generation: 4),
                "\(reason)"
            )
        }
        // A reason from an earlier run does not count once the provider is going again.
        #expect(
            LocalPush.plan(stored: stored(phase: "connected", reason: "unsupported"), request: request())
                == LocalPush.Plan(clearCursor: false, generation: 3)
        )
    }

    // MARK: - The manager

    private let bundle = "net.linekeeper.up.push"

    @Test func theManagerIsEnabledOnlyWithANetworkToMatch() {
        let on = LocalPush.desiredManager(ssids: ["Plant-Floor", "", "Plant-Floor"], generation: 2, providerBundleIdentifier: bundle)
        #expect(on == LocalPush.ManagerSettings(ssids: ["Plant-Floor"], enabled: true, generation: 2, providerBundleIdentifier: bundle))
        let off = LocalPush.desiredManager(ssids: [], generation: 2, providerBundleIdentifier: bundle)
        #expect(off.enabled == false)
        #expect(off.ssids == [])
    }

    @Test func aNewManagerIsSavedOnlyWhenThereIsANetwork() {
        let on = LocalPush.desiredManager(ssids: ["A"], generation: 1, providerBundleIdentifier: bundle)
        let off = LocalPush.desiredManager(ssids: [], generation: 1, providerBundleIdentifier: bundle)
        #expect(LocalPush.needsSave(current: nil, desired: on))
        #expect(!LocalPush.needsSave(current: nil, desired: off))
    }

    @Test func aManagerThatAlreadyMatchesIsNotSavedAgain() {
        let wanted = LocalPush.desiredManager(ssids: ["A", "B"], generation: 4, providerBundleIdentifier: bundle)
        #expect(!LocalPush.needsSave(current: wanted, desired: wanted))
        // The order of the networks is not a difference.
        let reordered = LocalPush.desiredManager(ssids: ["B", "A"], generation: 4, providerBundleIdentifier: bundle)
        #expect(!LocalPush.needsSave(current: reordered, desired: wanted))
    }

    @Test func eachDifferenceIsSaved() {
        let wanted = LocalPush.desiredManager(ssids: ["A", "B"], generation: 4, providerBundleIdentifier: bundle)
        var other = wanted
        other.ssids = ["A"]
        #expect(LocalPush.needsSave(current: other, desired: wanted))
        other = wanted
        other.generation = 3
        #expect(LocalPush.needsSave(current: other, desired: wanted))
        other = wanted
        other.enabled = false
        #expect(LocalPush.needsSave(current: other, desired: wanted))
        other = wanted
        other.providerBundleIdentifier = "net.linekeeper.up.other"
        #expect(LocalPush.needsSave(current: other, desired: wanted))
    }

    @Test func aManagerWhoseNetworksAreGoneIsSavedDisabled() {
        let before = LocalPush.desiredManager(ssids: ["A"], generation: 1, providerBundleIdentifier: bundle)
        let none = LocalPush.desiredManager(ssids: [], generation: 1, providerBundleIdentifier: bundle)
        #expect(LocalPush.needsSave(current: before, desired: none))
        #expect(!LocalPush.needsSave(current: none, desired: none))
    }
}
