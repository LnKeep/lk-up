// Contracts §75.2 (plan 5.9; parity C 19 "reports p95"): the report blocks of `/reports` on a plant
// of 10 000 work orders, 300 assets, 2 000 labour entries and 5 000 movements (`lkup-load-plant`,
// the server's `demo/load-plant.ts`, its own RNG stream). The replica is read the way
// `ReportsPage` reads it, then every block runs `RUNS` times over the whole year (the worst case:
// every record in the period); p50 and p95 per block are printed (`[load §75.2]` lines) and p95
// must stay under `BLOCK_BUDGET_MS`. The budget is a parameter of this test: raise it only with a
// reason written in the As built of §75.

import { type EditableState, type EntityState, EntityStore, schemaRegistry } from "@lkup/sync";
import { LOAD_PLANT_SIZES, planLoadPlant } from "lkup-load-plant";
import { describe, expect, it } from "vitest";
import { fieldString, liveEditable } from "../sync/replica.ts";
import { type DowntimeEvent, downtimeFromFields } from "./downtime.ts";
import { addDays } from "./lists/dates.ts";
import { loadRows, plannedPeople, reportWeeks, technicianLoadBlock } from "./load.ts";
import { reliabilityAsset, reliabilityWorkOrder } from "./reliability.ts";
import {
  type CostRow,
  costBlock,
  costFromRow,
  downtimeBlock,
  type LaborRow,
  laborBlock,
  laborByPersonBlock,
  laborByPersonTable,
  laborFromRow,
  type MovementInput,
  movementFromRow,
  type Period,
  partsBlock,
  pmBlock,
  reliabilityBlock,
  requestBlock,
  requestFromState,
  transitionsOf,
  woFromState,
  workOrderBlock,
} from "./reports.ts";

/** p95 of every block (and of reading the replica) in jsdom on this Mac: contracts §75.2. */
const BLOCK_BUDGET_MS = 500;
/** Runs per block (contracts §75.2: 20). */
const RUNS = 20;

const ZONE = "America/Los_Angeles";
/** 10:00 in Los Angeles on 2026-09-27, the golden reports' `now`. */
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);
const DAY = 86_400_000;
/** The whole history and a day: every record of the plant is in the period. */
const YEAR: Period = { from: NOW - 366 * DAY, to: NOW + DAY };
const SITE = "01K6PERFSITE00000000000000";

function percentile(sorted: readonly number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i] ?? 0;
}

interface Timing {
  name: string;
  p50: number;
  p95: number;
  max: number;
}

/** Runs `fn` `RUNS` times; the result of the last run is handed back for the checks. */
function measure<T>(name: string, fn: () => T): { timing: Timing; result: T } {
  const times: number[] = [];
  let result: T | undefined;
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    result = fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const timing = {
    name,
    p50: percentile(times, 0.5),
    p95: percentile(times, 0.95),
    max: times[times.length - 1] ?? 0,
  };
  console.log(
    `[load §75.2] web ${name}: p50 ${timing.p50.toFixed(1)} ms, p95 ${timing.p95.toFixed(1)} ms, max ${timing.max.toFixed(1)} ms (n=${RUNS})`,
  );
  return { timing, result: result as T };
}

function rowsOf(store: EntityStore, entity: string) {
  const out = [];
  for (const s of store.scan(entity)) if (s.cls === "row") out.push(s);
  return out;
}

