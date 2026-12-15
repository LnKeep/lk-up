// Vendor prices in the app (plan 6.1 П3; contracts §101.1–101.4): the `vendor_part` rows of the
// replica, the scopes an offer of a part may take and the vendors it may name (the authority's
// `vendor_part_out_of_scope`), the one-per-vendor and one-preferred checks it repeats
// (`vendor_part_duplicate`, `vendor_part_preferred_taken`), «Make preferred» as one `writeMany`
// (unmark the old one first), and the preferred offer a Reorder line reads for a site: the site's
// own preferred offer first, else the org-wide one; never an offer of a deleted vendor or part.

import {
  type Actor,
  canWrite,
  LEAD_TIME_DAYS_MAX,
  unitPriceFits,
  VENDOR_PART_NO_MAX,
  VENDOR_PART_NOTE_MAX,
} from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";
import type { VendorRow } from "./vendors.ts";

export interface VendorPartRow {
  id: string;
  /** The offer's scope: a site, or null for the whole organization (an org-wide part's). */
  site_id: string | null;
  part_id: string;
  vendor_id: string;
  vendor_part_no: string | null;
  unit_price: number | null;
  lead_time_days: number | null;
  min_order_qty: number | null;
  preferred: boolean;
  note: string | null;
  deleted: boolean;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function toVendorPartRow(s: EditableState): VendorPartRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    part_id: fieldString(s, "part_id") ?? "",
    vendor_id: fieldString(s, "vendor_id") ?? "",
    vendor_part_no: fieldString(s, "vendor_part_no"),
    unit_price: num(s.fields.unit_price),
    lead_time_days: num(s.fields.lead_time_days),
    min_order_qty: num(s.fields.min_order_qty),
    preferred: s.fields.preferred === true,
    note: fieldString(s, "note"),
    deleted: s.fields.deleted_at != null,
  };
}

/** Every offer of the replica (the read matrix decides which: §101.3), deleted ones included. */
export function useVendorParts(): VendorPartRow[] {
  const states = useReplica("vendor_part");
  return useMemo(
    () => states.filter((s): s is EditableState => s.cls === "editable").map(toVendorPartRow),
    [states],
  );
}

/** Whether an offer counts: live, of a live vendor. */
export function offerLive(o: VendorPartRow, vendors: ReadonlyMap<string, VendorRow>): boolean {
  if (o.deleted) return false;
  const v = vendors.get(o.vendor_id);
  return v !== undefined && !v.deleted;
}

/**
 * The preferred offer a Reorder line reads for part `part` at site `siteId` (contracts §101.4):
 * the live preferred offer of that site first, else the org-wide one; for a site's part its own
 * site. Null when none (the line then falls back to the part's vendor, §84.3).
 */
export function preferredOffer(
  offers: readonly VendorPartRow[],
  part: { id: string; site_id: string | null },
  siteId: string | null,
  vendors: ReadonlyMap<string, VendorRow>,
): VendorPartRow | null {
  const at = part.site_id ?? siteId;
  let orgWide: VendorPartRow | null = null;
  for (const o of offers) {
    if (o.part_id !== part.id || !o.preferred || !offerLive(o, vendors)) continue;
    if (at !== null && o.site_id === at) return o;
    if (o.site_id === null) orgWide = o;
  }
  return orgWide;
}

/** The scopes an offer of `part` may take (contracts §101.1): its site, or org-wide and each site. */
export function offerScopes(
  part: { site_id: string | null },
  sites: readonly string[],
): Array<string | null> {
  return part.site_id !== null ? [part.site_id] : [null, ...sites];
}

/** The live vendors an offer of scope `siteId` may name: org-wide ones and that site's. */
export function offerVendors(vendors: readonly VendorRow[], siteId: string | null): VendorRow[] {
  return vendors.filter((v) => !v.deleted && (v.site_id === null || v.site_id === siteId));
}

/** May this person write an offer in scope `siteId` (a manager there; org-wide: any manager)? */
export function mayWriteOffer(actor: Actor | null, siteId: string | null): boolean {
  return actor !== null && canWrite(actor, "vendor_part", "create", { site_id: siteId }).ok;
}

// ----- the form -----

export interface OfferForm {
  vendor_id: string;
  /** Null = the whole organization. */
  site_id: string | null;
  vendor_part_no: string;
  unit_price: string;
  lead_time_days: string;
  min_order_qty: string;
  preferred: boolean;
  note: string;
}

export function offerForm(o: VendorPartRow | null, site: string | null): OfferForm {
  const text = (n: number | null) => (n === null ? "" : String(n));
  return {
    vendor_id: o?.vendor_id ?? "",
    site_id: o ? o.site_id : site,
    vendor_part_no: o?.vendor_part_no ?? "",
    unit_price: text(o?.unit_price ?? null),
    lead_time_days: text(o?.lead_time_days ?? null),
    min_order_qty: text(o?.min_order_qty ?? null),
    preferred: o?.preferred ?? false,
    note: o?.note ?? "",
  };
}

export type OfferProblem =
  | "vendor"
  | "out_of_scope"
  | "duplicate"
  | "price"
  | "price_places"
  | "lead_time"
  | "min_order"
  | "long";

