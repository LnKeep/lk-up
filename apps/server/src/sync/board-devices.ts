// Contracts §160: the wall board. A screen on the shop floor with no sign-in opens `/board` with the
// token of a board device; the page polls `GET /api/board/data` and shows the machines in downtime,
// the open work orders and the new requests of ONE site. This file is the device (secret, hash,
// rows) and the projection the answer is made of; the routes are `board-routes.ts`.
//
// The secret (`lkboard_` + 43 url-safe characters) is shown once to the admin who made the board and
// never stored: the table keeps sha256 (hex) of `"lk-board:" + secret` — a hash domain of its own —
// and a 4-character hint, as API tokens (§115) and device links (§146) keep theirs.
//
// The answer is a purpose-built projection, not a record: counts, the machine's code and name, the
// reason, when it stopped, a work order's number, title, priority and status, a request's number,
// title and priority. Never a description, cause, action, comment, cost, labour, part, checklist,
// attachment, contact, any person's name, or the id of any record. The per-person read predicate is
// not used: nobody is behind the screen, so this projection is the whole permission.

import { createHash, randomBytes } from "node:crypto";
import {
  type DowntimeReason,
  downtimeReasonOf,
  isRemark,
  PRIORITIES,
  type Priority,
  pmZone,
  type SqliteDriver,
  ulid,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { clip, oneLine } from "./lk-devices.ts";
import { OPEN_WO_STATUSES } from "./notify-rules.ts";
import type { SyncRuntime } from "./runtime.ts";

/** The prefix of every board secret. */
export const BOARD_PREFIX = "lkboard_";
/** `lkboard_` and 32 random bytes in base64url. */
export const BOARD_SECRET_RE = /^lkboard_[A-Za-z0-9_-]{43}$/;
/** A board's name, trimmed. */
export const BOARD_NAME_MAX = 80;

/** Rows each list shows; the rest is «+N more» (contracts §160.4). */
export const BOARD_DOWN_MAX = 12;
export const BOARD_ORDERS_MAX = 12;
export const BOARD_REQUESTS_MAX = 8;
/** Characters of a title, a machine's name, its code, a configurable reason and a number (an ellipsis counts inside). */
export const BOARD_TITLE_MAX = 80;
export const BOARD_MACHINE_NAME_MAX = 60;
export const BOARD_CODE_MAX = 24;
export const BOARD_REASON_MAX = 40;
export const BOARD_NUMBER_MAX = 20;

/** One row of the server-only `board_device` table (migration `0072_board_devices`). */
export interface BoardRow {
  id: string;
  name: string;
  site_id: string;
  token_hash: string;
  hint: string;
  created_by: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

/** One board as `GET /api/admin/boards` lists it: never the secret or the hash. */
export interface BoardSummary {
  id: string;
  name: string;
  site_id: string;
  site_name: string | null;
  hint: string;
  created_by: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

export type CreateBoardResult =
  | { ok: true; row: BoardRow; secret: string }
  | { ok: false; status: 404; error: "site_not_found" };

// ----- the secret ------------------------------------------------------------------------------

/** sha256 (hex) of `"lk-board:" + secret` — another hash domain than sessions, invites, API tokens and device links. */
export function boardSecretHash(secret: string): string {
  return createHash("sha256").update(`lk-board:${secret}`, "utf8").digest("hex");
}

/** The first 4 characters after the prefix (shown `lkboard_AbCd…`). */
export function boardSecretHint(secret: string): string {
  return secret.slice(BOARD_PREFIX.length, BOARD_PREFIX.length + 4);
}

/** A new secret, its hash and its hint. */
export function newBoardSecret(): { secret: string; hash: string; hint: string } {
  const secret = `${BOARD_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { secret, hash: boardSecretHash(secret), hint: boardSecretHint(secret) };
}

// ----- rows ------------------------------------------------------------------------------------

export function boardById(db: SqliteDriver, id: string): BoardRow | undefined {
  return db.get<BoardRow>("SELECT * FROM board_device WHERE id = $id", { id });
}

/** By the hash, through the unique index (the caller controls the preimage, not the hash). */
export function boardByHash(db: SqliteDriver, hash: string): BoardRow | undefined {
  return db.get<BoardRow>("SELECT * FROM board_device WHERE token_hash = $hash", { hash });
}

/** Every board, newest first. */
export function allBoards(db: SqliteDriver): BoardRow[] {
  return db.all<BoardRow>("SELECT * FROM board_device ORDER BY created_at DESC, id DESC");
}

/** A live record of the store (not removed), or null. */
function liveState(runtime: SyncRuntime, entity: string, id: string): EditableState | null {
  const state = runtime.authority.store.get(entity, id);
  return state?.cls === "editable" && !state.fields.deleted_at ? state : null;
}

function text(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" ? v : null;
}

function nonEmpty(fields: Record<string, unknown>, key: string): string | null {
  const v = text(fields, key);
  return v === null || v.trim() === "" ? null : v;
}

function whole(fields: Record<string, unknown>, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// ----- the service -----------------------------------------------------------------------------

export class BoardDevices {
  private readonly runtime: SyncRuntime;

  constructor(runtime: SyncRuntime) {
    this.runtime = runtime;
  }

  summaryOf(row: BoardRow): BoardSummary {
    const site = this.runtime.authority.store.get("site", row.site_id);
    return {
      id: row.id,
      name: row.name,
      site_id: row.site_id,
      site_name: site?.cls === "editable" ? text(site.fields, "name") : null,
      hint: row.hint,
      created_by: row.created_by,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at,
      revoked_at: row.revoked_at,
      revoked_by: row.revoked_by,
    };
  }

  summaries(): BoardSummary[] {
    return allBoards(this.runtime.db).map((row) => this.summaryOf(row));
  }

  /** The live site a board shows, or null (removed). */
  siteOf(row: Pick<BoardRow, "site_id">): EditableState | null {
    return liveState(this.runtime, "site", row.site_id);
  }

  /** Makes a board (contracts §160.2) for a live site. The secret is in the result and nowhere else. */
  create(input: { name: string; siteId: string; by: string }): CreateBoardResult {
    const { runtime } = this;
    if (!liveState(runtime, "site", input.siteId)) {
      return { ok: false, status: 404, error: "site_not_found" };
    }
    const { secret, hash, hint } = newBoardSecret();
    const now = runtime.now();
    const row: BoardRow = {
      id: ulid(now),
      name: input.name,
      site_id: input.siteId,
      token_hash: hash,
      hint,
      created_by: input.by,
      created_at: now,
      last_seen_at: null,
      revoked_at: null,
      revoked_by: null,
    };
    runtime.db.run(
      `INSERT INTO board_device (id, name, site_id, token_hash, hint, created_by, created_at,
         last_seen_at, revoked_at, revoked_by)
       VALUES ($id, $name, $site_id, $token_hash, $hint, $created_by, $created_at, $last_seen_at,
         $revoked_at, $revoked_by)`,
      { ...row },
    );
    return { ok: true, row, secret };
  }

  /** Revokes a board (contracts §160.2). False when it was revoked already (or is none). */
  revoke(id: string, by: string): boolean {
    return (
      this.runtime.db.run(
        "UPDATE board_device SET revoked_at = $now, revoked_by = $by WHERE id = $id AND revoked_at IS NULL",
        { id, by, now: this.runtime.now() },
      ).changes > 0
    );
  }

  /** `last_seen_at`: an authenticated poll, a minute apart at most (contracts §160.3). */
  touch(id: string, now: number): void {
    this.runtime.db.run(
      "UPDATE board_device SET last_seen_at = $now WHERE id = $id AND (last_seen_at IS NULL OR last_seen_at <= $before)",
      { id, now, before: now - 60_000 },
    );
  }
}

// ----- the projection --------------------------------------------------------------------------

export interface BoardMachine {
  code: string | null;
  name: string;
}

export interface BoardList<T> {
  total: number;
  items: T[];
  more: number;
}

export interface BoardDown {
  machine: BoardMachine;
  reason: DowntimeReason;
  reason_label: string | null;
  since: number;
}

export interface BoardOrder {
  number: string | null;
  title: string;
  priority: Priority;
  status: "open" | "in_progress" | "on_hold";
  machine: BoardMachine | null;
}

export interface BoardRequest {
  number: string | null;
  title: string;
  priority: Priority;
  machine: BoardMachine | null;
}

/** `GET /api/board/data` (contracts §160.4). */
export interface BoardData {
  v: 1;
  build: string;
  now: number;
  site: { name: string; timezone: string; locale: "en" | "es" };
  down: BoardList<BoardDown>;
  orders: BoardList<BoardOrder>;
  requests: BoardList<BoardRequest>;
}

/** A line of text no longer than `max` characters; the cut ends with `…`. */
function line(value: string, max: number): string {
  const one = oneLine(value);
  return one.length <= max ? one : `${clip(one, max - 1)}…`;
}

function priorityOf(fields: Record<string, unknown>): Priority {
  const p = fields.priority;
  return (PRIORITIES as readonly unknown[]).includes(p) ? (p as Priority) : "medium";
}

function rankOf(priority: Priority): number {
  return PRIORITIES.indexOf(priority);
}

function listOf<T>(rows: T[], max: number): BoardList<T> {
  const items = rows.slice(0, max);
  return { total: rows.length, items, more: rows.length - items.length };
}

/** The site's language for the screen: Spanish for `es…`, English for everything else. */
function screenLocale(value: unknown): "en" | "es" {
  return typeof value === "string" && /^es([-_]|$)/i.test(value.trim()) ? "es" : "en";
}

/**
 * What the board of `siteId` shows at `now` (contracts §160.4). `siteId` must be a live site (the
 * caller has checked). One request, one pass over each of the three kinds of record; the order and the
 * caps are the contract's.
 */
export function buildBoardData(
  runtime: SyncRuntime,
  siteId: string,
  build: string,
  now: number,
): BoardData {
  const store = runtime.authority.store;
  const site = store.get("site", siteId);
  const siteFields = site?.cls === "editable" ? site.fields : {};

  const machineOf = (assetId: unknown): BoardMachine | null => {
    const asset = typeof assetId === "string" ? liveState(runtime, "asset", assetId) : null;
    if (!asset) return null;
    const code = nonEmpty(asset.fields, "code");
    return {
      code: code === null ? null : line(code, BOARD_CODE_MAX),
      name: line(text(asset.fields, "name") ?? "", BOARD_MACHINE_NAME_MAX),
    };
  };

  // ----- machines in downtime: one row per machine, from its earliest unended stop -----
  const stops = new Map<string, EditableState>();
  for (const stop of store.scan("downtime_event")) {
    if (stop.cls !== "editable" || stop.fields.deleted_at) continue;
    if (stop.fields.site_id !== siteId || stop.fields.ended_at != null) continue;
    const assetId = text(stop.fields, "asset_id");
    const started = whole(stop.fields, "started_at");
    if (!assetId || started === null) continue;
    const first = stops.get(assetId);
    const firstAt = first ? Number(first.fields.started_at) : Number.POSITIVE_INFINITY;
    if (started < firstAt || (started === firstAt && first && stop.entity_id < first.entity_id)) {
      stops.set(assetId, stop);
    }
  }
  const down: Array<BoardDown & { asset: string }> = [];
  for (const [assetId, stop] of stops) {
    const machine = machineOf(assetId);
    if (!machine) continue;
    const reason = downtimeReasonOf(stop.fields.reason);
    const defId = text(stop.fields, "reason_def_id");
    // A deleted definition still names the stops that carry it (§86.1), so it is read as stored.
    const def = reason === "other" && defId ? store.get("downtime_reason_def", defId) : undefined;
    const label = def?.cls === "editable" ? nonEmpty(def.fields, "label") : null;
    down.push({
      asset: assetId,
      machine,
      reason,
      reason_label: label === null ? null : line(label, BOARD_REASON_MAX),
      since: Number(stop.fields.started_at),
    });
  }
  down.sort((a, b) => a.since - b.since || (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0));

  // ----- open work orders and new requests: priority first, then the longest waiting -----
  interface Ranked<T> {
    id: string;
    rank: number;
    created: number;
    row: T;
  }
  const byPriority = <T>(a: Ranked<T>, b: Ranked<T>): number =>
    b.rank - a.rank || a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const orders: Array<Ranked<BoardOrder>> = [];
  for (const wo of store.scan("work_order")) {
    if (wo.cls !== "editable" || wo.fields.deleted_at || wo.fields.site_id !== siteId) continue;
    const status = String(wo.fields.status ?? "open");
    if (!(OPEN_WO_STATUSES as readonly string[]).includes(status)) continue;
    const priority = priorityOf(wo.fields);
    const number = nonEmpty(wo.fields, "number");
    orders.push({
      id: wo.entity_id,
      rank: rankOf(priority),
      created: whole(wo.fields, "created_at") ?? 0,
      row: {
        number: number === null ? null : line(number, BOARD_NUMBER_MAX),
        title: line(text(wo.fields, "title") ?? "", BOARD_TITLE_MAX),
        priority,
        status: status as BoardOrder["status"],
        machine: machineOf(wo.fields.asset_id),
      },
    });
  }
  orders.sort(byPriority);

  const requests: Array<Ranked<BoardRequest>> = [];
  for (const req of store.scan("request")) {
    if (req.cls !== "editable" || req.fields.deleted_at || req.fields.site_id !== siteId) continue;
    if (String(req.fields.status ?? "new") !== "new") continue;
    // Contracts §165.4: the board has no sign-in and no read check, so a remark is never listed.
    if (isRemark(req.fields)) continue;
    const priority = priorityOf(req.fields);
    const number = nonEmpty(req.fields, "number");
    requests.push({
      id: req.entity_id,
      rank: rankOf(priority),
      created: whole(req.fields, "created_at") ?? 0,
      row: {
        number: number === null ? null : line(number, BOARD_NUMBER_MAX),
        title: line(text(req.fields, "title") ?? "", BOARD_TITLE_MAX),
        priority,
        machine: machineOf(req.fields.asset_id),
      },
    });
  }
  requests.sort(byPriority);

  return {
    v: 1,
    build,
    now,
    site: {
      name: line(text(siteFields, "name") ?? "", BOARD_TITLE_MAX),
      timezone: pmZone(siteFields.timezone),
      locale: screenLocale(siteFields.locale),
    },
    down: listOf(
      down.map(({ machine, reason, reason_label, since }) => ({
        machine,
        reason,
        reason_label,
        since,
      })),
      BOARD_DOWN_MAX,
    ),
    orders: listOf(
      orders.map((o) => o.row),
      BOARD_ORDERS_MAX,
    ),
    requests: listOf(
      requests.map((r) => r.row),
      BOARD_REQUESTS_MAX,
    ),
  };
}
