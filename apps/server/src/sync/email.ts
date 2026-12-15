// Email delivery (contracts §42): the second channel beside Telegram. The administrator enters the
// plant's SMTP server in Settings → Notifications (host, port, security, user, password, the From
// address and name); the settings live in `server_secret` as `smtp.*` rows and the password never
// leaves the server. Every notification the server creates is also mailed to its recipient when
// the channel is on, the person has an email and left that kind switched on (off for every kind
// until they do). One message per notification, sent from a queue with back-off (30 s doubling to
// an hour, five tries, then dropped with the error kept for the administrator's page); nothing
// ever waits for it. The SMTP client is nodemailer (pure JS); tests run it against an in-process
// fake SMTP server on `node:net`. Contracts §66.7: while the organization has a logo the server
// holds (PNG/JPEG, at most 1 MB) every message also carries an HTML alternative built from the same
// text, with the logo inline (`cid:org-logo@lkup`); without one a message is the plain text alone,
// exactly as before. Contracts §92: the administrator's mail template of the kind and language
// (`org.settings.mail_templates`) may replace the subject and add an intro paragraph; the facts,
// the link and the sign-off stay generated, and the HTML alternative follows the text.

import {
  type MailTemplateLocale,
  type MailTemplateText,
  NOTIFICATION_KINDS,
  type NotificationKind,
  type SqliteDriver,
} from "@lkup/schema";
import type { ClockSource } from "@lkup/sync";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { emailMessage, emailTestMessage, notifyLocale } from "./notify-texts.ts";
import type { Cancel, DeliverableNotification, Schedule } from "./telegram.ts";

export const SMTP_SECURITIES = ["starttls", "tls", "none"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITIES)[number];

/** The `server_secret` rows: `smtp.<key>`. */
export const SMTP_SECRET_PREFIX = "smtp.";
export const SMTP_KEYS = [
  "host",
  "port",
  "security",
  "user",
  "password",
  "from_address",
  "from_name",
] as const;
type SmtpKey = (typeof SMTP_KEYS)[number];

/** The first retry waits this long; every further one twice as long, up to an hour. */
export const EMAIL_FIRST_BACKOFF_MS = 30_000;
export const EMAIL_MAX_BACKOFF_MS = 60 * 60 * 1000;
/** A message is dropped after this many failed attempts. */
export const EMAIL_MAX_ATTEMPTS = 5;
/** Kinds mailed when the person never touched the switch: none (contracts §42, off by default). */
export const DEFAULT_EMAIL_KINDS: readonly NotificationKind[] = [];
/** How long one SMTP conversation may take before it counts as failed. */
export const SMTP_TIMEOUT_MS = 20_000;

export const HOST_MAX = 253;
export const USER_MAX = 200;
export const PASSWORD_MAX = 500;
export const ADDRESS_MAX = 254;
export const FROM_NAME_MAX = 100;

export interface SmtpSettings {
  host: string;
  port: number;
  security: SmtpSecurity;
  /** Null: no authentication. */
  user: string | null;
  password: string | null;
  from_address: string;
  from_name: string | null;
}

/** What `PUT /api/admin/email` accepts; `password` left out keeps the stored one. */
export type SmtpSettingsPatch = Omit<SmtpSettings, "password"> & { password?: string | null };

export type SmtpSettingsCheck =
  | { ok: true; settings: SmtpSettingsPatch }
  | { ok: false; field: string };

// A DNS name (labels of letters, digits and inner hyphens) or an IPv4 / bracket-less IPv6 address.
const HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|[0-9a-f:]+:[0-9a-f:.]*)$/i;
// One mailbox: something@domain with a dot in the domain; no display name, no spaces.
const ADDRESS_RE =
  /^[^\s@"<>,;]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function isSmtpSecurity(value: unknown): value is SmtpSecurity {
  return typeof value === "string" && (SMTP_SECURITIES as readonly string[]).includes(value);
}

/** Whether `value` is one email address the channel may send to. */
export function isEmailAddress(value: unknown): value is string {
  return typeof value === "string" && value.length <= ADDRESS_MAX && ADDRESS_RE.test(value.trim());
}

function optionalText(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > max) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * The guard of `PUT /api/admin/email`: every field checked, text trimmed, empties as null. Refuses
 * with the first bad field's name. A `password` that is not there keeps the stored one; `null` or
 * an empty string clears it.
 */
