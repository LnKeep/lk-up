import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  COUNTERS,
  DEFAULT_ASSET_CODE_FORMAT,
  DEFAULT_PART_CODE_FORMAT,
  DEFAULT_PO_NUMBER_FORMAT,
  DEFAULT_REQUEST_NUMBER_FORMAT,
  DEFAULT_WO_NUMBER_FORMAT,
  formatNumber,
  NUMBER_FORMAT_DEFAULTS,
  NUMBER_FORMAT_MAX,
  type NumberFormatKey,
  nextCounterValue,
  nextNumber,
  numberFormatOf,
  numberFormatValid,
  peekCounter,
} from "../src/numbering.ts";
import { openDb } from "./helpers.ts";

describe("formatNumber", () => {
  it("renders {n} and zero-padded {n:width}", () => {
    expect(formatNumber("WO-{n}", 1042)).toBe("WO-1042");
    expect(formatNumber("A-{n:4}", 42)).toBe("A-0042");
    expect(formatNumber("A-{n:4}", 123456)).toBe("A-123456");
    expect(formatNumber("PM-{n:3}/{n}", 7)).toBe("PM-007/7");
  });

  it("rejects formats without a placeholder and bad values", () => {
    expect(() => formatNumber("WO-", 1)).toThrow(/placeholder/);
    expect(() => formatNumber("WO-{n}", -1)).toThrow(RangeError);
    expect(() => formatNumber("WO-{n}", 1.5)).toThrow(RangeError);
  });
});

describe("numberFormatValid and numberFormatOf (contracts §44)", () => {
  const KEYS: NumberFormatKey[] = [
    "wo_number_format",
    "request_number_format",
    "asset_code_format",
    "part_code_format",
    "po_number_format",
  ];

  it("accepts 1–32 characters with exactly one {n} or {n:1–9}; the defaults pass", () => {
    for (const good of [
      "{n}",
      "WO-{n}",
      "A-{n:4}",
      "M-{n:3}",
      "REQ {n:9}/2026",
      "Ñ-{n:1}",
      `${"x".repeat(NUMBER_FORMAT_MAX - 3)}{n}`,
      ...Object.values(NUMBER_FORMAT_DEFAULTS),
    ]) {
      expect(numberFormatValid(good), good).toBe(true);
    }
    for (const bad of [
      "",
      "WO-",
      "WO-n",
      "{N}",
      "{ n }",
      "{n:}",
      "{n:0}",
      "{n:10}",
      "{n:04}",
      "{n:x}",
      "WO-{n}-{n}",
      "{n}{n:2}",
      `${"x".repeat(NUMBER_FORMAT_MAX - 2)}{n}`,
      null,
      undefined,
      12,
      ["{n}"],
      { n: 1 },
    ]) {
      expect(numberFormatValid(bad), String(bad)).toBe(false);
    }
  });

  it("every format it accepts renders with formatNumber without throwing", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.nat({ max: 999_999 }), (format, n) => {
        if (!numberFormatValid(format)) return true;
        const out = formatNumber(format, n);
        return typeof out === "string" && out.includes(String(n));
      }),
      { numRuns: 300 },
    );
    // a generated valid format: literal text around one placeholder
    const arbFormat = fc
      .tuple(
        fc.string({ maxLength: 12 }),
        fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }),
        fc.string({ maxLength: 12 }),
      )
      .map(([a, w, b]) => `${a}{n${w === undefined ? "" : `:${w}`}}${b}`)
      .filter((f) => !f.replace(/\{n(?::[1-9])?\}/, "").includes("{n"));
    fc.assert(
      fc.property(arbFormat, fc.nat({ max: 99_999 }), (format, n) => {
        expect(numberFormatValid(format)).toBe(true);
        expect(formatNumber(format, n)).toContain(String(n));
      }),
      { numRuns: 200 },
    );
  });

  it("numberFormatOf reads a valid setting and falls back to the default otherwise", () => {
    for (const key of KEYS) {
      expect(numberFormatOf(null, key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      expect(numberFormatOf(undefined, key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      expect(numberFormatOf({}, key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      expect(numberFormatOf("WO-{n}", key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      expect(numberFormatOf([], key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      expect(numberFormatOf({ [key]: "M-{n:3}" }, key)).toBe("M-{n:3}");
      // an invalid stored value (an old client saved it before the refine existed)
      expect(numberFormatOf({ [key]: "M-" }, key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      expect(numberFormatOf({ [key]: 7 }, key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      expect(numberFormatOf({ [key]: "{n}{n}" }, key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      // another key's format does not leak
      for (const other of KEYS) {
        if (other === key) continue;
        expect(numberFormatOf({ [other]: "Z-{n:2}" }, key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
      }
    }
    expect(NUMBER_FORMAT_DEFAULTS).toEqual({
      wo_number_format: DEFAULT_WO_NUMBER_FORMAT,
      request_number_format: DEFAULT_REQUEST_NUMBER_FORMAT,
      asset_code_format: DEFAULT_ASSET_CODE_FORMAT,
      part_code_format: DEFAULT_PART_CODE_FORMAT,
      po_number_format: DEFAULT_PO_NUMBER_FORMAT,
    });
  });
});

describe("nextNumber", () => {
  it("is dense and unique inside one transaction", () => {
    const db = openDb();
    const numbers = db.transaction(() =>
      Array.from({ length: 50 }, () =>
        nextNumber(db, COUNTERS.work_order, DEFAULT_WO_NUMBER_FORMAT),
      ),
    );
    expect(new Set(numbers).size).toBe(50);
    expect(numbers[0]).toBe("WO-1");
    expect(numbers[49]).toBe("WO-50");
    expect(numbers).toEqual(numbers.map((_, i) => `WO-${i + 1}`));
    expect(peekCounter(db, COUNTERS.work_order)).toBe(50);
    db.close();
  });

  it("continues densely across transactions and counters are independent", () => {
    const db = openDb();
    expect(nextNumber(db, COUNTERS.work_order, DEFAULT_WO_NUMBER_FORMAT, { start: 1000 })).toBe(
      "WO-1000",
    );
    expect(nextNumber(db, COUNTERS.work_order, DEFAULT_WO_NUMBER_FORMAT, { start: 1000 })).toBe(
      "WO-1001",
    );
    expect(nextNumber(db, COUNTERS.asset, DEFAULT_ASSET_CODE_FORMAT)).toBe("A-0001");
    expect(nextNumber(db, COUNTERS.asset, DEFAULT_ASSET_CODE_FORMAT)).toBe("A-0002");
    expect(nextNumber(db, COUNTERS.request, DEFAULT_REQUEST_NUMBER_FORMAT)).toBe("REQ-1");
    expect(nextNumber(db, COUNTERS.request, DEFAULT_REQUEST_NUMBER_FORMAT)).toBe("REQ-2");
    expect(peekCounter(db, COUNTERS.work_order)).toBe(1001);
    db.close();
  });

  it("a rolled-back transaction hands the number back (no gaps)", () => {
    const db = openDb();
    nextCounterValue(db, "x");
    expect(() =>
      db.transaction(() => {
        nextCounterValue(db, "x");
        throw new Error("reject op");
      }),
    ).toThrow("reject op");
    expect(nextCounterValue(db, "x")).toBe(2);
    db.close();
  });

  it("nested numbering commits with the outer transaction only", () => {
    const db = openDb();
    expect(() =>
      db.transaction(() => {
        db.transaction(() => nextCounterValue(db, "y"));
        throw new Error("outer");
      }),
    ).toThrow("outer");
    expect(peekCounter(db, "y")).toBeUndefined();
    db.close();
  });
});
