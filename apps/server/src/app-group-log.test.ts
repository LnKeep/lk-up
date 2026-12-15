import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ConsoleLike, installFileLogging, isServeInvocation } from "./app-group-log.ts";

const GROUP = "VZ69PZ34B9.net.linekeeper.up";

describe("installFileLogging", () => {
  let home: string;
  let logDir: string;
  let seen: string[];
  let fake: ConsoleLike;
  let originals: ConsoleLike;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "lkup-applog-"));
    logDir = join(home, "Library", "Group Containers", GROUP, "logs");
    seen = [];
    const spy =
      (name: string) =>
      (...args: unknown[]) => {
        seen.push(`${name}:${args.join(" ")}`);
      };
    fake = {
      log: spy("log"),
      info: spy("info"),
      debug: spy("debug"),
      warn: spy("warn"),
      error: spy("error"),
    };
    originals = { ...fake };
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const read = (name: string) => readFileSync(join(logDir, name), "utf8");

  it("does nothing when LKUP_APP_GROUP is unset or blank", () => {
    expect(installFileLogging({}, { home, console: fake })).toBeUndefined();
    expect(installFileLogging({ LKUP_APP_GROUP: "  " }, { home, console: fake })).toBeUndefined();
    expect(fake.log).toBe(originals.log);
    expect(existsSync(join(home, "Library"))).toBe(false);
  });

  it("routes log/info/debug to server.log and warn/error to server.err.log with util.format", () => {
    const logging = installFileLogging({ LKUP_APP_GROUP: GROUP }, { home, console: fake });
    expect(logging?.logDir).toBe(logDir);
    fake.log("[lkup] started %s on %d", "authority", 8420);
    fake.info("info", { a: 1 });
    fake.debug("debug line");
    fake.warn("warning %s", "x");
    fake.error(new Error("boom").message, 42);
    expect(read("server.log")).toBe(
      "[lkup] started authority on 8420\ninfo { a: 1 }\ndebug line\n",
    );
    expect(read("server.err.log")).toBe("warning x\nboom 42\n");
    // Nothing reached the original console.
    expect(seen).toEqual([]);
  });

  it("appends to files that already exist and keeps their content", () => {
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "server.log"), "earlier run\n");
    installFileLogging({ LKUP_APP_GROUP: GROUP }, { home, console: fake });
    fake.log("next run");
    expect(read("server.log")).toBe("earlier run\nnext run\n");
  });

  it("gives CliIo streams that write the same files", () => {
    const logging = installFileLogging({ LKUP_APP_GROUP: GROUP }, { home, console: fake });
    logging?.stdout.write("[lkup] data dir /x\n");
    logging?.stderr.write("[lkup] fatal: y\n");
    fake.log("after");
    expect(read("server.log")).toBe("[lkup] data dir /x\nafter\n");
    expect(read("server.err.log")).toBe("[lkup] fatal: y\n");
  });

  it("restore() puts the original methods back", () => {
    const logging = installFileLogging({ LKUP_APP_GROUP: GROUP }, { home, console: fake });
    logging?.restore();
    fake.log("to the console again");
    expect(seen).toEqual(["log:to the console again"]);
    expect(read("server.log")).toBe("");
  });

  it("keeps the normal console when the log directory cannot be created", () => {
    // A file where the group container directory should be: mkdir -p fails under it.
    mkdirSync(join(home, "Library"), { recursive: true });
    writeFileSync(join(home, "Library", "Group Containers"), "not a directory");
    expect(installFileLogging({ LKUP_APP_GROUP: GROUP }, { home, console: fake })).toBeUndefined();
    fake.log("still the console");
    expect(seen).toEqual(["log:still the console"]);
  });

  it("a write failure later is dropped, never thrown", () => {
    installFileLogging({ LKUP_APP_GROUP: GROUP }, { home, console: fake });
    rmSync(logDir, { recursive: true, force: true });
    expect(() => fake.log("nowhere to go")).not.toThrow();
    expect(() => fake.error("nowhere to go")).not.toThrow();
  });
});

describe("isServeInvocation", () => {
  it("is true for no command, serve and a bare option, as runCli decides", () => {
    expect(isServeInvocation([])).toBe(true);
    expect(isServeInvocation(["serve"])).toBe(true);
    expect(isServeInvocation(["serve", "--x"])).toBe(true);
    expect(isServeInvocation(["--data-dir", "/x"])).toBe(true);
  });

  it("is false for the other commands, --help and --version", () => {
    for (const argv of [
      ["status"],
      ["version"],
      ["backup"],
      ["--help"],
      ["-h"],
      ["--version"],
      ["-V"],
    ]) {
      expect(isServeInvocation(argv), argv.join(" ")).toBe(false);
    }
  });
});
