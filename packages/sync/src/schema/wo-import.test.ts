// Work order import through the authority (contracts §82): `import_status_needs_ref` — a create
// into `done` / `closed` is imported history and needs an `external_ref`, `in_progress` and
// `on_hold` stay refused (`create_status_must_be_open`), no status transition is invented;
// `external_ref_taken` — one live work order per external ref and site, trimmed, any case, a
// delete frees it. Units and properties (fast-check) over random sequences of imports and deletes.

import { WO_STATUSES } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  type Stand,
  T0,
  type TestNode,
} from "../testkit.ts";
import { externalRefKey } from "./wo-import.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  tech: TestNode;
  tick: () => void;
  push: (node: TestNode, op: Op) => Promise<{ accepted: boolean; reason: string | null }>;
  wo: (
    node: TestNode,
    id: string,
    kind: "create" | "update" | "delete",
    payload: Record<string, unknown>,
  ) => Promise<{ accepted: boolean; reason: string | null }>;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (name: string, role: "manager" | "technician", sites: string[], n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const manager = await node("woimanager", "manager", [SITE_1, SITE_2], 10);
  const tech = await node("woitech", "technician", [SITE_1], 20);
  for (const n of [manager, tech]) await enrol(stand, n);
  const tick = () => stand.clock.advance(1000);
  const push = async (n: TestNode, op: Op) => {
    const res = await stand.authority.push([op], { node_id: n.node_id });
    return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
  };
  const wo: World["wo"] = async (n, id, kind, payload) => {
    tick();
    return push(n, await n.op("work_order", id, kind, payload));
  };
  return { stand, manager, tech, tick, push, wo };
}

const DAY = 86_400_000;
const history = (extra: Record<string, unknown> = {}) => ({
  site_id: SITE_1,
  title: "Replace belt",
  status: "closed",
  external_ref: "MX-1042",
  reported_at: T0 - 30 * DAY,
  closed_at: T0 - 29 * DAY,
  import_file: "maintainx-export.csv",
  ...extra,
});

function transitionsOf(stand: Stand, woId: string): number {
  let n = 0;
  for (const s of stand.authority.store.scan("wo_status_transition")) {
    if (s.cls === "row" && s.fields.work_order_id === woId) n += 1;
  }
  return n;
}

describe("imported history (contracts §82.2)", () => {
  it("a manager creates a closed or done work order with an external ref; no transition is invented", async () => {
    const { stand, manager, wo } = await world(8201);
    const closed = manager.newId();
    expect(await wo(manager, closed, "create", history())).toEqual({
      accepted: true,
      reason: null,
    });
    const done = manager.newId();
    expect(
      (await wo(manager, done, "create", history({ status: "done", external_ref: "MX-1043" })))
        .accepted,
    ).toBe(true);
    const state = stand.authority.store.get("work_order", closed);
    expect(state?.cls === "editable" && state.fields.status).toBe("closed");
    expect(state?.cls === "editable" && state.fields.reported_at).toBe(T0 - 30 * DAY);
    expect(transitionsOf(stand, closed)).toBe(0);
    expect(transitionsOf(stand, done)).toBe(0);
    // labour and an additional cost go on it like on any work order
    const at = stand.clock.now();
    await pushAccepted(stand.authority, manager, [
      await manager.op("labor_entry", manager.newId(), "append", {
        site_id: SITE_1,
        work_order_id: closed,
        person_id: manager.actor.actor_id,
        minutes: 90,
        rate_at: 40,
        worked_on: T0 - 29 * DAY,
        at,
      }),
      await manager.op("additional_cost", manager.newId(), "append", {
        site_id: SITE_1,
        work_order_id: closed,
        amount: 125.5,
        label: "Imported parts",
        at,
      }),
    ]);
  });

  it("done or closed without an external ref is refused import_status_needs_ref; in_progress and on_hold stay refused", async () => {
    const { manager, wo } = await world(8202);
    for (const status of ["done", "closed"]) {
      for (const ref of [undefined, null, "   "]) {
        const payload = history({ status, external_ref: ref });
        if (ref === undefined) delete (payload as Record<string, unknown>).external_ref;
        const r = await wo(manager, manager.newId(), "create", payload);
        // a blank ref is not a ref: the schema refuses it before the invariant
        expect(r.accepted).toBe(false);
        if (ref !== "   ") expect(r.reason).toBe("import_status_needs_ref");
      }
    }
    for (const status of ["in_progress", "on_hold"]) {
      const r = await wo(
        manager,
        manager.newId(),
        "create",
        history({ status, hold_reason: status === "on_hold" ? "waiting_parts" : null }),
      );
      expect(r.reason).toBe("create_status_must_be_open");
    }
    // an open work order with an external ref (live work from the old CMMS) is fine
    expect(
      (await wo(manager, manager.newId(), "create", history({ status: "open" }))).accepted,
    ).toBe(true);
  });

  it("a technician may not import history: the matrix refuses the import fields", async () => {
    const { tech, wo } = await world(8203);
    const r = await wo(tech, tech.newId(), "create", history());
    expect(r.accepted).toBe(false);
    expect(r.reason).toMatch(/may not set external_ref/);
    const plain = await wo(tech, tech.newId(), "create", { site_id: SITE_1, title: "Leak" });
    expect(plain.accepted).toBe(true);
  });

  it("an external ref is unique among the live work orders of a site, trimmed, any case; a delete frees it", async () => {
    const { manager, wo } = await world(8204);
    const first = manager.newId();
    expect((await wo(manager, first, "create", history())).accepted).toBe(true);
    expect(
      await wo(manager, manager.newId(), "create", history({ external_ref: " mx-1042 " })),
    ).toEqual({ accepted: false, reason: "external_ref_taken" });
    // another site may hold the same ref
    const other = manager.newId();
    expect((await wo(manager, other, "create", history({ site_id: SITE_2 }))).accepted).toBe(true);
    // an update onto a taken ref, or a move to the site that holds it, is refused
    const third = manager.newId();
    expect((await wo(manager, third, "create", history({ external_ref: "MX-7" }))).accepted).toBe(
      true,
    );
    expect((await wo(manager, third, "update", { external_ref: "MX-1042" })).reason).toBe(
      "external_ref_taken",
    );
    expect((await wo(manager, other, "update", { site_id: SITE_1 })).reason).toBe(
      "external_ref_taken",
    );
    // the same value again (an import's resend) passes
    expect((await wo(manager, third, "update", { external_ref: "MX-7" })).accepted).toBe(true);
    // the delete frees it
    expect((await wo(manager, first, "delete", { deleted_at: T0 })).accepted).toBe(true);
    expect((await wo(manager, third, "update", { external_ref: "MX-1042" })).accepted).toBe(true);
  });
});

