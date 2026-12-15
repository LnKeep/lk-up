// Automations «if → then», escalations and request routing (contracts §119): the engine. It is the
// source of the notification kinds `automation_notice` (a rule named the person, §119.6) and
// `automation_paused` (a rule switched itself off, §119.14), and it has four parts.
//
// **The consumer** (§119.7) is an `apply` on the log follower: in one transaction with the cursor it
// reads the active rules once, asks the webhook catalog for the events of the batch's loud accepted
// ops (`eventsOf`), and writes one `pending` run per matching rule and event (`INSERT OR IGNORE`,
// derived ids: a re-handed batch adds nothing); the records the ops touched are reconciled with the
// wait rules (§119.9: a timer is armed while a record stays in a wait's state, dropped when it
// leaves). Ops a rule made (`isAutomationOp`) make no event runs — that is the whole loop-safety
// rule (§119.8) — but they reconcile waits like any op.
//
// **The clock** (§119.10) turns due timers into runs, a step at a time, and never fires one whose
// record left the state or whose key changed. **The pump** (§119.11) executes one run at a time: it
// plans each action on the state as it is now (`automation-plan.ts`), asks the authority's own matrix
// whether the rule's owner could write it by hand (`writeCheckFor`), and writes through
// `instanceOps` with derived op ids — receipts first, so a run executed again after a crash writes
// nothing twice. **`reconcileAll`** (§119.9) arms what already waits, at start and after a restore.
//
// Quiet ops (the journal replay, `/sync/recover`, `holdSideEffects`) never reach the consumer
// (§116.2); waits are state, so the scan at start picks them up. Time is the clock's.

import {
  AUTOMATION_ERROR_MAX,
  AUTOMATION_KEEP_DAYS,
  AUTOMATION_PAUSE_AFTER,
  AUTOMATION_RUN_ATTEMPTS,
  AUTOMATION_RUNS_PER_MINUTE,
  AUTOMATION_TICK_MS,
  AUTOMATION_TRIGGERS,
  type AutomationAction,
  type AutomationActionType,
  type AutomationEntity,
  type AutomationLine,
  type AutomationPauseReason,
  type AutomationRunResult,
  type AutomationRunStatus,
  type AutomationWaitKind,
  type NotificationKind,
  type NotificationParams,
  roleAt,
  ruleMetaOf,
  type SqliteDriver,
  type WebhookEventKind,
} from "@lkup/schema";
import {
  type AcceptedOp,
  type ActorCtx,
  type Authority,
  type ClockSource,
  type EntityState,
  type Op,
  type PushResult,
  parseHlc,
  type Receipt,
} from "@lkup/sync";
import type { AuditInput } from "./audit.ts";
import {
  type AutomationRuleRow,
  armsFor,
  byPosition,
  failedCondition,
  matchEvent,
  nextShiftStart,
  nextStep,
  type OwnerScope,
  RULES_PER_EVENT,
  type Rule,
  ruleOfRow,
  ruleShift,
  stepTime,
  subjectOf,
  waitInfo,
} from "./automation-match.ts";
import {
  actionOpId,
  assertAllowed,
  createdWorkOrderId,
  noticeParams,
  type PlanEnv,
  type PlanRun,
  planAction,
} from "./automation-plan.ts";
import { type AutomationFiredEvent, automationFiredEvent } from "./automation-webhook.ts";
import { emailBackoffMs } from "./email.ts";
import type { ApplyConsumer, FollowCtx } from "./log-follower.ts";
import {
  isLivePerson,
  type NotificationDraft,
  orgAdmins,
  type RuleContext,
} from "./notify-rules.ts";
import { derivedUlid } from "./pm.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import { leadsAt } from "./report-schedules.ts";
import type { InstanceWrite } from "./runtime.ts";
import { matrixActor } from "./session-actor.ts";
import { eventContext, eventsOf, type WebhookEvent } from "./webhook-events.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** The first tick comes this long after `start()`. */
export const AUTOMATION_FIRST_TICK_MS = 10_000;
/** Timers one pass of a tick looks at. */
const TICK_BATCH = 200;
/** Passes a tick makes at most (a pass goes on only when a rule at its cap put timers off). */
const TICK_PASSES = 20;
/** Runs one pump pass executes at most, with a macrotask between. */
const PUMP_BATCH = 20;
/** Records `reconcileAll` handles per macrotask. */
const RECONCILE_CHUNK = 500;

const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

// ----- the pause notice (§119.14) -----

/** The ids of one person's `automation_paused` notice for one pause (idempotent on a retry). */
export function automationPausedIds(
  ruleId: string,
  pausedAt: number,
  personId: string,
): { notification: string; op: string } {
  const key = `auto-paused|${ruleId}|${pausedAt}|${personId}`;
  return {
    notification: derivedUlid(pausedAt, key),
    op: derivedUlid(pausedAt, `${key}|op`),
  };
}

/**
 * Contracts §119.14: a rule switched itself off — one `automation_paused` notice per administrator
 * of the organization and one for the rule's owner when they are still a live person, opening the
 * rule's page in Settings (`entity: automation`). The ids derive from the rule, the moment of the
 * pause and the person, so `Notifier.notify` (an existing id is left out) and the authority
 * (`op_id_reused`) keep a second call from writing twice.
 */
export function automationPausedDrafts(
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
  rule: { id: string; name: string; owner_id: string },
  reason: AutomationPauseReason,
  pausedAt: number,
): NotificationDraft[] {
  const people = new Set(orgAdmins(ctx));
  if (isLivePerson(ctx, rule.owner_id)) people.add(rule.owner_id);
  const out: NotificationDraft[] = [];
  for (const person_id of [...people].sort()) {
    if (person_id === ctx.systemActorId) continue;
    const ids = automationPausedIds(rule.id, pausedAt, person_id);
    out.push({
      id: ids.notification,
      op_id: ids.op,
      person_id,
      kind: "automation_paused" satisfies NotificationKind,
      entity: "automation",
      entity_id: rule.id,
      params: { name: rule.name, reason },
    });
  }
  return out;
}

// ----- loop safety (§119.8) -----

/**
 * An op a rule made: signed by the system actor (only the server's own node can be) and marked
 * `_rule: { id }` — the rule's name never travels in an op (119.16). On any other op `_rule` is
 * ignored metadata — a device or a token that sends one does not make its op look like a rule's,
 * and does not silence the rules for it.
 */
export function isAutomationOp(op: Pick<AcceptedOp, "actor_id" | "payload">): boolean {
  return op.actor_id === SYSTEM_ACTOR_ID && ruleMetaOf(op.payload) !== null;
}

// ----- rows -----

