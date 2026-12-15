// Notifications after a commit (contracts §25; plan 3.3 item 11). The runtime calls
// `beforeCommit` inside its commit hook (the record as it was before the op) and `onAccepted`
// right after the authority accepted the op; the rules of `notify-rules.ts` say who is told what,
// and the drafts are committed as instance-signed `notification` creates. The authority runs one
// mutating call at a time, so the creates are queued behind the push that caused them and never
// awaited from inside it. Every accepted `notification` create is handed to the Telegram service.
// Neither ever runs for replays: `loadLog` and recovery do not call `onAccepted`.
//
// The overdue sweep runs every few minutes and, per site, once its day has reached 07:00 site
// time; notification ids are fixed per work order, person and day, so a restart that sweeps the
// same day again writes nothing twice. The same tick then builds the manager's daily digest
// (contracts §73.1, `digest.ts`) per site and day, with ids fixed per site, day and person, and
// the warranty reminder (contracts §84.3, `warranty.ts`) with ids fixed per asset, date and person.
// the certification reminders (contracts §87.2, `cert-expiry.ts`) with ids fixed per
// certification, date and person, and last the scheduled reports (contracts §91.3,
// `report-schedules.ts`) with a sending id fixed per schedule and run. Contracts §110: after an
// accepted op the purchasing notices (`purchasing-notices.ts`: a PO waiting for approval, a PO the
// server drafted) join the rules' drafts, and every tick — at any hour — tells of the tools past
// their due-back time once per checkout (`tool-overdue.ts`), as does an accepted checkout that
// arrives already overdue.

import {
  type NotificationKind,
  type NotificationParams,
  type SqliteDriver,
  ulid,
} from "@lkup/schema";
import type { AcceptedOp, Authority, ClockSource, LogEntry, PushResult } from "@lkup/sync";
import { certExpiryDrafts } from "./cert-expiry.ts";
import { digestDrafts } from "./digest.ts";
import {
  forOthers,
  mayBeTold,
  type NotificationDraft,
  OVERDUE_HOUR,
  overdueDrafts,
  type RuleContext,
  rulesFor,
  siteClock,
  told,
} from "./notify-rules.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import { poApprovalDrafts, poDecisionDrafts, poDraftedDrafts } from "./purchasing-notices.ts";
import type { InstanceWrite } from "./runtime.ts";
import { toolOverdueDrafts } from "./tool-overdue.ts";
import { vendorDocDrafts } from "./vendor-docs.ts";
import { warrantyDrafts } from "./warranty.ts";

/** Entities whose rules compare the record before and after the op. */
const COMPARED = new Set(["work_order", "request"]);

export const OVERDUE_INTERVAL_MS = 5 * 60 * 1000;
export const OVERDUE_FIRST_RUN_MS = 30_000;
/** Notification creates per push of the overdue sweep. */
const OVERDUE_CHUNK = 200;

export interface NotifierOptions {
  authority: () => Authority;
  db: () => SqliteDriver;
  instanceOps: (writes: readonly InstanceWrite[]) => Promise<PushResult>;
  clock: ClockSource;
  log?: (message: string) => void;
  /** True while a restore swaps the database: the sweep skips a tick. */
  paused?: () => boolean;
  /** Every accepted `notification` create (Telegram, email, the phones' notification streams). */
  onCreated?: (n: {
    id: string;
    person_id: string;
    kind: NotificationKind;
    entity: string;
    entity_id: string;
    params: NotificationParams | null;
    /** The row's `created_at` (ms; contracts §174.3). */
    created_at: number;
  }) => void;
  /** Period of the overdue sweep; 0 = no timer (tests call `runOverdue()`). */
  overdueIntervalMs?: number;
  /** Contracts §91.3: the scheduled reports' sweep, run at the end of each tick. */
  reportSweep?: () => Promise<number>;
  overdueFirstRunMs?: number;
}

