// A tool overdue (contracts §110.4; the tools of §106 had no notice). The notifier's tick (every
// few minutes, at any hour — a due-back time is a time of day, not a date) and an accepted
// `tool_checkout` that is already overdue when it arrives look at the open checkouts: a live
// checkout no live check-in closes, whose `due_back_at` is before now, of a live asset at a live
// site, with the Tools module on (§95). Each tells its holder and every manager and admin **at the
// checkout's site** (`siteLeads`, the role at the site via `roleAt`) once: `tool_overdue`, opening
// the tool's asset. A holder who is also a lead is told once, as the holder.
//
// The ids derive from `(checkout, recipient)` — no date in the key —, so a checkout is told once
// whatever the number of ticks, restarts or runners (`Notifier.notify` leaves an existing id out,
// the authority answers `op_id_reused`). Replays, recovery and restores call no rule.

import {
  isOverdue,
  moduleEnabled,
  type NotificationParams,
  type ToolCheckout,
  toolCheckoutsByAsset,
  toolFactRows,
} from "@lkup/schema";
import type { EditableState, EntityState } from "@lkup/sync";
import {
  isLivePerson,
  type NotificationDraft,
  personName,
  type RuleContext,
  siteLeads,
} from "./notify-rules.ts";
import { derivedUlid } from "./pm.ts";

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

function str(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** The organization's settings (the first live `org` row), or null. */
function orgSettings(ctx: Pick<RuleContext, "scan">): unknown {
  for (const o of ctx.scan("org")) {
    if (liveEditable(o)) return o.fields.settings ?? null;
  }
  return null;
}

/** The ids of one person's notice of one overdue checkout (stable across ticks and restarts). */
export function toolOverdueIds(
  checkoutId: string,
  personId: string,
  dueBackAt: number,
): { notification: string; op: string } {
  const key = `tool-overdue|${checkoutId}|${personId}`;
  const at = Number.isFinite(dueBackAt) && dueBackAt >= 0 ? dueBackAt : 0;
  return { notification: derivedUlid(at, key), op: derivedUlid(at, `${key}|op`) };
}

/** Every checkout overdue at `now`, by asset (the open ones whose due-back has passed). */
export function overdueCheckouts(
  ctx: Pick<RuleContext, "scan">,
  now: number,
): Map<string, ToolCheckout[]> {
  const byAsset = toolCheckoutsByAsset(
    toolFactRows(ctx.scan("tool_checkout")),
    toolFactRows(ctx.scan("tool_checkin")),
  );
  const out = new Map<string, ToolCheckout[]>();
  for (const [asset, list] of byAsset) {
    const late = list.filter((c) => isOverdue(c, now));
    if (late.length > 0) out.set(asset, late);
  }
  return out;
}

/** Contracts §110.6: how many tools of the site are overdue at `now` (0 with the module off). */
export function toolsOverdue(
  siteId: string,
  now: number,
  ctx: Pick<RuleContext, "scan" | "get">,
): number {
  if (!moduleEnabled(orgSettings(ctx), "tools")) return 0;
  let n = 0;
  for (const [assetId, list] of overdueCheckouts(ctx, now)) {
    const asset = ctx.get("asset", assetId);
    if (!liveEditable(asset)) continue;
    if (list.some((c) => c.site_id === siteId)) n += 1;
  }
  return n;
}

/**
 * The notices owed at `now`: per overdue checkout (only `checkoutId` when given), the holder and
 * the leads of its site. Ids that already exist are left out.
 */
export function toolOverdueDrafts(
  now: number,
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
  checkoutId?: string,
): NotificationDraft[] {
  if (!moduleEnabled(orgSettings(ctx), "tools")) return [];
  const out: NotificationDraft[] = [];
  const leadsBySite = new Map<string, string[]>();
  for (const [assetId, list] of overdueCheckouts(ctx, now)) {
    const asset = ctx.get("asset", assetId);
    if (!liveEditable(asset)) continue;
    for (const c of list) {
      if (checkoutId !== undefined && c.id !== checkoutId) continue;
      if (c.due_back_at === null || !liveEditable(ctx.get("site", c.site_id))) continue;
      let leads = leadsBySite.get(c.site_id);
      if (!leads) {
        leads = siteLeads(ctx, c.site_id);
        leadsBySite.set(c.site_id, leads);
      }
      const base: NotificationParams = {
        number: str(asset.fields, "code"),
        title: str(asset.fields, "name") ?? "",
        due_at: c.due_back_at,
      };
      const people: Array<[string, NotificationParams]> = [];
      if (isLivePerson(ctx, c.person_id)) people.push([c.person_id, base]);
      const holder = personName(ctx, c.person_id);
      for (const lead of leads) {
        if (lead !== c.person_id) people.push([lead, { ...base, name: holder }]);
      }
      for (const [person_id, params] of people) {
        if (person_id === ctx.systemActorId || !isLivePerson(ctx, person_id)) continue;
        const ids = toolOverdueIds(c.id, person_id, c.due_back_at);
        if (ctx.get("notification", ids.notification)) continue;
        out.push({
          id: ids.notification,
          op_id: ids.op,
          person_id,
          kind: "tool_overdue",
          entity: "asset",
          entity_id: assetId,
          params,
        });
      }
    }
  }
  return out;
}
