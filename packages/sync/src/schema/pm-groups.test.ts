// Nested PM on the authority (contracts §98): what a schedule may absorb (`pm_absorb_invalid`), no
// cycle (`pm_absorb_cycle`), who may write it, and the properties — under random absorb edits,
// interval edits and deletes by random people the live `absorbs_ids` graph never has a cycle, and
// an absorb write is accepted exactly when the oracle (the role at the schedule's site through
// `roleAt`, the rule of §98.1 on the state before it) says so.

import {
  type Actor,
  absorbsIdsOf,
  type PmIntervalUnit,
  pmAbsorbProblem,
  type Role,
  roleAt,
  roleAtLeast,
} from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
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
import { absorbsReach, PM_ABSORB_CYCLE, PM_ABSORB_INVALID } from "./pm-groups.ts";

interface Plant {
  stand: Stand;
  assets: { a1: string; a2: string; b1: string };
  people: TestNode[];
}

async function plant(seed: number): Promise<Plant> {
  const stand = await createStand({ seed });
  const sys = stand.system;
  const a1 = sys.newId();
  const a2 = sys.newId();
  const b1 = sys.newId();
  await pushAccepted(stand.authority, sys, [
    await sys.op("asset", a1, "create", { site_id: SITE_1, name: "Filler" }),
    await sys.op("asset", a2, "create", { site_id: SITE_1, name: "Capper" }),
    await sys.op("asset", b1, "create", { site_id: SITE_2, name: "Labeller" }),
  ]);
  const people: TestNode[] = [];
  const roles: Array<[string, Actor["role"], string[], Record<string, Role>?]> = [
    ["mgr", "manager", [SITE_1, SITE_2]],
    ["tech", "technician", [SITE_1]],
    // a manager on site 2, a technician on site 1 (contracts §68)
    ["split", "manager", [SITE_1, SITE_2], { [SITE_1]: "technician", [SITE_2]: "manager" }],
  ];
  for (const [id, role, sites, siteRoles] of roles) {
    const a = actor(`${id}${seed}`, role, sites);
    const node = await createTestNode({
      seed: seed + people.length + 30,
      actor: siteRoles ? { ...a, site_roles: siteRoles } : a,
      clock: stand.clock,
    });
    await enrol(stand, node);
    people.push(node);
  }
  return { stand, assets: { a1, a2, b1 }, people };
}

interface Spec {
  site?: string;
  asset?: string | null;
  count?: number;
  unit?: PmIntervalUnit;
  mode?: "fixed" | "floating";
}

async function schedule(p: Plant, spec: Spec = {}): Promise<string> {
  const sys = p.stand.system;
  const id = sys.newId();
  const asset = spec.asset === undefined ? p.assets.a1 : spec.asset;
  await pushAccepted(p.stand.authority, sys, [
    await sys.op("pm_schedule", id, "create", {
      site_id: spec.site ?? SITE_1,
      ...(asset ? { asset_id: asset } : {}),
      title: `PM ${spec.count ?? 1} ${spec.unit ?? "week"}`,
      interval_count: spec.count ?? 1,
      interval_unit: spec.unit ?? "week",
      mode: spec.mode ?? "fixed",
      start_at: T0 + 86_400_000,
      lead_days: 3,
    }),
  ]);
  return id;
}

async function absorb(p: Plant, by: TestNode, id: string, ids: string[] | null) {
  const res = await p.stand.authority.push(
    [await by.op("pm_schedule", id, "update", { absorbs_ids: ids })],
    { node_id: by.node_id },
  );
  return res.rejected[0]?.reason ?? null;
}

function fieldsOf(p: Plant, id: string): Record<string, unknown> {
  const s = p.stand.authority.store.get("pm_schedule", id);
  return s?.cls === "editable" ? { ...s.fields } : {};
}

