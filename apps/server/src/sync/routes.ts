// HTTP surface of the sync runtime (contracts §2): pairing and sessions, `/sync/*` over the
// authority with the AuthorityError → HTTP mapping, the SSE feed (WebSocket is attached by
// index.ts through `upgradeWebSocket`, Bun only) and the blob endpoints.

import { canReadBlob, type EntityName, isEntityName, logoShaOf, type Row } from "@lkup/schema";
import { AuthorityError, type EntityStore, type Op } from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import type { UpgradeWebSocket } from "hono/ws";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { DEFAULT_OFFLINE_LIMIT_H } from "../config.ts";
import { SSE_KEEP_ALIVE_MS } from "../timeouts.ts";
import {
  getBlobRow,
  insertBlobRow,
  MAX_CHUNK_BYTES,
  readBodyCapped,
  SHA256_HEX,
  tooLargeBody,
} from "./blobs.ts";
import { AUDIO_SNIFF_BYTES, voiceNoteType } from "./file-type.ts";
import type { SyncFrame } from "./hub.ts";
import { isNodeProofRefusal, sessionFailure } from "./node-proof.ts";
import { PAIR_NODE_KINDS, type SessionCtx, type SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

export type SyncEnv = { Variables: { session: SessionCtx } };

export interface SyncRouteOptions {
  /** Bun's `createBunWebSocket().upgradeWebSocket`; absent under vitest (no `/sync/ws`). */
  upgradeWebSocket?: UpgradeWebSocket;
  /** SSE keep-alive comment period. */
  sseKeepAliveMs?: number;
  /** CA SPKI fingerprint returned by `/api/pair` (the phone pins it). */
  fingerprint?: string;
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
  /** Seconds a signed-in device may stay offline before it locks (contracts §9); 0 = no limit. */
  offlineLimitS?: number;
  /** The peer address for the audit log (plan 5.5); absent under `app.request()`. */
  clientIp?: (c: Context) => string | null;
}

const OP_STRING_FIELDS = [
  "op_id",
  "hlc",
  "node_id",
  "actor_id",
  "entity",
  "entity_id",
  "kind",
  "sig",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Shallow shape check; the authority validates everything else and answers with receipts. */
function isOpShape(value: unknown): value is Op {
  if (!isRecord(value)) return false;
  for (const f of OP_STRING_FIELDS) if (typeof value[f] !== "string") return false;
  return isRecord(value.payload) && typeof value.schema_v === "number";
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d{1,15}$/.test(raw)) return null;
  return Number(raw);
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

const invalid = (c: Context, detail?: string) =>
  c.json(detail ? { error: "invalid", detail } : { error: "invalid" }, 400);

/** `AuthorityError.code` → HTTP (contracts §2.1). Anything else is a 500. */
export function authorityErrorResponse(c: Context, err: unknown): Response | null {
  if (!(err instanceof AuthorityError)) return null;
  switch (err.code) {
    case "node_unknown":
      return c.json({ error: err.code }, 401);
    case "node_revoked":
    case "actor_unknown":
      return c.json({ error: err.code }, 403);
    // Contracts §90: the station's person is no longer signed in there (a race with the sign-out
    // or the idle end): the session is gone as far as the device is concerned.
    case "station_session_required":
    case "station_not_member":
      return c.json({ error: "unauthorized", reason: err.code }, 401);
    case "cursor_unknown":
    case "epoch_changed":
    case "log_pruned":
      return c.json({ code: err.code }, 409);
    default:
      return null;
  }
}

export function bearerToken(c: Context): string | undefined {
  const header = c.req.header("authorization");
  if (!header) return undefined;
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  return m?.[1];
}

/** `X-Lkup-Unsynced: <n>` (contracts §10): pending ops on the device; anything else is ignored. */
function unsyncedOf(c: Context): number | null {
  const raw = c.req.header("x-lkup-unsynced");
  return raw !== undefined && /^\d{1,9}$/.test(raw.trim()) ? Number(raw.trim()) : null;
}

/**
 * Bearer session (contracts §2.1); `query` also accepts `?token=` for sockets and EventSource.
 * `403 node_forgotten` (checked first) and `403 node_revoked`; everything else is 401.
 */
export function requireSession(
  runtime: SyncRuntime,
  opts: { query?: boolean } = {},
): MiddlewareHandler<SyncEnv> {
  return async (c, next) => {
    const token = bearerToken(c) ?? (opts.query ? c.req.query("token") : undefined);
    if (!token) return c.json({ error: "unauthorized" }, 401);
    const session = await runtime.authenticate(token, unsyncedOf(c));
    if ("error" in session) {
      // Contracts §127.4: `reason: person_removed` tells the device to sign out and discard.
      if (session.reason) return c.json({ error: session.error, reason: session.reason }, 401);
      if (session.error === "restoring") return c.json({ error: "restoring" }, 503);
      return c.json({ error: session.error }, session.error === "unauthorized" ? 401 : 403);
    }
    c.set("session", session);
    await next();
  };
}

function seqFrame(runtime: SyncRuntime): SyncFrame {
  return { type: "seq", epoch: runtime.epoch, seq_high: runtime.authority.seq_high };
}

/**
 * One stream's memory of the position it last told: `send(frame)` is false for a `seq` frame that is
 * not above it (same epoch), true for anything else, and notes what it lets through. A commit that
 * lands between the first frame and the subscription arrives as a hint with a position the stream
 * already sent (seen under Bun, where nothing yields in between); a client ignores such a hint, so
 * it is only a wasted frame and a wasted pull. A new epoch starts the count again.
 */
export function newestOnly(): (frame: SyncFrame) => boolean {
  let epoch: string | null = null;
  let high = -1;
  return (frame) => {
    if (frame.type === "epoch") {
      epoch = frame.epoch;
      high = -1;
      return true;
    }
    if (frame.epoch === epoch && frame.seq_high <= high) return false;
    epoch = frame.epoch;
    high = frame.seq_high;
    return true;
  };
}

export function registerSyncRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: SyncRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const auth = requireSession(runtime);
  const keepAliveMs = opts.sseKeepAliveMs ?? SSE_KEEP_ALIVE_MS;
  // Contracts §7: the version gate runs before any session check. `?v=` is read exactly where
  // `?token=` is (sockets, EventSource, blob views): no headers there.
  const min = opts.minClientVersion ?? MIN_CLIENT_VERSION;
  const gate = clientVersionGate<SyncEnv>(min);
  const gateQuery = clientVersionGate<SyncEnv>(min, { query: true });
  const offlineLimitS = opts.offlineLimitS ?? DEFAULT_OFFLINE_LIMIT_H * 3600;

  r.use("*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  });

  // ----- pairing and sessions -----

  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  r.post("/api/pair", gate, async (c) => {
    const body = await readJson(c);
    if (!body || !isRecord(body.node)) return invalid(c);
    const nodeId = typeof body.node.node_id === "string" ? body.node.node_id : null;
    const res = await runtime.pair({
      code: body.code,
      node: {
        node_id: body.node.node_id,
        public_key: body.node.public_key,
        kind: body.node.kind,
        label: body.node.label,
      },
      nodeProof: body.node_proof,
    });
    if ("ok" in res) {
      // Contracts §128.3: a re-bind without proof of the device's key (426) is audited too, with
      // the reason (never the signature).
      if (res.status === 403 || isNodeProofRefusal(res)) {
        runtime.audit({
          what: "pair_failed",
          node: nodeId,
          ip: ipOf(c),
          detail: { error: res.error, ...(res.reason === undefined ? {} : { reason: res.reason }) },
        });
      }
      return sessionFailure(c, res);
    }
    runtime.audit({
      who: res.person_id,
      what: "pair",
      node: res.node_id,
      ip: ipOf(c),
      detail: { kind: body.node.kind, method: "invite" },
    });
    return c.json({
      ...res,
      instance_id: runtime.instanceId,
      epoch: runtime.epoch,
      fingerprint: opts.fingerprint ?? null,
      offline_limit_s: offlineLimitS,
    });
  });

  r.get("/api/session", gate, auth, (c) => {
    const s = c.get("session");
    return c.json({
      person_id: s.person_id,
      role: s.role,
      site_ids: s.site_ids,
      // Contracts §68.2: the role at each site beside the highest one.
      site_roles: s.site_roles,
      node_id: s.node_id,
      epoch: runtime.epoch,
      offline_limit_s: offlineLimitS,
      // Plan 5.5: the setup checklist and the account screen ask whether a password exists.
      has_password: runtime.hasPassword(s.person_id),
      // Contracts §90: a PIN session on a station says so, with the site, the mode and idle time
      // (absent on every other session).
      ...(s.station ? { station: runtime.stationInfo(s.node_id) } : {}),
    });
  });

  r.delete("/api/session", gate, auth, (c) => {
    const s = c.get("session");
    runtime.signOut(s.session_id);
    runtime.audit(
      s.station
        ? {
            who: s.person_id,
            what: "station_sign_out",
            node: s.node_id,
            ip: ipOf(c),
            detail: { reason: "button", site_id: s.station.site_id },
          }
        : { who: s.person_id, what: "sign_out", node: s.node_id, ip: ipOf(c) },
    );
    return c.body(null, 204);
  });

  // ----- /sync/* -----

  r.post("/sync/push", gate, auth, async (c) => {
    const body = await readJson(c);
    if (!body || !Array.isArray(body.ops)) return invalid(c, "ops must be an array");
    if (body.epoch !== undefined && typeof body.epoch !== "string") return invalid(c, "epoch");
    if (!body.ops.every(isOpShape)) return invalid(c, "op shape");
    const session = c.get("session");
    // Contracts §90: a push that carries work is a touch on a station (the idle clock restarts).
    if (body.ops.length > 0) runtime.touchStation(session);
    try {
      const result = await runtime.authority.push(
        body.ops as Op[],
        { node_id: session.node_id },
        body.epoch as string | undefined,
      );
      return c.json(result);
    } catch (err) {
      return authorityErrorResponse(c, err) ?? Promise.reject(err);
    }
  });

  r.get("/sync/pull", gate, auth, async (c) => {
    const since = parseNonNegativeInt(c.req.query("since"), 0);
    const cursor = parseNonNegativeInt(c.req.query("cursor"), 0);
    if (since === null || cursor === null) return invalid(c, "since and cursor must be integers");
    const session = c.get("session");
    try {
      return c.json(await runtime.authority.pull(since, { node_id: session.node_id }, cursor));
    } catch (err) {
      return authorityErrorResponse(c, err) ?? Promise.reject(err);
    }
  });

  r.get("/sync/bootstrap", gate, auth, async (c) => {
    const session = c.get("session");
    try {
      return c.json(await runtime.authority.bootstrap({ node_id: session.node_id }));
    } catch (err) {
      return authorityErrorResponse(c, err) ?? Promise.reject(err);
    }
  });

  r.post("/sync/recover", gate, auth, async (c) => {
    const body = await readJson(c);
    const session = c.get("session");
    if (!body || body.node_id !== session.node_id) return invalid(c, "node_id");
    if (!Array.isArray(body.held) || !Array.isArray(body.outbox)) return invalid(c, "held/outbox");
    for (const h of body.held) {
      if (!isRecord(h) || !isOpShape(h.op) || !isRecord(h.receipt)) return invalid(c, "held");
    }
    if (!body.outbox.every(isOpShape)) return invalid(c, "outbox");
    try {
      const report = await runtime.authority.recover({
        node_id: session.node_id,
        held: body.held as never,
        outbox: body.outbox as Op[],
      });
      runtime.resyncActors();
      return c.json(report);
    } catch (err) {
      return authorityErrorResponse(c, err) ?? Promise.reject(err);
    }
  });

  // ----- live hints: WebSocket (Bun) and SSE -----

  if (opts.upgradeWebSocket) {
    r.get(
      "/sync/ws",
      gateQuery,
      requireSession(runtime, { query: true }),
      opts.upgradeWebSocket(() => {
        let unsubscribe: (() => void) | undefined;
        const fresh = newestOnly();
        return {
          onOpen(_evt, ws) {
            const first = seqFrame(runtime);
            fresh(first);
            ws.send(JSON.stringify(first));
            unsubscribe = runtime.hub.subscribe((frame) => {
              if (frame === null) ws.close(1001, "server closing");
              else if (fresh(frame)) ws.send(JSON.stringify(frame));
            });
          },
          onMessage(evt, ws) {
            // `{ type: "hello", since, cursor }` — answered with the current position, always.
            if (typeof evt.data === "string" && evt.data.includes('"hello"')) {
              const here = seqFrame(runtime);
              fresh(here);
              ws.send(JSON.stringify(here));
            }
          },
          onClose() {
            unsubscribe?.();
          },
        };
      }),
    );
  }

  r.get("/sync/sse", gateQuery, requireSession(runtime, { query: true }), (c) =>
    streamSSE(c, async (stream) => {
      const pending: Array<SyncFrame | null> = [];
      let closed = false;
      let wake: (() => void) | null = null;
      const notify = (): void => {
        const w = wake;
        wake = null;
        w?.();
      };
      const unsubscribe = runtime.hub.subscribe((frame) => {
        pending.push(frame);
        notify();
      });
      stream.onAbort(() => {
        closed = true;
        notify();
      });
      const fresh = newestOnly();
      try {
        const first = seqFrame(runtime);
        fresh(first);
        await stream.writeSSE({ data: JSON.stringify(first) });
        while (!closed) {
          if (pending.length === 0) {
            const timedOut = await new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => {
                wake = null;
                resolve(true);
              }, keepAliveMs);
              wake = () => {
                clearTimeout(timer);
                resolve(false);
              };
            });
            if (timedOut && !closed) await stream.write(": keep-alive\n\n");
            continue;
          }
          const frame = pending.shift();
          if (frame === null) break;
          if (frame && fresh(frame)) await stream.writeSSE({ data: JSON.stringify(frame) });
        }
      } catch {
        // The client went away: writing to a cancelled stream throws.
      } finally {
        unsubscribe();
      }
    }),
  );

  // ----- blobs (contracts §2.2) -----

  r.put("/blobs/:sha/chunks/:index", gate, auth, async (c) => {
    const sha = c.req.param("sha");
    const index = parseNonNegativeInt(c.req.param("index"), -1);
    if (!SHA256_HEX.test(sha) || index === null || index < 0) return invalid(c, "sha/index");
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > MAX_CHUNK_BYTES) return c.json({ error: "chunk_too_large" }, 413);
    const bytes = await readBodyCapped(c.req.raw.body, MAX_CHUNK_BYTES);
    if (bytes === null) return c.json({ error: "chunk_too_large" }, 413);
    runtime.blobs.writeChunk(sha, index, bytes);
    return c.json({ sha256: sha, index, size: bytes.byteLength });
  });

  r.post("/blobs/:sha/complete", gate, auth, async (c) => {
    const sha = c.req.param("sha");
    if (!SHA256_HEX.test(sha)) return invalid(c, "sha");
    const body = await readJson(c);
    const size = body?.size;
    const mime = body?.mime;
    if (!Number.isInteger(size) || (size as number) < 0 || typeof mime !== "string" || !mime) {
      return invalid(c, "size/mime");
    }
    // Contracts §161.3: a voice note's type comes from its bytes. A declared `audio/*` must open with
    // the header of a recording (MP4, WebM, Ogg) and is stored with that type, not the declared one.
    let stored = mime;
    const head = runtime.blobs.head(sha, AUDIO_SNIFF_BYTES);
    const voice = head ? voiceNoteType(mime, head) : undefined;
    if (voice === null) {
      runtime.blobs.dropChunks(sha);
      return c.json({ error: "not_audio" }, 400);
    }
    if (voice !== undefined) stored = voice;
    // Contracts §74.1: the org's file limit (Settings → Organization → Largest file).
    const maxBytes = runtime.maxFileBytes();
    const result = await runtime.blobs.complete(sha, size as number, maxBytes);
    if (!result.ok) {
      switch (result.error) {
        case "hash_mismatch":
          return c.json({ error: result.error }, 409);
        case "too_large":
          return c.json(tooLargeBody(maxBytes), 413);
        case "chunk_missing":
          return c.json({ error: result.error, index: result.index }, 400);
        default:
          return c.json({ error: result.error }, 400);
      }
    }
    const session = c.get("session");
    insertBlobRow(runtime.db, {
      sha256: sha,
      size: result.size,
      mime: stored,
      created_at: runtime.now(),
      created_by: session.person_id,
    });
    const row = getBlobRow(runtime.db, sha);
    return c.json({ sha256: sha, size: row?.size ?? result.size, mime: row?.mime ?? stored });
  });

  // `?token=` too: an <iframe> or window.open (PDF view) cannot set the Authorization header.
  r.on(["GET", "HEAD"], "/blobs/:sha", gateQuery, requireSession(runtime, { query: true }), (c) => {
    const sha = c.req.param("sha");
    if (!SHA256_HEX.test(sha)) return c.json({ error: "not_found" }, 404);
    const row = getBlobRow(runtime.db, sha);
    const session = c.get("session");
    const access = row ? blobAccess(runtime, session, row.created_by, sha) : null;
    if (!row || !access?.ok) return c.json({ error: "not_found" }, 404);
    const file = runtime.blobs.open(sha);
    if (!file) return c.json({ error: "not_found" }, 404);
    const headers = {
      "Content-Type": row.mime,
      "Content-Length": String(file.size),
      // Contracts §130: the stored type is true for a photo; no sniffing past it.
      "X-Content-Type-Options": "nosniff",
      // Contracts §50: a document's file may become restricted later, so no HTTP cache keeps it
      // (the app's document cache is the offline copy); a photo never changes and stays cached.
      "Cache-Control": access.document
        ? "private, no-store"
        : "private, max-age=31536000, immutable",
    };
    if (c.req.method === "HEAD") {
      file.stream.cancel().catch(() => {});
      return new Response(null, { status: 200, headers });
    }
    return new Response(file.stream, { status: 200, headers });
  });

  app.route("/", r);
}

