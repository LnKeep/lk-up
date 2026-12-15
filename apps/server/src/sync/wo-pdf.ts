// The work order sheet as a PDF (contracts §66.2; plan 6.1 П1, parity A1 "print / PDF with logo"):
// made on the server so it looks the same from every device (the phone app cannot print). One
// page or more, A4 or Letter by the site's locale: the logo and the organization's name, the
// number and the title, the facts (status, priority, type, category, site, the asset's location,
// the asset — every asset of a round, §62 — due, assignee and helpers, procedure, estimate), the
// description, the checklist with the answers per asset (a reading with its unit and limits,
// Pass/Fail, text, a photo as a thumbnail — or "Photo attached" when it cannot be embedded —, a
// signature as its drawing with the typed name, the signer and the time), failure codes and the five whys (§55), custom values (§41), labour, parts and
// other costs with the totals of `workOrderTotals` (§40), the last status changes and a QR code
// to the work order (`<link>/work-orders/<id>`, decision 12), in the organization's document theme
// (contracts §135: the band, the accent colour, tinted tables). A work order that is not done or
// closed prints as a form for paper work: empty boxes and lines for what is not answered yet,
// conditional items with the condition they wait for, and a notes area with "Done by / Date /
// Signature". Every page ends with "Printed <date> by <name>" in the site's zone and
// «WO-12 · page 2 of 3». The words come from `notify-texts.gen.ts` (EN/ES, the web's catalogs).
// Money: costs with exactly two decimals, unit prices with two to four (contracts §67,
// `UNIT_PRICE_DECIMALS`), with the site's currency sign like the screens. A sheet whose text
// Helvetica cannot draw is drawn again in DejaVu Sans (contracts §66.9, `Sheet.needsUnicode`).

import {
  type ChecklistItem,
  DOC_THEME_DEFAULT,
  type DocTheme,
  formatDuration,
  glOfWorkOrder,
  HOLD_REASONS,
  isPartsUse,
  laborCost,
  pmZone,
  roundMoney,
  signatureMeaningOf,
  UNIT_PRICE_DECIMALS,
  WO_PDF_DEFAULTS,
  WO_PDF_PHOTO_SCALE,
  type WoPdfOptions,
  workOrderTotals,
} from "@lkup/schema";
import { type AppendRow, countingAnswers, type EditableState, roundSlots } from "@lkup/sync";
import { PDFDocument, type PDFImage } from "pdf-lib";
import {
  countsAsCost,
  customColumnsOf,
  customValuesOf,
  type ExportView,
  glLookupOf,
  locationPath,
  procedureTitleOf,
} from "./export.ts";
import type { PdfText } from "./notify-texts.gen.ts";
import { type NotifyLocale, pdfWord } from "./notify-texts.ts";
import { renderInTheme, type UnicodeFonts } from "./pdf-fonts.ts";
import {
  drawQr,
  embedImage,
  fit,
  lineHeight,
  type PdfImageBytes,
  paperFor,
  regionOf,
  Sheet,
} from "./pdf-layout.ts";

export type { PdfImageBytes } from "./pdf-layout.ts";

/** What every sheet of one request shares. */
export interface PdfEnv {
  /** The actor's projection (the export's view): nothing the person could not read. */
  view: ExportView;
  lang: NotifyLocale;
  now: number;
  /** The person printing ("Printed … by <name>"). */
  printedBy: string;
  /** `https://host:port` the QR codes point at (the org's link address, else the request's). */
  linkBase: string;
  orgName: string;
  orgCurrency: string | null;
  logo: PdfImageBytes | null;
  /** The organization's document theme (contracts §135.1); the default when absent. */
  theme?: DocTheme;
  /** What the sheet includes (contracts §135.6); the defaults when absent. */
  options?: WoPdfOptions;
  /**
   * A stored blob's bytes, or null when the server does not hold it (yet), it is larger than
   * `limit` bytes, or a restricted document names it (contracts §50, §66.8).
   */
  blob: (sha: string, limit?: number) => PdfImageBytes | null;
}

const MAX_HISTORY = 10;

const MB = 1024 * 1024;
/** Contracts §66.8: a photo larger than this prints as «Photo attached». */
export const PHOTO_MAX_BYTES = 4 * MB;
/** Contracts §66.8: the photo bytes one sheet embeds at most. */
export const SHEET_PHOTO_BUDGET = 12 * MB;
/** Contracts §66.8: the photo bytes one zip (§66.3) embeds at most, across its sheets in order. */
export const ZIP_PHOTO_BUDGET = 64 * MB;

/** Photo bytes still allowed (the zip's, shared by its sheets). */
export interface PhotoBudget {
  left: number;
}

/** Points in a millimetre. */
const MM = 72 / 25.4;
/** Contracts §66.8: a thumbnail is at most 60 × 45 mm. */
const PHOTO_W = 60 * MM;
const PHOTO_H = 45 * MM;

/**
 * The photos of one sheet (contracts §66.8): a PNG or JPEG answer the server holds, of at most
 * `PHOTO_MAX_BYTES`, embedded as it is (the phone downscaled it already) while the sheet's budget
 * — and the zip's, when there is one — still has room for it; anything else (not uploaded yet,
 * HEIC, a broken file, too large, the budget spent) is null and prints as words. One sha is
 * embedded once per sheet.
 */
class Photos {
  private sheetLeft = SHEET_PHOTO_BUDGET;
  private readonly embedded = new Map<string, PDFImage | null>();

