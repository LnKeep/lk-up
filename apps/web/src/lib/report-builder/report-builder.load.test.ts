// Contracts §91.1 with §75.2 (plan 5.9; parity C 19 "reports p95"): the report builder on the load
// plant of `reports.load.test.ts` — 10 000 work orders, 300 assets, 2 000 labour entries, 5 000
// movements (`lkup-load-plant`). Each report is what the builder's page computes on a change: the
// dataset's list rows and filter, the facts, the engine; over the whole year (every record in the
// period). p50 / p95 are printed (`[load §91]` lines); p95 must stay under the Reports blocks'
// budget (`BLOCK_BUDGET_MS` of §75.2).

import { normalizeReportSpec, runReport } from "@lkup/schema";
import { type EditableState, type EntityState, EntityStore, schemaRegistry } from "@lkup/sync";
import { LOAD_PLANT_SIZES, planLoadPlant } from "lkup-load-plant";
import { describe, expect, it } from "vitest";
import { liveEditable } from "../../sync/replica.ts";
import { type DowntimeEvent, downtimeFromFields } from "../downtime.ts";
import { parseListQuery } from "../list-query.ts";
import { placeIndex } from "../lists/places.ts";
import { filterWorkOrders, WO_LIST_SPEC, woListRow } from "../lists/work-orders.tsx";
import {
  type LaborRow,
  laborFromRow,
  type MovementInput,
  movementFromRow,
  reachedAt,
  transitionsByWo,
  transitionsOf,
  woFromState,
} from "../reports.ts";
import { downtimeFacts, labourFacts, woMoneyById, workOrderFacts } from "./facts.ts";

/** The Reports blocks' p95 budget (contracts §75.2), the builder's too. */
const BLOCK_BUDGET_MS = 500;
const RUNS = 20;
const ZONE = "America/Los_Angeles";
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);
const DAY = 86_400_000;
const YEAR = { from: NOW - 366 * DAY, to: NOW + DAY };
const SITE = "01K6PERFSITE00000000000000";

function percentile(sorted: readonly number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i] ?? 0;
}

function measure<T>(name: string, fn: () => T): { p95: number; name: string; result: T } {
  const times: number[] = [];
  let result: T | undefined;
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    result = fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const p50 = percentile(times, 0.5);
  const p95 = percentile(times, 0.95);
  console.log(
    `[load §91] web builder ${name}: p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms (n=${RUNS})`,
  );
  return { p95, name, result: result as T };
}

describe("the report builder on 10 000 work orders (contracts §91.1, §75.2)", {
  timeout: 300_000,
}, () => {
  it(`every report's p95 stays under ${BLOCK_BUDGET_MS} ms`, () => {
    const plant = planLoadPlant(
      {
        orgId: "01K6PERFORG000000000000000",
        siteId: SITE,
        storeroomId: "01K6PERFROOM0000000000000",
      },
      { now: NOW },
    );
    const store = new EntityStore(schemaRegistry());
    for (const s of plant.states as EntityState[]) store.put(s);
    const woStates = liveEditable(store.scan("work_order"));
    expect(woStates).toHaveLength(LOAD_PLANT_SIZES.work_orders);
    const assets = liveEditable(store.scan("asset")).map((a) => ({
      id: a.entity_id,
      site_id: SITE,
      location_id: null,
      parent_id: typeof a.fields.parent_id === "string" ? a.fields.parent_id : null,
      name: String(a.fields.name ?? ""),
      code: typeof a.fields.code === "string" ? a.fields.code : null,
      kind: "machine",
      status: "operational",
      criticality: null,
      manufacturer: null,
      model: null,
      serial: null,
      photo_blob_sha: null,
    }));
    const places = placeIndex(assets, []);
    const transitions = transitionsByWo(transitionsOf(store.scan("wo_status_transition")));
    const labor: LaborRow[] = [];
    const movements: MovementInput[] = [];
    for (const s of store.scan("labor_entry")) {
      const row = s.cls === "row" ? laborFromRow(s) : null;
      if (row) labor.push(row);
    }
    for (const s of store.scan("inventory_movement")) {
      const m = s.cls === "row" ? movementFromRow(s) : null;
      if (m) movements.push(m);
    }
    const events: DowntimeEvent[] = [];
    for (const s of store.scan("downtime_event"))
      if (s.cls === "editable") events.push(downtimeFromFields(s.entity_id, s.fields));
    const zoneOf = () => ZONE;
    const states = new Map(woStates.map((s) => [s.entity_id, s as EditableState]));

    const woReport = (query: string, group: string[], metric: unknown) => {
      const spec = normalizeReportSpec({
        dataset: "work_orders",
        query,
        group,
        metric,
        period: { kind: "all" },
      });
      const rows = woStates.map((s) =>
        woListRow(s, { assetLabel: places.assetLabel, personName: (id) => id }),
      );
      const shown = filterWorkOrders(rows, parseListQuery(spec.query, WO_LIST_SPEC), {
        personId: null,
        now: NOW,
        zoneOf,
        places,
      });
      const extra = (id: string) => {
        const state = states.get(id);
        const row = state ? woFromState(state) : null;
        return row
          ? {
              createdAt: row.created_at,
              doneAt: reachedAt(row, "done", transitions).at,
              closedAt: reachedAt(row, "closed", transitions).at,
            }
          : { createdAt: null, doneAt: null, closedAt: null };
      };
      const facts = workOrderFacts(
        shown,
        extra,
        woMoneyById(labor, movements, []),
        "created",
        YEAR,
      );
      return runReport(facts, spec.group, spec.metric, zoneOf);
    };

    const timings = [
      measure("work orders by asset × month, total cost", () =>
        woReport("", ["asset", "month"], { op: "sum", field: "cost" }),
      ),
      measure("open high work orders by type × week", () =>
        woReport("status=open,in_progress,on_hold&priority=high,critical", ["type", "week"], {
          op: "count",
        }),
      ),
      measure("downtime hours by asset × day", () =>
        runReport(
          downtimeFacts(
            events,
            new Set(events.map((e) => e.id)),
            (e) => e.reason,
            () => null,
            YEAR,
            NOW,
          ),
          ["asset", "day"],
          { op: "sum", field: "downtime_hours" },
          zoneOf,
        ),
      ),
      measure("labour minutes by person × month", () => {
        const rows = new Map(
          woStates.map((s) => [
            s.entity_id,
            woListRow(s, { assetLabel: places.assetLabel, personName: (id) => id }),
          ]),
        );
        return runReport(
          labourFacts(labor, new Set(labor.map((e) => e.id)), (id) => rows.get(id), YEAR),
          ["person", "month"],
          { op: "sum", field: "minutes" },
          zoneOf,
        );
      }),
    ];
    expect(timings[0]?.result.total.count).toBe(LOAD_PLANT_SIZES.work_orders);
    expect(timings[3]?.result.total.count).toBe(LOAD_PLANT_SIZES.labor_entries);
    expect(timings[2]?.result.rows.length).toBeGreaterThan(100);
    const over = timings.filter((t) => t.p95 >= BLOCK_BUDGET_MS);
    expect(
      over.map((t) => `${t.name}: p95 ${t.p95.toFixed(1)} ms`),
      `p95 over ${BLOCK_BUDGET_MS} ms`,
    ).toEqual([]);
  });
});
