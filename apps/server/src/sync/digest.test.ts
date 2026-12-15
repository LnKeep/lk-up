// Contracts §73.1: the daily digest's counts, recipients and ids, on a store built by hand. The
// sweep itself (07:00 per zone, once a day, restarts and restores) is in notify.test.ts.

import {
  type Actor,
  NOTIFICATION_PARAMS_MAX,
  NotificationParamsSchema,
  ROLES,
  type Role,
  roleAt,
} from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dayBefore, digestCounts, digestDrafts, digestIds } from "./digest.ts";
import { actorOf, type RuleContext, siteClock } from "./notify-rules.ts";

const ZONE = "America/Los_Angeles";
/** 2026-10-02 08:00 in Los Angeles (PDT, UTC−7). */
const NOW = Date.UTC(2026, 9, 2, 15, 0);
const DATE = "2026-10-02";
const HOUR = 3_600_000;

class Store {
  private readonly rows = new Map<string, Map<string, EntityState>>();
  private n = 0;

  private table(entity: string): Map<string, EntityState> {
    let t = this.rows.get(entity);
    if (!t) {
      t = new Map();
      this.rows.set(entity, t);
    }
    return t;
  }

  editable(entity: string, fields: Record<string, unknown>, id = `${entity}-${++this.n}`): string {
    this.table(entity).set(id, { cls: "editable", entity, entity_id: id, fields, _clocks: {} });
    return id;
  }

  row(entity: string, fields: Record<string, unknown>, retracted_by: string | null = null): string {
    const id = `${entity}-${++this.n}`;
    this.table(entity).set(id, {
      cls: "row",
      entity,
      entity_id: id,
      op_id: id,
      hlc: "0",
      actor_id: "x",
      fields,
      retracted_by,
    });
    return id;
  }

  ctx(): RuleContext {
    return {
      get: (entity, id) => this.rows.get(entity)?.get(id),
      scan: (entity) => this.rows.get(entity)?.values() ?? [],
      creatorOf: () => null,
      systemActorId: "SYSTEM",
    };
  }
}

function plant(): { store: Store; site: string; other: string } {
  const store = new Store();
  const site = store.editable("site", { name: "Plant 1", timezone: ZONE });
  const other = store.editable("site", { name: "Warehouse", timezone: "Asia/Tokyo" });
  return { store, site, other };
}

function person(store: Store, name: string, roles: Record<string, Role>): string {
  const id = store.editable("person", { name });
  for (const [site_id, role] of Object.entries(roles)) {
    store.editable("membership", { person_id: id, site_id, role });
  }
  return id;
}

/** Contracts §110.6: a vendor document and a tool overdue of each kind the counts weigh. */
function tails(store: Store, site: string, other: string): void {
  const acme = store.editable("vendor", { site_id: site, name: "Acme" });
  const bolt = store.editable("vendor", { site_id: other, name: "Bolt" });
  const doc = (vendor_id: string, site_id: string, kind: string, valid_until: string) =>
    store.editable("vendor_document", { vendor_id, site_id, kind, title: kind, valid_until });
  doc(acme, site, "insurance", "2026-10-12");
  doc(acme, site, "license", "2026-11-20");
  doc(acme, site, "tax_form", "2026-10-05");
  doc(acme, site, "tax_form", "2027-10-05");
  doc(bolt, other, "insurance", "2026-10-12");
  const tool = (site_id: string, name: string) => store.editable("asset", { site_id, name });
  const checkout = (asset_id: string, site_id: string, due_back_at: number) =>
    store.row("tool_checkout", { asset_id, site_id, person_id: "P", due_back_at });
  const wrench = tool(site, "Wrench");
  checkout(wrench, site, NOW - HOUR);
  checkout(wrench, site, NOW - 2 * HOUR);
  checkout(tool(site, "Drill"), site, NOW + HOUR);
  const saw = tool(site, "Saw");
  const back = checkout(saw, site, NOW - HOUR);
  store.row("tool_checkin", { asset_id: saw, checkout_id: back });
  checkout(tool(other, "Far"), other, NOW - HOUR);
}