  constructor(
    private readonly doc: PDFDocument,
    private readonly env: PdfEnv,
    private readonly zip: PhotoBudget | null,
  ) {}

  async image(sha: string): Promise<PDFImage | null> {
    const known = this.embedded.get(sha);
    if (known !== undefined) return known;
    const image = await this.embed(sha);
    this.embedded.set(sha, image);
    return image;
  }

  private async embed(sha: string): Promise<PDFImage | null> {
    const stored = this.env.blob(sha, PHOTO_MAX_BYTES);
    if (!stored) return null;
    const mime = stored.mime.toLowerCase();
    if (mime !== "image/jpeg" && mime !== "image/png") return null;
    const size = stored.bytes.byteLength;
    if (size > PHOTO_MAX_BYTES || size > this.sheetLeft) return null;
    if (this.zip && size > this.zip.left) return null;
    const image = await embedImage(this.doc, stored.bytes, mime);
    if (!image) return null;
    this.sheetLeft -= size;
    if (this.zip) this.zip.left -= size;
    return image;
  }
}

function str(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function num(fields: Readonly<Record<string, unknown>>, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The work order when the view holds it live (not deleted), else null. */
export function readableWorkOrder(view: ExportView, id: string): EditableState | null {
  const s = view.get("work_order", id);
  return s?.cls === "editable" && s.fields.deleted_at == null ? s : null;
}

/** `en-US`, `es-MX`, `es-US`: the language of the sheet with the site's region (number style). */
export function formatLocale(lang: NotifyLocale, siteLocale: string | null): string {
  const region = regionOf(siteLocale);
  return region ? `${lang}-${region}` : lang;
}

/** Dates, numbers and money as the site reads them, in the sheet's language. */
export class Formats {
  readonly locale: string;
  readonly zone: string;
  private readonly day: Intl.DateTimeFormat;
  private readonly moment: Intl.DateTimeFormat;
  private readonly number: Intl.NumberFormat;
  private readonly cost: Intl.NumberFormat;
  private readonly unit: Intl.NumberFormat;

  constructor(lang: NotifyLocale, siteLocale: string | null, zone: string, currency: string) {
    this.locale = formatLocale(lang, siteLocale);
    this.zone = pmZone(zone);
    this.day = new Intl.DateTimeFormat(this.locale, { dateStyle: "medium", timeZone: this.zone });
    this.moment = new Intl.DateTimeFormat(this.locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: this.zone,
    });
    this.number = new Intl.NumberFormat(this.locale, { maximumFractionDigits: 3 });
    this.cost = moneyFormat(this.locale, currency, 2, 2);
    this.unit = moneyFormat(this.locale, currency, 2, UNIT_PRICE_DECIMALS);
  }

  date(ms: number): string {
    return this.day.format(ms);
  }

  dateTime(ms: number): string {
    return this.moment.format(ms);
  }

  num(value: number): string {
    return this.number.format(value);
  }

  /** A cost: exactly two decimals (contracts §67.2). */
  money(value: number): string {
    return this.cost.format(roundMoney(value));
  }

  /** A unit price: two to four decimals (contracts §67.1). */
  unitPrice(value: number): string {
    return this.unit.format(value);
  }
}

function moneyFormat(locale: string, currency: string, min: number, max: number) {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: min,
      maximumFractionDigits: max,
    });
  } catch {
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: min,
      maximumFractionDigits: max,
    });
  }
}

/** An asset as the sheet names it: `A-0001 Filler 1`. */
function assetLabel(view: ExportView, id: unknown): string {
  const asset = view.get("asset", id);
  if (!asset) return "";
  return [str(asset.fields, "code"), str(asset.fields, "name")].filter(Boolean).join(" ");
}

function personName(view: ExportView, id: unknown): string {
  return view.field("person", id, "name");
}

/** A failure code as `E-12 Bearing worn`. */
function codeLabel(view: ExportView, id: unknown): string {
  const code = view.get("failure_code", id);
  if (!code) return "";
  return [str(code.fields, "code"), str(code.fields, "name")].filter(Boolean).join(" ");
}

