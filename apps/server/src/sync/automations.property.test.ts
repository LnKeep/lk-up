// Contracts §119 Tests: the four properties of the engine, over random rule sets and random plants
// (fast-check, a few runs each because every run is a real server): (1) idempotence — a batch handed
// again and a run executed again after a crash make no second op, no second run and no second notice;
// (2) no automation on quiet ops — a hold and a recovered outbox make no event run; (3) loop safety —
// whatever the rules, the work settles within a bound, no rule answers a rule's op, and a record takes
// at most four fills and three raises after a human op; (4) a timer never fires for a record that left
// the state, nor one that is not due, whatever the restarts, holds and restores in between — and every
// timer that is due, in its state, with its key, does.

import {
  AUTOMATION_TRIGGERS,
  type AutomationAction,
  type AutomationConditions,
  type AutomationTriggerSpec,
  PRIORITIES,
  type Priority,
  type SqliteDriver,
  SYSTEM_ACTOR_ID,
  ulid,
} from "@lkup/schema";
import { type AcceptedOp, parseHlc, woStatusWrites } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AutomationRuleRow,
  failedCondition,
  ruleOfRow,
  stepTime,
  subjectOf,
  waitInfo,
} from "./automation-match.ts";
import { type AutoWorld, autoWorld, MINUTE, type RuleSpec } from "./automation-world.ts";
import { isAutomationOp } from "./automations.ts";
import type { FollowCtx } from "./log-follower.ts";
import { derivedUlid } from "./pm.ts";

const EVENT_KINDS = AUTOMATION_TRIGGERS.filter((s) => s.kind === "event").map((s) => s.name);

// ----- generators -----

interface Ids {
  tech: string;
  manager: string;
  operator: string;
  category: string;
  team: string;
  template: string;
  line: string;
  child: string;
}

const idsOf = (w: AutoWorld): Ids => ({
  tech: w.tech.person_id,
  manager: w.manager.person_id,
  operator: w.operator.person_id,
  category: w.ids.category,
  team: w.ids.team,
  template: w.ids.template,
  line: w.ids.line,
  child: w.ids.child,
});

/** A rule over the catalog, built from names so it can be generated before the world exists. */
interface RulePlan {
  spec: AutomationTriggerSpec;
  actions: Array<{ type: string; pick: number }>;
  conditions: Array<{ key: string; pick: number }>;
  after: number;
  repeat: number;
}

/** The triggers the random plants can produce: no command makes a part cross its minimum or a purchase order wait. */
const PRODUCIBLE = AUTOMATION_TRIGGERS.filter(
  (s) => s.name !== "part.below_min" && s.name !== "purchase_order.submitted",
);

const rulePlanArb: fc.Arbitrary<RulePlan> = fc.constantFrom(...PRODUCIBLE).chain((spec) => {
  // post_webhook is the webhook service's (pass 2); everything else is in the catalog row
  const types = spec.actions.filter((a) => a !== "post_webhook");
  const keys = spec.conditions.filter((c) => c !== "shift_id");
  return fc.record({
    spec: fc.constant(spec),
    actions: fc
      .uniqueArray(fc.constantFrom(...types), {
        minLength: 1,
        maxLength: Math.min(3, types.length),
      })
      .chain((picked) =>
        fc.tuple(...picked.map((type) => fc.record({ type: fc.constant(type), pick: fc.nat(3) }))),
      ),
    conditions:
      keys.length === 0
        ? fc.constant([] as Array<{ key: string; pick: number }>)
        : fc.uniqueArray(fc.record({ key: fc.constantFrom(...keys), pick: fc.nat(3) }), {
            selector: (c) => c.key,
            maxLength: 1,
          }),
    after: fc.constantFrom(5, 15, 30),
    repeat: fc.nat(3),
  });
});

