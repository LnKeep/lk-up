// CSV import of vendor prices (plan 6.1 П3; contracts §101.5), the pure part: English and Spanish
// headers matched to fields; the part by its code (the row's site first, then the organization's
// shared parts); the scope from the `site` column (a site's name or code, «All sites», or empty =
// the part's own scope); the vendor by name (the scope's site first, then org-wide — an unknown or
// deleted one is a row problem, never created); and the §71 upsert: a row naming an existing live
// offer of that part, vendor and scope updates the non-empty cells that differ, any other creates.
// `preferred = yes` while another offer of the part and scope is preferred plans that one's
// unmarking first (`vendor_part_preferred_taken`); two rows for one offer, or two preferred rows for
// one part and scope, keep both rows out. `vendor-parts.csv` of Settings → Export imports back
// without a change.

import {
  LEAD_TIME_DAYS_MAX,
  unitPriceFits,
  VENDOR_PART_NO_MAX,
  VENDOR_PART_NOTE_MAX,
} from "@lkup/schema";
import { autoMap, normalizeWord } from "./asset-import.ts";
import { fold, type SiteRow } from "./asset-tree.ts";
import { isBlankRow } from "./csv.ts";
import type { RowAction } from "./import-upsert.ts";
import { readAmount, type VendorPartRow } from "./vendor-parts.ts";
import { type VendorRow, vendorNameKey } from "./vendors.ts";

export const VENDOR_PART_IMPORT_FIELDS = [
  "part_code",
  "part",
  "vendor",
  "site",
  "vendor_part_no",
  "unit_price",
  "lead_time_days",
  "min_order_qty",
  "preferred",
  "note",
] as const;
export type VendorPartImportField = (typeof VENDOR_PART_IMPORT_FIELDS)[number];

const HEADERS: Record<VendorPartImportField, readonly string[]> = {
  part_code: [
    "part code",
    "part_code",
    "codigo de pieza",
    "codigo",
    "code",
    "part no",
    "part number",
  ],
  part: ["part", "pieza", "part name", "nombre de pieza"],
  vendor: ["vendor", "proveedor", "supplier", "vendor name"],
  site: ["site", "sitio", "planta", "plant", "scope", "alcance"],
  vendor_part_no: [
    "vendor part no",
    "vendor part number",
    "vendor s part number",
    "numero del proveedor",
    "supplier part number",
    "catalog number",
  ],
  unit_price: ["unit price", "price", "precio", "precio unitario", "unit cost", "cost"],
  lead_time_days: ["lead time days", "lead time", "plazo", "plazo de entrega", "dias de entrega"],
  min_order_qty: ["min order qty", "minimum order", "moq", "pedido minimo", "cantidad minima"],
  preferred: ["preferred", "preferido", "preferida"],
  note: ["note", "nota", "notes", "notas"],
};

/** Words that mean «the whole organization» in the `site` column (the export writes the first). */
const ORG_WORDS = ["all sites", "todos los sitios", "whole organization", "toda la organizacion"];
const YES = ["yes", "y", "true", "1", "si", "x", "preferred", "preferido"];
const NO = ["no", "n", "false", "0"];

export function autoMapVendorPartColumns(
  header: readonly string[],
): Array<VendorPartImportField | null> {
  return autoMap(header, HEADERS);
}

export type VendorPartRowProblem =
  | { kind: "part_missing" }
  | { kind: "part_not_found"; value: string }
  | { kind: "part_ambiguous"; value: string }
  | { kind: "vendor_missing" }
  | { kind: "vendor_not_found"; value: string }
  | { kind: "unknown_site"; value: string }
  | { kind: "out_of_scope" }
  | { kind: "not_allowed" }
  | { kind: "invalid"; field: VendorPartImportField }
  | { kind: "duplicate_offer"; rows: number[] }
  | { kind: "two_preferred"; rows: number[] };

export interface ImportPart {
  id: string;
  site_id: string | null;
  code: string | null;
  name: string;
  deleted?: boolean;
}

export interface PlannedOfferWrite {
  kind: "create" | "update";
  /** Null for a create (the runner gives it an id). */
  entity_id: string | null;
  payload: Record<string, unknown>;
}

export interface PlannedVendorPartRow {
  /** The row number a spreadsheet shows: the header is row 1. */
  row: number;
  part_code: string;
  vendor: string;
  /** The offer's scope: null = the whole organization. */
  site_id: string | null;
  action: RowAction;
  problems: VendorPartRowProblem[];
  /** The changed fields of an update. */
  changes: string[];
  /** In order: another preferred offer's unmarking (if any), then this row's create or update. */
  writes: PlannedOfferWrite[];
}

