import Foundation
import Testing
@testable import LKUpKit

/// Records what the manager asked of the background item.
final class FakeAgent: BackgroundAgent, @unchecked Sendable {
    private let lock = NSLock()
    private var _status: BackgroundAgentStatus
    private(set) var calls: [String] = []
    var registerError: (any Error)?

    init(status: BackgroundAgentStatus = .notRegistered) {
        _status = status
    }

    var status: BackgroundAgentStatus {
        get { lock.withLock { _status } }
        set { lock.withLock { _status = newValue } }
    }

    func register() throws {
        try lock.withLock {
            calls.append("register")
            if let registerError { throw registerError }
            _status = .enabled
        }
    }

    func unregister() async throws {
        lock.withLock {
            calls.append("unregister")
            _status = .notRegistered
        }
    }
}

private struct RegisterRefused: Error {}

@Suite struct BackgroundAgentTests {
    /// A home, an app bundle's resources with an arm64 server, a fake launchctl and a fake agent.
    private func rig(
        agent: FakeAgent = FakeAgent(),
        answers: [CommandResult] = []
    ) throws -> (manager: ServerManager, runner: FakeRunner, agent: FakeAgent, paths: ServerPaths, config: ServerConfig) {
        let home = try Fixtures.tempDir()
        let paths = ServerPaths(home: home)
        let resources = try Fixtures.tempDir()
        let server = resources.appendingPathComponent("server")
        try FileManager.default.createDirectory(at: server, withIntermediateDirectories: true)
        try Data("#!/bin/sh\n".utf8).write(to: server.appendingPathComponent("lkup-server-bun-darwin-arm64"))
        try Data("0.7.0\n".utf8).write(to: server.appendingPathComponent("VERSION"))
        let runner = FakeRunner(answers: answers)
        let manager = ServerManager(
            paths: paths,
            launchd: LaunchdClient(runner: runner, uid: 501),
            bundled: BundledServer(resourcesDirectory: resources),
            arch: .arm64,
            agent: agent
        )
        return (manager, runner, agent, paths, ServerConfig(dataDir: home.appendingPathComponent("data"), port: 8421))
    }

    @Test func startRegistersTheBackgroundItem() async throws {
        let r = try rig()
        try await r.manager.start(config: r.config)
        #expect(r.agent.calls == ["register"])
        #expect(r.agent.status == .enabled)
        #expect(r.runner.calls.isEmpty)
        #expect(FileManager.default.fileExists(atPath: r.config.dataDir.path))
        #expect(FileManager.default.fileExists(atPath: r.paths.logsDir.path))
        // Nothing of the old kind is written.
        #expect(!r.manager.hasLegacyAgent)
        #expect(!r.manager.installed.exists())
    }

    @Test func aNeverRegisteredItemReportsNotFoundAndIsRegistered() async throws {
        let r = try rig(agent: FakeAgent(status: .notFound))
        try await r.manager.start(config: r.config)
        #expect(r.agent.calls == ["register"])
        #expect(r.agent.status == .enabled)
    }

    @Test func startRestartsTheProcessOfARegisteredItem() async throws {
        let r = try rig(agent: FakeAgent(status: .enabled), answers: [
            CommandResult(status: 0, stdout: LaunchctlOutputTests.running, stderr: ""),  // print: loaded
            CommandResult(status: 0, stdout: "", stderr: ""),  // kickstart
        ])
        try await r.manager.restart(config: r.config)
        #expect(r.agent.calls.isEmpty)
        #expect(r.runner.calls == [
            ["/bin/launchctl", "print", "gui/501/net.linekeeper.up.mac.server"],
            ["/bin/launchctl", "kickstart", "-k", "gui/501/net.linekeeper.up.mac.server"],
        ])
    }

    @Test func aRegisteredItemThatIsNotLoadedIsRegisteredAgain() async throws {
        let r = try rig(agent: FakeAgent(status: .enabled), answers: [
            CommandResult(status: 113, stdout: "", stderr: "Could not find service"),
        ])
        try await r.manager.start(config: r.config)
        #expect(r.agent.calls == ["unregister", "register"])
    }

    @Test func aSwitchedOffItemIsReportedNotForced() async throws {
        let r = try rig(agent: FakeAgent(status: .requiresApproval))
        await #expect(throws: ServerManagerError.needsApproval) { try await r.manager.start(config: r.config) }
        #expect(r.agent.calls.isEmpty)
    }

    @Test func stopUnregisters() async throws {
        let r = try rig(agent: FakeAgent(status: .enabled))
        try await r.manager.stop()
        #expect(r.agent.calls == ["unregister"])
        #expect(r.runner.calls.isEmpty)
    }

    @Test func noBinaryNoStart() async throws {
        let paths = ServerPaths(home: try Fixtures.tempDir())
        let agent = FakeAgent()
        let manager = ServerManager(paths: paths, launchd: LaunchdClient(runner: FakeRunner(), uid: 501), bundled: nil, arch: .arm64, agent: agent)
        await #expect(throws: ServerManagerError.noBundledBinary(arch: .arm64)) {
            try await manager.start(config: ServerConfig(dataDir: paths.defaultDataDir))
        }
        #expect(agent.calls.isEmpty)
    }

    @Test func migrationRetiresTheOldLaunchAgent() async throws {
        let r = try rig()
        _ = try r.manager.installBinaryIfNeeded()
        try r.manager.writeLaunchAgent(for: r.config)
        #expect(r.manager.hasLegacyAgent)
        #expect(try await r.manager.migrateFromLegacyAgent(config: r.config))
        // bootout the old job and wait until its process is gone (it holds the port), then register.
        #expect(r.runner.calls == [
            ["/bin/launchctl", "bootout", "gui/501/net.linekeeper.up.server"],
            ["/bin/launchctl", "print", "gui/501/net.linekeeper.up.server"],
        ])
        #expect(!r.manager.hasLegacyAgent)
        #expect(r.agent.calls == ["register"])
        // The old copy stays until the app has seen the new server answer.
        #expect(r.manager.installed.exists())
        try r.manager.removeLegacyBinary()
        #expect(!r.manager.installed.exists())
        #expect(!FileManager.default.fileExists(atPath: r.paths.binDir.path))
        // Nothing left to move.
        #expect(try await r.manager.migrateFromLegacyAgent(config: r.config) == false)
    }

    @Test func aFailedMigrationPutsTheOldLaunchAgentBack() async throws {
        let agent = FakeAgent()
        agent.registerError = RegisterRefused()
        let r = try rig(agent: agent)
        _ = try r.manager.installBinaryIfNeeded()
        try r.manager.writeLaunchAgent(for: r.config)
        await #expect(throws: RegisterRefused.self) { _ = try await r.manager.migrateFromLegacyAgent(config: r.config) }
        #expect(r.manager.hasLegacyAgent)
        #expect(r.manager.currentLaunchAgent()?.port == 8421)
        #expect(r.runner.calls.map { $0[1] }.last == "bootstrap")
        #expect(r.agent.calls == ["register", "unregister"])
    }

    @Test func theBundlePlistRunsTheAppWithServe() throws {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("LaunchAgents/\(AppServiceAgent.plistName)")
        let data = try Data(contentsOf: file)
        let plist = try #require(try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
        #expect(plist["Label"] as? String == AppServiceAgent.label)
        // Not the old LaunchAgent's label: macOS refused to hand that one to the background item.
        #expect(AppServiceAgent.label != LaunchAgentSpec.defaultLabel)
        #expect(plist["BundleProgram"] as? String == "Contents/MacOS/LineKeeperUp")
        #expect((plist["ProgramArguments"] as? [String])?.last == ServeLauncher.flag)
        #expect(plist["RunAtLoad"] as? Bool == true)
        #expect(plist["KeepAlive"] as? Bool == true)
        #expect(plist["ProcessType"] as? String == "Standard")
        // Nothing per user: SMAppService plists are the same for every Mac.
        #expect(plist["EnvironmentVariables"] == nil)
        #expect(plist["StandardErrorPath"] == nil)
    }
}

