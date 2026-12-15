import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { detectDelimiter, formatCsv, isBlankRow, parseCsv } from "./csv.ts";

const BOM = String.fromCharCode(0xfeff);

describe("parseCsv (RFC 4180 and what spreadsheets write)", () => {
  it("reads plain records with CRLF, LF and CR line ends", () => {
    expect(parseCsv("a,b\r\n1,2\r\n").rows).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseCsv("a,b\n1,2").rows).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseCsv("a,b\r1,2\r").rows).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("keeps quoted separators, doubled quotes and line ends inside a field", () => {
    const text = 'name,notes\r\n"Press, 200 t","He said ""stop""\r\nthen left"\r\nLathe,""\r\n';
    expect(parseCsv(text).rows).toEqual([
      ["name", "notes"],
      ["Press, 200 t", 'He said "stop"\r\nthen left'],
      ["Lathe", ""],
    ]);
  });

  it("drops a UTF-8 BOM and keeps accents", () => {
    const { rows } = parseCsv(`${BOM}nombre,código\nBomba,Á-1\n`);
    expect(rows).toEqual([
      ["nombre", "código"],
      ["Bomba", "Á-1"],
    ]);
  });

  it("uses ';' when the header has no commas, and the declared Excel separator", () => {
    const semi = parseCsv(`${BOM}nombre;código;ubicación\n"Prensa; 200 t";A-1;Nave 1, línea 2\n`);
    expect(semi.delimiter).toBe(";");
    expect(semi.rows).toEqual([
      ["nombre", "código", "ubicación"],
      ["Prensa; 200 t", "A-1", "Nave 1, línea 2"],
    ]);
    expect(detectDelimiter('"a;b",c')).toBe(",");
    expect(detectDelimiter("a\tb")).toBe("\t");
    expect(detectDelimiter("single")).toBe(",");
    const declared = parseCsv("sep=;\r\na;b\r\n1,5;2\r\n");
    expect(declared.delimiter).toBe(";");
    expect(declared.rows).toEqual([
      ["a", "b"],
      ["1,5", "2"],
    ]);
  });

  it("keeps empty values and blank lines in the middle, not a final line end", () => {
    expect(parseCsv("a,,c\n\n,,\n").rows).toEqual([["a", "", "c"], [""], ["", "", ""]]);
    expect(parseCsv("").rows).toEqual([]);
    expect(isBlankRow([""])).toBe(true);
    expect(isBlankRow([" ", "  "])).toBe(true);
    expect(isBlankRow(["", "x"])).toBe(false);
  });

  it("is lenient with stray quotes and reports an unterminated one", () => {
    expect(parseCsv('a"b,c\n').rows).toEqual([['a"b', "c"]]);
    expect(parseCsv('"ab"x,c\n').rows).toEqual([["abx", "c"]]);
    const open = parseCsv('a,"never closed\nstill');
    expect(open.unterminatedQuote).toBe(true);
    expect(open.rows).toEqual([["a", "never closed\nstill"]]);
  });

  it("round-trips anything formatCsv writes (property)", () => {
    const value = fc.string({
      unit: fc.constantFrom("a", "Z", " ", ",", ";", '"', "\n", "\r", "é", "\t"),
    });
    fc.assert(
      fc.property(
        fc
          .integer({ min: 1, max: 5 })
          .chain((width) =>
            fc.array(fc.array(value, { minLength: width, maxLength: width }), { maxLength: 8 }),
          ),
        fc.constantFrom<"," | ";" | "\t">(",", ";", "\t"),
        (rows, delimiter) => {
          expect(parseCsv(formatCsv(rows, delimiter), { delimiter }).rows).toEqual(rows);
        },
      ),
      { numRuns: 300 },
    );
  });
});
