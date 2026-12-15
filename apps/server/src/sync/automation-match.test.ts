// Contracts §119.2–119.4, §119.9–119.10: the pure matching — the stored rule parsed, each condition,
// the asset walk with a cycle, a shift across midnight and a clock change, the state and key of
// each wait, the steps of an episode — and two properties over random records.

import { AUTOMATION_TRIGGERS, AUTOMATION_WAIT_KINDS, type AutomationAction } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ASSET_WALK_MAX,
  armsFor,
  assetUnder,
  failedCondition,
  lastStep,
  matchEvent,
  nextShiftStart,
  nextStep,
  type Rule,
  ruleOfRow,
  shiftRunningAt,
  stateKeyOf,
  stepTime,
  subjectOf,
  waitInfo,
} from "./automation-match.ts";
import {
  ASSET,
  actionsFor,
  CAT,
  editable,
  reqState,
  ruleOf,
  ruleRow,
  SITE,
  SITE2,
  stamp,
  stopState,
  TOM,
  WO,
  world,
  woState,
} from "./automation-testkit.ts";
import type { WebhookEvent } from "./webhook-events.ts";

const MIN = 60_000;
const Z = "America/Chicago";
const at = (iso: string): number => Date.parse(iso);

describe("ruleOfRow (the stored rule is trusted only when it parses and fits its trigger)", () => {
  it("accepts a valid row of every trigger, one for each action it allows", () => {
    for (const s of AUTOMATION_TRIGGERS) {
      const actions = actionsFor(s.kind, s.name);
      expect(actions.map((x) => x.type)).toEqual(s.actions);
      for (const action of actions) {
        const rule = ruleOfRow(ruleRow(s.kind, s.name, { conditions: {}, actions: [action] }));
        expect(rule, `${s.kind} ${s.name} ${action.type}`).not.toBeNull();
        expect(rule?.spec).toBe(s);
        expect(rule?.active).toBe(true);
      }
    }
  });

  it("does not run a rule whose trigger, JSON, condition or action the catalog does not allow", () => {
    const bad = (row: ReturnType<typeof ruleRow>) => ruleOfRow(row) === null;
    expect(bad(ruleRow("event", "asset.created"))).toBe(true);
    expect(bad(ruleRow("event", "request.new"))).toBe(true); // a wait's name as an event
    expect(bad(ruleRow("wait", "request.created"))).toBe(true);
    expect(bad({ ...ruleRow("event", "request.created"), conditions: "{not json" })).toBe(true);
    expect(bad({ ...ruleRow("event", "request.created"), actions: "[]" })).toBe(true);
    // a condition the trigger does not offer (a status on a creation), an action it does not allow
    expect(bad(ruleRow("event", "request.created", { conditions: { statuses: ["done"] } }))).toBe(
      true,
    );
    expect(
      bad(ruleRow("event", "request.created", { conditions: { downtime_reasons: ["other"] } })),
    ).toBe(true);
    expect(
      bad(
        ruleRow("event", "request.created", {
          actions: [{ type: "assign", to: { person_id: TOM } }],
        }),
      ),
    ).toBe(true);
    // the same action type twice (but notify may repeat)
    const raise = { type: "raise_priority", priority: "high" } as const;
    expect(bad(ruleRow("event", "request.created", { actions: [raise, raise] }))).toBe(true);
    const tell: AutomationAction = { type: "notify", to: [{ role: "site_managers" }], note: null };
    expect(bad(ruleRow("event", "request.created", { actions: [tell, tell] }))).toBe(false);
    // an action of a kind that does not exist (what a rule may never do)
    expect(
      bad({
        ...ruleRow("event", "request.created"),
        actions: '[{"type":"set_status","status":"done"}]',
      }),
    ).toBe(true);
  });

  it("a wait needs its minutes: after 5–43 200, repeats 1–10 with an interval, 0 without", () => {
    const wait = (over: object) => ruleOfRow(ruleRow("wait", "request.new", over as never));
    expect(wait({})).not.toBeNull();
    expect(wait({ after_min: null })).toBeNull();
    expect(wait({ after_min: 4 })).toBeNull();
    expect(wait({ after_min: 43_201 })).toBeNull();
    expect(wait({ repeat_min: 30, repeat_max: 2 })).not.toBeNull();
    expect(wait({ repeat_min: 30, repeat_max: 0 })).toBeNull();
    expect(wait({ repeat_min: null, repeat_max: 1 })).toBeNull();
    expect(wait({ repeat_min: 4, repeat_max: 1 })).toBeNull();
    expect(wait({ repeat_min: 30, repeat_max: 11 })).toBeNull();
    // an event rule keeps no minutes whatever the row says
    const event = ruleOfRow({
      ...ruleRow("event", "request.created"),
      after_min: 30,
      repeat_min: 5,
      repeat_max: 3,
    });
    expect(event?.after_min).toBeNull();
    expect(event?.repeat_min).toBeNull();
    expect(event?.repeat_max).toBe(0);
  });
});

