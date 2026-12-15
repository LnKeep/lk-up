// Contracts §128.4 (review H1): a restore on the Bun driver, the production one. This file runs on
// Node with better-sqlite3 like the rest of the gate, whose `close()` is a real close; bun:sqlite
// keeps the connection alive while evicted statements wait for the GC, so only a process under
// `bun` sees the WAL a close leaves behind. The script does the work; this runs it.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SERVER_ROOT = resolve(__dirname, "..", "..");

describe("a restore under Bun (contracts §128.4, review H1)", () => {
  it("is not refused with 409 database_busy, restores the rows and keeps a pre-restore file with every row", () => {
    const run = spawnSync("bun", ["scripts/restore-under-bun.ts"], {
      cwd: SERVER_ROOT,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(`${run.stdout}\n${run.stderr}`).toContain("OK: restored under bun");
    expect(run.status).toBe(0);
  }, 150_000);
});
