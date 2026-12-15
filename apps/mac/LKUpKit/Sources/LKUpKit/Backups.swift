import Foundation
import SQLite3

// Automatic copies of the server's backups into a folder the person chooses (plan 5.3, backup profile
// `full`): a snapshot a day, the journal export and the attachments, mirrored onto another disk, a NAS or
// a synced folder. On a Mac the app does the copying, not the server: in the App Sandbox only the app can
// write to a folder the person picked (a security-scoped bookmark), and it is what the Mac App Store
// version needs. The background item `net.linekeeper.up.mac.backup` runs `LineKeeperUp --copy-backups`
// every hour; "Copy now" runs the same code inside the app.

/// Keys in the app's preferences; the background run reads and writes them too.
public enum BackupPreferenceKey {
    public static let folderBookmark = "backupFolderBookmark"
    public static let folderPath = "backupFolderPath"
    public static let lastAttemptAt = "backupLastAttemptAt"
    public static let lastSuccessAt = "backupLastSuccessAt"
    public static let lastError = "backupLastError"
    public static let lastNote = "backupLastNote"
    public static let lastSnapshot = "backupLastSnapshot"
    public static let lastSummary = "backupLastSummary"
}

/// What the menu and Settings show about the copies.
public struct BackupStatus: Equatable, Sendable {
    public var folderPath: String?
    public var lastAttemptAt: Date?
    public var lastSuccessAt: Date?
    /// The last attempt failed with this (cleared by the next success).
    public var lastError: String?
    /// The last success had a remark (for example no new snapshot, the server was not reachable).
    public var lastNote: String?
    public var lastSnapshot: String?
    public var lastSummary: String?

    public init(folderPath: String? = nil, lastAttemptAt: Date? = nil, lastSuccessAt: Date? = nil, lastError: String? = nil, lastNote: String? = nil, lastSnapshot: String? = nil, lastSummary: String? = nil) {
        self.folderPath = folderPath
        self.lastAttemptAt = lastAttemptAt
        self.lastSuccessAt = lastSuccessAt
        self.lastError = lastError
        self.lastNote = lastNote
        self.lastSnapshot = lastSnapshot
        self.lastSummary = lastSummary
    }

    public var isConfigured: Bool { folderPath != nil }

    /// Copies are set up but none succeeded for `maxAge` (two days by default: a daily copy missed
    /// twice), or the last attempt failed after the last success.
    public func needsAttention(now: Date, maxAge: TimeInterval = 48 * 3600) -> Bool {
        guard isConfigured else { return false }
        guard let success = lastSuccessAt else { return lastAttemptAt != nil }
        if now.timeIntervalSince(success) > maxAge { return true }
        if lastError != nil, let attempt = lastAttemptAt, attempt > success { return true }
        return false
    }
}

/// Reads and writes `BackupStatus` and the folder bookmark in a `UserDefaults`.
public struct BackupStatusStore: @unchecked Sendable {
    public var defaults: UserDefaults

    public init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    public func load() -> BackupStatus {
        BackupStatus(
            folderPath: defaults.string(forKey: BackupPreferenceKey.folderPath),
            lastAttemptAt: date(BackupPreferenceKey.lastAttemptAt),
            lastSuccessAt: date(BackupPreferenceKey.lastSuccessAt),
            lastError: defaults.string(forKey: BackupPreferenceKey.lastError),
            lastNote: defaults.string(forKey: BackupPreferenceKey.lastNote),
            lastSnapshot: defaults.string(forKey: BackupPreferenceKey.lastSnapshot),
            lastSummary: defaults.string(forKey: BackupPreferenceKey.lastSummary)
        )
    }

