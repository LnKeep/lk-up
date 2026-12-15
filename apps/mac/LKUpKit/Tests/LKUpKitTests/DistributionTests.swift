import Foundation
import Testing
@testable import LKUpKit

@Suite struct DistributionTests {
    @Test func theDirectBuildIsTheDefault() {
        let d = Distribution.current(bundle: Bundle(for: BundleToken.self), environment: [:])
        #expect(d.channel == .direct)
        #expect(d.appGroup == nil)
        #expect(d.bundleIdentifier == "net.linekeeper.up.mac")
        #expect(d.serverLabel == "net.linekeeper.up.mac.server")
        #expect(d.backupPlistName == "net.linekeeper.up.mac.backup.plist")
    }

    @Test func theEnvironmentSelectsTheStoreBuild() {
        let d = Distribution.current(
            bundle: Bundle(for: BundleToken.self),
            environment: ["LKUP_MAC_DISTRIBUTION": "appStore", "LKUP_MAC_APP_GROUP": "TEAM.net.linekeeper.up"]
        )
        #expect(d.isAppStore)
        #expect(d.appGroup == "TEAM.net.linekeeper.up")
    }

    @Test func theGroupIsIgnoredInTheDirectBuild() {
        let d = Distribution.current(
            bundle: Bundle(for: BundleToken.self),
            environment: ["LKUP_MAC_APP_GROUP": "TEAM.net.linekeeper.up"]
        )
        #expect(d.appGroup == nil)
    }

    @Test func aTestBuildKeepsItsOwnLabels() {
        let d = Distribution(channel: .appStore, appGroup: "G", bundleIdentifier: "net.linekeeper.up.mac.test")
        #expect(d.serverLabel == "net.linekeeper.up.mac.test.server")
        #expect(d.backupLabel == "net.linekeeper.up.mac.test.backup")
    }

    @Test func theSandboxHidesTheRealHomeBehindTheContainer() {
        #expect(Distribution.realHome("/Users/ann/Library/Containers/net.linekeeper.up.mac/Data") == "/Users/ann")
        #expect(Distribution.realHome("/Users/ann/Library/Containers/x/Data/") == "/Users/ann")
        #expect(Distribution.realHome("/Users/ann") == "/Users/ann")
    }

    @Test func clientVersionsArePaddedToSemVer() {
        #expect(ServerClient.semVer("1.0") == "1.0.0")
        #expect(ServerClient.semVer("2") == "2.0.0")
        #expect(ServerClient.semVer("0.17.0") == "0.17.0")
        #expect(ServerClient.semVer("1.0.0.5") == "1.0.0.5")
        #expect(ServerClient.semVer("abc") == nil)
        #expect(ServerClient.semVer("") == nil)
        #expect(ServerClient.semVer(nil) == nil)
    }

    @Test func serverPathsFollowTheGroupContainer() {
        let home = URL(fileURLWithPath: "/Users/ann")
        let group = URL(fileURLWithPath: "/Users/ann/Library/Group Containers/TEAM.net.linekeeper.up")
        let paths = ServerPaths(home: home, group: group)
        #expect(paths.defaultDataDir.path == group.appendingPathComponent("lkup").path)
        #expect(paths.logsDir.path == group.appendingPathComponent("logs").path)
        #expect(paths.serverSettingsFile?.lastPathComponent == "server.json")
        let direct = ServerPaths(home: home)
        #expect(direct.serverSettingsFile == nil)
        #expect(direct.defaultDataDir.path == "/Users/ann/Library/Application Support/lkup")
    }

    @Test func theStoreBuildIgnoresAStoredDataFolder() throws {
        let suite = UserDefaults(suiteName: "lkup.test.\(UUID().uuidString)")!
        suite.set("/Volumes/Other/data", forKey: PreferenceKey.dataDir)
        suite.set(8431, forKey: PreferenceKey.port)
        let group = URL(fileURLWithPath: "/Users/ann/Library/Group Containers/TEAM.net.linekeeper.up")
        let store = ServerConfig.stored(in: suite, paths: ServerPaths(home: URL(fileURLWithPath: "/Users/ann"), group: group))
        #expect(store.dataDir.path == group.appendingPathComponent("lkup").path)
        #expect(store.port == 8431)
        let direct = ServerConfig.stored(in: suite, paths: ServerPaths(home: URL(fileURLWithPath: "/Users/ann")))
        #expect(direct.dataDir.path == "/Volumes/Other/data")
    }

    @Test func serverSettingsRoundTrip() throws {
        let dir = try Fixtures.tempDir()
        let file = dir.appendingPathComponent("server.json")
        try ServerSettingsFile(config: ServerConfig(dataDir: dir, port: 8431), demo: true).write(to: file)
        let back = try #require(ServerSettingsFile.read(from: file))
        #expect(back.port == 8431)
        #expect(back.host == "0.0.0.0")
        #expect(back.demo == true)
        try ServerSettingsFile(config: ServerConfig(dataDir: dir, port: 8432)).write(to: file)
        #expect(ServerSettingsFile.read(from: file)?.demo == nil)
    }

    @Test func theHelperIsTheOnlyServerBinaryOfTheStoreBuild() throws {
        let app = try Fixtures.tempDir()
        let macos = app.appendingPathComponent(BundledServer.helperPath + "/Contents/MacOS", isDirectory: true)
        let resources = app.appendingPathComponent(BundledServer.helperPath + "/Contents/Resources", isDirectory: true)
        try FileManager.default.createDirectory(at: macos, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        let exe = macos.appendingPathComponent(BundledServer.helperExecutableName)
        try Data("#!/bin/sh\n".utf8).write(to: exe)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        try Data("0.18.0\n".utf8).write(to: resources.appendingPathComponent("VERSION"))
        let bundled = try #require(BundledServer(helperIn: app))
        #expect(bundled.version == "0.18.0")
        #expect(bundled.binary(for: .arm64)?.lastPathComponent == "LKUpServer")
        #expect(bundled.binary(for: .x64)?.lastPathComponent == "LKUpServer")
        #expect(BundledServer(helperIn: try Fixtures.tempDir()) == nil)
    }
}

private final class BundleToken {}
