// `GET /api/history/:entity/:id` (contracts §117.9–117.12): every status, the order and the paging,
// what the caller may see — the record now, each line's own record, no money for those who do not
// read like a technician — and the operator who must not learn that another person's work exists.

import { ulid } from "@lkup/schema";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { ruleRow } from "./automation-testkit.ts";
import { insertRuleRow } from "./automation-world.ts";
import {
  HISTORY_MONEY_FIELDS,
  type HistoryLine,
  historyShowsMoney,
  historyShowsRule,
  registerHistoryRoutes,
} from "./history-routes.ts";
import {
  allLines,
  buildPlant,
  type HistoryWorld,
  history,
  historyServers,
  historyWorld,
  MONEY_NAMES,
  type Plant,
  syncAll,
  table,
  write,
} from "./history-testkit.ts";
import type { SyncRuntime } from "./runtime.ts";
import { api, pinSignIn, type StationWorld } from "./station-testkit.ts";

afterEach(() => {
  for (const s of historyServers.splice(0)) s.destroy();
});

async function plant(): Promise<{ w: HistoryWorld; p: Plant }> {
  const w = await historyWorld();
  const p = await buildPlant(w);
  return { w, p };
}

const fieldNames = (lines: readonly HistoryLine[]): string[] =>
  lines.flatMap((l) => l.fields.map((f) => f.field));
const entities = (lines: readonly HistoryLine[]): string[] => lines.map((l) => l.entity);

describe("statuses (contracts §117.9)", () => {
  it("401 without a session, 426 for an old client, 503 while a restore swaps the database", async () => {
    const { w, p } = await plant();
    const anon = await w.s.app.request(`/api/history/work_order/${p.wo}`);
    expect(anon.status).toBe(401);
    const old = await w.mia.fetch(`/api/history/work_order/${p.wo}`, {
      headers: { "X-Lkup-Client": "0.1.0" },
    });
    expect(old.status).toBe(426);
    w.s.runtime.restoring = true;
    const during = await history(w, w.mia, "work_order", p.wo);
    w.s.runtime.restoring = false;
    expect(during).toEqual({ status: 503, body: { error: "restoring" } });
  });

  it("400 for an entity that has no history page, an id that is no ULID, a bad limit or before", async () => {
    const { w, p } = await plant();
    const bad = async (entity: string, id: string, query = "") =>
      (await history(w, w.mia, entity, id, query)).status;
    expect(await bad("location", p.wo)).toBe(400);
    expect(await bad("person", p.wo)).toBe(400);
    expect(await bad("work_order", "not-a-ulid")).toBe(400);
    expect(await bad("work_order", `${p.wo.slice(0, 25)}U`)).toBe(400);
    for (const query of [
      "limit=0",
      "limit=201",
      "limit=-1",
      "limit=abc",
      "limit=1.5",
      "limit=",
      "before=0",
      "before=-3",
      "before=x",
      "before=1e3",
      "before=",
    ]) {
      const res = await history(w, w.mia, "work_order", p.wo, query);
      expect(res.status, query).toBe(400);
      expect(res.body.error).toBe("invalid");
    }
    expect((await history(w, w.mia, "work_order", p.wo, "limit=200&before=99999")).status).toBe(
      200,
    );
    expect((await history(w, w.mia, "work_order", p.wo, "limit=1")).status).toBe(200);
  });

  it("403 for a session that has no role at all; a person who lost every membership has no role either (contracts §118.3)", async () => {
    // A session without a role is the registry having no actor for the person: a stub runtime
    // gives the route exactly that session.
    const stub = {
      restoring: false,
      authenticate: async () => ({
        session_id: "s",
        person_id: "p",
        node_id: "n",
        role: null,
        site_ids: [],
        site_roles: {},
      }),
    } as unknown as SyncRuntime;
    const app = new Hono();
    registerHistoryRoutes(app, stub);
    const call = async (path: string) => {
      const res = await app.request(path, { headers: { Authorization: "Bearer t" } });
      return { status: res.status, body: await res.json() };
    };
    expect(await call(`/api/history/work_order/${ulid()}`)).toEqual({
      status: 403,
      body: { error: "forbidden" },
    });
    // The input is judged first: a bad id is a 400 for everyone.
    expect((await call("/api/history/work_order/nope")).status).toBe(400);

    // The real case: Tom's membership is deleted. The actor keeps its last role and loses every site
    // (the registry needs it to tell the devices to forget), but a session of a person without a
    // site has no role (contracts §118.3: `roleOf` is null) — the same session as the stub's, so the
    // same 403, and nothing is read.
    const { w, p } = await plant();
    for (const m of w.s.runtime.authority.store.scan("membership")) {
      if (m.fields.person_id === w.tom.person_id) {
        const gone = await w.s.runtime.instanceOps([
          {
            entity: "membership",
            entity_id: m.entity_id,
            kind: "delete",
            payload: { deleted_at: w.s.clock.now() },
          },
        ]);
        expect(gone.rejected).toEqual([]);
      }
    }
    expect(await history(w, w.tom, "work_order", p.wo)).toEqual({
      status: 403,
      body: { error: "forbidden" },
    });
  });

  it("404 — the same answer — for a record that is not there and one the caller may not read", async () => {
    const { w, p } = await plant();
    const missing = await history(w, w.mia, "work_order", ulid());
    expect(missing).toEqual({ status: 404, body: { error: "not_found" } });
    // The other plant's technician, and an operator who does not work on it.
    expect(await history(w, w.eve, "work_order", p.wo)).toEqual(missing);
    expect(await history(w, w.oscar, "work_order", p.wo)).toEqual(missing);
    expect(await history(w, w.olive, "work_order", p.hidden)).toEqual(missing);
    // An id of the wrong entity: an asset id asked as a work order.
    expect(await history(w, w.mia, "work_order", p.asset)).toEqual(missing);
    // Operators read no part, no vendor; the other plant reads no asset of this one.
    expect(await history(w, w.olive, "part", p.part)).toEqual(missing);
    expect(await history(w, w.eve, "asset", p.asset)).toEqual(missing);
  });
});