describe("properties (contracts §82)", () => {
  it("a create into done or closed without an external ref is always refused; with one it is accepted unless the ref is taken", async () => {
    const arb = fc.record({
      status: fc.constantFrom(...WO_STATUSES),
      ref: fc.option(fc.constantFrom("A-1", "a-1", "B-2"), { nil: undefined }),
      site: fc.constantFrom(SITE_1, SITE_2),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(arb, { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (creates, seed) => {
          const { stand, manager, wo } = await world(seed);
          const held = new Set<string>();
          for (const c of creates) {
            const id = manager.newId();
            const payload: Record<string, unknown> = {
              site_id: c.site,
              title: "History",
              status: c.status,
            };
            if (c.status === "on_hold") payload.hold_reason = "waiting_parts";
            if (c.status === "done" || c.status === "closed") payload.closed_at = T0 - DAY;
            if (c.ref !== undefined) payload.external_ref = c.ref;
            const r = await wo(manager, id, "create", payload);
            const key = c.ref === undefined ? null : `${c.site}/${externalRefKey(c.ref)}`;
            const statusOk =
              c.status === "open" ||
              ((c.status === "done" || c.status === "closed") && c.ref !== undefined);
            const expected = statusOk && (key === null || !held.has(key));
            if (r.accepted !== expected) return false;
            if (!statusOk && (c.status === "done" || c.status === "closed")) {
              if (r.reason !== "import_status_needs_ref") return false;
            }
            if (r.accepted && key) held.add(key);
            if (transitionsOf(stand, id) !== 0) return false;
          }
          return true;
        },
      ),
      { numRuns: 60 },
    );
  }, 60_000);

  it("external refs stay unique per site under random imports, edits and deletes, accepted iff the model says so", async () => {
    const refArb = fc.constantFrom("MX-1", "mx-1 ", "UK-2", "LB-3");
    const siteArb = fc.constantFrom(SITE_1, SITE_2);
    const step = fc.oneof(
      fc.record({ k: fc.constant("import" as const), ref: refArb, site: siteArb }),
      fc.record({
        k: fc.constant("edit" as const),
        w: fc.nat({ max: 6 }),
        ref: fc.option(refArb, { nil: undefined }),
        site: fc.option(siteArb, { nil: undefined }),
      }),
      fc.record({ k: fc.constant("delete" as const), w: fc.nat({ max: 6 }) }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 20 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const { stand, manager, wo } = await world(seed);
          interface Wo {
            id: string;
            ref: string;
            site: string;
            deleted: boolean;
          }
          const wos: Wo[] = [];
          const key = (r: string) => r.trim().toLowerCase();
          const taken = (ref: string, site: string, except: number) =>
            wos.some(
              (w, i) => i !== except && !w.deleted && w.site === site && key(w.ref) === key(ref),
            );
          for (const s of steps) {
            if (s.k === "import") {
              const id = manager.newId();
              const r = await wo(manager, id, "create", {
                site_id: s.site,
                title: "History",
                status: "closed",
                closed_at: T0 - DAY,
                external_ref: s.ref,
              });
              const ok = !taken(s.ref, s.site, -1);
              if (r.accepted !== ok) return false;
              if (ok) wos.push({ id, ref: s.ref, site: s.site, deleted: false });
              continue;
            }
            const i = s.w % Math.max(1, wos.length);
            const w = wos[i];
            if (!w || w.deleted) continue;
            if (s.k === "delete") {
              if (!(await wo(manager, w.id, "delete", { deleted_at: T0 })).accepted) return false;
              w.deleted = true;
              continue;
            }
            const patch: Record<string, unknown> = {};
            if (s.ref !== undefined) patch.external_ref = s.ref;
            if (s.site !== undefined) patch.site_id = s.site;
            if (Object.keys(patch).length === 0) continue;
            const r = await wo(manager, w.id, "update", patch);
            const next = { ...w, ref: s.ref ?? w.ref, site: s.site ?? w.site };
            const ok = !taken(next.ref, next.site, i);
            if (r.accepted !== ok) return false;
            if (ok) wos[i] = next;
          }
          // the authority's state agrees: no two live work orders of a site share a ref
          const seen = new Set<string>();
          for (const st of stand.authority.store.scan("work_order")) {
            if (st.cls !== "editable" || st.fields.deleted_at != null) continue;
            const k = externalRefKey(st.fields.external_ref);
            if (k === null) continue;
            const pair = `${st.fields.site_id}/${k}`;
            if (seen.has(pair)) return false;
            seen.add(pair);
          }
          return true;
        },
      ),
      { numRuns: 60 },
    );
  }, 60_000);
});
