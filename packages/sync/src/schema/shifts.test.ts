// Shifts and the roster through the authority (contracts §88.1): `shift_name_taken` — a name is
// unique among the live shifts of one site, in any case; `shift_assignment_out_of_scope` — a roster
// line names a shift of its own site; `shift_assignment_dates` — the merged line never ends before
// it starts; a create naming a deleted shift is `parent_deleted: shift`; the matrix through the
// authority (a technician writes neither; an operator reads only their own lines). Units and a
// model-based property (fast-check) over random shifts, renames, deletes and roster lines.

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
  type TestNode,
} from "../testkit.ts";

interface World {
  stand: Stand;
  manager: TestNode; // sites 1 and 2
  technician: TestNode; // site 1
  operator: TestNode; // site 1
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed });
  const mk = (
    name: string,
    role: "manager" | "technician" | "operator",
    sites: string[],
    n: number,
  ) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const manager = await mk("shiftmanager", "manager", [SITE_1, SITE_2], 10);
  const technician = await mk("shifttech", "technician", [SITE_1], 20);
  const operator = await mk("shiftop", "operator", [SITE_1], 30);
  for (const n of [manager, technician, operator]) await enrol(stand, n);
  return { stand, manager, technician, operator };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  stand.clock.advance(1000);
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

const DAY = { starts: "07:00", ends: "15:30", days: [1, 2, 3, 4, 5] };

describe("shift_name_taken (contracts §88.1)", () => {
  it("one live name per site in any case; another site, a rename to itself and a deleted name pass", async () => {
    const w = await world(8801);
    const create = async (name: string, site: string) => {
      const id = w.manager.newId();
      const r = await push(
        w.stand,
        w.manager,
        await w.manager.op("shift", id, "create", { ...DAY, name, site_id: site }),
      );
      return { id, ...r };
    };
    const day = await create("Day", SITE_1);
    expect(day.accepted).toBe(true);
    expect((await create(" day ", SITE_1)).reason).toBe("shift_name_taken");
    expect((await create("Day", SITE_2)).accepted).toBe(true);
    const night = await create("Night", SITE_1);
    const update = async (id: string, payload: Record<string, unknown>) =>
      push(w.stand, w.manager, await w.manager.op("shift", id, "update", payload));
    expect((await update(night.id, { name: "DAY" })).reason).toBe("shift_name_taken");
    expect((await update(day.id, { name: "Day" })).accepted).toBe(true);
    expect((await update(night.id, { ends: "06:30" })).accepted).toBe(true);
    // a shift never changes site
    expect((await update(night.id, { site_id: SITE_2 })).reason).toMatch(/invalid update payload/);
    const del = await push(
      w.stand,
      w.manager,
      await w.manager.op("shift", day.id, "delete", { deleted_at: 1 }),
    );
    expect(del.accepted).toBe(true);
    expect((await create("Day", SITE_1)).accepted).toBe(true);
    // the matrix: a technician writes no shift
    const byTech = await push(
      w.stand,
      w.technician,
      await w.technician.op("shift", w.technician.newId(), "create", {
        ...DAY,
        name: "Mine",
        site_id: SITE_1,
      }),
    );
    expect(byTech.reason).toBe("technician may not create shift");
  });
});

