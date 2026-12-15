import fc from "fast-check";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  clientVersionGate,
  compareSemver,
  IMPLIED_CLIENT_VERSION,
  isSemver,
  MIN_CLIENT_VERSION,
  parseSemver,
} from "./client-version.ts";

describe("parseSemver / compareSemver", () => {
  it("reads major.minor.patch and ignores pre-release and build metadata", () => {
    expect(parseSemver("1.2.3")).toEqual([1, 2, 3]);
    expect(parseSemver("0.3.0-beta.1")).toEqual([0, 3, 0]);
    expect(parseSemver("0.3.0-rc.2+build.7")).toEqual([0, 3, 0]);
    expect(parseSemver(" 10.20.30 ")).toEqual([10, 20, 30]);
    for (const bad of ["", "v1.2.3", "1.2", "1.2.3.4", "01.2.3", "1.2.x", "dev", "1.2.3 beta"]) {
      expect(parseSemver(bad), bad).toBeNull();
      expect(isSemver(bad), bad).toBe(false);
    }
    expect(MIN_CLIENT_VERSION).toBe("0.2.0");
    expect(IMPLIED_CLIENT_VERSION).toBe("0.2.0");
  });

  it("compares numerically, field by field", () => {
    expect(compareSemver("0.2.0", "0.2.0")).toBe(0);
    expect(compareSemver("0.2.0-beta.1", "0.2.0")).toBe(0);
    expect(compareSemver("0.10.0", "0.9.0")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0", "0.99.99")).toBeGreaterThan(0);
    expect(compareSemver("0.2.1", "0.2.0")).toBeGreaterThan(0);
    expect(compareSemver("0.1.9", "0.2.0")).toBeLessThan(0);
    expect(() => compareSemver("nope", "0.2.0")).toThrow(TypeError);
    expect(() => compareSemver("0.2.0", "")).toThrow(TypeError);
  });

  it("agrees with tuple order for random versions", () => {
    const part = fc.integer({ min: 0, max: 999 });
    const version = fc.tuple(part, part, part);
    fc.assert(
      fc.property(version, version, (a, b) => {
        const expected = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
        const actual = compareSemver(a.join("."), b.join("."));
        expect(Math.sign(actual)).toBe(Math.sign(expected));
      }),
    );
  });
});

describe("clientVersionGate", () => {
  function appWith(min: string, query = false): Hono {
    const app = new Hono();
    app.get("/x", clientVersionGate(min, { query }), (c) => c.json({ ok: true }));
    return app;
  }

  it("lets a missing header through as 0.2.0 and refuses older clients with 426", async () => {
    const app = appWith("0.2.0");
    expect((await app.request("/x")).status).toBe(200);
    expect((await app.request("/x", { headers: { "X-Lkup-Client": "0.2.0" } })).status).toBe(200);
    expect((await app.request("/x", { headers: { "x-lkup-client": "0.3.0-beta.1" } })).status).toBe(
      200,
    );
    const old = await app.request("/x", { headers: { "X-Lkup-Client": "0.1.9" } });
    expect(old.status).toBe(426);
    expect(await old.json()).toEqual({
      error: "client_too_old",
      min_client_version: "0.2.0",
      client_version: "0.1.9",
    });
    const raised = appWith("0.3.0");
    expect((await raised.request("/x")).status).toBe(426);
    expect((await raised.request("/x", { headers: { "X-Lkup-Client": "0.3.0" } })).status).toBe(
      200,
    );
  });

  it("answers 400 to a malformed version and reads ?v= only where allowed", async () => {
    const app = appWith("0.2.0");
    const bad = await app.request("/x", { headers: { "X-Lkup-Client": "dev" } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid");
    // Without the query option `v` is ignored (a plain route reads the header only).
    expect((await app.request("/x?v=0.1.0")).status).toBe(200);
    const socket = appWith("0.2.0", true);
    expect((await socket.request("/x?v=0.1.0")).status).toBe(426);
    expect((await socket.request("/x?v=0.2.0")).status).toBe(200);
    // The header wins over the query when both are present.
    expect(
      (await socket.request("/x?v=0.1.0", { headers: { "X-Lkup-Client": "0.2.0" } })).status,
    ).toBe(200);
    expect(() => clientVersionGate("latest")).toThrow(TypeError);
  });
});