/**
 * Whether the session may read the blob (`ok`), and whether a document revision names it
 * (`document`). A file any revision of a **restricted** document names is never served here, to
 * anyone — the uploader included (contracts §50: such a file is opened through the restricted
 * routes only). Otherwise: the organization's logo; nothing else to a session without a role
 * (contracts §127.1); the uploader, or `canReadBlob` over the attachment links and the document
 * revisions (contracts §27) in state that reference the blob.
 */
function blobAccess(
  runtime: SyncRuntime,
  session: SessionCtx,
  createdBy: string,
  sha: string,
): { ok: boolean; document: boolean } {
  const store = runtime.authority.store;
  const links: Row[] = [];
  const revisions: Row[] = [];
  for (const row of store.rows.values()) {
    if (row.fields.blob_sha !== sha) continue;
    if (row.entity === "attachment_link") links.push({ id: row.entity_id, ...row.fields });
    else if (row.entity === "document_revision") {
      revisions.push({ id: row.entity_id, ...row.fields });
    }
  }
  const document = revisions.length > 0;
  if (revisions.some((r) => ofRestrictedDocument(store, r.document_id))) {
    return { ok: false, document };
  }
  // Contracts §66.1: the organization's logo is anyone's who is signed in (it prints on the PDF,
  // and it is on the shell of the screen of a person without a site: it is no plant record).
  if (isOrgLogo(runtime, sha)) return { ok: true, document };
  // Contracts §127.1: a session without a role (a person without a site) is served no other file —
  // not even their own upload, which is a photo of a record they can no longer read.
  if (session.role === null) return { ok: false, document };
  if (createdBy === session.person_id) return { ok: true, document };
  if (links.length === 0 && revisions.length === 0) return { ok: false, document };
  const actor = sessionActor(session);
  if (!actor) return { ok: false, document };
  const ok = canReadBlob(actor, links, revisions, {
    parent: (entity: EntityName, id: string) => {
      const state = store.get(entity, id);
      return state ? { id: state.entity_id, ...state.fields } : undefined;
    },
    personSites: (personId: string) => runtime.authority.getActor(personId)?.site_ids ?? [],
  });
  return { ok, document };
}

