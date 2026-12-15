// The document theme in the drawn pages (contracts §135.2): the default theme fills the band and
// the table header in its colours, `classic` draws no fill at all; the text and the page count
// are the same either way (the band sits in the top margin).

import {
  DOC_THEME_DEFAULT,
  DOC_THEME_PRESET_DEFAULTS,
  DOC_THEME_PRESETS,
  type DocTheme,
} from "@lkup/schema";
import { unzlibSync } from "fflate";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { posterPdf } from "./poster-pdf.ts";
import { type TablePdfInput, tablePdf } from "./table-pdf.ts";

function streamText(stream: PDFRawStream): string {
  const filter = stream.dict.get(PDFName.of("Filter"));
  const data = filter === PDFName.of("FlateDecode") ? unzlibSync(stream.contents) : stream.contents;
  return new TextDecoder("latin1").decode(data);
}

/** The content of every page, as drawing operators. */
async function contentsOf(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => {
    const contents = page.node.Contents();
    return (contents instanceof PDFArray ? contents.asArray() : [contents])
      .map((ref) => (ref instanceof PDFRef ? doc.context.lookup(ref) : ref))
      .filter((x): x is PDFRawStream => x instanceof PDFRawStream)
      .map(streamText)
      .join("\n");
  });
}

/** Whether a page draws with an embedded font (one with a `ToUnicode` map), not Helvetica. */
async function embeddedFont(bytes: Uint8Array): Promise<boolean> {
  const doc = await PDFDocument.load(bytes);
  const page = doc.getPage(0);
  const fonts = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
  return [...(fonts?.entries() ?? [])].some(([, ref]) =>
    doc.context.lookup(ref, PDFDict).has(PDFName.of("ToUnicode")),
  );
}

/** The RGB fills of a page: every `r g b rg` that a filled path (`f`) follows. */
function fills(content: string): string[] {
  const out: string[] = [];
  let colour: string | null = null;
  for (const line of content.split("\n")) {
    const m = /^([\d.]+) ([\d.]+) ([\d.]+) rg$/.exec(line.trim());
    if (m) colour = `${round(m[1])} ${round(m[2])} ${round(m[3])}`;
    if (line.trim() === "f" && colour !== null) out.push(colour);
  }
  return out;
}

const round = (s: string | undefined): string => (Math.round(Number(s) * 100) / 100).toFixed(2);

function input(theme?: DocTheme, rows = 6): TablePdfInput {
  return {
    table: {
      list: "work_orders",
      title: "Work orders",
      filters: "Status: Open",
      columns: [{ label: "Number" }, { label: "Title" }, { label: "Hours", align: "end" }],
      rows: Array.from({ length: rows }, (_, i) => [`WO-${i + 1}`, `Row ${i + 1}`, String(i)]),
    },
    lang: "en",
    orgName: "Acme Plastics",
    logo: null,
    paper: "a4",
    printedAt: "Oct 9, 2026 at 9:00 AM",
    printedBy: "Ann Admin",
    now: Date.UTC(2026, 9, 9, 9),
    ...(theme ? { theme } : {}),
  };
}

/** The default primary `#15804d` as pdf-lib writes it. */
const PRIMARY = "0.08 0.50 0.30";

