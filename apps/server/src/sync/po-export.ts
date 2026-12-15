// A purchase order for outside purchasing (contracts §103.9): the PDF with the work order sheet's
// look (§66: the organization's logo and name, A4 or Letter by the site's locale, EN / ES, the
// "Printed … by …" and «PO-12 · page 1 of 2» footer) and the CSV of its lines. Both read the
// person's projection only (`ExportView`), so nothing they could not read is printed.

import {
  DOC_THEME_DEFAULT,
  isPoStatus,
  moneyText,
  type PoStatus,
  poLineCost,
  poTotal,
  receivedByLine,
  unitPriceText,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { PDFDocument } from "pdf-lib";
import { type ExportView, formatExportCsv, glCodeOfSource, glLookupOf } from "./export.ts";
import type { PdfText } from "./notify-texts.gen.ts";
import { pdfWord } from "./notify-texts.ts";
import { renderInTheme, type UnicodeFonts } from "./pdf-fonts.ts";
import { paperFor, Sheet } from "./pdf-layout.ts";
import { type Column, Formats, facts, type PdfEnv, table, totalLine } from "./wo-pdf.ts";

function str(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function num(fields: Readonly<Record<string, unknown>>, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The PO when the view holds it live (not deleted), else null. */
export function readablePo(view: ExportView, id: string): EditableState | null {
  const s = view.get("purchase_order", id);
  return s?.cls === "editable" && s.fields.deleted_at == null ? s : null;
}

/** One line of the PO as both files read it. */
interface PoLineOut {
  id: string;
  part_code: string;
  part: string;
  unit: string;
  storeroom: string;
  vendor_no: string;
  qty: number;
  unit_price: number | null;
  cost: number | null;
  received: number;
  note: string;
  /** The GL code (the text) of the line: its override, else its part's category's (contracts §122.13). */
  gl_code: string;
}

function linesOf(view: ExportView, po: EditableState): PoLineOut[] {
  const lookup = glLookupOf(view);
  const received = receivedByLine(
    view
      .all("inventory_movement")
      .filter((m) => m.cls === "row" && m.retracted_by === null)
      .map((m) => ({
        po_line_id: str(m.fields, "po_line_id"),
        reason: String(m.fields.reason ?? ""),
        delta: num(m.fields, "delta") ?? 0,
        retracts: str(m.fields, "retracts"),
      })),
  );
  const out: PoLineOut[] = [];
  for (const l of view.all("purchase_order_line")) {
    if (l.cls !== "editable" || l.fields.deleted_at != null) continue;
    if (l.fields.purchase_order_id !== po.entity_id) continue;
    const part = view.get("part", l.fields.part_id);
    const room = view.get("storeroom", l.fields.storeroom_id);
    const qty = num(l.fields, "qty") ?? 0;
    const price = num(l.fields, "unit_price");
    const roomName = room ? (str(room.fields, "name") ?? "") : "";
    const roomCode = room ? str(room.fields, "code") : null;
    out.push({
      id: l.entity_id,
      part_code: part ? (str(part.fields, "code") ?? "") : "",
      part: part ? (str(part.fields, "name") ?? "") : "",
      unit: part ? (str(part.fields, "unit") ?? "pc") : "",
      storeroom: roomCode ? `${roomName} (${roomCode})` : roomName,
      vendor_no: str(l.fields, "vendor_part_no") ?? "",
      qty,
      unit_price: price,
      cost: poLineCost({ qty, unit_price: price }),
      received: received.get(l.entity_id) ?? 0,
      note: str(l.fields, "note") ?? "",
      // A receipt from this line is booked to the line's code, else the part's: the same question.
      gl_code: glCodeOfSource(
        view,
        {
          kind: "movement",
          reason: "receipt",
          part_id: str(l.fields, "part_id") ?? "",
          work_order_id: null,
          po_line_id: l.entity_id,
        },
        lookup,
      ),
    });
  }
  return out.sort(
    (a, b) => a.part_code.localeCompare(b.part_code) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** The CSV columns (contracts §103.9); new ones go at the end. */
export const PO_CSV_HEADER = [
  "po_number",
  "vendor",
  "vendor_part_no",
  "part_code",
  "part",
  "quantity",
  "unit",
  "unit_price",
  "line_total",
  "storeroom",
  "expected_on",
  "note",
  // Contracts §122.13: the GL code of the line (its override, else its part's category's). The PDF,
  // the vendor's copy, prints none.
  "gl_code",
] as const;

/** The lines of a PO as CSV for outside purchasing; null when the view does not hold the PO. */
export function purchaseOrderCsv(view: ExportView, poId: string): string | null {
  const po = readablePo(view, poId);
  if (!po) return null;
  const number = str(po.fields, "number") ?? "";
  const vendor = view.field("vendor", po.fields.vendor_id, "name");
  const expected = str(po.fields, "expected_on") ?? "";
  const records = linesOf(view, po).map((l) => [
    number,
    vendor,
    l.vendor_no,
    l.part_code,
    l.part,
    String(l.qty),
    l.unit,
    unitPriceText(l.unit_price),
    moneyText(l.cost),
    l.storeroom,
    expected,
    l.note,
    l.gl_code,
  ]);
  return formatExportCsv(PO_CSV_HEADER, records);
}

/** The PDF of one PO the view holds, or null when it does not hold it live. */
export async function purchaseOrderPdf(env: PdfEnv, poId: string): Promise<Uint8Array | null> {
  const po = readablePo(env.view, poId);
  if (!po) return null;
  return renderInTheme(env.theme ?? DOC_THEME_DEFAULT, (fonts) => renderPo(env, po, fonts));
}

async function renderPo(
  env: PdfEnv,
  po: EditableState,
  fonts: UnicodeFonts | undefined,
): Promise<{ bytes: Uint8Array; needsUnicode: boolean }> {
  const { view, lang } = env;
  const w = (name: PdfText, values?: Record<string, string | null>) => pdfWord(lang, name, values);
  const f = po.fields;
  const site = view.get("site", f.site_id);
  const siteFields = site?.fields ?? {};
  const siteLocale = str(siteFields, "locale");
  const currency = str(siteFields, "currency") ?? env.orgCurrency ?? "USD";
  const fmt = new Formats(lang, siteLocale, str(siteFields, "timezone") ?? "UTC", currency);
  const status: PoStatus = isPoStatus(f.status) ? f.status : "draft";
  const number = str(f, "number") ?? w("number_pending");
  const vendor = view.get("vendor", f.vendor_id);
  const vf = vendor?.fields ?? {};

  const doc = await PDFDocument.create();
  doc.setTitle(number);
  doc.setSubject(w("purchase_order"));
  doc.setAuthor(env.orgName);
  doc.setCreator("LineKeeper Up");
  doc.setProducer("LineKeeper Up");
  doc.setLanguage(fmt.locale);
  doc.setCreationDate(new Date(env.now));
  doc.setModificationDate(new Date(env.now));
  const sheet = await Sheet.create(doc, paperFor(siteLocale), fonts, false, env.theme);

  // ----- the head: the band and the logo, the number (contracts §135.2) -----
  await sheet.header({ logo: env.logo, orgName: env.orgName, kind: w("purchase_order") });
  sheet.titleLine(number, w("purchase_order"));
  sheet.y -= 6;

  // ----- the facts -----
  const contact = [str(vf, "contact"), str(vf, "phone"), str(vf, "email")]
    .filter(Boolean)
    .join(" · ");
  const pairs: Array<readonly [string, string]> = [
    [w("label_vendor"), str(vf, "name") ?? ""],
    [w("label_status"), w(`po_status_${status}` as PdfText)],
    [w("label_contact"), contact],
    [w("label_site"), str(siteFields, "name") ?? ""],
  ];
  const created = num(f, "created_at");
  if (created !== null) pairs.push([w("label_created"), fmt.date(created)]);
  const sent = num(f, "sent_at");
  if (sent !== null) pairs.push([w("label_sent"), fmt.date(sent)]);
  const expected = str(f, "expected_on");
  if (expected) pairs.push([w("label_expected"), expected]);
  const invoice = [str(f, "invoice_no"), str(f, "invoice_date")].filter(Boolean).join(" · ");
  const invoiceAmount = num(f, "invoice_amount");
  if (invoice || invoiceAmount !== null) {
    const amount = invoiceAmount !== null ? fmt.money(invoiceAmount) : "";
    pairs.push([w("label_invoice"), [invoice, amount].filter(Boolean).join(" · ")]);
  }
  if (f.auto === true) pairs.push(["", w("po_auto")]);
  facts(sheet, pairs);
  sheet.y -= 8;

  // ----- the lines -----
  const lines = linesOf(view, po);
  const receiving = status === "partly_received" || status === "received";
  const columns: Column[] = [
    { title: w("col_part"), width: receiving ? 0.27 : 0.33 },
    { title: w("col_vendor_no"), width: 0.13 },
    { title: w("col_deliver_to"), width: 0.17 },
    { title: w("col_quantity"), width: 0.1, right: true },
    ...(receiving ? [{ title: w("col_received"), width: 0.09, right: true }] : []),
    { title: w("col_unit_price"), width: 0.12, right: true },
    { title: w("col_cost"), width: 0.12, right: true },
  ];
  table(
    sheet,
    columns,
    lines.map((l) => [
      [l.part_code, l.part].filter(Boolean).join(" ") + (l.note ? ` — ${l.note}` : ""),
      l.vendor_no,
      l.storeroom,
      `${fmt.num(l.qty)} ${l.unit}`,
      ...(receiving ? [fmt.num(l.received)] : []),
      l.unit_price !== null ? fmt.unitPrice(l.unit_price) : "—",
      l.cost !== null ? fmt.money(l.cost) : "—",
    ]),
  );
  sheet.y -= 4;
  const totals = poTotal(lines);
  totalLine(sheet, w("total"), fmt.money(totals.total), true);
  if (totals.without_price > 0) {
    totalLine(sheet, "", w("po_without_price", { n: String(totals.without_price) }));
  }
  const note = str(f, "note");
  if (note) {
    sheet.y -= 6;
    sheet.heading(w("section_notes"));
    sheet.paragraph(note, { size: 10 }, sheet.left, sheet.width);
  }

  // ----- the footer of every page -----
  sheet.footerLines(
    w("printed", { date: fmt.dateTime(env.now), name: env.printedBy }),
    (page, pages) => w("page_footer", { number, page: String(page), pages: String(pages) }),
  );
  return { bytes: await doc.save(), needsUnicode: sheet.needsUnicode };
}
