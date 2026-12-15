// Snapshot files (plan 5.3, contracts §31): `backups/snapshots/<iso>.db` from "Backup now" and the
// macOS app, `auto-<iso>.db` + `auto-<iso>.json` (its manifest) from the nightly task, and the
// `pre-restore-<iso>.db` a restore leaves behind. The time of a snapshot is the one in its name
// (the server's clock when it was taken), the file's mtime only for a name without one.

import { createHash } from "node:crypto";
import { createReadStream, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { partialPath, writeFileAtomic } from "./files.ts";

export const AUTO_PREFIX = "auto-";
export const PRE_RESTORE_PREFIX = "pre-restore-";
/** Nightly snapshots kept in `backups/snapshots`; manual and pre-restore ones are never pruned. */
export const KEEP_AUTO = 14;

/** `2026-09-27T09-00-00.000Z`: an ISO time with `:` replaced (a file name on every OS). */
export function isoStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/:/g, "-");
}

const STAMP = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(\.\d{3})?Z/;

/** The time in a snapshot's name (`<prefix><iso>.db`), or null when it carries none. */
export function timeOfName(name: string): number | null {
  const m = STAMP.exec(name);
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] ?? ""}Z`);
  return Number.isFinite(ms) ? ms : null;
}

export interface SnapshotFile {
  name: string;
  path: string;
  /** The time in the name, else the file's mtime. */
  at: number;
  auto: boolean;
  preRestore: boolean;
}

/** Every `*.db` in `dir` (hidden and partial files left out), oldest first. */
export function listSnapshotFiles(dir: string): SnapshotFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // Missing (nothing yet) or not a directory at all.
    return [];
  }
  const out: SnapshotFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".db") || name.startsWith(".")) continue;
    const path = join(dir, name);
    let mtime: number;
    try {
      const st = statSync(path);
      if (!st.isFile()) continue;
      mtime = st.mtimeMs;
    } catch {
      continue;
    }
    out.push({
      name,
      path,
      at: timeOfName(name) ?? Math.round(mtime),
      auto: name.startsWith(AUTO_PREFIX),
      preRestore: name.startsWith(PRE_RESTORE_PREFIX),
    });
  }
  return out.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
}

/** The newest snapshot that is a backup (not a pre-restore file), or null. */
export function newestSnapshot(dir: string): SnapshotFile | null {
  const backups = listSnapshotFiles(dir).filter((s) => !s.preRestore);
  return backups[backups.length - 1] ?? null;
}

/** The manifest beside a snapshot (`auto-<iso>.json` for `auto-<iso>.db`). */
export function manifestPath(snapshotPath: string): string {
  return snapshotPath.replace(/\.db$/, ".json");
}

/** What `auto-<iso>.json` holds (contracts §31). */
export interface SnapshotManifest {
  file: string;
  /** ISO 8601, UTC. */
  created_at: string;
  instance_id: string;
  epoch: string;
  seq_high: number;
  schema_version: number;
  server_version: string;
  /** Hex SHA-256 of the `.db` file. */
  sha256: string;
  size: number;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Hashes the snapshot and writes its manifest next to it (temporary name, then renamed). */
export async function writeSnapshotManifest(
  snapshotPath: string,
  fields: Omit<SnapshotManifest, "file" | "sha256" | "size">,
): Promise<SnapshotManifest> {
  const manifest: SnapshotManifest = {
    file: basename(snapshotPath),
    created_at: fields.created_at,
    instance_id: fields.instance_id,
    epoch: fields.epoch,
    seq_high: fields.seq_high,
    schema_version: fields.schema_version,
    server_version: fields.server_version,
    sha256: await sha256File(snapshotPath),
    size: statSync(snapshotPath).size,
  };
  writeFileAtomic(manifestPath(snapshotPath), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * `VACUUM INTO` a temporary name next to the target, then rename: a snapshot never shows up half
 * written (the copier and "Restore" only ever see finished files).
 */
export function vacuumInto(vacuum: (path: string) => void, target: string): void {
  const partial = partialPath(target);
  rmSync(partial, { force: true });
  try {
    vacuum(partial);
    renameSync(partial, target);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}

/** Deletes the nightly snapshots (and their manifests) beyond the newest `keep`; returns their names. */
export function pruneAutoSnapshots(dir: string, keep = KEEP_AUTO): string[] {
  const autos = listSnapshotFiles(dir).filter((s) => s.auto);
  const removed: string[] = [];
  for (const s of autos.slice(0, Math.max(0, autos.length - keep))) {
    rmSync(s.path, { force: true });
    rmSync(manifestPath(s.path), { force: true });
    removed.push(s.name);
  }
  return removed;
}
