// Property tests of the out-of-limits rule (contracts §38, §48; CLAUDE.md: the sync core has
// property tests) over an in-memory authority on the real matrix: random typed checklists (number
// items with limits, pass/fail items with or without `fail_creates_wo`) and answer sequences, runs
// at random moments by one or two runners with restarts in between — exactly one corrective per
// out-of-limits answer and per Fail on a flagged item, none for the others, nothing twice,
// nothing refused.

import { Authority, mulberry32, type Op, type PushResult, signOp, testkit } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NotificationDraft } from "./notify-rules.ts";
import {
  formatLimits,
  formatReading,
  OutOfLimitsRule,
  outOfLimits,
  outOfLimitsIds,
} from "./out-of-limits.ts";
import type { InstanceWrite } from "./runtime.ts";

const PROPERTY_TIMEOUT_MS = 60_000;
const { SITE_1, T0 } = testkit;

interface Item {
  id: string;
  label: string;
  kind: "number" | "pass_fail";
  unit?: string;
  min?: number;
  max?: number;
  /** Contracts §48: a Fail on this pass/fail item asks for a corrective work order. */
  fail_creates_wo?: boolean;
}

/** Whether the rule acts on this answer (the model the property checks the rule against). */
function triggers(item: Item, step: { value: number; pass: boolean }): boolean {
  if (item.kind === "number") {
    return outOfLimits({ min: item.min ?? null, max: item.max ?? null }, step.value);
  }
  return !step.pass && item.fail_creates_wo === true;
}

interface World {
  clock: testkit.ManualClock;
  authority: Authority;
  system: testkit.TestNode;
  tech: testkit.TestNode;
  drafts: NotificationDraft[];
  push(writes: readonly InstanceWrite[]): Promise<PushResult>;
  runner(): OutOfLimitsRule;
  restart(): Promise<void>;
}

async function world(seed: number): Promise<World> {
  const clock = new testkit.ManualClock(T0);
  // The system's ops pass the matrix like the server's instance-signed ones (notifications).
  const stand = await testkit.createStand({ seed, clock, systemWrites: true });
  const { system } = stand;
  const tech = await testkit.createTestNode({
    seed: seed + 77,
    actor: testkit.actor(`tech${seed}`, "technician", [SITE_1]),
    clock,
  });
  await testkit.enrol(stand, tech);
  const w: World = {
    clock,
    authority: stand.authority,
    system,
    tech,
    drafts: [],
    async push(writes) {
      const ops: Op[] = [];
      for (const x of writes) {
        ops.push(
          await signOp(
            {
              op_id: x.op_id ?? system.newId(),
              hlc: system.hlc.send(),
              node_id: system.node_id,
              actor_id: system.actor.actor_id,
              entity: x.entity,
              entity_id: x.entity_id,
              kind: x.kind,
              payload: x.payload,
              schema_v: 1,
            },
            system.keys.privateKey,
          ),
        );
      }
      return w.authority.push(ops, { node_id: system.node_id });
    },
    runner() {
      return new OutOfLimitsRule({
        state: () => w.authority.store,
        push: (x) => w.push(x),
        // What `Notifier.notify` does: a draft whose fixed id is already in state is left out.
        notify: async (drafts) => {
          const fresh = drafts.filter(
            (d) => d.id !== undefined && !w.authority.store.get("notification", d.id),
          );
          w.drafts.push(...fresh);
          if (fresh.length === 0) return;
          const now = clock.now();
          await w.push(
            fresh.map((d) => ({
              entity: "notification",
              entity_id: d.id as string,
              kind: "create",
              payload: {
                person_id: d.person_id,
                kind: d.kind,
                entity: d.entity,
                entity_id: d.entity_id,
                params: d.params,
                read_at: null,
                created_at: now,
                updated_at: now,
              },
            })),
          );
        },
        clock,
      });
    },
    async restart() {
      const old = w.authority;
      const fresh = new Authority(
        testkit.authorityOptions({
          instanceKey: old.instanceKey,
          clock,
          random: mulberry32(seed + 7).next,
          epochs: [{ id: old.epoch, restored_from_epoch: null, restored_seq: null }],
          writeCheck: testkit.systemWriteCheck,
        }),
      );
      await fresh.loadLog(old.log.map((e) => e.op));
      for (const node of [system, tech]) {
        fresh.setActor(node.actor);
        await fresh.registerNode({
          node_id: node.node_id,
          actor_id: node.actor.actor_id,
          public_key: node.keys.publicKeyB64,
          revoked: false,
        });
      }
      w.authority = fresh;
    },
  };
  return w;
}

