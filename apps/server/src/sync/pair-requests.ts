// Pending devices (plan 5.8 path b, 5.5; contracts §26): a device without an invite asks for
// access with its node key and the name the person typed; an administrator approves it for a
// person (an existing one, or a new one created on the spot) or rejects it; the device polls with
// the token it was handed and, on its first poll after the approval, receives the same session
// `POST /api/pair` would have opened. The plant QR still gives only an address and trust.
//
// Requests are server-only rows (`pair_request`); the poll token is stored hashed. A pending or
// approved request expires 24 hours after it was made or approved (checked lazily on every read).
// A key the server already knows (bound, revoked or forgotten) cannot ask; a new request from the
// same key replaces the one still open. The device may cancel its own request with the poll token
// (contracts §32): it is `cancelled`, gone for later polls and closed for the administrator.
// Every request, decision, cancellation and claim goes to the audit log.
//
// Contracts §47: a stored request tells every admin of the org (`device_pending`, an
// instance-signed notification each, ids derived from the request and the person, so nothing is
// written twice); a decision, a cancellation or a replacement marks those notices read, best
// effort — an instance op each, never awaited by the route.

import { isUlid, ROLES, type Role, type SqliteDriver, ulid } from "@lkup/schema";
import { sha256Hex } from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { DEFAULT_OFFLINE_LIMIT_H } from "../config.ts";
import type { ClientIp } from "./account.ts";
import { normalizeEmail } from "./admin-setup.ts";
import { generateSessionToken } from "./auth.ts";
import { pendingDeviceDrafts } from "./notify-rules.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { Failure, InstanceWrite, NodeInput, SyncRuntime } from "./runtime.ts";

/** How long a request waits for a decision, and how long an approval waits for the device. */
export const PAIR_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
/** Requests allowed per peer address and window; the next one is `429 too_many_attempts`. */
export const PAIR_REQUEST_ATTEMPTS = 5;
export const PAIR_REQUEST_WINDOW_MS = 10 * 60 * 1000;
export const PAIR_REQUEST_NAME_MAX = 100;
export const PAIR_REQUEST_NOTE_MAX = 200;
export const PAIR_REQUEST_LABEL_MAX = 200;
/** How many decided (approved, rejected, expired, claimed, cancelled) requests the admin list carries. */
export const PAIR_REQUEST_DECIDED_LIST = 20;

export type PairRequestStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "claimed"
  | "cancelled";

export interface PairRequestRow {
  id: string;
  node_id: string;
  public_key: string;
  kind: string;
  label: string | null;
  name: string;
  note: string | null;
  ip: string | null;
  created_at: number;
  expires_at: number;
  status: PairRequestStatus;
  person_id: string | null;
  decided_by: string | null;
  decided_at: number | null;
  poll_hash: string;
}

/** One row of `GET /api/admin/pair-requests`. */
export interface PairRequestSummary {
  id: string;
  name: string;
  note: string | null;
  kind: string;
  label: string | null;
  ip: string | null;
  created_at: number;
  expires_at: number;
  status: PairRequestStatus;
  person_id: string | null;
  decided_at: number | null;
}

export function pollTokenHash(token: string): Promise<string> {
  return sha256Hex(`pair_poll:${token}`);
}

/** Pending and approved requests past `expires_at` become `expired`. */
export function expirePairRequests(db: SqliteDriver, now: number): void {
  db.run(
    "UPDATE pair_request SET status = 'expired' WHERE status IN ('pending', 'approved') AND expires_at <= $now",
    { now },
  );
}

export function getPairRequest(db: SqliteDriver, id: string): PairRequestRow | undefined {
  return db.get<PairRequestRow>("SELECT * FROM pair_request WHERE id = $id", { id });
}

/** Pending ones first (newest first), then the last decided ones (newest decision first). */
export function listPairRequests(db: SqliteDriver, now: number): PairRequestSummary[] {
  expirePairRequests(db, now);
  const pending = db.all<PairRequestRow>(
    "SELECT * FROM pair_request WHERE status = 'pending' ORDER BY created_at DESC, id DESC",
  );
  const decided = db.all<PairRequestRow>(
    `SELECT * FROM pair_request WHERE status <> 'pending'
     ORDER BY coalesce(decided_at, expires_at) DESC, id DESC LIMIT $n`,
    { n: PAIR_REQUEST_DECIDED_LIST },
  );
  return [...pending, ...decided].map(pairRequestSummary);
}

