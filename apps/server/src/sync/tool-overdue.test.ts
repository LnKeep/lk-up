// Contracts §110.4: a tool overdue. Pure on a hand-built state — which checkouts tell (open, past
// due, of a live asset and site, the Tools module on), whom (the holder, and the leads of the
// checkout's site by `roleAt`, each once), the ids (per checkout and person, no date), and a
// property over random roles and checkouts — and through the runtime: the tick tells once at any
// hour, a second tick and a restart tell nobody again, a checkout already overdue is told when it is
// accepted, nothing while muted and the same notice after.

import { type Actor, ROLES, type Role, roleAt } from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { actorOf, type RuleContext } from "./notify-rules.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestServer,
} from "./testkit.ts";
import { toolOverdueDrafts, toolOverdueIds, toolsOverdue } from "./tool-overdue.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 9, 3, 15, 0);
const SYSTEM = "00000000000000000000000000";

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
    const id = `${entity}-${String(++this.n).padStart(4, "0")}`;
    this.table(entity).set(id, {
      cls: "row",
      entity,
      entity_id: id,
      op_id: id,
      hlc: id,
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
      systemActorId: SYSTEM,
    };
  }
}

function person(store: Store, name: string, roles: Record<string, Role>, gone = false): string {
  const id = store.editable("person", { name, deleted_at: gone ? 1 : null });
  for (const [site_id, role] of Object.entries(roles)) {
    store.editable("membership", { person_id: id, site_id, role });
  }
  return id;
}

/** Site A with Tom (technician), Mia (manager), Ada (admin); site B with Bo (manager). */
function plant() {
  const store = new Store();
  const a = store.editable("site", { name: "Plant 1" });
  const b = store.editable("site", { name: "Warehouse" });
  const tom = person(store, "Tom", { [a]: "technician" });
  const mia = person(store, "Mia", { [a]: "manager", [b]: "technician" });
  const ada = person(store, "Ada", { [a]: "admin" });
  const bo = person(store, "Bo", { [b]: "manager" });
  const wrench = store.editable("asset", { site_id: a, name: "Torque wrench", code: "T-7" });
  const checkout = (
    asset_id: string,
    person_id: string,
    due_back_at: number | null,
    site_id = a,
    retracted: string | null = null,
  ) =>
    store.row(
      "tool_checkout",
      { site_id, asset_id, person_id, due_back_at, at: NOW - 5 * HOUR },
      retracted,
    );
  return { store, a, b, tom, mia, ada, bo, wrench, checkout };
}

