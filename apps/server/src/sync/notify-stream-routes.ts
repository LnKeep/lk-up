// The server's notification stream for phones (contracts §174): `GET /api/notify/stream` sends a
// person's notifications as they are written (SSE), resumes from `Last-Event-ID`, and
// `POST /api/notify/ack` records which frames a device received. The open streams and the presence
// are `notify-stream.ts`; the sync feed (`/sync/sse`, `/sync/ws`) is not touched.
//
// Two credentials (§174.1 (b)): the app's session, as `/sync/sse` reads it (bearer, or `?token=` for
// an `EventSource`), and a phone token — an API token of scope `notify`, `Authorization: Bearer
// lkup_…` only. A bearer that starts with `lkup_` takes the token path (`ApiGuard.verifyNotify`:
// `401 invalid_token`, or `410 token_gone` for a token that worked once and no longer does); anything
// else is a session lookup, so `?token=lkup_…` fails like any unknown session. The token's streams are
// the device's `service` stream; the session's are `app` streams.

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { SSE_KEEP_ALIVE_MS } from "../timeouts.ts";
import type { ApiGuard } from "./api-guard.ts";
import { API_TOKEN_PREFIX } from "./api-tokens.ts";
import {
  ACK_IDS_MAX,
  backlogOf,
  type CreatedNotification,
  createdOf,
  frameLocale,
  notificationFrame,
  STREAM_RETRY_MS,
  type StreamEnd,
  type StreamVia,
  UNSENT_FRAMES_MAX,
} from "./notify-stream.ts";
import { bearerToken, requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

/**
 * Who a request is, whichever credential it came with (contracts §174.5): the person, the device
 * (the session's node, or the phone token's `device_node_id`), how it connected, and whether its
 * credential still holds — asked before each frame and at each keep-alive tick, no touch, no slide.
 */
interface Principal {
  person_id: string;
  node_id: string;
  via: StreamVia;
  /** False while the person has no live membership (a session's `role` null): `403 no_membership`. */
  member: boolean;
  holds: () => boolean;
}

type NotifyEnv = { Variables: SyncEnv["Variables"] & { principal: Principal } };

export interface NotifyStreamRouteOptions {
  /** The token gate of REST and MCP (contracts §123.4): a phone token has one budget with them. */
  guard: ApiGuard;
  /** Keep-alive comment period; default `SSE_KEEP_ALIVE_MS`. */
  sseKeepAliveMs?: number;
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
}

/** Why a stream ended on this side: the registry's reasons, the client's leaving, a dead credential. */
type Over = StreamEnd | "abort" | "credential";

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function registerNotifyStreamRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: NotifyStreamRouteOptions,
): void {
  const r = new Hono<NotifyEnv>();
  const keepAliveMs = opts.sseKeepAliveMs ?? SSE_KEEP_ALIVE_MS;
  const min = opts.minClientVersion ?? MIN_CLIENT_VERSION;
  const gate = clientVersionGate<NotifyEnv>(min);
  const gateQuery = clientVersionGate<NotifyEnv>(min, { query: true });
  const { guard } = opts;

  const restoring: MiddlewareHandler<NotifyEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };

  /**
   * The credential (contracts §174.1 (b)). A bearer that starts with `lkup_` is a phone token: the
   * guard's verdict (`401` / `410` / `429`), then the token's own budget of requests and its last-use
   * touch (once a minute). Anything else is the session of `/sync/sse` (`query`: also `?token=`).
   */
  const credential = (query: boolean): MiddlewareHandler<NotifyEnv> => {
    const bySession = requireSession(runtime, { query });
    return async (c, next) => {
      const secret = bearerToken(c);
      if (secret?.startsWith(API_TOKEN_PREFIX)) {
        const verdict = guard.verifyNotify(c, secret);
        if (verdict === "refused") return c.json({ error: "invalid_token" }, 401);
        if (verdict === "gone") return c.json({ error: "token_gone" }, 410);
        if (verdict instanceof Response) return verdict;
        const { token } = verdict;
        const device = token.device_node_id;
        if (device === null) return c.json({ error: "token_gone" }, 410);
        const limited = guard.count(token, c, "rest", false);
        if (limited) return limited;
        runtime.apiTokens.touch(token.node_id);
        c.set("principal", {
          person_id: token.person_id,
          node_id: device,
          via: "service",
          member: true,
          holds: () => runtime.streamHoldsToken(token.node_id),
        });
        return next();
      }
      // `requireSession` is typed for the sync routes' environment; this context has one variable more.
      return bySession(c as unknown as Context<SyncEnv>, async () => {
        const session = c.get("session");
        c.set("principal", {
          person_id: session.person_id,
          node_id: session.node_id,
          via: "app",
          member: session.role !== null,
          holds: () => runtime.streamHolds(session),
        });
        await next();
      });
    };
  };

  r.get("/api/notify/stream", restoring, gateQuery, credential(true), (c) => {
    const principal = c.get("principal");
    // Contracts §127: a person without a live membership reads nothing.
    if (!principal.member) {
      return c.json({ error: "forbidden", reason: "no_membership" }, 403);
    }
    // Hono answers HEAD with this GET handler and drops the body without cancelling it: a stream opened
    // here would never be read or aborted — a device «connected» for good, deaf to its credential. The
    // headers only, no stream, no presence (security review 22.10).
    if (c.req.method === "HEAD") {
      return c.body(null, 200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      });
    }
    const verdict = runtime.notifyStreams.admit(principal.node_id);
    if (!verdict.allowed) {
      return c.json({ error: "rate_limited" }, 429, {
        "Retry-After": String(verdict.retryAfterS),
      });
    }
    const lastEventId = c.req.header("last-event-id")?.trim() || null;
    const acceptLanguage = c.req.header("accept-language");
    const personId = principal.person_id;

    const res = streamSSE(c, async (stream) => {
      const pending: CreatedNotification[] = [];
      let over: Over | null = null;
      let waiting = false;
      let wake: (() => void) | null = null;
      const poke = (): void => {
        const w = wake;
        wake = null;
        w?.();
      };
      // A stream that is not waiting is inside a write: a reader that stopped reading holds it
      // there for good, so the end cuts the stream instead of waiting for the write.
      const finish = (why: Over): void => {
        if (over !== null) return;
        over = why;
        poke();
        if (!waiting && why !== "abort") stream.abort();
      };

      // Subscribe first, read the backlog after (174.4): a row created in between is in both and
      // is sent once.
      const handle = runtime.notifyStreams.open({
        person_id: personId,
        node_id: principal.node_id,
        via: principal.via,
        sink: {
          push(n) {
            if (over !== null) return;
            pending.push(n);
            if (pending.length > UNSENT_FRAMES_MAX) finish("stalled");
            else poke();
          },
          end: finish,
        },
      });
      stream.onAbort(() => finish("abort"));
      const backlog = backlogOf(runtime.streamFrameSource(), personId, lastEventId, runtime.now());
      const inBacklog = new Set(backlog.map((n) => n.id));

      // The credential first, then the frame (174.3); false when the stream is over.
      const send = async (n: CreatedNotification): Promise<boolean> => {
        if (over !== null) return false;
        if (!principal.holds()) {
          finish("credential");
          return false;
        }
        const source = runtime.streamFrameSource();
        // Only a live row of this person (retention may have deleted it since).
        const row = createdOf(source.get("notification", n.id));
        if (!row || row.person_id !== personId) return true;
        const person = source.get("person", personId);
        const locale = frameLocale(
          person?.cls === "editable" ? person.fields.locale : null,
          acceptLanguage,
        );
        const frame = notificationFrame(row, locale, source);
        await stream.write(`id: ${n.id}\nevent: notification\ndata: ${JSON.stringify(frame)}\n\n`);
        return true;
      };

      try {
        await stream.write(`retry: ${STREAM_RETRY_MS}\n\n`);
        for (const n of backlog) if (!(await send(n))) break;
        if (over === null) {
          await stream.write(
            `event: ready\ndata: ${JSON.stringify({ backlog: backlog.length })}\n\n`,
          );
        }
        while (over === null) {
          const next = pending.shift();
          if (next) {
            // Sent with the backlog already.
            if (!inBacklog.has(next.id)) await send(next);
            continue;
          }
          waiting = true;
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
          waiting = false;
          if (timedOut && over === null) {
            if (!principal.holds()) finish("credential");
            else await stream.write(": keep-alive\n\n");
          }
        }
      } catch {
        // The client went away: writing to a cancelled stream throws.
      } finally {
        handle.close();
      }
    });
    // `streamSSE` says `no-cache`; this stream carries one person's data (174.2). Both calls: the
    // response is built already, and a context that holds an earlier response merges its own
    // headers over this one's.
    c.header("Cache-Control", "no-store");
    res.headers.set("Cache-Control", "no-store");
    return res;
  });

  // `{ ids: string[] }` (1–50): the frames this device received, shown or not. Not `read_at`.
  // Always 204: the caller's own ids are recorded, any other is ignored (174.5). Both credentials, header
  // only for the phone token (a refused or gone token answers as the stream does).
  r.post("/api/notify/ack", restoring, gate, credential(false), async (c) => {
    const body = await readJson(c);
    const ids = body?.ids;
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > ACK_IDS_MAX ||
      !ids.every((id) => typeof id === "string" && id !== "" && id.length <= 64)
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    const principal = c.get("principal");
    const store = runtime.authority.store;
    const own = (ids as string[]).filter((id) => {
      const state = store.get("notification", id);
      return state?.cls === "editable" && state.fields.person_id === principal.person_id;
    });
    runtime.notifyStreams.ack(principal.person_id, principal.node_id, own);
    // Contracts §179.1 (b): the relay's jobs remember the ack, with or without a stream open.
    runtime.pushRelay.acked(principal.person_id, principal.node_id, own);
    return c.body(null, 204);
  });

  app.route("/", r);
}
