import Foundation

/// Where the app keeps things for the current user (plan 5.3, NEXT_SESSION_MAC §2).
public struct ServerPaths: Sendable, Equatable {
    public var home: URL
    /// The App Group container (Mac App Store build): the sandbox keeps everything the server and the
    /// app share in there. Nil in the direct build, which uses `~/Library`.
    public var group: URL?

    public init(home: URL, group: URL? = nil) {
        self.home = home
        self.group = group
    }

    public static func standard(distribution: Distribution = .current()) -> ServerPaths {
        ServerPaths(home: FileManager.default.homeDirectoryForCurrentUser, group: distribution.groupContainerURL())
    }

    /// `~/Library/Application Support/lkup` — the default data dir and the app's own directory; the
    /// group container in the Mac App Store build.
    public var appSupportDir: URL {
        group ?? home.appendingPathComponent("Library/Application Support/lkup", isDirectory: true)
    }
    /// Direct build: the app's own directory. Store build: `<group>/lkup`, the only data folder the
    /// sandboxed server can reach (`LKUP_APP_GROUP`, contracts §111).
    public var defaultDataDir: URL {
        group?.appendingPathComponent("lkup", isDirectory: true) ?? appSupportDir
    }
    /// `<group>/server.json`: the port, host and demo flag the helper reads at start (store build).
    public var serverSettingsFile: URL? { group?.appendingPathComponent("server.json") }
    /// Where versions up to 0.6 kept the copy of the server binary their LaunchAgent ran.
    public var binDir: URL { appSupportDir.appendingPathComponent("bin", isDirectory: true) }
    public var logsDir: URL {
        group?.appendingPathComponent("logs", isDirectory: true) ?? home.appendingPathComponent("Library/Logs/lkup", isDirectory: true)
    }
    public var serverStdoutLog: URL { logsDir.appendingPathComponent("server.log") }
    public var serverStderrLog: URL { logsDir.appendingPathComponent("server.err.log") }
    /// The old LaunchAgent (versions up to 0.6); the background item's plist is inside the app bundle.
    public var launchAgentsDir: URL { home.appendingPathComponent("Library/LaunchAgents", isDirectory: true) }
    public var launchAgentPlist: URL {
        launchAgentsDir.appendingPathComponent("\(LaunchAgentSpec.defaultLabel).plist")
    }
    public var loginKeychain: URL { home.appendingPathComponent("Library/Keychains/login.keychain-db") }
    /// The file identity store (`LKUP_MAC_IDENTITY_STORE=file`).
    public var identityFile: URL { appSupportDir.appendingPathComponent("station-node.json") }
}

/// Files the server writes into its data directory that the app reads.
public struct DataDirectory: Sendable, Equatable {
    public var url: URL

    public init(_ url: URL) {
        self.url = url
    }

    public var configJSON: URL { url.appendingPathComponent("config.json") }
    public var caCertificate: URL { url.appendingPathComponent("ca.crt") }
    public var leafCertificate: URL { url.appendingPathComponent("server.crt") }
    public var snapshotsDir: URL { url.appendingPathComponent("backups/snapshots", isDirectory: true) }

    public func exists() -> Bool { FileManager.default.fileExists(atPath: url.path) }

    /// `instance_id` from `config.json`, once the server ran at least once.
    public func instanceId() -> String? {
        guard let data = try? Data(contentsOf: configJSON),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        return obj["instance_id"] as? String
    }

    public func caCertificateDER() -> Data? {
        guard let pem = try? String(contentsOf: caCertificate, encoding: .utf8) else { return nil }
        return PEM.derBlocks(pem).first
    }

    public func ca() -> X509Certificate? {
        caCertificateDER().flatMap(X509Certificate.init(der:))
    }

    public func leaf() -> X509Certificate? {
        guard let pem = try? String(contentsOf: leafCertificate, encoding: .utf8) else { return nil }
        return X509Certificate(pem: pem)
    }

    public func firstInvite() -> String? { FirstInvite.read(dataDir: url) }
}

/// The addresses to show and to put into the plant QR: every SAN of the leaf, LAN IPv4 first.
public enum ServerAddresses {
    public static func urls(san: [SANEntry], port: Int) -> [String] {
        let ips = san.compactMap { entry -> String? in
            if case .ip(let ip) = entry, ip != "127.0.0.1", !ip.hasPrefix("::") { return entry.host }
            return nil
        }
        let names = san.compactMap { entry -> String? in
            if case .dns(let name) = entry { return name }
            return nil
        }
        let loopback = san.contains(.ip("127.0.0.1")) ? ["127.0.0.1"] : []
        return (ips + names + loopback).map { "https://\($0):\(port)" }
    }

    /// The address for the QR: the first LAN IPv4 (phones resolve neither the Mac's `.lan` name nor
    /// `<instance>.local` reliably), else the first address of any kind.
    public static func primary(san: [SANEntry], port: Int) -> String? {
        urls(san: san, port: port).first
    }
}
