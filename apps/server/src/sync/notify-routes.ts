// Notification endpoints (contracts §25, §42). In the app notifications are ordinary synced rows;
// what needs the server are the channels:
// - the administrator's bot token (Settings → Notifications): `GET | POST | DELETE
//   /api/admin/telegram`; the token is checked with `getMe`, kept in `server_secret` and never
//   returned;
// - the administrator's SMTP settings (the same page): `GET | PUT | DELETE /api/admin/email` (the
//   password is kept in `server_secret` and never returned; the page sees "set") and
//   `POST /api/admin/email/test` (a test message to the administrator's own address, awaited);
// - every person's own channels (Settings → My notifications): `GET /api/session/notifications`
//   (the bot and email states, the link, the switches per kind and channel, and — contracts §174.5 —
//   the person's devices connected to `GET /api/notify/stream`), `POST …/telegram` (a
//   one-time link code and the `t.me` link, 15 minutes), `DELETE …/telegram` (unlink),
//   `PUT …/prefs` (the switches of one channel);
// - contracts §174.1 (c): `POST | DELETE /api/session/notifications/phone-token` — the app mints the
//   token of scope `notify` its device's background service reads `GET /api/notify/stream` with (shown
//   once; one per device, a new one revokes the older) and revokes it on sign-out;
// - contracts §179: `POST | DELETE /api/session/push-device` — the app registers its APNs token (and
//   removes it on sign-out) so that the server can hand a notification to the push relay when the
//   phone is away from the plant; `GET | POST | DELETE /api/admin/push-relay` (admin) — the relay's
//   address and key (kept in `server_secret`, the key never returned) — and `POST …/test`, the
//   card's «Test» (the relay's `/health` and key check, awaited);
// - contracts §92: `POST /api/admin/mail-templates/preview` (admin) — the message a kind would be
//   mailed as under the template being edited, for sample data; the template itself is saved as
//   `org.settings.mail_templates` through sync like every organization setting.
// Same gates as the other session and admin routes: `503 restoring`, the client version gate,
// a live session; the admin routes need the role `admin`.

import {
  isMailTemplateLocale,
  MAIL_INTRO_MAX,
  MAIL_SUBJECT_MAX,
  NOTIFICATION_KINDS,
  NOTIFY_SCOPE,
  type NotificationKind,
} from "@lkup/schema";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { PHONE_TOKEN_NAME, phoneTokensOf } from "./api-tokens.ts";
import { checkSmtpSettings, isEmailAddress, type SmtpSecurity } from "./email.ts";
import { previewMail } from "./mail-templates.ts";
import {
  checkPushRegistration,
  checkRelayUrl,
  type MyPushState,
  relayKeyId,
} from "./push-relay.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { isBotToken } from "./telegram.ts";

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

function isKind(value: string): value is NotificationKind {
  return (NOTIFICATION_KINDS as readonly string[]).includes(value);
}

/** New phone tokens per person in the window, then `429 rate_limited` (each one replaces the last). */
export const PHONE_TOKEN_ISSUES = 5;
export const PHONE_TOKEN_ISSUE_WINDOW_MS = 10 * 60 * 1000;

/** Push registrations per person in the window, then `429 rate_limited` (contracts §179.2). */
export const PUSH_REGISTRATIONS = 10;
export const PUSH_REGISTRATION_WINDOW_MS = 10 * 60 * 1000;

export interface NotifyRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
  /** Injected in tests. */
  phoneTokenIssues?: RateLimiter;
  pushRegistrations?: RateLimiter;
}

