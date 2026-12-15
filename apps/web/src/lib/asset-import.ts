// CSV import of assets (plan 4.2, 4.3 item 1; contracts §21), the pure part: English and
// Spanish headers matched to fields, each row read and checked, location paths resolved
// ("Hall 1 / Line 2" — missing levels are created), categories by name (unknown names are
// created as asset categories, contracts §28), parents found by code in the file or on the site,
// and the ordered writes: categories and locations first (parents before children), then the
// assets, then the parent links. Only clean rows are imported; every other row carries its
// problems. Contracts §71: in the update mode a row whose code is already on its site updates
// that asset — only the columns the file has, only non-empty cells, only fields that differ, one
// `update` op per asset — and custom field columns (§41) give values to new and updated assets.
// Contracts §84.2: `vendor` (a live vendor's name in the row's scope — the row's site or the whole
// organization; an unknown one is a problem, never created) and `warranty_until` (a date, stored
// as the end of that day in the site's zone). Contracts §102.5: `purchase_date` (`YYYY-MM-DD`),
// `purchase_cost` (an amount, two decimals at most, a comma accepted) and `expected_life_months`
// (a whole number 1–1200) — the export's last three data columns.

import {
  ASSET_KINDS,
  ASSET_STATUSES,
  type AssetKind,
  type AssetStatus,
  CATEGORY_NAME_MAX,
  CRITICALITIES,
  type Criticality,
  type CustomValue,
  isCalendarDate,
  moneyText,
  parsePayload,
  VENDOR_NAME_MAX,
} from "@lkup/schema";
import { codeKey } from "./asset-qr.ts";
import { fold, type LocationRow, nameKey, type SiteRow } from "./asset-tree.ts";
import { parseLifeMonths, parsePurchaseCost } from "./asset-value.ts";
import { isBlankRow } from "./csv.ts";
import {
  type CurrentValue,
  type CustomCellProblem,
  type CustomColumn,
  customChanges,
  customColumn,
  customText,
  customValueWrite,
  defIdOf,
  deviceZone,
  type FieldChange,
  type ImportCustomDef,
  type ImportMode,
  isCustomColumn,
  type PlannedCustomValue,
  type RowAction,
  readCustomCell,
} from "./import-upsert.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";

export const ASSET_IMPORT_FIELDS = [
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
  "category",
  "site",
  // Contracts §84.2: at the end, as the export writes them.
  "vendor",
  "warranty_until",
  // Contracts §102.5: after the warranty, as the export writes them.
  "purchase_date",
  "purchase_cost",
  "expected_life_months",
] as const;
export type AssetImportField = (typeof ASSET_IMPORT_FIELDS)[number];

/** What a column can fill: a built-in field or a custom field (`cf:<definition id>`, §71.2). */
export type AssetMappingEntry = AssetImportField | CustomColumn;

/** One entry per CSV column: the field it fills, or null (ignored). */
export type ColumnMapping = Array<AssetMappingEntry | null>;

