// CSV import of parts (plan 4.2, 4.3 item 1 for parts; contracts §35), the pure part: English and
// Spanish headers matched to fields, each row read and checked (numbers, lengths, a code unique in
// the file and on the site, compatible machines by asset code), part categories by name (unknown
// names are created, contracts §28), and the ordered writes: categories, then the parts, then
// their compatibility rows, then one positive `adjustment` movement per opening stock ("Opening
// stock", `unit_cost_at` = the unit cost; an adjustment, not a receipt: stock the plant already has is
// no purchase, so it never counts as budget spend, contracts §122.5). Only clean rows are imported; every other row carries its
// problems. Contracts §71: in the update mode a row whose code is already on its site updates
// that part — only the columns the file has, only non-empty cells, only fields that differ, one
// `update` op per part; compatible machines the part lacks are linked (none is unlinked); the
// stock column is read for new parts only (an existing part's stock moves through movements).
// Contracts §72: a `max_qty` column (never below the minimum — the file's or the stored one), and
// whole numbers for the minimum, the maximum and the opening stock of a part counted in pieces.
// Contracts §76.3: a row whose site cell is empty (the file has a site column) or says «All sites»
// is an org-wide part and keys among the org-wide parts; a code an org-wide part holds is taken for
// every site row and the other way round (`part_code_taken`, any case); its compatible machines
// are found by code at any site the person writes (one match, else `unknown_asset`), each row on
// the machine's site; its opening stock goes to the storeroom of the site for rows without one.

import {
  CATEGORY_NAME_MAX,
  DEFAULT_PART_UNIT,
  isCountUnit,
  maxBelowMin,
  OPENING_STOCK_NOTE,
  PART_BIN_MAX,
  PART_DESCRIPTION_MAX,
  PART_UNIT_MAX,
  parsePayload,
  unitPriceFits,
} from "@lkup/schema";
import { autoMap, type CategoryRef, type NewCategory } from "./asset-import.ts";
import { codeKey } from "./asset-qr.ts";
import { fold, nameKey, type SiteRow } from "./asset-tree.ts";
import { isBlankRow } from "./csv.ts";
import type { FieldChange, ImportMode, RowAction } from "./import-upsert.ts";

export const PART_IMPORT_FIELDS = [
  "name",
  "code",
  "description",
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
  "site",
] as const;
export type PartImportField = (typeof PART_IMPORT_FIELDS)[number];

/** One entry per CSV column: the field it fills, or null (ignored). */
export type PartColumnMapping = Array<PartImportField | null>;

const HEADERS: Record<PartImportField, readonly string[]> = {
  name: ["name", "nombre", "part", "pieza", "part name", "nombre de la pieza", "descripcion corta"],
  code: ["code", "codigo", "part code", "codigo de pieza", "codigo de la pieza", "sku", "item"],
  description: ["description", "descripcion", "notes", "notas", "details", "detalle"],
  manufacturer: ["manufacturer", "fabricante", "make", "marca", "brand"],
  part_no: [
    "part no",
    "part number",
    "manufacturer part no",
    "manufacturer part number",
    "mfr part no",
    "numero de pieza",
    "numero de parte",
    "no de pieza",
    "no de parte",
    "mpn",
    "ref",
    "referencia",
  ],
  unit: ["unit", "unidad", "uom", "unit of measure", "unidad de medida"],
  unit_cost: ["unit cost", "cost", "costo", "costo unitario", "price", "precio", "unit price"],
  min_qty: [
    "minimum",
    "minimo",
    "min",
    "min qty",
    "minimum quantity",
    "cantidad minima",
    "reorder point",
    "punto de pedido",
  ],
  max_qty: [
    "maximum",
    "maximo",
    "max",
    "max qty",
    "maximum quantity",
    "cantidad maxima",
    "order up to",
    "pedir hasta",
  ],
  bin: ["bin", "ubicacion", "location", "shelf", "estante", "casillero", "bin location"],
  category: ["category", "categoria", "part category", "categoria de pieza"],
  compatible: [
    "compatible",
    "compatibles",
    "compatible assets",
    "activos compatibles",
    "assets",
    "activos",
    "fits",
    "machines",
    "maquinas",
  ],
  stock: [
    "stock",
    "existencias",
    "quantity",
    "cantidad",
    "qty",
    "on hand",
    "opening stock",
    "stock inicial",
    "inventario",
  ],
  site: ["site", "planta", "sitio", "plant"],
};

