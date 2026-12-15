// The page layout of the server's PDFs (contracts §66, §135; plan 6.1 П1, decision 10 of part XI):
// the work order sheet, the `/report` poster, the list tables and the purchase order are drawn with
// `pdf-lib` in the standard Helvetica — a WinAnsi font, which covers English and Spanish — in the
// colours of the organization's document theme (`@lkup/schema` `resolveDocStyle`, §135.1): a band
// across the top edge of the first page, the accent colour for numbers and headings, tinted table
// headers and zebra rows; the `classic` preset draws §66's black on white without any fill. `fitText`
// keeps every other character readable: typographic spaces become a space, arrows and comparison
// signs their ASCII spelling (`→` → `->`, `≤` → `<=`), a letter with an accent outside the set its
// plain letter (`ő` → `o`, `ș` → `s`), anything else `?` — and says when the text lost something
// that way (`lossy`). A sheet whose text loses something in Helvetica is drawn again, entirely,
// in DejaVu Sans (contracts §66.9, `pdf-fonts.ts`, embedded as a subset), where only what DejaVu
// lacks (CJK, emoji) still becomes `?`. `Sheet` flows text down the page and starts a new one when
// the next line would run into the footer; the QR code is drawn as filled squares
// (`qrcode-generator`), so it prints crisply at any size.

import {
  chartColors,
  DOC_THEME_DEFAULT,
  type DocStyle,
  type DocTheme,
  type Rgb,
  resolveDocStyle,
} from "@lkup/schema";
import {
  chartTicks,
  type PrintChart,
  type PrintKpi,
  printChartExtent,
} from "@lkup/schema/report-data";
import {
  type Color,
  PageSizes,
  type PDFDocument,
  type PDFFont,
  type PDFImage,
  type PDFPage,
  rgb,
  StandardFonts,
} from "pdf-lib";
import qrcode from "qrcode-generator";
import type { UnicodeFonts } from "./pdf-fonts.ts";

export type Paper = "a4" | "letter";

const PAPER_SIZE: Record<Paper, [number, number]> = {
  a4: PageSizes.A4 as [number, number],
  letter: PageSizes.Letter as [number, number],
};

/** Regions that print on Letter: the US and its neighbours in the Americas that use it too. */
const LETTER_REGIONS = new Set(["US", "CA", "MX", "PR", "PH", "CL", "CO", "VE"]);

/** The region of a BCP 47 tag (`en-US` → `US`, `es` → `ES` by likely subtags), or null. */
export function regionOf(locale: string | null | undefined): string | null {
  if (typeof locale !== "string" || locale.trim() === "") return null;
  try {
    return new Intl.Locale(locale.trim()).maximize().region ?? null;
  } catch {
    return null;
  }
}

/** A4, or Letter where the site's locale says so (contracts §66.2: US → Letter). */
export function paperFor(locale: string | null | undefined): Paper {
  const region = regionOf(locale);
  return region !== null && LETTER_REGIONS.has(region) ? "letter" : "a4";
}

/** The `classic` preset's ink, labels and hairlines (contracts §66); the QR codes are always black. */
export const BLACK = rgb(0, 0, 0);
export const GREY = rgb(0.35, 0.35, 0.35);
export const RULE = rgb(0.6, 0.6, 0.6);

/** A theme colour as pdf-lib takes it. */
export const pdfColor = (c: Rgb): Color => rgb(c.r, c.g, c.b);

/** Contracts §135.2: the band across the top edge of the first page, and the strip of the next ones. */
export const BAND_HEIGHT = 22;
export const STRIP_HEIGHT = 4;
/** The logo under the band (or beside the organization's name in `classic`): fit into this. */
export const LOGO_W = 150;
export const LOGO_H = 40;

/** Bytes of a stored image (the logo, a drawn signature) and its type. */
export interface PdfImageBytes {
  bytes: Uint8Array;
  mime: string;
}

/** What the head of every document names (contracts §135.2). */
export interface DocHead {
  logo: PdfImageBytes | null;
  orgName: string;
  /** The document's kind («Work order»); "" for a list or the poster, whose title follows. */
  kind: string;
}

