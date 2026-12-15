// Contracts §31: one copy at a time through `backups/.copy.lock` — the pid-file lock (Windows, and
// Node under vitest) and the `flock` of Bun on macOS/Linux, the macOS app's own lock.

import { spawn, spawnSync } from "node:child_process";
import { type EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { lockKind, pidAlive, tryCopyLock, tryPidLock } from "./lock.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-lock-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The pid of a process that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "0"]);
  if (typeof child.pid !== "number") throw new Error("no pid");
  return child.pid;
}

describe("pid-file lock", () => {
  it("is exclusive, holds the owner's pid, and is removed on release", async () => {
    const path = join(tempDir(), ".copy.lock");
    const release = await tryPidLock(path);
    expect(release).not.toBeNull();
    expect(readFileSync(path, "utf8")).toBe(`${process.pid}\n`);
    expect(await tryPidLock(path)).toBeNull();
    release?.();
    expect(existsSync(path)).toBe(false);
    const again = await tryPidLock(path);
    expect(again).not.toBeNull();
    again?.();
  });

  it("takes over a stale file: a dead pid, or no pid at all (the macOS app's empty file)", async () => {
    const dir = tempDir();
    const path = join(dir, ".copy.lock");
    const dead = deadPid();
    expect(pidAlive(dead)).toBe(false);
    writeFileSync(path, `${dead}\n`);
    const release = await tryPidLock(path);
    expect(release).not.toBeNull();
    release?.();
    writeFileSync(path, "");
    const second = await tryPidLock(path);
    expect(second).not.toBeNull();
    second?.();
    // A live owner (the test runner's parent) keeps it.
    writeFileSync(path, `${process.ppid}\n`);
    expect(await tryPidLock(path)).toBeNull();
    // Releasing a lock someone else took over leaves their file alone.
    rmSync(path);
    const mine = await tryPidLock(path);
    writeFileSync(path, `${process.ppid}\n`);
    mine?.();
    expect(readFileSync(path, "utf8")).toBe(`${process.ppid}\n`);
  });

  // Under Bun on macOS and Linux the copy lock is `flock` (the describe below); Node (the gate) and
  // Windows use the pid file.
  const flockRuntime =
    typeof Bun !== "undefined" && (process.platform === "darwin" || process.platform === "linux");
  it("is what the platform lock uses: the pid file on Node and Windows, flock under Bun on macOS/Linux", async () => {
    expect(await lockKind()).toBe(flockRuntime ? "flock" : "pidfile");
    const path = join(tempDir(), ".copy.lock");
    const release = await tryCopyLock(path);
    expect(await tryCopyLock(path)).toBeNull();
    release?.();
  });
});

const bunAvailable = spawnSync("bun", ["--version"]).status === 0;
const flockModule = fileURLToPath(new URL("./flock-bun.ts", import.meta.url));

function tryInBun(path: string): string {
  const res = spawnSync("bun", [
    "-e",
    `import { tryFlock } from ${JSON.stringify(flockModule)}; console.log(tryFlock(${JSON.stringify(path)}) ? "held" : "busy");`,
  ]);
  return res.stdout.toString().trim();
}

describe.skipIf(!bunAvailable || process.platform === "win32")("flock under Bun", () => {
  it("excludes another process until the holder exits, and never deletes the file", async () => {
    const path = join(tempDir(), ".copy.lock");
    const holder = spawn("bun", [
      "-e",
      `import { tryFlock } from ${JSON.stringify(flockModule)}; console.log(tryFlock(${JSON.stringify(path)}) ? "held" : "busy"); setTimeout(() => {}, 20000);`,
    ]);
    const first = await new Promise<string>((resolve) => {
      holder.stdout.on("data", (chunk: Buffer) => resolve(chunk.toString().trim()));
    });
    expect(first).toBe("held");
    expect(tryInBun(path)).toBe("busy");
    const exited = once(holder as unknown as EventEmitter, "exit");
    holder.kill();
    await exited;
    // The lock went with the process (a crash leaves no stale lock); the file stays.
    expect(tryInBun(path)).toBe("held");
    expect(existsSync(path)).toBe(true);
  });
});
