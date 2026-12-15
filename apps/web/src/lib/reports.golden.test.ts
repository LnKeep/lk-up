// Golden reports (contracts §49; plan 5.9): the demo plant of contracts §33 — deterministic from
// its seed and a fixed `now` — is fed through the web tests' rig (the same authority, the same
// pull, the same replica the page reads), every block of `reports.ts` runs at one fixed period
// and `reportCsv` writes each block's table exactly as `/reports` exports it; the results are
// compared byte for byte with the files under `__golden__/reports/`. A change in the demo plan,
// in the report arithmetic or in the CSV writer shows up here as a diff: `UPDATE_GOLDEN=1
// bunx vitest run apps/web/src/lib/reports.golden.test.ts` rewrites the files, and the diff of
// the rewrite is the review. Nothing here reads the wall clock or the machine: `now` is the
// plan's, the ids derive from the content, the stand's ids from its seed. Contracts §55: the
// Reliability block (`reliability.csv` and `blocks.reliability`) over the demo's codes, which come
// from FC's own stream so every other golden stays as it was. Contracts §64: Labour by person and
// day in a golden of its own (`labour-by-person.csv`), never a key of `blocks.json` — the files
// that were there stay as they were. Contracts §67.2: every money cell to the cent — the Labour,
// Cost and Parts tables and the Labour by person table through the page's own builders.
// Contracts §72.2: Stale stock in a golden of its own (`stale-stock.csv`), evaluated 100 days after
// the plan's now with the default 180 days (the demo's history is 88 days: at its own now nothing
// has stood still that long) — no demo data added, so every other file stays as it was.
// Contracts §81.4: Technician load in a golden of its own (`technician-load.csv`) — the four weeks
// from the plan's now, the demo's people and open work as they are; no demo data added.
// Contracts §157: PM that caught nothing in a golden of its own (`pm-caught-nothing.csv`) over the
// quarter, the demo's schedules, answers, parts, links and stops as they are; no demo data added.
// Contracts §122.11: Budget by GL code and by month (`budget-by-gl.csv`, `budget-by-month.csv`) —
// after everything above is written, the test adds two GL codes, maps the demo's categories and sets
// a budget; the plan itself is unchanged, so every file that was there stays as it was.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  budgetStatus,
  committedInputFrom,
  committedLines,
  moneyText,
  STALE_DAYS_DEFAULT,
  spendInputFrom,
  spendLines,
  staleCutoff,
} from "@lkup/schema";
import {
  type AppendRow,
  type EditableState,
  liveLinks,
  type ReadableStore,
  testkit,
} from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { seedDemoPlantInRig } from "../__tests__/demo-plant.ts";
import { createRig } from "../__tests__/sync-rig.tsx";
import { fieldString, liveEditable } from "../sync/replica.ts";
import { budgetByGlTable, budgetByMonthTable, liveBudgetRows, storeSource } from "./budgets.ts";
import { type DowntimeEvent, downtimeFromFields } from "./downtime.ts";
import { addDays } from "./lists/dates.ts";
import {
  loadRows,
  plannedPeople,
  reportWeeks,
  technicianLoadBlock,
  technicianLoadTable,
} from "./load.ts";
import { readingsOf } from "./meters.ts";
import {
  pmCaughtNothingBlock,
  pmCaughtNothingTable,
  pmScheduleTitles,
} from "./pm-caught-nothing.ts";
import { reliabilityAsset, reliabilityWorkOrder } from "./reliability.ts";
import {
  type CostRow,
  costBlock,
  costFromRow,
  costTable,
  downtimeBlock,
  hasLaborTables,
  type LaborRow,
  laborBlock,
  laborByPersonBlock,
  laborByPersonTable,
  laborFromRow,
  labourTable,
  type MovementInput,
  movementFromRow,
  partsBlock,
  partsTable,
  periodOf,
  pmBlock,
  REQUEST_STATUS_ORDER,
  type ReportTable,
  reliabilityBlock,
  reliabilityRows,
  reportCsv,
  reportFileName,
  requestBlock,
  requestFromState,
  staleBlock,
  staleTable,
  transitionsOf,
  woFromState,
  workOrderBlock,
} from "./reports.ts";
import { dateInZone } from "./wo-form.ts";

const { pushAccepted } = testkit;

