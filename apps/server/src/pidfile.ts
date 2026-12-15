// `server.pid` in the data directory (contracts §31): written by `lkup serve` once the database is
// open, removed when it stops. `lkup restore-keys` refuses to swap the keys under a running server;
// a file left by a crash names a process that no longer runs and is ignored.

import { readFileSync, rmSync, statSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./backup/files.ts";
import { pidAlive } from "./backup/lock.ts";

export const PID_FILE = "server.pid";

export function writePidFile(dataDir: string): void {
  writeFileAtomic(join(dataDir, PID_FILE), `${process.pid}\n`);
}

/** Removes the file when it still names this process. */
export function removePidFile(dataDir: string): void {
  const path = join(dataDir, PID_FILE);
  try {
    if (readFileSync(path, "utf8").trim() === String(process.pid)) rmSync(path, { force: true });
  } catch {
    // Already gone.
  }
}

/** The pid of a server running on this data directory, or null. */
export function runningServerPid(dataDir: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(join(dataDir, PID_FILE), "utf8").trim(), 10);
    return pid !== process.pid && pidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * The pid of another server process that runs on this data directory, or null. A `server.pid`
 * written before the machine booted is a leftover whose number another process may have taken.
 */
export function otherServerPid(dataDir: string): number | null {
  const pid = runningServerPid(dataDir);
  if (pid === null) return null;
  try {
    const bootedAt = Date.now() - uptime() * 1000;
    if (statSync(join(dataDir, PID_FILE)).mtimeMs < bootedAt) return null;
  } catch {
    return null;
  }
  return pid;
}

/**
 * Called first by `lkup serve`, before anything in the data directory is opened or written: a
 * second server on the same directory would open the same database, start a second journal exporter
 * and race the first one for the files (on Windows it cannot even replace them). The message names
 * the file, because `server.pid` can also be a leftover whose number another program took after a
 * crash; then deleting it is the way out (contracts §128.4, review N3).
 */
export function refuseIfServerRuns(dataDir: string): void {
  const pid = otherServerPid(dataDir);
  if (pid === null) return;
  throw new Error(
    `another server (pid ${pid}) is running on ${dataDir}: stop it first, or give this one another data directory (LKUP_DATA_DIR). If process ${pid} is not LineKeeper Up (a leftover after a crash, its number reused), delete ${join(dataDir, PID_FILE)} and start again`,
  );
}