/**
 * Matches header cells to fields by their English or Spanish names (any case, accents or
 * punctuation). A field is used by one column at most — the first that matches.
 */
export function autoMapPartColumns(header: readonly string[]): PartColumnMapping {
  return autoMap(header, HEADERS);
}

type NumberField = "unit_cost" | "min_qty" | "max_qty" | "stock";

export type PartRowProblem =
  | { kind: "name_missing" }
  | { kind: "too_long"; field: PartImportField }
  | { kind: "not_a_number"; field: NumberField; value: string }
  | { kind: "negative"; field: NumberField }
  /** Contracts §72.1: the maximum below the minimum (the file's, or the stored one's). */
  | { kind: "max_below_min" }
  /** Contracts §72.3: a fraction for a part counted in pieces, pairs, sets, boxes… */
  | { kind: "not_whole"; field: "min_qty" | "max_qty" | "stock"; unit: string }
  /** Contracts §67.1: a unit cost keeps up to four decimal places; more is refused, never rounded. */
  | { kind: "too_many_decimals"; field: "unit_cost"; value: string }
  | { kind: "duplicate_code"; code: string; rows: number[] }
  | { kind: "code_exists"; code: string }
  | { kind: "unknown_asset"; code: string }
  | { kind: "unknown_site"; value: string }
  | { kind: "storeroom_missing" }
  | { kind: "invalid"; reason: string }
  /** Contracts §71.1: the update mode and a soft-deleted part with the code. */
  | { kind: "deleted_exists"; code: string }
  /** Contracts §71.2: the matrix refuses the write (the site's name). */
  | { kind: "not_allowed"; site: string };

export interface PartRowValues {
  name: string;
  code: string | null;
  description: string | null;
  manufacturer: string | null;
  part_no: string | null;
  unit: string;
  unit_cost: number | null;
  min_qty: number | null;
  /** Contracts §72.1. */
  max_qty: number | null;
  bin: string | null;
  /** The category's name as the file spells it. */
  category: string | null;
  /** Asset codes as the file spells them. */
  compatible: string[];
  /** The opening quantity; null = none given. */
  stock: number | null;
  /** The row's site; null with `org_wide` false = no usable site (a problem says why). */
  site_id: string | null;
  /** Contracts §76.3: an empty site cell or «All sites» — the whole organization. */
  org_wide: boolean;
}

export interface PlannedPartRow {
  /** The row number a spreadsheet shows: the header is row 1. */
  row: number;
  values: PartRowValues;
  problems: PartRowProblem[];
  /** Contracts §71.3: New / Update / Unchanged / Problem. */
  action: RowAction;
  /** The fields an update changes (old → new as text); empty otherwise. */
  changes: FieldChange<PartImportField>[];
}

export interface NewPart {
  row: number;
  /** Null: an org-wide part (contracts §76). */
  site_id: string | null;
  category: CategoryRef | null;
  payload: {
    name: string;
    code?: string;
    description?: string;
    manufacturer?: string;
    manufacturer_part_no?: string;
    unit: string;
    unit_cost?: number;
    min_qty?: number;
    max_qty?: number;
    bin?: string;
  };
  /** Ids of the live assets this part fits. */
  compatible: string[];
  /** The site of each of `compatible` (the compatibility row sits on the machine's site). */
  compatibleSites?: string[];
  /**
   * An opening stock to the site's storeroom, when the row gave a quantity above zero (an
   * org-wide part: the storeroom of the site for rows without one).
   */
  opening: { storeroom_id: string; qty: number; site_id?: string } | null;
}

/** An existing part the file updates (contracts §71.2): only what differs. */
export interface PartUpdate {
  row: number;
  id: string;
  /** Null: an org-wide part (contracts §76). */
  site_id: string | null;
  /** The changed plain fields. */
  patch: Partial<Omit<NewPart["payload"], "code">>;
  category?: CategoryRef;
  /** Live assets the part is not linked to yet. */
  compatible: string[];
  /** The site of each of `compatible`. */
  compatibleSites?: string[];
}