export function pairRequestSummary(row: PairRequestRow): PairRequestSummary {
  return {
    id: row.id,
    name: row.name,
    note: row.note,
    kind: row.kind,
    label: row.label,
    ip: row.ip,
    created_at: row.created_at,
    expires_at: row.expires_at,
    status: row.status,
    person_id: row.person_id,
    decided_at: row.decided_at,
  };
}

/**
 * Whether this node may ask at all: a key the server already knows is refused with the codes of
 * `/api/pair` (`node_forgotten`, `node_key_mismatch`, `node_revoked`), and a live registered one
 * with `node_known` — it signs in with a password or an invite instead.
 */
function knownNodeRefusal(runtime: SyncRuntime, node: NodeInput): Failure | null {
  const gate = runtime.nodeGate(node);
  if ("ok" in gate) return gate;
  if (gate.existing) return { ok: false, status: 403, error: "node_known" };
  const other = runtime.db.get<{ revoked_at: number | null }>(
    "SELECT revoked_at FROM node WHERE public_key = $pk LIMIT 1",
    { pk: node.public_key },
  );
  if (other) {
    return {
      ok: false,
      status: 403,
      error: other.revoked_at !== null ? "node_revoked" : "node_known",
    };
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Contracts §47: the `device_pending` notice of `request` to every admin of the org, committed
 * through the notifier (silent while muted; an existing id is left out).
 */
export function notifyPendingDevice(runtime: SyncRuntime, request: PairRequestRow): Promise<void> {
  const store = runtime.authority.store;
  const drafts = pendingDeviceDrafts(
    {
      get: (entity, id) => store.get(entity, id),
      scan: (entity) => store.scan(entity),
      systemActorId: SYSTEM_ACTOR_ID,
    },
    {
      id: request.id,
      name: request.name,
      kind: request.kind,
      ip: request.ip,
      created_at: request.created_at,
    },
  );
  return runtime.notifier.notify(drafts);
}

/**
 * Contracts §47: once a request is decided, cancelled or replaced, its unread `device_pending`
 * notices are marked read — one instance op each, best effort (a refusal is only logged).
 */
export function settlePendingDeviceNotices(
  runtime: SyncRuntime,
  requestIds: readonly string[],
  log: (message: string) => void = () => {},
): Promise<void> {
  if (requestIds.length === 0) return Promise.resolve();
  const now = runtime.now();
  const writes: InstanceWrite[] = [];
  for (const n of runtime.authority.store.scan("notification")) {
    if (n.cls !== "editable" || n.fields.deleted_at != null) continue;
    if (n.fields.entity !== "pair_request" || n.fields.read_at != null) continue;
    if (!requestIds.includes(String(n.fields.entity_id))) continue;
    writes.push({
      entity: "notification",
      entity_id: n.entity_id,
      kind: "update",
      payload: { read_at: now, updated_at: now },
    });
  }
  if (writes.length === 0) return Promise.resolve();
  return runtime.instanceOps(writes).then(
    (res) => {
      for (const r of res.rejected) log(`pending device: a read mark was refused: ${r.reason}`);
    },
    (err: unknown) => log(`pending device: read marks could not be committed: ${String(err)}`),
  );
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

function bearerToken(c: Context): string | undefined {
  const header = c.req.header("authorization");
  if (!header) return undefined;
  return /^Bearer\s+(\S+)$/i.exec(header)?.[1];
}

/** Trimmed text of at most `max` characters; `null` for an absent, null or blank value. */
function optionalText(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length > max) return undefined;
  return trimmed === "" ? null : trimmed;
}

export interface PairRequestRouteOptions {
  /** CA SPKI fingerprint returned with the session, as by `/api/pair`. */
  fingerprint?: string;
  minClientVersion?: string;
  offlineLimitS?: number;
  clientIp?: ClientIp;
  /** Injected in tests; default 5 requests per 10 minutes per peer address. */
  limiter?: RateLimiter;
  /** Where a refused best-effort write is noted (contracts §47); default silent. */
  log?: (message: string) => void;
}

export function registerPairRequestRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: PairRequestRouteOptions = {},
): void {
  const offlineLimitS = opts.offlineLimitS ?? DEFAULT_OFFLINE_LIMIT_H * 3600;
  const limiter =
    opts.limiter ??
    new RateLimiter({ attempts: PAIR_REQUEST_ATTEMPTS, windowMs: PAIR_REQUEST_WINDOW_MS });
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const log = opts.log ?? (() => {});
  /** Marks the notices of these requests read, behind the response (contracts §47). */
  const settle = (ids: readonly string[]): void => {
    void settlePendingDeviceNotices(runtime, ids, log);
  };
  const restoring: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  const db = (): SqliteDriver => runtime.db;

  // ----- the device: ask, then poll -----

  const device = new Hono<SyncEnv>();
  // Hono's `/x/*` matches `/x` itself too: one registration covers the request and its polls.
  device.use("/api/pair/request/*", restoring, gate);

  device.post("/api/pair/request", async (c) => {
    const ip = ipOf(c);
    const now = runtime.now();
    if (ip !== null) {
      const key = `ip:${ip}`;
      const verdict = limiter.check(key, now);
      if (!verdict.allowed) {
        c.header("Retry-After", String(verdict.retryAfterS));
        return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
      }
      limiter.fail(key, now);
    }
    const body = await readJson(c);
    if (!body || !isRecord(body.node)) return c.json({ error: "invalid" }, 400);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const note = optionalText(body.note, PAIR_REQUEST_NOTE_MAX);
    if (name.length === 0 || name.length > PAIR_REQUEST_NAME_MAX || note === undefined) {
      return c.json({ error: "invalid" }, 400);
    }
    const label = body.node.label;
    if (typeof label === "string" && label.length > PAIR_REQUEST_LABEL_MAX) {
      return c.json({ error: "invalid" }, 400);
    }
    const node = await runtime.validateNode({
      node_id: body.node.node_id,
      public_key: body.node.public_key,
      kind: body.node.kind,
      label,
    });
    if (!node) return c.json({ error: "invalid" }, 400);
    const refusal = knownNodeRefusal(runtime, node);
    if (refusal) {
      runtime.audit({
        what: "pair_failed",
        node: node.node_id,
        ip,
        detail: { error: refusal.error, method: "request" },
      });
      return c.json({ error: refusal.error }, refusal.status as 403);
    }
    const token = generateSessionToken();
    const pollHash = await pollTokenHash(token);
    const id = ulid(now);
    const expiresAt = now + PAIR_REQUEST_TTL_MS;
    const replaced = db()
      .all<{ id: string }>(
        "SELECT id FROM pair_request WHERE public_key = $pk AND status IN ('pending', 'approved')",
        { pk: node.public_key },
      )
      .map((r) => r.id);
    db().transaction(() => {
      // At most one open request per key: asking again (after Cancel) replaces the old one.
      db().run(
        "UPDATE pair_request SET status = 'expired', expires_at = min(expires_at, $now) WHERE public_key = $pk AND status IN ('pending', 'approved')",
        { now, pk: node.public_key },
      );
      db().run(
        `INSERT INTO pair_request (id, node_id, public_key, kind, label, name, note, ip, created_at,
           expires_at, status, person_id, decided_by, decided_at, poll_hash)
         VALUES ($id, $node_id, $public_key, $kind, $label, $name, $note, $ip, $now, $expires_at,
           'pending', NULL, NULL, NULL, $poll_hash)`,
        {
          id,
          node_id: node.node_id,
          public_key: node.public_key,
          kind: node.kind,
          label: node.label,
          name,
          note,
          ip,
          now,
          expires_at: expiresAt,
          poll_hash: pollHash,
        },
      );
    });
    runtime.audit({
      what: "pair_requested",
      node: node.node_id,
      ip,
      detail: { request_id: id, kind: node.kind, name },
    });
    // Contracts §47: every admin is told, behind the response; the replaced request's notices go.
    settle(replaced);
    const stored = getPairRequest(db(), id);
    if (stored) {
      void notifyPendingDevice(runtime, stored).catch((err: unknown) =>
        log(`pending device: the admins could not be told: ${String(err)}`),
      );
    }
    return c.json({ request_id: id, poll_token: token, expires_at: expiresAt }, 202);
  });

  /**
   * The request the bearer's poll token belongs to, or the response that says why not: `401`
   * without a token, `404 request_not_found` for an unknown id, another request's token or a
   * request the device cancelled.
   */
  const ownRequest = async (c: Context<SyncEnv>): Promise<PairRequestRow | Response> => {
    const token = bearerToken(c);
    if (!token) return c.json({ error: "unauthorized" }, 401);
    const id = c.req.param("id") ?? "";
    const row = isUlid(id)
      ? db().get<PairRequestRow>("SELECT * FROM pair_request WHERE id = $id AND poll_hash = $h", {
          id,
          h: await pollTokenHash(token),
        })
      : undefined;
    if (!row || row.status === "cancelled") return c.json({ error: "request_not_found" }, 404);
    return row;
  };

  device.get("/api/pair/request/:id", async (c) => {
    const row = await ownRequest(c);
    if (row instanceof Response) return row;
    const id = row.id;
    const now = runtime.now();
    if ((row.status === "pending" || row.status === "approved") && row.expires_at <= now) {
      expirePairRequests(db(), now);
      return c.json({ status: "expired" });
    }
    if (row.status !== "approved" || row.person_id === null) return c.json({ status: row.status });
    // Contracts §127.4: an approval for a person who has been removed since is void (the removal
    // expires them; this is the line for a restore or a replay that brought one back).
    if (!runtime.livePerson(row.person_id)) {
      db().run(
        "UPDATE pair_request SET status = 'expired' WHERE id = $id AND status = 'approved'",
        {
          id,
        },
      );
      return c.json({ status: "expired" });
    }

    // The first poll after the approval claims it. The claim is taken synchronously before any
    // await, so a second poll in flight answers `claimed` instead of opening a second session.
    const taken = db().run(
      "UPDATE pair_request SET status = 'claimed' WHERE id = $id AND status = 'approved'",
      { id },
    );
    if (taken.changes !== 1) return c.json({ status: "claimed" });
    const node: NodeInput = {
      node_id: row.node_id,
      public_key: row.public_key,
      kind: row.kind,
      label: row.label,
    };
    const nodeGate = runtime.nodeGate(node);
    const res =
      "ok" in nodeGate
        ? nodeGate
        : await runtime.openSession(node, nodeGate.existing, row.person_id);
    if ("ok" in res) {
      // Nothing was opened. Contracts §128.3: a claim that would re-bind a device (it carries no
      // proof, so it never can succeed) ends the request: a later poll sees `expired`, not another
      // claim, another refusal and another audit row. Any other refusal keeps the approval, so a
      // later poll may try again.
      const rebind = res.reason === "node_proof_missing" || res.reason === "node_proof_invalid";
      db().run("UPDATE pair_request SET status = $status WHERE id = $id AND status = 'claimed'", {
        id,
        status: rebind ? "expired" : "approved",
      });
      runtime.audit({
        what: "pair_failed",
        node: row.node_id,
        ip: ipOf(c),
        detail: {
          error: res.error,
          method: "request",
          request_id: id,
          ...(res.reason === undefined ? {} : { reason: res.reason }),
        },
      });
      // Contracts §128.3: the claim carries no proof of the device's key. Should the node have
      // become known to another person since the request was made, the claim re-binds nothing: it
      // answers as the request itself would (`node_known`), never the update screen.
      if (res.error === "client_too_old") return c.json({ error: "node_known" }, 403);
      return c.json({ error: res.error }, res.status as 403);
    }
    runtime.audit({
      who: res.person_id,
      what: "pair",
      node: res.node_id,
      ip: ipOf(c),
      detail: { kind: row.kind, method: "request", request_id: id },
    });
    return c.json({
      status: "approved",
      ...res,
      instance_id: runtime.instanceId,
      epoch: runtime.epoch,
      fingerprint: opts.fingerprint ?? null,
      offline_limit_s: offlineLimitS,
    });
  });

  // Contracts §32: the device stops waiting. A request still open (pending, or approved and not
  // yet claimed) becomes `cancelled`; one already closed stays as it is (`409 request_closed`).
  device.delete("/api/pair/request/:id", async (c) => {
    const row = await ownRequest(c);
    if (row instanceof Response) return row;
    const now = runtime.now();
    expirePairRequests(db(), now);
    const cancelled = db().run(
      `UPDATE pair_request SET status = 'cancelled', decided_by = NULL, decided_at = $now
       WHERE id = $id AND status IN ('pending', 'approved')`,
      { id: row.id, now },
    );
    if (cancelled.changes !== 1) return c.json({ error: "request_closed" }, 409);
    runtime.audit({
      what: "pair_cancelled",
      node: row.node_id,
      ip: ipOf(c),
      detail: { request_id: row.id, name: row.name, status: row.status },
    });
    settle([row.id]);
    return c.body(null, 204);
  });

  app.route("/", device);

  // ----- the administrator: list, approve, reject -----

  const admin = new Hono<SyncEnv>();
  const guards: MiddlewareHandler<SyncEnv>[] = [
    restoring,
    gate,
    requireSession(runtime),
    async (c, next) => {
      if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
      await next();
    },
  ];
  admin.use("/api/admin/pair-requests/*", ...guards);
  const audit = (
    c: Context<SyncEnv>,
    what: "pair_approved" | "pair_rejected" | "person_created",
    detail: Record<string, unknown>,
  ): void => {
    const session = c.get("session");
    runtime.audit({ who: session.person_id, what, node: session.node_id, ip: ipOf(c), detail });
  };

  /** The request if it is still pending, or the response that says why not. */
  const openRequest = (c: Context<SyncEnv>): PairRequestRow | Response => {
    const id = c.req.param("id") ?? "";
    expirePairRequests(db(), runtime.now());
    const row = isUlid(id) ? getPairRequest(db(), id) : undefined;
    if (!row) return c.json({ error: "request_not_found" }, 404);
    if (row.status !== "pending") return c.json({ error: "request_closed" }, 409);
    return row;
  };

  admin.get("/api/admin/pair-requests", (c) =>
    c.json({ requests: listPairRequests(db(), runtime.now()) }),
  );

  admin.post("/api/admin/pair-requests/:id/approve", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const request = openRequest(c);
    if (request instanceof Response) return request;
    const byId = body.person_id !== undefined;
    const byPerson = body.person !== undefined;
    if (byId === byPerson) return c.json({ error: "invalid" }, 400);

    let personId: string;
    let created = false;
    if (byId) {
      if (typeof body.person_id !== "string") return c.json({ error: "invalid" }, 400);
      if (!runtime.livePerson(body.person_id)) {
        return c.json({ error: "person_not_found" }, 404);
      }
      // Without a membership the person has no role to sign in with.
      if (runtime.roleOf(body.person_id) === null) {
        return c.json({ error: "no_membership" }, 409);
      }
      personId = body.person_id;
    } else {
      const person = body.person;
      if (!isRecord(person)) return c.json({ error: "invalid" }, 400);
      const name = typeof person.name === "string" ? person.name.trim() : "";
      if (name.length === 0 || name.length > 200 || !isRole(person.role)) {
        return c.json({ error: "invalid" }, 400);
      }
      if (person.site_id !== undefined && typeof person.site_id !== "string") {
        return c.json({ error: "invalid" }, 400);
      }
      let email: string | undefined;
      if (person.email !== undefined && person.email !== null) {
        const normalized = normalizeEmail(person.email);
        if (normalized === null) return c.json({ error: "invalid" }, 400);
        email = normalized;
      }
      const res = await runtime.createPerson({
        name,
        role: person.role,
        site_id: person.site_id as string | undefined,
        email,
      });
      if ("ok" in res) {
        return c.json(
          res.reason ? { error: res.error, reason: res.reason } : { error: res.error },
          res.status as 400,
        );
      }
      personId = res.person_id;
      created = true;
      audit(c, "person_created", {
        person_id: personId,
        role: person.role,
        request_id: request.id,
      });
    }

    const now = runtime.now();
    const decided = db().run(
      `UPDATE pair_request SET status = 'approved', person_id = $person, decided_by = $by,
         decided_at = $now, expires_at = $expires WHERE id = $id AND status = 'pending'`,
      {
        person: personId,
        by: c.get("session").person_id,
        now,
        expires: now + PAIR_REQUEST_TTL_MS,
        id: request.id,
      },
    );
    // Another administrator decided while the person was being created.
    if (decided.changes !== 1) return c.json({ error: "request_closed" }, 409);
    audit(c, "pair_approved", { request_id: request.id, person_id: personId, created });
    settle([request.id]);
    return c.json({ person_id: personId });
  });

  admin.post("/api/admin/pair-requests/:id/reject", (c) => {
    const request = openRequest(c);
    if (request instanceof Response) return request;
    db().run(
      `UPDATE pair_request SET status = 'rejected', decided_by = $by, decided_at = $now
       WHERE id = $id AND status = 'pending'`,
      { by: c.get("session").person_id, now: runtime.now(), id: request.id },
    );
    audit(c, "pair_rejected", { request_id: request.id, name: request.name });
    settle([request.id]);
    return c.body(null, 204);
  });

  app.route("/", admin);
}
