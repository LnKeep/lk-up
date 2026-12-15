// Helpers shared by the unit tests, the scenarios and the simulator: deterministic nodes with
// real Ed25519 keys, a manual clock and an authority wired to the real matrix of @lkup/schema
// through `src/schema` (docs/PHASE1_CONTRACTS.md §1). A "stand" is an authority with an org, two
// sites and the first admin ("system", contracts §2.1) who created them and enrols everybody
// else through ordinary ops, so every foreign key a test relies on exists in state.

import { SYSTEM_ACTOR_ID } from "@lkup/schema";
import {
  Authority,
  AuthorityError,
  type AuthorityHooks,
  type AuthorityOptions,
  type AuthoritySnapshot,
  type Epoch,
  type PushResult,
} from "./authority.ts";
import { ClientNode, fillOpPayload } from "./client.ts";
import { generateKeyPair, type KeyPair, signOp } from "./crypto.ts";
import { type ClockSource, HybridClock } from "./hlc.ts";
import type { Op, OpKind, Payload } from "./op.ts";
import type { ActorCtx, WriteCheck } from "./policy.ts";
import { mulberry32, type Prng } from "./prng.ts";
import {
  membershipActorHook,
  schemaReadPredicate,
  schemaRegistry,
  schemaWriteCheck,
} from "./schema/index.ts";
import type { AppendRow, EntityState } from "./state.ts";
import { type RandomSource, ulid } from "./ulid.ts";

export const T0 = 1_750_000_000_000;
export const ORG_ID = ulid(1, mulberry32(9001).next);
export const SITE_1 = ulid(2, mulberry32(9002).next);
export const SITE_2 = ulid(3, mulberry32(9003).next);

export class ManualClock implements ClockSource {
  private current: number;
  constructor(start = T0) {
    this.current = start;
  }
  now(): number {
    return this.current;
  }
  set(ms: number): void {
    this.current = ms;
  }
  advance(ms: number): void {
    this.current += ms;
  }
}

export interface TestNode {
  node_id: string;
  keys: KeyPair;
  actor: ActorCtx;
  hlc: HybridClock;
  clock: ManualClock;
  rng: Prng;
  newId(): string;
  /**
   * A signed op from this node for its actor, stamped with the node's HLC; the payload is
   * completed like `ClientNode.localWrite` does (`created_at`, `updated_at`, `by`, `at`, ...).
   */
  op(
    entity: string,
    entityId: string,
    kind: OpKind,
    payload: Payload,
    schemaV?: number,
  ): Promise<Op>;
  /** The same without completing the payload: exactly what the caller passes is signed. */
  rawOp(
    entity: string,
    entityId: string,
    kind: OpKind,
    payload: Payload,
    schemaV?: number,
  ): Promise<Op>;
}

export async function createTestNode(opts: {
  seed: number;
  actor: ActorCtx;
  clock?: ManualClock;
}): Promise<TestNode> {
  const rng = mulberry32(opts.seed);
  const clock = opts.clock ?? new ManualClock();
  const node_id = ulid(clock.now(), rng.next);
  const keys = await generateKeyPair();
  const hlc = new HybridClock(node_id, clock);
  const newId = () => ulid(clock.now(), rng.next);
  const rawOp: TestNode["rawOp"] = (entity, entityId, kind, payload, schemaV = 1) =>
    signOp(
      {
        op_id: newId(),
        hlc: hlc.send(),
        node_id,
        actor_id: opts.actor.actor_id,
        entity,
        entity_id: entityId,
        kind,
        payload,
        schema_v: schemaV,
      },
      keys.privateKey,
    );
  return {
    node_id,
    keys,
    actor: opts.actor,
    hlc,
    clock,
    rng,
    newId,
    op: (entity, entityId, kind, payload, schemaV) =>
      rawOp(
        entity,
        entityId,
        kind,
        fillOpPayload(kind, payload, opts.actor.actor_id, clock.now()),
        schemaV,
      ),
    rawOp,
  };
}

