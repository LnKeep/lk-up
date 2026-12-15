// Telegram delivery (contracts §25, optional: needs the server to reach api.telegram.org). The
// administrator pastes a bot token (`getMe` checks it; it is kept in `server_secret`); a person
// links their chat with a one-time code: the app shows `https://t.me/<bot>?start=<code>`, the
// server long-polls `getUpdates` (a LAN server has no public URL for a webhook), binds the chat on
// `/start <code>` and answers in the person's language. Only a private chat is bound (contracts
// §162): a group is told to open a private chat, and a link that already names a group is not sent to. Every notification the server creates is
// also sent to the recipient's chat when they linked one and left that kind switched on: at most
// one message per second per chat, failures retried with back-off, nothing ever waits for it.
//
// Since contracts §159 the same chat also writes to the bot: what a linked private chat sends (a
// request, a comment, «done») is handed to `TelegramIntake` (`telegram-intake.ts`), which acts as
// the person; this file keeps the transport — polling, the send queue, the file download.
//
// `fetch` is injected: unit tests run against a fake api.telegram.org and never the real one.

import { randomBytes } from "node:crypto";
import {
  NOTIFICATION_KINDS,
  type NotificationKind,
  type NotificationParams,
  type SqliteDriver,
} from "@lkup/schema";
import type { ClockSource } from "@lkup/sync";
import { readBodyCapped } from "./blobs.ts";
import {
  botText,
  linkedText,
  type NotifyLocale,
  notifyLocale,
  telegramMessage,
  unknownCodeText,
} from "./notify-texts.ts";
import { RateLimiter } from "./ratelimit.ts";

export const TELEGRAM_API = "https://api.telegram.org";
export const TOKEN_SECRET = "telegram_bot_token";
/** A link code is good for 15 minutes (contracts §25). */
export const LINK_CODE_TTL_MS = 15 * 60 * 1000;
/** Long-poll length of `getUpdates`, seconds. */
export const POLL_TIMEOUT_S = 25;
/** At most one message per second per chat (contracts §25). */
export const CHAT_INTERVAL_MS = 1000;
/** A message is dropped after this many failed attempts (about 8 minutes of back-off). */
export const MAX_SEND_ATTEMPTS = 8;
export const MAX_BACKOFF_MS = 5 * 60 * 1000;
/**
 * Kinds sent to Telegram when the person never touched the switch (contracts §25; a mention is
 * a direct address, on by default, contracts §47; a tool overdue weighs like a work order
 * overdue, contracts §110.7 — the purchase order notices stay off like `wo_approval_requested`
 * and `stock_low`; a rule named the person, so its notice goes too, contracts §119.22; an
 * operator's remark and the mechanic's «Seen» and «Fixed» on it are the nearest thing to a push
 * until the push stage, contracts §165.5, §166.2, §166.3).
 */
export const DEFAULT_TELEGRAM_KINDS: readonly NotificationKind[] = [
  "wo_assigned",
  "request_new",
  "wo_overdue",
  "mention",
  "tool_overdue",
  "automation_notice",
  "remark_new",
  "remark_seen",
  "remark_fixed",
];

/** One «open a private chat» line a minute per chat that tried to link from a group (contracts §162.1). */
export const GROUP_LINE_WINDOW_MS = 60 * 1000;

/**
 * Whether a stored `chat_id` is a private chat's (contracts §162.2): a user's id, a positive whole
 * number. Groups are negative, supergroups and channels `-100…`; anything else is not trusted.
 */
export function isPrivateChatId(chatId: string): boolean {
  return /^[1-9]\d*$/.test(chatId);
}

/** A bot token as @BotFather hands it out: `<bot id>:<secret>`. */
const TOKEN_RE = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/;

/** The part of `fetch` the client uses (Bun's `typeof fetch` carries extras a fake lacks). */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function isBotToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_RE.test(value.trim());
}

export class TelegramError extends Error {
  constructor(
    /** `network`: no answer at all; `api`: Telegram answered `ok: false` or a non-JSON body. */
    readonly kind: "network" | "api",
    readonly status: number | null,
    readonly description: string,
    readonly retryAfterS: number | null = null,
  ) {
    super(`telegram ${kind} ${status ?? "-"}: ${description}`);
    this.name = "TelegramError";
  }

  /** Worth another try: no answer, 429, a 5xx. A 4xx (bad chat, blocked bot, bad token) is final. */
  get retryable(): boolean {
    return this.kind === "network" || this.status === 429 || (this.status ?? 0) >= 500;
  }