export class Notifier {
  private readonly opts: NotifierOptions;
  private readonly log: (message: string) => void;
  /** The record as it was before the op being committed (a single slot: commit → onAccepted). */
  private before: { op_id: string; fields: Record<string, unknown> | undefined } | null = null;
  private readonly pending = new Set<Promise<unknown>>();
  /** Site id → the site date of the last overdue sweep. */
  private readonly swept = new Map<string, string>();
  private sweeping: Promise<number> | null = null;
  /** Site id → the site date of the last digest (contracts §73.1). */
  private readonly digested = new Map<string, string>();
  private digesting: Promise<number> | null = null;
  /** Site id → the site date of the last warranty sweep (contracts §84.3). */
  private readonly warned = new Map<string, string>();
  private warning: Promise<number> | null = null;
  /** Site id → the site date of the last certification sweep (contracts §87.2). */
  private readonly certSwept = new Map<string, string>();
  private certSweeping: Promise<number> | null = null;
  // Contracts §101.7: the vendor document reminder's day per site, and its run in flight.
  private readonly docSwept = new Map<string, string>();
  private docSweeping: Promise<number> | null = null;
  // Contracts §110.4: the tool overdue sweep in flight (no day map: the ids are per checkout).
  private toolSweeping: Promise<number> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** While true no rule runs and no sweep starts (a bulk import of history, contracts §33). */
  private muted = false;

  constructor(opts: NotifierOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
  }

  private context(): RuleContext {
    const authority = this.opts.authority();
    return {
      get: (entity, id) => authority.store.get(entity, id),
      scan: (entity) => authority.store.scan(entity),
      creatorOf: (entity, id) => this.creatorOf(entity, id),
      systemActorId: SYSTEM_ACTOR_ID,
    };
  }

  /**
   * The actor of the op that created a record: `_clocks.created_at` names it (no update ever
   * writes `created_at`), the `ops` table has its actor. Null once retention pruned that op.
   */
  private creatorOf(entity: string, id: string): string | null {
    const state = this.opts.authority().store.get(entity, id);
    const opId = state?.cls === "editable" ? state._clocks.created_at?.op_id : undefined;
    if (!opId) return null;
    const row = this.opts
      .db()
      .get<{ actor_id: string }>("SELECT actor_id FROM ops WHERE op_id = $id", { id: opId });
    return row?.actor_id ?? null;
  }

  /** Called by the commit hook before the op is applied. */
  beforeCommit(entry: LogEntry): void {
    const { op } = entry;
    if (op.result.status !== "accepted" || !COMPARED.has(op.entity)) {
      this.before = null;
      return;
    }
    const state = this.opts.authority().store.get(op.entity, op.entity_id);
    this.before = {
      op_id: op.op_id,
      fields: state?.cls === "editable" ? structuredClone(state.fields) : undefined,
    };
  }

  /**
   * Silences the rules, the Telegram hand-off and the overdue sweep while `on` (contracts §33: the
   * demo seeder writes 90 days of history that nobody should be told about as news).
   */
  mute(on: boolean): void {
    this.muted = on;
  }

  /** Called right after the authority accepted an op (never while replaying or recovering). */
  onAccepted(op: AcceptedOp): void {
    const before = this.before?.op_id === op.op_id ? this.before.fields : undefined;
    this.before = null;
    if (this.muted) return;
    try {
      if (op.entity === "notification") {
        if (op.kind === "create") this.created(op);
        return;
      }
      const ctx = this.context();
      const drafts = rulesFor(op, before, ctx);
      // Contracts §110.2–110.3, §114.1: a PO waiting for approval, its decision for the asker, a
      // PO the server drafted.
      if (op.entity === "po_approval") {
        drafts.push(...forOthers(op, poApprovalDrafts(op, ctx), ctx));
        drafts.push(...forOthers(op, poDecisionDrafts(op, ctx), ctx));
      }
      if (op.entity === "purchase_order")
        drafts.push(...forOthers(op, poDraftedDrafts(op, ctx), ctx));
      if (drafts.length > 0) this.write(drafts);
      // Contracts §110.4: a checkout already overdue when it arrives is told now, not at the tick.
      if (op.entity === "tool_checkout" && op.kind === "append") {
        void this.notify(toolOverdueDrafts(this.opts.clock.now(), ctx, op.entity_id));
      }
    } catch (err) {
      this.log(`notifications: rules failed for ${op.entity} ${op.entity_id}: ${String(err)}`);
    }
  }