/** An `automation_run` row as SQLite hands it over (`plan` and `results` are JSON text). */
export interface AutomationRunRow {
  id: string;
  rule_id: string;
  rule_name: string;
  trigger: string;
  source: string;
  step: number;
  entity: string;
  entity_id: string;
  site_id: string | null;
  epoch: string | null;
  seq: number | null;
  minutes: number | null;
  plan: string;
  results: string | null;
  status: AutomationRunStatus;
  attempts: number;
  next_at: number | null;
  error: string | null;
  created_at: number;
  finished_at: number | null;
}

/** An `automation_timer` row. */
export interface AutomationTimerRow {
  id: string;
  rule_id: string;
  entity: string;
  entity_id: string;
  site_id: string | null;
  state_key: string;
  since: number;
  anchor_at: number;
  step: number;
  next_at: number | null;
  created_at: number;
  updated_at: number;
}

const WAIT_ENTITIES: ReadonlySet<string> = new Set([
  "request",
  "work_order",
  "downtime_event",
  "purchase_order",
]);

const str = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** The line (`work_order_unassigned`) of a trigger name, or null for a name the catalog does not know. */
function lineOfTrigger(name: string): AutomationLine | null {
  return AUTOMATION_TRIGGERS.find((s) => s.name === name)?.line ?? null;
}

// ----- the service -----

/**
 * What a `post_webhook` action asks the webhook service for (§119.23): the delivery of an
 * `automation.fired` event. `event` is §116.6's envelope built from the run and the record as they
 * are now; `line` the params of the `automation_notice` sentence a Slack or Teams message says.
 */
export interface WebhookAction {
  webhook_id: string;
  event: AutomationFiredEvent;
  line: NotificationParams;
}

/** What the webhook service answers: a delivery made, one already there, or a guard that stopped it. */
export type WebhookPosted = "queued" | "exists" | "webhook_unknown" | "webhook_out_of_site";

export interface AutomationServiceOptions {
  db: () => SqliteDriver;
  authority: () => Authority;
  clock: ClockSource;
  /** Where links point (`runtime.linkUrl()`), or null. */
  linkUrl: () => string | null;
  /** True while a restore swaps the database: nothing begins. */
  paused: () => boolean;
  /** The server's own node id: the `node_id` of the unsigned op the owner's check reads. */
  nodeId: () => string;
  /** `runtime.instanceOps`: the system actor's push. */
  instanceOps: (writes: readonly InstanceWrite[]) => Promise<PushResult>;
  /** `runtime.writeCheckFor`: the authority's own matrix on an unsigned op. */
  writeCheckFor: (actor: ActorCtx, op: Op) => string | null;
  /** `runtime.canReadState`: pull's predicate. */
  canReadState: (actor: ActorCtx, state: EntityState) => boolean;
  /** `notifier.notify`: drafts committed as notifications; an existing id is left out. */
  notify: (drafts: readonly NotificationDraft[]) => Promise<void>;
  /** `runtime.audit`. */
  audit: (input: AuditInput) => void;
  /** The tick's period (default `AUTOMATION_TICK_MS`); 0 = no timer and no automatic pump (tests call `runNow()`, `pumpNow()`). */
  tickMs?: number;
  /** The first tick after `start()` (default 10 s). */
  firstTickMs?: number;
  /** §119.23: hands a `post_webhook` action to the webhook service (`WebhookService.enqueue`); absent, the action fails `webhook_unavailable`. */
  postWebhook?: (input: WebhookAction) => WebhookPosted;
  log?: (message: string) => void;
}

/** What `SyncRuntimeOptions.automations` carries. */
export interface AutomationRuntimeOptions {
  tickMs?: number;
  firstTickMs?: number;
}

/**
 * What one batch learned (119.7): the rules whose cap was hit, those the hit paused, and the
 * owner scope of each organization-wide rule (read once per batch).
 */
interface Flood {
  limited: Set<string>;
  paused: Set<string>;
  scopes: Map<string, OwnerScope | undefined>;
}

/** What executing one run came to. */
interface Outcome {
  status: AutomationRunStatus;
  results: AutomationRunResult[];
  error: string | null;
  /** The rule pauses itself for this reason (`owner_gone`). */
  pause: AutomationPauseReason | null;
}

export class AutomationService {
  private readonly opts: AutomationServiceOptions;
  private readonly log: (message: string) => void;
  private readonly manual: boolean;
  private stopped = true;
  private muted = false;
  /** Bumped by `stop()`: a scan or a pump pass of an older generation ends at its next step. */
  private gen = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private pumping: Promise<number> | null = null;
  private reconciling: Promise<void> | null = null;
  /** Rule rows the engine could not parse, logged once each. */
  private readonly unparsed = new Set<string>();

  constructor(opts: AutomationServiceOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    this.manual = (opts.tickMs ?? AUTOMATION_TICK_MS) <= 0;
  }

  /** The consumer for the log follower: `runtime.followers.register(automations.consumer())`. */
  consumer(): ApplyConsumer {
    return { name: "automations", apply: (ops, ctx) => this.apply(ops, ctx) };
  }

  // ----- life cycle -----

  /**
   * Begins: prunes the run log (30 days; then hourly), arms what already waits (`reconcileAll`,
   * 119.9), starts the clock and the pump. At open, after a restore's replay, after `undoSwap`.
   */
  start(): void {
    this.clearTimers();
    this.stopped = false;
    this.gen += 1;
    try {
      this.prune();
    } catch (err) {
      this.log(`automations: prune failed: ${String(err)}`);
    }
    if (!this.manual) {
      const tick = this.opts.tickMs ?? AUTOMATION_TICK_MS;
      this.tickTimer = setInterval(() => this.safeTick(), tick);
      this.tickTimer.unref?.();
      this.firstTimer = setTimeout(
        () => this.safeTick(),
        this.opts.firstTickMs ?? AUTOMATION_FIRST_TICK_MS,
      );
      this.firstTimer.unref?.();
      this.pruneTimer = setInterval(() => {
        try {
          this.prune();
        } catch (err) {
          this.log(`automations: prune failed: ${String(err)}`);
        }
      }, PRUNE_INTERVAL_MS);
      this.pruneTimer.unref?.();
    }
    // On a macrotask: a restore calls `start()` while it still holds `restoring`, which has ended
    // by the time the scan looks at the clock of the world (and the scan then runs for real).
    const scan: Promise<void> = macrotask()
      .then(() => this.reconcileAll())
      .catch((err: unknown) => {
        this.log(`automations: reconcileAll failed: ${String(err)}`);
      })
      .finally(() => {
        if (this.reconciling === scan) this.reconciling = null;
      });
    this.reconciling = scan;
    this.kick();
  }

  /** Nothing begins; a run in flight ends (`idle()` waits for it) and writes only into its own database. */
  stop(): void {
    this.stopped = true;
    this.gen += 1;
    this.clearTimers();
  }

  private clearTimers(): void {
    for (const t of [this.tickTimer, this.pruneTimer]) if (t) clearInterval(t);
    for (const t of [this.firstTimer, this.pumpTimer]) if (t) clearTimeout(t);
    this.tickTimer = this.pruneTimer = null;
    this.firstTimer = this.pumpTimer = null;
  }

