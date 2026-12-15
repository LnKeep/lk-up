// Telegram intake (contracts §159): the linked private chat writes to the bot and the server acts
// as that person — a request on a machine (code and text, a photo, or a reply to a notification
// about it), a comment (a reply to a notification about a work order or request), Done (a «done»
// reply to one's own work order), and «which machine?» with buttons when the message names none.
//
// Nothing here passes the permission matrix: every write is `SyncRuntime.signerOps(person, …)`, the
// same authority push as a phone's, and the signer node may act for a person only through
// `actorFor` below (a live person with a `telegram_link`). The text and the photo come from a
// stranger's chat and are untrusted: cleaned (`telegram-input.ts`), capped, the photo's type read
// from its bytes (§130); a reply to a notification counts only when the bot wrote that message.
// Ids are derived from (bot, chat, update) so a re-polled update writes nothing twice.

import { createHash, randomBytes } from "node:crypto";
import { FILE_MB_BYTES, type OpKind, SYSTEM_ACTOR_ID } from "@lkup/schema";
import {
  type ActorCtx,
  derivedUlid,
  type EditableState,
  fillOpPayload,
  type Op,
  type Payload,
  woStatusWrites,
} from "@lkup/sync";
import { insertBlobRow } from "./blobs.ts";
import { photoType } from "./file-type.ts";
import type { BotLine } from "./notify-texts.gen.ts";
import {
  botText,
  type NotifyLocale,
  notifyLocale,
  recordPath,
  unknownCodeText,
} from "./notify-texts.ts";
import { RateLimiter } from "./ratelimit.ts";
import type { SyncRuntime } from "./runtime.ts";
import {
  type ReplyMarkup,
  TELEGRAM_FILE_MAX,
  type TelegramCallbackQuery,
  type TelegramIntakePort,
  type TelegramMessage,
  type TelegramService,
} from "./telegram.ts";
import {
  COMMENT_MAX,
  cleanText,
  codeWords,
  isDoneWord,
  type LinkedEntity,
  looksLikeCode,
  parseTap,
  plainValue,
  recordLinkOf,
  splitTitle,
  tapData,
  withoutWords,
} from "./telegram-input.ts";

/** Messages a minute from one linked chat; the next ones get one «slow down» a minute, then silence. */
export const INTAKE_RATE = 20;
export const INTAKE_WINDOW_MS = 60_000;
/** A «which machine?» question waits this long for its answer. */
export const PENDING_TTL_MS = 10 * 60_000;
export const PENDING_MAX = 500;
/** The machines offered as buttons. */
export const RECENT_MAX = 5;
/** `nodeActor`'s answer for a person who has a link but no live membership any more. */
export const TELEGRAM_INACTIVE = "telegram_inactive";

/** One photo (or image file) of a message, still at Telegram. */
interface FileRef {
  fileId: string;
  size: number | undefined;
}

/** Who writes, in which chat, and which update the ids of the writes come from. */
interface Turn {
  chatId: string;
  personId: string;
  locale: NotifyLocale;
  updateId: number;
  /** The message's own time (ms): the time part of every derived id. */
  dateMs: number;
}

/** A write before its ids are fixed. */
interface Draft {
  entity: string;
  kind: OpKind;
  entity_id?: string;
  payload: Payload;
}

type Action = "request" | "comment" | "done" | "photo";

interface Plan {
  action: Action;
  /** The record the action is about: `id` null = the first draft creates it. */
  entity: "request" | "work_order";
  id: string | null;
  drafts: Draft[];
  /** The machine of a request, as the reply names it. */
  asset?: string;
}