export interface PartImportPlan {
  rows: PlannedPartRow[];
  /** Part categories to create for the clean rows, in the order they are first needed. */
  categories: NewCategory[];
  /** The clean new rows, in file order. */
  parts: NewPart[];
  /** The update mode: existing parts that change, in file order (unchanged ones send nothing). */
  updates: PartUpdate[];
}

export interface ExistingPart {
  id: string;
  /** Null: an org-wide part (contracts §76). */
  site_id: string | null;
  code: string | null;
  /** Soft-deleted: its code is still taken. */
  deleted: boolean;
  // The stored fields an update compares with (contracts §71.2); absent reads as empty.
  name?: string;
  description?: string | null;
  manufacturer?: string | null;
  manufacturer_part_no?: string | null;
  unit?: string;
  unit_cost?: number | null;
  min_qty?: number | null;
  max_qty?: number | null;
  bin?: string | null;
  category_id?: string | null;
}

export interface ImportAsset {
  id: string;
  site_id: string;
  code: string | null;
}

export interface PartImportContext {
  /** The sites the importing person may write to. */
  sites: readonly SiteRow[];
  /** Where rows without a site column (or an empty one) go. */
  defaultSiteId: string;
  /** Every part of those sites, deleted ones included. */
  parts: readonly ExistingPart[];
  /** The live assets of those sites (compatibility by code). */
  assets: readonly ImportAsset[];
  /** Live part categories (org-wide); absent = none yet. */
  categories?: readonly { id: string; name: string }[];
  /** The storeroom of each site (`site_id` → `storeroom_id`); an opening stock needs one. */
  storerooms: ReadonlyMap<string, string>;
  /** Contracts §71.1: what a row whose code is on its site does; absent = `report`. */
  mode?: ImportMode;
  /** Every live site the person sees: a row naming one they may not write is `not_allowed`. */
  knownSites?: readonly SiteRow[];
  /**
   * Contracts §76.2: whether the person may write org-wide parts (a manager of some site);
   * absent = yes. A row for all sites without it is `not_allowed`.
   */
  orgWide?: boolean;
  /** How «All sites» is spelled in the person's language (the English one is always read). */
  allSitesLabels?: readonly string[];
  /** Live compatibility links (the update mode adds the missing ones). */
  compat?: readonly { part_id: string; asset_id: string }[];
  /** The permission matrix for an update (`canWrite` with the person's actor); absent = allowed. */
  mayUpdate?: (row: Readonly<Record<string, unknown>>, patch: Record<string, unknown>) => boolean;
}

const MAX_TEXT = 200;
const MAX_CODE = 64;

function cell(row: readonly string[], index: number): string {
  return (row[index] ?? "").trim();
}

function siteFor(value: string, sites: readonly SiteRow[]): string | null {
  const w = fold(value.trim());
  const byName = sites.find((s) => fold(s.name.trim()) === w);
  if (byName) return byName.id;
  const byCode = sites.find((s) => s.code && codeKey(s.code) === codeKey(value));
  return byCode?.id ?? null;
}

/**
 * Reads a number as a spreadsheet writes it: `12.5`, `12,50` (a decimal comma), `1 200`,
 * `$ 12.50`, `1,200.00`; null for an empty cell, undefined for text that is not a number.
 */
