// The manager's daily digest (contracts §73.1; parity A7 "daily digest"). The same sweep that runs
// the overdue rule (`notify.ts`) builds, per site and once per site day at 07:00 site time, one
// `daily_digest` notification for every person whose role **at that site** (contracts §68) is
// manager or admin — `siteLeads`, which reads `roleAt`. The body is counts, never free text: open,
// overdue, due today, done yesterday, new requests since yesterday 07:00, parts below their
// minimum, PM work orders generated yesterday, warranties ending within 30 days (§84.3), vendor
// documents expiring within 30 days and tools overdue (§110.6), and the floor (§169.3): the remarks
// sent, seen and fixed since yesterday 07:00, the quick fixes with their minutes and the floor-only
// remarks as a number only, and the operators' checks since then with their No answers
// (contracts §170.5); the app turns each count into its filtered list
// (the §56 URL query) and the email lists them one per line. A site whose counts are all zero
// sends nothing.
//
// The notification id and the op id derive from `digest:<site>:<date>:<person>`, so a second
// sweep the same day, a restart or a second runner writes nothing new (`Notifier.notify` leaves an
// existing id out, the authority answers `op_id_reused`). Recovery never runs the sweep.

import {
  type CheckShift,
  type CheckStop,
  type CheckWhen,
  checkCounts,
  checkMoments,
  checkWhenOf,
  isFloorOnlyRemark,
  isRemark,
  isShiftDays,
  isShiftTime,
  isWashdownRun,
  moduleEnabled,
  type NotificationParams,
} from "@lkup/schema";
import { laborFromRow } from "@lkup/schema/report-data";
import { type AppendRow, type EditableState, type EntityState, isMachineCheck } from "@lkup/sync";
import {
  isLivePerson,
  type NotificationDraft,
  OPEN_WO_STATUSES,
  OVERDUE_HOUR,
  type RuleContext,
  siteClock,
  siteLeads,
} from "./notify-rules.ts";
import { derivedUlid } from "./pm.ts";
import { toolsOverdue } from "./tool-overdue.ts";
import { vendorDocsExpiring } from "./vendor-docs.ts";
import { warrantiesEnding } from "./warranty.ts";

/** The counts of one site's digest, in the order the email lists them. */
export const DIGEST_COUNTS = [
  "open",
  "overdue",
  "due_today",
  "done_yesterday",
  "new_requests",
  "parts_low",
  "pm_generated",
  // Contracts §84.3: assets whose warranty ends within the next 30 days.
  "warranties_ending",
  // Contracts §110.6: vendor documents the §101.7 reminder covers (0–30 days ahead).
  "vendor_docs_expiring",
  // Contracts §110.6: the site's tools with an overdue open checkout (§106).
  "tools_overdue",
  // Contracts §169.3: the floor since yesterday 07:00 — remarks sent, seen and fixed (floor-only
  // ones left out), quick fixes and their minutes, and the floor-only remarks as a number only.
  "remarks_new",
  "remarks_seen",
  "remarks_fixed",
  "quick_fixes",
  "quick_fix_minutes",
  "floor_remarks",
  // Contracts §170.5: the operators' checks run since yesterday 07:00 (live ones, the site's) and
  // the No answers among them (a No is `pass === false`; derived, never stored).
  "checks",
  "checks_no",
  // Contracts §171.5: the checks asked by moment since yesterday 7:00 (each moment of a machine's
  // check, in its window) and the ones whose minutes ran out with no check. Two of the 24 params.
  "checks_asked",
  "checks_missed",
  // Contracts §172.4: the washdowns recorded since yesterday 7:00 at the site's machines — the live
  // `washdown` comments, with a checklist or without; the Nos ride the remark lines. The 23rd of the 24.
  "washdowns",
] as const;
export type DigestCount = (typeof DIGEST_COUNTS)[number];
export type DigestCounts = Record<DigestCount, number>;

type Fields = Record<string, unknown>;

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