export function checkSmtpSettings(input: unknown): SmtpSettingsCheck {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, field: "body" };
  }
  const body = input as Record<string, unknown>;
  const host = typeof body.host === "string" ? body.host.trim() : "";
  if (host === "" || host.length > HOST_MAX || !HOST_RE.test(host)) {
    return { ok: false, field: "host" };
  }
  const port =
    typeof body.port === "string" && /^\d{1,5}$/.test(body.port.trim())
      ? Number(body.port.trim())
      : body.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, field: "port" };
  }
  if (!isSmtpSecurity(body.security)) return { ok: false, field: "security" };
  const user = optionalText(body.user, USER_MAX);
  if (user === undefined) return { ok: false, field: "user" };
  const from_address = typeof body.from_address === "string" ? body.from_address.trim() : "";
  if (!isEmailAddress(from_address)) return { ok: false, field: "from_address" };
  const from_name = optionalText(body.from_name, FROM_NAME_MAX);
  if (from_name === undefined) return { ok: false, field: "from_name" };
  const settings: SmtpSettingsPatch = {
    host,
    port,
    security: body.security,
    user,
    from_address,
    from_name,
  };
  if ("password" in body) {
    if (body.password === null || body.password === "") settings.password = null;
    else if (typeof body.password === "string" && body.password.length <= PASSWORD_MAX) {
      settings.password = body.password;
    } else return { ok: false, field: "password" };
  }
  return { ok: true, settings };
}

/** A file mailed with a message (contracts §91.3: a scheduled report's PDF and CSV). */
export interface EmailAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
}

/** One message as the queue and the client see it. */
export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  /** Files after the text (and after the HTML alternative when there is a logo). */
  attachments?: EmailAttachment[];
}

/** The logo shown inline in an HTML alternative (contracts §66.7). */
export interface EmailLogo {
  bytes: Uint8Array;
  mime: "image/png" | "image/jpeg";
  /** The `alt` text: the organization's name. */
  alt: string;
}

/** The `Content-ID` of the inline logo (contracts §66.7). */
export const LOGO_CID = "org-logo@lkup";
/** A logo larger than this is not mailed; the message goes text only (contracts §66.7). */
export const EMAIL_LOGO_MAX_BYTES = 1024 * 1024;

/** One message as the client sends it: the text, and with a logo the HTML and the inline image. */
export interface MailMessage extends OutgoingEmail {
  html?: string;
  inline?: { cid: string; filename: string; contentType: string; content: Uint8Array };
}

/** The SMTP client behind the service; nodemailer by default, a stub in some tests. */
export interface Mailer {
  send(message: MailMessage): Promise<void>;
  close(): void;
}

