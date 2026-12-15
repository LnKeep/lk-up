// CSV import of vendors (plan 6.1 П2; contracts §84.1: "import/export as the other reference
// data"), the pure part: English and Spanish headers matched to fields, the scope from the `site`
// column (a site's name or code, «All sites» / empty = the person's default scope), and the upsert
// of §71: a row whose name matches a live vendor of the same scope (any case) updates it — only
// the non-empty cells that differ —, any other row creates one. `vendors.csv` of Settings → Export
// imports back without a change.

import { parsePayload } from "@lkup/schema";
import { autoMap, normalizeWord } from "./asset-import.ts";
import { fold, type SiteRow } from "./asset-tree.ts";
import { isBlankRow } from "./csv.ts";
import type { RowAction } from "./import-upsert.ts";
import { checkVendorForm, type VendorForm, type VendorRow, vendorNameKey } from "./vendors.ts";

export const VENDOR_IMPORT_FIELDS = [
  "name",
  "site",
  "contact",
  "phone",
  "email",
  "website",
  "note",
] as const;
export type VendorImportField = (typeof VENDOR_IMPORT_FIELDS)[number];

const HEADERS: Record<VendorImportField, readonly string[]> = {
  name: ["name", "nombre", "vendor", "proveedor", "supplier", "vendor name"],
  site: ["site", "sitio", "planta", "plant", "scope", "alcance"],
  contact: ["contact", "contacto", "contact person", "persona de contacto"],
  phone: ["phone", "telefono", "tel", "phone number"],
  email: ["email", "e mail", "correo", "correo electronico"],
  website: ["website", "web", "sitio web", "url"],
  note: ["note", "nota", "notes", "notas"],
};

/** Words that mean «the whole organization» in the `site` column (the export writes the first). */
const ORG_WORDS = ["all sites", "todos los sitios", "whole organization", "toda la organizacion"];

export function autoMapVendorColumns(header: readonly string[]): Array<VendorImportField | null> {
  return autoMap(header, HEADERS);
}

export type VendorRowProblem =
  | { kind: "name_missing" }
  | { kind: "unknown_site"; value: string }
  | { kind: "not_allowed"; scope: string }
  | { kind: "invalid"; field: keyof VendorForm }
  | { kind: "duplicate_name"; rows: number[] };

export interface PlannedVendorRow {
  /** The row number a spreadsheet shows: the header is row 1. */
  row: number;
  name: string;
  /** Null = the whole organization. */
  site_id: string | null;
  action: RowAction;
  problems: VendorRowProblem[];
  /** The changed fields of an update. */
  changes: Array<keyof VendorForm>;
  /** The write: a create's payload or an update's patch (null for unchanged and problem rows). */
  write: {
    kind: "create" | "update";
    entity_id: string | null;
    payload: Record<string, unknown>;
  } | null;
}

export interface VendorImportContext {
  /** Every vendor of the replica, deleted ones included. */
  vendors: readonly VendorRow[];
  /** The sites the person sees (names and codes for the `site` column). */
  sites: readonly SiteRow[];
  /** Where a row without a site goes: null (org-wide) or a site id. */
  defaultScope: string | null;
  /** The scopes where the person may write vendors (null = org-wide). */
  scopes: ReadonlyArray<string | null>;
}

/**
 * A cell as the person meant it: trimmed, and without the `'` the export puts before a leading
 * `=`, `+`, `-` or `@` (its formula guard, contracts §30) — a phone `+1 555 0100` round-trips.
 */
function cell(row: readonly string[], index: number): string {
  const v = index < 0 ? "" : (row[index] ?? "").trim();
  return /^'[=+\-@]/.test(v) ? v.slice(1) : v;
}

function scopeFor(
  value: string,
  ctx: VendorImportContext,
): { ok: true; scope: string | null } | { ok: false } {
  if (value === "") return { ok: true, scope: ctx.defaultScope };
  const w = normalizeWord(value);
  if (ORG_WORDS.includes(w)) return { ok: true, scope: null };
  const site = ctx.sites.find(
    (s) => fold(s.name.trim()) === fold(value) || (s.code && fold(s.code) === fold(value)),
  );
  return site ? { ok: true, scope: site.id } : { ok: false };
}