describe("conditions (119.4)", () => {
  const w = world([
    woState({ category_id: CAT, asset_id: ASSET, type: "corrective", priority: "high" }),
  ]);
  const subject = subjectOf(w.state, "work_order", WO);
  if (!subject) throw new Error("no subject");
  const rule = (over: object, site: string | null = SITE): Rule =>
    ruleOf("event", "work_order.created", { site_id: site, conditions: over });
  const failed = (conditions: object, site: string | null = SITE) =>
    failedCondition(w.state, rule(conditions, site), subject);

  it("an organization-wide rule works only where its owner has a role: owner_scope, after the site and before the rest", () => {
    const hasRole = (site: string) => site === SITE;
    const org = rule({ priorities: ["low"] }, null); // would also fail `priorities`
    const at = (site: string | null, scope?: (s: string) => boolean) =>
      failedCondition(
        w.state,
        org,
        { ...subject, site_id: site },
        scope ? { ownerScope: hasRole } : {},
      );
    expect(at(SITE, hasRole)).toBe("priorities");
    expect(at(SITE2, hasRole)).toBe("owner_scope");
    expect(at(null, hasRole)).toBe("priorities"); // a record without a site is not judged by it
    expect(at(SITE2)).toBe("priorities"); // no scope given: not judged
    // a rule of one site is judged by its site; its owner's scope is not asked
    expect(
      failedCondition(
        w.state,
        rule({}),
        { ...subject, site_id: SITE2 },
        { ownerScope: () => true },
      ),
    ).toBe("site");
    expect(failedCondition(w.state, rule({}), subject, { ownerScope: () => false })).toBeNull();
  });

  it("an empty condition set and empty lists hold; the rule's site must be the record's", () => {
    expect(failed({})).toBeNull();
    expect(failed({ asset_ids: [], category_ids: [], priorities: [], wo_types: [] })).toBeNull();
    expect(failed({}, null)).toBeNull();
    expect(failed({}, SITE2)).toBe("site");
  });

  it("each list condition must hold, and all of them together", () => {
    expect(failed({ asset_ids: [ASSET] })).toBeNull();
    expect(failed({ asset_ids: ["01K0000000000000000000ZZZZ"] })).toBe("asset_ids");
    expect(failed({ category_ids: [CAT] })).toBeNull();
    expect(failed({ category_ids: ["01K0000000000000000000ZZZZ"] })).toBe("category_ids");
    expect(failed({ priorities: ["high", "critical"] })).toBeNull();
    expect(failed({ priorities: ["low"] })).toBe("priorities");
    expect(failed({ wo_types: ["corrective"] })).toBeNull();
    expect(failed({ wo_types: ["preventive"] })).toBe("wo_types");
    expect(failed({ asset_ids: [ASSET], priorities: ["high"], wo_types: ["preventive"] })).toBe(
      "wo_types",
    );
    expect(
      failed({ asset_ids: [ASSET], priorities: ["high"], wo_types: ["corrective"] }),
    ).toBeNull();
  });

  it("a record without the field fails a condition on it, but a column's default stands for a field a record never had", () => {
    const bare = world([woState({ priority: undefined })]);
    const s = subjectOf(bare.state, "work_order", WO);
    if (!s) throw new Error("no subject");
    const r = (c: object) => failedCondition(bare.state, rule(c), s);
    expect(r({ asset_ids: [ASSET] })).toBe("asset_ids");
    expect(r({ category_ids: [CAT] })).toBe("category_ids");
    // the schema's default priority is medium: a work order made without one is a medium one
    expect(r({ priorities: ["medium"] })).toBeNull();
    expect(r({ priorities: ["high"] })).toBe("priorities");
    expect(r({ wo_types: ["corrective"] })).toBeNull();
  });

  it("statuses compare the new status of a status change; downtime reasons the stop's reason", () => {
    const changed = ruleOf("event", "work_order.status_changed", {
      conditions: { statuses: ["done"] },
    });
    expect(failedCondition(w.state, changed, subject, { newStatus: "done" })).toBeNull();
    expect(failedCondition(w.state, changed, subject, { newStatus: "on_hold" })).toBe("statuses");
    expect(failedCondition(w.state, changed, subject, {})).toBe("statuses");
    // a run's last look judges the record, not the event: the new status is not asked again (119.11)
    expect(failedCondition(w.state, changed, subject, { recheck: true })).toBeNull();
    const stops = world([stopState({ reason: "changeover" })]);
    const stop = subjectOf(stops.state, "downtime_event", "01K00000000000000000000D01");
    if (!stop) throw new Error("no stop");
    const started = (c: object) =>
      failedCondition(stops.state, ruleOf("event", "downtime.started", { conditions: c }), stop);
    expect(started({ downtime_reasons: ["changeover", "planned"] })).toBeNull();
    expect(started({ downtime_reasons: ["breakdown"] })).toBe("downtime_reasons");
    expect(started({ asset_ids: [ASSET] })).toBeNull();
  });

  it("a stop with no reason is `unspecified` for the rules (contracts §144)", () => {
    const bare = world([stopState({ reason: undefined })]);
    const stop = subjectOf(bare.state, "downtime_event", "01K00000000000000000000D01");
    if (!stop) throw new Error("no stop");
    const started = (c: object) =>
      failedCondition(bare.state, ruleOf("event", "downtime.started", { conditions: c }), stop);
    expect(started({ downtime_reasons: ["unspecified"] })).toBeNull();
    expect(started({ downtime_reasons: ["breakdown"] })).toBe("downtime_reasons");
  });

  it("a part's site is the event's: an org-wide part has none of its own", () => {
    const parts = world([
      editable("part", "01K00000000000000000000X01", {
        name: "Belt",
        code: "P-1",
        category_id: CAT,
      }),
    ]);
    const own = subjectOf(parts.state, "part", "01K00000000000000000000X01");
    const atSite = subjectOf(parts.state, "part", "01K00000000000000000000X01", SITE);
    if (!own || !atSite) throw new Error("no part");
    const r = ruleOf("event", "part.below_min", { conditions: { category_ids: [CAT] } });
    expect(own.site_id).toBeNull();
    expect(failedCondition(parts.state, r, own)).toBe("site");
    expect(failedCondition(parts.state, r, atSite)).toBeNull();
    expect(
      failedCondition(parts.state, ruleOf("event", "part.below_min", { site_id: null }), own),
    ).toBeNull();
  });

  it("a deleted, unknown or appended record has no subject", () => {
    const gone = world([woState({ deleted_at: 5 })]);
    expect(subjectOf(gone.state, "work_order", WO)).toBeNull();
    expect(subjectOf(gone.state, "work_order", "01K0000000000000000000ZZZZ")).toBeNull();
  });
});

