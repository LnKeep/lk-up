import Foundation
import SQLite3
import Testing
@testable import LKUpKit

@Suite struct BackupsTests {
    /// A data folder with an instance, `n` snapshots (named in time order), a journal day and two blobs.
    private func dataDir(snapshots n: Int, instance: String = "01INSTANCE") throws -> URL {
        let dir = try Fixtures.tempDir()
        let fm = FileManager.default
        try Data(#"{"instance_id":"\#(instance)","created_at":1}"#.utf8).write(to: dir.appendingPathComponent("config.json"))
        let snaps = dir.appendingPathComponent("backups/snapshots")
        try fm.createDirectory(at: snaps, withIntermediateDirectories: true)
        for i in 0..<n {
            try Data("db \(i)".utf8).write(to: snaps.appendingPathComponent(String(format: "2026-09-%02dT03-00-00.000Z.db", i + 1)))
        }
        try Data("old live db".utf8).write(to: snaps.appendingPathComponent("pre-restore-2026-09-01T00-00-00.000Z.db"))
        let journal = dir.appendingPathComponent("backups/journal/01EPOCH")
        try fm.createDirectory(at: journal, withIntermediateDirectories: true)
        try Data("{\"op\":1}\n".utf8).write(to: journal.appendingPathComponent("2026-09-26.jsonl"))
        for (aa, sha) in [("ab", "ab12"), ("cd", "cd34")] {
            let d = dir.appendingPathComponent("blobs/\(aa)")
            try fm.createDirectory(at: d, withIntermediateDirectories: true)
            try Data("blob \(sha)".utf8).write(to: d.appendingPathComponent(sha))
        }
        let tmp = dir.appendingPathComponent("blobs/tmp/ef56")
        try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
        try Data("chunk".utf8).write(to: tmp.appendingPathComponent("0"))
        return dir
    }

    @Test func mirrorsSnapshotsJournalAndBlobsIntoItsOwnSubfolder() throws {
        let data = try dataDir(snapshots: 3)
        let folder = try Fixtures.tempDir()
        try Data("the person's own file".utf8).write(to: folder.appendingPathComponent("notes.txt"))
        let copier = BackupCopier(dataDir: data, folder: folder, instanceId: "01INSTANCE")
        let report = try copier.copy()
        let dest = folder.appendingPathComponent("LineKeeper Up Backups/01INSTANCE")
        #expect(report.destination.path == dest.path)
        #expect(report.snapshotsCopied.count == 3)
        #expect(report.newestSnapshot == "2026-09-03T03-00-00.000Z.db")
        #expect(BackupCopier.snapshotNames(in: dest.appendingPathComponent("snapshots")).count == 3)
        // Not a backup of its own.
        #expect(!FileManager.default.fileExists(atPath: dest.appendingPathComponent("snapshots/pre-restore-2026-09-01T00-00-00.000Z.db").path))
        #expect(FileManager.default.fileExists(atPath: dest.appendingPathComponent("journal/01EPOCH/2026-09-26.jsonl").path))
        #expect(report.blobsTotal == 2 && report.blobsCopied == 2)
        #expect(FileManager.default.fileExists(atPath: dest.appendingPathComponent("blobs/ab/ab12").path))
        #expect(!FileManager.default.fileExists(atPath: dest.appendingPathComponent("blobs/tmp").path))
        #expect(FileManager.default.fileExists(atPath: dest.appendingPathComponent("manifest.json").path))
        #expect(FileManager.default.fileExists(atPath: folder.appendingPathComponent("notes.txt").path))
        // No keys, no live database.
        #expect(!FileManager.default.fileExists(atPath: dest.appendingPathComponent("instance.key").path))
        #expect(!FileManager.default.fileExists(atPath: dest.appendingPathComponent("lkup.db").path))
        #expect(report.summary == "3 snapshot(s), 2 attachment(s)")
    }

    @Test func aSecondRoundCopiesOnlyWhatChanged() throws {
        let data = try dataDir(snapshots: 2)
        let folder = try Fixtures.tempDir()
        let copier = BackupCopier(dataDir: data, folder: folder, instanceId: "01INSTANCE")
        _ = try copier.copy()
        let again = try copier.copy()
        #expect(again.snapshotsCopied.isEmpty && again.journalFilesCopied == 0 && again.blobsCopied == 0)
        // The journal grew, a snapshot and a blob were added.
        let day = data.appendingPathComponent("backups/journal/01EPOCH/2026-09-26.jsonl")
        try Data("{\"op\":1}\n{\"op\":2}\n".utf8).write(to: day)
        try Data("db new".utf8).write(to: data.appendingPathComponent("backups/snapshots/2026-09-27T03-00-00.000Z.db"))
        try Data("blob gh".utf8).write(to: data.appendingPathComponent("blobs/ab/ab99"))
        let third = try copier.copy()
        #expect(third.snapshotsCopied == ["2026-09-27T03-00-00.000Z.db"])
        #expect(third.journalFilesCopied == 1)
        #expect(third.blobsCopied == 1 && third.blobsTotal == 3)
        let copied = try String(contentsOf: copier.destination.appendingPathComponent("journal/01EPOCH/2026-09-26.jsonl"), encoding: .utf8)
        #expect(copied.contains("\"op\":2"))
    }

    private func exec(_ db: OpaquePointer?, _ sql: String) {
        #expect(sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK, "\(sql): \(String(cString: sqlite3_errmsg(db)))")
    }

    private func count(_ url: URL) -> Int {
        var db: OpaquePointer?
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { return -1 }
        defer { sqlite3_close(db) }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT count(*) FROM audit", -1, &stmt, nil) == SQLITE_OK else { return -1 }
        defer { sqlite3_finalize(stmt) }
        return sqlite3_step(stmt) == SQLITE_ROW ? Int(sqlite3_column_int(stmt, 0)) : -1
    }

    @Test func copiesTheLiveAuditLogConsistentlyWhenItChanged() throws {
        let data = try dataDir(snapshots: 1)
        // The server's connection: WAL, rows still in the -wal file while the copy runs.
        var writer: OpaquePointer?
        #expect(sqlite3_open(data.appendingPathComponent("audit.db").path, &writer) == SQLITE_OK)
        defer { sqlite3_close(writer) }
        exec(writer, "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE audit(id INTEGER PRIMARY KEY, what TEXT);")
        exec(writer, "INSERT INTO audit(what) VALUES ('sign_in'), ('snapshot');")
        let folder = try Fixtures.tempDir()
        let copier = BackupCopier(dataDir: data, folder: folder, instanceId: "01INSTANCE")
        let first = try copier.copy()
        #expect(first.auditCopied)
        let copy = copier.destination.appendingPathComponent("audit/audit.db")
        #expect(count(copy) == 2)
        // A standalone file: no -wal or -shm next to the copy.
        #expect(!FileManager.default.fileExists(atPath: copy.path + "-wal"))
        #expect(try copier.copy().auditCopied == false)
        Thread.sleep(forTimeInterval: 1.1)
        exec(writer, "INSERT INTO audit(what) VALUES ('restore');")
        #expect(try copier.copy().auditCopied)
        #expect(count(copy) == 3)
        let manifest = try String(contentsOf: copier.destination.appendingPathComponent("manifest.json"), encoding: .utf8)
        #expect(manifest.contains("\"audit_log\" : true"))
    }

    @Test func keepsTheNewestFourteenSnapshots() throws {
        let data = try dataDir(snapshots: 16)
        let folder = try Fixtures.tempDir()
        let copier = BackupCopier(dataDir: data, folder: folder, instanceId: "01INSTANCE")
        let first = try copier.copy()
        #expect(first.snapshotsCopied.count == 14)
        #expect(first.snapshotsCopied.first == "2026-09-03T03-00-00.000Z.db")
        try Data("db".utf8).write(to: data.appendingPathComponent("backups/snapshots/2026-09-17T03-00-00.000Z.db"))
        let second = try copier.copy()
        #expect(second.snapshotsRemoved == ["2026-09-03T03-00-00.000Z.db"])
        #expect(second.snapshotsKept == 14)
    }

    @Test func aMissingFolderOrNoSnapshotIsAnError() throws {
        let data = try dataDir(snapshots: 0)
        let folder = try Fixtures.tempDir()
        #expect(throws: BackupCopyError.nothingToCopy) { _ = try BackupCopier(dataDir: data, folder: folder, instanceId: "x").copy() }
        let gone = folder.appendingPathComponent("unplugged-disk")
        #expect(throws: BackupCopyError.folderUnavailable(gone.path)) {
            _ = try BackupCopier(dataDir: try dataDir(snapshots: 1), folder: gone, instanceId: "x").copy()
        }
    }

