import Foundation
import Testing
@testable import LKUpKit

/// Records the commands and answers from a script.
final class FakeRunner: CommandRunning, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var calls: [[String]] = []
    var answers: [CommandResult] = []

    init(answers: [CommandResult] = []) {
        self.answers = answers
    }

    func run(_ executable: String, _ arguments: [String]) async throws -> CommandResult {
        lock.withLock {
            calls.append([executable] + arguments)
            return answers.isEmpty ? CommandResult(status: 0, stdout: "", stderr: "") : answers.removeFirst()
        }
    }
}

@Suite struct LaunchdTests {
    @Test func usesTheGuiDomainOfTheUser() async throws {
        let runner = FakeRunner()
        let launchd = LaunchdClient(runner: runner, uid: 501)
        try await launchd.bootstrap(plist: URL(fileURLWithPath: "/Users/o/Library/LaunchAgents/net.linekeeper.up.server.plist"))
        try await launchd.bootout(label: "net.linekeeper.up.server")
        try await launchd.kickstart(label: "net.linekeeper.up.server")
        #expect(runner.calls == [
            ["/bin/launchctl", "bootstrap", "gui/501", "/Users/o/Library/LaunchAgents/net.linekeeper.up.server.plist"],
            ["/bin/launchctl", "bootout", "gui/501/net.linekeeper.up.server"],
            ["/bin/launchctl", "kickstart", "-k", "gui/501/net.linekeeper.up.server"],
        ])
    }

    @Test func toleratesAlreadyLoadedAndNotLoaded() async throws {
        let runner = FakeRunner(answers: [
            CommandResult(status: 37, stdout: "", stderr: "Bootstrap failed: 37: Operation already in progress"),
            CommandResult(status: 113, stdout: "", stderr: "Boot-out failed: 113: Could not find specified service"),
            CommandResult(status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error"),
        ])
        let launchd = LaunchdClient(runner: runner, uid: 501)
        try await launchd.bootstrap(plist: URL(fileURLWithPath: "/x.plist"))
        try await launchd.bootout(label: "x")
        await #expect(throws: LaunchdError.self) { try await launchd.bootstrap(plist: URL(fileURLWithPath: "/x.plist")) }
    }

    @Test func retiringTheOldAgentWaitsForItsProcess() async throws {
        let home = try Fixtures.tempDir()
        let paths = ServerPaths(home: home)
        let runner = FakeRunner(answers: [
            CommandResult(status: 0, stdout: "", stderr: ""),  // bootout: accepted, the process is still exiting
            CommandResult(status: 0, stdout: LaunchctlOutputTests.running, stderr: ""),  // print: still there
            CommandResult(status: 0, stdout: LaunchctlOutputTests.running, stderr: ""),
            CommandResult(status: 113, stdout: "", stderr: "Could not find service \"net.linekeeper.up.server\" in domain for user gui: 501"),
        ])
        let manager = ServerManager(paths: paths, launchd: LaunchdClient(runner: runner, uid: 501), bundled: nil, arch: .arm64, agent: FakeAgent())
        try manager.writeLaunchAgent(for: ServerConfig(dataDir: home.appendingPathComponent("data"), port: 8421))
        let old = try await manager.retireLegacyAgent()
        #expect(old?.port == 8421)
        #expect(runner.calls.map { $0[1] } == ["bootout", "print", "print", "print"])
        #expect(!manager.hasLegacyAgent)
    }

    @Test func infoIsNilWhenNotLoaded() async {
        let runner = FakeRunner(answers: [
            CommandResult(status: 113, stdout: "", stderr: "Could not find service \"x\" in domain for user gui: 501"),
            CommandResult(status: 0, stdout: LaunchctlOutputTests.running, stderr: ""),
        ])
        let launchd = LaunchdClient(runner: runner, uid: 501)
        #expect(await launchd.info(label: "x") == nil)
        #expect(await launchd.info(label: "x")?.pid == 4242)
    }

    @Test func theOldLaunchAgentCanBeWrittenBackForARollback() async throws {
        let home = try Fixtures.tempDir()
        let paths = ServerPaths(home: home)
        let resources = try Fixtures.tempDir()
        let server = resources.appendingPathComponent("server")
        try FileManager.default.createDirectory(at: server, withIntermediateDirectories: true)
        try Data("#!/bin/sh\n".utf8).write(to: server.appendingPathComponent("lkup-server-bun-darwin-arm64"))
        let runner = FakeRunner()
        let agent = FakeAgent(status: .enabled)
        let manager = ServerManager(paths: paths, launchd: LaunchdClient(runner: runner, uid: 501), bundled: BundledServer(resourcesDirectory: resources), arch: .arm64, agent: agent)
        let config = ServerConfig(dataDir: home.appendingPathComponent("data"), port: 8421)
        try await manager.restoreLegacyAgent(config: config)
        #expect(agent.calls == ["unregister"])
        let spec = try #require(manager.currentLaunchAgent())
        #expect(spec.port == 8421)
        #expect(spec.dataDir.path == config.dataDir.path)
        #expect(spec.program == paths.binDir.appendingPathComponent("lkup-server"))
        #expect(spec.logsDir == paths.logsDir)
        #expect(manager.installed.exists())
        #expect(FileManager.default.fileExists(atPath: config.dataDir.path))
        #expect(runner.calls.map { $0[1] } == ["print", "bootstrap"])
    }

    @Test func trustInstallerCallsSecurity() {
        #expect(TrustInstaller.arguments(caCertificate: URL(fileURLWithPath: "/d/ca.crt"), loginKeychain: URL(fileURLWithPath: "/Users/o/Library/Keychains/login.keychain-db"))
            == ["add-trusted-cert", "-r", "trustRoot", "-k", "/Users/o/Library/Keychains/login.keychain-db", "/d/ca.crt"])
    }

    @Test func smokeOptionsParseTheCommandLine() {
        #expect(SmokeOptions.parse(["LineKeeperUp"], defaultBinary: nil) == nil)
        let o = SmokeOptions.parse(["LineKeeperUp", "--smoke", "--data-dir", "/tmp/d", "--port", "8444", "--binary", "/b", "--expect-version", "0.2.0"], defaultBinary: nil)
        #expect(o?.dataDir.path == "/tmp/d")
        #expect(o?.port == 8444)
        #expect(o?.binary.path == "/b")
        #expect(o?.expectedVersion == "0.2.0")
        #expect(SmokeOptions.parse(["x", "--smoke"], defaultBinary: nil) == nil)
        #expect(SmokeOptions.parse(["x", "--smoke"], defaultBinary: URL(fileURLWithPath: "/bin"))?.port == 8433)
    }
}
