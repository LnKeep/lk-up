// Property tests of the change log (contracts §117, CLAUDE.md: a change to what the sync core
// writes has a property test). Part 1, pure: a random history of work orders, links, hours and
// comments from three nodes with interleaved clocks — writes that lose LWW, refused ops, deletes
// and restores, short and long texts — goes through a real authority whose commit hook does what
// the runtime's `persist()` does; the lines written live must be the lines `changeRowsFromLog`
// rebuilds from the log. The server half (the table, restarts, retention, restores) follows in
// the same file.

import { type AcceptedOp, mulberry32, type Op, schemaRegistry, testkit } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/open.ts";
import { type ChangeLogRow, type ChangeRow, changeRowsFromLog } from "./change-log.ts";
import { type LiveWorld, liveWorld } from "./change-log-testkit.ts";
import { Projection } from "./persist.ts";
import { serverPolicies } from "./policies.ts";
import { DAY_MS } from "./retention.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

const PROPERTY_TIMEOUT_MS = 120_000;
const { SITE_1, T0 } = testkit;

type Step =
  | { t: "wo"; by: number }
  | { t: "edit"; wo: number; by: number; f: "priority" | "title" | "description"; v: number }
  | { t: "status"; wo: number; by: number; to: number; ok: boolean }
  | { t: "delete"; wo: number }
  | { t: "comment"; wo: number; by: number; n: number }
  | { t: "hours"; wo: number; minutes: number; retract: "none" | "tombstone" | "correct" }
  | { t: "link"; pinned: boolean }
  | { t: "link_delete"; link: number }
  | { t: "link_restore"; link: number; pinned: boolean }
  | { t: "operator_edit"; wo: number };

const arbStep: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ t: fc.constant("wo" as const), by: fc.nat(2) }),
  fc.record({
    t: fc.constant("edit" as const),
    wo: fc.nat(9),
    by: fc.nat(2),
    f: fc.constantFrom("priority" as const, "title" as const, "description" as const),
    v: fc.nat(5),
  }),
  fc.record({
    t: fc.constant("status" as const),
    wo: fc.nat(9),
    by: fc.nat(1),
    to: fc.nat(4),
    ok: fc.boolean(),
  }),
  fc.record({ t: fc.constant("delete" as const), wo: fc.nat(9) }),
  fc.record({ t: fc.constant("comment" as const), wo: fc.nat(9), by: fc.nat(1), n: fc.nat(3) }),
  fc.record({
    t: fc.constant("hours" as const),
    wo: fc.nat(9),
    minutes: fc.integer({ min: 1, max: 600 }),
    retract: fc.constantFrom("none" as const, "tombstone" as const, "correct" as const),
  }),
  fc.record({ t: fc.constant("link" as const), pinned: fc.boolean() }),
  fc.record({ t: fc.constant("link_delete" as const), link: fc.nat(4) }),
  fc.record({ t: fc.constant("link_restore" as const), link: fc.nat(4), pinned: fc.boolean() }),
  fc.record({ t: fc.constant("operator_edit" as const), wo: fc.nat(9) }),
);

/**
 * Every program starts with these four rounds (play() pushes three steps at a time), so each case
 * the property is about — a long text, a delete, a restore, a cancelled hour, a refused op — is in
 * every run; the random steps after them mix the rest.
 */
const PREFIX: readonly Step[] = [
  { t: "wo", by: 0 },
  { t: "wo", by: 1 },
  { t: "link", pinned: false },
  { t: "edit", wo: 0, by: 0, f: "priority", v: 2 },
  { t: "edit", wo: 0, by: 0, f: "description", v: 4 },
  { t: "link_delete", link: 0 },
  { t: "link_restore", link: 0, pinned: true },
  { t: "hours", wo: 0, minutes: 30, retract: "correct" },
  { t: "operator_edit", wo: 0 },
  { t: "delete", wo: 1 },
  { t: "status", wo: 0, by: 1, to: 1, ok: true },
  { t: "comment", wo: 0, by: 0, n: 2 },
];

