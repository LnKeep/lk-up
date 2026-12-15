// A PM work order made ahead of its lead time (contracts §163): the quiet rule for a `create` of a
// work order that names a schedule refused `already_exists`, and two phones (or a phone and the
// server's generator) making the same derived order — one order, the later create born discarded,
// nothing in Needs attention.

import { describe, expect, it } from "vitest";
import { derivedUlid } from "../derived.ts";
import type { Op } from "../op.ts";
import { actor, createClient, createStand, pushAccepted, SITE_1, syncOnce } from "../testkit.ts";
import { quietPmEarlyRefusal } from "./pm-early.ts";

const op = (entity: string, kind: Op["kind"], payload: Record<string, unknown> = {}) =>
  ({ entity, kind, payload }) as unknown as Op;

describe("quietPmEarlyRefusal (contracts §163)", () => {
  it("drops exactly a PM work order's create refused already_exists", () => {
    const pm = { source_pm_id: "01J000000000000000000SCHED" };
    expect(quietPmEarlyRefusal(op("work_order", "create", pm), "already_exists")).toBe(true);
    // a work order made by hand has no schedule: never refused this way, and shown if it were
    expect(quietPmEarlyRefusal(op("work_order", "create"), "already_exists")).toBe(false);
    expect(
      quietPmEarlyRefusal(op("work_order", "create", { source_pm_id: null }), "already_exists"),
    ).toBe(false);
    // any other refusal of the same op stays visible
    expect(quietPmEarlyRefusal(op("work_order", "create", pm), "technician may not …")).toBe(false);
    expect(quietPmEarlyRefusal(op("work_order", "create", pm), "not_found")).toBe(false);
    // other kinds and other entities
    expect(quietPmEarlyRefusal(op("work_order", "update", pm), "already_exists")).toBe(false);
    expect(quietPmEarlyRefusal(op("request", "create", pm), "already_exists")).toBe(false);
  });
});

describe("two makers of the same PM order (contracts §163.4)", () => {
  const SCHEDULE = "01J000000000000000000SCHED";
  const DUE = Date.UTC(2026, 9, 26, 23, 59, 59, 999);
  const payload = (title: string, dueAt: number) => ({
    type: "preventive",
    status: "open",
    site_id: SITE_1,
    title,
    priority: "medium",
    due_at: dueAt,
    source_pm_id: SCHEDULE,
  });

  async function world(seed: number) {
    const stand = await createStand({ seed, systemWrites: true });
    const phone = async (n: number) => {
      const client = await createClient(stand, {
        seed: seed * 10 + n,
        actor: actor(`early${seed}-${n}`, "technician", [SITE_1]),
      });
      await syncOnce(client, stand.authority);
      return client;
    };
    const id = await derivedUlid(DUE, `pm|${SCHEDULE}|${DUE}|work_order`);
    const orders = () =>
      [...stand.authority.store.scan("work_order")].filter(
        (s) => s.cls === "editable" && s.fields.deleted_at == null,
      );
    return { stand, phone, id, orders };
  }

  it.each([
    ["the first phone pushes first", false],
    ["the second phone pushes first", true],
  ])(
    "two phones press Do it now offline, %s: one order, the later create born discarded",
    async (_name, reversed) => {
      const w = await world(16301 + (reversed ? 1 : 0));
      const a = await w.phone(1);
      const b = await w.phone(2);
      await a.localWrite({
        entity: "work_order",
        entity_id: w.id,
        kind: "create",
        payload: payload("From A", DUE - 3 * 86_400_000),
      });
      await b.localWrite({
        entity: "work_order",
        entity_id: w.id,
        kind: "create",
        payload: payload("From B", DUE - 3 * 86_400_000),
      });
      const [first, second] = reversed ? [b, a] : [a, b];
      await syncOnce(first, w.stand.authority);
      await syncOnce(second, w.stand.authority);
      await syncOnce(first, w.stand.authority);
      expect(w.orders()).toHaveLength(1);
      expect(w.orders()[0]?.entity_id).toBe(w.id);
      expect(first.attention()).toEqual([]);
      expect(second.attention()).toEqual([]);
      expect(second.needsAttention.map((i) => [i.op.entity, i.reason, i.status])).toEqual([
        ["work_order", "already_exists", "discarded"],
      ]);
      expect(second.pendingOps()).toEqual([]);
      // the later phone holds the first phone's order
      const seen = second.get("work_order", w.id);
      expect(seen?.cls === "editable" && seen.fields.title).toBe(reversed ? "From B" : "From A");
    },
  );

  it("one phone writes it twice offline (a double tap that got past the button): one order, the second dropped quietly", async () => {
    const w = await world(16302);
    const phone = await w.phone(1);
    for (const title of ["Tap one", "Tap two"])
      await phone.localWrite({
        entity: "work_order",
        entity_id: w.id,
        kind: "create",
        payload: payload(title, DUE - 86_400_000),
      });
    await syncOnce(phone, w.stand.authority);
    expect(w.orders()).toHaveLength(1);
    expect(phone.attention()).toEqual([]);
    expect(phone.needsAttention.map((i) => [i.reason, i.status])).toEqual([
      ["already_exists", "discarded"],
    ]);
    expect(phone.pendingOps()).toEqual([]);
  });

  it("the server's generator made the order first: the phone's create is dropped quietly", async () => {
    const w = await world(16303);
    const phone = await w.phone(1);
    await phone.localWrite({
      entity: "work_order",
      entity_id: w.id,
      kind: "create",
      payload: payload("Early", DUE - 86_400_000),
    });
    // the generator's own op (instance-signed), same id, before the phone is back online
    const { system } = w.stand;
    await pushAccepted(w.stand.authority, system, [
      await system.op("work_order", w.id, "create", payload("Generated", DUE)),
    ]);
    await syncOnce(phone, w.stand.authority);
    expect(w.orders()).toHaveLength(1);
    expect(phone.attention()).toEqual([]);
    const seen = phone.get("work_order", w.id);
    expect(seen?.cls === "editable" && seen.fields.title).toBe("Generated");
  });
});
