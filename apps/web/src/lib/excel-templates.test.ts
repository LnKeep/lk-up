import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { autoMapAssetColumns } from "./asset-import.ts";
import { formatCsv, parseCsv } from "./csv.ts";
import { autoMapDowntimeColumns } from "./downtime-import.ts";
import { buildTemplateWorkbook, README_SHEET, readmeLines, serialOf } from "./excel-templates.ts";
import { TEMPLATE_SHEETS, type TemplateKey, templateRows } from "./import-templates.ts";
import { autoMapPartColumns } from "./part-import.ts";
import { autoMapPeopleColumns } from "./people-import.ts";
import { autoMapPmColumns } from "./pm-import.ts";
import { autoMapWoColumns } from "./wo-import.ts";
import { readXlsx } from "./xlsx-read.ts";
import { crc32, zipParts } from "./xlsx-write.ts";

const bytes = buildTemplateWorkbook();
const book = readXlsx(bytes);

/** What each importer must map every template column to, in order. */
const FIELDS: Record<TemplateKey, string[]> = {
  assets: [
    "name",
    "code",
    "location",
    "parent",
    "kind",
    "manufacturer",
    "model",
    "serial",
    "status",
    "criticality",
  ],
  parts: [
    "code",
    "name",
    "manufacturer",
    "part_no",
    "unit",
    "unit_cost",
    "min_qty",
    "max_qty",
    "bin",
    "category",
    "compatible",
    "stock",
  ],
  people: ["name", "email", "role", "site"],
  pm: [
    "title",
    "asset",
    "every",
    "unit",
    "mode",
    "first_due",
    "priority",
    "assignee",
    "lead_days",
    "checklist",
    "procedure",
    "meter",
    "meter_every",
    "meter_first_due",
    "meter_lead",
  ],
  work_orders: [
    "external_ref",
    "title",
    "asset_code",
    "type",
    "priority",
    "status",
    "reported_at",
    "due_at",
    "closed_at",
    "assignee",
    "category",
    "description",
    "cause",
    "action",
    "labour_hours",
    "parts_cost",
    "other_cost",
  ],
  downtime: ["asset", "started", "ended", "reason", "note", "work_order"],
};

const MAPPERS: Record<TemplateKey, (header: readonly string[]) => readonly (unknown | null)[]> = {
  assets: (h) => autoMapAssetColumns(h),
  parts: (h) => autoMapPartColumns(h),
  people: (h) => autoMapPeopleColumns(h),
  pm: (h) => autoMapPmColumns(h),
  work_orders: (h) => autoMapWoColumns(h),
  downtime: (h) => autoMapDowntimeColumns(h),
};

/** "12.50" and "12.5" are the same number; text compares as text. */
function same(a: string, b: string): boolean {
  const na = Number(a);
  const nb = Number(b);
  // a date in a date-time column reads back with its midnight; the importer takes both as that day
  return (
    a === b ||
    a.replace(/ 00:00$/, "") === b ||
    (a !== "" && b !== "" && Number.isFinite(na) && na === nb)
  );
}

