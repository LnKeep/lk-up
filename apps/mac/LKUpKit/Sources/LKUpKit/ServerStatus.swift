import Foundation

/// What a `GET /api/health` on `https://127.0.0.1:<port>` gave.
public enum ProbeResult: Equatable, Sendable {
    /// A LineKeeper Up server answered with its health over a chain our CA signed.
    case health(HealthResponse)
    /// A LineKeeper Up server answered, but its certificate is not ours: another instance owns the port.
    case foreignHealth(HealthResponse)
    /// Something answered over HTTPS (or refused our CA) but it is not a LineKeeper Up health page.
    case otherService
    /// Connection refused or timed out.
    case unreachable
}

public enum PortBusyReason: Equatable, Sendable {
    /// Another LineKeeper Up server (another data dir, another instance id) owns the port.
    case anotherInstance(instanceId: String)
    case otherProgram
}

/// The lamp and the sentence under it.
public enum ServerState: Equatable, Sendable {
    case running(HealthResponse)
    /// The launchd job has a live process that does not answer yet.
    case starting
    /// No launchd job; the port is free.
    case stopped
    /// Neither the binary nor the LaunchAgent is installed (first run).
    case notInstalled
    case portBusy(PortBusyReason)
    /// The launchd job exists but its process keeps exiting; the last error line, when there is one.
    case failing(lastExitCode: Int?, hint: String?)

    public var isRunning: Bool {
        if case .running = self { return true }
        return false
    }

    public var health: HealthResponse? {
        if case .running(let h) = self { return h }
        return nil
    }

    /// Combines launchd's view, the probe, what the data dir says our instance is, and the error log.
    public static func classify(
        job: LaunchdJobInfo?,
        probe: ProbeResult,
        expectedInstanceId: String?,
        installed: Bool,
        errorLogTail: [String]
    ) -> ServerState {
        switch probe {
        case .health(let health):
            if let expected = expectedInstanceId, expected != health.instanceId {
                return .portBusy(.anotherInstance(instanceId: health.instanceId))
            }
            return .running(health)
        case .foreignHealth(let health):
            return .portBusy(.anotherInstance(instanceId: health.instanceId))
        case .otherService:
            return .portBusy(.otherProgram)
        case .unreachable:
            guard let job else { return installed ? .stopped : .notInstalled }
            if job.isRunning { return .starting }
            if LogTail.mentionsPortInUse(errorLogTail) { return .portBusy(.otherProgram) }
            return .failing(lastExitCode: job.lastExitCode, hint: errorLogTail.last)
        }
    }
}