/** `GET /api/session/notifications`. */
export interface MyNotificationSettings {
  telegram: {
    state: "off" | "ok" | "error";
    bot_username: string | null;
    /** A working link: the chat is private (contracts §162.2). */
    linked: boolean;
    linked_at: number | null;
    /** Contracts §162.3: the link names a group, nothing is sent there; the person connects again. */
    needs_reconnect: boolean;
  };
  /** The Telegram switches (the name predates the email channel). */
  prefs: Record<NotificationKind, boolean>;
  /** Contracts §42: the email channel's state and where this person's mail would go. */
  email: {
    state: "off" | "ok" | "error";
    /** The person's address (`person.email`), or null: without one nothing is mailed. */
    address: string | null;
  };
  email_prefs: Record<NotificationKind, boolean>;
  /**
   * Contracts §174.5: this person's devices connected to the notification stream now — what
   * Settings → My notifications will say about the phone (`via`: the open app or the background
   * service; `since` in ms). Their own devices only; an older web ignores the field.
   */
  streams: Array<{ node_id: string; label: string | null; via: "app" | "service"; since: number }>;
  /**
   * Contracts §179.2: the push relay (`off` until an administrator sets one, `error` when it refused
   * the key) and this device's registration with it, or null — this device only. An older web
   * ignores the field.
   */
  push: MyPushState;
}

/** `GET /api/admin/email` (contracts §42): the settings without the password, the last send and error. */
export interface EmailAdminView {
  state: "off" | "ok" | "error";
  reason: string | null;
  host: string | null;
  port: number | null;
  security: SmtpSecurity | null;
  user: string | null;
  has_password: boolean;
  from_address: string | null;
  from_name: string | null;
  last_sent_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  queued: number;
  dropped: number;
}

