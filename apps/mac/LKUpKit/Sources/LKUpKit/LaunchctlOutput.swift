import Foundation

/// What `launchctl print gui/<uid>/<label>` says about the job.
public struct LaunchdJobInfo: Equatable, Sendable {
    public var state: String?
    public var pid: Int32?
    /// The last exit code, or nil when the job never exited (or launchctl did not say).
    public var lastExitCode: Int?
    public var runs: Int?

    public init(state: String? = nil, pid: Int32? = nil, lastExitCode: Int? = nil, runs: Int? = nil) {
        self.state = state
        self.pid = pid
        self.lastExitCode = lastExitCode
        self.runs = runs
    }

    public var isRunning: Bool { pid != nil }

    /// Nil when the service is not loaded ("Could not find service").
    public static func parse(_ text: String) -> LaunchdJobInfo? {
        if text.contains("Could not find service") { return nil }
        guard text.contains("=") else { return nil }
        var info = LaunchdJobInfo()
        for rawLine in text.split(whereSeparator: \.isNewline) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            guard let eq = line.firstIndex(of: "=") else { continue }
            let key = line[..<eq].trimmingCharacters(in: .whitespaces)
            let value = line[line.index(after: eq)...].trimmingCharacters(in: .whitespaces)
            switch key {
            case "state": info.state = value
            case "pid": info.pid = Int32(value)
            case "runs": info.runs = Int(value)
            case "last exit code": info.lastExitCode = Int(value)
            default: break
            }
        }
        return info
    }
}
