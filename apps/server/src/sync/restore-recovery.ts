// A restore that crashes is put back at the next start (contracts §128.4). A restore swaps `lkup.db`
// for a snapshot and then does a long run of in-memory and database work; a power cut or a kill in
// the middle used to leave a half-restored file, or no `lkup.db` at all (and the start then made a
// new empty plant). The restore now writes a durable marker, `<data dir>/restore.pending`, before it
// touches the file, and a database-side commit point, `meta.restore_done = <marker id>`, when it is
// whole; the start, before it opens anything, decides from the two what to do. Every branch can be
// repeated at any step. The pre-restore database is only ever renamed, never deleted.
//
// File system and the SQLite driver only (no runtime, no HTTP): portable across the three servers.

import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { PRE_RESTORE_PREFIX } from "../backup/snapshots.ts";
import { openDatabase, readMeta } from "../db/open.ts";
import { otherServerPid } from "../pidfile.ts";

/** The live database's file name (`runtime.ts` re-exports it). */
export const DB_FILE = "lkup.db";
/** The marker: present while a restore is between its first write and its commit. */
export const RESTORE_MARKER = "restore.pending";
/** `meta` key of the commit point: the marker's id once the restored database is whole. */
export const RESTORE_DONE_KEY = "restore_done";

/** What the marker holds; basenames only (the snapshot and the aside file sit in `backups/snapshots`). */
export interface RestoreMarker {
  id: string;
  snapshot: string;
  aside: string;
  started_at: string;
}

/** The test seam's crash (`SyncRuntimeOptions.restoreFault`): `restore` rethrows it and touches nothing more. */
export class SimulatedCrash extends Error {
  constructor(point = "restore") {
    super(`simulated crash at ${point}`);
    this.name = "SimulatedCrash";
  }
}

/** The start must not go on: the files say a restore was cut off and the state cannot be told safely. */
export class RestoreRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestoreRecoveryError";
  }
}

export type RecoveryOutcome =
  | { kind: "none" }
  /** The restore had reached its commit point: the marker is removed, the restored database runs. */
  | { kind: "finished"; marker: RestoreMarker }
  /** The restore had not: the database from before it is back. */
  | { kind: "put_back"; marker: RestoreMarker }
  /** The restore never swapped the file: the marker is removed, the live file runs. */
  | { kind: "not_started"; marker: RestoreMarker };

export interface RecoveryOptions {
  /** Test seam: crash inside the recovery, after the deletion of `lkup.db` (R1) or after the rename back (R2). */
  fault?: "after_remove" | "after_rename";
  log?: (message: string) => void;
}

export function restoreMarkerPath(dataDir: string): string {
  return join(dataDir, RESTORE_MARKER);
}

/** Whether a restore is unfinished in this data directory (the CLI commands refuse then). */
export function restoreMarkerExists(dataDir: string): boolean {
  return existsSync(restoreMarkerPath(dataDir));
}

/** What a CLI command that would open `lkup.db` says while `restore.pending` exists (exit 1). */
export function restoreUnfinishedMessage(dataDir: string): string {
  return `a restore in ${dataDir} was cut off and is not settled yet: start the server once first (it puts the database back, or finishes the restore), then run this again`;
}

function snapshotsDirOf(dataDir: string): string {
  return join(dataDir, "backups", "snapshots");
}

/** `fsync` of a file (it must exist). */
export function fsyncFile(path: string): void {
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** `fsync` of a directory: makes a rename or a new name in it durable. Windows cannot open one: skipped there. */
export function fsyncDir(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, "r");
  } catch {
    return;
  }
  try {
    fsyncSync(fd);
  } catch {
    // A filesystem that cannot sync a directory: nothing more to do.
  } finally {
    closeSync(fd);
  }
}