  /**
   * Drafts from a rule that runs outside the commit hook (the out-of-limits rule, contracts §38),
   * committed like the others; a draft with a fixed `id` that already exists is left out, so a
   * rule that runs again (a sweep after a restart) writes nothing twice. Silent while muted.
   */
  notify(drafts: readonly NotificationDraft[]): Promise<void> {
    if (this.muted || drafts.length === 0) return Promise.resolve();
    const ctx = this.context();
    // Contracts §127.1: nobody without a live membership is told, whichever rule or sweep asks.
    const may = mayBeTold(ctx);
    const fresh = drafts.filter(
      (d) => may(d.person_id) && (d.id === undefined || !ctx.get("notification", d.id)),
    );
    return fresh.length > 0 ? this.write(fresh) : Promise.resolve();
  }

  private created(op: AcceptedOp): void {
    const state = this.opts.authority().store.get("notification", op.entity_id);
    if (state?.cls !== "editable") return;
    const f = state.fields;
    this.opts.onCreated?.({
      id: op.entity_id,
      person_id: String(f.person_id),
      kind: f.kind as NotificationKind,
      entity: String(f.entity),
      entity_id: String(f.entity_id),
      params: (f.params as NotificationParams | null | undefined) ?? null,
      created_at: typeof f.created_at === "number" ? f.created_at : this.opts.clock.now(),
    });
  }

  /** Commits the drafts as instance-signed creates, behind whatever push is running now. */
  private write(drafts: readonly NotificationDraft[]): Promise<void> {
    const now = this.opts.clock.now();
    const writes: InstanceWrite[] = drafts.map((d) => ({
      entity: "notification",
      entity_id: d.id ?? ulid(now),
      kind: "create",
      ...(d.op_id ? { op_id: d.op_id } : {}),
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
    }));
    const done = this.opts.instanceOps(writes).then(
      (res) => {
        for (const r of res.rejected) {
          // A repeated op id: another runner of the same rule committed this very notice first.
          if (r.reason === "op_id_reused") continue;
          this.log(`notifications: a create was refused: ${r.reason}`);
        }
      },
      (err: unknown) => this.log(`notifications: could not commit: ${String(err)}`),
    );
    this.pending.add(done);
    void done.finally(() => this.pending.delete(done));
    return done;
  }

  /** Resolves once every queued notification create is committed (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  // ----- overdue -----

  start(): void {
    const interval = this.opts.overdueIntervalMs ?? OVERDUE_INTERVAL_MS;
    if (this.first || this.timer || interval <= 0) return;
    this.first = setTimeout(() => {
      this.first = null;
      this.tick();
      this.timer = setInterval(() => this.tick(), interval);
      this.timer.unref?.();
    }, this.opts.overdueFirstRunMs ?? OVERDUE_FIRST_RUN_MS);
    this.first.unref?.();
  }

  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = null;
    this.timer = null;
  }

  private tick(): void {
    if (this.opts.paused?.() || this.muted) return;
    void this.runOverdue()
      .catch((err) => this.log(`notifications: overdue failed: ${String(err)}`))
      .then(() => this.runDigest())
      .catch((err) => this.log(`notifications: digest failed: ${String(err)}`))
      .then(() => this.runWarranty())
      .catch((err) => this.log(`notifications: warranty reminder failed: ${String(err)}`))
      .then(() => this.runCertExpiry())
      .catch((err) => this.log(`notifications: certification reminders failed: ${String(err)}`))
      .then(() => this.runVendorDocs())
      .catch((err) => this.log(`notifications: vendor document reminders failed: ${String(err)}`))
      .then(() => this.runToolOverdue())
      .catch((err) => this.log(`notifications: tool overdue failed: ${String(err)}`))
      .then(() => (this.muted || this.opts.paused?.() ? 0 : this.opts.reportSweep?.()))
      .catch((err) => this.log(`notifications: scheduled reports failed: ${String(err)}`));
  }

  /**
   * One sweep: every live site whose day has reached 07:00 and was not swept today gets its
   * overdue drafts committed. Returns how many notifications it created. Runs one at a time.
   */
  runOverdue(): Promise<number> {
    if (this.sweeping) return this.sweeping;
    const run = this.sweepNow().finally(() => {
      this.sweeping = null;
    });
    this.sweeping = run;
    return run;
  }

