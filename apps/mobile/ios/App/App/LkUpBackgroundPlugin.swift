import BackgroundTasks
import Capacitor
import Foundation
import UIKit
import os

/// `LkUpBackground` — background sync, best effort (plan 5.10, phase 1 contracts §13). Mirrors
/// `android/.../LkUpBackgroundPlugin.java`; the TypeScript side is `src/background-plugin.ts`.
///
/// Methods: `schedule`, `cancel`, `complete({ ok })`, `setPending({ count })`, `getPending`.
/// Event: `backgroundSync` `{ reason: "refresh", budget_ms }` — BGTaskScheduler gave the app an
/// app-refresh slot (identifier `net.linekeeper.up.sync`; `Info.plist` lists it under
/// `BGTaskSchedulerPermittedIdentifiers` and enables `UIBackgroundModes: fetch`).
///
/// Life of a slot: `AppDelegate.application(_:didFinishLaunchingWithOptions:)` registers the launch
/// handler before the launch finishes (BGTaskScheduler requires that); the handler submits the next
/// request first, keeps the task, posts the event to the web app and waits for `complete`; the
/// expiration handler completes the task itself (`success: false`). The event is kept until
/// `complete`, so `getPending()` still finds it when the app was launched into the background for
/// the slot and the web listener attaches late. When the app resigns active with pending ops,
/// `SceneDelegate` asks for a short `beginBackgroundTask` hold (≈25 s) so an in-flight push finishes.
///
/// Registered from `LkUpBridgeViewController.capacitorDidLoad()` with `registerPluginInstance`
/// (in-app plugins register themselves, see `LkUpTrustPlugin`).
@objc(LkUpBackgroundPlugin)
public final class LkUpBackgroundPlugin: CAPInstancePlugin, CAPBridgedPlugin {
    public let identifier = "LkUpBackgroundPlugin"
    public let jsName = "LkUpBackground"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "schedule", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "complete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPending", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPending", returnType: CAPPluginReturnPromise),
    ]

    /// Must be listed in `Info.plist` under `BGTaskSchedulerPermittedIdentifiers`.
    static let taskIdentifier = "net.linekeeper.up.sync"
    /// Not before 15 minutes after the request; the OS usually waits longer.
    static let earliestBeginInterval: TimeInterval = 15 * 60
    /// An app-refresh slot is about 30 s; the web app keeps 3 s of the budget in reserve.
    static let refreshBudgetMs = 25_000
    /// The resign-active hold: iOS grants ~30 s to `beginBackgroundTask`; we let go after 25 s.
    static let holdInterval: TimeInterval = 25

    private static let logger = Logger(subsystem: "net.linekeeper.up", category: "background")

    /// The instance loaded on the bridge. Main thread only (plugin calls, scene events and the
    /// dispatched task handler all arrive there).
    private(set) static weak var shared: LkUpBackgroundPlugin?
    /// The last event nobody completed; cleared by `complete` and by expiration.
    private static var pending: [String: Any]?
    /// The app-refresh task in flight, until `complete` or expiration.
    private static var task: BGAppRefreshTask?
    /// The outbox size as last reported by the web app (`setPending`).
    private static var pendingCount = 0
    /// The resign-active hold while the WebView finishes a push.
    private static var hold: UIBackgroundTaskIdentifier = .invalid
    private static var holdRelease: DispatchWorkItem?

    public override func load() {
        super.load()
        LkUpBackgroundPlugin.shared = self
    }

    // MARK: - Methods

    @objc func schedule(_ call: CAPPluginCall) {
        LkUpBackgroundPlugin.submitRequest()
        call.resolve()
    }

    @objc func cancel(_ call: CAPPluginCall) {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: LkUpBackgroundPlugin.taskIdentifier)
        LkUpBackgroundPlugin.logger.notice("app refresh request cancelled")
        call.resolve()
    }

    @objc func complete(_ call: CAPPluginCall) {
        let ok = call.getBool("ok") ?? false
        LkUpBackgroundPlugin.finish(ok: ok)
        call.resolve()
    }

    @objc func setPending(_ call: CAPPluginCall) {
        guard let count = call.getInt("count"), count >= 0 else {
            call.reject("count must be a non-negative integer")
            return
        }
        LkUpBackgroundPlugin.pendingCount = count
        if count == 0 {
            LkUpBackgroundPlugin.releaseHold(why: "outbox empty")
        }
        call.resolve()
    }

    @objc func getPending(_ call: CAPPluginCall) {
        call.resolve(["event": LkUpBackgroundPlugin.pending ?? NSNull()])
    }

    // MARK: - BGTaskScheduler (AppDelegate and the OS)

    /// Registers the launch handler; BGTaskScheduler requires this before the app finishes
    /// launching, so `AppDelegate.application(_:didFinishLaunchingWithOptions:)` calls it.
    static func registerTask() {
        let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: nil) { task in
            guard let refresh = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            DispatchQueue.main.async { handle(refresh) }
        }
        if registered {
            logger.notice("app refresh handler registered for \(taskIdentifier, privacy: .public)")
        } else {
            logger.error("could not register the app refresh handler (identifier missing from Info.plist?)")
        }
    }

    /// Submits the next `BGAppRefreshTaskRequest`; a request already pending is replaced.
    static func submitRequest() {
        let request = BGAppRefreshTaskRequest(identifier: taskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: earliestBeginInterval)
        do {
            try BGTaskScheduler.shared.submit(request)
            logger.notice("app refresh requested, earliest in \(Int(earliestBeginInterval), privacy: .public) s")
        } catch {
            // `.unavailable`: Background App Refresh is off in Settings (or the Simulator);
            // `.notPermitted`: the identifier is not in BGTaskSchedulerPermittedIdentifiers.
            logger.error("could not submit the app refresh request: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// The OS gave the app a slot (main thread).
    private static func handle(_ refresh: BGAppRefreshTask) {
        // Apple's guidance: schedule the next slot before doing the work.
        submitRequest()
        if let previous = task {
            logger.error("a new app refresh arrived while one was in flight; completing the old one")
            task = nil
            previous.setTaskCompleted(success: false)
        }
        task = refresh
        refresh.expirationHandler = {
            DispatchQueue.main.async { expire(refresh) }
        }
        let event: [String: Any] = ["reason": "refresh", "budget_ms": refreshBudgetMs]
        pending = event
        logger.notice("app refresh started, budget \(refreshBudgetMs, privacy: .public) ms")
        post(event)
    }

    private static func expire(_ refresh: BGAppRefreshTask) {
        guard task === refresh else { return } // already completed by the web app
        task = nil
        pending = nil
        logger.error("app refresh expired before the web app completed it")
        refresh.setTaskCompleted(success: false)
    }

    /// `complete({ ok })` from the web app: ends the task in flight, if any.
    private static func finish(ok: Bool) {
        pending = nil
        guard let current = task else {
            logger.debug("complete(ok: \(ok, privacy: .public)) with no app refresh in flight")
            return
        }
        task = nil
        logger.notice("app refresh completed by the web app, ok=\(ok, privacy: .public)")
        current.setTaskCompleted(success: ok)
    }

    /// Delivers the event when a web listener exists; otherwise it waits for `getPending()`.
    private static func post(_ event: [String: Any]) {
        guard let plugin = shared, plugin.hasListeners("backgroundSync") else {
            logger.notice("backgroundSync kept for getPending (no web listener yet)")
            return
        }
        plugin.notifyListeners("backgroundSync", data: event, retainUntilConsumed: false)
    }

    // MARK: - Resign-active hold (SceneDelegate)

    /// Keeps the process running for up to `holdInterval` after the app resigned active while ops
    /// are pending, so a push already in flight in the WebView can finish. Main thread.
    static func holdIfPending() {
        guard pendingCount > 0, hold == .invalid else { return }
        hold = UIApplication.shared.beginBackgroundTask(withName: "net.linekeeper.up.sync-hold") {
            releaseHold(why: "expired")
        }
        guard hold != .invalid else {
            logger.error("beginBackgroundTask refused")
            return
        }
        logger.notice("holding for \(pendingCount, privacy: .public) pending op(s), up to \(Int(holdInterval), privacy: .public) s")
        let release = DispatchWorkItem { releaseHold(why: "timeout") }
        holdRelease = release
        DispatchQueue.main.asyncAfter(deadline: .now() + holdInterval, execute: release)
    }

    static func releaseHold(why: String) {
        guard hold != .invalid else { return }
        holdRelease?.cancel()
        holdRelease = nil
        UIApplication.shared.endBackgroundTask(hold)
        hold = .invalid
        logger.notice("hold released (\(why, privacy: .public))")
    }
}
