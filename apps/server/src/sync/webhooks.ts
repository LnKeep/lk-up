// Outgoing webhooks (contracts §116.9–116.11): the administrators' webhooks, the deliveries made
// from the accepted-op log, and the pump that posts them.
//
// **Making deliveries.** The `webhooks` consumer is an `apply` on the log follower (§116.1): in one
// transaction with its cursor it reads every webhook, asks the event catalog (`webhook-events.ts`)
// for the events of the batch's loud accepted ops, and `INSERT OR IGNORE`s one `pending` delivery per
// event and webhook that wants its kind and site. The id of a delivery derives from the webhook and
// the event, the body is rendered once in the webhook's format and language and frozen: retries and
// «Send again» post the same bytes. A paused webhook still gets its rows; they wait.
//
// **Posting.** The pump takes, per active webhook, its due `pending` row with the smallest
// `(next_at, seq, created_at)`: one attempt in flight per webhook (so at most `WEBHOOK_MAX` in all), Slack and Teams
// at most one post a second. An attempt is `fetch` with a 10 s timeout, no redirects followed and
// the TLS certificate verified; the response body is cancelled unread and never stored. It signs
// `<t>.<body>` with the webhook's secret (HMAC-SHA256) into `X-LKUP-Signature`. A failed attempt backs
// off like the mail queue (§42) up to 10 attempts, then the delivery is `failed`; the tenth failed
// event in a row pauses the webhook and tells the administrators. Deliveries are independent: a
// failing one never holds the ones behind it. An attempt that ends after a restore (the database was
// swapped under it) writes nothing.

import { createHmac } from "node:crypto";
import {
  isUlid,
  type NotificationParams,
  type SqliteDriver,
  ulid,
  WEBHOOK_BODY_MAX,
  WEBHOOK_ERROR_MAX,
  WEBHOOK_EVENT_KINDS,
  WEBHOOK_FORMATS,
  WEBHOOK_KEEP_DAYS,
  WEBHOOK_LOCALES,
  WEBHOOK_MAX,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_NAME_MAX,
  WEBHOOK_PAUSE_AFTER,
  WEBHOOK_TIMEOUT_MS,
  type WebhookDeliveryStatus,
  type WebhookEventKind,
  type WebhookFormat,
  type WebhookLocale,
  type WebhookPauseReason,
} from "@lkup/schema";
import { type AcceptedOp, type Authority, type ClockSource, parseHlc } from "@lkup/sync";
import type { AutomationFiredEvent } from "./automation-webhook.ts";
import { emailBackoffMs } from "./email.ts";
import type { ApplyConsumer, FollowCtx } from "./log-follower.ts";
import { type NotificationDraft, orgAdmins, type RuleContext } from "./notify-rules.ts";
import { type NotifyLocale, notificationLine, notifyLocale } from "./notify-texts.ts";
import { derivedUlid } from "./pm.ts";
import type { Cancel, FetchLike, Schedule } from "./telegram.ts";
import {
  actorOf,
  bodyBytes,
  eventContext,
  eventsOf,
  peopleOf,
  WEBHOOK_TEST_KIND,
  type WebhookEvent,
} from "./webhook-events.ts";
import { renderWebhookBody, slackBody, teamsBody, webhookOpenLabel } from "./webhook-texts.ts";
import { checkWebhookUrl, originOf, type SelfListener } from "./webhook-url.ts";

// ----- the bell notice of a paused webhook (§116.11) -----

/** The ids of one admin's `webhook_paused` notice for one pause (idempotent on a retry). */
export function webhookPausedIds(
  webhookId: string,
  pausedAt: number,
  personId: string,
): { notification: string; op: string } {
  const key = `webhook-paused|${webhookId}|${pausedAt}|${personId}`;
  return {
    notification: derivedUlid(pausedAt, key),
    op: derivedUlid(pausedAt, `${key}|op`),
  };
}

/**
 * Contracts §116.11: a webhook whose deliveries kept failing paused itself — one `webhook_paused`
 * notice per administrator of the organization, opening the webhook's page in Settings
 * (`entity: webhook`). The ids derive from the webhook, the moment of the pause and the person, so
 * `Notifier.notify` (an existing id is left out) and the authority (`op_id_reused`) keep a second
 * call from writing twice.
 */
export function webhookPausedDrafts(
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
  webhook: { id: string; name: string },
  pausedAt: number,
): NotificationDraft[] {
  const out: NotificationDraft[] = [];
  for (const person_id of orgAdmins(ctx)) {
    if (person_id === ctx.systemActorId) continue;
    const ids = webhookPausedIds(webhook.id, pausedAt, person_id);
    out.push({
      id: ids.notification,
      op_id: ids.op,
      person_id,
      kind: "webhook_paused",
      entity: "webhook",
      entity_id: webhook.id,
      params: { name: webhook.name },
    });
  }
  return out;
}

// ----- rows and views -----