    /// Remembers the folder as a bookmark (security-scoped where the system allows it, which the App
    /// Sandbox requires) and forgets the results that belonged to the previous folder.
    public func setFolder(_ url: URL) throws {
        defaults.set(try BackupFolder.bookmark(for: url), forKey: BackupPreferenceKey.folderBookmark)
        defaults.set(url.path, forKey: BackupPreferenceKey.folderPath)
        for key in [BackupPreferenceKey.lastAttemptAt, BackupPreferenceKey.lastSuccessAt, BackupPreferenceKey.lastError,
                    BackupPreferenceKey.lastNote, BackupPreferenceKey.lastSnapshot, BackupPreferenceKey.lastSummary] {
            defaults.removeObject(forKey: key)
        }
    }

    public func clearFolder() {
        for key in [BackupPreferenceKey.folderBookmark, BackupPreferenceKey.folderPath, BackupPreferenceKey.lastAttemptAt,
                    BackupPreferenceKey.lastSuccessAt, BackupPreferenceKey.lastError, BackupPreferenceKey.lastNote,
                    BackupPreferenceKey.lastSnapshot, BackupPreferenceKey.lastSummary] {
            defaults.removeObject(forKey: key)
        }
    }

    /// The folder the bookmark points at; refreshes a stale bookmark (the folder was moved or renamed).
    public func folder() -> URL? {
        guard let data = defaults.data(forKey: BackupPreferenceKey.folderBookmark) else { return nil }
        guard let (url, stale) = BackupFolder.resolve(data) else { return nil }
        if stale, let fresh = try? BackupFolder.bookmark(for: url) {
            defaults.set(fresh, forKey: BackupPreferenceKey.folderBookmark)
            defaults.set(url.path, forKey: BackupPreferenceKey.folderPath)
        }
        return url
    }

    public func recordSuccess(_ report: BackupCopyReport, note: String?, at date: Date) {
        defaults.set(date.timeIntervalSince1970, forKey: BackupPreferenceKey.lastAttemptAt)
        defaults.set(date.timeIntervalSince1970, forKey: BackupPreferenceKey.lastSuccessAt)
        defaults.removeObject(forKey: BackupPreferenceKey.lastError)
        defaults.set(note, forKey: BackupPreferenceKey.lastNote)
        defaults.set(report.newestSnapshot, forKey: BackupPreferenceKey.lastSnapshot)
        defaults.set(report.summary, forKey: BackupPreferenceKey.lastSummary)
    }

    public func recordFailure(_ message: String, at date: Date) {
        defaults.set(date.timeIntervalSince1970, forKey: BackupPreferenceKey.lastAttemptAt)
        defaults.set(message, forKey: BackupPreferenceKey.lastError)
    }

    private func date(_ key: String) -> Date? {
        let value = defaults.double(forKey: key)
        return value > 0 ? Date(timeIntervalSince1970: value) : nil
    }
}

public enum BackupFolder {
    public static func bookmark(for url: URL) throws -> Data {
        do {
            return try url.bookmarkData(options: [.withSecurityScope], includingResourceValuesForKeys: nil, relativeTo: nil)
        } catch {
            // Outside the sandbox a plain bookmark is as good.
            return try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
        }
    }

    public static func resolve(_ data: Data) -> (URL, stale: Bool)? {
        var stale = false
        if let url = try? URL(resolvingBookmarkData: data, options: [.withSecurityScope], relativeTo: nil, bookmarkDataIsStale: &stale) {
            return (url, stale)
        }
        if let url = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) {
            return (url, stale)
        }
        return nil
    }
}

public struct BackupCopyReport: Equatable, Sendable {
    public var destination: URL
    public var snapshotsCopied: [String]
    public var snapshotsRemoved: [String]
    public var snapshotsKept: Int
    public var journalFilesCopied: Int
    /// The audit log (`audit.db`, its own file since the server keeps it out of `lkup.db`) was copied
    /// again this round.
    public var auditCopied: Bool
    public var blobsCopied: Int
    public var blobsTotal: Int
    public var bytesCopied: Int64
    public var newestSnapshot: String?

    /// One line for the status: what the folder holds now.
    public var summary: String {
        "\(snapshotsKept) snapshot(s), \(blobsTotal) attachment(s)"
    }
}

public enum BackupCopyError: Error, Equatable, Sendable, CustomStringConvertible {
    case folderUnavailable(String)
    case serverNotSetUp
    case nothingToCopy
    case auditUnreadable(String)

