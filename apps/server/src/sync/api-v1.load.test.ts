// Contracts §115.6 (review of §115, finding 3): what a list page of the REST API costs on a big
// plant, and that listing does not stall the server. 100 000 work orders (and, in a second test,
// 300 000 meter readings, the worst case the review measured) go straight into the authority's
// store — what is measured is the reader, not pushing 400 000 ops. A technician then walks the
// pages of 500 through the real route (the token, the reader, the JSON), and while six programs
// poll at once a 1 ms timer measures how long the event loop is ever kept from running.
//
// The numbers are printed (`[load §115.6]` lines). The budgets are parameters of this test: about
// ten times what a Mac measured after the fix (warm page p95 3.4 ms for the work orders, 3.6 ms for
// the readings; the first page after a new record 15–24 ms; the loop blocked 2.4 ms at most) and
// below what the first version measured on the same Mac (a whole entity scanned, filtered and
// sorted per page: p95 57–108 ms for the work orders, 326 ms for the readings, and the six
// programs' requests run back to back without the loop getting a turn for 2.7 s); raise one only
// with a reason written in the As built of §115. Run alone, one file at a time
// (`tools/ci-local.sh` does).

import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { api, T0, tokenFor } from "./api-testkit.ts";
import { createTestServer, mainSiteId, type TestServer } from "./testkit.ts";

const N_WO = 100_000;
const N_READINGS = 300_000;
const PAGE = 500;

/** p95 of one warm page of 500 work orders through the route. */
const PAGE_BUDGET_MS = 30;
/** p95 of one warm page of 500 meter readings. */
const READINGS_PAGE_BUDGET_MS = 30;
/** The first page after the entity gained a record: the id index of 100 000 ids is built. */
const COLD_BUDGET_MS = 250;
/** The longest the event loop is kept from running while six programs walk the pages. */
const LOOP_BLOCK_BUDGET_MS = 40;
/** Contracts §123.5: p95 of a warm page of a filtered, searched or descending list (a column filter keeps one row in five). */
const FILTERED_PAGE_BUDGET_MS = 60;
/** The worst page of a filtered list: the scan budget walked to the end and nothing found (20 000 ids). */
const BUDGET_PAGE_BUDGET_MS = 100;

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

/**
 * The longest gap between two ticks of a 1 ms timer (minus the 1 ms it asked for), the last one
 * included: in-process requests have no socket to wait on, so code that never yields starves the
 * timer for the whole run and shows as one long gap at `stop()`.
 */
function watchLoop(): { stop(): number } {
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last - 1);
    last = now;
  }, 1);
  return {
    stop: () => {
      clearInterval(timer);
      return Math.max(max, performance.now() - last - 1);
    },
  };
}

async function plant() {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const site = mainSiteId(s);
  const tech = await s.runtime.createPerson({ name: "Tom", role: "technician", site_id: site });
  const op = await s.runtime.createPerson({ name: "Olga", role: "operator", site_id: site });
  if ("ok" in tech || "ok" in op) throw new Error("person");
  return { s, site, tech: tech.person_id, operator: op.person_id };
}

/** One page through the route; returns the ms it took and the cursor. */
async function page(
  s: TestServer,
  secret: string,
  path: string,
  cursor: string | null,
  query = "",
): Promise<{ ms: number; next: string | null; rows: number }> {
  const q = new URLSearchParams(query);
  q.set("limit", String(PAGE));
  if (cursor) q.set("cursor", cursor);
  const t0 = performance.now();
  const a = await api(s, secret, `${path}?${q.toString()}`);
  const ms = performance.now() - t0;
  expect(a.status, JSON.stringify(a.body).slice(0, 200)).toBe(200);
  return {
    ms,
    next: a.body.next_cursor as string | null,
    rows: (a.body.data as unknown[]).length,
  };
}