/** Lower case, no accents, punctuation as spaces: `Código_del activo` → `codigo del activo`. */
export function normalizeWord(text: string): string {
  return fold(text)
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const HEADERS: Record<AssetImportField, readonly string[]> = {
  name: [
    "name",
    "nombre",
    "asset name",
    "asset",
    "nombre del activo",
    "activo",
    "equipment",
    "equipo",
  ],
  code: ["code", "codigo", "asset code", "codigo del activo", "tag", "asset tag"],
  location: ["location", "ubicacion", "location path", "ruta de ubicacion"],
  parent: ["parent", "padre", "parent code", "codigo padre", "parent asset", "activo padre"],
  kind: ["kind", "tipo", "type", "asset type", "tipo de activo"],
  manufacturer: ["manufacturer", "fabricante", "make", "marca", "brand"],
  model: ["model", "modelo"],
  serial: ["serial", "serie", "serial number", "numero de serie", "no de serie", "sn", "s n"],
  status: ["status", "estado", "estatus"],
  criticality: ["criticality", "criticidad"],
  category: ["category", "categoria", "asset category", "categoria del activo"],
  site: ["site", "planta", "sitio", "plant"],
  vendor: ["vendor", "proveedor", "supplier", "vendor name"],
  warranty_until: [
    "warranty until",
    "warranty",
    "warranty end",
    "warranty expires",
    "warranty expiration",
    "garantia",
    "garantia hasta",
    "fin de garantia",
  ],
  purchase_date: [
    "purchase date",
    "purchased",
    "date purchased",
    "purchased on",
    "fecha de compra",
    "fecha compra",
  ],
  purchase_cost: [
    "purchase cost",
    "purchase price",
    "cost",
    "price",
    "costo de compra",
    "precio de compra",
    "costo",
  ],
  expected_life_months: [
    "expected life months",
    "expected life",
    "life months",
    "useful life",
    "useful life months",
    "vida util",
    "vida util meses",
    "vida esperada",
  ],
};

/**
 * Matches header cells to fields by their English or Spanish names (any case, accents or
 * punctuation). A field is used by one column at most — the first that matches.
 */
export function autoMapAssetColumns(
  header: readonly string[],
  customFields: readonly ImportCustomDef[] = [],
): ColumnMapping {
  const mapping: ColumnMapping = autoMap(header, HEADERS);
  // Contracts §71.2: a column named like a live custom field (its label or its key) fills it —
  // the export's custom columns carry the label.
  const used = new Set<string>();
  header.forEach((cell, i) => {
    if (mapping[i] !== null) return;
    const w = normalizeWord(cell);
    if (w === "") return;
    const def = customFields.find(
      (d) => !used.has(d.id) && (normalizeWord(d.label) === w || normalizeWord(d.key) === w),
    );
    if (def) {
      used.add(def.id);
      mapping[i] = customColumn(def.id);
    }
  });
  return mapping;
}

export function autoMap<F extends string>(
  header: readonly string[],
  words: Record<F, readonly string[]>,
): Array<F | null> {
  const used = new Set<F>();
  return header.map((cell) => {
    const w = normalizeWord(cell);
    for (const field of Object.keys(words) as F[]) {
      if (!used.has(field) && words[field].includes(w)) {
        used.add(field);
        return field;
      }
    }
    return null;
  });
}

const KIND_WORDS: Record<string, AssetKind> = {
  machine: "machine",
  maquina: "machine",
  "sub assembly": "sub_assembly",
  subassembly: "sub_assembly",
  subconjunto: "sub_assembly",
  "sub conjunto": "sub_assembly",
  position: "position",
  posicion: "position",
};

const STATUS_WORDS: Record<string, AssetStatus> = {
  operational: "operational",
  operating: "operational",
  running: "operational",
  operativo: "operational",
  operacional: "operational",
  "en operacion": "operational",
  "en servicio": "operational",
  funcionando: "operational",
  degraded: "degraded",
  degradado: "degraded",
  down: "down",
  stopped: "down",
  parado: "down",
  detenido: "down",
  "fuera de servicio": "down",
  averiado: "down",
  retired: "retired",
  retirado: "retired",
  "dado de baja": "retired",
  baja: "retired",
};

const CRITICALITY_WORDS: Record<string, Criticality> = {
  low: "low",
  baja: "low",
  bajo: "low",
  medium: "medium",
  media: "medium",
  medio: "medium",
  high: "high",
  alta: "high",
  alto: "high",
};

function enumValue<T extends string>(
  raw: string,
  values: readonly T[],
  words: Record<string, T>,
): T | null {
  const w = normalizeWord(raw);
  const direct = values.find((v) => normalizeWord(v) === w);
  return direct ?? words[w] ?? null;
}

export type AssetRowProblem =
  | { kind: "name_missing" }
  | { kind: "too_long"; field: AssetImportField }
  | {
      kind: "unknown_value";
      field:
        | "kind"
        | "status"
        | "criticality"
        | "site"
        | "warranty_until"
        | "purchase_date"
        | "purchase_cost"
        | "expected_life_months";
      value: string;
    }
  /** Contracts §84.2: no live vendor of that name in the row's scope. */
  | { kind: "vendor_not_found"; vendor: string }
  | { kind: "duplicate_code"; code: string; rows: number[] }
  | { kind: "code_exists"; code: string }
  | { kind: "parent_not_found"; parent: string }
  | { kind: "parent_other_site"; parent: string }
  | { kind: "parent_cycle" }
  | { kind: "parent_not_imported"; row: number }
  | { kind: "invalid"; reason: string }
  /** Contracts §71.1: the update mode and a soft-deleted asset with the code. */
  | { kind: "deleted_exists"; code: string }
  /** Contracts §71.2: the matrix refuses the write (the site's name). */
  | { kind: "not_allowed"; site: string }
  /** Contracts §71.2: a custom field cell that does not fit the field's kind. */
  | { kind: "custom_value"; label: string; value: string; problem: CustomCellProblem };

/** What an update changes: a built-in field or a custom one. */
export type AssetChangeField = AssetImportField | CustomColumn;

export interface AssetRowValues {
  name: string;
  code: string | null;
  location: string[];
  parent: string | null;
  kind: AssetKind;
  status: AssetStatus;
  criticality: Criticality | null;
  manufacturer: string | null;
  model: string | null;
  serial: string | null;
  /** The category's name as the file spells it (contracts §28). */
  category: string | null;
  site_id: string | null;
  /** Contracts §84.2: the vendor's name as the file spells it, and the warranty's last day. */
  vendor: string | null;
  /** `YYYY-MM-DD`. */
  warranty_until: string | null;
  /** Contracts §102.5: `YYYY-MM-DD`, an amount, whole months. */
  purchase_date: string | null;
  purchase_cost: number | null;
  expected_life_months: number | null;
}

export interface PlannedAssetRow {
  /** The row number a spreadsheet shows: the header is row 1. */
  row: number;
  values: AssetRowValues;
  problems: AssetRowProblem[];
  /** Contracts §71.3: New / Update / Unchanged / Problem. */
  action: RowAction;
  /** The fields an update changes (old → new as text); empty otherwise. */
  changes: FieldChange<AssetChangeField>[];
}

export type LocationRef = { id: string } | { key: string };
/** An existing asset category, or one the import creates (by its `NewCategory.key`). */
export type CategoryRef = { id: string } | { key: string };
export type ParentRef = { id: string } | { row: number };

export interface NewLocation {
  /** Site id + the folded path: stable across rows that name the same place. */
  key: string;
  site_id: string;
  name: string;
  parent: LocationRef | null;
  /** "Hall 1 / Line 2" as the file first spelled it. */
  path: string;
}

/** An asset category the import creates before the assets (contracts §28). */
export interface NewCategory {
  /** The folded name: rows that spell it differently share it. */
  key: string;
  /** As the file first spelled it. */
  name: string;
}

export interface NewAsset {
  row: number;
  site_id: string;
  location: LocationRef | null;
  category: CategoryRef | null;
  parent: ParentRef | null;
  /** Custom field values of the row (contracts §71.2), written after the asset. */
  custom: PlannedCustomValue[];
  payload: {
    name: string;
    code?: string;
    kind: AssetKind;
    status: AssetStatus;
    criticality?: Criticality;
    manufacturer?: string;
    model?: string;
    serial?: string;
    /** Contracts §84.2. */
    vendor_id?: string;
    warranty_until?: number;
    /** Contracts §102.5. */
    purchase_date?: string;
    purchase_cost?: number;
    expected_life_months?: number;
  };
}

/** An existing asset the file updates (contracts §71.2): only what differs. */
export interface AssetUpdate {
  row: number;
  id: string;
  site_id: string;
  /** The changed plain fields. */
  patch: Partial<Omit<NewAsset["payload"], "code">>;
  /** A new location (or an existing one) when the location changes. */
  location?: LocationRef;
  category?: CategoryRef;
  parent?: ParentRef;
  custom: PlannedCustomValue[];
}

export interface AssetImportPlan {
  rows: PlannedAssetRow[];
  /** Locations to create for the clean rows, parents first. */
  locations: NewLocation[];
  /** Asset categories to create for the clean rows, in the order they are first needed. */
  categories: NewCategory[];
  /** The clean new rows, in file order. */
  assets: NewAsset[];
  /** The update mode: existing assets that change, in file order (unchanged ones send nothing). */
  updates: AssetUpdate[];
}

export interface ExistingAsset {
  id: string;
  site_id: string;
  code: string | null;
  /** Soft-deleted: its code is still taken, but it cannot be a parent. */
  deleted: boolean;
  // The stored fields an update compares with (contracts §71.2); absent reads as empty.
  name?: string;
  kind?: string;
  status?: string;
  criticality?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  serial?: string | null;
  category_id?: string | null;
  location_id?: string | null;
  parent_id?: string | null;
  /** Contracts §84.2. */
  vendor_id?: string | null;
  warranty_until?: number | null;
  /** Contracts §102.5. */
  purchase_date?: string | null;
  purchase_cost?: number | null;
  expected_life_months?: number | null;
}

export interface AssetImportContext {
  /** The sites the importing person may write to. */
  sites: readonly SiteRow[];
  /** Where rows without a site column (or an empty one) go. */
  defaultSiteId: string;
  /** Live locations of those sites. */
  locations: readonly LocationRow[];
  /** Every asset of those sites, deleted ones included. */
  assets: readonly ExistingAsset[];
  /** Live asset categories (org-wide); absent = none yet. */
  categories?: readonly { id: string; name: string }[];
  /** Contracts §71.1: what a row whose code is on its site does; absent = `report`. */
  mode?: ImportMode;
  /** Every live site the person sees: a row naming one they may not write is `not_allowed`. */
  knownSites?: readonly SiteRow[];
  /** Live custom fields of assets (contracts §41): the mapping's `cf:<id>` columns. */
  customFields?: readonly ImportCustomDef[];
  /** The stored custom values: asset id → definition id → the value row. */
  customValues?: ReadonlyMap<string, ReadonlyMap<string, CurrentValue>>;
  /** A site's IANA zone (dates of custom fields); absent = the device's. */
  zoneOf?: (siteId: string) => string;
  /** The permission matrix for an update (`canWrite` with the person's actor); absent = allowed. */
  mayUpdate?: (row: Readonly<Record<string, unknown>>, patch: Record<string, unknown>) => boolean;
  /** Contracts §84.2: every vendor the person reads (deleted ones never match a name). */
  vendors?: readonly { id: string; site_id: string | null; name: string; deleted: boolean }[];
}

const MAX_TEXT = 200;
const MAX_CODE = 64;

/** Splits "Hall 1 / Line 2" into its levels; empty levels are dropped. */
export function splitPath(text: string): string[] {
  return text
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}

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

/** A custom cell of a row: the definition and the value (null = an empty cell, no change). */
interface CustomCell {
  def: ImportCustomDef;
  text: string;
  value: CustomValue | null;
}

/** Reads one data row into values plus the problems that need nothing but the row itself. */
function readRow(
  raw: readonly string[],
  mapping: ColumnMapping,
  ctx: AssetImportContext,
): {
  values: AssetRowValues;
  problems: AssetRowProblem[];
  filled: Set<AssetImportField>;
  custom: CustomCell[];
} {
  const filled = new Set<AssetImportField>();
  const get = (field: AssetImportField): string => {
    const index = mapping.indexOf(field);
    const value = index < 0 ? "" : cell(raw, index);
    if (value !== "") filled.add(field);
    return value;
  };
  const problems: AssetRowProblem[] = [];
  const name = get("name");
  if (name === "") problems.push({ kind: "name_missing" });
  else if (name.length > MAX_TEXT) problems.push({ kind: "too_long", field: "name" });
  const code = get("code");
  if (code.length > MAX_CODE) problems.push({ kind: "too_long", field: "code" });
  const location = splitPath(get("location"));
  if (location.some((s) => s.length > MAX_TEXT)) {
    problems.push({ kind: "too_long", field: "location" });
  }
  const text = (field: "manufacturer" | "model" | "serial"): string | null => {
    const v = get(field);
    if (v.length > MAX_TEXT) problems.push({ kind: "too_long", field });
    return v === "" ? null : v;
  };
  const kindRaw = get("kind");
  let kind: AssetKind = "machine";
  if (kindRaw !== "") {
    const v = enumValue(kindRaw, ASSET_KINDS, KIND_WORDS);
    if (v) kind = v;
    else problems.push({ kind: "unknown_value", field: "kind", value: kindRaw });
  }
  const statusRaw = get("status");
  let status: AssetStatus = "operational";
  if (statusRaw !== "") {
    const v = enumValue(statusRaw, ASSET_STATUSES, STATUS_WORDS);
    if (v) status = v;
    else problems.push({ kind: "unknown_value", field: "status", value: statusRaw });
  }
  const critRaw = get("criticality");
  let criticality: Criticality | null = null;
  if (critRaw !== "") {
    const v = enumValue(critRaw, CRITICALITIES, CRITICALITY_WORDS);
    if (v) criticality = v;
    else problems.push({ kind: "unknown_value", field: "criticality", value: critRaw });
  }
  const siteRaw = get("site");
  let site_id: string | null = ctx.defaultSiteId;
  if (siteRaw !== "") {
    site_id = siteFor(siteRaw, ctx.sites);
    const known = site_id ? null : siteFor(siteRaw, ctx.knownSites ?? []);
    if (known) {
      const site = ctx.knownSites?.find((s) => s.id === known)?.name ?? siteRaw;
      problems.push({ kind: "not_allowed", site });
    } else if (!site_id) problems.push({ kind: "unknown_value", field: "site", value: siteRaw });
  }
  const category = get("category");
  if (category.length > CATEGORY_NAME_MAX) problems.push({ kind: "too_long", field: "category" });
  const parent = get("parent");
  const vendor = get("vendor");
  if (vendor.length > VENDOR_NAME_MAX) problems.push({ kind: "too_long", field: "vendor" });
  const warrantyRaw = get("warranty_until");
  // A date as the export writes it (`YYYY-MM-DD`); anything else is a problem, never a guess.
  const warranty_until =
    warrantyRaw === "" ? null : endOfDayMs(warrantyRaw, "UTC") === null ? null : warrantyRaw;
  if (warrantyRaw !== "" && warranty_until === null) {
    problems.push({ kind: "unknown_value", field: "warranty_until", value: warrantyRaw });
  }
  // Contracts §102.5: a real day, an amount of two decimals at most, whole months 1–1200.
  const purchaseDateRaw = get("purchase_date");
  const purchase_date =
    purchaseDateRaw === "" || !isCalendarDate(purchaseDateRaw) ? null : purchaseDateRaw;
  if (purchaseDateRaw !== "" && purchase_date === null) {
    problems.push({ kind: "unknown_value", field: "purchase_date", value: purchaseDateRaw });
  }
  const costRaw = get("purchase_cost");
  const cost = parsePurchaseCost(costRaw);
  if ("problem" in cost) {
    problems.push({ kind: "unknown_value", field: "purchase_cost", value: costRaw });
  }
  const lifeRaw = get("expected_life_months");
  const life = parseLifeMonths(lifeRaw);
  if ("problem" in life) {
    problems.push({ kind: "unknown_value", field: "expected_life_months", value: lifeRaw });
  }
  const custom: CustomCell[] = [];
  mapping.forEach((entry, index) => {
    if (!isCustomColumn(entry)) return;
    const def = ctx.customFields?.find((d) => d.id === defIdOf(entry));
    if (!def) return;
    const textCell = cell(raw, index);
    const read = readCustomCell(def, textCell);
    if (!read.ok) {
      problems.push({
        kind: "custom_value",
        label: def.label,
        value: textCell,
        problem: read.problem,
      });
      return;
    }
    if (read.value !== null) custom.push({ def, text: textCell, value: read.value });
  });
  return {
    values: {
      name,
      code: code === "" ? null : code,
      location,
      parent: parent === "" ? null : parent,
      kind,
      status,
      criticality,
      manufacturer: text("manufacturer"),
      model: text("model"),
      serial: text("serial"),
      category: category === "" ? null : category,
      site_id,
      vendor: vendor === "" ? null : vendor,
      warranty_until,
      purchase_date,
      purchase_cost: "value" in cost ? cost.value : null,
      expected_life_months: "value" in life ? life.value : null,
    },
    problems,
    filled,
    custom,
  };
}

function siteCodeKey(siteId: string, code: string): string {
  return `${siteId}\u0000${codeKey(code)}`;
}

/** The plain fields the file gives for an update: the filled columns, as values. */
function givenFields(
  values: AssetRowValues,
  filled: ReadonlySet<AssetImportField>,
): Partial<Omit<NewAsset["payload"], "code">> {
  const out: Partial<Omit<NewAsset["payload"], "code">> = {};
  if (filled.has("name")) out.name = values.name;
  if (filled.has("kind")) out.kind = values.kind;
  if (filled.has("status")) out.status = values.status;
  if (filled.has("criticality") && values.criticality) out.criticality = values.criticality;
  if (values.manufacturer) out.manufacturer = values.manufacturer;
  if (values.model) out.model = values.model;
  if (values.serial) out.serial = values.serial;
  return out;
}

/** The stored row the matrix and the comparison read. */
function storedRow(a: ExistingAsset): Record<string, unknown> {
  return {
    site_id: a.site_id,
    code: a.code,
    name: a.name ?? "",
    kind: a.kind ?? "machine",
    status: a.status ?? "operational",
    criticality: a.criticality ?? null,
    manufacturer: a.manufacturer ?? null,
    model: a.model ?? null,
    serial: a.serial ?? null,
    category_id: a.category_id ?? null,
    location_id: a.location_id ?? null,
    parent_id: a.parent_id ?? null,
    vendor_id: a.vendor_id ?? null,
    warranty_until: a.warranty_until ?? null,
    purchase_date: a.purchase_date ?? null,
    purchase_cost: a.purchase_cost ?? null,
    expected_life_months: a.expected_life_months ?? null,
  };
}

/**
 * Plans an import: `rows` are the parsed CSV records with the header first, `mapping` says which
 * column fills which field. Blank rows are skipped. The plan lists every data row with its
 * problems and action, the locations and categories to create, the clean new rows to write and,
 * in the update mode (contracts §71), the existing assets the file changes.
 */
export function planAssetImport(
  rows: readonly (readonly string[])[],
  mapping: ColumnMapping,
  ctx: AssetImportContext,
): AssetImportPlan {
  const update = ctx.mode === "update";
  const planned: PlannedAssetRow[] = [];
  const filledOf = new Map<PlannedAssetRow, Set<AssetImportField>>();
  const customOf = new Map<PlannedAssetRow, CustomCell[]>();
  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const { values, problems, filled, custom } = readRow(raw, mapping, ctx);
    const p: PlannedAssetRow = { row: index + 1, values, problems, action: "new", changes: [] };
    planned.push(p);
    filledOf.set(p, filled);
    customOf.set(p, custom);
  });

  // Codes: unique in the file per site, and not taken on the site (deleted assets included).
  // A live asset wins over a deleted one with the same code.
  const existingByCode = new Map<string, ExistingAsset>();
  for (const a of ctx.assets) {
    if (!a.code) continue;
    const key = siteCodeKey(a.site_id, a.code);
    const before = existingByCode.get(key);
    if (!before || before.deleted || !update) existingByCode.set(key, a);
  }
  const fileByCode = new Map<string, PlannedAssetRow[]>();
  for (const p of planned) {
    if (!p.values.code || !p.values.site_id) continue;
    const key = siteCodeKey(p.values.site_id, p.values.code);
    const list = fileByCode.get(key) ?? [];
    list.push(p);
    fileByCode.set(key, list);
  }
  // Contracts §71.1: in the update mode a row whose code is on its site is that asset.
  const matched = new Map<PlannedAssetRow, ExistingAsset>();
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

  // Parents: another row of the file (by code, same site) or a live asset of the site.
  const fileParent = new Map<PlannedAssetRow, PlannedAssetRow>();
  const existingParent = new Map<PlannedAssetRow, string>();
  for (const p of planned) {
    const parent = p.values.parent;
    const site = p.values.site_id;
    if (!parent || !site) continue;
    if (p.values.code && codeKey(p.values.code) === codeKey(parent)) {
      p.problems.push({ kind: "parent_cycle" });
      continue;
    }
    // An asset already on the site wins over a row of the file with the same code: that row is
    // refused as `code_exists` (a file imported a second time) or updates it, its children link.
    const existing = existingByCode.get(siteCodeKey(site, parent));
    if (existing && !existing.deleted) {
      existingParent.set(p, existing.id);
      continue;
    }
    const inFile = fileByCode.get(siteCodeKey(site, parent));
    if (inFile?.[0]) {
      fileParent.set(p, inFile[0]);
      continue;
    }
    const sameCode = (code: string | null) => code !== null && codeKey(code) === codeKey(parent);
    const elsewhere =
      planned.some((o) => o.values.site_id !== site && sameCode(o.values.code)) ||
      ctx.assets.some((a) => !a.deleted && a.site_id !== site && sameCode(a.code));
    p.problems.push(
      elsewhere ? { kind: "parent_other_site", parent } : { kind: "parent_not_found", parent },
    );
  }
  if (!update) {
    // Loops among the file's rows (A's parent is B, B's parent is A).
    for (const p of planned) {
      const seen = new Set<PlannedAssetRow>();
      let cursor = fileParent.get(p);
      while (cursor && !seen.has(cursor)) {
        if (cursor === p) {
          p.problems.push({ kind: "parent_cycle" });
          break;
        }
        seen.add(cursor);
        cursor = fileParent.get(cursor);
      }
    }
  } else {
    // Loops through the stored tree too: an updated asset's new parent may sit under it.
    const storedParent = new Map<string, string | null>();
    for (const a of ctx.assets) if (!a.deleted) storedParent.set(a.id, a.parent_id ?? null);
    const nodeOf = (p: PlannedAssetRow) => {
      const m = matched.get(p);
      return m ? `a:${m.id}` : `r:${p.row}`;
    };
    const plannedParent = new Map<string, string>();
    for (const p of planned) {
      const inFile = fileParent.get(p);
      const stored = existingParent.get(p);
      if (inFile) plannedParent.set(nodeOf(p), nodeOf(inFile));
      else if (stored) plannedParent.set(nodeOf(p), `a:${stored}`);
    }
    const parentOf = (node: string): string | null => {
      const next = plannedParent.get(node);
      if (next !== undefined) return next;
      if (!node.startsWith("a:")) return null;
      const stored = storedParent.get(node.slice(2));
      return stored ? `a:${stored}` : null;
    };
    for (const p of planned) {
      const self = nodeOf(p);
      if (!plannedParent.has(self)) continue;
      const seen = new Set<string>();
      let cursor = parentOf(self);
      while (cursor && !seen.has(cursor)) {
        if (cursor === self) {
          p.problems.push({ kind: "parent_cycle" });
          break;
        }
        seen.add(cursor);
        cursor = parentOf(cursor);
      }
    }
  }
  // Contracts §84.2: the vendor by name among the live vendors of the row's scope (its site's,
  // then the whole organization's), any case.
  const vendorKey = (name: string) => fold(name.trim().replace(/\s+/g, " "));
  const vendorOf = (name: string | null, site: string | null): string | null => {
    if (name === null || site === null) return null;
    const key = vendorKey(name);
    const live = (ctx.vendors ?? []).filter((v) => !v.deleted && vendorKey(v.name) === key);
    return (
      (live.find((v) => v.site_id === site) ?? live.find((v) => v.site_id === null))?.id ?? null
    );
  };
  const vendorIdOf = new Map<PlannedAssetRow, string>();
  const warrantyOf = new Map<PlannedAssetRow, number>();
  const zoneFor = (site: string) => ctx.zoneOf?.(site) ?? deviceZone();
  for (const p of planned) {
    const site = p.values.site_id;
    if (!site) continue;
    if (p.values.vendor !== null) {
      const id = vendorOf(p.values.vendor, site);
      if (id) vendorIdOf.set(p, id);
      else p.problems.push({ kind: "vendor_not_found", vendor: p.values.vendor });
    }
    if (p.values.warranty_until !== null) {
      const ms = endOfDayMs(p.values.warranty_until, zoneFor(site));
      if (ms !== null) warrantyOf.set(p, ms);
    }
  }

  // A row whose parent row is not imported is not imported either (until nothing changes).
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of planned) {
      const parent = fileParent.get(p);
      if (parent && p.problems.length === 0 && parent.problems.length > 0) {
        p.problems.push({ kind: "parent_not_imported", row: parent.row });
        changed = true;
      }
    }
  }

  // The payload must pass the schema the server checks (a last guard; normally silent); an
  // update must pass the matrix as a hand edit would (contracts §71.2).
  for (const p of planned) {
    if (p.problems.length > 0 || !p.values.site_id) continue;
    const m = matched.get(p);
    if (m) {
      const given = givenFields(p.values, filledOf.get(p) ?? new Set());
      if (ctx.mayUpdate && !ctx.mayUpdate(storedRow(m), { ...given, updated_at: 0 })) {
        const site = [...ctx.sites, ...(ctx.knownSites ?? [])].find((s) => s.id === m.site_id);
        p.problems.push({ kind: "not_allowed", site: site?.name ?? "" });
        continue;
      }
      const check = parsePayload("asset", "update", { ...given, updated_at: 0 });
      if (!check.ok) p.problems.push({ kind: "invalid", reason: check.reason });
      continue;
    }
    const check = parsePayload("asset", "create", {
      id: "00000000000000000000000000",
      created_at: 0,
      updated_at: 0,
      ...payloadOf(p.values, vendorIdOf.get(p), warrantyOf.get(p)),
      site_id: p.values.site_id,
    });
    if (!check.ok) p.problems.push({ kind: "invalid", reason: check.reason });
  }

  // Locations for the clean rows: walk each path from the site's root, reuse what exists.
  const liveChildren = new Map<string, LocationRow>();
  const locByCode = new Map<string, LocationRow>();
  for (const l of [...ctx.locations].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const k = `${l.site_id}\u0000${l.parent_id ?? ""}\u0000${fold(l.name.trim())}`;
    if (!liveChildren.has(k)) liveChildren.set(k, l);
    if (l.code) {
      const ck = siteCodeKey(l.site_id, l.code);
      if (!locByCode.has(ck)) locByCode.set(ck, l);
    }
  }
  const locations = new Map<string, NewLocation>();
  const locationOf = (site: string, path: readonly string[]): LocationRef | null => {
    if (path.length === 0) return null;
    if (path.length === 1) {
      const byCode = locByCode.get(siteCodeKey(site, path[0] as string));
      if (byCode) return { id: byCode.id };
    }
    let ref: LocationRef | null = null;
    let key = site;
    const spelled: string[] = [];
    for (const segment of path) {
      key += `\u0000${fold(segment)}`;
      spelled.push(segment);
      if (ref === null || "id" in ref) {
        const parentId: string = ref === null ? "" : ref.id;
        const found = liveChildren.get(`${site}\u0000${parentId}\u0000${fold(segment)}`);
        if (found) {
          ref = { id: found.id };
          continue;
        }
      }
      if (!locations.has(key)) {
        locations.set(key, {
          key,
          site_id: site,
          name: segment,
          parent: ref,
          path: spelled.join(" / "),
        });
      }
      ref = { key };
    }
    return ref;
  };

  // Categories for the clean rows: an existing asset category by name, else one to create.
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

  const assets: NewAsset[] = [];
  const updates: AssetUpdate[] = [];
  for (const p of planned) {
    const site = p.values.site_id;
    if (p.problems.length > 0 || !site) {
      p.action = "problem";
      continue;
    }
    const m = matched.get(p);
    if (m) {
      const u = diffAsset(p, m, filledOf.get(p) ?? new Set(), customOf.get(p) ?? [], {
        ctx,
        locationOf,
        categoryOf,
        parent: fileParent.get(p),
        parentId: existingParent.get(p),
        vendorId: vendorIdOf.get(p),
        warranty: warrantyOf.get(p),
      });
      if (u) {
        p.action = "update";
        updates.push(u);
      } else p.action = "unchanged";
      continue;
    }
    p.action = "new";
    const parentRow = fileParent.get(p);
    const parentId = existingParent.get(p);
    assets.push({
      row: p.row,
      site_id: site,
      location: locationOf(site, p.values.location),
      category: categoryOf(p.values.category),
      parent: parentRow ? { row: parentRow.row } : parentId ? { id: parentId } : null,
      payload: payloadOf(p.values, vendorIdOf.get(p), warrantyOf.get(p)),
      custom: (customOf.get(p) ?? [])
        .filter((c) => customChanges(c.def, undefined, c.value as CustomValue, ""))
        .map((c) => ({ def_id: c.def.id, value: c.value as CustomValue })),
    });
  }
  return {
    rows: planned,
    locations: [...locations.values()],
    categories: [...categories.values()],
    assets,
    updates,
  };
}

