// Contracts §115.6, the reader as a property. Whatever the plant — two or three sites, people with
// a random role at each, records of every resource (deleted, retracted, org-wide ones among them,
// operators' requests, helpers) — for a person with a role:
//
//  - the union of all pages of an API list (random `limit` 1–7, `include_deleted=true`) is exactly
//    the states of that entity in the `bootstrap` of the person's own paired phone, ids and
//    records (a purchase order with its lines); without `include_deleted` the undeleted subset;
//  - `get` is 200 exactly when the record is in that bootstrap, with that record;
//  - `site_id` keeps exactly the rows of that site (and the org-wide ones of parts and vendors);
//  - changes mode after random writes returns exactly the readable records an accepted entry
//    touched after the token, in order of change, every record that differs from before among them;
//  - operator isolation, by an oracle that knows only the contract and `roleAt(actor, row.site_id)`
//    (never `actor.role`): an operator reads the requests they reported and the work orders they
//    work on at that site and no others — through lists and gets alike.

import { roleAt, TABLES, ulid } from "@lkup/schema";
import { type EntityState, testkit } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { API_RESOURCES, type ApiResource } from "./api-resources.ts";
import { api, listAll, rec, T0, tokenFor } from "./api-testkit.ts";
import {
  type Built,
  bootstrapOf,
  build,
  drawFor,
  expectedRecords,
  ids,
  isDeleted,
  type Json,
  members,
  paramsOf,
  pickOf,
  retractMovement,
  type Spec,
  settle,
  specArb,
} from "./api-world.testkit.ts";
import { rawRow } from "./export.ts";
import type { InstanceWrite } from "./runtime.ts";
import { matrixActor } from "./session-actor.ts";
import { createTestServer, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

interface Stats {
  checked: number;
  hidden: number;
  operators: number;
  /** Requests of another person, and work orders the person is not on, at a site where they are an operator. */
  operatorHiddenRequests: number;
  operatorHiddenWorkOrders: number;
  deleted: number;
  orgWide: number;
  retracted: number;
  changes: number;
  linesDeleted: number;
  /** Contracts §123.5: filtered / searched / ordered lists checked, and what they had to keep apart. */
  filtered: number;
  descending: number;
  searched: number;
  /** A row the person cannot read that the drawn filter would have kept (a probe of the oracle). */
  hiddenMatches: number;
  operatorHiddenMatches: number;
  /** Rows of the cost resources in the bootstrap, retracted ones, and the ones hidden by the money rule. */
  costRows: number;
  costRetracted: number;
  costHidden: number;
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
    for (const person of chosen) await staticChecks(s, b, spec, person, stats);
    const first = chosen[0];
    if (first) await changesCheck(s, b, spec, first, stats);
  } finally {
    s.destroy();
    servers.splice(servers.indexOf(s), 1);
  }
}

