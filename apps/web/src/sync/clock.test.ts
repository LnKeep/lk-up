// @vitest-environment node
// CorrectedClock (tails §8): the low-RTT filter, the persisted offset, and the point of it all —
// a device two hours off signs ops the authority accepts.

import { MemoryClientDb, PersistentClientNode } from "@lkup/db-client";
import { hlcPhysical, schemaRegistry, testkit } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { CLOCK_OFFSET_KEY, CLOCK_SAMPLES, CorrectedClock } from "./clock.ts";
import { InProcessTransport } from "./in-process.ts";
import { SyncLoop } from "./loop.ts";

const { actor, createStand, createTestNode, enrol, ManualClock, SITE_1, T0 } = testkit;

function fakeStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> & {
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe("CorrectedClock", () => {
  it("uses the offset of the sample with the smallest round trip", () => {
    let local = 1_000_000;
    const clock = new CorrectedClock({ local: () => local, storage: null });
    expect(clock.now()).toBe(local);
    expect(clock.offsetMs).toBe(0);
    // a slow request whose server time lands 500 ms late, then a fast one that says +10 s
    clock.sample(1_000_900, 1_000_000, 1_000_800); // offset 500, rtt 800
    expect(clock.offsetMs).toBe(500);
    clock.sample(1_010_010, 1_000_000, 1_000_020); // offset 10 000, rtt 20
    expect(clock.offsetMs).toBe(10_000);
    // a slower sample later does not displace the fast one
    clock.sample(1_020_500, 1_000_000, 1_001_000); // offset 20 000, rtt 1000
    expect(clock.offsetMs).toBe(10_000);
    local = 2_000_000;
    expect(clock.now()).toBe(2_010_000);
    expect(clock.isOff()).toBe(false);
    expect(clock.isOff(9_000)).toBe(true);
  });

  it("keeps a window of eight samples, so an old lucky sample expires", () => {
    const clock = new CorrectedClock({ local: () => 0, storage: null });
    clock.sample(100, 0, 10); // offset 95, rtt 10 — the best for a while
    for (let i = 0; i < CLOCK_SAMPLES; i++) clock.sample(1_000 + i, 0, 100); // offset ~950, rtt 100
    expect(clock.samples).toHaveLength(CLOCK_SAMPLES);
    expect(clock.offsetMs).toBe(950);
    clock.sample(Number.NaN, 0, 1); // ignored
    expect(clock.samples).toHaveLength(CLOCK_SAMPLES);
  });

  it("persists the offset and starts from it (an offline start after a good sample)", () => {
    const storage = fakeStorage();
    const a = new CorrectedClock({ local: () => 0, storage });
    a.sample(-7_200_000, 0, 0); // the device is two hours fast
    expect(storage.map.get(CLOCK_OFFSET_KEY)).toBe("-7200000");
    const b = new CorrectedClock({ local: () => 10, storage });
    expect(b.offsetMs).toBe(-7_200_000);
    expect(b.now()).toBe(10 - 7_200_000);
    expect(b.isOff()).toBe(true);
    b.reset();
    expect(b.offsetMs).toBe(0);
    expect(storage.map.has(CLOCK_OFFSET_KEY)).toBe(false);
    storage.map.set(CLOCK_OFFSET_KEY, "garbage");
    expect(new CorrectedClock({ local: () => 0, storage }).offsetMs).toBe(0);
  });

  it("a device two hours fast signs ops the authority accepts; uncorrected it earns hlc_drift", async () => {
    const TWO_HOURS = 2 * 60 * 60 * 1000;
    const stand = await createStand({ seed: 808 });
    const { authority } = stand;
    const device = new ManualClock(T0 + TWO_HOURS);

    async function peer(who: ReturnType<typeof actor>, seed: number, corrected: boolean) {
      const clock = corrected
        ? new CorrectedClock({ local: () => device.now(), storage: null })
        : device;
      const node = await PersistentClientNode.open({
        db: new MemoryClientDb(),
        policies: schemaRegistry(),
        clock,
      });
      await enrol(stand, {
        ...(await createTestNode({ seed, actor: who, clock: stand.clock })),
        node_id: node.node_id,
        keys: node.keys,
      });
      const transport = new InProcessTransport(authority, node.node_id, {
        personId: who.actor_id,
        serverTime: () => stand.clock.now(),
        localNow: () => device.now(),
        onServerTime: (serverMs, sentAt, receivedAt) => {
          if (clock instanceof CorrectedClock) clock.sample(serverMs, sentAt, receivedAt);
        },
      });
      await transport.pair({
        code: "x",
        node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind: "phone" },
      });
      await node.signIn(who.actor_id);
      const loop = new SyncLoop({ node, transport, timerMs: 0, now: () => clock.now() });
      await loop.syncNow(); // bootstrap: the first response carries the server time
      return { node, loop, clock };
    }

    const good = await peer(actor("m", "manager", [SITE_1]), 1, true);
    expect((good.clock as CorrectedClock).offsetMs).toBe(-TWO_HOURS);
    expect(good.clock.now()).toBe(stand.clock.now());
    const op = await good.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "stamped by the corrected clock", status: "open", site_id: SITE_1 },
    });
    expect(hlcPhysical(op.hlc)).toBe(stand.clock.now());
    expect(op.payload.created_at).toBe(stand.clock.now());
    await good.loop.syncNow();
    await good.loop.syncNow();
    expect(good.node.pendingOps()).toEqual([]);
    expect(good.node.attention()).toEqual([]);
    expect(authority.store.get("work_order", op.entity_id)?.fields.title).toBe(
      "stamped by the corrected clock",
    );
    expect(good.loop.state.lastSyncAt).toBe(stand.clock.now());

    // the control: the same device without correction is more than an hour ahead of the server
    const bad = await peer(actor("t", "technician", [SITE_1]), 2, false);
    await bad.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "stamped by the wall clock", status: "open", site_id: SITE_1 },
    });
    await bad.loop.syncNow();
    await bad.loop.syncNow();
    expect(bad.node.attention().map((i) => i.reason)).toEqual(["hlc_drift"]);
  });
});
