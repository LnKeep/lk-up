// The demo plant's round (contracts §62): one inspection work order over three fillers of line 1
// with the round's procedure, Filler 1 answered, Filler 3's seal failed with its corrective for
// Filler 3 — appended after everything else, so the history before it keeps every op id; the plan
// stays a pure function of the plant, the time and the seed.

import { correctiveWorkOrderKey } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { derivedUlid } from "../sync/pm.ts";
import { type DemoBase, planDemoPlant } from "./plan.ts";
import { DEMO_ROUND_ASSETS } from "./rounds.ts";

const BASE: DemoBase = {
  orgId: "01K5Z3Q0000000000000000001",
  orgSettings: { anonymous_reports: true },
  siteId: "01K5Z3Q0000000000000000002",
  storeroomId: "01K5Z3Q0000000000000000004",
  admin: { id: "01K5Z3Q0000000000000000003", name: "Admin", rename: true },
};
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);

describe("the demo round (contracts §62)", () => {
  for (const now of [NOW, Date.UTC(2026, 8, 27, 8, 30, 0)]) {
    it(`is the tail of the plan, dated before the seeding time, numbered after every work order (${new Date(now).toISOString()})`, () => {
      const plan = planDemoPlant(BASE, { now, seed: 408 });
      const { round_work_order: wo, round_corrective: corrective } = plan.ids;
      const first = plan.ops.findIndex((o) => o.entity_id === plan.ids.round_procedure);
      const tail = plan.ops.slice(first);
      // nothing of the round before its procedure; everything after it is the round's
      expect(plan.ops.slice(0, first).some((o) => o.payload.work_order_id === wo)).toBe(false);
      expect(tail.map((o) => [o.entity, o.kind])).toEqual([
        ["procedure", "create"],
        ["work_order", "create"],
        ["work_order_asset", "create"],
        ["work_order_asset", "create"],
        ["work_order", "update"],
        ["wo_status_transition", "append"],
        ...Array.from({ length: 5 }, () => ["checklist_result", "append"]),
        ["work_order", "create"],
        ["comment", "append"],
      ]);
      for (const op of tail) {
        for (const f of ["created_at", "updated_at", "at"]) {
          const v = op.payload[f];
          if (typeof v === "number") expect(v, `${op.entity}.${f}`).toBeLessThanOrEqual(now);
        }
      }
      const created = plan.ops.filter((o) => o.entity === "work_order" && o.kind === "create");
      const latest = Math.max(
        ...created
          .filter((o) => o.entity_id !== wo && o.entity_id !== corrective)
          .map((o) => Number(o.payload.created_at)),
      );
      const at = (id: string) =>
        Number(created.find((o) => o.entity_id === id)?.payload.created_at);
      expect(at(wo)).toBeGreaterThan(latest);
      expect(at(corrective)).toBeGreaterThan(at(wo));
    });
  }

  it("lists Filler 2 and Filler 3 beside Filler 1; Filler 3's failed seal makes its corrective for Filler 3 with the id the web derives", () => {
    const plan = planDemoPlant(BASE, { now: NOW, seed: 408 });
    const { round_work_order: wo, round_corrective: corrective } = plan.ids;
    const create = plan.ops.find((o) => o.entity_id === wo && o.kind === "create");
    const main = create?.payload.asset_id;
    expect(create?.payload).toMatchObject({
      type: "inspection",
      procedure_id: plan.ids.round_procedure,
    });
    const listed = plan.ops
      .filter((o) => o.entity === "work_order_asset")
      .map((o) => [o.payload.asset_id, o.payload.position]);
    expect(listed).toHaveLength(DEMO_ROUND_ASSETS.length - 1);
    expect(listed.map(([a]) => a)).not.toContain(main);
    const third = listed[1]?.[0];
    const answers = plan.ops.filter(
      (o) => o.entity === "checklist_result" && o.payload.work_order_id === wo,
    );
    expect(answers.filter((o) => o.payload.asset_id == null).map((o) => o.payload.item_id)).toEqual(
      ["nozzle", "seal", "lift"],
    );
    const failed = answers.find((o) => o.payload.pass === false);
    expect(failed?.payload).toMatchObject({ item_id: "seal", asset_id: third });
    const key = correctiveWorkOrderKey(wo, "seal", failed?.op_id ?? "", String(third));
    expect(corrective).toBe(derivedUlid(Number(failed?.payload.at), key));
    const fix = plan.ops.find((o) => o.entity_id === corrective);
    expect(fix?.payload).toMatchObject({
      type: "corrective",
      asset_id: third,
      title: "Failed: Seal ring intact — Filler 3",
      source_work_order_id: wo,
    });
  });
});
