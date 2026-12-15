// Contracts §70.2–70.3: a list as a table PDF (`POST /api/print/table.pdf`) and as an Excel sheet
// (`POST /api/print/table.xlsx`), and every Settings → Export dataset as xlsx. The routes typeset
// only what the client sends — any role with a session —, refuse more than 5 000 rows × 16
// columns or a cell over 500 characters (`400 too_large`); the PDF parses, is landscape on the
// site's paper, repeats its header row on every page, carries the logo, and draws Cyrillic in
// DejaVu Sans; the xlsx unzips to its six parts, escapes its strings, writes number cells only
// where a column says so and never a formula; a dataset's xlsx equals its CSV cell by cell.

import { createHash } from "node:crypto";
import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { strFromU8, unzipSync, unzlibSync } from "fflate";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import { insertBlobRow } from "./blobs.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { InstanceWrite } from "./runtime.ts";
import { columnWidths, parseTableRequest } from "./table-pdf.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";
import { columnLetters, sheetName, xlsxBytes, xmlText } from "./xlsx.ts";

const T0 = Date.UTC(2026, 9, 1, 17, 0, 0);
/** A 1 × 1 PNG: enough for pdf-lib to embed. */
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

interface Plant {
  s: TestServer;
  admin: TestClient;
  manager: TestClient;
  operator: TestClient;
  site: string;
  org: string;
}

async function plant(opts: { logo?: boolean } = {}): Promise<Plant> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const mgr = await inviteFor(admin, "Mia Manager", "manager");
  const manager = await pairClient(s, mgr.code, "browser", "manager browser");
  const op = await inviteFor(admin, "Olga Operator", "operator");
  const operator = await pairClient(s, op.code, "phone", "operator phone");
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  if (opts.logo) {
    const sha = createHash("sha256").update(PNG).digest("hex");
    s.runtime.blobs.writeChunk(sha, 0, PNG);
    expect((await s.runtime.blobs.complete(sha, PNG.byteLength)).ok).toBe(true);
    insertBlobRow(s.runtime.db, {
      sha256: sha,
      size: PNG.byteLength,
      mime: "image/png",
      created_at: s.clock.now(),
      created_by: SYSTEM_ACTOR_ID,
    });
    await seed(s, [
      {
        entity: "org",
        entity_id: org,
        kind: "update",
        payload: { settings: { logo_sha: sha }, updated_at: s.clock.now() },
      },
    ]);
  }
  return { s, admin, manager, operator, site: mainSiteId(s), org };
}

async function seed(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
}

function streamText(stream: PDFRawStream): string {
  const filter = stream.dict.get(PDFName.of("Filter"));
  const data = filter === PDFName.of("FlateDecode") ? unzlibSync(stream.contents) : stream.contents;
  return new TextDecoder("latin1").decode(data);
}

function toUnicode(cmap: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of cmap.matchAll(/<([0-9A-Fa-f]{4})> <([0-9A-Fa-f]+)>/g)) {
    const hex = m[2] ?? "";
    const units: number[] = [];
    for (let i = 0; i < hex.length; i += 4) units.push(Number.parseInt(hex.slice(i, i + 4), 16));
    out.set((m[1] ?? "").toUpperCase(), String.fromCharCode(...units));
  }
  return out;
}

/** The text each page draws (`Tj`; an embedded font through its `ToUnicode`). */
async function pageTexts(bytes: Uint8Array): Promise<string[][]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => {
    const maps = new Map<string, Map<string, string> | null>();
    const fonts = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
    for (const [name, ref] of fonts?.entries() ?? []) {
      const cmap = doc.context.lookup(ref, PDFDict).lookup(PDFName.of("ToUnicode"));
      maps.set(name.asString(), cmap instanceof PDFRawStream ? toUnicode(streamText(cmap)) : null);
    }
    const contents = page.node.Contents();
    const streams = (contents instanceof PDFArray ? contents.asArray() : [contents])
      .map((ref) => (ref instanceof PDFRef ? doc.context.lookup(ref) : ref))
      .filter((x): x is PDFRawStream => x instanceof PDFRawStream);
    const text: string[] = [];
    let font: Map<string, string> | null = null;
    for (const content of streams.map(streamText)) {
      for (const m of content.matchAll(/(\/\S+) [\d.]+ Tf|<([0-9A-Fa-f]*)> Tj/g)) {
        if (m[1] !== undefined) {
          font = maps.get(m[1]) ?? null;
          continue;
        }
        const hex = m[2] ?? "";
        let line = "";
        const step = font ? 4 : 2;
        for (let i = 0; i < hex.length; i += step) {
          const code = hex.slice(i, i + step).toUpperCase();
          line += font ? (font.get(code) ?? "�") : String.fromCharCode(Number.parseInt(code, 16));
        }
        text.push(line);
      }
    }
    return text;
  });
}

