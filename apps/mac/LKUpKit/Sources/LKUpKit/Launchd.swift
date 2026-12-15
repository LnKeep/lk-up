import Foundation

public struct LaunchdError: Error, Equatable, Sendable, CustomStringConvertible {
    public var operation: String
    public var result: CommandResult

    public var description: String {
        "launchctl \(operation) failed (\(result.status)): \(result.output)"
    }
}

/// `launchctl` in the current user's GUI domain. Nothing here needs sudo.
public struct LaunchdClient: Sendable {
    public var runner: any CommandRunning
    public var uid: uid_t
    public var launchctl = "/bin/launchctl"

    public init(runner: any CommandRunning = ProcessRunner(), uid: uid_t = getuid()) {
        self.runner = runner
        self.uid = uid
    }

    public var domain: String { "gui/\(uid)" }

    public func serviceTarget(_ label: String) -> String { "\(domain)/\(label)" }

    /// Loads the plist; a job that is already loaded is not an error.
    public func bootstrap(plist: URL) async throws {
        let r = try await runner.run(launchctl, ["bootstrap", domain, plist.path])
        // 37 = EALREADY ("service already loaded"), 17 = EEXIST on older releases.
        guard r.succeeded || r.status == 37 || r.status == 17 || r.output.contains("already") else {
            throw LaunchdError(operation: "bootstrap", result: r)
        }
    }

    /// Unloads and stops the job; a job that is not loaded is not an error.
    public func bootout(label: String) async throws {
        let r = try await runner.run(launchctl, ["bootout", serviceTarget(label)])
        // 3 = ESRCH (no such process), 113 = "Could not find specified service".
        guard r.succeeded || r.status == 3 || r.status == 113 || r.output.contains("Could not find") else {
            throw LaunchdError(operation: "bootout", result: r)
        }
    }

    /// After `bootout` the job leaves the domain only once its process has exited. Bootstrapping the
    /// same label before that answers "already loaded" while the job is on its way out, and the domain
    /// ends up without it (seen on a binary update: the server stayed down). Waits until `launchctl
    /// print` no longer reports a process, up to `timeout`.
    public func waitUntilUnloaded(label: String, timeout: Duration = .seconds(15), interval: Duration = .milliseconds(200)) async {
        let deadline = ContinuousClock.now + timeout
        while ContinuousClock.now < deadline {
            guard let job = await info(label: label), job.isRunning else { return }
            try? await Task.sleep(for: interval)
        }
    }

    /// Restarts the process of a loaded job (`-k` kills the running one first).
    public func kickstart(label: String) async throws {
        let r = try await runner.run(launchctl, ["kickstart", "-k", serviceTarget(label)])
        guard r.succeeded else { throw LaunchdError(operation: "kickstart", result: r) }
    }

    /// Nil when the job is not loaded.
    public func info(label: String) async -> LaunchdJobInfo? {
        guard let r = try? await runner.run(launchctl, ["print", serviceTarget(label)]) else { return nil }
        if !r.succeeded && r.stdout.isEmpty { return nil }
        return LaunchdJobInfo.parse(r.stdout + "\n" + r.stderr)
    }
}
