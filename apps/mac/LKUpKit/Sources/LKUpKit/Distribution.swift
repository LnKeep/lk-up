import Foundation

/// How this copy of the app reached the Mac: the notarized disk image (`direct`) or the Mac App Store
/// (`appStore`). Same source, two builds: the store build runs in the App Sandbox, so its server is a
/// helper app inside the bundle that keeps its data in an App Group container, the certificate is
/// trusted through a configuration profile instead of `security add-trusted-cert`, and updates come from
/// the store. `scripts/mas.sh` writes `LKUpDistribution` and `LKUpAppGroup` into the store build's
/// `Info.plist`; nothing in the direct build sets them.
public struct Distribution: Sendable, Equatable {
    public enum Channel: String, Sendable {
        case direct
        case appStore
    }

    public static let infoKey = "LKUpDistribution"
    public static let groupKey = "LKUpAppGroup"
    /// Test builds run with their own bundle identifier, so their background items never share a launchd
    /// label with an installed app. Anything that does not look like ours falls back to this.
    public static let defaultBundleIdentifier = "net.linekeeper.up.mac"

    public var channel: Channel
    /// The App Group whose container holds the server's data (App Store build only).
    public var appGroup: String?
    public var bundleIdentifier: String

    public init(channel: Channel = .direct, appGroup: String? = nil, bundleIdentifier: String = Distribution.defaultBundleIdentifier) {
        self.channel = channel
        self.appGroup = appGroup
        self.bundleIdentifier = bundleIdentifier
    }

    public static let direct = Distribution()

    public var isAppStore: Bool { channel == .appStore }

    /// The server's background item (`SMAppService.agent`), also the launchd label.
    public var serverLabel: String { "\(bundleIdentifier).server" }
    public var serverPlistName: String { "\(serverLabel).plist" }
    /// The hourly backup copier.
    public var backupLabel: String { "\(bundleIdentifier).backup" }
    public var backupPlistName: String { "\(backupLabel).plist" }

    /// The running app's distribution. `LKUP_MAC_DISTRIBUTION` / `LKUP_MAC_APP_GROUP` override the plist
    /// (tests and the autopilot).
    public static func current(
        bundle: Bundle = .main,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> Distribution {
        let rawChannel = environment["LKUP_MAC_DISTRIBUTION"] ?? (bundle.object(forInfoDictionaryKey: infoKey) as? String)
        let channel = rawChannel.flatMap(Channel.init(rawValue:)) ?? .direct
        let rawGroup = environment["LKUP_MAC_APP_GROUP"] ?? (bundle.object(forInfoDictionaryKey: groupKey) as? String)
        let group = rawGroup.flatMap { $0.isEmpty ? nil : $0 }
        let id = bundle.bundleIdentifier.flatMap { $0.hasPrefix(defaultBundleIdentifier) ? $0 : nil } ?? defaultBundleIdentifier
        return Distribution(channel: channel, appGroup: channel == .appStore ? group : nil, bundleIdentifier: id)
    }

    /// `~/Library/Group Containers/<group>`: the App Group container the sandboxed app and its helper
    /// share. Nil for the direct build. Built from the password database's home when the system does
    /// not hand the container out (a store build run without its entitlement, by hand).
    public func groupContainerURL(fileManager: FileManager = .default) -> URL? {
        guard isAppStore, let appGroup else { return nil }
        if let url = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) { return url }
        guard let entry = getpwuid(getuid()), let dir = entry.pointee.pw_dir else { return nil }
        return URL(fileURLWithPath: Self.realHome(String(cString: dir)), isDirectory: true)
            .appendingPathComponent("Library/Group Containers/\(appGroup)", isDirectory: true)
    }

    /// Inside the sandbox the password database says the home is the app's own container
    /// (`~/Library/Containers/<id>/Data`); the real home is what comes before it.
    public static func realHome(_ home: String) -> String {
        guard let range = home.range(of: "/Library/Containers/"), home.hasSuffix("/Data") || home.hasSuffix("/Data/") else { return home }
        return String(home[home.startIndex..<range.lowerBound])
    }
}
