import Foundation

/// The pure half of the iPhone's registration with APNs (contracts §180.4): the token as the server
/// wants it, the environment, and the state `status().push` reports. The UIKit half is
/// `App/LkUpNotifyServicePlugin.swift`; this file takes no UIKit, Capacitor or UserNotifications type so
/// that `swift test` can run it on the Mac.
public enum ApnsRegistration {
    /// How long `registerPush()` waits for APNs before it gives up with `unavailable` (no internet now:
    /// the next launch tries again). A late token is still kept for `status()`.
    public static let answerTimeout: TimeInterval = 15

    /// What `status().push` says; the raw values are the strings the web app reads.
    public enum State: String, Equatable {
        /// Nothing answered yet: not asked in this process, or the answer is still on its way.
        case pending
        /// APNs gave this process a token.
        case registered
        /// APNs refused: a build without the `aps-environment` entitlement (switch P not made yet).
        case unavailable
        /// The person switched this app's notifications off in the system.
        case denied
    }

    /// `didRegisterForRemoteNotificationsWithDeviceToken` hands over the token as `Data`; the server
    /// (`POST /api/session/push-device`, §179.2) and the relay take it as lower-case hex.
    public static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }

    /// APNs' host for the token: a Debug build is signed with the development `aps-environment`, whose
    /// tokens only the sandbox accepts; any other build is an App Store or TestFlight one (production).
    public static func environment(debug: Bool) -> String {
        debug ? "sandbox" : "production"
    }

    /// The state for what this process knows. A refusal wins (it is about the build, whatever the
    /// person does), then the system switch, then a token.
    public static func state(token: String?, failed: Bool, notificationsDenied: Bool) -> State {
        if failed { return .unavailable }
        if notificationsDenied { return .denied }
        return token == nil ? .pending : .registered
    }
}