/** A text of `v` kind: short, near the 256 line, long, and the same long text with one letter off. */
function textOf(v: number, field: "title" | "description"): string {
  const base = field === "title" ? "Pump" : "Pump leaks at the seal";
  const lengths = [4, 120, 254, 255, 600, 600];
  const n = lengths[v % lengths.length] ?? 4;
  const filler = "x".repeat(Math.max(0, n - base.length));
  const text = `${base}${filler}`.slice(0, field === "title" ? 200 : n);
  return v === 5 ? `${text.slice(0, -1)}y` : text;
}

const PRIORITIES = ["low", "medium", "high", "critical"] as const;
const STATUSES = ["open", "in_progress", "on_hold", "done", "closed"] as const;

interface Run {
  w: LiveWorld;
  nodes: testkit.TestNode[];
  wos: string[];
  links: Array<{ id: string; asset: string }>;
  statusOf: Map<string, string>;
  /** Ops signed in this round, pushed after the round in a random order. */
  pending: Array<{ node: testkit.TestNode; op: Op }>;
}

async function perform(run: Run, step: Step): Promise<void> {
  const { w, nodes, wos } = run;
  const [manager, technician] = nodes;
  if (!manager || !technician) throw new Error("nodes");
  const stage = async (node: testkit.TestNode, op: Op): Promise<void> => {
    run.pending.push({ node, op });
  };
  const at = (list: readonly string[], n: number): string | undefined =>
    list.length === 0 ? undefined : list[n % list.length];
  switch (step.t) {
    case "wo": {
      const by = nodes[step.by % 2] ?? manager;
      const id = by.newId();
      run.wos.push(id);
      run.statusOf.set(id, "open");
      await stage(
        by,
        await by.op("work_order", id, "create", {
          title: `Job ${wos.length}`,
          status: "open",
          priority: "medium",
          site_id: SITE_1,
        }),
      );
      return;
    }
    case "edit": {
      const id = at(wos, step.wo);
      if (!id) return;
      const by = nodes[step.by % 3] ?? manager;
      const payload =
        step.f === "priority"
          ? { priority: PRIORITIES[step.v % PRIORITIES.length] }
          : { [step.f]: textOf(step.v, step.f) };
      await stage(by, await by.op("work_order", id, "update", payload));
      return;
    }
    case "status": {
      const id = at(wos, step.wo);
      if (!id) return;
      const by = nodes[step.by % 2] ?? manager;
      const from = run.statusOf.get(id) ?? "open";
      const to = STATUSES[step.to % STATUSES.length] ?? "open";
      if (step.ok) run.statusOf.set(id, to);
      const update: Record<string, unknown> = { status: to };
      if (to === "on_hold") update.hold_reason = "waiting_parts";
      else if (from === "on_hold") update.hold_reason = null;
      await stage(by, await by.op("work_order", id, "update", update));
      await stage(
        by,
        await by.op("wo_status_transition", by.newId(), "append", {
          work_order_id: id,
          from_status: from,
          to_status: to,
          reason: to === "on_hold" ? "waiting_parts" : null,
        }),
      );
      return;
    }
    case "delete": {
      const id = at(wos, step.wo);
      if (!id) return;
      await stage(manager, await manager.op("work_order", id, "delete", {}));
      return;
    }
    case "comment": {
      const id = at(wos, step.wo);
      if (!id) return;
      const by = nodes[step.by % 2] ?? manager;
      await stage(
        by,
        await by.op("comment", by.newId(), "append", {
          entity: "work_order",
          entity_id: id,
          body: "c".repeat(1 + step.n * 150),
        }),
      );
      return;
    }
    case "hours": {
      const id = at(wos, step.wo);
      if (!id) return;
      const entry = manager.newId();
      const row = {
        site_id: SITE_1,
        work_order_id: id,
        person_id: technician.actor.actor_id,
        minutes: step.minutes,
        rate_at: 30,
        worked_on: T0,
      };
      await stage(manager, await manager.op("labor_entry", entry, "append", row));
      if (step.retract !== "none") {
        const minutes = step.retract === "correct" ? step.minutes + 5 : step.minutes;
        await stage(
          manager,
          await manager.op("labor_entry", manager.newId(), "retract", {
            ...row,
            minutes,
            retracts: entry,
          }),
        );
      }
      return;
    }
    case "link": {
      const asset = manager.newId();
      const doc = manager.newId();
      const link = manager.newId();
      run.links.push({ id: link, asset });
      await stage(
        manager,
        await manager.op("asset", asset, "create", { site_id: SITE_1, name: "A" }),
      );
      await stage(
        manager,
        await manager.op("document", doc, "create", {
          site_id: SITE_1,
          title: "Manual",
          kind: "manual",
        }),
      );
      await stage(
        manager,
        await manager.op("document_link", link, "create", {
          site_id: SITE_1,
          document_id: doc,
          entity: "asset",
          entity_id: asset,
          pinned: step.pinned,
        }),
      );
      return;
    }
    case "link_delete": {
      const link = run.links[step.link % Math.max(1, run.links.length)];
      if (!link) return;
      await stage(manager, await manager.op("document_link", link.id, "delete", {}));
      return;
    }
    case "link_restore": {
      const link = run.links[step.link % Math.max(1, run.links.length)];
      if (!link) return;
      await stage(
        manager,
        await manager.op("document_link", link.id, "update", {
          deleted_at: null,
          deleted_by: null,
          pinned: step.pinned,
        }),
      );
      return;
    }
    case "operator_edit": {
      const id = at(wos, step.wo);
      if (!id) return;
      await stage(w.operator, await w.operator.op("work_order", id, "update", { priority: "low" }));
      return;
    }
  }
}

