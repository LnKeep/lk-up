// Contracts §147 through the authority: `downtime_event.source` is set only by the server's own ops
// (the bridge; the stand's `system` stands in for it, `systemWrites`) and no client can set or alter
// it — an operator, a technician, a manager or an administrator, on a create or on an update, with
// `device` or with null. A property over random runs of such writes, and the fixed cases around it:
// the refusal is the matrix's own code, a stop the bridge made is edited and ended by people as any
// stop, and the bridge's later write changes the mark.

import { DOWNTIME_SOURCE_REFUSED } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import type { Role } from "../policy.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  type TestNode,
} from "../testkit.ts";

type Who = "system" | "admin" | "manager" | "technician" | "operator";
const WHO: readonly Who[] = ["system", "admin", "manager", "technician", "operator"];

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const nodes = new Map<Who, TestNode>([["system", stand.system]]);
  let offset = 10;
  for (const role of ["admin", "manager", "technician", "operator"] as const) {
    const node = await createTestNode({
      seed: seed + offset,
      actor: actor(`${role}${seed}`, role as Role, [SITE_1]),
      clock: stand.clock,
    });
    offset += 10;
    await enrol(stand, node);
    nodes.set(role, node);
  }
  const who = (w: Who): TestNode => nodes.get(w) as TestNode;
  const tick = () => stand.clock.advance(1000);
  const assetId = stand.system.newId();
  tick();
  await pushAccepted(stand.authority, stand.system, [
    await stand.system.op("asset", assetId, "create", { site_id: SITE_1, name: "Press" }),
  ]);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.accepted.length === ops.length,
      reason: res.rejected[0]?.reason ?? null,
    };
  };
  /** A stop of the asset from `w`, as themselves, naming `extra`. */
  const create = async (w: Who, id: string, extra: Record<string, unknown>) => {
    const node = who(w);
    return push(node, [
      await node.op("downtime_event", id, "create", {
        site_id: SITE_1,
        asset_id: assetId,
        started_at: stand.clock.now(),
        reported_by: w === "system" ? null : node.actor.actor_id,
        ...extra,
      }),
    ]);
  };
  const update = async (w: Who, id: string, patch: Record<string, unknown>) =>
    push(who(w), [await who(w).op("downtime_event", id, "update", patch)]);
  const sourceOf = (id: string): unknown => {
    const state = stand.authority.store.get("downtime_event", id);
    return state?.cls === "editable" ? (state.fields.source ?? null) : "no such stop";
  };
  return { stand, who, create, update, sourceOf };
}

describe("the source of a stop through the authority (contracts §147.2)", () => {
  it("only the server's op sets it; a client's create or update naming it is refused", async () => {
    const w = await world(14701);
    const bridge = w.stand.system.newId();
    expect(await w.create("system", bridge, { source: "device" })).toEqual({
      accepted: true,
      reason: null,
    });
    expect(w.sourceOf(bridge)).toBe("device");

    for (const who of ["admin", "manager", "technician", "operator"] as const) {
      const own = w.stand.system.newId();
      for (const source of ["device", null]) {
        const made = await w.create(who, w.stand.system.newId(), { source });
        expect(made, `${who} creates with ${String(source)}`).toEqual({
          accepted: false,
          reason: DOWNTIME_SOURCE_REFUSED,
        });
      }
      // a client's stop carries nothing, and cannot be given a mark
      expect((await w.create(who, own, {})).accepted).toBe(true);
      expect(w.sourceOf(own)).toBeNull();
      for (const source of ["device", null]) {
        expect(await w.update(who, own, { source })).toEqual({
          accepted: false,
          reason: DOWNTIME_SOURCE_REFUSED,
        });
        expect(await w.update(who, bridge, { source })).toEqual({
          accepted: false,
          reason: DOWNTIME_SOURCE_REFUSED,
        });
      }
      expect(w.sourceOf(own)).toBeNull();
      expect(w.sourceOf(bridge)).toBe("device");
    }
  });

  it("people end and edit a stop the bridge made; the mark stays; the bridge can move it", async () => {
    const w = await world(14702);
    const id = w.stand.system.newId();
    await w.create("system", id, { source: "device" });
    expect(
      (await w.update("technician", id, { ended_at: w.stand.clock.now() + 5000 })).accepted,
    ).toBe(true);
    expect(
      (await w.update("manager", id, { note: "Belt off", reason: "breakdown" })).accepted,
    ).toBe(true);
    expect(w.sourceOf(id)).toBe("device");
    // the server's own op is the only way to change it (nothing in H.1 does; the matrix does not stop it)
    expect((await w.update("system", id, { source: null })).accepted).toBe(true);
    expect(w.sourceOf(id)).toBeNull();
    expect((await w.update("system", id, { source: "device" })).accepted).toBe(true);
    expect(w.sourceOf(id)).toBe("device");
  });

  it("an unknown code is no source, even from the server", async () => {
    const w = await world(14703);
    const res = await w.create("system", w.stand.system.newId(), { source: "phone" });
    expect(res.accepted).toBe(false);
    expect(res.reason ?? "").toContain("source");
  });

  it("property: after any run of writes, a stop's source is what the server's ops left, and every client write that named it was refused", async () => {
    type Step =
      | { kind: "create"; who: Who; slot: number; named: "none" | "device" | "null" }
      | { kind: "update"; who: Who; slot: number; named: "none" | "device" | "null" };
    const arbStep: fc.Arbitrary<Step> = fc.record({
      kind: fc.constantFrom("create", "update"),
      who: fc.constantFrom(...WHO),
      slot: fc.integer({ min: 0, max: 2 }),
      named: fc.constantFrom("none", "device", "null"),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(arbStep, { minLength: 1, maxLength: 14 }),
        async (seed, steps) => {
          const w = await world(seed);
          const ids = [0, 1, 2].map(() => w.stand.system.newId());
          // slot → the source the server's ops left (null = none); absent = the stop does not exist
          const model = new Map<number, string | null>();
          const value = (named: Step["named"]) => (named === "device" ? "device" : null);
          for (const step of steps) {
            const id = ids[step.slot] as string;
            const extra = step.named === "none" ? {} : { source: value(step.named) };
            if (step.kind === "create") {
              if (model.has(step.slot)) continue;
              const res = await w.create(step.who, id, extra);
              if (step.who === "system") {
                expect(res.accepted, `system creates: ${res.reason}`).toBe(true);
                model.set(step.slot, step.named === "none" ? null : value(step.named));
              } else if (step.named !== "none") {
                expect(res).toEqual({ accepted: false, reason: DOWNTIME_SOURCE_REFUSED });
              } else if (res.accepted) {
                model.set(step.slot, null);
              }
            } else {
              if (!model.has(step.slot)) continue;
              const patch = step.named === "none" ? { note: `n${steps.indexOf(step)}` } : extra;
              const res = await w.update(step.who, id, patch);
              if (step.who === "system") {
                expect(res.accepted, `system updates: ${res.reason}`).toBe(true);
                if (step.named !== "none") model.set(step.slot, value(step.named));
              } else if (step.named !== "none") {
                expect(res).toEqual({ accepted: false, reason: DOWNTIME_SOURCE_REFUSED });
              }
            }
          }
          for (const [slot, expected] of model) {
            expect(w.sourceOf(ids[slot] as string), `slot ${slot}`).toBe(expected);
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);
});