/** A «which machine?» question waiting for its answer (in memory: a restart drops it). */
interface Pending {
  key: string;
  personId: string;
  text: string;
  file: FileRef | null;
  updateId: number;
  dateMs: number;
  offered: string[];
  expires: number;
  used: boolean;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** The largest `photo` size of a message, else a `document` (its bytes decide whether it is an image). */
function fileOf(m: TelegramMessage): FileRef | null {
  const sizes = m.photo ?? [];
  let best: (typeof sizes)[number] | undefined;
  const area = (p: { width?: number; height?: number }) => (p.width ?? 0) * (p.height ?? 0);
  for (const p of sizes) {
    if (
      !best ||
      area(p) > area(best) ||
      (area(p) === area(best) && (p.file_size ?? 0) > (best.file_size ?? 0))
    )
      best = p;
  }
  if (best) return { fileId: best.file_id, size: best.file_size };
  if (m.document) return { fileId: m.document.file_id, size: m.document.file_size };
  return null;
}

export interface TelegramIntakeOptions {
  runtime: SyncRuntime;
  telegram: TelegramService;
}

export class TelegramIntake implements TelegramIntakePort {
  private readonly rt: SyncRuntime;
  private readonly tg: TelegramService;
  private readonly pending = new Map<string, Pending>();
  private readonly chats = new RateLimiter({ attempts: INTAKE_RATE, windowMs: INTAKE_WINDOW_MS });
  private readonly strangers = new RateLimiter({ attempts: 1, windowMs: INTAKE_WINDOW_MS });
  private readonly slowSaid = new Map<string, number>();

  constructor(opts: TelegramIntakeOptions) {
    this.rt = opts.runtime;
    this.tg = opts.telegram;
  }

  // ----- who the signer may act for -------------------------------------------------------------

  /**
   * The authority's `nodeActor` for the signer node (contracts §159.2), after the survey links and
   * before the contractor links: the ordinary actor of a live person who linked a Telegram chat;
   * undefined for any other node and for anyone else, so the rest of the chain decides as before.
   */
  actorFor(nodeId: string, actorId: string): ActorCtx | string | undefined {
    const signer = this.rt.signerNodeId;
    if (signer === null || nodeId !== signer) return undefined;
    if (actorId === SYSTEM_ACTOR_ID || !this.tg.linkOf(actorId)) return undefined;
    if (!this.rt.livePerson(actorId)) return TELEGRAM_INACTIVE;
    const person = this.rt.authority.store.get("person", actorId);
    if (person?.cls === "editable" && person.fields.kind === "contractor") return undefined;
    const actor = this.rt.authority.getActor(actorId);
    return actor && actor.site_ids.length > 0 ? actor : TELEGRAM_INACTIVE;
  }

  // ----- a message ------------------------------------------------------------------------------

  async message(m: TelegramMessage, updateId: number): Promise<void> {
    // A restore swaps the database under the authority: what arrives meanwhile is not answered.
    if (m.chat.type !== "private" || m.from?.is_bot === true || this.rt.restoring) return;
    const chatId = String(m.chat.id);
    const now = this.rt.now();
    const text = cleanText(m.text ?? m.caption);
    const people = this.tg.linkedPeople(chatId);
    if (people.length !== 1) {
      if (!this.strangers.check(chatId, now).allowed) return;
      this.strangers.fail(chatId, now);
      const locale = notifyLocale(m.from?.language_code);
      if (people.length > 1) this.tg.say(chatId, botText(locale, "shared_chat"));
      else if (/^\/start(?:@\w+)?$/i.test(text)) this.tg.say(chatId, unknownCodeText(locale));
      else this.tg.say(chatId, botText(locale, "not_linked"));
      return;
    }
    const personId = people[0] as string;
    const locale = this.tg.localeOf(personId);
    if (!this.chats.check(chatId, now).allowed) {
      this.slowDown(chatId, locale, now);
      return;
    }
    this.chats.fail(chatId, now);
    const actor =
      this.rt.roleOf(personId) === null ? undefined : this.rt.authority.getActor(personId);
    if (!actor) {
      this.tg.say(chatId, botText(locale, "no_access"));
      return;
    }
    if (/^\/[A-Za-z]/.test(text)) {
      this.tg.say(chatId, botText(locale, "help"));
      return;
    }
    const file = fileOf(m);
    if (text === "" && file === null) {
      this.tg.say(chatId, botText(locale, "unsupported"));
      return;
    }
    const turn: Turn = {
      chatId,
      personId,
      locale,
      updateId,
      dateMs: m.date ? m.date * 1000 : now,
    };
    // This update was handled before (a re-polled one): nothing to write, nothing to say.
    if (await this.handled(turn)) return;
    const link = this.contextOf(m);
    if (link) await this.inContext(turn, actor, link, text, file);
    else await this.free(turn, actor, text, file);
  }