  private async sweepNow(): Promise<number> {
    const now = this.opts.clock.now();
    const ctx = this.context();
    const drafts: NotificationDraft[] = [];
    for (const site of ctx.scan("site")) {
      if (site.cls !== "editable" || site.fields.deleted_at) continue;
      const zone = typeof site.fields.timezone === "string" ? site.fields.timezone : "UTC";
      const { date, minutes } = siteClock(now, zone);
      if (minutes < OVERDUE_HOUR * 60 || this.swept.get(site.entity_id) === date) continue;
      // Contracts §127.1: the assignee of an overdue order who lost their last site is not told.
      drafts.push(...told(ctx, overdueDrafts(site.entity_id, now, date, ctx)));
      this.swept.set(site.entity_id, date);
    }
    for (let i = 0; i < drafts.length; i += OVERDUE_CHUNK) {
      await this.write(drafts.slice(i, i + OVERDUE_CHUNK));
    }
    return drafts.length;
  }

  /**
   * Contracts §73.1: every live site whose day has reached 07:00 and has no digest today gets one
   * per manager and admin at that site (nothing when every count is zero). Returns how many
   * notifications it created. Runs one at a time; silent while muted.
   */
  runDigest(): Promise<number> {
    if (this.digesting) return this.digesting;
    const run = this.digestNow().finally(() => {
      this.digesting = null;
    });
    this.digesting = run;
    return run;
  }

  private async digestNow(): Promise<number> {
    if (this.muted) return 0;
    const now = this.opts.clock.now();
    const ctx = this.context();
    const drafts: NotificationDraft[] = [];
    for (const site of ctx.scan("site")) {
      if (site.cls !== "editable" || site.fields.deleted_at) continue;
      const zone = typeof site.fields.timezone === "string" ? site.fields.timezone : "UTC";
      const { date, minutes } = siteClock(now, zone);
      if (minutes < OVERDUE_HOUR * 60 || this.digested.get(site.entity_id) === date) continue;
      drafts.push(...digestDrafts(site.entity_id, now, date, ctx));
      this.digested.set(site.entity_id, date);
    }
    for (let i = 0; i < drafts.length; i += OVERDUE_CHUNK) {
      await this.notify(drafts.slice(i, i + OVERDUE_CHUNK));
    }
    return drafts.length;
  }

  /**
   * Contracts §84.3: every live site whose day has reached 07:00 (the digest's clock) and was not
   * swept today tells its managers and admins of the warranties ending within 30 days, once per
   * asset and date (derived ids). Returns how many drafts it built. Runs one at a time; silent
   * while muted.
   */
  runWarranty(): Promise<number> {
    if (this.warning) return this.warning;
    const run = this.warrantyNow().finally(() => {
      this.warning = null;
    });
    this.warning = run;
    return run;
  }

  private async warrantyNow(): Promise<number> {
    if (this.muted) return 0;
    const now = this.opts.clock.now();
    const ctx = this.context();
    const drafts: NotificationDraft[] = [];
    for (const site of ctx.scan("site")) {
      if (site.cls !== "editable" || site.fields.deleted_at) continue;
      const zone = typeof site.fields.timezone === "string" ? site.fields.timezone : "UTC";
      const { date, minutes } = siteClock(now, zone);
      if (minutes < OVERDUE_HOUR * 60 || this.warned.get(site.entity_id) === date) continue;
      drafts.push(...warrantyDrafts(site.entity_id, now, ctx));
      this.warned.set(site.entity_id, date);
    }
    for (let i = 0; i < drafts.length; i += OVERDUE_CHUNK) {
      await this.notify(drafts.slice(i, i + OVERDUE_CHUNK));
    }
    return drafts.length;
  }