    public var description: String {
        switch self {
        case .folderUnavailable(let path): return "the backup folder is not available (\(path)): is the disk connected?"
        case .serverNotSetUp: return "the server has not created its data folder yet"
        case .nothingToCopy: return "the server has no snapshot yet"
        case .auditUnreadable(let message): return "the audit log could not be copied: \(message)"
        }
    }
}

/// Mirrors `backups/snapshots` (the newest `keep`), `backups/journal`, `blobs` and a consistent copy of
/// `audit.db` (the audit log is not inside the snapshots of `lkup.db`) of the data folder into
/// `<folder>/LineKeeper Up Backups/<instance id>/`. Files are copied under a temporary name and renamed,
/// so a copy cut off by an unplugged disk never looks complete. Nothing outside that subfolder is
/// touched; only snapshots beyond `keep` are ever deleted there. The server's keys are not copied.
public struct BackupCopier: Sendable {
    public static let keep = 14
    public static let folderName = "LineKeeper Up Backups"

    public var dataDir: URL
    public var folder: URL
    public var instanceId: String
    public var keep: Int

    public init(dataDir: URL, folder: URL, instanceId: String, keep: Int = BackupCopier.keep) {
        self.dataDir = dataDir
        self.folder = folder
        self.instanceId = instanceId
        self.keep = keep
    }

    public var destination: URL {
        folder.appendingPathComponent(Self.folderName, isDirectory: true).appendingPathComponent(instanceId, isDirectory: true)
    }

    var snapshotsSource: URL { dataDir.appendingPathComponent("backups/snapshots", isDirectory: true) }
    var journalSource: URL { dataDir.appendingPathComponent("backups/journal", isDirectory: true) }
    var blobsSource: URL { dataDir.appendingPathComponent("blobs", isDirectory: true) }
    var auditSource: URL { dataDir.appendingPathComponent("audit.db") }
    var auditTarget: URL { destination.appendingPathComponent("audit/audit.db") }

