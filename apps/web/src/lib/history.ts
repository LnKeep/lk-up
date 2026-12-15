// The history of a record (contracts §117.13–117.15): the client of `GET /api/history/:entity/:id`
// and the pure part of a line in words. Online only: the phone's replica holds no history. The
// wording (labels, names, dates) is the component's (`components/RecordHistory.tsx`); what is
// decided here is which rows a line shows and which of them say only that something changed.

import type { OpKind } from "@lkup/schema";
import { createContext, useContext } from "react";
import { SyncError } from "../sync/transport.ts";
import { fieldSpecs, isHiddenField } from "./payload-form.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/** The records that have a History button: the entities the route serves (contracts §117.9). */
export const HISTORY_ENTITIES = [
  "work_order",
  "request",
  "asset",
  "part",
  "pm_schedule",
  "procedure",
  "vendor",
  "purchase_order",
  // Contracts §147.6: a stop's own history (the Downtime block).
  "downtime_event",
  // Contracts §164.4: a component's own history (sent for repair, back in stock).
  "component_instance",
] as const;
export type HistoryEntity = (typeof HISTORY_ENTITIES)[number];

/** A text longer than this is «changed», not shown (contracts §117.15). */
export const HISTORY_TEXT_MAX = 60;
/** A line synced later than this after it was made says so (contracts §117.15). */
export const HISTORY_LATE_MS = 10 * 60_000;

export type HistoryKind = "create" | "update" | "delete" | "restore" | "append" | "retract";

/** A value too long to keep: its length stands for it (contracts §117.3). */
export interface LongValue {
  $long: number;
}

export interface HistoryField {
  field: string;
  before: unknown;
  after: unknown;
}

/** One line of the answer; raw values, no names. */
export interface HistoryLine {
  id: number;
  at: number;
  received_at: number;
  actor_id: string;
  /** The kind of node that sent it: `phone`, `browser`, `station`, `server`, ... */
  node: string;
  entity: string;
  entity_id: string;
  kind: HistoryKind;
  fields: HistoryField[];
  reason: string | null;
  /**
   * Contracts §119.16: the automation rule that made the change; `name` is null for a reader who
   * does not read like a technician at the record's site. Absent from a server that predates rules.
   */
  rule?: { id: string; name: string | null } | null;
  /**
   * Contracts §147.6: the LineKeeper On device that made the change; `name` is null for a reader who
   * does not read like a technician at the record's site. Absent from a server that predates it.
   */
  device?: { id: string; name: string | null } | null;
}

export interface HistoryAnswer {
  entity: string;
  id: string;
  lines: HistoryLine[];
  /** The `before` of the next page; null at the end. */
  next: number | null;
  /** The record's own create is in the history. */
  complete: boolean;
  /** From when the history is complete, in ms; null when it holds everything. */
  since: number | null;
}

export function isLongValue(value: unknown): value is LongValue {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { $long?: unknown }).$long === "number"
  );
}

type FetchLike = typeof fetch;

/** `GET /api/history/:entity/:id`. Failures are `SyncError { status, code }`; a lost network rejects. */
export class HistoryApi {
  private readonly fetchFn: FetchLike;

  constructor(opts: { fetch?: FetchLike } = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  async page(
    entity: string,
    id: string,
    opts: { before?: number | null; limit?: number } = {},
  ): Promise<HistoryAnswer> {
    const q = new URLSearchParams();
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.before !== undefined && opts.before !== null) q.set("before", String(opts.before));
    const query = q.size > 0 ? `?${q}` : "";
    const res = await this.fetchFn(
      apiUrl(`/api/history/${encodeURIComponent(entity)}/${encodeURIComponent(id)}${query}`),
      {
        method: "GET",
        headers: { accept: "application/json", ...authHeaders() },
        cache: "no-store",
      },
    );
    if (!res.ok) {
      let code = `http_${res.status}`;
      try {
        const parsed = (await res.json()) as { error?: unknown };
        if (typeof parsed.error === "string") code = parsed.error;
      } catch {
        // no JSON body
      }
      throw new SyncError(res.status, code);
    }
    return (await res.json()) as HistoryAnswer;
  }
}