/** Lists, pages, site filters, gets and the operator oracles of one person. */
async function staticChecks(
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
  const token = await tokenFor(s, person.id, "read", null);
  const boot = await bootstrapOf(s, person.id);
  stats.checked += 1;

  for (const res of API_RESOURCES) {
    const label = `${res.path} as ${person.id} (${person.roles.join("/")})`;
    // include_deleted=true: every state of the bootstrap
    const all = await listAll(s, token.secret, res.path, { include_deleted: "true" }, spec.limit);
    expect(all.data, label).toEqual(expectedRecords(boot, res, { includeDeleted: true, actor }));
    const total = all.data.length;
    expect(all.pages, `${label} pages`).toBe(Math.max(1, Math.ceil(total / spec.limit)));
    // without it: the undeleted subset
    const live = await listAll(s, token.secret, res.path, {}, spec.limit);
    expect(live.data, `${label} live`).toEqual(
      expectedRecords(boot, res, { includeDeleted: false, actor }),
    );
    // each site, and the org-wide rows with it
    if (TABLES[res.entity].siteColumn !== null) {
      for (const site of b.sites) {
        const one = await listAll(
          s,
          token.secret,
          res.path,
          { site_id: site, include_deleted: "true" },
          spec.limit,
        );
        expect(one.data, `${label} site ${site}`).toEqual(
          expectedRecords(boot, res, { includeDeleted: true, siteId: site, actor }),
        );
      }
    }
    // get: 200 exactly for what the bootstrap holds, with that record
    const visible = new Map(
      expectedRecords(boot, res, { includeDeleted: true, actor }).map((r) => [r.id as string, r]),
    );
    for (const state of store.scan(res.entity)) {
      const got = await api(s, token.secret, `${res.path}/${state.entity_id}?include_deleted=true`);
      const want = visible.get(state.entity_id);
      expect(got.status, `${label} get ${state.entity_id}`).toBe(want ? 200 : 404);
      if (want) expect(got.body.data, `${label} get body`).toEqual(want);
    }
    stats.hidden += [...store.scan(res.entity)].length - visible.size;
    stats.deleted += total - live.data.length;
    if (res.orgWide) stats.orgWide += all.data.filter((r) => r.site_id == null).length;
    if (res.entity === "inventory_movement" || res.entity === "meter_reading") {
      stats.retracted += all.data.filter((r) => r.retracted_by != null).length;
    }
    if (res.money) {
      stats.costRows += all.data.length;
      stats.costRetracted += all.data.filter((r) => r.retracted_by != null).length;
      stats.costHidden += [...store.scan(res.entity)].length - all.data.length;
    }
    if (res.lines) {
      stats.linesDeleted += all.data.reduce(
        (n, r) => n + (r.lines as Json[]).filter(isDeleted).length,
        0,
      );
    }
  }

  // contracts §123.5: filters, `q` and `order`
  await filterChecks(s, token.secret, boot, actor, store, spec, person.id, stats);

  // operator isolation, by the contract and roleAt only (never the actor's highest role)
  const woOracle = [...store.scan("work_order")]
    .filter((st) => {
      const role = roleAt(actor, st.fields.site_id);
      if (role === null) return false;
      const helpers = st.fields.helper_ids;
      return (
        role !== "operator" ||
        st.fields.assignee_id === person.id ||
        (Array.isArray(helpers) && helpers.includes(person.id))
      );
    })
    .map((st) => st.entity_id)
    .sort();
  const reqOracle = [...store.scan("request")]
    .filter((st) => {
      const role = roleAt(actor, st.fields.site_id);
      if (role === null) return false;
      return role !== "operator" || st.fields.reporter_id === person.id;
    })
    .map((st) => st.entity_id)
    .sort();
  const gotWo = ids(
    (await listAll(s, token.secret, "work-orders", { include_deleted: "true" }, spec.limit)).data,
  );
  const gotReq = ids(
    (await listAll(s, token.secret, "requests", { include_deleted: "true" }, spec.limit)).data,
  );
  expect(gotWo, `work orders of ${person.id}`).toEqual(woOracle);
  expect(gotReq, `requests of ${person.id}`).toEqual(reqOracle);
  if (b.sites.some((site) => roleAt(actor, site) === "operator")) stats.operators += 1;
  await isolationByRow(s, token.secret, store, actor, person.id, stats);
}

/**
 * Filters, `q` and `order` (contracts §123.5): for each drawn query the union of the pages equals an
 * independent filter of the bootstrap's rows (ascending, or reversed for `desc`), whatever the
 * person cannot read being kept out. The values and the text are drawn from ALL the entity's states,
 * so a filter that only a hidden row matches is tried — and, row by row from the contract and
 * `roleAt` alone, no list of an operator holds another's request or a work order they are not on.
 */
async function filterChecks(
  s: TestServer,
  secret: string,
  boot: EntityState[],
  actor: ReturnType<typeof matrixActor>,
  store: TestServer["runtime"]["authority"]["store"],
  spec: Spec,
  personId: string,
  stats: Stats,
): Promise<void> {
  for (const res of API_RESOURCES) {
    if (!res.filters && !res.search) continue;
    const states = [...store.scan(res.entity)];
    const visible = expectedRecords(boot, res, { includeDeleted: true, actor });
    const seen = new Set(visible.map((r) => r.id as string));
    for (const d of spec.draws) {
      const drawn = drawFor(res, states, d);
      const includeDeleted = d.pick % 2 === 0;
      const want = expectedRecords(boot, res, { includeDeleted, actor }).filter(drawn.pred);
      if (drawn.desc) want.reverse();
      const got = await listAll(
        s,
        secret,
        res.path,
        { ...paramsOf(drawn), ...(includeDeleted ? { include_deleted: "true" } : {}) },
        spec.limit,
      );
      const label = `${res.path} ${JSON.stringify(paramsOf(drawn))} as ${personId}`;
      expect(got.data, label).toEqual(want);
      stats.filtered += 1;
      if (drawn.desc) stats.descending += 1;
      if (drawn.q !== null) stats.searched += 1;
      for (const st of states) {
        if (seen.has(st.entity_id) || !drawn.pred(rawRow(st))) continue;
        stats.hiddenMatches += 1;
        if (roleAt(actor, st.fields.site_id) === "operator") stats.operatorHiddenMatches += 1;
      }
      // the isolation oracle again, on the filtered rows: the role at the row's own site and the
      // row's own fields, nothing else
      if (res.path === "work-orders" || res.path === "requests") {
        for (const row of got.data) {
          const role = roleAt(actor, row.site_id as string);
          expect(role, `${label}: a row of a site without a role`).not.toBeNull();
          if (role !== "operator") continue;
          const helpers = row.helper_ids;
          const mine =
            res.path === "requests"
              ? row.reporter_id === personId
              : row.assignee_id === personId ||
                (Array.isArray(helpers) && helpers.includes(personId));
          expect(mine, `${label}: an operator was given ${row.id as string}`).toBe(true);
        }
      }
    }
  }
}