function checklistItems(snapshot: unknown): ChecklistItem[] {
  if (typeof snapshot !== "object" || snapshot === null) return [];
  const items = (snapshot as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  return items.filter(
    (i): i is ChecklistItem =>
      typeof i === "object" &&
      i !== null &&
      typeof (i as { id?: unknown }).id === "string" &&
      typeof (i as { kind?: unknown }).kind === "string",
  );
}

/**
 * Why a work order was put on hold, as the history row says it (contracts §112.5): the label of the
 * plant's own reason the row names (a removed one keeps its label — paper has no «removed»), else the
 * built-in reason in words; null when the row is no hold with a reason (a start, a return, a
 * reopen). A row of before migration 0056 names no def and prints «Other reason».
 */
function holdWords(
  view: ExportView,
  fields: Readonly<Record<string, unknown>>,
  w: (name: PdfText, values?: Record<string, string | null>) => string,
): string | null {
  if (str(fields, "to_status") !== "on_hold") return null;
  const reason = str(fields, "reason");
  if (reason === null || !HOLD_REASON_CODES.has(reason)) return null;
  if (reason === "other") {
    const label = view.field("hold_reason_def", fields.reason_def_id, "label").trim();
    if (label !== "") return label;
  }
  return w(`hold_${reason}` as PdfText);
}

const HOLD_REASON_CODES: ReadonlySet<string> = new Set(HOLD_REASONS);

function liveRows(view: ExportView, entity: string, woId: string): AppendRow[] {
  return view
    .all(entity)
    .filter(
      (s): s is AppendRow =>
        s.cls === "row" && s.retracted_by === null && s.fields.work_order_id === woId,
    );
}

/** What fills the answer column of one checklist row. */
type Answer =
  | { kind: "words"; text: string; bold?: boolean; notes?: string[] }
  | { kind: "choices"; choices: string[]; notes?: string[] }
  | { kind: "blank"; suffix?: string; lines?: number; notes?: string[] }
  | { kind: "signature"; image: PDFImage | null; notes: string[] }
  | { kind: "photo"; image: PDFImage; scale: number }
  | { kind: "signatureBlank"; name: string };

const ROW_SIZE = 10;
const NOTE_SIZE = 8;
const BOX = 8;
const SIGNATURE_W = 150;
const SIGNATURE_H = 45;
const BLANK_LINE = 18;

function answerHeight(sheet: Sheet, a: Answer, width: number): number {
  const notes = "notes" in a && a.notes ? a.notes.length * lineHeight(NOTE_SIZE) : 0;
  switch (a.kind) {
    case "words":
      return sheet.wrap(a.text, ROW_SIZE, width, a.bold).length * lineHeight(ROW_SIZE) + notes;
    case "choices":
      return lineHeight(ROW_SIZE) + notes;
    case "blank":
      return (a.lines ?? 1) * BLANK_LINE + notes;
    case "signature": {
      const h = a.image ? fit(a.image, SIGNATURE_W, SIGNATURE_H)[1] + 4 : 0;
      return h + notes;
    }
    case "signatureBlank":
      return SIGNATURE_H + 4 + BLANK_LINE;
    case "photo":
      return fit(a.image, Math.min(PHOTO_W * a.scale, width), PHOTO_H * a.scale)[1] + 4;
  }
}

function drawAnswer(sheet: Sheet, a: Answer, x: number, top: number, width: number): void {
  let y = top;
  const notes = (list: readonly string[] | undefined) => {
    for (const note of list ?? []) {
      sheet.draw(note, x, y - NOTE_SIZE, { size: NOTE_SIZE, color: sheet.muted });
      y -= lineHeight(NOTE_SIZE);
    }
  };
  switch (a.kind) {
    case "words":
      for (const line of sheet.wrap(a.text, ROW_SIZE, width, a.bold)) {
        sheet.draw(line, x, y - ROW_SIZE, { size: ROW_SIZE, bold: a.bold });
        y -= lineHeight(ROW_SIZE);
      }
      notes(a.notes);
      return;
    case "choices": {
      let cx = x;
      for (const choice of a.choices) {
        sheet.box(cx, y - ROW_SIZE + 0.5, BOX);
        sheet.draw(choice, cx + BOX + 4, y - ROW_SIZE + 1, { size: ROW_SIZE });
        cx += BOX + 4 + sheet.measure(choice, ROW_SIZE) + 16;
      }
      y -= lineHeight(ROW_SIZE);
      notes(a.notes);
      return;
    }
    case "blank": {
      const suffixW = a.suffix ? sheet.measure(a.suffix, ROW_SIZE) + 6 : 0;
      for (let i = 0; i < (a.lines ?? 1); i++) {
        y -= BLANK_LINE;
        const lineW = i === 0 ? Math.min(width - suffixW, a.suffix ? 90 : width) : width;
        sheet.writeLine(x, y + 3, lineW);
        if (i === 0 && a.suffix) sheet.draw(a.suffix, x + lineW + 6, y + 4, { size: ROW_SIZE });
      }
      notes(a.notes);
      return;
    }
    case "signature": {
      if (a.image) {
        const [w, h] = fit(a.image, SIGNATURE_W, SIGNATURE_H);
        sheet.image(a.image, x, y - h, w, h);
        y -= h + 4;
      }
      notes(a.notes);
      return;
    }
    case "photo": {
      const [w, h] = fit(a.image, Math.min(PHOTO_W * a.scale, width), PHOTO_H * a.scale);
      sheet.image(a.image, x, y - h, w, h);
      return;
    }
    case "signatureBlank": {
      sheet.frame(x, y - SIGNATURE_H, SIGNATURE_W, SIGNATURE_H);
      y -= SIGNATURE_H + 4 + BLANK_LINE;
      sheet.draw(`${a.name}:`, x, y + 4, { size: NOTE_SIZE, color: sheet.muted });
      const labelW = sheet.measure(`${a.name}:`, NOTE_SIZE) + 4;
      sheet.writeLine(x + labelW, y + 3, SIGNATURE_W - labelW);
      return;
    }
  }
}

/** One checklist row: the numbered label (and its condition) on the left, the answer on the right. */
function checklistRow(sheet: Sheet, label: string, note: string | null, answer: Answer): void {
  const labelW = sheet.width * 0.56;
  const answerX = sheet.left + sheet.width * 0.6;
  const answerW = sheet.width * 0.4;
  const labelLines = sheet.wrap(label, ROW_SIZE, labelW);
  const noteLines = note ? sheet.wrap(note, NOTE_SIZE, labelW) : [];
  const leftH = labelLines.length * lineHeight(ROW_SIZE) + noteLines.length * lineHeight(NOTE_SIZE);
  const height = Math.max(leftH, answerHeight(sheet, answer, answerW)) + 5;
  sheet.ensure(height);
  const top = sheet.y;
  let y = top;
  for (const line of labelLines) {
    sheet.draw(line, sheet.left, y - ROW_SIZE, { size: ROW_SIZE });
    y -= lineHeight(ROW_SIZE);
  }
  for (const line of noteLines) {
    sheet.draw(line, sheet.left, y - NOTE_SIZE, { size: NOTE_SIZE, color: sheet.muted });
    y -= lineHeight(NOTE_SIZE);
  }
  drawAnswer(sheet, answer, answerX, top, answerW);
  sheet.y = top - height;
}

/** Facts in two columns: a grey label and its value, wrapped in its half of the page. */
export function facts(sheet: Sheet, pairs: ReadonlyArray<readonly [string, string]>): void {
  const colW = sheet.width / 2;
  const labelW = 78;
  for (let i = 0; i < pairs.length; i += 2) {
    const row = pairs.slice(i, i + 2);
    const wrapped = row.map(([, value]) => sheet.wrap(value || "—", ROW_SIZE, colW - labelW - 10));
    const height = Math.max(...wrapped.map((w) => w.length)) * lineHeight(ROW_SIZE) + 2;
    sheet.ensure(height);
    row.forEach(([label], c) => {
      const x = sheet.left + c * colW;
      sheet.draw(label, x, sheet.y - ROW_SIZE, { size: NOTE_SIZE + 0.5, color: sheet.muted });
      let y = sheet.y;
      for (const line of wrapped[c] ?? []) {
        sheet.draw(line, x + labelW, y - ROW_SIZE, { size: ROW_SIZE });
        y -= lineHeight(ROW_SIZE);
      }
    });
    sheet.y -= height;
  }
}

export interface Column {
  title: string;
  /** A share of the page's width. */
  width: number;
  right?: boolean;
}

/**
 * A table that repeats its header on a new page; the cells wrap. The header row is tinted and its
 * titles are in the accent colour, every other row carries the zebra tint (contracts §135.2;
 * nothing of that in `classic`).
 */
export function table(sheet: Sheet, columns: readonly Column[], rows: readonly string[][]): void {
  const size = 9;
  const xs: number[] = [];
  let x = sheet.left;
  for (const c of columns) {
    xs.push(x);
    x += c.width * sheet.width;
  }
  const header = () => {
    sheet.ensure(lineHeight(size) * 2 + 4);
    sheet.rowFill(lineHeight(size) + 2, sheet.style.headerFill);
    columns.forEach((c, i) => {
      const w = c.width * sheet.width - 6;
      const left = xs[i] ?? sheet.left;
      const tx = c.right ? left + w - sheet.measure(c.title, size, true) : left;
      sheet.draw(c.title, tx + (c.right ? 0 : 3), sheet.y - size - 1, {
        size,
        bold: true,
        color: sheet.style.band ? sheet.accent : sheet.muted,
      });
    });
    sheet.y -= lineHeight(size) + 2;
  };
  header();
  rows.forEach((row, r) => {
    const cells = columns.map((c, i) => sheet.wrap(row[i] ?? "", size, c.width * sheet.width - 6));
    const height = Math.max(...cells.map((l) => l.length)) * lineHeight(size) + 2;
    const before = sheet.pages.length;
    sheet.ensure(height);
    if (sheet.pages.length !== before) header();
    if (r % 2 === 1) sheet.rowFill(height, sheet.style.zebra);
    columns.forEach((c, i) => {
      let y = sheet.y;
      const w = c.width * sheet.width - 6;
      const left = xs[i] ?? sheet.left;
      for (const line of cells[i] ?? []) {
        const tx = c.right ? left + w - sheet.measure(line, size) : left + 3;
        sheet.draw(line, tx, y - size - 1, { size });
        y -= lineHeight(size);
      }
    });
    sheet.y -= height;
  });
}

/** A right-aligned "label  value" line (the cost totals); the bold total has an accent rule over it. */
export function totalLine(sheet: Sheet, label: string, value: string, bold = false): void {
  sheet.ensure(lineHeight(ROW_SIZE) + (bold ? 4 : 0));
  if (bold && sheet.style.band) {
    sheet.page.drawLine({
      start: { x: sheet.right - 200, y: sheet.y - 1 },
      end: { x: sheet.right, y: sheet.y - 1 },
      thickness: 0.8,
      color: sheet.primary,
    });
    sheet.y -= 4;
  }
  const valueW = sheet.measure(value, ROW_SIZE, bold);
  sheet.draw(value, sheet.right - 6 - valueW, sheet.y - ROW_SIZE, { size: ROW_SIZE, bold });
  const labelW = sheet.measure(label, ROW_SIZE, bold);
  sheet.draw(label, sheet.right - 140 - labelW, sheet.y - ROW_SIZE, {
    size: ROW_SIZE,
    bold,
    color: bold ? undefined : sheet.muted,
  });
  sheet.y -= lineHeight(ROW_SIZE);
}

/**
 * The PDF of one work order the view holds, or null when it does not hold it live. `photos`: the
 * zip's budget when the sheet is one of a zip (contracts §66.3, §66.8).
 */
export async function workOrderPdf(
  env: PdfEnv,
  workOrderId: string,
  photos: PhotoBudget | null = null,
): Promise<Uint8Array | null> {
  const wo = readableWorkOrder(env.view, workOrderId);
  if (!wo) return null;
  const before = photos?.left;
  // Contracts §66.9, §135.4: the theme's font once, or Helvetica and — when it lost a character —
  // the whole sheet again in DejaVu Sans, its photos counted once.
  return renderInTheme(env.theme ?? DOC_THEME_DEFAULT, (fonts) => {
    if (fonts && photos && before !== undefined) photos.left = before;
    return renderWorkOrder(env, wo, photos, fonts);
  });
}

async function renderWorkOrder(
  env: PdfEnv,
  wo: EditableState,
  zipPhotos: PhotoBudget | null,
  fonts: UnicodeFonts | undefined,
): Promise<{ bytes: Uint8Array; needsUnicode: boolean }> {
  const workOrderId = wo.entity_id;
  const { view, lang } = env;
  const w = (name: PdfText, values?: Record<string, string | null>) => pdfWord(lang, name, values);
  const f = wo.fields;
  const options = env.options ?? WO_PDF_DEFAULTS;
  const site = view.get("site", f.site_id);
  const siteFields = site?.fields ?? {};
  const siteLocale = str(siteFields, "locale");
  const currency = str(siteFields, "currency") ?? env.orgCurrency ?? "USD";
  const fmt = new Formats(lang, siteLocale, str(siteFields, "timezone") ?? "UTC", currency);
  const status = str(f, "status") ?? "open";
  const finished = status === "done" || status === "closed";
  const number = str(f, "number") ?? w("number_pending");
  const title = str(f, "title") ?? "";

  const doc = await PDFDocument.create();
  doc.setTitle(`${number} ${title}`.trim());
  doc.setSubject(w("work_order"));
  doc.setAuthor(env.orgName);
  doc.setCreator("LineKeeper Up");
  doc.setProducer("LineKeeper Up");
  doc.setLanguage(fmt.locale);
  doc.setCreationDate(new Date(env.now));
  doc.setModificationDate(new Date(env.now));
  const sheet = await Sheet.create(doc, paperFor(siteLocale), fonts, false, env.theme);
  const photos = new Photos(doc, env, zipPhotos);

  // ----- the head: logo, organization, number, title; the QR on the right -----
  const qrSize = 78;
  const top = sheet.y;
  drawQr(
    sheet.page,
    `${env.linkBase}/work-orders/${workOrderId}`,
    sheet.right - qrSize,
    top - qrSize,
    qrSize,
  );
  const caption = w("qr_caption");
  sheet.draw(caption, sheet.right - qrSize / 2 - sheet.measure(caption, 7) / 2, top - qrSize - 9, {
    size: 7,
    color: sheet.muted,
  });
  await sheet.header({ logo: env.logo, orgName: env.orgName, kind: w("work_order") });
  const headW = sheet.width - qrSize - 16;
  sheet.titleLine(number, w("work_order"));
  sheet.paragraph(title, { size: 14, bold: true }, sheet.left, headW);
  sheet.y = Math.min(sheet.y, top - qrSize - 16) - 6;

  // ----- the facts -----
  const slots = roundSlots(workOrderId, f.asset_id, (entity) => view.all(entity));
  const assets = slots.map((s) => assetLabel(view, s.asset_id)).filter((a) => a !== "");
  const mainAsset = view.get("asset", f.asset_id);
  const location = mainAsset ? locationPath(view, mainAsset.fields.location_id) : "";
  const helpers = Array.isArray(f.helper_ids)
    ? f.helper_ids.map((id) => personName(view, id)).filter((n) => n !== "")
    : [];
  const procedure = procedureTitleOf(view, f);
  const snapshot = f.checklist_snapshot as { version?: unknown } | null | undefined;
  const version = typeof snapshot?.version === "number" ? snapshot.version : null;
  const pairs: Array<readonly [string, string]> = [
    [w("label_status"), w(`status_${status}` as PdfText)],
    [w("label_priority"), w(`priority_${str(f, "priority") ?? "medium"}` as PdfText)],
    [w("label_type"), w(`type_${str(f, "type") ?? "corrective"}` as PdfText)],
    [w("label_site"), str(siteFields, "name") ?? ""],
  ];
  const category = view.field("category", f.category_id, "name");
  if (category) pairs.push([w("label_category"), category]);
  if (location) pairs.push([w("label_location"), location]);
  if (assets.length > 0) {
    pairs.push([w(assets.length > 1 ? "label_assets" : "label_asset"), assets.join("; ")]);
  }
  const due = num(f, "due_at");
  if (due !== null) pairs.push([w("label_due"), fmt.date(due)]);
  // Contracts §69.4: the team on the assignee line («Tom Technician · Team: Mechanics»).
  const assignee = personName(view, f.assignee_id);
  const team = view.field("team", f.team_id, "name");
  const teamWords = team ? w("assignee_team", { name: team }) : "";
  pairs.push([
    w("label_assignee"),
    assignee && teamWords ? `${assignee} · ${teamWords}` : assignee || teamWords,
  ]);
  if (helpers.length > 0) pairs.push([w("label_helpers"), helpers.join(", ")]);
  if (procedure)
    pairs.push([w("label_procedure"), version ? `${procedure} v${version}` : procedure]);
  const estimate = num(f, "estimate_min");
  if (estimate !== null) pairs.push([w("label_estimate"), formatDuration(estimate)]);
  const created = num(f, "created_at");
  if (created !== null) pairs.push([w("label_created"), fmt.dateTime(created)]);
  facts(sheet, pairs);

  // ----- the description -----
  const description = str(f, "description");
  if (description) {
    sheet.heading(w("section_description"));
    sheet.paragraph(description);
  }

  // ----- the checklist, per asset of a round -----
  const items = checklistItems(f.checklist_snapshot);
  if (items.length > 0) {
    sheet.heading(w("section_checklist"));
    const results = view.all("checklist_result");
    for (const slot of slots) {
      if (slots.length > 1) {
        sheet.ensure(lineHeight(11) + 30);
        sheet.space(4);
        sheet.paragraph(assetLabel(view, slot.asset_id), { size: 11, bold: true });
        if (slot.skipped_reason !== null) {
          sheet.paragraph(w("asset_skipped", { reason: slot.skipped_reason }), {
            size: 9,
            color: sheet.muted,
          });
          continue;
        }
      }
      const counting = countingAnswers(
        workOrderId,
        items,
        results,
        slots.length > 1 ? { key: slot.key, main: f.asset_id } : undefined,
      );
      const numbers = new Map<string, number>();
      let n = 0;
      for (const item of items) {
        if (item.kind === "section") {
          sheet.ensure(lineHeight(ROW_SIZE) + 24);
          sheet.space(3);
          sheet.paragraph(item.label, { size: ROW_SIZE, bold: true });
          continue;
        }
        const visible = counting.visible.has(item.id);
        if (!visible && finished) continue;
        n += 1;
        numbers.set(item.id, n);
        const cond = item.show_if;
        const note =
          cond && !visible
            ? w("only_if", {
                item: `${numbers.get(cond.item) ?? "?"}.`,
                verdict: w(cond.answer === "pass" ? "answer_pass" : "answer_fail"),
              })
            : null;
        const answer = visible ? counting.answers.get(item.id) : undefined;
        checklistRow(
          sheet,
          `${n}. ${item.label}`,
          note,
          await answerOf(sheet, env, fmt, photos, item, answer, finished),
        );
      }
    }
  }

  // ----- failure codes and the five whys (contracts §55) -----
  const codes: Array<readonly [string, string]> = [];
  const problem = codeLabel(view, f.problem_code_id);
  const cause = codeLabel(view, f.cause_code_id);
  const action = codeLabel(view, f.action_code_id);
  if (problem) codes.push([w("code_problem"), problem]);
  if (cause) codes.push([w("code_cause"), cause]);
  if (action) codes.push([w("code_action"), action]);
  const causeNote = str(f, "cause");
  const actionNote = str(f, "action");
  if (codes.length > 0 || causeNote || actionNote) {
    sheet.heading(w("section_codes"));
    for (const [label, value] of codes) facts(sheet, [[label, value]]);
    if (causeNote) facts(sheet, [[w("label_cause_note"), causeNote]]);
    if (actionNote) facts(sheet, [[w("label_action_note"), actionNote]]);
  }
  const rca = f.rca as { whys?: unknown; root_cause?: unknown } | null | undefined;
  const whys = Array.isArray(rca?.whys)
    ? rca.whys.filter((x): x is string => typeof x === "string" && x.trim() !== "")
    : [];
  const root = typeof rca?.root_cause === "string" ? rca.root_cause.trim() : "";
  if (whys.length > 0 || root) {
    sheet.heading(w("section_rca"));
    whys.forEach((why, i) => {
      facts(sheet, [[w("rca_why", { n: String(i + 1) }), why]]);
    });
    if (root) facts(sheet, [[w("rca_root"), root]]);
  }

  // ----- custom values (contracts §41) -----
  const columns = customColumnsOf(view, "work_order");
  const values = customValuesOf(view, "work_order").get(workOrderId);
  const details: Array<readonly [string, string]> = [];
  for (const c of columns) {
    const value = values?.get(c.id);
    const text = customText(c.kind, value, fmt, w);
    if (text !== "") details.push([c.label, text]);
  }
  if (details.length > 0 && options.custom) {
    sheet.heading(w("section_details"));
    facts(sheet, details);
  }

  // ----- labour, parts and other costs (contracts §40, §36) -----
  if (options.cost) costSection(sheet, env, fmt, workOrderId, w);

  // ----- the last status changes -----
  const transitions = liveRows(view, "wo_status_transition", workOrderId)
    .sort((a, b) => (num(a.fields, "at") ?? 0) - (num(b.fields, "at") ?? 0))
    .slice(-MAX_HISTORY);
  if (transitions.length > 0 && options.history) {
    sheet.heading(w("section_history"));
    table(
      sheet,
      [
        { title: w("col_when"), width: 0.3 },
        { title: w("col_change"), width: 0.4 },
        { title: w("col_by"), width: 0.3 },
      ],
      transitions.map((t) => {
        const change = {
          from: w(`status_${str(t.fields, "from_status") ?? "open"}` as PdfText),
          to: w(`status_${str(t.fields, "to_status") ?? "open"}` as PdfText),
        };
        const why = holdWords(view, t.fields, w);
        return [
          fmt.dateTime(num(t.fields, "at") ?? 0),
          why === null
            ? w("status_change", change)
            : w("status_change_hold", { ...change, reason: why }),
          personName(view, t.fields.by) || "—",
        ];
      }),
    );
  }

  // ----- the comments (contracts §135.6), when asked for -----
  if (options.comments) {
    const comments = view
      .all("comment")
      .filter(
        (s): s is AppendRow =>
          s.cls === "row" &&
          s.retracted_by === null &&
          s.fields.entity === "work_order" &&
          s.fields.entity_id === workOrderId,
      )
      .sort((a, b) => (num(a.fields, "at") ?? 0) - (num(b.fields, "at") ?? 0));
    if (comments.length > 0) {
      sheet.heading(w("section_comments"));
      table(
        sheet,
        [
          { title: w("col_when"), width: 0.25 },
          { title: w("col_by"), width: 0.2 },
          { title: w("col_comment"), width: 0.55 },
        ],
        comments.map((c) => [
          fmt.dateTime(num(c.fields, "at") ?? 0),
          personName(view, c.fields.by) || "—",
          str(c.fields, "body") ?? "",
        ]),
      );
    }
  }

  // ----- the paper form's end: notes and the sign-off (contracts §135.6: unless switched off) -----
  if (!finished && options.signoff) {
    // The heading, the notes area and the sign-off line stay together on one page.
    sheet.ensure(lineHeight(12) + 16 + 70 + BLANK_LINE + 12);
    sheet.heading(w("section_notes"));
    sheet.frame(sheet.left, sheet.y - 70, sheet.width, 70);
    sheet.y -= 70 + BLANK_LINE + 6;
    const third = sheet.width / 3;
    for (const [i, name] of (
      ["blank_done_by", "blank_date", "blank_signature"] as const
    ).entries()) {
      const x = sheet.left + i * third;
      const label = `${w(name)}:`;
      sheet.draw(label, x, sheet.y + 4, { size: NOTE_SIZE, color: sheet.muted });
      const labelW = sheet.measure(label, NOTE_SIZE) + 4;
      sheet.writeLine(x + labelW, sheet.y + 3, third - labelW - 12);
    }
    sheet.y -= 6;
  }

  // ----- the footer of every page -----
  sheet.footerLines(
    w("printed", { date: fmt.dateTime(env.now), name: env.printedBy }),
    (page, pages) => w("page_footer", { number, page: String(page), pages: String(pages) }),
  );
  return { bytes: await doc.save(), needsUnicode: sheet.needsUnicode };
}

/** A custom value in words: Yes/No, a date in the site's zone, a number, the text. */
function customText(
  kind: string,
  value: unknown,
  fmt: Formats,
  w: (name: PdfText) => string,
): string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "boolean") return w(value ? "yes" : "no");
  if (kind === "date" && typeof value === "number") return fmt.date(value);
  if (typeof value === "number") return fmt.num(value);
  if (Array.isArray(value)) return value.map(String).join(", ");
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The answer column of one checklist item. */
async function answerOf(
  sheet: Sheet,
  env: PdfEnv,
  fmt: Formats,
  photos: Photos,
  item: ChecklistItem,
  answer: AppendRow | undefined,
  finished: boolean,
): Promise<Answer> {
  const w = (name: PdfText, values?: Record<string, string | null>) =>
    pdfWord(env.lang, name, values);
  const a = answer?.fields;
  const blankOr = (fallback: Answer): Answer =>
    finished ? { kind: "words", text: w("not_answered"), notes: [] } : fallback;
  switch (item.kind) {
    case "pass_fail": {
      if (typeof a?.pass === "boolean") {
        return { kind: "words", text: w(a.pass ? "answer_pass" : "answer_fail"), bold: true };
      }
      return blankOr({ kind: "choices", choices: [w("answer_pass"), w("answer_fail")] });
    }
    case "number": {
      const unit = typeof item.unit === "string" && item.unit !== "" ? item.unit : null;
      const withUnit = (v: number) => (unit ? `${fmt.num(v)} ${unit}` : fmt.num(v));
      const min = typeof item.min === "number" ? item.min : null;
      const max = typeof item.max === "number" ? item.max : null;
      const limits =
        min !== null && max !== null
          ? w("limits_range", { min: withUnit(min), max: withUnit(max) })
          : min !== null
            ? w("limits_min", { min: withUnit(min) })
            : max !== null
              ? w("limits_max", { max: withUnit(max) })
              : null;
      const value = typeof a?.value === "number" && Number.isFinite(a.value) ? a.value : null;
      if (value !== null) {
        const out = (min !== null && value < min) || (max !== null && value > max);
        const notes = [limits, out ? w("out_of_limits") : null].filter(
          (x): x is string => x !== null,
        );
        return { kind: "words", text: withUnit(value), bold: true, notes };
      }
      return blankOr({
        kind: "blank",
        suffix: unit ?? undefined,
        notes: limits ? [limits] : [],
      });
    }
    case "photo":
      if (typeof a?.blob_sha === "string" && a.blob_sha !== "") {
        // Contracts §135.6: the size asked for; «none» prints the words and embeds nothing.
        const size = (env.options ?? WO_PDF_DEFAULTS).photos;
        const image = size === "none" ? null : await photos.image(a.blob_sha);
        return image
          ? { kind: "photo", image, scale: WO_PDF_PHOTO_SCALE[size === "none" ? "regular" : size] }
          : { kind: "words", text: w("photo_attached") };
      }
      return finished
        ? { kind: "words", text: w("not_answered") }
        : { kind: "words", text: w("photo_blank"), notes: [] };
    case "signature": {
      const sha = typeof a?.blob_sha === "string" ? a.blob_sha : null;
      if (sha && answer) {
        const stored = env.blob(sha);
        const image = stored ? await embedImage(sheet.doc, stored.bytes, stored.mime) : null;
        const typed = typeof a?.text === "string" ? a.text : "";
        const signer = personName(env.view, answer.fields.by);
        const at = num(answer.fields, "at");
        // Contracts §108.4: what the signature means, when the checklist says so.
        const meaning =
          typeof item.meaning === "string" ? w(`meaning_${signatureMeaningOf(item)}`) : "";
        const notes = [
          meaning,
          typed,
          w("signature_by", {
            name: signer || typed || "—",
            time: at !== null ? fmt.dateTime(at) : "",
          }),
        ].filter((x) => x !== "");
        return { kind: "signature", image, notes };
      }
      return finished
        ? { kind: "words", text: w("not_answered") }
        : { kind: "signatureBlank", name: w("signature_name") };
    }
    default: {
      const text = typeof a?.text === "string" ? a.text : "";
      if (text !== "") return { kind: "words", text };
      return blankOr({ kind: "blank", lines: 2 });
    }
  }
}

