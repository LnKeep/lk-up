// Contracts §31: the `full` copy — the macOS app's layout, incremental blobs, grown journal days,
// the audit log through VACUUM INTO only when it changed, temporary names then rename, 14
// snapshots kept, one copy at a time, and the folder check of `PUT /api/admin/backup/target`.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/open.ts";
import { createTestServer, type TestServer } from "../sync/testkit.ts";
import { COPY_FOLDER, copyBackups } from "./copier.ts";
import { copyFileAtomic, listFiles, partialPath, produceAtomic } from "./files.ts";
import { copyLockPath } from "./lock.ts";
import { HOUR_MS } from "./schedule.ts";
import { checkTarget } from "./service.ts";

const servers: TestServer[] = [];
const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-copy-"));
  dirs.push(dir);
  return dir;
}
async function server(): Promise<TestServer> {
  const s = await createTestServer({
    clock: new testkit.ManualClock(Date.parse("2027-04-01T09:00:00Z")),
  });
  servers.push(s);
  return s;
}
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
  for (const dir of dirs.splice(0)) {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
function putBlob(s: TestServer, sha: string, content: string): void {
  mkdirSync(join(s.dir, "blobs", sha.slice(0, 2)), { recursive: true });
  writeFileSync(join(s.dir, "blobs", sha.slice(0, 2), sha), content);
}
const partials = (root: string) => listFilesWithHidden(root).filter((f) => f.endsWith(".partial"));
function listFilesWithHidden(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else out.push(join(dir, e.name));
    }
  };
  walk(root);
  return out;
}

