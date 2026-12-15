// Simulation driver (plan 5.9, 6): an authority plus N client nodes exchanging push/pull messages
// over a lossy network, with random role-appropriate writes over the real matrix, then a healing
// phase and a final sync round. The invariant checked by the tests: every replica equals the
// authority's projection for that node's read predicate, and every op the nodes created is in
// the log exactly once.

import { WO_TRANSITIONS, type WoStatus } from "@lkup/schema";
import { type Authority, AuthorityError, type PullResult, type PushResult } from "../authority.ts";
import type { ClientNode } from "../client.ts";
import type { Op } from "../op.ts";
import type { ActorCtx, Role } from "../policy.ts";
import { mulberry32, type Prng } from "../prng.ts";
import { createClient, createStand, ManualClock, SITE_1, SITE_2, T0 } from "../testkit.ts";
import { ulid } from "../ulid.ts";
import { Network, type NetworkConfig, RELIABLE } from "./network.ts";

export interface SimNodeSpec {
  name: string;
  role: Role;
  site_ids: string[];
}

export interface Scenario {
  seed: number;
  nodes: SimNodeSpec[];
  /** Ticks of chaos before healing. One tick = one second of simulated time. */
  ticks: number;
  network: NetworkConfig;
  /** Per tick, per node: probability of a local write, of a push and of a pull. */
  writeProbability: number;
  pushProbability: number;
  pullProbability: number;
  /** Optional partitions: node name -> [fromTick, toTick). */
  partitions?: Array<{ node: string; from: number; to: number }>;
}

export interface SimNode {
  spec: SimNodeSpec;
  client: ClientNode;
  actor: ActorCtx;
  /** Every op this node ever created. */
  created: Op[];
}

type Request =
  | { kind: "push"; ops: Op[] }
  | { kind: "pull"; since: number; cursor: number }
  | { kind: "bootstrap" };
type Response =
  | { kind: "push"; result: PushResult }
  | { kind: "pull"; result: PullResult }
  | { kind: "bootstrap"; result: Awaited<ReturnType<Authority["bootstrap"]>> };
type Body = { request: Request } | { response: Response };

export interface SimResult {
  authority: Authority;
  nodes: SimNode[];
  network: Network<Body>;
  ticks: number;
  /** `seq_high` after the stand's own setup ops (org, sites, people, memberships). */
  seedSeq: number;
  /** After the final round: pending ops per node (should be 0) and attention items. */
  pendingAfterHeal: Record<string, number>;
  attentionAfterHeal: Record<string, number>;
}

const TITLES = ["pump", "belt", "motor", "valve"];
const PRIORITIES = ["low", "medium", "high", "critical"];

export async function run(scenario: Scenario): Promise<SimResult> {
  const rng = mulberry32(scenario.seed);
  const clock = new ManualClock(T0);
  let tick = 0;
  const setTick = (t: number) => {
    tick = t;
    clock.set(T0 + t * 1000);
  };
  const stand = await createStand({ seed: scenario.seed, clock });
  const { authority } = stand;
  const network = new Network<Body>(rng, scenario.network);
  const nodes: SimNode[] = [];
  for (const spec of scenario.nodes) {
    const actor: ActorCtx = {
      actor_id: ulid(clock.now(), rng.next),
      role: spec.role,
      site_ids: spec.site_ids,
    };
    const client = await createClient(stand, { seed: rng.int(2 ** 31), actor });
    nodes.push({ spec, client, actor, created: [] });
  }
  // everything logged so far is setup: org, sites, people and memberships
  const seedSeq = authority.seq_high;
  const byNodeId = new Map(nodes.map((n) => [n.client.node_id, n]));
  const AUTHORITY = "authority";

  const deliver = async (): Promise<void> => {
    for (const m of network.deliverable(tick)) {
      if ("request" in m.body) {
        const response = await serve(authority, m.from, m.body.request);
        network.send(AUTHORITY, m.from, { response }, tick);
      } else {
        const node = byNodeId.get(m.to);
        if (node) applyResponse(node, m.body.response);
      }
    }
  };

  // Chaos phase.
  for (setTick(0); tick < scenario.ticks; setTick(tick + 1)) {
    for (const p of scenario.partitions ?? []) {
      const node = nodes.find((n) => n.spec.name === p.node);
      if (!node) continue;
      if (tick === p.from) network.partition(node.client.node_id);
      if (tick === p.to) network.heal(node.client.node_id);
    }
    for (const node of nodes) {
      if (rng.chance(scenario.writeProbability)) await randomWrite(node, nodes, rng);
      if (rng.chance(scenario.pushProbability)) {
        const ops = node.client.pendingOps();
        if (ops.length > 0)
          network.send(node.client.node_id, AUTHORITY, { request: { kind: "push", ops } }, tick);
      }
      if (rng.chance(scenario.pullProbability)) {
        network.send(node.client.node_id, AUTHORITY, { request: pullRequest(node) }, tick);
      }
    }
    await deliver();
  }

  // Healing: reliable network, everyone pushes and pulls until nothing is pending and
  // everyone has seen seq_high.
  network.heal();
  network.flush();
  network.configure(RELIABLE);
  for (let round = 0; round < 6; round++) {
    setTick(tick + 1);
    for (const node of nodes) {
      const ops = node.client.pendingOps();
      if (ops.length > 0)
        network.send(node.client.node_id, AUTHORITY, { request: { kind: "push", ops } }, tick);
    }
    await deliver();
    await deliver();
    for (const node of nodes) {
      network.send(node.client.node_id, AUTHORITY, { request: pullRequest(node) }, tick);
    }
    await deliver();
    await deliver();
    const settled = nodes.every(
      (n) => n.client.pendingOps().length === 0 && n.client.confirmed_seq === authority.seq_high,
    );
    if (settled) break;
  }

  const pendingAfterHeal: Record<string, number> = {};
  const attentionAfterHeal: Record<string, number> = {};
  for (const n of nodes) {
    pendingAfterHeal[n.spec.name] = n.client.pendingOps().length;
    attentionAfterHeal[n.spec.name] = n.client.attention().length;
  }
  return { authority, nodes, network, ticks: tick, seedSeq, pendingAfterHeal, attentionAfterHeal };
}