describe("the asset walk (119.4)", () => {
  const chain = (n: number, extra: Array<[string, string | null]> = []) => {
    // a0 <- a1 <- … : a(i) has parent a(i+1)
    const states = Array.from({ length: n }, (_, i) =>
      editable("asset", `A${i}`, { site_id: SITE, parent_id: i + 1 < n ? `A${i + 1}` : null }),
    );
    for (const [id, parent] of extra) states.push(editable("asset", id, { parent_id: parent }));
    return world(states).state;
  };

  it("matches the asset itself or anything above it", () => {
    const s = chain(4);
    expect(assetUnder(s, "A0", new Set(["A0"]))).toBe(true);
    expect(assetUnder(s, "A0", new Set(["A3"]))).toBe(true);
    expect(assetUnder(s, "A3", new Set(["A0"]))).toBe(false);
    expect(assetUnder(s, null, new Set(["A0"]))).toBe(false);
    expect(assetUnder(s, "A0", new Set())).toBe(false);
  });

  it("walks at most 32 steps up", () => {
    const s = chain(60);
    expect(ASSET_WALK_MAX).toBe(32);
    expect(assetUnder(s, "A0", new Set(["A32"]))).toBe(true);
    expect(assetUnder(s, "A0", new Set(["A33"]))).toBe(false);
  });

  it("a cycle stops the walk and an unknown asset ends it", () => {
    const s = chain(0, [
      ["C1", "C2"],
      ["C2", "C3"],
      ["C3", "C1"],
    ]);
    expect(assetUnder(s, "C1", new Set(["NOPE"]))).toBe(false);
    expect(assetUnder(s, "C1", new Set(["C3"]))).toBe(true);
    expect(assetUnder(s, "MISSING", new Set(["C1"]))).toBe(false);
    const self = chain(0, [["S1", "S1"]]);
    expect(assetUnder(self, "S1", new Set(["X"]))).toBe(false);
  });

  it("a record with no asset fails an asset condition", () => {
    const w = world([woState({ asset_id: null })]);
    const sub = subjectOf(w.state, "work_order", WO);
    if (!sub) throw new Error("no subject");
    expect(
      failedCondition(
        w.state,
        ruleOf("event", "work_order.created", { conditions: { asset_ids: [ASSET] } }),
        sub,
      ),
    ).toBe("asset_ids");
  });
});

