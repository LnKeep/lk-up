import Foundation

/// The pure half of the iPhone's local-push plugin (contracts §180.3): which state `status()` reports, what
/// `start()` changes in the app group, and whether the `NEAppPushManager` has to be saved again. The other
/// half — the manager, the keychain and the group themselves — is `App/App/LkUpNotifyServicePlugin.swift`
/// and runs only on the phone. Foundation only, and no type of the engine, so that the `App` target can
/// compile this file next to `Scheduler.swift` (`ForegroundLease`) without the rest of the loop.
public enum LocalPush {
    // MARK: - What status() says

    /// `status().state`; the raw values are the strings the web app reads (`NotifyServiceState`).
    public enum State: String, Equatable {
        /// This build cannot run it: no app group, or saving the manager failed (no `app-push-provider`).
        case unavailable
        /// Nothing is stored to connect with (no token, no server or no pin).
        case off
        /// Saved, and the phone is not on a named network (or none is named): iOS has not started the provider.
        case waiting
        /// The provider's own state, from the group (`PushPhase`).
        case connecting
        case connected
        case reconnecting
        case stopped
    }

    /// The reasons `stopReason` may carry (`StopReason`); anything else reads as none.
    public static let stopReasons: Set<String> = ["token_gone", "unsupported", "update_required", "no_token"]

    /// - `available`: the build has the app group and no save of the manager failed in this process.
    /// - `stored`: a token, a server and a pin are stored, i.e. what the provider would connect with.
    /// - `active`: `NEAppPushManager.isActive`, iOS has the provider running.
    /// - `phase`: `notify.state` of the group, written by the provider. It outlives the provider, so it is
    ///   read only while `active`; a provider that has just been started and has written nothing, or `off`
    ///   from its last stop, is `connecting`.
    public static func state(available: Bool, stored: Bool, active: Bool, phase: String?) -> State {
        if !available { return .unavailable }
        if !stored { return .off }
        if !active { return .waiting }
        switch phase {
        case "connected": return .connected
        case "reconnecting": return .reconnecting
        case "stopped": return .stopped
        default: return .connecting
        }
    }

    /// The reason `status()` keeps with a final stop; none in any other state.
    public static func stopReason(state: State, raw: String?) -> String? {
        guard state == .stopped, let raw, stopReasons.contains(raw) else { return nil }
        return raw
    }

    // MARK: - What start() hands over

    /// The server's address as the provider takes it: `https` with a host, no credentials, query or fragment,
    /// without a trailing slash. `nil` for anything else (the token goes nowhere else, §4).
    public static func httpsBase(_ text: String) -> String? {
        var trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        guard let parts = URLComponents(string: trimmed),
              parts.scheme?.lowercased() == "https",
              let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil
        else { return nil }
        return trimmed
    }

    /// The Wi-Fi names `NEAppPushManager.matchSSIDs` gets: as given, without empty ones and repeats.
    public static func normalizedSsids(_ names: [String]) -> [String] {
        var seen = Set<String>()
        return names.filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    /// What the group holds before a `start`.
    public struct Stored: Equatable {
        public var url: String?
        public var person: String?
        public var pin: String?
        public var generation: Int
        /// `notify.state` and `notify.stop_reason`, as the provider last wrote them.
        public var phase: String?
        public var stopReason: String?

        public init(
            url: String? = nil,
            person: String? = nil,
            pin: String? = nil,
            generation: Int = 0,
            phase: String? = nil,
            stopReason: String? = nil
        ) {
            self.url = url
            self.person = person
            self.pin = pin
            self.generation = generation
            self.phase = phase
            self.stopReason = stopReason
        }
    }

    /// What this `start` brings.
    public struct Request: Equatable {
        public var url: String
        public var person: String
        /// `CapacitorStorage.lkup.pinned_spki` now.
        public var pin: String?
        /// A phone token was just minted and handed over.
        public var newToken: Bool

        public init(url: String, person: String, pin: String?, newToken: Bool) {
            self.url = url
            self.person = person
            self.pin = pin
            self.newToken = newToken
        }
    }

    public struct Plan: Equatable {
        /// The cursor belonged to another token, server or person: the next connect asks for no backlog.
        public var clearCursor: Bool
        /// The number the provider compares: a new one makes a running provider reconnect.
        public var generation: Int
    }

    /// A new token, server or person clears the cursor and bumps the generation (§180.3); so does a pin that
    /// moved (the provider reads it at a (re)start only) and a provider that ended for good because the server is
    /// older or the app is (`unsupported`, `update_required`): the app's next `start` — each return to the
    /// front — is its one more attempt, as on Android (§178.1 (i)). Nothing else bumps it, so a `start` that
    /// only refreshes the networks leaves a healthy connection alone.
    public static func plan(stored: Stored, request: Request) -> Plan {
        let reset = request.newToken || stored.url != request.url || stored.person != request.person
        let pinMoved = (stored.pin ?? "") != (request.pin ?? "")
        let retry = stored.phase == "stopped" && (stored.stopReason == "unsupported" || stored.stopReason == "update_required")
        let bump = reset || pinMoved || retry
        return Plan(clearCursor: reset, generation: bump ? stored.generation + 1 : stored.generation)
    }

    // MARK: - The NEAppPushManager

    /// What the app asks of the manager (§180.3): the networks, the extension, the generation, on or off.
    public struct ManagerSettings: Equatable {
        public var ssids: [String]
        public var enabled: Bool
        public var generation: Int
        public var providerBundleIdentifier: String

        public init(ssids: [String], enabled: Bool, generation: Int, providerBundleIdentifier: String) {
            self.ssids = ssids
            self.enabled = enabled
            self.generation = generation
            self.providerBundleIdentifier = providerBundleIdentifier
        }
    }

    /// `isEnabled` = there is a network to match.
    public static func desiredManager(ssids: [String], generation: Int, providerBundleIdentifier: String) -> ManagerSettings {
        let names = normalizedSsids(ssids)
        return ManagerSettings(
            ssids: names,
            enabled: !names.isEmpty,
            generation: generation,
            providerBundleIdentifier: providerBundleIdentifier
        )
    }

    /// Saved only when something differs (every save may make iOS restart the provider). No manager yet and
    /// no network to match: nothing to save.
    public static func needsSave(current: ManagerSettings?, desired: ManagerSettings) -> Bool {
        guard let current else { return desired.enabled }
        return Set(current.ssids) != Set(desired.ssids)
            || current.enabled != desired.enabled
            || current.generation != desired.generation
            || current.providerBundleIdentifier != desired.providerBundleIdentifier
    }
}