  /**
   * `holdSideEffects`: nothing begins while muted (the follower is muted by the runtime). Unmuting
   * looks at the run table at once — the runs a hold left pending would otherwise wait for the next
   * event or timer (119.13).
   */
  mute(on: boolean): void {
    this.muted = on;
    if (!on) this.kick();
  }

  /** Resolves when no run is being executed and no scan is running. */
  async idle(): Promise<void> {
    for (;;) {
      const busy: Array<Promise<unknown>> = [];
      if (this.pumping) busy.push(this.pumping);
      if (this.reconciling) busy.push(this.reconciling);
      if (busy.length === 0) return;
      await Promise.allSettled(busy);
    }
  }

  private canRun(gen = this.gen): boolean {
    return !this.stopped && !this.muted && !this.opts.paused() && gen === this.gen;
  }

  private safeTick(): void {
    try {
      this.runNow();
    } catch (err) {
      this.log(`automations: tick failed: ${String(err)}`);
    }
  }

  /** Looks at the run table soon, unless the clock is manual (tests drive `pumpNow()`). */
  private kick(): void {
    if (this.manual) return;
    queueMicrotask(() => this.pump());
  }

  // ----- the rule store (reads) -----

  /**
   * The active rules, parsed, in `(position, id)` order; a row the engine cannot run is left out.
   * All of them: the cap is per scope (50 for each site and 50 organization-wide, 119.1), so the
   * table is bounded by the sites, not by one number.
   */
  activeRules(db: SqliteDriver = this.opts.db()): Rule[] {
    const rows = db.all<AutomationRuleRow>(
      "SELECT * FROM automation_rule WHERE active = 1 ORDER BY position, id",
    );
    const out: Rule[] = [];
    for (const row of rows) {
      const rule = ruleOfRow(row);
      if (rule) out.push(rule);
      else if (!this.unparsed.has(row.id)) {
        this.unparsed.add(row.id);
        this.log(
          `automations: rule ${row.id} (${row.trigger_kind} ${row.trigger}) cannot run: it does not parse`,
        );
      }
    }
    return out.sort(byPosition);
  }

  /** The rule with this id as the engine would run it, whether it is active or not; null if none or unparsable. */
  rule(id: string, db: SqliteDriver = this.opts.db()): Rule | null {
    const row = db.get<AutomationRuleRow>("SELECT * FROM automation_rule WHERE id = $id", { id });
    return row ? ruleOfRow(row) : null;
  }

  /** Deletes a rule's timers (a changed trigger, condition or site; switching off — §119.1). */
  dropTimers(ruleId: string, db: SqliteDriver = this.opts.db()): number {
    return db.run("DELETE FROM automation_timer WHERE rule_id = $id", { id: ruleId }).changes;
  }

  /** Deletes a rule with its runs and timers in one transaction (§119.15). */
  deleteRule(ruleId: string, db: SqliteDriver = this.opts.db()): void {
    db.transaction(() => {
      db.run("DELETE FROM automation_run WHERE rule_id = $id", { id: ruleId });
      db.run("DELETE FROM automation_timer WHERE rule_id = $id", { id: ruleId });
      db.run("DELETE FROM automation_rule WHERE id = $id", { id: ruleId });
    });
  }

  /** Deletes the runs older than 30 days, whatever their status (§119.15). */
  prune(): number {
    const cutoff = this.opts.clock.now() - AUTOMATION_KEEP_DAYS * DAY_MS;
    return this.opts.db().run("DELETE FROM automation_run WHERE created_at < $cutoff", { cutoff })
      .changes;
  }

  // ----- the consumer (§119.7) -----

  private apply(ops: readonly AcceptedOp[], ctx: FollowCtx): void {
    const rules = this.activeRules(ctx.db);
    if (rules.length === 0) return;
    const byEvent = new Map<string, Rule[]>();
    const byEntity = new Map<AutomationEntity, Rule[]>();
    for (const rule of rules) {
      if (rule.kind === "event") {
        byEvent.set(rule.trigger, [...(byEvent.get(rule.trigger) ?? []), rule]);
      } else {
        byEntity.set(rule.spec.entity, [...(byEntity.get(rule.spec.entity) ?? []), rule]);
      }
    }
    const wanted = new Set(byEvent.keys()) as Set<WebhookEventKind>;
    const ectx = wanted.size > 0 ? eventContext(ctx, this.opts.linkUrl(), ops) : null;
    const flood: Flood = { paused: new Set(), limited: new Set(), scopes: new Map() };
    const touched = new Map<string, { entity: AutomationEntity; id: string }>();
    let inserted = 0;

    for (const op of ops) {
      // A rule's own op makes no event run (119.8 a); it still moves records between wait states.
      if (ectx && !isAutomationOp(op)) {
        for (const event of eventsOf(op, ectx, wanted)) {
          inserted += this.runsForEvent(ctx, op, event, byEvent.get(event.kind) ?? [], flood);
        }
      }
      if (byEntity.size > 0) {
        const record = touchedBy(op, ctx.store);
        if (record && byEntity.has(record.entity))
          touched.set(`${record.entity}/${record.id}`, record);
      }
    }
    for (const record of touched.values()) {
      for (const rule of byEntity.get(record.entity) ?? []) {
        if (flood.paused.has(rule.id)) continue;
        this.reconcile(
          ctx.db,
          ctx.store,
          rule,
          record.entity,
          record.id,
          ctx.now,
          undefined,
          this.scopeIn(flood.scopes, rule),
        );
      }
    }
    // The transaction is still open here: the pump looks at the rows once it has committed.
    if (inserted > 0) this.kick();
  }

