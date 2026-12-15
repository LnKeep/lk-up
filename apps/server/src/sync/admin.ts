// Admin endpoints (contracts §2.1): people and invites through instance-signed ops, node revoke,
// journal status, snapshot (`VACUUM INTO`) and restore in process. Session role `admin` only.
// The backup folder and the keys file are in `backup-routes.ts` (contracts §31).

import { ROLES, type Role } from "@lkup/schema";
import { type Context, Hono } from "hono";
import type { AddressBook } from "../addresses.ts";
import { MAX_EXTRA_SANS, type SanEntry } from "../certs.ts";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { DEFAULT_OFFLINE_LIMIT_H } from "../config.ts";
import type { ClientIp } from "./account.ts";
import { normalizeEmail } from "./admin-setup.ts";
import { INVITE_TTL_MS, MAX_INVITE_TTL_MS } from "./auth.ts";
import { mintedBy } from "./person-minted.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/** What `GET /api/admin/server` reports besides the runtime's own state (from `serve.ts`). */
export interface ServerInfoSource {
  version: string;
  fingerprint: string;
  mode: string;
  dataDir: string;
  /** The leaf certificate's SANs: the addresses the server answers on. */
  san: readonly SanEntry[];
  port: number;
  host: string;
  retentionDays: number;
  minClientVersion: string;
  offlineLimitS: number;
  /** Contracts §51: the live SAN set and the Addresses setting; without it `san` is what start saw. */
  addresses?: AddressBook;
}

export interface AdminRouteOptions {
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
  clientIp?: ClientIp;
  /** Settings → Server readout; without it `GET /api/admin/server` is 404. */
  serverInfo?: ServerInfoSource;
}

/** `https://<san>:<port>/` for every SAN, LAN IPv4 first, then names, then loopback. */
export function serverAddresses(san: readonly SanEntry[], port: number): string[] {
  const url = (value: string): string =>
    `https://${value.includes(":") ? `[${value}]` : value}:${port}/`;
  const ips = san.filter(
    (e) => e.type === "ip" && e.value !== "127.0.0.1" && !e.value.includes(":"),
  );
  const names = san.filter((e) => e.type === "dns");
  const rest = san.filter((e) => !ips.includes(e) && !names.includes(e));
  return [...ips, ...names, ...rest].map((e) => url(e.value));
}

