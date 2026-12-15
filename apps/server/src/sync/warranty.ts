// The warranty reminder (contracts §84.3; parity A5 "warranties, service contracts"). The same
// tick that runs the overdue rule and the daily digest (`notify.ts`, the digest's clock, §73.1)
// sweeps, per site and once per site day at 07:00 site time, the live assets of the site whose
// `warranty_until` falls within the next 30 days (and has not passed yet): every person whose role
// **at that site** (contracts §68) is manager or admin — `siteLeads`, which reads `roleAt` — gets
// one `warranty_ending` notification per asset and warranty date, opening the asset.
//
// The notification id and the op id derive from `warranty:<asset>:<warranty_until>:<person>`, so a
// second sweep, a restart or a second runner proposes the very same ops and writes nothing new
// (`Notifier.notify` leaves an existing id out, the authority answers `op_id_reused`); a changed
// date is another key, so a moved warranty is a new reminder. Recovery and replays never run the
// sweep (it lives on the timer, not on `onAccepted`), so they stay silent.

import type { NotificationParams } from "@lkup/schema";
import type { EditableState, EntityState } from "@lkup/sync";
import {
  isLivePerson,
  type NotificationDraft,
  type RuleContext,
  siteClock,
  siteLeads,
} from "./notify-rules.ts";
import { derivedUlid } from "./pm.ts";

const DAY = 86_400_000;

/** How long before the warranty's end the managers are told (contracts §84.3). */
export const WARRANTY_REMIND_DAYS = 30;

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

function str(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

/** An asset's `warranty_until`, or null when it records none. */
export function warrantyUntil(fields: Record<string, unknown>): number | null {
  const v = fields.warranty_until;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Whether a warranty ending at `until` ends within the reminder window at `now` (not yet past). */
export function warrantyEndingSoon(until: number, now: number): boolean {
  return until >= now && until - now <= WARRANTY_REMIND_DAYS * DAY;
}

/** The ids of one person's reminder of one asset's warranty date (stable across restarts). */
export function warrantyIds(
  assetId: string,
  until: number,
  personId: string,
): { notification: string; op: string } {
  const key = `warranty:${assetId}:${until}:${personId}`;
  return { notification: derivedUlid(until, key), op: derivedUlid(until, `${key}|op`) };
}

/**
 * The reminder drafts of site `siteId` at `now`: one per live asset of the site whose warranty
 * ends within 30 days and per live manager or admin at the site (`siteLeads`, the role at that
 * site); ids that already exist are left out. The params carry the asset's name and code and the
 * warranty's last day in the site's zone (`YYYY-MM-DD`).
 */
export function warrantyDrafts(
  siteId: string,
  now: number,
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
): NotificationDraft[] {
  const site = ctx.get("site", siteId);
  if (!liveEditable(site)) return [];
  const zone = str(site.fields, "timezone") ?? "UTC";
  let leads: string[] | null = null;
  const out: NotificationDraft[] = [];
  for (const a of ctx.scan("asset")) {
    if (!liveEditable(a) || a.fields.site_id !== siteId) continue;
    const until = warrantyUntil(a.fields);
    if (until === null || !warrantyEndingSoon(until, now)) continue;
    leads ??= siteLeads(ctx, siteId);
    const params: NotificationParams = {
      asset: str(a.fields, "name"),
      number: str(a.fields, "code"),
      until: siteClock(until, zone).date,
    };
    for (const person_id of leads) {
      if (person_id === ctx.systemActorId || !isLivePerson(ctx, person_id)) continue;
      const ids = warrantyIds(a.entity_id, until, person_id);
      if (ctx.get("notification", ids.notification)) continue;
      out.push({
        id: ids.notification,
        op_id: ids.op,
        person_id,
        kind: "warranty_ending",
        entity: "asset",
        entity_id: a.entity_id,
        params,
      });
    }
  }
  return out;
}

/**
 * How many live assets of site `siteId` have a warranty ending within the next 30 days at `now`:
 * the daily digest's `warranties_ending` count (contracts §84.3).
 */
export function warrantiesEnding(
  siteId: string,
  now: number,
  ctx: Pick<RuleContext, "scan">,
): number {
  let n = 0;
  for (const a of ctx.scan("asset")) {
    if (!liveEditable(a) || a.fields.site_id !== siteId) continue;
    const until = warrantyUntil(a.fields);
    if (until !== null && warrantyEndingSoon(until, now)) n += 1;
  }
  return n;
}