/** Plays a program: steps in rounds of three, each round's ops pushed in a seeded random order. */
async function play(seed: number, steps: readonly Step[]): Promise<Run> {
  const w = await liveWorld(seed);
  const nodes = [w.manager, w.technician, w.operator];
  const rng = mulberry32(seed + 5);
  const run: Run = { w, nodes, wos: [], links: [], statusOf: new Map(), pending: [] };
  for (let i = 0; i < steps.length; i += 3) {
    for (const step of steps.slice(i, i + 3)) {
      await perform(run, step);
      // Each op gets its own HLC from its node; the nodes' clocks move a little apart.
      w.clock.advance(1 + Math.floor(rng.next() * 40));
    }
    // Push in a random order: an op signed later may reach the authority first and the earlier one
    // then loses LWW on a field (or a transition no longer fits its status change).
    const order = run.pending.splice(0);
    for (let j = order.length - 1; j > 0; j--) {
      const k = Math.floor(rng.next() * (j + 1));
      const a = order[j];
      const b = order[k];
      if (a && b) {
        order[j] = b;
        order[k] = a;
      }
    }
    for (const { node, op } of order) await w.authority.push([op], { node_id: node.node_id });
    w.clock.advance(1000);
  }
  return run;
}

function rebuilt(w: LiveWorld) {
  return changeRowsFromLog({
    policies: schemaRegistry(),
    chain: w.authority.epochs,
    floors: new Map(),
    ops: w.authority.log.map((e) => e.op),
    receivedAt: (op: AcceptedOp) => w.receivedAt.get(op.op_id) ?? Number.NaN,
    nodeKind: w.nodeKind,
  });
}

