// Contracts §146: the routes of the LK On bridge. Two families on purpose:
//  - `/api/admin/lk-devices` — a session of role `admin` (each line is in p8's `ADMIN_ENDPOINTS`)
//    makes the link of ONE asset to a device, lists the links and revokes one. The secret leaves the
//    server once, in the `201` of the make route, inside the `lkup://device?…` string the engineer
//    pastes on the device; the list never carries it, nor the hash.
//  - `/api/lk/v1/*` — the device calls LK Up with `Authorization: Bearer lkdev_…`: `hello` binds it,
//    `events` delivers its stops, causes and calls for maintenance, `requests` answers the state of
//    the help requests it made (§149), `machine` answers the machine as LK Up holds it (§193), `files` keeps its PLC program and HMI export as documents of
//    the asset (§152). Sessions and `lkup_` tokens never pass here, and a device
//    secret never passes anywhere else. No answer carries an instruction for the device.
//  - `GET /api/assets/:id/device` — a session reads what the asset's device pushed last (§181): its
//    name, when it was last heard, and the readiness (§181.1) and machine map (§181.2) snapshots,
//    and — when asked with `?stops=` or `?work_order=` — what the machine saw at its stops
//    (§181.3); technicians and up, and viewers. The answer also carries the drawing's part numbers
//    (§189) and the asset's hidden ones;
//  - `POST /api/assets/:id/drawing-parts/hidden` — a manager hides or shows one number (§189.2).

import { timingSafeEqual } from "node:crypto";
import {
  LK_CLOCK_SKEW_MAX_MS,
  LK_CONTRACT,
  LK_DEVICE_ID_RE,
  LK_DEVICE_SECRET_RE,
  LK_EVENT_KINDS,
  LK_FILE_SLOTS,
  LK_READS,
  LK_REQUEST_IDS_MAX,
  LK_ULID_RE,
  type LkClockSkewAnswer,
  type LkEventsAnswer,
  LkEventsEnvelopeSchema,
  LkFileMetaSchema,
  type LkHelloAnswer,
  LkHelloSchema,
} from "@lkup/lk-contract";
import { readsLikeTechnician, roleAt, roleAtLeast } from "@lkup/schema";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { WindowMarks } from "./api-guard.ts";
import { readBodyCapped } from "./blobs.ts";
import { bytesSha256, isL5x, readFileRequest } from "./lk-device-files.ts";
import {
  assetDeviceOf,
  deviceSecretHash,
  hiddenPartsOf,
  LK_DEVICE_NAME_MAX,
  LkDevices,
  type LkLinkRow,
  linkByHash,
  linkById,
  oneLine,
  partKeyOf,
  stopContextsOf,
} from "./lk-devices.ts";
import { machineAnswer, machineEtag } from "./lk-machine.ts";
import { readableAsset } from "./open-reports.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

/** A device request: the body is read with this cap, then `413 too_large`. */
export const LK_BODY_MAX = 256 * 1024;
/** Requests a link may make a minute; the next one is `429 rate_limited`. */
export const LK_LINK_REQUESTS = 60;
export const LK_LINK_WINDOW_MS = 60 * 1000;
/** Refused secrets per address per window; the next try is `429 rate_limited`. */
export const LK_ADDRESS_ATTEMPTS = 20;
export const LK_ADDRESS_WINDOW_MS = 10 * 60 * 1000;
/** Hidden part numbers one asset may hold (contracts §189.2). */
const LK_DRAWING_HIDDEN_MAX = 1_000;

/** Stops one `GET /api/assets/:id/device?stops=` may ask about (contracts §181.3). */
export const LK_STOPS_ASKED_MAX = 50;

export interface LkDeviceRouteOptions {
  /** Overrides `MIN_CLIENT_VERSION` (tests); the same gate as every other admin route (§7). */
  minClientVersion?: string;
  clientIp?: (c: Context) => string | null;
  /** `AppContext.instanceId` and `.fingerprint`: the plant's identity in the `lkup://device` string. */
  instanceId: string;
  fingerprint: string;
}

type DeviceEnv = { Variables: { link: LkLinkRow } };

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

/** The secret of `Authorization: Bearer <secret>`, or null for any other header. */
export function bearerSecret(header: string): string | null {
  return /^Bearer[ \t]+(\S+)$/i.exec(header.trim())?.[1] ?? null;
}

/** Equal hex strings of the same length, compared in constant time. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The Zod message of a refused body, on one line (the error is Zod's; only its issues are read). */
function zodMessage(error: {
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>;
}): string {
  return error.issues
    .map((issue) =>
      issue.path.length > 0
        ? `${issue.path.map(String).join(".")}: ${issue.message}`
        : issue.message,
    )
    .join("; ");
}