  /** The runs one event makes (119.7); returns how many `pending` ones were inserted. */
  private runsForEvent(
    ctx: FollowCtx,
    op: AcceptedOp,
    event: WebhookEvent,
    rules: readonly Rule[],
    flood: Flood,
  ): number {
    const physical = parseHlc(op.hlc).physical;
    let matched = 0;
    let inserted = 0;
    for (const rule of rules) {
      if (flood.paused.has(rule.id)) continue;
      if (!matchEvent(ctx.store, rule, event, ctx.now, this.scopeIn(flood.scopes, rule)).ok)
        continue;
      const existing = ctx.db.get(
        "SELECT 1 AS found FROM automation_run WHERE rule_id = $rule AND source = $source AND step = 0",
        { rule: rule.id, source: event.id },
      );
      // A batch handed again: this event has its run already, whatever happened to it since.
      if (existing) continue;
      matched += 1;
      const base = {
        id: derivedUlid(physical, `auto-run|${rule.id}|${event.id}`),
        rule,
        source: event.id,
        step: 0,
        entity: event.entity,
        entity_id: String(event.record.id),
        site_id: event.site_id,
        epoch: event.epoch,
        seq: event.seq,
        minutes: null,
        now: ctx.now,
      };
      if (matched > RULES_PER_EVENT) {
        this.insertRun(ctx.db, { ...base, status: "skipped", error: "too_many_rules" });
        continue;
      }
      // 119.7, 119.14: at most AUTOMATION_RUNS_PER_MINUTE runs of a rule are planned to execute in
      // a minute; the excess is written skipped (rate_limited) and not retried. A burst never
      // switches a rule off: only the limit hit in three consecutive minutes does.
      if (
        flood.limited.has(rule.id) ||
        this.plannedInLastMinute(ctx.db, rule.id, ctx.now) >= AUTOMATION_RUNS_PER_MINUTE
      ) {
        this.insertRun(ctx.db, { ...base, status: "skipped", error: "rate_limited" });
        if (flood.limited.has(rule.id)) continue;
        flood.limited.add(rule.id);
        if (this.hitInThreeMinutes(ctx.db, rule.id, ctx.now)) {
          flood.paused.add(rule.id);
          this.pauseRule(ctx.db, rule.id, "flood", ctx.now);
          // The notice and the audit follow the commit (and only if it happened).
          queueMicrotask(() => this.announcePause(rule.id, "flood", ctx.now));
        }
        continue;
      }
      if (this.insertRun(ctx.db, { ...base, status: "pending", error: null })) inserted += 1;
    }
    return inserted;
  }

  private insertRun(
    db: SqliteDriver,
    r: {
      id: string;
      rule: Rule;
      source: string;
      step: number;
      entity: string;
      entity_id: string;
      site_id: string | null;
      epoch: string | null;
      seq: number | null;
      minutes: number | null;
      now: number;
      status: AutomationRunStatus;
      error: string | null;
    },
  ): boolean {
    const pending = r.status === "pending";
    const res = db.run(
      `INSERT OR IGNORE INTO automation_run
         (id, rule_id, rule_name, "trigger", source, step, entity, entity_id, site_id, epoch, seq, minutes,
          plan, results, status, attempts, next_at, error, created_at, finished_at)
       VALUES ($id, $rule_id, $rule_name, $trigger, $source, $step, $entity, $entity_id, $site_id, $epoch, $seq, $minutes,
          $plan, $results, $status, 0, $next_at, $error, $now, $finished_at)`,
      {
        id: r.id,
        rule_id: r.rule.id,
        rule_name: r.rule.name,
        trigger: r.rule.trigger,
        source: r.source,
        step: r.step,
        entity: r.entity,
        entity_id: r.entity_id,
        site_id: r.site_id,
        epoch: r.epoch,
        seq: r.seq,
        minutes: r.minutes,
        plan: JSON.stringify(r.rule.actions),
        results: pending ? null : "[]",
        status: r.status,
        next_at: pending ? r.now : null,
        error: r.error,
        now: r.now,
        finished_at: pending ? null : r.now,
      },
    );
    return res.changes > 0;
  }

  /**
   * The runs of a rule made to execute in the last minute (119.7): its rows created after
   * `now - 60 s`, those written skipped as `rate_limited` or `too_many_rules` left out — a row that
   * was never going to run does not eat into the cap.
   */
  private plannedInLastMinute(db: SqliteDriver, ruleId: string, now: number): number {
    return (
      db.get<{ n: number }>(
        `SELECT count(*) AS n FROM automation_run
         WHERE rule_id = $rule AND created_at > $since
           AND (error IS NULL OR error NOT IN ('rate_limited', 'too_many_rules'))`,
        { rule: ruleId, since: now - MINUTE_MS },
      )?.n ?? 0
    );
  }

  /** Whether the rule's limit was hit in the minute of `now` and in each of the two before it (119.14). */
  private hitInThreeMinutes(db: SqliteDriver, ruleId: string, now: number): boolean {
    const minute = Math.floor(now / MINUTE_MS);
    const hit = db.get<{ n: number }>(
      // An integer division in SQL: the minute is a literal, not a bound number (a bound number is a real).
      `SELECT count(DISTINCT created_at / ${MINUTE_MS}) AS n FROM automation_run
       WHERE rule_id = $rule AND error = 'rate_limited' AND created_at >= $from AND created_at < $to`,
      { rule: ruleId, from: (minute - 2) * MINUTE_MS, to: (minute + 1) * MINUTE_MS },
    );
    return (hit?.n ?? 0) >= 3;
  }

  /** Switches a rule off (119.14): `active 0`, the reason and the moment. */
  private pauseRule(
    db: SqliteDriver,
    ruleId: string,
    reason: AutomationPauseReason,
    at: number,
  ): void {
    db.run(
      `UPDATE automation_rule SET active = 0, paused_reason = $reason, paused_at = $at, updated_at = $at
       WHERE id = $id AND active = 1`,
      { id: ruleId, reason, at },
    );
  }

  /**
   * After a pause is committed: the audit `automation_paused` (no `who`) and the notice to the
   * administrators and the owner. Only when the row says the pause is the one named (a rolled-back
   * transaction announces nothing), and the ids derive from the moment, so a second call adds nothing.
   */
  announcePause(ruleId: string, reason: AutomationPauseReason, at: number): void {
    const db = this.opts.db();
    const row = db.get<AutomationRuleRow>("SELECT * FROM automation_rule WHERE id = $id", {
      id: ruleId,
    });
    if (!row || row.active === 1 || row.paused_reason !== reason || row.paused_at !== at) return;
    this.opts.audit({
      what: "automation_paused",
      detail: { rule_id: ruleId, reason, failures: row.failures },
    });
    const store = this.opts.authority().store;
    const drafts = automationPausedDrafts(
      {
        get: (entity, id) => store.get(entity, id),
        scan: (entity) => store.scan(entity),
        systemActorId: SYSTEM_ACTOR_ID,
      },
      { id: row.id, name: row.name, owner_id: row.owner_id },
      reason,
      at,
    );
    void this.opts
      .notify(drafts)
      .catch((err: unknown) => this.log(`automations: pause notice failed: ${String(err)}`));
  }

  // ----- timers (§119.9) -----

