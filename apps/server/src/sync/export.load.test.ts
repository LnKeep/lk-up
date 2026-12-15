// Contracts §75.2 (plan 5.9; parity C 19 "reports p95"): the work order export on a plant of
// 10 000 work orders, 300 assets, 2 000 labour entries and 5 000 movements (`demo/load-plant.ts`,
// the same plant the web's report blocks are measured on). The plant's states go straight into the
// authority's store (what is measured is the export, not pushing 50 000 ops); a manager then
// downloads `work-orders.csv` and `work-orders.json` `RUNS` times each through the real route —
// the session, the projection of what the manager reads, the dataset, the file, the audit row.
// p50 and p95 are printed (`[load §75.2]` lines); p95 must stay under `EXPORT_BUDGET_MS`, a
// parameter of this test: raise it only with a reason written in the As built of §75.

import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { LOAD_PLANT_SIZES, planLoadPlant } from "../demo/load-plant.ts";
import { storeroomIdOf } from "./storerooms.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestServer,
} from "./testkit.ts";

/** p95 of one export of the work orders (contracts §75.2). */
const EXPORT_BUDGET_MS = 2_000;
/** Downloads per format (contracts §75.2: 20). */
const RUNS = 20;

/** 10:00 in Los Angeles on 2026-09-27. */
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

function percentile(sorted: readonly number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i] ?? 0;
}

describe("the work order export on 10 000 work orders (contracts §75.2)", {
  timeout: 300_000,
}, () => {
  it(`p95 of work-orders.csv and .json stays under ${EXPORT_BUDGET_MS} ms`, async () => {
    const s = await createTestServer({ clock: new testkit.ManualClock(NOW) });
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    const invite = await inviteFor(admin, "Mia Manager", "manager");
    const manager = await pairClient(s, invite.code, "browser", "manager browser");
    const site = mainSiteId(s);
    const orgId = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
    const plant = planLoadPlant(
      { orgId, siteId: site, storeroomId: storeroomIdOf(site) },
      { now: NOW },
    );
    for (const state of plant.states) s.runtime.authority.store.put(state);

    const over: string[] = [];
    for (const format of ["csv", "json"] as const) {
      const times: number[] = [];
      let bytes = 0;
      for (let i = 0; i < RUNS; i++) {
        const t0 = performance.now();
        const res = await manager.fetch(`/api/export/work-orders.${format}`);
        const body = await res.arrayBuffer();
        times.push(performance.now() - t0);
        expect(res.status).toBe(200);
        bytes = body.byteLength;
        if (i === 0) {
          const text = new TextDecoder().decode(body);
          if (format === "csv") {
            // the header, every work order, the final line end
            expect(text.split("\r\n")).toHaveLength(LOAD_PLANT_SIZES.work_orders + 2);
          } else {
            const json = JSON.parse(text) as { rows: unknown[] };
            expect(json.rows).toHaveLength(LOAD_PLANT_SIZES.work_orders);
          }
        }
      }
      times.sort((a, b) => a - b);
      const p50 = percentile(times, 0.5);
      const p95 = percentile(times, 0.95);
      console.log(
        `[load §75.2] server work-orders.${format}: p50 ${p50.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms, max ${(times[times.length - 1] ?? 0).toFixed(0)} ms (n=${RUNS}, ${(bytes / 1e6).toFixed(1)} MB, ${plant.states.length} records in the load plant)`,
      );
      if (p95 >= EXPORT_BUDGET_MS) over.push(`work-orders.${format}: p95 ${p95.toFixed(0)} ms`);
    }
    expect(over, `p95 over ${EXPORT_BUDGET_MS} ms`).toEqual([]);
  });
});