type Body = { ok: true; body: Record<string, unknown> } | { ok: false; res: Response };

/** The JSON object of a device request, read with a hard cap before anything is parsed. */
async function readDeviceBody(c: Context): Promise<Body> {
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > LK_BODY_MAX) {
    return { ok: false, res: c.json({ error: "too_large" }, 413) };
  }
  const raw = await readBodyCapped(c.req.raw.body, LK_BODY_MAX);
  if (raw === null) return { ok: false, res: c.json({ error: "too_large" }, 413) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return { ok: false, res: c.json({ error: "bad_request", message: "body is not JSON" }, 400) };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      res: c.json({ error: "bad_request", message: "body is not a JSON object" }, 400),
    };
  }
  return { ok: true, body: parsed };
}

export function registerLkDeviceRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: LkDeviceRouteOptions,
): void {
  const devices = new LkDevices(runtime);
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  // ----- the admin routes (contracts §146.1) -------------------------------------------------

  const admin = new Hono<SyncEnv>();
  const guards: MiddlewareHandler<SyncEnv>[] = [
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
    async (c, next) => {
      if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
      await next();
    },
  ];
  // Both spellings: Hono's `/x/*` also matches `/x`, but the bare path is the documented one.
  admin.use("/api/admin/lk-devices", ...guards);
  admin.use("/api/admin/lk-devices/*", ...guards);

  admin.get("/api/admin/lk-devices", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ devices: devices.summaries() });
  });

  admin.post("/api/admin/lk-devices", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = await readJson(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (
      !body ||
      typeof body.asset_id !== "string" ||
      name.length === 0 ||
      name.length > LK_DEVICE_NAME_MAX
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    const session = c.get("session");
    const made = devices.create({ name, assetId: body.asset_id, by: session.person_id });
    if (!made.ok) return c.json({ error: made.error }, made.status);
    const { row, secret } = made;
    runtime.audit({
      who: session.person_id,
      what: "lk_device_created",
      node: session.node_id,
      ip: ipOf(c),
      detail: { link_id: row.id, asset_id: row.asset_id, name: row.name, hint: row.hint },
    });
    // The address links in messages point at (§32); the request's own origin when the plant has none.
    const base = (runtime.linkUrl() ?? new URL(c.req.url).origin).replace(/\/+$/, "");
    const connect =
      `lkup://device?url=${encodeURIComponent(base)}` +
      `&fp=${encodeURIComponent(opts.fingerprint)}` +
      `&id=${encodeURIComponent(opts.instanceId)}` +
      `&key=${encodeURIComponent(secret)}`;
    return c.json({ device: devices.summaryOf(row), secret, connect }, 201);
  });

  admin.delete("/api/admin/lk-devices/:id", (c) => {
    const id = c.req.param("id");
    const row = linkById(runtime.db, id);
    if (!row) return c.json({ error: "not_found" }, 404);
    const session = c.get("session");
    // A revoked one answers 204 again, without a second audit row.
    if (devices.revoke(id, session.person_id)) {
      runtime.audit({
        who: session.person_id,
        what: "lk_device_revoked",
        node: session.node_id,
        ip: ipOf(c),
        detail: { link_id: id, asset_id: row.asset_id, device_id: row.device_id },
      });
    }
    return c.body(null, 204);
  });

  app.route("/", admin);

  // ----- what the asset's device pushed last (contracts §181) --------------------------------

  // The guards of `/api/assets/:id/open-reports`, then the role: a session of the asset's site that
  // reads like a technician (technicians and up, and viewers; an operator gets 403, as the device
  // hides Diagnose from its operators). Read only; the answer is the stored snapshot, no call to the
  // device is made.
  const assetRoutes = new Hono<SyncEnv>();
  assetRoutes.use(
    "/api/assets/:id/device",
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
  );
  assetRoutes.get("/api/assets/:id/device", (c) => {
    const session = c.get("session");
    const found = readableAsset(runtime, session, c.req.param("id"));
    if (!found) return c.json({ error: "not_found" }, 404);
    const me = sessionActor(session);
    if (!me || !readsLikeTechnician(roleAt(me, found.fields.site_id))) {
      return c.json({ error: "forbidden" }, 403);
    }
    // Contracts §181.3: `?stops=<id>,…` (1–50 ULIDs) and/or `?work_order=<id>` add what the machine saw.
    const stopsParam = c.req.query("stops");
    const workOrderParam = c.req.query("work_order");
    let stops: string[] | null = null;
    if (stopsParam !== undefined) {
      stops = stopsParam.split(",");
      if (stops.length > LK_STOPS_ASKED_MAX || !stops.every((id) => LK_ULID_RE.test(id))) {
        return c.json(
          { error: "bad_request", message: `stops: 1 to ${LK_STOPS_ASKED_MAX} record ids` },
          400,
        );
      }
    }
    if (workOrderParam !== undefined && !LK_ULID_RE.test(workOrderParam)) {
      return c.json({ error: "bad_request", message: "work_order: not a record id" }, 400);
    }
    c.header("Cache-Control", "no-store");
    const answer = assetDeviceOf(runtime.db, found.entity_id);
    if (stops !== null || workOrderParam !== undefined) {
      answer.stops = stopContextsOf(runtime, found.entity_id, {
        stops: stops ?? [],
        workOrder: workOrderParam ?? null,
      });
    }
    return c.json(answer);
  });

  // Contracts §189.2: a manager hides a part number of the machine's drawing from the machine's
  // page, or shows it again. The guards of the GET, then the role manager at the asset's site.
  // Keyed by asset: the number stays hidden after a new drawing or a new device. Server-only rows,
  // no op, no change log.
  assetRoutes.use(
    "/api/assets/:id/drawing-parts/hidden",
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
  );
  assetRoutes.post("/api/assets/:id/drawing-parts/hidden", async (c) => {
    const session = c.get("session");
    const found = readableAsset(runtime, session, c.req.param("id"));
    if (!found) return c.json({ error: "not_found" }, 404);
    const me = sessionActor(session);
    const role = me ? roleAt(me, found.fields.site_id) : null;
    if (!me || !readsLikeTechnician(role) || !roleAtLeast(role, "manager")) {
      return c.json({ error: "forbidden" }, 403);
    }
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return c.json({ error: "bad_request" }, 400);
    }
    const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const key = typeof rec.catalog === "string" ? partKeyOf(rec.catalog) : null;
    if (key === null || key.length > 64 || typeof rec.hidden !== "boolean") {
      return c.json({ error: "bad_request" }, 400);
    }
    const assetId = found.entity_id;
    const hidden = hiddenPartsOf(runtime.db, assetId);
    if (rec.hidden) {
      if (!hidden.includes(key)) {
        if (hidden.length >= LK_DRAWING_HIDDEN_MAX) {
          return c.json({ error: "too_many_hidden" }, 409);
        }
        runtime.db.run(
          `INSERT OR IGNORE INTO lk_drawing_part_hidden (asset_id, part_key, hidden_by, hidden_at)
           VALUES ($asset, $key, $by, $at)`,
          { asset: assetId, key, by: session.person_id, at: runtime.now() },
        );
      }
    } else if (hidden.includes(key)) {
      runtime.db.run(
        "DELETE FROM lk_drawing_part_hidden WHERE asset_id = $asset AND part_key = $key",
        {
          asset: assetId,
          key,
        },
      );
    }
    c.header("Cache-Control", "no-store");
    return c.json({ hidden: hiddenPartsOf(runtime.db, assetId) });
  });
  app.route("/", assetRoutes);

  // ----- the device routes (contracts §146.2–146.5) ------------------------------------------

  const addressLimiter = new RateLimiter({
    attempts: LK_ADDRESS_ATTEMPTS,
    windowMs: LK_ADDRESS_WINDOW_MS,
  });
  const linkLimiter = new RateLimiter({ attempts: LK_LINK_REQUESTS, windowMs: LK_LINK_WINDOW_MS });
  const refusedMarks = new WindowMarks(LK_ADDRESS_WINDOW_MS);
  const unauthorized = (c: Context): Response => c.json({ error: "unauthorized" }, 401);

  const device = new Hono<DeviceEnv>();
  device.use("/api/lk/v1/*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    const header = c.req.header("authorization");
    if (header === undefined || header.trim() === "") return unauthorized(c);
    const now = runtime.now();
    const ip = ipOf(c);
    const secret = bearerSecret(header);
    let row: LkLinkRow | undefined;
    let known: LkLinkRow | undefined;
    let reason: "malformed" | "unknown" | "revoked" = "malformed";
    // A format check before any lookup; then the hash, by the unique index, compared in constant time.
    if (secret !== null && LK_DEVICE_SECRET_RE.test(secret)) {
      const hash = deviceSecretHash(secret);
      const found = linkByHash(runtime.db, hash);
      if (found && sameHash(found.token_hash, hash)) {
        known = found;
        if (found.revoked_at === null) row = found;
        else reason = "revoked";
      } else {
        reason = "unknown";
      }
    }
    if (!row) {
      // Unknown, revoked and malformed are ONE answer; the reason is only in the audit, never the secret.
      const key = ip ?? "unknown";
      const verdict = addressLimiter.check(key, now);
      if (!verdict.allowed) {
        c.header("Retry-After", String(verdict.retryAfterS));
        return c.json({ error: "rate_limited" }, 429);
      }
      addressLimiter.fail(key, now);
      if (refusedMarks.first(key, now)) {
        runtime.audit({
          what: "lk_device_refused",
          ip,
          detail: known ? { reason, link_id: known.id } : { reason },
        });
      }
      return unauthorized(c);
    }
    devices.touch(row.id, now);
    const verdict = linkLimiter.check(row.id, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "rate_limited" }, 429);
    }
    linkLimiter.fail(row.id, now);
    if (!devices.assetOf(row)) return c.json({ error: "asset_gone" }, 410);
    c.set("link", row);
    await next();
  });

  device.post("/api/lk/v1/hello", async (c) => {
    c.header("Cache-Control", "no-store");
    const read = await readDeviceBody(c);
    if (!read.ok) return read.res;
    if (typeof read.body.contract === "string" && read.body.contract !== LK_CONTRACT) {
      return c.json({ error: "contract_unsupported" }, 400);
    }
    const parsed = LkHelloSchema.safeParse(read.body);
    if (!parsed.success) {
      return c.json({ error: "bad_request", message: zodMessage(parsed.error) }, 400);
    }
    const hello = parsed.data;
    // Read again: the body took a turn, and another hello may have bound the link meanwhile.
    const link = linkById(runtime.db, c.get("link").id);
    if (!link || link.revoked_at !== null) return unauthorized(c);
    const asset = devices.assetOf(link);
    if (!asset) return c.json({ error: "asset_gone" }, 410);
    const bound = devices.bind(link, hello);
    if (bound === "mismatch") return c.json({ error: "device_mismatch" }, 409);
    if (bound === "bound") {
      runtime.audit({
        what: "lk_device_bound",
        ip: ipOf(c),
        detail: { link_id: link.id, device_id: hello.device_id, device_name: hello.device_name },
      });
    }
    const siteId = typeof asset.fields.site_id === "string" ? asset.fields.site_id : "";
    const site = runtime.authority.store.get("site", siteId);
    const answer: LkHelloAnswer = {
      link_id: link.id,
      instance_id: opts.instanceId,
      asset: {
        id: asset.entity_id,
        code: typeof asset.fields.code === "string" ? asset.fields.code : null,
        name: typeof asset.fields.name === "string" ? asset.fields.name : "",
      },
      site: {
        id: siteId,
        name:
          site?.cls === "editable" && typeof site.fields.name === "string" ? site.fields.name : "",
      },
      server_time: runtime.now(),
      accepts: [...LK_EVENT_KINDS],
      files: [...LK_FILE_SLOTS],
      reads: [...LK_READS],
    };
    return c.json(answer);
  });

  // A file of the device (contracts §152): `multipart/form-data` with a JSON part `meta` and the
  // bytes in the part `file`; the checks are 152.1's, in its order.
  device.post("/api/lk/v1/files", async (c) => {
    c.header("Cache-Control", "no-store");
    const maxBytes = runtime.maxFileBytes();
    const read = await readFileRequest(c, maxBytes);
    if (!read.ok) return read.res;
    if (typeof read.meta.contract === "string" && read.meta.contract !== LK_CONTRACT) {
      return c.json({ error: "contract_unsupported" }, 400);
    }
    const parsed = LkFileMetaSchema.safeParse(read.meta);
    if (!parsed.success) {
      return c.json({ error: "bad_request", message: zodMessage(parsed.error) }, 400);
    }
    const meta = parsed.data;
    // A name of white space only is no name once it is made one line.
    if (oneLine(meta.file_name) === "") {
      return c.json({ error: "bad_request", message: "file_name: no characters" }, 400);
    }
    const link = linkById(runtime.db, c.get("link").id);
    if (!link || link.revoked_at !== null) return unauthorized(c);
    if (link.device_id === null) return c.json({ error: "hello_first" }, 409);
    if (link.device_id !== meta.device_id) return c.json({ error: "device_mismatch" }, 409);
    const now = runtime.now();
    if (Math.abs(now - meta.sent_at) > LK_CLOCK_SKEW_MAX_MS) {
      const skew: LkClockSkewAnswer = {
        error: "clock_skew",
        server_time: now,
        skew_ms: now - meta.sent_at,
      };
      return c.json(skew, 409);
    }
    if (read.bytes.byteLength !== meta.size || bytesSha256(read.bytes) !== meta.sha256) {
      return c.json({ error: "file_mismatch" }, 400);
    }
    if (meta.slot === "program" && !isL5x(read.bytes)) return c.json({ error: "not_l5x" }, 400);
    const done = await devices.file(link.id, meta, read.bytes, maxBytes);
    if (!done.ok) {
      // The authority refused a write: its own reason, as the restricted uploads answer it.
      if (done.error === "rejected") {
        return c.json(
          done.reason ? { error: done.error, reason: done.reason } : { error: done.error },
          409,
        );
      }
      return c.json({ error: done.error }, done.status);
    }
    return c.json(done.answer);
  });

  device.post("/api/lk/v1/events", async (c) => {
    c.header("Cache-Control", "no-store");
    const read = await readDeviceBody(c);
    if (!read.ok) return read.res;
    if (typeof read.body.contract === "string" && read.body.contract !== LK_CONTRACT) {
      return c.json({ error: "contract_unsupported" }, 400);
    }
    const parsed = LkEventsEnvelopeSchema.safeParse(read.body);
    if (!parsed.success) {
      return c.json({ error: "bad_request", message: zodMessage(parsed.error) }, 400);
    }
    const envelope = parsed.data;
    const link = linkById(runtime.db, c.get("link").id);
    if (!link || link.revoked_at !== null) return unauthorized(c);
    if (link.device_id === null) return c.json({ error: "hello_first" }, 409);
    if (link.device_id !== envelope.device_id) return c.json({ error: "device_mismatch" }, 409);
    // The device's clock: past five minutes its times mean nothing here, and nothing is stored.
    const now = runtime.now();
    if (Math.abs(now - envelope.sent_at) > LK_CLOCK_SKEW_MAX_MS) {
      const skew: LkClockSkewAnswer = {
        error: "clock_skew",
        server_time: now,
        skew_ms: now - envelope.sent_at,
      };
      return c.json(skew, 409);
    }
    const done = await devices.ingest(link.id, envelope);
    if (!done.ok) return c.json({ error: done.error }, done.status);
    const answer: LkEventsAnswer = { server_time: runtime.now(), results: done.results };
    return c.json(answer);
  });

  // The state of the help requests this link made (contracts §149.4): read only, nothing but
  // `last_seen_at` (set by the guard above) is written. Another link's request, a phone's and any
  // id that no accepted `help_request` receipt of this link names are left out of the answer.
  device.get("/api/lk/v1/requests", (c) => {
    c.header("Cache-Control", "no-store");
    const deviceId = c.req.query("device_id") ?? "";
    if (!LK_DEVICE_ID_RE.test(deviceId)) {
      return c.json({ error: "bad_request", message: "device_id: not a device id" }, 400);
    }
    const ids = (c.req.query("ids") ?? "").split(",");
    if (ids.length > LK_REQUEST_IDS_MAX || !ids.every((id) => LK_ULID_RE.test(id))) {
      return c.json(
        { error: "bad_request", message: `ids: 1 to ${LK_REQUEST_IDS_MAX} request ids` },
        400,
      );
    }
    const link = linkById(runtime.db, c.get("link").id);
    if (!link || link.revoked_at !== null) return unauthorized(c);
    if (link.device_id === null) return c.json({ error: "hello_first" }, 409);
    if (link.device_id !== deviceId) return c.json({ error: "device_mismatch" }, 409);
    return c.json(devices.requestsOf(link, ids));
  });

  // The machine as LK Up holds it (contracts §193): read only, nothing but `last_seen_at` (set by
  // the guard above) is written; no person's name, no cost. `If-None-Match` with the last ETag → 304.
  device.get("/api/lk/v1/machine", (c) => {
    c.header("Cache-Control", "no-store");
    const deviceId = c.req.query("device_id") ?? "";
    if (!LK_DEVICE_ID_RE.test(deviceId)) {
      return c.json({ error: "bad_request", message: "device_id: not a device id" }, 400);
    }
    const link = linkById(runtime.db, c.get("link").id);
    if (!link || link.revoked_at !== null) return unauthorized(c);
    if (link.device_id === null) return c.json({ error: "hello_first" }, 409);
    if (link.device_id !== deviceId) return c.json({ error: "device_mismatch" }, 409);
    const base = (runtime.linkUrl() ?? new URL(c.req.url).origin).replace(/\/+$/, "");
    const body = JSON.stringify(
      machineAnswer(runtime.authority.store, link.asset_id, base, runtime.now()),
    );
    const etag = machineEtag(body);
    c.header("ETag", etag);
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    c.header("Content-Type", "application/json; charset=UTF-8");
    return c.body(body, 200);
  });

  app.route("/", device);
}