/** Builds the update of a matched row: the differing fields only; null when nothing differs. */
function diffAsset(
  p: PlannedAssetRow,
  m: ExistingAsset,
  filled: ReadonlySet<AssetImportField>,
  custom: readonly CustomCell[],
  with_: {
    ctx: AssetImportContext;
    locationOf: (site: string, path: readonly string[]) => LocationRef | null;
    categoryOf: (name: string | null) => CategoryRef | null;
    parent: PlannedAssetRow | undefined;
    parentId: string | undefined;
    vendorId: string | undefined;
    warranty: number | undefined;
  },
): AssetUpdate | null {
  const { ctx } = with_;
  const v = p.values;
  const stored = storedRow(m);
  const changes: FieldChange<AssetChangeField>[] = [];
  const patch: AssetUpdate["patch"] = {};
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  for (const [field, value] of Object.entries(givenFields(v, filled)) as [
    keyof AssetUpdate["patch"],
    string,
  ][]) {
    if (value === stored[field]) continue;
    (patch as Record<string, unknown>)[field] = value;
    changes.push({ field: field as AssetChangeField, from: text(stored[field]), to: value });
  }
  const out: AssetUpdate = { row: p.row, id: m.id, site_id: m.site_id, patch, custom: [] };
  if (filled.has("category") && v.category !== null) {
    const ref = with_.categoryOf(v.category);
    if (ref && !("id" in ref && ref.id === m.category_id)) {
      out.category = ref;
      const from = ctx.categories?.find((c) => c.id === m.category_id)?.name ?? "";
      changes.push({ field: "category", from, to: v.category });
    }
  }
  if (filled.has("location") && v.location.length > 0) {
    const ref = with_.locationOf(m.site_id, v.location);
    if (ref && !("id" in ref && ref.id === m.location_id)) {
      out.location = ref;
      changes.push({
        field: "location",
        from: locationPath(ctx.locations, m.location_id ?? null),
        to: v.location.join(" / "),
      });
    }
  }
  if (filled.has("parent") && v.parent !== null) {
    const ref: ParentRef | null = with_.parent
      ? { row: with_.parent.row }
      : with_.parentId
        ? { id: with_.parentId }
        : null;
    if (ref && !("id" in ref && ref.id === m.parent_id)) {
      out.parent = ref;
      const from = ctx.assets.find((a) => a.id === m.parent_id)?.code ?? "";
      changes.push({ field: "parent", from, to: v.parent });
    }
  }
  const zone = ctx.zoneOf?.(m.site_id) ?? deviceZone();
  // Contracts §84.2: the vendor and the warranty's day, when the file gives them and they differ.
  if (with_.vendorId !== undefined && with_.vendorId !== (m.vendor_id ?? null)) {
    patch.vendor_id = with_.vendorId;
    const from = ctx.vendors?.find((x) => x.id === m.vendor_id)?.name ?? "";
    changes.push({ field: "vendor", from, to: v.vendor ?? "" });
  }
  if (with_.warranty !== undefined) {
    const before = typeof m.warranty_until === "number" ? dateInZone(m.warranty_until, zone) : "";
    if (before !== v.warranty_until) {
      patch.warranty_until = with_.warranty;
      changes.push({ field: "warranty_until", from: before, to: v.warranty_until ?? "" });
    }
  }
  // Contracts §102.5: the purchase day, cost and life, when the file gives them and they differ.
  if (v.purchase_date !== null && v.purchase_date !== (m.purchase_date ?? null)) {
    patch.purchase_date = v.purchase_date;
    changes.push({ field: "purchase_date", from: m.purchase_date ?? "", to: v.purchase_date });
  }
  if (v.purchase_cost !== null && v.purchase_cost !== (m.purchase_cost ?? null)) {
    patch.purchase_cost = v.purchase_cost;
    const from = typeof m.purchase_cost === "number" ? moneyText(m.purchase_cost) : "";
    changes.push({ field: "purchase_cost", from, to: moneyText(v.purchase_cost) });
  }
  if (
    v.expected_life_months !== null &&
    v.expected_life_months !== (m.expected_life_months ?? null)
  ) {
    patch.expected_life_months = v.expected_life_months;
    const from = typeof m.expected_life_months === "number" ? String(m.expected_life_months) : "";
    changes.push({ field: "expected_life_months", from, to: String(v.expected_life_months) });
  }
  const values = ctx.customValues?.get(m.id);
  for (const c of custom) {
    const value = c.value as CustomValue;
    const current = values?.get(c.def.id);
    if (!customChanges(c.def, current, value, zone, c.text)) continue;
    out.custom.push(current ? { def_id: c.def.id, value, current } : { def_id: c.def.id, value });
    changes.push({
      field: customColumn(c.def.id),
      from: customText(c.def.kind, current?.value, zone),
      to: c.def.kind === "date" ? c.text : customText(c.def.kind, value, zone),
    });
  }
  p.changes = changes;
  return changes.length === 0 ? null : out;
}