describe("digest counts (contracts §73.1)", () => {
  it("count what the manager asks at 07:00, for the site only", () => {
    const { store, site, other } = plant();
    const yesterday = NOW - 24 * HOUR;
    const wo = (fields: Record<string, unknown>, at = site) =>
      store.editable("work_order", {
        site_id: at,
        title: "W",
        created_at: NOW - 48 * HOUR,
        ...fields,
      });
    wo({ status: "open", due_at: NOW - 30 * HOUR }); // open, overdue (due yesterday)
    wo({ status: "in_progress", due_at: NOW + 3 * HOUR }); // open, due today (11:00 site time)
    wo({ status: "on_hold" }); // open
    wo({ status: "open", due_at: NOW + 24 * HOUR }); // open, due tomorrow
    wo({ status: "open", due_at: NOW - HOUR, deleted_at: NOW }); // deleted: nothing
    wo({ status: "open", due_at: NOW - HOUR }, other); // another site: nothing
    const done = wo({ status: "done", due_at: NOW - 30 * HOUR });
    const doneEarlier = wo({ status: "closed" });
    wo({ status: "open", source_pm_id: "PM1", created_at: yesterday }); // open, PM yesterday
    wo({ status: "open", source_pm_id: "PM1", created_at: NOW - 2 * HOUR }); // open, PM today
    store.row("wo_status_transition", { work_order_id: done, to_status: "done", at: yesterday });
    store.row("wo_status_transition", {
      work_order_id: doneEarlier,
      to_status: "done",
      at: NOW - 50 * HOUR,
    });
    // a transition that was retracted does not count
    const undone = wo({ status: "done" });
    store.row(
      "wo_status_transition",
      { work_order_id: undone, to_status: "done", at: yesterday },
      "R",
    );

    // requests since yesterday 07:00 site time (= NOW − 25 h)
    const request = (created_at: number, at = site) =>
      store.editable("request", { site_id: at, title: "R", status: "new", created_at });
    request(NOW - 25 * HOUR + 60_000); // 07:01 yesterday
    request(NOW - 2 * HOUR); // today 06:00
    request(NOW - 25 * HOUR - 60_000); // 06:59 yesterday: before the window
    request(NOW - HOUR, other);

    // parts: below its minimum by stock, at the minimum, without a minimum, another site
    const low = store.editable("part", { site_id: site, name: "Belt", min_qty: 5 });
    const enough = store.editable("part", { site_id: site, name: "Bolt", min_qty: 2 });
    store.editable("part", { site_id: site, name: "Oil" });
    store.editable("part", { site_id: other, name: "Fuse", min_qty: 3 });
    store.row("inventory_movement", { part_id: low, storeroom_id: "S", delta: 4 });
    store.row("inventory_movement", { part_id: enough, storeroom_id: "S", delta: 3 });
    store.row("inventory_movement", { part_id: enough, storeroom_id: "S", delta: -1 });
    store.row("inventory_movement", { part_id: enough, storeroom_id: "S", delta: -5 }, "R");

    // Contracts §84.3: warranties ending within 30 days — 10 days ahead counts; 40 days ahead,
    // ended yesterday, a deleted asset or another site's do not.
    const DAY = 24 * HOUR;
    const asset = (warranty_until: number | null, extra: Record<string, unknown> = {}) =>
      store.editable("asset", { site_id: site, name: "A", warranty_until, ...extra });
    asset(NOW + 10 * DAY);
    asset(NOW + 40 * DAY);
    asset(NOW - DAY);
    asset(null);
    asset(NOW + 5 * DAY, { deleted_at: NOW });
    asset(NOW + 5 * DAY, { site_id: other });

    // Contracts §110.6: the vendor documents the site's reminder covers — 10 days ahead counts; a
    // later one, another site's vendor's, a renewed one do not — and the tools overdue at NOW —
    // one tool out twice counts once; due later, checked in and another site's do not.
    tails(store, site, other);

    expect(siteClock(NOW, ZONE)).toEqual({ date: DATE, minutes: 8 * 60 });
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx())).toEqual({
      open: 6,
      overdue: 1,
      due_today: 1,
      done_yesterday: 1,
      new_requests: 2,
      parts_low: 1,
      pm_generated: 1,
      warranties_ending: 1,
      vendor_docs_expiring: 1,
      tools_overdue: 1,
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
    });
    expect(dayBefore("2026-03-01")).toBe("2026-02-28");
    expect(dayBefore("2026-01-01")).toBe("2025-12-31");
  });

  it("contracts §76.1: an org-wide part counts at each site with that site's own stock", () => {
    const { store, site, other } = plant();
    const shared = store.editable("part", { site_id: null, name: "Bearing", min_qty: 3 });
    // 5 at the site, 1 at the other: low there only — never the sum of both
    store.row("inventory_movement", {
      site_id: site,
      part_id: shared,
      storeroom_id: "S",
      delta: 5,
    });
    store.row("inventory_movement", {
      site_id: other,
      part_id: shared,
      storeroom_id: "O",
      delta: 1,
    });
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx()).parts_low).toBe(0);
    expect(digestCounts(other, NOW, "2026-10-03", "Asia/Tokyo", store.ctx()).parts_low).toBe(1);
    // a retracted receipt at the site counts for nothing: 5 − 5 there now
    store.row(
      "inventory_movement",
      { site_id: site, part_id: shared, storeroom_id: "S", delta: 3 },
      "R",
    );
    store.row("inventory_movement", {
      site_id: site,
      part_id: shared,
      storeroom_id: "S",
      delta: -4,
    });
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx()).parts_low).toBe(1);
  });

  it("contracts §94.1: an org-wide part counts against the site's own minimum when the site has one", () => {
    const { store, site, other } = plant();
    const shared = store.editable("part", { site_id: null, name: "Bearing", min_qty: 3 });
    for (const [s, room] of [
      [site, "S"],
      [other, "O"],
    ] as const) {
      store.row("inventory_movement", {
        site_id: s,
        part_id: shared,
        storeroom_id: room,
        delta: 4,
      });
    }
    // 4 everywhere, the minimum 3: nothing low
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx()).parts_low).toBe(0);
    // the site keeps 6: low there, the other site still reads 3
    store.editable("part_site_limits", { site_id: site, part_id: shared, min_qty: 6 });
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx()).parts_low).toBe(1);
    expect(digestCounts(other, NOW, "2026-10-03", "Asia/Tokyo", store.ctx()).parts_low).toBe(0);
    // a row with no minimum: no minimum at that site
    store.editable("part_site_limits", { site_id: other, part_id: shared, min_qty: null });
    store.row("inventory_movement", {
      site_id: other,
      part_id: shared,
      storeroom_id: "O",
      delta: -4,
    });
    expect(digestCounts(other, NOW, "2026-10-03", "Asia/Tokyo", store.ctx()).parts_low).toBe(0);
  });

  it("contracts §169.3: remarks sent, seen and fixed, quick fixes with minutes, floor-only as a number", () => {
    const { store, site, other } = plant();
    const WINDOW = NOW - 25 * HOUR; // yesterday 07:00 site time
    const remark = (extra: Record<string, unknown>, at = site) =>
      store.editable("request", {
        site_id: at,
        kind: "remark",
        title: "Secret words",
        description: "More secret words",
        status: "new",
        created_at: NOW - 2 * HOUR,
        ...extra,
      });
    const comment = (id: string, kind: string, at: number, retracted: string | null = null) =>
      store.row("comment", { entity: "request", entity_id: id, body: "x", kind, at }, retracted);
    const sent = remark({});
    remark({ created_at: WINDOW + 60_000 }); // 07:01 yesterday: in
    remark({ created_at: WINDOW - 60_000 }); // 06:59 yesterday: out
    remark({ deleted_at: NOW }); // deleted
    remark({}, other); // another site
    store.editable("request", { site_id: site, title: "Plain", created_at: NOW - HOUR });
    // seen: the earliest live seen counts, once; a retracted one does not make it seen
    comment(sent, "seen", NOW - HOUR);
    comment(sent, "seen", NOW - HOUR / 2);
    const early = remark({ created_at: NOW - 40 * HOUR });
    comment(early, "seen", NOW - 40 * HOUR); // seen long ago: not today's
    comment(early, "seen", NOW - HOUR); // a second person today: still not its first
    const unseen = remark({ created_at: NOW - 3 * HOUR });
    comment(unseen, "seen", NOW - HOUR, "R");
    // fixed
    const fixed = remark({ created_at: NOW - 5 * HOUR, status: "accepted" });
    comment(fixed, "fixed", NOW - 4 * HOUR);
    comment(fixed, "fixed", NOW - 3 * HOUR);
    // floor-only remarks: a number, and their answers are not read
    const floor = remark({ floor_only: true, created_at: NOW - HOUR });
    remark({ floor_only: true, created_at: WINDOW - 60_000 }); // outside the window
    remark({ floor_only: true, deleted_at: NOW });
    comment(floor, "seen", NOW - 30 * 60_000);
    comment(floor, "fixed", NOW - 20 * 60_000);
    // quick fixes: closed in the window, live, this site; labour rows live only
    const quick = (extra: Record<string, unknown>, at = site) =>
      store.editable("work_order", {
        site_id: at,
        title: "Quick fix",
        status: "done",
        quick_fix: true,
        closed_at: NOW - HOUR,
        ...extra,
      });
    const q1 = quick({});
    const q2 = quick({ closed_at: NOW - 3 * HOUR });
    quick({ closed_at: WINDOW - 60_000 }); // before the window
    quick({ deleted_at: NOW });
    const q3 = quick({}, other);
    const plainDone = store.editable("work_order", {
      site_id: site,
      title: "Done",
      status: "done",
      closed_at: NOW - HOUR,
    });
    const labour = (work_order_id: string, minutes: number, retracted: string | null = null) =>
      store.row("labor_entry", { work_order_id, minutes, at: NOW - HOUR }, retracted);
    labour(q1, 15);
    labour(q2, 30);
    labour(q2, 60, "R");
    labour(q3, 99);
    labour(plainDone, 45);

    const counts = digestCounts(site, NOW, DATE, ZONE, store.ctx());
    expect(counts).toMatchObject({
      remarks_new: 4, // sent, in-window, unseen, fixed (early is 40 h old, floor-only apart)
      remarks_seen: 1, // `sent`
      remarks_fixed: 1,
      quick_fixes: 2,
      quick_fix_minutes: 45,
      floor_remarks: 1,
      new_requests: 1,
    });
    // a day with only a quick fix is not a zero day
    const lone = plant();
    lone.store.editable("work_order", {
      site_id: lone.site,
      title: "Q",
      status: "done",
      quick_fix: true,
      closed_at: NOW - HOUR,
    });
    person(lone.store, "Mia", { [lone.site]: "manager" });
    expect(digestDrafts(lone.site, NOW, DATE, lone.store.ctx())).toHaveLength(1);
    // the digest carries numbers only: no word of any remark is in a draft
    person(store, "Mia", { [site]: "manager" });
    const drafts = digestDrafts(site, NOW, DATE, store.ctx());
    expect(JSON.stringify(drafts)).not.toContain("secret");
    expect(JSON.stringify(drafts)).not.toContain("Secret");
  });

  it("contracts §170.5: the operators' checks since yesterday 07:00 and their No answers; a taken-back check, a retract row and another site's are not counted", () => {
    const { store, site, other } = plant();
    const WINDOW = NOW - 25 * HOUR; // yesterday 07:00 site time
    const answers = (...passes: boolean[]) =>
      passes.map((pass, i) => ({ item_id: `i${i}`, label: `Item ${i}`, kind: "pass_fail", pass }));
    const check = (
      at: number,
      passes: boolean[],
      extra: Record<string, unknown> = {},
      retracted: string | null = null,
      site_id = site,
    ) =>
      store.row(
        "inspection",
        {
          site_id,
          asset_id: "A",
          title: "Start-up",
          version: 1,
          answers: answers(...passes),
          at,
          ...extra,
        },
        retracted,
      );
    check(NOW - HOUR, [true, false, false]); // 2 No
    check(NOW - 3 * HOUR, [false]); // 1 No
    check(WINDOW + 60_000, [true, true]); // 07:01 yesterday: in, all Yes
    check(WINDOW - 60_000, [false, false]); // 06:59 yesterday: out
    check(NOW - HOUR, [false], {}, "R"); // taken back
    const target = check(NOW - 2 * HOUR, [false]);
    check(NOW - 2 * HOUR, [false], { retracts: target }); // a retract row is no check
    check(NOW - HOUR, [false, false], {}, null, other); // another site's
    // a malformed answers column counts the check, no No
    check(NOW - HOUR, [], { answers: "broken" });
    const counts = digestCounts(site, NOW, DATE, ZONE, store.ctx());
    // 2 + 1 + all Yes + the target of the retract row (it is live on the authority: its mark
    // is what `retracted_by` says) + the retract row itself is skipped + the broken one
    expect(counts).toMatchObject({ checks: 5, checks_no: 4 });

    // a day with only a check is not a zero day, and the draft carries numbers only
    const lone = plant();
    lone.store.row("inspection", {
      site_id: lone.site,
      asset_id: "A",
      title: "Secret check title",
      version: 1,
      answers: answers(false),
      at: NOW - HOUR,
    });
    const mia = person(lone.store, "Mia", { [lone.site]: "manager" });
    const drafts = digestDrafts(lone.site, NOW, DATE, lone.store.ctx());
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.person_id).toBe(mia);
    expect(drafts[0]?.params).toMatchObject({ checks: 1, checks_no: 1 });
    expect(JSON.stringify(drafts)).not.toContain("Secret");
  });

  it("contracts §171.5: the checks asked by moment since yesterday 07:00 — on time, missed, still within their minutes; what the phones do not count is not counted here", () => {
    const { store, site, other } = plant();
    const MIN = 60_000;
    const checkOf = (siteId: string, moments: string[], extra: Record<string, unknown> = {}) =>
      store.editable("procedure", {
        site_id: siteId,
        title: "Start-up check",
        checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
        active: true,
        operator_check: true,
        check_when: { moments, since: NOW - 10 * 24 * HOUR, missed_min: 30 },
        ...extra,
      });
    const machine = (siteId: string, procedure: string, extra: Record<string, unknown> = {}) =>
      store.editable("asset", {
        site_id: siteId,
        name: "Press",
        status: "operational",
        check_procedure_id: procedure,
        ...extra,
      });
    const washdown = (asset: string, at: number, retracted: string | null = null) =>
      store.row(
        "comment",
        { entity: "asset", entity_id: asset, kind: "washdown", body: "Washdown done", by: "P", at },
        retracted,
      );
    const checkAt = (asset: string, at: number, siteId = site) =>
      store.row("inspection", {
        site_id: siteId,
        asset_id: asset,
        title: "Start-up check",
        version: 1,
        answers: [{ item_id: "g", label: "Guard intact?", kind: "pass_fail", pass: true }],
        at,
      });
    const press = machine(site, checkOf(site, ["washdown_done"]));
    washdown(press, NOW - 5 * HOUR); // answered at +10 min: on time
    checkAt(press, NOW - 5 * HOUR + 10 * MIN);
    washdown(press, NOW - 3 * HOUR); // N is 30: by NOW − 2.5 h; the check below is 30 min late → missed
    washdown(press, NOW - 4 * HOUR); // no check in its half hour → missed
    checkAt(press, NOW - 2 * HOUR); // a late check clears the scan, not the verdict
    washdown(press, NOW - 10 * MIN); // within its 30 minutes, no check yet: asked, neither
    washdown(press, NOW - 2 * HOUR, "R"); // taken back (the mark): nothing
    const gone = washdown(press, NOW - 90 * MIN);
    store.row("comment", {
      entity: "asset",
      entity_id: press,
      kind: "washdown",
      body: "Washdown done",
      by: "P",
      at: NOW - 80 * MIN,
      retracts: gone,
    }); // the retract row and its target (by the row's name) are no washdown
    washdown(press, NOW - 30 * HOUR); // before yesterday 07:00: not in the window
    // the others' do not count: another site's machine, a machine whose check asks at no moment, a
    // retired machine, a procedure that is not switched to Operator check, one with nothing to answer
    washdown(machine(other, checkOf(other, ["washdown_done"])), NOW - 3 * HOUR);
    washdown(machine(site, checkOf(site, [], { check_when: null })), NOW - 3 * HOUR);
    washdown(
      machine(site, checkOf(site, ["washdown_done"]), { status: "retired" }),
      NOW - 3 * HOUR,
    );
    washdown(
      machine(site, checkOf(site, ["washdown_done"], { operator_check: false })),
      NOW - 3 * HOUR,
    );
    washdown(
      machine(site, checkOf(site, ["washdown_done"], { checklist: { version: 1, items: [] } })),
      NOW - 3 * HOUR,
    );
    const counts = digestCounts(site, NOW, DATE, ZONE, store.ctx());
    // asked: 5 h, 4 h, 3 h, 10 min (the 2 h one is taken back, the 90 min one retracted, the 30 h
    // one is before the window); on time: 5 h; missed: 4 h and 3 h; pending: 10 min
    expect(counts).toMatchObject({ checks_asked: 4, checks_missed: 2 });
  });

  it("contracts §172.1 c: a washdown run is no check — not counted in Checks, answers no moment; a check does", () => {
    const { store, site } = plant();
    const MIN = 60_000;
    const procedure = store.editable("procedure", {
      site_id: site,
      title: "Start-up check",
      checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
      active: true,
      operator_check: true,
      check_when: { moments: ["washdown_done"], since: NOW - 10 * 24 * HOUR, missed_min: 30 },
    });
    const press = store.editable("asset", {
      site_id: site,
      name: "Press",
      status: "operational",
      check_procedure_id: procedure,
    });
    const answers = [
      { item_id: "g", label: "Guard intact?", kind: "pass_fail", pass: false },
      { item_id: "h", label: "Covers closed?", kind: "pass_fail", pass: true },
    ];
    // the washdown at NOW − 3 h with its run 1 ms earlier, as Done writes them
    store.row("comment", {
      entity: "asset",
      entity_id: press,
      kind: "washdown",
      body: "Washdown done",
      by: "P",
      at: NOW - 3 * HOUR,
    });
    const run = (at: number, extra: Record<string, unknown> = {}) =>
      store.row("inspection", {
        site_id: site,
        asset_id: press,
        title: "Washdown checklist",
        version: 1,
        answers,
        kind: "washdown",
        at,
        ...extra,
      });
    run(NOW - 3 * HOUR - 1);
    // a run ten minutes after the washdown: still no check for the moment, which is asked and missed
    run(NOW - 3 * HOUR + 10 * MIN);
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx())).toMatchObject({
      checks: 0,
      checks_no: 0,
      checks_asked: 1,
      checks_missed: 1,
    });
    // a check at the same minute is one: counted, with its No, and it answers the moment
    store.row("inspection", {
      site_id: site,
      asset_id: press,
      title: "Start-up check",
      version: 1,
      answers,
      at: NOW - 3 * HOUR + 10 * MIN,
    });
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx())).toMatchObject({
      checks: 1,
      checks_no: 1,
      checks_asked: 1,
      checks_missed: 0,
    });
    // a day with only a run is a zero day (its Nos are remarks, counted as remarks)
    const lone = plant();
    lone.store.row("inspection", {
      site_id: lone.site,
      asset_id: "A",
      title: "Washdown checklist",
      version: 1,
      answers,
      kind: "washdown",
      at: NOW - HOUR,
    });
    person(lone.store, "Mia", { [lone.site]: "manager" });
    expect(digestDrafts(lone.site, NOW, DATE, lone.store.ctx())).toEqual([]);
  });

  it("contracts §171.5: shift moments use the site's shifts and zone; a long stop moves a moment to its end", () => {
    const { store, site } = plant();
    const MIN = 60_000;
    const procedure = store.editable("procedure", {
      site_id: site,
      title: "Start-up check",
      checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
      active: true,
      operator_check: true,
      check_when: { moments: ["shift_start", "after_stop"], since: NOW - 10 * 24 * HOUR },
    });
    const press = store.editable("asset", {
      site_id: site,
      name: "Press",
      status: "operational",
      check_procedure_id: procedure,
    });
    // 07:00–15:00 on weekdays in Los Angeles; the digest runs at 08:00 on Friday 2 Oct: the starts of
    // Thursday 1 Oct (14:00 UTC, exactly the window's start) and Friday 2 Oct (07:00 PDT) are in it
    store.editable("shift", {
      site_id: site,
      starts: "07:00",
      ends: "15:00",
      days: [1, 2, 3, 4, 5],
    });
    store.editable("shift", {
      site_id: site,
      starts: "07:00",
      ends: "15:00",
      days: [6],
      deleted_at: 1,
    });
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx())).toMatchObject({
      checks_asked: 2,
      checks_missed: 1, // Thursday's: its hour is over and nobody checked; today's is within its hour
    });
    // a check at 07:10 today answers today's start; Thursday's stays missed
    store.row("inspection", {
      site_id: site,
      asset_id: press,
      title: "Start-up check",
      version: 1,
      answers: [{ item_id: "g", pass: true }],
      at: NOW - 50 * MIN,
    });
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx())).toMatchObject({
      checks_asked: 2,
      checks_missed: 1,
    });
    // a long stop that ended at 05:30 asks at its end, answered from 04:30 and due by 06:30 (the 07:10
    // check is too late for it); a 10-minute stop asks nothing
    store.editable("downtime_event", {
      site_id: site,
      asset_id: press,
      started_at: NOW - 6 * HOUR,
      ended_at: NOW - 150 * MIN,
      reason: "breakdown",
    });
    store.editable("downtime_event", {
      site_id: site,
      asset_id: press,
      started_at: NOW - 20 * MIN,
      ended_at: NOW - 10 * MIN,
      reason: "other",
    });
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx())).toMatchObject({
      checks_asked: 3,
      checks_missed: 2,
    });
  });

  it("contracts §172.4: the washdowns since yesterday 7:00 are the site's live washdown comments, with a checklist or without; a run, a retracted comment or another site's is none", () => {
    const { store, site, other } = plant();
    const press = store.editable("asset", { site_id: site, name: "Press", status: "operational" });
    const filler = store.editable("asset", {
      site_id: site,
      name: "Filler",
      status: "operational",
    });
    const far = store.editable("asset", { site_id: other, name: "Far", status: "operational" });
    const gone = store.editable("asset", { site_id: site, name: "Gone", deleted_at: NOW });
    const washdown = (
      asset: string,
      at: number,
      extra: Record<string, unknown> = {},
      retracted_by: string | null = null,
    ) =>
      store.row(
        "comment",
        {
          entity: "asset",
          entity_id: asset,
          kind: "washdown",
          body: "Washdown done",
          by: "P",
          at,
          ...extra,
        },
        retracted_by,
      );
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx()).washdowns).toBe(0);
    washdown(press, NOW - 3 * HOUR);
    washdown(filler, NOW - 24 * HOUR); // yesterday 08:00: in the window
    washdown(press, NOW - 26 * HOUR); // yesterday 06:00: before it
    // not washdowns: a retracted comment (either sign), another kind or entity, another site's
    // machine, a deleted machine and one the store does not know
    washdown(press, NOW - 2 * HOUR, {}, "R");
    washdown(press, NOW - 2 * HOUR, { retracts: "comment-x" });
    washdown(press, NOW - 2 * HOUR, { kind: "seen" });
    washdown(press, NOW - 2 * HOUR, { entity: "request" });
    washdown(far, NOW - 2 * HOUR);
    washdown(gone, NOW - 2 * HOUR);
    washdown("NOPE", NOW - 2 * HOUR);
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx()).washdowns).toBe(2);
    // the other site counts its own, in its own window (Tokyo: yesterday 07:00 is 22:00 UTC the day before)
    const tokyoNow = NOW;
    expect(digestCounts(other, tokyoNow, "2026-10-03", "Asia/Tokyo", store.ctx()).washdowns).toBe(
      1,
    );
    // a run, whatever its Nos, is no washdown: its comment is (a machine with a checklist writes both)
    const answers = [{ item_id: "g", label: "Guards", kind: "pass_fail", pass: false }];
    const run = (at: number) =>
      store.row("inspection", {
        site_id: site,
        asset_id: press,
        title: "Washdown checklist",
        version: 1,
        answers,
        kind: "washdown",
        at,
      });
    run(NOW - HOUR);
    run(NOW - 30 * 60_000);
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx())).toMatchObject({
      washdowns: 2,
      checks: 0,
      checks_no: 0,
    });
    washdown(press, NOW - HOUR + 1); // the comment that goes with the first run
    expect(digestCounts(site, NOW, DATE, ZONE, store.ctx()).washdowns).toBe(3);
  });

  it("contracts §172.4: a day with only a washdown is not a zero day; the digest says it as one more param", () => {
    const { store, site } = plant();
    const press = store.editable("asset", { site_id: site, name: "Press", status: "operational" });
    const mia = person(store, "Mia", { [site]: "manager" });
    expect(digestDrafts(site, NOW, DATE, store.ctx())).toEqual([]);
    store.row("comment", {
      entity: "asset",
      entity_id: press,
      kind: "washdown",
      body: "Washdown done",
      by: "P",
      at: NOW - HOUR,
    });
    const drafts = digestDrafts(site, NOW, DATE, store.ctx());
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.person_id).toBe(mia);
    expect(drafts[0]?.params).toMatchObject({ washdowns: 1, open: 0, checks_asked: 0 });
    expect(Object.keys(drafts[0]?.params ?? {})).toHaveLength(23);
    expect(NotificationParamsSchema.safeParse(drafts[0]?.params).success).toBe(true);
  });

  it("contracts §171.5, §172.4: the digest carries three more params — 23 of the 24 — and a day with only a check asked is not a zero day", () => {
    const { store, site } = plant();
    const procedure = store.editable("procedure", {
      site_id: site,
      title: "Start-up check",
      checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
      active: true,
      operator_check: true,
      check_when: { moments: ["washdown_done"], since: NOW - 10 * 24 * HOUR },
    });
    const press = store.editable("asset", {
      site_id: site,
      name: "Press",
      status: "operational",
      check_procedure_id: procedure,
    });
    store.row("comment", {
      entity: "asset",
      entity_id: press,
      kind: "washdown",
      body: "Washdown done",
      by: "P",
      at: NOW - 3 * HOUR,
    });
    const mia = person(store, "Mia", { [site]: "manager" });
    const drafts = digestDrafts(site, NOW, DATE, store.ctx());
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.person_id).toBe(mia);
    expect(drafts[0]?.params).toMatchObject({ checks_asked: 1, checks_missed: 1 });
    // site, date and 21 counts, the washdowns among them (§172.4)
    expect(Object.keys(drafts[0]?.params ?? {})).toHaveLength(23);
    expect(Object.keys(drafts[0]?.params ?? {}).length).toBeLessThanOrEqual(
      NOTIFICATION_PARAMS_MAX,
    );
    expect(NotificationParamsSchema.safeParse(drafts[0]?.params).success).toBe(true);
  });

  it("a site whose counts are all zero sends nothing; a count makes one per lead", () => {
    const { store, site } = plant();
    const mia = person(store, "Mia", { [site]: "manager" });
    person(store, "Tom", { [site]: "technician" });
    expect(digestDrafts(site, NOW, DATE, store.ctx())).toEqual([]);

    store.editable("work_order", { site_id: site, title: "W", status: "open" });
    const drafts = digestDrafts(site, NOW, DATE, store.ctx());
    expect(drafts).toHaveLength(1);
    const ids = digestIds(site, DATE, mia);
    expect(drafts[0]).toEqual({
      id: ids.notification,
      op_id: ids.op,
      person_id: mia,
      kind: "daily_digest",
      entity: "site",
      entity_id: site,
      params: {
        site: "Plant 1",
        date: DATE,
        open: 1,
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
      },
    });
    // the authority takes the draft: the digest is the widest notification (contracts §169.3)
    expect(NotificationParamsSchema.safeParse(drafts[0]?.params).success).toBe(true);
    // the same ids every time, another day another id; an existing row is left out
    expect(digestIds(site, DATE, mia)).toEqual(ids);
    expect(digestIds(site, "2026-10-03", mia).notification).not.toBe(ids.notification);
    expect(digestIds(site, DATE, mia).notification).not.toBe(ids.op);
    store.editable("notification", { person_id: mia, kind: "daily_digest" }, ids.notification);
    expect(digestDrafts(site, NOW, DATE, store.ctx())).toEqual([]);
  });

  it("goes to the people whose role at that site is manager or admin (property, roleAt)", () => {
    const roleOrNone = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
    fc.assert(
      fc.property(
        fc.array(fc.tuple(roleOrNone, roleOrNone, fc.boolean()), { minLength: 1, maxLength: 6 }),
        (people) => {
          const { store, site, other } = plant();
          store.editable("work_order", { site_id: site, title: "W", status: "open" });
          store.editable("work_order", { site_id: other, title: "W", status: "open" });
          const ids: string[] = [];
          people.forEach(([atSite, atOther, deleted], i) => {
            const roles: Record<string, Role> = {};
            if (atSite) roles[site] = atSite;
            if (atOther) roles[other] = atOther;
            const id = person(store, `P${i}`, roles);
            if (deleted) {
              const p = store.ctx().get("person", id);
              if (p?.cls === "editable") p.fields.deleted_at = 1;
            }
            ids.push(id);
          });
          const ctx = store.ctx();
          for (const s of [site, other]) {
            const date = siteClock(NOW, s === site ? ZONE : "Asia/Tokyo").date;
            const got = digestDrafts(s, NOW, date, ctx)
              .map((d) => d.person_id)
              .sort();
            const expected = ids
              .filter((id) => {
                const p = ctx.get("person", id);
                if (p?.cls !== "editable" || p.fields.deleted_at) return false;
                const actor: Actor | null = actorOf(ctx, id);
                const role = actor ? roleAt(actor, s) : null;
                return role === "manager" || role === "admin";
              })
              .sort();
            expect(got).toEqual(expected);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("a manager on A and a technician on B gets A's digest only", () => {
    const { store, site, other } = plant();
    const mia = person(store, "Mia", { [site]: "manager", [other]: "technician" });
    const bea = person(store, "Bea", { [other]: "manager" });
    store.editable("work_order", { site_id: site, title: "W", status: "open" });
    store.editable("work_order", { site_id: other, title: "W", status: "open" });
    const ctx = store.ctx();
    expect(digestDrafts(site, NOW, DATE, ctx).map((d) => d.person_id)).toEqual([mia]);
    expect(digestDrafts(other, NOW, "2026-10-03", ctx).map((d) => d.person_id)).toEqual([bea]);
  });
});

describe("the digest's tails (contracts §110.6)", () => {
  it("vendor documents and tools overdue count; each 0 with its module off; alone they send a digest", () => {
    const { store, site, other } = plant();
    const mia = person(store, "Mia", { [site]: "manager" });
    tails(store, site, other);
    const counts = digestCounts(site, NOW, DATE, ZONE, store.ctx());
    expect([counts.vendor_docs_expiring, counts.tools_overdue, counts.open]).toEqual([1, 1, 0]);
    // the only non-zero counts are the new ones: the digest still goes out
    const drafts = digestDrafts(site, NOW, DATE, store.ctx());
    expect(drafts.map((d) => d.person_id)).toEqual([mia]);
    expect(drafts[0]?.params).toMatchObject({ vendor_docs_expiring: 1, tools_overdue: 1 });
    // the modules off (contracts §95): nothing counts, nothing is sent
    store.editable("org", { settings: { modules: { vendors: false, tools: false } } });
    const off = digestCounts(site, NOW, DATE, ZONE, store.ctx());
    expect([off.vendor_docs_expiring, off.tools_overdue]).toEqual([0, 0]);
    expect(digestDrafts(site, NOW, DATE, store.ctx())).toEqual([]);
  });
});
