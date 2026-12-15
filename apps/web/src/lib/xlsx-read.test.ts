import fc from "fast-check";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildXlsx, columnName, type FixtureWorkbook } from "./xlsx-fixture.ts";
import { dateKindOf, numberText, readXlsx, serialToText, XlsxError } from "./xlsx-read.ts";

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const sheet = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS}"><sheetData>${inner}</sheetData></worksheet>`;
const sst = (items: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${NS}">${items}</sst>`;

function rowsOf(wb: FixtureWorkbook, index = 0): string[][] | undefined {
  return readXlsx(buildXlsx(wb)).sheets[index]?.rows;
}

function kindOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return e instanceof XlsxError ? e.kind : `other: ${String(e)}`;
  }
  return "no throw";
}

describe("readXlsx — cells as text (contracts §140)", () => {
  it("shared strings: plain, rich runs, entities, control escapes, phonetic guides left out", () => {
    const strings = sst(
      "<si><t>Press 200 t</t></si>" +
        '<si><r><rPr><b/></rPr><t>Hall 1</t></r><r><t xml:space="preserve"> / Line 2</t></r></si>' +
        "<si><t>A &amp; B &lt;C&gt; &quot;D&quot; &#233; &#x41;</t></si>" +
        '<si><t xml:space="preserve">line 1_x000D_\nline 2</t></si>' +
        '<si><t>漢字</t><rPh sb="0" eb="2"><t>かんじ</t></rPh></si>' +
        "<si/>",
    );
    const xml = sheet(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" t="s"><v>5</v></c><c r="D2" t="s"><v>99</v></c></row>',
    );
    expect(rowsOf({ sheets: [{ name: "S", xml }], sharedStringsXml: strings })).toEqual([
      ["Press 200 t", "Hall 1 / Line 2", 'A & B <C> "D" é A'],
      ["line 1\r\nline 2", "漢字", ""],
    ]);
  });

  it("inline strings, booleans, errors, formulas by their cached result, empty cells", () => {
    const rows = rowsOf({
      sheets: [
        {
          name: "S",
          cells: {
            A1: { v: "inline & <text>", t: "inlineStr" },
            B1: { v: true },
            C1: { v: false },
            D1: { v: "#N/A", t: "e", f: "NA()" },
            E1: { v: "Sum", t: "str", f: 'CONCAT("S","um")' },
            F1: { v: 3, f: "1+2" },
            G1: { v: "", t: "inlineStr" },
            A2: "second row",
          },
        },
      ],
    });
    expect(rows).toEqual([
      ["inline & <text>", "TRUE", "FALSE", "#N/A", "Sum", "3"],
      ["second row", "", "", "", "", ""],
    ]);
  });

  it("numbers: the shortest decimal of 15 digits; text that looks like a number stays text", () => {
    const rows = rowsOf({
      sheets: [
        {
          name: "S",
          cells: {
            A1: 12.5,
            B1: 12,
            C1: { v: "1E3", t: "n" },
            D1: { v: "0.30000000000000004", t: "n" },
            E1: { v: "1e21", t: "n" },
            F1: "001",
            G1: { v: "12.50", t: "inlineStr" },
            H1: { v: "-0.0000001", t: "n" },
            I1: { v: "1234567.891", t: "n" },
            J1: { v: "abc", t: "n" },
            K1: { v: "0.035", t: "n" },
          },
        },
      ],
    });
    expect(rows).toEqual([
      [
        "12.5",
        "12",
        "1000",
        "0.3",
        "1000000000000000000000",
        "001",
        "12.50",
        "-1e-7",
        "1234567.891",
        "abc",
        "0.035",
      ],
    ]);
  });

  it("dates: built-in and custom formats, seconds, the day boundary, what is not a date", () => {
    const wb: FixtureWorkbook = {
      styles: [0, 14, 22, 164, 165, 166, 21, 18],
      numFmts: { 164: "dd/mm/yyyy", 165: "yyyy-mm-dd hh:mm", 166: "[h]:mm:ss" },
      sheets: [
        {
          name: "S",
          cells: {
            A1: { v: 46300, s: 1 },
            B1: { v: 45720.34375, s: 2 },
            C1: { v: 46300, s: 3 },
            D1: { v: 45720.34375, s: 4 },
            E1: { v: 1.5, s: 5 },
            F1: { v: 0.5, s: 6 },
            G1: { v: 46300.999999, s: 2 },
            H1: { v: 45720.510428, s: 2 },
            I1: { v: 46300, s: 0 },
            J1: { v: 46300.75, s: 1 },
            K1: { v: 0.75, s: 7 },
          },
        },
        {
          name: "Edges",
          cells: {
            A1: { v: 1, s: 1 },
            B1: { v: 59, s: 1 },
            C1: { v: 61, s: 1 },
            D1: { v: 0, s: 1 },
            E1: { v: -1, s: 1 },
            F1: { v: 2958465, s: 1 },
            G1: { v: 2958466, s: 1 },
          },
        },
      ],
    };
    expect(rowsOf(wb)).toEqual([
      [
        "2026-10-05",
        "2025-03-04 08:15",
        "2026-10-05",
        "2025-03-04 08:15",
        "1.5",
        "12:00",
        "2026-10-06 00:00",
        "2025-03-04 12:15:01",
        "46300",
        "2026-10-05",
        "18:00",
      ],
    ]);
    expect(rowsOf(wb, 1)).toEqual([
      ["1900-01-01", "1900-02-28", "1900-03-01", "0", "-1", "9999-12-31", "2958466"],
    ]);
  });

  it("the 1904 date system", () => {
    expect(
      rowsOf({
        date1904: true,
        styles: [0, 14, 22],
        sheets: [
          {
            name: "S",
            cells: { A1: { v: 0, s: 1 }, B1: { v: 44838, s: 1 }, C1: { v: 44838.34375, s: 2 } },
          },
        ],
      }),
    ).toEqual([["1904-01-01", "2026-10-05", "2026-10-05 08:15"]]);
  });

  it("layout: cells without references, rows without numbers, gaps, trailing empties trimmed", () => {
    const xml = sheet(
      '<row><c t="inlineStr"><is><t>a</t></is></c><c/><c t="inlineStr"><is><t>c</t></is></c></row>' +
        '<row r="3"><c r="B3" t="inlineStr"><is><t>b3</t></is></c><c s="1"/><c r="D3"><v></v></c></row>' +
        '<row r="5"/><row r="6"><c r="A6"/><c r="Z6" t="inlineStr"><is><t></t></is></c></row>',
    );
    expect(rowsOf({ sheets: [{ name: "S", xml }] })).toEqual([
      ["a", "", "c"],
      ["", "", ""],
      ["", "b3", ""],
    ]);
  });

  it("sheets in the workbook's order; hidden left out, empty kept; odd targets; other parts ignored", () => {
    const wb = readXlsx(
      buildXlsx({
        absoluteTargets: true,
        extra: {
          "xl/media/image1.png": "not a picture",
          "docProps/core.xml": "<cp:coreProperties/>",
        },
        sheets: [
          { name: "Read & me", cells: { A1: "Fill the Assets sheet" } },
          { name: "Assets", cells: { A1: "name", B1: "code", A2: "Press", B2: "PR-01" } },
          { name: "Secret", hidden: true, cells: { A1: "hidden" } },
          { name: "Empty" },
        ],
      }),
    );
    expect(wb.sheets.map((s) => s.name)).toEqual(["Read & me", "Assets", "Empty"]);
    expect(wb.sheets[1]?.rows).toEqual([
      ["name", "code"],
      ["Press", "PR-01"],
    ]);
    expect(wb.sheets[2]?.rows).toEqual([]);
  });

  it("refuses what is not a workbook, by kind", () => {
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    expect(kindOf(() => readXlsx(ole))).toBe("old_xls");
    expect(kindOf(() => readXlsx(strToU8("name,code\nPress,PR-01\n")))).toBe("not_zip");
    expect(kindOf(() => readXlsx(new Uint8Array(0)))).toBe("not_zip");
    expect(kindOf(() => readXlsx(zipSync({ "hello.txt": strToU8("hi") })))).toBe("no_workbook");
    expect(kindOf(() => readXlsx(buildXlsx({ sheets: [] })))).toBe("no_workbook");
    const whole = buildXlsx({ sheets: [{ name: "S", cells: { A1: "x" } }] });
    expect(kindOf(() => readXlsx(whole.slice(0, 100)))).toBe("not_zip");
  });
});

