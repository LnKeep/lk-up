// The `full` backup profile (plan 5.3, contracts §31): a second copy of the server's backups on
// another disk, a NAS or a USB drive, made by the server itself on Windows and Linux (on a Mac the
// app does it, apps/mac "Automatic backup copies"). The layout is the app's, so either copy
// restores the same way:
//
//   <folder>/LineKeeper Up Backups/<instance id>/
//     snapshots/   the newest 14 snapshots (+ the manifests of the nightly ones); older ones go
//     journal/     every journal day, copied again when it grew; old days stay
//     blobs/       attachments, content-addressed: only what is missing is copied
//     audit/       audit.db (a consistent `VACUUM INTO` copy, only when it changed)
//     manifest.json, README.txt
//
// Every file is written under a temporary name and renamed. Nothing outside that subfolder is
// touched; only snapshots beyond the newest 14 are ever deleted there. The keys are not copied.

import { existsSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  copyFileAtomic,
  listFiles,
  mtimeOf,
  produceAtomic,
  sizeOf,
  writeFileAtomic,
} from "./files.ts";
import { listSnapshotFiles, manifestPath, type SnapshotFile } from "./snapshots.ts";

export const COPY_FOLDER = "LineKeeper Up Backups";
/** Snapshots mirrored into the copy folder (the macOS app keeps the same number). */
export const COPY_KEEP = 14;

export interface CopyOptions {
  dataDir: string;
  /** The folder the admin chose; the copy goes into `<target>/LineKeeper Up Backups/<instance>/`. */
  target: string;
  instanceId: string;
  /** For `copied_at` in manifest.json. */
  now: number;
  /** `VACUUM INTO <path>` of the audit log (the live connection, or a read-only one). */
  vacuumAudit: (path: string) => void | Promise<void>;
  keep?: number;
}

export interface CopyReport {
  destination: string;
  snapshots_copied: string[];
  snapshots_removed: string[];
  snapshots_kept: number;
  journal_files_copied: number;
  audit_copied: boolean;
  blobs_copied: number;
  blobs_total: number;
  bytes_copied: number;
  newest_snapshot: string | null;
}

export class CopyError extends Error {
  override name = "CopyError";
  constructor(
    readonly code: "target_unavailable" | "nothing_to_copy" | "audit_unreadable",
    message: string,
  ) {
    super(message);
  }
}

/** `<target>/LineKeeper Up Backups/<instance id>`. */
export function copyDestination(target: string, instanceId: string): string {
  return join(target, COPY_FOLDER, instanceId);
}

/** A snapshot worth copying: a backup, not the file a restore moved aside. */
function backups(dir: string): SnapshotFile[] {
  return listSnapshotFiles(dir).filter((s) => !s.preRestore);
}

