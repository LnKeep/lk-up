// The certification reminder (contracts §87.2; the §84.3 pattern): the same sweep that runs the
// overdue rule and the daily digest (`notify.ts`, every few minutes) looks, per site and once per
// site day at 07:00 site time, at the certifications of the people of that site and tells the
// person and the site's managers and admins (`siteLeads`, the role at that site, contracts §68)
// **30 days before** a certification's `valid_until` (`certification_expiring`). Only the
// certification that decides the person's skill reminds: a renewal (a later or open-ended live
// certification of the same skill) silences the old one; an expired one says nothing (the people
// page shows it); a deleted certification, skill or person says nothing.
//
// The ids derive from `(certification, valid_until, recipient)`: a second sweep the same day, the
// next day's sweep, a restart or a second runner proposes the very same notification and op ids
// (`Notifier.notify` leaves an existing id out, the authority answers `op_id_reused`), while a
// changed date is a new reminder. Recovery never runs the sweep (replays and restores call no
// rule), so a restore tells nobody again.

import type { NotificationParams } from "@lkup/schema";
import type { EditableState, EntityState } from "@lkup/sync";
import {
  isLivePerson,
  type NotificationDraft,
  type RuleContext,
  siteLeads,
} from "./notify-rules.ts";
import { derivedUlid } from "./pm.ts";

/** How many days before `valid_until` the reminder goes out (contracts §87.2). */
export const CERT_REMIND_DAYS = 30;

type Fields = Record<string, unknown>;

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

function str(fields: Fields | undefined, key: string): string | null {
  const v = fields?.[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** The UTC midnight of a `YYYY-MM-DD` date; NaN for anything else. */
function dateMs(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return Number.NaN;
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

/** Whole calendar days from `from` to `to` (both `YYYY-MM-DD`); negative when `to` is earlier. */
export function daysUntil(from: string, to: string): number {
  return Math.round((dateMs(to) - dateMs(from)) / 86_400_000);
}

/** The ids of one recipient's reminder of one certification date (stable across restarts). */
export function certExpiryIds(
  certificationId: string,
  validUntil: string,
  personId: string,
): { notification: string; op: string } {
  const key = `cert-expiry:${certificationId}:${validUntil}:${personId}`;
  const at = dateMs(validUntil);
  const time = Number.isFinite(at) && at >= 0 ? at : 0;
  return { notification: derivedUlid(time, key), op: derivedUlid(time, `${key}|op`) };
}

/**
 * Whether `cert` decides its person's skill: no other live certification of the same person and
 * skill lasts longer (an open-ended one lasts forever; the same date — the lower id decides).
 */
export function decidesSkill(ctx: Pick<RuleContext, "scan">, cert: EditableState): boolean {
  const person = cert.fields.person_id;
  const skill = cert.fields.skill_id;
  const until = str(cert.fields, "valid_until");
  for (const other of ctx.scan("person_certification")) {
    if (!liveEditable(other) || other.entity_id === cert.entity_id) continue;
    if (other.fields.person_id !== person || other.fields.skill_id !== skill) continue;
    const theirs = str(other.fields, "valid_until");
    if (theirs === null) return false;
    if (until !== null && theirs > until) return false;
    if (until !== null && theirs === until && other.entity_id < cert.entity_id) return false;
  }
  return true;
}

/** The sites of a person's live memberships. */
function sitesOf(ctx: Pick<RuleContext, "scan">, personId: string): Set<string> {
  const out = new Set<string>();
  for (const m of ctx.scan("membership")) {
    if (!liveEditable(m) || m.fields.person_id !== personId) continue;
    const site = str(m.fields, "site_id");
    if (site) out.add(site);
  }
  return out;
}

/**
 * The reminders site `siteId` owes on its date `date` (`YYYY-MM-DD` in the site's zone): for every
 * live certification of a live person of the site, of a live skill, that decides the person's
 * skill and whose `valid_until` is 0–30 days ahead — one draft for the person (no `name`: «Your
 * Forklift certificate…») and one for each manager and admin of the site (with the person's
 * `name`). Ids that already exist are left out; the caller drops repeats across sites.
 */
export function certExpiryDrafts(
  siteId: string,
  date: string,
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
): NotificationDraft[] {
  const site = ctx.get("site", siteId);
  if (!liveEditable(site)) return [];
  const out: NotificationDraft[] = [];
  let leads: string[] | null = null;
  for (const cert of ctx.scan("person_certification")) {
    if (!liveEditable(cert)) continue;
    const until = str(cert.fields, "valid_until");
    const personId = str(cert.fields, "person_id");
    const skillId = str(cert.fields, "skill_id");
    if (!until || !personId || !skillId) continue;
    const days = daysUntil(date, until);
    if (!Number.isFinite(days) || days < 0 || days > CERT_REMIND_DAYS) continue;
    if (!isLivePerson(ctx, personId) || !sitesOf(ctx, personId).has(siteId)) continue;
    const skill = ctx.get("skill", skillId);
    if (!liveEditable(skill)) continue;
    if (!decidesSkill(ctx, cert)) continue;
    const person = ctx.get("person", personId);
    const name = person?.cls === "editable" ? str(person.fields, "name") : null;
    const base: NotificationParams = { skill: str(skill.fields, "name"), until };
    leads ??= siteLeads(ctx, siteId);
    const recipients: Array<[string, NotificationParams]> = [[personId, base]];
    for (const lead of leads) {
      if (lead !== personId) recipients.push([lead, { ...base, name }]);
    }
    for (const [recipient, params] of recipients) {
      if (recipient === ctx.systemActorId || !isLivePerson(ctx, recipient)) continue;
      const ids = certExpiryIds(cert.entity_id, until, recipient);
      if (ctx.get("notification", ids.notification)) continue;
      out.push({
        id: ids.notification,
        op_id: ids.op,
        person_id: recipient,
        kind: "certification_expiring",
        entity: "person",
        entity_id: personId,
        params,
      });
    }
  }
  return out;
}