    /// Snapshot files of the data folder, oldest first by name (`<iso>.db` sorts by time); the
    /// `pre-restore-*` copies a restore leaves behind are not backups of their own.
    public static func snapshotNames(in dir: URL) -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        return names.filter { $0.hasSuffix(".db") && !$0.hasPrefix("pre-restore-") && !$0.hasPrefix(".") }.sorted()
    }

    /// When the newest snapshot of the data folder was written; nil when there is none.
    public func newestSnapshotDate() -> Date? {
        guard let name = Self.snapshotNames(in: snapshotsSource).last else { return nil }
        let attrs = try? FileManager.default.attributesOfItem(atPath: snapshotsSource.appendingPathComponent(name).path)
        return attrs?[.modificationDate] as? Date
    }

    public func copy() throws -> BackupCopyReport {
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: folder.path, isDirectory: &isDir), isDir.boolValue else {
            throw BackupCopyError.folderUnavailable(folder.path)
        }
        let sourceSnapshots = Self.snapshotNames(in: snapshotsSource)
        guard !sourceSnapshots.isEmpty else { throw BackupCopyError.nothingToCopy }
        do {
            try fm.createDirectory(at: destination, withIntermediateDirectories: true)
        } catch {
            throw BackupCopyError.folderUnavailable(folder.path)
        }
        var bytes: Int64 = 0

        // Snapshots: the newest `keep`, then drop older ones in the destination.
        let snapshotsDest = destination.appendingPathComponent("snapshots", isDirectory: true)
        try fm.createDirectory(at: snapshotsDest, withIntermediateDirectories: true)
        var copied: [String] = []
        for name in sourceSnapshots.suffix(keep) {
            let target = snapshotsDest.appendingPathComponent(name)
            if fm.fileExists(atPath: target.path) { continue }
            bytes += try copyFile(snapshotsSource.appendingPathComponent(name), to: target)
            copied.append(name)
        }
        let present = Self.snapshotNames(in: snapshotsDest)
        let removed = Array(present.dropLast(keep))
        for name in removed {
            try? fm.removeItem(at: snapshotsDest.appendingPathComponent(name))
        }

        // Journal: append-only files, copied again when they grew; old days stay in the destination.
        var journalCopied = 0
        for relative in files(under: journalSource) where relative.hasSuffix(".jsonl") {
            let source = journalSource.appendingPathComponent(relative)
            let target = destination.appendingPathComponent("journal", isDirectory: true).appendingPathComponent(relative)
            if size(of: source) == size(of: target) { continue }
            bytes += try copyFile(source, to: target)
            journalCopied += 1
        }

        // The audit log: the server writes it live (WAL), so a raw file copy could be torn; `VACUUM INTO`
        // reads one consistent state. Only when it changed since the last copy, so a synced folder is not
        // rewritten every hour.
        var auditCopied = false
        if let changed = modificationDate(auditSource, orWAL: true),
            changed > (modificationDate(auditTarget, orWAL: false) ?? .distantPast)
        {
            bytes += try vacuumCopy(auditSource, to: auditTarget)
            auditCopied = true
        }

        // Attachments: content-addressed and immutable, copy what is missing (not `tmp/`, chunks in flight).
        var blobsCopied = 0
        var blobsTotal = 0
        for relative in files(under: blobsSource) where !relative.hasPrefix("tmp/") {
            blobsTotal += 1
            let target = destination.appendingPathComponent("blobs", isDirectory: true).appendingPathComponent(relative)
            if fm.fileExists(atPath: target.path) { continue }
            bytes += try copyFile(blobsSource.appendingPathComponent(relative), to: target)
            blobsCopied += 1
        }

        let kept = Self.snapshotNames(in: snapshotsDest)
        let report = BackupCopyReport(
            destination: destination,
            snapshotsCopied: copied,
            snapshotsRemoved: removed,
            snapshotsKept: kept.count,
            journalFilesCopied: journalCopied,
            auditCopied: auditCopied,
            blobsCopied: blobsCopied,
            blobsTotal: blobsTotal,
            bytesCopied: bytes,
            newestSnapshot: kept.last
        )
        try writeManifest(report, snapshots: kept)
        return report
    }

    private func writeManifest(_ report: BackupCopyReport, snapshots: [String]) throws {
        let manifest: [String: Any] = [
            "instance_id": instanceId,
            "copied_at": ISO8601DateFormatter().string(from: Date()),
            "newest_snapshot": report.newestSnapshot ?? NSNull(),
            "snapshots": snapshots,
            "attachments": report.blobsTotal,
            "audit_log": FileManager.default.fileExists(atPath: auditTarget.path),
            "keys_included": false,
        ]
        let data = try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: destination.appendingPathComponent("manifest.json"), options: [.atomic])
        let readme = """
        LineKeeper Up backup copies of server \(instanceId).

        snapshots/  complete copies of the database, one a day, the newest \(keep)
        journal/    every accepted change since, by day
        blobs/      attachments (photos, documents)
        audit/      the audit log (sign-ins, admin actions), a copy of audit.db

        The server's keys (instance.key, ca.key) are not in this folder.
        To restore, open LineKeeper Up → Settings → Backups.

        """
        try Data(readme.utf8).write(to: destination.appendingPathComponent("README.txt"), options: [.atomic])
    }

    /// The newest modification of a SQLite file, counting its `-wal` when asked; nil when it does not exist.
    private func modificationDate(_ url: URL, orWAL: Bool) -> Date? {
        let fm = FileManager.default
        guard let main = (try? fm.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date else { return nil }
        guard orWAL, let wal = (try? fm.attributesOfItem(atPath: url.path + "-wal"))?[.modificationDate] as? Date else { return main }
        return max(main, wal)
    }

    /// `VACUUM INTO` a temporary file next to the target, then rename: a consistent copy of a live database.
    private func vacuumCopy(_ source: URL, to target: URL) throws -> Int64 {
        let fm = FileManager.default
        try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        let partial = target.deletingLastPathComponent().appendingPathComponent(".\(target.lastPathComponent).partial")
        if fm.fileExists(atPath: partial.path) { try fm.removeItem(at: partial) }
        var db: OpaquePointer?
        guard sqlite3_open_v2(source.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else {
            let message = db.map { String(cString: sqlite3_errmsg($0)) } ?? "cannot open"
            sqlite3_close(db)
            throw BackupCopyError.auditUnreadable(message)
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 10_000)
        let escaped = partial.path.replacingOccurrences(of: "'", with: "''")
        guard sqlite3_exec(db, "VACUUM INTO '\(escaped)'", nil, nil, nil) == SQLITE_OK else {
            let message = String(cString: sqlite3_errmsg(db))
            try? fm.removeItem(at: partial)
            throw BackupCopyError.auditUnreadable(message)
        }
        if fm.fileExists(atPath: target.path) { try fm.removeItem(at: target) }
        try fm.moveItem(at: partial, to: target)
        return size(of: target) ?? 0
    }

    /// Paths of the regular files under `root`, relative to it; empty when it does not exist.
    private func files(under root: URL) -> [String] {
        guard let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles]) else { return [] }
        var result: [String] = []
        let base = root.standardizedFileURL.path
        for case let url as URL in enumerator {
            guard (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
            let path = url.standardizedFileURL.path
            guard path.hasPrefix(base + "/") else { continue }
            result.append(String(path.dropFirst(base.count + 1)))
        }
        return result.sorted()
    }

    private func size(of url: URL) -> Int64? {
        (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int64
    }

    /// Copies to `.<name>.partial` next to the target and renames; returns the bytes copied.
    private func copyFile(_ source: URL, to target: URL) throws -> Int64 {
        let fm = FileManager.default
        try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        let partial = target.deletingLastPathComponent().appendingPathComponent(".\(target.lastPathComponent).partial")
        if fm.fileExists(atPath: partial.path) { try fm.removeItem(at: partial) }
        try fm.copyItem(at: source, to: partial)
        if fm.fileExists(atPath: target.path) { try fm.removeItem(at: target) }
        try fm.moveItem(at: partial, to: target)
        return size(of: target) ?? 0
    }
}

public enum BackupRunOutcome: Equatable, Sendable {
    case notConfigured
    case copied(BackupCopyReport, note: String?)
    case failed(String)
    /// Another copy (the background item or the app) is running right now.
    case busy
}

/// One round: take a snapshot when the newest is older than a day, copy, record the result.
public struct BackupRunner: Sendable {
    public var config: ServerConfig
    public var store: BackupStatusStore
    /// Asks the server for a snapshot (`POST /api/admin/snapshot`); nil when the app is not paired.
    public var takeSnapshot: (@Sendable () async throws -> Void)?
    public var interval: TimeInterval
    public var now: @Sendable () -> Date

    public init(
        config: ServerConfig,
        store: BackupStatusStore,
        takeSnapshot: (@Sendable () async throws -> Void)?,
        interval: TimeInterval = 24 * 3600,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.config = config
        self.store = store
        self.takeSnapshot = takeSnapshot
        self.interval = interval
        self.now = now
    }

    public func run() async -> BackupRunOutcome {
        // One copy at a time: the hourly background item and "Copy now" in the app share the files.
        let lockDir = config.dataDir.appendingPathComponent("backups", isDirectory: true)
        try? FileManager.default.createDirectory(at: lockDir, withIntermediateDirectories: true)
        let lock = open(lockDir.appendingPathComponent(".copy.lock").path, O_CREAT | O_RDWR, 0o644)
        guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            if lock >= 0 { close(lock) }
            return .busy
        }
        defer {
            flock(lock, LOCK_UN)
            close(lock)
        }
        guard let folder = store.folder() else {
            // A folder was chosen but its bookmark no longer resolves: a disk that is not connected, a
            // folder deleted. That is a failure to report, not "no copies set up".
            guard let path = store.load().folderPath else { return .notConfigured }
            let message = BackupCopyError.folderUnavailable(path).description
            store.recordFailure(message, at: now())
            return .failed(message)
        }
        let scoped = folder.startAccessingSecurityScopedResource()
        defer { if scoped { folder.stopAccessingSecurityScopedResource() } }
        let data = DataDirectory(config.dataDir)
        guard let instanceId = data.instanceId() else {
            store.recordFailure(BackupCopyError.serverNotSetUp.description, at: now())
            return .failed(BackupCopyError.serverNotSetUp.description)
        }
        let copier = BackupCopier(dataDir: config.dataDir, folder: folder, instanceId: instanceId)
        var note: String?
        let newest = copier.newestSnapshotDate()
        if newest.map({ now().timeIntervalSince($0) >= interval }) ?? true {
            if let takeSnapshot {
                do {
                    try await takeSnapshot()
                } catch {
                    note = "no new snapshot today (\(error)); copied the existing ones"
                }
            } else {
                note = "no new snapshot: this app is not signed in to the server; copied the existing ones"
            }
        }
        do {
            let report = try copier.copy()
            store.recordSuccess(report, note: note, at: now())
            return .copied(report, note: note)
        } catch {
            let message = (error as? BackupCopyError)?.description ?? error.localizedDescription
            store.recordFailure(message, at: now())
            return .failed(message)
        }
    }
}