const URL_LINE = /^https?:\/\/[^\s<>"']+$/;
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The HTML alternative of a plain text message (contracts §66.7): the logo, then each paragraph
 * of the text (lines joined by `<br>`), escaped; a line that is a URL links to itself. System
 * fonts, no remote resource, no style beyond inline `font-family` / `color`.
 */
export function emailHtml(text: string, alt: string): string {
  const paragraphs = text
    .replace(/\r\n/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((p) => p.replace(/^\n+|\n+$/g, ""))
    .filter((p) => p.trim() !== "");
  const body = paragraphs.map((p) => {
    const lines = p.split("\n").map((line) => {
      const trimmed = line.trim();
      if (URL_LINE.test(trimmed)) {
        const url = escapeHtml(trimmed);
        return `<a href="${url}" style="color: #0b57d0">${url}</a>`;
      }
      return escapeHtml(line);
    });
    return `<p>${lines.join("<br>")}</p>`;
  });
  return [
    "<!DOCTYPE html>",
    '<html><head><meta charset="utf-8"></head>',
    `<body style="font-family: ${FONT}; color: #1f1f1f">`,
    `<p><img src="cid:${LOGO_CID}" alt="${escapeHtml(alt)}" height="48"></p>`,
    ...body,
    "</body></html>",
    "",
  ].join("\n");
}

/** The message with its HTML alternative and the inline logo (contracts §66.7). */
export function withLogo(message: OutgoingEmail, logo: EmailLogo): MailMessage {
  return {
    ...message,
    html: emailHtml(message.text, logo.alt),
    inline: {
      cid: LOGO_CID,
      filename: logo.mime === "image/png" ? "logo.png" : "logo.jpg",
      contentType: logo.mime,
      content: logo.bytes,
    },
  };
}

export class EmailError extends Error {
  constructor(
    /** nodemailer's `code` (`ECONNECTION`, `EAUTH`, `EENVELOPE`, …) or `failed`. */
    readonly code: string,
    /** The SMTP reply code when the server answered. */
    readonly responseCode: number | null,
    readonly detail: string,
  ) {
    super(`email ${code}${responseCode ? ` ${responseCode}` : ""}: ${detail}`);
    this.name = "EmailError";
  }
}

/** A short reason for the administrator's page, the password never in it. */
export function reasonOf(err: unknown, secret: string | null = null): string {
  const scrub = (text: string): string =>
    (secret ? text.split(secret).join("<password>") : text).replace(/\s+/g, " ").trim();
  if (err instanceof EmailError) {
    const head = err.responseCode ? `${err.code} ${err.responseCode}` : err.code;
    return scrub(`${head}: ${err.detail}`).slice(0, 200);
  }
  const e = err as { code?: unknown; responseCode?: unknown; message?: unknown };
  const code = typeof e?.code === "string" ? e.code : "failed";
  const response = typeof e?.responseCode === "number" ? ` ${e.responseCode}` : "";
  const message = typeof e?.message === "string" ? e.message : String(err);
  return scrub(`${code}${response}: ${message}`).slice(0, 200);
}

/** Only the fields of a message (the queue's bookkeeping stays behind). */
function plain(message: OutgoingEmail): OutgoingEmail {
  const out: OutgoingEmail = { to: message.to, subject: message.subject, text: message.text };
  if (message.attachments && message.attachments.length > 0) {
    out.attachments = message.attachments;
  }
  return out;
}

/** nodemailer over the settings: one connection per message, certificates verified. */
export function nodemailerMailer(settings: SmtpSettings): Mailer {
  const transport = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.security === "tls",
    requireTLS: settings.security === "starttls",
    ignoreTLS: settings.security === "none",
    auth: settings.user ? { user: settings.user, pass: settings.password ?? "" } : undefined,
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  });
  const from = settings.from_name
    ? { name: settings.from_name, address: settings.from_address }
    : settings.from_address;
  return {
    async send(message) {
      const mail: SendMailOptions = {
        from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      };
      // Contracts §66.7: multipart/alternative — the same text first, then the HTML with the
      // logo in multipart/related. Without a logo the options (and the message) are as before.
      if (message.html !== undefined && message.inline) {
        mail.html = message.html;
        mail.attachments = [
          {
            cid: message.inline.cid,
            filename: message.inline.filename,
            contentType: message.inline.contentType,
            content: Buffer.from(message.inline.content),
            contentDisposition: "inline",
          },
        ];
      }
      // Contracts §91.3: files after the text (a scheduled report's PDF and CSV).
      if (message.attachments && message.attachments.length > 0) {
        mail.attachments = [
          ...(Array.isArray(mail.attachments) ? mail.attachments : []),
          ...message.attachments.map((a) => ({
            filename: a.filename,
            contentType: a.contentType,
            content: Buffer.from(a.content),
          })),
        ];
      }
      await transport.sendMail(mail);
    },
    close() {
      transport.close();
    },
  };
}

export type EmailStatus = { state: "off" } | { state: "ok" } | { state: "error"; reason: string };

export interface EmailServiceOptions {
  db: () => SqliteDriver;
  clock: ClockSource;
  /** The address for links in messages (contracts §32), asked for each message; null = none. */
  linkUrl?: () => string | null;
  /** Name, email and locale of a live person; null when there is no such person. */
  person: (
    personId: string,
  ) => { name: string; email: string | null; locale: string | null } | null;
  /**
   * Contracts §127.1: whether the person may be told anything now (a live membership); asked when a
   * notification is handed over and again before each attempt to send it (review2 N4), so one that
   * outlived the membership is not mailed, also while it waits to be retried. Default: yes.
   */
  mayDeliver?: (personId: string) => boolean;
  log?: (message: string) => void;
  /** Timers of the queue (tests drive a manual one). */
  schedule?: Schedule;
  /** The SMTP client for the settings; default nodemailer. */
  mailer?: (settings: SmtpSettings) => Mailer;
  /**
   * Contracts §66.7: the organization's logo as it stands now (asked for each send), or null for
   * a text-only message.
   */
  logo?: () => EmailLogo | null;
  /**
   * Contracts §92: the administrator's template of a kind in a language as it stands now (asked
   * for each message queued), or null for the generated subject and body.
   */
  mailTemplate?: (kind: NotificationKind, locale: MailTemplateLocale) => MailTemplateText | null;
}

