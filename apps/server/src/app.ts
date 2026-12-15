// Hono application (plan 5.3): /api/health, CORS, the sync runtime's routes, reserved prefixes,
// static web build. `createApp` is pure so tests drive it through `app.request()`; src/index.ts
// binds it to Bun.serve with TLS and attaches the WebSocket upgrade.
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import type { UpgradeWebSocket } from "hono/ws";
import type { AddressBook } from "./addresses.ts";
import type { SanEntry } from "./certs.ts";
import { MIN_CLIENT_VERSION } from "./client-version.ts";
import { DEFAULT_OFFLINE_LIMIT_H, DEFAULT_RETENTION_DAYS, type Mode } from "./config.ts";
import { renderHealthPage } from "./health-page.ts";
import { createStaticHandler, type WebSource } from "./static.ts";
import { type AccountRouteOptions, registerAccountRoutes } from "./sync/account.ts";
import { registerAdminRoutes, serverAddresses } from "./sync/admin.ts";
import { registerAdminAccountRoutes } from "./sync/admin-account.ts";
import { registerAdminInviteRoutes } from "./sync/admin-invites.ts";
import { orgNameOf, registerAdminSetupRoutes } from "./sync/admin-setup.ts";
import { ApiGuard } from "./sync/api-guard.ts";
import { registerApiTokenRoutes } from "./sync/api-token-routes.ts";
import { registerApiV1 } from "./sync/api-v1.ts";
import { registerAuditTrailRoutes } from "./sync/audit-trail.ts";
import { registerAutomationRoutes } from "./sync/automation-routes.ts";
import { registerBackupRoutes } from "./sync/backup-routes.ts";
import { DEFAULT_BODY_MAX, isFileUploadPath } from "./sync/blobs.ts";
import { registerBoardRoutes } from "./sync/board-routes.ts";
import { registerCalendarRoutes } from "./sync/calendar-routes.ts";
import { registerContractorRoutes } from "./sync/contractor-routes.ts";
import { registerEsignRoutes } from "./sync/esign.ts";
import { registerExportRoutes } from "./sync/export.ts";
import { registerFloorRemarksRoutes } from "./sync/floor-remarks.ts";
import { registerHistoryRoutes } from "./sync/history-routes.ts";
import { registerLkDeviceRoutes } from "./sync/lk-device-routes.ts";
import { registerMcp } from "./sync/mcp.ts";
import { registerNotifyRoutes } from "./sync/notify-routes.ts";
import { registerNotifyStreamRoutes } from "./sync/notify-stream-routes.ts";
import { type OpenReportsRouteOptions, registerOpenReportsRoutes } from "./sync/open-reports.ts";
import { registerPairRequestRoutes } from "./sync/pair-requests.ts";
import { registerPartsSearchRoutes } from "./sync/parts-search-routes.ts";
import { registerPasswordResetRoutes } from "./sync/password-reset.ts";
import { registerPdfRoutes } from "./sync/pdf-routes.ts";
import { RateLimiter } from "./sync/ratelimit.ts";
import { registerReliabilityRoutes } from "./sync/reliability-routes.ts";
import { type ReportRouteOptions, registerReportRoutes } from "./sync/report.ts";
import { registerReportScheduleRoutes } from "./sync/report-schedule-routes.ts";
import { registerRestrictedDocumentRoutes } from "./sync/restricted-documents.ts";
import { registerSyncRoutes } from "./sync/routes.ts";
import type { SyncRuntime } from "./sync/runtime.ts";
import { answerRestoring } from "./sync/second-factor-routes.ts";
import { Restoring } from "./sync/second-factor-store.ts";
import { registerSsoRoutes } from "./sync/sso-routes.ts";
import { registerStationRoutes } from "./sync/station-routes.ts";
import { registerSurveyRoutes } from "./sync/survey-routes.ts";
import { registerWebhookRoutes } from "./sync/webhook-routes.ts";
import { selfListenerOf } from "./sync/webhook-url.ts";
import { buildTrustProfile, TRUST_PROFILE_FILE, TRUST_PROFILE_MIME } from "./trust-profile.ts";