/** Characters outside WinAnsi that have an obvious spelling inside it. */
const SPELLED: Readonly<Record<string, string>> = {
  "←": "<-",
  "→": "->",
  "↔": "<->",
  "⇒": "=>",
  "≤": "<=",
  "≥": ">=",
  "≠": "!=",
  "−": "-",
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "―": "-",
  "′": "'",
  "″": '"',
  "✓": "v",
  "✔": "v",
  "✗": "x",
  "✘": "x",
  "№": "No.",
  "℃": "°C",
  "℉": "°F",
};

/**
 * `text` in the characters `supported` (the font's set): line ends and tabs become spaces, a
 * typographic space a space, the characters of `SPELLED` their spelling, an accented letter
 * outside the set its letter without the accent (when that is in the set), a stray combining mark
 * nothing, anything else `?` — so the sheet stays readable whatever was typed. `lossy`: something
 * other than a space or a `SPELLED` sign was changed (an accent dropped, a `?`), i.e. a font with
 * more characters would print the text more faithfully (contracts §66.9).
 */
export function fitText(
  text: string,
  supported: ReadonlySet<number>,
): { text: string; lossy: boolean } {
  let out = "";
  let lossy = false;
  for (const ch of text.normalize("NFC")) {
    const cp = ch.codePointAt(0) ?? 0;
    if (supported.has(cp)) {
      out += ch;
      continue;
    }
    const spelled = SPELLED[ch];
    if (spelled !== undefined) {
      out += spelled;
      continue;
    }
    if (/\s/u.test(ch)) {
      out += " ";
      continue;
    }
    lossy = true;
    if (/\p{M}/u.test(ch)) continue;
    const base = ch.normalize("NFD").replace(/\p{M}+/gu, "");
    if (base !== "" && [...base].every((c) => supported.has(c.codePointAt(0) ?? 0))) {
      out += base;
      continue;
    }
    out += "?";
  }
  return { text: out, lossy };
}

/** `fitText` without the verdict: the text Helvetica (or the given set) can draw. */
export function winAnsi(text: string, supported: ReadonlySet<number>): string {
  return fitText(text, supported).text;
}

/** The characters a font draws, without the control characters (a line end, a tab → a space). */
function drawable(codes: readonly number[]): Set<number> {
  return new Set(codes.filter((c) => c >= 0x20 && (c < 0x7f || c > 0x9f)));
}

export interface TextStyle {
  size?: number;
  bold?: boolean;
  color?: Color;
}

/** Line height for a font size. */
export const lineHeight = (size: number): number => size * 1.3;

/** A flowing document: pages of one size, a cursor `y` from the top, a footer band kept free. */
export class Sheet {
  readonly doc: PDFDocument;
  readonly regular: PDFFont;
  readonly bold: PDFFont;
  readonly size: [number, number];
  readonly margin = 40;
  readonly footer = 26;
  readonly pages: PDFPage[] = [];
  /** The document theme resolved (contracts §135.1). */
  readonly style: DocStyle;
  /** The style's colours as pdf-lib takes them. */
  readonly ink: Color;
  readonly muted: Color;
  readonly ruleColor: Color;
  readonly accent: Color;
  readonly primary: Color;
  readonly onPrimary: Color;
  page!: PDFPage;
  /** The cursor: the top of the next thing drawn, in PDF points from the bottom. */
  y = 0;
  /** Drawn in DejaVu Sans (contracts §66.9), not Helvetica. */
  readonly unicode: boolean;
  /**
   * Some text lost a character Helvetica cannot draw (`fitText`'s `lossy`): the document should
   * be drawn again with the Unicode font. Never set on a Unicode sheet.
   */
  needsUnicode = false;
  private readonly charset: ReadonlySet<number>;

  private constructor(
    doc: PDFDocument,
    regular: PDFFont,
    bold: PDFFont,
    paper: Paper,
    unicode: boolean,
    landscape: boolean,
    style: DocStyle,
  ) {
    this.doc = doc;
    this.regular = regular;
    this.bold = bold;
    const [w, h] = PAPER_SIZE[paper];
    this.size = landscape ? [h, w] : [w, h];
    this.unicode = unicode;
    this.style = style;
    this.ink = pdfColor(style.ink);
    this.muted = pdfColor(style.muted);
    this.ruleColor = pdfColor(style.rule);
    this.accent = pdfColor(style.accent);
    this.primary = pdfColor(style.primary);
    this.onPrimary = pdfColor(style.onPrimary);
    // Helvetica and Helvetica-Bold share the WinAnsi set; of DejaVu's two, what both draw.
    const boldSet = new Set(bold.getCharacterSet());
    this.charset = drawable(regular.getCharacterSet().filter((c) => boldSet.has(c)));
  }