describe("dateKindOf — what a number format shows", () => {
  it.each([
    ["General", null],
    ["0.00", null],
    ["#,##0.00", null],
    ["0%", null],
    ["@", null],
    ["0.00E+00", null],
    ['#,##0 "months"', null],
    ["[Red]0", null],
    ["[h]:mm:ss", null],
    ["[mm]:ss", null],
    ["m/d/yyyy", "date"],
    ["d-mmm-yy", "date"],
    ["mmm yyyy", "date"],
    ["dddd", "date"],
    ["m", "date"],
    ["yyyy\\-mm\\-dd", "date"],
    ['"Date:" dd.mm.yy', "date"],
    ["[$-409]mmm d, yyyy", "date"],
    ["h:mm AM/PM", "time"],
    ["h:mm:ss", "time"],
    ["mm:ss", "time"],
    ["mm:ss.0", "time"],
    ["d/m/yyyy h:mm", "datetime"],
    ["yyyy-mm-dd hh:mm:ss", "datetime"],
    ["[$-F400]h:mm:ss AM/PM", "time"],
  ])("%s → %s", (code, kind) => {
    expect(dateKindOf(code)).toBe(kind);
  });
});

describe("numberText and serialToText", () => {
  it("numbers as the sheet shows them", () => {
    expect(numberText(12.5)).toBe("12.5");
    expect(numberText(0.1 + 0.2)).toBe("0.3");
    expect(numberText(1e21)).toBe("1000000000000000000000");
    expect(numberText(1e-7)).toBe("1e-7");
    expect(numberText(-0)).toBe("0");
    expect(numberText(100)).toBe("100");
  });

  it("serials to dates and times", () => {
    expect(serialToText(46300, "date", false)).toBe("2026-10-05");
    expect(serialToText(46300.5, "datetime", false)).toBe("2026-10-05 12:00");
    expect(serialToText(46300.5, "time", false)).toBe("12:00");
    expect(serialToText(0.25, "time", false)).toBe("06:00");
    expect(serialToText(0.25, "datetime", false)).toBe("0.25");
    expect(serialToText(44838, "date", true)).toBe("2026-10-05");
  });
});