    private func store() -> BackupStatusStore {
        let name = "lkup-backup-tests-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return BackupStatusStore(defaults: d)
    }

    @Test func theRunnerSnapshotsOnceADayAndRecordsTheResult() async throws {
        let data = try dataDir(snapshots: 1)
        let folder = try Fixtures.tempDir()
        let store = store()
        #expect(await BackupRunner(config: ServerConfig(dataDir: data), store: store, takeSnapshot: nil).run() == .notConfigured)
        try store.setFolder(folder)
        #expect(store.load().folderPath == folder.path)
        let calls = Counter()
        // The fixture snapshot was written just now: no new one is needed.
        let runner = BackupRunner(config: ServerConfig(dataDir: data), store: store, takeSnapshot: { calls.increment() })
        guard case .copied(let report, let note) = await runner.run() else { Issue.record("not copied"); return }
        #expect(calls.value == 0 && note == nil && report.snapshotsKept == 1)
        let status = store.load()
        #expect(status.lastSuccessAt != nil && status.lastError == nil && status.lastSummary == "1 snapshot(s), 2 attachment(s)")
        // A day later the runner asks for a snapshot first.
        let later = BackupRunner(config: ServerConfig(dataDir: data), store: store, takeSnapshot: { calls.increment() }, now: { Date().addingTimeInterval(25 * 3600) })
        _ = await later.run()
        #expect(calls.value == 1)
        // The server does not answer: the existing snapshots are still copied, with a remark.
        let offline = BackupRunner(config: ServerConfig(dataDir: data), store: store, takeSnapshot: { throw BackupCopyError.serverNotSetUp }, now: { Date().addingTimeInterval(25 * 3600) })
        guard case .copied(_, let remark) = await offline.run() else { Issue.record("not copied"); return }
        #expect(remark?.contains("no new snapshot") == true)
    }

