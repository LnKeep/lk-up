// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { authHeaders, CLIENT_HEADER, clearSessionToken, setSessionToken } from "./session.ts";
import { CLIENT_VERSION, clientOlderThan, compareSemver, parseSemver } from "./version.ts";

describe("CLIENT_VERSION (tails §7)", () => {
  it("is the repo VERSION file, injected by the Vite define", () => {
    const file = readFileSync(resolve(import.meta.dirname, "../../../../VERSION"), "utf8").trim();
    expect(CLIENT_VERSION).toBe(file);
    expect(CLIENT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("compares numeric major.minor.patch and ignores a pre-release", () => {
    expect(parseSemver("1.2.3")).toEqual([1, 2, 3]);
    expect(parseSemver("v1.2.3-beta.1")).toEqual([1, 2, 3]);
    expect(parseSemver("1.2")).toBeNull();
    expect(compareSemver("0.2.0", "0.3.0")).toBeLessThan(0);
    expect(compareSemver("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBe(0);
    expect(compareSemver("garbage", "1.0.0")).toBeGreaterThan(0);
    expect(clientOlderThan("99.0.0")).toBe(true);
    expect(clientOlderThan(CLIENT_VERSION)).toBe(false);
    expect(clientOlderThan("0.0.1")).toBe(false);
    expect(clientOlderThan("not a version")).toBe(false);
  });

  it("goes out as X-Lkup-Client with every request, signed in or not", () => {
    clearSessionToken();
    expect(authHeaders()).toEqual({ [CLIENT_HEADER]: CLIENT_VERSION });
    setSessionToken("tok");
    expect(authHeaders()).toEqual({
      [CLIENT_HEADER]: CLIENT_VERSION,
      Authorization: "Bearer tok",
    });
    clearSessionToken();
  });
});