export function registerAdminRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: AdminRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();

  r.use("/api/admin/*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  });
  r.use("/api/admin/*", clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION));
  r.use("/api/admin/*", requireSession(runtime));
  r.use("/api/admin/*", async (c, next) => {
    if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
    await next();
  });
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const audit = (
    c: Context,
    what: Parameters<SyncRuntime["audit"]>[0]["what"],
    detail: Record<string, unknown>,
  ) => {
    const session = (c as Context<SyncEnv>).get("session");
    runtime.audit({ who: session.person_id, what, node: session.node_id, ip: ipOf(c), detail });
  };

  r.get("/api/admin/people", (c) => c.json({ people: runtime.listPeople() }));

  // Contracts §127.7: what this person made for others that outlives them (the Remove dialog).
  r.get("/api/admin/people/:id/minted", (c) => {
    const id = c.req.param("id");
    if (!runtime.authority.store.get("person", id))
      return c.json({ error: "person_not_found" }, 404);
    c.header("Cache-Control", "no-store");
    return c.json(mintedBy(runtime, id));
  });

  r.post("/api/admin/people", async (c) => {
    const body = await readJson(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!body || name.length === 0 || name.length > 200 || !isRole(body.role)) {
      return c.json({ error: "invalid" }, 400);
    }
    if (body.site_id !== undefined && typeof body.site_id !== "string") {
      return c.json({ error: "invalid" }, 400);
    }
    // Contracts §18: the optional login of `POST /api/sign-in`; null = none.
    let email: string | undefined;
    if (body.email !== undefined && body.email !== null) {
      const normalized = normalizeEmail(body.email);
      if (normalized === null) return c.json({ error: "invalid" }, 400);
      email = normalized;
    }
    const res = await runtime.createPerson({
      name,
      role: body.role,
      site_id: body.site_id as string | undefined,
      email,
    });
    if ("ok" in res) {
      return c.json(
        res.reason ? { error: res.error, reason: res.reason } : { error: res.error },
        res.status as 400,
      );
    }
    audit(c, "person_created", { person_id: res.person_id, role: body.role });
    return c.json(res, 201);
  });

  r.post("/api/admin/invites", async (c) => {
    const body = await readJson(c);
    if (!body || typeof body.person_id !== "string") return c.json({ error: "invalid" }, 400);
    let ttl = INVITE_TTL_MS;
    if (body.expires_in_s !== undefined) {
      const s = body.expires_in_s;
      if (typeof s !== "number" || !Number.isFinite(s) || s <= 0) {
        return c.json({ error: "invalid" }, 400);
      }
      ttl = Math.min(Math.floor(s * 1000), MAX_INVITE_TTL_MS);
    }
    const person = runtime.authority.store.get("person", body.person_id);
    // The system actor is no person, even where an older database holds a row under its id.
    if (!person || !runtime.livePerson(body.person_id)) {
      return c.json({ error: "person_not_found" }, 404);
    }
    const invite = await runtime.createInvite(
      body.person_id,
      ttl,
      undefined,
      c.get("session").person_id,
    );
    audit(c, "invite_created", { person_id: body.person_id, expires_at: invite.expires_at });
    return c.json(invite, 201);
  });

  r.post("/api/admin/nodes/:node_id/revoke", (c) => {
    const nodeId = c.req.param("node_id");
    if (!runtime.revokeNode(nodeId)) return c.json({ error: "node_not_found" }, 404);
    audit(c, "node_revoked", { node_id: nodeId });
    return c.json({ node_id: nodeId, revoked_at: runtime.now() });
  });

  // Contracts §90: a paired device becomes a station of a site, or an ordinary device again.
  r.post("/api/admin/nodes/:node_id/station", async (c) => {
    const nodeId = c.req.param("node_id");
    const body = await readJson(c);
    if (!body || typeof body.site_id !== "string") return c.json({ error: "invalid" }, 400);
    const res = runtime.makeStation(nodeId, body.site_id, c.get("session").person_id);
    if ("ok" in res) return c.json({ error: res.error }, res.status as 400);
    audit(c, "station_made", { node_id: nodeId, site_id: res.site_id });
    return c.json({ node_id: nodeId, site_id: res.site_id });
  });

  r.delete("/api/admin/nodes/:node_id/station", (c) => {
    const nodeId = c.req.param("node_id");
    if (!runtime.removeStation(nodeId)) return c.json({ error: "not_a_station" }, 404);
    audit(c, "station_removed", { node_id: nodeId });
    return c.body(null, 204);
  });

  // Contracts §10: the device registry with the contact report, and "forget device".
  r.get("/api/admin/nodes", (c) => c.json({ nodes: runtime.listNodes() }));

  r.post("/api/admin/nodes/:node_id/forget", (c) => {
    const res = runtime.forgetNode(c.req.param("node_id"));
    if ("ok" in res) return c.json({ error: res.error }, res.status as 400);
    audit(c, "node_forgotten", { node_id: res.node_id });
    return c.json(res);
  });

  r.get("/api/admin/journal", (c) => c.json(runtime.journal.status(runtime.authority.seq_high)));

  r.post("/api/admin/snapshot", (c) => {
    const snap = runtime.snapshot();
    audit(c, "snapshot", { file: snap.file, seq_high: snap.seq_high });
    return c.json(snap, 201);
  });

  // Plan 5.3 (backups): what Settings → Server lists for "Restore".
  r.get("/api/admin/snapshots", (c) =>
    c.json({ dir: runtime.snapshotDir, snapshots: runtime.listSnapshots() }),
  );

  r.post("/api/admin/restore", async (c) => {
    const body = await readJson(c);
    if (!body || typeof body.file !== "string" || typeof body.journal !== "boolean") {
      return c.json({ error: "invalid" }, 400);
    }
    const res = await runtime.restore({ file: body.file, journal: body.journal });
    if ("ok" in res) {
      audit(c, "restore_failed", { file: body.file, error: res.error });
      return c.json({ error: res.error }, res.status as 400);
    }
    audit(c, "restore", { file: body.file, journal: body.journal, epoch: res.epoch });
    return c.json(res);
  });

  // Settings → Server (plan 5.3, 5.5): version, identity, addresses, journal, data directory.
  const serverReadout = (info: ServerInfoSource): Record<string, unknown> => {
    // Contracts §51: the certificate in use, its extra names and its expiry.
    const live = info.addresses?.readout();
    const san = live?.san ?? info.san;
    return {
      version: info.version,
      instance_id: runtime.instanceId,
      epoch: runtime.epoch,
      fingerprint: info.fingerprint,
      mode: info.mode,
      host: info.host,
      port: info.port,
      addresses: serverAddresses(san, info.port),
      san,
      extra_sans: live?.extra_sans ?? [],
      extra_sans_env: live?.extra_sans_env ?? [],
      extra_sans_invalid: live?.extra_sans_invalid ?? [],
      extra_sans_max: MAX_EXTRA_SANS,
      certificate_not_after: live?.certificate_not_after ?? null,
      certificate_pending: live?.certificate_pending ?? false,
      data_dir: info.dataDir,
      snapshot_dir: runtime.snapshotDir,
      journal: runtime.journal.status(runtime.authority.seq_high),
      seq_high: runtime.authority.seq_high,
      retention_days: info.retentionDays,
      min_client_version: info.minClientVersion,
      offline_limit_s: info.offlineLimitS ?? DEFAULT_OFFLINE_LIMIT_H * 3600,
      // Contracts §25: `off`, `ok` or `error: <reason>`.
      telegram: runtime.telegram.stateLine(),
      // Contracts §42: the email channel the same way.
      email: runtime.email.stateLine(),
      // Contracts §32: the address links use now, and the one the server would pick by itself.
      link_url: runtime.linkUrl(),
      link_url_automatic: runtime.automaticLinkUrl,
      // Contracts §31: on macOS the app makes the copies, and the page says so.
      platform: process.platform,
      backups: runtime.backups.status(),
      // Plan 4.3 item 7: after a restore, what came back and the known gaps; null otherwise.
      recovery: runtime.recoveryStatus(),
    };
  };

  r.get("/api/admin/server", (c) => {
    const info = opts.serverInfo;
    if (!info) return c.json({ error: "not_found" }, 404);
    return c.json(serverReadout(info));
  });

  // Contracts §51: Settings → Server → Addresses. The list is stored in the server's own
  // config.json (never synced); the leaf is reissued when the SAN set changes.
  r.patch("/api/admin/server", async (c) => {
    const info = opts.serverInfo;
    if (!info?.addresses) return c.json({ error: "not_found" }, 404);
    const body = await readJson(c);
    const list = body?.extra_sans;
    if (
      !body ||
      !Array.isArray(list) ||
      !list.every((v) => typeof v === "string" && v.length <= 253)
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    const res = await info.addresses.setExtraSans(list as string[]);
    if (!res.ok) {
      return c.json(
        res.error === "too_many"
          ? { error: "too_many", max: MAX_EXTRA_SANS, invalid: res.invalid }
          : { error: "invalid_address", invalid: res.invalid },
        400,
      );
    }
    audit(c, "addresses_set", { extra_sans: res.readout.extra_sans, reissued: res.reissued });
    return c.json(serverReadout(info));
  });

  app.route("/", r);
}