  /** The record a reply points at: only when the replied-to message is the bot's own (§159.3). */
  private contextOf(m: TelegramMessage): { entity: LinkedEntity; id: string } | null {
    const replied = m.reply_to_message;
    const botId = this.tg.botId;
    if (!replied || botId === null || replied.from?.id !== botId) return null;
    return recordLinkOf(replied.text ?? replied.caption);
  }

  private async inContext(
    turn: Turn,
    actor: ActorCtx,
    link: { entity: LinkedEntity; id: string },
    text: string,
    file: FileRef | null,
  ): Promise<void> {
    const state = this.record(actor, link.entity, link.id);
    if (!state) {
      this.refuse(turn, "record_gone", "record_gone");
      return;
    }
    if (link.entity === "asset") {
      await this.makeRequest(turn, actor, state, text, file);
    } else if (link.entity === "work_order" && file === null && isDoneWord(text)) {
      await this.finish(turn, actor, state);
    } else {
      await this.makeComment(turn, actor, link.entity, state, text, file);
    }
  }

  /** No reply context: the machine comes from a code in the text, else from a question. */
  private async free(
    turn: Turn,
    actor: ActorCtx,
    text: string,
    file: FileRef | null,
  ): Promise<void> {
    if (file === null && isDoneWord(text)) {
      this.tg.say(turn.chatId, botText(turn.locale, "done_hint"));
      return;
    }
    const words = codeWords(text);
    const { hits, matched } = this.machinesByCode(actor, words);
    const rest = withoutWords(text, matched);
    const waiting = this.waiting(turn);
    if (hits.length === 1 && waiting && rest === "" && file === null) {
      // A bare code answers the question that is waiting.
      waiting.used = true;
      const asset = hits[0] as EditableState;
      await this.makeRequest(
        { ...turn, updateId: waiting.updateId, dateMs: waiting.dateMs },
        actor,
        asset,
        waiting.text,
        waiting.file,
      );
      return;
    }
    if (hits.length === 1) {
      await this.makeRequest(turn, actor, hits[0] as EditableState, rest, file);
      return;
    }
    if (hits.length > 1) {
      this.ask(turn, rest, file, hits);
      return;
    }
    const unknown = words.find(looksLikeCode);
    if (unknown) {
      this.tg.say(turn.chatId, botText(turn.locale, "no_such_machine", { code: unknown }));
      this.auditRefused(turn, "no_machine");
      return;
    }
    this.ask(turn, rest, file, this.recentMachines(actor, turn.personId));
  }

  // ----- the question and its answer ------------------------------------------------------------

  private waiting(turn: Turn): Pending | undefined {
    const p = this.pending.get(turn.chatId);
    return p && !p.used && p.personId === turn.personId && p.expires > this.rt.now()
      ? p
      : undefined;
  }

  private ask(turn: Turn, text: string, file: FileRef | null, candidates: EditableState[]): void {
    const now = this.rt.now();
    for (const [chat, p] of this.pending) if (p.expires <= now) this.pending.delete(chat);
    this.pending.delete(turn.chatId);
    while (this.pending.size >= PENDING_MAX) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const offered = candidates.slice(0, RECENT_MAX);
    const key = randomBytes(6).toString("base64url").slice(0, 6);
    this.pending.set(turn.chatId, {
      key,
      personId: turn.personId,
      text,
      file,
      updateId: turn.updateId,
      dateMs: turn.dateMs,
      offered: offered.map((a) => a.entity_id),
      expires: now + PENDING_TTL_MS,
      used: false,
    });
    const markup: ReplyMarkup | undefined =
      offered.length > 0
        ? {
            inline_keyboard: offered.map((a) => [
              { text: this.label(a, 60), callback_data: tapData(key, a.entity_id) },
            ]),
          }
        : undefined;
    this.tg.say(
      turn.chatId,
      botText(turn.locale, offered.length > 0 ? "which_machine" : "which_machine_none"),
      markup,
    );
  }

