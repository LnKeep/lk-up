// Test helper for the history tests (contracts §117): an authority over the real matrix whose
// `commit` hook does what the runtime's `persist()` does for the change log — reads the record
// before `apply()`, builds the line after it — so a test sees the live lines without SQLite.

import {
  type AcceptedOp,
  Authority,
  generateKeyPair,
  mulberry32,
  type Op,
  testkit,
} from "@lkup/sync";
import { type ChangeRow, changeRowOf, seenBefore } from "./change-log.ts";

/** The node kind a test world gives an op: stable, readable, different per node. */
export const testNodeKind = (op: { node_id: string }): string => `kind:${op.node_id.slice(-4)}`;

export interface LiveStand extends testkit.Stand {
  /** The lines the hook wrote, in commit order. */
  live: ChangeRow[];
  /** The `received_at` the hook gave each op, by op id. */
  receivedAt: Map<string, number>;
  nodeKind: (op: AcceptedOp) => string;
}

/** The stand of `testkit.createStand`, built by hand so the hook can reach its own authority. */
export async function liveStand(
  seed: number,
  opts: { nodeKind?: (op: AcceptedOp) => string } = {},
): Promise<LiveStand> {
  const rng = mulberry32(seed);
  const clock = new testkit.ManualClock();
  const live: ChangeRow[] = [];
  const receivedAt = new Map<string, number>();
  const nodeKind = opts.nodeKind ?? testNodeKind;
  const authority: Authority = new Authority(
    testkit.authorityOptions({
      instanceKey: await generateKeyPair(),
      clock,
      random: rng.next,
      hooks: {
        commit: (entry, apply) => {
          const { op } = entry;
          const accepted = op.result.status === "accepted";
          const seen = accepted ? seenBefore(authority.store, op) : null;
          apply();
          if (!seen) return;
          const now = clock.now();
          receivedAt.set(op.op_id, now);
          const row = changeRowOf(op, seen, authority.store.get(op.entity, op.entity_id), {
            receivedAt: now,
            nodeKind: nodeKind(op),
          });
          if (row) live.push(row);
        },
      },
    }),
  );
  const system = await testkit.createTestNode({
    seed: seed + 1000,
    actor: testkit.SYSTEM_ACTOR,
    clock,
  });
  authority.setActor(system.actor);
  await authority.registerNode({
    node_id: system.node_id,
    actor_id: system.actor.actor_id,
    public_key: system.keys.publicKeyB64,
    revoked: false,
  });
  const site = (name: string) => ({
    org_id: testkit.ORG_ID,
    name,
    timezone: "UTC",
    locale: "en-US",
    currency: "USD",
  });
  await testkit.pushAccepted(authority, system, [
    await system.op("org", testkit.ORG_ID, "create", { name: "Test org", currency: "USD" }),
    await system.op("site", testkit.SITE_1, "create", site("Site 1")),
    await system.op("site", testkit.SITE_2, "create", site("Site 2")),
  ]);
  const stand: testkit.Stand = { authority, clock, system };
  await testkit.enrol(stand, system);
  return { ...stand, live, receivedAt, nodeKind };
}

/** A world over a live stand: a manager at both sites, a technician and an operator at site 1. */
export interface LiveWorld extends LiveStand {
  manager: testkit.TestNode;
  technician: testkit.TestNode;
  operator: testkit.TestNode;
}

export async function liveWorld(
  seed: number,
  opts: { nodeKind?: (op: AcceptedOp) => string } = {},
): Promise<LiveWorld> {
  const stand = await liveStand(seed, opts);
  const { clock } = stand;
  const manager = await testkit.createTestNode({
    seed: seed + 10,
    actor: testkit.actor("manager", "manager", [testkit.SITE_1, testkit.SITE_2]),
    clock,
  });
  const technician = await testkit.createTestNode({
    seed: seed + 20,
    actor: testkit.actor("tech", "technician", [testkit.SITE_1]),
    clock,
  });
  const operator = await testkit.createTestNode({
    seed: seed + 30,
    actor: testkit.actor("operator", "operator", [testkit.SITE_1]),
    clock,
  });
  for (const node of [manager, technician, operator]) await testkit.enrol(stand, node);
  return { ...stand, manager, technician, operator };
}

/** Pushes ops of one node and returns the receipts' statuses: `accepted` or `rejected: reason`. */
export async function pushAll(
  stand: testkit.Stand,
  node: testkit.TestNode,
  ops: readonly Op[],
): Promise<string[]> {
  const res = await stand.authority.push(ops, { node_id: node.node_id });
  return res.receipts.map((r) =>
    r.result.status === "accepted" ? "accepted" : `rejected: ${r.result.reason}`,
  );
}