/**
 * Operator isolation row by row and through `get`, by an oracle written from the contract alone
 * (review of §115, finding 8) — it shares nothing with the reader or with the read predicate: the
 * person's role at the ROW'S site (`roleAt`), and the row's own fields. Somebody with no role at
 * the site reads nothing there; an operator reads the requests they reported and the work orders
 * they are the assignee or a helper of, at that site, and no others; anybody else with a role
 * there reads every one. A row that should be hidden is `404` on `get` (no oracle for its
 * existence), one that should be shown is `200`. Counts the hidden rows an operator had, so the
 * property cannot pass without ever having had something to hide.
 */
async function isolationByRow(
  s: TestServer,
  secret: string,
  store: TestServer["runtime"]["authority"]["store"],
  actor: ReturnType<typeof matrixActor>,
  personId: string,
  stats: Stats,
): Promise<void> {
  const mine = (entity: "work_order" | "request", fields: Record<string, unknown>): boolean => {
    if (entity === "request") return fields.reporter_id === personId;
    const helpers = fields.helper_ids;
    return (
      fields.assignee_id === personId || (Array.isArray(helpers) && helpers.includes(personId))
    );
  };
  for (const [entity, path] of [
    ["work_order", "work-orders"],
    ["request", "requests"],
  ] as const) {
    for (const st of store.scan(entity)) {
      const role = roleAt(actor, st.fields.site_id);
      const shown = role !== null && (role !== "operator" || mine(entity, st.fields));
      const got = await api(s, secret, `${path}/${st.entity_id}?include_deleted=true`);
      expect(got.status, `${path}/${st.entity_id} for ${personId} as ${role}`).toBe(
        shown ? 200 : 404,
      );
      if (role === "operator" && !shown) {
        if (entity === "request") stats.operatorHiddenRequests += 1;
        else stats.operatorHiddenWorkOrders += 1;
      }
    }
  }
}