describe("the template workbook (contracts §141)", () => {
  it("has the Read-me sheet first, then one sheet per import, in the templates' order", () => {
    expect(book.sheets.map((s) => s.name)).toEqual([
      README_SHEET,
      ...TEMPLATE_SHEETS.map((t) => t.sheet),
    ]);
    expect(book.sheets[0]?.rows[0]?.[0]).toBe("LineKeeper Up — maintenance templates");
  });

  it.each(TEMPLATE_SHEETS.map((t) => [t.key, t] as const))(
    "%s: row 1 is the CSV template's header plus the helper columns, the examples follow",
    (_key, t) => {
      const sheet = book.sheets.find((s) => s.name === t.sheet);
      expect(sheet).toBeDefined();
      const rows = sheet?.rows ?? [];
      const [csvHeader, ...csvExamples] = templateRows(t.key);
      const helpers = (t.helpers ?? []).map((h) => h.header);
      expect(rows[0]).toEqual([...(csvHeader ?? []), ...helpers]);
      expect(rows.length).toBe(1 + csvExamples.length);
      csvExamples.forEach((example, e) => {
        const row = rows[e + 1] ?? [];
        example.forEach((cell, i) => {
          expect(
            same(row[i] ?? "", cell),
            `${t.sheet} row ${e + 2} column ${i + 1}: ${row[i]} vs ${cell}`,
          ).toBe(true);
        });
        // helper cells are formulas without a cached value: nothing to read
        for (let j = 0; j < helpers.length; j++) expect(row[example.length + j]).toBe("");
      });
    },
  );

  it.each(TEMPLATE_SHEETS.map((t) => [t.key, t] as const))(
    "%s: the importer maps every column by itself and ignores the helper columns",
    (key, t) => {
      const header = book.sheets.find((s) => s.name === t.sheet)?.rows[0] ?? [];
      const mapping = MAPPERS[key](header);
      expect(mapping.slice(0, t.columns.length)).toEqual(FIELDS[key]);
      expect(mapping.slice(t.columns.length).every((m) => m === null)).toBe(true);
    },
  );

  it("the sheet names match the import pages' hints (§140)", () => {
    const hints: Record<TemplateKey, string[]> = {
      assets: ["asset", "activo"],
      parts: ["part", "repuesto"],
      people: ["people", "person"],
      pm: ["pm", "preventive"],
      work_orders: ["work order", "orden"],
      downtime: ["downtime", "paro"],
    };
    for (const t of TEMPLATE_SHEETS) {
      const first = book.sheets.find((s) =>
        hints[t.key].some((h) => s.name.toLowerCase().includes(h)),
      );
      expect(first?.name, t.key).toBe(t.sheet);
    }
  });

  it("every part is well-formed XML and carries the validations, formulas and highlights", () => {
    const { unzipSync, strFromU8 } = require("fflate") as typeof import("fflate");
    const parts = unzipSync(bytes);
    const names = Object.keys(parts);
    expect(names).toContain("[Content_Types].xml");
    expect(names).toContain("xl/styles.xml");
    const xml: Record<string, string> = {};
    for (const name of names) {
      const text = strFromU8(parts[name] ?? new Uint8Array());
      xml[name] = text;
      const doc = new DOMParser().parseFromString(text, "application/xml");
      expect(doc.getElementsByTagName("parsererror").length, name).toBe(0);
    }
    const assets = xml["xl/worksheets/sheet2.xml"] ?? "";
    expect(assets).toContain('<formula1>"machine,sub_assembly,position"</formula1>');
    expect(assets).toContain('<pane ySplit="1"');
    expect(assets).toContain("<autoFilter ref=");
    expect(assets).toContain('<cfRule type="expression" dxfId="0"');
    const pm = xml["xl/worksheets/sheet5.xml"] ?? "";
    expect(pm).toContain('<f>IF(AND(P2="",F2=""),"",IF(P2="",F2,IF(D2="day",P2+C2,');
    expect(pm).toContain('<formula>AND($Q2&lt;&gt;"",$Q2&lt;TODAY())</formula>');
    expect(pm).toContain('<dataValidation type="date"');
    const parts2 = xml["xl/worksheets/sheet3.xml"] ?? "";
    expect(parts2).toContain('showErrorMessage="0"');
    expect(xml["xl/styles.xml"]).toContain('formatCode="yyyy-mm-dd"');
    expect(xml["xl/styles.xml"]).toContain('numFmtId="49"');
    expect(xml["xl/workbook.xml"]).toContain('fullCalcOnLoad="1"');
    expect(xml["xl/workbook.xml"]).toContain("_xlnm._FilterDatabase");
  });

  it("is deterministic: the same bytes twice", () => {
    const again = buildTemplateWorkbook();
    expect(again.length).toBe(bytes.length);
    expect(crc32(again)).toBe(crc32(bytes));
    expect(bytes.length).toBeLessThan(200_000);
  });

  it("the CSV templates come from the same source", () => {
    expect(formatCsv(templateRows("assets")).split(/\r?\n/)[0]).toBe(
      "name,code,location,parent,kind,manufacturer,model,serial,status,criticality",
    );
    expect(templateRows("people")).toHaveLength(3);
  });

  it("the Read-me names every column of every sheet", () => {
    const text = readmeLines()
      .map((l) => l.text)
      .join("\n");
    for (const t of TEMPLATE_SHEETS) {
      expect(text).toContain(`${t.sheet} — ${t.page}`);
      for (const c of t.columns) expect(text).toContain(`${c.header} — `);
    }
  });
});

describe("serialOf and the zip", () => {
  it("dates and date-times to serials, other text untouched", () => {
    expect(serialOf("2026-10-05")).toBe(46300);
    expect(serialOf("2025-03-04 08:15")).toBeCloseTo(45720.34375, 9);
    expect(serialOf("next week")).toBe("next week");
  });

  it("crc32 of known bytes; a zip our reader opens", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    const zip = zipParts({ "a.txt": "hello", "b/c.xml": "<x/>" });
    expect(zip[0]).toBe(0x50);
    const { unzipSync, strFromU8 } = require("fflate") as typeof import("fflate");
    const back = unzipSync(zip);
    expect(strFromU8(back["a.txt"] ?? new Uint8Array())).toBe("hello");
    expect(strFromU8(back["b/c.xml"] ?? new Uint8Array())).toBe("<x/>");
  });
});

describe("the filled example (contracts §142)", () => {
  const dir = resolve(__dirname, "../../../../tools/excel-example-data");
  const files: Record<TemplateKey, string> = {
    assets: "assets.csv",
    parts: "parts.csv",
    people: "people.csv",
    pm: "pm.csv",
    work_orders: "work-orders.csv",
    downtime: "downtime.csv",
  };
  const data = Object.fromEntries(
    (Object.entries(files) as [TemplateKey, string][]).map(([k, f]) => [
      k,
      parseCsv(readFileSync(resolve(dir, f), "utf8")).rows.slice(1),
    ]),
  ) as Record<TemplateKey, string[][]>;
  const example = readXlsx(
    buildTemplateWorkbook({ data, intro: "A filled example.", title: "Example" }),
  );

  it("carries every row of the CSV files with the templates' headers; the importers map them", () => {
    for (const t of TEMPLATE_SHEETS) {
      const rows = example.sheets.find((s) => s.name === t.sheet)?.rows ?? [];
      expect(data[t.key].length, t.key).toBeGreaterThan(0);
      expect(rows.length, t.key).toBe(1 + data[t.key].length);
      expect(rows[0]?.slice(0, t.columns.length)).toEqual(t.columns.map((c) => c.header));
      expect(MAPPERS[t.key](rows[0] ?? []).slice(0, t.columns.length)).toEqual(FIELDS[t.key]);
    }
    expect(example.sheets[0]?.rows[0]?.[0]).toBe("Example");
    expect(example.sheets[0]?.rows.some((r) => r[0] === "A filled example.")).toBe(true);
  });

  it("holds no e-mail outside the example domain and no web-test rows", () => {
    for (const rows of Object.values(data)) {
      for (const row of rows) {
        for (const cell of row) {
          for (const m of cell.matchAll(/[\w.+-]+@([\w.-]+)/g)) expect(m[1]).toBe("plant.example");
          expect(cell.includes("WEB TEST")).toBe(false);
        }
      }
    }
  });
});