async function counts(bytes: Uint8Array): Promise<{ fontFiles: number; images: number }> {
  const doc = await PDFDocument.load(bytes);
  let fontFiles = 0;
  let images = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFDict && object.has(PDFName.of("FontFile2"))) fontFiles += 1;
    if (
      object instanceof PDFRawStream &&
      object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image") &&
      object.dict.get(PDFName.of("ColorSpace")) !== PDFName.of("DeviceGray")
    ) {
      images += 1;
    }
  }
  return { fontFiles, images };
}

async function bytesOf(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

function post(client: TestClient, path: string, body: unknown): Promise<Response> {
  return client.fetch(path, { method: "POST", body: JSON.stringify(body) });
}

const COLUMNS = [
  { label: "Number" },
  { label: "Title" },
  { label: "Status" },
  { label: "Hours", align: "end", numeric: true },
];

function rowsOf(n: number): string[][] {
  return Array.from({ length: n }, (_, i) => [
    `WO-${i + 1}`,
    `Check the guard of line ${i + 1}`,
    "Open",
    String((i % 7) + 0.5),
  ]);
}

/** The cells of `xl/worksheets/sheet1.xml` as a grid of text (numbers as written). */
function sheetGrid(xml: string): { grid: string[][]; types: string[][] } {
  const grid: string[][] = [];
  const types: string[][] = [];
  const decode = (s: string) =>
    s
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&amp;", "&");
  for (const row of xml.matchAll(/<row r="(\d+)">(.*?)<\/row>/g)) {
    const r = Number(row[1]) - 1;
    const cells: string[] = [];
    const kinds: string[] = [];
    for (const c of (row[2] ?? "").matchAll(/<c r="([A-Z]+)\d+"([^>]*)>(.*?)<\/c>/g)) {
      let col = 0;
      for (const ch of c[1] ?? "") col = col * 26 + (ch.charCodeAt(0) - 64);
      const inline = /<t xml:space="preserve">(.*?)<\/t>/s.exec(c[3] ?? "");
      const value = /<v>(.*?)<\/v>/.exec(c[3] ?? "");
      while (cells.length < col - 1) {
        cells.push("");
        kinds.push("");
      }
      cells.push(decode(inline?.[1] ?? value?.[1] ?? ""));
      kinds.push(inline ? "s" : "n");
    }
    grid[r] = cells;
    types[r] = kinds;
  }
  return { grid, types };
}

/** RFC 4180 records of a CSV body (BOM dropped, CRLF line ends). */
function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const out: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      record.push(cell);
      cell = "";
    } else if (ch === "\r" && src[i + 1] === "\n") {
      record.push(cell);
      out.push(record);
      record = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  return out;
}