  async callback(q: TelegramCallbackQuery, _updateId: number): Promise<void> {
    await this.tg.answerCallback(q.id);
    const chat = q.message?.chat;
    if (chat?.type !== "private" || q.from.is_bot === true) return;
    const chatId = String(chat.id);
    if (String(q.from.id) !== chatId) return;
    const people = this.tg.linkedPeople(chatId);
    if (people.length !== 1) return;
    const personId = people[0] as string;
    const locale = this.tg.localeOf(personId);
    const now = this.rt.now();
    if (!this.chats.check(chatId, now).allowed) {
      this.slowDown(chatId, locale, now);
      return;
    }
    this.chats.fail(chatId, now);
    const actor =
      this.rt.roleOf(personId) === null ? undefined : this.rt.authority.getActor(personId);
    if (!actor) {
      this.tg.say(chatId, botText(locale, "no_access"));
      return;
    }
    const tap = parseTap(q.data);
    const entry = this.pending.get(chatId);
    if (!tap || !entry || entry.key !== tap.key || entry.personId !== personId) {
      this.tg.say(chatId, botText(locale, "choice_expired"));
      return;
    }
    // A second tap on the same question is the first one again: nothing more to say.
    if (entry.used) return;
    if (entry.expires <= now) {
      this.pending.delete(chatId);
      this.tg.say(chatId, botText(locale, "choice_expired"));
      return;
    }
    if (!entry.offered.includes(tap.assetId)) return;
    entry.used = true;
    const turn: Turn = { chatId, personId, locale, updateId: entry.updateId, dateMs: entry.dateMs };
    const asset = this.record(actor, "asset", tap.assetId);
    if (!asset) {
      this.refuse(turn, "record_gone", "record_gone");
      return;
    }
    await this.makeRequest(turn, actor, asset, entry.text, entry.file);
  }

  // ----- the three actions ----------------------------------------------------------------------

  private async makeRequest(
    turn: Turn,
    actor: ActorCtx,
    asset: EditableState,
    text: string,
    file: FileRef | null,
  ): Promise<void> {
    const label = this.label(asset, 80);
    let title: string;
    let description: string | null = null;
    if (text === "") {
      if (file === null) {
        this.tg.say(turn.chatId, botText(turn.locale, "need_details", { asset: label }));
        return;
      }
      title = botText(turn.locale, "default_title");
    } else {
      ({ title, description } = splitTitle(text));
    }
    const payload: Payload = {
      site_id: str(asset.fields.site_id),
      asset_id: asset.entity_id,
      title,
      priority: "medium",
      status: "new",
      reporter_id: turn.personId,
      ...(description === null ? {} : { description }),
    };
    await this.run(
      turn,
      actor,
      {
        action: "request",
        entity: "request",
        id: null,
        drafts: [{ entity: "request", kind: "create", payload }],
        asset: label,
      },
      file,
    );
  }

  private async makeComment(
    turn: Turn,
    actor: ActorCtx,
    entity: "work_order" | "request",
    record: EditableState,
    text: string,
    file: FileRef | null,
  ): Promise<void> {
    const body = text.slice(0, COMMENT_MAX);
    const drafts: Draft[] =
      body === ""
        ? []
        : [
            {
              entity: "comment",
              kind: "append",
              payload: { entity, entity_id: record.entity_id, body },
            },
          ];
    await this.run(
      turn,
      actor,
      { action: body === "" ? "photo" : "comment", entity, id: record.entity_id, drafts },
      file,
    );
  }