describe("a list page on a big plant (contracts §115.6, review of §115 finding 3)", {
  timeout: 300_000,
}, () => {
  it(`${N_WO} work orders: a warm page of ${PAGE} stays under ${PAGE_BUDGET_MS} ms (p95), the loop under ${LOOP_BLOCK_BUDGET_MS} ms`, async () => {
    const w = await plant();
    const store = w.s.runtime.authority.store;
    for (let i = 0; i < N_WO; i++) {
      store.put({
        cls: "editable",
        entity: "work_order",
        entity_id: ulid(T0 - 1e9 + i),
        fields: {
          site_id: w.site,
          title: `wo ${i}`,
          status: "open",
          created_at: T0,
          updated_at: T0,
          assignee_id: i % 7 === 0 ? w.operator : null,
        },
        _clocks: {},
      });
    }
    const tech = await tokenFor(w.s, w.tech, "read", null);
    const operator = await tokenFor(w.s, w.operator, "read", null);

    // the cold page (the id index is built), then a walk of 60 warm pages
    const cold = await page(w.s, tech.secret, "work-orders", null);
    expect(cold.rows).toBe(PAGE);
    const times: number[] = [];
    let cursor = cold.next;
    for (let i = 0; i < 60 && cursor; i++) {
      const p = await page(w.s, tech.secret, "work-orders", cursor);
      times.push(p.ms);
      expect(p.rows).toBe(PAGE);
      cursor = p.next;
    }
    times.sort((a, b) => a - b);
    const p50 = percentile(times, 0.5);
    const p95 = percentile(times, 0.95);

    // an operator reads one work order in seven: the page is filled lazily, not by a full scan
    const opTimes: number[] = [];
    let opCursor: string | null = null;
    let opRows = 0;
    for (let i = 0; i < 20; i++) {
      const p = await page(w.s, operator.secret, "work-orders", opCursor);
      opTimes.push(p.ms);
      opRows += p.rows;
      opCursor = p.next;
      if (!opCursor) break;
    }
    opTimes.sort((a, b) => a - b);
    expect(opRows).toBeGreaterThan(PAGE);

    // six programs poll at once; the loop is watched
    const watch = watchLoop();
    const walks = Array.from({ length: 6 }, async () => {
      let c: string | null = null;
      for (let i = 0; i < 6; i++) {
        const p = await page(w.s, tech.secret, "work-orders", c);
        c = p.next;
        if (!c) break;
      }
    });
    await Promise.all(walks);
    const block = watch.stop();

    // a new record makes the entity's index stale: the first page after it pays the build once
    store.put({
      cls: "editable",
      entity: "work_order",
      entity_id: ulid(T0 + 1e9),
      fields: { site_id: w.site, title: "late", status: "open", created_at: T0, updated_at: T0 },
      _clocks: {},
    });
    const rebuilt = await page(w.s, tech.secret, "work-orders", null);

    console.log(
      `[load §115.6] ${N_WO} work orders, pages of ${PAGE}: cold ${cold.ms.toFixed(0)} ms, warm p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${(times[times.length - 1] ?? 0).toFixed(1)} ms (n=${times.length}); operator p95 ${percentile(opTimes, 0.95).toFixed(1)} ms; after a new record ${rebuilt.ms.toFixed(0)} ms; event loop blocked at most ${block.toFixed(1)} ms with 6 programs polling`,
    );
    expect(p95, `p95 of a warm page`).toBeLessThan(PAGE_BUDGET_MS);
    expect(percentile(opTimes, 0.95), `p95 of an operator's page`).toBeLessThan(PAGE_BUDGET_MS);
    expect(cold.ms, "the cold page").toBeLessThan(COLD_BUDGET_MS);
    expect(rebuilt.ms, "the page after a new record").toBeLessThan(COLD_BUDGET_MS);
    expect(block, "the longest the event loop was kept from running").toBeLessThan(
      LOOP_BLOCK_BUDGET_MS,
    );
  });

  it(`${N_READINGS} meter readings: the worst case of the review stays under ${READINGS_PAGE_BUDGET_MS} ms a warm page`, async () => {
    const w = await plant();
    const store = w.s.runtime.authority.store;
    const meter = ulid(T0 - 2e9);
    store.put({
      cls: "editable",
      entity: "meter",
      entity_id: meter,
      fields: {
        site_id: w.site,
        asset_id: ulid(T0 - 3e9),
        name: "m",
        unit: "h",
        created_at: T0,
        updated_at: T0,
      },
      _clocks: {},
    });
    for (let i = 0; i < N_READINGS; i++) {
      const id = ulid(T0 - 1e9 + i);
      store.put({
        cls: "row",
        entity: "meter_reading",
        entity_id: id,
        op_id: id,
        hlc: "",
        actor_id: w.tech,
        fields: { site_id: w.site, meter_id: meter, value: i, read_at: T0, by: w.tech, at: T0 },
        retracted_by: null,
      });
    }
    const tech = await tokenFor(w.s, w.tech, "read", null);
    const cold = await page(w.s, tech.secret, "meter-readings", null);
    const times: number[] = [];
    let cursor = cold.next;
    for (let i = 0; i < 60 && cursor; i++) {
      const p = await page(w.s, tech.secret, "meter-readings", cursor);
      times.push(p.ms);
      cursor = p.next;
    }
    times.sort((a, b) => a - b);
    const p95 = percentile(times, 0.95);
    console.log(
      `[load §115.6] ${N_READINGS} meter readings, pages of ${PAGE}: cold ${cold.ms.toFixed(0)} ms, warm p50 ${percentile(times, 0.5).toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${(times[times.length - 1] ?? 0).toFixed(1)} ms (n=${times.length}); a full walk is ${Math.ceil(N_READINGS / PAGE)} pages`,
    );
    expect(p95, "p95 of a warm page").toBeLessThan(READINGS_PAGE_BUDGET_MS);
    expect(cold.ms, "the cold page").toBeLessThan(COLD_BUDGET_MS * 2);
  });

  it(`${N_WO} work orders, contracts §123.5: a filtered, searched or descending page stays under ${FILTERED_PAGE_BUDGET_MS} ms (p95), the scan budget's worst page under ${BUDGET_PAGE_BUDGET_MS} ms`, async () => {
    const w = await plant();
    const store = w.s.runtime.authority.store;
    const priorities = ["low", "medium", "high", "critical", "low"] as const;
    for (let i = 0; i < N_WO; i++) {
      store.put({
        cls: "editable",
        entity: "work_order",
        entity_id: ulid(T0 - 1e9 + i),
        fields: {
          site_id: w.site,
          title: `wo ${i}`,
          status: "open",
          priority: priorities[i % 5],
          created_at: T0,
          updated_at: T0,
          assignee_id: i % 7 === 0 ? w.operator : null,
        },
        _clocks: {},
      });
    }
    const tech = await tokenFor(w.s, w.tech, "read", null);
    const operator = await tokenFor(w.s, w.operator, "read", null);

    /** p95 of up to `pages` warm pages of one query (the first page builds the index and is not counted). */
    const walk = async (secret: string, query: string, pages: number) => {
      const times: number[] = [];
      let rows = 0;
      let cursor: string | null = null;
      for (let i = 0; i < pages; i++) {
        const p = await page(w.s, secret, "work-orders", cursor, query);
        if (i > 0) times.push(p.ms);
        rows += p.rows;
        cursor = p.next;
        if (!cursor) break;
      }
      times.sort((a, b) => a - b);
      return { p95: percentile(times, 0.95), max: times[times.length - 1] ?? 0, rows };
    };
    await page(w.s, tech.secret, "work-orders", null); // the id index, built once
    const byPriority = await walk(tech.secret, "priority=high", 40);
    const bySearch = await walk(tech.secret, "q=WO 9", 40);
    const byTwo = await walk(tech.secret, "priority=high,critical&order=desc", 40);
    const descending = await walk(tech.secret, "order=desc", 40);
    const operators = await walk(operator.secret, "priority=low,medium", 20);
    // a rare combination: one row in thirty-five, so a page of 500 walks 17 500 ids
    const rare = await walk(operator.secret, "priority=critical", 10);
    // nothing matches: every page walks the whole budget and finds nothing
    const none = await walk(tech.secret, "q=zzzz", 6);
    expect(byPriority.rows).toBeGreaterThan(PAGE);
    expect(bySearch.rows).toBeGreaterThan(PAGE);
    expect(descending.rows).toBe(40 * PAGE);
    expect(none.rows).toBe(0);

    // six programs poll filtered lists at once; the loop is watched
    const watch = watchLoop();
    const walks = Array.from({ length: 6 }, async () => {
      let c: string | null = null;
      for (let i = 0; i < 6; i++) {
        const p = await page(w.s, tech.secret, "work-orders", c, "priority=critical&order=desc");
        c = p.next;
        if (!c) break;
      }
    });
    await Promise.all(walks);
    const block = watch.stop();

    console.log(
      `[load §123.5] ${N_WO} work orders, pages of ${PAGE}, p95: priority=high ${byPriority.p95.toFixed(1)} ms, q ${bySearch.p95.toFixed(1)} ms, two values desc ${byTwo.p95.toFixed(1)} ms, order=desc ${descending.p95.toFixed(1)} ms, an operator's filter ${operators.p95.toFixed(1)} ms, a rare one ${rare.p95.toFixed(1)} ms; the budget page (nothing found, 20 000 ids walked) p95 ${none.p95.toFixed(1)} ms, max ${none.max.toFixed(1)} ms; event loop blocked at most ${block.toFixed(1)} ms with 6 programs polling`,
    );
    for (const [what, ms] of [
      ["a column filter", byPriority.p95],
      ["q", bySearch.p95],
      ["two values, descending", byTwo.p95],
      ["order=desc", descending.p95],
      ["an operator's filter", operators.p95],
      ["a rare filter", rare.p95],
    ] as const) {
      expect(ms, `p95 of ${what}`).toBeLessThan(FILTERED_PAGE_BUDGET_MS);
    }
    expect(none.p95, "p95 of a page that walks the whole scan budget").toBeLessThan(
      BUDGET_PAGE_BUDGET_MS,
    );
    expect(block, "the longest the event loop was kept from running").toBeLessThan(
      LOOP_BLOCK_BUDGET_MS,
    );
  });
});