export async function copyBackups(opts: CopyOptions): Promise<CopyReport> {
  const keep = opts.keep ?? COPY_KEEP;
  let isDir = false;
  try {
    isDir = statSync(opts.target).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new CopyError(
      "target_unavailable",
      `the backup folder is not available (${opts.target}): is the disk connected?`,
    );
  }
  const snapshotsDir = join(opts.dataDir, "backups", "snapshots");
  const source = backups(snapshotsDir);
  if (source.length === 0) {
    throw new CopyError("nothing_to_copy", "the server has no snapshot yet");
  }
  const destination = copyDestination(opts.target, opts.instanceId);
  try {
    await mkdir(destination, { recursive: true });
  } catch {
    throw new CopyError(
      "target_unavailable",
      `the backup folder is not available (${opts.target}): is the disk connected?`,
    );
  }
  let bytes = 0;

  // Snapshots: the newest `keep` with their manifests, then drop older ones in the destination.
  const snapshotsDest = join(destination, "snapshots");
  await mkdir(snapshotsDest, { recursive: true });
  const copied: string[] = [];
  for (const snap of source.slice(-keep)) {
    const target = join(snapshotsDest, snap.name);
    if (!existsSync(target)) {
      bytes += await copyFileAtomic(snap.path, target);
      copied.push(snap.name);
    }
    const manifest = manifestPath(snap.path);
    const manifestTarget = manifestPath(target);
    if (existsSync(manifest) && !existsSync(manifestTarget)) {
      bytes += await copyFileAtomic(manifest, manifestTarget);
    }
  }
  const present = backups(snapshotsDest);
  const removed: string[] = [];
  for (const snap of present.slice(0, Math.max(0, present.length - keep))) {
    await rm(snap.path, { force: true });
    await rm(manifestPath(snap.path), { force: true });
    removed.push(snap.name);
  }

  // Journal: append-only day files, copied again when they grew; old days stay in the destination.
  const journalSource = join(opts.dataDir, "backups", "journal");
  let journalCopied = 0;
  for (const relative of listFiles(journalSource)) {
    if (!relative.endsWith(".jsonl")) continue;
    const from = join(journalSource, relative);
    const to = join(destination, "journal", relative);
    if (sizeOf(from) === sizeOf(to)) continue;
    bytes += await copyFileAtomic(from, to);
    journalCopied += 1;
  }

  // The audit log: written live (WAL), so a raw file copy could be torn; `VACUUM INTO` reads one
  // consistent state. Only when it changed since the last copy, so a synced folder is not
  // rewritten every hour.
  const auditSource = join(opts.dataDir, "audit.db");
  const auditTarget = join(destination, "audit", "audit.db");
  let auditCopied = false;
  const changed = newestOf(mtimeOf(auditSource), mtimeOf(`${auditSource}-wal`));
  if (mtimeOf(auditSource) !== null && changed !== null && changed > (mtimeOf(auditTarget) ?? 0)) {
    try {
      bytes += await produceAtomic(auditTarget, (partial) => opts.vacuumAudit(partial));
    } catch (err) {
      throw new CopyError(
        "audit_unreadable",
        `the audit log could not be copied: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    auditCopied = true;
  }

  // Attachments: content-addressed and immutable, copy what is missing (not `tmp/`, chunks in flight).
  const blobsSource = join(opts.dataDir, "blobs");
  let blobsCopied = 0;
  let blobsTotal = 0;
  for (const relative of listFiles(blobsSource)) {
    if (relative.startsWith("tmp/")) continue;
    blobsTotal += 1;
    const to = join(destination, "blobs", relative);
    if (existsSync(to)) continue;
    bytes += await copyFileAtomic(join(blobsSource, relative), to);
    blobsCopied += 1;
  }

  const kept = backups(snapshotsDest).map((s) => s.name);
  const report: CopyReport = {
    destination,
    snapshots_copied: copied,
    snapshots_removed: removed,
    snapshots_kept: kept.length,
    journal_files_copied: journalCopied,
    audit_copied: auditCopied,
    blobs_copied: blobsCopied,
    blobs_total: blobsTotal,
    bytes_copied: bytes,
    newest_snapshot: kept[kept.length - 1] ?? null,
  };
  writeFolderManifest(destination, opts, kept, report, existsSync(auditTarget), keep);
  return report;
}

function newestOf(...values: Array<number | null>): number | null {
  const present = values.filter((v): v is number => v !== null);
  return present.length === 0 ? null : Math.max(...present);
}

/** `manifest.json` (the macOS app's keys) and `README.txt`. */
function writeFolderManifest(
  destination: string,
  opts: CopyOptions,
  snapshots: string[],
  report: CopyReport,
  auditLog: boolean,
  keep: number,
): void {
  const manifest = {
    attachments: report.blobs_total,
    audit_log: auditLog,
    copied_at: new Date(opts.now).toISOString(),
    instance_id: opts.instanceId,
    keys_included: false,
    newest_snapshot: report.newest_snapshot,
    snapshots,
  };
  writeFileAtomic(join(destination, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const readme = [
    `LineKeeper Up backup copies of server ${opts.instanceId}.`,
    "",
    `snapshots/  complete copies of the database, one a night, the newest ${keep}`,
    "journal/    every accepted change since, by day",
    "blobs/      attachments (photos, documents)",
    "audit/      the audit log (sign-ins, admin actions), a copy of audit.db",
    "",
    "The server's keys (instance.key, ca.key) are not in this folder: keep the recovery keys",
    "file (Settings → Server → Save recovery keys…) somewhere else.",
    'To restore, see "Backups and restore" in the LineKeeper Up installation guide.',
    "",
  ].join("\n");
  writeFileAtomic(join(destination, "README.txt"), readme);
}