/** A deterministic actor: the person id is derived from `id`, so tests read well. */
export function actor(id: string, role: ActorCtx["role"], sites: string[] = [SITE_1]): ActorCtx {
  return { actor_id: ulid(1, mulberry32(hashSeed(id)).next), role, site_ids: sites };
}

function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Authority options wired to the real matrix; `membershipActorHook` keeps actors in step. */
export function authorityOptions(opts: {
  instanceKey: KeyPair;
  clock: ClockSource;
  random: RandomSource;
  hooks?: AuthorityHooks;
  /** The persisted epoch chain (a server rebuilding from its log); default: one new epoch. */
  epochs?: readonly Epoch[];
  /** Default: the real matrix (`schemaWriteCheck`). */
  writeCheck?: WriteCheck;
}): AuthorityOptions {
  const hooks = opts.hooks ?? {};
  return {
    instanceKey: opts.instanceKey,
    policies: schemaRegistry(),
    writeCheck: opts.writeCheck ?? schemaWriteCheck,
    readPredicate: schemaReadPredicate,
    clock: opts.clock,
    random: opts.random,
    epochs: opts.epochs,
    hooks: {
      ...hooks,
      onAccepted: (op, authority) => {
        membershipActorHook(op, authority);
        hooks.onAccepted?.(op, authority);
      },
    },
  };
}

/** An authority over the real matrix with an org, two sites and the first admin ("system"). */
export interface Stand {
  authority: Authority;
  clock: ManualClock;
  system: TestNode;
}

/** Pushes ops from one node; throws on the first rejection (a test fixture must be accepted). */
export async function pushAccepted(
  authority: Authority,
  node: TestNode,
  ops: readonly Op[],
): Promise<PushResult> {
  const res = await authority.push(ops, { node_id: node.node_id });
  const first = res.rejected[0];
  if (first) throw new Error(`fixture op rejected: ${first.reason}`);
  return res;
}

/** The stand's first admin ("system"): the same person id on every stand. */
export const SYSTEM_ACTOR = actor("system", "admin", [SITE_1, SITE_2]);

/**
 * The server's rule on top of the matrix (`apps/server` policies): what the system signs is not
 * checked against `canWrite` — it creates what no client may, such as notifications (§25). The
 * stand's first admin stands in for the instance here; `SYSTEM_ACTOR_ID` itself (the server's
 * instance actor, contracts §50) bypasses it too.
 */
export const systemWriteCheck: WriteCheck = (ctx) =>
  ctx.actor.actor_id === SYSTEM_ACTOR.actor_id || ctx.actor.actor_id === SYSTEM_ACTOR_ID
    ? null
    : schemaWriteCheck(ctx);

export async function createStand(opts: {
  seed: number;
  clock?: ManualClock;
  hooks?: AuthorityHooks;
  instanceKey?: KeyPair;
  /** The system's ops bypass the matrix like the server's instance-signed ops (`systemWriteCheck`). */
  systemWrites?: boolean;
}): Promise<Stand> {
  const rng = mulberry32(opts.seed);
  const clock = opts.clock ?? new ManualClock();
  const authority = new Authority(
    authorityOptions({
      instanceKey: opts.instanceKey ?? (await generateKeyPair()),
      clock,
      random: rng.next,
      hooks: opts.hooks,
      writeCheck: opts.systemWrites ? systemWriteCheck : undefined,
    }),
  );
  const system = await createTestNode({
    seed: opts.seed + 1000,
    actor: SYSTEM_ACTOR,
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
    org_id: ORG_ID,
    name,
    timezone: "UTC",
    locale: "en-US",
    currency: "USD",
  });
  await pushAccepted(authority, system, [
    await system.op("org", ORG_ID, "create", { name: "Test org", currency: "USD" }),
    await system.op("site", SITE_1, "create", site("Site 1")),
    await system.op("site", SITE_2, "create", site("Site 2")),
  ]);
  const stand = { authority, clock, system };
  await enrol(stand, system);
  return stand;
}

/**
 * Makes the node's actor real: a `person` row and one `membership` per site (created by the
 * system admin, skipped when present), the actor in the registry and the node's key. Idempotent.
 */