describe("full copy (contracts §31)", () => {
  it("mirrors snapshots, journal, blobs and the audit log in the macOS app's layout", async () => {
    const s = await server();
    const target = tempDir();
    await s.runtime.backups.runNow(); // the catch-up nightly snapshot
    s.runtime.journal.exportNow();
    s.runtime.audit({ what: "snapshot", detail: { note: "before the copy" } });
    putBlob(s, SHA_A, "photo A");
    mkdirSync(join(s.dir, "blobs", "tmp", SHA_B), { recursive: true });
    writeFileSync(join(s.dir, "blobs", "tmp", SHA_B, "0"), "chunk in flight");
    mkdirSync(s.runtime.snapshotDir, { recursive: true });
    writeFileSync(join(s.runtime.snapshotDir, "pre-restore-2027-03-01T00-00-00.000Z.db"), "aside");

    expect(s.runtime.backups.setTarget(target)).toEqual({ ok: true });
    const out = await s.runtime.backups.copyNow();
    expect(out.outcome).toBe("copied");
    const dest = join(target, COPY_FOLDER, s.instanceId);
    expect(out.report).toMatchObject({
      destination: dest,
      snapshots_copied: ["auto-2027-04-01T09-00-00.000Z.db"],
      snapshots_removed: [],
      snapshots_kept: 1,
      journal_files_copied: 1,
      audit_copied: true,
      blobs_copied: 1,
      blobs_total: 1,
      newest_snapshot: "auto-2027-04-01T09-00-00.000Z.db",
    });
    expect(listFiles(dest)).toEqual([
      "README.txt",
      "audit/audit.db",
      `blobs/aa/${SHA_A}`,
      `journal/${s.runtime.epoch}/2027-04-01.jsonl`,
      "manifest.json",
      "snapshots/auto-2027-04-01T09-00-00.000Z.db",
      "snapshots/auto-2027-04-01T09-00-00.000Z.json",
    ]);
    expect(JSON.parse(readFileSync(join(dest, "manifest.json"), "utf8"))).toEqual({
      attachments: 1,
      audit_log: true,
      copied_at: "2027-04-01T09:00:00.000Z",
      instance_id: s.instanceId,
      keys_included: false,
      newest_snapshot: "auto-2027-04-01T09-00-00.000Z.db",
      snapshots: ["auto-2027-04-01T09-00-00.000Z.db"],
    });
    expect(readFileSync(join(dest, "README.txt"), "utf8")).toContain(
      `LineKeeper Up backup copies of server ${s.instanceId}.`,
    );
    // The audit copy is a consistent database with the rows written before it.
    const audit = await openDatabase(join(dest, "audit", "audit.db"), { readonly: true });
    expect(
      audit.get<{ n: number }>("SELECT count(*) AS n FROM audit WHERE what = 'snapshot'")?.n,
    ).toBe(1);
    audit.close();
    expect(readFileSync(join(dest, "blobs", "aa", SHA_A), "utf8")).toBe("photo A");
    expect(partials(target)).toEqual([]);
    expect(s.runtime.backups.status()).toMatchObject({
      target,
      last_copy_at: s.clock.now(),
      last_copy_error: null,
    });
  });

  it("copies only what is new: missing blobs, grown journal days, a changed audit log", async () => {
    const s = await server();
    const target = tempDir();
    await s.runtime.backups.runNow();
    s.runtime.journal.exportNow();
    putBlob(s, SHA_A, "photo A");
    s.runtime.backups.setTarget(target);
    expect((await s.runtime.backups.copyNow()).outcome).toBe("copied");
    const dest = join(target, COPY_FOLDER, s.instanceId);
    const auditCopy = join(dest, "audit", "audit.db");

    // Nothing changed: nothing copied.
    s.clock.advance(HOUR_MS);
    const idle = await s.runtime.backups.copyNow();
    expect(idle.report).toMatchObject({
      snapshots_copied: [],
      journal_files_copied: 0,
      audit_copied: false,
      blobs_copied: 0,
      blobs_total: 1,
      bytes_copied: 0,
    });

    // A new blob, a longer journal day, a new audit row.
    putBlob(s, SHA_B, "photo B");
    const journalFile = join(dest, "journal", s.runtime.epoch, "2027-04-01.jsonl");
    const before = statSync(journalFile).size;
    await s.runtime.createPerson({ name: "Tom", role: "technician" });
    s.runtime.journal.exportNow();
    utimesSync(auditCopy, new Date(0), new Date(0));
    s.runtime.audit({ what: "person_created", detail: {} });
    const next = await s.runtime.backups.copyNow();
    expect(next.report).toMatchObject({
      journal_files_copied: 1,
      audit_copied: true,
      blobs_copied: 1,
      blobs_total: 2,
    });
    expect(statSync(journalFile).size).toBeGreaterThan(before);
    expect(readFileSync(journalFile, "utf8")).toBe(
      readFileSync(join(s.runtime.journalDir, s.runtime.epoch, "2027-04-01.jsonl"), "utf8"),
    );
    // A journal day the retention removed at home stays in the copy.
    rmSync(join(s.runtime.journalDir, s.runtime.epoch, "2027-04-01.jsonl"));
    await s.runtime.backups.copyNow();
    expect(existsSync(journalFile)).toBe(true);
  });

  it("keeps the newest 14 snapshots in the folder, writes under temporary names and renames", async () => {
    const s = await server();
    const target = tempDir();
    for (let day = 0; day < 16; day++) {
      s.runtime.snapshot();
      s.clock.advance(24 * HOUR_MS);
    }
    const dest = join(target, COPY_FOLDER, s.instanceId);
    // A copy that was cut off earlier left a partial file: it is never taken for a snapshot.
    mkdirSync(join(dest, "snapshots"), { recursive: true });
    writeFileSync(join(dest, "snapshots", ".2027-04-01T09-00-00.000Z.db.partial"), "torn");
    s.runtime.backups.setTarget(target);
    const first = await s.runtime.backups.copyNow();
    expect(first.report?.snapshots_copied).toHaveLength(14);
    expect(first.report?.snapshots_copied[0]).toBe("2027-04-03T09-00-00.000Z.db");
    expect(readdirSync(join(dest, "snapshots")).filter((n) => !n.startsWith("."))).toHaveLength(14);
    // Two more days: the two oldest go from the folder too.
    for (let day = 0; day < 2; day++) {
      s.runtime.snapshot();
      s.clock.advance(24 * HOUR_MS);
    }
    const second = await s.runtime.backups.copyNow();
    expect(second.report?.snapshots_removed).toEqual([
      "2027-04-03T09-00-00.000Z.db",
      "2027-04-04T09-00-00.000Z.db",
    ]);
    expect(second.report?.snapshots_kept).toBe(14);
    // Every file went in under a temporary name and was renamed: the only partial file in the
    // folder is the torn one from before (its snapshot is not among the newest 14).
    expect(
      partials(dest).map((p) =>
        p
          .slice(dest.length + 1)
          .split(sep)
          .join("/"),
      ),
    ).toEqual(["snapshots/.2027-04-01T09-00-00.000Z.db.partial"]);
  });

  // The pid-file lock (Node, Windows): under Bun on macOS / Linux the lock is `flock`, a pid in the
  // file holds nothing and there is no stale file to take over — lock.test.ts covers that variant.
  const flockRuntime =
    typeof Bun !== "undefined" && (process.platform === "darwin" || process.platform === "linux");
  it.skipIf(flockRuntime)(
    "one copy at a time: a held lock skips the round, a stale one is taken over",
    async () => {
      const s = await server();
      const target = tempDir();
      await s.runtime.backups.runNow();
      s.runtime.backups.setTarget(target);
      const lock = copyLockPath(s.dir);
      mkdirSync(join(s.dir, "backups"), { recursive: true });
      writeFileSync(lock, `${process.pid}\n`);
      expect((await s.runtime.backups.copyNow()).outcome).toBe("busy");
      expect(s.logs.at(-1)).toMatch(/another copy is running/);
      expect(s.runtime.backups.status().last_copy_at).toBeNull();
      writeFileSync(lock, "");
      expect((await s.runtime.backups.copyNow()).outcome).toBe("copied");
      expect(existsSync(lock)).toBe(false);
    },
  );

  it("an unavailable folder or no snapshot is a recorded failure, retried with the next round", async () => {
    const s = await server();
    const target = tempDir();
    s.runtime.backups.setTarget(target);
    const none = await copyBackups({
      dataDir: s.dir,
      target,
      instanceId: s.instanceId,
      now: s.clock.now(),
      vacuumAudit: () => undefined,
    }).catch((err: Error) => err.message);
    expect(none).toBe("the server has no snapshot yet");
    // The first round takes the snapshot and copies right after it.
    const round = await s.runtime.backups.runNow();
    expect(round).toMatchObject({ snapshot: "taken", copy: "copied" });
    // The disk goes away.
    rmSync(target, { recursive: true, force: true });
    s.clock.advance(HOUR_MS);
    expect((await s.runtime.backups.runNow()).copy).toBe("failed");
    expect(s.runtime.backups.status().last_copy_error).toBe(
      `the backup folder is not available (${target}): is the disk connected?`,
    );
    // Within the hour nothing is tried; after it, again (the disk is back).
    mkdirSync(target);
    s.clock.advance(30 * 60_000);
    expect((await s.runtime.backups.runNow()).copy).toBe("not_due");
    s.clock.advance(30 * 60_000);
    expect((await s.runtime.backups.runNow()).copy).toBe("copied");
    expect(s.runtime.backups.status().last_copy_error).toBeNull();
  });
});