export function registerNotifyRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: NotifyRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const session: MiddlewareHandler<SyncEnv>[] = [
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
  ];
  const admin: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
    await next();
  };
  r.use("/api/admin/telegram", ...session, admin);
  r.use("/api/admin/push-relay", ...session, admin);
  r.use("/api/admin/push-relay/*", ...session, admin);
  r.use("/api/admin/email", ...session, admin);
  r.use("/api/admin/email/*", ...session, admin);
  r.use("/api/admin/mail-templates/*", ...session, admin);
  r.use("/api/session/notifications", ...session);
  r.use("/api/session/notifications/*", ...session);
  r.use("/api/session/push-device", ...session);
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const phoneTokenIssues =
    opts.phoneTokenIssues ??
    new RateLimiter({ attempts: PHONE_TOKEN_ISSUES, windowMs: PHONE_TOKEN_ISSUE_WINDOW_MS });
  const pushRegistrations =
    opts.pushRegistrations ??
    new RateLimiter({ attempts: PUSH_REGISTRATIONS, windowMs: PUSH_REGISTRATION_WINDOW_MS });
  const telegram = runtime.telegram;
  const email = runtime.email;
  const pushRelay = runtime.pushRelay;

  // ----- the administrator's bot -----

  const adminView = () => {
    const status = telegram.status();
    return {
      state: status.state,
      reason: status.state === "error" ? status.reason : null,
      bot_username: status.bot_username,
      linked: telegram.linkedCount(),
    };
  };

  r.get("/api/admin/telegram", (c) => c.json(adminView()));

  r.post("/api/admin/telegram", async (c) => {
    const body = await readJson(c);
    if (!body || !isBotToken(body.token)) return c.json({ error: "invalid" }, 400);
    const res = await telegram.setToken(body.token);
    if (!res.ok) {
      return res.error === "rejected"
        ? c.json({ error: "telegram_token_rejected" }, 400)
        : c.json({ error: "telegram_unreachable" }, 502);
    }
    const s = c.get("session");
    runtime.audit({
      who: s.person_id,
      what: "telegram_token_set",
      node: s.node_id,
      ip: ipOf(c),
      detail: { bot_username: res.bot_username },
    });
    return c.json(adminView());
  });

  r.delete("/api/admin/telegram", (c) => {
    telegram.clearToken();
    const s = c.get("session");
    runtime.audit({
      who: s.person_id,
      what: "telegram_token_cleared",
      node: s.node_id,
      ip: ipOf(c),
      detail: null,
    });
    return c.body(null, 204);
  });

  // ----- the administrator's push relay (contracts §179.3) -----

  // `{ state, url, key_id, error, last_ok_at, devices }`: never the key.
  r.get("/api/admin/push-relay", (c) => c.json(pushRelay.view()));

  // `{ url, key }`: checked with `GET <url>/v1/check` before anything is kept.
  r.post("/api/admin/push-relay", async (c) => {
    const body = await readJson(c);
    const url = checkRelayUrl(body?.url);
    const key = body?.key;
    const kid = relayKeyId(key);
    if (!url.ok || !kid || typeof key !== "string") return c.json({ error: "invalid" }, 400);
    const verdict = await pushRelay.check(url.url, key);
    if (verdict === "rejected") return c.json({ error: "relay_key_rejected" }, 400);
    if (verdict === "unreachable") return c.json({ error: "relay_unreachable" }, 502);
    pushRelay.save(url.url, key);
    const s = c.get("session");
    runtime.audit({
      who: s.person_id,
      what: "push_relay_set",
      node: s.node_id,
      ip: ipOf(c),
      detail: { host: url.host, key_id: kid },
    });
    return c.json(pushRelay.view());
  });

  // «Test» (7c): the set relay's `/health` and `/v1/check`; the answer never carries the key.
  r.post("/api/admin/push-relay/test", async (c) => {
    const res = await pushRelay.test();
    if (res.ok) return c.json({ ok: true, platforms: res.platforms });
    if (res.error === "relay_off") return c.json({ error: "relay_off" }, 409);
    if (res.error === "relay_key_rejected") return c.json({ error: "relay_key_rejected" }, 400);
    return c.json({ error: "relay_unreachable" }, 502);
  });

  r.delete("/api/admin/push-relay", (c) => {
    pushRelay.clear();
    const s = c.get("session");
    runtime.audit({
      who: s.person_id,
      what: "push_relay_cleared",
      node: s.node_id,
      ip: ipOf(c),
      detail: null,
    });
    return c.body(null, 204);
  });

  // ----- the administrator's SMTP server (contracts §42) -----

  const emailView = (): EmailAdminView => email.adminView();

  r.get("/api/admin/email", (c) => c.json(emailView()));

  r.put("/api/admin/email", async (c) => {
    const body = await readJson(c);
    const checked = checkSmtpSettings(body);
    if (!checked.ok) return c.json({ error: "invalid", detail: checked.field }, 400);
    const saved = email.saveSettings(checked.settings);
    const s = c.get("session");
    runtime.audit({
      who: s.person_id,
      what: "email_settings_set",
      node: s.node_id,
      ip: ipOf(c),
      detail: {
        host: saved.host,
        port: saved.port,
        security: saved.security,
        user: saved.user,
        from_address: saved.from_address,
      },
    });
    return c.json(emailView());
  });

  r.delete("/api/admin/email", (c) => {
    email.clearSettings();
    const s = c.get("session");
    runtime.audit({
      who: s.person_id,
      what: "email_settings_cleared",
      node: s.node_id,
      ip: ipOf(c),
      detail: null,
    });
    return c.body(null, 204);
  });

  r.post("/api/admin/email/test", async (c) => {
    const s = c.get("session");
    const res = await email.sendTest(s.person_id);
    if (!res.ok) {
      if (res.error === "email_off") return c.json({ error: "email_off" }, 409);
      if (res.error === "no_address") return c.json({ error: "no_address" }, 400);
      return c.json({ error: "smtp_failed", reason: res.reason ?? null }, 502);
    }
    runtime.audit({
      who: s.person_id,
      what: "email_test_sent",
      node: s.node_id,
      ip: ipOf(c),
      detail: { to: res.to },
    });
    return c.json({ sent_to: res.to, ...emailView() });
  });

  // ----- contracts §92: the mail templates' preview -----

  // `{ kind, locale, subject?, intro? }` → `{ subject, text, placeholders }`; `400 invalid` with
  // `detail` (kind, locale, subject, intro), `400 unknown_placeholder` / `400 brace` with `detail`
  // (the field), `unknown` and `placeholders` (the kind's list).
  r.post("/api/admin/mail-templates/preview", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid", detail: "body" }, 400);
    const kind = typeof body.kind === "string" && isKind(body.kind) ? body.kind : null;
    if (!kind) return c.json({ error: "invalid", detail: "kind" }, 400);
    if (!isMailTemplateLocale(body.locale))
      return c.json({ error: "invalid", detail: "locale" }, 400);
    const field = (name: "subject" | "intro", max: number): string | undefined | null => {
      const value = body[name];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string" || value.length > max) return null;
      return value;
    };
    const subject = field("subject", MAIL_SUBJECT_MAX);
    if (subject === null || (subject !== undefined && /[\r\n]/.test(subject))) {
      return c.json({ error: "invalid", detail: "subject" }, 400);
    }
    const intro = field("intro", MAIL_INTRO_MAX);
    if (intro === null) return c.json({ error: "invalid", detail: "intro" }, 400);
    const preview = previewMail(kind, body.locale, { subject, intro }, runtime.linkUrl());
    if (!preview.ok) {
      return c.json(
        {
          error: preview.check.error,
          detail: preview.field,
          unknown: preview.check.error === "unknown_placeholder" ? preview.check.unknown : [],
          placeholders: preview.check.allowed,
        },
        400,
      );
    }
    return c.json({ ...preview.message, placeholders: preview.placeholders });
  });

  // ----- the person's own channels -----

  const addressOf = (personId: string): string | null => {
    const state = runtime.authority.store.get("person", personId);
    const value = state?.cls === "editable" ? state.fields.email : null;
    return isEmailAddress(value) ? value.trim() : null;
  };

  const mine = (personId: string, nodeId: string): MyNotificationSettings => {
    const status = telegram.status();
    const link = telegram.linkOf(personId);
    const needsReconnect = telegram.needsReconnect(personId);
    const working = link !== null && !needsReconnect;
    return {
      telegram: {
        state: status.state,
        bot_username: status.bot_username,
        linked: working,
        linked_at: working ? link.linked_at : null,
        needs_reconnect: needsReconnect,
      },
      prefs: telegram.prefs(personId),
      email: { state: email.status().state, address: addressOf(personId) },
      email_prefs: email.prefs(personId),
      streams: runtime.streamsOf(personId),
      push: pushRelay.mine(nodeId, personId),
    };
  };

  r.get("/api/session/notifications", (c) => {
    const who = c.get("session");
    return c.json(mine(who.person_id, who.node_id));
  });

  r.post("/api/session/notifications/telegram", async (c) => {
    const body = (await readJson(c)) ?? {};
    const locale = typeof body.locale === "string" ? body.locale.slice(0, 16) : null;
    const personId = c.get("session").person_id;
    const created = telegram.createLinkCode(personId, locale);
    if (!created) return c.json({ error: "telegram_off" }, 409);
    return c.json(created, 201);
  });

  r.delete("/api/session/notifications/telegram", (c) => {
    telegram.unlink(c.get("session").person_id);
    return c.body(null, 204);
  });

  // `{ prefs, channel? }`: the switches of one channel, Telegram unless `channel: "email"`.
  r.put("/api/session/notifications/prefs", async (c) => {
    const body = await readJson(c);
    const prefs = body && isRecord(body.prefs) ? body.prefs : null;
    if (!body || !prefs) return c.json({ error: "invalid" }, 400);
    const channel = body.channel ?? "telegram";
    if (channel !== "telegram" && channel !== "email") return c.json({ error: "invalid" }, 400);
    const patch: Partial<Record<NotificationKind, boolean>> = {};
    for (const [kind, enabled] of Object.entries(prefs)) {
      if (!isKind(kind) || typeof enabled !== "boolean") return c.json({ error: "invalid" }, 400);
      patch[kind] = enabled;
    }
    const who = c.get("session");
    const personId = who.person_id;
    if (channel === "email") email.setPrefs(personId, patch);
    else telegram.setPrefs(personId, patch);
    return c.json(mine(personId, who.node_id));
  });

  // ----- the phone's notification token (contracts §174.1 (c)) -----

  // The app mints it for its own device: `201 { token }`, shown once. One per device: a new one
  // revokes the device's older ones (`via: reissue`). Any role; a station's PIN session is nobody's
  // own phone (403); a person without a membership is not eligible (409); 5 a person in 10 minutes.
  r.post("/api/session/notifications/phone-token", async (c) => {
    c.header("Cache-Control", "no-store");
    const who = c.get("session");
    if (who.station) return c.json({ error: "forbidden" }, 403);
    if (who.role === null) return c.json({ error: "person_not_eligible" }, 409);
    const now = runtime.now();
    const verdict = phoneTokenIssues.check(who.person_id, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "rate_limited" }, 429);
    }
    phoneTokenIssues.fail(who.person_id, now);
    const made = await runtime.apiTokens.create({
      name: PHONE_TOKEN_NAME,
      personId: who.person_id,
      scope: NOTIFY_SCOPE,
      days: null,
      by: who.person_id,
      deviceNodeId: who.node_id,
      sessionId: who.session_id,
    });
    if (!made.ok) return c.json({ error: made.error }, made.status);
    const { row } = made;
    runtime.audit({
      who: who.person_id,
      what: "api_token_created",
      node: who.node_id,
      ip: ipOf(c),
      detail: {
        token_id: row.node_id,
        person_id: row.person_id,
        scope: row.scope,
        assistant_writes: false,
        expires_at: row.expires_at,
        hint: row.hint,
        device_node_id: who.node_id,
      },
    });
    // The new token replaces the device's older ones (only the older: two presses at once keep the newer).
    for (const old of phoneTokensOf(runtime.db, who.person_id, who.node_id)) {
      if (old.node_id === row.node_id || old.revoked_at !== null) continue;
      if (old.created_at > row.created_at) continue;
      if (old.created_at === row.created_at && old.node_id > row.node_id) continue;
      if (runtime.apiTokens.revoke(old.node_id, who.person_id)) {
        runtime.audit({
          who: who.person_id,
          what: "api_token_revoked",
          node: who.node_id,
          ip: ipOf(c),
          detail: {
            token_id: old.node_id,
            person_id: who.person_id,
            scope: NOTIFY_SCOPE,
            via: "reissue",
          },
        });
      }
    }
    return c.json({ token: made.secret }, 201);
  });

  // The app calls this on sign-out, before it drops the session: this device's tokens stop at once.
  r.delete("/api/session/notifications/phone-token", (c) => {
    c.header("Cache-Control", "no-store");
    const who = c.get("session");
    for (const row of phoneTokensOf(runtime.db, who.person_id, who.node_id)) {
      if (!runtime.apiTokens.revoke(row.node_id, who.person_id)) continue;
      runtime.audit({
        who: who.person_id,
        what: "api_token_revoked",
        node: who.node_id,
        ip: ipOf(c),
        detail: { token_id: row.node_id, person_id: who.person_id, scope: NOTIFY_SCOPE },
      });
    }
    return c.body(null, 204);
  });

  // ----- the phone's push token (contracts §179.2) -----

  // `{ platform, token, environment? }` from the app's own session: this device's registration, an
  // upsert on its node; the token is taken from any other row. Any role; a station's PIN session is
  // nobody's own phone (403); a person without a membership is not eligible (409); 10 a person in
  // 10 minutes. The token is an address: never returned, never logged, never audited.
  r.post("/api/session/push-device", async (c) => {
    c.header("Cache-Control", "no-store");
    const who = c.get("session");
    if (who.station) return c.json({ error: "forbidden" }, 403);
    if (who.role === null) return c.json({ error: "person_not_eligible" }, 409);
    const checked = checkPushRegistration(await readJson(c));
    if (!checked) return c.json({ error: "invalid" }, 400);
    const now = runtime.now();
    const verdict = pushRegistrations.check(who.person_id, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "rate_limited" }, 429);
    }
    pushRegistrations.fail(who.person_id, now);
    pushRelay.register({
      node_id: who.node_id,
      person_id: who.person_id,
      session_id: who.session_id,
      ...checked,
    });
    return c.body(null, 204);
  });

  // The app calls this on sign-out, before it drops the session; none registered is fine.
  r.delete("/api/session/push-device", (c) => {
    c.header("Cache-Control", "no-store");
    pushRelay.unregister(c.get("session").node_id);
    return c.body(null, 204);
  });

  app.route("/", r);
}
