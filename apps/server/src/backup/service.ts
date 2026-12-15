// Server backups (plan 5.3, contracts §31): the nightly snapshot and the `full` copy, driven by one
// timer (every few minutes; the first tick shortly after start, which is also the catch-up of a
// night the server was down for). One tick:
//
// 1. **Nightly snapshot.** At 02:00 in the oldest live site's timezone (`schedule.ts`), once per
//    night: `VACUUM INTO backups/snapshots/auto-<iso>.db` plus its manifest `auto-<iso>.json`, then
//    only the newest 14 `auto-*` are kept (manual and `pre-restore-*` snapshots are never pruned
//    here). Skipped when any snapshot is newer than 20 hours (the macOS app's daily one counts). A
//    failure is logged, shown in Settings → Server and retried an hour later.
// 2. **Copy** (the `full` profile, `copier.ts`) when the admin set a folder: right after the
//    nightly snapshot and every hour, one copy at a time (`backups/.copy.lock`, shared with the
//    macOS app and `lkup backup`).
//
// Nothing runs while a restore swaps the database. The folder, the night handled last and the
// results live in `backups/state.json` (outside `lkup.db`, so a restore keeps them).

import { accessSync, constants, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { SqliteDriver } from "@lkup/schema";
import type { ClockSource } from "@lkup/sync";
import { type CopyReport, copyBackups } from "./copier.ts";
import { writeFileAtomic } from "./files.ts";
import { readKeysSavedAt } from "./keys.ts";
import { copyLockPath, type TryLock, tryCopyLock } from "./lock.ts";
import { currentSlot, FRESH_MS, HOUR_MS, nextSnapshotAt } from "./schedule.ts";
import {
  AUTO_PREFIX,
  isoStamp,
  KEEP_AUTO,
  manifestPath,
  newestSnapshot,
  pruneAutoSnapshots,
  writeSnapshotManifest,
} from "./snapshots.ts";

export const BACKUP_TICK_MS = 5 * 60 * 1000;
export const BACKUP_FIRST_RUN_MS = 45_000;
/** A copy runs at most this often (plus right after the nightly snapshot). */
export const COPY_INTERVAL_MS = HOUR_MS;
/** A failed nightly snapshot is tried again after this. */
export const SNAPSHOT_RETRY_MS = HOUR_MS;
export const STATE_FILE = "state.json";

/** `backups/state.json`. */
export interface BackupState {
  v: 1;
  /** The folder of the `full` copies, or null. */
  target: string | null;
  /** The site date of the last night handled (taken or skipped as fresh). */
  slot: string | null;
  last_snapshot_error: string | null;
  /** A failed snapshot waits until then. */
  retry_at: number | null;
  last_copy_at: number | null;
  last_copy_attempt_at: number | null;
  last_copy_error: string | null;
}

/** `<dataDir>/backups/state.json`. */
export function backupStatePath(dataDir: string): string {
  return join(dataDir, "backups", STATE_FILE);
}

/** The state on disk; a missing or unreadable file is the empty state. */
export function readBackupState(dataDir: string): BackupState {
  try {
    const parsed = JSON.parse(
      readFileSync(backupStatePath(dataDir), "utf8"),
    ) as Partial<BackupState>;
    return { ...EMPTY_STATE, ...parsed, v: 1 };
  } catch {
    return { ...EMPTY_STATE };
  }
}

export function writeBackupState(dataDir: string, state: BackupState): void {
  writeFileAtomic(backupStatePath(dataDir), `${JSON.stringify(state, null, 2)}\n`);
}

const EMPTY_STATE: BackupState = {
  v: 1,
  target: null,
  slot: null,
  last_snapshot_error: null,
  retry_at: null,
  last_copy_at: null,
  last_copy_attempt_at: null,
  last_copy_error: null,
};

/** `backups` of `GET /api/admin/server` (contracts §31). */
export interface BackupsStatus {
  last_snapshot_at: number | null;
  next_snapshot_at: number;
  /** Why the last nightly snapshot failed (retried an hour later); null after a success. */
  last_snapshot_error: string | null;
  target: string | null;
  last_copy_at: number | null;
  last_copy_error: string | null;
  keys_saved_at: number | null;
}

export type SnapshotOutcome = "taken" | "fresh" | "not_due" | "failed";
export type CopyOutcome = "copied" | "no_target" | "not_due" | "busy" | "failed";

export interface BackupRunReport {
  snapshot: SnapshotOutcome;
  /** The nightly snapshot's file name when one was taken. */
  snapshot_name?: string;
  pruned?: string[];
  copy: CopyOutcome;
  copy_report?: CopyReport;
}

export interface BackupsOptions {
  dataDir: string;
  instanceId: string;
  clock: ClockSource;
  /** The zone of the nightly slot: the oldest live site's, else the server's own. */
  zone: () => string;
  /** `VACUUM INTO` of lkup.db under the given name in `backups/snapshots`. */
  snapshot: (name: string) => { file: string; seq_high: number; epoch: string };
  /** `VACUUM INTO <path>` of the audit log through the live connection. */
  vacuumAudit: (path: string) => void;
  /** For `keys_saved_at` (a `server_secret` row). */
  db: () => SqliteDriver;
  serverVersion: string;
  schemaVersion: number;
  /** True while a restore swaps the database: a tick does nothing. */
  paused?: () => boolean;
  log?: (message: string) => void;
  /** Tick period; 0 = no timer (tests call `runNow()`). */
  intervalMs?: number;
  firstRunDelayMs?: number;
  /** The copy lock (tests inject one); default `tryCopyLock`. */
  tryLock?: TryLock;
}

export type TargetProblem =
  | "not_absolute"
  | "not_found"
  | "not_a_directory"
  | "inside_data_dir"
  | "not_writable";

export class Backups {
  private readonly opts: BackupsOptions;
  private readonly log: (message: string) => void;
  private state: BackupState;
  private running: Promise<BackupRunReport> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: BackupsOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    this.state = readBackupState(opts.dataDir);
  }

  get snapshotDir(): string {
    return join(this.opts.dataDir, "backups", "snapshots");
  }

  private saveState(patch: Partial<BackupState>): void {
    this.state = { ...this.state, ...patch };
    try {
      writeBackupState(this.opts.dataDir, this.state);
    } catch (err) {
      this.log(`backups: could not write ${backupStatePath(this.opts.dataDir)}: ${String(err)}`);
    }
  }

  get target(): string | null {
    return this.state.target;
  }

  start(): void {
    const interval = this.opts.intervalMs ?? BACKUP_TICK_MS;
    if (this.first || this.timer || interval <= 0) return;
    this.first = setTimeout(() => {
      this.first = null;
      this.tick();
      this.timer = setInterval(() => this.tick(), interval);
      this.timer.unref?.();
    }, this.opts.firstRunDelayMs ?? BACKUP_FIRST_RUN_MS);
    this.first.unref?.();
  }

  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = null;
    this.timer = null;
  }

  private tick(): void {
    void this.runNow().catch((err) => this.log(`backups: ${String(err)}`));
  }

  /** Resolves once a run in progress (a tick, a copy after a new folder) has finished. */
  async settled(): Promise<void> {
    while (this.running) await this.running.catch(() => undefined);
  }

  /**
   * One tick: the nightly snapshot when it is due, then a copy when a folder is set and one is due
   * (`forceCopy`: now, as after the folder was set). One run at a time: a second call gets the
   * run in progress.
   */
  runNow(opts: { forceCopy?: boolean } = {}): Promise<BackupRunReport> {
    if (this.running) return this.running;
    const run = this.runOnce(opts.forceCopy === true).finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async runOnce(forceCopy: boolean): Promise<BackupRunReport> {
    if (this.opts.paused?.()) return { snapshot: "not_due", copy: "not_due" };
    const report: BackupRunReport = { snapshot: "not_due", copy: "not_due" };
    const snap = await this.nightly();
    report.snapshot = snap.outcome;
    if (snap.name) report.snapshot_name = snap.name;
    if (snap.pruned) report.pruned = snap.pruned;
    if (this.opts.paused?.()) return report;
    const now = this.opts.clock.now();
    if (this.state.target === null) {
      report.copy = "no_target";
    } else if (
      forceCopy ||
      snap.outcome === "taken" ||
      this.state.last_copy_attempt_at === null ||
      now - this.state.last_copy_attempt_at >= COPY_INTERVAL_MS
    ) {
      const copy = await this.copyNow();
      report.copy = copy.outcome;
      if (copy.report) report.copy_report = copy.report;
    }
    return report;
  }

  /** Whether the current night's slot is still open (not taken, not skipped, no retry pending). */
  private due(now: number): boolean {
    if (this.state.retry_at !== null) return now >= this.state.retry_at;
    return this.state.slot !== currentSlot(now, this.opts.zone()).date;
  }

  private async nightly(): Promise<{ outcome: SnapshotOutcome; name?: string; pruned?: string[] }> {
    const now = this.opts.clock.now();
    if (!this.due(now)) return { outcome: "not_due" };
    const slot = currentSlot(now, this.opts.zone());
    const newest = newestSnapshot(this.snapshotDir);
    if (newest !== null && now - newest.at < FRESH_MS) {
      this.saveState({ slot: slot.date, retry_at: null, last_snapshot_error: null });
      return { outcome: "fresh" };
    }
    const name = `${AUTO_PREFIX}${isoStamp(now)}.db`;
    try {
      const taken = this.opts.snapshot(name);
      await writeSnapshotManifest(taken.file, {
        created_at: new Date(now).toISOString(),
        instance_id: this.opts.instanceId,
        epoch: taken.epoch,
        seq_high: taken.seq_high,
        schema_version: this.opts.schemaVersion,
        server_version: this.opts.serverVersion,
      });
      const pruned = pruneAutoSnapshots(this.snapshotDir, KEEP_AUTO);
      this.saveState({ slot: slot.date, retry_at: null, last_snapshot_error: null });
      this.log(
        `backups: nightly snapshot ${name} (seq_high ${taken.seq_high})${pruned.length > 0 ? `, pruned ${pruned.join(", ")}` : ""}`,
      );
      return { outcome: "taken", name, pruned };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        rmSync(join(this.snapshotDir, name), { force: true });
        rmSync(manifestPath(join(this.snapshotDir, name)), { force: true });
      } catch {
        // Nothing was written (the directory itself is the problem).
      }
      this.saveState({ last_snapshot_error: message, retry_at: now + SNAPSHOT_RETRY_MS });
      this.log(`backups: nightly snapshot failed (retried in an hour): ${message}`);
      return { outcome: "failed" };
    }
  }

  /** One copy into the folder now (the lock permitting); records the result. */
  async copyNow(): Promise<{ outcome: CopyOutcome; report?: CopyReport }> {
    const target = this.state.target;
    if (target === null) return { outcome: "no_target" };
    const release = await (this.opts.tryLock ?? tryCopyLock)(copyLockPath(this.opts.dataDir));
    if (!release) {
      this.log("backups: another copy is running; skipped");
      return { outcome: "busy" };
    }
    const now = this.opts.clock.now();
    try {
      const report = await copyBackups({
        dataDir: this.opts.dataDir,
        target,
        instanceId: this.opts.instanceId,
        now,
        vacuumAudit: this.opts.vacuumAudit,
      });
      // The folder may have been changed while this copy ran; its result belongs to the old one.
      if (this.state.target === target) {
        this.saveState({
          last_copy_at: this.opts.clock.now(),
          last_copy_attempt_at: now,
          last_copy_error: null,
        });
      }
      this.log(
        `backups: copied to ${report.destination}: +${report.snapshots_copied.length} snapshot(s), -${report.snapshots_removed.length}, ${report.journal_files_copied} journal file(s), audit log ${report.audit_copied ? "copied" : "unchanged"}, ${report.blobs_copied} of ${report.blobs_total} attachment(s), ${report.bytes_copied} bytes`,
      );
      return { outcome: "copied", report };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.state.target === target) {
        this.saveState({ last_copy_attempt_at: now, last_copy_error: message });
      }
      this.log(`backups: copy to ${target} failed: ${message}`);
      return { outcome: "failed" };
    } finally {
      release();
    }
  }

  /**
   * `PUT /api/admin/backup/target`: an absolute folder the server can create and remove a file in
   * (and not inside the data directory); null stops the copies. The results of the previous
   * folder are forgotten.
   */
  setTarget(path: string | null): { ok: true } | ({ ok: false } & TargetCheck) {
    if (path === null) {
      this.saveState({
        target: null,
        last_copy_at: null,
        last_copy_attempt_at: null,
        last_copy_error: null,
      });
      return { ok: true };
    }
    const problem = checkTarget(path, this.opts.dataDir);
    if (problem) return { ok: false, ...problem };
    this.saveState({
      target: resolve(path),
      last_copy_at: null,
      last_copy_attempt_at: null,
      last_copy_error: null,
    });
    return { ok: true };
  }

  status(): BackupsStatus {
    const now = this.opts.clock.now();
    const newest = newestSnapshot(this.snapshotDir);
    let keysSavedAt: number | null = null;
    try {
      keysSavedAt = readKeysSavedAt(this.opts.db());
    } catch {
      keysSavedAt = null;
    }
    return {
      last_snapshot_at: newest?.at ?? null,
      next_snapshot_at: nextSnapshotAt({
        now,
        zone: this.opts.zone(),
        due: this.due(now),
        newest: newest?.at ?? null,
        retryAt: this.state.retry_at,
      }),
      last_snapshot_error: this.state.last_snapshot_error,
      target: this.state.target,
      last_copy_at: this.state.last_copy_at,
      last_copy_error: this.state.last_copy_error,
      keys_saved_at: keysSavedAt,
    };
  }
}

/** Why a folder cannot take the copies; `detail` is the system's error code when it has one. */
export interface TargetCheck {
  reason: TargetProblem;
  detail?: string;
}

/** Null when the folder can take the copies (a file was created and removed there). */
export function checkTarget(path: string, dataDir: string): TargetCheck | null {
  if (!isAbsolute(path)) return { reason: "not_absolute" };
  const full = resolve(path);
  const inside = relative(resolve(dataDir), full);
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
    return { reason: "inside_data_dir" };
  }
  try {
    if (!statSync(full).isDirectory()) return { reason: "not_a_directory" };
  } catch {
    return { reason: "not_found" };
  }
  const probe = join(full, `.lkup-write-test-${process.pid}-${Date.now()}`);
  try {
    accessSync(full, constants.W_OK);
    writeFileSync(probe, "LineKeeper Up checks that it can write here.\n");
    rmSync(probe);
  } catch (err) {
    rmSync(probe, { force: true });
    const code = (err as { code?: unknown }).code;
    return typeof code === "string"
      ? { reason: "not_writable", detail: code }
      : { reason: "not_writable" };
  }
  return null;
}