/** Changes mode after random writes: the readable records touched after the token, in order. */
async function changesCheck(
  s: TestServer,
  b: Built,
  spec: Spec,
  person: Built["people"][number],
  stats: Stats,
): Promise<void> {
  const token = await tokenFor(s, person.id, "read", null);
  const boot = await bootstrapOf(s, person.id);
  const ctx = s.runtime.authority.getActor(person.id);
  if (!ctx) return;
  const actor = matrixActor(ctx);
  const since = s.runtime.authority.seq_high;
  const before = new Map<string, Map<string, Json>>();
  for (const res of API_RESOURCES) {
    before.set(
      res.path,
      new Map(
        expectedRecords(boot, res, { includeDeleted: true, actor }).map((r) => [r.id as string, r]),
      ),
    );
  }
  const first = await api(s, token.secret, "work-orders?limit=1");
  const sinceToken = first.body.sync_token as string;
  expect(sinceToken).toBe(`${s.runtime.epoch}.${since}`);
  const accepted = await s.runtime.holdSideEffects(() => writesPhase(s, b, spec));
  await settle(s);
  const afterBoot = await bootstrapOf(s, person.id);
  for (const res of API_RESOURCES) {
    const label = `changes ${res.path} as ${person.id}`;
    const got = await listAll(s, token.secret, res.path, { changed_since: sinceToken }, spec.limit);
    const now = new Map(
      expectedRecords(afterBoot, res, { includeDeleted: true, actor }).map((r) => [
        r.id as string,
        r,
      ]),
    );
    const touched = touchedAfter(s, res, since);
    const want = [...touched.entries()]
      .filter(([id]) => now.has(id))
      .sort((x, y) => x[1] - y[1] || (x[0] < y[0] ? -1 : 1))
      .map(([id]) => now.get(id) as Json);
    expect(ids(got.data), label).toEqual(ids(want));
    expect(got.data, `${label} records`).toEqual(want);
    // contracts §123.5: the same listing filtered is the same records filtered
    const draw = spec.draws[0];
    if (draw && (res.filters || res.search)) {
      const drawn = drawFor(res, [...s.runtime.authority.store.scan(res.entity)], {
        ...draw,
        desc: false,
      });
      const narrowed = await listAll(
        s,
        token.secret,
        res.path,
        { changed_since: sinceToken, ...paramsOf(drawn) },
        spec.limit,
      );
      expect(narrowed.data, `${label} filtered ${JSON.stringify(paramsOf(drawn))}`).toEqual(
        want.filter(drawn.pred),
      );
    }
    // independent of the log: everything that differs from before, and every accepted write of
    // this test that the person can read, is in the answer
    const listed = new Set(ids(got.data));
    for (const [id, record] of now) {
      const old = before.get(res.path)?.get(id);
      if (!old || JSON.stringify(old) !== JSON.stringify(record)) {
        expect(listed.has(id), `${label}: ${id} changed but is not listed`).toBe(true);
      }
    }
    for (const w of accepted) {
      if (w.entity === res.entity && now.has(w.entity_id)) {
        expect(listed.has(w.entity_id), `${label}: ${w.entity_id} was written`).toBe(true);
      }
    }
    stats.changes += got.data.length;
  }
}

/** The ids an accepted entry after `since` touched, each with its last such seq (the model). */
function touchedAfter(s: TestServer, res: ApiResource, since: number): Map<string, number> {
  const out = new Map<string, number>();
  const store = s.runtime.authority.store;
  for (const { op } of s.runtime.authority.log) {
    if (op.server_seq <= since || op.result.status !== "accepted") continue;
    if (op.entity === res.entity) {
      out.set(op.entity_id, op.server_seq);
      if (op.kind === "retract" && typeof op.payload.retracts === "string") {
        out.set(op.payload.retracts, op.server_seq);
      }
    } else if (res.lines && op.entity === res.lines.entity) {
      const line = store.get(op.entity, op.entity_id);
      const po = line?.fields[res.lines.parent];
      if (typeof po === "string") out.set(po, op.server_seq);
    }
  }
  return out;
}

