import Capacitor
import Foundation
import NetworkExtension
import UIKit
import UserNotifications
import os

/// `LkUpNotifyService` on the iPhone — the plugin Android implements with a foreground service
/// (contracts §178, `src/notify-service.ts`), here with two halves: the local push on the plant's Wi-Fi
/// (contracts §180.3, part 5b) and the registration with APNs (contracts §180.4, part 7d).
///
/// Local push. The `LKUpPush` extension (`NEAppPushProvider`) holds `GET /api/notify/stream` while the phone is
/// on a Wi-Fi network the plant named; this plugin is the app's side of it:
/// - `start({ url, plantName, person, token?, ssids }) -> status`: the gate first — a build without the App
///   Groups entitlement has no group container, so it is `unavailable` and nothing is stored. Else the token
///   (when given) goes to the keychain item the extension reads and the server, the pin, the person and the
///   `generation` (`LocalPush.plan`: a new token, server, person or pin bumps it) to the app group; then the
///   `NEAppPushManager` — `matchSSIDs` = `ssids`, `providerBundleIdentifier` the extension's,
///   `providerConfiguration = { generation }`, enabled with a network to match — is saved when something
///   differs (`LocalPush.needsSave`). **A save that fails makes the service `unavailable` for the rest of the
///   process** (a build without `app-push-provider`: every build until switch L) and the app carries on as
///   before. The Darwin notification then tells a running provider to re-read. A `start` with no token, when
///   none is stored, saves the manager and stores no token: the web app mints one only when that came back
///   other than `unavailable`.
/// - `status() -> { platform: "ios", state, stopReason, hasToken, url, person, ssids, … }` with `state` one
///   of `unavailable | off | waiting | connecting | connected | reconnecting | stopped` (`LocalPush.state`):
///   `waiting` is «saved, and iOS has not started the provider» (not on a named network, or none named); the
///   rest is the provider's own state from the group. `batteryExempt` is always true (iOS has nothing to
///   lift), `notificationsAllowed` is the system's setting.
/// - `stop()`: the manager is removed from the preferences, the keychain item and the group's keys go.
/// - `setForeground({ foreground })`: while true, the lease `fg_until = now + 20 s` is written into the group
///   at once and again every 10 s, so the extension acks and moves its cursor but posts nothing while the page
///   shows its own banners (§180.1 (e)); false, and `SceneDelegate.sceneDidEnterBackground`, remove it.
/// - `requestBatteryExemption`: nothing.
/// Calls that touch the manager run one after the other (the chain below): each `load…`/`save…` is a round
/// trip with a suspension in between, and two `start`s interleaving would save the manager twice over.
///
/// APNs. `registerPush() -> { token, environment }`: `registerForRemoteNotifications()`; the token comes back
/// through `AppDelegate` (`didRegisterForRemoteNotificationsWithDeviceToken`) as lower-case hex.
/// `environment` is `sandbox` in a Debug build, else `production`. Rejected with code `unavailable` when APNs
/// refuses (`didFailToRegisterForRemoteNotificationsWithError` — a build whose entitlements hold no
/// `aps-environment`, every build until switch P) and after 15 s without an answer (no internet now; the next
/// launch tries again). `status().push` is one of `pending | registered | unavailable | denied`
/// (`ApnsRegistration.State`); `status().token` the APNs token when there is one.
/// The plugin is Capacitor's `pushNotificationHandler`: `willPresent` shows a push even in front — the relay
/// pushes only when the app's own stream did not ack within 10 s (§179.1 (a)), so hiding it would lose the
/// notification (§180.1 (g)); `didReceive` (a tap) fires the event `notifyOpened { link, instance_id }`, kept
/// until the web app listens. The payload keys are `PushPayload`'s (LKUpPushKit).
///
/// The pure parts (the state, what `start` bumps, when the manager is saved, token hex, environment, payload
/// → link) are `LKUpPushKit`, tested with `swift test`; this class is the UIKit/Capacitor/NetworkExtension glue
/// and runs only on the phone. Registered in `LkUpBridgeViewController.capacitorDidLoad()`.
@objc(LkUpNotifyServicePlugin)
public final class LkUpNotifyServicePlugin: CAPInstancePlugin, CAPBridgedPlugin, NotificationHandlerProtocol {
    public let identifier = "LkUpNotifyServicePlugin"
    public let jsName = "LkUpNotifyService"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setForeground", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestBatteryExemption", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "registerPush", returnType: CAPPluginReturnPromise),
    ]

    private static let logger = Logger(subsystem: "net.linekeeper.up", category: "notify")

    #if DEBUG
    private static let environment = ApnsRegistration.environment(debug: true)
    #else
    private static let environment = ApnsRegistration.environment(debug: false)
    #endif

    // All of the following is touched on the main thread only (plugin calls are dispatched there; the
    // AppDelegate callbacks and the timeout arrive there).
    /// The token APNs gave this process, as hex.
    private static var token: String?
    /// APNs refused to register (a build without `aps-environment`); cleared by the next token.
    private static var failed = false
    /// `registerPush` calls waiting for APNs' answer.
    private static var waiting: [CAPPluginCall] = []
    private static var timeout: DispatchWorkItem?

    public override func load() {
        super.load()
        bridge?.notificationRouter.pushNotificationHandler = self
    }

    // MARK: - Methods

    @objc func start(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = LocalPush.httpsBase(raw) else {
            call.reject("url must be the server's https address")
            return
        }
        let token = call.getString("token")
        if let token, !token.hasPrefix("lkup_") {
            call.reject("token must be a phone token (lkup_…)")
            return
        }
        let person = call.getString("person") ?? ""
        let ssids = LocalPush.normalizedSsids(call.getArray("ssids", String.self) ?? [])
        Self.enqueue {
            if let failure = await Self.configure(url: url, person: person, token: token, ssids: ssids) {
                call.reject(failure)
                return
            }
            call.resolve(await Self.statusObject())
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        Self.enqueue {
            if let manager = await Self.ourManager() {
                do {
                    try await manager.removeFromPreferences()
                } catch {
                    Self.logger.notice("local push: the manager could not be removed (\((error as NSError).code, privacy: .public))")
                }
            }
            LocalPushShared.deleteToken()
            LocalPushShared.clearGroup()
            LocalPushShared.postChanged()
            Self.lowerLease()
            call.resolve()
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        Self.enqueue {
            call.resolve(await Self.statusObject())
        }
    }

    /// The page is in front (`true`): the lease is raised and renewed; else it is lowered (§180.1 (e)).
    @objc func setForeground(_ call: CAPPluginCall) {
        let foreground = call.getBool("foreground") ?? false
        DispatchQueue.main.async {
            if foreground { Self.raiseLease() } else { Self.lowerLease() }
            call.resolve()
        }
    }

    /// iOS has no battery optimisation to lift (§180.3).
    @objc func requestBatteryExemption(_ call: CAPPluginCall) {
        call.resolve()
    }

    @objc func registerPush(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            LkUpNotifyServicePlugin.waiting.append(call)
            if LkUpNotifyServicePlugin.timeout == nil {
                let item = DispatchWorkItem { LkUpNotifyServicePlugin.answerTimedOut() }
                LkUpNotifyServicePlugin.timeout = item
                DispatchQueue.main.asyncAfter(deadline: .now() + ApnsRegistration.answerTimeout, execute: item)
            }
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    // MARK: - Local push: the hand-off to the extension

    /// A save of the manager failed in this process (a build without `app-push-provider`) or the build has no
    /// app group: `unavailable` until the process ends. Main thread only.
    private static var saveFailed = false
    /// Calls that touch the manager, one after the other.
    private static var chain: Task<Void, Never>?

    private static var isAvailable: Bool {
        !saveFailed && LocalPushShared.isGroupAvailable
    }

    private static func enqueue(_ job: @escaping @MainActor () async -> Void) {
        DispatchQueue.main.async {
            let previous = chain
            chain = Task { @MainActor in
                await previous?.value
                await job()
            }
        }
    }

    /// The part of `start` after its arguments are checked. Returns a message to reject with, or nil.
    @MainActor
    private static func configure(url: String, person: String, token: String?, ssids: [String]) async -> String? {
        guard isAvailable, let defaults = LocalPushShared.defaults() else {
            logger.notice("local push: not available on this build (no app group)")
            return nil
        }
        let pin = ServerTrustEvaluator.pinnedFingerprint()
        let plan = LocalPush.plan(
            stored: LocalPush.Stored(
                url: defaults.string(forKey: LocalPushShared.Key.url),
                person: defaults.string(forKey: LocalPushShared.Key.person),
                pin: defaults.string(forKey: LocalPushShared.Key.pin),
                generation: defaults.integer(forKey: LocalPushShared.Key.generation),
                phase: defaults.string(forKey: LocalPushShared.Key.state),
                stopReason: defaults.string(forKey: LocalPushShared.Key.stopReason)
            ),
            request: LocalPush.Request(url: url, person: person, pin: pin, newToken: token != nil)
        )
        if let token, !LocalPushShared.saveToken(token) {
            return "the token could not be stored"
        }
        defaults.set(url, forKey: LocalPushShared.Key.url)
        defaults.set(person, forKey: LocalPushShared.Key.person)
        if let pin, !pin.isEmpty {
            defaults.set(pin, forKey: LocalPushShared.Key.pin)
        } else {
            defaults.removeObject(forKey: LocalPushShared.Key.pin)
        }
        if plan.clearCursor { defaults.removeObject(forKey: LocalPushShared.Key.cursor) }
        defaults.set(plan.generation, forKey: LocalPushShared.Key.generation)
        do {
            try await saveManager(ssids: ssids, generation: plan.generation)
        } catch {
            saveFailed = true
            logger.notice("local push: the manager was not saved (code \((error as NSError).code, privacy: .public)): not available on this build")
            return nil
        }
        LocalPushShared.postChanged()
        return nil
    }

    /// Our `NEAppPushManager`, if one is saved.
    @MainActor
    private static func ourManager() async -> NEAppPushManager? {
        let managers = (try? await NEAppPushManager.loadAllFromPreferences()) ?? []
        return managers.first { $0.providerBundleIdentifier == LocalPushShared.extensionBundleId }
    }

    /// `matchSSIDs` = the plant's networks, the extension, `{ generation }`, enabled with a network to match;
    /// saved only when something differs. Throws when iOS refuses the save.
    @MainActor
    private static func saveManager(ssids: [String], generation: Int) async throws {
        let existing = await ourManager()
        let current = existing.map { manager in
            LocalPush.ManagerSettings(
                ssids: manager.matchSSIDs,
                enabled: manager.isEnabled,
                generation: manager.providerConfiguration["generation"] as? Int ?? 0,
                providerBundleIdentifier: manager.providerBundleIdentifier ?? ""
            )
        }
        let wanted = LocalPush.desiredManager(
            ssids: ssids,
            generation: generation,
            providerBundleIdentifier: LocalPushShared.extensionBundleId
        )
        guard LocalPush.needsSave(current: current, desired: wanted) else { return }
        let manager = existing ?? NEAppPushManager()
        manager.localizedDescription = "LineKeeper Up"
        manager.providerBundleIdentifier = wanted.providerBundleIdentifier
        manager.matchSSIDs = wanted.ssids
        manager.providerConfiguration = ["generation": wanted.generation]
        manager.isEnabled = wanted.enabled
        try await manager.saveToPreferences()
    }

    /// `status()` (§180.3). Nothing is read from the group of a build that cannot use it.
    @MainActor
    private static func statusObject() async -> [String: Any] {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        let denied = settings.authorizationStatus == .denied
        let push = ApnsRegistration.state(token: token, failed: failed, notificationsDenied: denied)
        var result: [String: Any] = [
            "platform": "ios",
            "batteryExempt": true,
            "notificationsAllowed": !denied,
            "push": push.rawValue,
            "hasToken": false,
            "url": NSNull(),
            "person": NSNull(),
            "ssids": [String](),
        ]
        if let token { result["token"] = token }
        var stored = false
        var active = false
        var phase: String?
        var reason: String?
        if isAvailable, let defaults = LocalPushShared.defaults() {
            var hasToken = false
            if case .found = LocalPushShared.readToken() { hasToken = true }
            let url = defaults.string(forKey: LocalPushShared.Key.url)
            let pin = defaults.string(forKey: LocalPushShared.Key.pin) ?? ""
            stored = hasToken && url != nil && !pin.isEmpty
            let manager = await ourManager()
            active = manager?.isActive ?? false
            phase = defaults.string(forKey: LocalPushShared.Key.state)
            reason = defaults.string(forKey: LocalPushShared.Key.stopReason)
            result["hasToken"] = hasToken
            result["url"] = url ?? NSNull()
            result["person"] = defaults.string(forKey: LocalPushShared.Key.person) ?? NSNull()
            result["ssids"] = manager?.matchSSIDs ?? []
        }
        let state = LocalPush.state(available: isAvailable, stored: stored, active: active, phase: phase)
        result["state"] = state.rawValue
        result["stopReason"] = LocalPush.stopReason(state: state, raw: reason) ?? NSNull()
        return result
    }

    // MARK: - Local push: the foreground lease

    private static var leaseTimer: Timer?

    /// `fg_until = now + 20 s`, renewed every 10 s while the page is in front (§180.1 (e)).
    private static func raiseLease() {
        guard LocalPushShared.isGroupAvailable else { return }
        writeLease()
        leaseTimer?.invalidate()
        let timer = Timer(timeInterval: ForegroundLease.refresh, repeats: true) { _ in writeLease() }
        RunLoop.main.add(timer, forMode: .common)
        leaseTimer = timer
    }

    private static func writeLease() {
        guard let defaults = LocalPushShared.defaults() else { return }
        defaults.set(ForegroundLease.until(from: Date()).timeIntervalSince1970, forKey: LocalPushShared.Key.foregroundUntil)
    }

    /// The page left the front (or the app did): the extension posts again.
    private static func lowerLease() {
        leaseTimer?.invalidate()
        leaseTimer = nil
        guard LocalPushShared.isGroupAvailable, let defaults = LocalPushShared.defaults() else { return }
        defaults.removeObject(forKey: LocalPushShared.Key.foregroundUntil)
    }

    /// `SceneDelegate.sceneDidEnterBackground`: whatever the page reported, a notification must not be swallowed
    /// by a lease the page never lowered (its `visibilitychange` may not arrive).
    static func clearForeground() {
        lowerLease()
    }

    // MARK: - AppDelegate (APNs' answers)

    /// `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`. Also arrives without a call
    /// waiting (iOS may hand out a new token); it is kept for `status()` all the same.
    static func didRegister(deviceToken: Data) {
        let hex = ApnsRegistration.hex(deviceToken)
        token = hex
        failed = false
        cancelTimeout()
        logger.notice("APNs token received (\(hex.count, privacy: .public) characters, \(environment, privacy: .public))")
        let calls = waiting
        waiting = []
        for call in calls {
            call.resolve(["token": hex, "environment": environment])
        }
    }

    /// `application(_:didFailToRegisterForRemoteNotificationsWithError:)`: the build holds no
    /// `aps-environment` (every build until switch P), or APNs could not be reached. No UI.
    static func didFailToRegister(error: Error) {
        let code = (error as NSError).code
        token = nil
        failed = true
        cancelTimeout()
        logger.notice("APNs registration refused (code \(code, privacy: .public))")
        rejectWaiting()
    }

    private static func answerTimedOut() {
        timeout = nil
        logger.notice("APNs did not answer within \(Int(ApnsRegistration.answerTimeout), privacy: .public) s")
        rejectWaiting()
    }

    private static func cancelTimeout() {
        timeout?.cancel()
        timeout = nil
    }

    private static func rejectWaiting() {
        let calls = waiting
        waiting = []
        for call in calls {
            call.reject("unavailable", "unavailable")
        }
    }

    // MARK: - NotificationHandlerProtocol (APNs pushes only; Capacitor routes local notices elsewhere)

    /// A push while the app is open is shown (§180.1 (g)).
    public func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    /// A tap on the notification itself (not a dismissal) opens the record.
    public func didReceive(response: UNNotificationResponse) {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        let tap = PushPayload.tap(userInfo: response.notification.request.content.userInfo)
        DispatchQueue.main.async { [weak self] in
            self?.notifyListeners("notifyOpened", data: tap.event, retainUntilConsumed: true)
        }
    }
}