/** Whether `documentId` (a revision's `document_id`) is a restricted document (contracts §50). */
function ofRestrictedDocument(store: EntityStore, documentId: unknown): boolean {
  const doc = typeof documentId === "string" ? store.get("document", documentId) : null;
  return doc?.cls === "editable" && doc.fields.access_class === "restricted";
}

/**
 * The shas any revision of a restricted document names — the files `/blobs` never serves
 * (`blobAccess`) and the PDFs never embed (contracts §50, §66.8), whoever asks.
 */
export function restrictedBlobShas(store: EntityStore): Set<string> {
  const out = new Set<string>();
  for (const row of store.scan("document_revision")) {
    if (typeof row.fields.blob_sha !== "string") continue;
    if (ofRestrictedDocument(store, row.fields.document_id)) out.add(row.fields.blob_sha);
  }
  return out;
}

/** Whether `sha` is the logo of a live organization (contracts §66.1, `org.settings.logo_sha`). */
function isOrgLogo(runtime: SyncRuntime, sha: string): boolean {
  for (const org of runtime.authority.store.scan("org")) {
    if (
      org.cls === "editable" &&
      !org.fields.deleted_at &&
      logoShaOf(org.fields.settings) === sha
    ) {
      return true;
    }
  }
  return false;
}

export { isEntityName, PAIR_NODE_KINDS };