describe("shiftRunningAt and nextShiftStart (119.4, 119.10)", () => {
  const day = { starts: "07:00", ends: "15:30", days: [1, 2, 3, 4, 5] };
  const night = { starts: "22:00", ends: "06:00", days: [1, 2, 3, 4, 5] };
  // 2026-10-05 is a Monday; Chicago is on CDT (UTC-5) until 2026-11-01.

  it("a day shift covers its hours on its days only", () => {
    expect(shiftRunningAt(day, at("2026-10-05T11:59:00Z"), Z)).toBe(false); // 06:59
    expect(shiftRunningAt(day, at("2026-10-05T12:00:00Z"), Z)).toBe(true); // 07:00
    expect(shiftRunningAt(day, at("2026-10-05T20:29:00Z"), Z)).toBe(true); // 15:29
    expect(shiftRunningAt(day, at("2026-10-05T20:30:00Z"), Z)).toBe(false); // 15:30
    expect(shiftRunningAt(day, at("2026-10-10T15:00:00Z"), Z)).toBe(false); // Saturday
  });

  it("a night shift runs across midnight: last evening's run covers this morning", () => {
    expect(shiftRunningAt(night, at("2026-10-06T02:59:00Z"), Z)).toBe(false); // Mon 21:59
    expect(shiftRunningAt(night, at("2026-10-06T03:00:00Z"), Z)).toBe(true); // Mon 22:00
    expect(shiftRunningAt(night, at("2026-10-06T10:59:00Z"), Z)).toBe(true); // Tue 05:59, Monday's run
    expect(shiftRunningAt(night, at("2026-10-06T11:00:00Z"), Z)).toBe(false); // Tue 06:00
    // Friday's run reaches Saturday morning; Saturday's would start on a day the shift does not
    expect(shiftRunningAt(night, at("2026-10-10T08:00:00Z"), Z)).toBe(true); // Sat 03:00
    expect(shiftRunningAt(night, at("2026-10-11T03:00:00Z"), Z)).toBe(false); // Sat 22:00
    expect(shiftRunningAt(night, at("2026-10-11T08:00:00Z"), Z)).toBe(false); // Sun 03:00
    expect(shiftRunningAt(night, at("2026-10-12T08:00:00Z"), Z)).toBe(false); // Mon 03:00: Sunday's run does not exist
  });

  it("a night across a clock change is 7 or 9 real hours", () => {
    const every = { starts: "22:00", ends: "06:00", days: [1, 2, 3, 4, 5, 6, 7] };
    // spring forward 2026-03-08: Sat 22:00 CST (04:00Z) to Sun 06:00 CDT (11:00Z)
    expect(shiftRunningAt(every, at("2026-03-08T10:59:00Z"), Z)).toBe(true);
    expect(shiftRunningAt(every, at("2026-03-08T11:00:00Z"), Z)).toBe(false);
    // fall back 2026-11-01: Sat 22:00 CDT (03:00Z) to Sun 06:00 CST (12:00Z)
    expect(shiftRunningAt(every, at("2026-11-01T11:59:00Z"), Z)).toBe(true);
    expect(shiftRunningAt(every, at("2026-11-01T12:00:00Z"), Z)).toBe(false);
  });

  it("equal times are a 24-hour shift that reaches the next day", () => {
    const round = { starts: "08:00", ends: "08:00", days: [1] };
    expect(shiftRunningAt(round, at("2026-10-06T12:59:00Z"), Z)).toBe(true); // Tue 07:59, Monday's run
    expect(shiftRunningAt(round, at("2026-10-06T13:00:00Z"), Z)).toBe(false); // Tue 08:00
  });

  it("the next run starts within eight days, else none", () => {
    expect(nextShiftStart(day, at("2026-10-05T20:30:00Z"), Z)).toBe(at("2026-10-06T12:00:00Z"));
    expect(nextShiftStart(day, at("2026-10-09T21:00:00Z"), Z)).toBe(at("2026-10-12T12:00:00Z")); // Fri evening -> Mon
    expect(nextShiftStart(day, at("2026-10-05T11:00:00Z"), Z)).toBe(at("2026-10-05T12:00:00Z"));
    expect(
      nextShiftStart({ starts: "07:00", ends: "15:00", days: [] }, at("2026-10-05T11:00:00Z"), Z),
    ).toBeNull();
  });

  it("a shift the state does not know, or of another site, fails the condition", () => {
    const w = world([
      woState(),
      editable("shift", "01K00000000000000000000H01", { site_id: SITE, ...night }),
      editable("shift", "01K00000000000000000000H02", { site_id: SITE2, ...night }),
      editable("shift", "01K00000000000000000000H03", { site_id: SITE, ...night, deleted_at: 3 }),
    ]);
    const sub = subjectOf(w.state, "work_order", WO);
    if (!sub) throw new Error("no subject");
    const judge = (shift: string, when: string) =>
      failedCondition(
        w.state,
        ruleOf("event", "work_order.created", { conditions: { shift_id: shift } }),
        sub,
        {
          shift: { at: at(when) },
        },
      );
    expect(judge("01K00000000000000000000H01", "2026-10-06T04:00:00Z")).toBeNull();
    expect(judge("01K00000000000000000000H01", "2026-10-06T14:00:00Z")).toBe("shift_id");
    expect(judge("01K00000000000000000000H02", "2026-10-06T04:00:00Z")).toBe("shift_id");
    expect(judge("01K00000000000000000000H03", "2026-10-06T04:00:00Z")).toBe("shift_id");
    expect(judge("01K0000000000000000000ZZZZ", "2026-10-06T04:00:00Z")).toBe("shift_id");
    // the shift is not judged when the caller does not ask (a wait is armed regardless, 119.9)
    expect(
      failedCondition(
        w.state,
        ruleOf("event", "work_order.created", {
          conditions: { shift_id: "01K00000000000000000000H01" },
        }),
        sub,
      ),
    ).toBeNull();
  });
});