/** A `webhook` row as SQLite hands it over (`kinds` is JSON text, `active` 0 or 1). */
interface WebhookRow {
  id: string;
  name: string;
  url: string;
  secret: string;
  kinds: string;
  site_id: string | null;
  format: WebhookFormat;
  locale: WebhookLocale | null;
  active: number;
  paused_reason: WebhookPauseReason | null;
  paused_at: number | null;
  failures: number;
  last_success_at: number | null;
  last_failure_at: number | null;
  secret_rotated_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

interface DeliveryRow {
  id: string;
  webhook_id: string;
  event_id: string;
  kind: string;
  epoch: string | null;
  seq: number | null;
  site_id: string | null;
  body: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  next_at: number | null;
  last_attempt_at: number | null;
  response_code: number | null;
  duration_ms: number | null;
  error: string | null;
  test: number;
  created_at: number;
  delivered_at: number | null;
}

/** `GET /api/admin/webhooks` (§116.13): a webhook without its secret, with a hint and two counts. */
export interface WebhookView {
  id: string;
  name: string;
  url: string;
  kinds: WebhookEventKind[];
  site_id: string | null;
  format: WebhookFormat;
  locale: WebhookLocale | null;
  active: boolean;
  paused_reason: WebhookPauseReason | null;
  paused_at: number | null;
  failures: number;
  last_success_at: number | null;
  last_failure_at: number | null;
  secret_rotated_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  /** `whsec_…` and the last four characters. */
  secret_hint: string;
  /** Deliveries waiting (pending, not tests). */
  pending: number;
  /** Deliveries that ended `failed` (rows are kept 30 days). */
  failed_30d: number;
}

/** A delivery without its body (the body has a route of its own). */
export type DeliveryView = Omit<DeliveryRow, "body" | "test"> & { test: boolean };

export type Failure = { ok: false; status: 400 | 404 | 409; error: string; detail?: string };
type Result<T> = ({ ok: true } & T) | Failure;

const KIND_SET: ReadonlySet<string> = new Set(WEBHOOK_EVENT_KINDS);

/** The kinds a row asks for; unknown stored kinds are ignored (a newer server wrote them). */
function kindsOf(row: Pick<WebhookRow, "kinds">): WebhookEventKind[] {
  try {
    const parsed: unknown = JSON.parse(row.kinds);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((k): k is WebhookEventKind => typeof k === "string" && KIND_SET.has(k));
  } catch {
    return [];
  }
}

function secretHint(secret: string): string {
  return `whsec_…${secret.slice(-4)}`;
}

/** `whsec_` + 43 base64url characters of 32 random bytes (§116.9). */
export function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `whsec_${Buffer.from(bytes).toString("base64url")}`;
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" keyed by the whole secret>` (§116.10). */
export function signatureHeader(secret: string, unixSeconds: number, body: string): string {
  const v1 = createHmac("sha256", secret).update(`${unixSeconds}.${body}`).digest("hex");
  return `t=${unixSeconds},v1=${v1}`;
}

/**
 * Attempts in flight in all. Each webhook has at most one, so this is every webhook at once (at most
 * `WEBHOOK_MAX`): a smaller global cap let receivers that never answer hold all the slots for
 * hours and starve the healthy webhooks behind them (review L3).
 */
const MAX_INFLIGHT = WEBHOOK_MAX;
/** Slack and Teams: at most one post a second per webhook. */
const CHAT_INTERVAL_MS = 1000;
/** The pump's timer looks at most this far ahead (it re-arms when it fires). */
const TIMER_MAX_MS = 60_000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const RETRY_AFTER_MAX_S = 3600;
const DAY_MS = 24 * 60 * 60 * 1000;
export const DELIVERY_PAGE = 50;
export const DELIVERY_PAGE_MAX = 200;

export interface WebhookServiceOptions {
  db: () => SqliteDriver;
  authority: () => Authority;
  clock: ClockSource;
  /** Where links point (`runtime.linkUrl()`), or null. */
  linkUrl: () => string | null;
  /** True while a restore swaps the database: no attempt begins. */
  paused: () => boolean;
  /** For `User-Agent: LineKeeperUp/<version>`. */
  version: string;
  /** A webhook paused itself after `WEBHOOK_PAUSE_AFTER` failed events in a row (§116.11). */
  onPaused: (webhook: { id: string; name: string; failures: number }, pausedAt: number) => void;
  log?: (message: string) => void;
  /** Tests inject a fake network, timers and a short timeout (the `notify` options' pattern). */
  fetch?: FetchLike;
  schedule?: Schedule;
  timeoutMs?: number;
}

/** What `SyncRuntimeOptions.webhooks` carries. */
export interface WebhookRuntimeOptions {
  fetch?: FetchLike;
  schedule?: Schedule;
  timeoutMs?: number;
}

const realSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/** How one attempt ended. */
interface Outcome {
  ok: boolean;
  /** The HTTP status, when the receiver answered. */
  code: number | null;
  /** `http_<status>`, `redirect_<status>`, `timeout`, `tls: …`, `connect: …`, `too_large`. */
  error: string | null;
  durationMs: number;
  /** For a 429: the receiver's `Retry-After`, capped. */
  retryAfterMs: number | null;
}

/** The text of an error with the URL's path and query taken out (a Slack URL's path is its secret). */
function scrub(text: string, url: string): string {
  let out = text;
  try {
    const u = new URL(url);
    const tail = `${u.pathname}${u.search}${u.hash}`;
    out = out.split(url).join(u.origin);
    if (tail.length > 1) out = out.split(tail).join("/…");
  } catch {
    // An unparseable URL has nothing to scrub by.
  }
  return out.replace(/\s+/g, " ").trim().slice(0, WEBHOOK_ERROR_MAX);
}

const TLS_CODE = /CERT|TLS|SSL|ALTNAME|SELF_SIGNED|UNABLE_TO_VERIFY|EPROTO|CERTIFICATE/i;

/** `timeout`, `tls: <message>` or `connect: <code>` for a failed `fetch`. */
function networkError(err: unknown): string {
  const e = err as { name?: string; code?: string; message?: string; cause?: unknown } | null;
  const cause = (e?.cause ?? null) as { code?: string; message?: string } | null;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timeout";
  const code = cause?.code ?? e?.code;
  const message = cause?.message ?? e?.message ?? "";
  if ((code && TLS_CODE.test(code)) || TLS_CODE.test(message)) return `tls: ${code ?? message}`;
  return `connect: ${code ?? e?.name ?? "error"}`;
}

/** Seconds (or an HTTP date) of a `Retry-After`, as milliseconds capped at an hour; null if absent. */
function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null;
  const text = header.trim();
  let seconds: number;
  if (/^\d+$/.test(text)) seconds = Number(text);
  else {
    const at = Date.parse(text);
    if (Number.isNaN(at)) return null;
    seconds = Math.max(0, Math.ceil((at - now) / 1000));
  }
  return Math.min(seconds, RETRY_AFTER_MAX_S) * 1000;
}