/** "Hall 1 / Line 2" of a stored location (the export's spelling). */
function locationPath(locations: readonly LocationRow[], id: string | null): string {
  const names: string[] = [];
  const seen = new Set<string>();
  let cursor = id;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const loc = locations.find((l) => l.id === cursor);
    if (!loc) break;
    names.unshift(loc.name);
    cursor = loc.parent_id;
  }
  return names.join(" / ");
}

function payloadOf(v: AssetRowValues, vendorId?: string, warranty?: number): NewAsset["payload"] {
  const payload: NewAsset["payload"] = { name: v.name, kind: v.kind, status: v.status };
  if (vendorId) payload.vendor_id = vendorId;
  if (warranty !== undefined) payload.warranty_until = warranty;
  if (v.code) payload.code = v.code;
  if (v.criticality) payload.criticality = v.criticality;
  if (v.manufacturer) payload.manufacturer = v.manufacturer;
  if (v.model) payload.model = v.model;
  if (v.serial) payload.serial = v.serial;
  if (v.purchase_date) payload.purchase_date = v.purchase_date;
  if (v.purchase_cost !== null) payload.purchase_cost = v.purchase_cost;
  if (v.expected_life_months !== null) payload.expected_life_months = v.expected_life_months;
  return payload;
}

/** One write of an import, in the shape `useSync().write` takes. */
export interface ImportWrite {
  entity: "category" | "location" | "asset" | "custom_field_value";
  entity_id: string;
  kind: "create" | "update";
  payload: Record<string, unknown>;
  /** What the summary counts it as. */
  step: "category" | "location" | "asset" | "update" | "parent" | "custom";
}

