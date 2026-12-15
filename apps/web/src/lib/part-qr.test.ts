import { describe, expect, it } from "vitest";
import { formatPartQr, isPartQrUrl, PART_QR_BASE, parsePartQr } from "./part-qr.ts";

const ID = "01J9ABCDEFGHJKMNPQRSTVWXYZ";
const HERE = "01M3E08H4A0000000000000000";

describe("part label QR (contracts §35)", () => {
  it("formats https://qr.linekeeper.net/p/<id>?s=<instance> and parses it back", () => {
    const text = formatPartQr(ID, HERE);
    expect(text).toBe(`${PART_QR_BASE}${ID}?s=${HERE}`);
    expect(parsePartQr(text)).toEqual({ id: ID, instance_id: HERE });
    expect(isPartQrUrl(text)).toBe(true);
    expect(parsePartQr(`HTTP://QR.LINEKEEPER.NET/p/${ID.toLowerCase()}/`)).toEqual({
      id: ID,
      instance_id: null,
    });
  });

  it("takes a bare ULID and a typed code, upper-cased; rejects other labels and texts", () => {
    expect(parsePartQr(ID.toLowerCase())).toEqual({ id: ID, instance_id: null });
    expect(parsePartQr(" p-0042 ")).toEqual({ code: "P-0042" });
    expect(parsePartQr("skf 6205")).toEqual({ code: "SKF 6205" });
    expect(parsePartQr("")).toBeNull();
    expect(parsePartQr("two\nlines")).toBeNull();
    expect(parsePartQr("x".repeat(65))).toBeNull();
    // an asset label is not a part label, nor is another host or scheme
    expect(parsePartQr(`https://qr.linekeeper.net/a/${ID}?s=${HERE}`)).toBeNull();
    expect(isPartQrUrl(`https://qr.linekeeper.net/a/${ID}`)).toBe(false);
    expect(parsePartQr(`https://linekeeper.net/p/${ID}`)).toBeNull();
    expect(parsePartQr(`lkup://p/${ID}`)).toBeNull();
    expect(parsePartQr(`https://qr.linekeeper.net/p/not-a-ulid`)).toBeNull();
    expect(parsePartQr(`https://qr.linekeeper.net/p/${ID}/extra`)).toBeNull();
  });
});