const arbNumberItem = (index: number): fc.Arbitrary<Item> =>
  fc
    .record({
      lo: fc.option(fc.integer({ min: -50, max: 150 }), { nil: undefined }),
      span: fc.integer({ min: 0, max: 60 }),
      hasMax: fc.boolean(),
      unit: fc.option(fc.constantFrom("°C", "bar", "mm", "h"), { nil: undefined }),
    })
    .map(({ lo, span, hasMax, unit }) => {
      const item: Item = { id: `i${index}`, label: `Item ${index}`, kind: "number" };
      if (unit) item.unit = unit;
      if (lo !== undefined) item.min = lo;
      if (hasMax) item.max = (lo ?? 0) + span;
      return item;
    });

const arbPassFailItem = (index: number): fc.Arbitrary<Item> =>
  fc.boolean().map((flag) => {
    const item: Item = { id: `i${index}`, label: `Item ${index}`, kind: "pass_fail" };
    if (flag) item.fail_creates_wo = true;
    return item;
  });

const arbItem = (index: number): fc.Arbitrary<Item> =>
  fc.oneof(arbNumberItem(index), arbPassFailItem(index));

const arbChecklist = fc
  .integer({ min: 1, max: 4 })
  .chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => arbItem(i))));

const arbSteps = fc.array(
  fc.record({
    item: fc.integer({ min: 0, max: 3 }),
    value: fc.integer({ min: -80, max: 260 }),
    pass: fc.boolean(),
    gapMs: fc.integer({ min: 1_000, max: 3_600_000 }),
    run: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
    restart: fc.boolean(),
  }),
  { minLength: 3, maxLength: 25 },
);

function refusals(w: World): string[] {
  return w.authority.log
    .filter((e) => e.receipt.result.status === "rejected")
    .map((e) => `${e.op.entity} ${e.op.kind}: ${e.receipt.result.reason}`);
}

