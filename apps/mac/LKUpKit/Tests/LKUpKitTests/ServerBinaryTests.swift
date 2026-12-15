import Foundation
import Testing
@testable import LKUpKit

@Suite struct ServerBinaryTests {
    @Test func namesFollowTheBuildScript() {
        #expect(ServerBinary.fileName(for: .arm64) == "lkup-server-bun-darwin-arm64")
        #expect(ServerBinary.fileName(for: .x64) == "lkup-server-bun-darwin-x64")
    }

    @Test func picksNativeThenRosettaThenNothing() {
        let both: Set<String> = ["lkup-server-bun-darwin-arm64", "lkup-server-bun-darwin-x64"]
        #expect(ServerBinary.pick(available: both, arch: .arm64) == "lkup-server-bun-darwin-arm64")
        #expect(ServerBinary.pick(available: both, arch: .x64) == "lkup-server-bun-darwin-x64")
        #expect(ServerBinary.pick(available: ["lkup-server-bun-darwin-x64"], arch: .arm64) == "lkup-server-bun-darwin-x64")
        #expect(ServerBinary.pick(available: ["lkup-server-bun-darwin-arm64"], arch: .x64) == nil)
        #expect(ServerBinary.pick(available: [], arch: .arm64) == nil)
    }

    @Test func decidesWhenToReplaceTheInstalledBinary() {
        let a = Data([1, 2, 3])
        let b = Data([4, 5, 6])
        #expect(ServerBinary.decide(installedExists: false, bundledVersion: "0.2.0", installedVersion: nil, bundledHash: a, installedHash: nil) == .install(reason: .missing))
        #expect(ServerBinary.decide(installedExists: true, bundledVersion: "0.3.0", installedVersion: "0.2.0", bundledHash: a, installedHash: a) == .install(reason: .versionChanged))
        #expect(ServerBinary.decide(installedExists: true, bundledVersion: "0.2.0", installedVersion: "0.2.0", bundledHash: a, installedHash: b) == .install(reason: .binaryChanged))
        #expect(ServerBinary.decide(installedExists: true, bundledVersion: "0.2.0", installedVersion: "0.2.0", bundledHash: a, installedHash: a) == .upToDate)
        // No VERSION in the bundle (a developer build): only the bytes decide.
        #expect(ServerBinary.decide(installedExists: true, bundledVersion: nil, installedVersion: "0.2.0", bundledHash: a, installedHash: a) == .upToDate)
    }

    @Test func aServerThatStartedBeforeTheBinaryWasWrittenIsOutdated() {
        let t = Date(timeIntervalSince1970: 1_790_000_000)
        #expect(ServerFreshness.predatesBinary(processStart: t, binaryChanged: t.addingTimeInterval(60)))
        #expect(!ServerFreshness.predatesBinary(processStart: t.addingTimeInterval(60), binaryChanged: t))
        #expect(!ServerFreshness.predatesBinary(processStart: nil, binaryChanged: t))
        #expect(!ServerFreshness.predatesBinary(processStart: t, binaryChanged: nil))
    }

    @Test func thisProcessPredatesAFileWrittenNow() throws {
        let started = try #require(ServerFreshness.processStart(pid: getpid()))
        #expect(started <= Date())
        #expect(started > Date().addingTimeInterval(-24 * 3600))
        let file = try Fixtures.tempDir().appendingPathComponent("lkup-server-bun-darwin-arm64")
        try Data("new build".utf8).write(to: file)
        let written = try #require(ServerFreshness.statusChangeDate(of: file))
        #expect(ServerFreshness.predatesBinary(processStart: started, binaryChanged: written))
        #expect(ServerFreshness.statusChangeDate(of: file.appendingPathExtension("missing")) == nil)
        #expect(ServerFreshness.processStart(pid: 999_999) == nil)
    }

    @Test func scansABundleDirectoryAndInstalls() throws {
        let resources = try Fixtures.tempDir()
        let server = resources.appendingPathComponent("server")
        try FileManager.default.createDirectory(at: server, withIntermediateDirectories: true)
        try Data("#!/bin/sh\necho arm\n".utf8).write(to: server.appendingPathComponent("lkup-server-bun-darwin-arm64"))
        try Data("#!/bin/sh\necho x64\n".utf8).write(to: server.appendingPathComponent("lkup-server-bun-darwin-x64"))
        try "0.9.9\n".write(to: server.appendingPathComponent("VERSION"), atomically: true, encoding: .utf8)
        let bundled = try #require(BundledServer(resourcesDirectory: resources))
        #expect(bundled.version == "0.9.9")
        #expect(bundled.binaries == ["lkup-server-bun-darwin-arm64", "lkup-server-bun-darwin-x64"])
        #expect(bundled.binary(for: .x64)?.lastPathComponent == "lkup-server-bun-darwin-x64")
        #expect(BundledServer(resourcesDirectory: resources.appendingPathComponent("nope")) == nil)

        let home = try Fixtures.tempDir()
        let manager = ServerManager(paths: ServerPaths(home: home), launchd: LaunchdClient(runner: FakeRunner()), bundled: bundled, arch: .arm64)
        #expect(try manager.installBinaryIfNeeded() == .install(reason: .missing))
        #expect(manager.installed.exists())
        #expect(manager.installed.version() == "0.9.9")
        #expect(try manager.installBinaryIfNeeded() == .upToDate)
        try Data("#!/bin/sh\necho arm2\n".utf8).write(to: server.appendingPathComponent("lkup-server-bun-darwin-arm64"))
        #expect(try manager.installBinaryIfNeeded() == .install(reason: .binaryChanged))
        #expect(try String(contentsOf: manager.installed.binary, encoding: .utf8).contains("arm2"))
    }

    @Test func sha256StreamsTheFile() throws {
        let dir = try Fixtures.tempDir()
        let file = dir.appendingPathComponent("blob")
        try Data("abc".utf8).write(to: file)
        #expect(try ServerBinary.sha256(of: file).map { String(format: "%02x", $0) }.joined() == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }
}