describe("report blocks on 10 000 work orders (contracts §75.2)", { timeout: 300_000 }, () => {
  it(`every block's p95 stays under ${BLOCK_BUDGET_MS} ms`, () => {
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
    expect(liveEditable(store.scan("work_order"))).toHaveLength(LOAD_PLANT_SIZES.work_orders);
    expect(liveEditable(store.scan("asset"))).toHaveLength(LOAD_PLANT_SIZES.assets);
    expect(rowsOf(store, "labor_entry")).toHaveLength(LOAD_PLANT_SIZES.labor_entries);
    expect(rowsOf(store, "inventory_movement")).toHaveLength(LOAD_PLANT_SIZES.movements);

    // ----- the replica read as ReportsPage reads it (its memos above the blocks) -----
    const read = () => {
      const woStates = liveEditable(store.scan("work_order"));
      const workOrders = woStates.map(woFromState);
      const woIds = new Set(workOrders.map((w) => w.id));
      const transitions = transitionsOf(store.scan("wo_status_transition"));
      const requests = liveEditable(store.scan("request")).map(requestFromState);
      const events: DowntimeEvent[] = [];
      for (const s of store.scan("downtime_event"))
        if (s.cls === "editable") events.push(downtimeFromFields(s.entity_id, s.fields));
      const movements: MovementInput[] = [];
      for (const r of rowsOf(store, "inventory_movement")) {
        const m = movementFromRow(r);
        if (m) movements.push(m);
      }
      const labor: LaborRow[] = [];
      for (const r of rowsOf(store, "labor_entry")) {
        const row = laborFromRow(r);
        if (row && woIds.has(row.work_order_id)) labor.push(row);
      }
      const costs: CostRow[] = [];
      for (const r of rowsOf(store, "additional_cost")) {
        const row = costFromRow(r);
        if (row && woIds.has(row.work_order_id)) costs.push(row);
      }
      const assetLabels = new Map<string, string>();
      for (const a of liveEditable(store.scan("asset"))) {
        const code = fieldString(a, "code");
        const name = fieldString(a, "name") ?? "";
        assetLabels.set(a.entity_id, code ? `${code} · ${name}` : name);
      }
      return { woStates, workOrders, transitions, requests, events, movements, labor, costs };
    };
    const timings: Timing[] = [];
    const rows = measure("reading the replica", read);
    timings.push(rows.timing);
    const { woStates, workOrders, transitions, requests, events, movements, labor, costs } =
      rows.result;

    // ----- the blocks, as the page's memos call them -----
    const wo = measure("work orders", () => workOrderBlock(workOrders, transitions, YEAR));
    timings.push(wo.timing);
    expect(wo.result.lines.find((l) => l.type === "total")?.created).toBe(
      LOAD_PLANT_SIZES.work_orders,
    );
    const req = measure("requests", () => requestBlock(requests, YEAR));
    timings.push(req.timing);
    expect(req.result.total).toBe(LOAD_PLANT_SIZES.requests);
    const pm = measure("PM on time", () => pmBlock(workOrders, transitions, YEAR, NOW));
    timings.push(pm.timing);
    expect(pm.result.on_time + pm.result.late).toBeGreaterThan(1_000);
    const down = measure("downtime", () => downtimeBlock(events, YEAR, NOW));
    timings.push(down.timing);
    expect(down.result.completeness.based_on).toBeGreaterThan(1_000);
    const reliability = measure("reliability", () => {
      const assets = [...store.scan("asset")]
        .filter((a): a is EditableState => a.cls === "editable")
        .map(reliabilityAsset);
      return reliabilityBlock(events, woStates.map(reliabilityWorkOrder), assets, YEAR, NOW);
    });
    timings.push(reliability.timing);
    expect(reliability.result.figures.failures).toBeGreaterThan(500);
    const parts = measure("parts used", () => partsBlock(movements, YEAR));
    timings.push(parts.timing);
    expect(parts.result.top.length).toBe(10);
    const labour = measure("labour", () => laborBlock(labor, workOrders, YEAR));
    timings.push(labour.timing);
    expect(labour.result.completeness.based_on).toBe(LOAD_PLANT_SIZES.labor_entries);
    // a timesheet: every person and day, the table too (it is every row, not a top ten)
    const byPerson = measure("labour by person and day", () =>
      laborByPersonTable(laborByPersonBlock(labor, YEAR, ZONE), (id) => id, ZONE, {
        person: "Person",
        day: "Day",
        hours: "Labour (h)",
        cost: "Labour cost",
        entries: "Entries",
      }),
    );
    timings.push(byPerson.timing);
    expect(byPerson.result.rows.length).toBeGreaterThan(1_000);
    const cost = measure("cost", () => costBlock(labor, movements, costs, workOrders, YEAR));
    timings.push(cost.timing);
    expect(cost.result.top.length).toBe(10);

    // Contracts §81.4: technician load, four weeks × the planned people, from the replica.
    const technicianLoad = measure("technician load", () => {
      const weeks = reportWeeks(NOW, ZONE);
      const input = loadRows({
        workOrders: woStates,
        laborRows: rowsOf(store, "labor_entry"),
        assets: liveEditable(store.scan("asset")),
        schedules: liveEditable(store.scan("pm_schedule")),
        readingsOf: () => [],
        zoneOf: () => ZONE,
        sites: [SITE],
        from: weeks[0] ?? "",
        to: addDays(weeks[3] ?? "", 6),
        now: NOW,
        settings: null,
      });
      const people = plannedPeople(
        liveEditable(store.scan("membership")),
        liveEditable(store.scan("person")),
        [SITE],
        input,
      );
      return technicianLoadBlock(people, weeks, ZONE, input);
    });
    timings.push(technicianLoad.timing);
    expect(technicianLoad.result.rows.length % 4).toBe(0);

    const over = timings.filter((t) => t.p95 >= BLOCK_BUDGET_MS);
    expect(
      over.map((t) => `${t.name}: p95 ${t.p95.toFixed(1)} ms`),
      `p95 over ${BLOCK_BUDGET_MS} ms`,
    ).toEqual([]);
  });
});