describe("absorbs_ids on the authority (contracts §98.1)", () => {
  it("a monthly schedule absorbs the weekly one of its asset; the rest is refused", async () => {
    const p = await plant(1);
    const sys = p.stand.system;
    const monthly = await schedule(p, { unit: "month" });
    const weekly = await schedule(p);
    const otherAsset = await schedule(p, { asset: p.assets.a2 });
    const noAsset = await schedule(p, { asset: null });
    const otherSite = await schedule(p, { site: SITE_2, asset: p.assets.b1 });
    const sameLength = await schedule(p, { count: 4 });
    const yearly = await schedule(p, { unit: "year" });
    expect(await absorb(p, sys, monthly, [weekly])).toBeNull();
    expect(fieldsOf(p, monthly).absorbs_ids).toEqual([weekly]);
    expect(await absorb(p, sys, monthly, [weekly, otherAsset])).toBe(PM_ABSORB_INVALID);
    expect(await absorb(p, sys, monthly, [noAsset])).toBe(PM_ABSORB_INVALID);
    expect(await absorb(p, sys, monthly, [otherSite])).toBe(PM_ABSORB_INVALID);
    expect(await absorb(p, sys, monthly, [yearly])).toBe(PM_ABSORB_INVALID);
    // four weeks (28 days) is shorter than a month (30.4 days); five weeks is not
    expect(await absorb(p, sys, monthly, [weekly, sameLength])).toBeNull();
    expect(await absorb(p, sys, monthly, [monthly])).toBe(PM_ABSORB_CYCLE);
    expect(await absorb(p, sys, weekly, [monthly])).toBe(PM_ABSORB_INVALID);
    // a deleted one, and the absorber without an asset
    await pushAccepted(p.stand.authority, sys, [
      await sys.op("pm_schedule", sameLength, "delete", { deleted_at: T0 }),
    ]);
    expect(await absorb(p, sys, monthly, [weekly, sameLength])).toBe(PM_ABSORB_INVALID);
    expect(await absorb(p, sys, noAsset, [weekly])).toBe(PM_ABSORB_INVALID);
    // clearing is always fine
    expect(await absorb(p, sys, monthly, null)).toBeNull();
    expect(await absorb(p, sys, monthly, [])).toBeNull();
    // the Zod shape: distinct ids, at most 20
    expect(await absorb(p, sys, monthly, [weekly, weekly])).toMatch(/distinct/);
  });

  it("an edge that stopped fitting makes no cycle: the reverse absorb is refused", async () => {
    const p = await plant(2);
    const sys = p.stand.system;
    const a = await schedule(p, { unit: "month" });
    const b = await schedule(p);
    expect(await absorb(p, sys, a, [b])).toBeNull();
    // b becomes yearly: the edge a → b no longer counts, but b may not absorb a (a cycle)
    await pushAccepted(p.stand.authority, sys, [
      await sys.op("pm_schedule", b, "update", { interval_unit: "year" }),
    ]);
    expect(await absorb(p, sys, b, [a])).toBe(PM_ABSORB_CYCLE);
    // through a third one as well: a → b → c, then c (made longer) may not absorb a
    const c = await schedule(p);
    expect(await absorb(p, sys, b, [c])).toBeNull();
    await pushAccepted(p.stand.authority, sys, [
      await sys.op("pm_schedule", c, "update", { interval_unit: "year", interval_count: 3 }),
    ]);
    expect(await absorb(p, sys, c, [a])).toBe(PM_ABSORB_CYCLE);
  });

  it("managers write it, at their sites only (the role at the schedule's site)", async () => {
    const p = await plant(3);
    const [mgr, tech, split] = p.people as [TestNode, TestNode, TestNode];
    const monthly = await schedule(p, { unit: "month" });
    const weekly = await schedule(p);
    expect(await absorb(p, tech, monthly, [weekly])).toMatch(/may not|technician/);
    expect(await absorb(p, split, monthly, [weekly])).toMatch(/may not|technician/);
    expect(await absorb(p, mgr, monthly, [weekly])).toBeNull();
    const m2 = await schedule(p, { site: SITE_2, asset: p.assets.b1, unit: "month" });
    const w2 = await schedule(p, { site: SITE_2, asset: p.assets.b1 });
    expect(await absorb(p, split, m2, [w2])).toBeNull();
  });
});