  /**
   * Contracts §87.2: every live site whose day has reached 07:00 and was not looked at today gets
   * its certification reminders (`certExpiryDrafts`); a person of two sites is told once (the ids
   * are per certification, date and recipient). Returns how many notifications it created. Runs
   * one at a time; silent while muted.
   */
  runCertExpiry(): Promise<number> {
    if (this.certSweeping) return this.certSweeping;
    const run = this.certExpiryNow().finally(() => {
      this.certSweeping = null;
    });
    this.certSweeping = run;
    return run;
  }

  private async certExpiryNow(): Promise<number> {
    if (this.muted) return 0;
    const now = this.opts.clock.now();
    const ctx = this.context();
    const drafts = new Map<string, NotificationDraft>();
    for (const site of ctx.scan("site")) {
      if (site.cls !== "editable" || site.fields.deleted_at) continue;
      const zone = typeof site.fields.timezone === "string" ? site.fields.timezone : "UTC";
      const { date, minutes } = siteClock(now, zone);
      if (minutes < OVERDUE_HOUR * 60 || this.certSwept.get(site.entity_id) === date) continue;
      for (const d of certExpiryDrafts(site.entity_id, date, ctx)) {
        if (d.id && !drafts.has(d.id)) drafts.set(d.id, d);
      }
      this.certSwept.set(site.entity_id, date);
    }
    const list = [...drafts.values()];
    for (let i = 0; i < list.length; i += OVERDUE_CHUNK) {
      await this.notify(list.slice(i, i + OVERDUE_CHUNK));
    }
    return list.length;
  }

  /**
   * Contracts §101.7: every live site whose day has reached 07:00 and was not looked at today gets
   * its vendor document reminders (`vendorDocDrafts`); a person who leads several sites is told of
   * an org-wide vendor's document once (the ids carry no site). Returns how many notifications it
   * created. Runs one at a time; silent while muted.
   */
  runVendorDocs(): Promise<number> {
    if (this.docSweeping) return this.docSweeping;
    const run = this.vendorDocsNow().finally(() => {
      this.docSweeping = null;
    });
    this.docSweeping = run;
    return run;
  }

  private async vendorDocsNow(): Promise<number> {
    if (this.muted) return 0;
    const now = this.opts.clock.now();
    const ctx = this.context();
    const drafts = new Map<string, NotificationDraft>();
    for (const site of ctx.scan("site")) {
      if (site.cls !== "editable" || site.fields.deleted_at) continue;
      const zone = typeof site.fields.timezone === "string" ? site.fields.timezone : "UTC";
      const { date, minutes } = siteClock(now, zone);
      if (minutes < OVERDUE_HOUR * 60 || this.docSwept.get(site.entity_id) === date) continue;
      for (const d of vendorDocDrafts(site.entity_id, date, ctx)) {
        if (d.id && !drafts.has(d.id)) drafts.set(d.id, d);
      }
      this.docSwept.set(site.entity_id, date);
    }
    const list = [...drafts.values()];
    for (let i = 0; i < list.length; i += OVERDUE_CHUNK) {
      await this.notify(list.slice(i, i + OVERDUE_CHUNK));
    }
    return list.length;
  }

  /**
   * Contracts §110.4: every open checkout past its due-back time tells its holder and the leads of
   * its site, once per checkout (the ids carry no date), at every tick — any hour of the day.
   * Returns how many notifications it handed on. Runs one at a time; silent while muted.
   */
  runToolOverdue(): Promise<number> {
    if (this.toolSweeping) return this.toolSweeping;
    const run = this.toolOverdueNow().finally(() => {
      this.toolSweeping = null;
    });
    this.toolSweeping = run;
    return run;
  }

  private async toolOverdueNow(): Promise<number> {
    if (this.muted) return 0;
    const list = toolOverdueDrafts(this.opts.clock.now(), this.context());
    for (let i = 0; i < list.length; i += OVERDUE_CHUNK) {
      await this.notify(list.slice(i, i + OVERDUE_CHUNK));
    }
    return list.length;
  }
}