describe("round trip (property)", () => {
  it("every printable text comes back as written, shared or inline, holes as empty cells", () => {
    fc.assert(
      fc.property(
        fc.array(fc.array(fc.string(), { minLength: 1, maxLength: 6 }), {
          minLength: 1,
          maxLength: 8,
        }),
        (grid) => {
          const width = Math.max(...grid.map((r) => r.length));
          const rows = grid.map((r) => [...r, ...new Array<string>(width - r.length).fill("")]);
          const last = rows[rows.length - 1] as string[];
          last[width - 1] = `${last[width - 1] ?? ""}x`;
          const cells: Record<string, { v: string; t?: "inlineStr" }> = {};
          rows.forEach((r, i) => {
            r.forEach((v, j) => {
              if (v === "") return;
              cells[`${columnName(j)}${i + 1}`] = (i + j) % 2 ? { v, t: "inlineStr" } : { v };
            });
          });
          expect(rowsOf({ sheets: [{ name: "P", cells }] })).toEqual(rows);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("every finite number comes back within 15 significant digits", () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e15, max: 1e15 }),
        (x) => {
          const rows = rowsOf({ sheets: [{ name: "N", cells: { A1: { v: x, t: "n" } } }] });
          const text = rows?.[0]?.[0] ?? "";
          const back = Number(text);
          expect(Number.isFinite(back)).toBe(true);
          expect(Math.abs(back - x)).toBeLessThanOrEqual(Math.abs(x) * 1e-14);
        },
      ),
      { numRuns: 100 },
    );
  });
});