export const HistoryApiContext = createContext<HistoryApi>(new HistoryApi());

export function useHistoryApi(): HistoryApi {
  return useContext(HistoryApiContext);
}

/** The fields of a work order's own update its status line already says (contracts §117.15). */
const STATUS_SIDE_FIELDS: ReadonlySet<string> = new Set([
  "status",
  "hold_reason",
  "hold_reason_def_id",
  "closed_at",
  "closed_by",
]);

/** A row of a line: a field and its two sides, and whether to say only that it changed. */
export interface HistoryRow extends HistoryField {
  /** A side is `$long`, the input is a textarea or JSON, or a text is over 60 characters. */
  changed: boolean;
}

/** The op kind whose payload schema describes the fields of a line of this kind. */
function opKindOf(kind: HistoryKind): OpKind {
  switch (kind) {
    case "create":
    case "append":
    case "retract":
      return kind;
    default:
      return "update";
  }
}

/**
 * The rows a line shows under its heading (contracts §117.15): the fields without the ones that
 * are only plumbing — hidden fields, `retracts`, a value equal to the root's id (the child's
 * pointer to the page it is on), the `entity` / `entity_id` pair, `site_id` except on an update,
 * and, on the root work order's own update, what its status line says. A row whose value would be
 * a wall of text — a `$long` side, a textarea or JSON input, a text over 60 characters — is
 * marked `changed`. A side the replica cannot name is the component's to mark.
 */
export function historyFieldRows(
  line: HistoryLine,
  root: { entity: string; id: string },
): HistoryRow[] {
  const own = line.entity === root.entity && line.entity_id === root.id;
  const specs = fieldSpecs(line.entity, opKindOf(line.kind)) ?? [];
  const rows: HistoryRow[] = [];
  for (const { field, before, after } of line.fields) {
    if (isHiddenField(field) || field === "retracts") continue;
    if (field === "entity" || field === "entity_id") continue;
    if (field === "site_id" && line.kind !== "update") continue;
    if (own && line.entity === "work_order" && line.kind === "update") {
      if (STATUS_SIDE_FIELDS.has(field)) continue;
    }
    if (before === root.id || after === root.id) continue;
    const input = specs.find((s) => s.name === field)?.input.kind;
    const longText = (v: unknown) => typeof v === "string" && v.length > HISTORY_TEXT_MAX;
    const changed =
      isLongValue(before) ||
      isLongValue(after) ||
      input === "textarea" ||
      input === "json" ||
      longText(before) ||
      longText(after);
    rows.push({ field, before, after, changed });
  }
  return rows;
}

/** Whether a line reached the server long after it was made (an offline edit synced later). */
export function syncedLate(line: Pick<HistoryLine, "at" | "received_at">): boolean {
  return line.received_at - line.at > HISTORY_LATE_MS;
}

/** What a component's own update line is about (contracts §164.4). */
export type ComponentTransition = "sent_for_repair" | "back_in_stock";

/**
 * Whether a line of a component's own history is the unit leaving for repair (`status` became
 * `at_repair`) or coming home (`status` became `spare` from `removed` or `at_repair`; the only write
 * that makes an existing unit a spare). Anything else is an ordinary change, shown by its rows.
 */
export function componentTransitionOf(line: HistoryLine): ComponentTransition | null {
  if (line.entity !== "component_instance" || line.kind !== "update") return null;
  const status = line.fields.find((f) => f.field === "status");
  if (!status) return null;
  if (status.after === "at_repair") return "sent_for_repair";
  if (status.after === "spare" && (status.before === "removed" || status.before === "at_repair")) {
    return "back_in_stock";
  }
  return null;
}