  /**
   * Brings the rule's timers for one record in step with the record (119.9). Gone, out of the
   * wait's state or failing a condition (not the shift): no timer. Otherwise the timer of the
   * episode's key stays; another key replaces the old rows, and arms a new timer when the state
   * began after the rule did ("from now on"). `rows` may be handed over (the bulk scan reads all
   * the timers once).
   */
  private reconcile(
    db: SqliteDriver,
    state: {
      get(entity: string, id: string): EntityState | undefined;
      scan(entity: string): Iterable<EntityState>;
    },
    rule: Rule,
    entity: AutomationEntity,
    id: string,
    now: number,
    rows?: AutomationTimerRow[],
    ownerScope?: OwnerScope,
  ): void {
    const mine =
      rows?.filter((r) => r.rule_id === rule.id) ??
      db.all<AutomationTimerRow>(
        "SELECT * FROM automation_timer WHERE entity_id = $id AND rule_id = $rule",
        { id, rule: rule.id },
      );
    const subject = subjectOf(state, entity, id);
    const info = subject ? waitInfo(rule.trigger as AutomationWaitKind, subject.state) : null;
    const holds =
      subject !== null &&
      info !== null &&
      failedCondition(state, rule, subject, ownerScope ? { ownerScope } : {}) === null;
    if (!holds || !subject || !info) {
      for (const row of mine) db.run("DELETE FROM automation_timer WHERE id = $id", { id: row.id });
      return;
    }
    let kept = false;
    for (const row of mine) {
      if (row.state_key === info.key) kept = true;
      else db.run("DELETE FROM automation_timer WHERE id = $id", { id: row.id });
    }
    if (kept || !armsFor(rule, info)) return;
    // Measured from when the server saw it: a request filed offline two hours ago waits from its sync.
    const anchor = Math.max(info.since, now);
    db.run(
      `INSERT OR IGNORE INTO automation_timer
         (id, rule_id, entity, entity_id, site_id, state_key, since, anchor_at, step, next_at, created_at, updated_at)
       VALUES ($id, $rule, $entity, $entity_id, $site, $key, $since, $anchor, 0, $next, $now, $now)`,
      {
        // The anchor is in the id: a work order that returns to the same overdue key (reopened) is a
        // new episode with a new timer and its own runs.
        id: derivedUlid(info.since, `auto-timer|${rule.id}|${entity}|${id}|${info.key}|${anchor}`),
        rule: rule.id,
        entity,
        entity_id: id,
        site: subject.site_id,
        key: info.key,
        since: info.since,
        anchor,
        next: stepTime(rule, anchor, 0),
        now,
      },
    );
  }

  /**
   * The scan (119.9): every active wait rule against every live record of its entity, 500 records a
   * macrotask, one `scan` per entity for all its rules. At `start()` only — never per event.
   */
  async reconcileAll(): Promise<void> {
    const gen = this.gen;
    const db = this.opts.db();
    const auth = this.opts.authority();
    if (!this.canRun(gen)) return;
    const rules = this.activeRules(db).filter((r) => r.kind === "wait");
    const live = new Set(rules.map((r) => r.id));
    // Timers of rules that are gone, off or not waits cannot fire (119.10): tidy them here.
    for (const row of db.all<{ rule_id: string }>(
      "SELECT DISTINCT rule_id FROM automation_timer",
    )) {
      if (!live.has(row.rule_id)) this.dropTimers(row.rule_id, db);
    }
    if (rules.length === 0) return;
    const now = this.opts.clock.now();
    const timers = new Map<string, AutomationTimerRow[]>();
    for (const row of db.all<AutomationTimerRow>("SELECT * FROM automation_timer")) {
      const list = timers.get(row.entity_id) ?? [];
      list.push(row);
      timers.set(row.entity_id, list);
    }
    const entities = new Map<AutomationEntity, Rule[]>();
    for (const rule of rules) {
      const list = entities.get(rule.spec.entity) ?? [];
      list.push(rule);
      entities.set(rule.spec.entity, list);
    }
    const scopes = new Map<string, OwnerScope | undefined>();
    for (const [entity, list] of entities) {
      let chunk: string[] = [];
      const flush = (): void => {
        db.transaction(() => {
          for (const id of chunk) {
            for (const rule of list)
              this.reconcile(
                db,
                auth.store,
                rule,
                entity,
                id,
                now,
                timers.get(id),
                this.scopeIn(scopes, rule, auth),
              );
          }
        });
        chunk = [];
      };
      for (const state of auth.store.scan(entity)) {
        chunk.push(state.entity_id);
        if (chunk.length < RECONCILE_CHUNK) continue;
        flush();
        await macrotask();
        if (!this.canRun(gen) || this.opts.db() !== db) return;
      }
      if (chunk.length > 0) flush();
    }
  }

  // ----- the clock (§119.10) -----

  /**
   * One tick: the timers due at the clock's now become runs, a step at a time. A timer whose rule
   * is gone or off, whose record left the state, failed a condition or whose key is not the
   * record's any more is deleted — it never fires. With a shift condition and no run of the shift
   * covering now, the timer waits for the next run's start. A rule that has made its
   * `AUTOMATION_RUNS_PER_MINUTE` runs this minute fires no more: its due timers are put off by a
   * minute, none dropped, and the other rules' timers go on (119.8 d). Returns how many runs it made.
   */
  runNow(): number {
    if (!this.canRun()) return 0;
    const db = this.opts.db();
    const store = this.opts.authority().store;
    const now = this.opts.clock.now();
    let made = 0;
    db.transaction(() => {
      const rules = new Map<string, Rule | null>();
      // Rules at their cap this minute: all their due timers were put off, so a later pass of this
      // tick reaches the timers of the other rules behind them.
      const capped = new Set<string>();
      const scopes = new Map<string, OwnerScope | undefined>();
      for (let pass = 0; pass < TICK_PASSES; pass++) {
        const due = db.all<AutomationTimerRow>(
          "SELECT * FROM automation_timer WHERE next_at IS NOT NULL AND next_at <= $now ORDER BY next_at, id LIMIT $limit",
          { now, limit: TICK_BATCH },
        );
        const before = capped.size;
        for (const timer of due) {
          if (capped.has(timer.rule_id)) continue;
          let rule = rules.get(timer.rule_id);
          if (rule === undefined) {
            const found = this.rule(timer.rule_id, db);
            rule = found?.active && found.kind === "wait" ? found : null;
            rules.set(timer.rule_id, rule);
          }
          const drop = (): void => {
            db.run("DELETE FROM automation_timer WHERE id = $id", { id: timer.id });
          };
          if (!rule || !WAIT_ENTITIES.has(timer.entity)) {
            drop();
            continue;
          }
          const subject = subjectOf(store, timer.entity as AutomationEntity, timer.entity_id);
          const info = subject ? waitInfo(rule.trigger as AutomationWaitKind, subject.state) : null;
          if (
            !subject ||
            !info ||
            info.key !== timer.state_key ||
            failedCondition(store, rule, subject, this.scopeOptions(scopes, rule)) !== null
          ) {
            drop();
            continue;
          }
          if (rule.conditions.shift_id) {
            if (failedCondition(store, rule, subject, { shift: { at: now } }) !== null) {
              const shift = ruleShift(store, rule);
              if (!shift) {
                drop();
                continue;
              }
              const next = nextShiftStart(shift, now, siteZoneOf(store, rule.site_id));
              db.run(
                "UPDATE automation_timer SET next_at = $next, updated_at = $now WHERE id = $id",
                {
                  id: timer.id,
                  next,
                  now,
                },
              );
              continue;
            }
          }
          if (this.plannedInLastMinute(db, rule.id, now) >= AUTOMATION_RUNS_PER_MINUTE) {
            // At the cap: not fired, not dropped — every due timer of the rule moves a minute on
            // (keeping their order), and the pass goes on with the other rules.
            capped.add(rule.id);
            db.run(
              `UPDATE automation_timer
               SET next_at = CASE WHEN next_at + ${MINUTE_MS} > $now THEN next_at + ${MINUTE_MS} ELSE $now + ${MINUTE_MS} END,
                   updated_at = $now
               WHERE rule_id = $rule AND next_at IS NOT NULL AND next_at <= $now`,
              { rule: rule.id, now },
            );
            continue;
          }
          const run = {
            id: derivedUlid(timer.anchor_at, `auto-run|${rule.id}|${timer.id}|${timer.step}`),
            rule,
            source: timer.id,
            step: timer.step,
            entity: timer.entity,
            entity_id: timer.entity_id,
            site_id: timer.site_id,
            epoch: null,
            seq: null,
            minutes: Math.floor((now - timer.anchor_at) / MINUTE_MS),
            now,
            status: "pending" as const,
            error: null,
          };
          if (this.insertRun(db, run)) made += 1;
          // The smallest later step whose time is after now: steps missed while the server was down
          // are skipped, never fired in a burst. None left: the row stays until the record leaves.
          const next = nextStep(rule, timer.anchor_at, timer.step, now);
          db.run(
            "UPDATE automation_timer SET step = $step, next_at = $next, updated_at = $now WHERE id = $id",
            { id: timer.id, step: next?.step ?? timer.step, next: next?.at ?? null, now },
          );
        }
        // Another pass only when this one was full and put timers off: the rows behind may be due.
        if (due.length < TICK_BATCH || capped.size === before) break;
      }
    });
    if (made > 0) this.kick();
    return made;
  }