export const PRODUCT_NAME = "LineKeeper Up";

export interface AppContext {
  version: string;
  schemaVersion: number;
  instanceId: string;
  /** Current epoch; a function because a restore changes it at runtime. */
  epoch: () => string;
  /** `sha256:<base64>` of the CA SubjectPublicKeyInfo. */
  fingerprint: string;
  mode: Mode;
  web: WebSource | null;
  /** PEM of the local CA certificate, served by `GET /api/trust/ca.crt` for the `/trust` page (plan 5.3). */
  caCertPem?: string;
  /** Unix ms of the start, for the uptime of `/health` (contracts §51). */
  startedAt?: number;
  /** This machine's name: the profile's display name when the plant has no name yet. */
  hostname?: string;
  /** The sync runtime; without it `/sync/*`, `/blobs/*`, `/api/pair`, `/api/session`, `/api/admin/*` are 404. */
  sync?: SyncRuntime;
  /** Bun's WebSocket upgrade for `GET /sync/ws`; absent under Node (tests). */
  upgradeWebSocket?: UpgradeWebSocket;
  /** SSE keep-alive period (tests shorten it). */
  sseKeepAliveMs?: number;
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
  /** `offline_limit_s` handed out by `/api/pair` and `/api/session` (contracts §9); default 72 h. */
  offlineLimitS?: number;
  /** The peer address of a request for the audit log (plan 5.5); absent under `app.request()`. */
  clientIp?: (c: Context) => string | null;
  /** What `GET /api/admin/server` reports: addresses, data dir, port (plan 5.3, 5.5). */
  serverInfo?: {
    dataDir: string;
    san: readonly SanEntry[];
    port: number;
    host: string;
    retentionDays?: number;
    /** Contracts §51: the live address state and the Addresses setting; absent = `san` only. */
    addresses?: AddressBook;
  };
  /** Injected by tests: the ids a filtered REST list page walks at most (contracts §123.5 (d)); default the real figure. */
  listScanMax?: number;
  /** Injected by tests (`AccountRouteOptions.limiter`). */
  signInLimiter?: AccountRouteOptions["limiter"];
  /** Injected by tests (`ReportRouteOptions.limiter`): the anonymous report limit (contracts §22). */
  reportLimiter?: ReportRouteOptions["limiter"];
  /** Injected by tests: the limit of the operator's "I see it too" (contracts §39). */
  openReportsLimiter?: OpenReportsRouteOptions["limiter"];
}

/** Exact shape of `GET /api/health` (phase 0 contract + phase 1 journal readout). Key order is part of the contract. */
export interface HealthResponse {
  version: string;
  schema_v: number;
  instance_id: string;
  epoch: string;
  fingerprint: string;
  mode: Mode;
  seq_high: number;
  journal_exported_seq: number;
  /** Unix ms of the last confirmed export, or null. */
  journal_exported_at: number | null;
  /** The retention floor: the highest pruned `server_seq` of the epoch, 0 = none (contracts §11). */
  log_floor_seq: number;
  /** Oldest client version the server accepts (contracts §7). Always the last key. */
  min_client_version: string;
}

/**
 * Origins the apps run from (contracts §2): Capacitor shells, `https://localhost`, and any port on
 * `http://localhost` / `http://127.0.0.1` for Vite dev servers.
 */
export const CORS_ORIGIN =
  /^(capacitor|ionic):\/\/localhost$|^https:\/\/localhost(:\d+)?$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * Request headers the app sends (tails §7 `X-Lkup-Client`, contracts §10 `X-Lkup-Unsynced`,
 * §175 `Last-Event-ID` on a reconnect of the notification stream) and
 * response headers it reads (§8 `X-Server-Time`, `Retry-After` on 429, the file name of a
 * download: §31 the keys file, §30 the exports).
 */
