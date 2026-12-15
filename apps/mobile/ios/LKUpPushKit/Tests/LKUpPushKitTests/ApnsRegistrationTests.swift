import Foundation
import Testing
@testable import LKUpPushKit

@Suite struct ApnsRegistrationTests {
    @Test func tokenIsLowerCaseHexWithLeadingZeros() {
        #expect(ApnsRegistration.hex(Data([0x00, 0x0a, 0xff, 0x10, 0xAB])) == "000aff10ab")
        #expect(ApnsRegistration.hex(Data()) == "")
    }

    @Test func aFullTokenMatchesTheServersFormat() {
        // 32 bytes, the size APNs hands out: 64 characters of `[0-9a-f]` (the `push-device` route's check).
        let data = Data((0..<32).map { UInt8(($0 * 37 + 11) % 256) })
        let hex = ApnsRegistration.hex(data)
        #expect(hex.count == 64)
        #expect(hex.range(of: "^[0-9a-f]{64,200}$", options: .regularExpression) != nil)
        #expect(hex.hasPrefix("0b30"))
    }

    @Test func aDebugBuildIsSandboxAndAnyOtherProduction() {
        #expect(ApnsRegistration.environment(debug: true) == "sandbox")
        #expect(ApnsRegistration.environment(debug: false) == "production")
    }

    @Test func theStateReadsRefusalFirstThenTheSystemSwitchThenTheToken() {
        let token = "ab" + String(repeating: "cd", count: 31)
        #expect(ApnsRegistration.state(token: nil, failed: false, notificationsDenied: false) == .pending)
        #expect(ApnsRegistration.state(token: token, failed: false, notificationsDenied: false) == .registered)
        #expect(ApnsRegistration.state(token: nil, failed: true, notificationsDenied: false) == .unavailable)
        // A build without the entitlement stays «unavailable» whatever the person allowed.
        #expect(ApnsRegistration.state(token: nil, failed: true, notificationsDenied: true) == .unavailable)
        #expect(ApnsRegistration.state(token: token, failed: true, notificationsDenied: false) == .unavailable)
        #expect(ApnsRegistration.state(token: nil, failed: false, notificationsDenied: true) == .denied)
        #expect(ApnsRegistration.state(token: token, failed: false, notificationsDenied: true) == .denied)
    }

    @Test func theRawValuesAreWhatTheWebAppReads() {
        #expect(ApnsRegistration.State.pending.rawValue == "pending")
        #expect(ApnsRegistration.State.registered.rawValue == "registered")
        #expect(ApnsRegistration.State.unavailable.rawValue == "unavailable")
        #expect(ApnsRegistration.State.denied.rawValue == "denied")
    }

    @Test func theAnswerIsWaitedForFifteenSeconds() {
        #expect(ApnsRegistration.answerTimeout == 15)
    }
}
