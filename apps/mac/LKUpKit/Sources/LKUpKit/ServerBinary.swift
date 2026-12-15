import CryptoKit
import Foundation

public enum CPUArchitecture: String, Sendable, CaseIterable {
    case arm64
    case x64

    public static var current: CPUArchitecture {
        #if arch(arm64)
            return .arm64
        #else
            return .x64
        #endif
    }
}

/// The server binaries the bundle carries in `Contents/Resources/server/` (scripts/bundle-server.sh).
public enum ServerBinary {
    public static let bundleSubdirectory = "server"
    public static let versionFile = "VERSION"
    /// Name of the installed copy under `bin/`.
    public static let installedName = "lkup-server"

    public static func fileName(for arch: CPUArchitecture) -> String {
        "lkup-server-bun-darwin-\(arch.rawValue)"
    }

    /// Native build first. Apple Silicon can run the x64 build under Rosetta as a fallback; an
    /// Intel Mac cannot run arm64 at all.
    public static func pick(available: Set<String>, arch: CPUArchitecture) -> String? {
        let native = fileName(for: arch)
        if available.contains(native) { return native }
        if arch == .arm64, available.contains(fileName(for: .x64)) { return fileName(for: .x64) }
        return nil
    }

    /// SHA-256 of a file, streamed.
    public static func sha256(of url: URL) throws -> Data {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty {
            hasher.update(data: chunk)
        }
        return Data(hasher.finalize())
    }
}

/// What the app bundle ships: the directory, the VERSION file and the binaries present.
public struct BundledServer: Sendable, Equatable {
    public var directory: URL
    public var version: String?
    public var binaries: Set<String>
    /// The Mac App Store build: the server is the executable of a helper app
    /// (`Contents/Library/Helpers/LKUpServer.app`), which the sandbox needs to run it at all. Set, it is
    /// the one binary, whatever the architecture.
    public var helperExecutable: URL?

    public static let helperPath = "Contents/Library/Helpers/LKUpServer.app"
    public static let helperExecutableName = "LKUpServer"

    public init(directory: URL, version: String?, binaries: Set<String>, helperExecutable: URL? = nil) {
        self.directory = directory
        self.version = version
        self.binaries = binaries
        self.helperExecutable = helperExecutable
    }

    /// The helper app inside an app bundle (store build); nil when the bundle has none.
    public init?(helperIn appBundle: URL, fileManager: FileManager = .default) {
        let helper = appBundle.appendingPathComponent(Self.helperPath, isDirectory: true)
        let executable = helper.appendingPathComponent("Contents/MacOS/\(Self.helperExecutableName)")
        guard fileManager.isExecutableFile(atPath: executable.path) else { return nil }
        let version = (try? String(contentsOf: helper.appendingPathComponent("Contents/Resources/\(ServerBinary.versionFile)"), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self.init(
            directory: executable.deletingLastPathComponent(),
            version: version.flatMap { $0.isEmpty ? nil : $0 },
            binaries: [Self.helperExecutableName],
            helperExecutable: executable
        )
    }

    /// Scans `<resources>/server`; nil when the directory is absent.
    public init?(resourcesDirectory: URL, fileManager: FileManager = .default) {
        let dir = resourcesDirectory.appendingPathComponent(ServerBinary.bundleSubdirectory, isDirectory: true)
        guard let names = try? fileManager.contentsOfDirectory(atPath: dir.path) else { return nil }
        let version = (try? String(contentsOf: dir.appendingPathComponent(ServerBinary.versionFile), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self.init(
            directory: dir,
            version: version.flatMap { $0.isEmpty ? nil : $0 },
            binaries: Set(names.filter { $0.hasPrefix("lkup-server-bun-darwin-") })
        )
    }

    public func binary(for arch: CPUArchitecture) -> URL? {
        if let helperExecutable { return helperExecutable }
        return ServerBinary.pick(available: binaries, arch: arch).map { directory.appendingPathComponent($0) }
    }
}

/// The copy the LaunchAgent runs: `<bin dir>/lkup-server` + `<bin dir>/VERSION`.
public struct InstalledServer: Sendable, Equatable {
    public var binDir: URL

    public init(binDir: URL) {
        self.binDir = binDir
    }

    public var binary: URL { binDir.appendingPathComponent(ServerBinary.installedName) }
    public var versionURL: URL { binDir.appendingPathComponent(ServerBinary.versionFile) }

    public func exists(fileManager: FileManager = .default) -> Bool {
        fileManager.isExecutableFile(atPath: binary.path)
    }

    public func version() -> String? {
        (try? String(contentsOf: versionURL, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public enum InstallDecision: Equatable, Sendable {
    case install(reason: InstallReason)
    case upToDate

    public enum InstallReason: String, Sendable {
        case missing
        case versionChanged
        case binaryChanged
    }
}

extension ServerBinary {
    /// Replace the installed binary when it is missing, when the bundle's VERSION differs, or when the
    /// same version ships different bytes (a rebuilt binary).
    public static func decide(
        installedExists: Bool,
        bundledVersion: String?,
        installedVersion: String?,
        bundledHash: Data?,
        installedHash: Data?
    ) -> InstallDecision {
        guard installedExists else { return .install(reason: .missing) }
        if let b = bundledVersion, b != installedVersion { return .install(reason: .versionChanged) }
        if let bh = bundledHash, let ih = installedHash, bh != ih { return .install(reason: .binaryChanged) }
        return .upToDate
    }
}

/// A server left running from before the app was replaced (2026-09-26: the owner installed a rebuilt
/// 0.6.1 over 0.6.1, the background item kept the old process — the old binary, deleted with the old
/// bundle, still mapped — and the version check saw nothing to do). Replacing the app writes the
/// bundled binary anew, so its inode change time is later than the start of any process that runs
/// the old one.
public enum ServerFreshness {
    /// True when the process started before the binary it should run appeared on disk.
    public static func predatesBinary(processStart: Date?, binaryChanged: Date?) -> Bool {
        guard let processStart, let binaryChanged else { return false }
        return processStart < binaryChanged
    }

    /// When the process started (`sysctl kern.proc.pid`); nil when it is gone.
    public static func processStart(pid: Int32) -> Date? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
        let start = info.kp_proc.p_un.__p_starttime
        guard start.tv_sec > 0 else { return nil }
        return Date(timeIntervalSince1970: TimeInterval(start.tv_sec) + TimeInterval(start.tv_usec) / 1_000_000)
    }

    /// The file's inode change time (`st_ctimespec`): set when the file is created, copied or moved into
    /// place, which `ditto`, the Finder and an updater all do; nil when it is missing.
    public static func statusChangeDate(of url: URL) -> Date? {
        var st = stat()
        guard stat(url.path, &st) == 0 else { return nil }
        return Date(timeIntervalSince1970: TimeInterval(st.st_ctimespec.tv_sec) + TimeInterval(st.st_ctimespec.tv_nsec) / 1_000_000_000)
    }
}
