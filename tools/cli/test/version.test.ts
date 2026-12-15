import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveVersion } from "../src/version.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("resolveVersion", () => {
  it("reads the repo-root VERSION file regardless of cwd", () => {
    const expected = readFileSync(join(repoRoot, "VERSION"), "utf8").trim();
    expect(resolveVersion("/some/unrelated/directory")).toBe(expected);
  });

  it("never throws even for a nonsensical cwd", () => {
    expect(() => resolveVersion("")).not.toThrow();
  });
});
