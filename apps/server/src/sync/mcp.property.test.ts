// Contracts §123.6, §123.12 (1): the MCP layer adds no authority. Whatever the plant — two or three
// sites, people with a random role at each, records of every resource (deleted, retracted, org-wide
// ones, operators' requests, labour and costs with retracts) — for a person with a role and a `read`
// token:
//
//  - every list tool and `list_records` answers, page after page, exactly the REST body of the same
//    request made directly with the same token (filters, `q`, `order` and the limit drawn from the rows,
//    the ones the person cannot read included) — `sync_token` too, and the cursor as «there is one»:
//    cursors are sealed with a nonce (contracts §123.5 (e)), so each side follows its own;
//  - `get_record` of every id the world has is the REST `get` (the record or the 404);
//  - `get_part_stock` is the stock the person's own bootstrap holds for the part (`stockByPart` over its
//    movements), the part and the not-found alike;
//  - operator isolation, by an oracle written from the contract and `roleAt` alone: no read tool gives
//    an operator a request they did not report or a work order they are not on, on any page, with any
//    filter, text or order — and the run saw operators with something to be kept from.

import { roleAt, stockByPart, stockOf, TABLES } from "@lkup/schema";
import { type EntityState, testkit } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { API_RESOURCES, type ApiResource, siteColumnOf } from "./api-resources.ts";
import { api, T0, tokenFor } from "./api-testkit.ts";
import {
  type Built,
  bootstrapOf,
  build,
  drawFor,
  expectedRecords,
  type Json,
  paramsOf,
  pickOf,
  type Spec,
  settle,
  specArb,
} from "./api-world.testkit.ts";
import { rawRow } from "./export.ts";
import { META_CAPABILITIES, META_VERSION } from "./mcp.ts";
import { matrixActor } from "./session-actor.ts";
import { createTestServer, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

/** The list tool of a resource, where there is one; `list_records` otherwise. */
const LIST_TOOLS: Record<string, string> = {
  "work-orders": "list_work_orders",
  requests: "list_requests",
  assets: "list_assets",
  parts: "list_parts",
  "purchase-orders": "list_purchase_orders",
};

interface Stats {
  people: number;
  /** Draws that put a `site_id` on a resource that has no site column: REST's 400, the tool's error. */
  siteRefused: number;
  pages: number;
  filtered: number;
  nonEmpty: number;
  gets: number;
  stocks: number;
  stocksFound: number;
  operators: number;
  operatorHiddenRequests: number;
  operatorHiddenWorkOrders: number;
}

/** A client of `/api/mcp` and of REST for one token, spreading its calls over the rate window. */
function clientFor(s: TestServer, secret: string) {
  let calls = 0;
  const spread = (): void => {
    // 600 requests a minute per token: the test makes thousands, so the (manual) clock moves on
    calls += 1;
    if (calls % 150 === 0) s.clock.advance(61_000);
  };
  let id = 0;
  return {
    async tool(name: string, args: Json): Promise<{ data: Json; isError: boolean; error?: Json }> {
      spread();
      id += 1;
      const res = await s.app.request("/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: { [META_VERSION]: "2026-07-28", [META_CAPABILITIES]: {} },
          },
        }),
      });
      expect(res.status, `${name} ${JSON.stringify(args)}`).toBe(200);
      const body = (await res.json()) as { result?: Json; error?: Json };
      if (!body.result) return { data: {}, isError: true, error: body.error };
      return {
        data: (body.result.structuredContent ?? {}) as Json,
        isError: body.result.isError === true,
      };
    },
    async rest(path: string): Promise<{ status: number; body: Json }> {
      spread();
      const a = await api(s, secret, path);
      return { status: a.status, body: a.body };
    },
  };
}

type Client = ReturnType<typeof clientFor>;

/** A list body with the bytes of its cursor reduced to «there is one» (sealed cursors carry a fresh nonce). */
const sameBut = (body: Json): Json =>
  "next_cursor" in body
    ? { ...body, next_cursor: typeof body.next_cursor === "string" ? "<sealed cursor>" : null }
    : body;

/** One drawn list through the tools and through REST, page for page. */
async function comparePages(
  client: Client,
  res: ApiResource,
  args: Json,
  query: URLSearchParams,
  label: string,
  stats: Stats,
): Promise<Json[]> {
  const tool = LIST_TOOLS[res.path] ?? "list_records";
  const rows: Json[] = [];
  let toolCursor: string | null = null;
  let restCursor: string | null = null;
  for (let page = 0; page < 200; page++) {
    const toolArgs: Json = { ...args, ...(toolCursor ? { cursor: toolCursor } : {}) };
    const restQuery = new URLSearchParams(query);
    if (restCursor) restQuery.set("cursor", restCursor);
    const viaTool = await client.tool(tool, toolArgs);
    const viaRest = await client.rest(`${res.path}?${restQuery.toString()}`);
    expect(viaRest.status, `${label} REST page ${page}`).toBe(200);
    expect(viaTool.isError, `${label} page ${page}`).toBe(false);
    expect(sameBut(viaTool.data), `${label} page ${page}`).toEqual(sameBut(viaRest.body));
    stats.pages += 1;
    rows.push(...((viaRest.body.data as Json[]) ?? []));
    restCursor = viaRest.body.next_cursor as string | null;
    toolCursor = viaTool.data.next_cursor as string | null;
    if (!restCursor) break;
  }
  return rows;
}