describe("out-of-limits properties (contracts §38)", () => {
  it(
    "exactly one corrective per out-of-limits answer and per Fail on a flagged item, none for the others, whatever the runners and restarts",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          arbChecklist,
          arbSteps,
          fc.integer({ min: 1, max: 1_000_000 }),
          async (items, steps, seed) => {
            const w = await world(seed);
            const { system, tech } = w;
            const woId = system.newId();
            await testkit.pushAccepted(w.authority, system, [
              await system.op("work_order", woId, "create", {
                site_id: SITE_1,
                title: "Sealer heaters check",
                type: "preventive",
                assignee_id: tech.actor.actor_id,
                checklist_snapshot: { version: 1, items },
              }),
            ]);
            let runner = w.runner();
            const expected: Array<{ opId: string; item: Item; value: number; at: number }> = [];
            for (const step of steps) {
              w.clock.advance(step.gapMs);
              const item = items[step.item % items.length] as Item;
              const op = await tech.op("checklist_result", tech.newId(), "append", {
                work_order_id: woId,
                item_id: item.id,
                ...(item.kind === "number" ? { value: step.value } : { pass: step.pass }),
              });
              await testkit.pushAccepted(w.authority, tech, [op]);
              // the rule sees the accepted op at once, as the runtime's hook hands it over
              const accepted = w.authority.log.at(-1)?.op;
              if (accepted) runner.onAccepted(accepted);
              if (triggers(item, step)) {
                expected.push({ opId: op.op_id, item, value: step.value, at: w.clock.now() });
              }
              await runner.idle();
              if (step.restart) {
                await w.restart();
                runner = w.runner();
              }
              if (step.run === 1) await runner.runNow();
              if (step.run === 2) await Promise.all([runner.runNow(), w.runner().runNow()]);
            }
            await runner.runNow();
            await runner.idle();

            const correctives = [...w.authority.store.scan("work_order")].filter(
              (s) => s.fields.source_work_order_id === woId,
            );
            expect(correctives.map((c) => c.entity_id).sort()).toEqual(
              expected.map((e) => outOfLimitsIds(woId, e.item.id, e.opId, e.at).work_order).sort(),
            );
            for (const e of expected) {
              const ids = outOfLimitsIds(woId, e.item.id, e.opId, e.at);
              const c = w.authority.store.get("work_order", ids.work_order);
              const limits = formatLimits(
                e.item.min ?? null,
                e.item.max ?? null,
                e.item.unit ?? null,
              );
              const value = e.item.unit
                ? `${formatReading(e.value)} ${e.item.unit}`
                : formatReading(e.value);
              expect(c?.fields).toMatchObject({
                type: "corrective",
                priority: "high",
                status: "open",
                site_id: SITE_1,
                // the work order has no asset here: a failed item's title names the item only
                title:
                  e.item.kind === "number"
                    ? `${e.item.label}: ${value} (limits ${limits})`
                    : `Failed: ${e.item.label}`,
              });
              expect(c?.fields.assignee_id).toBeUndefined();
              expect(w.authority.store.get("comment", ids.comment)?.fields).toMatchObject({
                entity: "work_order",
                entity_id: woId,
              });
              // the notice says why (contracts §48: `reason: "failed"` on a failed item only)
              const draft = w.drafts.find((d) => d.entity_id === ids.work_order);
              expect(draft?.params.reason).toBe(e.item.kind === "number" ? undefined : "failed");
              expect(draft?.params.item).toBe(e.item.label);
            }
            // one create and one comment per corrective in the log: nothing twice
            const creates = w.authority.log.filter(
              (e) => e.op.entity === "work_order" && e.op.kind === "create",
            );
            expect(creates).toHaveLength(1 + expected.length);
            const comments = w.authority.log.filter((e) => e.op.entity === "comment");
            expect(comments).toHaveLength(expected.length);
            expect(refusals(w)).toEqual([]);
            // the notices: one per corrective and site lead (the stand's admin), never the
            // technician who answered, never twice
            const notices = [...w.authority.store.scan("notification")];
            expect(notices).toHaveLength(expected.length);
            expect(notices.every((n) => n.fields.person_id === system.actor.actor_id)).toBe(true);
            expect(w.drafts.every((d) => d.person_id !== tech.actor.actor_id)).toBe(true);
            expect(new Set(w.drafts.map((d) => d.id)).size).toBe(w.drafts.length);
          },
        ),
        { numRuns: 25 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});

// ----- contracts §58.1, §59.1: an answer to a hidden item never acts, nor a spent one -----

interface CondItem extends Item {
  show_if?: { item: string; answer: "pass" | "fail" };
}

/**
 * A checklist of 2–5 items; each one after the first may show only on a verdict of an earlier
 * pass/fail item (chains of two and three levels).
 */
const arbConditionalChecklist: fc.Arbitrary<CondItem[]> = fc
  .integer({ min: 2, max: 5 })
  .chain((n) =>
    fc.tuple(
      // the first item is a pass/fail one, so later items have a target to wait for
      fc.tuple(
        arbPassFailItem(0),
        ...Array.from({ length: n - 1 }, (_, i) =>
          fc.oneof(arbPassFailItem(i + 1), arbItem(i + 1)),
        ),
      ),
      fc.array(
        fc.record({
          pick: fc.nat(),
          answer: fc.constantFrom<"pass" | "fail">("pass", "fail"),
          on: fc.constantFrom(true, true, false),
        }),
        { minLength: n, maxLength: n },
      ),
    ),
  )
  .map(([items, conds]) =>
    items.map((item, i) => {
      const targets = items.slice(0, i).filter((t) => t.kind === "pass_fail");
      const cond = conds[i];
      if (!cond?.on || targets.length === 0) return item as CondItem;
      const target = targets[cond.pick % targets.length] as Item;
      return { ...item, show_if: { item: target.id, answer: cond.answer } } as CondItem;
    }),
  );

const arbConditionalSteps = fc.array(
  fc.record({
    wo: fc.constantFrom<0 | 1>(0, 1),
    item: fc.nat({ max: 4 }),
    value: fc.integer({ min: -80, max: 260 }),
    pass: fc.boolean(),
    gapMs: fc.integer({ min: 1_000, max: 3_600_000 }),
    // an offline phone's answer written earlier than it arrives (its `at` is in the past)
    backMs: fc.constantFrom(0, 0, 0, 500, 5_000, 7_200_000),
    // a correction of the item's newest answer (a retract carrying the new answer)
    correct: fc.constantFrom(false, false, false, true),
    // the hook after the commit (false: the server stopped in between)
    hook: fc.constantFrom(true, true, true, false),
    restart: fc.constantFrom(false, false, false, false, true),
  }),
  { minLength: 3, maxLength: 30 },
);

describe("out-of-limits: hidden items (contracts §58.1)", () => {
  it(
    "a corrective exists for an answer iff it counted (its item showed, no change hid it since) and acted at some run of the rule after its acceptance",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          arbConditionalChecklist,
          arbConditionalSteps,
          fc.integer({ min: 1, max: 1_000_000 }),
          async (items, steps, seed) => {
            const w = await world(seed);
            const { system, tech } = w;
            const wos: string[] = [];
            for (const title of ["Guard check A", "Guard check B"]) {
              const id = system.newId();
              await testkit.pushAccepted(w.authority, system, [
                await system.op("work_order", id, "create", {
                  site_id: SITE_1,
                  title,
                  type: "preventive",
                  checklist_snapshot: { version: 1, items },
                }),
              ]);
              wos.push(id);
            }
            interface Answer {
              wo: string;
              item: CondItem;
              pass: boolean;
              value: number;
              at: number;
              row: string;
              opId: string;
            }
            const answers: Answer[] = [];
            const expected = new Set<string>();
            /**
             * One run of the rule over some work orders: every answer that acts and counts then —
             * contracts §59.1 read literally (`testkit.countingByDefinition`) over the authority's
             * rows at that moment.
             */
            const run = (over: readonly string[]) => {
              const rows = [...w.authority.store.scan("checklist_result")];
              for (const wo of over) {
                const { counting } = testkit.countingByDefinition(wo, items, rows);
                for (const a of answers) {
                  if (a.wo === wo && triggers(a.item, a) && counting.has(a.row)) {
                    expected.add(a.opId);
                  }
                }
              }
            };

            let runner = w.runner();
            const newest = new Map<string, string>(); // work order + item → the row to correct
            for (const step of steps) {
              w.clock.advance(step.gapMs);
              const wo = wos[step.wo] as string;
              const item = items[step.item % items.length] as CondItem;
              const at = w.clock.now() - step.backMs;
              const row = tech.newId();
              const target = step.correct ? newest.get(`${wo}/${item.id}`) : undefined;
              const payload: Record<string, unknown> = {
                work_order_id: wo,
                item_id: item.id,
                at,
                ...(item.kind === "number" ? { value: step.value } : { pass: step.pass }),
              };
              if (target) payload.retracts = target;
              const op = await tech.op(
                "checklist_result",
                row,
                target ? "retract" : "append",
                payload,
              );
              await testkit.pushAccepted(w.authority, tech, [op]);
              newest.set(`${wo}/${item.id}`, row);
              answers.push({
                wo,
                item,
                pass: step.pass,
                value: step.value,
                at,
                row,
                opId: op.op_id,
              });
              if (step.hook) {
                const accepted = w.authority.log.at(-1)?.op;
                if (accepted) runner.onAccepted(accepted);
                run([wo]);
              }
              await runner.idle();
              if (step.restart) {
                await w.restart();
                runner = w.runner();
                await runner.runNow();
                run(wos);
              }
            }
            await runner.runNow();
            await runner.idle();
            run(wos);

            const correctives = [...w.authority.store.scan("work_order")].filter((s) =>
              wos.includes(String(s.fields.source_work_order_id)),
            );
            const want = answers
              .filter((a) => expected.has(a.opId))
              .map((a) => outOfLimitsIds(a.wo, a.item.id, a.opId, a.at).work_order);
            expect(correctives.map((c) => c.entity_id).sort()).toEqual(want.sort());
            // one comment per corrective, nothing refused, the answers all accepted
            const comments = w.authority.log.filter((e) => e.op.entity === "comment");
            expect(comments).toHaveLength(want.length);
            expect(refusals(w)).toEqual([]);
            expect([...w.authority.store.scan("checklist_result")]).toHaveLength(answers.length);
          },
        ),
        { numRuns: 60 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
