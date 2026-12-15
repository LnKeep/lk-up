// Retention (plan 5.2, docs/PHASE1_CONTRACTS.md §11): a daily task that keeps the data directory
// from growing without bound. It deletes journal files older than the retention window and prunes
// the `ops` table below a *log floor*: the highest exported sequence received before the window,
// stored together with the authority's state at that moment in `log_floor`, so the server restarts
// from the floor plus the remaining tail (`Authority.loadFloor` + `loadLog`). Nothing unexported
// is ever pruned; snapshots are not touched (their policy is plan 5.3, `src/backup/`). The same
// daily run then soft-deletes old notifications (contracts §31, `notification-retention.ts`).

import { existsSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDriver } from "@lkup/schema";
import type { Authority, ClockSource } from "@lkup/sync";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_RETENTION_DAYS = 180;
export const RETENTION_INTERVAL_MS = DAY_MS;
export const RETENTION_FIRST_RUN_MS = 60_000;

export interface RetentionOptions {
  /** `<dataDir>/backups/journal` */
  journalDir: string;
  /** Days; 0 = never prune. */
  retentionDays: number;
  db: () => SqliteDriver;
  authority: () => Authority;
  /** The journal exporter's confirmed sequence: nothing above it is ever pruned. */
  exportedSeq: () => number;
  clock?: ClockSource;
  /** Daily by default; 0 disables the timer (tests call `runNow()`). */
  intervalMs?: number;
  /** Delay of the first scheduled run after `start()`; default 60 s. */
  firstRunDelayMs?: number;
  /** True while the runtime is busy (a restore in progress): a scheduled run is skipped. */
  paused?: () => boolean;
  log?: (message: string) => void;
  onError?: (err: unknown) => void;
  /** Observes every completed run (tests). */
  onRun?: (report: RetentionReport) => void;
  /**
   * Contracts §31: soft-deletes old notifications (instance-signed ops, so asynchronous); runs
   * after the synchronous pass of every scheduled run. Absent = none.
   */
  notifications?: (now: number) => Promise<{ deleted: number }>;
  /**
   * Contracts §108.8: true while electronic records mode is on — the run deletes no journal file
   * and prunes no op (the audit trail lives as long as the records). Absent = never.
   */
  keepAll?: () => boolean;
}

export interface RetentionReport {
  journal_files_deleted: number;
  /** The floor after this run (the authority's `floor_seq`). */
  log_floor_seq: number;
  ops_pruned: number;
  /** Contracts §108.8: why nothing was pruned although retention is on. */
  kept?: "electronic_records";
}