/** Temp name, `fsync`, rename, `fsync` of the directory: the marker is whole or absent. */
export function writeRestoreMarker(dataDir: string, marker: RestoreMarker): void {
  const target = restoreMarkerPath(dataDir);
  const temp = `${target}.tmp`;
  const fd = openSync(temp, "w", 0o600);
  try {
    writeSync(fd, JSON.stringify(marker));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
  fsyncDir(dataDir);
}

/** `unlink`, then `fsync` of the directory. A marker that is already gone is fine. */
export function removeRestoreMarker(dataDir: string): void {
  try {
    unlinkSync(restoreMarkerPath(dataDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  fsyncDir(dataDir);
}

const isName = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && basename(v) === v && v !== "." && v !== "..";

/** The marker, `null` when there is none, `"unreadable"` when it is not what `writeRestoreMarker` writes. */
function readRestoreMarker(dataDir: string): RestoreMarker | null | "unreadable" {
  let text: string;
  try {
    text = readFileSync(restoreMarkerPath(dataDir), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  try {
    const m = JSON.parse(text) as Partial<RestoreMarker> | null;
    if (
      m !== null &&
      typeof m === "object" &&
      isName(m.id) &&
      isName(m.snapshot) &&
      isName(m.aside) &&
      typeof m.started_at === "string"
    ) {
      return { id: m.id, snapshot: m.snapshot, aside: m.aside, started_at: m.started_at };
    }
  } catch {
    // Not JSON.
  }
  return "unreadable";
}

/** The `pre-restore-*.db` files in `backups/snapshots`, oldest first. */
function preRestoreFiles(dataDir: string): string[] {
  try {
    return readdirSync(snapshotsDirOf(dataDir))
      .filter((n) => n.startsWith(PRE_RESTORE_PREFIX) && n.endsWith(".db"))
      .sort();
  } catch {
    return [];
  }
}

function removeLiveFiles(dataDir: string): void {
  const live = join(dataDir, DB_FILE);
  rmSync(live, { force: true });
  rmSync(`${live}-wal`, { force: true });
  rmSync(`${live}-shm`, { force: true });
}

/** Whether `lkup.db` is whole and says this restore reached its commit point. Any error means no. */
async function reachedCommit(live: string, marker: RestoreMarker): Promise<boolean> {
  let db: Awaited<ReturnType<typeof openDatabase>> | null = null;
  try {
    // Read-write, so that a commit still in the WAL is read (and the handle's close checkpoints it).
    db = await openDatabase(live);
    return readMeta(db, RESTORE_DONE_KEY) === marker.id;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a file that never opened.
    }
  }
}

/**
 * The first thing `SyncRuntime.open` does, before it opens `lkup.db` (which it would create when
 * missing, and seed a new plant into). Decides from the marker, the aside file and the live file:
 * - no marker: nothing; except that a missing `lkup.db` beside a `pre-restore-*.db` is refused;
 * - marker, aside file and live file present, and the live file carries the commit point: the
 *   restore finished, the marker goes;
 * - marker, aside file present, anything else: the live file goes and the aside file is renamed
 *   back to `lkup.db`, then the marker goes;
 * - marker, aside file absent, live file present: the restore never swapped (or the put-back had
 *   renamed already), the marker goes;
 * - marker unreadable, or both files absent: refused, the log names the files.
 * Throws `RestoreRecoveryError` for a refusal; the files are not changed then.
 */
export async function recoverUnfinishedRestore(
  dataDir: string,
  opts: RecoveryOptions = {},
): Promise<RecoveryOutcome> {
  const log = opts.log ?? (() => {});
  const live = join(dataDir, DB_FILE);
  const markerFile = restoreMarkerPath(dataDir);
  const refuse = (message: string): never => {
    log(message);
    throw new RestoreRecoveryError(message);
  };
  // A temp name left by a crash while the marker was being written: the marker itself is whole or absent.
  rmSync(`${markerFile}.tmp`, { force: true });

  const marker = readRestoreMarker(dataDir);
  if (marker !== null) {
    // A server that runs on this directory is in the middle of that restore: its marker is not a
    // leftover, and putting a database back under it would delete the file it has open.
    const pid = otherServerPid(dataDir);
    if (pid !== null) {
      return refuse(
        `a server (pid ${pid}) runs on ${dataDir} and a restore is in progress (${markerFile}): not starting a second one`,
      );
    }
  }
  if (marker === null) {
    if (existsSync(live)) return { kind: "none" };
    const left = preRestoreFiles(dataDir);
    if (left.length === 0) return { kind: "none" };
    const newest = join(snapshotsDirOf(dataDir), left[left.length - 1] as string);
    return refuse(
      `${live} is missing, but ${left.join(", ")} sit in ${snapshotsDirOf(dataDir)}: a restore may have been cut off. Not starting, so that no new empty plant is made. To put the newest database from before a restore back: mv "${newest}" "${live}". To start a new plant on purpose instead: move the pre-restore-*.db files out of ${snapshotsDirOf(dataDir)} first.`,
    );
  }
  if (marker === "unreadable") {
    return refuse(
      `${markerFile} cannot be read: not starting. Look at ${live} and the pre-restore-*.db files in ${snapshotsDirOf(dataDir)}; when ${live} is the database you want, delete ${markerFile}; otherwise mv the newest pre-restore-*.db to ${live} first, then delete ${markerFile}`,
    );
  }

  const aside = join(snapshotsDirOf(dataDir), marker.aside);
  const hasAside = existsSync(aside);
  const hasLive = existsSync(live);
  if (!hasAside && !hasLive) {
    return refuse(
      `a restore of ${marker.snapshot} is unfinished (${markerFile}), and neither ${live} nor ${aside} exists: not starting. Find the database from before the restore and mv it to ${live}, then delete ${markerFile}`,
    );
  }

  if (hasAside && hasLive && (await reachedCommit(live, marker))) {
    removeRestoreMarker(dataDir);
    log(
      `restore of ${marker.snapshot} started ${marker.started_at} had reached its commit point: it is finished`,
    );
    return { kind: "finished", marker };
  }

  if (hasAside) {
    removeLiveFiles(dataDir);
    if (opts.fault === "after_remove") throw new SimulatedCrash("after_remove");
    renameSync(aside, live);
    if (opts.fault === "after_rename") throw new SimulatedCrash("after_rename");
    fsyncDir(snapshotsDirOf(dataDir));
    fsyncDir(dataDir);
    removeRestoreMarker(dataDir);
    log(
      `restore of ${marker.snapshot} started ${marker.started_at} did not finish: the database from before it is back`,
    );
    return { kind: "put_back", marker };
  }

  removeRestoreMarker(dataDir);
  log(
    `restore of ${marker.snapshot} started ${marker.started_at} did not start: the live database runs as it was`,
  );
  return { kind: "not_started", marker };
}
