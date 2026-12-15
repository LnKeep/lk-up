import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ASSET_QR_BASE, codeKey, formatAssetQr, parseAssetQr } from "./asset-qr.ts";

const ID = "01J9Z3M4Q8R2T6V0W5X7Y9ZA1B";
const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";

describe("asset QR (plan 5.8, contracts §21)", () => {
  it("formats the qr.linekeeper.net URL with the instance id", () => {
    expect(formatAssetQr(ID, INSTANCE)).toBe(`https://qr.linekeeper.net/a/${ID}?s=${INSTANCE}`);
    expect(ASSET_QR_BASE).toBe("https://qr.linekeeper.net/a/");
  });

  it("parses what it formats, with or without the instance, any host case, http too", () => {
    expect(parseAssetQr(formatAssetQr(ID, INSTANCE))).toEqual({ id: ID, instance_id: INSTANCE });
    expect(parseAssetQr(`https://qr.linekeeper.net/a/${ID}`)).toEqual({
      id: ID,
      instance_id: null,
    });
    expect(
      parseAssetQr(`  HTTP://QR.LineKeeper.net/a/${ID.toLowerCase()}/?s=${INSTANCE}\n`),
    ).toEqual({
      id: ID,
      instance_id: INSTANCE,
    });
  });

  it("takes a bare ULID as an id and a short text as a code", () => {
    expect(parseAssetQr(ID)).toEqual({ id: ID, instance_id: null });
    expect(parseAssetQr(" A-0042 ")).toEqual({ code: "A-0042" });
    expect(parseAssetQr("Press 7")).toEqual({ code: "Press 7" });
  });

  it("refuses other URLs, other schemes, broken ids, empty and long texts", () => {
    expect(parseAssetQr("")).toBeNull();
    expect(parseAssetQr("   ")).toBeNull();
    expect(parseAssetQr(`https://example.com/a/${ID}`)).toBeNull();
    expect(parseAssetQr("https://qr.linekeeper.net/a/not-an-id")).toBeNull();
    expect(parseAssetQr(`https://qr.linekeeper.net/b/${ID}`)).toBeNull();
    expect(parseAssetQr(`lkup://connect?url=https://10.0.0.2:8420`)).toBeNull();
    expect(parseAssetQr("x".repeat(65))).toBeNull();
    expect(parseAssetQr("two\nlines")).toBeNull();
  });

  it("round-trips any ULID and instance id (property)", () => {
    const crockford = fc.constantFrom(..."0123456789ABCDEFGHJKMNPQRSTVWXYZ".split(""));
    const ulid = fc.string({ unit: crockford, minLength: 26, maxLength: 26 });
    fc.assert(
      fc.property(ulid, ulid, (id, instance) => {
        expect(parseAssetQr(formatAssetQr(id, instance))).toEqual({ id, instance_id: instance });
      }),
    );
  });

  it("compares codes without case or edge spaces", () => {
    expect(codeKey(" a-0042 ")).toBe(codeKey("A-0042"));
  });
});