describe("the table PDF of a list (contracts §70.2)", () => {
  it("any role prints what it sends: landscape Letter in the US, the title, filters, header, footer, the logo; audited", async () => {
    const p = await plant({ logo: true });
    const res = await post(p.operator, "/api/print/table.pdf?lang=en", {
      list: "work_orders",
      title: "Work orders",
      filters: "Status: Open · Sorted by Due, ascending",
      columns: COLUMNS,
      rows: rowsOf(3),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="lkup-work-orders-\d{4}-\d{2}-\d{2}\.pdf"$/,
    );
    const bytes = await bytesOf(res);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getTitle()).toBe("Work orders");
    expect([doc.getPage(0).getWidth(), doc.getPage(0).getHeight()]).toEqual([792, 612]);
    const [page] = await pageTexts(bytes);
    expect(page).toContain("Work orders");
    expect(page).toContain("Status: Open · Sorted by Due, ascending");
    expect(page).toContain("Rows: 3");
    for (const label of ["Number", "Title", "Status", "Hours"]) expect(page).toContain(label);
    expect(page).toContain("WO-3");
    expect(page).toContain("Check the guard of line 2");
    expect(page?.some((l) => l.startsWith("Printed ") && l.endsWith(" by Olga Operator"))).toBe(
      true,
    );
    expect(page).toContain("Page 1 of 1");
    expect((await counts(bytes)).images).toBe(1);
    const audit = p.s.runtime.listAudit(10).filter((e) => e.what === "export");
    expect(audit.map((a) => a.detail)).toContainEqual({
      dataset: "list_pdf",
      format: "pdf",
      rows: 3,
      list: "work_orders",
    });
  });

  it("a long list flows onto more pages with the header row on each; Spanish words", async () => {
    const p = await plant();
    const res = await post(p.manager, "/api/print/table.pdf?lang=es", {
      list: "parts",
      title: "Repuestos",
      filters: "",
      columns: COLUMNS,
      rows: rowsOf(300),
    });
    expect(res.status).toBe(200);
    const pages = await pageTexts(await bytesOf(res));
    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(pages[0]).toContain("Filas: 300");
    for (const [i, page] of pages.entries()) {
      // the header row is drawn on every page, before that page's first row
      const header = page.indexOf("Hours");
      const firstRow = page.findIndex((l) => /^WO-\d+$/.test(l));
      expect(header, `page ${i + 1}`).toBeGreaterThanOrEqual(0);
      expect(header).toBeLessThan(firstRow);
      expect(page).toContain(`Página ${i + 1} de ${pages.length}`);
    }
    const all = pages.flat();
    expect(all).toContain("WO-1");
    expect(all).toContain("WO-300");
  });

  it("Cyrillic and Polish cells are drawn in DejaVu Sans; plain English stays in Helvetica", async () => {
    const p = await plant();
    const english = await post(p.manager, "/api/print/table.pdf", {
      list: "assets",
      title: "Assets",
      filters: "",
      columns: [{ label: "Name" }],
      rows: [["Filler 1"]],
    });
    expect((await counts(await bytesOf(english))).fontFiles).toBe(0);
    const res = await post(p.manager, "/api/print/table.pdf", {
      list: "assets",
      title: "Assets",
      filters: "",
      columns: [{ label: "Name" }, { label: "Owner" }],
      rows: [["Насос №2", "Łukasz Олена"]],
    });
    expect(res.status).toBe(200);
    const bytes = await bytesOf(res);
    expect((await counts(bytes)).fontFiles).toBe(2);
    const [page] = await pageTexts(bytes);
    expect(page).toContain("Насос №2");
    expect(page).toContain("Łukasz Олена");
  });

  it("the organization's document theme reaches the list PDF: the andon preset embeds Source Sans (contracts §135.4)", async () => {
    const p = await plant();
    const org = [...p.s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
    await seed(p.s, [
      {
        entity: "org",
        entity_id: org,
        kind: "update",
        payload: {
          settings: { document_theme: { preset: "andon" } },
          updated_at: p.s.clock.now(),
        },
      },
    ]);
    const res = await post(p.manager, "/api/print/table.pdf?lang=en", {
      list: "work_orders",
      title: "Work orders",
      filters: "",
      columns: COLUMNS,
      rows: rowsOf(2),
    });
    expect(res.status).toBe(200);
    const bytes = await bytesOf(res);
    // Source Sans 3: TrueType (`FontFile2`), regular and bold.
    expect((await counts(bytes)).fontFiles).toBe(2);
    const [page] = await pageTexts(bytes);
    expect(page).toContain("Work orders");
    expect(page).toContain("WO-1");
  });

  it("KPI tiles that are not one to four short tiles are 400 invalid kpis (contracts §135.8)", async () => {
    const p = await plant();
    const send = (kpis: unknown) =>
      post(p.manager, "/api/print/table.pdf", {
        list: "report",
        title: "Report",
        filters: "",
        columns: [{ label: "Type" }, { label: "Count", align: "end" }],
        rows: [["Corrective", "2"]],
        kpis,
      });
    expect((await send([{ label: "This period", value: "2", note: "1 before" }])).status).toBe(200);
    const tile = { label: "A", value: "1" };
    for (const bad of [
      [],
      [tile, tile, tile, tile, tile],
      [{ label: "A" }],
      [{ ...tile, note: 3 }],
      "x",
    ]) {
      const res = await send(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid", detail: "kpis" });
    }
  });

  it("a chart that is not one is 400 invalid chart (contracts §135.7)", async () => {
    const p = await plant();
    const good = {
      kind: "line",
      stacked: false,
      valueLabel: "Hours",
      categories: ["W1", "W2"],
      series: [{ label: "Hours", values: [1.5, null] }],
      hidden: 0,
    };
    const send = (chart: unknown) =>
      post(p.manager, "/api/print/table.pdf", {
        list: "report",
        title: "Report",
        filters: "",
        columns: [{ label: "Week" }, { label: "Hours", align: "end" }],
        rows: [["W1", "1.5"]],
        chart,
      });
    expect((await send(good)).status).toBe(200);
    for (const bad of [
      { ...good, kind: "pie" },
      { ...good, categories: [] },
      { ...good, series: [{ label: "Hours", values: [1] }] },
      { ...good, series: [{ label: "Hours", values: [1, "x"] }] },
      { ...good, categories: Array.from({ length: 31 }, (_, i) => `C${i}`) },
      { ...good, valueLabel: "x".repeat(81) },
    ]) {
      const res = await send(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid", detail: "chart" });
    }
  });

  it("refuses more than 5 000 rows, 16 columns or a 500-character cell (400 too_large), a bad body (400 invalid), no session (401)", async () => {
    const p = await plant();
    const base = { list: "work_orders", title: "Work orders", filters: "", columns: COLUMNS };
    const tooMany = await post(p.manager, "/api/print/table.pdf", {
      ...base,
      rows: rowsOf(5001),
    });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toEqual({ error: "too_large", detail: "rows" });
    const wide = await post(p.manager, "/api/print/table.xlsx", {
      ...base,
      columns: Array.from({ length: 17 }, (_, i) => ({ label: `C${i}` })),
      rows: [],
    });
    expect(wide.status).toBe(400);
    expect(((await wide.json()) as { error: string }).error).toBe("too_large");
    const long = await post(p.manager, "/api/print/table.pdf", {
      ...base,
      rows: [["WO-1", "x".repeat(501), "Open", "1"]],
    });
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe("too_large");
    for (const bad of [
      { ...base, rows: [["a", "b", "c", "d", "e"]] },
      { ...base, rows: [[1, 2]] },
      { ...base, columns: [] },
      { ...base, list: "../etc", rows: [] },
      "nope",
    ]) {
      const res = await post(p.manager, "/api/print/table.pdf", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid");
    }
    const anonymous = await p.s.app.request("/api/print/table.pdf", {
      method: "POST",
      headers: { "X-Lkup-Client": "9.9.9", "Content-Type": "application/json" },
      body: JSON.stringify({ ...base, rows: [] }),
    });
    expect(anonymous.status).toBe(401);
    // exactly at the limits is fine
    const edge = await post(p.manager, "/api/print/table.xlsx", {
      ...base,
      columns: Array.from({ length: 16 }, (_, i) => ({ label: `C${i}` })),
      rows: [Array.from({ length: 16 }, () => "y".repeat(500))],
    });
    expect(edge.status).toBe(200);
  });
});

describe("the Excel sheet of a list (contracts §70.3)", () => {
  it("six parts, a bold frozen header, escaped strings, numbers only where the column says so, never a formula; audited", async () => {
    const p = await plant();
    const res = await post(p.operator, "/api/print/table.xlsx", {
      list: "parts",
      title: "Parts: [main]",
      filters: "Stock: Below minimum",
      columns: [
        { label: "Code" },
        { label: "Name" },
        { label: "Stock", numeric: true },
        { label: "Unit cost", numeric: true, format: "price" },
      ],
      rows: [
        ["0012", 'Seal <b> & "kit"', "12", "0.035"],
        ["=SUM(A1:A9)", "+1 call @home\u0007", "-3", "n/a"],
        ["-1", "", "", "38.50"],
      ],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="lkup-parts-\d{4}-\d{2}-\d{2}\.xlsx"$/,
    );
    const files = unzipSync(await bytesOf(res));
    expect(Object.keys(files).sort()).toEqual(
      [
        "[Content_Types].xml",
        "_rels/.rels",
        "xl/_rels/workbook.xml.rels",
        "xl/styles.xml",
        "xl/workbook.xml",
        "xl/worksheets/sheet1.xml",
      ].sort(),
    );
    const workbook = strFromU8(files["xl/workbook.xml"] ?? new Uint8Array());
    expect(workbook).toContain('<sheet name="Parts main" sheetId="1" r:id="rId1"/>');
    const styles = strFromU8(files["xl/styles.xml"] ?? new Uint8Array());
    expect(styles).toContain("<b/>");
    const xml = strFromU8(files["xl/worksheets/sheet1.xml"] ?? new Uint8Array());
    expect(xml).toContain('state="frozen"');
    expect(xml).toContain('ySplit="1"');
    expect(xml).not.toContain("<f>");
    expect(xml).not.toContain("\u0007");
    expect(xml).toContain("Seal &lt;b&gt; &amp; &quot;kit&quot;");
    expect(xml).toMatch(/<c r="A1" s="1" t="inlineStr">/);
    const { grid, types } = sheetGrid(xml);
    expect(grid).toEqual([
      ["Code", "Name", "Stock", "Unit cost"],
      ["0012", 'Seal <b> & "kit"', "12", "0.035"],
      ["=SUM(A1:A9)", "+1 call @home", "-3", "n/a"],
      ["-1", "", "", "38.50"],
    ]);
    // a code that looks like a number stays text; the numeric columns are numbers; "n/a" is text
    expect(types[1]).toEqual(["s", "s", "n", "n"]);
    expect(types[2]).toEqual(["s", "s", "n", "s"]);
    expect(types[3]?.[0]).toBe("s");
    expect(xml).toMatch(/<c r="D2" s="3"><v>0\.035<\/v><\/c>/);
    const audit = p.s.runtime.listAudit(10).filter((e) => e.what === "export");
    expect(audit.map((a) => a.detail)).toContainEqual({
      dataset: "list_xlsx",
      format: "xlsx",
      rows: 3,
      list: "parts",
    });
  });

  it("Settings → Export: each dataset's xlsx is its CSV cell by cell, money and counts as numbers", async () => {
    const p = await plant();
    const t = p.s.clock.now();
    await seed(p.s, [
      {
        entity: "part",
        entity_id: ulid(t),
        kind: "create",
        payload: {
          site_id: p.site,
          name: "Seal, kit",
          code: "P-0001",
          unit: "pcs",
          unit_cost: 38.5,
          min_qty: 4,
          created_at: t,
          updated_at: t,
        },
      },
      {
        entity: "part",
        entity_id: ulid(t + 1),
        kind: "create",
        payload: {
          site_id: p.site,
          name: "=cmd|' /C calc'!A0",
          code: "P-0002",
          unit: "m",
          unit_cost: 0.035,
          created_at: t,
          updated_at: t,
        },
      },
    ]);
    for (const dataset of ["parts", "work-orders", "procedures", "assets"]) {
      const csv = await p.manager.fetch(`/api/export/${dataset}.csv`);
      expect(csv.status).toBe(200);
      const records = parseCsv(await csv.text()).map((r) =>
        // the CSV's guard against formulas (contracts §30) is a leading «'»; the sheet needs none
        r.map((cell) => (/^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell)),
      );
      const res = await p.manager.fetch(`/api/export/${dataset}.xlsx`);
      expect(res.status, dataset).toBe(200);
      expect(res.headers.get("content-disposition")).toMatch(
        new RegExp(`^attachment; filename="lkup-${dataset}-\\d{4}-\\d{2}-\\d{2}\\.xlsx"$`),
      );
      const files = unzipSync(await bytesOf(res));
      const { grid, types } = sheetGrid(
        strFromU8(files["xl/worksheets/sheet1.xml"] ?? new Uint8Array()),
      );
      const width = records[0]?.length ?? 0;
      expect(grid.map((r) => [...r, ...Array(width - r.length).fill("")])).toEqual(records);
      if (dataset === "parts") {
        const header = records[0] ?? [];
        const row = types[1] ?? [];
        expect(row[header.indexOf("unit_cost")]).toBe("n");
        expect(row[header.indexOf("min_qty")]).toBe("n");
        expect(row[header.indexOf("stock")]).toBe("n");
        expect(row[header.indexOf("code")]).toBe("s");
        expect(grid[1]?.[header.indexOf("unit_cost")]).toBe("38.50");
      }
    }
    expect((await p.operator.fetch("/api/export/parts.xlsx")).status).toBe(403);
  });
});

describe("table and sheet helpers", () => {
  it("checks the body and pads short rows", () => {
    const ok = parseTableRequest({
      list: "pm",
      title: "PM",
      columns: [{ label: "A" }, { label: "B", align: "end", numeric: true }],
      rows: [["x"]],
    });
    expect(ok).toEqual({
      ok: true,
      table: {
        list: "pm",
        title: "PM",
        filters: "",
        columns: [{ label: "A" }, { label: "B", align: "end", numeric: true }],
        rows: [["x", ""]],
      },
    });
    expect(
      parseTableRequest({ list: "pm", title: "x".repeat(201), columns: [], rows: [] }),
    ).toEqual({ ok: false, error: "too_large", detail: "title" });
    expect(
      parseTableRequest({
        list: "pm",
        title: "",
        columns: [{ label: "A", align: "left" }],
        rows: [],
      }),
    ).toMatchObject({ ok: false, error: "invalid" });
  });

  it("widths fill the page: natural when they fit, minimums and shares when they do not", () => {
    const fit = columnWidths([100, 50], 600);
    expect(fit.reduce((a, b) => a + b, 0)).toBeCloseTo(600);
    expect(fit[0]).toBeGreaterThan(fit[1] ?? 0);
    // a wide column is capped at 40 % of the page; the rest share the slack
    const capped = columnWidths([400, 400, 30], 500);
    expect(capped[0]).toBeCloseTo(200 + 70 / 3);
    const tight = columnWidths([180, 180, 180, 30], 500);
    expect(tight.reduce((a, b) => a + b, 0)).toBeCloseTo(500);
    expect(tight[3]).toBe(30);
    expect(tight[0]).toBeCloseTo(44 + 338 / 3);
    const many = columnWidths(Array(20).fill(100), 700);
    expect(many.reduce((a, b) => a + b, 0)).toBeCloseTo(700);
  });

  it("letters, sheet names and XML text", () => {
    expect([0, 25, 26, 51, 701, 702].map(columnLetters)).toEqual([
      "A",
      "Z",
      "AA",
      "AZ",
      "ZZ",
      "AAA",
    ]);
    expect(sheetName("Work orders")).toBe("Work orders");
    expect(sheetName("a/b:c*d?[e]")).toBe("a b c d e");
    expect(sheetName("'quoted'")).toBe("quoted");
    expect(sheetName("")).toBe("Sheet1");
    expect([...sheetName("x".repeat(40))].length).toBe(31);
    expect(xmlText('a\u0000b\r\nc & <d> "e"￿')).toBe("ab\nc &amp; &lt;d&gt; &quot;e&quot;");
    const bytes = xlsxBytes({ name: "S", columns: [{ label: "A" }], rows: [] }, T0);
    expect(Object.keys(unzipSync(bytes))).toHaveLength(6);
  });
});
