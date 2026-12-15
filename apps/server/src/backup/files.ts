// File helpers of the backups (contracts §31): every file is written under a temporary name next
// to its target and renamed into place, so a copy cut off by an unplugged disk or a crash never
// looks complete. The temporary name is the macOS app's (`.<name>.partial`): both leave the same
// traces in a copy folder.

import {
  chmodSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** `<dir>/.<name>.partial` beside `target`. */
export function partialPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.partial`);
}

/** Write-then-rename; `mode` is best effort (Windows has no POSIX modes). */
export function writeFileAtomic(path: string, content: string | Uint8Array, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const partial = partialPath(path);
  writeFileSync(partial, content, mode === undefined ? undefined : { mode });
  if (mode !== undefined) {
    try {
      chmodSync(partial, mode);
    } catch {
      // Windows: the ACLs of the folder apply.
    }
  }
  replaceSync(partial, path);
}

function replaceSync(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    // Some Windows filesystems (network shares) refuse to rename over an existing file.
    if (!isCode(err, "EPERM") && !isCode(err, "EEXIST") && !isCode(err, "EACCES")) throw err;
    rmSync(to, { force: true });
    renameSync(from, to);
  }
}

async function replace(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if (!isCode(err, "EPERM") && !isCode(err, "EEXIST") && !isCode(err, "EACCES")) throw err;
    await rm(to, { force: true });
    await rename(from, to);
  }
}

/** Copies `source` to `.<name>.partial` beside `target`, then renames; returns the bytes copied. */
export async function copyFileAtomic(source: string, target: string): Promise<number> {
  await mkdir(dirname(target), { recursive: true });
  const partial = partialPath(target);
  await rm(partial, { force: true });
  try {
    await copyFile(source, partial);
    await replace(partial, target);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
  return (await stat(target)).size;
}

/** Runs `write(partial)` (for example `VACUUM INTO`), then renames the result onto `target`. */
export async function produceAtomic(
  target: string,
  write: (partial: string) => void | Promise<void>,
): Promise<number> {
  await mkdir(dirname(target), { recursive: true });
  const partial = partialPath(target);
  await rm(partial, { force: true });
  try {
    await write(partial);
    await replace(partial, target);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
  return (await stat(target)).size;
}

/** Paths of the regular files under `root`, relative with `/`, hidden ones skipped; sorted. */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), relative);
      else if (entry.isFile()) out.push(relative);
    }
  };
  walk(root, "");
  return out.sort();
}

/** The size of a file, or null when it does not exist. */
export function sizeOf(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/** The mtime of a file in ms, or null when it does not exist. */
export function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

export function isCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}