export const CORS_ALLOW_HEADERS = [
  "Authorization",
  "Content-Type",
  "X-Lkup-Client",
  "X-Lkup-Unsynced",
  "Last-Event-ID",
];
export const CORS_EXPOSE_HEADERS = ["X-Server-Time", "Retry-After", "Content-Disposition"];

export function createApp(ctx: AppContext): Hono {
  const app = new Hono();

  // Plan 5.2: clients correct their clocks from X-Server-Time on every response.
  app.use(async (c, next) => {
    await next();
    c.header("X-Server-Time", String(Date.now()));
  });

  app.use(
    "*",
    cors({
      origin: (origin) => (CORS_ORIGIN.test(origin) ? origin : null),
      // The phone app's bundle is another origin, so every header it sends must be listed: a missing
      // one fails the preflight and the WebView drops the request before it leaves the phone.
      allowHeaders: CORS_ALLOW_HEADERS,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      exposeHeaders: CORS_EXPOSE_HEADERS,
      maxAge: 600,
    }),
  );

  // Contracts §74.1: Bun allows 200 MB + 1 MiB now (one restricted upload of the cap); a declared
  // body above the old 128 MiB is still refused everywhere else, before any route reads it.
  app.use(async (c, next) => {
    const declared = Number(c.req.header("content-length") ?? "0");
    if (
      Number.isFinite(declared) &&
      declared > DEFAULT_BODY_MAX &&
      !isFileUploadPath(c.req.method, c.req.path)
    ) {
      return c.json({ error: "too_large" }, 413);
    }
    await next();
  });

  const minClientVersion = ctx.minClientVersion ?? MIN_CLIENT_VERSION;

  app.get("/api/health", (c) => {
    const sync = ctx.sync;
    const journal = sync?.journal;
    const body: HealthResponse = {
      version: ctx.version,
      schema_v: ctx.schemaVersion,
      instance_id: ctx.instanceId,
      epoch: ctx.epoch(),
      fingerprint: ctx.fingerprint,
      mode: ctx.mode,
      seq_high: sync?.authority.seq_high ?? 0,
      journal_exported_seq: journal?.exportedSeq ?? 0,
      journal_exported_at: journal?.exportedAt ?? null,
      log_floor_seq: sync?.authority.floor_seq ?? 0,
      min_client_version: minClientVersion,
    };
    c.header("Cache-Control", "no-store");
    return c.json(body);
  });

  // Contracts §51: the health page for a plant's IT — no sign-in, no SPA, no personal data.
  app.get("/health", (c) => {
    const sync = ctx.sync;
    const journal = sync?.journal;
    const addresses = ctx.serverInfo?.addresses?.readout();
    let lastSnapshotAt: number | null = null;
    try {
      lastSnapshotAt = sync?.backups.status().last_snapshot_at ?? null;
    } catch {
      lastSnapshotAt = null;
    }
    const html = renderHealthPage({
      product: PRODUCT_NAME,
      version: ctx.version,
      mode: ctx.mode,
      instance_id: ctx.instanceId,
      epoch: ctx.epoch(),
      fingerprint: ctx.fingerprint,
      addresses: addresses?.san ?? ctx.serverInfo?.san ?? [],
      port: ctx.serverInfo?.port ?? null,
      certificate_not_after: addresses?.certificate_not_after ?? null,
      seq_high: sync?.authority.seq_high ?? 0,
      journal_exported_seq: journal?.exportedSeq ?? 0,
      journal_exported_at: journal?.exportedAt ?? null,
      started_at: ctx.startedAt ?? null,
      last_snapshot_at: lastSnapshotAt,
      min_client_version: minClientVersion,
      now: Date.now(),
    });
    c.header("Cache-Control", "no-store");
    c.header("X-Robots-Tag", "noindex");
    return c.html(html);
  });

  // Plan 5.3: browsers and PCs install the CA root from the /trust page; phones pin the SPKI instead.
  app.get("/api/trust/ca.crt", (c) => {
    if (ctx.caCertPem === undefined) {
      return c.json({ error: "not_found" }, 404);
    }
    c.header("Content-Type", "application/x-x509-ca-cert");
    c.header("Content-Disposition", 'attachment; filename="lkup-ca.crt"');
    c.header("Cache-Control", "no-cache");
    return c.body(ctx.caCertPem);
  });

  // Contracts §51: the same PEM under a `.pem` name (Firefox, Linux, `trust anchor`).
  app.get("/api/trust/ca.pem", (c) => {
    if (ctx.caCertPem === undefined) {
      return c.json({ error: "not_found" }, 404);
    }
    c.header("Content-Type", "application/x-pem-file");
    c.header("Content-Disposition", 'attachment; filename="lkup-ca.pem"');
    c.header("Cache-Control", "no-cache");
    return c.body(ctx.caCertPem);
  });

  // Contracts §51: an unsigned Apple configuration profile for iPhone, iPad and Mac.
  app.get(`/api/trust/${TRUST_PROFILE_FILE}`, (c) => {
    if (ctx.caCertPem === undefined) {
      return c.json({ error: "not_found" }, 404);
    }
    const plant = (ctx.sync ? orgNameOf(ctx.sync) : null) ?? ctx.hostname ?? ctx.instanceId;
    const profile = buildTrustProfile({
      caPem: ctx.caCertPem,
      instanceId: ctx.instanceId,
      displayName: `${PRODUCT_NAME} — ${plant}`,
    });
    c.header("Content-Type", TRUST_PROFILE_MIME);
    c.header("Content-Disposition", `attachment; filename="${TRUST_PROFILE_FILE}"`);
    c.header("Cache-Control", "no-cache");
    return c.body(profile);
  });

  if (ctx.sync) {
    const offlineLimitS = ctx.offlineLimitS ?? DEFAULT_OFFLINE_LIMIT_H * 3600;
    // Contracts §115.5: the REST API v1 for programs (a bearer token, no session, no client version
    // gate). First, so the restoring check and the errors of the sync routes never answer for it.
    // Contracts §123.4: ONE guard for REST and MCP — a token has one budget across both.
    const guard = new ApiGuard(ctx.sync, { clientIp: ctx.clientIp });
    const v1 = registerApiV1(app, ctx.sync, {
      clientIp: ctx.clientIp,
      version: ctx.version,
      guard,
      scanMax: ctx.listScanMax,
    });
    // Contracts §123.1: the MCP endpoint, right after the REST API (tools are REST calls in-process).
    // §123.3 step 3: the origins it accepts are the server's own — the names of the certificate (the
    // live address book, else the ones the server started with) and the listening port.
    const ownOrigins = (): ReadonlySet<string> => {
      const info = ctx.serverInfo;
      if (!info) return new Set();
      const san = info.addresses?.readout().san ?? info.san;
      return new Set(serverAddresses(san, info.port).map((address) => new URL(address).origin));
    };
    registerMcp(app, ctx.sync, { guard, v1, version: ctx.version, ownOrigins });
    // Contracts §120.10–120.11: single sign-on. Before the sync routes, whose `restoring` guard would
    // answer the callback with a JSON 503 where the browser needs the `303` to `#error=unavailable`;
    // every other SSO route carries its own gates. The own listener the issuer check refuses is the
    // live one (the certificate's names change in Settings → Server → Addresses).
    const liveSan = () => ctx.serverInfo?.addresses?.readout().san ?? ctx.serverInfo?.san ?? [];
    ctx.sync.sso.setSelf(() =>
      selfListenerOf(ctx.serverInfo ? { port: ctx.serverInfo.port, san: liveSan() } : undefined),
    );
    // Contracts §120.8, §121.7: ONE limiter of one's own proofs (5 wrong per 5 minutes per session) for
    // the factor routes, the password change and SSO's link/start — no second guessing channel.
    const selfLimiter = new RateLimiter();
    registerSsoRoutes(app, ctx.sync, {
      fingerprint: ctx.fingerprint,
      minClientVersion,
      offlineLimitS,
      clientIp: ctx.clientIp,
      selfLimiter,
      certificateHosts: () => liveSan().map((entry) => entry.value),
    });
    registerSyncRoutes(app, ctx.sync, {
      upgradeWebSocket: ctx.upgradeWebSocket,
      sseKeepAliveMs: ctx.sseKeepAliveMs,
      fingerprint: ctx.fingerprint,
      minClientVersion,
      offlineLimitS,
      clientIp: ctx.clientIp,
    });
    registerAccountRoutes(app, ctx.sync, {
      fingerprint: ctx.fingerprint,
      minClientVersion,
      offlineLimitS,
      clientIp: ctx.clientIp,
      limiter: ctx.signInLimiter,
      selfLimiter,
      // Contracts §121.8: the passkey address is chosen among the certificate's own names, live.
      serverAddress: () =>
        ctx.serverInfo ? { port: ctx.serverInfo.port, san: liveSan() } : undefined,
    });
    registerAdminRoutes(app, ctx.sync, {
      minClientVersion,
      clientIp: ctx.clientIp,
      serverInfo: ctx.serverInfo
        ? {
            version: ctx.version,
            fingerprint: ctx.fingerprint,
            mode: ctx.mode,
            dataDir: ctx.serverInfo.dataDir,
            san: ctx.serverInfo.san,
            port: ctx.serverInfo.port,
            host: ctx.serverInfo.host,
            retentionDays: ctx.serverInfo.retentionDays ?? DEFAULT_RETENTION_DAYS,
            minClientVersion,
            offlineLimitS,
            addresses: ctx.serverInfo.addresses,
          }
        : undefined,
    });
    registerAdminInviteRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §115.4: API tokens — make, list, revoke (admins; the secret is shown once).
    registerApiTokenRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §146: the LK On bridge — an admin links a device to one asset (secret shown once), and
    // the device calls `/api/lk/v1/*` with it to push its stops.
    registerLkDeviceRoutes(app, ctx.sync, {
      minClientVersion,
      clientIp: ctx.clientIp,
      instanceId: ctx.instanceId,
      fingerprint: ctx.fingerprint,
    });
    // Contracts §160: the wall boards — an admin makes one for a site (the address with its token shown
    // once), and the screen calls `/api/board/data` with it, no session.
    registerBoardRoutes(app, ctx.sync, {
      minClientVersion,
      clientIp: ctx.clientIp,
      version: ctx.version,
    });
    // Contracts §26: a device asks for access without an invite; an administrator approves it.
    registerPairRequestRoutes(app, ctx.sync, {
      fingerprint: ctx.fingerprint,
      minClientVersion,
      offlineLimitS,
      clientIp: ctx.clientIp,
    });
    registerAdminSetupRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §90: a shared station — signed requests before sign-in, PIN sessions after.
    registerStationRoutes(app, ctx.sync, {
      fingerprint: ctx.fingerprint,
      minClientVersion,
      offlineLimitS,
      clientIp: ctx.clientIp,
    });
    // Contracts §31: the folder of the full copies and the keys file.
    registerBackupRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    registerAdminAccountRoutes(app, ctx.sync, {
      minClientVersion,
      offlineLimitS,
      clientIp: ctx.clientIp,
    });
    // Contracts §25: the Telegram bot (admin) and everyone's own Telegram link and switches.
    registerNotifyRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §174: the notification stream for phones, beside the sync feed (which stays as it is);
    // a phone token goes through the same `guard` as REST and MCP (one budget, one address limit).
    registerNotifyStreamRoutes(app, ctx.sync, {
      guard,
      minClientVersion,
      sseKeepAliveMs: ctx.sseKeepAliveMs,
    });
    // Contracts §158: a person's calendar link (session routes) and the feed it opens
    // (`/api/calendar/<token>.ics`, no session; the token gate is the API's own `guard`).
    registerCalendarRoutes(app, ctx.sync, { guard, minClientVersion, clientIp: ctx.clientIp });
    // Contracts §116.13: the outgoing webhooks (admin); the server's own listener is no target.
    registerWebhookRoutes(app, ctx.sync, {
      minClientVersion,
      clientIp: ctx.clientIp,
      self: selfListenerOf(ctx.serverInfo),
    });
    // Contracts §30: CSV and JSON exports (managers and up; everything.json for admins).
    registerExportRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §108.5, §108.7: the password at signing, the audit trail export (admins).
    registerEsignRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    registerAuditTrailRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §66: the work order PDF, the batch zip and the `/report` poster (session header).
    registerPdfRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §50: restricted documents — read online by technicians and up, kept by the admin.
    registerRestrictedDocumentRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §91.3: saved reports mailed on a schedule (managers and admins).
    registerReportScheduleRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §119.18: automation rules, their run log and «Try on a record» (managers and admins).
    registerAutomationRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §55: the server's reliability figures and a manager's choice of a stop's time.
    registerReliabilityRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §72.5: the parts search over the in-memory FTS5 index (technicians and up, viewers).
    registerPartsSearchRoutes(app, ctx.sync, { minClientVersion });
    // Contracts §117: the history of a record from the durable change log (session, online).
    registerHistoryRoutes(app, ctx.sync, { minClientVersion });
    // Contracts §99: the contractor links — managers' routes (session) and the public page's
    // routes (`/api/contractor/:token…`, no session and no client version gate).
    registerContractorRoutes(app, ctx.sync, { minClientVersion, clientIp: ctx.clientIp });
    // Contracts §107.4: the requester's survey link (`/api/survey/:token`), no session and no
    // client version gate.
    registerSurveyRoutes(app, ctx.sync, { clientIp: ctx.clientIp });
    // Contracts §22: the public `/report` page, no session and no client version gate.
    registerReportRoutes(app, ctx.sync, { clientIp: ctx.clientIp, limiter: ctx.reportLimiter });
    // Contracts §65.1: "Forgot password?" by email — public, no session and no client version gate.
    registerPasswordResetRoutes(app, ctx.sync, { clientIp: ctx.clientIp });
    // Contracts §169.2: the floor-only remarks as numbers, for the managers who cannot read them.
    registerFloorRemarksRoutes(app, ctx.sync, { minClientVersion });
    // Contracts §39: the operator's count of open reports on a machine and "I see it too".
    registerOpenReportsRoutes(app, ctx.sync, {
      minClientVersion,
      clientIp: ctx.clientIp,
      limiter: ctx.openReportsLimiter,
    });
  }

  // Reserved prefixes never fall through to the SPA. `/sync` itself (no path after it) is the
  // web app's sync screen, so only `/sync/<something>` is reserved.
  app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
  app.all("/sync/:rest{.+}", (c) => c.json({ error: "not_found" }, 404));
  app.all("/blobs/*", (c) => c.json({ error: "not_found" }, 404));
  // Contracts §123.3: OAuth discovery is reserved. An MCP client that probes it after a 401 must get
  // a 404, not the web app's index.html (the static handler answers every path without an extension).
  for (const name of [
    "oauth-protected-resource",
    "oauth-authorization-server",
    "openid-configuration",
  ]) {
    app.all(`/.well-known/${name}`, (c) => c.json({ error: "not_found" }, 404));
    app.all(`/.well-known/${name}/*`, (c) => c.json({ error: "not_found" }, 404));
  }

  app.on(["GET", "HEAD"], "/*", createStaticHandler(ctx.web));

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    // Contracts §128.1: a write of an access fact refused because a restore runs (`Restoring`).
    if (err instanceof Restoring) return answerRestoring(err, c);
    console.error(`[lkup] unhandled error on ${c.req.method} ${c.req.path}:`, err);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