describe("events (119.7)", () => {
  const event = (over: Partial<WebhookEvent>): WebhookEvent => ({
    v: 1,
    id: "01K00000000000000000000E01",
    kind: "work_order.created",
    at: "2026-10-05T12:00:00.000Z",
    epoch: "01K00000000000000000000E02",
    seq: 5,
    site_id: SITE,
    entity: "work_order",
    actor: { id: TOM, name: "Tom", kind: "person" },
    record: { id: WO },
    changed: null,
    detail: null,
    people: {},
    url: null,
    ...over,
  });
  const w = world([woState({ priority: "high" })]);

  it("matches an event rule of the event's kind, on the record as it stands", () => {
    const now = at("2026-10-05T12:00:00Z");
    expect(matchEvent(w.state, ruleOf("event", "work_order.created"), event({}), now)).toEqual({
      ok: true,
      why: null,
    });
    expect(matchEvent(w.state, ruleOf("event", "work_order.done"), event({}), now)).toEqual({
      ok: false,
      why: "kind",
    });
    expect(matchEvent(w.state, ruleOf("wait", "work_order.unassigned"), event({}), now).why).toBe(
      "kind",
    );
    expect(
      matchEvent(
        w.state,
        ruleOf("event", "work_order.created", { conditions: { priorities: ["low"] } }),
        event({}),
        now,
      ),
    ).toEqual({ ok: false, why: "priorities" });
    expect(
      matchEvent(w.state, ruleOf("event", "work_order.created", { site_id: SITE2 }), event({}), now)
        .why,
    ).toBe("site");
    const gone = event({ record: { id: "01K0000000000000000000ZZZZ" } });
    expect(matchEvent(w.state, ruleOf("event", "work_order.created"), gone, now).why).toBe(
      "record",
    );
  });

  it("a status change is judged on its new status", () => {
    const changed = event({
      kind: "work_order.status_changed",
      changed: { status: ["open", "on_hold"] },
    });
    const rule = (statuses: string[]) =>
      ruleOf("event", "work_order.status_changed", { conditions: { statuses } });
    const now = at("2026-10-05T12:00:00Z");
    expect(matchEvent(w.state, rule(["on_hold"]), changed, now).ok).toBe(true);
    expect(matchEvent(w.state, rule(["done"]), changed, now).why).toBe("statuses");
  });

  it("a shift condition is judged at the moment of the event", () => {
    const sw = world([
      woState(),
      editable("shift", "01K00000000000000000000H01", {
        site_id: SITE,
        starts: "07:00",
        ends: "15:30",
        days: [1, 2, 3, 4, 5],
      }),
    ]);
    const rule = ruleOf("event", "work_order.created", {
      conditions: { shift_id: "01K00000000000000000000H01" },
    });
    expect(matchEvent(sw.state, rule, event({}), at("2026-10-05T13:00:00Z")).ok).toBe(true);
    expect(matchEvent(sw.state, rule, event({}), at("2026-10-05T22:00:00Z")).why).toBe("shift_id");
  });
});

