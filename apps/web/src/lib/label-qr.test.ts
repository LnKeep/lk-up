import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatAssetQr } from "./asset-qr.ts";
import type { AssetRow, LocationRow } from "./asset-tree.ts";
import {
  formatLocationQr,
  LOCATION_QR_BASE,
  parseLabelQr,
  resolveLabelTarget,
} from "./label-qr.ts";

const ASSET = "01J9Z3M4Q8R2T6V0W5X7Y9ZA1B";
const LOCATION = "01J9Z3M4Q8R2T6V0W5X7Y9ZK0C";
const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const OTHER = "01J9Z3M4Q8R2T6V0W5X7Y9Z0TH";

const crockford = fc.constantFrom(..."0123456789ABCDEFGHJKMNPQRSTVWXYZ".split(""));
const ulid = fc.string({ unit: crockford, minLength: 26, maxLength: 26 });

function asset(id: string, code: string | null): AssetRow {
  return {
    id,
    site_id: "s",
    location_id: null,
    parent_id: null,
    name: `Asset ${code ?? id}`,
    code,
    kind: "machine",
    status: "operational",
    criticality: null,
    manufacturer: null,
    model: null,
    serial: null,
    photo_blob_sha: null,
  };
}

function location(id: string, code: string | null): LocationRow {
  return { id, site_id: "s", parent_id: null, name: `Location ${code ?? id}`, code };
}

describe("location labels (contracts §39)", () => {
  it("formats the qr.linekeeper.net /l/ URL with the instance id", () => {
    expect(formatLocationQr(LOCATION, INSTANCE)).toBe(
      `https://qr.linekeeper.net/l/${LOCATION}?s=${INSTANCE}`,
    );
    expect(LOCATION_QR_BASE).toBe("https://qr.linekeeper.net/l/");
  });

  it("parses a location label, an asset label, a bare ULID and a typed code", () => {
    expect(parseLabelQr(formatLocationQr(LOCATION, INSTANCE))).toEqual({
      kind: "location",
      id: LOCATION,
      instance_id: INSTANCE,
    });
    expect(parseLabelQr(`  HTTP://QR.LineKeeper.net/l/${LOCATION.toLowerCase()}/ \n`)).toEqual({
      kind: "location",
      id: LOCATION,
      instance_id: null,
    });
    expect(parseLabelQr(formatAssetQr(ASSET, INSTANCE))).toEqual({
      kind: "asset",
      id: ASSET,
      instance_id: INSTANCE,
    });
    expect(parseLabelQr(ASSET)).toEqual({ kind: "asset", id: ASSET, instance_id: null });
    expect(parseLabelQr(" L-12 ")).toEqual({ code: "L-12" });
    expect(parseLabelQr("A-0042")).toEqual({ code: "A-0042" });
  });

  it("refuses other hosts, other paths, broken ids and long texts", () => {
    expect(parseLabelQr("")).toBeNull();
    expect(parseLabelQr(`https://example.com/l/${LOCATION}`)).toBeNull();
    expect(parseLabelQr("https://qr.linekeeper.net/l/not-an-id")).toBeNull();
    expect(parseLabelQr(`https://qr.linekeeper.net/x/${LOCATION}`)).toBeNull();
    expect(parseLabelQr(`https://qr.linekeeper.net/l/${LOCATION}/more`)).toBeNull();
    expect(parseLabelQr("lkup://connect?url=https://10.0.0.2:8420")).toBeNull();
    expect(parseLabelQr("x".repeat(65))).toBeNull();
    expect(parseLabelQr("two\nlines")).toBeNull();
  });

  it("round-trips any location id and instance id (property)", () => {
    fc.assert(
      fc.property(ulid, ulid, (id, instance) => {
        expect(parseLabelQr(formatLocationQr(id, instance))).toEqual({
          kind: "location",
          id,
          instance_id: instance,
        });
        expect(parseLabelQr(formatAssetQr(id, instance))).toEqual({
          kind: "asset",
          id,
          instance_id: instance,
        });
      }),
    );
  });

  it("resolves through the replica: ids by kind, codes assets first, any case", () => {
    const assets = [asset(ASSET, "A-0042"), asset("01J9Z3M4Q8R2T6V0W5X7Y9ZA2C", "SHARED")];
    const locations = [
      location(LOCATION, "L-12"),
      location("01J9Z3M4Q8R2T6V0W5X7Y9ZK1D", "shared"),
    ];
    expect(
      resolveLabelTarget(
        { kind: "location", id: LOCATION, instance_id: INSTANCE },
        assets,
        locations,
        INSTANCE,
      ),
    ).toEqual({ kind: "location", id: LOCATION });
    expect(
      resolveLabelTarget(
        { kind: "asset", id: ASSET, instance_id: null },
        assets,
        locations,
        INSTANCE,
      ),
    ).toEqual({ kind: "asset", id: ASSET });
    // a bare ULID (no kind on the label) may name a location
    expect(
      resolveLabelTarget(
        { kind: "asset", id: LOCATION, instance_id: null },
        assets,
        locations,
        INSTANCE,
      ),
    ).toEqual({ kind: "location", id: LOCATION });
    expect(resolveLabelTarget({ code: "a-0042" }, assets, locations, INSTANCE)).toEqual({
      kind: "asset",
      id: ASSET,
    });
    expect(resolveLabelTarget({ code: "l-12" }, assets, locations, INSTANCE)).toEqual({
      kind: "location",
      id: LOCATION,
    });
    // the same code on an asset and a location: the asset wins
    expect(resolveLabelTarget({ code: "Shared" }, assets, locations, INSTANCE)).toEqual({
      kind: "asset",
      id: "01J9Z3M4Q8R2T6V0W5X7Y9ZA2C",
    });
    expect(resolveLabelTarget({ code: "ZZ-9" }, assets, locations, INSTANCE)).toEqual({
      kind: "not_found",
      code: "ZZ-9",
    });
  });

  it("names another server's label and an unknown id", () => {
    const assets = [asset(ASSET, "A-0042")];
    const locations = [location(LOCATION, "L-12")];
    expect(
      resolveLabelTarget(
        { kind: "location", id: "01J9Z3M4Q8R2T6V0W5X7Y9ZK9Z", instance_id: OTHER },
        assets,
        locations,
        INSTANCE,
      ),
    ).toEqual({ kind: "other_instance" });
    expect(
      resolveLabelTarget(
        { kind: "location", id: "01J9Z3M4Q8R2T6V0W5X7Y9ZK9Z", instance_id: INSTANCE },
        assets,
        locations,
        INSTANCE,
      ),
    ).toEqual({ kind: "not_found", code: null });
  });
});