  // ----- the pump (§119.11) -----

  /** Starts a pass over the due runs unless one is running (or the service may not run). */
  pump(): void {
    if (this.pumping || !this.canRun()) return;
    const gen = this.gen;
    const pass = this.drain(gen).finally(() => {
      if (this.pumping === pass) this.pumping = null;
      this.armPump();
    });
    this.pumping = pass;
    void pass.catch((err: unknown) => this.log(`automations: pump failed: ${String(err)}`));
  }

  /** Executes the due runs now, one at a time, and resolves with how many it executed (tests, and the pump itself). */
  async pumpNow(): Promise<number> {
    let total = 0;
    for (;;) {
      if (this.pumping) await this.pumping.catch(() => 0);
      if (!this.canRun()) return total;
      const gen = this.gen;
      const pass = this.drain(gen).finally(() => {
        if (this.pumping === pass) this.pumping = null;
      });
      this.pumping = pass;
      const n = await pass.catch(() => 0);
      total += n;
      if (n === 0) return total;
    }
  }

  private async drain(gen: number): Promise<number> {
    let done = 0;
    while (done < PUMP_BATCH && this.canRun(gen)) {
      const db = this.opts.db();
      // The oldest first; runs of one event share their moment, and then the event's place in the
      // log (`epoch`, `seq`), the rule's position in the list as it is now, and the id decide —
      // "rules are tried in the order of the list" (119.1, 119.11).
      const row = db.get<AutomationRunRow>(
        `SELECT r.* FROM automation_run r LEFT JOIN automation_rule u ON u.id = r.rule_id
         WHERE r.status = 'pending' AND r.next_at <= $now
         ORDER BY r.next_at, r.created_at, r.epoch, r.seq, u.position, r.id LIMIT 1`,
        { now: this.opts.clock.now() },
      );
      if (!row) break;
      await this.runOne(row, db);
      done += 1;
      await macrotask();
    }
    return done;
  }

  /** A timer for the earliest pending run that is not due yet (not in manual mode). */
  private armPump(): void {
    if (this.manual || !this.canRun()) return;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    const now = this.opts.clock.now();
    const next = this.opts
      .db()
      .get<{ at: number | null }>(
        "SELECT MIN(next_at) AS at FROM automation_run WHERE status = 'pending'",
      );
    if (next?.at == null) return;
    const delay = Math.max(0, Math.min(next.at - now, 60_000));
    this.pumpTimer = setTimeout(() => this.pump(), delay);
    this.pumpTimer.unref?.();
  }

  /** One run: executed, then its results, status and the rule's counters written in one transaction. */
  private async runOne(row: AutomationRunRow, db: SqliteDriver): Promise<void> {
    const now = this.opts.clock.now();
    try {
      const outcome = await this.execute(row, db);
      this.finish(db, row, outcome, now);
    } catch (err) {
      this.retry(db, row, err, now);
    }
  }

  private finish(db: SqliteDriver, row: AutomationRunRow, outcome: Outcome, now: number): void {
    // A restore swapped the file under the run: its results belong to a world that is gone.
    if (this.opts.db() !== db) return;
    let paused: AutomationPauseReason | null = null;
    db.transaction(() => {
      db.run(
        `UPDATE automation_run SET results = $results, status = $status, error = $error,
           next_at = NULL, finished_at = $now WHERE id = $id AND status = 'pending'`,
        {
          id: row.id,
          results: JSON.stringify(outcome.results),
          status: outcome.status,
          error: outcome.error,
          now,
        },
      );
      const rule = db.get<AutomationRuleRow>("SELECT * FROM automation_rule WHERE id = $id", {
        id: row.rule_id,
      });
      if (!rule) return;
      // Failed or partial runs in a row: a done run clears the count, a skipped one leaves it.
      const failures =
        outcome.status === "done"
          ? 0
          : outcome.status === "failed" || outcome.status === "partial"
            ? rule.failures + 1
            : rule.failures;
      db.run(
        "UPDATE automation_rule SET last_run_at = $now, last_status = $status, failures = $failures WHERE id = $id",
        { id: rule.id, now, status: outcome.status, failures },
      );
      paused =
        outcome.pause ??
        (failures >= AUTOMATION_PAUSE_AFTER && rule.active === 1 ? "failing" : null);
      if (paused) this.pauseRule(db, rule.id, paused, now);
    });
    if (paused) this.announcePause(row.rule_id, paused, now);
  }