/** Time and cost: labour entries, parts used, other costs, the totals (contracts §40). */
function costSection(
  sheet: Sheet,
  env: PdfEnv,
  fmt: Formats,
  workOrderId: string,
  w: (name: PdfText, values?: Record<string, string | null>) => string,
): void {
  const { view } = env;
  const labour = view
    .all("labor_entry")
    .filter((s): s is AppendRow => countsAsCost(s) && s.fields.work_order_id === workOrderId)
    .sort((a, b) => (num(a.fields, "worked_on") ?? 0) - (num(b.fields, "worked_on") ?? 0));
  const parts = liveRows(view, "inventory_movement", workOrderId).filter((s) =>
    isPartsUse(s.fields.reason),
  );
  const others = view
    .all("additional_cost")
    .filter((s): s is AppendRow => countsAsCost(s) && s.fields.work_order_id === workOrderId);
  if (labour.length + parts.length + others.length === 0) return;
  sheet.heading(w("section_cost"));
  // Contracts §122.13: the first fact of the section — the GL code of the work order's category.
  const glId = glOfWorkOrder(workOrderId, glLookupOf(view));
  if (glId !== null) {
    const code = view.field("gl_code", glId, "code");
    const name = view.field("gl_code", glId, "name");
    if (code !== "") {
      facts(sheet, [[w("label_gl_code"), [code, name].filter((x) => x !== "").join(" · ")]]);
      sheet.space(4);
    }
  }
  const dash = "—";
  if (labour.length > 0) {
    table(
      sheet,
      [
        { title: w("col_person"), width: 0.4 },
        { title: w("col_day"), width: 0.25 },
        { title: w("col_time"), width: 0.15, right: true },
        { title: w("col_cost"), width: 0.2, right: true },
      ],
      labour.map((s) => {
        const minutes = num(s.fields, "minutes") ?? 0;
        const cost = laborCost(minutes, num(s.fields, "rate_at"));
        const day = num(s.fields, "worked_on");
        return [
          personName(view, s.fields.person_id) || dash,
          day !== null ? fmt.date(day) : dash,
          formatDuration(minutes),
          cost !== null ? fmt.money(cost) : dash,
        ];
      }),
    );
    sheet.space(6);
  }
  if (parts.length > 0) {
    table(
      sheet,
      [
        { title: w("col_part"), width: 0.45 },
        { title: w("col_quantity"), width: 0.15, right: true },
        { title: w("col_unit_price"), width: 0.2, right: true },
        { title: w("col_cost"), width: 0.2, right: true },
      ],
      parts.map((s) => {
        const part = view.get("part", s.fields.part_id);
        const name = part
          ? [str(part.fields, "code"), str(part.fields, "name")].filter(Boolean).join(" ")
          : dash;
        const used = -(num(s.fields, "delta") ?? 0);
        const unit = part ? str(part.fields, "unit") : null;
        const price = num(s.fields, "unit_cost_at");
        return [
          name,
          unit ? `${fmt.num(used)} ${unit}` : fmt.num(used),
          price !== null ? fmt.unitPrice(price) : dash,
          price !== null ? fmt.money(used * price) : dash,
        ];
      }),
    );
    sheet.space(6);
  }
  if (others.length > 0) {
    table(
      sheet,
      [
        { title: w("col_item"), width: 0.8 },
        { title: w("col_amount"), width: 0.2, right: true },
      ],
      others.map((s) => [str(s.fields, "label") ?? dash, fmt.money(num(s.fields, "amount") ?? 0)]),
    );
    sheet.space(6);
  }
  const totals = workOrderTotals(
    labour.map((s) => ({
      minutes: num(s.fields, "minutes") ?? 0,
      rate_at: num(s.fields, "rate_at"),
    })),
    parts.map((s) => ({
      delta: num(s.fields, "delta") ?? 0,
      reason: String(s.fields.reason),
      unit_cost_at: num(s.fields, "unit_cost_at"),
    })),
    others.map((s) => ({ amount: num(s.fields, "amount") ?? 0 })),
  );
  sheet.space(2);
  totalLine(
    sheet,
    `${w("total_labour")} (${formatDuration(totals.labor_minutes)})`,
    fmt.money(totals.labor_cost),
  );
  totalLine(sheet, w("total_parts"), fmt.money(totals.parts_cost));
  totalLine(sheet, w("total_other"), fmt.money(totals.other_cost));
  totalLine(sheet, w("total"), fmt.money(totals.total), true);
  if (totals.incomplete)
    sheet.paragraph(w("cost_incomplete"), { size: NOTE_SIZE, color: sheet.muted });
}