describe("change log properties, pure (contracts §117.8)", () => {
  it(
    "the lines written live equal the lines rebuilt from the log, whatever won, lost or was refused",
    async () => {
      const seen = {
        updates: 0,
        lost: 0,
        refused: 0,
        creates: 0,
        deletes: 0,
        restores: 0,
        long: 0,
      };
      await fc.assert(
        fc.asyncProperty(
          fc.array(arbStep, { minLength: 0, maxLength: 36 }),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (steps, seed) => {
            const run = await play(seed, [...PREFIX, ...steps]);
            const { w } = run;
            expect(rebuilt(w)).toEqual(w.live);
            // Sanity of the generator: the log has what the property is about.
            const lines = new Set(w.live.map((r) => `${r.epoch_id}/${r.server_seq}`));
            for (const { op } of w.authority.log) {
              const has = lines.has(`${op.epoch_id}/${op.server_seq}`);
              if (op.result.status === "rejected") {
                expect(has).toBe(false);
                seen.refused += 1;
              } else if (op.kind === "update" && !has) seen.lost += 1;
              else if (op.kind === "update") seen.updates += 1;
            }
            for (const r of w.live) {
              if (r.kind === "create") seen.creates += 1;
              if (r.kind === "delete") seen.deletes += 1;
              if (r.kind === "restore") seen.restores += 1;
              if (r.fields?.includes("$long")) seen.long += 1;
            }
          },
        ),
        { numRuns: 40 },
      );
      // Over all runs the generator reached every case the property talks about.
      expect(seen.updates).toBeGreaterThan(0);
      expect(seen.lost).toBeGreaterThan(0);
      expect(seen.refused).toBeGreaterThan(0);
      expect(seen.creates).toBeGreaterThan(0);
      expect(seen.deletes).toBeGreaterThan(0);
      expect(seen.restores).toBeGreaterThan(0);
      expect(seen.long).toBeGreaterThan(0);
    },
    PROPERTY_TIMEOUT_MS,
  );
});

// ----- part 2: the server (SQLite) -------------------------------------------------------------

type SStep =
  | { t: "wo"; c: number }
  | { t: "edit"; wo: number; c: number; f: "priority" | "title" | "description"; v: number }
  | { t: "delete"; wo: number; c: number }
  | { t: "comment"; wo: number; c: number; n: number }
  | { t: "hours"; wo: number; c: number; minutes: number; retract: boolean };

const arbSStep: fc.Arbitrary<SStep> = fc.oneof(
  fc.record({ t: fc.constant("wo" as const), c: fc.nat(1) }),
  fc.record({
    t: fc.constant("edit" as const),
    wo: fc.nat(9),
    c: fc.nat(1),
    f: fc.constantFrom("priority" as const, "title" as const, "description" as const),
    v: fc.nat(5),
  }),
  fc.record({ t: fc.constant("delete" as const), wo: fc.nat(9), c: fc.nat(1) }),
  fc.record({ t: fc.constant("comment" as const), wo: fc.nat(9), c: fc.nat(1), n: fc.nat(3) }),
  fc.record({
    t: fc.constant("hours" as const),
    wo: fc.nat(9),
    c: fc.nat(1),
    minutes: fc.integer({ min: 1, max: 600 }),
    retract: fc.boolean(),
  }),
);

interface SWorld {
  s: TestServer;
  clients: [TestClient, TestClient];
  wos: string[];
}

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

async function sWorld(): Promise<SWorld> {
  const s = await createTestServer();
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const mia = await pairClient(s, (await inviteFor(admin, "Mia", "manager")).code);
  await admin.sync();
  await mia.sync();
  return { s, clients: [admin, mia], wos: [] };
}

