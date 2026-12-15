// The push relay's client and the rule that decides when a phone gets a push (contracts §179).
//
// The notification stream (`notify-stream.ts`, §174) is written for every notification, as before.
// Then, only while a relay is set, each *registered push device* of the person gets one job
// `(notification, device)`: due at once when the device has no stream open at the hand-off, after
// `RELAY_ACK_WAIT_MS` when it has one. When due, and again before each retry, the job is skipped if
// the device acknowledged the id meanwhile, the row is read or gone, the person may no longer be
// told, the registration is gone or no longer holds, or the relay was removed; else it is sent to
// the relay (`POST <relay>/v1/push`), which alone holds the Apple and Google keys.
//
// The rule is two pure functions (`relayJobs`, `relayVerdict`); `PushRelay` is the client around
// them: the jobs in memory (a restart, a restore's swap and the shutdown drop them, as Telegram's
// queue), the `push_device` registry, the relay setting (`server_secret` rows `push_relay.url` and
// `push_relay.key`, carried by the keys file, never returned). `fetch`, the clock and the timers are
// injected; no log line, audit row or error carries a token, a title, a body or the key.

import {
  notificationCollapseKey,
  PUSH_ENVIRONMENTS,
  type PushEnvironment,
  type PushPlatform,
  type SqliteDriver,
} from "@lkup/schema";
import {
  type CreatedNotification,
  createdOf,
  type FrameSource,
  frameLocale,
  type NotifyStreams,
  notificationFrame,
} from "./notify-stream.ts";
import type { Cancel, FetchLike, Schedule } from "./telegram.ts";

/** How long a connected device has to acknowledge a frame before the relay is asked (179.1 (a)). */
export const RELAY_ACK_WAIT_MS = 10_000;
/** How long APNs / FCM keep a notice for a phone that is off (179.1 (e)). */
export const RELAY_EXPIRY_MS = 24 * 60 * 60 * 1000;
/** One request to the relay, and the check of a key. */
export const RELAY_REQUEST_TIMEOUT_MS = 10_000;
/** Requests to the relay at the same moment. */
export const RELAY_IN_FLIGHT = 4;
/** A job is dropped after this many attempts (179.4). */
export const RELAY_ATTEMPTS = 5;
/** Back-off between attempts: 2 s, doubling, up to a minute. */
export const RELAY_BACKOFF_FIRST_MS = 2000;
export const RELAY_BACKOFF_MAX_MS = 60_000;
/** A `Retry-After` / `retry_after_s` is honoured when larger, up to this. */
export const RELAY_RETRY_AFTER_MAX_MS = 5 * 60 * 1000;
/** The words of a notice are cut here (179.1 (e)). */
export const RELAY_TEXT_MAX = 1000;
/** Jobs remembered as made, so that a second hand-off of one id makes none. */
const MADE_KEPT = 5000;

/** The `server_secret` rows of the relay setting. */
export const RELAY_URL_SECRET = "push_relay.url";
export const RELAY_KEY_SECRET = "push_relay.key";
/** `lkrelay_<kid>.<sig>`: `kid` 16 of `[a-z2-7]`, `sig` 43 characters of base64url (179.1 (f)). */
const RELAY_KEY_RE = /^lkrelay_([a-z2-7]{16})\.[A-Za-z0-9_-]{43}$/;
const RELAY_URL_MAX = 2048;

const IOS_TOKEN_RE = /^[0-9a-f]{64,200}$/;
const ANDROID_TOKEN_RE = /^[A-Za-z0-9_:.-]{32,4096}$/;

// ----- the identifier a notice shares on the phone (179.1 (e)) -----

/**
 * A stable 31-bit id for a notification (FNV-1a over its UTF-16 units, the sign bit cleared): the
 * same ten lines as `localNotificationId` in `apps/mobile/src/local-notifications.ts`, so that an
 * APNs notice, a §139.5 notice and a J.5 notice of one notification share one identifier on the
 * phone. Both tests pin the same vectors.
 */
export function collapseNumber(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash & 0x7fffffff;
}

/** The collapse id of a notification's push: that number in decimal. */
export function collapseId(notificationId: string): string {
  return String(collapseNumber(notificationId));
}

// ----- the rule (179.1 (a)), pure -----

export interface RelayJobPlan {
  node_id: string;
  /** 0: due at once; else the wait for an acknowledgement. */
  wait_ms: number;
}

