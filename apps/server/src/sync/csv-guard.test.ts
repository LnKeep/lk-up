// One formula guard (review L4 of §122): the server's `csvValue` (every export file) and the report
// tables' `formatCsv` (Reports, schedules) guard the same texts the same way, so a GL code's name typed
// on the floor never runs as a formula in either file. `csvValue` also guards a leading tab or carriage
// return, which a report cell does not carry.

import { formatCsv, guardFormula } from "@lkup/schema/report-data";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { csvValue } from "./export.ts";

describe("csvValue and formatCsv guard alike", () => {
  it("a cell is written the same by both, for any text that does not start with a tab or a carriage return", () => {
    const text = fc
      .string({
        unit: fc.constantFrom("a", "=", "+", "-", "@", "1", ".", ",", '"', " ", "\n", "é"),
      })
      .filter((v) => v !== "");
    fc.assert(
      fc.property(fc.array(text, { minLength: 1, maxLength: 4 }), (cells) => {
        expect(formatCsv([cells])).toBe(`${cells.map(csvValue).join(",")}\r\n`);
      }),
      { numRuns: 500 },
    );
  });

  it("the shared rule", () => {
    expect(csvValue('=HYPERLINK("x")')).toBe(formatCsv([['=HYPERLINK("x")']]).trimEnd());
    expect(guardFormula("-12.50")).toBe("-12.50");
    expect(csvValue("-12.50")).toBe("-12.50");
    expect(csvValue("\t=1")).toBe("'\t=1");
  });
});