  /** A throw (not a refusal) keeps the run pending with a back-off; the fifth attempt fails it. */
  private retry(db: SqliteDriver, row: AutomationRunRow, err: unknown, now: number): void {
    if (this.opts.db() !== db) return;
    const attempts = row.attempts + 1;
    const text = (err instanceof Error ? err.message : String(err)).slice(0, AUTOMATION_ERROR_MAX);
    this.log(`automations: run ${row.id} attempt ${attempts} failed: ${text}`);
    try {
      if (attempts >= AUTOMATION_RUN_ATTEMPTS) {
        this.finish(
          db,
          { ...row, attempts },
          { status: "failed", results: [], error: text, pause: null },
          now,
        );
        db.run("UPDATE automation_run SET attempts = $attempts WHERE id = $id", {
          id: row.id,
          attempts,
        });
        return;
      }
      db.run(
        "UPDATE automation_run SET attempts = $attempts, next_at = $next, error = $error WHERE id = $id",
        { id: row.id, attempts, next: now + emailBackoffMs(attempts), error: text },
      );
    } catch (inner) {
      this.log(`automations: could not record the failed attempt of ${row.id}: ${String(inner)}`);
    }
  }

  /** The owner as the run must find them: a live person who still leads the rule's site (or administers the org). */
  private ownerOf(auth: Authority, rule: Rule): ActorCtx | null {
    if (!isLivePerson(auth.store, rule.owner_id)) return null;
    const actor = auth.getActor(rule.owner_id);
    if (!actor) return null;
    if (rule.site_id !== null) return leadsAt(matrixActor(actor), rule.site_id) ? actor : null;
    return orgAdmins(auth.store).includes(rule.owner_id) ? actor : null;
  }

  /**
   * Where an organization-wide rule works (119.4): the sites where its owner has a role. A site
   * rule has no scope to judge (its owner leads its one site, 119.11), and an owner who fails the
   * test of 119.11 has none either — the match lets the record through so the run finds it
   * (`owner_gone`) and the rule pauses `owner`, instead of going quietly dead.
   */
  ownerScope(rule: Rule, auth: Authority = this.opts.authority()): OwnerScope | undefined {
    if (rule.site_id !== null) return undefined;
    const owner = this.ownerOf(auth, rule);
    if (!owner) return undefined;
    const actor = matrixActor(owner);
    return (siteId) => roleAt(actor, siteId) !== null;
  }

  /** `ownerScope`, read once per rule for as long as `cache` lives (a batch, a scan, a tick). */
  private scopeIn(
    cache: Map<string, OwnerScope | undefined>,
    rule: Rule,
    auth: Authority = this.opts.authority(),
  ): OwnerScope | undefined {
    if (!cache.has(rule.id)) cache.set(rule.id, this.ownerScope(rule, auth));
    return cache.get(rule.id);
  }

  private scopeOptions(
    cache: Map<string, OwnerScope | undefined>,
    rule: Rule,
  ): { ownerScope?: OwnerScope } {
    const ownerScope = this.scopeIn(cache, rule);
    return ownerScope ? { ownerScope } : {};
  }

  /** Whether the rule's owner passes the test of 119.11 now (the RuleView's `owner_ok`, pass 2). */
  ownerOk(rule: Rule): boolean {
    return this.ownerOf(this.opts.authority(), rule) !== null;
  }

  private async execute(row: AutomationRunRow, db: SqliteDriver): Promise<Outcome> {
    const auth = this.opts.authority();
    const skipped = (error: string, pause: AutomationPauseReason | null = null): Outcome => ({
      status: "skipped",
      results: [],
      error,
      pause,
    });
    const ruleRow = db.get<AutomationRuleRow>("SELECT * FROM automation_rule WHERE id = $id", {
      id: row.rule_id,
    });
    const rule = ruleRow ? ruleOfRow(ruleRow) : null;
    // A rule paused for a flood still executes the runs made before the pause (119.11): they were
    // within the cap. Any other pause, a switch-off or a deleted rule ends its pending runs.
    const lateFlood =
      ruleRow?.paused_reason === "flood" &&
      ruleRow.paused_at !== null &&
      row.created_at <= ruleRow.paused_at;
    if (!rule || !(rule.active || lateFlood)) return skipped("rule_off");
    const owner = this.ownerOf(auth, rule);
    if (!owner) return skipped("owner_gone", "owner");
    let plan: AutomationAction[];
    try {
      plan = JSON.parse(row.plan) as AutomationAction[];
      if (!Array.isArray(plan)) throw new Error("not a list");
    } catch {
      return skipped("plan_invalid");
    }
    const line = lineOfTrigger(row.trigger);
    if (!line || (!WAIT_ENTITIES.has(row.entity) && row.entity !== "part")) {
      return skipped("plan_invalid");
    }
    const record = subjectOf(
      auth.store,
      row.entity as AutomationEntity,
      row.entity_id,
      row.entity === "part" ? row.site_id : undefined,
    );
    if (!record) return skipped("record_gone");
    // The last look (119.11): a run delayed by a retry back-off acts on the record as it is now. One
    // that moved to another site, or no longer satisfies the rule's conditions (or, for an
    // organization-wide rule, its owner's role at the site), is skipped — what each write may do is
    // still the owner's check per op, this keeps a stale run from acting at all. A run that had begun
    // (a write of its own is on the log: a re-run after a crash) is not looked at again: its own writes
    // may be what changed the record, and it must go on with the actions it has left.
    const begun = plan.some((a, i) => PUSHES.has(a.type) && auth.receiptOf(actionOpId(row, i, 0)));
    const ownerScope = this.ownerScope(rule, auth);
    if (
      !begun &&
      (record.site_id !== row.site_id ||
        failedCondition(auth.store, rule, record, {
          recheck: true,
          ...(ownerScope ? { ownerScope } : {}),
        }) !== null)
    ) {
      return skipped("no_longer_matches");
    }

    const env: PlanEnv = {
      state: auth.store,
      getActor: (id) => auth.getActor(id),
      canReadState: (actor, state) => this.opts.canReadState(actor, state),
      webhook: (id) =>
        db.get<{ site_id: string | null }>("SELECT site_id FROM webhook WHERE id = $id", { id }),
    };
    const results: AutomationRunResult[] = [];
    const assigned = new Set<string>();
    for (const [i, action] of plan.entries()) {
      const planRun: PlanRun = {
        id: row.id,
        created_at: row.created_at,
        rule: { id: rule.id, name: row.rule_name },
        line,
        entity: row.entity,
        entity_id: row.entity_id,
        site_id: row.site_id,
        minutes: row.minutes,
        assigned,
      };
      const result = await this.executeAction(env, auth, rule, owner, row, planRun, action, i);
      results.push(result);
      if (
        result.status === "done" &&
        (action.type === "assign" || action.type === "create_work_order")
      ) {
        for (const person of result.people) assigned.add(person);
      }
    }
    const count = (s: AutomationRunResult["status"]): number =>
      results.filter((r) => r.status === s).length;
    const done = count("done");
    const failed = count("failed");
    const status: AutomationRunStatus =
      failed > 0 ? (done > 0 ? "partial" : "failed") : done > 0 ? "done" : "skipped";
    return { status, results, error: null, pause: null };
  }