type Move =
  | { kind: "absorb"; who: number; from: number; to: number[] }
  | { kind: "interval"; target: number; unit: PmIntervalUnit; count: number }
  | { kind: "delete"; target: number };

const N = 5;
const arbMove: fc.Arbitrary<Move> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("absorb" as const),
      who: fc.integer({ min: 0, max: 3 }),
      from: fc.integer({ min: 0, max: N - 1 }),
      to: fc.uniqueArray(fc.integer({ min: 0, max: N - 1 }), { maxLength: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("interval" as const),
      target: fc.integer({ min: 0, max: N - 1 }),
      unit: fc.constantFrom<PmIntervalUnit>("day", "week", "month", "year"),
      count: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("delete" as const),
      target: fc.integer({ min: 0, max: N - 1 }),
    }),
  },
);

describe("absorbs_ids properties (contracts §98.1)", () => {
  it("no cycle ever, and an absorb is accepted exactly when the role at the site and the rule allow it", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(arbMove, { minLength: 5, maxLength: 25 }),
        fc.array(fc.constantFrom<PmIntervalUnit>("day", "week", "month", "year"), {
          minLength: N,
          maxLength: N,
        }),
        fc.integer({ min: 1, max: 100_000 }),
        async (moves, units, seed) => {
          const p = await plant(seed);
          const sys = p.stand.system;
          const lookup = (entity: string, id: string) => p.stand.authority.store.get(entity, id);
          const ids: string[] = [];
          for (const unit of units) ids.push(await schedule(p, { unit }));
          const live = (id: string) => {
            const f = fieldsOf(p, id);
            return f.deleted_at == null ? f : undefined;
          };
          for (const move of moves) {
            if (move.kind === "interval") {
              const id = ids[move.target] as string;
              if (!live(id)) continue;
              await pushAccepted(p.stand.authority, sys, [
                await sys.op("pm_schedule", id, "update", {
                  interval_unit: move.unit,
                  interval_count: move.count,
                }),
              ]);
            } else if (move.kind === "delete") {
              const id = ids[move.target] as string;
              if (!live(id)) continue;
              await p.stand.authority.push(
                [await sys.op("pm_schedule", id, "delete", { deleted_at: T0 })],
                { node_id: sys.node_id },
              );
            } else {
              const by = move.who === 3 ? sys : (p.people[move.who] as TestNode);
              const id = ids[move.from] as string;
              const to = move.to.map((i) => ids[i] as string);
              const before = live(id);
              if (!before) continue;
              // the oracle, on the state before the write
              const a: Actor = {
                person_id: by.actor.actor_id,
                role: by.actor.role,
                site_ids: by.actor.site_ids,
                ...(by.actor.site_roles ? { site_roles: by.actor.site_roles } : {}),
              };
              const role = roleAt(a, before.site_id);
              const mayWrite = roleAtLeast(role, "manager");
              const fits =
                to.length === 0 ||
                (!to.includes(id) &&
                  to.every((t) => pmAbsorbProblem(before, live(t)) === null) &&
                  to.every((t) => !absorbsReach(lookup, t, id)));
              const reason = await absorb(p, by, id, to);
              expect(reason === null, `${by.actor.role} ${JSON.stringify(move)}: ${reason}`).toBe(
                mayWrite && fits,
              );
            }
            // the live graph has no cycle
            for (const id of ids) {
              if (!live(id)) continue;
              for (const t of absorbsIdsOf(live(id))) {
                expect(absorbsReach(lookup, t, id)).toBe(false);
              }
            }
          }
        },
      ),
      { numRuns: 30 },
    );
  }, 120_000);
});
