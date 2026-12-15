// Contracts §25: the rules as pure functions over a small in-memory state — the PM kind (track P's
// generated work orders carry `source_pm_id`), people who are gone, the fixed overdue ids, the
// site clock, and two properties: the actor is never told, and nobody is told twice.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isUlid, mentionMarkup, NOTIFICATION_KINDS } from "@lkup/schema";
import type { AcceptedOp, EditableState, EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  actorOf,
  KIND_SOURCES,
  mentionIds,
  NOTIFY_SOURCES,
  orgAdmins,
  overdueDrafts,
  overdueNotificationId,
  pendingDeviceDrafts,
  pendingDeviceIds,
  type RuleContext,
  rulesFor,
  siteClock,
  siteLeads,
} from "./notify-rules.ts";

const SYSTEM = "00000000000000000000000000";
const SITE = "01K00000000000000000000S01";
const TOM = "01K00000000000000000000P01";
const MIA = "01K00000000000000000000P02";
const ADA = "01K00000000000000000000P03";
const GONE = "01K00000000000000000000P04";
const WO = "01K00000000000000000000W01";
const PEOPLE = [TOM, MIA, ADA, GONE];

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

function world(extra: EntityState[] = []): RuleContext & { states: EntityState[] } {
  const states: EntityState[] = [
    editable("site", SITE, { name: "Main", timezone: "America/Chicago" }),
    editable("person", TOM, { name: "Tom" }),
    editable("person", MIA, { name: "Mia" }),
    editable("person", ADA, { name: "Ada" }),
    editable("person", GONE, { name: "Gone", deleted_at: 1 }),
    editable("membership", "01K000000000000000000000M1", {
      person_id: MIA,
      site_id: SITE,
      role: "manager",
    }),
    editable("membership", "01K000000000000000000000M2", {
      person_id: ADA,
      site_id: SITE,
      role: "admin",
    }),
    editable("membership", "01K000000000000000000000M3", {
      person_id: TOM,
      site_id: SITE,
      role: "technician",
    }),
    editable("membership", "01K000000000000000000000M4", {
      person_id: GONE,
      site_id: SITE,
      role: "manager",
    }),
    ...extra,
  ];
  return {
    states,
    get: (entity, id) => states.find((s) => s.entity === entity && s.entity_id === id),
    scan: (entity) => states.filter((s) => s.entity === entity),
    creatorOf: () => MIA,
    systemActorId: SYSTEM,
  };
}

function op(
  entity: string,
  kind: AcceptedOp["kind"],
  actor: string,
  payload: Record<string, unknown>,
  entityId = WO,
): AcceptedOp {
  return {
    op_id: "01K00000000000000000000OP1",
    hlc: "x",
    node_id: "01K00000000000000000000N01",
    actor_id: actor,
    entity,
    entity_id: entityId,
    kind,
    payload,
    schema_v: 1,
    sig: "",
    epoch_id: "01K00000000000000000000E01",
    server_seq: 1,
    content_hash: "h",
    result: { status: "accepted" },
  };
}

const wo = (fields: Record<string, unknown>) =>
  editable("work_order", WO, { site_id: SITE, number: "WO-7", title: "Grease", ...fields });

