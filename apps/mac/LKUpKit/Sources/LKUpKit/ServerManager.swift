import Foundation

/// What the LaunchAgent runs with.
public struct ServerConfig: Equatable, Sendable, Codable {
    public var dataDir: URL
    public var port: Int
    public var host: String

    public static let defaultPort = 8420

    public init(dataDir: URL, port: Int = ServerConfig.defaultPort, host: String = "0.0.0.0") {
        self.dataDir = dataDir
        self.port = port
        self.host = host
    }
}

public enum ServerManagerError: Error, Sendable, Equatable, CustomStringConvertible {
    case noBundledBinary(arch: CPUArchitecture)
    case notInstalled
    /// The background item is switched off in System Settings → General → Login Items.
    case needsApproval

    public var description: String {
        switch self {
        case .noBundledBinary(let arch): return "the app bundle has no server binary for \(arch.rawValue)"
        case .notInstalled: return "the server binary is not installed"
        case .needsApproval: return "LineKeeper Up is switched off in System Settings → General → Login Items"
        }
    }
}

/// Runs the server as the app's background item (plan 5.3): `SMAppService` registers the plist inside
/// the bundle, launchd starts `LineKeeperUp --serve`, which becomes the bundled server binary
/// (`ServeLauncher`). Also retires the LaunchAgent of versions up to 0.6 — a plist in
/// `~/Library/LaunchAgents` and a copy of the binary in `<app support>/bin` — and can put it back when
/// the move fails.
public struct ServerManager: Sendable {
    public var paths: ServerPaths
    public var launchd: LaunchdClient
    public var bundled: BundledServer?
    public var arch: CPUArchitecture
    /// The background item's launchd label.
    public var label: String
    /// The label of the old LaunchAgent (versions up to 0.6).
    public var legacyLabel: String
    public var agent: any BackgroundAgent
    /// The Mac App Store build keeps the server in a helper app and its settings in the group container.
    public var distribution: Distribution

    public init(
        paths: ServerPaths,
        launchd: LaunchdClient = LaunchdClient(),
        bundled: BundledServer?,
        arch: CPUArchitecture = .current,
        label: String = AppServiceAgent.label,
        legacyLabel: String = LaunchAgentSpec.defaultLabel,
        agent: any BackgroundAgent = AppServiceAgent(),
        distribution: Distribution = .current()
    ) {
        self.paths = paths
        self.launchd = launchd
        self.bundled = bundled
        self.arch = arch
        self.label = label
        self.legacyLabel = legacyLabel
        self.agent = agent
        self.distribution = distribution
    }

    public var agentStatus: BackgroundAgentStatus { agent.status }

    /// The binary the background item runs on this Mac.
    public var bundledBinary: URL? { bundled?.binary(for: arch) }

    /// The background item's job, or the old LaunchAgent's while that one still runs the server.
    public func jobInfo() async -> LaunchdJobInfo? {
        if let job = await launchd.info(label: label) { return job }
        return hasLegacyAgent ? await launchd.info(label: legacyLabel) : nil
    }

    /// Registers the background item, or restarts its process when it is registered already. Retires a
    /// LaunchAgent from an older version first (same label). Idempotent.
    ///
    /// `reload` (the app is a different build than the one that registered the item, for example the
    /// store copy replacing a disk-image copy) takes the item out of launchd and registers it again, so
    /// launchd reads the plist of this bundle. `demo` (store build, first start only) asks the server to
    /// fill an empty plant with the demo plant.
    public func start(config: ServerConfig, reload: Bool = false, demo: Bool = false) async throws {
        guard bundledBinary != nil else { throw ServerManagerError.noBundledBinary(arch: arch) }
        try prepareDirectories(for: config)
        try writeServerSettings(config: config, demo: demo)
        _ = try await retireLegacyAgent()
        switch agent.status {
        case .requiresApproval:
            throw ServerManagerError.needsApproval
        case .enabled:
            if !reload, await launchd.info(label: label) != nil {
                try await restartProcess()
            } else {
                // Registered but not loaded (booted out by hand), or loaded from another build's plist:
                // register again to load this one.
                try await agent.unregister()
                await launchd.waitUntilUnloaded(label: label)
                try agent.register()
            }
        case .notRegistered, .notFound:
            // `.notFound` is also what a never-registered item reports (the first move from 0.6 failed on
            // treating it as a broken build); a plist that is really missing makes `register()` throw.
            try agent.register()
        }
    }