describe("waits: state, key and start (119.3)", () => {
  const T = at("2026-10-05T12:00:00Z");
  const T2 = T + 5 * MIN;

  it("request.new, not_started, on_hold, purchase_order.submitted: the status and its clock", () => {
    const req = reqState(
      { status: "new" },
      { status: stamp("OP-STATUS", T), created_at: stamp("OP-CREATE", T - 1) },
    );
    expect(waitInfo("request.new", req)).toEqual({ key: "OP-STATUS", since: T });
    expect(
      waitInfo("request.new", { ...req, fields: { ...req.fields, status: "accepted" } }),
    ).toBeNull();
    const wo = woState({ status: "open" }, { status: stamp("OP-S", T) });
    expect(waitInfo("work_order.not_started", wo)).toEqual({ key: "OP-S", since: T });
    expect(waitInfo("work_order.on_hold", wo)).toBeNull();
    const hold = woState({ status: "on_hold" }, { status: stamp("OP-H", T2) });
    expect(waitInfo("work_order.on_hold", hold)).toEqual({ key: "OP-H", since: T2 });
    expect(waitInfo("work_order.not_started", hold)).toBeNull();
    const po = editable(
      "purchase_order",
      "01K00000000000000000000O01",
      { status: "submitted" },
      { status: stamp("OP-P", T) },
    );
    expect(waitInfo("purchase_order.submitted", po)).toEqual({ key: "OP-P", since: T });
    expect(
      waitInfo("purchase_order.submitted", { ...po, fields: { status: "approved" } }),
    ).toBeNull();
  });

  it("unassigned: open and no assignee, keyed by both clocks, since the later; a team alone is still unassigned", () => {
    const wo = woState(
      { status: "open", assignee_id: null, team_id: "01K00000000000000000000T01" },
      { status: stamp("OP-S", T), assignee_id: stamp("OP-A", T2) },
    );
    expect(waitInfo("work_order.unassigned", wo)).toEqual({ key: "OP-S|OP-A", since: T2 });
    expect(
      waitInfo(
        "work_order.unassigned",
        woState({ assignee_id: TOM }, { status: stamp("OP-S", T) }),
      ),
    ).toBeNull();
    expect(waitInfo("work_order.unassigned", woState({ status: "in_progress" }))).toBeNull();
    // an empty string is no assignee either
    expect(
      waitInfo("work_order.unassigned", woState({ assignee_id: "" }, { status: stamp("OP-S", T) }))
        ?.key,
    ).toBe(`OP-S|-`);
  });

  it("overdue: an open, started or held work order with a due date; since the due date itself, keyed by due_at's clock", () => {
    const due = T + 3 * MIN;
    for (const status of ["open", "in_progress", "on_hold"]) {
      expect(
        waitInfo(
          "work_order.overdue",
          woState({ status, due_at: due }, { due_at: stamp("OP-D", T) }),
        ),
      ).toEqual({
        key: "OP-D",
        since: due,
      });
    }
    expect(waitInfo("work_order.overdue", woState({ status: "done", due_at: due }))).toBeNull();
    expect(waitInfo("work_order.overdue", woState({ status: "open", due_at: null }))).toBeNull();
    // a status change inside the open states does not end the episode: the key is due_at's alone
    const a = waitInfo(
      "work_order.overdue",
      woState(
        { status: "open", due_at: due },
        { due_at: stamp("OP-D", T), status: stamp("S1", T) },
      ),
    );
    const b = waitInfo(
      "work_order.overdue",
      woState(
        { status: "in_progress", due_at: due },
        { due_at: stamp("OP-D", T), status: stamp("S2", T2) },
      ),
    );
    expect(a?.key).toBe(b?.key);
  });

  it("downtime.running: no end yet; a field without a clock reads the create's", () => {
    const stop = { ...stopState(), _clocks: { created_at: stamp("OP-C", T) } };
    expect(waitInfo("downtime.running", stop)).toEqual({ key: "OP-C", since: T });
    const ended = {
      ...stop,
      fields: { ...stop.fields, ended_at: T2 },
      _clocks: { ...stop._clocks, ended_at: stamp("OP-E", T2) },
    };
    expect(waitInfo("downtime.running", ended)).toBeNull();
    // the stop was reopened (ended_at back to null): a new episode with the new clock
    const reopened = {
      ...ended,
      fields: { ...ended.fields, ended_at: null },
      _clocks: { ...ended._clocks, ended_at: stamp("OP-R", T2 + MIN) },
    };
    expect(waitInfo("downtime.running", reopened)).toEqual({ key: "OP-R", since: T2 + MIN });
  });

  it("a same-value write changes the key (last-writer-wins stamps it anew); nothing else does", () => {
    const first = reqState({ status: "new", title: "Leak" }, { status: stamp("OP-1", T) });
    const sameValue = reqState({ status: "new", title: "Leak" }, { status: stamp("OP-2", T2) });
    const titleEdit = reqState(
      { status: "new", title: "Leak!" },
      { status: stamp("OP-1", T), title: stamp("OP-3", T2) },
    );
    expect(stateKeyOf("request.new", first)).toBe("OP-1");
    expect(stateKeyOf("request.new", sameValue)).toBe("OP-2");
    expect(stateKeyOf("request.new", titleEdit)).toBe("OP-1");
  });

  it("a deleted record, an unknown one and an appended row are in no state", () => {
    expect(waitInfo("request.new", undefined)).toBeNull();
    expect(waitInfo("request.new", reqState({ status: "new", deleted_at: 5 }))).toBeNull();
    expect(stateKeyOf("request.new", undefined)).toBeNull();
    expect(
      waitInfo("request.new", {
        cls: "row",
        entity: "request",
        entity_id: "x",
        op_id: "o",
        hlc: "h",
        actor_id: "a",
        fields: { status: "new" },
        retracted_by: null,
      }),
    ).toBeNull();
  });

  it("every wait kind of the catalog has a state function", () => {
    for (const wait of AUTOMATION_WAIT_KINDS) {
      expect(() => waitInfo(wait, undefined)).not.toThrow();
    }
  });
});