export interface VendorPartImportContext {
  parts: readonly ImportPart[];
  vendors: readonly VendorRow[];
  offers: readonly VendorPartRow[];
  /** The sites the person sees (names and codes for the `site` column). */
  sites: readonly SiteRow[];
  /** Whether the person may write an offer in that scope (null = org-wide). */
  mayWrite: (siteId: string | null) => boolean;
}

/** A cell as the person meant it: trimmed, without the export's formula guard `'`. */
function cell(row: readonly string[], index: number): string {
  const v = index < 0 ? "" : (row[index] ?? "").trim();
  return /^'[=+\-@]/.test(v) ? v.slice(1) : v;
}

type Scope = { kind: "part" } | { kind: "org" } | { kind: "site"; id: string } | { kind: "bad" };

function scopeFor(value: string, sites: readonly SiteRow[]): Scope {
  if (value === "") return { kind: "part" };
  if (ORG_WORDS.includes(normalizeWord(value))) return { kind: "org" };
  const site = sites.find(
    (s) => fold(s.name.trim()) === fold(value) || (s.code !== null && fold(s.code) === fold(value)),
  );
  return site ? { kind: "site", id: site.id } : { kind: "bad" };
}

const codeKey = (c: string) => c.trim().toLowerCase();

/** The part a row names by code in its scope, or why not. */
function findPart(
  code: string,
  scope: Scope,
  parts: readonly ImportPart[],
): ImportPart | "not_found" | "ambiguous" | "out_of_scope" {
  const live = parts.filter(
    (p) => !p.deleted && p.code !== null && codeKey(p.code) === codeKey(code),
  );
  const shared = live.find((p) => p.site_id === null);
  if (scope.kind === "site")
    return (
      live.find((p) => p.site_id === scope.id) ??
      shared ??
      (live.length > 0 ? "out_of_scope" : "not_found")
    );
  if (scope.kind === "org")
    return shared ?? (live.length > 0 ? (live[0] as ImportPart) : "not_found");
  if (shared) return shared;
  if (live.length === 1) return live[0] as ImportPart;
  return live.length === 0 ? "not_found" : "ambiguous";
}

/**
 * The vendor a row names in scope `siteId`: that site's first, then org-wide; `out_of_scope` when
 * only another site has a live vendor of that name, null when none has.
 */
function findVendor(
  name: string,
  siteId: string | null,
  vendors: readonly VendorRow[],
): VendorRow | "out_of_scope" | null {
  const key = vendorNameKey(name);
  const live = vendors.filter((v) => !v.deleted && vendorNameKey(v.name) === key);
  return (
    (siteId !== null ? live.find((v) => v.site_id === siteId) : undefined) ??
    live.find((v) => v.site_id === null) ??
    (live.length > 0 ? "out_of_scope" : null)
  );
}