export class WebhookService {
  private readonly opts: WebhookServiceOptions;
  private readonly schedule: Schedule;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly log: (message: string) => void;
  /** Attempts in flight by webhook (the pump's one-per-webhook rule). */
  private readonly inflight = new Map<string, Promise<void>>();
  /** Every attempt in flight, tests of «Send a test event» too (`idle()` waits for these). */
  private readonly active = new Set<Promise<unknown>>();
  /** The earliest next post of a Slack or Teams webhook (one a second). */
  private readonly chatNextAt = new Map<string, number>();
  /**
   * Rows whose result could not be written (the disk is full, an I/O error): not before `until`, in
   * memory only. The row itself stays `pending` and due, so nothing else would hold it back.
   */
  private readonly writeHolds = new Map<
    string,
    { webhookId: string; failures: number; until: number }
  >();
  private timer: Cancel | null = null;
  private pruneTimer: Cancel | null = null;
  /** True until `start()`, and again after `stop()`: nothing is posted. */
  private stopped = true;
  private rotate = 0;

  constructor(opts: WebhookServiceOptions) {
    this.opts = opts;
    this.schedule = opts.schedule ?? realSchedule;
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
    this.log = opts.log ?? (() => {});
  }

  /** The consumer for the log follower: `runtime.followers.register(webhooks.consumer())`. */
  consumer(): ApplyConsumer {
    return { name: "webhooks", apply: (ops, ctx) => this.apply(ops, ctx) };
  }

  // ----- life cycle -----

  /** Begins posting what is pending and keeps the delivery log to 30 days (at start, then hourly). */
  start(): void {
    this.stopped = false;
    try {
      this.prune();
    } catch (err) {
      this.log(`webhooks: prune failed: ${String(err)}`);
    }
    this.pruneTimer?.();
    const tick = (): void => {
      if (this.stopped) return;
      try {
        this.prune();
      } catch (err) {
        this.log(`webhooks: prune failed: ${String(err)}`);
      }
      this.pruneTimer = this.schedule(tick, PRUNE_INTERVAL_MS);
    };
    this.pruneTimer = this.schedule(tick, PRUNE_INTERVAL_MS);
    this.pump();
  }

  /** No attempt begins; one in flight ends (`idle()` waits for it) and writes only into its own database. */
  stop(): void {
    this.stopped = true;
    this.timer?.();
    this.timer = null;
    this.pruneTimer?.();
    this.pruneTimer = null;
    // A restore swaps the file under the service: the holds belonged to the world that is gone.
    this.writeHolds.clear();
  }