describe("the document theme on the page (contracts §135.2)", () => {
  it("the default theme fills the band in the primary colour and tints the header row and every other row", async () => {
    const [page] = await contentsOf(await tablePdf(input()));
    const drawn = fills(page ?? "");
    expect(drawn[0]).toBe(PRIMARY);
    // The header row's tint, then the zebra rows (rows 2, 4, 6 of six).
    expect(drawn.length).toBe(1 + 1 + 3);
    const tints = new Set(drawn.slice(1));
    expect(tints.size).toBe(2);
    for (const t of tints) expect(t).not.toBe(PRIMARY);
  });

  it("a theme's own colours reach the page; the pages after the first carry a strip", async () => {
    const theme: DocTheme = { ...DOC_THEME_DEFAULT, primary: "#1d4ed8", secondary: "#9ca3af" };
    const pages = await contentsOf(await tablePdf(input(theme, 120)));
    expect(pages.length).toBeGreaterThan(1);
    expect(fills(pages[0] ?? "")[0]).toBe("0.11 0.31 0.85");
    expect(fills(pages[1] ?? "")[0]).toBe("0.11 0.31 0.85");
  });

  it("classic draws no fill, and the same text on the same number of pages as the default", async () => {
    const classic = await contentsOf(
      await tablePdf(input({ ...DOC_THEME_DEFAULT, preset: "classic" }, 120)),
    );
    const modern = await contentsOf(await tablePdf(input(undefined, 120)));
    expect(classic.length).toBe(modern.length);
    for (const page of classic) expect(fills(page)).toEqual([]);
    const words = (pages: string[]) => pages.join("\n").match(/\(([^)]*)\) Tj/g) ?? [];
    expect(words(classic)).toEqual(words(modern));
  });

  it("the poster has the band too, and in classic only the QR's black", async () => {
    const poster = (theme?: DocTheme) =>
      posterPdf({
        orgName: "Acme Plastics",
        siteName: "Plant 1",
        locationName: null,
        url: "https://plant-pc:8420/report?s=01",
        logo: null,
        paper: "letter",
        now: Date.UTC(2026, 9, 9, 9),
        ...(theme ? { theme } : {}),
      });
    const [modern] = await contentsOf(await poster());
    expect(fills(modern ?? "")[0]).toBe(PRIMARY);
    // Only the QR code (always black) fills anything in classic.
    const [classic] = await contentsOf(await poster({ ...DOC_THEME_DEFAULT, preset: "classic" }));
    expect(new Set(fills(classic ?? ""))).toEqual(new Set(["0.00 0.00 0.00"]));
  });

  it("every preset draws the list and the poster in its own font and colours (contracts §135.4)", async () => {
    for (const preset of DOC_THEME_PRESETS) {
      const theme: DocTheme = { preset, ...DOC_THEME_PRESET_DEFAULTS[preset] };
      const bytes = await tablePdf(input(theme, 8));
      const [page] = await contentsOf(bytes);
      expect(await embeddedFont(bytes), preset).toBe(theme.font !== "helvetica");
      const drawn = fills(page ?? "");
      if (preset === "classic") expect(drawn).toEqual([]);
      else if (preset === "andon") expect(drawn.slice(0, 2)).toEqual(["0.07 0.07 0.09", PRIMARY]);
      else expect(drawn[0]).toBe(preset === "formal" ? "0.12 0.23 0.37" : PRIMARY);
      const poster = await posterPdf({
        orgName: "Acme Plastics",
        siteName: "Plant 1 — Hala Łukasza",
        locationName: null,
        url: "https://plant-pc:8420/report?s=01",
        logo: null,
        paper: "a4",
        now: Date.UTC(2026, 9, 9, 9),
        theme,
      });
      // a Polish name: Helvetica's sheet is drawn again in DejaVu, an embedded font draws it itself
      expect(await embeddedFont(poster), preset).toBe(true);
    }
  });

  it("a report's chart is drawn above the table in the theme's chart colours (contracts §135.7)", async () => {
    const chart = {
      kind: "bar" as const,
      stacked: true,
      valueLabel: "Work orders",
      categories: ["Jan", "Feb", "Mar"],
      series: [
        { label: "Line 1", values: [3, 1, 2] },
        { label: "Line 2", values: [1, null, 4] },
      ],
      hidden: 2,
    };
    const base = input(undefined, 2);
    const plain = await contentsOf(await tablePdf(base));
    const withChart = await contentsOf(
      await tablePdf({ ...base, table: { ...base.table, chart } }),
    );
    const fillsOf = (pages: string[]) => fills(pages[0] ?? "");
    // five bar segments (one value is null) and two legend swatches, in the primary and the secondary
    const added = fillsOf(withChart).length - fillsOf(plain).length;
    expect(added).toBe(5 + 2);
    expect(fillsOf(withChart).filter((f) => f === PRIMARY).length).toBeGreaterThanOrEqual(
      1 + 3 + 1,
    );
    const words = (withChart[0] ?? "").match(/<([0-9A-Fa-f]*)> Tj/g) ?? [];
    const texts = words.map((w) => {
      const hex = w.slice(1, w.indexOf(">"));
      let t = "";
      for (let i = 0; i < hex.length; i += 2)
        t += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
      return t;
    });
    for (const t of [
      "Work orders",
      "Jan",
      "Feb",
      "Mar",
      "Line 1",
      "Line 2",
      "2 more in the table below",
    ])
      expect(texts, t).toContain(t);
  });

  it("a report's KPI strip: tinted tiles with a primary edge, the words drawn (contracts §135.8)", async () => {
    const kpis = [
      { label: "This period", value: "42 h" },
      { label: "Previous period", value: "35 h" },
      { label: "Change", value: "+7 h (+20%)" },
      { label: "Records", value: "18", note: "15 in the period before" },
    ];
    const base = input(undefined, 2);
    const plain = fills((await contentsOf(await tablePdf(base)))[0] ?? "");
    const withKpis =
      (await contentsOf(await tablePdf({ ...base, table: { ...base.table, kpis } })))[0] ?? "";
    // four tiles and four primary edges
    expect(fills(withKpis).length - plain.length).toBe(8);
    expect(
      fills(withKpis).filter((f) => f === PRIMARY).length -
        plain.filter((f) => f === PRIMARY).length,
    ).toBe(4);
    const texts = (withKpis.match(/<([0-9A-Fa-f]*)> Tj/g) ?? []).map((w) => {
      const hex = w.slice(1, w.indexOf(">"));
      let t = "";
      for (let i = 0; i < hex.length; i += 2)
        t += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
      return t;
    });
    for (const t of ["This period", "42 h", "+7 h (+20%)", "15 in the period before"])
      expect(texts, t).toContain(t);
    // classic: frames, no fills
    const classic =
      (
        await contentsOf(
          await tablePdf({
            ...base,
            table: { ...base.table, kpis },
            theme: { ...DOC_THEME_DEFAULT, preset: "classic" },
          }),
        )
      )[0] ?? "";
    expect(fills(classic)).toEqual([]);
  });
});
