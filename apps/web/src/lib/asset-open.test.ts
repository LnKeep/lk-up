import { describe, expect, it } from "vitest";
import { resolveScan } from "./asset-open.ts";
import type { AssetRow, LocationRow } from "./asset-tree.ts";

const ULID = "01J9ABCDEFGHJKMNPQRSTVWXYZ";
const OTHER = "01J9ZZZZZZZZZZZZZZZZZZZZZZ";
const HERE = "01M3E08H4A";

function asset(id: string, code: string | null): AssetRow {
  return { id, code, name: `Asset ${code ?? id}` } as unknown as AssetRow;
}

const ctx = { assets: [asset(ULID, "A-0042"), asset(OTHER, null)], instanceId: HERE };

const LINE = "01J9BCDEFGHJKMNPQRSTVWXYZ0";
function location(id: string, code: string | null): LocationRow {
  return { id, site_id: "s", parent_id: null, name: `Location ${code ?? id}`, code };
}
const withLocations = { ...ctx, locations: [location(LINE, "L-12")] };

describe("resolveScan", () => {
  it("opens a machine of this server on its page with from=scan, from the label or its id", () => {
    expect(resolveScan(`https://qr.linekeeper.net/a/${ULID}?s=${HERE}`, ctx)).toEqual({
      to: `/assets/${ULID}?from=scan`,
    });
    expect(resolveScan(`https://qr.linekeeper.net/a/${ULID}`, ctx)).toEqual({
      to: `/assets/${ULID}?from=scan`,
    });
    expect(resolveScan(ULID.toLowerCase(), ctx)).toEqual({ to: `/assets/${ULID}?from=scan` });
  });

  it("opens a typed code, any case, and names the code when it is unknown", () => {
    expect(resolveScan(" a-0042 ", ctx)).toEqual({ to: `/assets/${ULID}?from=scan` });
    expect(resolveScan("A-0099", ctx)).toEqual({
      error: { code: "not_found", assetCode: "A-0099" },
    });
  });

  it("tells a label of another server from one not synced yet", () => {
    const unknown = "01J9AAAAAAAAAAAAAAAAAAAAAA";
    expect(resolveScan(`https://qr.linekeeper.net/a/${unknown}?s=01OTHER`, ctx)).toEqual({
      error: { code: "other_instance" },
    });
    expect(resolveScan(`https://qr.linekeeper.net/a/${unknown}?s=${HERE}`, ctx)).toEqual({
      error: { code: "not_found", assetCode: null },
    });
    // The instance id still unknown on this device: not "another server" — maybe not synced yet.
    expect(
      resolveScan(`https://qr.linekeeper.net/a/${unknown}?s=01OTHER`, { ...ctx, instanceId: null }),
    ).toEqual({ error: { code: "not_found", assetCode: null } });
  });

  it("sends the plant and invite QR to /connect with the parsed QR", () => {
    const result = resolveScan(
      "lkup://connect?url=https%3A%2F%2F192.168.1.68%3A8434&id=01M3E08H4A&invite=ABCD-EFGH",
      ctx,
    );
    expect(result).toEqual({
      to: "/connect",
      state: {
        connectQr: {
          url: "https://192.168.1.68:8434",
          instanceId: "01M3E08H4A",
          invite: "ABCD-EFGH",
        },
      },
    });
  });

  it("opens a line or area label on the location's page with from=scan (contracts §39)", () => {
    expect(resolveScan(`https://qr.linekeeper.net/l/${LINE}?s=${HERE}`, withLocations)).toEqual({
      to: `/locations/${LINE}?from=scan`,
    });
    // a typed location code, any case; a code shared with an asset opens the asset
    expect(resolveScan(" l-12 ", withLocations)).toEqual({ to: `/locations/${LINE}?from=scan` });
    expect(resolveScan("a-0042", withLocations)).toEqual({ to: `/assets/${ULID}?from=scan` });
    // an unknown location label: its own error; another server's stays other_instance
    const unknown = "01J9AAAAAAAAAAAAAAAAAAAAAA";
    expect(resolveScan(`https://qr.linekeeper.net/l/${unknown}?s=${HERE}`, withLocations)).toEqual({
      error: { code: "location_not_found" },
    });
    expect(resolveScan(`https://qr.linekeeper.net/l/${unknown}?s=01OTHER`, withLocations)).toEqual({
      error: { code: "other_instance" },
    });
    // without locations in the context (an older caller) a location label is simply unknown
    expect(resolveScan(`https://qr.linekeeper.net/l/${LINE}?s=${HERE}`, ctx)).toEqual({
      error: { code: "location_not_found" },
    });
  });

  it("opens a part label or a typed part code on the part with from=scan; unknown ones say so (contracts §35)", () => {
    const PART = "01J9PARTAAAAAAAAAAAAAAAAAA";
    const withParts = { ...ctx, parts: [{ id: PART, code: "P-0042" }] };
    expect(resolveScan(`https://qr.linekeeper.net/p/${PART}?s=${HERE}`, withParts)).toEqual({
      to: `/parts/${PART}?from=scan`,
    });
    expect(resolveScan("p-0042", withParts)).toEqual({ to: `/parts/${PART}?from=scan` });
    // a machine code wins over a part code only when a machine has it
    expect(resolveScan("A-0042", withParts)).toEqual({ to: `/assets/${ULID}?from=scan` });
    expect(resolveScan("P-0099", withParts)).toEqual({
      error: { code: "not_found", assetCode: "P-0099" },
    });
    const unknown = "01J9PARTBBBBBBBBBBBBBBBBBB";
    expect(resolveScan(`https://qr.linekeeper.net/p/${unknown}?s=${HERE}`, withParts)).toEqual({
      error: { code: "part_not_found" },
    });
    expect(resolveScan(`https://qr.linekeeper.net/p/${unknown}?s=01OTHER`, withParts)).toEqual({
      error: { code: "other_instance" },
    });
    // a screen without parts in its context still recognises the label as a part's
    expect(resolveScan(`https://qr.linekeeper.net/p/${PART}?s=${HERE}`, ctx)).toEqual({
      error: { code: "part_not_found" },
    });
  });

  it("a merged duplicate's label opens the part it was merged into; its code is never typed into it (contracts §94.2)", () => {
    const KEPT = "01J9PARTAAAAAAAAAAAAAAAAAA";
    const DUP = "01J9PARTCCCCCCCCCCCCCCCCCC";
    const withParts = {
      ...ctx,
      parts: [
        { id: KEPT, code: "P-0042" },
        { id: DUP, code: "P-0043", merged_into: KEPT },
      ],
    };
    expect(resolveScan(`https://qr.linekeeper.net/p/${DUP}?s=${HERE}`, withParts)).toEqual({
      to: `/parts/${KEPT}?from=scan`,
    });
    expect(resolveScan("P-0043", withParts)).toEqual({
      error: { code: "not_found", assetCode: "P-0043" },
    });
  });

  it("says the module is off for a part label or a typed part code while Parts is off (contracts §45)", () => {
    const PART = "01J9PARTAAAAAAAAAAAAAAAAAA";
    const off = { ...ctx, parts: [{ id: PART, code: "P-0042" }], partsEnabled: false };
    expect(resolveScan(`https://qr.linekeeper.net/p/${PART}?s=${HERE}`, off)).toEqual({
      error: { code: "parts_off" },
    });
    expect(resolveScan("P-0042", off)).toEqual({ error: { code: "parts_off" } });
    // machines and locations are untouched, and an unknown code is still unknown
    expect(resolveScan("A-0042", off)).toEqual({ to: `/assets/${ULID}?from=scan` });
    expect(resolveScan("P-0099", off)).toEqual({
      error: { code: "not_found", assetCode: "P-0099" },
    });
    expect(resolveScan("P-0042", { ...off, partsEnabled: true })).toEqual({
      to: `/parts/${PART}?from=scan`,
    });
  });

  it("refuses what is neither", () => {
    expect(resolveScan("https://linekeeper.net/up", ctx)).toEqual({ error: { code: "not_label" } });
    expect(resolveScan("lkup://nonsense", ctx)).toEqual({ error: { code: "not_label" } });
    expect(resolveScan("", ctx)).toEqual({ error: { code: "not_label" } });
    expect(resolveScan("two\nlines", ctx)).toEqual({ error: { code: "not_label" } });
  });
});