interface QueuedEmail extends OutgoingEmail {
  /** The recipient of a notification (checked before each attempt); absent for account mail. */
  person_id?: string;
  attempts: number;
  /** Unix ms before which the message is not tried (again). */
  nextAt: number;
}

const realSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/** The wait before attempt `attempts + 1`: 30 s, 60 s, 2 min, … at most an hour. */
export function emailBackoffMs(attempts: number): number {
  return Math.min(EMAIL_FIRST_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), EMAIL_MAX_BACKOFF_MS);
}

export class EmailService {
  private readonly opts: EmailServiceOptions;
  private readonly schedule: Schedule;
  private readonly log: (message: string) => void;
  private readonly makeMailer: (settings: SmtpSettings) => Mailer;
  private current: SmtpSettings | null = null;
  private mailer: Mailer | null = null;
  private queue: QueuedEmail[] = [];
  private timer: Cancel | null = null;
  private busy = false;
  private readonly inflight = new Set<Promise<unknown>>();
  private lastSentAt: number | null = null;
  private lastError: string | null = null;
  private lastErrorAt: number | null = null;
  private dropped = 0;

  constructor(opts: EmailServiceOptions) {
    this.opts = opts;
    this.schedule = opts.schedule ?? realSchedule;
    this.log = opts.log ?? (() => {});
    this.makeMailer = opts.mailer ?? nodemailerMailer;
  }

  // ----- settings -----

  /** Reads the stored settings (start, and after a restore swapped the database). */
  start(): void {
    this.halt();
    this.current = this.readSettings();
  }

  /** Stops the timers and drops what waits (server shutdown, restore). */
  stop(): void {
    this.halt();
  }

  private halt(): void {
    this.timer?.();
    this.timer = null;
    this.queue = [];
    this.mailer?.close();
    this.mailer = null;
  }

  private readSettings(): SmtpSettings | null {
    const rows = this.opts
      .db()
      .all<{ name: string; value: string }>(
        "SELECT name, value FROM server_secret WHERE name LIKE $like",
        { like: `${SMTP_SECRET_PREFIX}%` },
      );
    const values = new Map<string, string>();
    for (const row of rows) values.set(row.name.slice(SMTP_SECRET_PREFIX.length), row.value);
    const host = values.get("host");
    const from = values.get("from_address");
    if (!host || !from) return null;
    const port = Number(values.get("port"));
    const security = values.get("security");
    return {
      host,
      port: Number.isInteger(port) && port > 0 ? port : 587,
      security: isSmtpSecurity(security) ? security : "starttls",
      user: values.get("user") ?? null,
      password: values.get("password") ?? null,
      from_address: from,
      from_name: values.get("from_name") ?? null,
    };
  }

  /** The settings in use (the password included), or null while the channel is off. */
  settings(): SmtpSettings | null {
    return this.current ? { ...this.current } : null;
  }

  /**
   * Keeps the checked settings; the password stays as stored when the patch has none. The queue
   * keeps its messages (they go out through the new settings); the last error is forgotten.
   */
  saveSettings(patch: SmtpSettingsPatch): SmtpSettings {
    const db = this.opts.db();
    const password =
      patch.password === undefined ? (this.current?.password ?? null) : patch.password;
    const next: SmtpSettings = { ...patch, password };
    db.transaction(() => {
      for (const key of SMTP_KEYS) {
        const value = next[key as SmtpKey];
        const name = `${SMTP_SECRET_PREFIX}${key}`;
        if (value === null || value === undefined) {
          db.run("DELETE FROM server_secret WHERE name = $name", { name });
        } else {
          db.run(
            "INSERT INTO server_secret (name, value) VALUES ($name, $value) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
            { name, value: String(value) },
          );
        }
      }
    });
    this.mailer?.close();
    this.mailer = null;
    this.current = next;
    this.lastError = null;
    this.lastErrorAt = null;
    this.pump();
    return { ...next };
  }

  /** Removes the settings: the channel is off, queued messages are dropped. */
  clearSettings(): void {
    this.halt();
    this.opts
      .db()
      .run("DELETE FROM server_secret WHERE name LIKE $like", { like: `${SMTP_SECRET_PREFIX}%` });
    this.current = null;
    this.lastError = null;
    this.lastErrorAt = null;
  }

  // ----- state -----

  /** Whether the channel has its SMTP settings (on). */
  isOn(): boolean {
    return this.current !== null;
  }

