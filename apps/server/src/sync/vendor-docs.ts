// The vendor document reminder (contracts §101.7; the §84.3 / §87.2 pattern). The same tick that
// runs the overdue rule and the daily digest (`notify.ts`, the digest's clock, §73.1) looks, per
// site and once per site day at 07:00 site time, at the documents of the vendors that site reaches
// — the site's own vendors' and the org-wide vendors' — and tells every manager and admin **at that
// site** (`siteLeads`, the role at the site via `roleAt`, contracts §68) **30 days before** a
// document's `valid_until` (`vendor_document_expiring`, opening the vendor). Only the document
// that decides its vendor and kind reminds: a renewal silences the old one; an expired one says
// nothing (the vendor page shows it in red); a deleted document or vendor says nothing. An
// org-wide vendor's document so reaches the managers of every site; each person once.
//
// The ids derive from `(document, valid_until, recipient)` — no site in the key —: a second sweep
// the same day, the next day's sweep, a restart or a second runner proposes the very same
// notification and op ids (`Notifier.notify` leaves an existing id out, the authority answers
// `op_id_reused`), while a moved date is a new reminder. Recovery never runs the sweep (replays
// and restores call no rule), so a restore tells nobody again.

import {
  calendarDaysBetween,
  decidesVendorKind,
  type NotificationParams,
  VENDOR_DOC_REMIND_DAYS,
  type VendorDocLike,
} from "@lkup/schema";
import type { EditableState, EntityState } from "@lkup/sync";
import {
  isLivePerson,
  type NotificationDraft,
  type RuleContext,
  siteLeads,
} from "./notify-rules.ts";
import { derivedUlid } from "./pm.ts";

type Fields = Record<string, unknown>;

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

function str(fields: Fields | undefined, key: string): string | null {
  const v = fields?.[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** The UTC midnight of a `YYYY-MM-DD` date (the ids' time part); 0 for anything else. */
function dateMs(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 0;
  const [y, m, d] = date.split("-").map(Number);
  const at = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  return Number.isFinite(at) && at >= 0 ? at : 0;
}

/** The ids of one recipient's reminder of one document date (stable across restarts and sites). */
export function vendorDocIds(
  documentId: string,
  validUntil: string,
  personId: string,
): { notification: string; op: string } {
  const key = `vendor-doc:${documentId}:${validUntil}:${personId}`;
  const at = dateMs(validUntil);
  return { notification: derivedUlid(at, key), op: derivedUlid(at, `${key}|op`) };
}

/** A live `vendor_document` state as the shared helpers read it. */
function docLike(s: EditableState): VendorDocLike {
  return {
    id: s.entity_id,
    vendor_id: str(s.fields, "vendor_id") ?? "",
    kind: str(s.fields, "kind") ?? "other",
    valid_until: str(s.fields, "valid_until"),
    deleted: s.fields.deleted_at != null,
  };
}

/** A document the site's reminder covers, with its live vendor. */
export interface ExpiringVendorDoc {
  doc: EditableState;
  vendor: EditableState;
  until: string;
}

/**
 * The documents site `siteId` is reminded of on its date `date` (`YYYY-MM-DD` in the site's
 * zone): every live document of a live vendor of the site or of the whole organization that
 * decides its vendor and kind and whose `valid_until` is 0–30 days ahead. The reminder (§101.7)
 * and the daily digest's count (§110.6) read the same list.
 */
export function vendorDocsExpiring(
  siteId: string,
  date: string,
  ctx: Pick<RuleContext, "get" | "scan">,
): ExpiringVendorDoc[] {
  const site = ctx.get("site", siteId);
  if (!liveEditable(site)) return [];
  const docs: EditableState[] = [];
  for (const s of ctx.scan("vendor_document")) {
    if (s.cls === "editable") docs.push(s);
  }
  if (docs.length === 0) return [];
  const all = docs.map(docLike);
  const out: ExpiringVendorDoc[] = [];
  for (const d of docs) {
    if (!liveEditable(d)) continue;
    const scope = str(d.fields, "site_id");
    if (scope !== null && scope !== siteId) continue;
    const until = str(d.fields, "valid_until");
    const vendorId = str(d.fields, "vendor_id");
    if (!until || !vendorId) continue;
    const days = calendarDaysBetween(date, until);
    if (!Number.isFinite(days) || days < 0 || days > VENDOR_DOC_REMIND_DAYS) continue;
    const vendor = ctx.get("vendor", vendorId);
    if (!liveEditable(vendor)) continue;
    const vendorSite = str(vendor.fields, "site_id");
    if (vendorSite !== null && vendorSite !== siteId) continue;
    if (!decidesVendorKind(docLike(d), all)) continue;
    out.push({ doc: d, vendor, until });
  }
  return out;
}

/**
 * The reminders site `siteId` owes on its date `date`: for every document of
 * `vendorDocsExpiring`, one draft per manager and admin at the site. Ids that already exist are
 * left out; the caller drops repeats across sites.
 */
export function vendorDocDrafts(
  siteId: string,
  date: string,
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
): NotificationDraft[] {
  const expiring = vendorDocsExpiring(siteId, date, ctx);
  if (expiring.length === 0) return [];
  const leads = siteLeads(ctx, siteId);
  const out: NotificationDraft[] = [];
  for (const { doc, vendor, until } of expiring) {
    const params: NotificationParams = {
      vendor: str(vendor.fields, "name"),
      document: str(doc.fields, "title"),
      until,
    };
    for (const person_id of leads) {
      if (person_id === ctx.systemActorId || !isLivePerson(ctx, person_id)) continue;
      const ids = vendorDocIds(doc.entity_id, until, person_id);
      if (ctx.get("notification", ids.notification)) continue;
      out.push({
        id: ids.notification,
        op_id: ids.op,
        person_id,
        kind: "vendor_document_expiring",
        entity: "vendor",
        entity_id: vendor.entity_id,
        params,
      });
    }
  }
  return out;
}
