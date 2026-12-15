// The demo plant's typed checklist and meters (contracts §38): the content points at things that
// exist, and the sealing plate photos are valid, deterministic PNGs.

import { describe, expect, it } from "vitest";
import { DEMO_METER_READER, DEMO_METERS, DEMO_SEALER_CHECK, tinyPng } from "./checklists-meters.ts";
import { DEMO_ASSETS, DEMO_PEOPLE, DEMO_PM } from "./content.ts";

describe("demo typed checklist and meters (contracts §38)", () => {
  it("points only at things that exist, with distinct keys and item ids", () => {
    const assets = new Set(DEMO_ASSETS.map((a) => a.key));
    const people = new Set(DEMO_PEOPLE.map((p) => p.key));
    expect(assets.has(DEMO_SEALER_CHECK.asset)).toBe(true);
    expect(people.has(DEMO_SEALER_CHECK.assignee)).toBe(true);
    expect(people.has(DEMO_METER_READER)).toBe(true);
    expect(DEMO_PM.some((pm) => pm.key === DEMO_SEALER_CHECK.key)).toBe(false);
    const ids = DEMO_SEALER_CHECK.checklist.map((i) => i.id);
    expect(new Set(ids).size).toBe(8);
    expect(ids).toContain(DEMO_SEALER_CHECK.out_of_limits.item);
    const kinds = DEMO_SEALER_CHECK.checklist.map((i) => i.kind);
    expect(kinds.filter((k) => k === "number")).toHaveLength(2);
    expect(kinds.filter((k) => k === "photo")).toHaveLength(1);
    expect(kinds.filter((k) => k === "pass_fail")).toHaveLength(5);
    for (const m of DEMO_METERS) expect(assets.has(m.asset), m.key).toBe(true);
    expect(new Set(DEMO_METERS.map((m) => m.key)).size).toBe(DEMO_METERS.length);
  });

  it("writes a valid PNG: the signature, an RGB IHDR, a stored zlib block, the same bytes every time", () => {
    const a = tinyPng(24, [96, 100, 104]);
    const b = tinyPng(24, [96, 100, 104]);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect([...a.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(a.buffer, a.byteOffset, a.byteLength);
    expect(view.getUint32(8)).toBe(13); // IHDR length
    expect(new TextDecoder().decode(a.slice(12, 16))).toBe("IHDR");
    expect(view.getUint32(16)).toBe(24); // width
    expect(view.getUint32(20)).toBe(24); // height
    expect(a[24]).toBe(8); // bit depth
    expect(a[25]).toBe(2); // RGB
    const idatLen = view.getUint32(33);
    expect(new TextDecoder().decode(a.slice(37, 41))).toBe("IDAT");
    // zlib header 78 01, a final stored block of 24 × (1 + 72) bytes
    expect([a[41], a[42], a[43]]).toEqual([0x78, 0x01, 0x01]);
    expect(idatLen).toBe(2 + 5 + 24 * 73 + 4);
    expect(new TextDecoder().decode(a.slice(a.byteLength - 8, a.byteLength - 4))).toBe("IEND");
    expect(Buffer.from(tinyPng(24, [82, 88, 96])).equals(Buffer.from(a))).toBe(false);
  });
});
