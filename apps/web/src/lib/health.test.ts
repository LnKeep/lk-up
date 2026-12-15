// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchHealth, onUpdateRequired, updateRequiredFor } from "./health.ts";
import { CLIENT_VERSION } from "./version.ts";

function healthResponse(extra: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      version: "0.3.0",
      schema_v: 1,
      instance_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      epoch: "E",
      fingerprint: "sha256:x",
      mode: "authority",
      ...extra,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("health min_client_version (tails §7)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("compares the server minimum with this app; a 0.2.0 server without the key is fine", () => {
    expect(updateRequiredFor({})).toBeNull();
    expect(updateRequiredFor({ min_client_version: "0.1.0" })).toBeNull();
    expect(updateRequiredFor({ min_client_version: CLIENT_VERSION })).toBeNull();
    expect(updateRequiredFor({ min_client_version: "99.0.0" })).toEqual({
      min_client_version: "99.0.0",
    });
    expect(updateRequiredFor({ min_client_version: "banana" })).toBeNull();
  });

  it("fetchHealth tells the listeners when the app is too old, and only then", async () => {
    const seen: string[] = [];
    const off = onUpdateRequired((u) => seen.push(u.min_client_version));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => healthResponse({ min_client_version: "0.0.1" })),
    );
    expect((await fetchHealth()).min_client_version).toBe("0.0.1");
    expect(seen).toEqual([]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => healthResponse({ min_client_version: "99.0.0" })),
    );
    await fetchHealth();
    expect(seen).toEqual(["99.0.0"]);
    off();
    await fetchHealth();
    expect(seen).toEqual(["99.0.0"]);
  });
});
