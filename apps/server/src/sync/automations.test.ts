// Contracts §119.7–119.15: the engine through the real runtime — routing end to end, the line that
// goes down, a work order a rule made that triggers nothing, the owner's right, the invariant that
// refuses, five failures and the flood, a batch handed again, a crash after the push, the waits
// (armed, cancelled, fired, repeated, missed steps, a shift, "from now on", a restart, a restore, a
// hold) and the prune. The properties are in `automations.property.test.ts`.

import { SYSTEM_ACTOR_ID, ulid } from "@lkup/schema";
import { woStatusWrites } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionOpId } from "./automation-plan.ts";
import { type AutoWorld, autoWorld, MINUTE, resultOf } from "./automation-world.ts";
import { automationPausedIds, isAutomationOp } from "./automations.ts";

const worlds: AutoWorld[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const w of worlds.splice(0)) w.close();
});

async function world(): Promise<AutoWorld> {
  const w = await autoWorld();
  worlds.push(w);
  return w;
}

/** The request an operator's phone files on a machine: a human op, offline-first like the app. */
async function fileRequest(
  w: AutoWorld,
  assetId: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  w.s.clock.advance(1000);
  const op = await w.operator.node.localWrite({
    entity: "request",
    kind: "create",
    payload: {
      site_id: w.site,
      title: "Sparks from the panel",
      asset_id: assetId,
      reporter_id: w.operator.person_id,
      ...extra,
    },
  });
  const out = await w.operator.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
  return op.entity_id;
}

/** A second site the administrator is not a member of; Mia (manager at the first) manages it too. */
async function siteTwo(w: AutoWorld): Promise<string> {
  const {
    id: _i,
    created_at: _c,
    updated_at: _u,
    ...base
  } = (w.state("site", w.site)?.fields ?? {}) as Record<string, unknown>;
  const site2 = await w.write("site", "create", { ...base, name: "Plant 2" });
  await w.write("membership", "create", {
    person_id: w.manager.person_id,
    site_id: site2,
    role: "manager",
  });
  await w.settle();
  return site2;
}

const notice = (w: AutoWorld, person: string) => w.notes(person, "automation_notice");

/** `n` work orders created in one instance push: one batch for the follower, one minute for the cap. */
function burstWrites(w: AutoWorld, n: number) {
  const now = w.s.clock.now();
  return Array.from({ length: n }, (_, i) => ({
    entity: "work_order",
    entity_id: ulid(now + i),
    kind: "create" as const,
    payload: {
      site_id: w.site,
      title: `Burst ${i}`,
      status: "open",
      type: "corrective",
      priority: "low",
      created_at: now,
      updated_at: now,
    },
  }));
}

const ruleRow = (w: AutoWorld, id: string) =>
  w
    .runtime()
    .db.get<{ active: number; paused_reason: string | null; failures: number }>(
      "SELECT active, paused_reason, failures FROM automation_rule WHERE id = $id",
      { id },
    );

describe("routing, end to end (119.5, 119.6, 119.21)", () => {
  it("a request on a machine under the line gets its category, and the category's person is told", async () => {
    const w = await world();
    const id = w.rule({
      name: "Route requests",
      event: "request.created",
      conditions: { asset_ids: [w.ids.line] },
      actions: [
        { type: "set_category", category_id: w.ids.category },
        {
          type: "notify",
          to: [{ category_responsible: true }],
          note: "Look at {number} on {asset}",
        },
      ],
    });
    const req = await fileRequest(w, w.ids.child);
    await w.settle();

    const state = w.state("request", req);
    expect(state?.fields.category_id).toBe(w.ids.category);
    // the write is the rule's: History will say so (step 4); here, the op carries its marker
    const op = w
      .runtime()
      .authority.log.findLast((e) => e.op.entity === "request" && e.op.kind === "update")?.op;
    expect(op?.actor_id).toBe("00000000000000000000000000");
    expect(op?.payload._rule).toEqual({ id });
    expect(op?.payload._base).toEqual({ category_id: null });
    expect(isAutomationOp(op as never)).toBe(true);

    const [run] = w.runs(id);
    expect(run).toMatchObject({
      status: "done",
      entity: "request",
      entity_id: req,
      step: 0,
      rule_name: "Route requests",
    });
    expect(resultOf(run as never)).toEqual([
      ["set_category", "done", null],
      ["notify", "done", null],
    ]);

    // Tom is the category's responsible person: one notice, with the note filled and the rule's name
    const [n] = notice(w, w.tech.person_id);
    expect(notice(w, w.tech.person_id)).toHaveLength(1);
    expect(n?.cls === "editable" && n.fields.params).toMatchObject({
      rule: "Route requests",
      line: "request_created",
      number: expect.stringMatching(/^REQ-/),
      asset: expect.stringContaining("Press 1"),
    });
    expect(n?.cls === "editable" && n.fields.entity).toBe("request");
    expect(
      n?.cls === "editable" && String((n.fields.params as Record<string, unknown>).note),
    ).toContain("Look at REQ-");
    // nobody else was named
    expect(notice(w, w.manager.person_id)).toHaveLength(0);
  });

  it("a request elsewhere is left alone; an event for a rule of another kind makes no run", async () => {
    const w = await world();
    const other = await w.write("asset", "create", { site_id: w.site, name: "Furnace" });
    w.rule({
      event: "request.created",
      conditions: { asset_ids: [w.ids.line] },
      actions: [{ type: "set_category", category_id: w.ids.category }],
    });
    w.rule({
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "critical" }],
    });
    const req = await fileRequest(w, other);
    await w.settle();
    expect(
      w.state("request", req)?.cls === "editable" && w.state("request", req)?.fields.category_id,
    ).toBeFalsy();
    expect(w.runs()).toEqual([]);
  });

  it("no double for the person assigned: wo_assigned is the only message Tom gets", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      actions: [
        { type: "assign", to: { person_id: w.tech.person_id } },
        {
          type: "notify",
          to: [{ person_id: w.tech.person_id }, { person_id: w.manager.person_id }],
          note: null,
        },
      ],
    });
    const wo = await w.write("work_order", "create", {
      site_id: w.site,
      title: "Pump leaking",
      status: "open",
      type: "corrective",
      priority: "medium",
    });
    await w.settle();
    const state = w.state("work_order", wo);
    expect(state?.cls === "editable" && state.fields.assignee_id).toBe(w.tech.person_id);
    expect(w.notes(w.tech.person_id, "wo_assigned")).toHaveLength(1);
    expect(notice(w, w.tech.person_id)).toHaveLength(0);
    expect(notice(w, w.manager.person_id)).toHaveLength(1);
    const run = w.runs(id)[0];
    expect(resultOf(run as never)).toEqual([
      ["assign", "done", null],
      ["notify", "done", null],
    ]);
    expect(JSON.parse(run?.results ?? "[]")[1].people).toEqual([w.manager.person_id]);
  });
});

describe("the line goes down (119.5 create_work_order)", () => {
  async function stop(w: AutoWorld, extra: Record<string, unknown> = {}): Promise<string> {
    w.s.clock.advance(1000);
    const op = await w.tech.node.localWrite({
      entity: "downtime_event",
      kind: "create",
      payload: {
        site_id: w.site,
        asset_id: w.ids.child,
        started_at: w.s.clock.now(),
        reason: "breakdown",
        ...extra,
      },
    });
    await w.tech.sync();
    return op.entity_id;
  }

  it("makes the work order from the template on the machine, assigned, linked to the stop, and a rule on work orders leaves it alone", async () => {
    const w = await world();
    const down = w.rule({
      name: "Line is down",
      event: "downtime.started",
      conditions: { asset_ids: [w.ids.line] },
      actions: [
        {
          type: "create_work_order",
          template_id: w.ids.template,
          assign_to: { person_id: w.tech.person_id },
        },
        { type: "notify", to: [{ role: "site_managers" }], note: null },
      ],
    });
    const raise = w.rule({
      name: "Raise",
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "critical" }],
    });
    const stopId = await stop(w);
    await w.settle();

    const [run] = w.runs(down);
    expect(run).toMatchObject({ status: "done", entity: "downtime_event", entity_id: stopId });
    const made = JSON.parse(run?.results ?? "[]")[0].created as { entity: string; id: string };
    expect(made.entity).toBe("work_order");
    const wo = w.state("work_order", made.id);
    expect(wo?.cls === "editable" && wo.fields).toMatchObject({
      title: "Inspect the machine",
      type: "inspection",
      priority: "high", // the template's, not raised to critical: a rule's work order triggers no rule
      status: "open",
      asset_id: w.ids.child,
      assignee_id: w.tech.person_id,
      template_id: w.ids.template,
      site_id: w.site,
    });
    const linked = w.state("downtime_event", stopId);
    expect(linked?.cls === "editable" && linked.fields.work_order_id).toBe(made.id);
    // the second rule never ran for the work order the first one made
    expect(w.runs(raise)).toEqual([]);
    // Tom has wo_assigned; the manager has the rule's notice for the stop, which opens the asset
    expect(w.notes(w.tech.person_id, "wo_assigned")).toHaveLength(1);
    const [n] = notice(w, w.manager.person_id);
    expect(n?.cls === "editable" && n.fields.entity).toBe("asset");
    expect(n?.cls === "editable" && n.fields.entity_id).toBe(w.ids.child);
  });

  it("a stop that names a request or a work order is skipped: stop_has_work", async () => {
    const w = await world();
    const id = w.rule({
      event: "downtime.started",
      actions: [{ type: "create_work_order", template_id: w.ids.template, assign_to: null }],
    });
    const req = await fileRequest(w, w.ids.child);
    await stop(w, { request_id: req });
    await w.settle();
    const [run] = w.runs(id);
    expect(run).toMatchObject({ status: "skipped" });
    expect(resultOf(run as never)).toEqual([["create_work_order", "skipped", "stop_has_work"]]);
    expect([...w.runtime().authority.store.scan("work_order")]).toHaveLength(0);
  });
});