  /**
   * A sheet on a new page: in Helvetica, or with `fonts` in DejaVu Sans and DejaVu Sans Bold,
   * embedded as subsets (only the glyphs drawn). `landscape`: the page turned (the list tables of
   * contracts §70.2). `theme`: the organization's document theme (§135.1; the default until the
   * setting of §135.4 exists).
   */
  static async create(
    doc: PDFDocument,
    paper: Paper,
    fonts?: UnicodeFonts,
    landscape = false,
    theme: DocTheme = DOC_THEME_DEFAULT,
  ): Promise<Sheet> {
    let regular: PDFFont;
    let bold: PDFFont;
    if (fonts) {
      doc.registerFontkit(fonts.fontkit);
      regular = await doc.embedFont(fonts.regular, { subset: true });
      bold = await doc.embedFont(fonts.bold, { subset: true });
    } else {
      regular = await doc.embedFont(StandardFonts.Helvetica);
      bold = await doc.embedFont(StandardFonts.HelveticaBold);
    }
    const sheet = new Sheet(
      doc,
      regular,
      bold,
      paper,
      fonts !== undefined,
      landscape,
      resolveDocStyle(theme),
    );
    sheet.newPage();
    return sheet;
  }

  get left(): number {
    return this.margin;
  }

  get right(): number {
    return this.size[0] - this.margin;
  }

  /** The width between the margins. */
  get width(): number {
    return this.size[0] - 2 * this.margin;
  }

  get top(): number {
    return this.size[1] - this.margin;
  }

  /** The lowest `y` content may reach: above the footer band. */
  get bottom(): number {
    return this.margin + this.footer;
  }

  newPage(): void {
    this.page = this.doc.addPage(this.size);
    this.pages.push(this.page);
    this.y = this.top;
    // Contracts §135.2: the pages after the first carry a strip where the first has its band.
    if (this.style.band && this.pages.length > 1) {
      this.fill(0, this.size[1] - STRIP_HEIGHT, this.size[0], STRIP_HEIGHT, this.primary);
    }
  }

  /** Starts a new page unless `height` still fits above the footer. */
  ensure(height: number): void {
    if (this.y - height < this.bottom && this.y < this.top) this.newPage();
  }

  space(points: number): void {
    this.y -= points;
  }

  font(bold = false): PDFFont {
    return bold ? this.bold : this.regular;
  }

  /** `text` as the font can draw it (`fitText`); notes when Helvetica lost a character. */
  clean(text: string): string {
    const fitted = fitText(text, this.charset);
    if (fitted.lossy && !this.unicode) this.needsUnicode = true;
    return fitted.text;
  }

  measure(text: string, size: number, bold = false): number {
    return this.font(bold).widthOfTextAtSize(this.clean(text), size);
  }

