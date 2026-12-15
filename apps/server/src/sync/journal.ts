// Journal export (plan 5.2, recovery layer 1): a background task appends the current epoch's log
// entries as `{"op": AcceptedOp, "receipt": Receipt}` lines to
// `backups/journal/<epoch_id>/<YYYY-MM-DD>.jsonl`, resuming from the last exported sequence found in
// those files (idempotent: never rewrites, only appends what is missing). The files are the truth;
// `meta` only remembers when the exporter last confirmed them.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { SqliteDriver } from "@lkup/schema";
import type { ClockSource, HeldOp, LogEntry } from "@lkup/sync";
import { readMeta, writeMeta } from "../db/open.ts";

export const JOURNAL_INTERVAL_MS = 2000;

export interface JournalStatus {
  exported_seq: number;
  exported_at: number | null;
  seq_high: number;
  lag_ops: number;
  /** The retention floor (contracts §11): entries at or below it are gone from the log. */
  log_floor_seq: number;
}

export interface JournalExporterOptions {
  /** `<dataDir>/backups/journal` */
  dir: string;
  epoch: string;
  /** The authority's current-epoch log (dense from `floor + 1`: `log[i].op.server_seq === floor + i + 1`). */
  log: () => readonly LogEntry[];
  /** The authority's log floor (contracts §11); default 0. */
  floor?: () => number;
  db: SqliteDriver;
  clock?: ClockSource;
  /** 0 disables the timer (tests call `exportNow()` themselves). */
  intervalMs?: number;
  onError?: (err: unknown) => void;
}

export class JournalExporter {
  readonly dir: string;
  readonly epoch: string;
  exportedSeq: number;
  exportedAt: number | null;

  private readonly log: () => readonly LogEntry[];
  private readonly floor: () => number;
  private readonly db: SqliteDriver;
  private readonly clock: ClockSource;
  private readonly intervalMs: number;
  private readonly onError: (err: unknown) => void;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: JournalExporterOptions) {
    this.dir = opts.dir;
    this.epoch = opts.epoch;
    this.log = opts.log;
    this.floor = opts.floor ?? (() => 0);
    this.db = opts.db;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.intervalMs = opts.intervalMs ?? JOURNAL_INTERVAL_MS;
    this.onError = opts.onError ?? ((err) => console.error("[lkup] journal export failed:", err));
    // Entries at or below the floor no longer exist: they cannot be (re-)exported.
    this.exportedSeq = Math.max(scanExportedSeq(this.dir, this.epoch), this.floor());
    const sameEpoch = readMeta(this.db, "journal_epoch") === this.epoch;
    const at = sameEpoch ? Number(readMeta(this.db, "journal_exported_at")) : Number.NaN;
    this.exportedAt = Number.isFinite(at) ? at : null;
  }

  start(): void {
    if (this.timer || this.intervalMs <= 0) return;
    this.timer = setInterval(() => {
      try {
        this.exportNow();
      } catch (err) {
        this.onError(err);
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Appends everything past `exportedSeq`; returns how many entries were written. */
  exportNow(): number {
    const log = this.log();
    // The log is dense from `floor + 1`: index by sequence, not by position.
    const first = log[0];
    const base = first ? first.op.server_seq - 1 : this.floor();
    const pending = log.slice(Math.max(0, this.exportedSeq - base));
    const now = this.clock.now();
    if (pending.length > 0) {
      const file = join(this.dir, this.epoch, `${new Date(now).toISOString().slice(0, 10)}.jsonl`);
      mkdirSync(join(this.dir, this.epoch), { recursive: true });
      let lines = "";
      for (const entry of pending) lines += `${JSON.stringify(entry)}\n`;
      appendFileSync(file, lines);
      const last = pending[pending.length - 1];
      if (last) this.exportedSeq = last.op.server_seq;
    }
    this.exportedAt = now;
    this.db.transaction(() => {
      writeMeta(this.db, "journal_epoch", this.epoch);
      writeMeta(this.db, "journal_exported_seq", String(this.exportedSeq));
      writeMeta(this.db, "journal_exported_at", String(now));
    });
    return pending.length;
  }

  status(seqHigh: number): JournalStatus {
    return {
      exported_seq: this.exportedSeq,
      exported_at: this.exportedAt,
      seq_high: seqHigh,
      lag_ops: Math.max(0, seqHigh - this.exportedSeq),
      log_floor_seq: this.floor(),
    };
  }
}

function journalFiles(dir: string, epoch: string): string[] {
  const epochDir = join(dir, epoch);
  if (!existsSync(epochDir)) return [];
  return readdirSync(epochDir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => join(epochDir, f));
}

/**
 * Highest `server_seq` present in the epoch's files. A trailing partial line (crash mid-write) is
 * truncated away so the next export appends a clean line.
 */
export function scanExportedSeq(dir: string, epoch: string): number {
  let max = 0;
  for (const file of journalFiles(dir, epoch)) {
    for (const entry of readJournalFile(file, true)) {
      max = Math.max(max, entry.receipt.server_seq);
    }
  }
  return max;
}

/** Every entry of an epoch's journal, de-duplicated by op_id, in sequence order. */
export function readJournal(dir: string, epoch: string): HeldOp[] {
  const byOp = new Map<string, HeldOp>();
  for (const file of journalFiles(dir, epoch)) {
    for (const entry of readJournalFile(file, false)) {
      if (!byOp.has(entry.op.op_id)) byOp.set(entry.op.op_id, entry);
    }
  }
  return [...byOp.values()].sort((a, b) => a.receipt.server_seq - b.receipt.server_seq);
}

function readJournalFile(file: string, repair: boolean): HeldOp[] {
  const text = readFileSync(file, "utf8");
  const out: HeldOp[] = [];
  let consumed = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      consumed += line.length + 1;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      break;
    }
    if (!isHeldOp(parsed)) break;
    out.push(parsed);
    consumed += line.length + 1;
  }
  if (repair && consumed < text.length + 1) {
    // The tail did not parse: keep only the complete lines.
    const keep = Math.min(consumed, text.length);
    truncateSync(file, keep);
    if (keep > 0 && !text.slice(0, keep).endsWith("\n")) {
      const fd = openSync(file, "a");
      writeSync(fd, "\n");
    }
    if (statSync(file).size === 0) truncateSync(file, 0);
  }
  return out;
}

function isHeldOp(value: unknown): value is HeldOp {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { op?: unknown; receipt?: unknown };
  if (typeof v.op !== "object" || v.op === null) return false;
  if (typeof v.receipt !== "object" || v.receipt === null) return false;
  const r = v.receipt as { server_seq?: unknown; op_id?: unknown };
  return typeof r.server_seq === "number" && typeof r.op_id === "string";
}
