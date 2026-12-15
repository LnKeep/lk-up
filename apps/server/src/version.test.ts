import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readVersionFile, resolveVersion } from "./version.ts";

describe("version", () => {
  it("reads the repo-root VERSION file when running from source", () => {
    const expected = readFileSync(resolve(import.meta.dirname, "../../../VERSION"), "utf8").trim();
    expect(readVersionFile()).toBe(expected);
    expect(resolveVersion()).toBe(expected);
  });

  it("returns undefined when no VERSION file exists above the start directory", () => {
    expect(readVersionFile("/nonexistent/path/for/lkup")).toBeUndefined();
  });
});