@Suite struct ServeLauncherTests {
    private func defaults(_ values: [String: Any]) -> UserDefaults {
        let name = "lkup-tests-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        for (k, v) in values { d.set(v, forKey: k) }
        return d
    }

    private func resources(_ names: [String]) throws -> URL {
        let dir = try Fixtures.tempDir()
        let server = dir.appendingPathComponent("server")
        try FileManager.default.createDirectory(at: server, withIntermediateDirectories: true)
        for n in names { try Data("#!/bin/sh\n".utf8).write(to: server.appendingPathComponent(n)) }
        return dir
    }

    @Test func runsTheBundledBinaryWithThePreferences() throws {
        let paths = ServerPaths(home: URL(fileURLWithPath: "/Users/o"))
        let res = try resources(["lkup-server-bun-darwin-arm64", "lkup-server-bun-darwin-x64"])
        let plan = try ServeLauncher.plan(
            resourcesDirectory: res,
            defaults: defaults([PreferenceKey.dataDir: "/Volumes/Plant/lkup", PreferenceKey.port: 8434]),
            paths: paths,
            arch: .arm64,
            baseEnvironment: ["PATH": "/usr/bin:/bin", "__CFBundleIdentifier": "net.linekeeper.up.mac"]
        )
        #expect(plan.executable.lastPathComponent == "lkup-server-bun-darwin-arm64")
        #expect(plan.arguments == [plan.executable.path])
        #expect(plan.environment == [
            "PATH": "/usr/bin:/bin",
            "LKUP_DATA_DIR": "/Volumes/Plant/lkup",
            "LKUP_HOST": "0.0.0.0",
            "LKUP_PORT": "8434",
        ])
        #expect(plan.workingDirectory.path == "/Volumes/Plant/lkup")
        #expect(plan.stdoutLog.path == "/Users/o/Library/Logs/lkup/server.log")
        #expect(plan.stderrLog.path == "/Users/o/Library/Logs/lkup/server.err.log")
    }

    @Test func defaultsWithoutPreferencesAndRosettaFallback() throws {
        let paths = ServerPaths(home: URL(fileURLWithPath: "/Users/o"))
        let plan = try ServeLauncher.plan(
            resourcesDirectory: try resources(["lkup-server-bun-darwin-x64"]),
            defaults: defaults([PreferenceKey.port: 99999]),
            paths: paths,
            arch: .arm64
        )
        #expect(plan.executable.lastPathComponent == "lkup-server-bun-darwin-x64")
        #expect(plan.environment["LKUP_DATA_DIR"] == "/Users/o/Library/Application Support/lkup")
        #expect(plan.environment["LKUP_PORT"] == String(ServerConfig.defaultPort))
    }

    @Test func noBinaryIsAnErrorTheLogShows() throws {
        let paths = ServerPaths(home: URL(fileURLWithPath: "/Users/o"))
        #expect(throws: ServeLauncherError.noBinary(arch: .x64)) {
            _ = try ServeLauncher.plan(resourcesDirectory: try resources(["lkup-server-bun-darwin-arm64"]), defaults: defaults([:]), paths: paths, arch: .x64)
        }
        #expect(throws: ServeLauncherError.noBundledServer) {
            _ = try ServeLauncher.plan(resourcesDirectory: nil, defaults: defaults([:]), paths: paths)
        }
    }
}
