// One copy at a time (contracts §31): `backups/.copy.lock` in the data directory, the lock file
// of the macOS app's copier. Under Bun on macOS and Linux it is a real `flock` (bun:ffi), the
// very lock the app takes, and it goes away with the process however it ends. Elsewhere (Windows,
// or Node under vitest) it is an exclusive-create lock file holding the owner's pid: an existing
// file whose pid is not running (a crash) is stale and taken over. Every copier of one platform
// uses the same kind, so the two kinds never meet on one data directory.

import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isCode } from "./files.ts";

export const COPY_LOCK = ".copy.lock";

/** `<dataDir>/backups/.copy.lock`. */
export function copyLockPath(dataDir: string): string {
  return join(dataDir, "backups", COPY_LOCK);
}

/** Takes the lock without waiting: the release function, or null when someone else holds it. */
export type TryLock = (path: string) => Promise<(() => void) | null>;

export type LockKind = "flock" | "pidfile";

let flockModule: Promise<typeof import("./flock-bun.ts") | null> | null = null;

async function loadFlock(): Promise<typeof import("./flock-bun.ts") | null> {
  if (
    typeof Bun === "undefined" ||
    (process.platform !== "darwin" && process.platform !== "linux")
  ) {
    return null;
  }
  flockModule ??= import("./flock-bun.ts").then(
    (m) => (m.available ? m : null),
    () => null,
  );
  return flockModule;
}

/** Which kind of lock `tryCopyLock` uses in this process. */
export async function lockKind(): Promise<LockKind> {
  return (await loadFlock()) ? "flock" : "pidfile";
}

/** The platform's lock: `flock` where it can be had, else the pid file. */
export const tryCopyLock: TryLock = async (path) => {
  const flock = await loadFlock();
  return flock ? flock.tryFlock(path) : tryPidLock(path);
};

/** Whether a process with this pid exists (EPERM: it does, it belongs to another user). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isCode(err, "EPERM");
  }
}

/**
 * The exclusive-create lock: `path` is created with O_EXCL and holds `<pid>\n`. A file that holds
 * no pid, or the pid of a process that no longer runs, is removed and the create is tried again.
 */
export async function tryPidLock(path: string, alive = pidAlive): Promise<(() => void) | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, "wx");
    } catch (err) {
      if (!isCode(err, "EEXIST")) throw err;
      let owner = Number.NaN;
      try {
        owner = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
      } catch {
        // Removed meanwhile: try again.
      }
      if (Number.isInteger(owner) && alive(owner)) return null;
      rmSync(path, { force: true });
      continue;
    }
    writeSync(fd, `${process.pid}\n`);
    closeSync(fd);
    return () => {
      try {
        if (readFileSync(path, "utf8").trim() === String(process.pid))
          rmSync(path, { force: true });
      } catch {
        // Already gone.
      }
    };
  }
  return null;
}
