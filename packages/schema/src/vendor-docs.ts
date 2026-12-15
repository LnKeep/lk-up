// Vendor documents with an expiry (plan 6.1 П3; contracts §101.6–101.8): the state of one document
// on a calendar day, the documents that decide a vendor's kinds (a renewal is a new row: the latest
// live one decides), and the insurance warning the contractor link of §99 shows to the manager who
// makes it — a warning, never a block. Pure: the web, the server's sweep and track SGN call these.

import type { VendorDocumentKind } from "./tables/vendor-parts.ts";

/** How many days before `valid_until` a document counts as «expiring» and the managers are told. */
export const VENDOR_DOC_REMIND_DAYS = 30;

/** The fields of a `vendor_document` row these helpers read. */
export interface VendorDocLike {
  id: string;
  vendor_id: string;
  kind: string;
  /** `YYYY-MM-DD`, inclusive; null = does not expire. */
  valid_until: string | null;
  /** Soft-deleted rows are ignored. */
  deleted?: boolean;
}

export type VendorDocStateKind = "open" | "valid" | "expiring" | "expired";

export interface VendorDocState {
  state: VendorDocStateKind;
  /** Whole days from `today` to `valid_until` (negative once expired); null without a date. */
  days: number | null;
}

/** The UTC midnight of a `YYYY-MM-DD` date; NaN for anything else. */
function dateMs(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return Number.NaN;
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

/** Whole calendar days from `from` to `to` (both `YYYY-MM-DD`); negative when `to` is earlier. */
export function calendarDaysBetween(from: string, to: string): number {
  return Math.round((dateMs(to) - dateMs(from)) / 86_400_000);
}

/**
 * The state of a document valid through `validUntil` on day `today` (both `YYYY-MM-DD`): `open`
 * without a date (does not expire), `expired` after its last day, `expiring` on its last 30 days
 * (0 = today is the last valid day), `valid` before that.
 */
export function vendorDocState(validUntil: string | null, today: string): VendorDocState {
  if (validUntil === null) return { state: "open", days: null };
  const days = calendarDaysBetween(today, validUntil);
  if (!Number.isFinite(days)) return { state: "open", days: null };
  if (days < 0) return { state: "expired", days };
  return { state: days <= VENDOR_DOC_REMIND_DAYS ? "expiring" : "valid", days };
}

/**
 * Whether `a` lasts longer than `b` for the same vendor and kind: no date beats any date, a later
 * date an earlier one, and on the same date the lower id decides (stable everywhere).
 */
function outlasts(a: VendorDocLike, b: VendorDocLike): boolean {
  if (a.valid_until === b.valid_until) return a.id < b.id;
  if (a.valid_until === null) return true;
  if (b.valid_until === null) return false;
  return a.valid_until > b.valid_until;
}

/**
 * The live documents that decide their vendor and kind (contracts §101.6): one per `(vendor,
 * kind)` — the one that lasts longest. A renewal so silences the document it renews.
 */
export function decidingDocuments<T extends VendorDocLike>(rows: readonly T[]): T[] {
  const best = new Map<string, T>();
  for (const r of rows) {
    if (r.deleted) continue;
    const key = `${r.vendor_id}\u0000${r.kind}`;
    const held = best.get(key);
    if (!held || outlasts(r, held)) best.set(key, r);
  }
  return [...best.values()];
}

/** Whether `doc` decides its vendor and kind among `rows` (the server's sweep asks this). */
export function decidesVendorKind(doc: VendorDocLike, rows: readonly VendorDocLike[]): boolean {
  if (doc.deleted) return false;
  return !rows.some(
    (r) =>
      !r.deleted &&
      r.id !== doc.id &&
      r.vendor_id === doc.vendor_id &&
      r.kind === doc.kind &&
      outlasts(r, doc),
  );
}

export interface VendorDocWarning {
  /** `missing`: no live document of the kind; otherwise the deciding one's state. */
  state: "missing" | "expiring" | "expired";
  kind: VendorDocumentKind;
  document_id: string | null;
  valid_until: string | null;
  /** Days from today to `valid_until` (negative once expired); null when missing. */
  days: number | null;
}

/**
 * Contracts §101.8, the hand-off to §99 (SGN): what to warn the manager about before they hand
 * vendor `vendorId` a contractor link — its certificate of insurance (`kind`, `insurance` by
 * default) is missing, expired, or expires within 30 days; null when the deciding one is valid
 * beyond that or does not expire. A warning only: nothing may refuse the link on it. Rows of other
 * vendors and deleted rows are ignored.
 */
export function vendorInsuranceWarning(
  rows: readonly VendorDocLike[],
  vendorId: string,
  today: string,
  kind: VendorDocumentKind = "insurance",
): VendorDocWarning | null {
  const mine = rows.filter((r) => r.vendor_id === vendorId && r.kind === kind && !r.deleted);
  const doc = decidingDocuments(mine)[0];
  if (!doc) return { state: "missing", kind, document_id: null, valid_until: null, days: null };
  const { state, days } = vendorDocState(doc.valid_until, today);
  if (state !== "expired" && state !== "expiring") return null;
  return { state, kind, document_id: doc.id, valid_until: doc.valid_until, days };
}