  status(): EmailStatus {
    if (!this.current) return { state: "off" };
    if (
      this.lastError !== null &&
      (this.lastSentAt === null || (this.lastErrorAt ?? 0) >= this.lastSentAt)
    ) {
      return { state: "error", reason: this.lastError };
    }
    return { state: "ok" };
  }

  /** What `GET /api/admin/server` shows: `off`, `ok` or `error: <reason>`. */
  stateLine(): string {
    const s = this.status();
    return s.state === "error" ? `error: ${s.reason}` : s.state;
  }

  /** The administrator's readout: the settings without the password, the last send and error. */
  adminView(): {
    state: EmailStatus["state"];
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
  } {
    const s = this.status();
    const c = this.current;
    return {
      state: s.state,
      reason: s.state === "error" ? s.reason : null,
      host: c?.host ?? null,
      port: c?.port ?? null,
      security: c?.security ?? null,
      user: c?.user ?? null,
      has_password: c?.password != null,
      from_address: c?.from_address ?? null,
      from_name: c?.from_name ?? null,
      last_sent_at: this.lastSentAt,
      last_error: this.lastError,
      last_error_at: this.lastErrorAt,
      queued: this.queue.length,
      dropped: this.dropped,
    };
  }

  // ----- people: switches -----

  /** Every kind with the person's switch; off unless the person switched it on. */
  prefs(personId: string): Record<NotificationKind, boolean> {
    const out = Object.fromEntries(
      NOTIFICATION_KINDS.map((k) => [k, DEFAULT_EMAIL_KINDS.includes(k)]),
    ) as Record<NotificationKind, boolean>;
    const rows = this.opts
      .db()
      .all<{ kind: string; enabled: number }>(
        "SELECT kind, enabled FROM notify_pref WHERE person_id = $id AND channel = 'email'",
        { id: personId },
      );
    for (const row of rows) {
      if ((NOTIFICATION_KINDS as readonly string[]).includes(row.kind)) {
        out[row.kind as NotificationKind] = row.enabled === 1;
      }
    }
    return out;
  }

  setPrefs(personId: string, prefs: Partial<Record<NotificationKind, boolean>>): void {
    const db = this.opts.db();
    db.transaction(() => {
      for (const [kind, enabled] of Object.entries(prefs)) {
        db.run(
          `INSERT INTO notify_pref (person_id, kind, channel, enabled) VALUES ($id, $kind, 'email', $enabled)
           ON CONFLICT(person_id, kind, channel) DO UPDATE SET enabled = excluded.enabled`,
          { id: personId, kind, enabled: enabled === true ? 1 : 0 },
        );
      }
    });
  }

  // ----- delivery -----

  /**
   * Queues the notification for the recipient's mailbox when the channel is on, the person has an
   * email and left the kind switched on. Never throws, never waits.
   */
  deliver(n: DeliverableNotification): boolean {
    try {
      if (!this.current) return false;
      if (this.opts.mayDeliver && !this.opts.mayDeliver(n.person_id)) return false;
      const person = this.opts.person(n.person_id);
      if (!person || !isEmailAddress(person.email)) return false;
      if (!this.prefs(n.person_id)[n.kind]) return false;
      const locale = notifyLocale(person.locale);
      const message = emailMessage(
        locale,
        n,
        this.opts.linkUrl?.() ?? null,
        this.mailTemplateNow(n.kind, locale),
      );
      this.enqueue({ to: person.email.trim(), ...message }, n.person_id);
      return true;
    } catch (err) {
      this.log(`email: could not queue a message: ${String(err)}`);
      return false;
    }
  }

  /**
   * The administrator's test message to their own mailbox (contracts §42), sent at once and
   * awaited: the one send whose outcome the page waits for.
   */
  async sendTest(
    personId: string,
  ): Promise<
    | { ok: true; to: string }
    | { ok: false; error: "email_off" | "no_address" | "smtp_failed"; reason?: string }
  > {
    if (!this.current) return { ok: false, error: "email_off" };
    const person = this.opts.person(personId);
    if (!person || !isEmailAddress(person.email)) return { ok: false, error: "no_address" };
    const to = person.email.trim();
    const message = emailTestMessage(notifyLocale(person.locale), this.opts.linkUrl?.() ?? null);
    try {
      await this.send({ to, ...message });
      return { ok: true, to };
    } catch (err) {
      return { ok: false, error: "smtp_failed", reason: this.noteFailure(err) };
    }
  }