/** Random writes after the token; returns the ones the engine accepted. */
async function writesPhase(s: TestServer, b: Built, spec: Spec): Promise<InstanceWrite[]> {
  const done: InstanceWrite[] = [];
  const store = s.runtime.authority.store;
  for (const w of spec.writes) {
    const at = s.clock.now();
    const writes: InstanceWrite[] = [];
    switch (w.t) {
      case "update": {
        const target = pickOf(b.editable, w.pick);
        if (target) {
          writes.push(rec(target[0], { [target[2]]: `u${w.pick}` }, at, "update", target[1]));
        }
        break;
      }
      case "delete": {
        const target = pickOf(b.editable, w.pick);
        if (target) writes.push(rec(target[0], {}, at, "delete", target[1]));
        break;
      }
      case "wo": {
        const k = w.site % b.sites.length;
        const cands = members(b, k);
        const assignee = pickOf(cands, w.assignee);
        writes.push(
          rec(
            "work_order",
            {
              site_id: b.sites[k],
              title: `w${w.site}`,
              ...(assignee ? { assignee_id: assignee } : {}),
            },
            at,
          ),
        );
        break;
      }
      case "request": {
        const k = w.site % b.sites.length;
        const reporter = pickOf(members(b, k), w.reporter);
        writes.push(
          rec(
            "request",
            {
              site_id: b.sites[k],
              title: `r${w.site}`,
              ...(reporter ? { reporter_id: reporter } : {}),
            },
            at,
          ),
        );
        break;
      }
      case "reading": {
        const target = pickOf(b.readings, w.pick);
        if (target) {
          const last = [...store.scan("meter_reading")]
            .filter((r) => r.fields.meter_id === target.meter)
            .reduce((m, r) => Math.max(m, Number(r.fields.value)), 0);
          writes.push(
            rec(
              "meter_reading",
              {
                site_id: target.site,
                meter_id: target.meter,
                value: last + 1,
                read_at: at,
                by: b.people[0]?.id,
              },
              at,
              "append",
            ),
          );
        }
        break;
      }
      case "retract": {
        const id = pickOf(b.movements, w.pick);
        const k = id
          ? b.sites.indexOf(String(store.get("inventory_movement", id)?.fields.site_id))
          : -1;
        if (id && k >= 0) writes.push(retractMovement(b, k, id, at));
        break;
      }
      case "line": {
        const po = pickOf(b.pos, w.pick);
        if (po) {
          const part = rec("part", { site_id: po.site, name: `lp${w.pick}` }, at);
          const line = rec(
            "purchase_order_line",
            {
              site_id: po.site,
              purchase_order_id: po.id,
              part_id: part.entity_id,
              storeroom_id: po.room,
              qty: 1,
            },
            at,
          );
          po.lines.push(line.entity_id);
          writes.push(part, line);
        }
        break;
      }
      case "lineDelete": {
        const po = pickOf(b.pos, w.pick);
        const line = po ? pickOf(po.lines, w.pick) : undefined;
        if (line) writes.push(rec("purchase_order_line", {}, at, "delete", line));
        break;
      }
    }
    if (writes.length === 0) continue;
    const withIds = writes.map((write) => ({ ...write, op_id: ulid(at) }));
    const res = await s.runtime.instanceOps(withIds);
    // a refused write (a deleted record edited again, a line deleted twice) is logged as rejected
    // and touches nothing
    const ok = new Set(res.accepted);
    for (const write of withIds) if (ok.has(write.op_id)) done.push(write);
    s.clock.advance(1);
  }
  return done;
}

describe("the REST API v1 reader is the person's bootstrap (contracts §115.6)", () => {
  it("lists, gets, site filters, changes and operator isolation agree with the bootstrap in any plant", async () => {
    const stats: Stats = {
      checked: 0,
      hidden: 0,
      operators: 0,
      operatorHiddenRequests: 0,
      operatorHiddenWorkOrders: 0,
      deleted: 0,
      orgWide: 0,
      retracted: 0,
      changes: 0,
      linesDeleted: 0,
      filtered: 0,
      descending: 0,
      searched: 0,
      hiddenMatches: 0,
      operatorHiddenMatches: 0,
      costRows: 0,
      costRetracted: 0,
      costHidden: 0,
    };
    await fc.assert(
      fc.asyncProperty(specArb, async (spec) => {
        await runOne(spec, stats);
      }),
      { numRuns: 100 },
    );
    // the property is not vacuous: over the runs it saw people, hidden records, operators,
    // deleted and retracted rows, org-wide rows, deleted lines and changes
    expect(stats.checked).toBeGreaterThan(50);
    expect(stats.hidden).toBeGreaterThan(0);
    expect(stats.operators).toBeGreaterThan(0);
    // an operator had another person's request and a work order they are not on to be kept from
    expect(stats.operatorHiddenRequests).toBeGreaterThan(0);
    expect(stats.operatorHiddenWorkOrders).toBeGreaterThan(0);
    expect(stats.deleted).toBeGreaterThan(0);
    expect(stats.orgWide).toBeGreaterThan(0);
    expect(stats.retracted).toBeGreaterThan(0);
    expect(stats.linesDeleted).toBeGreaterThan(0);
    expect(stats.changes).toBeGreaterThan(0);
    // contracts §123.5: filters, text and order were tried, some of them on text and values that
    // only a row the person cannot read has (an operator's among them); the cost resources had
    // retracted rows and rows the money rule keeps from a person who can read the work order
    expect(stats.filtered).toBeGreaterThan(100);
    expect(stats.descending).toBeGreaterThan(0);
    expect(stats.searched).toBeGreaterThan(0);
    expect(stats.hiddenMatches).toBeGreaterThan(0);
    expect(stats.operatorHiddenMatches).toBeGreaterThan(0);
    expect(stats.costRows).toBeGreaterThan(0);
    expect(stats.costRetracted).toBeGreaterThan(0);
    expect(stats.costHidden).toBeGreaterThan(0);
  }, 900_000);
});
