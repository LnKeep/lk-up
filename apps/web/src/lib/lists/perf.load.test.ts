// Contracts §56, performance: 10 000 generated work orders → filter + sort + the first page of
// a hundred in under 100 ms on this Mac. Rows are built once per replica version (the page's
// memo), so their cost is measured apart and printed with the rest.

import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { PAGE_SIZE } from "../../components/list/hooks.ts";
import type { AssetRow, LocationRow } from "../asset-tree.ts";
import { parseListQuery } from "../list-query.ts";
import { DAY_MS } from "./dates.ts";
import { placeIndex } from "./places.ts";
import { filterWorkOrders, sortWorkOrders, WO_LIST_SPEC, woListRow } from "./work-orders.tsx";

const N = 10_000;
const NOW = Date.parse("2026-09-30T17:00:00Z");
const STATUSES = ["open", "in_progress", "on_hold", "done", "closed"];
const PRIORITIES = ["low", "medium", "high", "critical"];
const TYPES = ["corrective", "preventive", "inspection", "other"];

/** A small deterministic generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function plant() {
  const locations: LocationRow[] = [];
  for (let l = 0; l < 20; l += 1) {
    locations.push({
      id: `L${l}`,
      site_id: "S1",
      parent_id: l < 4 ? null : `L${l % 4}`,
      name: `Line ${l}`,
      code: null,
    });
  }
  const assets: AssetRow[] = [];
  for (let i = 0; i < 400; i += 1) {
    assets.push({
      id: `A${i}`,
      site_id: "S1",
      location_id: i < 100 ? `L${i % 20}` : null,
      parent_id: i < 100 ? null : `A${i % 100}`,
      name: `Machine ${i}`,
      code: `A-${String(i).padStart(4, "0")}`,
      kind: "machine",
      status: "operational",
      criticality: null,
      manufacturer: null,
      model: null,
      serial: null,
      photo_blob_sha: null,
      category_id: null,
    });
  }
  return { assets, locations };
}

function generate(): EditableState[] {
  const r = rng(56);
  const pick = <T>(list: readonly T[]) => list[Math.floor(r() * list.length)] as T;
  const out: EditableState[] = [];
  for (let i = 0; i < N; i += 1) {
    const created = NOW - Math.floor(r() * 400) * DAY_MS;
    out.push({
      cls: "editable",
      entity: "work_order",
      entity_id: `W${String(i).padStart(6, "0")}`,
      fields: {
        number: `WO-${i + 1}`,
        title: `${pick(["Replace", "Inspect", "Lubricate", "Adjust"])} ${pick(["belt", "bearing", "motor", "sensor", "valve"])} ${i}`,
        status: pick(STATUSES),
        priority: pick(PRIORITIES),
        type: pick(TYPES),
        site_id: "S1",
        asset_id: r() < 0.9 ? `A${Math.floor(r() * 400)}` : null,
        assignee_id: r() < 0.7 ? `P${Math.floor(r() * 30)}` : null,
        category_id: r() < 0.5 ? `C${Math.floor(r() * 6)}` : null,
        source_pm_id: r() < 0.3 ? `PM${Math.floor(r() * 50)}` : null,
        due_at: r() < 0.8 ? created + Math.floor(r() * 60) * DAY_MS : null,
        created_at: created,
        updated_at: created + DAY_MS,
      },
      _clocks: {},
    });
  }
  return out;
}

describe("10 000 work orders (contracts §56)", () => {
  it("filter + sort + the first page take under 100 ms", () => {
    const { assets, locations } = plant();
    const places = placeIndex(assets, locations);
    const states = generate();
    const built = performance.now();
    const rows = states.map((s) =>
      woListRow(s, { assetLabel: places.assetLabel, personName: (id) => `Person ${id}` }),
    );
    const buildMs = performance.now() - built;
    const ctx = { personId: "P1", now: NOW, zoneOf: () => "America/Los_Angeles", places };
    const queries = [
      "",
      "status=open,in_progress&priority=high,critical&asset=A7&sort=due",
      "status=open,in_progress,on_hold&assignee=me",
      "location=L1&due=overdue&sort=-priority",
      "q=bearing%2012&sort=number",
      "due=week&created=90d&pm=any&sort=-updated",
    ];
    const run = (search: string) => {
      const query = parseListQuery(search, WO_LIST_SPEC);
      return sortWorkOrders(filterWorkOrders(rows, query, ctx), query.sort).slice(0, PAGE_SIZE);
    };
    for (const search of queries) run(search); // warm-up: the first pass compiles
    const timings: Record<string, number> = {};
    for (const search of queries) {
      const t0 = performance.now();
      const page = run(search);
      timings[search || "(default order)"] = performance.now() - t0;
      expect(page.length).toBeLessThanOrEqual(PAGE_SIZE);
    }
    const worst = Math.max(...Object.values(timings));
    console.log(
      `[perf §56] rows built in ${buildMs.toFixed(1)} ms; filter+sort+page per query (ms): ${JSON.stringify(
        Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, Number(v.toFixed(1))])),
      )}; worst ${worst.toFixed(1)} ms`,
    );
    expect(run("").length).toBe(PAGE_SIZE);
    expect(worst).toBeLessThan(100);
  });
});