function ruleSpecOf(plan: RulePlan, ids: Ids, n: number): RuleSpec {
  const recipients: Array<AutomationAction & { type: "notify" }> = [
    { type: "notify", to: [{ role: "site_managers" }], note: null },
    { type: "notify", to: [{ assignee: true }], note: "{number}" },
    { type: "notify", to: [{ category_responsible: true }], note: null },
    { type: "notify", to: [{ person_id: ids.operator }, { team_id: ids.team }], note: null },
  ];
  const action = (type: string, pick: number): AutomationAction => {
    switch (type) {
      case "assign":
        return {
          type,
          to: [
            { person_id: ids.tech },
            { person_id: ids.manager },
            { category_responsible: true },
            { person_id: ids.tech },
          ][pick % 4] as never,
        };
      case "set_team":
        return { type, team_id: ids.team };
      case "raise_priority":
        return { type, priority: PRIORITIES[pick % PRIORITIES.length] as Priority };
      case "set_category":
        return { type, category_id: ids.category };
      case "set_due":
        return { type, minutes: [15, 30, 60, 15][pick % 4] as number };
      case "create_work_order":
        return {
          type,
          template_id: ids.template,
          assign_to: pick % 2 === 0 ? { person_id: ids.tech } : null,
        };
      default:
        return recipients[pick % recipients.length] as AutomationAction;
    }
  };
  const conditions: AutomationConditions = {};
  for (const { key, pick } of plan.conditions) {
    if (key === "asset_ids") conditions.asset_ids = [pick % 2 === 0 ? ids.line : ids.child];
    else if (key === "category_ids") conditions.category_ids = [ids.category];
    else if (key === "priorities")
      conditions.priorities = [...PRIORITIES].slice(pick % 3, (pick % 3) + 2) as Priority[];
    else if (key === "wo_types")
      conditions.wo_types = pick % 2 === 0 ? ["corrective"] : ["corrective", "inspection"];
    else if (key === "statuses")
      conditions.statuses = pick % 2 === 0 ? ["done"] : ["in_progress", "done"];
    else if (key === "downtime_reasons") conditions.downtime_reasons = ["breakdown", "other"];
  }
  const base: RuleSpec = {
    name: `R${n}`,
    owner_id: ids.manager,
    conditions,
    actions: plan.actions.map((a) => action(a.type, a.pick)),
  };
  return plan.spec.kind === "event"
    ? { ...base, event: plan.spec.name }
    : {
        ...base,
        wait: plan.spec.name,
        after_min: plan.after,
        repeat_min: plan.repeat === 0 ? null : 5 * plan.repeat,
        repeat_max: plan.repeat,
      };
}

type Cmd =
  | {
      t: "wo";
      priority: number;
      assignee: number;
      category: boolean;
      due: number;
      asset: number;
      type: number;
    }
  | { t: "woEdit"; i: number; field: number; v: number }
  | { t: "woStep"; i: number }
  | { t: "req"; priority: number; asset: number }
  | { t: "reqReject"; i: number }
  | { t: "stop"; asset: number; reason: number }
  | { t: "stopEnd"; i: number }
  | { t: "advance"; minutes: number }
  | { t: "hold"; inner: Cmd }
  | { t: "restart" }
  | { t: "settle" };

const humanCmd: fc.Arbitrary<Cmd> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("wo" as const),
      priority: fc.nat(3),
      assignee: fc.nat(2),
      category: fc.boolean(),
      due: fc.nat(3),
      asset: fc.nat(2),
      type: fc.nat(1),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant("req" as const), priority: fc.nat(3), asset: fc.nat(2) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("stop" as const), asset: fc.nat(2), reason: fc.nat(2) }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("woStep" as const), i: fc.nat(9) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("woEdit" as const),
      i: fc.nat(9),
      field: fc.nat(4),
      v: fc.nat(3),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("reqReject" as const), i: fc.nat(9) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("stopEnd" as const), i: fc.nat(9) }) },
);

// ----- the plant -----

interface Plant {
  w: AutoWorld;
  ids: Ids;
  wos: string[];
  reqs: string[];
  stops: string[];
  /** The ops pushed as loud and as quiet human ops (kept as pushed: a restore replaces the log). */
  loud: AcceptedOp[];
  quiet: AcceptedOp[];
  /** Batches applied twice in a row (`double`), and those where the second apply changed a row. */
  applies: number;
  doubled: string[];
}

/** Every row the consumer writes, as one string. */
const dump = (db: SqliteDriver): string =>
  JSON.stringify({
    rules: db.all(
      "SELECT id, active, paused_reason, paused_at, failures FROM automation_rule ORDER BY id",
    ),
    runs: db.all("SELECT * FROM automation_run ORDER BY id"),
    timers: db.all("SELECT * FROM automation_timer ORDER BY id"),
  });

async function plant(plans: RulePlan[], opts: { double?: boolean } = {}): Promise<Plant> {
  const w = await autoWorld();
  const ids = idsOf(w);
  plans.forEach((p, n) => {
    w.rule(ruleSpecOf(p, ids, n));
  });
  w.s.clock.advance(1000);
  const p: Plant = {
    w,
    ids,
    wos: [],
    reqs: [],
    stops: [],
    loud: [],
    quiet: [],
    applies: 0,
    doubled: [],
  };
  if (opts.double) {
    // The follower hands each batch once; here the consumer is called with it twice in a row, in the
    // same transaction: the second call must change nothing (119.12, «a re-handed batch writes nothing twice»).
    const svc = w.svc() as unknown as { apply(ops: readonly AcceptedOp[], ctx: FollowCtx): void };
    const real = svc.apply.bind(svc);
    svc.apply = (ops, ctx) => {
      real(ops, ctx);
      const once = dump(ctx.db);
      real(ops, ctx);
      p.applies += 1;
      if (dump(ctx.db) !== once) p.doubled.push(`batch from seq ${ops[0]?.server_seq}`);
    };
  }
  return p;
}

