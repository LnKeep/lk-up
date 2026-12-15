import Foundation

/// The user LaunchAgent that keeps the server alive (plan 5.3): `RunAtLoad`, `KeepAlive`, the
/// `LKUP_*` environment and the log files. No sudo: it lives in `~/Library/LaunchAgents`.
public struct LaunchAgentSpec: Equatable, Sendable {
    public static let defaultLabel = "net.linekeeper.up.server"

    public var label: String
    public var program: URL
    public var dataDir: URL
    public var host: String
    public var port: Int
    public var logsDir: URL

    public init(
        label: String = LaunchAgentSpec.defaultLabel,
        program: URL,
        dataDir: URL,
        host: String = "0.0.0.0",
        port: Int,
        logsDir: URL
    ) {
        self.label = label
        self.program = program
        self.dataDir = dataDir
        self.host = host
        self.port = port
        self.logsDir = logsDir
    }

    /// File URLs compare by path: `a/data` and `a/data/` are the same directory.
    public static func == (lhs: LaunchAgentSpec, rhs: LaunchAgentSpec) -> Bool {
        lhs.label == rhs.label && lhs.program.path == rhs.program.path && lhs.dataDir.path == rhs.dataDir.path
            && lhs.host == rhs.host && lhs.port == rhs.port && lhs.logsDir.path == rhs.logsDir.path
    }

    public var stdoutLog: URL { logsDir.appendingPathComponent("server.log") }
    public var stderrLog: URL { logsDir.appendingPathComponent("server.err.log") }

    public var environment: [String: String] {
        [
            "LKUP_DATA_DIR": dataDir.path,
            "LKUP_HOST": host,
            "LKUP_PORT": String(port),
        ]
    }

    /// The plist as XML. Keys are sorted by `PropertyListSerialization`, so the output is stable.
    public func plistData() throws -> Data {
        let dict: [String: Any] = [
            "Label": label,
            "ProgramArguments": [program.path],
            "EnvironmentVariables": environment,
            "WorkingDirectory": dataDir.path,
            "RunAtLoad": true,
            "KeepAlive": true,
            // Not "Background": that runs at priority 4 and starves on a busy Mac.
            "ProcessType": "Standard",
            "StandardOutPath": stdoutLog.path,
            "StandardErrorPath": stderrLog.path,
        ]
        return try PropertyListSerialization.data(fromPropertyList: dict, format: .xml, options: 0)
    }

    /// Reads a plist written by `plistData()`; nil when it is not one of ours.
    public static func parse(_ data: Data) -> LaunchAgentSpec? {
        guard let any = try? PropertyListSerialization.propertyList(from: data, format: nil),
            let dict = any as? [String: Any],
            let label = dict["Label"] as? String,
            let args = dict["ProgramArguments"] as? [String], let program = args.first,
            let env = dict["EnvironmentVariables"] as? [String: String],
            let dataDir = env["LKUP_DATA_DIR"],
            let port = env["LKUP_PORT"].flatMap(Int.init),
            let out = dict["StandardOutPath"] as? String
        else { return nil }
        return LaunchAgentSpec(
            label: label,
            program: URL(fileURLWithPath: program),
            dataDir: URL(fileURLWithPath: dataDir),
            host: env["LKUP_HOST"] ?? "0.0.0.0",
            port: port,
            logsDir: URL(fileURLWithPath: out).deletingLastPathComponent()
        )
    }
}