  /** Done: only the assignee's own work order; `open` is started first (the machine has no open → done). */
  private async finish(turn: Turn, actor: ActorCtx, wo: EditableState): Promise<void> {
    const number = str(wo.fields.number) ?? "";
    if (str(wo.fields.assignee_id) !== turn.personId) {
      this.refuse(turn, "not_assigned", "not_assigned", { number });
      return;
    }
    const status = str(wo.fields.status) ?? "open";
    if (status === "done" || status === "closed") {
      this.tg.say(turn.chatId, botText(turn.locale, "already_done", { number }));
      return;
    }
    const steps: Array<"in_progress" | "done"> =
      status === "in_progress" ? ["done"] : status === "open" ? ["in_progress", "done"] : [];
    if (steps.length === 0) {
      this.refuse(turn, "not_accepted", "not_accepted");
      return;
    }
    const drafts: Draft[] = [];
    let from: "open" | "in_progress" = status === "open" ? "open" : "in_progress";
    for (const to of steps) {
      for (const w of woStatusWrites({
        workOrderId: wo.entity_id,
        from,
        to,
        personId: turn.personId,
        now: this.rt.now(),
      })) {
        drafts.push({
          entity: w.entity,
          kind: w.kind,
          ...(w.entity_id === undefined ? {} : { entity_id: w.entity_id }),
          payload: w.payload,
        });
      }
      from = "in_progress";
    }
    await this.run(
      turn,
      actor,
      { action: "done", entity: "work_order", id: wo.entity_id, drafts },
      null,
    );
  }

  // ----- one push ---------------------------------------------------------------------------------

  /** Whether the authority already has the first op this update would write (§159.5). */
  private async handled(turn: Turn): Promise<boolean> {
    return this.rt.authority.receiptOf(await this.ids(turn).op(0)) !== undefined;
  }

  private ids(turn: Turn) {
    const bot = this.tg.botId ?? 0;
    const derive = (what: "op" | "id", i: number) =>
      derivedUlid(turn.dateMs, `telegram|${bot}|${turn.chatId}|${turn.updateId}|${what}|${i}`);
    return { op: (i: number) => derive("op", i), id: (i: number) => derive("id", i) };
  }

  /**
   * Fixes the ids, drops an update that was already handled, checks the writes against the matrix
   * for the person, fetches and files the photo, then pushes everything as the person in one go.
   */
  private async run(turn: Turn, actor: ActorCtx, plan: Plan, file: FileRef | null): Promise<void> {
    const rt = this.rt;
    const ids = this.ids(turn);
    const signer = rt.signerNodeId;
    if (signer === null) return;
    const now = rt.now();
    const recordId = plan.id ?? (await ids.id(0));
    const writes = await Promise.all(
      plan.drafts.map(async (d, i) => ({
        op_id: await ids.op(i),
        entity: d.entity,
        kind: d.kind,
        entity_id:
          d.entity_id ?? (d.kind === "create" || d.kind === "append" ? await ids.id(i) : recordId),
        payload: d.payload,
      })),
    );
    const photoAt = writes.length;
    const link = async (sha: string) => ({
      op_id: await ids.op(photoAt),
      entity: "attachment_link",
      kind: "append" as const,
      entity_id: await ids.id(photoAt),
      payload: {
        blob_sha: sha,
        entity: plan.entity,
        entity_id: recordId,
        kind: "photo",
      } as Payload,
    });
    // The same check for a tap on a button, whose update is not the message that is read now.
    if (await this.handled(turn)) return;

    // The matrix, for the person, before a byte is fetched or stored. A photo on a record that is
    // yet to be created cannot be checked until the record exists; the authority checks it then.
    const checked =
      plan.id === null ? writes : [...writes, ...(file ? [await link("0".repeat(64))] : [])];
    for (const w of checked) {
      const op: Op = {
        op_id: w.op_id,
        hlc: "",
        node_id: signer,
        actor_id: turn.personId,
        entity: w.entity,
        entity_id: w.entity_id,
        kind: w.kind,
        payload: fillOpPayload(w.kind, w.payload, turn.personId, now),
        schema_v: 1,
        sig: "",
      };
      if (rt.writeCheckFor(actor, op) !== null) {
        this.refuse(turn, "not_allowed", "not_allowed");
        return;
      }
    }

    const all = [...writes];
    if (file) {
      const stored = await this.storePhoto(turn, file);
      if (!stored.ok) {
        this.refuse(turn, stored.say, stored.reason, stored.values);
        return;
      }
      all.push(await link(stored.sha));
    }

    const res = await rt.signerOps(turn.personId, all);
    const refused = (opId: string) => res.rejected.some((r) => r.op_id === opId);
    const photoOp = file ? (all[all.length - 1]?.op_id ?? "") : "";
    // A photo alone is the whole action; with writes before it, a refused photo is only mentioned.
    const mainRefused = writes.length > 0 ? writes.some((w) => refused(w.op_id)) : refused(photoOp);
    if (mainRefused) {
      this.refuse(turn, "not_accepted", "not_accepted");
      return;
    }
    this.report(turn, plan, recordId, writes.length > 0 && file !== null && refused(photoOp));
  }

