// Contracts §75.1 (plan 5.9, 6.1 П1; parity C 18 "peak hours"): 50 devices at once on the sync
// stand. Fifty `EmulatedNode`s of fifty people on two new sites (per site: two managers, nineteen
// technicians, three operators and a viewer) each write 40 ops — work order updates, comments,
// labour, checklist answers and a few edits of the same fields of one "hot" work order per site —
// in eight bursts of five over ~20 s, pushing after each burst and pulling between them, the way
// the app's loop does. Then every node pulls to the end. Checks: every op got a receipt from the
// server, accepted or refused with a reason (none lost, none left in an outbox); every replica
// equals the server's projection of what that person may read (per-field LWW, contracts §12 and
// §68's per-site roles); the push round-trip and pull latency p95 stay under their budgets; the
// server's resident memory stays under `RSS_BUDGET_MB`. p50/p95 and the load average are printed
// (`[load §75.1]` lines). The budgets are parameters of this spec: raise one only with a reason
// written in the As built of §75.
//
// Its own Playwright project (`load-50`), after the `sync` project, which shares this server.

import { execFile } from "node:child_process";
import { loadavg } from "node:os";
import { promisify } from "node:util";
import {
  type LocalWrite,
  mulberry32,
  type Prng,
  type PullResult,
  type PushResult,
} from "@lkup/sync";
import { expect, test } from "@playwright/test";
import { Admin } from "./admin.ts";
import { SYNC_URL } from "./env.ts";
import type { EmulatedNode } from "./node.ts";
import { codeOf, StandError, standOrSkip } from "./stand.ts";
import type { SessionRole } from "./types.ts";
import { comment, membership, patch, site, sleep, workOrder } from "./world.ts";

/** Push round-trip p95 on this Mac idle (contracts §75.1). */
const PUSH_P95_BUDGET_MS = 1_000;
/** Pull latency p95 on this Mac idle (contracts §75.1). */
const PULL_P95_BUDGET_MS = 1_000;
/** The server's resident memory, sampled through the run (contracts §75.1). */
const RSS_BUDGET_MB = 1_024;

const OPS_PER_NODE = 40;
const BURSTS = 8;
const BURST = OPS_PER_NODE / BURSTS;
/** The bursts spread over about this long (contracts §75.1: ~20 s). */
const WINDOW_MS = 20_000;
/** Who is on each of the two sites: 25 people, 50 in all. */
const ROSTER: readonly SessionRole[] = [
  "manager",
  "manager",
  ...Array.from({ length: 19 }, () => "technician" as const),
  "operator",
  "operator",
  "operator",
  "viewer",
];
const WORK_ORDERS_PER_SITE = 24;
const ITEMS = ["guard", "oil", "belt", "noise", "clean"] as const;
const TAG = "load50";

const exec = promisify(execFile);

interface Site {
  id: string;
  label: string;
  /** The work orders of the site, by assignee. */
  workOrders: Array<{ id: string; assignee: string }>;
  /** The one whose description and priority everybody edits. */
  hot: string;
}

interface Person {
  node: EmulatedNode;
  role: SessionRole;
  site: Site;
  /** The ops this node wrote, by op id. */
  written: Set<string>;
  accepted: Set<string>;
  refused: Map<string, string>;
}

function percentile(sorted: readonly number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i] ?? 0;
}

function summary(name: string, values: number[]): { p50: number; p95: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const p50 = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  console.log(
    `[load §75.1] ${name}: p50 ${p50.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms, max ${(sorted[sorted.length - 1] ?? 0).toFixed(0)} ms (n=${sorted.length})`,
  );
  return { p50, p95 };
}

const loadText = () =>
  loadavg()
    .map((l) => l.toFixed(2))
    .join(" ");