export function readNumber(raw: string): number | null | undefined {
  let text = raw.trim().replace(/[\s ]/g, "");
  if (text === "") return null;
  text = text.replace(/^[^\d\-+.,]+|[^\d.,]+$/g, "");
  if (/^[-+]?\d+,\d+$/.test(text)) text = text.replace(",", ".");
  else text = text.replace(/,/g, "");
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/** Splits "A-0001; A-0002" into its codes. */
export function splitCodes(text: string): string[] {
  return text
    .split(/[;|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Reads one data row into values plus the problems that need nothing but the row itself. */
function readRow(
  raw: readonly string[],
  mapping: PartColumnMapping,
  ctx: PartImportContext,
): { values: PartRowValues; problems: PartRowProblem[]; filled: Set<PartImportField> } {
  const filled = new Set<PartImportField>();
  const get = (field: PartImportField): string => {
    const index = mapping.indexOf(field);
    const value = index < 0 ? "" : cell(raw, index);
    if (value !== "") filled.add(field);
    return value;
  };
  const problems: PartRowProblem[] = [];
  const name = get("name");
  if (name === "") problems.push({ kind: "name_missing" });
  else if (name.length > MAX_TEXT) problems.push({ kind: "too_long", field: "name" });
  const code = get("code");
  if (code.length > MAX_CODE) problems.push({ kind: "too_long", field: "code" });
  const text = (field: "manufacturer" | "part_no"): string | null => {
    const v = get(field);
    if (v.length > MAX_TEXT) problems.push({ kind: "too_long", field });
    return v === "" ? null : v;
  };
  const description = get("description");
  if (description.length > PART_DESCRIPTION_MAX) {
    problems.push({ kind: "too_long", field: "description" });
  }
  const unitRaw = get("unit");
  if (unitRaw.length > PART_UNIT_MAX) problems.push({ kind: "too_long", field: "unit" });
  const bin = get("bin");
  if (bin.length > PART_BIN_MAX) problems.push({ kind: "too_long", field: "bin" });
  const number = (field: NumberField): number | null => {
    const raw = get(field);
    const value = readNumber(raw);
    if (value === undefined) {
      problems.push({ kind: "not_a_number", field, value: raw });
      return null;
    }
    if (value !== null && value < 0) {
      problems.push({ kind: "negative", field });
      return null;
    }
    return value;
  };
  let unit_cost = number("unit_cost");
  if (unit_cost !== null && !unitPriceFits(unit_cost)) {
    problems.push({ kind: "too_many_decimals", field: "unit_cost", value: get("unit_cost") });
    unit_cost = null;
  }
  const min_qty = number("min_qty");
  const max_qty = number("max_qty");
  const stock = number("stock");
  const siteRaw = get("site");
  let site_id: string | null = ctx.defaultSiteId;
  // Contracts §76.3: an empty site cell under a site column, or «All sites», is the whole
  // organization; a file without a site column keeps the site for rows without one.
  const allSites = ["All sites", ...(ctx.allSitesLabels ?? [])].map((l) => fold(l.trim()));
  const org_wide = (mapping.includes("site") && siteRaw === "") || allSites.includes(fold(siteRaw));
  if (org_wide) {
    site_id = null;
    if (ctx.orgWide === false) problems.push({ kind: "not_allowed", site: siteRaw || "All sites" });
  } else if (siteRaw !== "") {
    site_id = siteFor(siteRaw, ctx.sites);
    const known = site_id ? null : siteFor(siteRaw, ctx.knownSites ?? []);
    if (known) {
      const site = ctx.knownSites?.find((s) => s.id === known)?.name ?? siteRaw;
      problems.push({ kind: "not_allowed", site });
    } else if (!site_id) problems.push({ kind: "unknown_site", value: siteRaw });
  }
  const category = get("category");
  if (category.length > CATEGORY_NAME_MAX) problems.push({ kind: "too_long", field: "category" });
  return {
    values: {
      name,
      code: code === "" ? null : code,
      description: description === "" ? null : description,
      manufacturer: text("manufacturer"),
      part_no: text("part_no"),
      unit: unitRaw === "" ? DEFAULT_PART_UNIT : unitRaw,
      unit_cost,
      min_qty,
      max_qty,
      bin: bin === "" ? null : bin,
      category: category === "" ? null : category,
      compatible: splitCodes(get("compatible")),
      stock,
      site_id,
      org_wide,
    },
    problems,
    filled,
  };
}

function siteCodeKey(siteId: string, code: string): string {
  return `${siteId}\u0000${codeKey(code)}`;
}

/** The key of a row's scope: its site, or `""` for the whole organization (contracts §76). */
function scopeOf(v: Pick<PartRowValues, "site_id" | "org_wide">): string | null {
  return v.org_wide ? "" : v.site_id;
}

/**
 * Plans an import: `rows` are the parsed CSV records with the header first, `mapping` says which
 * column fills which field. Blank rows are skipped. The plan lists every data row with its
 * problems, the categories to create and the clean rows to write.
 */
export function planPartImport(
  rows: readonly (readonly string[])[],
  mapping: PartColumnMapping,
  ctx: PartImportContext,
): PartImportPlan {
  const update = ctx.mode === "update";
  const planned: PlannedPartRow[] = [];
  const filledOf = new Map<PlannedPartRow, Set<PartImportField>>();
  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const { values, problems, filled } = readRow(raw, mapping, ctx);
    const p: PlannedPartRow = { row: index + 1, values, problems, action: "new", changes: [] };
    planned.push(p);
    filledOf.set(p, filled);
  });

  // Codes: unique in the file per site, and not taken on the site (deleted parts included).
  // In the update mode a live part wins over a deleted one with the same code.
  const existingByCode = new Map<string, ExistingPart>();
  // Contracts §76.3: the codes of org-wide parts and of site parts, across scopes (any case).
  const orgCodes = new Set<string>();
  const siteCodes = new Set<string>();
  for (const p of ctx.parts) {
    if (!p.code) continue;
    (p.site_id === null ? orgCodes : siteCodes).add(codeKey(p.code));
    const key = siteCodeKey(p.site_id ?? "", p.code);
    const before = existingByCode.get(key);
    if (!before || before.deleted || !update) existingByCode.set(key, p);
  }
  const fileByCode = new Map<string, PlannedPartRow[]>();
  // Contracts §71.1: in the update mode a row whose code is on its site is that part.
  const matched = new Map<PlannedPartRow, ExistingPart>();
  for (const p of planned) {
    const scope = scopeOf(p.values);
    if (!p.values.code || scope === null) continue;
    const key = siteCodeKey(scope, p.values.code);
    const list = fileByCode.get(key) ?? [];
    list.push(p);
    fileByCode.set(key, list);
    // a code the other scope holds is taken (the authority's `part_code_taken`)
    const other = p.values.org_wide ? siteCodes : orgCodes;
    if (other.has(codeKey(p.values.code))) {
      p.problems.push({ kind: "code_exists", code: p.values.code });
    }
  }
  // An org-wide row shares no code with another row of the file, whatever its scope.
  const fileCodes = new Map<string, PlannedPartRow[]>();
  for (const p of planned) {
    if (!p.values.code || scopeOf(p.values) === null) continue;
    const list = fileCodes.get(codeKey(p.values.code)) ?? [];
    list.push(p);
    fileCodes.set(codeKey(p.values.code), list);
  }
  for (const list of fileCodes.values()) {
    if (!list.some((p) => p.values.org_wide)) continue;
    const scopes = new Set(list.map((p) => scopeOf(p.values)));
    if (scopes.size < 2) continue;
    const numbers = list.map((p) => p.row);
    for (const p of list) {
      p.problems.push({ kind: "duplicate_code", code: p.values.code ?? "", rows: numbers });
    }
  }
  for (const [key, list] of fileByCode) {
    if (list.length > 1) {
      const numbers = list.map((p) => p.row);
      for (const p of list) {
        p.problems.push({ kind: "duplicate_code", code: p.values.code ?? "", rows: numbers });
      }
    }
    const existing = existingByCode.get(key);
    if (!existing) continue;
    for (const p of list) {
      if (!update) p.problems.push({ kind: "code_exists", code: p.values.code ?? "" });
      else if (existing.deleted)
        p.problems.push({ kind: "deleted_exists", code: p.values.code ?? "" });
      else matched.set(p, existing);
    }
  }

  // Compatible machines: live assets of the row's site, by code (any case); an org-wide row's
  // at any site, when exactly one machine has the code (contracts §76.3).
  const assetByCode = new Map<string, ImportAsset>();
  const assetsByCode = new Map<string, ImportAsset[]>();
  for (const a of ctx.assets) {
    if (!a.code) continue;
    assetByCode.set(siteCodeKey(a.site_id, a.code), a);
    const list = assetsByCode.get(codeKey(a.code)) ?? [];
    list.push(a);
    assetsByCode.set(codeKey(a.code), list);
  }
  const compatibleIds = new Map<PlannedPartRow, string[]>();
  for (const p of planned) {
    const site = p.values.org_wide ? ctx.defaultSiteId : p.values.site_id;
    if (!site) continue;
    const ids: string[] = [];
    for (const code of p.values.compatible) {
      const anywhere = assetsByCode.get(codeKey(code)) ?? [];
      const asset = p.values.org_wide
        ? anywhere.length === 1
          ? anywhere[0]
          : undefined
        : assetByCode.get(siteCodeKey(site, code));
      if (!asset) p.problems.push({ kind: "unknown_asset", code });
      else if (!ids.includes(asset.id)) ids.push(asset.id);
    }
    compatibleIds.set(p, ids);
    // An opening stock needs the site's storeroom on this device (a new part only).
    if (
      !matched.has(p) &&
      p.values.stock !== null &&
      p.values.stock > 0 &&
      !ctx.storerooms.has(site)
    ) {
      p.problems.push({ kind: "storeroom_missing" });
    }
  }
  const siteOfAsset = new Map(ctx.assets.map((a) => [a.id, a.site_id]));
  const sitesOf = (ids: readonly string[]) => ids.map((id) => siteOfAsset.get(id) ?? "");

  // Contracts §72.1 and §72.3: the maximum at or above the minimum, the stored ones standing in
  // for a column an update leaves empty; whole numbers for a part counted in pieces.
  for (const p of planned) {
    const m = matched.get(p);
    const filled = filledOf.get(p) ?? new Set<PartImportField>();
    const min = p.values.min_qty ?? (m ? (m.min_qty ?? null) : null);
    const max = p.values.max_qty ?? (m ? (m.max_qty ?? null) : null);
    if (maxBelowMin(min, max)) p.problems.push({ kind: "max_below_min" });
    const unit = m && !filled.has("unit") ? (m.unit ?? DEFAULT_PART_UNIT) : p.values.unit;
    if (isCountUnit(unit)) {
      for (const field of ["min_qty", "max_qty", "stock"] as const) {
        // an update leaves the stock alone and a value it does not change as it is
        if (m && (field === "stock" || p.values[field] === (m[field] ?? null))) continue;
        const value = p.values[field];
        if (value !== null && !Number.isInteger(value)) {
          p.problems.push({ kind: "not_whole", field, unit });
        }
      }
    }
  }

  // The payload must pass the schema the server checks (a last guard; normally silent).
  for (const p of planned) {
    if (p.problems.length > 0 || scopeOf(p.values) === null) continue;
    const m = matched.get(p);
    if (m) {
      const given = givenFields(p.values, filledOf.get(p) ?? new Set());
      if (ctx.mayUpdate && !ctx.mayUpdate(storedRow(m), { ...given, updated_at: 0 })) {
        const site = [...ctx.sites, ...(ctx.knownSites ?? [])].find((s) => s.id === m.site_id);
        p.problems.push({ kind: "not_allowed", site: site?.name ?? "" });
        continue;
      }
      const check = parsePayload("part", "update", { ...given, updated_at: 0 });
      if (!check.ok) p.problems.push({ kind: "invalid", reason: check.reason });
      continue;
    }
    const check = parsePayload("part", "create", {
      id: "00000000000000000000000000",
      created_at: 0,
      updated_at: 0,
      ...payloadOf(p.values),
      site_id: p.values.org_wide ? null : p.values.site_id,
    });
    if (!check.ok) p.problems.push({ kind: "invalid", reason: check.reason });
  }

  // Categories for the clean rows: an existing part category by name, else one to create.
  const knownCategories = new Map<string, string>();
  for (const c of ctx.categories ?? []) {
    const key = nameKey(c.name);
    if (!knownCategories.has(key)) knownCategories.set(key, c.id);
  }
  const categories = new Map<string, NewCategory>();
  const categoryOf = (name: string | null): CategoryRef | null => {
    if (name === null) return null;
    const key = nameKey(name);
    const known = knownCategories.get(key);
    if (known) return { id: known };
    if (!categories.has(key)) categories.set(key, { key, name: name.trim().replace(/\s+/g, " ") });
    return { key };
  };

  const linked = new Set((ctx.compat ?? []).map((c) => `${c.part_id}\u0000${c.asset_id}`));
  const parts: NewPart[] = [];
  const updates: PartUpdate[] = [];
  for (const p of planned) {
    const scope = scopeOf(p.values);
    if (p.problems.length > 0 || scope === null) {
      p.action = "problem";
      continue;
    }
    const site = scope === "" ? null : scope;
    const m = matched.get(p);
    if (m) {
      const filled = filledOf.get(p) ?? new Set<PartImportField>();
      const stored = storedRow(m);
      const patch: PartUpdate["patch"] = {};
      const changes: FieldChange<PartImportField>[] = [];
      const given = givenFields(p.values, filled);
      for (const [key, value] of Object.entries(given) as [keyof PartUpdate["patch"], unknown][]) {
        if (value === stored[key]) continue;
        (patch as Record<string, unknown>)[key] = value;
        changes.push({
          field: key === "manufacturer_part_no" ? "part_no" : (key as PartImportField),
          from: shown(stored[key]),
          to: shown(value),
        });
      }
      const u: PartUpdate = { row: p.row, id: m.id, site_id: m.site_id, patch, compatible: [] };
      if (filled.has("category") && p.values.category !== null) {
        const ref = categoryOf(p.values.category);
        if (ref && !("id" in ref && ref.id === m.category_id)) {
          u.category = ref;
          const from = ctx.categories?.find((c) => c.id === m.category_id)?.name ?? "";
          changes.push({ field: "category", from, to: p.values.category });
        }
      }
      const missing = (compatibleIds.get(p) ?? []).filter(
        (assetId) => !linked.has(`${m.id}\u0000${assetId}`),
      );
      if (missing.length > 0) {
        u.compatible = missing;
        u.compatibleSites = sitesOf(missing);
        const codes = ctx.assets
          .filter((a) => missing.includes(a.id))
          .map((a) => a.code ?? "")
          .join("; ");
        changes.push({ field: "compatible", from: "", to: `+ ${codes}` });
      }
      p.changes = changes;
      if (changes.length > 0) {
        p.action = "update";
        updates.push(u);
      } else p.action = "unchanged";
      continue;
    }
    p.action = "new";
    // an org-wide part's opening stock: the storeroom of the site for rows without one
    const stockSite = site ?? ctx.defaultSiteId;
    const storeroom = ctx.storerooms.get(stockSite);
    const stock = p.values.stock;
    const compatible = compatibleIds.get(p) ?? [];
    parts.push({
      row: p.row,
      site_id: site,
      category: categoryOf(p.values.category),
      payload: payloadOf(p.values),
      compatible,
      ...(site === null ? { compatibleSites: sitesOf(compatible) } : {}),
      opening:
        stock !== null && stock > 0 && storeroom
          ? {
              storeroom_id: storeroom,
              qty: stock,
              ...(site === null ? { site_id: stockSite } : {}),
            }
          : null,
    });
  }
  return { rows: planned, categories: [...categories.values()], parts, updates };
}

/** The plain fields the file gives for an update: the filled columns, as values. */
function givenFields(
  v: PartRowValues,
  filled: ReadonlySet<PartImportField>,
): Partial<Omit<NewPart["payload"], "code">> {
  const out: Partial<Omit<NewPart["payload"], "code">> = {};
  if (filled.has("name")) out.name = v.name;
  if (v.description) out.description = v.description;
  if (v.manufacturer) out.manufacturer = v.manufacturer;
  if (v.part_no) out.manufacturer_part_no = v.part_no;
  if (filled.has("unit")) out.unit = v.unit;
  if (v.unit_cost !== null) out.unit_cost = v.unit_cost;
  if (v.min_qty !== null) out.min_qty = v.min_qty;
  if (v.max_qty !== null) out.max_qty = v.max_qty;
  if (v.bin) out.bin = v.bin;
  return out;
}

/** The stored row the matrix and the comparison read. */
function storedRow(p: ExistingPart): Record<string, unknown> {
  return {
    site_id: p.site_id,
    code: p.code,
    name: p.name ?? "",
    description: p.description ?? null,
    manufacturer: p.manufacturer ?? null,
    manufacturer_part_no: p.manufacturer_part_no ?? null,
    unit: p.unit ?? DEFAULT_PART_UNIT,
    unit_cost: p.unit_cost ?? null,
    min_qty: p.min_qty ?? null,
    max_qty: p.max_qty ?? null,
    bin: p.bin ?? null,
    category_id: p.category_id ?? null,
  };
}

function shown(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function payloadOf(v: PartRowValues): NewPart["payload"] {
  const payload: NewPart["payload"] = { name: v.name, unit: v.unit };
  if (v.code) payload.code = v.code;
  if (v.description) payload.description = v.description;
  if (v.manufacturer) payload.manufacturer = v.manufacturer;
  if (v.part_no) payload.manufacturer_part_no = v.part_no;
  if (v.unit_cost !== null) payload.unit_cost = v.unit_cost;
  if (v.min_qty !== null) payload.min_qty = v.min_qty;
  if (v.max_qty !== null) payload.max_qty = v.max_qty;
  if (v.bin) payload.bin = v.bin;
  return payload;
}

/** One write of an import, in the shape `useSync().write` takes. */
export interface PartImportWrite {
  entity: "category" | "part" | "part_compatibility" | "inventory_movement";
  entity_id: string;
  kind: "create" | "update" | "append";
  payload: Record<string, unknown>;
  /** What the summary counts it as; `receipt` = an opening stock (the summary's «opening stocks»). */
  step: "category" | "part" | "update" | "compatibility" | "receipt";
}

/**
 * The writes of a plan in order: every new part category, every part create, every compatibility
 * row, then one positive `adjustment` movement per opening stock (`OPENING_STOCK_NOTE`,
 * `unit_cost_at` = the unit cost; contracts §122.5: an adjustment is no spend, a receipt would be).
 * Ids are minted with `newId` so later writes can name earlier ones.
 */
export function partImportWrites(plan: PartImportPlan, newId: () => string): PartImportWrite[] {
  const writes: PartImportWrite[] = [];
  const categoryIds = new Map<string, string>();
  for (const c of plan.categories) {
    const id = newId();
    categoryIds.set(c.key, id);
    writes.push({
      entity: "category",
      entity_id: id,
      kind: "create",
      payload: { name: c.name, applies_to: "part" },
      step: "category",
    });
  }
  const partIds = new Map<number, string>();
  for (const p of plan.parts) {
    const id = newId();
    partIds.set(p.row, id);
    const payload: Record<string, unknown> = { site_id: p.site_id, ...p.payload };
    const category =
      p.category === null
        ? null
        : "id" in p.category
          ? p.category.id
          : (categoryIds.get(p.category.key) ?? null);
    if (category) payload.category_id = category;
    writes.push({ entity: "part", entity_id: id, kind: "create", payload, step: "part" });
  }
  for (const u of plan.updates ?? []) {
    const payload: Record<string, unknown> = { ...u.patch };
    if (u.category) {
      const category =
        "id" in u.category ? u.category.id : (categoryIds.get(u.category.key) ?? null);
      if (category) payload.category_id = category;
    }
    if (Object.keys(payload).length === 0) continue;
    writes.push({ entity: "part", entity_id: u.id, kind: "update", payload, step: "update" });
  }
  const linking = [
    ...plan.parts.map((p) => ({
      id: partIds.get(p.row),
      site_id: p.site_id,
      assets: p.compatible,
      sites: p.compatibleSites,
    })),
    ...(plan.updates ?? []).map((u) => ({
      id: u.id,
      site_id: u.site_id,
      assets: u.compatible,
      sites: u.compatibleSites,
    })),
  ];
  for (const p of linking) {
    const partId = p.id;
    if (!partId) continue;
    p.assets.forEach((assetId, i) => {
      // contracts §76.2: an org-wide part's row sits on the machine's site
      const site = p.site_id ?? p.sites?.[i];
      if (!site) return;
      writes.push({
        entity: "part_compatibility",
        entity_id: newId(),
        kind: "create",
        payload: { site_id: site, part_id: partId, asset_id: assetId },
        step: "compatibility",
      });
    });
  }
  for (const p of plan.parts) {
    const partId = partIds.get(p.row);
    if (!partId || !p.opening) continue;
    const payload: Record<string, unknown> = {
      site_id: p.opening.site_id ?? p.site_id,
      part_id: partId,
      storeroom_id: p.opening.storeroom_id,
      delta: p.opening.qty,
      reason: "adjustment",
      note: OPENING_STOCK_NOTE,
    };
    if (p.payload.unit_cost !== undefined) payload.unit_cost_at = p.payload.unit_cost;
    writes.push({
      entity: "inventory_movement",
      entity_id: newId(),
      kind: "append",
      payload,
      step: "receipt",
    });
  }
  return writes;
}