export async function enrol(stand: Stand, node: TestNode): Promise<void> {
  const { authority, system } = stand;
  const { actor_id, role, site_ids, site_roles } = node.actor;
  const ops: Op[] = [];
  if (!authority.store.get("person", actor_id)) {
    ops.push(
      await system.op("person", actor_id, "create", { name: `${role} ${actor_id.slice(-6)}` }),
    );
  }
  for (const site_id of site_ids) {
    const has = [...authority.store.scan("membership")].some(
      (m) =>
        m.fields.person_id === actor_id && m.fields.site_id === site_id && !m.fields.deleted_at,
    );
    if (!has) {
      ops.push(
        await system.op("membership", system.newId(), "create", {
          person_id: actor_id,
          site_id,
          // contracts §68.2: a role per site when the actor has one
          role: site_roles?.[site_id] ?? role,
        }),
      );
    }
  }
  if (ops.length > 0) await pushAccepted(authority, system, ops);
  authority.setActor(node.actor);
  await authority.registerNode({
    node_id: node.node_id,
    actor_id,
    public_key: node.keys.publicKeyB64,
    revoked: false,
  });
}

/** Stand plus a manager (both sites), a technician (site 1) and an operator (site 1). */
export interface World extends Stand {
  manager: TestNode;
  technician: TestNode;
  operator: TestNode;
  nodes: TestNode[];
}

export async function createWorld(
  seed = 1,
  opts: { hooks?: AuthorityHooks; instanceKey?: KeyPair } = {},
): Promise<World> {
  const stand = await createStand({ seed, ...opts });
  const { clock } = stand;
  const manager = await createTestNode({
    seed: seed + 10,
    actor: actor("manager", "manager", [SITE_1, SITE_2]),
    clock,
  });
  const technician = await createTestNode({
    seed: seed + 20,
    actor: actor("tech", "technician", [SITE_1]),
    clock,
  });
  const operator = await createTestNode({
    seed: seed + 30,
    actor: actor("operator", "operator", [SITE_1]),
    clock,
  });
  const nodes = [manager, technician, operator];
  for (const n of nodes) await enrol(stand, n);
  return { ...stand, manager, technician, operator, nodes };
}

/** Pushes a work order create by `by` (accepted or the test fails) and advances time by 1 s. */
export async function createWo(
  w: Stand,
  by: TestNode,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; op: Op }> {
  const id = by.newId();
  const op = await by.op("work_order", id, "create", {
    title: "pump",
    status: "open",
    site_id: SITE_1,
    ...extra,
  });
  await pushAccepted(w.authority, by, [op]);
  w.clock.advance(1000);
  return { id, op };
}

/** A signed-in client node on the stand: person and memberships in state, node registered. */
export async function createClient(
  stand: Stand,
  opts: { seed: number; actor: ActorCtx; clock?: ClockSource },
): Promise<ClientNode> {
  const rng = mulberry32(opts.seed);
  const client = new ClientNode({
    node_id: ulid(stand.clock.now(), rng.next),
    keys: await generateKeyPair(),
    policies: schemaRegistry(),
    // a device whose own clock differs from the server's (a phone that is minutes behind)
    clock: opts.clock ?? stand.clock,
    random: rng.next,
  });
  const person: TestNode = {
    ...(await createTestNode({ seed: opts.seed, actor: opts.actor, clock: stand.clock })),
    node_id: client.node_id,
    keys: client.keys,
  };
  await enrol(stand, person);
  client.signIn(opts.actor.actor_id);
  return client;
}

/** A new authority restored from `snapshot` with the same matrix and the stand's instance key. */
export async function restoreStand(
  stand: Stand,
  snapshot: AuthoritySnapshot,
  opts: { seed?: number; hooks?: AuthorityHooks; instanceKey?: KeyPair } = {},
): Promise<Stand> {
  const authority = await Authority.restoreFrom(
    snapshot,
    authorityOptions({
      instanceKey: opts.instanceKey ?? stand.authority.instanceKey,
      clock: stand.clock,
      random: mulberry32(opts.seed ?? 999).next,
      hooks: opts.hooks,
    }),
  );
  return { authority, clock: stand.clock, system: stand.system };
}