/** The pid listening on the stand's port, or null (a server elsewhere, or no `lsof`). */
async function serverPid(): Promise<number | null> {
  const url = new URL(SYNC_URL);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
  try {
    const { stdout } = await exec("lsof", ["-nP", `-iTCP:${url.port}`, "-sTCP:LISTEN", "-t"]);
    const pid = Number(stdout.trim().split("\n")[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function rssMb(pid: number): Promise<number | null> {
  try {
    const { stdout } = await exec("ps", ["-o", "rss=", "-p", String(pid)]);
    const kb = Number(stdout.trim());
    return Number.isFinite(kb) && kb > 0 ? kb / 1024 : null;
  } catch {
    return null;
  }
}

/** What person `p` writes as op number `i` (0–39); some of them the matrix refuses, on purpose. */
function nextWrite(p: Person, i: number, rng: Prng): LocalWrite {
  const me = p.node.person_id;
  const operator = p.role === "operator";
  // an operator works on what is assigned to them; everyone else on any work order of the site
  const mine = p.site.workOrders.filter((w) => w.assignee === me);
  const pool = operator && mine.length > 0 ? mine : p.site.workOrders;
  const wo = rng.pick(pool).id;
  const day = Date.now() - (Date.now() % 86_400_000);
  switch (i % 10) {
    case 0:
    case 1:
      return {
        entity: "work_order",
        entity_id: wo,
        kind: "update",
        payload: patch(
          operator
            ? { cause: `cause ${i} by ${p.node.label}` }
            : { description: `note ${i} by ${p.node.label}` },
        ),
      };
    case 2:
    case 3:
      return {
        entity: "comment",
        kind: "append",
        payload: comment(p.node, wo, `comment ${i} from ${p.node.label}`),
      };
    case 4:
    case 5:
      return {
        entity: "labor_entry",
        kind: "append",
        payload: {
          site_id: p.site.id,
          work_order_id: wo,
          person_id: me,
          minutes: 15 + rng.int(8) * 15,
          rate_at: null,
          worked_on: day,
          note: null,
        },
      };
    case 6:
    case 7:
    case 8:
      return {
        entity: "checklist_result",
        kind: "append",
        payload: { work_order_id: wo, item_id: rng.pick(ITEMS), pass: rng.chance(0.9) },
      };
    default:
      // the same fields of the same record from many devices at once: per-field LWW decides
      return {
        entity: "work_order",
        entity_id: p.site.hot,
        kind: "update",
        payload: patch(
          operator
            ? { cause: `hot cause from ${p.node.label}` }
            : rng.chance(0.5)
              ? { description: `hot ${i} from ${p.node.label}` }
              : { priority: rng.pick(["low", "medium", "high", "critical"] as const) },
        ),
      };
  }
}

test("(75.1) 50 devices at once: nothing lost, every replica converges, push and pull p95 within budget", async () => {
  const stand = await standOrSkip();
  try {
    const admin = await Admin.resume(stand);
    if (!admin) throw new Error("admin node from setup.ts has no live session");
    const { org_id } = await admin.seeded();
    const tSetup = Date.now();

    // ----- two new sites, their people and work orders -----
    const sites: Site[] = [];
    for (const label of ["A", "B"]) {
      const created = await admin.node.write({
        entity: "site",
        kind: "create",
        payload: site(org_id, `Load ${label} ${TAG}`, `L${label}`),
      });
      await admin.node.write({
        entity: "membership",
        kind: "create",
        payload: membership(admin.node.person_id, created.entity_id, "admin"),
      });
      sites.push({ id: created.entity_id, label, workOrders: [], hot: "" });
    }
    const seeded = await admin.node.syncOnce();
    expect(seeded.push?.rejected ?? []).toEqual([]);

    const roster: Array<{ id: string; role: SessionRole; site: Site; name: string }> = [];
    for (const s of sites) {
      for (const [i, role] of ROSTER.entries()) {
        const name = `${role} ${s.label}${String(i + 1).padStart(2, "0")} ${TAG}`;
        roster.push({ id: await admin.createPerson(name, role, s.id), role, site: s, name });
      }
    }
    const checklist = {
      version: 1,
      items: ITEMS.map((id) => ({ id, label: `Check ${id}`, kind: "pass_fail" })),
    };
    for (const s of sites) {
      const doers = roster.filter((r) => r.site === s && r.role !== "viewer");
      for (let i = 0; i < WORK_ORDERS_PER_SITE; i++) {
        // one work order for each of the site's 24 people who work (an operator only on theirs)
        const assignee = doers[i % doers.length]?.id ?? null;
        const op = await admin.node.write({
          entity: "work_order",
          kind: "create",
          payload: {
            ...workOrder({
              site_id: s.id,
              title: `Load ${s.label}${i} ${TAG}`,
              assignee_id: assignee,
            }),
            checklist_snapshot: checklist,
          },
        });
        s.workOrders.push({ id: op.entity_id, assignee: assignee ?? "" });
      }
      const hot = await admin.node.write({
        entity: "work_order",
        kind: "create",
        payload: workOrder({ site_id: s.id, title: `Hot ${s.label} ${TAG}`, assignee_id: null }),
      });
      s.hot = hot.entity_id;
    }
    const records = await admin.node.syncOnce();
    expect(records.push?.rejected ?? []).toEqual([]);

    // pair the fifty devices, ten at a time; each bootstraps once
    const people: Person[] = [];
    for (let i = 0; i < roster.length; i += 10) {
      const batch = roster.slice(i, i + 10);
      const nodes = await Promise.all(
        batch.map((r) => admin.pairNodeFor(r.id, { label: r.name, kind: "phone" })),
      );
      nodes.forEach((node, j) => {
        const r = batch[j];
        if (!r) return;
        people.push({
          node,
          role: r.role,
          site: r.site,
          written: new Set(),
          accepted: new Set(),
          refused: new Map(),
        });
      });
    }
    expect(people).toHaveLength(50);
    console.log(
      `[load §75.1] setup: 2 sites, 50 people paired and bootstrapped in ${Date.now() - tSetup} ms; load ${loadText()}`,
    );

    // ----- the server's memory, sampled through the run -----
    const pid = await serverPid();
    const rss: number[] = [];
    let sampling = pid !== null;
    const sampler = (async () => {
      while (sampling && pid !== null) {
        const mb = await rssMb(pid);
        if (mb !== null) rss.push(mb);
        await sleep(500);
      }
    })();

    // ----- the bursts -----
    const pushMs: number[] = [];
    const pullMs: number[] = [];
    const push = async (p: Person) => {
      const ops = p.node.client.pendingOps();
      if (ops.length === 0) return;
      const t0 = performance.now();
      const r = await p.node.pushRaw(ops, p.node.client.epoch);
      pushMs.push(performance.now() - t0);
      if (r.status !== 200) throw new StandError("POST /sync/push", r.status, r.body);
      const body = r.body as PushResult;
      p.node.client.applyPushResponse(body);
      for (const id of body.accepted) p.accepted.add(id);
      for (const x of body.rejected) p.refused.set(x.op_id, x.reason);
    };
    const pull = async (p: Person) => {
      const c = p.node.client;
      const t0 = performance.now();
      const r = await p.node.pullRaw(c.confirmed_seq, c.cursor);
      pullMs.push(performance.now() - t0);
      if (r.status !== 200) {
        throw new StandError(`GET /sync/pull (${codeOf(r.body) ?? r.status})`, r.status, r.body);
      }
      c.applyPull(r.body as PullResult);
    };
    const gap = WINDOW_MS / BURSTS;
    const tRun = performance.now();
    const loadAtStart = loadText();
    await Promise.all(
      people.map(async (p, k) => {
        const rng = mulberry32(7_500 + k);
        await sleep(rng.int(gap));
        for (let b = 0; b < BURSTS; b++) {
          for (let i = b * BURST; i < (b + 1) * BURST; i++) {
            const op = await p.node.write(nextWrite(p, i, rng));
            p.written.add(op.op_id);
          }
          await push(p);
          await pull(p);
          await sleep(gap / 2 + rng.int(gap / 2));
          await pull(p);
          await sleep(rng.int(gap / 2));
        }
      }),
    );
    const runMs = performance.now() - tRun;
    const loadAtEnd = loadText();

    // ----- every node pulls to the end (and the server's own writes after them settle) -----
    const tEnd = performance.now();
    for (let round = 0; round < 5; round++) {
      await Promise.all(people.map((p) => p.node.syncOnce()));
      await admin.node.syncOnce();
      const outcomes = await Promise.all(people.map((p) => p.node.syncOnce()));
      if (outcomes.every((o) => (o.pull?.ops.length ?? 0) === 0 && !o.bootstrapped)) break;
    }
    const settleMs = performance.now() - tEnd;
    sampling = false;
    await sampler;

    // ----- nothing lost -----
    let accepted = 0;
    let refused = 0;
    for (const p of people) {
      expect(p.written.size, `${p.node.label}: ops written`).toBe(OPS_PER_NODE);
      expect(p.node.client.pendingOps(), `${p.node.label}: outbox`).toEqual([]);
      // the server's own word: one receipt per op this device sent, accepted or refused with a reason
      const boot = await p.node.bootstrap();
      const receipts = new Map(boot.receipts.map((r) => [r.op_id, r.result]));
      for (const id of p.written) {
        const result = receipts.get(id);
        expect(result, `${p.node.label}: receipt of ${id}`).toBeDefined();
        if (result?.status === "accepted") {
          accepted += 1;
          expect(p.refused.has(id), `${p.node.label}: ${id} refused on push`).toBe(false);
        } else {
          refused += 1;
          expect(result?.status).toBe("rejected");
          expect(result && "reason" in result ? result.reason : "").not.toBe("");
        }
      }
      // what the server refused is what the device shows in Needs attention
      const attention = new Set(p.node.client.attention().map((a) => a.op.op_id));
      const rejectedHere = [...p.written].filter((id) => receipts.get(id)?.status === "rejected");
      expect([...attention].sort(), `${p.node.label}: Needs attention`).toEqual(
        rejectedHere.sort(),
      );
      if (p.role === "viewer") expect(rejectedHere).toHaveLength(OPS_PER_NODE);
      if (p.role === "technician" || p.role === "manager")
        expect(rejectedHere, `${p.node.label}: refused`).toEqual([]);
      // an operator: only the edits of the hot work order, which is not theirs
      if (p.role === "operator") expect(rejectedHere).toHaveLength(OPS_PER_NODE / 10);
    }
    expect(accepted + refused).toBe(50 * OPS_PER_NODE);

    // ----- every replica is the server's projection of what that person may read -----
    for (const p of people) {
      let boot = await p.node.bootstrap();
      // a server write (a notification) may land between the last pull and this bootstrap
      for (let retry = 0; retry < 3 && !sameStates(p, boot.states); retry++) {
        await p.node.syncOnce();
        boot = await p.node.bootstrap();
      }
      expect(p.node.client.replica.snapshot(), `${p.node.label}: replica vs bootstrap`).toEqual(
        boot.states,
      );
    }
    // the hot work orders: one value per field everywhere (whoever won, they all agree)
    for (const s of sites) {
      const readers = people.filter((p) => p.site === s && p.role !== "operator");
      const values = new Set(
        readers.map((p) => JSON.stringify(pickFields(p.node.get("work_order", s.hot)?.fields))),
      );
      expect(values.size, `hot work order of site ${s.label}`).toBe(1);
    }

    // ----- the numbers -----
    console.log(
      `[load §75.1] run: ${(runMs / 1000).toFixed(1)} s of bursts, ${50 * OPS_PER_NODE} ops (${accepted} accepted, ${refused} refused with a reason), settle ${settleMs.toFixed(0)} ms; load at start ${loadAtStart}, at end ${loadAtEnd}`,
    );
    const pushed = summary("push round-trip", pushMs);
    const pulled = summary("pull latency", pullMs);
    const peak = rss.length > 0 ? Math.max(...rss) : null;
    console.log(
      peak === null
        ? "[load §75.1] server RSS: not measured (no local pid for the stand's port)"
        : `[load §75.1] server RSS: peak ${peak.toFixed(0)} MB, first ${rss[0]?.toFixed(0)} MB, last ${rss[rss.length - 1]?.toFixed(0)} MB (${rss.length} samples)`,
    );
    expect(pushed.p95, "push round-trip p95").toBeLessThan(PUSH_P95_BUDGET_MS);
    expect(pulled.p95, "pull latency p95").toBeLessThan(PULL_P95_BUDGET_MS);
    if (pid !== null) {
      expect(peak, "server RSS sampled").not.toBeNull();
      expect(peak ?? 0, "server RSS peak (MB)").toBeLessThan(RSS_BUDGET_MB);
    }
  } finally {
    await stand.close();
  }
});

function sameStates(p: Person, states: unknown): boolean {
  return JSON.stringify(p.node.client.replica.snapshot()) === JSON.stringify(states);
}

function pickFields(fields: Record<string, unknown> | undefined) {
  return { description: fields?.description, priority: fields?.priority, cause: fields?.cause };
}