describe("the steps of an episode (119.3, 119.10)", () => {
  const rule = { after_min: 15, repeat_min: 30, repeat_max: 3 };
  const anchor = 1_000_000;

  it("fires at anchor + (after + step × repeat) minutes", () => {
    expect(stepTime(rule, anchor, 0)).toBe(anchor + 15 * MIN);
    expect(stepTime(rule, anchor, 1)).toBe(anchor + 45 * MIN);
    expect(stepTime(rule, anchor, 3)).toBe(anchor + 105 * MIN);
    expect(lastStep(rule)).toBe(3);
    expect(lastStep({ repeat_min: null, repeat_max: 0 })).toBe(0);
    expect(stepTime({ after_min: 5, repeat_min: null }, anchor, 0)).toBe(anchor + 5 * MIN);
  });

  it("the next step is the smallest later one whose time is after now; steps missed are skipped", () => {
    expect(nextStep(rule, anchor, 0, anchor + 15 * MIN)).toEqual({
      step: 1,
      at: anchor + 45 * MIN,
    });
    // the server was down through steps 1 and 2: the next one is 3, never a burst of three
    expect(nextStep(rule, anchor, 0, anchor + 80 * MIN)).toEqual({
      step: 3,
      at: anchor + 105 * MIN,
    });
    expect(nextStep(rule, anchor, 0, anchor + 105 * MIN)).toBeNull();
    expect(nextStep(rule, anchor, 3, anchor + 200 * MIN)).toBeNull();
    expect(
      nextStep({ after_min: 5, repeat_min: null, repeat_max: 0 }, anchor, 0, anchor + 5 * MIN),
    ).toBeNull();
  });

  it("a rule watches only what entered the state after it began (from now on)", () => {
    expect(armsFor({ active_since: 100 }, { key: "k", since: 100 })).toBe(true);
    expect(armsFor({ active_since: 100 }, { key: "k", since: 99 })).toBe(false);
  });
});