export interface SyncOutcome {
  push?: Awaited<ReturnType<Authority["push"]>>;
  pull?: Awaited<ReturnType<Authority["pull"]>>;
  recovered?: Awaited<ReturnType<Authority["recover"]>>;
  bootstrapped?: boolean;
}

/**
 * One sync round in process, the way the app's sync loop will do it: push the outbox (with the
 * client's epoch), pull since `confirmed_seq` with the client's cursor. `epoch_changed` on push,
 * `cursor_unknown` on pull or an unknown epoch in the bootstrap all lead to: build the recover
 * payload, call recover, bootstrap again. `dropPushResponse` models the server crashing (or the
 * network failing) after the commit.
 */
export async function syncOnce(
  client: ClientNode,
  authority: Authority,
  opts: { dropPushResponse?: boolean; skipPush?: boolean; skipPull?: boolean } = {},
): Promise<SyncOutcome> {
  const out: SyncOutcome = {};
  const ctx = { node_id: client.node_id };
  let epochChanged = false;
  if (!opts.skipPush) {
    const ops = client.pendingOps();
    if (ops.length > 0) {
      try {
        const res = await authority.push(ops, ctx, client.epoch ?? undefined);
        if (!opts.dropPushResponse) {
          out.push = res;
          client.applyPushResponse(res);
        }
      } catch (e) {
        if (!(e instanceof AuthorityError) || e.code !== "epoch_changed") throw e;
        epochChanged = true;
      }
    }
  }
  if (opts.skipPull && !epochChanged) return out;
  if (client.epoch !== null && !epochChanged) {
    try {
      const pull = await authority.pull(client.confirmed_seq, ctx, client.cursor);
      out.pull = pull;
      const r = client.applyPull(pull);
      if (!r.epochChanged) return out;
    } catch (e) {
      if (!(e instanceof AuthorityError) || e.code !== "cursor_unknown") throw e;
    }
  }
  // bootstrap; if the server is in an epoch we do not know, recover first
  let boot = await authority.bootstrap(ctx);
  if (client.applyBootstrap(boot).epochChanged) {
    const payload = client.detectEpochChange(boot.epoch, boot.epochs);
    if (payload) {
      out.recovered = await authority.recover(payload);
      client.applyRecoverReport(out.recovered);
    }
    client.clearReplica();
    boot = await authority.bootstrap(ctx);
    client.applyBootstrap(boot);
  }
  out.bootstrapped = true;
  return out;
}

// ----- contracts §59.1 by its definition (a model for property tests) -----

interface ModelItem {
  id: string;
  show_if?: { item: string; answer: "pass" | "fail" } | null;
}

/** A moment of the answers' time line; `at: Infinity` is "now". */
interface ModelMoment {
  at: number;
  hlc: string;
}

function modelCompare(a: ModelMoment, b: ModelMoment): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  return a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0;
}

/**
 * Contracts §59.1 read literally, for the property tests (never the code under test): by brute
 * force over every moment, recursively, independent of `countingAnswers`' single sweep. A row
 * holds from its moment (`at`, then the op clock) until the moment of the row that retracted it;
 * an item's answer at a moment is its newest row holding then; an item with a condition is
 * visible at a moment when its target (an earlier item) is visible then and the target's
 * counting answer then has the wanted verdict; a row counts at a moment when it is the item's
 * answer, the item is visible then and the item was visible at every moment in between at which
 * a row of its chain started or stopped holding. Returns the items visible now, the counting
 * answer's row id per item, and the ids of the live rows that count now (the newest or not).
 */
