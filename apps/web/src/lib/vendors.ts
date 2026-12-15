// Vendors and warranties in the app (plan 6.1 П2; contracts §84): the `vendor` rows of the replica
// (a deleted vendor stays, so old assets and parts keep its name), the vendors an asset or a part
// of a site may name (live, of the whole organization or of that site — the authority's
// `vendor_out_of_scope`; an org-wide part only org-wide ones), who may write them, the name check
// the authority repeats (`vendor_name_taken`), the one-tap contact links, and the warranty's state
// for the badge and the asset list's filter.

import {
  type Actor,
  canWrite,
  VENDOR_CONTACT_MAX,
  VENDOR_EMAIL_MAX,
  VENDOR_NAME_MAX,
  VENDOR_NOTE_MAX,
  VENDOR_PHONE_MAX,
  VENDOR_WEBSITE_MAX,
} from "@lkup/schema";
import {
  WARRANTY_FILTERS,
  WARRANTY_REMIND_DAYS,
  type WarrantyFilter,
  warrantyMatches,
} from "@lkup/schema/report-data";
import type { EditableState } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";

export interface VendorRow {
  id: string;
  /** Null = the whole organization (contracts §68.3). */
  site_id: string | null;
  name: string;
  contact: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  note: string | null;
  deleted: boolean;
}

export function toVendorRow(s: EditableState): VendorRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    name: fieldString(s, "name") ?? "",
    contact: fieldString(s, "contact"),
    phone: fieldString(s, "phone"),
    email: fieldString(s, "email"),
    website: fieldString(s, "website"),
    note: fieldString(s, "note"),
    deleted: s.fields.deleted_at != null,
  };
}

export interface VendorData {
  /** Every vendor the replica holds, deleted ones included, by name. */
  all: VendorRow[];
  /** Live vendors, by name. */
  live: VendorRow[];
  byId: ReadonlyMap<string, VendorRow>;
}

function byName(a: VendorRow, b: VendorRow): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export function vendorData(states: readonly EditableState[]): VendorData {
  const all = states.map(toVendorRow).sort(byName);
  return {
    all,
    live: all.filter((v) => !v.deleted),
    byId: new Map(all.map((v) => [v.id, v])),
  };
}

/** The vendors of the replica (the read matrix decides which: §84.1). */
export function useVendors(): VendorData {
  const states = useReplica("vendor");
  return useMemo(
    () => vendorData(states.filter((s): s is EditableState => s.cls === "editable")),
    [states],
  );
}

/**
 * Live vendors a record of `siteId` may name: org-wide ones and that site's (contracts §84.2); for
 * an org-wide part (`siteId` null) only the org-wide ones.
 */
export function vendorsInScope(vendors: readonly VendorRow[], siteId: string | null): VendorRow[] {
  return vendors.filter((v) => !v.deleted && (v.site_id === null || v.site_id === siteId));
}

/** Whether `vendorId` is a live vendor in scope of `siteId`; true for no vendor. */
export function vendorFits(
  data: VendorData,
  vendorId: string | null,
  siteId: string | null,
): boolean {
  if (!vendorId) return true;
  const v = data.byId.get(vendorId);
  return v !== undefined && !v.deleted && (v.site_id === null || v.site_id === siteId);
}

/** How a name compares (the authority's `vendorNameKey`): trimmed, any case. */
export function vendorNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export type VendorNameProblem = "empty" | "too_long" | "taken";

/** The name check before the authority's `vendor_name_taken`; null when the name may be used. */
export function vendorNameProblem(
  name: string,
  vendors: readonly VendorRow[],
  siteId: string | null,
  self: string | null,
): VendorNameProblem | null {
  const trimmed = name.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > VENDOR_NAME_MAX) return "too_long";
  const key = vendorNameKey(trimmed);
  const clash = vendors.some(
    (v) => !v.deleted && v.id !== self && v.site_id === siteId && vendorNameKey(v.name) === key,
  );
  return clash ? "taken" : null;
}

/** The scopes where this person may create a vendor: null (org-wide) and site ids. */
export function vendorScopes(actor: Actor | null): Array<string | null> {
  if (!actor) return [];
  const scopes: Array<string | null> = [];
  if (canWrite(actor, "vendor", "create", { site_id: null }).ok) scopes.push(null);
  for (const site of actor.site_ids) {
    if (canWrite(actor, "vendor", "create", { site_id: site }).ok) scopes.push(site);
  }
  return scopes;
}

/** May this person change (or delete) that vendor? */
export function mayEditVendor(
  actor: Actor | null,
  vendor: Pick<VendorRow, "id" | "site_id">,
): boolean {
  return (
    actor !== null &&
    canWrite(actor, "vendor", "update", { id: vendor.id, site_id: vendor.site_id }, { name: "x" })
      .ok
  );
}