    /// `launchctl kickstart -k`; in the sandbox, where that may be refused, the item is registered again.
    private func restartProcess() async throws {
        do {
            try await launchd.kickstart(label: label)
        } catch where distribution.isAppStore {
            try await agent.unregister()
            await launchd.waitUntilUnloaded(label: label)
            try agent.register()
        }
    }

    /// Store build: the helper reads its port and host from `<group>/server.json` (it cannot get them from
    /// a static plist). The direct build passes them through `LineKeeperUp --serve`.
    public func writeServerSettings(config: ServerConfig, demo: Bool = false) throws {
        guard distribution.isAppStore, let url = paths.serverSettingsFile else { return }
        try ServerSettingsFile(config: config, demo: demo).write(to: url)
    }

    /// Unloads the background item and takes it out of Login Items: the server stays down, also after
    /// the next login, until `start`.
    public func stop() async throws {
        _ = try await retireLegacyAgent()
        try await agent.unregister()
    }

    /// The background item's server started before the bundled binary was written: the app was replaced
    /// while it ran, and it still runs the old bytes (`ServerFreshness`).
    public func runningServerPredatesBundle() async -> Bool {
        guard let binary = bundledBinary, let pid = await launchd.info(label: label)?.pid else { return false }
        return ServerFreshness.predatesBinary(
            processStart: ServerFreshness.processStart(pid: pid),
            binaryChanged: ServerFreshness.statusChangeDate(of: binary)
        )
    }

    /// A new port or data folder, or a new app version: the process starts again and `--serve` reads
    /// the preferences anew.
    public func restart(config: ServerConfig, reload: Bool = false) async throws {
        try await start(config: config, reload: reload)
    }

