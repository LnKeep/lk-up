// `lkup serve` refuses a data directory another server runs on, before anything is opened
// (contracts §128.4, review N3). `process.ppid` is the live "other" process, as in the CLI tests.

import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  otherServerPid,
  PID_FILE,
  refuseIfServerRuns,
  removePidFile,
  writePidFile,
} from "./pidfile.ts";

const dirs: string[] = [];
function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-pidfile-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("one server per data directory", () => {
  it("refuses while server.pid names a live process, and says how to get out", () => {
    const dir = dataDir();
    writeFileSync(join(dir, PID_FILE), `${process.ppid}\n`);
    expect(otherServerPid(dir)).toBe(process.ppid);
    expect(() => refuseIfServerRuns(dir)).toThrow(`another server (pid ${process.ppid})`);
    try {
      refuseIfServerRuns(dir);
    } catch (err) {
      const text = String(err);
      // names the directory and the file, and what to do when the process is not LineKeeper Up
      expect(text).toContain(dir);
      expect(text).toContain(join(dir, PID_FILE));
      expect(text).toContain("is not LineKeeper Up");
      expect(text).toContain("delete");
    }
    // nothing but the pid file was touched
    expect(readdirSync(dir)).toEqual([PID_FILE]);
  });

  it("lets a start through when there is no file, it names this process, or its process is gone", () => {
    const dir = dataDir();
    expect(() => refuseIfServerRuns(dir)).not.toThrow();
    writePidFile(dir);
    expect(() => refuseIfServerRuns(dir)).not.toThrow();
    removePidFile(dir);
    // a number no process has
    writeFileSync(join(dir, PID_FILE), "2147483646\n");
    expect(() => refuseIfServerRuns(dir)).not.toThrow();
    writeFileSync(join(dir, PID_FILE), "not a pid\n");
    expect(() => refuseIfServerRuns(dir)).not.toThrow();
  });

  it("ignores a file from before the machine booted: its number may belong to anything now", () => {
    const dir = dataDir();
    const file = join(dir, PID_FILE);
    writeFileSync(file, `${process.ppid}\n`);
    utimesSync(file, new Date(0), new Date(0));
    expect(otherServerPid(dir)).toBeNull();
    expect(() => refuseIfServerRuns(dir)).not.toThrow();
  });
});