/** A client that never bootstrapped asks for a bootstrap; otherwise it pulls from where it is. */
function pullRequest(node: SimNode): Request {
  if (node.client.epoch === null) return { kind: "bootstrap" };
  return { kind: "pull", since: node.client.confirmed_seq, cursor: node.client.cursor };
}

async function serve(authority: Authority, nodeId: string, request: Request): Promise<Response> {
  switch (request.kind) {
    case "push":
      return { kind: "push", result: await authority.push(request.ops, { node_id: nodeId }) };
    case "pull":
      try {
        const result = await authority.pull(request.since, { node_id: nodeId }, request.cursor);
        return { kind: "pull", result };
      } catch (e) {
        // A pruned cursor: the server tells the client to bootstrap (the HTTP layer will use 409).
        if (e instanceof AuthorityError && e.code === "cursor_unknown") {
          return { kind: "bootstrap", result: await authority.bootstrap({ node_id: nodeId }) };
        }
        throw e;
      }
    case "bootstrap":
      return { kind: "bootstrap", result: await authority.bootstrap({ node_id: nodeId }) };
  }
}

function applyResponse(node: SimNode, response: Response): void {
  switch (response.kind) {
    case "push":
      node.client.applyPushResponse(response.result);
      return;
    case "pull":
      node.client.applyPull(response.result);
      return;
    case "bootstrap":
      node.client.applyBootstrap(response.result);
      return;
  }
}

/**
 * A plausible write for the node's role against what it currently sees (plan 4.1): operators
 * work on what is assigned to them, comment on it or rename themselves; technicians and
 * managers create, edit and comment on work orders of their sites; managers also move and
 * reassign them. Stale or forbidden writes are part of the game and end in Needs attention.
 */
async function randomWrite(node: SimNode, all: SimNode[], rng: Prng): Promise<void> {
  const view = node.client.view();
  const me = node.actor;
  const write = async (
    entity: string,
    kind: Op["kind"],
    payload: Record<string, unknown>,
    entity_id?: string,
  ) => {
    node.created.push(await node.client.localWrite({ entity, entity_id, kind, payload }));
  };
  const workOrders = view
    .states()
    .filter(
      (s) =>
        s.entity === "work_order" &&
        s.cls === "editable" &&
        typeof s.fields.site_id === "string" &&
        me.site_ids.includes(s.fields.site_id) &&
        !s.fields.deleted_at,
    );
  const people = all.map((n) => n.actor.actor_id);
  const roll = rng.next();
  const comment = (workOrderId: string) =>
    write("comment", "append", {
      entity: "work_order",
      entity_id: workOrderId,
      body: rng.pick(["ok", "noisy", "leaking", "done"]),
    });
  const transition = (wo: { entity_id: string; fields: Record<string, unknown> }) => {
    const status = wo.fields.status as WoStatus;
    const next = rng.pick(WO_TRANSITIONS[status] ?? ["in_progress"]);
    const payload: Record<string, unknown> = { status: next };
    if (next === "on_hold") payload.hold_reason = "waiting_parts";
    return write("work_order", "update", payload, wo.entity_id);
  };

  if (me.role === "operator") {
    const mine = workOrders.filter((s) => s.fields.assignee_id === me.actor_id);
    if (mine.length === 0 || roll < 0.2) {
      await write("person", "update", { name: rng.pick(["Olga", "Omar", "Ona"]) }, me.actor_id);
    } else if (roll < 0.6) await comment(rng.pick(mine).entity_id);
    else await transition(rng.pick(mine));
    return;
  }

  if (workOrders.length === 0 || roll < 0.25) {
    // a new work order on one of the node's sites, possibly assigned to somebody
    await write("work_order", "create", {
      title: rng.pick(TITLES),
      status: "open",
      site_id: rng.pick(me.site_ids),
      assignee_id: rng.chance(0.6) ? rng.pick(people) : null,
      priority: rng.pick(PRIORITIES),
    });
    return;
  }
  const wo = rng.pick(workOrders);
  if (roll < 0.45) await comment(wo.entity_id);
  else if (roll < 0.7) await transition(wo);
  else if (roll < 0.9 || me.role !== "manager") {
    await write(
      "work_order",
      "update",
      rng.chance(0.5) ? { title: rng.pick(TITLES) } : { priority: rng.pick(PRIORITIES) },
      wo.entity_id,
    );
  } else {
    // manager: move a work order to another site or reassign it (changes visibility for others)
    await write(
      "work_order",
      "update",
      rng.chance(0.5)
        ? { site_id: rng.pick(me.site_ids) }
        : { assignee_id: rng.chance(0.8) ? rng.pick(people) : null },
      wo.entity_id,
    );
  }
}

export const THREE_NODES: SimNodeSpec[] = [
  { name: "manager", role: "manager", site_ids: [SITE_1, SITE_2] },
  { name: "technician", role: "technician", site_ids: [SITE_1] },
  { name: "operator", role: "operator", site_ids: [SITE_1] },
];