  private report(turn: Turn, plan: Plan, recordId: string, photoRefused: boolean): void {
    const rt = this.rt;
    const state = rt.authority.store.get(plan.entity, recordId);
    const number = (state?.cls === "editable" ? str(state.fields.number) : null) ?? "";
    const base = rt.linkUrl();
    const link = base ? ` ${base}${recordPath(plan.entity, recordId)}` : "";
    let line: string;
    switch (plan.action) {
      case "request":
        line = botText(turn.locale, "request_created", { number, asset: plan.asset ?? "" });
        break;
      case "comment":
        line = botText(turn.locale, "comment_added", { number });
        break;
      case "photo":
        line = botText(turn.locale, "photo_added", { number });
        break;
      case "done":
        line = botText(turn.locale, "work_order_done", { number });
        break;
    }
    if (photoRefused) line += ` ${botText(turn.locale, "photo_not_attached")}`;
    this.tg.say(turn.chatId, `${line}${link}`);
    rt.audit({
      who: turn.personId,
      what: "telegram_intake",
      node: rt.signerNodeId,
      detail: {
        via: "telegram",
        action: plan.action,
        entity: plan.entity,
        entity_id: recordId,
        ...(number === "" ? {} : { number }),
      },
    });
  }

  // ----- the photo --------------------------------------------------------------------------------

  /** Downloads, sniffs and files the photo; nothing is written before this says yes. */
  private async storePhoto(
    turn: Turn,
    file: FileRef,
  ): Promise<
    | { ok: true; sha: string }
    | { ok: false; say: BotLine; reason: string; values?: Record<string, string> }
  > {
    const rt = this.rt;
    const max = Math.min(rt.maxFileBytes(), TELEGRAM_FILE_MAX);
    const tooBig = {
      ok: false as const,
      say: "photo_too_big" as const,
      reason: "too_large",
      values: { max: String(Math.floor(max / FILE_MB_BYTES)) },
    };
    if (file.size !== undefined && file.size > max) return tooBig;
    const got = await this.tg.fetchFile(file.fileId, max);
    if (!got.ok) {
      return got.error === "too_large"
        ? tooBig
        : { ok: false, say: "photo_failed", reason: "photo_failed" };
    }
    const mime = photoType(got.bytes);
    if (!mime) return { ok: false, say: "photo_wrong_type", reason: "wrong_type" };
    const sha = createHash("sha256").update(got.bytes).digest("hex");
    if (!rt.blobs.has(sha)) {
      rt.blobs.writeChunk(sha, 0, got.bytes);
      const filed = await rt.blobs.complete(sha, got.bytes.byteLength, max);
      if (!filed.ok) return { ok: false, say: "photo_failed", reason: "photo_failed" };
    }
    insertBlobRow(rt.db, {
      sha256: sha,
      size: got.bytes.byteLength,
      mime,
      created_at: rt.now(),
      created_by: turn.personId,
    });
    return { ok: true, sha };
  }

