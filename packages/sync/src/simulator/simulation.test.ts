import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { run, THREE_NODES } from "./index.ts";

describe("3-node simulation under a lossy, reordering network", () => {
  it("after healing and a final sync round every replica equals the authority's projection and each op is applied exactly once", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
          ticks: fc.integer({ min: 10, max: 40 }),
          drop: fc.double({ min: 0, max: 0.4, noNaN: true }),
          duplicate: fc.double({ min: 0, max: 0.3, noNaN: true }),
          maxDelay: fc.integer({ min: 0, max: 4 }),
          partition: fc.boolean(),
        }),
        async ({ seed, ticks, drop, duplicate, maxDelay, partition }) => {
          const result = await run({
            seed,
            nodes: THREE_NODES,
            ticks,
            network: { delay: { min: 0, max: maxDelay }, drop, duplicate },
            writeProbability: 0.5,
            pushProbability: 0.6,
            pullProbability: 0.6,
            partitions: partition
              ? [{ node: "technician", from: Math.floor(ticks / 4), to: Math.floor(ticks / 2) }]
              : [],
          });
          const { authority, nodes } = result;
          // every op created by a node is in the log exactly once (accepted or rejected)
          const logIds = authority.log.map((e) => e.op.op_id);
          expect(new Set(logIds).size).toBe(logIds.length);
          for (const n of nodes) {
            for (const op of n.created) expect(logIds).toContain(op.op_id);
            expect(n.client.pendingOps()).toEqual([]);
            expect(n.client.confirmed_seq).toBe(authority.seq_high);
            expect(n.client.replica.snapshot()).toEqual(authority.projectionFor(n.actor));
          }
          // sequence numbers are dense
          expect(authority.log.map((e) => e.op.server_seq)).toEqual(
            authority.log.map((_, i) => i + 1),
          );
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);

  it("a reliable network with no writes converges trivially", async () => {
    const result = await run({
      seed: 1,
      nodes: THREE_NODES,
      ticks: 5,
      network: { delay: { min: 0, max: 0 }, drop: 0, duplicate: 0 },
      writeProbability: 0,
      pushProbability: 1,
      pullProbability: 1,
    });
    // only the stand's own setup ops (org, sites, people, memberships) are in the log
    expect(result.authority.log).toHaveLength(result.seedSeq);
    expect(result.nodes.every((n) => n.created.length === 0)).toBe(true);
    expect(Object.values(result.pendingAfterHeal)).toEqual([0, 0, 0]);
  });
});