    @Test func oneCopyAtATime() async throws {
        let data = try dataDir(snapshots: 1)
        let folder = try Fixtures.tempDir()
        let store = store()
        try store.setFolder(folder)
        let lockPath = data.appendingPathComponent("backups/.copy.lock").path
        let held = open(lockPath, O_CREAT | O_RDWR, 0o644)
        #expect(flock(held, LOCK_EX | LOCK_NB) == 0)
        #expect(await BackupRunner(config: ServerConfig(dataDir: data), store: store, takeSnapshot: nil).run() == .busy)
        flock(held, LOCK_UN)
        close(held)
        guard case .copied = await BackupRunner(config: ServerConfig(dataDir: data), store: store, takeSnapshot: nil).run() else {
            Issue.record("not copied after the lock was released"); return
        }
    }

    @Test func aFailureIsRecordedAndNeedsAttention() async throws {
        let data = try dataDir(snapshots: 1)
        let root = try Fixtures.tempDir()
        let folder = root.appendingPathComponent("usb")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let store = store()
        try store.setFolder(folder)
        _ = await BackupRunner(config: ServerConfig(dataDir: data), store: store, takeSnapshot: nil).run()
        #expect(!store.load().needsAttention(now: Date()))
        try FileManager.default.removeItem(at: folder)
        guard case .failed(let message) = await BackupRunner(config: ServerConfig(dataDir: data), store: store, takeSnapshot: nil, now: { Date().addingTimeInterval(60) }).run() else {
            Issue.record("did not fail"); return
        }
        #expect(message.contains("not available"))
        let status = store.load()
        #expect(status.lastError != nil)
        #expect(status.needsAttention(now: Date().addingTimeInterval(120)))
        // Two days without a success also needs attention.
        #expect(BackupStatus(folderPath: "/x", lastAttemptAt: Date(), lastSuccessAt: Date().addingTimeInterval(-49 * 3600)).needsAttention(now: Date()))
        #expect(!BackupStatus().needsAttention(now: Date()))
        store.clearFolder()
        #expect(store.load() == BackupStatus())
    }

    @Test func theBundleCarriesTheBackupItem() throws {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("LaunchAgents/\(BackupAgent.plistName)")
        let plist = try #require(try PropertyListSerialization.propertyList(from: Data(contentsOf: file), format: nil) as? [String: Any])
        #expect(plist["Label"] as? String == BackupAgent.label)
        #expect(plist["BundleProgram"] as? String == "Contents/MacOS/LineKeeperUp")
        #expect((plist["ProgramArguments"] as? [String])?.last == BackupCommand.flag)
        #expect(plist["StartInterval"] as? Int == 3600)
        #expect(plist["KeepAlive"] == nil)
    }
}

final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var n = 0
    var value: Int { lock.withLock { n } }
    func increment() { lock.withLock { n += 1 } }
}