const assetOf = (p: Plant, pick: number): string | null =>
  pick === 0 ? p.ids.line : pick === 1 ? p.ids.child : null;

/** The op ids the log gained during `fn`, in order. */
async function opsDuring(p: Plant, fn: () => Promise<void>): Promise<AcceptedOp[]> {
  const before = p.w.runtime().authority.seq_high;
  await fn();
  const auth = p.w.runtime().authority;
  return auth.log.filter((e) => e.op.server_seq > before).map((e) => e.op);
}

async function exec(p: Plant, cmd: Cmd, quiet = false): Promise<void> {
  const { w, ids } = p;
  const store = (): ReturnType<AutoWorld["state"]> => undefined;
  void store;
  const mark = async (fn: () => Promise<void>): Promise<void> => {
    const ops = await opsDuring(p, fn);
    for (const op of ops) (quiet ? p.quiet : p.loud).push(op);
  };
  const state = (entity: string, id: string) => w.state(entity, id);
  switch (cmd.t) {
    case "wo":
      await mark(async () => {
        const due = [null, 20, 90, -5][cmd.due % 4];
        const id = await w.write("work_order", "create", {
          site_id: w.site,
          title: `WO ${p.wos.length}`,
          status: "open",
          type: ["corrective", "inspection"][cmd.type % 2],
          priority: PRIORITIES[cmd.priority % 4],
          ...(cmd.assignee === 1 ? { assignee_id: ids.tech } : {}),
          ...(cmd.category ? { category_id: ids.category } : {}),
          ...(due == null ? {} : { due_at: w.s.clock.now() + due * MINUTE }),
          ...(assetOf(p, cmd.asset) ? { asset_id: assetOf(p, cmd.asset) } : {}),
        });
        p.wos.push(id);
      });
      return;
    case "woEdit": {
      const id = p.wos[cmd.i % Math.max(1, p.wos.length)];
      if (!id) return;
      const current = state("work_order", id);
      if (current?.cls !== "editable" || current.fields.status === "done") return;
      const patch: Record<string, unknown> =
        cmd.field === 0
          ? { priority: PRIORITIES[cmd.v % 4] }
          : cmd.field === 1
            ? { assignee_id: cmd.v % 2 === 0 ? ids.manager : null }
            : cmd.field === 2
              ? { category_id: cmd.v % 2 === 0 ? ids.category : null }
              : cmd.field === 3
                ? { due_at: cmd.v % 2 === 0 ? w.s.clock.now() + 30 * MINUTE : null }
                : { team_id: cmd.v % 2 === 0 ? ids.team : null };
      await mark(async () => {
        await w.write("work_order", "update", patch, id);
      });
      return;
    }
    case "woStep": {
      const id = p.wos[cmd.i % Math.max(1, p.wos.length)];
      if (!id) return;
      const current = state("work_order", id);
      if (current?.cls !== "editable") return;
      const from = String(current.fields.status ?? "open");
      const to = from === "open" ? "in_progress" : from === "in_progress" ? "done" : null;
      if (!to) return;
      await mark(async () => {
        const now = w.s.clock.now();
        const writes = woStatusWrites({
          workOrderId: id,
          from,
          to,
          now,
          personId: ids.manager,
        } as never).map((x) =>
          x.kind === "append"
            ? {
                ...x,
                entity_id: ulid(now),
                payload: { ...x.payload, by: SYSTEM_ACTOR_ID, at: now },
              }
            : { ...x, payload: { ...x.payload, updated_at: now } },
        );
        const res = await w.runtime().instanceOps(
          writes.map((x) => ({
            entity: x.entity,
            entity_id: x.entity_id ?? ulid(now),
            kind: x.kind,
            payload: x.payload,
          })) as never,
        );
        if (res.rejected.length > 0)
          throw new Error(`transition refused: ${res.rejected[0]?.reason}`);
      });
      return;
    }
    case "req":
      await mark(async () => {
        const id = await w.write("request", "create", {
          site_id: w.site,
          title: `REQ ${p.reqs.length}`,
          priority: PRIORITIES[cmd.priority % 4],
          reporter_id: ids.operator,
          ...(assetOf(p, cmd.asset) ? { asset_id: assetOf(p, cmd.asset) } : {}),
        });
        p.reqs.push(id);
      });
      return;
    case "reqReject": {
      const id = p.reqs[cmd.i % Math.max(1, p.reqs.length)];
      if (!id) return;
      const current = state("request", id);
      if (current?.cls !== "editable" || (current.fields.status ?? "new") !== "new") return;
      await mark(async () => {
        await w.write("request", "update", { status: "rejected", reject_reason: "no" }, id);
      });
      return;
    }
    case "stop":
      await mark(async () => {
        const id = await w.write("downtime_event", "create", {
          site_id: w.site,
          asset_id: assetOf(p, cmd.asset % 2) ?? ids.child,
          started_at: w.s.clock.now(),
          reason: ["breakdown", "planned", "other"][cmd.reason % 3],
        });
        p.stops.push(id);
      });
      return;
    case "stopEnd": {
      const id = p.stops[cmd.i % Math.max(1, p.stops.length)];
      if (!id) return;
      const current = state("downtime_event", id);
      if (current?.cls !== "editable" || current.fields.ended_at != null) return;
      await mark(async () => {
        await w.write("downtime_event", "update", { ended_at: w.s.clock.now() }, id);
      });
      return;
    }
    case "advance":
      w.s.clock.advance(cmd.minutes * MINUTE);
      return;
    case "hold":
      await w.runtime().holdSideEffects(() => exec(p, cmd.inner, true));
      return;
    case "restart":
      await w.reopen();
      await w.svc().idle();
      return;
    case "settle":
      await w.settle();
      return;
  }
}

