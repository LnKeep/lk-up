// Contracts §91.1: the report builder reads the replica the way the Reports blocks do. On the demo
// plant (contracts §33, the golden reports' plant and `now`), `useReportSource` — the lists' rows
// and filters, the facts, the engine — gives the same numbers as the fixed blocks over this
// quarter: stops and their hours, requests by status, work orders created by type, labour hours;
// a filter narrows to what the list's own filter lets through; grouped results add up to the total.

import { normalizeReportSpec, REQUEST_STATUSES, type ReportSpec, WO_TYPES } from "@lkup/schema";
import type { AppendRow } from "@lkup/sync";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { type DowntimeEvent, downtimeFromFields } from "../lib/downtime.ts";
import { type ReportSource, useReportSource } from "../lib/report-builder/source.tsx";
import {
  downtimeBlock,
  type LaborRow,
  laborBlock,
  laborFromRow,
  periodOf,
  requestBlock,
  requestFromState,
  transitionsOf,
  woFromState,
  workOrderBlock,
} from "../lib/reports.ts";
import { liveEditable } from "../sync/replica.ts";
import { seedDemoPlantInRig } from "./demo-plant.ts";
import { createRig, SITE_1 } from "./sync-rig.tsx";

const ZONE = "America/Los_Angeles";
/** 10:00 in Los Angeles on 2026-09-27, the golden reports' `now`. */
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);
const PERIOD = periodOf("quarter", NOW, ZONE);

beforeEach(async () => {
  await activateLocale("en");
});

function spec(raw: Partial<ReportSpec>): ReportSpec {
  return normalizeReportSpec({ period: { kind: "quarter" }, ...raw });
}

/** Renders `useReportSource` for each spec and hands back what it returned. */
function Probe({ specs, out }: { specs: readonly ReportSpec[]; out: Map<number, ReportSource> }) {
  return (
    <>
      {specs.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of specs
        <One key={i} spec={s} index={i} out={out} />
      ))}
    </>
  );
}

function One({
  spec,
  index,
  out,
}: {
  spec: ReportSpec;
  index: number;
  out: Map<number, ReportSource>;
}) {
  out.set(index, useReportSource(spec, SITE_1, NOW));
  return null;
}

describe("the builder agrees with the Reports blocks on the demo plant (contracts §91.1)", {
  timeout: 120_000,
}, () => {
  it("stops and hours, requests by status, work orders by type, labour hours, a filter, the groups' sums", async () => {
    const rig = await createRig(9100, { role: "manager", systemWrites: true });
    await seedDemoPlantInRig(rig, { now: NOW });
    const store = rig.node.view();
    const workOrders = liveEditable(store.scan("work_order")).map(woFromState);
    const transitions = transitionsOf(store.scan("wo_status_transition"));
    const events: DowntimeEvent[] = [];
    for (const s of store.scan("downtime_event")) {
      if (s.cls === "editable") events.push(downtimeFromFields(s.entity_id, s.fields));
    }
    const labor: LaborRow[] = [];
    for (const s of store.scan("labor_entry")) {
      const row = s.cls === "row" ? laborFromRow(s as AppendRow) : null;
      if (row) labor.push(row);
    }
    const down = downtimeBlock(events, PERIOD, NOW);
    const req = requestBlock(liveEditable(store.scan("request")).map(requestFromState), PERIOD);
    const wo = workOrderBlock(workOrders, transitions, PERIOD);
    const labour = laborBlock(labor, workOrders, PERIOD);

    const specs = [
      spec({
        dataset: "downtime",
        group: ["asset"],
        metric: { op: "sum", field: "downtime_hours" },
      }),
      spec({ dataset: "requests", group: ["status"] }),
      spec({ dataset: "work_orders", group: ["type"] }),
      spec({
        dataset: "labour",
        group: ["person", "month"],
        metric: { op: "sum", field: "minutes" },
      }),
      spec({ dataset: "work_orders", query: "priority=high,critical", group: ["priority"] }),
      spec({
        dataset: "work_orders",
        group: ["asset", "week"],
        metric: { op: "sum", field: "cost" },
      }),
    ];
    const out = new Map<number, ReportSource>();
    render(
      <rig.App>
        <Probe specs={specs} out={out} />
      </rig.App>,
    );
    await waitFor(() => expect(out.get(0)?.facts.length ?? 0).toBeGreaterThan(0));
    const at = (i: number) => out.get(i) as ReportSource;
    expect(at(0).zone).toBe(ZONE);
    expect(at(0).range).toEqual(PERIOD);

    // downtime: the same stops and hours; by asset, the block's top ten are the first ten rows
    const stops = at(0).result;
    expect(stops.total.count).toBe(down.completeness.based_on);
    expect(stops.total.sum).toBeCloseTo(down.total_hours, 9);
    expect(stops.rows.slice(0, down.top.length).map((r) => [r.keys[0], r.value])).toEqual(
      down.top.map((r) => [r.asset_id, expect.closeTo(r.hours, 9)]),
    );

    // requests: by status as the block counts them
    const requests = at(1).result;
    expect(requests.total.count).toBe(req.total);
    for (const status of REQUEST_STATUSES) {
      const row = requests.rows.find((r) => r.keys[0] === status);
      expect(row?.count ?? 0).toBe(req.by_status[status]);
    }

    // work orders created in the quarter, by type
    const byType = at(2).result;
    for (const type of WO_TYPES) {
      const line = wo.lines.find((l) => l.type === type);
      expect(byType.rows.find((r) => r.keys[0] === type)?.count ?? 0).toBe(line?.created ?? 0);
    }
    expect(byType.total.count).toBe(wo.lines.find((l) => l.type === "total")?.created);

    // labour hours: the same entries; grouped by person and month they add up to the total
    const hours = at(3).result;
    expect(hours.total.count).toBe(labour.completeness.based_on);
    expect(hours.total.sum / 60).toBeCloseTo(labour.total_hours, 9);
    expect(hours.rows.reduce((s, r) => s + r.sum, 0)).toBe(hours.total.sum);
    expect(hours.firsts.reduce((s, r) => s + r.sum, 0)).toBe(hours.total.sum);

    // a filter: only high and critical, as the work-order list's own filter lets through
    const urgent = at(4).result;
    expect(urgent.rows.map((r) => r.keys[0]).sort()).toEqual(
      [...new Set(urgent.rows.map((r) => r.keys[0]))]
        .filter((k) => k === "high" || k === "critical")
        .sort(),
    );
    expect(urgent.total.count).toBeLessThan(byType.total.count);
    expect(urgent.total.count).toBe(
      workOrders.filter(
        (w) =>
          (w.priority === "high" || w.priority === "critical") &&
          w.created_at !== null &&
          w.created_at >= PERIOD.from &&
          w.created_at < PERIOD.to,
      ).length,
    );

    // cost by asset and week: the groups add up to the total
    const cost = at(5).result;
    expect(cost.rows.reduce((s, r) => s + r.sum, 0)).toBeCloseTo(cost.total.sum, 6);
    expect(cost.total.sum).toBeGreaterThan(0);
    // and the words of a key: an asset by its label, a week by its Monday
    const week = cost.rows.find((r) => r.keys[1] !== null)?.keys[1] ?? null;
    expect(at(5).keyText("week", week)).toMatch(/^Week of /);
    expect(at(5).keyCell("week", week)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