  /**
   * `text` broken into lines no wider than `width`: at its own line ends, then between words; a
   * word longer than the line is broken where it must.
   */
  wrap(text: string, size: number, width: number, bold = false): string[] {
    const font = this.font(bold);
    const fits = (s: string): boolean => font.widthOfTextAtSize(s, size) <= width;
    const out: string[] = [];
    for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
      const words = this.clean(paragraph).split(" ");
      let line = "";
      for (const word of words) {
        const candidate = line === "" ? word : `${line} ${word}`;
        if (fits(candidate)) {
          line = candidate;
          continue;
        }
        if (line !== "") out.push(line);
        line = "";
        let rest = word;
        while (rest !== "" && !fits(rest)) {
          let cut = rest.length - 1;
          while (cut > 1 && !fits(rest.slice(0, cut))) cut--;
          out.push(rest.slice(0, cut));
          rest = rest.slice(cut);
        }
        line = rest;
      }
      out.push(line);
    }
    return out;
  }

  /** Draws one line with its baseline at `baseline` (no flow, no wrap). */
  draw(text: string, x: number, baseline: number, style: TextStyle = {}, page = this.page): void {
    const clean = this.clean(text);
    if (clean === "") return;
    page.drawText(clean, {
      x,
      y: baseline,
      size: style.size ?? 10,
      font: this.font(style.bold),
      color: style.color ?? this.ink,
    });
  }

  /** Wrapped text at the cursor, flowing onto new pages; returns the number of lines. */
  paragraph(text: string, style: TextStyle = {}, x = this.left, width = this.width): number {
    const size = style.size ?? 10;
    const lines = this.wrap(text, size, width - (x - this.left), style.bold);
    for (const line of lines) {
      this.ensure(lineHeight(size));
      this.draw(line, x, this.y - size, style);
      this.y -= lineHeight(size);
    }
    return lines.length;
  }

  /** A hairline across the page at the cursor. */
  rule(color = this.ruleColor): void {
    this.page.drawLine({
      start: { x: this.left, y: this.y },
      end: { x: this.right, y: this.y },
      thickness: 0.5,
      color,
    });
  }

  /** A section heading: a little space, the title in bold in the accent colour, a hairline under it. */
  heading(title: string, size = 12): void {
    this.ensure(lineHeight(size) + 30);
    this.space(10);
    this.draw(title, this.left, this.y - size, { size, bold: true, color: this.accent });
    this.y -= lineHeight(size) + 1;
    this.rule();
    this.space(4);
  }

  /** An empty square (a box to tick on paper) with its lower left corner at (x, y). */
  box(x: number, y: number, side: number, page = this.page): void {
    page.drawRectangle({
      x,
      y,
      width: side,
      height: side,
      borderColor: this.ink,
      borderWidth: 0.8,
    });
  }

  /** An empty frame (a signature box, a notes area). */
  frame(x: number, y: number, width: number, height: number, page = this.page): void {
    page.drawRectangle({ x, y, width, height, borderColor: this.ruleColor, borderWidth: 0.6 });
  }

  /** A line to write on, from x to x + width at height y. */
  writeLine(x: number, y: number, width: number, page = this.page): void {
    page.drawLine({ start: { x, y }, end: { x: x + width, y }, thickness: 0.5, color: this.muted });
  }

  image(image: PDFImage, x: number, y: number, width: number, height: number): void {
    this.page.drawImage(image, { x, y, width, height });
  }

  /** A filled rectangle without a border, lower left corner at (x, y). */
  fill(x: number, y: number, width: number, height: number, color: Color, page = this.page): void {
    page.drawRectangle({ x, y, width, height, color, borderWidth: 0 });
  }

  /**
   * The background of a table row `height` tall under the cursor (contracts §135.2: the header
   * row's tint, the zebra of every other row); nothing when the style has none.
   */
  rowFill(height: number, color: Rgb | null): void {
    if (color === null) return;
    this.fill(this.left, this.y - height, this.width, height, pdfColor(color));
  }

  /** `text` cut with an ellipsis to fit `width` at `size`. */
  fitLine(text: string, size: number, width: number, bold = false): string {
    const clean = this.clean(text);
    if (this.font(bold).widthOfTextAtSize(clean, size) <= width) return clean;
    let cut = clean.length;
    while (cut > 0 && this.font(bold).widthOfTextAtSize(`${clean.slice(0, cut)}…`, size) > width)
      cut--;
    return `${clean.slice(0, cut).trimEnd()}…`;
  }

  /**
   * The band across the top edge of the first page (contracts §135.2): the organization's name on
   * the left, the document's kind on the right, on the primary colour. It sits inside
   * the top margin, so the flow below does not move. Nothing in a style without a band.
   */
  band(orgName: string, kind: string, page = this.page): void {
    if (!this.style.band) return;
    const [w, h] = this.size;
    this.fill(0, h - BAND_HEIGHT, w, BAND_HEIGHT, pdfColor(this.style.bandFill), page);
    if (this.style.bandAccent) this.fill(0, h - BAND_HEIGHT - 3, w, 3, this.primary, page);
    const bandText = pdfColor(this.style.bandText);
    const size = 8.5;
    const baseline = h - BAND_HEIGHT + (BAND_HEIGHT - size) / 2 + 1;
    const kindText = kind.trim() === "" ? "" : this.fitLine(kind, size, this.width / 2);
    const kindW = kindText === "" ? 0 : this.font(false).widthOfTextAtSize(kindText, size);
    const nameW = this.width - kindW - (kindW > 0 ? 16 : 0);
    const name = this.fitLine(orgName, size, nameW, true);
    this.draw(name, this.left, baseline, { size, bold: true, color: bandText }, page);
    if (kindText !== "")
      this.draw(kindText, this.right - kindW, baseline, { size, color: bandText }, page);
  }

  /**
   * The head of a document (contracts §135.2): the band, then the logo (fit into 150 × 40) under
   * it; in `classic` the §66 head — the logo and the organization's name beside it, the kind left
   * for `titleLine`. Moves the cursor below what it drew.
   */
  async header(head: DocHead): Promise<void> {
    const top = this.y;
    let image: PDFImage | null = null;
    if (head.logo) image = await embedImage(this.doc, head.logo.bytes, head.logo.mime);
    if (this.style.band) {
      this.band(head.orgName, head.kind);
      if (image) {
        const [w, h] = fit(image, LOGO_W, LOGO_H);
        this.image(image, this.left, top - h, w, h);
        this.y = top - h - 10;
      }
      return;
    }
    let logoW = 0;
    let logoH = 0;
    if (image) {
      [logoW, logoH] = fit(image, LOGO_W, 46);
      this.image(image, this.left, top - logoH, logoW, logoH);
    }
    const nameX = logoW > 0 ? this.left + logoW + 10 : this.left;
    const nameBaseline = logoH > 0 ? top - logoH / 2 - 4 : top - 11;
    this.draw(head.orgName, nameX, nameBaseline, { size: 11, bold: true });
    this.y = top - Math.max(logoH, 14) - 12;
  }

  /**
   * The document's number, large in the accent colour; in `classic` the kind follows it as a grey
   * label (in a banded style the band already says it).
   */
  titleLine(number: string, kind: string): void {
    const size = 22;
    this.draw(number, this.left, this.y - size, { size, bold: true, color: this.accent });
    if (!this.style.band) {
      this.draw(kind, this.left + this.measure(number, size, true) + 10, this.y - size, {
        size: 10,
        color: this.muted,
      });
    }
    this.y -= lineHeight(size);
  }

  /**
   * The footer of every page: a hairline over it in a banded style, `left` («Printed … by …») and
   * `right(page, pages)` (the page label) in the muted colour.
   */
  footerLines(left: string, right: (page: number, pages: number) => string): void {
    const n = this.pages.length;
    this.pages.forEach((page, i) => {
      const baseline = this.margin;
      if (this.style.band) {
        page.drawLine({
          start: { x: this.left, y: baseline + 13 },
          end: { x: this.right, y: baseline + 13 },
          thickness: 0.5,
          color: this.ruleColor,
        });
      }
      this.draw(left, this.left, baseline, { size: 8, color: this.muted }, page);
      const label = right(i + 1, n);
      const lw = this.measure(label, 8);
      this.draw(label, this.right - lw, baseline, { size: 8, color: this.muted }, page);
    });
  }
}

