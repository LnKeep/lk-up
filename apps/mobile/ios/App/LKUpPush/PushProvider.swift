import Foundation
import NetworkExtension
import os

/// The Local Push Connectivity extension (contracts §180.2). iOS starts it when the phone joins a Wi-Fi network
/// the app named (`NEAppPushManager.matchSSIDs`) and stops it when the phone leaves; it runs with the app closed
/// and holds `GET /api/notify/stream` with the phone token, posts a notification per frame, acks it and
/// reconnects. All the logic is `PushEngine` in `LKUpPushKit` (tested with `swift test`); this class wires it to
/// the system: `start()`, `stop(with:completionHandler:)` and `handleTimerEvent()` are the engine's
/// `start`, `stop` and `tick`, and the app's Darwin notification is its `reload`.
///
/// No Capacitor and no pods in here: a provider runs under a small memory limit. The target is dormant until
/// switch L (§180.5): `App` neither depends on it nor embeds it.
final class PushProvider: NEAppPushProvider {
    private static let logger = Logger(subsystem: "net.linekeeper.up", category: "push")

    private var engine: PushEngine?
    private var observer: DarwinObserver?

    override func start() {
        Self.logger.notice("start")
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let engine = PushEngine(
            store: GroupStore(),
            connector: URLSessionStreamConnector(fingerprints: SpkiPinning.fingerprints(of:)),
            acker: URLSessionAckSender(fingerprints: SpkiPinning.fingerprints(of:)),
            sink: NoticePoster(center: SystemNoticeCenter()),
            scheduler: DispatchScheduler(),
            version: version
        )
        self.engine = engine
        observer = DarwinObserver(name: LocalPushShared.changedNotification) { [weak engine] in engine?.reload() }
        engine.start()
    }

    override func stop(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        Self.logger.notice("stop, reason \(reason.rawValue, privacy: .public)")
        observer = nil
        guard let engine else {
            completionHandler()
            return
        }
        self.engine = nil
        engine.stop(completion: completionHandler)
    }

    override func handleTimerEvent() {
        engine?.tick()
    }
}

/// The engine's store over the app group and the keychain (`LocalPushShared`).
final class GroupStore: PushStore {
    func read() -> StoreRead {
        // The keychain first: before the first unlock after a reboot neither it nor the group's files can be
        // read, and «locked» (try again at the tick) is the right answer, not «nothing stored».
        let token = LocalPushShared.readToken()
        if token == .unavailable { return .locked }
        guard let defaults = LocalPushShared.defaults(),
              let text = defaults.string(forKey: LocalPushShared.Key.url),
              let url = URL(string: text),
              let pin = defaults.string(forKey: LocalPushShared.Key.pin), !pin.isEmpty,
              case .found(let value) = token
        else {
            return .missing
        }
        return .config(PushConfig(
            url: url,
            token: value,
            pin: pin,
            cursor: defaults.string(forKey: LocalPushShared.Key.cursor),
            generation: defaults.integer(forKey: LocalPushShared.Key.generation)
        ))
    }

    func saveCursor(_ id: String, generation: Int) {
        guard let defaults = LocalPushShared.defaults(),
              defaults.integer(forKey: LocalPushShared.Key.generation) == generation
        else { return }
        defaults.set(id, forKey: LocalPushShared.Key.cursor)
    }

    func deleteToken() {
        LocalPushShared.deleteToken()
    }

    func writeState(_ phase: PushPhase, reason: StopReason?) {
        guard let defaults = LocalPushShared.defaults() else { return }
        defaults.set(phase.rawValue, forKey: LocalPushShared.Key.state)
        if let reason {
            defaults.set(reason.rawValue, forKey: LocalPushShared.Key.stopReason)
        } else {
            defaults.removeObject(forKey: LocalPushShared.Key.stopReason)
        }
    }

    func foregroundUntil() -> Date? {
        guard let defaults = LocalPushShared.defaults() else { return nil }
        let seconds = defaults.double(forKey: LocalPushShared.Key.foregroundUntil)
        return seconds > 0 ? Date(timeIntervalSince1970: seconds) : nil
    }
}

/// Calls `handler` whenever the app posts the Darwin notification `name`; stops when it is released.
final class DarwinObserver {
    private let handler: () -> Void

    init(name: String, handler: @escaping () -> Void) {
        self.handler = handler
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                Unmanaged<DarwinObserver>.fromOpaque(observer).takeUnretainedValue().handler()
            },
            name as CFString,
            nil,
            .deliverImmediately
        )
    }

    deinit {
        CFNotificationCenterRemoveEveryObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque()
        )
    }
}