describe("a tool overdue (contracts §110.4)", () => {
  it("tells the holder and the leads of the checkout's site, the leads' copy naming the holder", () => {
    const p = plant();
    const c = p.checkout(p.wrench, p.tom, NOW - HOUR);
    const drafts = toolOverdueDrafts(NOW, p.store.ctx());
    expect(drafts.map((d) => d.person_id)).toEqual([p.tom, p.mia, p.ada]);
    const base = { number: "T-7", title: "Torque wrench", due_at: NOW - HOUR };
    expect(drafts.map((d) => d.params)).toEqual([
      base,
      { ...base, name: "Tom" },
      { ...base, name: "Tom" },
    ]);
    for (const d of drafts) {
      const ids = toolOverdueIds(c, d.person_id, NOW - HOUR);
      expect(d).toMatchObject({
        id: ids.notification,
        op_id: ids.op,
        kind: "tool_overdue",
        entity: "asset",
        entity_id: p.wrench,
      });
    }
    // the ids carry no date: tomorrow's sweep proposes the very same ones
    expect(toolOverdueDrafts(NOW + 24 * HOUR, p.store.ctx()).map((d) => d.id)).toEqual(
      drafts.map((d) => d.id),
    );
    // an existing notice is left out
    p.store.editable("notification", { kind: "tool_overdue" }, drafts[0]?.id);
    expect(toolOverdueDrafts(NOW, p.store.ctx()).map((d) => d.person_id)).toEqual([p.mia, p.ada]);
    expect(toolsOverdue(p.a, NOW, p.store.ctx())).toBe(1);
    expect(toolsOverdue(p.b, NOW, p.store.ctx())).toBe(0);
  });

  it("due later, checked in, retracted, without a due-back, a deleted asset or site: nobody", () => {
    const p = plant();
    p.checkout(p.wrench, p.tom, NOW + HOUR);
    p.checkout(p.wrench, p.tom, null);
    p.checkout(p.wrench, p.tom, NOW - HOUR, p.a, "retract-1");
    const back = p.checkout(p.wrench, p.tom, NOW - 2 * HOUR);
    p.store.row("tool_checkin", { site_id: p.a, asset_id: p.wrench, checkout_id: back });
    const gone = p.store.editable("asset", { site_id: p.a, name: "Old drill", deleted_at: 1 });
    p.checkout(gone, p.tom, NOW - HOUR);
    const closed = p.store.editable("site", { name: "Closed", deleted_at: 1 });
    const there = p.store.editable("asset", { site_id: closed, name: "Saw" });
    p.checkout(there, p.tom, NOW - HOUR, closed);
    expect(toolOverdueDrafts(NOW, p.store.ctx())).toEqual([]);
    expect(toolsOverdue(p.a, NOW, p.store.ctx())).toBe(0);
  });

  it("a holder who leads is told once; a gone holder is not; out twice is one notice per checkout; a checkout id narrows", () => {
    const p = plant();
    const first = p.checkout(p.wrench, p.mia, NOW - HOUR);
    const drafts = toolOverdueDrafts(NOW, p.store.ctx());
    expect(drafts.map((d) => [d.person_id, d.params.name ?? null])).toEqual([
      [p.mia, null],
      [p.ada, "Mia"],
    ]);
    const gone = person(p.store, "Gone", { [p.a]: "technician" }, true);
    const second = p.checkout(p.wrench, gone, NOW - HOUR);
    const both = toolOverdueDrafts(NOW, p.store.ctx());
    expect(both.filter((d) => d.person_id === p.ada)).toHaveLength(2);
    expect(both.some((d) => d.person_id === gone)).toBe(false);
    expect(new Set(both.map((d) => d.id)).size).toBe(both.length);
    expect(toolOverdueDrafts(NOW, p.store.ctx(), second).map((d) => d.person_id)).toEqual([
      p.mia,
      p.ada,
    ]);
    expect(toolOverdueDrafts(NOW, p.store.ctx(), first)).toHaveLength(2);
    // one tool out twice counts once in the digest
    expect(toolsOverdue(p.a, NOW, p.store.ctx())).toBe(1);
  });

  it("the Tools module off: nobody, and the digest counts 0", () => {
    const p = plant();
    p.checkout(p.wrench, p.tom, NOW - HOUR);
    p.store.editable("org", { settings: { modules: { tools: false } } });
    expect(toolOverdueDrafts(NOW, p.store.ctx())).toEqual([]);
    expect(toolsOverdue(p.a, NOW, p.store.ctx())).toBe(0);
  });

  it("property: the recipients are the live holder and the live leads at the checkout's site by roleAt, each once", () => {
    const roleOrNone = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
    fc.assert(
      fc.property(
        fc.array(fc.tuple(roleOrNone, roleOrNone, fc.boolean()), { minLength: 1, maxLength: 5 }),
        fc.nat(4),
        fc.boolean(),
        (spec, holderIndex, atB) => {
          const store = new Store();
          const a = store.editable("site", { name: "A" });
          const b = store.editable("site", { name: "B" });
          const ids = spec.map(([ra, rb, gone], i) => {
            const roles: Record<string, Role> = {};
            if (ra) roles[a] = ra;
            if (rb) roles[b] = rb;
            return person(store, `P${i}`, roles, gone);
          });
          const site = atB ? b : a;
          const asset = store.editable("asset", { site_id: site, name: "Tool" });
          const holder = ids[holderIndex % ids.length] as string;
          store.row("tool_checkout", {
            site_id: site,
            asset_id: asset,
            person_id: holder,
            due_back_at: NOW - HOUR,
          });
          const ctx = store.ctx();
          const told = toolOverdueDrafts(NOW, ctx).map((d) => d.person_id);
          const live = (id: string) => !spec[ids.indexOf(id)]?.[2];
          const leads = ids.filter((id) => {
            const actor: Actor | null = actorOf(ctx, id);
            const role = actor ? roleAt(actor, site) : null;
            return live(id) && (role === "manager" || role === "admin");
          });
          const oracle = new Set([...(live(holder) ? [holder] : []), ...leads]);
          expect(new Set(told)).toEqual(oracle);
          expect(told).toHaveLength(oracle.size);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ----- through the runtime -----

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.notifier.idle();
    s.destroy();
  }
});

function overdueNotices(s: TestServer) {
  return [...s.runtime.authority.store.scan("notification")]
    .filter((n) => n.cls === "editable" && n.fields.kind === "tool_overdue")
    .map((n) => `${n.fields.person_id}|${n.fields.entity_id}`)
    .sort();
}

describe("through the runtime (contracts §110.4)", () => {
  it("the tick tells once at any hour; a second tick and a restart nobody; muted nothing and told after; an overdue checkout on accept", async () => {
    const s = await createTestServer({ newOrgModules: "all" });
    servers.push(s);
    // 03:00 in Los Angeles (10:00 UTC in summer time): a due-back time is a time of day, the tick
    // does not wait for 07:00. Two days ahead of the real clock: the clients write on the real
    // clock, and an op ahead of the server's by more than the drift is refused (hlc_drift) — a
    // fixed date broke this test once the real clock passed it.
    const today = new Date();
    s.clock.set(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 2, 10, 0),
    );
    const admin = await pairClient(s, FIRST_INVITE);
    const tomInvite = await inviteFor(admin, "Tom Tech", "technician");
    const tom = await pairClient(s, tomInvite.code);
    const site = mainSiteId(s);
    const asset = await admin.node.localWrite({
      entity: "asset",
      kind: "create",
      payload: { site_id: site, name: "Torque wrench", code: "T-7" },
    });
    await admin.node.localWrite({
      entity: "tool",
      kind: "create",
      payload: { site_id: site, asset_id: asset.entity_id, loan_hours: 2 },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await tom.sync();
    await tom.node.localWrite({
      entity: "tool_checkout",
      kind: "append",
      payload: {
        site_id: site,
        asset_id: asset.entity_id,
        person_id: tom.person_id,
        due_back_at: s.clock.now() + 2 * HOUR,
      },
    });
    expect((await tom.sync()).push?.rejected).toEqual([]);
    await s.runtime.notifier.idle();
    expect(await s.runtime.notifier.runToolOverdue()).toBe(0);
    const snapshot = s.runtime.snapshot();

    // three hours later: Tom and the admin, once
    s.clock.advance(3 * HOUR);
    expect(await s.runtime.notifier.runToolOverdue()).toBe(2);
    await s.runtime.notifier.idle();
    const first = overdueNotices(s);
    expect(first).toEqual(
      [`${tom.person_id}|${asset.entity_id}`, `${admin.person_id}|${asset.entity_id}`].sort(),
    );
    expect(await s.runtime.notifier.runToolOverdue()).toBe(0);
    const seq = s.runtime.authority.seq_high;
    const reopened = await s.reopen();
    servers.push(reopened);
    expect(await reopened.runtime.notifier.runToolOverdue()).toBe(0);
    await reopened.runtime.notifier.idle();
    expect(reopened.runtime.authority.seq_high).toBe(seq);

    // muted (the seeder's hold): a checkout already overdue is told neither on accept nor by the
    // tick; after the hold, the tick tells it
    tom.server = reopened;
    admin.server = reopened;
    await reopened.runtime.holdSideEffects(async () => {
      await tom.node.localWrite({
        entity: "tool_checkout",
        kind: "append",
        payload: {
          site_id: site,
          asset_id: asset.entity_id,
          person_id: tom.person_id,
          due_back_at: reopened.clock.now() - HOUR,
        },
      });
      expect((await tom.sync()).push?.rejected).toEqual([]);
      expect(await reopened.runtime.notifier.runToolOverdue()).toBe(0);
    });
    await reopened.runtime.notifier.idle();
    expect(overdueNotices(reopened)).toEqual(first);
    expect(await reopened.runtime.notifier.runToolOverdue()).toBe(2);
    await reopened.runtime.notifier.idle();
    expect(overdueNotices(reopened)).toHaveLength(4);

    // a checkout recorded late, already overdue: told when it is accepted, before any tick
    await admin.sync();
    await admin.node.localWrite({
      entity: "tool_checkout",
      kind: "append",
      payload: {
        site_id: site,
        asset_id: asset.entity_id,
        person_id: tom.person_id,
        due_back_at: reopened.clock.now() - 10 * HOUR,
      },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await reopened.runtime.notifier.idle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await reopened.runtime.notifier.idle();
    expect(overdueNotices(reopened)).toHaveLength(6);
    expect(await reopened.runtime.notifier.runToolOverdue()).toBe(0);

    // contracts §1: a restore re-commits the journal through recovery, silently; the tick after
    // it finds every notice there
    reopened.runtime.journal.exportNow();
    const restored = await reopened.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await reopened.runtime.notifier.idle();
    expect(overdueNotices(reopened)).toHaveLength(6);
    expect(await reopened.runtime.notifier.runToolOverdue()).toBe(0);
  });
});