/** The event ids a set of ops would have made: `derivedUlid(physical, "event|op|kind")` for every catalog kind. */
function eventIdsOf(ops: Iterable<AcceptedOp>): Set<string> {
  const out = new Set<string>();
  for (const op of ops) {
    const physical = parseHlc(op.hlc).physical;
    for (const kind of EVENT_KINDS) out.add(derivedUlid(physical, `event|${op.op_id}|${kind}`));
  }
  return out;
}

const allOps = (p: Plant): AcceptedOp[] =>
  p.w
    .runtime()
    .authority.log.map((e) => e.op)
    .filter((o) => o.result.status === "accepted");

const rows = (p: Plant) => ({
  runs: p.w
    .runs()
    .map((r) => [
      r.id,
      r.status,
      r.error,
      r.results
        ? JSON.parse(r.results).map(
            (x: { type: string; status: string; reason: string | null }) => [
              x.type,
              x.status,
              x.reason,
            ],
          )
        : null,
    ]),
  timers: p.w.timers().map((t) => [t.id, t.state_key, t.step, t.next_at]),
});

const NUM_RUNS = 12;

/** What the random scenarios really did, so a property that checks nothing cannot pass for good. */
const seen = {
  applies: 0,
  doneRuns: 0,
  crashRuns: 0,
  ruleOps: 0,
  eventRuns: 0,
  quietOps: 0,
  fills: 0,
  raises: 0,
  waitRuns: 0,
  fired: 0,
  stale: 0,
  rekeyed: 0,
  restores: 0,
  limited: 0,
  floods: 0,
};

// ----- (1) idempotence -----