/** Plays steps in rounds of three; both clients sync after each round, in a seeded order. */
async function sPlay(
  w: SWorld,
  steps: readonly SStep[],
  seed: number,
  only?: number,
): Promise<void> {
  const { s, clients } = w;
  const rng = mulberry32(seed);
  for (let i = 0; i < steps.length; i += 3) {
    const created: string[] = [];
    for (const step of steps.slice(i, i + 3)) {
      const client = clients[only ?? step.c % 2];
      if (!client) continue;
      const wo = step.t === "wo" ? undefined : w.wos[step.wo % Math.max(1, w.wos.length)];
      const now = s.clock.now();
      if (step.t === "wo") {
        const op = await client.node.localWrite({
          entity: "work_order",
          kind: "create",
          payload: woPayload(mainSiteId(s), now, { title: `Job ${w.wos.length + created.length}` }),
        });
        created.push(op.entity_id);
      } else if (wo === undefined) {
      } else if (step.t === "edit") {
        await client.node.localWrite({
          entity: "work_order",
          entity_id: wo,
          kind: "update",
          payload:
            step.f === "priority"
              ? { priority: PRIORITIES[step.v % PRIORITIES.length] }
              : { [step.f]: textOf(step.v, step.f) },
        });
      } else if (step.t === "delete") {
        await client.node.localWrite({
          entity: "work_order",
          entity_id: wo,
          kind: "delete",
          payload: {},
        });
      } else if (step.t === "comment") {
        await client.node.localWrite({
          entity: "comment",
          kind: "append",
          payload: { entity: "work_order", entity_id: wo, body: "c".repeat(1 + step.n * 150) },
        });
      } else {
        const entry = await client.node.localWrite({
          entity: "labor_entry",
          kind: "append",
          payload: {
            site_id: mainSiteId(s),
            work_order_id: wo,
            person_id: client.person_id,
            minutes: step.minutes,
            rate_at: 30,
            worked_on: now,
          },
        });
        if (step.retract) {
          await client.node.localWrite({
            entity: "labor_entry",
            kind: "retract",
            payload: { retracts: entry.entity_id, minutes: step.minutes + 1 },
          });
        }
      }
    }
    const order = rng.next() < 0.5 ? clients : ([clients[1], clients[0]] as const);
    for (const c of order) await c.sync();
    for (const c of order) await c.sync();
    w.wos.push(...created);
    s.clock.advance(1000);
  }
}

const dropId = ({ id: _id, ...row }: ChangeLogRow): ChangeRow => row;

function tableRows(s: TestServer): ChangeRow[] {
  return s.runtime.db.all<ChangeLogRow>("SELECT * FROM change_log ORDER BY id").map(dropId);
}

/** What `changeRowsFromLog` makes of the floors and ops the database holds right now. */
function rebuiltRows(s: TestServer): ChangeRow[] {
  const db = s.runtime.db;
  const projection = new Projection(db);
  const received = new Map(
    db
      .all<{ op_id: string; received_at: number }>("SELECT op_id, received_at FROM ops")
      .map((r) => [r.op_id, r.received_at]),
  );
  return changeRowsFromLog({
    policies: serverPolicies().policies,
    chain: s.runtime.epochs,
    floors: projection.loadFloors(),
    ops: projection.loadOps(),
    receivedAt: (op) => received.get(op.op_id) ?? Number.NaN,
    nodeKind: (op) => s.runtime.changeLog.nodeKind(op),
  });
}

/** Per record, its lines in order as the brief compares them: kind, fields, actor, device time. */
function byRecord(rows: readonly ChangeRow[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const r of rows) {
    const key = `${r.entity}/${r.entity_id}`;
    const list = out[key] ?? [];
    list.push([r.kind, r.fields, r.actor_id, r.at]);
    out[key] = list;
  }
  return out;
}

function nothingTwice(rows: readonly ChangeRow[]): void {
  expect(new Set(rows.map((r) => `${r.epoch_id}/${r.server_seq}`)).size).toBe(rows.length);
}