/**
 * The jobs a new notification makes: one per registered device, at once when the device has no
 * stream open now, after `RELAY_ACK_WAIT_MS` when it has one. No relay set, no job (a relay set
 * later pushes nothing old).
 */
export function relayJobs(input: {
  relay: boolean;
  devices: readonly string[];
  connected: (nodeId: string) => boolean;
}): RelayJobPlan[] {
  if (!input.relay) return [];
  return input.devices.map((node_id) => ({
    node_id,
    wait_ms: input.connected(node_id) ? RELAY_ACK_WAIT_MS : 0,
  }));
}

export type RelaySkip =
  | "relay_off"
  | "relay_rejected"
  | "acked"
  | "row_gone"
  | "row_read"
  | "person_not_told"
  | "registration_gone"
  | "registration_dead";

/** What a job finds when it is due, and before each retry. */
export interface RelayState {
  relay: "on" | "off" | "rejected";
  /** The device acknowledged this id since the job was made. */
  acked: boolean;
  row: "live" | "read" | "gone";
  /** The person may still be told (a live membership). */
  mayDeliver: boolean;
  /** `gone`: no row for the device (or another person's); `dead`: its session no longer holds. */
  registration: "live" | "gone" | "dead";
}

/** `send`, or why the job is skipped (checked in this order). */
export function relayVerdict(state: RelayState): "send" | RelaySkip {
  if (state.relay === "off") return "relay_off";
  if (state.relay === "rejected") return "relay_rejected";
  if (state.acked) return "acked";
  if (state.row === "gone") return "row_gone";
  if (state.row === "read") return "row_read";
  if (!state.mayDeliver) return "person_not_told";
  if (state.registration === "gone") return "registration_gone";
  if (state.registration === "dead") return "registration_dead";
  return "send";
}

// ----- what the routes check -----

/** A registration body (179.2): `{ platform, token, environment? }`, or null for `400 invalid`. */
export function checkPushRegistration(
  body: Record<string, unknown> | null,
): { platform: PushPlatform; token: string; environment: PushEnvironment | null } | null {
  if (!body) return null;
  const { platform, token, environment } = body;
  if (platform !== "ios" && platform !== "android") return null;
  if (typeof token !== "string") return null;
  if (platform === "ios") {
    if (!IOS_TOKEN_RE.test(token)) return null;
    if (environment === undefined || environment === null) {
      return { platform, token, environment: "production" };
    }
    return typeof environment === "string" &&
      (PUSH_ENVIRONMENTS as readonly string[]).includes(environment)
      ? { platform, token, environment: environment as PushEnvironment }
      : null;
  }
  if (!ANDROID_TOKEN_RE.test(token)) return null;
  // `environment` is APNs' own: an Android registration that names one is wrong.
  return environment === undefined || environment === null
    ? { platform, token, environment: null }
    : null;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "[::1]" ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * The relay's address (179.3): `https://…`, or `http://` to a loopback host only (the smoke's fake
 * relay); no credentials, query or fragment. `url` is kept without a trailing slash.
 */