describe("property: idempotence (119.12)", () => {
  it("a batch handed again, and a run executed again after a crash, add no run, no op and no notice", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(rulePlanArb, { minLength: 2, maxLength: 6 }),
        fc.array(humanCmd, { minLength: 3, maxLength: 12 }),
        fc.array(fc.nat(9), { maxLength: 4 }),
        async (plans, cmds, crashes) => {
          // notify to a named person or the managers only: whom an `{assignee}` reaches can change
          // between a first try and its re-run, which is not what this property is about
          const stable = plans.map((p) => ({
            ...p,
            actions: p.actions.map((a) => (a.type === "notify" ? { ...a, pick: a.pick % 1 } : a)),
          }));
          const p = await plant(stable, { double: true });
          try {
            for (const cmd of cmds) {
              await exec(p, cmd);
              p.w.s.clock.advance(MINUTE);
              await p.w.settle();
            }
            p.w.s.clock.advance(120 * MINUTE);
            await p.w.settle();

            // (a) every batch the follower handed was applied twice (see `plant`): the second left no mark
            expect(p.doubled, "rows changed by a second apply of the same batch").toEqual([]);
            seen.applies += p.applies;
            const db = p.w.runtime().db;
            const notes = p.w.notes().length;
            const seq = p.w.runtime().authority.seq_high;
            const runsBefore = rows(p).runs;
            // (b) some finished runs executed again, as after a crash before their results were written
            const done = p.w.runs().filter((r) => r.status !== "pending");
            seen.doneRuns += p.w.runs().filter((r) => r.status === "done").length;
            for (const n of crashes) {
              const run = done[n % Math.max(1, done.length)];
              if (!run) continue;
              seen.crashRuns += 1;
              db.run(
                "UPDATE automation_run SET status = 'pending', results = NULL, finished_at = NULL, next_at = $now, attempts = 0 WHERE id = $id",
                { id: run.id, now: p.w.s.clock.now() },
              );
            }
            await p.w.settle();
            expect(p.w.runtime().authority.seq_high).toBe(seq);
            expect(p.w.notes().length).toBe(notes);
            expect(p.w.runs().filter((r) => r.status === "pending")).toEqual([]);
            // the same runs, each ending as it ended the first time
            expect(rows(p).runs.map((r) => [r[0], r[1]])).toEqual(
              runsBefore.map((r) => [r[0], r[1]]),
            );
          } finally {
            p.w.close();
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  }, 240_000);
});

// ----- (2) no automation on quiet ops -----

describe("property: quiet ops make no event run (119.13)", () => {
  it("random pushes, holds and a phone's outbox recovered after a restore: every event run comes from a loud op without _rule", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(rulePlanArb, { minLength: 2, maxLength: 6 }),
        fc.array(
          fc.oneof(
            humanCmd.map((c) => ({ hold: false, c })),
            humanCmd.map((c) => ({ hold: true, c })),
          ),
          {
            minLength: 4,
            maxLength: 14,
          },
        ),
        fc.boolean(),
        async (plans, steps, withRestore) => {
          const p = await plant(plans);
          try {
            for (const s of steps) {
              if (s.hold) await exec(p, { t: "hold", inner: s.c });
              else await exec(p, s.c);
              p.w.s.clock.advance(MINUTE);
              await p.w.settle();
            }
            if (withRestore) {
              // a phone's unsent outbox, then a restore without the journal: the outbox comes back through /sync/recover, quiet
              const snapshot = p.w.runtime().snapshot();
              p.w.s.clock.advance(MINUTE);
              const made = await p.w.tech.node.localWrite({
                entity: "work_order",
                kind: "create",
                payload: {
                  site_id: p.w.site,
                  title: "offline",
                  status: "open",
                  priority: "low",
                  type: "corrective",
                },
              });
              const restored = await p.w.runtime().restore({ file: snapshot.file, journal: false });
              expect("epoch" in restored).toBe(true);
              await p.w.svc().idle();
              const out = await p.w.tech.sync();
              expect(out.recovered ?? out.push).toBeDefined();
              for (const e of p.w.runtime().authority.log) {
                if (e.op.entity_id === made.entity_id) p.quiet.push(e.op);
              }
              await p.w.settle();
            }
            seen.quietOps += p.quiet.length;
            seen.eventRuns += p.w.runs().filter((r) => r.epoch !== null).length;
            const quietIds = eventIdsOf(p.quiet);
            const loudIds = eventIdsOf(p.loud.filter((o) => !isAutomationOp(o)));
            for (const run of p.w.runs()) {
              if (run.epoch === null) continue; // a wait's run: its source is a timer
              expect(quietIds.has(run.source), `run ${run.id} of a quiet op`).toBe(false);
              expect(loudIds.has(run.source), `run ${run.id} has no loud op behind it`).toBe(true);
            }
          } finally {
            p.w.close();
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  }, 300_000);
});

// ----- (3) loop safety -----

/**
 * The one cascade the catalog allows: a work order made by a rule (`create_work_order` on a stop)
 * is a `work_order.created` that a second rule would answer, if a rule's op counted as an event.
 * Every plant of this property carries the pair, whatever else the generator adds.
 */
const CHAIN: RulePlan[] = [
  {
    spec: AUTOMATION_TRIGGERS.find((s) => s.name === "downtime.started") as AutomationTriggerSpec,
    actions: [{ type: "create_work_order", pick: 0 }],
    conditions: [],
    after: 5,
    repeat: 0,
  },
  {
    spec: AUTOMATION_TRIGGERS.find((s) => s.name === "work_order.created") as AutomationTriggerSpec,
    actions: [{ type: "raise_priority", pick: 3 }],
    conditions: [],
    after: 5,
    repeat: 0,
  },
];

describe("property: loop safety (119.8)", () => {
  it("the work settles within a bound, no rule answers a rule's op, a record takes at most four fills and three raises per human op, creations are bounded", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(rulePlanArb, { minLength: 2, maxLength: 8 }),
        fc.array(
          fc.oneof(
            humanCmd,
            fc.record({
              t: fc.constant("advance" as const),
              minutes: fc.constantFrom(3, 10, 40, 200),
            }),
          ),
          { minLength: 4, maxLength: 16 },
        ),
        async (random, cmds) => {
          const plans = [...CHAIN, ...random];
          const p = await plant(plans);
          try {
            let loudOps = 0;
            for (const cmd of cmds) {
              const ops = await opsDuring(p, () => exec(p, cmd));
              loudOps += ops.filter(
                (o) => !isAutomationOp(o) && o.entity !== "notification",
              ).length;
              p.w.s.clock.advance(MINUTE);
              const rounds = await p.w.settle(30);
              // quiescence: the pass, the tick and the pump leave nothing to do within a bound
              expect(rounds, "rounds to settle").toBeLessThanOrEqual(12);
            }
            const ops = allOps(p);
            // (a) no run's source is an event of a rule's own op
            const ruleIds = eventIdsOf(ops.filter((o) => isAutomationOp(o)));
            for (const run of p.w.runs()) {
              if (run.epoch !== null)
                expect(ruleIds.has(run.source), `run ${run.id} answers a rule's op`).toBe(false);
            }
            // (b) per record, after each human op: fills and raises are bounded
            const fills = new Map<string, number>();
            const raises = new Map<string, number>();
            const FILL = ["assignee_id", "team_id", "category_id", "due_at"];
            for (const op of ops) {
              if (op.entity !== "work_order" && op.entity !== "request") continue;
              const key = `${op.entity}/${op.entity_id}`;
              if (!isAutomationOp(op)) {
                fills.set(key, 0);
                raises.set(key, 0);
                continue;
              }
              if (op.kind !== "update") continue;
              const payload = op.payload;
              const f = FILL.filter((k) => k in payload).length;
              if (f > 0) fills.set(key, (fills.get(key) ?? 0) + f);
              if (f > 0) seen.fills += f;
              if ("priority" in payload) raises.set(key, (raises.get(key) ?? 0) + 1);
              if ("priority" in payload) seen.raises += 1;
              expect(fills.get(key) ?? 0, `fills of ${key}`).toBeLessThanOrEqual(4);
              expect(raises.get(key) ?? 0, `raises of ${key}`).toBeLessThanOrEqual(3);
            }
            // (c) the work orders rules made are bounded by the events that can make them
            const made = ops.filter(
              (o) => o.entity === "work_order" && o.kind === "create" && isAutomationOp(o),
            ).length;
            const creators = plans.filter((r) =>
              r.actions.some((a) => a.type === "create_work_order"),
            ).length;
            expect(made).toBeLessThanOrEqual(loudOps * Math.max(1, creators));
            // (d) every rule-made op is one the allow-list knows
            const ruleOps = ops.filter((o) => isAutomationOp(o));
            seen.ruleOps += ruleOps.length;
            seen.waitRuns += p.w.runs().filter((r) => r.epoch === null).length;
            for (const op of ruleOps) {
              expect(["work_order", "request", "downtime_event"]).toContain(op.entity);
              expect(["create", "update"]).toContain(op.kind);
              expect("status" in op.payload && op.kind === "update").toBe(false);
            }
          } finally {
            p.w.close();
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  }, 300_000);
});

// ----- (4) a timer never fires for a record that left the state -----

/**
 * The one way a timer is left with an old key: a record edited during a hold stays in its state as
 * another episode. Twelve random plants do not always draw it (a gate of 04.10 saw none), so the
 * property runs this plant first, whatever the dice add.
 */
const REKEYED: RulePlan[] = (["work_order.unassigned", "work_order.overdue"] as const).map(
  (name) => ({
    spec: AUTOMATION_TRIGGERS.find((s) => s.name === name) as AutomationTriggerSpec,
    actions: [{ type: "notify", pick: 0 }],
    conditions: [],
    after: 5,
    repeat: 0,
  }),
);

describe("property: timers (119.9, 119.10)", () => {
  it("a wait run exists exactly for the due timers whose record is still in the state with the timer's key — through holds, restarts and a restore", async () => {
    const waitPlan = rulePlanArb.filter((r) => r.spec.kind === "wait");
    await fc.assert(
      fc.asyncProperty(
        fc.array(waitPlan, { minLength: 1, maxLength: 5 }),
        fc.array(
          fc.oneof(
            humanCmd.map((c) => ({ kind: "do" as const, c })),
            humanCmd.map((c) => ({ kind: "hold" as const, c })),
            fc.record({
              kind: fc.constant("tick" as const),
              minutes: fc.constantFrom(1, 4, 6, 12, 40),
            }),
            fc.record({ kind: fc.constant("restart" as const) }),
            // records that wait, then leave their state during a hold: their timers stay behind
            fc.record({
              kind: fc.constant("quietLeave" as const),
              minutes: fc.constantFrom(6, 12, 40),
            }),
            fc.record({ kind: fc.constant("restore" as const), journal: fc.boolean() }),
          ),
          { minLength: 5, maxLength: 16 },
        ),
        async (plans, steps) => {
          const p = await plant(plans);
          let snapshot: { file: string } | null = null;
          try {
            for (const s of steps) {
              if (s.kind === "do") await exec(p, s.c);
              else if (s.kind === "hold") await exec(p, { t: "hold", inner: s.c });
              else if (s.kind === "restart") await exec(p, { t: "restart" });
              else if (s.kind === "quietLeave") {
                for (const cmd of [
                  { t: "req", priority: 1, asset: 1 },
                  { t: "wo", priority: 0, assignee: 0, category: false, due: 1, asset: 1, type: 0 },
                  { t: "wo", priority: 0, assignee: 0, category: false, due: 1, asset: 1, type: 0 },
                  { t: "stop", asset: 1, reason: 0 },
                ] as Cmd[]) {
                  await exec(p, cmd);
                }
                await p.w.settle();
                // Quietly: one request rejected, one work order done and one stop ended (they leave the
                // state), and another work order has its assignee and its due date written again
                // (it stays in the state with another key).
                const first = p.wos.length - 2;
                const second = p.wos.length - 1;
                for (const cmd of [
                  { t: "reqReject", i: p.reqs.length - 1 },
                  { t: "woStep", i: first },
                  { t: "woStep", i: first },
                  { t: "woEdit", i: second, field: 1, v: 1 },
                  { t: "woEdit", i: second, field: 3, v: 0 },
                  { t: "stopEnd", i: p.stops.length - 1 },
                ] as Cmd[]) {
                  await exec(p, { t: "hold", inner: cmd });
                }
                p.w.s.clock.advance(s.minutes * MINUTE);
                await p.w.s.runtime.followers.runNow();
                await checkTick(p);
                await p.w.settle();
              } else if (s.kind === "restore") {
                if (!snapshot) snapshot = p.w.runtime().snapshot();
                else {
                  p.w.runtime().journal.exportNow();
                  const res = await p.w
                    .runtime()
                    .restore({ file: snapshot.file, journal: s.journal });
                  expect("epoch" in res).toBe(true);
                  seen.restores += 1;
                  await p.w.svc().idle();
                  // A restart of a restored server whose new epoch was still empty used to seed the
                  // plant a second time (`seedIfEmpty` read the epoch's own `seq_high`; fixed in
                  // contracts §126.5). The write stays: it keeps this scenario's figures as they were.
                  await p.w.write("asset", "create", {
                    site_id: p.w.site,
                    name: "after the restore",
                    kind: "machine",
                  });
                }
              } else {
                p.w.s.clock.advance(s.minutes * MINUTE);
                await p.w.s.runtime.followers.runNow();
                await checkTick(p);
                await p.w.settle();
              }
            }
            p.w.s.clock.advance(60 * MINUTE);
            await p.w.s.runtime.followers.runNow();
            await checkTick(p);
          } finally {
            p.w.close();
          }
        },
      ),
      {
        numRuns: NUM_RUNS,
        examples: [[REKEYED, [{ kind: "quietLeave" as const, minutes: 40 }]]],
      },
    );
  }, 300_000);
});

/**
 * One tick, judged against an oracle written from the section alone: the timers due now, the
 * records as they are, the rules as stored. A due timer makes a run iff its rule is active, its
 * record is live and in the wait's state with the timer's key, and the conditions hold; every run
 * the tick made is for such a timer and is not earlier than `anchor + (after + step × repeat)`.
 */
async function checkTick(p: Plant): Promise<void> {
  const { w } = p;
  const now = w.s.clock.now();
  const store = w.runtime().authority.store;
  const rules = new Map(
    w
      .runtime()
      .db.all<AutomationRuleRow>("SELECT * FROM automation_rule")
      .map((r) => [r.id, ruleOfRow(r)] as const),
  );
  const due = w.timers().filter((t) => t.next_at !== null && t.next_at <= now);
  const expected = new Set<string>();
  let rekeyed = 0;
  for (const t of due) {
    const rule = rules.get(t.rule_id);
    if (rule?.active !== true || rule.kind !== "wait") continue;
    const subject = subjectOf(store, t.entity as never, t.entity_id);
    if (!subject) continue;
    const info = waitInfo(rule.trigger as never, subject.state);
    if (info && info.key !== t.state_key) rekeyed += 1;
    if (!info || info.key !== t.state_key) continue;
    if (failedCondition(store, rule, subject) !== null) continue;
    expected.add(t.id);
  }
  const before = new Set(w.runs().map((r) => r.id));
  w.svc().runNow();
  const fresh = w.runs().filter((r) => !before.has(r.id) && r.epoch === null);
  const fired = new Set(fresh.map((r) => r.source));
  expect([...fired].sort(), "timers that fired").toEqual([...expected].sort());
  seen.fired += fired.size;
  seen.stale += due.length - expected.size;
  seen.rekeyed += rekeyed;
  for (const run of fresh) {
    const timer = due.find((t) => t.id === run.source);
    const rule = rules.get(run.rule_id);
    if (!timer || !rule) throw new Error(`run ${run.id} has no timer or rule behind it`);
    expect(run.created_at).toBeGreaterThanOrEqual(stepTime(rule, timer.anchor_at, run.step));
    expect(run.step).toBe(timer.step);
  }
}

// ----- (5) a burst is cut, never punished (review A) -----

/** What the engine must do with a stream of events for one rule (119.7, 119.14), as a pure model. */
function burstModel(stream: Array<{ at: number; size: number }>, cap: number) {
  const accepted: number[] = [];
  const hit = new Set<number>();
  let limited = 0;
  let paused = false;
  for (const { at, size } of stream) {
    for (let i = 0; i < size && !paused; i++) {
      if (accepted.filter((t) => t > at - MINUTE).length < cap) {
        accepted.push(at);
        continue;
      }
      limited += 1;
      const bucket = Math.floor(at / MINUTE);
      hit.add(bucket);
      // The limit was hit in three consecutive minutes: a loop, not a burst.
      if (hit.has(bucket - 1) && hit.has(bucket - 2)) paused = true;
    }
  }
  return { accepted, limited, paused };
}

describe("property: a burst is cut, never punished (119.7, 119.14)", () => {
  it("whatever the stream: at most 60 runs a rule in any minute are planned to execute, the excess is skipped rate_limited, and the rule pauses (flood) only when the limit was hit in three consecutive minutes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            gap: fc.constantFrom(0, 400, 20_000, 59_000, 60_000, 61_000, 130_000),
            size: fc.integer({ min: 1, max: 140 }),
          }),
          { minLength: 1, maxLength: 7 },
        ),
        fc.integer({ min: 0, max: MINUTE - 1 }),
        async (bursts, offset) => {
          const w = await autoWorld();
          try {
            const id = w.rule({
              name: "Burst",
              event: "work_order.created",
              actions: [{ type: "raise_priority", priority: "high" }],
            });
            // Where in its minute the stream starts matters for the buckets: a random offset.
            w.s.clock.advance(MINUTE - (w.s.clock.now() % MINUTE) + offset);
            const stream: Array<{ at: number; size: number }> = [];
            for (const { gap, size } of bursts) {
              w.s.clock.advance(gap);
              const at = w.s.clock.now();
              const writes = Array.from({ length: size }, (_, i) => ({
                entity: "work_order",
                entity_id: ulid(at + i),
                kind: "create" as const,
                payload: {
                  site_id: w.site,
                  title: `B${i}`,
                  status: "open",
                  type: "corrective",
                  priority: "low",
                  created_at: at,
                  updated_at: at,
                },
              }));
              const res = await w.runtime().instanceOps(writes);
              expect(res.rejected).toEqual([]);
              await w.runtime().followers.runNow();
              stream.push({ at, size });
            }
            await w.settle();

            const model = burstModel(stream, 60);
            const runs = w.runs(id);
            const planned = runs.filter((r) => r.error !== "rate_limited");
            const cut = runs.filter((r) => r.error === "rate_limited");
            // the cap, in every minute: no window of 60 s holds more than 60 planned runs
            for (const r of planned) {
              const inWindow = planned.filter(
                (x) => x.created_at > r.created_at - MINUTE && x.created_at <= r.created_at,
              ).length;
              expect(inWindow).toBeLessThanOrEqual(60);
            }
            // the excess is skipped, written, never retried; the planned ones are executed
            expect(cut.every((r) => r.status === "skipped")).toBe(true);
            expect(planned.every((r) => r.status === "done")).toBe(true);
            expect(planned.map((r) => r.created_at)).toEqual(model.accepted);
            expect(cut).toHaveLength(model.limited);
            // the pause: only for the limit hit in three consecutive minutes
            const row = w
              .runtime()
              .db.get<{ active: number; paused_reason: string | null }>(
                "SELECT active, paused_reason FROM automation_rule WHERE id = $id",
                { id },
              );
            expect(row?.paused_reason).toBe(model.paused ? "flood" : null);
            expect(row?.active).toBe(model.paused ? 0 : 1);
            // a stream that fits in one minute is a burst, whatever its size
            const first = stream[0]?.at ?? 0;
            const last = stream[stream.length - 1]?.at ?? 0;
            if (last - first < MINUTE) expect(row?.paused_reason).toBeNull();
            seen.limited += cut.length;
            if (model.paused) seen.floods += 1;
          } finally {
            w.close();
          }
        },
      ),
      {
        numRuns: 12,
        // a loop, always among the cases: the cap hit three minutes in a row pauses the rule
        examples: [
          [
            [
              { gap: 0, size: 70 },
              { gap: 60_000, size: 70 },
              { gap: 60_000, size: 70 },
            ],
            0,
          ],
        ],
      },
    );
    // 12 plants of up to 7 bursts of 140 work orders: about 30 s on the Windows PC under Node and Bun,
    // alone, so the default 20 s timeout cut it. The property is unchanged; only the time it is allowed.
  }, 120_000);
});

describe("the scenarios do something", () => {
  it("the random plants made runs, rule ops, quiet ops, firings, stale timers and restores", () => {
    // Printed on a failure: what the generators covered.
    expect(seen.applies, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.doneRuns, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.crashRuns, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.ruleOps, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.fills, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.quietOps, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.eventRuns, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.waitRuns, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.fired, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.stale, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.rekeyed, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.restores, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.limited, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.floods, JSON.stringify(seen)).toBeGreaterThan(0);
  });
});