  get unauthorized(): boolean {
    return this.kind === "api" && (this.status === 401 || this.status === 404);
  }
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type?: string };
  from?: TelegramUser;
  /** Unix seconds. */
  date?: number;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  /** The message this one answers (Telegram sends it whole, without its own reply). */
  reply_to_message?: TelegramMessage;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: { message_id: number; chat: { id: number; type?: string } };
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

/** An inline keyboard: one row of buttons per entry (contracts §159.6). */
export interface ReplyMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

/** Telegram's own ceiling for a file a bot may download (`getFile`). */
export const TELEGRAM_FILE_MAX = 20 * 1024 * 1024;

/** What the intake needs from the service; the service calls it for what is not a link code. */
export interface TelegramIntakePort {
  message(message: TelegramMessage, updateId: number): Promise<void>;
  callback(query: TelegramCallbackQuery, updateId: number): Promise<void>;
}

/** The Bot API over an injected `fetch`. The token never appears in an error or a log line. */
export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly fetchFn: FetchLike,
    private readonly base: string = TELEGRAM_API,
  ) {}

  private async call<T>(
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      throw new TelegramError("network", null, this.scrub(err));
    }
    let json: {
      ok?: boolean;
      result?: T;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
    try {
      json = (await res.json()) as typeof json;
    } catch {
      throw new TelegramError("api", res.status, `http_${res.status}`);
    }
    if (json.ok !== true) {
      throw new TelegramError(
        "api",
        json.error_code ?? res.status,
        json.description ?? `http_${res.status}`,
        json.parameters?.retry_after ?? null,
      );
    }
    return json.result as T;
  }

  private scrub(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    return message.split(this.token).join("<token>");
  }

  getMe(): Promise<TelegramUser> {
    return this.call("getMe", {}, 15_000);
  }

  getUpdates(offset: number, timeoutS: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    return this.call(
      "getUpdates",
      { offset, timeout: timeoutS, allowed_updates: ["message", "callback_query"] },
      (timeoutS + 15) * 1000,
      signal,
    );
  }

  sendMessage(chatId: string, text: string, markup?: ReplyMarkup): Promise<unknown> {
    return this.call(
      "sendMessage",
      {
        chat_id: chatId,
        text,
        link_preview_options: { is_disabled: true },
        ...(markup ? { reply_markup: markup } : {}),
      },
      15_000,
    );
  }

  answerCallbackQuery(id: string): Promise<unknown> {
    return this.call("answerCallbackQuery", { callback_query_id: id }, 15_000);
  }

  getFile(fileId: string): Promise<{ file_size?: number; file_path?: string }> {
    return this.call("getFile", { file_id: fileId }, 15_000);
  }

  /**
   * The bytes of a file `getFile` named, at most `maxBytes` (read as they arrive, so a lying
   * `file_size` costs no more than the cap). The path must be a plain relative one.
   */
  async download(filePath: string, maxBytes: number): Promise<Uint8Array> {
    if (!/^[\w./-]+$/.test(filePath) || filePath.split("/").includes("..")) {
      throw new TelegramError("api", null, "bad_file_path");
    }
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/file/bot${this.token}/${filePath}`, {
        method: "GET",
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new TelegramError("network", null, this.scrub(err));
    }
    if (!res.ok) throw new TelegramError("api", res.status, `http_${res.status}`);
    let bytes: Uint8Array | null;
    try {
      bytes = await readBodyCapped(res.body, maxBytes);
    } catch (err) {
      throw new TelegramError("network", null, this.scrub(err));
    }
    if (bytes === null) throw new TelegramError("api", 413, "too_large");
    return bytes;
  }
}

/** `off` (no token), `ok` (the last call worked) or `error` with a short reason. */
export type TelegramStatus =
  | { state: "off"; bot_username: null }
  | { state: "ok"; bot_username: string }
  | { state: "error"; reason: string; bot_username: string | null };

export interface TelegramLinkRow {
  person_id: string;
  chat_id: string;
  linked_at: number;
  locale: string | null;
}

/** Cancels a scheduled callback. */
export type Cancel = () => void;
export type Schedule = (fn: () => void, ms: number) => Cancel;

const realSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/** A notification as the service delivers it. */
export interface DeliverableNotification {
  person_id: string;
  kind: NotificationKind;
  entity: string;
  entity_id: string;
  params: NotificationParams | null;
}

export interface TelegramServiceOptions {
  db: () => SqliteDriver;
  clock: ClockSource;
  /** Default: the global `fetch`. Tests pass a fake api.telegram.org. */
  fetch?: FetchLike;
  apiBase?: string;
  /**
   * The server's address for links (`https://host:port`, contracts §32), asked for each message
   * so a changed org setting applies at once; null = no links.
   */
  linkUrl?: () => string | null;
  /** Name and locale of a live person; null when there is no such person. */
  person: (personId: string) => { name: string; locale: string | null } | null;
  /**
   * Contracts §127.1: whether the person may be told anything now (a live membership); asked when a
   * notification is handed over and again before each attempt to send it (review2 N4), so one that
   * outlived the membership is not sent, also while it waits to be retried. Default: yes.
   */
  mayDeliver?: (personId: string) => boolean;
  log?: (message: string) => void;
  /**
   * Link and unlink events for the audit log; `telegram_group_link_stopped` (contracts §162.5) carries
   * the link's `linked_at` and the caller writes it once per link.
   */
  audit?: (
    what: "telegram_linked" | "telegram_unlinked" | "telegram_group_link_stopped",
    personId: string,
    detail?: Record<string, unknown>,
  ) => void;
  /** Background long-polling; off in unit tests (they call `pollOnce()`). Default true. */
  autoPoll?: boolean;
  /** Timers for the send queue and the poll back-off (tests drive a manual one). */
  schedule?: Schedule;
}