/** Operator isolation row by row, from the contract and `roleAt` alone. */
function operatorSees(
  actor: ReturnType<typeof matrixActor>,
  personId: string,
  path: string,
  row: Json,
): boolean {
  if (path !== "requests" && path !== "work-orders") return true;
  const role = roleAt(actor, row.site_id as string);
  if (role === null) return false;
  if (role !== "operator") return true;
  if (path === "requests") return row.reporter_id === personId;
  const helpers = row.helper_ids;
  return row.assignee_id === personId || (Array.isArray(helpers) && helpers.includes(personId));
}

async function checkPerson(
  s: TestServer,
  b: Built,
  spec: Spec,
  person: Built["people"][number],
  stats: Stats,
): Promise<void> {
  const ctx = s.runtime.authority.getActor(person.id);
  if (!ctx || ctx.site_ids.length === 0) return;
  const actor = matrixActor(ctx);
  const store = s.runtime.authority.store;
  const boot = await bootstrapOf(s, person.id);
  const token = await tokenFor(s, person.id, "read", null);
  const client = clientFor(s, token.secret);
  stats.people += 1;
  const isOperatorSomewhere = b.sites.some((site) => roleAt(actor, site) === "operator");
  if (isOperatorSomewhere) stats.operators += 1;
  const limit = spec.limit;

  // ----- lists: tools ≡ REST, with the drawn filters, text, order -----
  for (const res of API_RESOURCES) {
    const states = [...store.scan(res.entity)];
    const plain = await comparePages(
      client,
      res,
      { ...(res.path in LIST_TOOLS ? {} : { resource: res.path }), order: "asc", limit },
      new URLSearchParams({ order: "asc", limit: String(limit) }),
      `${res.path} plain as ${person.id}`,
      stats,
    );
    // what the tool lists is what the person's bootstrap holds (the live rows)
    expect(
      plain.map((r) => r.id),
      `${res.path} against the bootstrap`,
    ).toEqual(expectedRecords(boot, res, { includeDeleted: false, actor }).map((r) => r.id));
    for (const d of spec.draws) {
      const drawn = drawFor(res, states, d);
      const site =
        d.second && b.sites.length > 0 && d.len > 2 ? b.sites[d.pick % b.sites.length] : undefined;
      // a site is drawn for EVERY resource (review of §123, L1): where the resource has no site column
      // REST says 400 and the tool must say the same, not list everything
      const hasSite = siteColumnOf(res) !== null;
      const args: Json = {
        ...(res.path in LIST_TOOLS ? {} : { resource: res.path }),
        order: drawn.desc ? "desc" : "asc",
        limit,
        ...(drawn.q === null ? {} : { q: drawn.q }),
        ...(site ? { site_id: site } : {}),
      };
      const query = new URLSearchParams({ order: args.order as string, limit: String(limit) });
      if (drawn.q !== null) query.set("q", drawn.q);
      if (site) query.set("site_id", site);
      if (res.path in LIST_TOOLS) Object.assign(args, drawn.filters);
      else if (Object.keys(drawn.filters).length > 0) args.filters = drawn.filters;
      for (const [column, value] of Object.entries(paramsOf({ ...drawn, q: null, desc: false }))) {
        query.set(column, value);
      }
      const label = `${res.path} ${JSON.stringify(args)} as ${person.id}`;
      if (site && !hasSite) {
        const viaTool = await client.tool(LIST_TOOLS[res.path] ?? "list_records", args);
        const viaRest = await client.rest(`${res.path}?${query.toString()}`);
        expect(viaRest.status, label).toBe(400);
        expect(viaTool.isError, label).toBe(true);
        expect(viaTool.data, label).toEqual(viaRest.body);
        stats.siteRefused += 1;
        continue;
      }
      const rows = await comparePages(client, res, args, query, label, stats);
      stats.filtered += 1;
      if (rows.length > 0) stats.nonEmpty += 1;
      // the same rows, from the bootstrap and the contract (independent of the reader)
      const want = expectedRecords(boot, res, { includeDeleted: false, actor })
        .filter((r) => drawn.pred(r))
        .filter((r) => {
          if (!site || !hasSite) return true;
          const column = TABLES[res.entity].siteColumn;
          const value = column === "id" ? r.id : column ? r[column] : undefined;
          return value === site || (res.orgWide === true && value == null);
        });
      if (drawn.desc) want.reverse();
      expect(
        rows.map((r) => r.id),
        label,
      ).toEqual(want.map((r) => r.id));
      // operator isolation on every row any tool listed
      for (const row of rows) {
        expect(operatorSees(actor, person.id, res.path, row), `${label}: ${row.id as string}`).toBe(
          true,
        );
      }
    }
    // an operator's own view of the two kinds the contract is about
    if (isOperatorSomewhere && (res.path === "requests" || res.path === "work-orders")) {
      for (const st of states) {
        const role = roleAt(actor, st.fields.site_id);
        const shown = operatorSees(actor, person.id, res.path, rawRow(st));
        if (role === "operator" && !shown) {
          if (res.path === "requests") stats.operatorHiddenRequests += 1;
          else stats.operatorHiddenWorkOrders += 1;
        }
      }
    }
  }

  // ----- get_record of every id the world has: the REST get -----
  for (const res of API_RESOURCES) {
    for (const st of store.scan(res.entity)) {
      const viaTool = await client.tool("get_record", { resource: res.path, id: st.entity_id });
      const viaRest = await client.rest(`${res.path}/${st.entity_id}`);
      expect(viaTool.isError, `${res.path}/${st.entity_id}`).toBe(viaRest.status !== 200);
      expect(viaTool.data, `${res.path}/${st.entity_id}`).toEqual(viaRest.body);
      stats.gets += 1;
      if (viaRest.status === 200) {
        expect(
          operatorSees(actor, person.id, res.path, viaRest.body.data as Json),
          `get ${res.path}/${st.entity_id}`,
        ).toBe(true);
      }
    }
  }

  // ----- get_part_stock: the stock of the person's own bootstrap -----
  const bootMoves = boot
    .filter((st: EntityState) => st.entity === "inventory_movement")
    .map((st) => rawRow(st) as Json);
  for (const st of store.scan("part")) {
    const viaTool = await client.tool("get_part_stock", { part_id: st.entity_id });
    const viaRest = await client.rest(`parts/${st.entity_id}`);
    stats.stocks += 1;
    if (viaRest.status !== 200) {
      expect(viaTool.isError, st.entity_id).toBe(true);
      expect(viaTool.data, st.entity_id).toEqual(viaRest.body);
      continue;
    }
    stats.stocksFound += 1;
    expect(viaTool.isError, st.entity_id).toBe(false);
    const moves = bootMoves.filter((m) => m.part_id === st.entity_id);
    const byRoom = stockByPart(
      moves.map((m) => ({
        part_id: String(m.part_id),
        storeroom_id: String(m.storeroom_id),
        delta: Number(m.delta),
        retracts: typeof m.retracts === "string" ? m.retracts : null,
        retracted_by: typeof m.retracted_by === "string" ? m.retracted_by : null,
      })),
    );
    const want = byRoom.get(st.entity_id) ?? new Map<string, number>();
    const stock = viaTool.data.stock as Array<{ storeroom_id: string; on_hand: number }>;
    expect(Object.fromEntries(stock.map((x) => [x.storeroom_id, x.on_hand])), st.entity_id).toEqual(
      Object.fromEntries(want),
    );
    expect(viaTool.data.total_on_hand, st.entity_id).toBe(stockOf(byRoom, st.entity_id));
    expect(viaTool.data.complete).toBe(true);
    expect(viaTool.data.part, st.entity_id).toEqual(viaRest.body.data);
  }
}