describe("the owner's right and the refusals (119.11, 119.14)", () => {
  it("a manager made technician: the next run is skipped owner_gone, the rule switches itself off, one notice per administrator and the owner, one audit", async () => {
    const w = await world();
    const id = w.rule({
      name: "Escalate",
      event: "work_order.created",
      owner_id: w.manager.person_id,
      actions: [{ type: "raise_priority", priority: "critical" }],
    });
    // the manager's membership falls to technician
    const membership = [...w.runtime().authority.store.scan("membership")].find(
      (m) => m.cls === "editable" && m.fields.person_id === w.manager.person_id,
    );
    if (!membership) throw new Error("no membership");
    await w.write("membership", "update", { role: "technician" }, membership.entity_id);
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "Late",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();

    const row = w
      .runtime()
      .db.get<{ active: number; paused_reason: string; paused_at: number }>(
        "SELECT active, paused_reason, paused_at FROM automation_rule WHERE id = $id",
        { id },
      );
    expect(row).toMatchObject({ active: 0, paused_reason: "owner" });
    expect(w.runs(id)[0]).toMatchObject({ status: "skipped", error: "owner_gone" });
    const paused = w.notes(undefined, "automation_paused");
    // the administrator and the owner (still a live person)
    expect(paused.map((n) => n.cls === "editable" && n.fields.person_id).sort()).toEqual(
      [w.admin.person_id, w.manager.person_id].sort(),
    );
    expect(paused[0]?.cls === "editable" && paused[0].fields).toMatchObject({
      entity: "automation",
      entity_id: id,
      params: { name: "Escalate", reason: "owner" },
    });
    const ids = automationPausedIds(id, row?.paused_at ?? 0, w.admin.person_id);
    expect(w.state("notification", ids.notification)).toBeDefined();
    const audit = w
      .runtime()
      .listAudit()
      .filter((e) => e.what === "automation_paused");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.who).toBeNull();
    expect(audit[0]?.detail).toMatchObject({ rule_id: id, reason: "owner" });
    // the work order was not touched
    const wo = [...w.runtime().authority.store.scan("work_order")][0];
    expect(wo?.cls === "editable" && wo.fields.priority).toBe("low");
  });

  it("an owner who lost every membership: the rule switches itself off instead of writing (the section's rule for an owner who lost the rights; contracts §118.3)", async () => {
    const w = await world();
    const id = w.rule({
      name: "Escalate",
      event: "work_order.created",
      owner_id: w.manager.person_id,
      actions: [{ type: "raise_priority", priority: "critical" }],
    });
    // the manager is taken off every site: the person keeps a row and a role, and has no site
    for (const m of [...w.runtime().authority.store.scan("membership")]) {
      if (m.cls === "editable" && m.fields.person_id === w.manager.person_id) {
        await w.write("membership", "delete", {}, m.entity_id);
      }
    }
    const wo = await w.write("work_order", "create", {
      site_id: w.site,
      title: "Late",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(w.svc().ownerOk(w.svc().rule(id) as never)).toBe(false);
    const row = w
      .runtime()
      .db.get<{ active: number; paused_reason: string }>(
        "SELECT active, paused_reason FROM automation_rule WHERE id = $id",
        { id },
      );
    expect(row).toMatchObject({ active: 0, paused_reason: "owner" });
    expect(w.runs(id)[0]).toMatchObject({ status: "skipped", error: "owner_gone" });
    // nothing was written for the record
    const state = w.state("work_order", wo);
    expect(state?.cls === "editable" && state.fields.priority).toBe("low");
    expect(
      w
        .runtime()
        .authority.log.some(
          (e) => e.op.actor_id === "00000000000000000000000000" && e.op.payload._rule,
        ),
    ).toBe(false);
  });

  it("an owner whose custom role has the switch off is refused that action, and the run log says why (contracts §118.2, §119.17 a)", async () => {
    const w = await world();
    const id = w.rule({
      name: "Line is down",
      event: "downtime.started",
      owner_id: w.manager.person_id,
      actions: [
        { type: "create_work_order", template_id: w.ids.template, assign_to: null },
        { type: "notify", to: [{ role: "site_managers" }], note: null },
      ],
    });
    // a manager without «create work orders»
    const role = await w.write("custom_role", "create", {
      name: "Manager without work orders",
      base_role: "manager",
      switches: ["create_work_orders"],
    });
    const membership = [...w.runtime().authority.store.scan("membership")].find(
      (m) => m.cls === "editable" && m.fields.person_id === w.manager.person_id,
    );
    if (!membership) throw new Error("no membership");
    await w.write(
      "membership",
      "update",
      { role: "manager", custom_role_id: role },
      membership.entity_id,
    );
    const stop = await w.write("downtime_event", "create", {
      site_id: w.site,
      asset_id: w.ids.child,
      started_at: w.s.clock.now(),
      reason: "breakdown",
    });
    await w.settle();
    const [run] = w.runs(id);
    expect(run?.status).toBe("partial");
    const [made, told] = resultOf(run as never);
    expect(made?.[0]).toBe("create_work_order");
    expect(made?.[1]).toBe("failed");
    expect(made?.[2]).toMatch(/^owner_not_allowed: /);
    expect(told).toEqual(["notify", "done", null]);
    // no work order, and the stop is not linked
    expect([...w.runtime().authority.store.scan("work_order")]).toHaveLength(0);
    const linked = w.state("downtime_event", stop);
    expect(linked?.cls === "editable" && linked.fields.work_order_id).toBeFalsy();
    // the same rule's owner back to the plain manager role is allowed (the check is the live one)
    await w.write(
      "membership",
      "update",
      { role: "manager", custom_role_id: null },
      membership.entity_id,
    );
    w.s.clock.advance(MINUTE);
    const stop2 = await w.write("downtime_event", "create", {
      site_id: w.site,
      asset_id: w.ids.child,
      started_at: w.s.clock.now(),
      reason: "breakdown",
    });
    await w.settle();
    const runs = w.runs(id);
    expect(runs).toHaveLength(2);
    expect(resultOf(runs.find((r) => r.entity_id === stop2) as never)[0]).toEqual([
      "create_work_order",
      "done",
      null,
    ]);
    expect([...w.runtime().authority.store.scan("work_order")]).toHaveLength(1);
  });

  it("an org-wide rule needs an administrator owner", async () => {
    const w = await world();
    const id = w.rule({
      site_id: null,
      event: "work_order.created",
      owner_id: w.manager.person_id, // not an administrator
      actions: [{ type: "raise_priority", priority: "critical" }],
    });
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(w.runs(id)[0]).toMatchObject({ status: "skipped", error: "owner_gone" });
    const admin = w.rule({
      site_id: null,
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "y",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(w.runs(admin).map((r) => r.status)).toEqual(["done"]);
  });

  it("an invariant that refuses is a failed action with the authority's reason, and five in a row switch the rule off", async () => {
    const w = await world();
    const id = w.rule({
      name: "Assign Tom",
      event: "work_order.created",
      actions: [{ type: "assign", to: { person_id: w.tech.person_id } }],
    });
    // Between the plan and the push Tom becomes a helper of the work order: the authority refuses
    // `helper_is_assignee`, which no guard of the planner could have seen.
    const rt = w.runtime();
    const real = rt.instanceOps.bind(rt);
    vi.spyOn(rt, "instanceOps").mockImplementation(async (writes) => {
      const first = writes[0];
      if (
        first &&
        first.entity === "work_order" &&
        first.kind === "update" &&
        "assignee_id" in first.payload
      ) {
        await real([
          {
            entity: "work_order",
            entity_id: first.entity_id,
            kind: "update",
            payload: { helper_ids: [w.tech.person_id], updated_at: w.s.clock.now() },
          },
        ]);
      }
      return real(writes);
    });
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
      made.push(
        await w.write("work_order", "create", {
          site_id: w.site,
          title: `Job ${i}`,
          status: "open",
          type: "corrective",
          priority: "low",
        }),
      );
      w.s.clock.advance(1000);
      await w.settle();
      const failures = w
        .runtime()
        .db.get<{ failures: number }>("SELECT failures FROM automation_rule WHERE id = $id", {
          id,
        })?.failures;
      expect(failures).toBe(i + 1);
    }
    const runs = w.runs(id);
    expect(runs.map((r) => r.status)).toEqual(["failed", "failed", "failed", "failed", "failed"]);
    expect(resultOf(runs[0] as never)).toEqual([["assign", "failed", "helper_is_assignee"]]);
    const row = w
      .runtime()
      .db.get<{ active: number; paused_reason: string; last_status: string }>(
        "SELECT active, paused_reason, last_status FROM automation_rule WHERE id = $id",
        { id },
      );
    expect(row).toMatchObject({ active: 0, paused_reason: "failing", last_status: "failed" });
    expect(w.notes(undefined, "automation_paused")).toHaveLength(2); // admin + owner
    // switched off: the sixth work order makes no run
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "Job 6",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(w.runs(id)).toHaveLength(5);
    expect(made).toHaveLength(5);
  });

  it("a done run clears the count and a skipped one leaves it", async () => {
    const w = await world();
    const id = w.rule({ event: "work_order.created", actions: [{ type: "set_due", minutes: 60 }] });
    w.runtime().db.run("UPDATE automation_rule SET failures = 3 WHERE id = $id", { id });
    // a work order with a due date: the action is skipped, the count stays
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "a",
      status: "open",
      type: "corrective",
      priority: "low",
      due_at: w.s.clock.now() + 1e7,
    });
    await w.settle();
    expect(
      w
        .runtime()
        .db.get<{ failures: number }>("SELECT failures FROM automation_rule WHERE id = $id", { id })
        ?.failures,
    ).toBe(3);
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "b",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(
      w
        .runtime()
        .db.get<{ failures: number }>("SELECT failures FROM automation_rule WHERE id = $id", { id })
        ?.failures,
    ).toBe(0);
  });

  it("a burst is cut, never punished: of 65 events in a minute 60 run, 5 are written skipped (rate_limited, not retried), the rule stays on (review A)", async () => {
    const w = await world();
    const id = w.rule({
      name: "Noisy",
      event: "work_order.created",
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    const res = await w.runtime().instanceOps(burstWrites(w, 65));
    expect(res.rejected).toEqual([]);
    await w.settle();
    const runs = w.runs(id);
    expect(runs).toHaveLength(65);
    expect(runs.filter((r) => r.error === "rate_limited")).toHaveLength(5);
    expect(
      runs.filter((r) => r.error === "rate_limited").every((r) => r.status === "skipped"),
    ).toBe(true);
    // the 60 within the cap were executed: a notice each, and none was refused as rule_off
    expect(runs.filter((r) => r.status === "done")).toHaveLength(60);
    expect(runs.filter((r) => r.error === "rule_off")).toHaveLength(0);
    expect(w.notes(w.manager.person_id, "automation_notice")).toHaveLength(60);
    // the five are not retried: another settle changes nothing
    await w.settle();
    expect(w.runs(id).filter((r) => r.error === "rate_limited")).toHaveLength(5);
    expect(w.runs(id).filter((r) => r.status === "done")).toHaveLength(60);
    expect(ruleRow(w, id)).toMatchObject({ active: 1, paused_reason: null, failures: 0 });
    expect(w.notes(undefined, "automation_paused")).toEqual([]);
  });

  it("the ported review test A: one operator's offline outbox of 61 requests does not switch off an administrator's org-wide routing rule, and 60 of the 61 are routed", async () => {
    const w = await world();
    const id = w.rule({
      name: "Route everything",
      site_id: null,
      owner_id: w.admin.person_id,
      event: "request.created",
      actions: [{ type: "set_category", category_id: w.ids.category }],
    });
    const reqs: string[] = [];
    for (let i = 0; i < 61; i++) {
      const op = await w.operator.node.localWrite({
        entity: "request",
        kind: "create",
        payload: { site_id: w.site, title: `Req ${i}`, reporter_id: w.operator.person_id },
      });
      reqs.push(op.entity_id);
    }
    const out = await w.operator.sync();
    expect(out.push?.rejected ?? []).toEqual([]);
    await w.settle();
    expect(ruleRow(w, id)).toMatchObject({ active: 1, paused_reason: null });
    const routed = reqs.filter((r) => w.state("request", r)?.fields.category_id === w.ids.category);
    expect(routed).toEqual(reqs.slice(0, 60)); // the first 60 in order; the 61st is the one cut
    const runs = w.runs(id);
    expect(runs.filter((r) => r.error === "rate_limited")).toHaveLength(1);
    expect(runs.filter((r) => r.error === "rule_off")).toHaveLength(0);
    expect(w.notes(undefined, "automation_paused")).toEqual([]);
  });

  it("the limit hit in three consecutive minutes switches the rule off (flood); the runs made before the pause still execute", async () => {
    const w = await world();
    const id = w.rule({
      name: "Loop",
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    // Start at a minute boundary so each burst falls in its own minute.
    w.s.clock.advance(MINUTE - (w.s.clock.now() % MINUTE));
    for (let m = 0; m < 3; m++) {
      const res = await w.runtime().instanceOps(burstWrites(w, 65));
      expect(res.rejected).toEqual([]);
      await w.settle();
      if (m < 2) expect(ruleRow(w, id)).toMatchObject({ active: 1, paused_reason: null });
      w.s.clock.advance(MINUTE);
    }
    expect(ruleRow(w, id)).toMatchObject({ active: 0, paused_reason: "flood" });
    const runs = w.runs(id);
    // 60 executed in each of the three minutes, among them the 60 of the minute that tripped it
    expect(runs.filter((r) => r.status === "done")).toHaveLength(180);
    // five cut in each of the first two minutes, one in the third: that one tripped it, and the
    // rest of that batch skips a rule that is off
    expect(runs.filter((r) => r.error === "rate_limited")).toHaveLength(11);
    expect(runs.filter((r) => r.error === "rule_off")).toHaveLength(0);
    // announced as before: one notice per administrator and for the owner, one audit
    const told = w.notes(undefined, "automation_paused");
    expect(told.length).toBeGreaterThan(0);
    expect(
      told.every(
        (n) => n.cls === "editable" && (n.fields.params as { reason: string }).reason === "flood",
      ),
    ).toBe(true);
    // and it stays off: a fourth minute makes no run
    const before = w.runs(id).length;
    await w.runtime().instanceOps(burstWrites(w, 3));
    await w.settle();
    expect(w.runs(id)).toHaveLength(before);
  });

  it("two minutes of limit hits with a quiet one between do not pause, and the rows skipped as rate_limited never count toward the next minute's cap", async () => {
    const w = await world();
    const id = w.rule({
      name: "Bursty",
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    w.s.clock.advance(MINUTE - (w.s.clock.now() % MINUTE));
    // minute 0 and minute 2 hit the limit, minute 1 is quiet: never three in a row
    await w.runtime().instanceOps(burstWrites(w, 70));
    await w.settle();
    w.s.clock.advance(2 * MINUTE);
    await w.runtime().instanceOps(burstWrites(w, 70));
    await w.settle();
    w.s.clock.advance(MINUTE);
    await w.runtime().instanceOps(burstWrites(w, 70));
    await w.settle();
    expect(ruleRow(w, id)).toMatchObject({ active: 1, paused_reason: null });
    // Of the 210, 60 per burst were let through: the skipped rows did not eat into the next minute's cap
    expect(w.runs(id).filter((r) => r.status === "done")).toHaveLength(180);
    expect(w.runs(id).filter((r) => r.error === "rate_limited")).toHaveLength(30);
  });

  it("more than ten rules for one event: the rest are written skipped (too_many_rules)", async () => {
    const w = await world();
    const ids = Array.from({ length: 12 }, (_, i) =>
      w.rule({
        name: `R${i}`,
        event: "work_order.created",
        actions: [{ type: "raise_priority", priority: "high" }],
      }),
    );
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    const all = w.runs();
    expect(
      all
        .filter((r) => r.error === "too_many_rules")
        .map((r) => r.rule_id)
        .sort(),
    ).toEqual(ids.slice(10).sort());
    expect(all.filter((r) => r.status === "done" || r.status === "skipped")).toHaveLength(12);
  });

  it("a rule switched off before its run is executed: skipped rule_off, no count", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.s.runtime.followers.runNow();
    expect(w.runs(id)[0]?.status).toBe("pending");
    w.runtime().db.run("UPDATE automation_rule SET active = 0 WHERE id = $id", { id });
    await w.svc().pumpNow();
    expect(w.runs(id)[0]).toMatchObject({ status: "skipped", error: "rule_off" });
  });
});

describe("an org-wide rule works where its owner has a role (119.4, 119.11; review D)", () => {
  it("the ported review test D: at a site where the administrator has no role the rule does not match — no failed run, no pause — and it goes on working at the site where they do", async () => {
    const w = await world();
    const site2 = await siteTwo(w);
    const id = w.rule({
      name: "Tell managers of every new request",
      site_id: null,
      owner_id: w.admin.person_id,
      event: "request.created",
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    for (let i = 0; i < 6; i++) {
      w.s.clock.advance(1000);
      await w.write("request", "create", { site_id: site2, title: `S2 req ${i}`, status: "new" });
      await w.settle();
    }
    expect(w.runs(id)).toEqual([]); // not a match: no run to fail
    expect(ruleRow(w, id)).toMatchObject({ active: 1, paused_reason: null, failures: 0 });
    // at the administrator's own site it works
    w.s.clock.advance(1000);
    await w.write("request", "create", { site_id: w.site, title: "Here", status: "new" });
    await w.settle();
    const runs = w.runs(id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "done", site_id: w.site });
    expect(ruleRow(w, id)).toMatchObject({ active: 1, paused_reason: null, failures: 0 });
  });

  it("a wait arms no timer for a record at such a site, nor does the scan at start", async () => {
    const w = await world();
    const site2 = await siteTwo(w);
    const id = w.rule({
      name: "Requests wait",
      site_id: null,
      owner_id: w.admin.person_id,
      wait: "request.new",
      after_min: 5,
      active_since: 0,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    const there = await w.write("request", "create", {
      site_id: site2,
      title: "There",
      status: "new",
    });
    const here = await w.write("request", "create", {
      site_id: w.site,
      title: "Here",
      status: "new",
    });
    await w.settle();
    expect(w.timers(id).map((t) => t.entity_id)).toEqual([here]);
    // the scan at start (a restart, a restore) judges the same
    w.runtime().db.run("DELETE FROM automation_timer");
    await w.svc().reconcileAll();
    expect(w.timers(id).map((t) => t.entity_id)).toEqual([here]);
    expect(there).not.toBe(here);
    // five minutes on, only the record at the administrator's site fires, and nothing fails
    w.s.clock.advance(5 * MINUTE + 1000);
    await w.settle();
    expect(w.runs(id)).toHaveLength(1);
    expect(w.runs(id)[0]).toMatchObject({ status: "done", entity_id: here });
    expect(ruleRow(w, id)).toMatchObject({ active: 1, failures: 0 });
  });

  it("an owner who lost every site is still found gone by the run (owner_gone), not silently ignored by the match", async () => {
    const w = await world();
    const id = w.rule({
      name: "Org-wide, owner a manager now",
      site_id: null,
      owner_id: w.manager.person_id, // not an administrator: the owner test fails
      event: "request.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    await w.write("request", "create", { site_id: w.site, title: "x", status: "new" });
    await w.settle();
    expect(w.runs(id)[0]).toMatchObject({ status: "skipped", error: "owner_gone" });
    expect(ruleRow(w, id)).toMatchObject({ active: 0, paused_reason: "owner" });
  });
});

describe("the caps are per scope (119.1, 119.7; review I)", () => {
  it("the engine reads every active rule, however many scopes hold their fifty", async () => {
    const w = await world();
    const site2 = await siteTwo(w);
    const actions = [{ type: "raise_priority" as const, priority: "high" as const }];
    for (const site of [w.site, site2, null]) {
      for (let i = 0; i < 50; i++) {
        w.rule({ name: `R${i}`, site_id: site, owner_id: w.admin.person_id, actions });
      }
    }
    expect(w.svc().activeRules()).toHaveLength(150);
  });

  it("rows written skipped as too_many_rules never count toward a rule's cap or its flood: a rule that is sometimes the eleventh still runs for the other events", async () => {
    const w = await world();
    // ten rules that match only low-priority work orders, then one that matches them all
    for (let i = 0; i < 10; i++) {
      w.rule({
        name: `Low only ${i}`,
        event: "work_order.created",
        conditions: { priorities: ["low"] },
        actions: [{ type: "set_due", minutes: 60 }],
      });
    }
    const all = w.rule({
      name: "Every one",
      event: "work_order.created",
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    const make = (n: number, priority: string) => {
      const now = w.s.clock.now();
      return Array.from({ length: n }, (_, i) => ({
        entity: "work_order",
        entity_id: ulid(now + i + (priority === "low" ? 0 : 500)),
        kind: "create" as const,
        payload: {
          site_id: w.site,
          title: `${priority} ${i}`,
          status: "open",
          type: "corrective",
          priority,
          created_at: now,
          updated_at: now,
        },
      }));
    };
    // 50 low ones: for each, «Every one» is the eleventh and is written skipped (too_many_rules);
    // then 55 high ones, for which it is the first and runs. 50 + 55 rows are over 60, planned runs are 55.
    const res = await w.runtime().instanceOps([...make(50, "low"), ...make(55, "high")]);
    expect(res.rejected).toEqual([]);
    await w.settle();
    const runs = w.runs(all);
    expect(runs.filter((r) => r.error === "too_many_rules")).toHaveLength(50);
    expect(runs.filter((r) => r.status === "done")).toHaveLength(55);
    expect(runs.filter((r) => r.error === "rate_limited")).toHaveLength(0);
    expect(ruleRow(w, all)).toMatchObject({ active: 1, paused_reason: null });
  });
});

describe("the run's last look at its record (119.11; review G)", () => {
  const wo = (w: AutoWorld, over: Record<string, unknown> = {}) =>
    w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
      ...over,
    });

  it("a record that changed after the run was made, so that the conditions no longer hold, ends skipped (no_longer_matches) and nothing is written", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      conditions: { priorities: ["low"] },
      actions: [{ type: "assign", to: { person_id: w.tech.person_id } }],
    });
    const changed = await wo(w);
    const same = await wo(w, { title: "unchanged" });
    await w.runtime().followers.runNow();
    expect(w.runs(id).map((r) => r.status)).toEqual(["pending", "pending"]);
    // before the pump looks at the runs, a person raises one of the work orders
    await w.write("work_order", "update", { priority: "high" }, changed);
    await w.svc().pumpNow();
    const run = (entity: string) => w.runs(id).find((r) => r.entity_id === entity);
    expect(run(changed)).toMatchObject({ status: "skipped", error: "no_longer_matches" });
    expect(
      w.state("work_order", changed)?.cls === "editable" &&
        w.state("work_order", changed)?.fields.assignee_id,
    ).toBeFalsy();
    expect(run(same)).toMatchObject({ status: "done" });
    expect(ruleRow(w, id)).toMatchObject({ active: 1, failures: 0 }); // a skip is no failure
  });

  it("an organization-wide rule's run whose record moved to another site ends skipped (no_longer_matches)", async () => {
    const w = await world();
    const site2 = await siteTwo(w);
    // the administrator holds a role at both sites, so only the move can stop the run
    await w.write("membership", "create", {
      person_id: w.admin.person_id,
      site_id: site2,
      role: "admin",
    });
    await w.settle();
    const id = w.rule({
      site_id: null,
      owner_id: w.admin.person_id,
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    const moved = await wo(w);
    await w.runtime().followers.runNow();
    await w.write("work_order", "update", { site_id: site2 }, moved);
    await w.svc().pumpNow();
    expect(w.runs(id)[0]).toMatchObject({ status: "skipped", error: "no_longer_matches" });
    const now = w.state("work_order", moved);
    expect(now?.cls === "editable" && now.fields.priority).toBe("low");
  });

  it("an organization-wide rule's owner who lost the role at the record's site meanwhile: skipped (no_longer_matches), not a failure that counts toward the pause", async () => {
    const w = await world();
    const site2 = await siteTwo(w);
    const membership = await w.write("membership", "create", {
      person_id: w.admin.person_id,
      site_id: site2,
      role: "admin",
    });
    await w.settle();
    const id = w.rule({
      site_id: null,
      owner_id: w.admin.person_id,
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    await wo(w, { site_id: site2 });
    await w.runtime().followers.runNow();
    expect(w.runs(id)[0]?.status).toBe("pending");
    await w.write("membership", "delete", {}, membership);
    await w.svc().pumpNow();
    expect(w.runs(id)[0]).toMatchObject({ status: "skipped", error: "no_longer_matches" });
    expect(ruleRow(w, id)).toMatchObject({ active: 1, failures: 0 });
  });

  it("a run that had begun — its own write is on the log — is not looked at again after a crash: it finishes as it began, though its own write changed the record", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      // the first action changes what the condition reads: «low» is no longer true once it has run
      conditions: { priorities: ["low"] },
      actions: [
        { type: "raise_priority", priority: "high" },
        { type: "notify", to: [{ role: "site_managers" }], note: null },
      ],
    });
    const record = await wo(w);
    await w.settle();
    const first = w.runs(id)[0];
    expect(first).toMatchObject({ status: "done" });
    expect(resultOf(first as never)).toEqual([
      ["raise_priority", "done", null],
      ["notify", "done", null],
    ]);
    const seq = w.runtime().authority.seq_high;
    // the crash: the results were never written, the run is pending again
    w.runtime().db.run(
      "UPDATE automation_run SET status = 'pending', results = NULL, finished_at = NULL, next_at = $now, attempts = 0 WHERE id = $id",
      { id: first?.id ?? "", now: w.s.clock.now() },
    );
    await w.svc().pumpNow();
    const again = w.runs(id)[0];
    expect(again).toMatchObject({ status: "done", error: null });
    expect(resultOf(again as never)).toEqual(resultOf(first as never));
    expect(w.runtime().authority.seq_high).toBe(seq); // nothing written twice
    const state = w.state("work_order", record);
    expect(state?.cls === "editable" && state.fields.priority).toBe("high");
  });

  it("the event's own condition, the new status, is not judged again: a work order that moved on since still gets its run", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.status_changed",
      conditions: { statuses: ["in_progress"] },
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    const record = await wo(w);
    await w.settle();
    const step = async (from: string, to: string) => {
      w.s.clock.advance(1000);
      const now = w.s.clock.now();
      const writes = woStatusWrites({
        workOrderId: record,
        from,
        to,
        now,
        personId: w.manager.person_id,
      } as never).map((x) =>
        x.kind === "append"
          ? { ...x, entity_id: ulid(now), payload: { ...x.payload, by: SYSTEM_ACTOR_ID, at: now } }
          : { ...x, payload: { ...x.payload, updated_at: now } },
      );
      const res = await w.runtime().instanceOps(
        writes.map((x) => ({
          entity: x.entity,
          entity_id: x.entity_id ?? ulid(now),
          kind: x.kind,
          payload: x.payload,
        })) as never,
      );
      expect(res.rejected).toEqual([]);
    };
    await step("open", "in_progress");
    await w.runtime().followers.runNow();
    expect(w.runs(id).map((r) => r.status)).toEqual(["pending"]);
    await step("in_progress", "done"); // the work order is done before the pump looks
    await w.svc().pumpNow();
    expect(w.runs(id)[0]).toMatchObject({ status: "done", error: null });
  });
});

describe("the order of the list decides (119.1, 119.11; review B)", () => {
  it("the ported review test B: of two rules for one event the one higher in the list wins the field it fills, on 12 work orders of 12", async () => {
    const w = await world();
    // position 1 assigns Tom, position 2 assigns Mia: "rules are tried in the order of the list".
    // The second is made first, so neither the creation order nor the ids give the answer away.
    w.rule({
      name: "Second: Mia",
      position: 2,
      event: "work_order.created",
      actions: [{ type: "assign", to: { person_id: w.manager.person_id } }],
    });
    w.rule({
      name: "First: Tom",
      position: 1,
      event: "work_order.created",
      actions: [{ type: "assign", to: { person_id: w.tech.person_id } }],
    });
    const wos: string[] = [];
    for (let i = 0; i < 12; i++) {
      w.s.clock.advance(1000);
      wos.push(
        await w.write("work_order", "create", {
          site_id: w.site,
          title: `WO ${i}`,
          status: "open",
          type: "corrective",
          priority: "low",
        }),
      );
    }
    await w.settle();
    const toTom = wos.filter(
      (id) => w.state("work_order", id)?.fields.assignee_id === w.tech.person_id,
    );
    expect(toTom).toHaveLength(12);
  });

  it("runs of one event execute by the rule's position as it is when they run, and the events in the order of their ops", async () => {
    const w = await world();
    const a = w.rule({
      name: "A",
      position: 1,
      event: "work_order.created",
      actions: [{ type: "assign", to: { person_id: w.tech.person_id } }],
    });
    const b = w.rule({
      name: "B",
      position: 2,
      event: "work_order.created",
      actions: [{ type: "assign", to: { person_id: w.manager.person_id } }],
    });
    const wos: string[] = [];
    for (let i = 0; i < 3; i++) {
      wos.push(
        await w.write("work_order", "create", {
          site_id: w.site,
          title: `WO ${i}`,
          status: "open",
          type: "corrective",
          priority: "low",
        }),
      );
    }
    await w.runtime().followers.runNow();
    // the list is put in another order after the runs were made and before they execute
    w.runtime().db.run("UPDATE automation_rule SET position = 2 WHERE id = $id", { id: a });
    w.runtime().db.run("UPDATE automation_rule SET position = 1 WHERE id = $id", { id: b });
    await w.svc().pumpNow();
    expect(wos.map((id) => w.state("work_order", id)?.fields.assignee_id)).toEqual(
      wos.map(() => w.manager.person_id),
    );
    // the rule ops reached the log in the order of the work orders' own ops
    const written = w
      .runtime()
      .authority.log.filter((e) => e.op.actor_id === SYSTEM_ACTOR_ID && e.op.payload._rule)
      .map((e) => e.op.entity_id);
    expect(written).toEqual(wos);
  });
});

describe("waits are rate-limited too (119.8 d, 119.10; review C)", () => {
  /** `n` work orders created at once, all unassigned and open: n wait timers for «work order unassigned». */
  async function unassigned(w: AutoWorld, n: number, title: string): Promise<void> {
    const now = w.s.clock.now();
    const writes = Array.from({ length: n }, (_, i) => ({
      entity: "work_order",
      entity_id: ulid(now + i),
      kind: "create" as const,
      payload: {
        site_id: w.site,
        title: `${title} ${i}`,
        status: "open",
        type: "preventive",
        priority: "low",
        created_at: now,
        updated_at: now,
      },
    }));
    const res = await w.runtime().instanceOps(writes);
    expect(res.rejected).toEqual([]);
  }

  it("the ported review test C: 150 timers of one rule fall due together and fire 60 a minute, in the timers' order, nothing dropped, the rule stays on", async () => {
    const w = await world();
    const id = w.rule({
      name: "Unassigned 5 min",
      wait: "work_order.unassigned",
      after_min: 5,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    w.s.clock.advance(1000);
    await unassigned(w, 150, "PM");
    await w.settle();
    const timers = w.timers(id);
    expect(timers).toHaveLength(150);
    const inOrder = [...timers].sort(
      (a, b) => (a.next_at ?? 0) - (b.next_at ?? 0) || (a.id < b.id ? -1 : 1),
    );

    w.s.clock.advance(5 * MINUTE + 1000);
    await w.settle();
    expect(w.runs(id)).toHaveLength(60);
    expect(ruleRow(w, id)).toMatchObject({ active: 1, paused_reason: null });
    // nothing is dropped: the other 90 are still armed, a minute later
    expect(w.timers(id).filter((t) => t.next_at !== null)).toHaveLength(90);
    expect(w.notes(w.manager.person_id, "automation_notice")).toHaveLength(60);

    w.s.clock.advance(MINUTE);
    await w.settle();
    expect(w.runs(id)).toHaveLength(120);
    w.s.clock.advance(MINUTE);
    await w.settle();
    expect(w.runs(id)).toHaveLength(150);
    expect(w.notes(w.manager.person_id, "automation_notice")).toHaveLength(150);
    expect(ruleRow(w, id)).toMatchObject({ active: 1, paused_reason: null });

    // the timers fired in their order: the first 60, then the next 60, then the last 30
    const minutes = new Map<number, string[]>();
    for (const run of w.runs(id)) {
      minutes.set(run.created_at, [...(minutes.get(run.created_at) ?? []), run.source]);
    }
    const fired = [...minutes.entries()].sort((a, b) => a[0] - b[0]).map(([, sources]) => sources);
    expect(fired.map((f) => f.length)).toEqual([60, 60, 30]);
    expect(fired.map((f) => [...f].sort())).toEqual([
      inOrder
        .slice(0, 60)
        .map((t) => t.id)
        .sort(),
      inOrder
        .slice(60, 120)
        .map((t) => t.id)
        .sort(),
      inOrder
        .slice(120)
        .map((t) => t.id)
        .sort(),
    ]);
  });

  it("a rule at its cap does not hold the other rules back, even when its timers fill the tick's batch", async () => {
    const w = await world();
    const busy = w.rule({
      name: "Busy",
      wait: "work_order.unassigned",
      after_min: 5,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    const quiet = w.rule({
      name: "Quiet",
      wait: "request.new",
      after_min: 5,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    w.s.clock.advance(1000);
    await unassigned(w, 250, "Busy");
    await w.settle();
    // a request that begins to wait a little later: its timer falls due after all of the busy rule's
    w.s.clock.advance(1000);
    await w.write("request", "create", { site_id: w.site, title: "Quiet one", status: "new" });
    await w.settle();
    expect(w.timers(busy)).toHaveLength(250);
    expect(w.timers(quiet)).toHaveLength(1);

    w.s.clock.advance(5 * MINUTE + 2000);
    const made = w.svc().runNow(); // one tick
    expect(made).toBe(61);
    expect(w.runs(busy)).toHaveLength(60);
    expect(w.runs(quiet)).toHaveLength(1);
  });
});

describe("idempotence (119.12, 119.13)", () => {
  it("a batch handed again adds no run, no timer and no op", async () => {
    const w = await world();
    w.rule({
      event: "request.created",
      actions: [{ type: "set_category", category_id: w.ids.category }],
    });
    w.rule({
      wait: "request.new",
      after_min: 5,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    await fileRequest(w, w.ids.child);
    await w.settle();
    const runs = w.runs();
    const timers = w.timers();
    const seq = w.runtime().authority.seq_high;
    expect(runs.length).toBeGreaterThan(0);
    expect(timers).toHaveLength(1);

    // the very same ops, handed again through the consumer
    const auth = w.runtime().authority;
    const ops = auth.log.map((e) => e.op).filter((o) => o.entity === "request");
    const db = w.runtime().db;
    db.transaction(() => {
      w.svc()
        .consumer()
        .apply(ops, {
          store: auth.store,
          log: auth.log,
          epoch: auth.epoch,
          db,
          now: w.s.clock.now() + 99,
        });
    });
    await w.settle();
    expect(w.runs()).toEqual(runs);
    expect(w.timers()).toEqual(timers);
    expect(w.runtime().authority.seq_high).toBe(seq);
  });

  it("a crash after the push (the results were never written): the run again reads the receipts and pushes nothing twice", async () => {
    const w = await world();
    const id = w.rule({
      event: "request.created",
      actions: [
        { type: "set_category", category_id: w.ids.category },
        { type: "raise_priority", priority: "critical" },
        { type: "notify", to: [{ category_responsible: true }], note: null },
      ],
    });
    const req = await fileRequest(w, w.ids.child);
    await w.settle();
    const [run] = w.runs(id);
    const results = run?.results;
    const seq = w.runtime().authority.seq_high;
    const notes = w.notes().length;
    expect(run?.status).toBe("done");

    // what a crash between the push and the results write leaves: the same run, pending
    w.runtime().db.run(
      "UPDATE automation_run SET status = 'pending', results = NULL, finished_at = NULL, next_at = $now, attempts = 0 WHERE id = $id",
      { id: run?.id ?? "", now: w.s.clock.now() },
    );
    expect(await w.svc().pumpNow()).toBe(1);
    const again = w.runs(id)[0];
    expect(again?.status).toBe("done");
    expect(
      JSON.parse(again?.results ?? "[]").map((r: { type: string; status: string }) => [
        r.type,
        r.status,
      ]),
    ).toEqual(
      JSON.parse(results ?? "[]").map((r: { type: string; status: string }) => [r.type, r.status]),
    );
    // nothing new on the log, no second notice
    await w.s.runtime.notifier.idle();
    expect(w.runtime().authority.seq_high).toBe(seq);
    expect(w.notes().length).toBe(notes);
    expect(w.runtime().authority.receiptOf(actionOpId(run as never, 0, 0))?.result.status).toBe(
      "accepted",
    );
    const state = w.state("request", req);
    expect(state?.cls === "editable" && state.fields.priority).toBe("critical");
  });

  it("a throw keeps the run pending with a back-off; the fifth attempt fails it", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.s.runtime.followers.runNow();
    expect(w.runs(id)[0]?.status).toBe("pending");
    vi.spyOn(w.runtime(), "instanceOps").mockRejectedValue(new Error("disk is full"));
    for (let attempt = 1; attempt <= 4; attempt++) {
      await w.svc().pumpNow();
      const run = w.runs(id)[0];
      expect(run).toMatchObject({ status: "pending", attempts: attempt, error: "disk is full" });
      expect(run?.next_at).toBeGreaterThan(w.s.clock.now());
      // not before its time
      expect(await w.svc().pumpNow()).toBe(0);
      w.s.clock.advance(Number(run?.next_at) - w.s.clock.now() + 1);
    }
    await w.svc().pumpNow();
    expect(w.runs(id)[0]).toMatchObject({ status: "failed", attempts: 5, error: "disk is full" });
    expect(
      w
        .runtime()
        .db.get<{ failures: number }>("SELECT failures FROM automation_rule WHERE id = $id", { id })
        ?.failures,
    ).toBe(1);
  });

  it("no event run for quiet ops: a hold, and ops of a replay", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    await w.s.runtime.holdSideEffects(async () => {
      await w.write("work_order", "create", {
        site_id: w.site,
        title: "history",
        status: "open",
        type: "corrective",
        priority: "low",
      });
    });
    await w.settle();
    expect(w.runs(id)).toEqual([]);
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "live",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(w.runs(id)).toHaveLength(1);
  });
});

describe("the owner's own check before every write (119.11, 119.17 a)", () => {
  it("writeCheckFor is asked as the owner on the unsigned op, before anything is pushed; a refusal is failed owner_not_allowed and writes nothing", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      owner_id: w.manager.person_id,
      actions: [
        { type: "raise_priority", priority: "high" },
        { type: "set_due", minutes: 30 },
      ],
    });
    const calls: Array<{
      actor: string;
      opActor: string;
      node: string;
      sig: string;
      entity: string;
      kind: string;
    }> = [];
    const pushes: number[] = [];
    const rt = w.runtime();
    const wo = await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.s.runtime.followers.runNow();
    const seq = rt.authority.seq_high;
    // a custom role (contracts §118) takes `priority` away from the owner: the matrix says no to that one write
    vi.spyOn(rt, "writeCheckFor").mockImplementation((actor, op) => {
      calls.push({
        actor: actor.actor_id,
        opActor: op.actor_id,
        node: op.node_id,
        sig: op.sig,
        entity: op.entity,
        kind: op.kind,
      });
      return "priority_not_allowed" in op.payload || "priority" in op.payload
        ? "no_priority_switch"
        : null;
    });
    const real = rt.instanceOps.bind(rt);
    vi.spyOn(rt, "instanceOps").mockImplementation(async (writes) => {
      // every write that reaches the push was checked before it
      pushes.push(calls.length);
      return real(writes);
    });
    await w.settle();
    const run = w.runs(id)[0];
    expect(resultOf(run as never)).toEqual([
      ["raise_priority", "failed", "owner_not_allowed: no_priority_switch"],
      ["set_due", "done", null],
    ]);
    expect(run?.status).toBe("partial");
    // the checks were made as the manager, on an unsigned op of this server's node
    expect(calls.map((c) => [c.entity, c.kind, c.actor, c.opActor, c.sig])).toEqual([
      ["work_order", "update", w.manager.person_id, w.manager.person_id, ""],
      ["work_order", "update", w.manager.person_id, w.manager.person_id, ""],
    ]);
    expect(calls.every((c) => c.node === rt.nodeId)).toBe(true);
    // one push only (the refused write never reached instanceOps), after its own check
    expect(pushes).toEqual([2]);
    const state = w.state("work_order", wo);
    expect(state?.cls === "editable" && state.fields.priority).toBe("low");
    expect(state?.cls === "editable" && typeof state.fields.due_at).toBe("number");
    expect(rt.authority.seq_high).toBeGreaterThan(seq);
  });

  it("a notice or a webhook needs the owner to read the record: otherwise failed, nothing sent", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      owner_id: w.manager.person_id,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    // the owner (and only the owner) cannot read the record: the managers' notice is hers to make
    const real = w.runtime().canReadState.bind(w.runtime());
    vi.spyOn(w.runtime(), "canReadState").mockImplementation((actor, state) =>
      actor.actor_id === w.manager.person_id ? false : real(actor, state),
    );
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(resultOf(w.runs(id)[0] as never)).toEqual([
      ["notify", "failed", "owner_not_allowed: cannot_read"],
    ]);
    expect(w.notes(undefined, "automation_notice")).toEqual([]);
  });
});

describe("the rule's name never travels in an op (119.16; review F)", () => {
  const NAME = "Secret escalation for Olga";

  it("the ported review test: no op a rule makes carries the rule's name — the operator who pulls the record gets the id only — and History still gives the name to whoever may see it", async () => {
    const w = await world();
    const id = w.rule({
      name: NAME,
      event: "request.created",
      actions: [
        { type: "raise_priority", priority: "high" },
        { type: "set_category", category_id: w.ids.category },
      ],
    });
    w.s.clock.advance(1000);
    const op = await w.operator.node.localWrite({
      entity: "request",
      kind: "create",
      payload: { site_id: w.site, title: "Leak", reporter_id: w.operator.person_id },
    });
    await w.operator.sync();
    await w.settle();
    const out = await w.operator.sync();
    const pulled = (out.pull?.ops ?? []).filter(
      (o) => o.entity === "request" && o.entity_id === op.entity_id,
    );
    // the rule's two writes reached the operator's phone, marked with the rule's id and nothing else
    const marked = pulled.filter((o) => o.payload._rule !== undefined);
    expect(marked.length).toBeGreaterThan(0);
    for (const o of marked) expect(o.payload._rule).toEqual({ id });
    expect(JSON.stringify(pulled)).not.toContain(NAME);
    // …nor does any op the rule made, on any record, anywhere in the server's log
    const ruleOps = w
      .runtime()
      .authority.log.filter((e) => e.op.actor_id === SYSTEM_ACTOR_ID && e.op.payload._rule);
    expect(ruleOps.length).toBeGreaterThan(0);
    for (const e of ruleOps) {
      expect(e.op.payload._rule, e.op.entity).toEqual({ id });
      expect(JSON.stringify(e.op.payload), e.op.entity).not.toContain(NAME);
    }
    // History: the operator learns a rule did it, not which; the manager reads the name
    const read = async (as: typeof w.operator) => {
      const res = await as.fetch(`/api/history/request/${op.entity_id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        lines: Array<{ rule: { id: string; name: string | null } | null }>;
      };
      return body.lines.filter((l) => l.rule !== null).map((l) => l.rule);
    };
    const mine = await read(w.operator);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((r) => r?.id === id && r.name === null)).toBe(true);
    const theirs = await read(w.manager);
    expect(theirs.length).toBeGreaterThan(0);
    expect(theirs.every((r) => r?.id === id && r.name === NAME)).toBe(true);
  });

  it("a work order and the stop's link a rule makes carry the id only, too; the name is the History's, written with the line and kept when the rule is deleted or renamed", async () => {
    const w = await world();
    const id = w.rule({
      name: NAME,
      event: "downtime.started",
      actions: [{ type: "create_work_order", template_id: w.ids.template, assign_to: null }],
    });
    w.s.clock.advance(1000);
    const stop = await w.write("downtime_event", "create", {
      site_id: w.site,
      asset_id: w.ids.child,
      started_at: w.s.clock.now(),
      reason: "breakdown",
    });
    await w.settle();
    const ruleOps = w
      .runtime()
      .authority.log.filter((e) => e.op.actor_id === SYSTEM_ACTOR_ID && e.op.payload._rule);
    expect(ruleOps.map((e) => e.op.entity).sort()).toEqual(["downtime_event", "work_order"]);
    for (const e of ruleOps) {
      expect(e.op.payload._rule).toEqual({ id });
      expect(JSON.stringify(e.op.payload)).not.toContain(NAME);
    }
    const lines = () =>
      w
        .runtime()
        .db.all<{ rule_id: string | null; rule_name: string | null; entity: string }>(
          "SELECT rule_id, rule_name, entity FROM change_log WHERE rule_id IS NOT NULL ORDER BY id",
        );
    expect(lines()).toHaveLength(2);
    expect(lines().every((l) => l.rule_id === id && l.rule_name === NAME)).toBe(true);
    // the line keeps the name it was written with: a rename or a delete later does not touch it
    w.runtime().db.run("UPDATE automation_rule SET name = 'Renamed' WHERE id = $id", { id });
    expect(lines().every((l) => l.rule_name === NAME)).toBe(true);
    w.svc().deleteRule(id);
    expect(lines().every((l) => l.rule_name === NAME)).toBe(true);
    expect(stop).toBeTruthy();
  });
});

describe("loop safety and the marker (119.8, 119.17 d)", () => {
  it("isAutomationOp is the system actor's op with a well-formed marker, nothing else", () => {
    const SYSTEM = "00000000000000000000000000";
    const rule = { id: "01K00000000000000000000RK1" };
    const person = "01K00000000000000000000P01";
    expect(isAutomationOp({ actor_id: SYSTEM, payload: { _rule: rule } })).toBe(true);
    expect(isAutomationOp({ actor_id: SYSTEM, payload: {} })).toBe(false);
    // the marker is the id alone: a name beside it is not a marker
    expect(isAutomationOp({ actor_id: SYSTEM, payload: { _rule: { ...rule, name: "x" } } })).toBe(
      false,
    );
    expect(isAutomationOp({ actor_id: SYSTEM, payload: { _rule: { ...rule, extra: 1 } } })).toBe(
      false,
    );
    expect(isAutomationOp({ actor_id: SYSTEM, payload: { _rule: { id: "nope" } } })).toBe(false);
    expect(isAutomationOp({ actor_id: person, payload: { _rule: rule } })).toBe(false);
    expect(isAutomationOp({ actor_id: "", payload: { _rule: rule } })).toBe(false);
  });

  it("an op a rule made makes no event run; one a device sends with _rule is an ordinary op", async () => {
    const w = await world();
    const rule = w.rule({
      event: "work_order.created",
      actions: [{ type: "set_due", minutes: 60 }],
    });
    const wo = await w.tech.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: {
        site_id: w.site,
        title: "From a phone",
        status: "open",
        type: "corrective",
        priority: "low",
        // a phone claims to be a rule: it is not one, and the rules still run for its op
        _rule: { id: ulid() },
      },
    });
    const out = await w.tech.sync();
    expect(out.push?.rejected ?? []).toEqual([]);
    const logged = w.runtime().authority.log.find((e) => e.op.entity_id === wo.entity_id)?.op;
    expect(logged?.payload._rule).toBeDefined();
    expect(isAutomationOp(logged as never)).toBe(false);
    await w.settle();
    expect(w.runs(rule)).toHaveLength(1);
    // the rule's own update (set_due) was an automation op: it made no run
    const updates = w
      .runtime()
      .authority.log.filter((e) => e.op.entity === "work_order" && e.op.kind === "update");
    expect(updates.every((e) => isAutomationOp(e.op))).toBe(true);
    expect(w.runs()).toHaveLength(1);
  });

  it("two rules that would answer each other's writes do not: each event makes one run, then the world is quiet", async () => {
    const w = await world();
    w.rule({
      name: "A",
      event: "work_order.created",
      actions: [
        { type: "raise_priority", priority: "high" },
        { type: "set_due", minutes: 30 },
      ],
    });
    w.rule({
      name: "B",
      event: "work_order.created",
      actions: [{ type: "set_category", category_id: w.ids.category }],
    });
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    const rounds = await w.settle();
    expect(rounds).toBeLessThan(6);
    expect(w.runs()).toHaveLength(2);
  });
});

describe("waits (119.3, 119.9, 119.10)", () => {
  const notifyManagers = {
    type: "notify" as const,
    to: [{ role: "site_managers" as const }],
    note: null,
  };

  async function newRequest(w: AutoWorld, extra: Record<string, unknown> = {}): Promise<string> {
    return w.write("request", "create", {
      site_id: w.site,
      title: "Leak",
      status: "new",
      priority: "medium",
      reporter_id: w.operator.person_id,
      ...extra,
    });
  }

  it("arms a timer when a request enters the state, cancels it when it leaves, never for what waited before the rule", async () => {
    const w = await world();
    const before = await newRequest(w, { title: "Older" });
    w.s.clock.advance(MINUTE);
    const id = w.rule({ wait: "request.new", after_min: 5, actions: [notifyManagers] });
    await w.settle();
    // from now on: the older request is not watched, whatever happens to its other fields
    expect(w.timers(id)).toEqual([]);
    await w.write("request", "update", { title: "Older, edited" }, before);
    await w.settle();
    expect(w.timers(id)).toEqual([]);

    w.s.clock.advance(MINUTE);
    const fresh = await newRequest(w);
    await w.settle();
    const [timer] = w.timers(id);
    expect(timer).toMatchObject({ entity: "request", entity_id: fresh, step: 0, site_id: w.site });
    expect(timer?.next_at).toBe(Number(timer?.anchor_at) + 5 * MINUTE);
    expect(timer?.anchor_at).toBe(w.s.clock.now());
    // an edit that keeps it in the state changes nothing
    await w.write("request", "update", { title: "Leak!" }, fresh);
    await w.settle();
    expect(w.timers(id)).toEqual([timer]);
    // leaving the state cancels it
    await w.write("request", "update", { status: "rejected", reject_reason: "no" }, fresh);
    await w.settle();
    expect(w.timers(id)).toEqual([]);
  });

  it("fires at after_min, repeats, and skips the steps missed while the clock jumped", async () => {
    const w = await world();
    const id = w.rule({
      wait: "request.new",
      after_min: 5,
      repeat_min: 5,
      repeat_max: 3,
      actions: [notifyManagers],
    });
    const req = await newRequest(w);
    await w.settle();
    const t0 = w.timers(id)[0];
    if (!t0) throw new Error("not armed");

    w.s.clock.advance(4 * MINUTE);
    await w.settle();
    expect(w.runs(id)).toEqual([]);
    w.s.clock.advance(MINUTE);
    await w.settle();
    expect(w.runs(id)).toHaveLength(1);
    expect(w.runs(id)[0]).toMatchObject({
      step: 0,
      source: t0.id,
      minutes: 5,
      entity_id: req,
      epoch: null,
      seq: null,
      status: "done",
    });
    expect(w.timers(id)[0]).toMatchObject({ step: 1, next_at: t0.anchor_at + 10 * MINUTE });
    expect(w.notes(w.manager.person_id, "automation_notice")).toHaveLength(1);
    const first = w.notes(w.manager.person_id, "automation_notice")[0];
    expect(first?.cls === "editable" && first.fields.params).toMatchObject({
      line: "request_new",
      minutes: 5,
      rule: "Rule",
    });

    // the server was down for 12 more minutes: step 1 (10) fires late and step 2 (15) is missed;
    // the next one is step 3 (20), never a burst of two
    w.s.clock.advance(12 * MINUTE);
    await w.settle();
    expect(w.runs(id).map((r) => [r.step, r.minutes])).toEqual([
      [0, 5],
      [1, 17],
    ]);
    expect(w.timers(id)[0]).toMatchObject({ step: 3, next_at: t0.anchor_at + 20 * MINUTE });
    w.s.clock.advance(3 * MINUTE);
    await w.settle();
    expect(w.runs(id).map((r) => r.step)).toEqual([0, 1, 3]);
    expect(w.timers(id)[0]?.next_at).toBeNull();
    // the row stays until the record leaves, and the episode never fires again
    w.s.clock.advance(300 * MINUTE);
    await w.settle();
    expect(w.runs(id)).toHaveLength(3);
    expect(w.timers(id)).toHaveLength(1);
    await w.write("request", "update", { status: "rejected", reject_reason: "no" }, req);
    await w.settle();
    expect(w.timers(id)).toEqual([]);
  });

  it("never fires for a record that left the state, was deleted, or whose rule is off", async () => {
    const w = await world();
    const id = w.rule({ wait: "request.new", after_min: 5, actions: [notifyManagers] });
    const a = await newRequest(w, { title: "a" });
    const b = await newRequest(w, { title: "b" });
    const c = await newRequest(w, { title: "c" });
    await w.settle();
    expect(w.timers(id)).toHaveLength(3);
    // leave without the consumer noticing: the row is stale, the clock's own check catches it
    w.runtime().db.run("UPDATE automation_timer SET state_key = 'old' WHERE entity_id = $a", { a });
    await w.write("request", "delete", {}, b);
    w.s.clock.advance(6 * MINUTE);
    // `c` is accepted after the timer is due but before the tick: the tick sees the state as it is
    await w.write("request", "update", { status: "rejected", reject_reason: "no" }, c);
    w.svc().runNow();
    await w.settle();
    expect(w.runs(id)).toEqual([]);
    expect(w.timers(id)).toEqual([]);
    // a rule switched off: its timers are dropped at the tick
    const d = await newRequest(w, { title: "d" });
    await w.settle();
    expect(w.timers(id)).toHaveLength(1);
    w.runtime().db.run("UPDATE automation_rule SET active = 0 WHERE id = $id", { id });
    w.s.clock.advance(6 * MINUTE);
    await w.settle();
    expect(w.runs(id)).toEqual([]);
    expect(w.timers(id)).toEqual([]);
    expect(d).toBeTruthy();
  });

  it("work_order.unassigned: assigning in time cancels; overdue counts from the due date", async () => {
    const w = await world();
    const un = w.rule({ wait: "work_order.unassigned", after_min: 15, actions: [notifyManagers] });
    const od = w.rule({ wait: "work_order.overdue", after_min: 10, actions: [notifyManagers] });
    const wo = await w.write("work_order", "create", {
      site_id: w.site,
      title: "Late job",
      status: "open",
      type: "corrective",
      priority: "high",
      due_at: w.s.clock.now() + 30 * MINUTE,
    });
    await w.settle();
    expect(w.timers(un)).toHaveLength(1);
    expect(w.timers(od)).toHaveLength(1);
    expect(w.timers(od)[0]?.next_at).toBe((w.timers(od)[0]?.anchor_at ?? 0) + 10 * MINUTE);
    // overdue counts from the due date: it was set 30 minutes ahead, so the anchor is the due date
    expect(w.timers(od)[0]?.since).toBe(w.timers(od)[0]?.anchor_at ?? 0);
    // a same-value write of the due date is a write: last-writer-wins stamps it anew, the episode starts again
    const armed = w.timers(od)[0];
    w.s.clock.advance(MINUTE);
    await w.write(
      "work_order",
      "update",
      {
        due_at:
          w.state("work_order", wo)?.cls === "editable"
            ? w.state("work_order", wo)?.fields.due_at
            : 0,
      },
      wo,
    );
    await w.settle();
    expect(w.timers(od)).toHaveLength(1);
    expect(w.timers(od)[0]?.state_key).not.toBe(armed?.state_key);
    expect(w.timers(od)[0]?.id).not.toBe(armed?.id);
    w.s.clock.advance(15 * MINUTE);
    await w.write("work_order", "update", { assignee_id: w.tech.person_id }, wo);
    await w.settle();
    expect(w.runs(un)).toEqual([]); // assigned in time
    expect(w.timers(un)).toEqual([]);
    w.s.clock.advance(30 * MINUTE); // 46 min: the due date (30) has passed; 10 min later = 40 -> fired at the tick
    await w.settle();
    expect(w.runs(od)).toHaveLength(1);
    // finishing the work order ends the episode
    await w.write("work_order", "update", { status: "in_progress" }, wo);
    expect(w.timers(od)).toHaveLength(1);
  });

  it("a shift condition postpones a firing to the start of the shift's next run", async () => {
    const w = await world();
    // a Monday evening, 20:00 PST; the Day shift (07:00–15:30, Monday to Friday) is not running
    w.s.clock.set(Date.parse("2027-01-05T04:00:00Z"));
    const id = w.rule({
      wait: "request.new",
      after_min: 5,
      conditions: { shift_id: w.ids.shift },
      actions: [notifyManagers],
    });
    await newRequest(w);
    await w.settle();
    expect(w.timers(id)).toHaveLength(1);
    w.s.clock.advance(6 * MINUTE);
    await w.settle();
    expect(w.runs(id)).toEqual([]);
    // postponed to Tuesday 07:00 PST = 15:00Z
    expect(w.timers(id)[0]?.next_at).toBe(Date.parse("2027-01-05T15:00:00Z"));
    w.s.clock.set(Date.parse("2027-01-05T15:00:00Z"));
    await w.settle();
    expect(w.runs(id)).toHaveLength(1);
    expect(w.runs(id)[0]?.minutes).toBeGreaterThanOrEqual(5);
  });

  it("a restart keeps the timers and the pending runs and goes on", async () => {
    const w = await world();
    const id = w.rule({ wait: "request.new", after_min: 5, actions: [notifyManagers] });
    await newRequest(w);
    await w.settle();
    const [timer] = w.timers(id);
    await w.reopen();
    await w.svc().idle();
    expect(w.timers(id)).toEqual([timer]);
    w.s.clock.advance(6 * MINUTE);
    await w.settle();
    expect(w.runs(id)).toHaveLength(1);
    expect(w.notes(w.manager.person_id, "automation_notice")).toHaveLength(1);
  });

  it("holdSideEffects: a record that enters the state inside a hold is not armed", async () => {
    const w = await world();
    const id = w.rule({ wait: "request.new", after_min: 5, actions: [notifyManagers] });
    await w.s.runtime.holdSideEffects(async () => {
      await newRequest(w, { title: "history" });
    });
    await w.settle();
    expect(w.timers(id)).toEqual([]);
    w.s.clock.advance(10 * MINUTE);
    await w.settle();
    expect(w.runs(id)).toEqual([]);
  });

  it("reconcileAll at start arms what already waits, from the clock's now, and only what began after the rule", async () => {
    const w = await world();
    const early = await newRequest(w, { title: "before" });
    w.s.clock.advance(MINUTE);
    const id = w.rule({ wait: "request.new", after_min: 5, actions: [notifyManagers] });
    w.s.clock.advance(MINUTE);
    const late = await newRequest(w, { title: "after" });
    // the consumer has not run: the late request is not armed until a scan or its own pass
    expect(w.timers(id)).toEqual([]);
    await w.reopen();
    await w.svc().idle();
    const timers = w.timers(id);
    expect(timers.map((t) => t.entity_id)).toEqual([late]);
    expect(timers[0]?.anchor_at).toBe(w.s.clock.now());
    expect(early).toBeTruthy();
  });
});

describe("a restore of an older snapshot (119.13)", () => {
  it("a timer the snapshot held for a record that moved on never fires; what still waits is armed from the restore's time", async () => {
    const w = await world();
    const id = w.rule({
      wait: "request.new",
      after_min: 5,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    const r1 = await w.write("request", "create", {
      site_id: w.site,
      title: "r1",
      status: "new",
      priority: "low",
      reporter_id: w.operator.person_id,
    });
    await w.settle();
    expect(w.timers(id).map((t) => t.entity_id)).toEqual([r1]);
    const snapshot = w.runtime().snapshot();

    // after the snapshot: r1 is rejected (it leaves the state), r2 arrives
    w.s.clock.advance(MINUTE);
    await w.write("request", "update", { status: "rejected", reject_reason: "no" }, r1);
    const r2 = await w.write("request", "create", {
      site_id: w.site,
      title: "r2",
      status: "new",
      priority: "low",
      reporter_id: w.operator.person_id,
    });
    await w.settle();
    expect(w.timers(id).map((t) => t.entity_id)).toEqual([r2]);
    w.runtime().journal.exportNow();

    // restore the snapshot and replay the journal: quiet, so the consumer sees none of it
    w.s.clock.advance(MINUTE);
    const restored = await w.runtime().restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await w.svc().idle();
    const restoredAt = w.s.clock.now();
    // the snapshot's timer for r1 is gone (r1 is rejected again after the replay); r2 is armed from now
    const timers = w.timers(id);
    expect(timers.map((t) => t.entity_id)).toEqual([r2]);
    expect(timers[0]).toMatchObject({ anchor_at: restoredAt, step: 0 });
    expect(timers[0]?.next_at).toBe(restoredAt + 5 * MINUTE);
    expect(w.runtime().followers.status("automations").gap?.reason).toBe("restore");

    // a stale row for r1 (the snapshot's old key) cannot fire either
    w.runtime().db.run(
      `INSERT INTO automation_timer (id, rule_id, entity, entity_id, site_id, state_key, since, anchor_at, step, next_at, created_at, updated_at)
       VALUES ($id, $rule, 'request', $r1, $site, 'old-key', 1, 1, 0, 1, 1, 1)`,
      { id: ulid(), rule: id, r1, site: w.site },
    );
    w.s.clock.advance(6 * MINUTE);
    await w.settle();
    expect(w.runs(id).map((r) => r.entity_id)).toEqual([r2]);
    expect(w.notes(w.manager.person_id, "automation_notice")).toHaveLength(1);
  });
});

describe("on its own clock (119.10, 119.11)", () => {
  it("with a tick period the pump runs a batch's runs by itself and a due timer fires on the next tick", async () => {
    const w = await autoWorld({ automations: { tickMs: 20, firstTickMs: 10 } });
    worlds.push(w);
    const raise = w.rule({
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    const waiting = w.rule({
      wait: "request.new",
      after_min: 5,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.runtime().followers.runNow();
    // nobody called the pump: the consumer kicked it
    await vi.waitFor(() => expect(w.runs(raise).map((r) => r.status)).toEqual(["done"]), {
      timeout: 3000,
    });

    await w.write("request", "create", {
      site_id: w.site,
      title: "waits",
      status: "new",
      priority: "low",
      reporter_id: w.operator.person_id,
    });
    await w.runtime().followers.runNow();
    expect(w.timers(waiting)).toHaveLength(1);
    w.s.clock.advance(6 * MINUTE);
    // nobody called the clock either: the next tick makes the run, the pump executes it
    await vi.waitFor(() => expect(w.runs(waiting).map((r) => r.status)).toEqual(["done"]), {
      timeout: 3000,
    });
    expect(w.notes(w.manager.person_id, "automation_notice")).toHaveLength(1);
  });
});

describe("the pump goes on after a hold (119.13; review E)", () => {
  it("the ported review test: runs a hold left pending are executed once it ends, with no new event and no timer due", async () => {
    // A real, non-manual automation clock whose tick is far away, as in production between ticks.
    const w = await autoWorld({ automations: { tickMs: 3_600_000, firstTickMs: 3_600_000 } });
    worlds.push(w);
    const id = w.rule({
      name: "Raise",
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    const now = w.s.clock.now();
    const writes = Array.from({ length: 4 }, (_, i) => ({
      entity: "work_order",
      entity_id: ulid(now + i),
      kind: "create" as const,
      payload: {
        site_id: w.site,
        title: `WO ${i}`,
        status: "open",
        type: "corrective",
        priority: "low",
        created_at: now,
        updated_at: now,
      },
    }));
    await w.runtime().instanceOps(writes);
    await w.runtime().followers.runNow(); // inserts 4 pending runs and kicks the pump
    // a hold begins right then (a history import): the pump is muted while the runs are pending
    await w.runtime().holdSideEffects(async () => {});
    await vi.waitFor(() => expect(w.runs(id).map((r) => r.status)).toEqual(Array(4).fill("done")), {
      timeout: 4000,
    });
  });

  it("muting is a switch: while muted nothing runs, and unmuting looks at the pending runs at once", async () => {
    const w = await autoWorld({ automations: { tickMs: 3_600_000, firstTickMs: 3_600_000 } });
    worlds.push(w);
    const id = w.rule({
      name: "Raise",
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    w.svc().mute(true);
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.runtime().followers.runNow();
    await new Promise((r) => setTimeout(r, 50));
    expect(w.runs(id).map((r) => r.status)).toEqual(["pending"]);
    w.svc().mute(false);
    await vi.waitFor(() => expect(w.runs(id).map((r) => r.status)).toEqual(["done"]), {
      timeout: 4000,
    });
  });
});

describe("the run log is kept 30 days (119.15)", () => {
  it("prunes at start and by hand, and deleting a rule takes its runs and timers with it", async () => {
    const w = await world();
    const id = w.rule({
      event: "work_order.created",
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(w.runs(id)).toHaveLength(1);
    w.s.clock.advance(31 * 86_400_000);
    expect(w.svc().prune()).toBe(1);
    expect(w.runs(id)).toEqual([]);

    const gone = w.rule({
      wait: "request.new",
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    await w.write("request", "create", {
      site_id: w.site,
      title: "x",
      status: "new",
      priority: "low",
      reporter_id: w.operator.person_id,
    });
    await w.settle();
    expect(w.timers(gone)).toHaveLength(1);
    w.svc().deleteRule(gone);
    expect(w.timers(gone)).toEqual([]);
    expect(
      w.runtime().db.get("SELECT 1 FROM automation_rule WHERE id = $id", { id: gone }),
    ).toBeUndefined();
  });
});

/** A world whose webhooks post to nowhere (a fake network, no timers): a delivery is only made. */
async function hookWorld(): Promise<AutoWorld> {
  const w = await autoWorld({
    webhooks: { fetch: async () => new Response(null, { status: 200 }), schedule: () => () => {} },
  });
  worlds.push(w);
  return w;
}

describe("post_webhook (119.5, 119.23): the owner and the guards", () => {
  it("is done for an administrator's rule (a delivery), failed owner_not_allowed for a manager's, skipped for a webhook that is gone; the delivery's body is in automation-webhook.test.ts", async () => {
    const w = await hookWorld();
    const hook = ulid();
    w.runtime().db.run(
      "INSERT INTO webhook (id, name, url, secret, kinds, created_by, created_at, updated_at) VALUES ($id, 'ERP', 'http://x', 's', '[]', 'U', 1, 1)",
      { id: hook },
    );
    const asAdmin = w.rule({
      name: "Hook",
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: hook }],
    });
    const asManager = w.rule({
      name: "Hook2",
      event: "work_order.created",
      owner_id: w.manager.person_id,
      actions: [{ type: "post_webhook", webhook_id: hook }],
    });
    const missing = w.rule({
      name: "Hook3",
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: ulid() }],
    });
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(resultOf(w.runs(asAdmin)[0] as never)).toEqual([["post_webhook", "done", null]]);
    expect(resultOf(w.runs(asManager)[0] as never)).toEqual([
      ["post_webhook", "failed", "owner_not_allowed: webhook_admin_only"],
    ]);
    expect(resultOf(w.runs(missing)[0] as never)).toEqual([
      ["post_webhook", "skipped", "webhook_unknown"],
    ]);
    const deliveries = w
      .runtime()
      .db.all<{ webhook_id: string; kind: string }>(
        "SELECT webhook_id, kind FROM webhook_delivery",
      );
    expect(deliveries).toEqual([{ webhook_id: hook, kind: "automation.fired" }]);
  });

  it("fails webhook_unavailable when no webhook service is wired in (the seam stays honest)", async () => {
    const w = await hookWorld();
    const hook = ulid();
    w.runtime().db.run(
      "INSERT INTO webhook (id, name, url, secret, kinds, created_by, created_at, updated_at) VALUES ($id, 'ERP', 'http://x', 's', '[]', 'U', 1, 1)",
      { id: hook },
    );
    const id = w.rule({
      name: "Hook",
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: hook }],
    });
    const service = w.runtime().automations as unknown as { opts: { postWebhook?: unknown } };
    service.opts.postWebhook = undefined;
    await w.write("work_order", "create", {
      site_id: w.site,
      title: "x",
      status: "open",
      type: "corrective",
      priority: "low",
    });
    await w.settle();
    expect(resultOf(w.runs(id)[0] as never)).toEqual([
      ["post_webhook", "failed", "webhook_unavailable"],
    ]);
    expect(w.runtime().db.all("SELECT id FROM webhook_delivery")).toEqual([]);
  });
});
