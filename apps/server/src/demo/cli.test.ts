import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliIo } from "@lkup/cli";
import { afterEach, describe, expect, it } from "vitest";
import { runDemo } from "./cli.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function io(): { io: CliIo; out: () => string; err: () => string } {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: {
        write: (chunk: string) => {
          out += chunk;
        },
      },
      stderr: {
        write: (chunk: string) => {
          err += chunk;
        },
      },
      env: { LKUP_FIRST_INVITE: "AAAA-BBBB" },
      cwd: process.cwd(),
      platform: process.platform,
    },
    out: () => out,
    err: () => err,
  };
}

describe("lkup demo (contracts §33)", () => {
  it("creates a data directory, seeds it, prints the invites, and does nothing the second time", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "lkup-demo-")), "data");
    dirs.push(dir);
    const first = io();
    expect(await runDemo({ dataDir: dir }, first.io)).toBe(0);
    expect(first.out()).toContain("first admin invite: AAAA-BBBB");
    expect(first.out()).toMatch(/demo plant seeded: 152 assets, 12 locations, 9 people/);
    expect(first.out()).toMatch(
      /demo invite: Alex Admin \(admin, admin@riverside\.example\): [A-Z2-7]{4}-[A-Z2-7]{4}/,
    );
    expect(first.out()).toMatch(/demo invite: Ana Morales \(operator\): /);
    const again = io();
    expect(await runDemo({ dataDir: dir }, again.io)).toBe(0);
    expect(again.out()).toContain("already there");
  }, 30_000);

  it("refuses while a server runs on the data directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lkup-demo-"));
    dirs.push(dir);
    // The parent process stands in for a running server: alive, and not this process.
    writeFileSync(join(dir, "server.pid"), `${process.ppid}\n`);
    const run = io();
    expect(await runDemo({ dataDir: dir }, run.io)).toBe(1);
    expect(run.err()).toContain("the server is running");
  });
});