/** Embeds a PNG or JPEG; null for another type or bytes the library cannot read. */
export async function embedImage(
  doc: PDFDocument,
  bytes: Uint8Array,
  mime: string,
): Promise<PDFImage | null> {
  try {
    const type = mime.toLowerCase();
    if (type === "image/png") return await doc.embedPng(bytes);
    if (type === "image/jpeg" || type === "image/jpg") return await doc.embedJpg(bytes);
    return null;
  } catch {
    return null;
  }
}

/** The size of `image` scaled to fit `width` × `height`, never enlarged. */
export function fit(image: PDFImage, width: number, height: number): [number, number] {
  const scale = Math.min(width / image.width, height / image.height, 1);
  return [image.width * scale, image.height * scale];
}

/**
 * A QR code for `text` (error correction M, two modules of quiet zone inside the square) in the
 * `size` × `size` square whose lower left corner is (x, y): every run of dark modules in a row is
 * a rectangle of one path, filled at once, so no viewer draws a hairline seam between modules.
 */
export function drawQr(page: PDFPage, text: string, x: number, y: number, size: number): void {
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 2;
  const cell = size / (count + 2 * quiet);
  let path = "";
  for (let row = 0; row < count; row++) {
    let col = 0;
    while (col < count) {
      if (!qr.isDark(row, col)) {
        col++;
        continue;
      }
      const start = col;
      while (col < count && qr.isDark(row, col)) col++;
      path += `M${start} ${row}h${col - start}v1h${start - col}z`;
    }
  }
  // SVG units are modules, y down from the top left corner of the code.
  page.drawSvgPath(path, {
    x: x + quiet * cell,
    y: y + size - quiet * cell,
    scale: cell,
    color: BLACK,
    borderWidth: 0,
  });
}