export function checkRelayUrl(
  raw: unknown,
): { ok: true; url: string; host: string } | { ok: false } {
  if (typeof raw !== "string") return { ok: false };
  const text = raw.trim();
  if (text === "" || text.length > RELAY_URL_MAX) return { ok: false };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false };
  }
  if (
    u.hostname === "" ||
    u.username !== "" ||
    u.password !== "" ||
    u.search !== "" ||
    u.hash !== ""
  ) {
    return { ok: false };
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) {
    return { ok: false };
  }
  return {
    ok: true,
    url: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`,
    host: u.host,
  };
}

/** The key's id when `key` has the format of 179.1 (f), else null. */
export function relayKeyId(key: unknown): string | null {
  return typeof key === "string" ? (RELAY_KEY_RE.exec(key)?.[1] ?? null) : null;
}

// ----- the client -----

export interface PushDeviceRow {
  device_node_id: string;
  person_id: string;
  session_id: string;
  platform: PushPlatform;
  environment: PushEnvironment | null;
  token: string;
  registered_at: number;
  last_ok_at: number | null;
  failures: number;
  last_error: string | null;
}

/** `GET /api/admin/push-relay` (179.3): never the key. */
export interface PushRelayAdminView {
  state: "off" | "ok" | "error";
  url: string | null;
  key_id: string | null;
  error: "relay_key_rejected" | null;
  last_ok_at: number | null;
  /** Registered phones. */
  devices: number;
}

/** What «Test» (`POST /api/admin/push-relay/test`, 7c) found: the platforms the relay offers, or why not. */
export type PushRelayTest =
  | { ok: true; platforms: string[] }
  | { ok: false; error: "relay_off" | "relay_unreachable" | "relay_key_rejected" };

/** The `push` field of `GET /api/session/notifications` (179.2): this device only. */
export interface MyPushState {
  relay: "off" | "on" | "error";
  device: {
    platform: PushPlatform;
    registered_at: number;
    last_ok_at: number | null;
    failures: number;
  } | null;
}

export interface PushRelayOptions {
  db: () => SqliteDriver;
  now: () => number;
  /** This server's `instance_id`, sent with a push so that the app opens the right server. */
  instanceId: () => string;
  /** Who has a stream open, and what a stream saw acknowledged (`NotifyStreams`). */
  presence: Pick<NotifyStreams, "isConnected" | "acked">;
  /** The store a notice's words are built from. */
  source: () => FrameSource;
  /** Contracts §127.1: whether the person may be told anything now (a live membership). */
  mayDeliver: (personId: string) => boolean;
  /** Contracts §174.1 (c): whether the registering session still holds on that device. */
  deviceSignedIn: (nodeId: string, personId: string, sessionId: string) => boolean;
  /** Default: the global `fetch`. Tests pass a fake relay. */
  fetch?: FetchLike;
  /** Timers: the wait for an ack, the back-off and the request's timeout. Tests drive a manual one. */
  schedule?: Schedule;
  log?: (message: string) => void;
}

interface Relay {
  url: string;
  key: string;
  kid: string;
}

interface Job {
  key: string;
  id: string;
  person_id: string;
  node_id: string;
  created_at: number;
  /** The device acknowledged this id since the job was made. */
  acked: boolean;
  attempts: number;
  /** Waiting for the ack window or for a retry. */
  timer: Cancel | null;
  flying: boolean;
  /** The token and platform the last attempt sent to (a re-registration must not be marked or deleted). */
  sent: { token: string; platform: PushPlatform } | null;
}

type Outcome =
  | { kind: "skip"; why: RelaySkip }
  | { kind: "ok" }
  | { kind: "token_invalid" }
  | { kind: "retry"; error: string; afterMs: number }
  | { kind: "rejected" }
  | { kind: "drop"; error: string };

const realSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/** The words cut at `RELAY_TEXT_MAX` characters, an ellipsis last, never inside a surrogate pair. */
export function cutText(text: string): string {
  if (text.length <= RELAY_TEXT_MAX) return text;
  let end = RELAY_TEXT_MAX - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

export class PushRelay {
  private readonly opts: PushRelayOptions;
  private readonly fetchFn: FetchLike;
  private readonly schedule: Schedule;
  private readonly log: (message: string) => void;
  private relay: Relay | null = null;
  /** The relay answered `401` to a push: no send until the next `POST` (179.3). */
  private rejected = false;
  private lastOkAt: number | null = null;
  private readonly jobs = new Map<string, Job>();
  private readonly queue: Job[] = [];
  private readonly made = new Set<string>();
  private readonly flying = new Set<Promise<unknown>>();
  private inFlight = 0;

  constructor(opts: PushRelayOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.schedule = opts.schedule ?? realSchedule;
    this.log = opts.log ?? (() => {});
  }

  // ----- the setting -----

  /** Reads the stored relay (start, and after a restore swapped the database) and drops the jobs. */
  start(): void {
    this.dropJobs();
    const rows = this.opts
      .db()
      .all<{ name: string; value: string }>(
        "SELECT name, value FROM server_secret WHERE name IN ($u, $k)",
        {
          u: RELAY_URL_SECRET,
          k: RELAY_KEY_SECRET,
        },
      );
    const url = rows.find((r) => r.name === RELAY_URL_SECRET)?.value;
    const key = rows.find((r) => r.name === RELAY_KEY_SECRET)?.value;
    const kid = relayKeyId(key);
    this.relay = url && key && kid ? { url, key, kid } : null;
    this.rejected = false;
    this.lastOkAt = null;
  }

  /** Drops the jobs (shutdown). */
  stop(): void {
    this.dropJobs();
  }

  /** Whether a relay is set. */
  isOn(): boolean {
    return this.relay !== null;
  }

  /**
   * Asks the relay whether it accepts the key (`GET <url>/v1/check`, 10 s): `rejected` is its `401`,
   * `unreachable` anything else. Nothing is kept.
   */
  async check(url: string, key: string): Promise<"ok" | "rejected" | "unreachable"> {
    const res = await this.request(`${url}/v1/check`, key, "GET", null);
    if (res === null) return "unreachable";
    if (res.status === 200) return "ok";
    return res.status === 401 ? "rejected" : "unreachable";
  }

  /**
   * «Test» of the card (7c): asks the set relay `GET <url>/health` (no key) and `GET <url>/v1/check` (the
   * key), together, 10 s. The relay answering at all is `ok`; its `401` to the key is `relay_key_rejected`
   * and, as a push's `401`, stops the sends (the card shows it) until the key is accepted again — by this
   * test or a new `POST`; anything else is `relay_unreachable`. Nothing is kept, and no answer carries the key.
   */
  async test(): Promise<PushRelayTest> {
    const relay = this.relay;
    if (relay === null) return { ok: false, error: "relay_off" };
    const [health, check] = await Promise.all([
      this.request(`${relay.url}/health`, null, "GET", null),
      this.request(`${relay.url}/v1/check`, relay.key, "GET", null),
    ]);
    const current = this.relay === relay;
    if (check?.status === 401) {
      if (current) this.rejected = true;
      return { ok: false, error: "relay_key_rejected" };
    }
    if (health?.status !== 200 || check?.status !== 200) {
      return { ok: false, error: "relay_unreachable" };
    }
    if (current) {
      this.rejected = false;
      this.lastOkAt = this.opts.now();
    }
    const listed = (health.json as { platforms?: unknown } | null)?.platforms;
    const platforms = Array.isArray(listed)
      ? listed.filter((p): p is string => p === "ios" || p === "android")
      : [];
    return { ok: true, platforms };
  }

  /** Keeps a checked relay: the two `server_secret` rows, and an error of the old key is forgotten. */
  save(url: string, key: string): void {
    const kid = relayKeyId(key);
    if (!kid) throw new Error("relay key malformed");
    const db = this.opts.db();
    db.transaction(() => {
      for (const [name, value] of [
        [RELAY_URL_SECRET, url],
        [RELAY_KEY_SECRET, key],
      ] as const) {
        db.run(
          "INSERT INTO server_secret (name, value) VALUES ($name, $value) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
          { name, value },
        );
      }
    });
    this.relay = { url, key, kid };
    this.rejected = false;
    this.lastOkAt = this.opts.now();
  }

  /** Removes the relay: pending jobs are dropped, the registrations stay for a relay set again. */
  clear(): void {
    this.opts.db().run("DELETE FROM server_secret WHERE name IN ($u, $k)", {
      u: RELAY_URL_SECRET,
      k: RELAY_KEY_SECRET,
    });
    this.relay = null;
    this.rejected = false;
    this.lastOkAt = null;
    this.dropJobs();
  }

  view(): PushRelayAdminView {
    const db = this.opts.db();
    const count = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_device")?.n ?? 0;
    const lastDevice = db.get<{ at: number | null }>(
      "SELECT MAX(last_ok_at) AS at FROM push_device",
    )?.at;
    return {
      state: this.relay === null ? "off" : this.rejected ? "error" : "ok",
      url: this.relay?.url ?? null,
      key_id: this.relay?.kid ?? null,
      error: this.relay !== null && this.rejected ? "relay_key_rejected" : null,
      last_ok_at: this.relay === null ? null : (this.lastOkAt ?? lastDevice ?? null),
      devices: count,
    };
  }

  /** The `push` field of `GET /api/session/notifications`: this device only, and only while it works. */
  mine(nodeId: string, personId: string): MyPushState {
    const row = this.deviceRow(nodeId);
    const holds =
      row !== undefined &&
      row.person_id === personId &&
      this.opts.deviceSignedIn(nodeId, personId, row.session_id);
    return {
      relay: this.relay === null ? "off" : this.rejected ? "error" : "on",
      device:
        row && holds
          ? {
              platform: row.platform,
              registered_at: row.registered_at,
              last_ok_at: row.last_ok_at,
              failures: row.failures,
            }
          : null,
    };
  }

  // ----- the registry (179.2) -----

  private deviceRow(nodeId: string): PushDeviceRow | undefined {
    return this.opts
      .db()
      .get<PushDeviceRow>("SELECT * FROM push_device WHERE device_node_id = $n", { n: nodeId });
  }

  /**
   * Upserts this device's registration and takes the token from any other row. An unchanged token,
   * session, person, platform and environment is a no-op.
   */
  register(args: {
    node_id: string;
    person_id: string;
    session_id: string;
    platform: PushPlatform;
    environment: PushEnvironment | null;
    token: string;
  }): void {
    const db = this.opts.db();
    db.transaction(() => {
      const cur = this.deviceRow(args.node_id);
      if (
        cur &&
        cur.token === args.token &&
        cur.session_id === args.session_id &&
        cur.person_id === args.person_id &&
        cur.platform === args.platform &&
        cur.environment === args.environment
      ) {
        return;
      }
      db.run("DELETE FROM push_device WHERE token = $t AND device_node_id != $n", {
        t: args.token,
        n: args.node_id,
      });
      db.run(
        `INSERT INTO push_device
           (device_node_id, person_id, session_id, platform, environment, token, registered_at, last_ok_at, failures, last_error)
         VALUES ($n, $p, $s, $pl, $e, $t, $at, NULL, 0, NULL)
         ON CONFLICT(device_node_id) DO UPDATE SET
           person_id = excluded.person_id, session_id = excluded.session_id,
           platform = excluded.platform, environment = excluded.environment,
           last_ok_at = CASE WHEN push_device.token = excluded.token THEN push_device.last_ok_at ELSE NULL END,
           token = excluded.token, registered_at = excluded.registered_at, failures = 0, last_error = NULL`,
        {
          n: args.node_id,
          p: args.person_id,
          s: args.session_id,
          pl: args.platform,
          e: args.environment,
          t: args.token,
          at: this.opts.now(),
        },
      );
    });
  }

  /** Removes this device's row (sign-out); none is fine. */
  unregister(nodeId: string): void {
    this.opts.db().run("DELETE FROM push_device WHERE device_node_id = $n", { n: nodeId });
  }

  // ----- jobs -----

  /**
   * The hand-off of a new notification, right after `notifyStreams.publish` (so that presence is
   * read after the frame went to the streams). Never throws, never waits; not called for a replay,
   * a recovery or a muted import.
   */
  onCreated(n: CreatedNotification): void {
    if (this.relay === null) return;
    try {
      const devices = this.opts
        .db()
        .all<{ device_node_id: string }>(
          "SELECT device_node_id FROM push_device WHERE person_id = $p",
          {
            p: n.person_id,
          },
        );
      const plan = relayJobs({
        relay: true,
        devices: devices.map((d) => d.device_node_id),
        connected: (node) => this.opts.presence.isConnected(n.person_id, node),
      });
      for (const p of plan) {
        const key = `${n.id}:${p.node_id}`;
        // One job per id and device, never made again.
        if (this.made.has(key)) continue;
        this.made.add(key);
        if (this.made.size > MADE_KEPT) {
          const oldest = this.made.values().next().value;
          if (oldest !== undefined) this.made.delete(oldest);
        }
        const job: Job = {
          key,
          id: n.id,
          person_id: n.person_id,
          node_id: p.node_id,
          created_at: n.created_at,
          acked: false,
          attempts: 0,
          timer: null,
          flying: false,
          sent: null,
        };
        this.jobs.set(key, job);
        if (p.wait_ms <= 0) this.enqueue(job);
        else {
          job.timer = this.schedule(() => {
            job.timer = null;
            this.enqueue(job);
          }, p.wait_ms);
        }
      }
    } catch (err) {
      this.log(`push relay: hand-off failed (${errorName(err)})`);
    }
  }

  /**
   * The ids a device acknowledged (the ack route hands over the caller's own, with or without a
   * stream open): a waiting job for one is cancelled, one in flight keeps going and remembers it.
   */
  acked(personId: string, nodeId: string, ids: readonly string[]): void {
    for (const id of ids) {
      const job = this.jobs.get(`${id}:${nodeId}`);
      if (!job || job.person_id !== personId) continue;
      job.acked = true;
      if (!job.flying) this.finish(job);
    }
  }

  /** Jobs not finished (waiting, queued, in flight). */
  pending(): number {
    return this.jobs.size;
  }

  /** Resolves once no request is in flight and none is queued (scheduled waits may remain). */
  async idle(): Promise<void> {
    while (this.flying.size > 0 || this.queue.length > 0) {
      await Promise.allSettled([...this.flying]);
      await Promise.resolve();
    }
  }

  private finish(job: Job): void {
    job.timer?.();
    job.timer = null;
    this.jobs.delete(job.key);
  }

  private dropJobs(): void {
    for (const job of this.jobs.values()) {
      job.timer?.();
      job.timer = null;
    }
    this.jobs.clear();
    this.queue.length = 0;
  }

  private enqueue(job: Job): void {
    this.queue.push(job);
    this.pump();
  }

  private pump(): void {
    while (this.inFlight < RELAY_IN_FLIGHT) {
      const job = this.queue.shift();
      if (!job) return;
      // Dropped, or acknowledged, while it waited in the queue.
      if (this.jobs.get(job.key) !== job) continue;
      this.inFlight += 1;
      job.flying = true;
      const run: Promise<unknown> = this.attempt(job).finally(() => {
        this.inFlight -= 1;
        this.flying.delete(run);
        this.pump();
      });
      this.flying.add(run);
    }
  }

  private async attempt(job: Job): Promise<void> {
    let outcome: Outcome;
    try {
      outcome = await this.deliver(job);
    } catch (err) {
      this.log(`push relay: attempt failed (${errorName(err)})`);
      outcome = { kind: "drop", error: "internal" };
    }
    job.flying = false;
    // Dropped meanwhile (the relay removed, a restore, the shutdown, a re-start): nothing to record.
    if (this.jobs.get(job.key) !== job) return;
    try {
      this.settle(job, outcome);
    } catch (err) {
      this.log(`push relay: result not recorded (${errorName(err)})`);
      this.finish(job);
    }
  }

  private settle(job: Job, outcome: Outcome): void {
    const db = this.opts.db();
    // Only the row that still holds the token this attempt sent to.
    const token = job.sent?.token ?? "";
    const mark = (set: string, params: Record<string, string | number | null> = {}) =>
      db.run(`UPDATE push_device SET ${set} WHERE device_node_id = $n AND token = $t`, {
        n: job.node_id,
        t: token,
        ...params,
      });
    switch (outcome.kind) {
      case "skip":
        this.finish(job);
        return;
      case "ok": {
        this.lastOkAt = this.opts.now();
        mark("last_ok_at = $at, failures = 0, last_error = NULL", { at: this.lastOkAt });
        this.logResult(job, "ok");
        this.finish(job);
        return;
      }
      case "token_invalid":
        // The phone's token is dead (app removed, token rotated): the registration goes.
        db.run("DELETE FROM push_device WHERE device_node_id = $n AND token = $t", {
          n: job.node_id,
          t: token,
        });
        this.logResult(job, "token_invalid");
        this.finish(job);
        return;
      case "rejected":
        this.rejected = true;
        this.log("push relay: key rejected (401); no push until the key is set again");
        this.finish(job);
        return;
      case "drop":
        mark("failures = failures + 1, last_error = $e", { e: outcome.error });
        this.logResult(job, outcome.error);
        this.finish(job);
        return;
      case "retry": {
        if (job.attempts >= RELAY_ATTEMPTS) {
          mark("failures = failures + 1, last_error = $e", { e: outcome.error });
          this.logResult(job, `${outcome.error}, dropped`);
          this.finish(job);
          return;
        }
        const backoff = Math.min(
          RELAY_BACKOFF_FIRST_MS * 2 ** (job.attempts - 1),
          RELAY_BACKOFF_MAX_MS,
        );
        const wait = Math.min(Math.max(backoff, outcome.afterMs), RELAY_RETRY_AFTER_MAX_MS);
        this.logResult(job, `${outcome.error}, retry in ${Math.round(wait / 1000)} s`);
        job.timer = this.schedule(() => {
          job.timer = null;
          this.enqueue(job);
        }, wait);
        return;
      }
    }
  }

  /** The result, the platform and the node; never the token or the words. */
  private logResult(job: Job, what: string): void {
    this.log(`push relay: ${what} ${job.sent?.platform ?? "-"} node ${job.node_id}`);
  }

  /** One attempt: the verdict, then the request. */
  private async deliver(job: Job): Promise<Outcome> {
    job.attempts += 1;
    const relay = this.relay;
    const dev = this.deviceRow(job.node_id);
    const source = this.opts.source();
    const state = source.get("notification", job.id);
    const row = createdOf(state);
    const own = row !== null && row.person_id === job.person_id;
    const verdict = relayVerdict({
      relay: relay === null ? "off" : this.rejected ? "rejected" : "on",
      acked: job.acked || this.opts.presence.acked(job.person_id, job.node_id, job.id),
      row: !own
        ? "gone"
        : state?.cls === "editable" && state.fields.read_at != null
          ? "read"
          : "live",
      mayDeliver: this.opts.mayDeliver(job.person_id),
      registration:
        !dev || dev.person_id !== job.person_id
          ? "gone"
          : this.opts.deviceSignedIn(dev.device_node_id, dev.person_id, dev.session_id)
            ? "live"
            : "dead",
    });
    if (verdict !== "send" || !relay || !dev || !row) {
      return { kind: "skip", why: verdict === "send" ? "relay_off" : verdict };
    }

    const person = source.get("person", job.person_id);
    const frame = notificationFrame(
      row,
      frameLocale(person?.cls === "editable" ? person.fields.locale : null, null),
      source,
    );
    const created = job.created_at > 0 ? job.created_at : this.opts.now();
    const payload = {
      platform: dev.platform,
      ...(dev.environment ? { environment: dev.environment } : {}),
      token: dev.token,
      // A batch kind shares one collapse id per kind, so the phone keeps one of them (§194).
      collapse_id: collapseId(notificationCollapseKey(job.id, frame.kind)),
      // Unix seconds, as APNs' `apns-expiration` wants it.
      expires_at: Math.floor((created + RELAY_EXPIRY_MS) / 1000),
      alert: { title: frame.title, body: cutText(frame.text) },
      data: {
        id: frame.id,
        kind: frame.kind,
        link: frame.link,
        instance_id: this.opts.instanceId(),
      },
    };
    job.sent = { token: dev.token, platform: dev.platform };
    const res = await this.request(
      `${relay.url}/v1/push`,
      relay.key,
      "POST",
      JSON.stringify(payload),
    );
    return interpret(res);
  }

  /** One HTTP call to the relay with a timeout of the injected timers; null: no answer. */
  private async request(
    url: string,
    key: string | null,
    method: "GET" | "POST",
    body: string | null,
  ): Promise<RelayAnswer | null> {
    const ctl = new AbortController();
    const cancel = this.schedule(() => ctl.abort(), RELAY_REQUEST_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(url, {
        method,
        headers: {
          ...(key === null ? {} : { authorization: `Bearer ${key}` }),
          ...(body === null ? {} : { "content-type": "application/json" }),
        },
        ...(body === null ? {} : { body }),
        signal: ctl.signal,
      });
      let json: unknown = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { status: res.status, json, retryAfter: res.headers.get("retry-after") };
    } catch {
      return null;
    } finally {
      cancel();
    }
  }
}

interface RelayAnswer {
  status: number;
  json: unknown;
  retryAfter: string | null;
}

/** The relay's answer as an outcome (179.4). */
function interpret(res: RelayAnswer | null): Outcome {
  if (res === null) return { kind: "retry", error: "unreachable", afterMs: 0 };
  const header = Number(res.retryAfter);
  const headerMs =
    res.retryAfter !== null && Number.isFinite(header) && header > 0 ? header * 1000 : 0;
  if (res.status === 200) {
    const body = res.json as { result?: unknown; retry_after_s?: unknown } | null;
    if (body?.result === "ok") return { kind: "ok" };
    if (body?.result === "token_invalid") return { kind: "token_invalid" };
    const secs = typeof body?.retry_after_s === "number" ? body.retry_after_s : 0;
    return {
      kind: "retry",
      error: body?.result === "retry" ? "relay_retry" : "bad_answer",
      afterMs: secs > 0 ? secs * 1000 : headerMs,
    };
  }
  if (res.status === 401) return { kind: "rejected" };
  if (res.status === 429 || res.status >= 500) {
    return { kind: "retry", error: `http_${res.status}`, afterMs: headerMs };
  }
  return { kind: "drop", error: `http_${res.status}` };
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "error";
}
