// The demo plant in the web tests' rig (contracts §49): the plan of `apps/server/src/demo/plan.ts`
// — pure, deterministic from a seed and a fixed `now` — signed by the stand's system node exactly
// as the server's instance-signed ops are (the plan's own op ids, the system actor), pushed through
// the rig's authority in the seeder's batches, then pulled into the rig person's replica. Nothing
// here needs a server: the plan's import graph is `node:crypto`, `@lkup/schema`, `@lkup/sync` and
// the demo's content files; `lkup-demo-plan` is the tests' alias for it (`vitest.config.ts`, typed
// by `demo-plan.d.ts`). A refused op fails loudly, as `seedDemoPlant` does (`demo_rejected`).

import { SCHEMA_VERSION } from "@lkup/schema";
import { signOp, testkit } from "@lkup/sync";
import { DEMO_SEED, type DemoOp, type DemoPlan, planDemoPlant } from "lkup-demo-plan";
import { type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted, SYSTEM_ACTOR } = testkit;

/** Ops per push, as `demo/seed.ts` commits them. */
const BATCH = 200;

export interface DemoPlantOptions {
  /** The seeding time: the history ends here and the rig's clock is moved to it. */
  now: number;
  /** Default `DEMO_SEED` (408), the plant `LKUP_DEMO=1` seeds. */
  seed?: number;
}

export interface DemoPlantResult {
  plan: DemoPlan;
  /** The site's storeroom, written first like the server does at start (contracts §35). */
  storeroom_id: string;
  /** The plan's ops plus the marker. */
  ops: number;
}

/**
 * Seeds the rig's authority with the demo plant on `SITE_1` (`createRig(seed, { systemWrites:
 * true })`: the storeroom and the plan need the system's writes past the matrix) and syncs the rig
 * person's replica once. The plant is set up 100 days before `now`; every op is dated on or before
 * it, so a fixed `now` gives the same replica on every run and every machine.
 */
export async function seedDemoPlantInRig(
  rig: Rig,
  opts: DemoPlantOptions,
): Promise<DemoPlantResult> {
  const { system } = rig.stand;
  const seed = opts.seed ?? DEMO_SEED;
  // The plan's ops carry their own timestamps; the authority's clock only has to be no earlier
  // than the newest of them (the marker at `now`).
  if (rig.clock.now() < opts.now) rig.clock.advance(opts.now - rig.clock.now());

  const storeroomId = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("storeroom", storeroomId, "create", {
      site_id: SITE_1,
      name: "Storeroom",
      code: "MAIN",
    }),
  ]);

  const plan = planDemoPlant(
    {
      orgId: testkit.ORG_ID,
      orgSettings: null,
      siteId: SITE_1,
      storeroomId,
      // No first-run administrator here: the plan creates the demo's nine people itself.
      admin: null,
    },
    { now: opts.now, seed },
  );
  const all = [...plan.ops, plan.marker];
  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const signed = await Promise.all(batch.map((op) => signDemoOp(rig, op)));
    const res = await rig.authority.push(signed, { node_id: system.node_id });
    const refused = res.rejected[0];
    if (refused) {
      const op = batch.find((o) => o.op_id === refused.op_id);
      const what = op ? `${op.entity} ${op.entity_id} (${op.kind})` : `op ${refused.op_id}`;
      throw new Error(`the demo plant was refused at ${what}: ${refused.reason}`);
    }
  }
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return { plan, storeroom_id: storeroomId, ops: all.length };
}

/** One plan op as the server signs it (`SyncRuntime.instanceOps`): its own op id, the system actor. */
function signDemoOp(rig: Rig, op: DemoOp) {
  const { system } = rig.stand;
  return signOp(
    {
      op_id: op.op_id,
      hlc: system.hlc.send(),
      node_id: system.node_id,
      actor_id: SYSTEM_ACTOR.actor_id,
      entity: op.entity,
      entity_id: op.entity_id,
      kind: op.kind,
      payload: op.payload,
      schema_v: SCHEMA_VERSION,
    },
    system.keys.privateKey,
  );
}