interface QueuedMessage {
  text: string;
  /** The buttons under a bot's question (contracts §159.6). */
  markup?: ReplyMarkup;
  /** The recipient of a notification (checked before each attempt); absent for the bot's replies. */
  person_id?: string;
  attempts: number;
}

interface ChatQueue {
  items: QueuedMessage[];
  busy: boolean;
  timer: Cancel | null;
  /** Unix ms before which nothing is sent to this chat (the 1/s rate and the back-off). */
  nextAt: number;
}

interface LinkCode {
  person_id: string;
  expires_at: number;
  locale: NotifyLocale;
}

function reasonOf(err: unknown): string {
  if (err instanceof TelegramError) {
    if (err.kind === "network") return "unreachable";
    if (err.unauthorized) return "unauthorized";
    if (err.status === 409) return "conflict";
    return err.status ? `http_${err.status}` : "failed";
  }
  return "failed";
}

export class TelegramService {
  private readonly opts: TelegramServiceOptions;
  private readonly fetchFn: FetchLike;
  private readonly schedule: Schedule;
  private readonly log: (message: string) => void;
  private token: string | null = null;
  private client: TelegramClient | null = null;
  private botUsername: string | null = null;
  /** The bot's own user id (`getMe`): a reply counts as the bot's only when it comes from this id. */
  private botUserId: number | null = null;
  private intake: TelegramIntakePort | null = null;
  private lastError: string | null = null;
  private offset = 0;
  /** Bumped by every token change and by `stop()`: a stale poll loop ends itself. */
  private generation = 0;
  private pollAbort: AbortController | null = null;
  private pollWait: Cancel | null = null;
  private readonly codes = new Map<string, LinkCode>();
  /** Chats that were told «open a private chat» lately (contracts §162.1). */
  private readonly groupAsked = new RateLimiter({ attempts: 1, windowMs: GROUP_LINE_WINDOW_MS });
  private readonly queues = new Map<string, ChatQueue>();
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(opts: TelegramServiceOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.schedule = opts.schedule ?? realSchedule;
    this.log = opts.log ?? (() => {});
  }

  // ----- token and state -----