  // ----- machines and records -----------------------------------------------------------------------

  /** A live record the person may read, else undefined. */
  private record(actor: ActorCtx, entity: string, id: string): EditableState | undefined {
    const state = this.rt.authority.store.get(entity, id);
    if (state?.cls !== "editable" || state.fields.deleted_at != null) return undefined;
    return this.rt.canReadState(actor, state) ? state : undefined;
  }

  /** The person's readable machines whose code is one of the words (case-insensitive). */
  private machinesByCode(
    actor: ActorCtx,
    words: readonly string[],
  ): { hits: EditableState[]; matched: Set<string> } {
    const hits: EditableState[] = [];
    const matched = new Set<string>();
    if (words.length === 0) return { hits, matched };
    const byLower = new Map(words.map((w) => [w.toLowerCase(), w]));
    for (const state of this.rt.authority.store.scan("asset")) {
      if (state.cls !== "editable" || state.fields.deleted_at != null) continue;
      const word = byLower.get((str(state.fields.code) ?? "").trim().toLowerCase());
      if (word === undefined || !this.rt.canReadState(actor, state)) continue;
      hits.push(state);
      matched.add(word);
    }
    return { hits, matched };
  }

  /** The machines of the person's newest requests (as reporter) and work orders (as assignee). */
  private recentMachines(actor: ActorCtx, personId: string): EditableState[] {
    const store = this.rt.authority.store;
    const latest = new Map<string, number>();
    const note = (assetId: unknown, at: number) => {
      if (typeof assetId !== "string") return;
      latest.set(assetId, Math.max(latest.get(assetId) ?? 0, at));
    };
    for (const s of store.scan("request")) {
      if (s.cls === "editable" && s.fields.reporter_id === personId) {
        note(s.fields.asset_id, Math.max(num(s.fields.created_at), num(s.fields.updated_at)));
      }
    }
    for (const s of store.scan("work_order")) {
      if (s.cls === "editable" && s.fields.assignee_id === personId) {
        note(s.fields.asset_id, Math.max(num(s.fields.created_at), num(s.fields.updated_at)));
      }
    }
    const out: EditableState[] = [];
    for (const [assetId] of [...latest].sort((a, b) => b[1] - a[1])) {
      const asset = this.record(actor, "asset", assetId);
      if (asset) out.push(asset);
      if (out.length >= RECENT_MAX) break;
    }
    return out;
  }

  /** `A-0042 Press 3`, from database values only, on one line. */
  private label(asset: EditableState, max: number): string {
    const code = plainValue(str(asset.fields.code), 40);
    const name = plainValue(str(asset.fields.name), 80);
    return plainValue(`${code} ${name}`.trim(), max);
  }

  // ----- answers ----------------------------------------------------------------------------------

  private refuse(
    turn: Turn,
    say: BotLine,
    reason: string,
    values: Record<string, string> = {},
  ): void {
    this.tg.say(turn.chatId, botText(turn.locale, say, values));
    this.auditRefused(turn, reason);
  }

  private auditRefused(turn: Turn, reason: string): void {
    this.rt.audit({
      who: turn.personId,
      what: "telegram_intake_refused",
      node: this.rt.signerNodeId,
      detail: { via: "telegram", reason },
    });
  }

  private slowDown(chatId: string, locale: NotifyLocale, now: number): void {
    const said = this.slowSaid.get(chatId);
    if (said !== undefined && now - said < INTAKE_WINDOW_MS) return;
    this.slowSaid.set(chatId, now);
    this.tg.say(chatId, botText(locale, "slow_down"));
  }
}