/** Plans an import: `rows` are the parsed CSV records with the header first. */
export function planVendorPartImport(
  rows: readonly (readonly string[])[],
  mapping: ReadonlyArray<VendorPartImportField | null>,
  ctx: VendorPartImportContext,
): PlannedVendorPartRow[] {
  const at = (field: VendorPartImportField) => mapping.indexOf(field);
  const planned: PlannedVendorPartRow[] = [];
  const byOffer = new Map<string, PlannedVendorPartRow[]>();
  const byPreferred = new Map<string, PlannedVendorPartRow[]>();
  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const code = cell(raw, at("part_code"));
    const vendorText = cell(raw, at("vendor"));
    const p: PlannedVendorPartRow = {
      row: index + 1,
      part_code: code,
      vendor: vendorText,
      site_id: null,
      action: "problem",
      problems: [],
      changes: [],
      writes: [],
    };
    planned.push(p);
    if (code === "") p.problems.push({ kind: "part_missing" });
    if (vendorText === "") p.problems.push({ kind: "vendor_missing" });
    const siteText = cell(raw, at("site"));
    const scope = scopeFor(siteText, ctx.sites);
    if (scope.kind === "bad") p.problems.push({ kind: "unknown_site", value: siteText });
    if (p.problems.length > 0) return;
    const part = findPart(code, scope, ctx.parts);
    if (part === "out_of_scope") {
      p.problems.push({ kind: "out_of_scope" });
      return;
    }
    if (part === "not_found" || part === "ambiguous") {
      p.problems.push({
        kind: part === "not_found" ? "part_not_found" : "part_ambiguous",
        value: code,
      });
      return;
    }
    const siteId = scope.kind === "site" ? scope.id : scope.kind === "org" ? null : part.site_id;
    p.site_id = siteId;
    if (part.site_id !== null && siteId !== part.site_id) {
      p.problems.push({ kind: "out_of_scope" });
      return;
    }
    const vendor = findVendor(vendorText, siteId, ctx.vendors);
    if (vendor === "out_of_scope") {
      p.problems.push({ kind: "out_of_scope" });
      return;
    }
    if (!vendor) {
      p.problems.push({ kind: "vendor_not_found", value: vendorText });
      return;
    }
    if (vendor.site_id !== null && vendor.site_id !== siteId) {
      p.problems.push({ kind: "out_of_scope" });
      return;
    }
    if (!ctx.mayWrite(siteId)) {
      p.problems.push({ kind: "not_allowed" });
      return;
    }
    // the cells
    const values: Record<string, unknown> = {};
    const bad = (field: VendorPartImportField) => p.problems.push({ kind: "invalid", field });
    const no = cell(raw, at("vendor_part_no"));
    if (no !== "") {
      if (no.length > VENDOR_PART_NO_MAX) bad("vendor_part_no");
      else values.vendor_part_no = no;
    }
    const price = readAmount(cell(raw, at("unit_price")));
    if (price === "bad" || (price !== null && (price < 0 || !unitPriceFits(price))))
      bad("unit_price");
    else if (price !== null) values.unit_price = price;
    const lead = readAmount(cell(raw, at("lead_time_days")));
    if (
      lead === "bad" ||
      (lead !== null && (!Number.isInteger(lead) || lead < 0 || lead > LEAD_TIME_DAYS_MAX))
    )
      bad("lead_time_days");
    else if (lead !== null) values.lead_time_days = lead;
    const moq = readAmount(cell(raw, at("min_order_qty")));
    if (moq === "bad" || (moq !== null && moq <= 0)) bad("min_order_qty");
    else if (moq !== null) values.min_order_qty = moq;
    const prefText = normalizeWord(cell(raw, at("preferred")));
    if (prefText !== "") {
      if (YES.includes(prefText)) values.preferred = true;
      else if (NO.includes(prefText)) values.preferred = false;
      else bad("preferred");
    }
    const note = cell(raw, at("note"));
    if (note !== "") {
      if (note.length > VENDOR_PART_NOTE_MAX) bad("note");
      else values.note = note;
    }
    if (p.problems.length > 0) return;
    const offerKey = `${part.id}\u0000${vendor.id}\u0000${siteId ?? ""}`;
    byOffer.set(offerKey, [...(byOffer.get(offerKey) ?? []), p]);
    const existing = ctx.offers.find(
      (o) =>
        !o.deleted && o.part_id === part.id && o.vendor_id === vendor.id && o.site_id === siteId,
    );
    // only a row that says «yes» asks for the preferred place (an empty cell keeps what is there)
    if (values.preferred === true) {
      const k = `${part.id}\u0000${siteId ?? ""}`;
      byPreferred.set(k, [...(byPreferred.get(k) ?? []), p]);
    }
    // another preferred offer of the scope is unmarked first
    if (values.preferred === true) {
      for (const o of ctx.offers) {
        if (o.deleted || !o.preferred || o.id === existing?.id) continue;
        if (o.part_id !== part.id || o.site_id !== siteId) continue;
        p.writes.push({ kind: "update", entity_id: o.id, payload: { preferred: false } });
      }
    }
    if (existing) {
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(values)) {
        if ((existing[k as keyof VendorPartRow] ?? null) !== v) {
          patch[k] = v;
          p.changes.push(k);
        }
      }
      if (p.changes.length === 0) {
        p.action = "unchanged";
        p.writes = [];
        return;
      }
      p.action = "update";
      p.writes.push({ kind: "update", entity_id: existing.id, payload: patch });
      return;
    }
    p.action = "new";
    p.writes.push({
      kind: "create",
      entity_id: null,
      payload: { site_id: siteId, part_id: part.id, vendor_id: vendor.id, ...values },
    });
  });
  const drop = (list: PlannedVendorPartRow[], problem: VendorPartRowProblem) => {
    for (const p of list) {
      p.problems.push(problem);
      p.action = "problem";
      p.writes = [];
      p.changes = [];
    }
  };
  // one offer twice in the file: neither row (which one would win?)
  for (const list of byOffer.values()) {
    if (list.length > 1) drop(list, { kind: "duplicate_offer", rows: list.map((p) => p.row) });
  }
  // two rows asking for the preferred offer of one part and scope: neither
  for (const list of byPreferred.values()) {
    const left = list.filter((p) => p.action !== "problem");
    if (left.length > 1) drop(left, { kind: "two_preferred", rows: left.map((p) => p.row) });
  }
  return planned;
}