  /** Reads the stored token (start, and after a restore swapped the database) and starts polling. */
  async start(): Promise<void> {
    this.halt();
    this.auditGroupLinks();
    const generation = this.generation;
    const stored = this.opts
      .db()
      .get<{ value: string }>("SELECT value FROM server_secret WHERE name = $name", {
        name: TOKEN_SECRET,
      });
    this.token = stored?.value ?? null;
    this.client = this.token ? this.newClient(this.token) : null;
    this.botUsername = null;
    this.botUserId = null;
    this.lastError = null;
    if (!this.client) return;
    const client = this.client;
    try {
      const me = await client.getMe();
      if (generation !== this.generation) return;
      this.botUsername = me.username ?? me.first_name ?? String(me.id);
      this.botUserId = me.id;
    } catch (err) {
      // Stopped (shutdown, restore, a new token) while asking: nothing more to do here.
      if (generation !== this.generation) return;
      this.lastError = reasonOf(err);
      this.log(`telegram: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.startPolling();
  }

  status(): TelegramStatus {
    if (!this.token) return { state: "off", bot_username: null };
    if (this.lastError || !this.botUsername) {
      return {
        state: "error",
        reason: this.lastError ?? "not_checked",
        bot_username: this.botUsername,
      };
    }
    return { state: "ok", bot_username: this.botUsername };
  }

  /** What `GET /api/admin/server` shows: `off`, `ok` or `error: <reason>`. */
  stateLine(): string {
    const s = this.status();
    return s.state === "error" ? `error: ${s.reason}` : s.state;
  }

  /**
   * Checks the token with `getMe` and keeps it. `rejected`: Telegram refused it (401/404);
   * `unreachable`: no answer (the server cannot reach api.telegram.org).
   */
  async setToken(
    raw: string,
  ): Promise<
    { ok: true; bot_username: string } | { ok: false; error: "rejected" | "unreachable" }
  > {
    const token = raw.trim();
    const client = this.newClient(token);
    let me: TelegramUser;
    try {
      me = await client.getMe();
    } catch (err) {
      if (err instanceof TelegramError && err.kind === "api" && !err.retryable) {
        return { ok: false, error: "rejected" };
      }
      return { ok: false, error: "unreachable" };
    }
    this.halt();
    this.opts
      .db()
      .run(
        "INSERT INTO server_secret (name, value) VALUES ($name, $value) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
        { name: TOKEN_SECRET, value: token },
      );
    this.token = token;
    this.client = client;
    this.botUsername = me.username ?? me.first_name ?? String(me.id);
    this.botUserId = me.id;
    this.lastError = null;
    this.offset = 0;
    this.codes.clear();
    this.startPolling();
    return { ok: true, bot_username: this.botUsername };
  }

  /** Removes the token: polling stops, queued messages are dropped, links stay for a new bot. */
  clearToken(): void {
    this.halt();
    this.opts.db().run("DELETE FROM server_secret WHERE name = $name", { name: TOKEN_SECRET });
    this.token = null;
    this.client = null;
    this.botUsername = null;
    this.botUserId = null;
    this.lastError = null;
    this.codes.clear();
  }

  /** Stops polling and every timer (server shutdown, restore). */
  stop(): void {
    this.halt();
  }

  private halt(): void {
    this.generation += 1;
    this.pollAbort?.abort();
    this.pollAbort = null;
    this.pollWait?.();
    this.pollWait = null;
    for (const q of this.queues.values()) q.timer?.();
    this.queues.clear();
  }

  private newClient(token: string): TelegramClient {
    return new TelegramClient(token, this.fetchFn, this.opts.apiBase ?? TELEGRAM_API);
  }

  // ----- people: links and switches -----

  linkOf(personId: string): TelegramLinkRow | null {
    return (
      this.opts.db().get<TelegramLinkRow>("SELECT * FROM telegram_link WHERE person_id = $id", {
        id: personId,
      }) ?? null
    );
  }

  /** People whose link works: a link that names a group needs reconnect and is not counted (contracts §162.2). */
  linkedCount(): number {
    return this.opts
      .db()
      .all<{ chat_id: string }>("SELECT chat_id FROM telegram_link")
      .filter((row) => isPrivateChatId(row.chat_id)).length;
  }

  /**
   * Contracts §162.2: the person has a link, but it names a group (made before links were private-only):
   * nothing is sent there and the app asks them to connect again.
   */
  needsReconnect(personId: string): boolean {
    const link = this.linkOf(personId);
    return link !== null && !isPrivateChatId(link.chat_id);
  }

  /** Contracts §162.5: one audit row per link that needs reconnect; the caller skips the ones it already wrote. */
  private auditGroupLinks(): void {
    try {
      const rows = this.opts
        .db()
        .all<TelegramLinkRow>("SELECT * FROM telegram_link ORDER BY person_id");
      for (const row of rows) {
        if (!isPrivateChatId(row.chat_id)) {
          this.opts.audit?.("telegram_group_link_stopped", row.person_id, {
            linked_at: row.linked_at,
          });
        }
      }
    } catch (err) {
      this.log(`telegram: could not check the links: ${String(err)}`);
    }
  }

  /**
   * A one-time code for `/start <code>` and the `t.me` link, valid 15 minutes; a new code
   * replaces the person's previous one. Null while no bot is set up.
   */
  createLinkCode(
    personId: string,
    locale: string | null,
  ): { code: string; url: string; expires_at: number } | null {
    if (!this.token || !this.botUsername) return null;
    const now = this.opts.clock.now();
    for (const [code, entry] of this.codes) {
      if (entry.person_id === personId || entry.expires_at <= now) this.codes.delete(code);
    }
    const code = randomBytes(12).toString("base64url");
    const expires_at = now + LINK_CODE_TTL_MS;
    this.codes.set(code, { person_id: personId, expires_at, locale: notifyLocale(locale) });
    return { code, url: `https://t.me/${this.botUsername}?start=${code}`, expires_at };
  }

  unlink(personId: string): boolean {
    const res = this.opts
      .db()
      .run("DELETE FROM telegram_link WHERE person_id = $id", { id: personId });
    if (res.changes > 0) this.opts.audit?.("telegram_unlinked", personId);
    return res.changes > 0;
  }

  /** Every kind with the person's switch, defaults filled in. */
  prefs(personId: string): Record<NotificationKind, boolean> {
    const out = Object.fromEntries(
      NOTIFICATION_KINDS.map((k) => [k, DEFAULT_TELEGRAM_KINDS.includes(k)]),
    ) as Record<NotificationKind, boolean>;
    const rows = this.opts
      .db()
      .all<{ kind: string; enabled: number }>(
        "SELECT kind, enabled FROM notify_pref WHERE person_id = $id AND channel = 'telegram'",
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
          `INSERT INTO notify_pref (person_id, kind, channel, enabled) VALUES ($id, $kind, 'telegram', $enabled)
           ON CONFLICT(person_id, kind, channel) DO UPDATE SET enabled = excluded.enabled`,
          { id: personId, kind, enabled: enabled === true ? 1 : 0 },
        );
      }
    });
  }

  // ----- polling -----

  private startPolling(): void {
    if (this.opts.autoPoll === false || !this.client) return;
    const generation = this.generation;
    void this.pollLoop(generation);
  }

  private async pollLoop(generation: number): Promise<void> {
    let backoff = 1000;
    while (generation === this.generation && this.client) {
      const abort = new AbortController();
      this.pollAbort = abort;
      try {
        await this.pollOnce(abort.signal);
        backoff = 1000;
      } catch (err) {
        if (generation !== this.generation) return;
        const wait = err instanceof TelegramError && err.unauthorized ? MAX_BACKOFF_MS : backoff;
        backoff = Math.min(backoff * 2, 60_000);
        await new Promise<void>((resolve) => {
          this.pollWait = this.schedule(resolve, wait);
        });
        this.pollWait = null;
      }
    }
  }

  /** One `getUpdates` round: handles `/start <code>`, confirms what it read. */
  async pollOnce(signal?: AbortSignal): Promise<number> {
    const client = this.client;
    if (!client) return 0;
    let updates: TelegramUpdate[];
    try {
      updates = await client.getUpdates(this.offset, POLL_TIMEOUT_S, signal);
    } catch (err) {
      if (!signal?.aborted && client === this.client) {
        this.lastError = reasonOf(err);
        this.log(`telegram: getUpdates failed: ${this.lastError}`);
      }
      throw err;
    }
    if (client !== this.client) return 0;
    this.lastError = null;
    if (!this.botUsername) {
      // The start-up `getMe` found no network; the first good round fills the name in.
      try {
        const me = await client.getMe();
        if (client === this.client) {
          this.botUsername = me.username ?? me.first_name ?? String(me.id);
          this.botUserId = me.id;
        }
      } catch {
        // the next round tries again
      }
    }
    for (const update of updates) {
      this.offset = Math.max(this.offset, update.update_id + 1);
      // One update at a time, in order; a failing one is logged and never stops the round.
      try {
        if (update.message) await this.handleMessage(update.message, update.update_id);
        else if (update.callback_query) {
          await this.intake?.callback(update.callback_query, update.update_id);
        }
      } catch (err) {
        this.log(`telegram: update ${update.update_id} failed: ${reasonOf(err)}`);
      }
    }
    return updates.length;
  }

  /** `/start <code>` links the chat (§25); everything else is the intake's (§159). */
  private async handleMessage(message: TelegramMessage, updateId: number): Promise<void> {
    const text = message.text?.trim() ?? "";
    const match = /^\/start(?:@\w+)?(?:\s+(\S+))?$/.exec(text);
    if (!match?.[1]) {
      if (this.intake) await this.intake.message(message, updateId);
      else if (match)
        this.enqueue(
          String(message.chat.id),
          unknownCodeText(notifyLocale(message.from?.language_code)),
        );
      return;
    }
    const chatId = String(message.chat.id);
    const now = this.opts.clock.now();
    const code = match[1];
    // Contracts §162.1: only a private chat can be linked; the code is left as it was.
    if (message.chat.type !== "private" || !isPrivateChatId(chatId)) {
      this.privateOnly(chatId, code, message.from?.language_code, now);
      return;
    }
    const entry = code ? this.codes.get(code) : undefined;
    const person = entry ? this.opts.person(entry.person_id) : null;
    if (!code || !entry || entry.expires_at <= now || !person) {
      if (code) this.codes.delete(code);
      this.enqueue(chatId, unknownCodeText(notifyLocale(message.from?.language_code)));
      return;
    }
    this.codes.delete(code);
    this.opts.db().run(
      `INSERT INTO telegram_link (person_id, chat_id, linked_at, locale) VALUES ($person, $chat, $now, $locale)
       ON CONFLICT(person_id) DO UPDATE SET chat_id = excluded.chat_id, linked_at = excluded.linked_at, locale = excluded.locale`,
      { person: entry.person_id, chat: chatId, now, locale: entry.locale },
    );
    this.opts.audit?.("telegram_linked", entry.person_id);
    this.enqueue(chatId, linkedText(this.localeOf(entry.person_id), person.name));
  }

  /** Contracts §162.1: `/start <code>` written in a group, supergroup or channel — one line a minute, nothing else. */
  private privateOnly(
    chatId: string,
    code: string | undefined,
    senderLanguage: string | undefined,
    now: number,
  ): void {
    if (!this.groupAsked.check(chatId, now).allowed) return;
    this.groupAsked.fail(chatId, now);
    // The person's language when the code is live (their own, else the app's stored with the code).
    const entry = code ? this.codes.get(code) : undefined;
    const person = entry && entry.expires_at > now ? this.opts.person(entry.person_id) : null;
    const locale =
      entry && person
        ? person.locale
          ? notifyLocale(person.locale)
          : entry.locale
        : notifyLocale(senderLanguage);
    this.enqueue(chatId, botText(locale, "private_only"));
  }

  // ----- the intake's side (contracts §159) -----

  setIntake(intake: TelegramIntakePort): void {
    this.intake = intake;
  }

  /** The bot's own user id once `getMe` answered. */
  get botId(): number | null {
    return this.botUserId;
  }

  /** Everyone whose link names this chat: one is a person, two or more is a shared chat. */
  linkedPeople(chatId: string): string[] {
    return this.opts
      .db()
      .all<{ person_id: string }>(
        "SELECT person_id FROM telegram_link WHERE chat_id = $chat ORDER BY person_id",
        { chat: chatId },
      )
      .map((r) => r.person_id);
  }

  /** A reply in the chat, through the same queue (one a second, retried); never throws. */
  say(chatId: string, text: string, markup?: ReplyMarkup): void {
    if (!this.client) return;
    this.enqueue(chatId, text, undefined, markup);
  }

  /** Stops the spinner on a tapped button; Telegram's answer does not matter. */
  async answerCallback(id: string): Promise<void> {
    try {
      await this.client?.answerCallbackQuery(id);
    } catch {
      // the tap is handled either way
    }
  }

  /**
   * A file by its Telegram id, at most `maxBytes`: `too_large` when Telegram or the bytes exceed it,
   * `failed` for anything else (no answer, no path). Nothing is judged about the content here.
   */
  async fetchFile(
    fileId: string,
    maxBytes: number,
  ): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: "too_large" | "failed" }> {
    const client = this.client;
    if (!client) return { ok: false, error: "failed" };
    try {
      const file = await client.getFile(fileId);
      if (file.file_size !== undefined && file.file_size > maxBytes) {
        return { ok: false, error: "too_large" };
      }
      if (!file.file_path) return { ok: false, error: "failed" };
      return { ok: true, bytes: await client.download(file.file_path, maxBytes) };
    } catch (err) {
      if (err instanceof TelegramError && err.status === 413)
        return { ok: false, error: "too_large" };
      this.log(`telegram: could not fetch a file: ${reasonOf(err)}`);
      return { ok: false, error: "failed" };
    }
  }

  // ----- delivery -----

  /** The person's language for Telegram: their own locale, else the app's when they linked. */
  localeOf(personId: string): NotifyLocale {
    const own = this.opts.person(personId)?.locale;
    if (own) return notifyLocale(own);
    return notifyLocale(this.linkOf(personId)?.locale);
  }

  /**
   * Queues the notification for the recipient's chat when a bot is set up, the person linked a
   * chat and left the kind switched on. Never throws, never waits.
   */
  deliver(n: DeliverableNotification): boolean {
    try {
      if (!this.client) return false;
      if (this.opts.mayDeliver && !this.opts.mayDeliver(n.person_id)) return false;
      const link = this.linkOf(n.person_id);
      if (!link || !this.prefs(n.person_id)[n.kind]) return false;
      // Contracts §162.2: a link that names a group is not sent to.
      if (!isPrivateChatId(link.chat_id)) return false;
      const text = telegramMessage(this.localeOf(n.person_id), n, this.opts.linkUrl?.() ?? null);
      this.enqueue(link.chat_id, text, n.person_id);
      return true;
    } catch (err) {
      this.log(`telegram: could not queue a message: ${String(err)}`);
      return false;
    }
  }

  private enqueue(chatId: string, text: string, personId?: string, markup?: ReplyMarkup): void {
    // A chat keeps its entry (and so its `nextAt`) while it is quiet for less than the interval:
    // a message right after the last one still waits its second.
    const now = this.opts.clock.now();
    for (const [id, other] of this.queues) {
      if (id !== chatId && other.items.length === 0 && !other.busy && other.nextAt <= now) {
        this.queues.delete(id);
      }
    }
    let q = this.queues.get(chatId);
    if (!q) {
      q = { items: [], busy: false, timer: null, nextAt: 0 };
      this.queues.set(chatId, q);
    }
    q.items.push({
      text,
      ...(markup ? { markup } : {}),
      ...(personId === undefined ? {} : { person_id: personId }),
      attempts: 0,
    });
    this.pump(chatId);
  }

  private pump(chatId: string): void {
    const q = this.queues.get(chatId);
    if (!q || q.busy || q.timer) return;
    const item = q.items[0];
    const client = this.client;
    if (!item || !client) return;
    const wait = q.nextAt - this.opts.clock.now();
    if (wait > 0) {
      q.timer = this.schedule(() => {
        q.timer = null;
        this.pump(chatId);
      }, wait);
      return;
    }
    // Contracts §127.1, review2 N4: asked before each attempt, so a message that waits to be retried
    // when its recipient loses their last site is dropped, not sent; the queue moves on.
    if (
      item.person_id !== undefined &&
      this.opts.mayDeliver &&
      !this.opts.mayDeliver(item.person_id)
    ) {
      q.items.shift();
      this.log("telegram: message dropped: the recipient has no site any more");
      this.pump(chatId);
      return;
    }
    q.busy = true;
    const sent = client.sendMessage(chatId, item.text, item.markup).then(
      () => {
        q.items.shift();
        q.nextAt = this.opts.clock.now() + CHAT_INTERVAL_MS;
      },
      (err: unknown) => {
        item.attempts += 1;
        const retry = err instanceof TelegramError && err.retryable;
        if (!retry || item.attempts >= MAX_SEND_ATTEMPTS) {
          q.items.shift();
          q.nextAt = this.opts.clock.now() + CHAT_INTERVAL_MS;
          this.log(`telegram: message dropped after ${item.attempts} attempt(s): ${reasonOf(err)}`);
          return;
        }
        const after =
          err instanceof TelegramError && err.retryAfterS !== null
            ? err.retryAfterS * 1000
            : Math.min(2 ** item.attempts * 1000, MAX_BACKOFF_MS);
        q.nextAt = this.opts.clock.now() + Math.max(after, CHAT_INTERVAL_MS);
      },
    );
    const done = sent.finally(() => {
      q.busy = false;
      this.inflight.delete(done);
      if (this.queues.get(chatId) === q) this.pump(chatId);
    });
    this.inflight.add(done);
  }

  /** Messages waiting (or being retried) per chat; tests and the admin readout. */
  queued(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.items.length;
    return n;
  }

  /** Resolves once no `sendMessage` is in flight (scheduled retries may still wait). */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }
}
