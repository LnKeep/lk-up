import Foundation

/// The app's preference keys the background item reads too (the `defaults` domain of the app).
public enum PreferenceKey {
    public static let dataDir = "dataDir"
    public static let port = "port"
}

extension ServerConfig {
    /// The data folder and the port the person chose in the app, or the defaults.
    public static func stored(in defaults: UserDefaults, paths: ServerPaths) -> ServerConfig {
        // The store build has one data folder, inside the group container; a stored folder is ignored.
        let dir = paths.group != nil ? nil : defaults.string(forKey: PreferenceKey.dataDir).flatMap { $0.isEmpty ? nil : $0 }
        let port = defaults.integer(forKey: PreferenceKey.port)
        return ServerConfig(
            dataDir: dir.map { URL(fileURLWithPath: $0, isDirectory: true) } ?? paths.defaultDataDir,
            port: (1...65535).contains(port) ? port : ServerConfig.defaultPort
        )
    }
}

/// What `LineKeeperUp --serve` turns into.
public struct ServePlan: Equatable, Sendable {
    public var executable: URL
    public var arguments: [String]
    public var environment: [String: String]
    public var workingDirectory: URL
    public var stdoutLog: URL
    public var stderrLog: URL
}

public enum ServeLauncherError: Error, Equatable, Sendable, CustomStringConvertible {
    case noBundledServer
    case noBinary(arch: CPUArchitecture)

    public var description: String {
        switch self {
        case .noBundledServer: return "the app bundle has no server directory (Contents/Resources/server)"
        case .noBinary(let arch): return "the app bundle has no server binary for \(arch.rawValue)"
        }
    }
}

/// The background item runs the app's own executable with `--serve` (the plist in
/// `apps/mac/LaunchAgents/`): it reads the data folder and the port from the app's preferences, picks
/// the bundled binary for this Mac, sends its output to the log files and becomes the server with
/// `execv` — launchd keeps the same process id, so `KeepAlive` and `launchctl print` see the server
/// itself. A new port applies with `launchctl kickstart -k`; a new app version by replacing the app.
public enum ServeLauncher {
    public static let flag = "--serve"

    public static func plan(
        resourcesDirectory: URL?,
        defaults: UserDefaults,
        paths: ServerPaths,
        arch: CPUArchitecture = .current,
        baseEnvironment: [String: String] = [:]
    ) throws -> ServePlan {
        guard let resourcesDirectory, let bundled = BundledServer(resourcesDirectory: resourcesDirectory) else {
            throw ServeLauncherError.noBundledServer
        }
        guard let binary = bundled.binary(for: arch) else { throw ServeLauncherError.noBinary(arch: arch) }
        let config = ServerConfig.stored(in: defaults, paths: paths)
        var environment = baseEnvironment
        // Not ours to pass on: the server is not the app bundle.
        environment["__CFBundleIdentifier"] = nil
        environment["LKUP_DATA_DIR"] = config.dataDir.path
        environment["LKUP_HOST"] = config.host
        environment["LKUP_PORT"] = String(config.port)
        return ServePlan(
            executable: binary,
            arguments: [binary.path],
            environment: environment,
            workingDirectory: config.dataDir,
            stdoutLog: paths.serverStdoutLog,
            stderrLog: paths.serverStderrLog
        )
    }

    /// `--serve`: never returns. Output goes to the log files first, so a failure to start is the last
    /// line of `server.err.log`, which the app shows under the lamp.
    public static func run(resourcesDirectory: URL?, paths: ServerPaths = .standard()) -> Never {
        try? FileManager.default.createDirectory(at: paths.logsDir, withIntermediateDirectories: true)
        redirect(STDOUT_FILENO, to: paths.serverStdoutLog)
        redirect(STDERR_FILENO, to: paths.serverStderrLog)
        do {
            let plan = try plan(
                resourcesDirectory: resourcesDirectory,
                defaults: .standard,
                paths: paths,
                baseEnvironment: ProcessInfo.processInfo.environment
            )
            exec(plan)
        } catch {
            fail("\(error)")
        }
    }

    /// Replaces this process with the server.
    public static func exec(_ plan: ServePlan) -> Never {
        try? FileManager.default.createDirectory(at: plan.workingDirectory, withIntermediateDirectories: true)
        guard chdir(plan.workingDirectory.path) == 0 else {
            fail("cannot enter the data folder \(plan.workingDirectory.path): \(String(cString: strerror(errno)))")
        }
        for key in ProcessInfo.processInfo.environment.keys where plan.environment[key] == nil {
            unsetenv(key)
        }
        for (key, value) in plan.environment {
            setenv(key, value, 1)
        }
        var argv: [UnsafeMutablePointer<CChar>?] = plan.arguments.map { strdup($0) }
        argv.append(nil)
        execv(plan.executable.path, argv)
        fail("cannot start \(plan.executable.path): \(String(cString: strerror(errno)))")
    }

    private static func redirect(_ fd: Int32, to url: URL) {
        let file = open(url.path, O_WRONLY | O_CREAT | O_APPEND, 0o644)
        guard file >= 0 else { return }
        dup2(file, fd)
        close(file)
    }

    private static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data("[lkup] launcher: \(message)\n".utf8))
        // EX_CONFIG: launchd restarts the job (KeepAlive) after its throttle interval.
        exit(78)
    }
}
