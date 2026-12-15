// Station endpoints (contracts §90). Before sign-in the station signs its requests with its node
// key (`@lkup/sync` station requests, no session): `hello` and `sign-in`. After a PIN sign-in it
// holds an ordinary bearer token of a station session: `touch` restarts the idle clock on input,
// `sign-out` ends the session with its reason. Every sign-in, refusal, limit and sign-out is
// audited with the person and the station's node — «who pressed».

import { type Context, Hono } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { DEFAULT_OFFLINE_LIMIT_H } from "../config.ts";
import type { ClientIp } from "./account.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

export interface StationRouteOptions {
  fingerprint?: string;
  minClientVersion?: string;
  offlineLimitS?: number;
  clientIp?: ClientIp;
}

async function readBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

export function registerStationRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: StationRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  const offlineLimitS = opts.offlineLimitS ?? DEFAULT_OFFLINE_LIMIT_H * 3600;
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  r.use("/api/station/*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  });

  r.post("/api/station/hello", gate, async (c) => {
    const res = await runtime.stationHello(await readBody(c));
    if ("ok" in res) return c.json({ error: res.error }, res.status as 400);
    return c.json(res);
  });

  r.post("/api/station/sign-in", gate, async (c) => {
    const ip = ipOf(c);
    const res = await runtime.stationSignIn(await readBody(c));
    if ("ok" in res) {
      if (res.error === "too_many_attempts") {
        runtime.audit({
          who: res.person_id ?? null,
          what: "station_rate_limited",
          node: res.node_id ?? null,
          ip,
        });
        c.header("Retry-After", String(res.retry_after_s ?? 1));
        return c.json({ error: res.error, retry_after_s: res.retry_after_s ?? 1 }, 429);
      }
      if (res.error === "bad_pin") {
        runtime.audit({
          what: "station_sign_in_failed",
          node: res.node_id ?? null,
          ip,
          detail: { person_id: res.person_id ?? null, reason: res.reason ?? res.error },
        });
      }
      return c.json({ error: res.error }, res.status as 400);
    }
    const { ended, station, ...session } = res;
    for (const personId of ended) {
      runtime.audit({
        who: personId,
        what: "station_sign_out",
        node: session.node_id,
        ip,
        detail: { reason: "replaced", site_id: station.site_id },
      });
    }
    runtime.audit({
      who: session.person_id,
      what: "station_sign_in",
      node: session.node_id,
      ip,
      detail: { site_id: station.site_id, method: "pin", mode: station.mode },
    });
    return c.json({
      ...session,
      station,
      instance_id: runtime.instanceId,
      epoch: runtime.epoch,
      fingerprint: opts.fingerprint ?? null,
      offline_limit_s: offlineLimitS,
    });
  });

  r.post("/api/station/touch", gate, requireSession(runtime), (c) => {
    const session = c.get("session");
    if (!session.station) return c.json({ error: "not_a_station" }, 403);
    runtime.touchStation(session);
    return c.body(null, 204);
  });

  r.post("/api/station/sign-out", gate, requireSession(runtime), async (c) => {
    const session = c.get("session");
    if (!session.station) return c.json({ error: "not_a_station" }, 403);
    const body = await readBody(c);
    const asked =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>).reason : null;
    const reason = asked === "idle" ? "idle" : "button";
    runtime.signOut(session.session_id);
    runtime.audit({
      who: session.person_id,
      what: "station_sign_out",
      node: session.node_id,
      ip: ipOf(c),
      detail: { reason, site_id: session.station.site_id },
    });
    return c.body(null, 204);
  });

  app.route("/", r);
}