// ----- a report's chart (contracts §135.7) -----

const CHART_HEIGHT = 170;
const CHART_TEXT = 7;

/**
 * Draws `chart` at the cursor across the page: the measure over the value axis, round ticks with
 * hairlines, bars (stacked or side by side) or lines with square markers in the theme's chart
 * colours, the category labels under the axis (every n-th when they crowd), a legend when there
 * is more than one series, and `moreNote` when categories were left out. Moves the cursor below.
 */
export function drawChart(
  sheet: Sheet,
  chart: PrintChart,
  formatNumber: (n: number) => string,
  moreNote: string | null,
): void {
  const n = chart.categories.length;
  if (n === 0 || chart.series.length === 0) return;
  const colors = chartColors(sheet.style, chart.series.length).map(pdfColor);
  const legend = chart.series.length > 1;
  const legendH = legend ? lineHeight(CHART_TEXT) * Math.ceil(chart.series.length / 4) + 6 : 0;
  sheet.ensure(CHART_HEIGHT + 40 + legendH);
  const page = sheet.page;

  // the measure's label
  sheet.draw(chart.valueLabel, sheet.left, sheet.y - CHART_TEXT, {
    size: CHART_TEXT + 0.5,
    bold: true,
    color: sheet.muted,
  });
  const top = sheet.y - lineHeight(CHART_TEXT) - 4;

  const [lo, hi] = printChartExtent(chart);
  const ticks = chartTicks(lo, hi);
  const min = ticks[0] ?? 0;
  const max = ticks[ticks.length - 1] ?? 1;
  const tickLabels = ticks.map(formatNumber);
  const labelW = Math.max(...tickLabels.map((t) => sheet.measure(t, CHART_TEXT))) + 6;
  const x0 = sheet.left + labelW;
  const plotW = sheet.right - x0;
  const bottom = top - CHART_HEIGHT;
  const yOf = (v: number) => bottom + ((v - min) / (max - min || 1)) * CHART_HEIGHT;

  // the grid and the value labels
  ticks.forEach((t, i) => {
    const y = yOf(t);
    page.drawLine({
      start: { x: x0, y },
      end: { x: sheet.right, y },
      thickness: t === 0 ? 0.7 : 0.3,
      color: t === 0 ? sheet.ink : sheet.ruleColor,
    });
    const text = tickLabels[i] ?? "";
    sheet.draw(text, x0 - 4 - sheet.measure(text, CHART_TEXT), y - CHART_TEXT / 3, {
      size: CHART_TEXT,
      color: sheet.muted,
    });
  });

  const slot = plotW / n;
  const zero = yOf(0);
  if (chart.kind === "bar") {
    const groupW = slot * 0.7;
    const each = chart.stacked ? groupW : groupW / chart.series.length;
    for (let i = 0; i < n; i++) {
      const gx = x0 + i * slot + (slot - groupW) / 2;
      let pos = 0;
      let neg = 0;
      chart.series.forEach((s, k) => {
        const v = s.values[i];
        if (v === null || v === undefined || v === 0) return;
        const color = colors[k] as Color;
        if (chart.stacked) {
          const from = v >= 0 ? pos : neg;
          const to = from + v;
          if (v >= 0) pos = to;
          else neg = to;
          const y1 = yOf(Math.min(from, to));
          sheet.fill(gx, y1, each, Math.abs(yOf(to) - yOf(from)), color, page);
        } else {
          const y1 = Math.min(zero, yOf(v));
          sheet.fill(
            gx + k * each,
            y1,
            Math.max(each - 1, 0.5),
            Math.abs(yOf(v) - zero),
            color,
            page,
          );
        }
      });
    }
  } else {
    chart.series.forEach((s, k) => {
      const color = colors[k] as Color;
      let prev: { x: number; y: number } | null = null;
      s.values.forEach((v, i) => {
        if (v === null || v === undefined) {
          prev = null;
          return;
        }
        const point = { x: x0 + i * slot + slot / 2, y: yOf(v) };
        if (prev) page.drawLine({ start: prev, end: point, thickness: 1.4, color });
        sheet.fill(point.x - 1.8, point.y - 1.8, 3.6, 3.6, color, page);
        prev = point;
      });
    });
  }

  // the category labels: every n-th when the slots are narrow
  const every = Math.max(1, Math.ceil(36 / slot));
  const labelY = bottom - CHART_TEXT - 3;
  chart.categories.forEach((c, i) => {
    if (i % every !== 0) return;
    const room = slot * every - 2;
    const text = sheet.fitLine(c, CHART_TEXT, room);
    const cx = x0 + i * slot + slot / 2;
    const w = sheet.font(false).widthOfTextAtSize(text, CHART_TEXT);
    sheet.draw(
      text,
      Math.max(x0, cx - w / 2),
      labelY,
      { size: CHART_TEXT, color: sheet.muted },
      page,
    );
  });
  let y = labelY - lineHeight(CHART_TEXT) - 2;

  // the legend, four to a line
  if (legend) {
    const colW = sheet.width / 4;
    chart.series.forEach((s, k) => {
      const lx = sheet.left + (k % 4) * colW;
      const ly = y - Math.floor(k / 4) * lineHeight(CHART_TEXT);
      sheet.fill(lx, ly - 1, 7, 7, colors[k] as Color, page);
      const text = sheet.fitLine(s.label, CHART_TEXT, colW - 14);
      sheet.draw(text, lx + 10, ly, { size: CHART_TEXT }, page);
    });
    y -= legendH;
  }
  if (moreNote) {
    sheet.draw(
      moreNote,
      sheet.left,
      y - CHART_TEXT,
      { size: CHART_TEXT, color: sheet.muted },
      page,
    );
    y -= lineHeight(CHART_TEXT);
  }
  sheet.y = y - 8;
}