/// `LineKeeperUp --copy-backups`: what the backup background item runs every hour.
public enum BackupCommand {
    public static let flag = "--copy-backups"

    public static func run(paths: ServerPaths = .standard()) async -> Int32 {
        let defaults = UserDefaults.standard
        let config = ServerConfig.stored(in: defaults, paths: paths)
        let data = DataDirectory(config.dataDir)
        let token = (try? KeychainIdentityStore(allowsInteraction: false).load())?.token
        var takeSnapshot: (@Sendable () async throws -> Void)?
        if let token, let ca = data.caCertificateDER() {
            let client = ServerClient(baseURL: ServerClient.localURL(port: config.port), anchorsDER: [ca], token: token, timeout: 300)
            takeSnapshot = { _ = try await client.snapshot() }
        }
        let outcome = await BackupRunner(config: config, store: BackupStatusStore(defaults: defaults), takeSnapshot: takeSnapshot).run()
        CFPreferencesAppSynchronize(kCFPreferencesCurrentApplication)
        let line: String
        let code: Int32
        switch outcome {
        case .notConfigured:
            line = "no backup folder set"
            code = 0
        case .copied(let report, let note):
            line = "copied to \(report.destination.path): +\(report.snapshotsCopied.count) snapshot(s), -\(report.snapshotsRemoved.count), \(report.journalFilesCopied) journal file(s), audit log \(report.auditCopied ? "copied" : "unchanged"), \(report.blobsCopied) of \(report.blobsTotal) attachment(s), \(report.bytesCopied) bytes" + (note.map { "; \($0)" } ?? "")
            code = 0
        case .failed(let message):
            line = "failed: \(message)"
            code = 1
        case .busy:
            line = "another copy is running"
            code = 0
        }
        log(line, paths: paths)
        return code
    }

    static func log(_ line: String, paths: ServerPaths) {
        let url = paths.logsDir.appendingPathComponent("backup.log")
        try? FileManager.default.createDirectory(at: paths.logsDir, withIntermediateDirectories: true)
        let stamp = ISO8601DateFormatter().string(from: Date())
        let data = Data("\(stamp) \(line)\n".utf8)
        if let handle = try? FileHandle(forWritingTo: url) {
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: data)
            try? handle.close()
        } else {
            try? data.write(to: url)
        }
    }
}

/// The backup background item: `LineKeeperUp --copy-backups` every hour and at login.
public enum BackupAgent {
    public static var label: String { Distribution.current().backupLabel }
    public static var plistName: String { Distribution.current().backupPlistName }

    public static var agent: AppServiceAgent { AppServiceAgent(plistName: plistName) }
}