describe("properties", () => {
  it("asset walk: found exactly when a wanted id is within 32 steps above (random trees, cycles included)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -1, max: 40 }), { minLength: 1, maxLength: 41 }),
        fc.integer({ min: 0, max: 40 }),
        fc.array(fc.integer({ min: 0, max: 40 }), { maxLength: 4 }),
        (parents, start, wantedIdx) => {
          const states = parents.map((p, i) =>
            editable("asset", `N${i}`, {
              parent_id: p >= 0 && p < parents.length ? `N${p}` : null,
            }),
          );
          const s = world(states).state;
          const wanted = new Set(wantedIdx.map((i) => `N${i}`));
          // an independent walk
          let expected = false;
          const seen = new Set<number>();
          let cur: number | null = start;
          for (let step = 0; step <= 32 && cur !== null; step++) {
            if (wanted.has(`N${cur}`)) {
              expected = true;
              break;
            }
            if (seen.has(cur)) break;
            seen.add(cur);
            const p: number = cur < parents.length ? (parents[cur] as number) : -1;
            cur = p >= 0 && p < parents.length ? p : null;
          }
          expect(assetUnder(s, `N${start}`, wanted)).toBe(expected);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("steps: strictly increasing times after now, never past the last step, never a burst", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 5, max: 600 }),
        fc.option(fc.integer({ min: 5, max: 600 }), { nil: null }),
        fc.integer({ min: 1, max: 10 }),
        fc.array(fc.integer({ min: 0, max: 400_000 }), { minLength: 1, maxLength: 12 }),
        (after, repeat, times, jumps) => {
          const r = {
            after_min: after,
            repeat_min: repeat,
            repeat_max: repeat === null ? 0 : times,
          };
          // The clock only moves forward; at each wake-up the due step fires and the next is chosen.
          let fired = 0;
          let lastAt = stepTime(r, 0, 0);
          let now = lastAt;
          let firings = 1;
          for (const jump of jumps) {
            now += jump * MIN;
            const next = nextStep(r, 0, fired, now);
            if (!next) break;
            expect(next.at).toBeGreaterThan(now);
            expect(next.at).toBeGreaterThan(lastAt);
            expect(next.step).toBeGreaterThan(fired);
            expect(next.step).toBeLessThanOrEqual(lastStep(r));
            // the step is the smallest one in the future: the one before it is not
            if (next.step - 1 > fired)
              expect(stepTime(r, 0, next.step - 1)).toBeLessThanOrEqual(now);
            fired = next.step;
            lastAt = next.at;
            now = next.at;
            firings += 1;
          }
          expect(firings).toBeLessThanOrEqual(lastStep(r) + 1);
        },
      ),
      { numRuns: 300 },
    );
  });
});
