import { describe, expect, it } from "vitest";
import { isUlid, ULID_PATTERN, ulid } from "./ulid.ts";

describe("ulid", () => {
  it("produces 26 Crockford base32 characters", () => {
    for (let i = 0; i < 100; i++) {
      const id = ulid();
      expect(id).toMatch(ULID_PATTERN);
      expect(isUlid(id)).toBe(true);
    }
  });

  it("encodes the timestamp in the first ten characters", () => {
    const a = ulid(1_700_000_000_000);
    const b = ulid(1_700_000_000_000);
    const c = ulid(1_700_000_000_001);
    expect(a.slice(0, 10)).toBe(b.slice(0, 10));
    expect(a.slice(10)).not.toBe(b.slice(10));
    expect(c.slice(0, 10) > a.slice(0, 10)).toBe(true);
    expect(ulid(0).slice(0, 10)).toBe("0000000000");
  });

  it("rejects timestamps outside 48 bits", () => {
    expect(() => ulid(-1)).toThrow(RangeError);
    expect(() => ulid(2 ** 48)).toThrow(RangeError);
    expect(isUlid("not-a-ulid")).toBe(false);
  });
});
