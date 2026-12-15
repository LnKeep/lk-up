import Foundation
import Testing
@testable import LKUpKit

/// The Mac App Store flavor of `ServerManager`: the server is a helper app, its settings travel through
/// `<group>/server.json`, nothing of the disk-image build's LaunchAgent is touched.
@Suite struct StoreManagerTests {
    private func rig(
        agent: FakeAgent = FakeAgent(),
        answers: [CommandResult] = [],
        distribution: Distribution = Distribution(channel: .appStore, appGroup: "TEAM.net.linekeeper.up")
    ) throws -> (manager: ServerManager, runner: FakeRunner, agent: FakeAgent, paths: ServerPaths, config: ServerConfig) {
        let home = try Fixtures.tempDir()
        let group = home.appendingPathComponent("Library/Group Containers/TEAM.net.linekeeper.up", isDirectory: true)
        let paths = ServerPaths(home: home, group: distribution.isAppStore ? group : nil)
        let app = try Fixtures.tempDir()
        let macos = app.appendingPathComponent(BundledServer.helperPath + "/Contents/MacOS", isDirectory: true)
        try FileManager.default.createDirectory(at: macos, withIntermediateDirectories: true)
        let exe = macos.appendingPathComponent(BundledServer.helperExecutableName)
        try Data("#!/bin/sh\n".utf8).write(to: exe)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        let runner = FakeRunner(answers: answers)
        let manager = ServerManager(
            paths: paths,
            launchd: LaunchdClient(runner: runner, uid: 501),
            bundled: BundledServer(helperIn: app),
            arch: .arm64,
            agent: agent,
            distribution: distribution
        )
        return (manager, runner, agent, paths, ServerConfig(dataDir: paths.defaultDataDir, port: 8421))
    }

    @Test func startWritesTheSettingsTheHelperReads() async throws {
        let r = try rig()
        try await r.manager.start(config: r.config)
        let file = try #require(r.paths.serverSettingsFile)
        let settings = try #require(ServerSettingsFile.read(from: file))
        #expect(settings.port == 8421)
        #expect(settings.host == "0.0.0.0")
        #expect(settings.demo == nil)
        #expect(r.agent.calls == ["register"])
        #expect(FileManager.default.fileExists(atPath: r.config.dataDir.path))
        #expect(FileManager.default.fileExists(atPath: r.paths.logsDir.path))
    }

    @Test func theDemoPlantIsAskedForOnlyByTheCallThatWantsIt() async throws {
        let r = try rig()
        let file = try #require(r.paths.serverSettingsFile)
        try await r.manager.start(config: r.config, demo: true)
        #expect(ServerSettingsFile.read(from: file)?.demo == true)
        try await r.manager.start(config: r.config)
        #expect(ServerSettingsFile.read(from: file)?.demo == nil)
    }

    @Test func aLaunchAgentOfTheDiskImageBuildIsNotTouched() async throws {
        let r = try rig()
        try FileManager.default.createDirectory(at: r.paths.launchAgentsDir, withIntermediateDirectories: true)
        try Data("<plist/>".utf8).write(to: r.paths.launchAgentPlist)
        #expect(!r.manager.hasLegacyAgent)
        try await r.manager.start(config: r.config)
        #expect(r.runner.calls.isEmpty)
        #expect(FileManager.default.fileExists(atPath: r.paths.launchAgentPlist.path))
    }

    @Test func aNewBuildLoadsItsOwnPlist() async throws {
        let r = try rig(agent: FakeAgent(status: .enabled), answers: [
            CommandResult(status: 0, stdout: LaunchctlOutputTests.running, stderr: ""),
        ])
        try await r.manager.start(config: r.config, reload: true)
        #expect(r.agent.calls == ["unregister", "register"])
        #expect(!r.runner.calls.contains { $0.contains("kickstart") })
    }

    @Test func whenKickstartIsRefusedTheItemIsRegisteredAgain() async throws {
        let r = try rig(agent: FakeAgent(status: .enabled), answers: [
            CommandResult(status: 0, stdout: LaunchctlOutputTests.running, stderr: ""),  // print: loaded
            CommandResult(status: 1, stdout: "", stderr: "Operation not permitted"),  // kickstart
        ])
        try await r.manager.restart(config: r.config)
        #expect(r.agent.calls == ["unregister", "register"])
    }

    @Test func theDiskImageBuildDoesNotFallBackWhenKickstartFails() async throws {
        let r = try rig(agent: FakeAgent(status: .enabled), answers: [
            CommandResult(status: 0, stdout: LaunchctlOutputTests.running, stderr: ""),
            CommandResult(status: 1, stdout: "", stderr: "failed"),
        ], distribution: .direct)
        await #expect(throws: LaunchdError.self) { try await r.manager.restart(config: r.config) }
        #expect(r.agent.calls.isEmpty)
        #expect(r.paths.serverSettingsFile == nil)
    }

    @Test func noHelperNoStart() async throws {
        let paths = ServerPaths(home: try Fixtures.tempDir(), group: try Fixtures.tempDir())
        let manager = ServerManager(
            paths: paths,
            launchd: LaunchdClient(runner: FakeRunner(), uid: 501),
            bundled: nil,
            arch: .arm64,
            agent: FakeAgent(),
            distribution: Distribution(channel: .appStore, appGroup: "G")
        )
        await #expect(throws: ServerManagerError.noBundledBinary(arch: .arm64)) {
            try await manager.start(config: ServerConfig(dataDir: paths.defaultDataDir))
        }
    }
}
