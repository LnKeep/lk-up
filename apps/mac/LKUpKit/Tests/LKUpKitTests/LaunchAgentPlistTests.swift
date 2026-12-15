import Foundation
import Testing
@testable import LKUpKit

@Suite struct LaunchAgentPlistTests {
    let spec = LaunchAgentSpec(
        program: URL(fileURLWithPath: "/Users/o/Library/Application Support/lkup/bin/lkup-server"),
        dataDir: URL(fileURLWithPath: "/Users/o/Library/Application Support/lkup"),
        port: 8420,
        logsDir: URL(fileURLWithPath: "/Users/o/Library/Logs/lkup")
    )

    @Test func writesTheKeysLaunchdNeeds() throws {
        let data = try spec.plistData()
        let dict = try #require(try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
        #expect(dict["Label"] as? String == "net.linekeeper.up.server")
        #expect(dict["ProgramArguments"] as? [String] == ["/Users/o/Library/Application Support/lkup/bin/lkup-server"])
        #expect(dict["RunAtLoad"] as? Bool == true)
        #expect(dict["KeepAlive"] as? Bool == true)
        #expect(dict["WorkingDirectory"] as? String == "/Users/o/Library/Application Support/lkup")
        #expect(dict["StandardOutPath"] as? String == "/Users/o/Library/Logs/lkup/server.log")
        #expect(dict["StandardErrorPath"] as? String == "/Users/o/Library/Logs/lkup/server.err.log")
        let env = try #require(dict["EnvironmentVariables"] as? [String: String])
        #expect(env == ["LKUP_DATA_DIR": "/Users/o/Library/Application Support/lkup", "LKUP_HOST": "0.0.0.0", "LKUP_PORT": "8420"])
        #expect(String(decoding: data, as: UTF8.self).hasPrefix("<?xml"))
    }

    @Test func parsesWhatItWrote() throws {
        var other = spec
        other.port = 8443
        other.host = "127.0.0.1"
        #expect(LaunchAgentSpec.parse(try other.plistData()) == other)
        #expect(LaunchAgentSpec.parse(Data("<plist/>".utf8)) == nil)
    }
}
