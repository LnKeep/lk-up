// `flock(2)` through bun:ffi (contracts §31): the lock the macOS app's copier takes on
// `backups/.copy.lock`, so the server, the `lkup backup` command and the app never copy at the
// same time. Loaded only under Bun on macOS and Linux (see lock.ts); vitest runs on Node and
// never imports this file.

import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

// The same values on Darwin and Linux (<sys/file.h>).
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

const LIBC: Record<string, readonly string[]> = {
  darwin: ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"],
  linux: ["libc.so.6", "libc.so"],
};

type Flock = (fd: number, operation: number) => number;

function loadFlock(): Flock | null {
  for (const name of LIBC[process.platform] ?? []) {
    try {
      const lib = dlopen(name, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });
      return (fd, operation) => lib.symbols.flock(fd, operation) as number;
    } catch {
      // Try the next name (musl, an unusual layout).
    }
  }
  return null;
}

const flock = loadFlock();

/** Whether `flock` could be loaded here; false sends the caller to the pid lock. */
export const available = flock !== null;

/**
 * A non-blocking exclusive `flock` on `path` (created when missing, never deleted: the macOS app
 * keeps the same file). Returns the release function, or null when another process holds it.
 */
export function tryFlock(path: string): (() => void) | null {
  if (!flock) throw new Error("flock is not available");
  const fd = openSync(path, "a");
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    return null;
  }
  return () => {
    flock(fd, LOCK_UN);
    closeSync(fd);
  };
}