export function countingByDefinition(
  workOrderId: string,
  items: readonly ModelItem[],
  rows: Iterable<EntityState>,
): { visible: Set<string>; answers: Map<string, string>; counting: Set<string> } {
  const all = [...rows].filter(
    (r): r is AppendRow => r.cls === "row" && r.fields.work_order_id === workOrderId,
  );
  const byId = new Map(all.map((r) => [r.entity_id, r]));
  const moment = (r: AppendRow): ModelMoment => ({
    at: typeof r.fields.at === "number" && Number.isFinite(r.fields.at) ? r.fields.at : 0,
    hlc: r.hlc,
  });
  const index = new Map(items.map((item, i) => [item.id, i]));
  const spans = all
    .filter((r) => typeof r.fields.item_id === "string" && index.has(r.fields.item_id))
    .map((r) => {
      const by = r.retracted_by === null ? undefined : byId.get(r.retracted_by);
      return {
        row: r,
        item: r.fields.item_id as string,
        start: moment(r),
        // a retracted row whose retraction is not here never held
        end: r.retracted_by === null ? null : by ? moment(by) : moment(r),
      };
    })
    // a row that never held changes nothing
    .filter((s) => s.end === null || modelCompare(s.start, s.end) < 0);
  const holds = (s: (typeof spans)[number], m: ModelMoment) =>
    modelCompare(s.start, m) <= 0 && (s.end === null || modelCompare(m, s.end) < 0);
  const answerAt = (item: string, m: ModelMoment) => {
    let best: (typeof spans)[number] | undefined;
    for (const s of spans) {
      if (s.item !== item || !holds(s, m)) continue;
      if (!best || modelCompare(best.start, s.start) < 0) best = s;
    }
    return best;
  };
  const chainOf = (item: ModelItem): Set<string> => {
    const out = new Set<string>();
    let cond = item.show_if;
    while (cond) {
      out.add(cond.item);
      const target = items.find((i) => i.id === cond?.item);
      cond = target?.show_if;
    }
    return out;
  };
  const changesOf = (item: ModelItem): ModelMoment[] => {
    const chain = chainOf(item);
    const out: ModelMoment[] = [];
    for (const s of spans) {
      if (!chain.has(s.item)) continue;
      out.push(s.start);
      if (s.end) out.push(s.end);
    }
    return out;
  };
  const memo = new Map<string, boolean>();
  const visibleAt = (item: ModelItem, m: ModelMoment): boolean => {
    const cond = item.show_if;
    if (!cond) return true;
    const key = `${item.id}|${m.at}|${m.hlc}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const at = index.get(item.id) ?? -1;
    const targetAt = index.get(cond.item);
    const target = targetAt === undefined ? undefined : items[targetAt];
    let result = false;
    if (target && targetAt !== undefined && targetAt < at && visibleAt(target, m)) {
      const answer = countingAt(target, m);
      const pass = answer?.row.fields.pass;
      result = typeof pass === "boolean" && pass === (cond.answer === "pass");
    }
    memo.set(key, result);
    return result;
  };
  /** Whether row `s` of `item` counts at moment `m` (it holds then). */
  const countsAt = (item: ModelItem, s: (typeof spans)[number], m: ModelMoment): boolean => {
    if (!visibleAt(item, m)) return false;
    if (!item.show_if) return true;
    for (const c of changesOf(item)) {
      if (modelCompare(s.start, c) < 0 && modelCompare(c, m) <= 0 && !visibleAt(item, c)) {
        return false;
      }
    }
    return true;
  };
  const countingAt = (item: ModelItem, m: ModelMoment) => {
    const answer = answerAt(item.id, m);
    return answer && countsAt(item, answer, m) ? answer : undefined;
  };
  const now: ModelMoment = { at: Number.POSITIVE_INFINITY, hlc: "" };
  const visible = new Set(items.filter((i) => visibleAt(i, now)).map((i) => i.id));
  const answers = new Map<string, string>();
  for (const item of items) {
    const answer = countingAt(item, now);
    if (answer) answers.set(item.id, answer.row.entity_id);
  }
  const counting = new Set<string>();
  for (const s of spans) {
    if (s.end !== null) continue;
    const item = items[index.get(s.item) ?? -1];
    if (item && countsAt(item, s, now)) counting.add(s.row.entity_id);
  }
  return { visible, answers, counting };
}