function num(fields: Fields, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(fields: Fields, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

/** The organization's settings (the first live `org` row), or null. */
function orgSettings(ctx: Pick<RuleContext, "scan">): unknown {
  for (const o of ctx.scan("org")) {
    if (liveEditable(o)) return o.fields.settings ?? null;
  }
  return null;
}

/** `YYYY-MM-DD` one calendar day before `date`. */
export function dayBefore(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) - 1));
  return t.toISOString().slice(0, 10);
}

/** The UTC midnight of a `YYYY-MM-DD` date: the time part of the derived ids. */
function dateMs(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

/** The ids of one person's digest of one site on one site date (stable across restarts). */
export function digestIds(
  siteId: string,
  date: string,
  personId: string,
): { notification: string; op: string } {
  const key = `digest:${siteId}:${date}:${personId}`;
  const at = dateMs(date);
  return { notification: derivedUlid(at, key), op: derivedUlid(at, `${key}|op`) };
}

/** The `at` of live append rows by asset, `retracts` read as the phones read it (either sign). */
function liveTimesByAsset(
  rows: Iterable<EntityState>,
  keep: (fields: Fields) => string | null,
): Map<string, number[]> {
  const list: AppendRow[] = [];
  const retracted = new Set<string>();
  for (const row of rows) {
    if (row.cls !== "row") continue;
    list.push(row);
    if (typeof row.fields.retracts === "string") retracted.add(row.fields.retracts);
  }
  const out = new Map<string, number[]>();
  for (const row of list) {
    if (row.retracted_by !== null || row.fields.retracts != null || retracted.has(row.entity_id)) {
      continue;
    }
    const asset = keep(row.fields);
    const at = num(row.fields, "at");
    if (asset === null || at === null) continue;
    out.set(asset, [...(out.get(asset) ?? []), at]);
  }
  return out;
}

/**
 * Contracts §171.5: the checks asked, done in time and missed at the site's machines over the moments
 * `within` takes. The phones' own reader (`checkMoments`, then `checkCounts`) over the authority's
 * state: the machine's check is `isMachineCheck`'s (the Home's predicate), its moments `check_when`,
 * the shifts the site's live ones, the stops the machine's live ones, the washdowns its live
 * `washdown` comments and the checks every live check of it.
 */
function checkMomentCounts(
  siteId: string,
  now: number,
  zone: string,
  ctx: Pick<RuleContext, "scan" | "get">,
  within: (at: number) => boolean,
): { asked: number; onTime: number; missed: number } {
  const total = { asked: 0, onTime: 0, missed: 0 };
  const machines: { id: string; status: string | null; when: CheckWhen }[] = [];
  for (const a of ctx.scan("asset")) {
    if (!liveEditable(a) || a.fields.site_id !== siteId) continue;
    const procedureId = str(a.fields, "check_procedure_id");
    const procedure = procedureId ? ctx.get("procedure", procedureId) : undefined;
    if (procedure?.cls !== "editable" || !isMachineCheck(procedure.fields, siteId)) continue;
    const when = checkWhenOf(procedure.fields.check_when);
    if (when !== null) machines.push({ id: a.entity_id, status: str(a.fields, "status"), when });
  }
  if (machines.length === 0) return total;

  const shifts: CheckShift[] = [];
  for (const s of ctx.scan("shift")) {
    if (!liveEditable(s) || s.fields.site_id !== siteId) continue;
    const { starts, ends, days } = s.fields;
    if (isShiftTime(starts) && isShiftTime(ends) && isShiftDays(days)) {
      shifts.push({ starts, ends, days });
    }
  }
  const stops = new Map<string, CheckStop[]>();
  for (const e of ctx.scan("downtime_event")) {
    if (!liveEditable(e)) continue;
    const asset = str(e.fields, "asset_id");
    const started = num(e.fields, "started_at");
    if (asset === null || started === null) continue;
    const ended = num(e.fields, "ended_at");
    stops.set(asset, [...(stops.get(asset) ?? []), { started_at: started, ended_at: ended }]);
  }
  const washdowns = liveTimesByAsset(ctx.scan("comment"), (f) =>
    f.kind === "washdown" && f.entity === "asset" ? str(f, "entity_id") : null,
  );
  // Contracts §172.1 c: a washdown run is no check and answers no moment.
  const checks = liveTimesByAsset(ctx.scan("inspection"), (f) =>
    isWashdownRun(f) ? null : str(f, "asset_id"),
  );
  for (const m of machines) {
    const done = checks.get(m.id) ?? [];
    const counts = checkCounts(
      checkMoments({
        when: m.when,
        now,
        zone,
        shifts,
        stops: stops.get(m.id) ?? [],
        washdowns: washdowns.get(m.id) ?? [],
        checks: done,
        status: m.status,
      }),
      done,
      now,
      within,
    );
    total.asked += counts.asked;
    total.onTime += counts.onTime;
    total.missed += counts.missed;
  }
  return total;
}

/**
 * The counts of site `siteId` at `now`, whose site date is `date` in `zone`. Work orders and
 * requests are the live ones of the site; "done yesterday" counts work orders with a transition
 * to `done` on the site's yesterday; "new requests" those created since yesterday 07:00 site time;
 * "parts below min" the live parts of the site with a minimum whose stock (Σ delta of the live
 * movements, as the part page shows it) is below it, and the org-wide ones (contracts §76.1) whose
 * stock at this site (their movements here) is below it; "PM generated" the work orders from a
 * schedule created on the site's yesterday; "warranties ending" the live assets of the site whose
 * warranty ends within the next 30 days (contracts §84.3).
 */
export function digestCounts(
  siteId: string,
  now: number,
  date: string,
  zone: string,
  ctx: Pick<RuleContext, "scan" | "get">,
): DigestCounts {
  const yesterday = dayBefore(date);
  const counts: DigestCounts = {
    open: 0,
    overdue: 0,
    due_today: 0,
    done_yesterday: 0,
    new_requests: 0,
    parts_low: 0,
    pm_generated: 0,
    warranties_ending: 0,
    vendor_docs_expiring: 0,
    tools_overdue: 0,
    remarks_new: 0,
    remarks_seen: 0,
    remarks_fixed: 0,
    quick_fixes: 0,
    quick_fix_minutes: 0,
    floor_remarks: 0,
    checks: 0,
    checks_no: 0,
    checks_asked: 0,
    checks_missed: 0,
    washdowns: 0,
  };
  const dateOf = (ms: number) => siteClock(ms, zone);

  for (const wo of ctx.scan("work_order")) {
    if (!liveEditable(wo) || wo.fields.site_id !== siteId) continue;
    const status = String(wo.fields.status ?? "open");
    const open = (OPEN_WO_STATUSES as readonly string[]).includes(status);
    const due = num(wo.fields, "due_at");
    if (open) {
      counts.open += 1;
      if (due !== null && due < now) counts.overdue += 1;
      if (due !== null && dateOf(due).date === date) counts.due_today += 1;
    }
    const created = num(wo.fields, "created_at");
    if (str(wo.fields, "source_pm_id") && created !== null && dateOf(created).date === yesterday) {
      counts.pm_generated += 1;
    }
  }

  const doneYesterday = new Set<string>();
  for (const t of ctx.scan("wo_status_transition")) {
    if (t.cls !== "row" || t.retracted_by !== null || t.fields.retracts != null) continue;
    if (t.fields.to_status !== "done") continue;
    const at = num(t.fields, "at");
    const woId = str(t.fields, "work_order_id");
    if (at === null || !woId || dateOf(at).date !== yesterday) continue;
    const wo = ctx.get("work_order", woId);
    if (liveEditable(wo) && wo.fields.site_id === siteId) doneYesterday.add(woId);
  }
  counts.done_yesterday = doneYesterday.size;

  const since = OVERDUE_HOUR * 60;
  // The digest window: since yesterday 07:00 site time (contracts §73.1, §169.3).
  const inWindow = (ms: number): boolean => {
    const c = dateOf(ms);
    return c.date > yesterday || (c.date === yesterday && c.minutes >= since);
  };
  // Contracts §165.4: «new requests» counts requests; the remarks have their own counts (§169.3),
  // and a floor-only remark only as a number, whose words and answers are never read here.
  const remarkIds = new Set<string>();
  for (const r of ctx.scan("request")) {
    if (!liveEditable(r) || r.fields.site_id !== siteId) continue;
    const created = num(r.fields, "created_at");
    if (isRemark(r.fields)) {
      if (isFloorOnlyRemark(r.fields)) {
        if (created !== null && inWindow(created)) counts.floor_remarks += 1;
        continue;
      }
      remarkIds.add(r.entity_id);
      if (created !== null && inWindow(created)) counts.remarks_new += 1;
      continue;
    }
    if (created !== null && inWindow(created)) counts.new_requests += 1;
  }
  // A remark is «seen» (or «fixed») when its earliest live comment of that kind is in the window.
  const firstOf: Record<"seen" | "fixed", Map<string, number>> = {
    seen: new Map(),
    fixed: new Map(),
  };
  for (const c of ctx.scan("comment")) {
    if (c.cls !== "row" || c.retracted_by !== null || c.fields.retracts != null) continue;
    const kind = c.fields.kind;
    if (kind !== "seen" && kind !== "fixed") continue;
    const id = str(c.fields, "entity_id");
    const at = num(c.fields, "at");
    if (c.fields.entity !== "request" || !id || at === null || !remarkIds.has(id)) continue;
    const first = firstOf[kind];
    if (at < (first.get(id) ?? Number.POSITIVE_INFINITY)) first.set(id, at);
  }
  for (const at of firstOf.seen.values()) if (inWindow(at)) counts.remarks_seen += 1;
  for (const at of firstOf.fixed.values()) if (inWindow(at)) counts.remarks_fixed += 1;

  // Contracts §169.3: the quick fixes closed in the window and the minutes written on them.
  const quickFixes = new Set<string>();
  for (const wo of ctx.scan("work_order")) {
    if (!liveEditable(wo) || wo.fields.site_id !== siteId) continue;
    if (wo.fields.quick_fix !== true && wo.fields.quick_fix !== 1) continue;
    const closed = num(wo.fields, "closed_at");
    if (closed !== null && inWindow(closed)) quickFixes.add(wo.entity_id);
  }
  counts.quick_fixes = quickFixes.size;
  if (quickFixes.size > 0) {
    for (const row of ctx.scan("labor_entry")) {
      if (row.cls !== "row") continue;
      const labor = laborFromRow(row);
      if (labor?.live && quickFixes.has(labor.work_order_id))
        counts.quick_fix_minutes += labor.minutes;
    }
  }

  // Contracts §170.5: the operators' checks of the site run in the window (a retracted one and a
  // retract row are no check) and the No answers among them.
  for (const check of ctx.scan("inspection")) {
    if (check.cls !== "row" || check.retracted_by !== null || check.fields.retracts != null) {
      continue;
    }
    // Contracts §172.1 c: a washdown run is no check (its Nos ride the remark lines).
    if (isWashdownRun(check.fields)) continue;
    const at = num(check.fields, "at");
    if (check.fields.site_id !== siteId || at === null || !inWindow(at)) continue;
    counts.checks += 1;
    const answers = Array.isArray(check.fields.answers) ? check.fields.answers : [];
    for (const a of answers) {
      if (typeof a === "object" && a !== null && (a as { pass?: unknown }).pass === false) {
        counts.checks_no += 1;
      }
    }
  }

  // Contracts §172.4: the washdowns recorded in the window at the site's machines (a retracted comment
  // and a retract row are none). A machine with a list writes the comment with its run, one without
  // writes it alone: both are one washdown. The runs' Nos are remarks and count once, in remarks_new.
  for (const c of ctx.scan("comment")) {
    if (c.cls !== "row" || c.retracted_by !== null || c.fields.retracts != null) continue;
    if (c.fields.kind !== "washdown" || c.fields.entity !== "asset") continue;
    const machine = str(c.fields, "entity_id");
    const at = num(c.fields, "at");
    if (!machine || at === null || !inWindow(at)) continue;
    const asset = ctx.get("asset", machine);
    if (liveEditable(asset) && asset.fields.site_id === siteId) counts.washdowns += 1;
  }

  // Contracts §171.5: the moments of the window at which the site's machines' checks were asked.
  const moments = checkMomentCounts(siteId, now, zone, ctx, inWindow);
  counts.checks_asked = moments.asked;
  counts.checks_missed = moments.missed;

  // Contracts §76.1: an org-wide part counts at every site with that site's stock (its movements
  // there) against that site's minimum (§94.1); a site's part with all of its movements, as before.
  const stock = new Map<string, number>();
  const here = new Map<string, number>();
  for (const m of ctx.scan("inventory_movement")) {
    if (m.cls !== "row" || m.retracted_by !== null || m.fields.retracts != null) continue;
    const part = str(m.fields, "part_id");
    const delta = num(m.fields, "delta");
    if (!part || delta === null) continue;
    stock.set(part, (stock.get(part) ?? 0) + delta);
    if (m.fields.site_id === siteId) here.set(part, (here.get(part) ?? 0) + delta);
  }
  // Contracts §94.1: an org-wide part's minimum at this site, when the site has its own.
  const siteMin = new Map<string, number | null>();
  for (const r of ctx.scan("part_site_limits")) {
    if (!liveEditable(r) || r.fields.site_id !== siteId) continue;
    const part = str(r.fields, "part_id");
    if (part) siteMin.set(part, num(r.fields, "min_qty"));
  }
  for (const p of ctx.scan("part")) {
    if (!liveEditable(p)) continue;
    const orgWide = p.fields.site_id == null;
    if (!orgWide && p.fields.site_id !== siteId) continue;
    const min =
      orgWide && siteMin.has(p.entity_id)
        ? (siteMin.get(p.entity_id) ?? null)
        : num(p.fields, "min_qty");
    if (min === null) continue;
    const have = Math.round(((orgWide ? here : stock).get(p.entity_id) ?? 0) * 1e6) / 1e6;
    if (have < min) counts.parts_low += 1;
  }
  counts.warranties_ending = warrantiesEnding(siteId, now, ctx);
  // Contracts §110.6: the documents the site's reminder covers and the tools out past their time,
  // each 0 while its module is off (§95).
  const settings = orgSettings(ctx);
  if (moduleEnabled(settings, "vendors")) {
    counts.vendor_docs_expiring = vendorDocsExpiring(siteId, date, ctx).length;
  }
  counts.tools_overdue = toolsOverdue(siteId, now, ctx);
  return counts;
}

/**
 * The digest drafts of one site on its date `date`: one per live manager or admin at the site
 * (`siteLeads`, the role at that site), none when every count is zero; ids that already exist
 * are left out. The params carry the counts, the site's name and the site date (the app builds
 * the "yesterday" links from it).
 */
export function digestDrafts(
  siteId: string,
  now: number,
  date: string,
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
): NotificationDraft[] {
  const site = ctx.get("site", siteId);
  if (!liveEditable(site)) return [];
  const zone = str(site.fields, "timezone") ?? "UTC";
  const counts = digestCounts(siteId, now, date, zone, ctx);
  if (DIGEST_COUNTS.every((k) => counts[k] === 0)) return [];
  const params: NotificationParams = { site: str(site.fields, "name"), date, ...counts };
  const out: NotificationDraft[] = [];
  for (const person_id of siteLeads(ctx, siteId)) {
    if (person_id === ctx.systemActorId || !isLivePerson(ctx, person_id)) continue;
    const ids = digestIds(siteId, date, person_id);
    if (ctx.get("notification", ids.notification)) continue;
    out.push({
      id: ids.notification,
      op_id: ids.op,
      person_id,
      kind: "daily_digest",
      entity: "site",
      entity_id: siteId,
      params,
    });
  }
  return out;
}