  /**
   * Queues one message that is not a notification (contracts §65.1: the password reset link) when
   * the channel is on; false while it is off. Never throws, never waits: the caller's answer must
   * not depend on the SMTP server.
   */
  queueMessage(message: OutgoingEmail): boolean {
    if (!this.current || !isEmailAddress(message.to)) return false;
    this.enqueue({ ...message, to: message.to.trim() });
    return true;
  }

  private enqueue(message: OutgoingEmail, personId?: string): void {
    this.queue.push({
      ...message,
      ...(personId === undefined ? {} : { person_id: personId }),
      attempts: 0,
      nextAt: 0,
    });
    this.pump();
  }

  private mailerFor(settings: SmtpSettings): Mailer {
    if (!this.mailer) this.mailer = this.makeMailer(settings);
    return this.mailer;
  }

  private async send(message: OutgoingEmail): Promise<void> {
    const settings = this.current;
    if (!settings) throw new EmailError("EOFF", null, "email is off");
    const logo = this.logoNow();
    await this.mailerFor(settings).send(logo ? withLogo(plain(message), logo) : plain(message));
    this.lastSentAt = this.opts.clock.now();
  }

  /** Contracts §92: the kind's template now, or null (the default). Never throws. */
  private mailTemplateNow(
    kind: NotificationKind,
    locale: MailTemplateLocale,
  ): MailTemplateText | null {
    try {
      return this.opts.mailTemplate?.(kind, locale) ?? null;
    } catch (err) {
      this.log(`email: the mail template could not be read: ${String(err)}`);
      return null;
    }
  }

  /** The logo to mail now: PNG/JPEG of at most 1 MB, else null (text only). Never throws. */
  private logoNow(): EmailLogo | null {
    try {
      const logo = this.opts.logo?.() ?? null;
      if (!logo || logo.bytes.byteLength === 0) return null;
      if (logo.bytes.byteLength > EMAIL_LOGO_MAX_BYTES) return null;
      if (logo.mime !== "image/png" && logo.mime !== "image/jpeg") return null;
      return logo;
    } catch (err) {
      this.log(`email: the logo could not be read: ${String(err)}`);
      return null;
    }
  }

  private noteFailure(err: unknown): string {
    const reason = reasonOf(err, this.current?.password ?? null);
    this.lastError = reason;
    this.lastErrorAt = this.opts.clock.now();
    return reason;
  }

  /** Sends the first message that is due; waits for the earliest one otherwise. */
  private pump(): void {
    if (this.busy || !this.current) return;
    this.timer?.();
    this.timer = null;
    const now = this.opts.clock.now();
    const item = this.queue.find((m) => m.nextAt <= now);
    if (!item) {
      const next = this.queue[0];
      if (!next) return;
      const wait = Math.max(1, Math.min(...this.queue.map((m) => m.nextAt)) - now);
      this.timer = this.schedule(() => {
        this.timer = null;
        this.pump();
      }, wait);
      return;
    }
    // Contracts §127.1, review2 N4: asked before each attempt, so a message that waits to be retried
    // when its recipient loses their last site is dropped, not sent.
    if (
      item.person_id !== undefined &&
      this.opts.mayDeliver &&
      !this.opts.mayDeliver(item.person_id)
    ) {
      this.queue = this.queue.filter((m) => m !== item);
      this.dropped += 1;
      this.log(`email: message to ${item.to} dropped: the recipient has no site any more`);
      this.pump();
      return;
    }
    this.busy = true;
    const attempt = this.send(item).then(
      () => {
        this.queue = this.queue.filter((m) => m !== item);
      },
      (err: unknown) => {
        item.attempts += 1;
        const reason = this.noteFailure(err);
        if (item.attempts >= EMAIL_MAX_ATTEMPTS) {
          this.queue = this.queue.filter((m) => m !== item);
          this.dropped += 1;
          this.log(
            `email: message to ${item.to} dropped after ${item.attempts} attempts: ${reason}`,
          );
          return;
        }
        item.nextAt = this.opts.clock.now() + emailBackoffMs(item.attempts);
        this.log(`email: attempt ${item.attempts} to ${item.to} failed: ${reason}`);
        // A failed connection is not reused.
        this.mailer?.close();
        this.mailer = null;
      },
    );
    const done = attempt.finally(() => {
      this.busy = false;
      this.inflight.delete(done);
      this.pump();
    });
    this.inflight.add(done);
  }

  /** Messages waiting (or being retried). */
  queued(): number {
    return this.queue.length;
  }

  /** Resolves once no send is in flight (scheduled retries may still wait). */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }
}