describe("change log properties, server (contracts §117.5, 117.7, 117.8)", () => {
  it(
    "the table equals the rebuilt lines, a restart adds nothing, retention leaves it, an emptied table is backfilled to the same lines",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(arbSStep, { minLength: 4, maxLength: 24 }),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (steps, seed) => {
            const w = await sWorld();
            await sPlay(w, steps, seed);
            let s = w.s;
            const rows = tableRows(s);
            expect(rows.length).toBeGreaterThan(0);
            expect(rows).toEqual(rebuiltRows(s));
            expect(s.runtime.changeLog.since()).toBeNull();

            // A restart replays the log and writes nothing.
            s.runtime.journal.exportNow();
            s = await s.reopen();
            servers.push(s);
            expect(tableRows(s)).toEqual(rows);

            // Emptied, with the marker dropped: the next start fills it again with the same lines.
            s.runtime.db.run("DELETE FROM change_log");
            s.runtime.db.run("DELETE FROM meta WHERE key = 'change_log_since'");
            s = await s.reopen();
            servers.push(s);
            expect(tableRows(s)).toEqual(rows);
            expect(s.logs).toContain(`change log: ${rows.length} lines backfilled`);
            expect(s.runtime.changeLog.since()).toBeNull();

            // Retention past a floor prunes the ops and leaves the history alone.
            s.runtime.journal.exportNow();
            s.clock.advance(181 * DAY_MS);
            const opsBefore = s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM ops")?.n;
            expect(s.runtime.retention.runNow().ops_pruned).toBeGreaterThan(0);
            expect(
              s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM ops")?.n,
            ).toBeLessThan(opsBefore ?? 0);
            expect(tableRows(s)).toEqual(rows);
            s = await s.reopen();
            servers.push(s);
            expect(tableRows(s)).toEqual(rows);

            // With a floor on file, the backfill covers what the log still holds and says from when.
            s.runtime.db.run("DELETE FROM change_log");
            s.runtime.db.run("DELETE FROM meta WHERE key = 'change_log_since'");
            s = await s.reopen();
            servers.push(s);
            expect(tableRows(s)).toEqual(rebuiltRows(s));
            expect(s.runtime.changeLog.since()).toBe(s.clock.now());
          },
        ),
        { numRuns: 10 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "after a restore — with the journal, with a device's recover, from a snapshot made before the table — every record has the lines it had and none is written twice",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(arbSStep, { minLength: 4, maxLength: 12 }),
          fc.array(arbSStep, { minLength: 3, maxLength: 12 }),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (head, tail, seed) => {
            for (const flavor of ["journal", "recover", "premigration"] as const) {
              const w = await sWorld();
              await sPlay(w, head, seed);
              const { s } = w;
              const snap = s.runtime.snapshot();
              const atSnapshot = tableRows(s).length;
              if (flavor === "premigration") {
                // A snapshot taken by the build before this migration: no table, no marker. The
                // later migration that adds the rule columns to the table (contracts §119.16) was
                // not applied yet either, and with it go the tables it made.
                const old = await openDatabase(snap.file);
                old.exec("DROP TABLE change_log");
                for (const table of ["automation_rule", "automation_run", "automation_timer"]) {
                  old.exec(`DROP TABLE ${table}`);
                }
                // The migration after those two adds a column to `downtime_event` and two more to the
                // table (contracts §147): it goes back too, or it would not run again on the new table.
                old.exec("ALTER TABLE downtime_event DROP COLUMN source");
                old.run("DELETE FROM meta WHERE key = 'change_log_since'");
                old.run("DELETE FROM schema_migrations WHERE id LIKE '%\\_change_log' ESCAPE '\\'");
                old.run(
                  "DELETE FROM schema_migrations WHERE id LIKE '%\\_automations' ESCAPE '\\'",
                );
                old.run(
                  "DELETE FROM schema_migrations WHERE id LIKE '%\\_downtime_source' ESCAPE '\\'",
                );
                old.close();
              }
              // A device that brings the tail back alone is the one that wrote it.
              await sPlay(w, tail, seed + 1, flavor === "recover" ? 0 : undefined);
              s.runtime.journal.exportNow();
              const before = tableRows(s);
              const res = await s.runtime.restore({
                file: snap.file,
                journal: flavor !== "recover",
              });
              if ("ok" in res) throw new Error(res.error);
              if (flavor === "recover") {
                // The first device's next sync finds the epoch changed and recovers its ops.
                const out = await w.clients[0].sync();
                if (before.length > atSnapshot) expect(out.recovered?.restored).toBeGreaterThan(0);
                await w.clients[1].sync();
              }
              const after = tableRows(s);
              nothingTwice(after);
              expect(byRecord(after)).toEqual(byRecord(before));
              // The old epoch keeps the lines of the snapshot, the new one has what came back.
              const fresh = after.filter((r) => r.epoch_id === res.epoch).length;
              expect(fresh).toBe(before.length - atSnapshot);
              expect(after.length - fresh).toBe(atSnapshot);
              if (flavor === "premigration") expect(s.runtime.changeLog.since()).toBeNull();
            }
          },
        ),
        { numRuns: 5 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