const JOURNAL_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export class Retention {
  readonly retentionDays: number;

  private readonly opts: RetentionOptions;
  private readonly clock: ClockSource;
  private readonly intervalMs: number;
  private readonly firstRunDelayMs: number;
  private readonly log: (message: string) => void;
  private readonly onError: (err: unknown) => void;
  private first: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pruning: Promise<number> | null = null;

  constructor(opts: RetentionOptions) {
    this.opts = opts;
    this.retentionDays = opts.retentionDays;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.intervalMs = opts.intervalMs ?? RETENTION_INTERVAL_MS;
    this.firstRunDelayMs = opts.firstRunDelayMs ?? RETENTION_FIRST_RUN_MS;
    this.log = opts.log ?? (() => {});
    this.onError = opts.onError ?? ((err) => console.error("[lkup] retention failed:", err));
  }

  /** First run after the delay, then every interval; timers never keep the process alive. */
  start(): void {
    if (this.first || this.timer || this.intervalMs <= 0) return;
    this.first = setTimeout(() => {
      this.first = null;
      this.tick();
      this.timer = setInterval(() => this.tick(), this.intervalMs);
      this.timer.unref?.();
    }, this.firstRunDelayMs);
    this.first.unref?.();
  }

  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = null;
    this.timer = null;
  }

  private tick(): void {
    if (this.opts.paused?.()) return;
    try {
      this.runNow();
    } catch (err) {
      this.onError(err);
    }
    void this.pruneNotifications().catch((err) => this.onError(err));
  }

  /**
   * The notification part of a run (contracts §31): how many notifications were soft-deleted.
   * One at a time; tests call it after `runNow()`.
   */
  pruneNotifications(): Promise<number> {
    if (this.pruning) return this.pruning;
    const prune = this.opts.notifications;
    if (!prune) return Promise.resolve(0);
    const run = prune(this.clock.now())
      .then(({ deleted }) => {
        if (deleted > 0) this.log(`retention: ${deleted} old notifications soft-deleted`);
        return deleted;
      })
      .finally(() => {
        this.pruning = null;
      });
    this.pruning = run;
    return run;
  }

  /** One pass: journal files, then the `ops` floor. Synchronous: nothing commits in between. */
  runNow(): RetentionReport {
    const authority = this.opts.authority();
    const report: RetentionReport = {
      journal_files_deleted: 0,
      log_floor_seq: authority.floor_seq,
      ops_pruned: 0,
    };
    if (this.retentionDays <= 0) {
      this.opts.onRun?.(report);
      return report;
    }
    if (this.opts.keepAll?.() === true) {
      report.kept = "electronic_records";
      this.log("retention: electronic records mode is on, the journal and the log are kept");
      this.opts.onRun?.(report);
      return report;
    }
    const now = this.clock.now();
    const cutoff = now - this.retentionDays * DAY_MS;
    const epoch = authority.epoch;
    report.journal_files_deleted = pruneJournalFiles(this.opts.journalDir, epoch, now, cutoff);

    const db = this.opts.db();
    const oldest =
      db.get<{ n: number | null }>(
        "SELECT max(server_seq) AS n FROM ops WHERE epoch_id = $epoch AND received_at < $cutoff",
        { epoch, cutoff },
      )?.n ?? 0;
    const floorSeq = Math.min(oldest, this.opts.exportedSeq(), authority.seq_high);
    if (floorSeq > authority.floor_seq) {
      // The authority is single-threaded and this block is synchronous: the state written here is
      // exactly the state after every op in the log, nothing commits in between.
      const states = JSON.stringify(authority.store.states());
      const counters = JSON.stringify(Object.fromEntries(authority.counters));
      let pruned = 0;
      db.transaction(() => {
        db.run(
          "INSERT INTO log_floor (epoch_id, seq, states, counters, created_at) VALUES ($epoch, $seq, $states, $counters, $now) ON CONFLICT(epoch_id) DO UPDATE SET seq = excluded.seq, states = excluded.states, counters = excluded.counters, created_at = excluded.created_at",
          { epoch, seq: floorSeq, states, counters, now },
        );
        db.run("DELETE FROM log_floor WHERE epoch_id != $epoch", { epoch });
        pruned = db.run(
          "DELETE FROM ops WHERE (epoch_id = $epoch AND server_seq <= $seq) OR epoch_id != $epoch",
          { epoch, seq: floorSeq },
        ).changes;
      });
      authority.pruneLog(floorSeq);
      report.ops_pruned = pruned;
      report.log_floor_seq = floorSeq;
      this.log(`retention: log floor #${floorSeq} in epoch ${epoch}, ${pruned} ops rows pruned`);
    }
    this.opts.onRun?.(report);
    return report;
  }
}

/**
 * Deletes journal files whose UTC day ended before `cutoff`: never today's file, never the only
 * file of the current epoch's directory (the exporter resumes from it). An emptied directory of an
 * earlier epoch is removed. Returns how many files were deleted.
 */
export function pruneJournalFiles(
  dir: string,
  currentEpoch: string,
  now: number,
  cutoff: number,
): number {
  if (!existsSync(dir)) return 0;
  const today = new Date(now).toISOString().slice(0, 10);
  let deleted = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const epochDir = join(dir, entry.name);
    const files = readdirSync(epochDir)
      .filter((f) => JOURNAL_FILE.test(f))
      .sort();
    if (entry.name === currentEpoch && files.length <= 1) continue;
    for (const file of files) {
      const day = file.slice(0, 10);
      if (day === today || endOfUtcDay(day) > cutoff) continue;
      unlinkSync(join(epochDir, file));
      deleted += 1;
    }
    if (entry.name !== currentEpoch && readdirSync(epochDir).length === 0) rmdirSync(epochDir);
  }
  return deleted;
}

function endOfUtcDay(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y ?? 0, (m ?? 1) - 1, (d ?? 1) + 1);
}