const TEXT_FIELDS = ["contact", "phone", "email", "website", "note"] as const;

/** Plans an import: `rows` are the parsed CSV records with the header first. */
export function planVendorImport(
  rows: readonly (readonly string[])[],
  mapping: ReadonlyArray<VendorImportField | null>,
  ctx: VendorImportContext,
): PlannedVendorRow[] {
  const at = (field: VendorImportField) => mapping.indexOf(field);
  const planned: PlannedVendorRow[] = [];
  const firstRow = new Map<string, PlannedVendorRow[]>();
  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const name = cell(raw, at("name"));
    const p: PlannedVendorRow = {
      row: index + 1,
      name,
      site_id: ctx.defaultScope,
      action: "problem",
      problems: [],
      changes: [],
      write: null,
    };
    planned.push(p);
    if (name === "") p.problems.push({ kind: "name_missing" });
    const siteText = cell(raw, at("site"));
    const scope = scopeFor(siteText, ctx);
    if (!scope.ok) {
      p.problems.push({ kind: "unknown_site", value: siteText });
      return;
    }
    p.site_id = scope.scope;
    if (!ctx.scopes.includes(scope.scope)) {
      p.problems.push({ kind: "not_allowed", scope: siteText });
      return;
    }
    if (name === "") return;
    const key = `${scope.scope ?? ""}\u0000${vendorNameKey(name)}`;
    firstRow.set(key, [...(firstRow.get(key) ?? []), p]);
    const existing = ctx.vendors.find(
      (v) =>
        !v.deleted && v.site_id === scope.scope && vendorNameKey(v.name) === vendorNameKey(name),
    );
    const given: Partial<Record<(typeof TEXT_FIELDS)[number], string>> = {};
    for (const f of TEXT_FIELDS) {
      const v = cell(raw, at(f));
      if (v !== "") given[f] = v;
    }
    const form: VendorForm = {
      name: existing?.name ?? name,
      site_id: scope.scope,
      contact: given.contact ?? existing?.contact ?? "",
      phone: given.phone ?? existing?.phone ?? "",
      email: given.email ?? existing?.email ?? "",
      website: given.website ?? existing?.website ?? "",
      note: given.note ?? existing?.note ?? "",
    };
    const check = checkVendorForm(form, ctx.vendors, existing?.id ?? null);
    if (check) {
      p.problems.push({ kind: "invalid", field: check.field });
      return;
    }
    if (existing) {
      const patch: Record<string, unknown> = {};
      for (const f of TEXT_FIELDS) {
        const v = given[f];
        if (v !== undefined && v !== (existing[f] ?? "")) {
          patch[f] = v;
          p.changes.push(f);
        }
      }
      if (p.changes.length === 0) {
        p.action = "unchanged";
        return;
      }
      p.action = "update";
      p.write = { kind: "update", entity_id: existing.id, payload: patch };
      return;
    }
    const payload: Record<string, unknown> = { name, site_id: scope.scope, ...given };
    const check2 = parsePayload("vendor", "create", {
      id: "00000000000000000000000000",
      created_at: 0,
      updated_at: 0,
      ...payload,
    });
    if (!check2.ok) {
      p.problems.push({ kind: "invalid", field: "name" });
      return;
    }
    p.action = "new";
    p.write = { kind: "create", entity_id: null, payload };
  });
  // A name twice in the file for one scope: neither row is imported (which one would win?).
  for (const list of firstRow.values()) {
    if (list.length < 2) continue;
    const numbers = list.map((p) => p.row);
    for (const p of list) {
      p.problems.push({ kind: "duplicate_name", rows: numbers });
      p.action = "problem";
      p.write = null;
      p.changes = [];
    }
  }
  return planned;
}