    public func prepareDirectories(for config: ServerConfig) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: config.dataDir, withIntermediateDirectories: true)
        try fm.createDirectory(at: paths.logsDir, withIntermediateDirectories: true)
    }

    // MARK: - the LaunchAgent of versions up to 0.6

    public var installed: InstalledServer { InstalledServer(binDir: paths.binDir) }

    /// `~/Library/LaunchAgents/net.linekeeper.up.server.plist` is on disk.
    public var hasLegacyAgent: Bool {
        !distribution.isAppStore && FileManager.default.fileExists(atPath: paths.launchAgentPlist.path)
    }

    /// The plist currently on disk, if it is ours.
    public func currentLaunchAgent() -> LaunchAgentSpec? {
        (try? Data(contentsOf: paths.launchAgentPlist)).flatMap(LaunchAgentSpec.parse)
    }

    /// Unloads the old LaunchAgent, waits for its process to exit (it holds the port) and deletes its
    /// plist. Returns what it ran with; nil when there was none.
    @discardableResult
    public func retireLegacyAgent() async throws -> LaunchAgentSpec? {
        guard hasLegacyAgent else { return nil }
        let spec = currentLaunchAgent()
        try await launchd.bootout(label: legacyLabel)
        await launchd.waitUntilUnloaded(label: legacyLabel)
        try FileManager.default.removeItem(at: paths.launchAgentPlist)
        return spec
    }

    /// Moves an older installation to the background item. On failure puts the old LaunchAgent back
    /// (the old binary is still in `bin/`) and rethrows. Returns false when there was nothing to move.
    public func migrateFromLegacyAgent(config: ServerConfig) async throws -> Bool {
        guard hasLegacyAgent else { return false }
        do {
            try await start(config: config)
            return true
        } catch {
            try? await restoreLegacyAgent(config: config)
            throw error
        }
    }

    /// Back to the old LaunchAgent: the background item is unregistered, the binary copied to `bin/`
    /// when it is missing, the plist written and loaded.
    public func restoreLegacyAgent(config: ServerConfig) async throws {
        try? await agent.unregister()
        await launchd.waitUntilUnloaded(label: label)
        if !installed.exists() { _ = try installBinaryIfNeeded() }
        try writeLaunchAgent(for: config)
        try await launchd.bootstrap(plist: paths.launchAgentPlist)
    }

    /// Deletes the copy of the binary the old LaunchAgent ran (`<app support>/bin`), once the background
    /// item serves.
    public func removeLegacyBinary() throws {
        let fm = FileManager.default
        for url in [installed.binary, installed.versionURL] where fm.fileExists(atPath: url.path) {
            try fm.removeItem(at: url)
        }
        if let left = try? fm.contentsOfDirectory(atPath: paths.binDir.path), left.isEmpty {
            try fm.removeItem(at: paths.binDir)
        }
    }

    /// Copies the bundled binary to `bin/` for the old LaunchAgent (only `restoreLegacyAgent` needs it).
    public func installBinaryIfNeeded() throws -> InstallDecision {
        guard let bundled, let source = bundled.binary(for: arch) else {
            if installed.exists() { return .upToDate }
            throw ServerManagerError.noBundledBinary(arch: arch)
        }
        let target = installed
        let exists = target.exists()
        let decision = ServerBinary.decide(
            installedExists: exists,
            bundledVersion: bundled.version,
            installedVersion: target.version(),
            bundledHash: try? ServerBinary.sha256(of: source),
            installedHash: exists ? try? ServerBinary.sha256(of: target.binary) : nil
        )
        guard case .install = decision else { return decision }
        let fm = FileManager.default
        try fm.createDirectory(at: paths.binDir, withIntermediateDirectories: true)
        let temp = paths.binDir.appendingPathComponent(".\(ServerBinary.installedName).new")
        if fm.fileExists(atPath: temp.path) { try fm.removeItem(at: temp) }
        try fm.copyItem(at: source, to: temp)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: temp.path)
        // The copy inherits the app's quarantine flag from a downloaded .dmg; launchd must not trip on it.
        _ = removexattr(temp.path, "com.apple.quarantine", 0)
        if fm.fileExists(atPath: target.binary.path) { try fm.removeItem(at: target.binary) }
        try fm.moveItem(at: temp, to: target.binary)
        try (bundled.version ?? "").write(to: target.versionURL, atomically: true, encoding: .utf8)
        return decision
    }

    public func launchAgentSpec(for config: ServerConfig) -> LaunchAgentSpec {
        LaunchAgentSpec(
            label: legacyLabel,
            program: installed.binary,
            dataDir: config.dataDir,
            host: config.host,
            port: config.port,
            logsDir: paths.logsDir
        )
    }

    /// Writes the old-style `~/Library/LaunchAgents/<label>.plist` (rollback only).
    @discardableResult
    public func writeLaunchAgent(for config: ServerConfig) throws -> URL {
        try prepareDirectories(for: config)
        try FileManager.default.createDirectory(at: paths.launchAgentsDir, withIntermediateDirectories: true)
        try launchAgentSpec(for: config).plistData().write(to: paths.launchAgentPlist, options: [.atomic])
        return paths.launchAgentPlist
    }
}

/// `security add-trusted-cert` into the login keychain: the one place macOS asks for the password
/// (plan 5.3 "Trust in this Mac's browsers"). Firefox keeps its own store.
public struct TrustInstaller: Sendable {
    public var runner: any CommandRunning
    public var paths: ServerPaths

    public init(runner: any CommandRunning = ProcessRunner(), paths: ServerPaths) {
        self.runner = runner
        self.paths = paths
    }

    public static func arguments(caCertificate: URL, loginKeychain: URL) -> [String] {
        ["add-trusted-cert", "-r", "trustRoot", "-k", loginKeychain.path, caCertificate.path]
    }

    public func install(caCertificate: URL) async throws -> CommandResult {
        try await runner.run("/usr/bin/security", Self.arguments(caCertificate: caCertificate, loginKeychain: paths.loginKeychain))
    }

    /// `security verify-cert -c <ca.crt> -L`: exit 0 when the CA is trusted on this Mac (the login or
    /// System keychain), so the menu can say whether Safari will warn before "Open web app".
    public static func verifyArguments(caCertificate: URL) -> [String] {
        ["verify-cert", "-c", caCertificate.path, "-L"]
    }

    public func isTrusted(caCertificate: URL) async -> Bool {
        guard let result = try? await runner.run("/usr/bin/security", Self.verifyArguments(caCertificate: caCertificate)) else {
            return false
        }
        return result.succeeded
    }
}