/**
 * The writes of a plan in order: every new asset category, every new location (parents first),
 * every asset create (without its parent), every update of an existing asset (one op each, only
 * the changed fields — contracts §71.2), then one `parent_id` update per new asset that has a
 * parent, then the custom values. Ids are minted with `newId` so later writes can name earlier
 * ones.
 */
export function importWrites(plan: AssetImportPlan, newId: () => string): ImportWrite[] {
  const writes: ImportWrite[] = [];
  const categoryIds = new Map<string, string>();
  for (const c of plan.categories) {
    const id = newId();
    categoryIds.set(c.key, id);
    writes.push({
      entity: "category",
      entity_id: id,
      kind: "create",
      payload: { name: c.name, applies_to: "asset" },
      step: "category",
    });
  }
  const locationIds = new Map<string, string>();
  const refId = (ref: LocationRef | null): string | null =>
    ref === null ? null : "id" in ref ? ref.id : (locationIds.get(ref.key) ?? null);
  const categoryId = (ref: CategoryRef | null): string | null =>
    ref === null ? null : "id" in ref ? ref.id : (categoryIds.get(ref.key) ?? null);
  for (const loc of plan.locations) {
    const id = newId();
    locationIds.set(loc.key, id);
    const payload: Record<string, unknown> = { site_id: loc.site_id, name: loc.name };
    const parent = refId(loc.parent);
    if (parent) payload.parent_id = parent;
    writes.push({ entity: "location", entity_id: id, kind: "create", payload, step: "location" });
  }
  const assetIds = new Map<number, string>();
  for (const a of plan.assets) {
    const id = newId();
    assetIds.set(a.row, id);
    const payload: Record<string, unknown> = { site_id: a.site_id, ...a.payload };
    const location = refId(a.location);
    if (location) payload.location_id = location;
    const category = categoryId(a.category);
    if (category) payload.category_id = category;
    writes.push({ entity: "asset", entity_id: id, kind: "create", payload, step: "asset" });
  }
  for (const u of plan.updates ?? []) {
    const payload: Record<string, unknown> = { ...u.patch };
    if (u.location) {
      const location = refId(u.location);
      if (location) payload.location_id = location;
    }
    if (u.category) {
      const category = categoryId(u.category);
      if (category) payload.category_id = category;
    }
    if (u.parent) {
      const parent = "id" in u.parent ? u.parent.id : assetIds.get(u.parent.row);
      if (parent) payload.parent_id = parent;
    }
    if (Object.keys(payload).length === 0) continue;
    writes.push({ entity: "asset", entity_id: u.id, kind: "update", payload, step: "update" });
  }
  for (const a of plan.assets) {
    if (!a.parent) continue;
    const parent = "id" in a.parent ? a.parent.id : assetIds.get(a.parent.row);
    const id = assetIds.get(a.row);
    if (!parent || !id) continue;
    writes.push({
      entity: "asset",
      entity_id: id,
      kind: "update",
      payload: { parent_id: parent },
      step: "parent",
    });
  }
  const records: Array<{ id: string | undefined; site_id: string; custom: PlannedCustomValue[] }> =
    [
      ...plan.assets.map((a) => ({
        id: assetIds.get(a.row),
        site_id: a.site_id,
        custom: a.custom,
      })),
      ...(plan.updates ?? []).map((u) => ({ id: u.id, site_id: u.site_id, custom: u.custom })),
    ];
  for (const r of records) {
    if (!r.id) continue;
    for (const c of r.custom ?? []) {
      const w = customValueWrite({ id: r.id, site_id: r.site_id }, c, newId);
      if (!w) continue;
      writes.push({
        entity: "custom_field_value",
        entity_id: w.entity_id,
        kind: w.kind,
        payload: w.payload as Record<string, unknown>,
        step: "custom",
      });
    }
  }
  return writes;
}
