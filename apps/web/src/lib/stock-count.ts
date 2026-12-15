// Inventory count sessions in the app (contracts §104): the sessions and lines of the replica, who
// may do what (the matrix), the writes — start, a count line, the close as one batch of `count`
// movements followed by the status, cancel — the rows of a session's list with the flags, and the
// scan of a part label inside a count. The rules themselves (scope, the count of a part, the close,
// the flags) are `@lkup/schema`'s `stock-count.ts`, shared with the authority's tests.

import {
  type Actor,
  type CountLine,
  type CountMovement,
  type CountResultLine,
  canWrite,
  closeMovements,
  countResult,
  countScope,
  isCountUnit,
  type MovedAfter,
  planCountClose,
  STOCK_COUNT_STATUSES,
  type StockCountStatus,
  ulid,
} from "@lkup/schema";
import type { AppendRow, EditableState, LocalWrite } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";
import { parsePartQr } from "./part-qr.ts";
import { movementWrite, type PartData, type PartRef, type PartRow } from "./parts.tsx";

/** A count session as the screens read it. */
export interface CountRow {
  id: string;
  site_id: string;
  storeroom_id: string;
  category_id: string | null;
  bin_prefix: string | null;
  blind: boolean;
  note: string | null;
  status: StockCountStatus;
  started_by: string;
  created_at: number;
  closed_at: number | null;
  closed_by: string | null;
}

/** A count line as the screens read it. */
export interface CountLineRow extends CountLine {
  site_id: string;
  note: string | null;
  retracts: string | null;
  retracted_by: string | null;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function statusOf(v: unknown): StockCountStatus {
  return typeof v === "string" && (STOCK_COUNT_STATUSES as readonly string[]).includes(v)
    ? (v as StockCountStatus)
    : "open";
}

export function toCountRow(s: EditableState): CountRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    storeroom_id: fieldString(s, "storeroom_id") ?? "",
    category_id: fieldString(s, "category_id"),
    bin_prefix: fieldString(s, "bin_prefix"),
    blind: s.fields.blind === true || s.fields.blind === 1,
    note: fieldString(s, "note"),
    status: statusOf(s.fields.status),
    started_by: fieldString(s, "started_by") ?? "",
    created_at: num(s.fields.created_at) ?? 0,
    closed_at: num(s.fields.closed_at),
    closed_by: fieldString(s, "closed_by"),
  };
}

export function toCountLineRow(r: AppendRow): CountLineRow {
  return {
    id: r.entity_id,
    site_id: fieldString(r, "site_id") ?? "",
    count_id: fieldString(r, "count_id") ?? "",
    part_id: fieldString(r, "part_id") ?? "",
    qty: num(r.fields.qty) ?? 0,
    note: fieldString(r, "note"),
    by: fieldString(r, "by") ?? "",
    at: num(r.fields.at) ?? 0,
    retracts: fieldString(r, "retracts"),
    retracted_by: r.retracted_by,
  };
}

export interface StockCountData {
  /** Every session, newest first (open and finished). */
  counts: CountRow[];
  byId: Map<string, CountRow>;
  /** Every count line, retracted ones and retract rows included. */
  lines: CountLineRow[];
}

/** The count sessions and lines of the replica's view. */
export function useStockCounts(): StockCountData {
  const countStates = useReplica("stock_count");
  const lineStates = useReplica("stock_count_line");
  return useMemo(() => {
    const counts: CountRow[] = [];
    for (const s of countStates) {
      if (s.cls === "editable" && s.fields.deleted_at == null) counts.push(toCountRow(s));
    }
    counts.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
    const lines: CountLineRow[] = [];
    for (const s of lineStates) if (s.cls === "row") lines.push(toCountLineRow(s));
    return { counts, byId: new Map(counts.map((c) => [c.id, c])), lines };
  }, [countStates, lineStates]);
}

/** Whether the person may start, close and cancel counts at this site (a manager there). */
export function mayManageCounts(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "stock_count", "create", { site_id: siteId }).ok;
}

/** Whether the person may count at this site (technicians and up there). */
export function mayCount(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "stock_count_line", "append", { site_id: siteId }).ok;
}

/** The open session of a storeroom on this device (contracts §104.1: one at a time), if any. */
export function openCountOf(
  counts: readonly CountRow[],
  storeroomId: string,
): CountRow | undefined {
  return counts.find((c) => c.storeroom_id === storeroomId && c.status === "open");
}

export interface StartCountInput {
  site_id: string;
  storeroom_id: string;
  category_id: string | null;
  bin_prefix: string | null;
  blind: boolean;
  note: string | null;
  started_by: string;
}

