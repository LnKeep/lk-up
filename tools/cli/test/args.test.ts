import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";

describe("parseArgs", () => {
  it("collects positionals", () => {
    const parsed = parseArgs(["foo", "bar"]);
    expect(parsed.positionals).toEqual(["foo", "bar"]);
    expect(parsed.unknown).toEqual([]);
  });

  it("parses '--flag value' pairs", () => {
    const parsed = parseArgs(["--to", "/tmp/out"], { valueFlags: ["--to"] });
    expect(parsed.flags.get("--to")).toBe("/tmp/out");
    expect(parsed.positionals).toEqual([]);
  });

  it("parses '--flag=value' pairs", () => {
    const parsed = parseArgs(["--to=/tmp/out"], { valueFlags: ["--to"] });
    expect(parsed.flags.get("--to")).toBe("/tmp/out");
  });

  it("parses boolean flags", () => {
    const parsed = parseArgs(["--dry-run"], { booleanFlags: ["--dry-run"] });
    expect(parsed.flags.get("--dry-run")).toBe(true);
  });

  it("always recognizes --help and -h as booleans", () => {
    expect(parseArgs(["--help"]).flags.get("--help")).toBe(true);
    expect(parseArgs(["-h"]).flags.get("-h")).toBe(true);
  });

  it("puts an undeclared flag in unknown, not positionals", () => {
    const parsed = parseArgs(["--bogus"]);
    expect(parsed.unknown).toEqual(["--bogus"]);
    expect(parsed.positionals).toEqual([]);
  });

  it("treats a value flag with nothing after it as unknown", () => {
    const parsed = parseArgs(["--to"], { valueFlags: ["--to"] });
    expect(parsed.unknown).toEqual(["--to"]);
    expect(parsed.flags.has("--to")).toBe(false);
  });

  it("keeps a lone '-' as a positional (e.g. stdin convention)", () => {
    const parsed = parseArgs(["-"]);
    expect(parsed.positionals).toEqual(["-"]);
    expect(parsed.unknown).toEqual([]);
  });

  it("mixes positionals, value flags and booleans in any order", () => {
    const parsed = parseArgs(["restore.snap", "--journal", "/j", "--dry-run"], {
      valueFlags: ["--journal"],
      booleanFlags: ["--dry-run"],
    });
    expect(parsed.positionals).toEqual(["restore.snap"]);
    expect(parsed.flags.get("--journal")).toBe("/j");
    expect(parsed.flags.get("--dry-run")).toBe(true);
  });
});