async function runOne(spec: Spec, stats: Stats): Promise<void> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  try {
    const b = await s.runtime.holdSideEffects(() => build(s, spec));
    await settle(s);
    const withRole = b.people.filter((p) => p.roles.some((r) => r !== null));
    const chosen = [...new Set(spec.checks.map((c) => pickOf(withRole, c)))].filter(
      (p): p is Built["people"][number] => p !== undefined,
    );
    for (const person of chosen) await checkPerson(s, b, spec, person, stats);
  } finally {
    s.destroy();
    servers.splice(servers.indexOf(s), 1);
  }
}

describe("every MCP read tool is the REST answer of the same request (contracts §123.12 (1))", () => {
  it("lists, gets and part stock equal REST and the bootstrap for any person in any plant; an operator is kept from what is not theirs", async () => {
    const stats: Stats = {
      people: 0,
      siteRefused: 0,
      pages: 0,
      filtered: 0,
      nonEmpty: 0,
      gets: 0,
      stocks: 0,
      stocksFound: 0,
      operators: 0,
      operatorHiddenRequests: 0,
      operatorHiddenWorkOrders: 0,
    };
    await fc.assert(
      fc.asyncProperty(specArb, async (spec) => {
        await runOne(spec, stats);
      }),
      { numRuns: 100 },
    );
    // not vacuous: people, many pages and filtered lists with something in them, gets, part stocks,
    // and operators who had another person's request and a work order they are not on to be kept from
    expect(stats.people).toBeGreaterThan(50);
    expect(stats.siteRefused).toBeGreaterThan(0);
    expect(stats.pages).toBeGreaterThan(1000);
    expect(stats.filtered).toBeGreaterThan(500);
    expect(stats.nonEmpty).toBeGreaterThan(100);
    expect(stats.gets).toBeGreaterThan(1000);
    expect(stats.stocksFound).toBeGreaterThan(20);
    expect(stats.operators).toBeGreaterThan(0);
    expect(stats.operatorHiddenRequests).toBeGreaterThan(0);
    expect(stats.operatorHiddenWorkOrders).toBeGreaterThan(0);
  }, 1_800_000);
});