/** The demo plant's site clock (contracts §33). */
const ZONE = "America/Los_Angeles";
/** 10:00 in Los Angeles on 2026-09-27, as `demo/plan.test.ts` seeds it. */
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);
/** This quarter on the site's calendar: 2026-07-01 – 2026-09-30, the whole 88-day history. */
const PERIOD = periodOf("quarter", NOW, ZONE);
const GOLDEN_DIR = `${resolve(import.meta.dirname, "__golden__", "reports")}/`;
const UPDATE = process.env.UPDATE_GOLDEN === "1";

/** `2.5`, `41`: the page's number formatting for the CSV cells (`ReportsPage.plain`). */
function plain(n: number, digits = 1): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(digits);
}

/** The CSV as the browser would save it, the BOM kept (`readFileSync` keeps it too). */
async function csvText(table: ReportTable): Promise<string> {
  const bytes = new Uint8Array(await reportCsv(table).arrayBuffer());
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** Compares with the committed file, or rewrites it under `UPDATE_GOLDEN=1`. */
function golden(name: string, actual: string): void {
  const file = `${GOLDEN_DIR}${name}`;
  if (UPDATE) {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(file, actual);
    return;
  }
  expect(existsSync(file), `${name}: no golden file yet — run with UPDATE_GOLDEN=1`).toBe(true);
  expect(actual, `${name} differs from the golden file (UPDATE_GOLDEN=1 rewrites it)`).toBe(
    readFileSync(file, "utf8"),
  );
}

function rows(store: ReadableStore, entity: string): AppendRow[] {
  const out: AppendRow[] = [];
  for (const s of store.scan(entity)) if (s.cls === "row") out.push(s);
  return out;
}

function live(store: ReadableStore, entity: string): EditableState[] {
  return liveEditable(store.scan(entity));
}

describe("golden reports over the demo plant (contracts §49)", { timeout: 120_000 }, () => {
  it("every block and its CSV match the committed golden files for this quarter", async () => {
    const rig = await createRig(4900, { role: "manager", systemWrites: true });
    const seeded = await seedDemoPlantInRig(rig, { now: NOW });

    // The replica holds what the authority holds: the pull brought the whole plant.
    const store = rig.node.view();
    const onServer = live(rig.authority.store, "work_order").length;
    expect(onServer).toBeGreaterThan(100);
    expect(live(store, "work_order")).toHaveLength(onServer);
    expect(live(store, "asset")).toHaveLength(live(rig.authority.store, "asset").length);
    expect(hasLaborTables()).toBe(true);

    // ----- the rows, read as ReportsPage reads them (every site: the demo has one) -----
    const workOrders = live(store, "work_order").map(woFromState);
    const woIds = new Set(workOrders.map((w) => w.id));
    const transitions = transitionsOf(store.scan("wo_status_transition"));
    const requests = live(store, "request").map(requestFromState);
    const events: DowntimeEvent[] = [];
    for (const s of store.scan("downtime_event")) {
      if (s.cls === "editable") events.push(downtimeFromFields(s.entity_id, s.fields));
    }
    const movements: MovementInput[] = [];
    for (const r of rows(store, "inventory_movement")) {
      const m = movementFromRow(r);
      if (m) movements.push(m);
    }
    const labor: LaborRow[] = [];
    for (const r of rows(store, "labor_entry")) {
      const row = laborFromRow(r);
      if (row && woIds.has(row.work_order_id)) labor.push(row);
    }
    const costs: CostRow[] = [];
    for (const r of rows(store, "additional_cost")) {
      const row = costFromRow(r);
      if (row && woIds.has(row.work_order_id)) costs.push(row);
    }
    const assetLabels = new Map<string, string>();
    for (const a of live(store, "asset")) {
      const code = fieldString(a, "code");
      const name = fieldString(a, "name") ?? "";
      assetLabels.set(a.entity_id, code ? `${code} · ${name}` : name);
    }
    const partLabels = new Map<string, { label: string; unit: string }>();
    for (const p of live(store, "part")) {
      const code = fieldString(p, "code");
      const name = fieldString(p, "name") ?? "";
      partLabels.set(p.entity_id, {
        label: code ? `${code} · ${name}` : name,
        unit: fieldString(p, "unit") ?? "pc",
      });
    }
    const assetName = (id: string) => assetLabels.get(id) ?? id;

    // ----- the blocks -----
    const wo = workOrderBlock(workOrders, transitions, PERIOD);
    const req = requestBlock(requests, PERIOD);
    const pm = pmBlock(workOrders, transitions, PERIOD, NOW);
    const down = downtimeBlock(events, PERIOD, NOW);
    const parts = partsBlock(movements, PERIOD);
    const labour = laborBlock(labor, workOrders, PERIOD);
    const cost = costBlock(labor, movements, costs, workOrders, PERIOD);
    const reliability = reliabilityBlock(
      events,
      live(store, "work_order").map(reliabilityWorkOrder),
      // by machine (the owner, 2026-09-29): the tree with deleted assets, as the page reads it
      [...store.scan("asset")]
        .filter((a): a is EditableState => a.cls === "editable")
        .map(reliabilityAsset),
      PERIOD,
      NOW,
    );

    // A few facts that hold whatever the golden says: the plant has a history in the quarter.
    expect(wo.lines.find((l) => l.type === "total")?.created).toBeGreaterThan(50);
    expect(req.total).toBeGreaterThan(20);
    expect(down.top.length).toBeGreaterThan(0);
    expect(parts.top.length).toBeGreaterThan(0);
    expect(labour.top.length).toBeGreaterThan(0);
    expect(reliability.figures.failures).toBeGreaterThan(10);
    expect(reliability.top_problem_codes.length).toBeGreaterThan(3);

    // ----- the tables as the page exports them (column names as the English page shows them,
    // types and statuses by their keys) -----
    const tables: Record<string, ReportTable> = {
      "work-orders": {
        columns: ["Type", "Created", "Done", "Closed", "Open now"],
        rows: wo.lines.map((l) => [
          l.type,
          String(l.created),
          String(l.done),
          String(l.closed),
          String(l.open_now),
        ]),
      },
      requests: {
        columns: ["Status", "Requests"],
        rows: [
          ...REQUEST_STATUS_ORDER.map((s) => [s, String(req.by_status[s])]),
          ["total", String(req.total)],
        ],
      },
      pm: {
        columns: ["PM", "Work orders"],
        rows: [
          ["On time", String(pm.on_time)],
          ["Late", String(pm.late)],
          ["Still open past due", String(pm.open_past_due)],
        ],
      },
      downtime: {
        columns: ["Asset", "Downtime (h)", "Stops"],
        rows: down.top.map((r) => [assetName(r.asset_id), plain(r.hours, 2), String(r.stops)]),
      },
      // contracts §59.3: the quantity alone, the unit in its own column (`partsTable`, the page's)
      parts: partsTable(parts.top, (id) => partLabels.get(id), {
        part: "Part",
        quantity: "Quantity",
        unit: "Unit",
        cost: "Cost",
      }),
      // contracts §67.2: money to the cent (`labourTable`, `costTable`, the page's)
      labour: labourTable(labour, assetName, {
        asset: "Asset",
        hours: "Labour (h)",
        cost: "Labour cost",
        entries: "Entries",
      }),
      reliability: {
        columns: ["Asset", "Failures", "Downtime (h)", "MTBF (h)", "MTTR (h)", "Availability (%)"],
        rows: reliabilityRows(reliability, assetName, "Total"),
      },
      cost: costTable(cost, assetName, {
        asset: "Asset",
        labor: "Labour",
        parts: "Parts",
        other: "Other",
        total: "Total",
      }),
    };
    for (const [block, table] of Object.entries(tables)) {
      golden(`${block}.csv`, await csvText(table));
    }
    // Contracts §64: labour by person and day, the people by name as the page shows them.
    const personNames = new Map<string, string>();
    for (const person of live(store, "person"))
      personNames.set(person.entity_id, fieldString(person, "name") ?? person.entity_id);
    const byPerson = laborByPersonBlock(labor, PERIOD, ZONE);
    expect(byPerson.rows.length).toBeGreaterThan(10);
    // the same entries as the labour by asset, split another way
    expect(byPerson.total_hours).toBeCloseTo(labour.total_hours, 6);
    expect(byPerson.total_cost).toBeCloseTo(labour.total_cost, 6);
    golden(
      "labour-by-person.csv",
      await csvText(
        laborByPersonTable(byPerson, (id) => personNames.get(id) ?? id, ZONE, {
          person: "Person",
          day: "Day",
          hours: "Labour (h)",
          cost: "Labour cost",
          entries: "Entries",
        }),
      ),
    );
    // Contracts §72.2: stale stock 100 days after the plan's now, not moved for 180 days.
    const staleAt = NOW + 100 * 86_400_000;
    const stale = staleBlock(
      live(store, "part").map((p) => ({
        id: p.entity_id,
        site_id: fieldString(p, "site_id") ?? "",
        code: fieldString(p, "code"),
        name: fieldString(p, "name") ?? "",
        unit: fieldString(p, "unit") ?? "pc",
        unit_cost: typeof p.fields.unit_cost === "number" ? p.fields.unit_cost : null,
      })),
      movements,
      () => staleCutoff(staleAt, STALE_DAYS_DEFAULT, ZONE),
      staleAt,
    );
    expect(stale.rows.length).toBeGreaterThan(0);
    expect(stale.rows.length).toBeLessThan(stale.completeness.based_on);
    golden(
      "stale-stock.csv",
      await csvText(
        staleTable(
          stale,
          (ms) => dateInZone(ms, ZONE),
          { part: "Part", onHand: "On hand", unit: "Unit", value: "Value", last: "Last movement" },
          "never",
        ),
      ),
    );
    // Contracts §81.4: technician load, this week and the next three from the plan's now.
    const weeks = reportWeeks(NOW, ZONE);
    expect(weeks).toEqual(["2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12"]);
    const sites = live(store, "site").map((s) => s.entity_id);
    const readingRows = [...store.scan("meter_reading")];
    const loadInput = loadRows({
      workOrders: live(store, "work_order"),
      laborRows: [...store.scan("labor_entry")],
      assets: live(store, "asset"),
      schedules: live(store, "pm_schedule"),
      readingsOf: (meterId) => readingsOf(readingRows, meterId),
      zoneOf: () => ZONE,
      sites,
      from: weeks[0] ?? "",
      to: addDays(weeks[3] ?? "", 6),
      now: NOW,
      settings: live(store, "org")[0]?.fields.settings ?? null,
    });
    const loadPeople = plannedPeople(
      live(store, "membership"),
      live(store, "person"),
      sites,
      loadInput,
    );
    expect(loadPeople.length).toBeGreaterThan(2);
    const technicianLoad = technicianLoadBlock(loadPeople, weeks, ZONE, loadInput);
    expect(technicianLoad.rows).toHaveLength(loadPeople.length * 4);
    expect(technicianLoad.completeness.based_on).toBeGreaterThan(0);
    golden(
      "technician-load.csv",
      await csvText(
        technicianLoadTable(technicianLoad, (id) => personNames.get(id) ?? id, {
          person: "Person",
          week: "Week of",
          planned: "Planned (h)",
          capacity: "Capacity (h)",
          load: "Load (%)",
        }),
      ),
    );
    // Contracts §157: PM that caught nothing over the quarter, by the page's own builders.
    const quiet = pmCaughtNothingBlock(
      {
        workOrders: live(store, "work_order"),
        transitions,
        answers: store.scan("checklist_result"),
        links: liveLinks(store.scan("wo_link")),
        movements,
        reservations: live(store, "part_reservation"),
        assets: [...store.scan("asset")],
        events,
        site: "",
      },
      PERIOD,
      NOW,
    );
    expect(quiet.finished).toBe(pm.on_time + pm.late);
    expect(quiet.schedules.length + quiet.machines.length).toBeGreaterThan(0);
    const scheduleTitles = pmScheduleTitles(live(store, "work_order"), live(store, "pm_schedule"));
    golden(
      "pm-caught-nothing.csv",
      await csvText(
        pmCaughtNothingTable(quiet, assetName, (id) => scheduleTitles.get(id) ?? id, {
          headers: {
            machine: "Machine",
            schedule: "Schedule",
            suggestion: "Suggestion",
            runs: "PM runs",
            breakdowns: "Breakdowns",
          },
          lengthen:
            "Found nothing in any run. Lengthen the interval, or turn it into a walk-round.",
          checklist: "Broke down although its PM ran on time. Check what the checklist looks at.",
        }),
      ),
    );
    // Contracts §122.11: GL codes and a budget on top of the plant, written the way the server's
    // instance would (the plan and the files above are unchanged).
    const { system } = rig.stand;
    const code6100 = system.newId();
    const code6200 = system.newId();
    const codeOps = [
      await system.op("gl_code", code6100, "create", {
        site_id: null,
        code: "6100",
        name: "Maintenance and repairs",
      }),
      await system.op("gl_code", code6200, "create", {
        site_id: null,
        code: "6200",
        name: "Spare parts",
      }),
    ];
    for (const c of live(rig.authority.store, "category")) {
      const scope = c.fields.applies_to;
      if (scope === "work_order" || scope === "part") {
        codeOps.push(
          await system.op("category", c.entity_id, "update", {
            gl_code_id: scope === "work_order" ? code6100 : code6200,
          }),
        );
      }
    }
    const siteId = sites[0] ?? "";
    codeOps.push(
      await system.op("budget", system.newId(), "create", {
        site_id: siteId,
        year: 2026,
        gl_code_id: null,
        amount: 40_000,
      }),
      await system.op("budget", system.newId(), "create", {
        site_id: siteId,
        year: 2026,
        gl_code_id: code6200,
        amount: 5_000,
      }),
    );
    // The demo's opening stock (receipts noted «Opening stock») is no spend, review H1; one delivery is
    // added so the «Parts received» column stays covered.
    const room = live(rig.authority.store, "storeroom").find((r) => r.fields.site_id === siteId);
    const deliveredPart = live(rig.authority.store, "part").find(
      (p) => p.fields.site_id === siteId || p.fields.site_id == null,
    );
    expect(room && deliveredPart).toBeTruthy();
    codeOps.push(
      await system.op("inventory_movement", system.newId(), "append", {
        site_id: siteId,
        part_id: deliveredPart?.entity_id ?? "",
        storeroom_id: room?.entity_id ?? "",
        delta: 20,
        reason: "receipt",
        unit_cost_at: 12.5,
        note: "Delivery",
      }),
    );
    await pushAccepted(rig.authority, system, codeOps);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const after = rig.node.view();
    const source = storeSource(after);
    const input = spendInputFrom(source);
    const budget = budgetStatus({
      siteId,
      year: 2026,
      timeZone: ZONE,
      startMonth: 1,
      now: NOW,
      budgets: liveBudgetRows(after.scan("budget")),
      spend: spendLines(input),
      committed: committedLines(committedInputFrom(source, input.lookup)),
      codeOf: (id) => (id === code6100 ? "6100" : "6200"),
    });
    // the demo's labour, other costs and parts received land on the two codes and on none
    expect(budget.total.spent).toBeGreaterThan(0);
    expect(budget.byGl.length).toBeGreaterThanOrEqual(2);
    const words = {
      [code6100]: { code: "6100", name: "Maintenance and repairs" },
      [code6200]: { code: "6200", name: "Spare parts" },
    };
    const money = (v: number): string => moneyText(v);
    golden(
      "budget-by-gl.csv",
      await csvText(
        budgetByGlTable(
          budget,
          {
            code: "GL code",
            name: "Name",
            budget: "Budget",
            spent: "Spent",
            committed: "Committed",
            remaining: "Remaining",
            siteTotal: "Site total",
            noGl: "No GL code",
            over: (a) => `Over by ${a}`,
            sum: "sum of GL budgets",
            none: "—",
          },
          money,
          (id) => words[id] ?? { code: id, name: "" },
        ),
      ),
    );
    golden(
      "budget-by-month.csv",
      await csvText(
        budgetByMonthTable(
          budget,
          {
            month: "Month",
            labour: "Labour",
            other: "Other costs",
            parts: "Parts received",
            total: "Total",
            cumulative: "Cumulative",
            yearTotal: "Total",
          },
          money,
        ),
      ),
    );
    expect(reportFileName("work-orders", PERIOD, ZONE)).toBe(
      "lkup-report-work-orders-2026-07-01-2026-09-30.csv",
    );

    // The numbers behind the tables, with the ids the page would resolve to labels.
    const numbers = {
      seed: 408,
      now: new Date(NOW).toISOString(),
      zone: ZONE,
      period: { from: new Date(PERIOD.from).toISOString(), to: new Date(PERIOD.to).toISOString() },
      ops: seeded.ops,
      replica: {
        work_orders: workOrders.length,
        transitions: transitions.length,
        requests: requests.length,
        downtime_events: events.length,
        movements: movements.length,
        labor_entries: labor.length,
        additional_costs: costs.length,
      },
      blocks: {
        work_orders: wo,
        requests: req,
        pm,
        downtime: down,
        parts,
        labour,
        cost,
        reliability,
      },
    };
    golden("blocks.json", `${JSON.stringify(numbers, null, 2)}\n`);
  });
});