// ----- a report's KPI strip (contracts §135.8) -----

const KPI_HEIGHT = 48;

/**
 * Draws up to four tiles across the page at the cursor: each a tinted box (a frame in `classic`)
 * with its label in small muted type, the value large in the accent colour and an optional note.
 * Moves the cursor below.
 */
export function drawKpis(sheet: Sheet, kpis: readonly PrintKpi[]): void {
  if (kpis.length === 0) return;
  sheet.ensure(KPI_HEIGHT + 12);
  const gap = 10;
  const w = (sheet.width - gap * (kpis.length - 1)) / kpis.length;
  const top = sheet.y;
  const fill = sheet.style.headerFill;
  kpis.forEach((k, i) => {
    const x = sheet.left + i * (w + gap);
    if (fill) sheet.fill(x, top - KPI_HEIGHT, w, KPI_HEIGHT, pdfColor(fill));
    else sheet.frame(x, top - KPI_HEIGHT, w, KPI_HEIGHT);
    if (sheet.style.band) sheet.fill(x, top - KPI_HEIGHT, 3, KPI_HEIGHT, sheet.primary);
    const pad = 10;
    sheet.draw(sheet.fitLine(k.label, 7.5, w - 2 * pad), x + pad, top - 13, {
      size: 7.5,
      color: sheet.muted,
    });
    sheet.draw(sheet.fitLine(k.value, 16, w - 2 * pad, true), x + pad, top - 31, {
      size: 16,
      bold: true,
      color: sheet.accent,
    });
    if (k.note)
      sheet.draw(sheet.fitLine(k.note, 7.5, w - 2 * pad), x + pad, top - 42, {
        size: 7.5,
        color: sheet.muted,
      });
  });
  sheet.y = top - KPI_HEIGHT - 12;
}