describe("the answer (contracts §117.12)", () => {
  it("newest first, each line with its who, kind and fields; complete and since say how far it goes back", async () => {
    const { w, p } = await plant();
    const res = await history(w, w.mia, "work_order", p.wo);
    expect(res.status).toBe(200);
    const { lines = [] } = res.body;
    expect(res.body).toMatchObject({
      entity: "work_order",
      id: p.wo,
      next: null,
      complete: true,
      since: null,
    });
    const ids = lines.map((l) => l.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(new Set(entities(lines))).toEqual(
      new Set([
        "work_order",
        "wo_status_transition",
        "labor_entry",
        "additional_cost",
        "comment",
        "inventory_movement",
        "part_reservation",
      ]),
    );
    // The edits, in the order they were made (newest first), with their values.
    const priority = lines
      .filter((l) => l.entity === "work_order" && l.kind === "update")
      .flatMap((l) => l.fields)
      .filter((f) => f.field === "priority");
    expect(priority.map((f) => [f.before, f.after])).toEqual([
      ["high", "critical"],
      ["medium", "high"],
    ]);
    const created = lines.at(-1);
    expect(created).toMatchObject({
      entity: "work_order",
      entity_id: p.wo,
      kind: "create",
      actor_id: w.mia.person_id,
      node: "phone",
      reason: null,
    });
    expect(created?.fields.find((f) => f.field === "title")).toEqual({
      field: "title",
      before: null,
      after: "Press 1 seal",
    });
    const transition = lines.find((l) => l.entity === "wo_status_transition");
    expect(transition?.fields).toEqual(
      expect.arrayContaining([
        { field: "from_status", before: null, after: "open" },
        { field: "to_status", before: null, after: "in_progress" },
      ]),
    );
    expect(transition?.actor_id).toBe(w.tom.person_id);
    // The hour carries its rate for someone who reads like a technician.
    const hour = lines.find((l) => l.entity === "labor_entry");
    expect(hour?.fields.find((f) => f.field === "rate_at")?.after).toBe(40);
    expect(typeof hour?.at).toBe("number");
    expect(hour?.received_at).toBeGreaterThanOrEqual(0);
    // Not audited, not cached.
    const raw = await w.mia.fetch(`/api/history/work_order/${p.wo}`);
    expect(raw.headers.get("Cache-Control")).toBe("no-store");
  });

  it("pages of any size add up to the whole history; next is the last id; before continues", async () => {
    const { w, p } = await plant();
    const whole = (await history(w, w.mia, "work_order", p.wo, "limit=200")).body.lines ?? [];
    expect(whole.length).toBeGreaterThan(6);
    for (const limit of [1, 2, 3, 5, 200]) {
      expect(await allLines(w, w.mia, "work_order", p.wo, limit), `limit ${limit}`).toEqual(whole);
    }
    const first = await history(w, w.mia, "work_order", p.wo, "limit=2");
    expect(first.body.lines).toEqual(whole.slice(0, 2));
    expect(first.body.next).toBe(whole[1]?.id);
    const second = await history(w, w.mia, "work_order", p.wo, `limit=2&before=${first.body.next}`);
    expect(second.body.lines).toEqual(whole.slice(2, 4));
    // The default is 50 lines; a record with fewer ends with next null.
    expect((await history(w, w.mia, "work_order", p.wo)).body.next).toBeNull();
  });

  it("a page shortened by hidden lines still reaches the end, and shows only what the caller reads", async () => {
    const { w, p } = await plant();
    const all = await allLines(w, w.mia, "work_order", p.wo, 200);
    for (const limit of [1, 2, 4]) {
      const mine = await allLines(w, w.olive, "work_order", p.wo, limit);
      // The operator reads the work order and what hangs on it (hours, costs, comments, the
      // transition), not the stock movement and the reservation: no inventory for operators.
      expect(entities(mine)).not.toContain("inventory_movement");
      expect(entities(mine)).not.toContain("part_reservation");
      expect(mine.map((l) => l.id)).toEqual(
        all
          .filter((l) => l.entity !== "inventory_movement" && l.entity !== "part_reservation")
          .map((l) => l.id),
      );
    }
  });

  it("complete is false and since says from when, once the log was pruned before a record's create", async () => {
    const { w, p } = await plant();
    w.s.runtime.db.run(
      "DELETE FROM change_log WHERE kind = 'create' AND entity = 'work_order' AND entity_id = $id",
      {
        id: p.wo,
      },
    );
    w.s.runtime.db.run("UPDATE meta SET value = '1790000000000' WHERE key = 'change_log_since'");
    const res = await history(w, w.mia, "work_order", p.wo);
    expect(res.body).toMatchObject({ complete: false, since: 1790000000000 });
  });
});

describe("what the caller may see (contracts §117.10, 117.11)", () => {
  it("an operator on their work order sees no rate, no amount, no movement and no reservation", async () => {
    const { w, p } = await plant();
    const { body, status } = await history(w, w.olive, "work_order", p.wo);
    expect(status).toBe(200);
    const lines = body.lines ?? [];
    const names = fieldNames(lines);
    expect(names).not.toContain("rate_at");
    expect(names).not.toContain("amount");
    for (const hidden of MONEY_NAMES) expect(names).not.toContain(hidden);
    // The hour and the cost are still lines — what was logged, by whom — without the money.
    const hour = lines.find((l) => l.entity === "labor_entry");
    expect(hour?.fields.map((f) => f.field)).toContain("minutes");
    expect(lines.find((l) => l.entity === "additional_cost")?.fields.map((f) => f.field)).toContain(
      "label",
    );
    // A viewer reads like a technician: the money is there.
    const viewer = (await history(w, w.vic, "work_order", p.wo)).body.lines ?? [];
    expect(fieldNames(viewer)).toEqual(expect.arrayContaining(["rate_at", "amount"]));
  });

  it("an asset's purchase cost is left out for an operator, and an update that only moved it is dropped", async () => {
    const { w, p } = await plant();
    await write(w, w.mia, "asset", "update", { purchase_cost: 13000 }, p.asset);
    await write(w, w.mia, "asset", "update", { name: "Press 1A" }, p.asset);
    await syncAll(w);
    const manager = (await history(w, w.mia, "asset", p.asset)).body.lines ?? [];
    expect(fieldNames(manager)).toContain("purchase_cost");
    expect(manager.filter((l) => l.kind === "update")).toHaveLength(2);
    const operator = (await history(w, w.olive, "asset", p.asset)).body.lines ?? [];
    expect(fieldNames(operator)).not.toContain("purchase_cost");
    expect(operator.filter((l) => l.kind === "update").map((l) => l.fields)).toEqual([
      [{ field: "name", before: "Press 1", after: "Press 1A" }],
    ]);
    // The create line stays, without the cost.
    expect(operator.at(-1)).toMatchObject({ kind: "create", entity: "asset" });
  });

  it("a part's unit cost is shown to a technician; an operator has no part history at all", async () => {
    const { w, p } = await plant();
    const tech = (await history(w, w.tom, "part", p.part)).body.lines ?? [];
    expect(fieldNames(tech)).toContain("unit_cost");
    expect(entities(tech)).toContain("part");
    expect((await history(w, w.olive, "part", p.part)).status).toBe(404);
  });

  it("a component's history: made, sent for repair, back in stock; a technician reads it, an operator and the other plant get the 404 (contracts §164.4)", async () => {
    const { w } = await plant();
    const unit = await write(w, w.mia, "component_instance", "create", {
      site_id: w.site,
      serial: "M-100",
      name: "Motor 2.2 kW",
      status: "spare",
    });
    await write(
      w,
      w.tom,
      "component_instance",
      "update",
      { status: "at_repair", note: "Sent for repair 2026-10-21 · Acme Drives · RMA 12345" },
      unit,
    );
    await write(
      w,
      w.tom,
      "component_instance",
      "update",
      { status: "spare", note: "Back in stock 2026-10-23" },
      unit,
    );
    await syncAll(w);
    const res = await history(w, w.tom, "component_instance", unit);
    expect(res.status).toBe(200);
    const lines = res.body.lines ?? [];
    expect(lines.map((l) => l.kind)).toEqual(["update", "update", "create"]);
    const status = (l: HistoryLine | undefined) => l?.fields.find((f) => f.field === "status");
    expect(status(lines[0])).toEqual({ field: "status", before: "at_repair", after: "spare" });
    expect(status(lines[1])).toEqual({ field: "status", before: "spare", after: "at_repair" });
    expect(lines.every((l) => l.entity === "component_instance" && l.entity_id === unit)).toBe(
      true,
    );
    expect(res.body.complete).toBe(true);
    // a manager reads it too; an operator reads no component, the other plant's technician none of ours
    expect((await history(w, w.mia, "component_instance", unit)).status).toBe(200);
    const missing = { status: 404, body: { error: "not_found" } };
    expect(await history(w, w.olive, "component_instance", unit)).toEqual(missing);
    expect(await history(w, w.eve, "component_instance", unit)).toEqual(missing);
  });

  it("an operator never learns that another person's request exists", async () => {
    const { w } = await plant();
    const mine = await write(w, w.olive, "request", "create", {
      site_id: w.site,
      title: "Leak at press 1",
      status: "new",
      priority: "medium",
      reporter_id: w.olive.person_id,
    });
    const theirs = await write(w, w.oscar, "request", "create", {
      site_id: w.site,
      title: "Light out",
      status: "new",
      priority: "low",
      reporter_id: w.oscar.person_id,
    });
    await syncAll(w);
    const own = await history(w, w.olive, "request", mine);
    expect(own.status).toBe(200);
    expect(own.body.lines?.at(-1)).toMatchObject({
      kind: "create",
      entity: "request",
      entity_id: mine,
    });
    // Someone else's request, and a request id that does not exist, look the same.
    const other = await history(w, w.olive, "request", theirs);
    const none = await history(w, w.olive, "request", ulid());
    expect(other).toEqual(none);
    expect(other.status).toBe(404);
    // A manager reads both.
    expect((await history(w, w.mia, "request", theirs)).status).toBe(200);
  });

  it("a link between work orders is a line only for someone who reads both ends; deleted records keep a history", async () => {
    const { w, p } = await plant();
    const link = await write(w, w.mia, "wo_link", "append", {
      from_id: p.wo,
      to_id: p.hidden,
      kind: "related",
      site_id: w.site,
    });
    await syncAll(w);
    const linkLines = (lines: readonly HistoryLine[] | undefined) =>
      (lines ?? []).filter((l) => l.entity === "wo_link");
    // In both work orders' histories for the manager.
    expect(linkLines((await history(w, w.mia, "work_order", p.wo)).body.lines)).toHaveLength(1);
    expect(linkLines((await history(w, w.mia, "work_order", p.hidden)).body.lines)).toHaveLength(1);
    // Olive works on one end only: not a line of hers.
    expect(linkLines((await history(w, w.olive, "work_order", p.wo)).body.lines)).toEqual([]);
    // Assigned to the other end too, she reads the link now, and the line is there.
    await write(w, w.mia, "work_order", "update", { assignee_id: w.olive.person_id }, p.hidden);
    await syncAll(w);
    const now = linkLines((await history(w, w.olive, "work_order", p.wo)).body.lines);
    expect(now.map((l) => l.entity_id)).toEqual([link]);
    // A deleted work order: the manager and the assignee still read its history, with the delete.
    await write(w, w.mia, "work_order", "delete", {}, p.hidden);
    await syncAll(w);
    for (const who of [w.mia, w.olive]) {
      const res = await history(w, who, "work_order", p.hidden);
      expect(res.status).toBe(200);
      expect(res.body.lines?.[0]).toMatchObject({
        kind: "delete",
        entity: "work_order",
        fields: [],
      });
    }
    // The technician of the other plant still gets 404, deleted or not.
    expect((await history(w, w.eve, "work_order", p.hidden)).status).toBe(404);
  });

  it("a station PIN session reads like the person on it, at the station's site", async () => {
    const { w, p } = await plant();
    const tablet = w.vic;
    const made = await w.admin.fetch(`/api/admin/nodes/${tablet.node.node_id}/station`, {
      method: "POST",
      body: JSON.stringify({ site_id: w.site }),
    });
    expect(made.status).toBe(200);
    for (const [person, pin] of [
      [w.tom.person_id, "1234"],
      [w.olive.person_id, "5678"],
    ] as const) {
      const set = await w.admin.fetch(`/api/admin/people/${person}/pin`, {
        method: "POST",
        body: JSON.stringify({ pin }),
      });
      expect(set.status).toBe(204);
    }
    const station = { s: w.s, tab: tablet } as unknown as StationWorld;
    const asTom = await pinSignIn(station, w.tom.person_id, "1234");
    expect(asTom.status).toBe(200);
    const read = async (token: string, entity: string, id: string) =>
      api(w.s, "GET", `/api/history/${entity}/${id}`, undefined, token);
    const tomToken = asTom.body.token as string;
    const tom = await read(tomToken, "work_order", p.wo);
    expect(tom.status).toBe(200);
    expect(fieldNames((tom.body.lines ?? []) as HistoryLine[])).toContain("rate_at");
    // The other plant's work order is not there for a station of this site.
    const elsewhere = await write(w, w.eve, "work_order", "create", {
      site_id: w.other,
      title: "Elsewhere",
      type: "corrective",
      status: "open",
      priority: "low",
    });
    expect((await read(tomToken, "work_order", elsewhere)).status).toBe(404);
    // Olive on the same station is an operator: her work order, without money.
    const asOlive = await pinSignIn(station, w.olive.person_id, "5678");
    expect(asOlive.status).toBe(200);
    const olive = await read(asOlive.body.token as string, "work_order", p.wo);
    expect(olive.status).toBe(200);
    expect(fieldNames((olive.body.lines ?? []) as HistoryLine[])).not.toContain("rate_at");
    expect((await read(asOlive.body.token as string, "work_order", p.hidden)).status).toBe(404);
  });
});

describe("historyShowsMoney (contracts §117.11)", () => {
  const actor = (role: "operator" | "technician" | "viewer" | "manager", sites: string[]) => ({
    person_id: "p",
    role,
    site_ids: sites,
  });

  it("shows money to whoever reads like a technician at the record's site, by the role there", () => {
    expect(historyShowsMoney(actor("technician", ["a"]), "a")).toBe(true);
    expect(historyShowsMoney(actor("viewer", ["a"]), "a")).toBe(true);
    expect(historyShowsMoney(actor("manager", ["a"]), "a")).toBe(true);
    expect(historyShowsMoney(actor("operator", ["a"]), "a")).toBe(false);
    // Not a member of the site: no role there, no money.
    expect(historyShowsMoney(actor("manager", ["a"]), "b")).toBe(false);
    // The role at the site, not the highest role: a manager who is only an operator at "b".
    const mixed = {
      ...actor("manager", ["a", "b"]),
      site_roles: { a: "manager", b: "operator" },
    } as const;
    expect(historyShowsMoney(mixed, "a")).toBe(true);
    expect(historyShowsMoney(mixed, "b")).toBe(false);
  });

  it("a record without a site (an org-wide part) shows money to whoever reads like a technician anywhere", () => {
    expect(historyShowsMoney(actor("operator", ["a"]), null)).toBe(false);
    expect(historyShowsMoney(actor("technician", ["a"]), null)).toBe(true);
    const mixed = {
      ...actor("manager", ["a", "b"]),
      site_roles: { a: "manager", b: "operator" },
    } as const;
    expect(historyShowsMoney(mixed, undefined)).toBe(true);
  });

  it("names the money columns of the Facts, by entity (and the budget of §122.7)", () => {
    expect(HISTORY_MONEY_FIELDS).toEqual({
      asset: ["purchase_cost"],
      labor_entry: ["rate_at"],
      additional_cost: ["amount"],
      approval: ["amount"],
      person: ["hourly_rate"],
      part: ["unit_cost"],
      inventory_movement: ["unit_cost_at"],
      purchase_order: ["invoice_amount"],
      purchase_order_line: ["unit_price"],
      po_approval: ["amount"],
      vendor_part: ["unit_price"],
      budget: ["amount"],
    });
  });
});

describe("the rule behind a line (contracts §119.16)", () => {
  const RULE = { id: "01K00000000000000000000RK1", name: "Escalate" };

  it("a change a rule made carries the rule; its name only for whoever reads like a technician at the record's site", async () => {
    const { w, p } = await plant();
    // the rule is in the table; its op carries the id only, and the line takes the name from the table
    insertRuleRow(
      w.s.runtime.db,
      ruleRow("event", "work_order.created", {
        id: RULE.id,
        name: RULE.name,
        site_id: w.site,
        owner_id: w.mia.person_id,
        created_by: w.mia.person_id,
      }),
    );
    // the server's op for the rule: the system actor with the marker, as the pump signs it
    const made = await w.s.runtime.instanceOps([
      {
        entity: "work_order",
        entity_id: p.wo,
        kind: "update",
        payload: { priority: "low", updated_at: w.s.clock.now(), _rule: { id: RULE.id } },
      },
    ]);
    expect(made.rejected).toEqual([]);
    await syncAll(w);
    const mine = async (as: typeof w.mia) => {
      const res = await history(w, as, "work_order", p.wo);
      expect(res.status).toBe(200);
      return res.body.lines ?? [];
    };
    for (const reader of [w.mia, w.tom, w.admin, w.vic]) {
      const lines = await mine(reader);
      const line = lines.find((l) => l.rule !== null);
      expect(line?.rule, reader.person_id).toEqual(RULE);
      expect(line?.fields).toEqual([{ field: "priority", before: "critical", after: "low" }]);
      // every other line has no rule
      expect(lines.filter((l) => l.rule === null).length).toBe(lines.length - 1);
    }
    // Olive is an operator on this work order: she reads it, and learns that a rule changed it, not which
    const olive = await mine(w.olive);
    const seen = olive.filter((l) => l.rule !== null);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.rule).toEqual({ id: RULE.id, name: null });
    expect(JSON.stringify(olive)).not.toContain(RULE.name);
  });

  it("the marker counts only on the system actor's ops: a phone's op that carries _rule leaves a line with no rule", async () => {
    const { w, p } = await plant();
    await write(
      w,
      w.tom,
      "work_order",
      "update",
      { priority: "medium", _rule: { id: RULE.id } },
      p.wo,
    );
    await syncAll(w);
    const res = await history(w, w.mia, "work_order", p.wo);
    const last = res.body.lines?.[0];
    expect(last?.fields).toEqual([{ field: "priority", before: "critical", after: "medium" }]);
    expect(last?.rule).toBeNull();
    expect(table(w.s).filter((r) => r.rule_id !== null)).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain(RULE.name);
  });

  it("historyShowsRule is the money rule's twin: by the role at the record's site", () => {
    const actor = (role: "operator" | "technician" | "viewer" | "manager", sites: string[]) => ({
      person_id: "p",
      role,
      site_ids: sites,
    });
    expect(historyShowsRule(actor("technician", ["a"]), "a")).toBe(true);
    expect(historyShowsRule(actor("viewer", ["a"]), "a")).toBe(true);
    expect(historyShowsRule(actor("operator", ["a"]), "a")).toBe(false);
    expect(historyShowsRule(actor("manager", ["a"]), "b")).toBe(false);
    expect(historyShowsRule(actor("technician", ["a"]), null)).toBe(true);
    expect(historyShowsRule(actor("operator", ["a"]), undefined)).toBe(false);
  });
});