  /** One action of a run: receipts first, then the guards, the owner's check and the write. */
  private async executeAction(
    env: PlanEnv,
    auth: Authority,
    rule: Rule,
    owner: ActorCtx,
    row: AutomationRunRow,
    planRun: PlanRun,
    action: AutomationAction,
    i: number,
  ): Promise<AutomationRunResult> {
    const type: AutomationActionType = action.type;
    const result = (
      status: AutomationRunResult["status"],
      reason: string | null,
      more: Partial<AutomationRunResult> = {},
    ): AutomationRunResult => ({
      type,
      status,
      reason,
      op_ids: [],
      created: null,
      people: [],
      ...more,
    });

    // 1. Receipts first (119.11): an action whose first op is on the log already was done by an
    // earlier try of this run (a crash before the results were written) or by a replay.
    if (PUSHES.has(type)) {
      const receipt = auth.receiptOf(actionOpId(row, i, 0));
      if (receipt) return this.fromReceipt(auth, row, i, type, receipt, result);
    }

    // 2. The guards, on the state as it is now.
    const plan = planAction(env, planRun, action, i);
    if (plan.outcome === "skip") return result("skipped", plan.reason);

    // 3. The owner's right, then the write.
    if (plan.outcome === "write") {
      for (const w of plan.writes) {
        assertAllowed(w);
        const unsigned: Op = {
          op_id: w.op_id,
          hlc: "",
          node_id: this.opts.nodeId(),
          actor_id: owner.actor_id,
          entity: w.entity,
          entity_id: w.entity_id,
          kind: w.kind,
          payload: w.payload,
          schema_v: 1,
          sig: "",
        };
        const denied = this.opts.writeCheckFor(owner, unsigned);
        if (denied !== null) return result("failed", `owner_not_allowed: ${denied}`);
      }
      const res = await this.opts.instanceOps(plan.writes);
      const refused = res.rejected.filter((r) => r.reason !== "op_id_reused");
      const accepted = plan.writes
        .filter((w) => !refused.some((r) => r.op_id === w.op_id))
        .map((w) => w.op_id);
      const first = refused[0];
      if (first) {
        return result("failed", first.reason, {
          op_ids: accepted,
          created: accepted.includes(plan.writes[0]?.op_id ?? "") ? plan.created : null,
        });
      }
      return result("done", plan.reason, {
        op_ids: accepted,
        created: plan.created,
        people: plan.people,
      });
    }

    const record = subjectOf(
      auth.store,
      row.entity as AutomationEntity,
      row.entity_id,
      row.entity === "part" ? row.site_id : undefined,
    );
    if (plan.outcome === "notify") {
      if (!record || !this.opts.canReadState(owner, record.state)) {
        return result("failed", "owner_not_allowed: cannot_read");
      }
      await this.opts.notify(plan.drafts);
      return result("done", null, {
        people: plan.people,
        ...(plan.cut ? { cut: true as const } : {}),
      });
    }

    // post_webhook: the owner reads the record and administers the organization (119.11).
    if (
      !record ||
      !this.opts.canReadState(owner, record.state) ||
      !orgAdmins(auth.store).includes(rule.owner_id)
    ) {
      return result("failed", "owner_not_allowed: webhook_admin_only");
    }
    if (!this.opts.postWebhook) return result("failed", "webhook_unavailable");
    const posted = this.opts.postWebhook({
      webhook_id: plan.webhook_id,
      event: automationFiredEvent({
        run: row,
        index: i,
        record: record.state,
        store: auth.store,
        linkUrl: this.opts.linkUrl(),
      }),
      line: noticeParams(env, planRun, record, null),
    });
    // A guard of the delivery (the webhook went, or belongs to another site) is the planner's skip;
    // "exists" is a run executed again after a crash: the delivery it made is there.
    if (posted === "webhook_unknown" || posted === "webhook_out_of_site") {
      return result("skipped", posted);
    }
    return result("done", null);
  }

  /** The result an earlier try already left on the log: accepted is done, refused is failed with the reason. */
  private fromReceipt(
    auth: Authority,
    row: AutomationRunRow,
    i: number,
    type: AutomationActionType,
    receipt: Receipt,
    result: (
      status: AutomationRunResult["status"],
      reason: string | null,
      more?: Partial<AutomationRunResult>,
    ) => AutomationRunResult,
  ): AutomationRunResult {
    if (receipt.result.status !== "accepted") {
      return result("failed", receipt.result.reason ?? "rejected", { op_ids: [receipt.op_id] });
    }
    const count = type === "create_work_order" && row.entity === "downtime_event" ? 2 : 1;
    const op_ids = Array.from({ length: count }, (_, n) => actionOpId(row, i, n));
    const people: string[] = [];
    const accepted = acceptedOp(auth, receipt);
    const person = accepted ? str(accepted.payload.assignee_id) : null;
    if (person && (type === "assign" || type === "create_work_order")) people.push(person);
    return result("done", null, {
      op_ids,
      people,
      created:
        type === "create_work_order"
          ? { entity: "work_order", id: createdWorkOrderId(row, i) }
          : null,
    });
  }
}

/** The actions that push ops to the authority (receipts apply to them). */
const PUSHES: ReadonlySet<AutomationActionType> = new Set([
  "assign",
  "set_team",
  "raise_priority",
  "set_category",
  "set_due",
  "create_work_order",
]);

/** The accepted op a receipt is for, from the live log; null when the log no longer holds it. */
function acceptedOp(auth: Authority, receipt: Receipt): AcceptedOp | null {
  if (receipt.epoch_id !== auth.epoch) return null;
  const first = auth.log[0]?.op.server_seq;
  if (first === undefined) return null;
  const entry = auth.log[receipt.server_seq - first];
  return entry?.op.op_id === receipt.op_id ? entry.op : null;
}

/** The zone of a site for the clock's shift postponement. */
function siteZoneOf(
  state: { get(entity: string, id: string): EntityState | undefined },
  siteId: string | null,
): string {
  const site = siteId ? state.get("site", siteId) : undefined;
  return site?.cls === "editable" && typeof site.fields.timezone === "string"
    ? site.fields.timezone
    : "UTC";
}

/** The record an op moves between wait states (119.7 step 3): a work order, request, stop or purchase order. */
function touchedBy(
  op: AcceptedOp,
  state: { get(entity: string, id: string): EntityState | undefined },
): { entity: AutomationEntity; id: string } | null {
  switch (op.entity) {
    case "work_order":
    case "request":
    case "downtime_event":
    case "purchase_order":
      return { entity: op.entity, id: op.entity_id };
    case "wo_status_transition": {
      // A transition (or the retract of one) is about its work order.
      let id = str(op.payload.work_order_id);
      if (id === null && op.kind === "retract") {
        const target = state.get("wo_status_transition", String(op.payload.retracts ?? ""));
        id = target ? str(target.fields.work_order_id) : null;
      }
      return id ? { entity: "work_order", id } : null;
    }
    default:
      return null;
  }
}
