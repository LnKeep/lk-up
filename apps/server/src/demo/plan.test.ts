import { describe, expect, it } from "vitest";
import { DEMO_COMPONENTS, DEMO_POSITIONS } from "./components.ts";
import { DEMO_ASSETS } from "./content.ts";
import { type DemoBase, planDemoPlant } from "./plan.ts";

const BASE: DemoBase = {
  orgId: "01K5Z3Q0000000000000000001",
  orgSettings: { anonymous_reports: true },
  siteId: "01K5Z3Q0000000000000000002",
  storeroomId: "01K5Z3Q0000000000000000004",
  admin: { id: "01K5Z3Q0000000000000000003", name: "Admin", rename: true },
};
// 10:00 in Los Angeles.
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);

/** Payload fields that tell when something happened (due dates may lie ahead). */
const PAST = [
  "created_at",
  "updated_at",
  "at",
  "started_at",
  "ended_at",
  "closed_at",
  "triaged_at",
  "read_at",
];

describe("planDemoPlant (contracts §33)", () => {
  it("is a pure function of the plant, the time and the seed", () => {
    const a = planDemoPlant(BASE, { now: NOW, seed: 408 });
    const b = planDemoPlant(BASE, { now: NOW, seed: 408 });
    expect(b).toEqual(a);
    const other = planDemoPlant(BASE, { now: NOW, seed: 409 });
    expect(other.ops.map((o) => o.op_id)).not.toEqual(a.ops.map((o) => o.op_id));
    // Another seed is another history on the same plant.
    const assets = (plan: typeof a) => plan.ops.filter((o) => o.entity === "asset").length;
    expect(assets(other)).toBe(assets(a));
    expect(assets(a)).toBe(DEMO_ASSETS.length + DEMO_POSITIONS.length);
    // Contracts §37: every component is created once; the replacement adds two records to the
    // installations of the plant's set-up.
    const created = (plan: typeof a, entity: string) =>
      plan.ops.filter((o) => o.entity === entity && o.kind === "create").length;
    expect(created(a, "component_instance")).toBe(DEMO_COMPONENTS.length);
    expect(a.ops.filter((o) => o.entity === "installation_record").length).toBe(
      DEMO_COMPONENTS.filter((c) => c.position !== null).length + 2,
    );
  });

  it("uses every op id and entity id once", () => {
    const plan = planDemoPlant(BASE, { now: NOW, seed: 408 });
    const opIds = [...plan.ops, plan.marker].map((o) => o.op_id);
    expect(new Set(opIds).size).toBe(opIds.length);
    const created = plan.ops.filter((o) => o.kind === "create" || o.kind === "append");
    const ids = created.map((o) => `${o.entity}/${o.entity_id}`);
    expect(new Set(ids).size).toBe(ids.length);
  });

  for (const [label, now] of [
    ["10:00", NOW],
    ["01:30", Date.UTC(2026, 8, 27, 8, 30, 0)],
    ["23:50", Date.UTC(2026, 8, 28, 6, 50, 0)],
    ["after the spring DST change", Date.UTC(2027, 2, 15, 19, 0, 0)],
  ] as const) {
    it(`dates nothing after the seeding time (${label}) and keeps the marker last`, () => {
      for (const seed of [1, 408]) {
        const plan = planDemoPlant(BASE, { now, seed });
        for (const op of [...plan.ops, plan.marker]) {
          for (const field of PAST) {
            const value = op.payload[field];
            if (typeof value === "number") {
              expect(value, `${op.entity}.${field} (seed ${seed})`).toBeLessThanOrEqual(now);
            }
          }
        }
        expect(plan.marker.payload.settings).toEqual({
          anonymous_reports: true,
          demo: true,
          required_close_fields: [`cf:${plan.ids.safety_permit}`],
        });
      }
    });
  }

  it("renames only the first-run administrator, and creates one when the plant has none", () => {
    const renamed = planDemoPlant(BASE, { now: NOW, seed: 408 });
    expect(renamed.people[0]).toMatchObject({ person_id: BASE.admin?.id, name: "Alex Admin" });
    expect(renamed.ops.some((o) => o.entity === "person" && o.entity_id === BASE.admin?.id)).toBe(
      true,
    );
    const kept = planDemoPlant(
      { ...BASE, admin: { id: BASE.admin?.id as string, name: "Pat", rename: false } },
      { now: NOW, seed: 408 },
    );
    expect(kept.people[0]).toMatchObject({ name: "Pat", email: null });
    expect(kept.ops.some((o) => o.entity === "person" && o.entity_id === BASE.admin?.id)).toBe(
      false,
    );
    const none = planDemoPlant({ ...BASE, admin: null }, { now: NOW, seed: 408 });
    const people = none.ops.filter((o) => o.entity === "person" && o.kind === "create");
    expect(people).toHaveLength(9);
  });
});

describe("the demo's estimates (contracts §64)", () => {
  it("two schedules carry an estimate and every work order they made the same one; nothing else has one", () => {
    const plan = planDemoPlant(BASE, { now: NOW, seed: 408 });
    const schedules = plan.ops.filter((o) => o.entity === "pm_schedule" && o.kind === "create");
    const estimated = schedules.filter((o) => o.payload.estimate_min !== undefined);
    expect(estimated.map((o) => o.payload.estimate_min)).toEqual([45, 90]);
    for (const s of schedules) {
      const made = plan.ops.filter(
        (o) =>
          o.entity === "work_order" &&
          o.kind === "create" &&
          o.payload.source_pm_id === s.entity_id,
      );
      for (const o of made) expect(o.payload.estimate_min).toBe(s.payload.estimate_min);
      if (s.payload.estimate_min !== undefined) expect(made.length).toBeGreaterThan(0);
    }
    const others = plan.ops.filter(
      (o) =>
        o.payload.estimate_min !== undefined &&
        !(o.entity === "pm_schedule" || o.payload.source_pm_id !== undefined),
    );
    expect(others).toEqual([]);
  });
});