describe("roster lines (contracts §88.1)", () => {
  it("on the shift's site, never ending before the start; a deleted shift is not named anew", async () => {
    const w = await world(8802);
    const day = w.manager.newId();
    const far = w.manager.newId();
    await pushAccepted(w.stand.authority, w.manager, [
      await w.manager.op("shift", day, "create", { ...DAY, name: "Day", site_id: SITE_1 }),
      await w.manager.op("shift", far, "create", { ...DAY, name: "Day", site_id: SITE_2 }),
    ]);
    const tech = w.technician.actor.actor_id;
    const line = async (extra: Record<string, unknown>) => {
      const id = w.manager.newId();
      const r = await push(
        w.stand,
        w.manager,
        await w.manager.op("shift_assignment", id, "create", {
          site_id: SITE_1,
          person_id: tech,
          shift_id: day,
          from_date: "2026-10-05",
          ...extra,
        }),
      );
      return { id, ...r };
    };
    expect((await line({ shift_id: far })).reason).toBe("shift_assignment_out_of_scope");
    expect((await line({ site_id: SITE_2 })).reason).toBe("shift_assignment_out_of_scope");
    expect((await line({ shift_id: w.manager.newId() })).reason).toBe("fk_missing: shift_id");
    expect((await line({ person_id: w.manager.newId() })).reason).toBe("fk_missing: person_id");
    expect((await line({ to_date: "2026-10-04" })).reason).toMatch(/invalid create payload/);
    const ok = await line({ to_date: null });
    expect(ok.accepted).toBe(true);
    // a second line on the same days is never refused (two shifts add up)
    expect((await line({})).accepted).toBe(true);
    const update = async (payload: Record<string, unknown>) =>
      push(w.stand, w.manager, await w.manager.op("shift_assignment", ok.id, "update", payload));
    expect((await update({ to_date: "2026-10-04" })).reason).toBe("shift_assignment_dates");
    expect((await update({ to_date: "2026-10-05" })).accepted).toBe(true);
    expect((await update({ from_date: "2026-10-06" })).reason).toBe("shift_assignment_dates");
    expect((await update({ from_date: "2026-10-01" })).accepted).toBe(true);
    expect((await update({ to_date: null })).accepted).toBe(true);
    expect((await update({ from_date: "2027-01-01" })).accepted).toBe(true);
    // the person, the shift and the site stay
    expect((await update({ shift_id: far })).reason).toMatch(/invalid update payload/);
    // a deleted shift: named anew never, old lines stay
    await pushAccepted(w.stand.authority, w.manager, [
      await w.manager.op("shift", day, "delete", { deleted_at: 1 }),
    ]);
    expect((await line({})).reason).toBe("parent_deleted: shift");
    expect((await update({ to_date: "2027-02-01" })).accepted).toBe(true);
    // the matrix: an operator writes no roster
    const byOperator = await push(
      w.stand,
      w.operator,
      await w.operator.op("shift_assignment", ok.id, "update", { to_date: null }),
    );
    expect(byOperator.reason).toBe("operator may not update shift_assignment");
  });

  it("property: names stay unique per site and lines stay on their shift's site, accepted iff the model says so", async () => {
    const siteArb = fc.constantFrom(SITE_1, SITE_2);
    const nameArb = fc.constantFrom("Day", "day ", "Night");
    const dateArb = fc.constantFrom("2026-10-01", "2026-10-05", "2026-10-09");
    const step = fc.oneof(
      fc.record({ k: fc.constant("create" as const), name: nameArb, site: siteArb }),
      fc.record({ k: fc.constant("rename" as const), s: fc.nat({ max: 4 }), name: nameArb }),
      fc.record({ k: fc.constant("delete" as const), s: fc.nat({ max: 4 }) }),
      fc.record({
        k: fc.constant("line" as const),
        s: fc.nat({ max: 4 }),
        site: siteArb,
        from: dateArb,
        to: fc.option(dateArb, { nil: null }),
      }),
      fc.record({
        k: fc.constant("dates" as const),
        l: fc.nat({ max: 4 }),
        from: fc.option(dateArb, { nil: undefined }),
        to: fc.option(fc.option(dateArb, { nil: null }), { nil: undefined }),
      }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 20 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const w = await world(seed);
          const tech = w.technician.actor.actor_id;
          const shifts: Array<{ id: string; name: string; site: string; deleted: boolean }> = [];
          const lines: Array<{ id: string; from: string; to: string | null }> = [];
          const key = (n: string) => n.trim().toLowerCase();
          const taken = (name: string, site: string, except: number) =>
            shifts.some(
              (s, i) => i !== except && !s.deleted && s.site === site && key(s.name) === key(name),
            );
          for (const s of steps) {
            if (s.k === "create") {
              const id = w.manager.newId();
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("shift", id, "create", {
                  ...DAY,
                  name: s.name,
                  site_id: s.site,
                }),
              );
              const ok = !taken(s.name, s.site, -1);
              expect(r.accepted, JSON.stringify(s)).toBe(ok);
              if (r.accepted) shifts.push({ id, name: s.name, site: s.site, deleted: false });
              else expect(r.reason).toBe("shift_name_taken");
            } else if (s.k === "rename" || s.k === "delete") {
              const i = s.s % Math.max(1, shifts.length);
              const shift = shifts[i];
              if (!shift || shift.deleted) continue;
              if (s.k === "delete") {
                const r = await push(
                  w.stand,
                  w.manager,
                  await w.manager.op("shift", shift.id, "delete", { deleted_at: 1 }),
                );
                expect(r.accepted).toBe(true);
                shift.deleted = true;
                continue;
              }
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("shift", shift.id, "update", { name: s.name }),
              );
              const ok = !taken(s.name, shift.site, i);
              expect(r.accepted, JSON.stringify(s)).toBe(ok);
              if (r.accepted) shift.name = s.name;
              else expect(r.reason).toBe("shift_name_taken");
            } else if (s.k === "line") {
              const shift = shifts[s.s % Math.max(1, shifts.length)];
              if (!shift) continue;
              const id = w.manager.newId();
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("shift_assignment", id, "create", {
                  site_id: s.site,
                  person_id: tech,
                  shift_id: shift.id,
                  from_date: s.from,
                  to_date: s.to,
                }),
              );
              const expected =
                s.to !== null && s.to < s.from
                  ? "invalid"
                  : shift.deleted
                    ? "parent_deleted: shift"
                    : shift.site !== s.site
                      ? "shift_assignment_out_of_scope"
                      : null;
              expect(r.accepted, JSON.stringify(s)).toBe(expected === null);
              if (expected === null) lines.push({ id, from: s.from, to: s.to });
              else if (expected === "invalid") expect(r.reason).toMatch(/invalid create payload/);
              else expect(r.reason).toBe(expected);
            } else {
              const line = lines[s.l % Math.max(1, lines.length)];
              if (!line) continue;
              const payload: Record<string, unknown> = {};
              if (s.from !== undefined) payload.from_date = s.from;
              if (s.to !== undefined) payload.to_date = s.to;
              if (Object.keys(payload).length === 0) continue;
              const next = { from: s.from ?? line.from, to: s.to === undefined ? line.to : s.to };
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("shift_assignment", line.id, "update", payload),
              );
              const bothBad = s.from !== undefined && s.to != null && s.to < s.from;
              const ok = next.to === null || next.from <= next.to;
              expect(r.accepted, JSON.stringify({ s, line })).toBe(ok);
              if (r.accepted) Object.assign(line, next);
              else if (bothBad) expect(r.reason).toMatch(/invalid update payload/);
              else expect(r.reason).toBe("shift_assignment_dates");
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