/** The create of a session (contracts §104.1); its id is fresh so the page can open it at once. */
export function startCountWrite(input: StartCountInput): LocalWrite {
  const bin = input.bin_prefix?.trim() ?? "";
  const note = input.note?.trim() ?? "";
  return {
    entity: "stock_count",
    entity_id: ulid(),
    kind: "create",
    payload: {
      site_id: input.site_id,
      storeroom_id: input.storeroom_id,
      category_id: input.category_id,
      bin_prefix: bin === "" ? null : bin,
      blind: input.blind,
      note: note === "" ? null : note,
      status: "open",
      started_by: input.started_by,
    },
  };
}

/** One count of one part (contracts §104.2); `by` and `at` are the node's. */
export function countLineWrite(
  session: Pick<CountRow, "id" | "site_id">,
  partId: string,
  qty: number,
  note?: string | null,
): LocalWrite {
  const payload: Record<string, unknown> = {
    site_id: session.site_id,
    count_id: session.id,
    part_id: partId,
    qty,
  };
  const text = note?.trim() ?? "";
  if (text !== "") payload.note = text;
  return { entity: "stock_count_line", kind: "append", payload };
}

/**
 * The close of a session (contracts §104.5), for one `writeMany`: one `count` movement per
 * non-zero difference (`unit_cost_at` the part's cost now), then the status with who and when.
 */
export function closeCountWrites(input: {
  session: CountRow;
  lines: readonly CountLine[];
  movements: readonly CountMovement[];
  unitCost: (partId: string) => number | null;
  by: string;
  now: number;
}): LocalWrite[] {
  const { session } = input;
  const plan = planCountClose({ session, lines: input.lines, movements: input.movements });
  const writes = closeMovements(session, plan).map((m) =>
    movementWrite({
      site_id: session.site_id,
      part_id: m.part_id,
      storeroom_id: m.storeroom_id,
      delta: m.delta,
      reason: "count",
      count_id: m.count_id,
      unit_cost_at: input.unitCost(m.part_id),
    }),
  );
  writes.push({
    entity: "stock_count",
    entity_id: session.id,
    kind: "update",
    payload: { status: "closed", closed_at: input.now, closed_by: input.by },
  });
  return writes;
}

/** Cancel: the status with who and when, no movement (contracts §104.5). */
export function cancelCountWrite(
  session: Pick<CountRow, "id">,
  by: string,
  now: number,
): LocalWrite {
  return {
    entity: "stock_count",
    entity_id: session.id,
    kind: "update",
    payload: { status: "cancelled", closed_at: now, closed_by: by },
  };
}

/** What `parseCount` answers: the number, or why the text is not one. */
export type CountProblem = "empty" | "not_a_number" | "negative" | "not_whole";

/** A counted quantity as typed: zero or more, whole for a unit that counts things. */
export function parseCount(raw: string, unit: string): { qty: number } | { problem: CountProblem } {
  const text = raw.trim();
  if (text === "") return { problem: "empty" };
  const normalised = text.replace(/\s/g, "").replace(",", ".");
  if (/^-/.test(normalised)) return { problem: "negative" };
  if (!/^[+]?\d*\.?\d+$/.test(normalised)) return { problem: "not_a_number" };
  const qty = Number(normalised);
  if (!Number.isFinite(qty)) return { problem: "not_a_number" };
  if (isCountUnit(unit) && !Number.isInteger(qty)) return { problem: "not_whole" };
  return { qty };
}

/** One part of a session's list. */
export interface CountListRow {
  part: PartRow;
  /** On-hand in the storeroom on this device now. */
  expected: number;
  /** The count (the latest live line), or null when nobody counted it yet. */
  line: CountLineRow | null;
  /** Every live line of the part, oldest first (who counted what and when). */
  history: CountLineRow[];
  /** `counted − on-hand at the count`; null while not counted. */
  difference: number | null;
  /** Moved after its count (kept on top of it), or null. */
  moved_after: MovedAfter | null;
  /** Counts by several people that disagree (each one's latest), or empty. */
  differing: CountLineRow[];
  /** Counted though outside the scope (found on the shelf). */
  found: boolean;
  /** Closed sessions: what the close wrote, and what changed since (≠ 0 = flag). */
  applied: number | null;
  gap: number | null;
  /** Closed sessions: the latest line came after the close. */
  after_close: boolean;
}

const binCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The bin, then the code: the walk through the shelves. */
function shelfOrder(a: PartRow, b: PartRow): number {
  const bin = binCollator.compare(a.bin ?? "￿", b.bin ?? "￿");
  if (bin !== 0) return bin;
  return binCollator.compare(a.code ?? a.name, b.code ?? b.name);
}

/**
 * The rows of a session's list (contracts §104.4, 104.6): the parts in scope plus the ones counted
 * anyway, each with its expected quantity, its count and the flags; not counted first, then by bin
 * and code.
 */
export function countListRows(input: {
  session: CountRow;
  data: Pick<PartData, "parts" | "movements" | "roomLimits" | "storeroomBySite" | "stockIn">;
  lines: readonly CountLineRow[];
}): CountListRow[] {
  const { session, data } = input;
  const mine = input.lines.filter((l) => l.count_id === session.id);
  const live = mine.filter((l) => l.retracts === null && l.retracted_by === null);
  const parts = data.parts;
  const limited = new Set(
    data.roomLimits.filter((r) => r.storeroom_id === session.storeroom_id).map((r) => r.part_id),
  );
  const isDefault = data.storeroomBySite.get(session.site_id)?.id === session.storeroom_id;
  const inScopeNoLines = new Set(
    countScope({
      session,
      parts,
      movements: data.movements,
      limitedParts: limited,
      isDefault,
      lines: [],
    }).map((p) => p.id),
  );
  const scoped = countScope({
    session,
    parts,
    movements: data.movements,
    limitedParts: limited,
    isDefault,
    lines: live,
  });
  const closed = session.status === "closed";
  const results = new Map<string, CountResultLine>(
    countResult({ session, lines: live, movements: data.movements }).map((r) => [r.part_id, r]),
  );
  const byPart = new Map<string, CountLineRow[]>();
  for (const l of live) {
    let list = byPart.get(l.part_id);
    if (!list) {
      list = [];
      byPart.set(l.part_id, list);
    }
    list.push(l);
  }
  const rows: CountListRow[] = scoped.map((p) => {
    const r = results.get(p.id);
    const history = (byPart.get(p.id) ?? []).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    const line = (r?.line as CountLineRow | undefined) ?? null;
    return {
      part: p,
      expected: data.stockIn(p.id, session.storeroom_id),
      line,
      history,
      difference: r ? r.difference : null,
      moved_after: r?.moved_after ?? null,
      differing: (r?.differing ?? []) as CountLineRow[],
      found: !inScopeNoLines.has(p.id),
      applied: closed && r ? r.applied : null,
      gap: closed && r ? r.gap : null,
      after_close:
        closed && line !== null && session.closed_at !== null && line.at > session.closed_at,
    };
  });
  return rows.sort((a, b) => {
    const counted = Number(a.line !== null) - Number(b.line !== null);
    return counted !== 0 ? counted : shelfOrder(a.part, b.part);
  });
}

/** What a scan or a typed code inside a count answers. */
export type CountScan =
  | { part: PartRow }
  | { error: "unreadable" | "other_instance" | "not_found" | "other_site" };

/**
 * A scanned label or a typed code inside a count (contracts §104.7): a part label of this server
 * (or a removed duplicate's, which leads to the kept part, §94.2), a bare id, or a code looked up
 * among the parts of the session's site and the org-wide ones.
 */
export function resolveCountScan(input: {
  text: string;
  session: Pick<CountRow, "site_id">;
  parts: readonly PartRow[];
  refs: readonly PartRef[];
  instanceId: string | null;
}): CountScan {
  const target = parsePartQr(input.text);
  if (!target) return { error: "unreadable" };
  const ofSite = (p: PartRow) => p.site_id === null || p.site_id === input.session.site_id;
  if ("id" in target) {
    if (target.instance_id && input.instanceId && target.instance_id !== input.instanceId) {
      return { error: "other_instance" };
    }
    const ref = input.refs.find((r) => r.id === target.id);
    const id = ref?.merged_into ?? target.id;
    const part = input.parts.find((p) => p.id === id);
    if (!part) return { error: "not_found" };
    return ofSite(part) ? { part } : { error: "other_site" };
  }
  const matches = input.parts.filter((p) => p.code && p.code.toUpperCase() === target.code);
  const here = matches.find(ofSite);
  if (here) return { part: here };
  return { error: matches.length > 0 ? "other_site" : "not_found" };
}

/** Whether a session's scope names anything (a category or a bin prefix). */
export function isNarrowed(session: Pick<CountRow, "category_id" | "bin_prefix">): boolean {
  return session.category_id !== null || (session.bin_prefix ?? "").trim() !== "";
}