describe("rulesFor", () => {
  it("a generated PM work order tells its assignee pm_generated instead of wo_assigned", () => {
    const ctx = world([
      wo({ assignee_id: TOM, due_at: 1_000, source_pm_id: "01K0000000000000000000PM01" }),
    ]);
    const drafts = rulesFor(
      op("work_order", "create", SYSTEM, { source_pm_id: "01K0000000000000000000PM01" }),
      undefined,
      ctx,
    );
    expect(drafts).toEqual([
      {
        person_id: TOM,
        kind: "pm_generated",
        entity: "work_order",
        entity_id: WO,
        params: { number: "WO-7", title: "Grease", due_at: 1_000 },
      },
    ]);
  });

  it("a new helper is told wo_assigned with who added them; those already helping, the removed and the actor are not (contracts §40)", () => {
    // Mia adds Tom and Ada as helpers; Tom was already on the list.
    const ctx = world([wo({ assignee_id: null, helper_ids: [TOM, ADA] })]);
    const drafts = rulesFor(
      op("work_order", "update", MIA, { helper_ids: [TOM, ADA] }),
      { assignee_id: null, helper_ids: [TOM, GONE] },
      ctx,
    );
    expect(drafts).toEqual([
      {
        person_id: ADA,
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: WO,
        params: { number: "WO-7", title: "Grease", by: "Mia" },
      },
    ]);
    // a create with helpers tells every one of them; the assignee's own line carries no `by`
    const created = world([wo({ assignee_id: TOM, helper_ids: [ADA] })]);
    expect(
      rulesFor(
        op("work_order", "create", MIA, { assignee_id: TOM, helper_ids: [ADA] }),
        undefined,
        created,
      ),
    ).toEqual([
      {
        person_id: TOM,
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: WO,
        params: { number: "WO-7", title: "Grease" },
      },
      {
        person_id: ADA,
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: WO,
        params: { number: "WO-7", title: "Grease", by: "Mia" },
      },
    ]);
    // adding oneself: the actor is never told
    const self = world([wo({ assignee_id: TOM, helper_ids: [MIA] })]);
    expect(
      rulesFor(
        op("work_order", "update", MIA, { helper_ids: [MIA] }),
        { assignee_id: TOM, helper_ids: null },
        self,
      ),
    ).toEqual([]);
  });

  it("an assignment that lost last-writer-wins (state unchanged) tells nobody", () => {
    const ctx = world([wo({ assignee_id: TOM })]);
    expect(
      rulesFor(op("work_order", "update", MIA, { assignee_id: ADA }), { assignee_id: TOM }, ctx),
    ).toEqual([]);
  });

  it("people who are gone, the actor and the system are never recipients", () => {
    const ctx = world([wo({ assignee_id: GONE })]);
    expect(rulesFor(op("work_order", "create", MIA, {}), undefined, ctx)).toEqual([]);
    const leads = siteLeads(ctx, SITE);
    expect(leads).toEqual([MIA, ADA].sort());
    const req = editable("request", "01K00000000000000000000R01", {
      site_id: SITE,
      number: "REQ-1",
      title: "Noise",
      priority: "high",
    });
    const drafts = rulesFor(
      op("request", "create", MIA, {}, req.entity_id),
      undefined,
      world([req]),
    );
    expect(drafts.map((d) => d.person_id)).toEqual([ADA]);
  });

  it("a comment the server writes itself tells nobody through wo_comment (contracts §38)", () => {
    const ctx = world([wo({ assignee_id: TOM })]);
    const comment = (actor: string) =>
      rulesFor(
        op(
          "comment",
          "append",
          actor,
          { entity: "work_order", entity_id: WO, body: "x" },
          "01K00000000000000000000C01",
        ),
        undefined,
        ctx,
      );
    expect(comment(MIA).map((d) => [d.person_id, d.kind])).toEqual([[TOM, "wo_comment"]]);
    expect(comment(SYSTEM)).toEqual([]);
  });

  it("a deleted work order and a rejected op tell nobody", () => {
    const ctx = world([wo({ assignee_id: TOM, deleted_at: 5 })]);
    expect(rulesFor(op("work_order", "update", MIA, {}), { assignee_id: null }, ctx)).toEqual([]);
    const rejected = {
      ...op("work_order", "create", MIA, {}),
      result: { status: "rejected" as const },
    };
    expect(rulesFor(rejected, undefined, world([wo({ assignee_id: TOM })]))).toEqual([]);
  });

  it("a delete tells nobody: not the assignee, the reporter or the site's managers (contracts §46)", () => {
    const REQ = "01K00000000000000000000R01";
    const ctx = world([
      wo({ assignee_id: TOM, status: "open", deleted_at: 5 }),
      editable("request", REQ, {
        site_id: SITE,
        number: "REQ-3",
        title: "Belt",
        status: "new",
        reporter_id: TOM,
        deleted_at: 5,
      }),
    ]);
    expect(
      rulesFor(
        op("work_order", "delete", MIA, { deleted_at: 5 }),
        { assignee_id: TOM, status: "open" },
        ctx,
      ),
    ).toEqual([]);
    expect(
      rulesFor(
        op("request", "delete", MIA, { deleted_at: 5 }, REQ),
        { status: "new", reporter_id: TOM },
        ctx,
      ),
    ).toEqual([]);
  });

  it("a team set or changed tells its members who read the work order, never the assignee, the actor or the gone (contracts §69.3)", () => {
    const TEAM = "01K00000000000000000000T01";
    const OTHER = "01K00000000000000000000T02";
    const OLGA = "01K00000000000000000000P05";
    const team = (id: string, name: string, members: string[], extra = {}) =>
      editable("team", id, { site_id: SITE, name, member_ids: members, ...extra });
    const olga = [
      editable("person", OLGA, { name: "Olga" }),
      editable("membership", "01K000000000000000000000M5", {
        person_id: OLGA,
        site_id: SITE,
        role: "operator",
      }),
    ];
    // Mia gives the work order (Tom assigned) to Mechanics: Tom, Mia, Ada, Olga and Gone
    const ctx = world([
      ...olga,
      team(TEAM, "Mechanics", [TOM, MIA, ADA, OLGA, GONE]),
      team(OTHER, "Electricians", [ADA], { deleted_at: 5 }),
      wo({ assignee_id: TOM, team_id: TEAM }),
    ]);
    const drafts = rulesFor(
      op("work_order", "update", MIA, { team_id: TEAM }),
      { assignee_id: TOM, team_id: null },
      ctx,
    );
    // Ada only: Tom is the assignee, Mia the actor, Olga (an operator) cannot read it, Gone is gone
    expect(drafts).toEqual([
      {
        person_id: ADA,
        kind: "wo_team_assigned",
        entity: "work_order",
        entity_id: WO,
        params: { number: "WO-7", title: "Grease", team: "Mechanics", by: "Mia" },
      },
    ]);
    // the same team again (another field changed), no team, or a deleted team: nobody
    for (const [after, before] of [
      [TEAM, TEAM],
      [null, TEAM],
      [OTHER, TEAM],
    ] as const) {
      const again = world([
        ...olga,
        ...ctx.states.filter((st) => st.entity === "team"),
        wo({ team_id: after }),
      ]);
      expect(
        rulesFor(op("work_order", "update", MIA, { team_id: after }), { team_id: before }, again),
      ).toEqual([]);
    }
    // a generated PM work order (the system's create) names nobody as `by`; the assignee hears
    // pm_generated, the members wo_team_assigned
    const generatedCtx = world([
      ...olga,
      team(TEAM, "Mechanics", [TOM, ADA]),
      wo({ assignee_id: TOM, team_id: TEAM, source_pm_id: "01K0000000000000000000PM01" }),
    ]);
    const generated = rulesFor(
      op("work_order", "create", SYSTEM, { source_pm_id: "01K0000000000000000000PM01" }),
      undefined,
      generatedCtx,
    );
    expect(generated.map((d) => [d.person_id, d.kind, d.params.by ?? null])).toEqual([
      [TOM, "pm_generated", null],
      [ADA, "wo_team_assigned", null],
    ]);
  });

  it("property: a team change tells exactly the live members who read it, minus the actor and the assignee (contracts §69.3)", () => {
    const TEAM = "01K00000000000000000000T01";
    const person = fc.constantFrom(TOM, MIA, ADA, GONE, SYSTEM);
    fc.assert(
      fc.property(
        person,
        fc.option(person, { nil: null }),
        fc.uniqueArray(fc.constantFrom(TOM, MIA, ADA, GONE), { maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<AcceptedOp["kind"]>("create", "update"),
        (actor, assignee, members, changed, deleted, kind) => {
          const ctx = world([
            editable("team", TEAM, {
              site_id: SITE,
              name: "Mechanics",
              member_ids: members,
              deleted_at: deleted ? 1 : null,
            }),
            wo({ assignee_id: assignee, team_id: TEAM }),
          ]);
          const before =
            kind === "create"
              ? undefined
              : { assignee_id: assignee, team_id: changed ? null : TEAM };
          const told = rulesFor(op("work_order", kind, actor, { team_id: TEAM }), before, ctx)
            .filter((d) => d.kind === "wo_team_assigned")
            .map((d) => d.person_id)
            .sort();
          const news = kind === "create" || changed;
          const expected =
            news && !deleted
              ? members.filter((m) => m !== actor && m !== assignee && m !== GONE).sort()
              : [];
          return JSON.stringify(told) === JSON.stringify(expected);
        },
      ),
    );
  });

  it("property: the actor is never told, and nobody gets the same kind twice for one op", () => {
    const person = fc.constantFrom(TOM, MIA, ADA, GONE, SYSTEM);
    const status = fc.constantFrom("open", "in_progress", "on_hold", "done", "closed");
    fc.assert(
      fc.property(
        person,
        fc.option(person, { nil: null }),
        fc.option(person, { nil: null }),
        status,
        status,
        fc.constantFrom<AcceptedOp["kind"]>("create", "update"),
        (actor, before, after, from, to, kind) => {
          const ctx = world([wo({ assignee_id: after, status: to })]);
          ctx.creatorOf = () => (actor === MIA ? TOM : MIA);
          const drafts = rulesFor(
            op("work_order", kind, actor, {}),
            kind === "create" ? undefined : { assignee_id: before, status: from },
            ctx,
          );
          const keys = drafts.map((d) => `${d.person_id}/${d.kind}`);
          return (
            drafts.every((d) => d.person_id !== actor && d.person_id !== SYSTEM) &&
            drafts.every((d) => PEOPLE.includes(d.person_id) && d.person_id !== GONE) &&
            new Set(keys).size === keys.length
          );
        },
      ),
    );
  });
});

describe("overdue", () => {
  it("ids are ULIDs fixed by work order, person and date", () => {
    const a = overdueNotificationId(WO, TOM, "2026-09-27");
    expect(isUlid(a)).toBe(true);
    expect(overdueNotificationId(WO, TOM, "2026-09-27")).toBe(a);
    expect(overdueNotificationId(WO, TOM, "2026-09-28")).not.toBe(a);
    expect(overdueNotificationId(WO, MIA, "2026-09-27")).not.toBe(a);
    fc.assert(
      fc.property(
        fc.date({ min: new Date("2000-01-01"), max: new Date("2100-01-01"), noInvalidDate: true }),
        (d) => {
          return isUlid(overdueNotificationId(WO, TOM, d.toISOString().slice(0, 10)));
        },
      ),
    );
  });

  it("the site clock follows the zone; an unknown zone reads as UTC", () => {
    const t = Date.UTC(2026, 8, 27, 12, 0); // 12:00 UTC = 07:00 in Chicago (CDT)
    expect(siteClock(t, "America/Chicago")).toEqual({ date: "2026-09-27", minutes: 7 * 60 });
    expect(siteClock(t, "Not/AZone")).toEqual({ date: "2026-09-27", minutes: 12 * 60 });
  });

  it("drafts skip what exists, the finished, the undated and the not yet due", () => {
    const now = Date.UTC(2026, 8, 27, 12, 0);
    const late = wo({ assignee_id: TOM, due_at: now - 1, status: "on_hold" });
    const others = [
      editable("work_order", "01K00000000000000000000W02", {
        site_id: SITE,
        due_at: now - 1,
        status: "done",
      }),
      editable("work_order", "01K00000000000000000000W03", { site_id: SITE, status: "open" }),
      editable("work_order", "01K00000000000000000000W04", {
        site_id: SITE,
        due_at: now + 1,
        status: "open",
      }),
    ];
    const existing = editable("notification", overdueNotificationId(WO, MIA, "2026-09-27"), {
      person_id: MIA,
      kind: "wo_overdue",
    });
    const drafts = overdueDrafts(SITE, now, "2026-09-27", world([late, ...others, existing]));
    expect(drafts.map((d) => d.person_id).sort()).toEqual([ADA, TOM].sort());
    expect(drafts.every((d) => d.kind === "wo_overdue" && d.entity_id === WO)).toBe(true);
  });

  it("the sweep skips a deleted work order, overdue as it may be (contracts §46)", () => {
    const now = Date.UTC(2026, 8, 27, 12, 0);
    const gone = editable("work_order", "01K00000000000000000000W05", {
      site_id: SITE,
      number: "WO-9",
      title: "Gone",
      assignee_id: TOM,
      due_at: now - 86_400_000,
      status: "open",
      deleted_at: now - 1000,
    });
    expect(overdueDrafts(SITE, now, "2026-09-27", world([gone]))).toEqual([]);
    const late = wo({ assignee_id: TOM, due_at: now - 1, status: "open" });
    const drafts = overdueDrafts(SITE, now, "2026-09-27", world([gone, late]));
    expect(drafts.every((d) => d.entity_id === WO)).toBe(true);
    expect(drafts.map((d) => d.person_id).sort()).toEqual([ADA, MIA, TOM].sort());
  });
});

// ----- contracts §47: mentions, pending devices, the sources of every kind -----

const OLGA = "01K00000000000000000000P05";
const REQ = "01K00000000000000000000R01";
const ASSET = "01K00000000000000000000A01";
const OTHER_SITE = "01K00000000000000000000S02";

/** The world with an operator (Olga) beside Tom, Mia and Ada. */
function worldWithOperator(extra: EditableState[] = []) {
  return world([
    editable("person", OLGA, { name: "Olga" }),
    editable("membership", "01K000000000000000000000M5", {
      person_id: OLGA,
      site_id: SITE,
      role: "operator",
    }),
    ...extra,
  ]);
}

const at = (name: string, id: string) => mentionMarkup({ name, person_id: id });

function commentOp(
  actor: string,
  entity: string,
  entityId: string,
  body: string,
  opId = "01K00000000000000000000OP1",
): AcceptedOp {
  return {
    ...op(
      "comment",
      "append",
      actor,
      { entity, entity_id: entityId, body, by: actor, at: 1_700_000_000_000 },
      "01K00000000000000000000C01",
    ),
    op_id: opId,
  };
}

describe("mentions (contracts §47)", () => {
  it("tells each mentioned reader once with the record, who wrote and an excerpt; ids derive from the op and the person", () => {
    const ctx = worldWithOperator([wo({ assignee_id: null })]);
    const body = `${at("Tom", TOM)} and ${at("Ada", ADA)}, look — ${at("Tom Tech", TOM)} again`;
    const drafts = rulesFor(commentOp(MIA, "work_order", WO, body), undefined, ctx);
    expect(drafts.map((d) => [d.person_id, d.kind])).toEqual([
      [TOM, "mention"],
      [ADA, "mention"],
    ]);
    const [tom] = drafts;
    expect(tom).toMatchObject({
      entity: "work_order",
      entity_id: WO,
      params: {
        number: "WO-7",
        title: "Grease",
        by: "Mia",
        excerpt: "@Tom and @Ada, look — @Tom Tech again",
      },
      id: mentionIds("01K00000000000000000000OP1", TOM, 1_700_000_000_000).notification,
      op_id: mentionIds("01K00000000000000000000OP1", TOM, 1_700_000_000_000).op,
    });
    expect(isUlid(tom?.id)).toBe(true);
    // the same op again proposes the same ids; another op, other ids
    expect(rulesFor(commentOp(MIA, "work_order", WO, body), undefined, ctx)[0]?.id).toBe(tom?.id);
    expect(
      rulesFor(
        commentOp(MIA, "work_order", WO, body, "01K00000000000000000000OP2"),
        undefined,
        ctx,
      )[0]?.id,
    ).not.toBe(tom?.id);
  });

  it("never tells the author, a person who is gone, the system, or someone who cannot read the record", () => {
    const ctx = worldWithOperator([
      wo({ assignee_id: null }),
      editable("request", REQ, { site_id: SITE, number: "REQ-3", title: "Leak", reporter_id: TOM }),
    ]);
    // Mia mentions herself and Gone: nobody; the system: nobody
    expect(
      rulesFor(
        commentOp(MIA, "work_order", WO, `${at("Mia", MIA)} ${at("Gone", GONE)}`),
        undefined,
        ctx,
      ),
    ).toEqual([]);
    expect(rulesFor(commentOp(MIA, "work_order", WO, at("Sys", SYSTEM)), undefined, ctx)).toEqual(
      [],
    );
    // an operator mentioned on a work order they do not work on: not told (p8: the read matrix)
    expect(rulesFor(commentOp(MIA, "work_order", WO, at("Olga", OLGA)), undefined, ctx)).toEqual(
      [],
    );
    // an operator mentioned on another person's request: not told; on their own: told
    expect(rulesFor(commentOp(MIA, "request", REQ, at("Olga", OLGA)), undefined, ctx)).toEqual([]);
    const own = worldWithOperator([
      editable("request", REQ, {
        site_id: SITE,
        number: "REQ-3",
        title: "Leak",
        reporter_id: OLGA,
      }),
    ]);
    expect(
      rulesFor(commentOp(MIA, "request", REQ, at("Olga", OLGA)), undefined, own),
    ).toMatchObject([
      {
        person_id: OLGA,
        kind: "mention",
        entity: "request",
        entity_id: REQ,
        params: { number: "REQ-3" },
      },
    ]);
    // a technician of another site: not told
    const elsewhere = world([
      editable("person", OLGA, { name: "Olga" }),
      editable("membership", "01K000000000000000000000M5", {
        person_id: OLGA,
        site_id: OTHER_SITE,
        role: "technician",
      }),
      wo({ assignee_id: null }),
    ]);
    expect(
      rulesFor(commentOp(MIA, "work_order", WO, at("Olga", OLGA)), undefined, elsewhere),
    ).toEqual([]);
    // a person without any membership reads nothing
    expect(actorOf(world(), "01K00000000000000000000P09")).toBeNull();
  });

  it("an operator who works on the work order is told; a mentioned assignee gets mention only, an unmentioned one wo_comment", () => {
    const helping = worldWithOperator([wo({ assignee_id: TOM, helper_ids: [OLGA] })]);
    const drafts = rulesFor(
      commentOp(MIA, "work_order", WO, `${at("Olga", OLGA)} ${at("Tom", TOM)}`),
      undefined,
      helping,
    );
    expect(drafts.map((d) => [d.person_id, d.kind])).toEqual([
      [OLGA, "mention"],
      [TOM, "mention"],
    ]);
    const plain = rulesFor(
      commentOp(MIA, "work_order", WO, `${at("Ada", ADA)} please`),
      undefined,
      helping,
    );
    expect(plain.map((d) => [d.person_id, d.kind])).toEqual([
      [ADA, "mention"],
      [TOM, "wo_comment"],
    ]);
  });

  it("names an asset or a location by its code and name — by the name alone without a code", () => {
    const ctx = worldWithOperator([
      editable("asset", ASSET, { site_id: SITE, code: "A-0042", name: "Filler 3" }),
      editable("location", "01K00000000000000000000L01", { site_id: SITE, name: "Line 3" }),
    ]);
    const onAsset = rulesFor(commentOp(MIA, "asset", ASSET, at("Olga", OLGA)), undefined, ctx);
    expect(onAsset).toMatchObject([
      {
        person_id: OLGA,
        entity: "asset",
        entity_id: ASSET,
        params: { number: "A-0042", title: "Filler 3" },
      },
    ]);
    const onLocation = rulesFor(
      commentOp(TOM, "location", "01K00000000000000000000L01", at("Mia", MIA)),
      undefined,
      ctx,
    );
    expect(onLocation).toMatchObject([
      {
        person_id: MIA,
        entity: "location",
        params: { number: "Line 3", title: "Line 3", by: "Tom" },
      },
    ]);
    // plain text, malformed markup, a comment on a record that is gone: nothing
    expect(rulesFor(commentOp(MIA, "asset", ASSET, "@Olga plain"), undefined, ctx)).toEqual([]);
    expect(
      rulesFor(
        commentOp(MIA, "asset", "01K00000000000000000000A99", at("Olga", OLGA)),
        undefined,
        ctx,
      ),
    ).toEqual([]);
  });
});

describe("pending devices (contracts §47)", () => {
  const request = {
    id: "01K00000000000000000000Q01",
    name: "Pixel of Tom",
    kind: "phone",
    ip: "10.0.0.7",
    created_at: 1_700_000_000_000,
  };

  it("drafts one device_pending per live admin of the org, ids fixed by request and person", () => {
    const ctx = worldWithOperator([
      editable("person", "01K00000000000000000000P06", { name: "Bea", deleted_at: 5 }),
      editable("membership", "01K000000000000000000000M6", {
        person_id: "01K00000000000000000000P06",
        site_id: OTHER_SITE,
        role: "admin",
      }),
      editable("person", "01K00000000000000000000P07", { name: "Cy" }),
      editable("membership", "01K000000000000000000000M7", {
        person_id: "01K00000000000000000000P07",
        site_id: OTHER_SITE,
        role: "admin",
      }),
    ]);
    expect(orgAdmins(ctx)).toEqual([ADA, "01K00000000000000000000P07"].sort());
    const drafts = pendingDeviceDrafts(ctx, request);
    expect(drafts.map((d) => d.person_id)).toEqual([ADA, "01K00000000000000000000P07"].sort());
    expect(drafts[0]).toMatchObject({
      kind: "device_pending",
      entity: "pair_request",
      entity_id: request.id,
      params: { name: "Pixel of Tom", kind: "phone", ip: "10.0.0.7" },
      id: pendingDeviceIds(request.id, ADA, request.created_at).notification,
      op_id: pendingDeviceIds(request.id, ADA, request.created_at).op,
    });
    expect(isUlid(drafts[0]?.id)).toBe(true);
    expect(pendingDeviceDrafts(ctx, request)).toEqual(drafts);
    expect(
      pendingDeviceDrafts(ctx, { ...request, id: "01K00000000000000000000Q02" })[0]?.id,
    ).not.toBe(drafts[0]?.id);
  });
});

describe("KIND_SOURCES (contracts §47)", () => {
  it("names a module for every kind, and that module mentions the kind", () => {
    expect(Object.keys(KIND_SOURCES).sort()).toEqual([...NOTIFICATION_KINDS].sort());
    for (const kind of NOTIFICATION_KINDS) {
      const source = KIND_SOURCES[kind];
      expect(NOTIFY_SOURCES, kind).toContain(source);
      const file = readFileSync(join(import.meta.dirname, `${source}.ts`), "utf8");
      expect(file, `${source}.ts should produce ${kind}`).toMatch(new RegExp(`\\b${kind}\\b`));
    }
  });
});

describe("imported history (contracts §82)", () => {
  it("a create of a done or closed work order with an external ref tells nobody; an imported open one is assigned as usual", () => {
    for (const status of ["done", "closed"]) {
      const fields = {
        site_id: SITE,
        title: "Old job",
        status,
        assignee_id: TOM,
        external_ref: "MX-1",
      };
      const ctx = world([editable("work_order", WO, fields)]);
      expect(rulesFor(op("work_order", "create", MIA, fields), undefined, ctx)).toEqual([]);
    }
    const open = {
      site_id: SITE,
      title: "Live job",
      status: "open",
      assignee_id: TOM,
      external_ref: "MX-2",
    };
    const ctx = world([editable("work_order", WO, open)]);
    expect(
      rulesFor(op("work_order", "create", MIA, open), undefined, ctx).map((d) => d.kind),
    ).toEqual(["wo_assigned"]);
  });
});

describe("contractors named «(contractor link)» (contracts §110.5)", () => {
  const ACME = "01K00000000000000000000P09";
  const contractor = editable("person", ACME, {
    name: "Acme Electric",
    kind: "contractor",
    contractor_site_id: SITE,
  });

  it("a contractor's comment and done carry by_kind; staff are named by name only and done without by", () => {
    const ctx = world([contractor, wo({ assignee_id: TOM, status: "in_progress" })]);
    const comment = rulesFor(
      op("comment", "append", ACME, { entity: "work_order", entity_id: WO, body: "On site" }),
      undefined,
      ctx,
    );
    expect(comment).toEqual([
      expect.objectContaining({
        person_id: TOM,
        kind: "wo_comment",
        params: { number: "WO-7", title: "Grease", by: "Acme Electric", by_kind: "contractor" },
      }),
    ]);
    const staff = rulesFor(
      op("comment", "append", MIA, { entity: "work_order", entity_id: WO, body: "Thanks" }),
      undefined,
      ctx,
    );
    expect(staff[0]?.params).toEqual({ number: "WO-7", title: "Grease", by: "Mia" });

    // done by the contractor: the creator (Mia) is told who did it
    const doneCtx = world([contractor, wo({ assignee_id: TOM, status: "done" })]);
    const done = rulesFor(
      op("work_order", "update", ACME, { status: "done" }),
      { ...wo({}).fields, assignee_id: TOM, status: "in_progress" },
      doneCtx,
    );
    expect(done).toEqual([
      expect.objectContaining({
        person_id: MIA,
        kind: "wo_done",
        params: { number: "WO-7", title: "Grease", by: "Acme Electric", by_kind: "contractor" },
      }),
    ]);
    // done by staff: as before, no `by`
    const byTom = rulesFor(
      op("work_order", "update", TOM, { status: "done" }),
      { ...wo({}).fields, assignee_id: TOM, status: "in_progress" },
      doneCtx,
    );
    expect(byTom[0]?.params).toEqual({ number: "WO-7", title: "Grease" });
  });
});

describe("an operator's remark (contracts §165.5)", () => {
  const OPR = "01K00000000000000000000P11";
  const OP2 = "01K00000000000000000000P12";
  const VIEW = "01K00000000000000000000P13";
  const PRESS = "01K00000000000000000000A01";
  const REMARK = "01K00000000000000000000R01";

  /** The world plus two operators, a viewer, a machine and the remark `fields` (a create's state). */
  function remarkWorld(fields: Record<string, unknown> = {}) {
    return world([
      editable("person", OPR, { name: "Olga" }),
      editable("person", OP2, { name: "Omar" }),
      editable("person", VIEW, { name: "Vic" }),
      editable("membership", "01K000000000000000000000M5", {
        person_id: OPR,
        site_id: SITE,
        role: "operator",
      }),
      editable("membership", "01K000000000000000000000M6", {
        person_id: OP2,
        site_id: SITE,
        role: "operator",
      }),
      editable("membership", "01K000000000000000000000M7", {
        person_id: VIEW,
        site_id: SITE,
        role: "viewer",
      }),
      editable("asset", PRESS, { site_id: SITE, name: "Press 4", code: "P-4" }),
      editable("request", REMARK, {
        site_id: SITE,
        asset_id: PRESS,
        kind: "remark",
        floor_only: false,
        number: "REQ-9",
        title: "Belt squeaks",
        status: "new",
        reporter_id: OPR,
        ...fields,
      }),
    ]);
  }
  const create = (actor: string) => op("request", "create", actor, { kind: "remark" }, REMARK);

  it("tells every technician, manager and administrator of the site — not the operators, not a viewer, not the writer", () => {
    const drafts = rulesFor(create(OPR), undefined, remarkWorld());
    expect(drafts).toEqual(
      [ADA, MIA, TOM].sort().map((person_id) => ({
        person_id,
        kind: "remark_new",
        entity: "request",
        entity_id: REMARK,
        params: { number: "REQ-9", title: "Belt squeaks", by: "Olga", asset: "Press 4" },
      })),
    );
    // a technician's own remark does not tell the technician; the others are told
    expect(
      rulesFor(create(TOM), undefined, remarkWorld({ reporter_id: TOM })).map((d) => d.person_id),
    ).toEqual([ADA, MIA].sort());
  });

  it("a floor-only remark reaches technicians and administrators, never a manager or a viewer", () => {
    const drafts = rulesFor(create(OPR), undefined, remarkWorld({ floor_only: true }));
    expect(drafts.map((d) => [d.person_id, d.kind])).toEqual(
      [ADA, TOM].sort().map((id) => [id, "remark_new"]),
    );
    expect(drafts.map((d) => d.person_id)).not.toContain(MIA);
    expect(drafts.map((d) => d.person_id)).not.toContain(VIEW);
  });

  it("a No of an operator's check (§170.5): the remark's create tells remark_new with the item's words, a Still no (a plain comment) and the check itself tell nobody", () => {
    const ctx = remarkWorld({
      title: "Air pressure: 7.2 bar (5–7)",
      description: "From the check",
    });
    const drafts = rulesFor(create(OPR), undefined, ctx);
    expect(drafts.map((d) => [d.person_id, d.kind])).toEqual(
      [ADA, MIA, TOM].sort().map((id) => [id, "remark_new"]),
    );
    expect(drafts[0]?.params.title).toBe("Air pressure: 7.2 bar (5–7)");
    // the next check's Still no: a plain comment on the open remark, then the check's own append
    const comment = op("comment", "append", OPR, {
      entity: "request",
      entity_id: REMARK,
      body: "Still no — 22 Oct 2026",
    });
    expect(rulesFor(comment, undefined, ctx).filter((d) => d.kind === "remark_new")).toEqual([]);
    const check = op("inspection", "append", OPR, { asset_id: PRESS, site_id: SITE });
    expect(rulesFor(check, undefined, ctx)).toEqual([]);
  });

  it("a remark is never a request_new or a rejection; the create tells remark_new, an acceptance tells the writer (§166.7)", () => {
    const ctx = remarkWorld();
    for (const d of rulesFor(create(OPR), undefined, ctx)) expect(d.kind).toBe("remark_new");
    // a technician makes a work order from it: the writer hears the request kind (the ordinary
    // work order is no quick fix), with the work order's number
    const accepted = remarkWorld({ status: "accepted", work_order_id: WO });
    accepted.states.push(wo({ number: "WO-7" }));
    const drafts = rulesFor(
      op("request", "update", TOM, { status: "accepted", work_order_id: WO }, REMARK),
      { status: "new" },
      accepted,
    );
    expect(drafts).toEqual([
      {
        person_id: OPR,
        kind: "request_accepted",
        entity: "request",
        entity_id: REMARK,
        params: { number: "REQ-9", title: "Belt squeaks", wo_number: "WO-7" },
      },
    ]);
    const rejected = remarkWorld({ status: "rejected", reject_reason: "dup" });
    expect(
      rulesFor(
        op("request", "update", TOM, { status: "rejected", reject_reason: "dup" }, REMARK),
        { status: "new" },
        rejected,
      ),
    ).toEqual([]);
  });

  it("without a machine the line names no machine; a machine without a name is called by its code; people who are gone are not told", () => {
    expect(rulesFor(create(OPR), undefined, remarkWorld({ asset_id: null }))[0]?.params).toEqual({
      number: "REQ-9",
      title: "Belt squeaks",
      by: "Olga",
      asset: null,
    });
    const ctx = remarkWorld();
    const press = ctx.states.find((s) => s.entity === "asset");
    if (press) press.fields.name = null;
    expect(rulesFor(create(OPR), undefined, ctx)[0]?.params.asset).toBe("P-4");
    expect(rulesFor(create(OPR), undefined, ctx).map((d) => d.person_id)).not.toContain(GONE);
  });

  it("a request (no kind) is told as before, to the leads who triage", () => {
    const ctx = remarkWorld();
    const req = ctx.states.find((s) => s.entity === "request");
    if (req) {
      delete req.fields.kind;
      delete req.fields.floor_only;
    }
    const drafts = rulesFor(create(OPR), undefined, ctx);
    expect(drafts.map((d) => [d.person_id, d.kind])).toEqual(
      [ADA, MIA].sort().map((id) => [id, "request_new"]),
    );
  });
});

describe("a work order made from a remark (contracts §166.7)", () => {
  const OPR = "01K00000000000000000000P11";
  const PRESS = "01K00000000000000000000A01";
  const REMARK = "01K00000000000000000000R01";
  const NEW_WO = "01K00000000000000000000W03";

  function remarkWorld(
    fields: Record<string, unknown> = {},
    woFields: Record<string, unknown> = {},
  ) {
    return world([
      editable("person", OPR, { name: "Olga" }),
      editable("membership", "01K000000000000000000000M5", {
        person_id: OPR,
        site_id: SITE,
        role: "operator",
      }),
      editable("asset", PRESS, { site_id: SITE, name: "Press 4", code: "P-4" }),
      editable("request", REMARK, {
        site_id: SITE,
        asset_id: PRESS,
        kind: "remark",
        floor_only: false,
        number: "REQ-9",
        title: "Belt squeaks",
        status: "accepted",
        work_order_id: NEW_WO,
        reporter_id: OPR,
        ...fields,
      }),
      editable("work_order", NEW_WO, {
        site_id: SITE,
        number: "WO-31",
        title: "Belt squeaks",
        status: "open",
        type: "corrective",
        source_request_id: REMARK,
        ...woFields,
      }),
    ]);
  }
  const accept = (actor: string, before: Record<string, unknown> = { status: "new" }) => ({
    update: op(
      "request",
      "update",
      actor,
      { status: "accepted", work_order_id: NEW_WO, triaged_by: actor },
      REMARK,
    ),
    before,
  });

  it("a technician, a manager or an administrator who makes a work order tells the writer, once, with the number", () => {
    for (const actor of [TOM, MIA, ADA]) {
      const { update, before } = accept(actor);
      const drafts = rulesFor(update, before, remarkWorld());
      expect(drafts.map((d) => [d.person_id, d.kind])).toEqual([[OPR, "request_accepted"]]);
      expect(drafts[0]?.params).toEqual({
        number: "REQ-9",
        title: "Belt squeaks",
        wo_number: "WO-31",
      });
    }
  });

  it("a floor-only remark tells its writer, an operator, as well", () => {
    const { update, before } = accept(TOM);
    expect(
      rulesFor(update, before, remarkWorld({ floor_only: true })).map((d) => [d.person_id, d.kind]),
    ).toEqual([[OPR, "request_accepted"]]);
  });

  it("the writer's own acceptance tells nobody (a technician who sent it), nor an update that leaves the status alone", () => {
    const own = accept(TOM);
    expect(rulesFor(own.update, own.before, remarkWorld({ reporter_id: TOM }))).toEqual([]);
    const again = accept(MIA, { status: "accepted" });
    expect(rulesFor(again.update, again.before, remarkWorld())).toEqual([]);
    const edit = op("request", "update", MIA, { description: "More" }, REMARK);
    expect(rulesFor(edit, { status: "accepted" }, remarkWorld())).toEqual([]);
  });

  it("a quick fix's acceptance tells the writer nothing here: the `fixed` comment tells remark_fixed", () => {
    const { update, before } = accept(TOM);
    const ctx = remarkWorld({}, { quick_fix: true, status: "done", assignee_id: TOM });
    expect(rulesFor(update, before, ctx)).toEqual([]);
  });

  it("the writer who cannot read the remark any more is not told; a rejection still tells nobody", () => {
    const { update, before } = accept(TOM);
    // a writer without a live membership is nobody (`mayBeTold`)
    const ctx = remarkWorld({ reporter_id: GONE });
    expect(rulesFor(update, before, ctx)).toEqual([]);
    const rejected = op(
      "request",
      "update",
      TOM,
      { status: "rejected", reject_reason: "dup" },
      REMARK,
    );
    expect(
      rulesFor(
        rejected,
        { status: "new" },
        remarkWorld({ status: "rejected", reject_reason: "dup" }),
      ),
    ).toEqual([]);
  });
});

describe("a mechanic's «Seen» on a remark (contracts §166.2)", () => {
  const OPR = "01K00000000000000000000P11";
  const PRESS = "01K00000000000000000000A01";
  const REMARK = "01K00000000000000000000R01";
  const PLAIN = "01K00000000000000000000R02";

  function seenWorld(fields: Record<string, unknown> = {}) {
    return world([
      editable("person", OPR, { name: "Olga" }),
      editable("membership", "01K000000000000000000000M5", {
        person_id: OPR,
        site_id: SITE,
        role: "operator",
      }),
      editable("asset", PRESS, { site_id: SITE, name: "Press 4", code: "P-4" }),
      editable("request", REMARK, {
        site_id: SITE,
        asset_id: PRESS,
        kind: "remark",
        floor_only: false,
        number: "REQ-9",
        title: "Belt squeaks",
        status: "new",
        reporter_id: OPR,
        ...fields,
      }),
      editable("request", PLAIN, {
        site_id: SITE,
        number: "REQ-10",
        title: "Caps jam",
        status: "new",
        reporter_id: OPR,
      }),
    ]);
  }

  let counter = 0;
  /** A «Seen» (or another comment) by `actor` and the row it leaves; `hlc` orders the presses. */
  function press(
    actor: string,
    hlc: string,
    over: Record<string, unknown> = {},
    on = REMARK,
  ): { op: AcceptedOp; row: EntityState } {
    counter += 1;
    const id = `01K000000000000000000C${String(counter).padStart(4, "0")}`;
    const payload = {
      entity: "request",
      entity_id: on,
      body: "Seen",
      kind: "seen",
      by_name: "Name on the row",
      at: 1_000 + counter,
      ...over,
    };
    const accepted: AcceptedOp = {
      ...op("comment", "append", actor, payload, id),
      op_id: `OP-${id}`,
      hlc,
    };
    const row: EntityState = {
      cls: "row",
      entity: "comment",
      entity_id: id,
      op_id: accepted.op_id,
      hlc,
      actor_id: actor,
      fields: { ...payload, by: actor },
      retracted_by: null,
    };
    return { op: accepted, row };
  }

  it("tells the remark's writer who saw it, with the mechanic's name, the number and the title", () => {
    const ctx = seenWorld();
    const first = press(TOM, "0001");
    ctx.states.push(first.row);
    const drafts = rulesFor(first.op, undefined, ctx);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      person_id: OPR,
      kind: "remark_seen",
      entity: "request",
      entity_id: REMARK,
      params: { number: "REQ-9", title: "Belt squeaks", by: "Tom" },
    });
    expect(isUlid(drafts[0]?.id ?? "")).toBe(true);
    expect(isUlid(drafts[0]?.op_id ?? "")).toBe(true);
  });

  it("names the mechanic by the row's snapshot when the person is not in the state", () => {
    const ctx = seenWorld();
    const stranger = "01K00000000000000000000P99";
    ctx.states.push(
      editable("membership", "01K000000000000000000000M9", {
        person_id: stranger,
        site_id: SITE,
        role: "technician",
      }),
    );
    const first = press(stranger, "0001", { by_name: "Sam" });
    ctx.states.push(first.row);
    expect(rulesFor(first.op, undefined, ctx)[0]?.params.by).toBe("Sam");
  });

  it("a second tap by the same mechanic tells nobody; another mechanic's first tap tells again; a retracted tap does not count", () => {
    const ctx = seenWorld();
    const a1 = press(TOM, "0001");
    ctx.states.push(a1.row);
    expect(rulesFor(a1.op, undefined, ctx)).toHaveLength(1);
    // the offline double tap: a second row, later in the clock
    const a2 = press(TOM, "0002");
    ctx.states.push(a2.row);
    expect(rulesFor(a2.op, undefined, ctx)).toEqual([]);
    // Mia's own first tap is Mia's first
    const b1 = press(MIA, "0003");
    ctx.states.push(b1.row);
    const b = rulesFor(b1.op, undefined, ctx);
    expect(b.map((d) => d.person_id)).toEqual([OPR]);
    expect(b[0]?.params.by).toBe("Mia");
    // the two notices differ (one per mechanic)
    const a = rulesFor(a1.op, undefined, ctx);
    expect(b[0]?.id).not.toBe(a[0]?.id);
    // Tom's first tap taken back: his next one is a first again
    (a1.row as { retracted_by: string | null }).retracted_by = "01K00000000000000000000RT1";
    expect(rulesFor(a2.op, undefined, ctx)).toHaveLength(1);
  });

  it("the same mechanic's notice for the same remark has one id, so a replay or a retry writes nothing twice", () => {
    const ctx = seenWorld();
    const a1 = press(TOM, "0001", { at: 5_000 });
    const again = press(TOM, "0001", { at: 5_000 });
    ctx.states.push(a1.row);
    const one = rulesFor(a1.op, undefined, ctx)[0];
    const two = rulesFor(again.op, undefined, ctx)[0];
    expect(one?.id).toBe(two?.id);
    expect(one?.op_id).toBe(two?.op_id);
  });

  it("a floor-only remark tells its writer, an operator, and nobody else — never a manager or a viewer", () => {
    const ctx = seenWorld({ floor_only: true });
    const first = press(TOM, "0001");
    ctx.states.push(first.row);
    expect(rulesFor(first.op, undefined, ctx).map((d) => [d.person_id, d.kind])).toEqual([
      [OPR, "remark_seen"],
    ]);
  });

  it("tells nothing for the writer's own tap, a system tap, a plain comment, or a kind on a request", () => {
    const ctx = seenWorld();
    const own = press(OPR, "0001");
    ctx.states.push(own.row);
    expect(rulesFor(own.op, undefined, ctx)).toEqual([]);
    const system = press(SYSTEM, "0002");
    ctx.states.push(system.row);
    expect(rulesFor(system.op, undefined, ctx)).toEqual([]);
    const plain = press(TOM, "0003", { kind: undefined, body: "Checking it" });
    ctx.states.push(plain.row);
    expect(rulesFor(plain.op, undefined, ctx)).toEqual([]);
    const onRequest = press(TOM, "0004", {}, PLAIN);
    ctx.states.push(onRequest.row);
    expect(rulesFor(onRequest.op, undefined, ctx)).toEqual([]);
  });

  it("property: however the taps are interleaved, each mechanic's first tap tells the writer once and no other does", () => {
    const mechanics = [TOM, MIA, ADA];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...mechanics), { minLength: 1, maxLength: 12 }),
        (taps) => {
          const ctx = seenWorld();
          const told = new Map<string, number>();
          taps.forEach((who, i) => {
            const p = press(who, String(i + 1).padStart(4, "0"));
            ctx.states.push(p.row);
            for (const d of rulesFor(p.op, undefined, ctx)) {
              expect(d.person_id).toBe(OPR);
              told.set(who, (told.get(who) ?? 0) + 1);
            }
          });
          for (const who of mechanics) {
            expect(told.get(who) ?? 0).toBe(taps.includes(who) ? 1 : 0);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("a mechanic's «Fixed» on a remark (contracts §166.3)", () => {
  const OPR = "01K00000000000000000000P11";
  const PRESS = "01K00000000000000000000A01";
  const REMARK = "01K00000000000000000000R01";
  const PLAIN = "01K00000000000000000000R02";
  const QUICK = "01K00000000000000000000W02";

  function fixedWorld(fields: Record<string, unknown> = {}) {
    return world([
      editable("person", OPR, { name: "Olga" }),
      editable("membership", "01K000000000000000000000M5", {
        person_id: OPR,
        site_id: SITE,
        role: "operator",
      }),
      editable("asset", PRESS, { site_id: SITE, name: "Press 4", code: "P-4" }),
      editable("request", REMARK, {
        site_id: SITE,
        asset_id: PRESS,
        kind: "remark",
        floor_only: false,
        number: "REQ-9",
        title: "Belt squeaks",
        status: "accepted",
        work_order_id: QUICK,
        reporter_id: OPR,
        ...fields,
      }),
      editable("request", PLAIN, {
        site_id: SITE,
        number: "REQ-10",
        title: "Caps jam",
        status: "new",
        reporter_id: OPR,
      }),
    ]);
  }

  let counter = 0;
  /** The `fixed` comment (or another) by `actor` and the row it leaves. */
  function fixed(
    actor: string,
    over: Record<string, unknown> = {},
    on = REMARK,
  ): { op: AcceptedOp; row: EntityState } {
    counter += 1;
    const id = `01K000000000000000000F${String(counter).padStart(4, "0")}`;
    const payload = {
      entity: "request",
      entity_id: on,
      body: "belt tightened",
      kind: "fixed",
      by_name: "Name on the row",
      at: 2_000 + counter,
      ...over,
    };
    const accepted: AcceptedOp = {
      ...op("comment", "append", actor, payload, id),
      op_id: `OP-${id}`,
      hlc: String(counter).padStart(4, "0"),
    };
    return {
      op: accepted,
      row: {
        cls: "row",
        entity: "comment",
        entity_id: id,
        op_id: accepted.op_id,
        hlc: accepted.hlc,
        actor_id: actor,
        fields: { ...payload, by: actor },
        retracted_by: null,
      },
    };
  }

  it("tells the remark's writer what was done, with the mechanic's name, the number, the title and the line", () => {
    const ctx = fixedWorld();
    const f = fixed(TOM);
    ctx.states.push(f.row);
    const drafts = rulesFor(f.op, undefined, ctx);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      person_id: OPR,
      kind: "remark_fixed",
      entity: "request",
      entity_id: REMARK,
      params: { number: "REQ-9", title: "Belt squeaks", by: "Tom", text: "belt tightened" },
    });
    expect(isUlid(drafts[0]?.id ?? "")).toBe(true);
    expect(isUlid(drafts[0]?.op_id ?? "")).toBe(true);
  });

  it("a take alone says «Voice note»; the line is cut at 200; the mechanic's snapshot names them when the person is unknown", () => {
    const ctx = fixedWorld();
    const voice = fixed(TOM, { body: "Voice note" });
    ctx.states.push(voice.row);
    expect(rulesFor(voice.op, undefined, ctx)[0]?.params.text).toBe("Voice note");
    const long = fixed(TOM, { body: `${"w".repeat(150)} ${"x".repeat(150)}` });
    ctx.states.push(long.row);
    const text = String(rulesFor(long.op, undefined, ctx)[0]?.params.text);
    expect(text).toHaveLength(200);
    expect(text.endsWith("…")).toBe(true);
    const stranger = "01K00000000000000000000P99";
    const snap = fixed(stranger, { by_name: "Sam" });
    ctx.states.push(snap.row);
    expect(rulesFor(snap.op, undefined, ctx)[0]?.params.by).toBe("Sam");
  });

  it("a floor-only remark tells its writer, an operator, and nobody else — never a manager or a viewer", () => {
    const ctx = fixedWorld({ floor_only: true });
    const f = fixed(TOM);
    ctx.states.push(f.row);
    expect(rulesFor(f.op, undefined, ctx).map((d) => [d.person_id, d.kind])).toEqual([
      [OPR, "remark_fixed"],
    ]);
  });

  it("the same mechanic's notice for the same remark has one id, so a replay writes nothing twice", () => {
    const ctx = fixedWorld();
    const a = fixed(TOM, { at: 7_000 });
    const b = fixed(TOM, { at: 7_000 });
    ctx.states.push(a.row);
    const one = rulesFor(a.op, undefined, ctx)[0];
    const two = rulesFor(b.op, undefined, ctx)[0];
    expect(one?.id).toBe(two?.id);
    expect(one?.op_id).toBe(two?.op_id);
    // another mechanic's quick fix on the same remark tells again, with another id
    const other = fixed(MIA, { at: 7_000 });
    expect(rulesFor(other.op, undefined, ctx)[0]?.id).not.toBe(one?.id);
  });

  it("tells nothing for the writer's own comment, a system comment, a plain comment, or a kind on a request", () => {
    const ctx = fixedWorld();
    for (const f of [
      fixed(OPR),
      fixed(SYSTEM),
      fixed(TOM, { kind: undefined, body: "Checking it" }),
      fixed(TOM, {}, PLAIN),
    ]) {
      ctx.states.push(f.row);
      expect(rulesFor(f.op, undefined, ctx)).toEqual([]);
    }
  });

  it("the quick fix's own work order tells nobody: no wo_done to the reporter, no wo_assigned, no «Did it help?»", () => {
    const fields = {
      site_id: SITE,
      number: "WO-131",
      title: "Quick fix: Belt squeaks",
      status: "done",
      type: "corrective",
      quick_fix: true,
      assignee_id: TOM,
      closed_by: TOM,
      source_request_id: REMARK,
    };
    const ctx = fixedWorld();
    ctx.states.push(editable("work_order", QUICK, fields));
    expect(rulesFor(op("work_order", "create", TOM, fields, QUICK), undefined, ctx)).toEqual([]);
    // a plain work order done on the remark still tells the request's reporter (as before)
    const plain = { ...fields, quick_fix: false, assignee_id: MIA };
    ctx.states.splice(ctx.states.length - 1, 1, editable("work_order", QUICK, plain));
    expect(
      rulesFor(op("work_order", "create", MIA, plain, QUICK), undefined, ctx).map((d) => [
        d.person_id,
        d.kind,
      ]),
    ).toEqual([[OPR, "wo_done"]]);
  });

  it("a quick fix without a remark (§166.8) tells nobody either: no wo_done, no wo_assigned, no remark notice", () => {
    const fields = {
      site_id: SITE,
      number: "WO-132",
      title: "Quick fix on Press 4: belt tightened",
      status: "done",
      type: "corrective",
      quick_fix: true,
      assignee_id: TOM,
      closed_by: TOM,
    };
    const ctx = fixedWorld();
    ctx.states.push(editable("work_order", QUICK, fields));
    expect(rulesFor(op("work_order", "create", TOM, fields, QUICK), undefined, ctx)).toEqual([]);
    // not vacuous: the same work order without the mark, assigned to someone else, does tell
    const plain = { ...fields, quick_fix: false, assignee_id: MIA };
    ctx.states.splice(ctx.states.length - 1, 1, editable("work_order", QUICK, plain));
    expect(
      rulesFor(op("work_order", "create", TOM, plain, QUICK), undefined, ctx).map((d) => d.kind),
    ).toContain("wo_assigned");
  });
});