// ----- the form -----

export interface VendorForm {
  name: string;
  /** Null = the whole organization. */
  site_id: string | null;
  contact: string;
  phone: string;
  email: string;
  website: string;
  note: string;
}

export function vendorForm(v: VendorRow | null, site: string | null): VendorForm {
  return {
    name: v?.name ?? "",
    site_id: v ? v.site_id : site,
    contact: v?.contact ?? "",
    phone: v?.phone ?? "",
    email: v?.email ?? "",
    website: v?.website ?? "",
    note: v?.note ?? "",
  };
}

export type VendorFormProblem = VendorNameProblem | "email" | "long";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The form's first problem, or null when it may be saved. */
export function checkVendorForm(
  form: VendorForm,
  vendors: readonly VendorRow[],
  self: string | null,
): { field: keyof VendorForm; problem: VendorFormProblem } | null {
  const name = vendorNameProblem(form.name, vendors, form.site_id, self);
  if (name) return { field: "name", problem: name };
  const email = form.email.trim();
  if (email !== "" && (!EMAIL.test(email) || email.length > VENDOR_EMAIL_MAX)) {
    return { field: "email", problem: "email" };
  }
  const limits: Array<[keyof VendorForm, number]> = [
    ["contact", VENDOR_CONTACT_MAX],
    ["phone", VENDOR_PHONE_MAX],
    ["website", VENDOR_WEBSITE_MAX],
    ["note", VENDOR_NOTE_MAX],
  ];
  for (const [field, max] of limits) {
    if (String(form[field] ?? "").trim().length > max) return { field, problem: "long" };
  }
  return null;
}

/**
 * The payload of the form: a create carries every filled field; an update only what changed
 * (the UI never sends whole forms). Empty text is null.
 */
export function vendorPatch(form: VendorForm, before: VendorRow | null): Record<string, unknown> {
  const clean = (v: string) => {
    const t = v.trim();
    return t === "" ? null : t;
  };
  const next: Record<string, unknown> = {
    name: form.name.trim().replace(/\s+/g, " "),
    site_id: form.site_id,
    contact: clean(form.contact),
    phone: clean(form.phone),
    email: clean(form.email),
    website: clean(form.website),
    note: form.note.trim() === "" ? null : form.note.trim(),
  };
  if (before === null) {
    return Object.fromEntries(
      Object.entries(next).filter(([k, v]) => v !== null || k === "site_id"),
    );
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    if ((before[k as keyof VendorRow] ?? null) !== v) out[k] = v;
  }
  return out;
}

// ----- one tap away -----

/** `tel:` of a phone number as typed: digits and a leading plus only; null when nothing is left. */
export function telHref(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
  return /\d{3,}/.test(digits) ? `tel:${digits}` : null;
}

export function mailHref(email: string | null): string | null {
  return email && EMAIL.test(email.trim()) ? `mailto:${email.trim()}` : null;
}

/** A website as typed (`acme.example`) as a link; only http(s), never another scheme. */
export function websiteHref(website: string | null): string | null {
  if (!website) return null;
  const w = website.trim();
  if (/^https?:\/\//i.test(w)) return w;
  if (/^[a-z][a-z0-9+.-]*:/i.test(w)) return null;
  return /^[^\s/]+\.[^\s]+$/.test(w) ? `https://${w}` : null;
}

// ----- the warranty (contracts §84.2) -----

const DAY = 86_400_000;
/** How long after its end a warranty still shows «Warranty ended …». */
export const WARRANTY_ENDED_SHOWN_DAYS = 90;

export type WarrantyState =
  | { kind: "none" }
  | { kind: "active"; until: number; endingSoon: boolean }
  | { kind: "ended"; until: number };

/**
 * What the badge says at `now`: under warranty until the end of the day (ending soon in the last
 * 30 days), ended for 90 days after it, nothing before a warranty is recorded or once it ended
 * longer ago.
 */
export function warrantyState(until: number | null | undefined, now: number): WarrantyState {
  if (typeof until !== "number" || !Number.isFinite(until)) return { kind: "none" };
  if (until >= now) {
    return { kind: "active", until, endingSoon: until - now <= WARRANTY_REMIND_DAYS * DAY };
  }
  return now - until <= WARRANTY_ENDED_SHOWN_DAYS * DAY
    ? { kind: "ended", until }
    : { kind: "none" };
}

export type { WarrantyFilter };
// The Warranty filter and the reminder's window live in @lkup/schema (contracts §91.3: the server
// runs a scheduled asset report's filter with the same code); kept here by name.
export { VENDOR_NAME_MAX, WARRANTY_FILTERS, WARRANTY_REMIND_DAYS, warrantyMatches };