/** A typed number as the person meant it (a comma as the decimal mark too); null for empty. */
export function readAmount(text: string): number | null | "bad" {
  const t = text.trim().replace(/\s/g, "");
  if (t === "") return null;
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) ? n : "bad";
}

/**
 * The form's first problem, or null when it may be saved — the authority's checks repeated:
 * a live vendor in scope, one offer per vendor and scope, the price (≥ 0, four places), the lead
 * time (whole days, ≤ 3650), the minimum order (> 0). A preferred offer of the scope is not a
 * problem: saving unmarks it in the same write (`offerWrites`).
 */
export function checkOfferForm(
  form: OfferForm,
  ctx: {
    part: { id: string; site_id: string | null };
    offers: readonly VendorPartRow[];
    vendors: ReadonlyMap<string, VendorRow>;
    self: string | null;
  },
): { field: keyof OfferForm; problem: OfferProblem } | null {
  const vendor = ctx.vendors.get(form.vendor_id);
  if (!vendor || vendor.deleted) return { field: "vendor_id", problem: "vendor" };
  if (ctx.part.site_id !== null && form.site_id !== ctx.part.site_id)
    return { field: "site_id", problem: "out_of_scope" };
  if (vendor.site_id !== null && vendor.site_id !== form.site_id)
    return { field: "vendor_id", problem: "out_of_scope" };
  const clash = ctx.offers.some(
    (o) =>
      !o.deleted &&
      o.id !== ctx.self &&
      o.part_id === ctx.part.id &&
      o.vendor_id === form.vendor_id &&
      o.site_id === form.site_id,
  );
  if (clash) return { field: "vendor_id", problem: "duplicate" };
  const price = readAmount(form.unit_price);
  if (price === "bad" || (price !== null && price < 0))
    return { field: "unit_price", problem: "price" };
  if (price !== null && !unitPriceFits(price))
    return { field: "unit_price", problem: "price_places" };
  const lead = readAmount(form.lead_time_days);
  if (
    lead === "bad" ||
    (lead !== null && (!Number.isInteger(lead) || lead < 0 || lead > LEAD_TIME_DAYS_MAX))
  )
    return { field: "lead_time_days", problem: "lead_time" };
  const moq = readAmount(form.min_order_qty);
  if (moq === "bad" || (moq !== null && moq <= 0))
    return { field: "min_order_qty", problem: "min_order" };
  if (form.vendor_part_no.trim().length > VENDOR_PART_NO_MAX)
    return { field: "vendor_part_no", problem: "long" };
  if (form.note.trim().length > VENDOR_PART_NOTE_MAX) return { field: "note", problem: "long" };
  return null;
}

/**
 * The writes that save the form (contracts §101.2): a create carries every filled field, an update
 * only what changed; when the offer becomes preferred, the live preferred offer of the same part
 * and scope is unmarked **first**, in the same `writeMany`.
 */
export function offerWrites(
  form: OfferForm,
  ctx: { partId: string; before: VendorPartRow | null; offers: readonly VendorPartRow[] },
): LocalWrite[] {
  const amount = (text: string) => {
    const v = readAmount(text);
    return v === "bad" ? null : v;
  };
  const clean = (text: string) => (text.trim() === "" ? null : text.trim());
  const next: Record<string, unknown> = {
    site_id: form.site_id,
    part_id: ctx.partId,
    vendor_id: form.vendor_id,
    vendor_part_no: clean(form.vendor_part_no),
    unit_price: amount(form.unit_price),
    lead_time_days: amount(form.lead_time_days),
    min_order_qty: amount(form.min_order_qty),
    preferred: form.preferred,
    note: clean(form.note),
  };
  const writes: LocalWrite[] = [];
  const self = ctx.before?.id ?? null;
  if (form.preferred) {
    for (const o of ctx.offers) {
      if (o.deleted || !o.preferred || o.id === self) continue;
      if (o.part_id !== ctx.partId || o.site_id !== form.site_id) continue;
      writes.push({
        entity: "vendor_part",
        entity_id: o.id,
        kind: "update",
        payload: { preferred: false },
      });
    }
  }
  if (ctx.before === null) {
    const payload = Object.fromEntries(
      Object.entries(next).filter(([k, v]) => v !== null || k === "site_id"),
    );
    writes.push({ entity: "vendor_part", kind: "create", payload });
    return writes;
  }
  const before = ctx.before;
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    if (k === "part_id") continue;
    if ((before[k as keyof VendorPartRow] ?? null) !== v) patch[k] = v;
  }
  if (Object.keys(patch).length > 0) {
    writes.push({ entity: "vendor_part", entity_id: before.id, kind: "update", payload: patch });
  }
  return writes;
}

/** «Make preferred» (contracts §101.2): unmark the scope's preferred offer, then mark this one. */
export function makePreferredWrites(
  target: VendorPartRow,
  offers: readonly VendorPartRow[],
): LocalWrite[] {
  const writes: LocalWrite[] = [];
  for (const o of offers) {
    if (o.deleted || !o.preferred || o.id === target.id) continue;
    if (o.part_id !== target.part_id || o.site_id !== target.site_id) continue;
    writes.push({
      entity: "vendor_part",
      entity_id: o.id,
      kind: "update",
      payload: { preferred: false },
    });
  }
  writes.push({
    entity: "vendor_part",
    entity_id: target.id,
    kind: "update",
    payload: { preferred: true },
  });
  return writes;
}