describe("the folder check", () => {
  it("wants an absolute, existing, writable directory outside the data directory", () => {
    const data = tempDir();
    const outside = tempDir();
    expect(checkTarget("relative/path", data)).toEqual({ reason: "not_absolute" });
    expect(checkTarget(join(outside, "missing"), data)).toEqual({ reason: "not_found" });
    writeFileSync(join(outside, "file.txt"), "x");
    expect(checkTarget(join(outside, "file.txt"), data)).toEqual({ reason: "not_a_directory" });
    expect(checkTarget(data, data)).toEqual({ reason: "inside_data_dir" });
    mkdirSync(join(data, "backups"));
    expect(checkTarget(join(data, "backups"), data)).toEqual({ reason: "inside_data_dir" });
    expect(checkTarget(outside, data)).toBeNull();
    expect(readdirSync(outside)).toEqual(["file.txt"]);
    if (process.platform === "win32") {
      // A directory's read-only attribute (what `chmod` sets there) denies nothing on Windows; the
      // probe write in `checkTarget` is what notices a deny entry in the ACL (Everyone: write data,
      // add file / subdirectory), which is how a read-only share looks to the service.
      execFileSync("icacls", [outside, "/deny", "*S-1-1-0:(OI)(CI)(WD,AD)"], { stdio: "pipe" });
      try {
        expect(checkTarget(outside, data)).toMatchObject({ reason: "not_writable" });
      } finally {
        execFileSync("icacls", [outside, "/remove:d", "*S-1-1-0"], { stdio: "pipe" });
      }
      expect(checkTarget(outside, data)).toBeNull();
    } else if (process.getuid?.() !== 0) {
      chmodSync(outside, 0o555);
      expect(checkTarget(outside, data)).toMatchObject({ reason: "not_writable" });
    }
  });
});

describe("temporary name, then rename", () => {
  it("the target appears only complete; a failed write leaves neither it nor the partial", async () => {
    const dir = tempDir();
    const target = join(dir, "sub", "audit.db");
    await produceAtomic(target, (partial) => {
      expect(partial).toBe(partialPath(target));
      expect(partial.endsWith(`${sep}sub${sep}.audit.db.partial`)).toBe(true);
      writeFileSync(partial, "half");
      expect(existsSync(target)).toBe(false);
      writeFileSync(partial, "whole");
    });
    expect(readFileSync(target, "utf8")).toBe("whole");
    const failed = produceAtomic(target, (partial) => {
      writeFileSync(partial, "torn");
      throw new Error("disk unplugged");
    });
    await expect(failed).rejects.toThrow("disk unplugged");
    expect(readFileSync(target, "utf8")).toBe("whole");
    expect(existsSync(partialPath(target))).toBe(false);
    // A copy over an existing file replaces it.
    writeFileSync(join(dir, "new.txt"), "new");
    expect(await copyFileAtomic(join(dir, "new.txt"), target)).toBe(3);
    expect(readFileSync(target, "utf8")).toBe("new");
    await expect(copyFileAtomic(join(dir, "missing.txt"), target)).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(partialPath(target))).toBe(false);
  });
});