  /** Resolves when no attempt is in flight. */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.allSettled([...this.active]);
  }

  /** Deletes the delivery rows older than 30 days, whatever their status (§116.11 «Keep»). */
  prune(): number {
    const cutoff = this.opts.clock.now() - WEBHOOK_KEEP_DAYS * DAY_MS;
    return this.opts.db().run("DELETE FROM webhook_delivery WHERE created_at < $cutoff", { cutoff })
      .changes;
  }

  // ----- making deliveries (the follower's consumer) -----

  private apply(ops: readonly AcceptedOp[], ctx: FollowCtx): void {
    const hooks = ctx.db.all<WebhookRow>("SELECT * FROM webhook");
    if (hooks.length === 0) return;
    const wanted = new Set<WebhookEventKind>();
    const asked = new Map<string, Set<WebhookEventKind>>();
    for (const hook of hooks) {
      const kinds = new Set(kindsOf(hook));
      asked.set(hook.id, kinds);
      for (const k of kinds) wanted.add(k);
    }
    if (wanted.size === 0) return;
    const ectx = eventContext(ctx, this.opts.linkUrl(), ops);
    let inserted = 0;
    for (const op of ops) {
      const events = eventsOf(op, ectx, wanted);
      if (events.length === 0) continue;
      const physical = parseHlc(op.hlc).physical;
      for (const event of events) {
        const site = event.site_id ? ctx.store.get("site", event.site_id) : undefined;
        const siteLocale = site?.cls === "editable" ? site.fields.locale : null;
        const siteName =
          site?.cls === "editable" && typeof site.fields.name === "string"
            ? site.fields.name
            : null;
        for (const hook of hooks) {
          if (!asked.get(hook.id)?.has(event.kind as WebhookEventKind)) continue;
          if (hook.site_id !== null && hook.site_id !== event.site_id) continue;
          const locale: NotifyLocale = hook.locale ?? notifyLocale(String(siteLocale ?? ""));
          const body = renderWebhookBody(hook.format, locale, event, { siteName });
          const res = ctx.db.run(
            `INSERT OR IGNORE INTO webhook_delivery
               (id, webhook_id, event_id, kind, epoch, seq, site_id, body, status, attempts, next_at, test, created_at)
             VALUES ($id, $webhook_id, $event_id, $kind, $epoch, $seq, $site_id, $body, 'pending', 0, $now, 0, $now)`,
            {
              id: derivedUlid(physical, `delivery|${hook.id}|${event.id}`),
              webhook_id: hook.id,
              event_id: event.id,
              kind: event.kind,
              epoch: event.epoch,
              seq: event.seq,
              site_id: event.site_id,
              body,
              now: ctx.now,
            },
          );
          inserted += res.changes;
        }
      }
    }
    // The transaction is still open here: the pump looks at the rows once it has committed.
    if (inserted > 0) queueMicrotask(() => this.pump());
  }

  /**
   * Contracts §119.23: a delivery a rule asked for (`post_webhook`) — the second source of deliveries
   * after the follower's consumer, and no second way out of the server: the same row, the same pump,
   * the same signature, retries, pause and log. The webhook's `kinds` do not filter it (the rule chose
   * the webhook); its `site_id` does. `event` is §116.6's envelope of kind `automation.fired`, `line`
   * the params of the `automation_notice` sentence a Slack or Teams message says, in the webhook's
   * language (else the event site's). `INSERT OR IGNORE` by `(webhook, event id)`: a run executed again
   * adds nothing. A paused webhook gets the row too; it waits like any.
   */
  enqueue(input: {
    webhook_id: string;
    event: AutomationFiredEvent;
    line: NotificationParams;
  }): "queued" | "exists" | "webhook_unknown" | "webhook_out_of_site" {
    const db = this.opts.db();
    const hook = db.get<WebhookRow>("SELECT * FROM webhook WHERE id = $id", {
      id: input.webhook_id,
    });
    if (!hook) return "webhook_unknown";
    const { event } = input;
    if (hook.site_id !== null && hook.site_id !== event.site_id) return "webhook_out_of_site";
    const site = event.site_id ? this.opts.authority().store.get("site", event.site_id) : undefined;
    const siteLocale = site?.cls === "editable" ? site.fields.locale : null;
    const locale: NotifyLocale = hook.locale ?? notifyLocale(String(siteLocale ?? ""));
    const body =
      hook.format === "json"
        ? JSON.stringify(event)
        : (hook.format === "slack" ? slackBody : teamsBody)(
            notificationLine(locale, "automation_notice", input.line),
            event.url,
            webhookOpenLabel(locale),
          );
    const now = this.opts.clock.now();
    const res = db.run(
      `INSERT OR IGNORE INTO webhook_delivery
         (id, webhook_id, event_id, kind, epoch, seq, site_id, body, status, attempts, next_at, test, created_at)
       VALUES ($id, $webhook_id, $event_id, $kind, $epoch, $seq, $site_id, $body, 'pending', 0, $now, 0, $now)`,
      {
        id: derivedUlid(Date.parse(event.at), `delivery|${hook.id}|${event.id}`),
        webhook_id: hook.id,
        event_id: event.id,
        kind: event.kind,
        epoch: event.epoch,
        seq: event.seq,
        site_id: event.site_id,
        body,
        now,
      },
    );
    if (res.changes === 0) return "exists";
    queueMicrotask(() => this.pump());
    return "queued";
  }

  // ----- the pump -----

  /** Starts every attempt that is due and allowed, then arms the timer for the next one. */
  pump(): void {
    if (this.stopped || this.opts.paused()) return;
    const db = this.opts.db();
    try {
      const now = this.opts.clock.now();
      const hooks = db.all<WebhookRow>("SELECT * FROM webhook WHERE active = 1 ORDER BY id");
      if (hooks.length > 0) this.rotate = (this.rotate + 1) % hooks.length;
      for (let i = 0; i < hooks.length; i++) {
        if (this.inflight.size >= MAX_INFLIGHT) break;
        const hook = hooks[(i + this.rotate) % hooks.length];
        if (!hook || this.inflight.has(hook.id)) continue;
        if (hook.format !== "json" && now < (this.chatNextAt.get(hook.id) ?? 0)) continue;
        // Rows held after a failed write are passed over: ask for one more than are held.
        const held = this.heldRows(hook.id, now);
        const row = db
          .all<DeliveryRow>(
            `SELECT * FROM webhook_delivery
             WHERE webhook_id = $id AND status = 'pending' AND test = 0 AND next_at <= $now
             ORDER BY next_at, seq, created_at, rowid LIMIT $limit`,
            { id: hook.id, now, limit: held.size + 1 },
          )
          .find((r) => !held.has(r.id));
        if (!row) continue;
        this.begin(hook, row, db);
      }
      this.arm(db, now);
    } catch (err) {
      this.log(`webhooks: pump failed: ${String(err)}`);
    }
  }

  /** One timer for the earliest thing that will be due: a retry, or the end of a chat webhook's second. */
  private arm(db: SqliteDriver, now: number): void {
    this.timer?.();
    this.timer = null;
    if (this.stopped) return;
    const next = db.get<{ at: number | null }>(
      `SELECT MIN(d.next_at) AS at FROM webhook_delivery d
       JOIN webhook w ON w.id = d.webhook_id
       WHERE w.active = 1 AND d.status = 'pending' AND d.test = 0 AND d.next_at > $now`,
      { now },
    );
    let wake = next?.at ?? null;
    for (const at of this.chatNextAt.values()) {
      if (at > now && (wake === null || at < wake)) wake = at;
    }
    for (const hold of this.writeHolds.values()) {
      if (hold.until > now && (wake === null || hold.until < wake)) wake = hold.until;
    }
    if (wake === null) return;
    this.timer = this.schedule(() => this.pump(), Math.min(wake - now, TIMER_MAX_MS));
  }

  private begin(hook: WebhookRow, row: DeliveryRow, db: SqliteDriver): void {
    if (hook.format !== "json") {
      this.chatNextAt.set(hook.id, this.opts.clock.now() + CHAT_INTERVAL_MS);
    }
    const done: Promise<void> = this.attempt(hook, row, db)
      .then(() => {
        this.writeHolds.delete(row.id);
      })
      .catch((err: unknown) => this.holdAfterFailedWrite(hook, row, err))
      .finally(() => {
        this.inflight.delete(hook.id);
        this.active.delete(done);
        this.pump();
      });
    this.inflight.set(hook.id, done);
    this.active.add(done);
  }

  /** The rows of `webhookId` that wait out a failed write at `now` (expired holds are dropped). */
  private heldRows(webhookId: string, now: number): Set<string> {
    const held = new Set<string>();
    for (const [id, hold] of this.writeHolds) {
      if (hold.until <= now) continue;
      if (hold.webhookId === webhookId) held.add(id);
    }
    return held;
  }

  /**
   * The attempt's database write failed: the row is still `pending` and due, so the pump would post
   * it again at once, without end, for as long as the disk refuses. It waits instead, §42's steps
   * (30 s, doubling, an hour at most) for consecutive failed writes of this row, one log line a step.
   */
  private holdAfterFailedWrite(hook: WebhookRow, row: DeliveryRow, err: unknown): void {
    const failures = (this.writeHolds.get(row.id)?.failures ?? 0) + 1;
    const wait = emailBackoffMs(failures);
    this.writeHolds.set(row.id, {
      webhookId: hook.id,
      failures,
      until: this.opts.clock.now() + wait,
    });
    this.log(
      `webhooks: the result of delivery ${row.id} to ${hook.name} could not be written (${failures} in a row), trying again in ${Math.round(wait / 1000)} s: ${String(err)}`,
    );
  }

  // ----- one attempt -----

  /** Posts `row` to `hook` once. No database writes: the caller settles the row. */
  private async post(hook: WebhookRow, row: DeliveryRow): Promise<Outcome> {
    const started = performance.now();
    const took = (): number => Math.max(0, Math.round(performance.now() - started));
    if (bodyBytes(row.body) > WEBHOOK_BODY_MAX) {
      return { ok: false, code: null, error: "too_large", durationMs: 0, retryAfterMs: null };
    }
    const nowMs = this.opts.clock.now();
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": `LineKeeperUp/${this.opts.version}`,
      "X-LKUP-Event": row.kind,
      "X-LKUP-Event-Id": row.event_id,
      "X-LKUP-Delivery": row.id,
      "X-LKUP-Signature": signatureHeader(hook.secret, Math.floor(nowMs / 1000), row.body),
    };
    try {
      const res = await this.fetchFn(hook.url, {
        method: "POST",
        body: row.body,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      // The answer is never read: the body is cancelled and nothing of it is kept or shown.
      await res.body?.cancel().catch(() => {});
      const code = res.status;
      const durationMs = took();
      if (code >= 200 && code <= 299) {
        return { ok: true, code, error: null, durationMs, retryAfterMs: null };
      }
      const error = code >= 300 && code <= 399 ? `redirect_${code}` : `http_${code}`;
      return {
        ok: false,
        code,
        error,
        durationMs,
        retryAfterMs: code === 429 ? retryAfterMs(res.headers.get("retry-after"), nowMs) : null,
      };
    } catch (err) {
      return {
        ok: false,
        code: null,
        error: scrub(networkError(err), hook.url),
        durationMs: took(),
        retryAfterMs: null,
      };
    }
  }

  /** An attempt of the pump: post, then write the result if the database is still the one it began with. */
  private async attempt(hook: WebhookRow, row: DeliveryRow, db: SqliteDriver): Promise<void> {
    const outcome = await this.post(hook, row);
    if (this.opts.db() !== db) return; // a restore swapped the file: this result belongs to a world that is gone
    const now = this.opts.clock.now();
    const attempts = row.attempts + 1;
    const paused = db.transaction((): { id: string; name: string; failures: number } | null => {
      if (outcome.ok) {
        db.run(
          `UPDATE webhook_delivery SET status = 'delivered', attempts = $attempts, next_at = NULL,
             last_attempt_at = $now, response_code = $code, duration_ms = $ms, error = NULL, delivered_at = $now
           WHERE id = $id`,
          { id: row.id, attempts, now, code: outcome.code, ms: outcome.durationMs },
        );
        db.run("UPDATE webhook SET failures = 0, last_success_at = $now WHERE id = $id", {
          id: hook.id,
          now,
        });
        return null;
      }
      const final = attempts >= WEBHOOK_MAX_ATTEMPTS || outcome.error === "too_large";
      if (!final) {
        const wait = Math.max(emailBackoffMs(attempts), outcome.retryAfterMs ?? 0);
        db.run(
          `UPDATE webhook_delivery SET attempts = $attempts, next_at = $next, last_attempt_at = $now,
             response_code = $code, duration_ms = $ms, error = $error WHERE id = $id`,
          {
            id: row.id,
            attempts,
            next: now + wait,
            now,
            code: outcome.code,
            ms: outcome.durationMs,
            error: outcome.error,
          },
        );
        return null;
      }
      db.run(
        `UPDATE webhook_delivery SET status = 'failed', attempts = $attempts, next_at = NULL,
           last_attempt_at = $now, response_code = $code, duration_ms = $ms, error = $error WHERE id = $id`,
        {
          id: row.id,
          attempts,
          now,
          code: outcome.code,
          ms: outcome.durationMs,
          error: outcome.error,
        },
      );
      const fresh = db.get<Pick<WebhookRow, "failures" | "active" | "name">>(
        "SELECT failures, active, name FROM webhook WHERE id = $id",
        { id: hook.id },
      );
      if (!fresh) return null;
      const failures = fresh.failures + 1;
      db.run("UPDATE webhook SET failures = $failures, last_failure_at = $now WHERE id = $id", {
        id: hook.id,
        failures,
        now,
      });
      if (failures < WEBHOOK_PAUSE_AFTER || fresh.active !== 1) return null;
      db.run(
        `UPDATE webhook SET active = 0, paused_reason = 'failing', paused_at = $now, updated_at = $now
         WHERE id = $id`,
        { id: hook.id, now },
      );
      return { id: hook.id, name: fresh.name, failures };
    });
    if (paused) {
      this.log(`webhook ${paused.name} paused: ${paused.failures} failed events in a row`);
      this.opts.onPaused(paused, now);
    }
  }

  // ----- reads -----

  private row(id: string): WebhookRow | undefined {
    return this.opts.db().get<WebhookRow>("SELECT * FROM webhook WHERE id = $id", { id });
  }

  private view(row: WebhookRow): WebhookView {
    const db = this.opts.db();
    const count = (status: WebhookDeliveryStatus): number =>
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM webhook_delivery WHERE webhook_id = $id AND status = $status AND test = 0",
        { id: row.id, status },
      )?.n ?? 0;
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      kinds: kindsOf(row),
      site_id: row.site_id,
      format: row.format,
      locale: row.locale,
      active: row.active === 1,
      paused_reason: row.paused_reason,
      paused_at: row.paused_at,
      failures: row.failures,
      last_success_at: row.last_success_at,
      last_failure_at: row.last_failure_at,
      secret_rotated_at: row.secret_rotated_at,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      secret_hint: secretHint(row.secret),
      pending: count("pending"),
      failed_30d: count("failed"),
    };
  }

  private deliveryView(row: DeliveryRow): DeliveryView {
    const { body: _body, test, ...rest } = row;
    return { ...rest, test: test === 1 };
  }

  list(): WebhookView[] {
    return this.opts
      .db()
      .all<WebhookRow>("SELECT * FROM webhook ORDER BY created_at, id")
      .map((row) => this.view(row));
  }

  get(id: string): WebhookView | null {
    const row = this.row(id);
    return row ? this.view(row) : null;
  }

  /** The secret of a webhook, for the tests that verify a signature. Never reaches a route. */
  secretOf(id: string): string | null {
    return this.row(id)?.secret ?? null;
  }

  // ----- the administrators' operations (§116.9, §116.11, §116.13) -----

  private checkSite(siteId: unknown): boolean {
    if (typeof siteId !== "string") return false;
    const state = this.opts.authority().store.get("site", siteId);
    return state?.cls === "editable" && state.fields.deleted_at == null;
  }

  /** Validates the six editable fields; `required` = a create (name, url and kinds are needed). */
  private parse(
    body: Record<string, unknown>,
    self: SelfListener,
    required: boolean,
  ): Result<{ values: Partial<WebhookInput> }> {
    const values: Partial<WebhookInput> = {};
    const bad = (detail: string): Failure => ({ ok: false, status: 400, error: "invalid", detail });
    if ("name" in body || required) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name === "" || name.length > WEBHOOK_NAME_MAX) return bad("name");
      values.name = name;
    }
    if ("url" in body || required) {
      const checked = checkWebhookUrl(body.url, self);
      if (!checked.ok) return { ok: false, status: 400, error: checked.error };
      values.url = checked.url;
    }
    if ("kinds" in body || required) {
      const kinds = body.kinds;
      if (
        !Array.isArray(kinds) ||
        kinds.length === 0 ||
        !kinds.every((k) => typeof k === "string" && KIND_SET.has(k))
      ) {
        return bad("kinds");
      }
      values.kinds = [...new Set(kinds as WebhookEventKind[])].sort();
    }
    if ("site_id" in body) {
      const site = body.site_id;
      if (site !== null && site !== undefined) {
        if (typeof site !== "string" || !isUlid(site) || !this.checkSite(site)) {
          return { ok: false, status: 400, error: "site_unknown" };
        }
        values.site_id = site;
      } else values.site_id = null;
    }
    if ("format" in body) {
      const format = body.format;
      if (!(WEBHOOK_FORMATS as readonly unknown[]).includes(format)) return bad("format");
      values.format = format as WebhookFormat;
    }
    if ("locale" in body) {
      const locale = body.locale;
      if (locale !== null && !(WEBHOOK_LOCALES as readonly unknown[]).includes(locale)) {
        return bad("locale");
      }
      values.locale = (locale ?? null) as WebhookLocale | null;
    }
    return { ok: true, values };
  }

  /** Creates a webhook; the secret is in the answer once and never again. */
  create(
    body: Record<string, unknown>,
    by: string,
    self: SelfListener,
  ): Result<{ webhook: WebhookView; secret: string; origin: string }> {
    const parsed = this.parse(body, self, true);
    if (!parsed.ok) return parsed;
    const db = this.opts.db();
    const count = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM webhook")?.n ?? 0;
    if (count >= WEBHOOK_MAX) return { ok: false, status: 409, error: "too_many" };
    const v = parsed.values;
    const now = this.opts.clock.now();
    const id = ulid(now);
    const secret = newSecret();
    db.run(
      `INSERT INTO webhook (id, name, url, secret, kinds, site_id, format, locale, active, failures,
         created_by, created_at, updated_at)
       VALUES ($id, $name, $url, $secret, $kinds, $site_id, $format, $locale, 1, 0, $by, $now, $now)`,
      {
        id,
        name: v.name ?? "",
        url: v.url ?? "",
        secret,
        kinds: JSON.stringify(v.kinds ?? []),
        site_id: v.site_id ?? null,
        format: v.format ?? "json",
        locale: v.locale ?? null,
        by,
        now,
      },
    );
    const row = this.row(id);
    if (!row) return { ok: false, status: 404, error: "not_found" };
    return { ok: true, webhook: this.view(row), secret, origin: originOf(row.url) };
  }

  /** Changes any of name, url, kinds, site, format and language. Never resumes a paused webhook. */
  update(
    id: string,
    body: Record<string, unknown>,
    self: SelfListener,
  ): Result<{ webhook: WebhookView; fields: string[]; origin: string }> {
    const row = this.row(id);
    if (!row) return { ok: false, status: 404, error: "not_found" };
    const parsed = this.parse(body, self, false);
    if (!parsed.ok) return parsed;
    const fields = Object.keys(parsed.values);
    if (fields.length === 0) return { ok: false, status: 400, error: "invalid", detail: "empty" };
    const v = parsed.values;
    const next = {
      name: v.name ?? row.name,
      url: v.url ?? row.url,
      kinds: v.kinds ? JSON.stringify(v.kinds) : row.kinds,
      site_id: "site_id" in v ? (v.site_id ?? null) : row.site_id,
      format: v.format ?? row.format,
      locale: "locale" in v ? (v.locale ?? null) : row.locale,
    };
    this.opts.db().run(
      `UPDATE webhook SET name = $name, url = $url, kinds = $kinds, site_id = $site_id,
           format = $format, locale = $locale, updated_at = $now WHERE id = $id`,
      { id, ...next, now: this.opts.clock.now() },
    );
    const fresh = this.row(id);
    if (!fresh) return { ok: false, status: 404, error: "not_found" };
    this.pump();
    return { ok: true, webhook: this.view(fresh), fields, origin: originOf(fresh.url) };
  }

  /** Deletes a webhook and its deliveries in one transaction. */
  remove(id: string): Result<{ name: string }> {
    const row = this.row(id);
    if (!row) return { ok: false, status: 404, error: "not_found" };
    const db = this.opts.db();
    db.transaction(() => {
      db.run("DELETE FROM webhook_delivery WHERE webhook_id = $id", { id });
      db.run("DELETE FROM webhook WHERE id = $id", { id });
    });
    this.chatNextAt.delete(id);
    return { ok: true, name: row.name };
  }

  pause(id: string): Result<{ webhook: WebhookView }> {
    const row = this.row(id);
    if (!row) return { ok: false, status: 404, error: "not_found" };
    if (row.active !== 1) return { ok: false, status: 409, error: "already_paused" };
    const now = this.opts.clock.now();
    this.opts
      .db()
      .run(
        "UPDATE webhook SET active = 0, paused_reason = 'admin', paused_at = $now, updated_at = $now WHERE id = $id",
        { id, now },
      );
    const fresh = this.row(id);
    return fresh
      ? { ok: true, webhook: this.view(fresh) }
      : { ok: false, status: 404, error: "not_found" };
  }

  /** Resume: the waiting deliveries are sent (`send`) or skipped (`skip`), then the webhook is active. */
  resume(id: string, waiting: "send" | "skip"): Result<{ webhook: WebhookView; n: number }> {
    const row = this.row(id);
    if (!row) return { ok: false, status: 404, error: "not_found" };
    if (row.active === 1) return { ok: false, status: 409, error: "not_paused" };
    const db = this.opts.db();
    const now = this.opts.clock.now();
    let n = 0;
    db.transaction(() => {
      n =
        waiting === "skip"
          ? db.run(
              "UPDATE webhook_delivery SET status = 'skipped', next_at = NULL WHERE webhook_id = $id AND status = 'pending' AND test = 0",
              { id },
            ).changes
          : db.run(
              "UPDATE webhook_delivery SET attempts = 0, next_at = $now WHERE webhook_id = $id AND status = 'pending' AND test = 0",
              { id, now },
            ).changes;
      db.run(
        `UPDATE webhook SET active = 1, failures = 0, paused_reason = NULL, paused_at = NULL, updated_at = $now
         WHERE id = $id`,
        { id, now },
      );
    });
    this.pump();
    const fresh = this.row(id);
    return fresh
      ? { ok: true, webhook: this.view(fresh), n }
      : { ok: false, status: 404, error: "not_found" };
  }

  /** A new secret, answered once; deliveries not yet sent are signed with it (no overlap). */
  rotateSecret(id: string): Result<{ webhook: WebhookView; secret: string }> {
    const row = this.row(id);
    if (!row) return { ok: false, status: 404, error: "not_found" };
    const secret = newSecret();
    const now = this.opts.clock.now();
    this.opts
      .db()
      .run(
        "UPDATE webhook SET secret = $secret, secret_rotated_at = $now, updated_at = $now WHERE id = $id",
        { id, secret, now },
      );
    const fresh = this.row(id);
    return fresh
      ? { ok: true, webhook: this.view(fresh), secret }
      : { ok: false, status: 404, error: "not_found" };
  }

  /**
   * «Send a test event»: one attempt now, paused or not, awaited. The row has `test 1`, kind
   * `webhook.test` and a fresh id; it is never retried and never counts toward a pause.
   */
  async sendTest(id: string, by: string): Promise<Result<{ delivery: DeliveryView }>> {
    const hook = this.row(id);
    if (!hook) return { ok: false, status: 404, error: "not_found" };
    const db = this.opts.db();
    const auth = this.opts.authority();
    const now = this.opts.clock.now();
    const actor = actorOf(auth.store, by);
    const site = hook.site_id ? auth.store.get("site", hook.site_id) : undefined;
    const siteFields = site?.cls === "editable" ? site.fields : null;
    const event: WebhookEvent = {
      v: 1,
      id: ulid(now),
      kind: WEBHOOK_TEST_KIND,
      at: new Date(now).toISOString(),
      epoch: auth.epoch,
      seq: auth.seq_high,
      site_id: hook.site_id,
      entity: "webhook",
      actor,
      record: { id: hook.id, name: hook.name },
      changed: null,
      detail: null,
      people: {},
      url: null,
      test: true,
    };
    event.people = peopleOf(auth.store, actor, event.record);
    const locale: NotifyLocale = hook.locale ?? notifyLocale(String(siteFields?.locale ?? ""));
    const body = renderWebhookBody(hook.format, locale, event, {
      siteName: typeof siteFields?.name === "string" ? siteFields.name : null,
      webhookName: hook.name,
    });
    const row: DeliveryRow = {
      id: ulid(now),
      webhook_id: hook.id,
      event_id: event.id,
      kind: WEBHOOK_TEST_KIND,
      epoch: event.epoch,
      seq: event.seq,
      site_id: event.site_id,
      body,
      status: "pending",
      attempts: 0,
      next_at: null,
      last_attempt_at: null,
      response_code: null,
      duration_ms: null,
      error: null,
      test: 1,
      created_at: now,
      delivered_at: null,
    };
    db.run(
      `INSERT INTO webhook_delivery (id, webhook_id, event_id, kind, epoch, seq, site_id, body, status, attempts, test, created_at)
       VALUES ($id, $webhook_id, $event_id, $kind, $epoch, $seq, $site_id, $body, 'pending', 0, 1, $created_at)`,
      {
        id: row.id,
        webhook_id: row.webhook_id,
        event_id: row.event_id,
        kind: row.kind,
        epoch: row.epoch,
        seq: row.seq,
        site_id: row.site_id,
        body: row.body,
        created_at: row.created_at,
      },
    );
    const sending = this.post(hook, row);
    this.active.add(sending);
    let outcome: Outcome;
    try {
      outcome = await sending;
    } finally {
      this.active.delete(sending);
    }
    const at = this.opts.clock.now();
    if (this.opts.db() === db) {
      db.run(
        `UPDATE webhook_delivery SET status = $status, attempts = 1, next_at = NULL, last_attempt_at = $at,
           response_code = $code, duration_ms = $ms, error = $error, delivered_at = $delivered WHERE id = $id`,
        {
          id: row.id,
          status: outcome.ok ? "delivered" : "failed",
          at,
          code: outcome.code,
          ms: outcome.durationMs,
          error: outcome.error,
          delivered: outcome.ok ? at : null,
        },
      );
    }
    const done = db.get<DeliveryRow>("SELECT * FROM webhook_delivery WHERE id = $id", {
      id: row.id,
    });
    return { ok: true, delivery: this.deliveryView(done ?? row) };
  }

  /** The log: newest first, filtered by status, paged by an opaque cursor (`before`). */
  deliveries(
    id: string,
    q: { status?: string | null; before?: string | null; limit?: number | null },
  ): Result<{ deliveries: DeliveryView[]; next: string | null }> {
    if (!this.row(id)) return { ok: false, status: 404, error: "not_found" };
    const status = q.status ?? null;
    if (status !== null && !["pending", "delivered", "failed", "skipped"].includes(status)) {
      return { ok: false, status: 400, error: "invalid", detail: "status" };
    }
    const limit = Math.max(1, Math.min(DELIVERY_PAGE_MAX, Math.floor(q.limit ?? DELIVERY_PAGE)));
    let beforeAt = Number.MAX_SAFE_INTEGER;
    let beforeId = "￿";
    if (q.before) {
      const m = /^(\d+):([0-9A-Za-z]+)$/.exec(q.before);
      if (!m) return { ok: false, status: 400, error: "invalid", detail: "before" };
      beforeAt = Number(m[1]);
      beforeId = m[2] ?? "";
    }
    const rows = this.opts.db().all<DeliveryRow>(
      `SELECT * FROM webhook_delivery
       WHERE webhook_id = $id AND ($status IS NULL OR status = $status)
         AND (created_at < $at OR (created_at = $at AND id < $bid))
       ORDER BY created_at DESC, id DESC LIMIT $limit`,
      { id, status, at: beforeAt, bid: beforeId, limit: limit + 1 },
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      ok: true,
      deliveries: page.map((r) => this.deliveryView(r)),
      next: rows.length > limit && last ? `${last.created_at}:${last.id}` : null,
    };
  }

  /** One delivery with its body (pretty-printed by the page). */
  delivery(id: string, deliveryId: string): Result<{ delivery: DeliveryView; body: string }> {
    const row = this.opts
      .db()
      .get<DeliveryRow>("SELECT * FROM webhook_delivery WHERE id = $d AND webhook_id = $id", {
        d: deliveryId,
        id,
      });
    if (!row) return { ok: false, status: 404, error: "not_found" };
    return { ok: true, delivery: this.deliveryView(row), body: row.body };
  }

  /** «Send again»: back to `pending` with the same body and ids. Not a test, not while paused. */
  redeliver(id: string, deliveryId: string): Result<{ delivery: DeliveryView }> {
    const hook = this.row(id);
    const db = this.opts.db();
    const row = db.get<DeliveryRow>(
      "SELECT * FROM webhook_delivery WHERE id = $d AND webhook_id = $id",
      { d: deliveryId, id },
    );
    if (!hook || !row) return { ok: false, status: 404, error: "not_found" };
    if (row.test === 1) return { ok: false, status: 409, error: "test_delivery" };
    if (row.status === "pending") return { ok: false, status: 409, error: "already_pending" };
    if (hook.active !== 1) return { ok: false, status: 409, error: "webhook_paused" };
    db.run(
      `UPDATE webhook_delivery SET status = 'pending', attempts = 0, next_at = $now, error = NULL,
         response_code = NULL, delivered_at = NULL WHERE id = $id`,
      { id: row.id, now: this.opts.clock.now() },
    );
    this.pump();
    const fresh = db.get<DeliveryRow>("SELECT * FROM webhook_delivery WHERE id = $id", {
      id: row.id,
    });
    return { ok: true, delivery: this.deliveryView(fresh ?? row) };
  }

  /** «Send the failed again»: every `failed` delivery back to `pending`. */
  redeliverFailed(id: string): Result<{ n: number }> {
    const hook = this.row(id);
    if (!hook) return { ok: false, status: 404, error: "not_found" };
    if (hook.active !== 1) return { ok: false, status: 409, error: "webhook_paused" };
    const n = this.opts.db().run(
      `UPDATE webhook_delivery SET status = 'pending', attempts = 0, next_at = $now, error = NULL,
           response_code = NULL, delivered_at = NULL WHERE webhook_id = $id AND status = 'failed' AND test = 0`,
      { id, now: this.opts.clock.now() },
    ).changes;
    this.pump();
    return { ok: true, n };
  }
}

/** The editable fields of a webhook (§116.9). */
interface WebhookInput {
  name: string;
  url: string;
  kinds: WebhookEventKind[];
  site_id: string | null;
  format: WebhookFormat;
  locale: WebhookLocale | null;
}
