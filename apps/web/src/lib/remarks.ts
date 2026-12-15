// Operator remarks (contracts §165): «Tell the mechanic» sends a few words, a photo or a voice note
// to the technicians of the site. A remark is a `request` row of kind `remark`; the helpers here are
// the pure part of its screens — what a request state is, how the typed text becomes the row's
// `title` and `description`, which remarks a machine has — and carry no React.

import { type Actor, canWrite, isFloorOnlyRemark, isRemark } from "@lkup/schema";
import {
  type RequestListRow,
  type RequestRowLookups,
  requestListRow,
} from "@lkup/schema/report-data";
import type { AppendRow, EditableState, EntityState } from "@lkup/sync";
import { fieldString } from "../sync/replica.ts";
import type { QuerySpec } from "./list-query.ts";
import { reportedAt } from "./requests.tsx";

/** The first line of the text becomes the title, cut here on a word boundary (contracts §165.1). */
export const REMARK_TITLE_MAX = 120;
/** Photos per remark, as Report a problem (the camera takes one at a time). */
export const REMARK_PHOTOS_MAX = 6;
/** The landing lists this many of the machine's remarks; the rest are behind «All remarks». */
export const MACHINE_REMARKS_SHOWN = 5;

/** Whether a replica state is a remark (an absent `kind` is a request). */
export function isRemarkState(req: EditableState): boolean {
  return isRemark(req.fields);
}

/** Whether a replica state is a floor-only remark (managers and viewers never receive one). */
export function isFloorOnlyState(req: EditableState): boolean {
  return isFloorOnlyRemark(req.fields);
}

/** Whether a replica state is a request in the old sense: what triage, counters and lists are about. */
export function isPlainRequest(req: EditableState): boolean {
  return !isRemark(req.fields);
}

/**
 * The first line of `text` cut at `REMARK_TITLE_MAX` characters on a word boundary, with `…` when it
 * was cut; blank text gives "".
 */
export function remarkTitle(text: string): string {
  const first = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (first.length <= REMARK_TITLE_MAX) return first;
  const cut = first.slice(0, REMARK_TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export interface RemarkWords {
  title: string;
  /** The whole text when the title is shorter than it; null when the title says all of it. */
  description: string | null;
}

/**
 * The words a remark is written with (contracts §165.1): the title is the text's first line, the
 * description the whole text when there is more than the title; no text at all → `fallback` («Voice
 * note» or «Photo», in the writer's language, written once) and no description.
 */
export function remarkWords(text: string, fallback: string): RemarkWords {
  const whole = text.trim();
  if (whole === "") return { title: fallback, description: null };
  const title = remarkTitle(whole);
  return { title, description: title === whole ? null : whole };
}

/** The machine's `new` remarks, newest first (the scan landing lists them; the replica holds only what is readable). */
export function remarksOf(requests: readonly EditableState[], assetId: string): EditableState[] {
  return requests
    .filter(
      (r) =>
        isRemark(r.fields) &&
        r.fields.asset_id === assetId &&
        (fieldString(r, "status") ?? "new") === "new",
    )
    .sort((a, b) => reportedAt(b) - reportedAt(a) || b.entity_id.localeCompare(a.entity_id));
}

/**
 * The Remarks tab of `/requests` (contracts §165.7): `?kind=remark` lists remarks, `&asset=<id>`
 * narrows them to one machine and its parts like every request list (§39). The spec is the page's
 * own; the request lists' spec does not know `kind`, so a status tab clicked from here drops it.
 */
export const REMARK_LIST_SPEC: QuerySpec = {
  filters: [{ key: "kind", values: ["remark"], single: true }, { key: "asset" }],
  sorts: [],
};

/** The Remarks tab, optionally narrowed to one machine (the scan landing's «All remarks»). */
export function remarksListPath(assetId?: string | null): string {
  return assetId
    ? `/requests?kind=remark&asset=${encodeURIComponent(assetId)}`
    : "/requests?kind=remark";
}

/** A remark as the Remarks tab lists it: the request list's row, and whether managers are kept from it. */
export interface RemarkRow extends RequestListRow {
  floorOnly: boolean;
}

/**
 * The remarks among `requests` as list rows. The replica holds exactly the remarks its person may
 * read (the matrix), so nothing is hidden here: a floor-only row is on a device only where its
 * person may see it, and it carries its tag.
 */
export function remarkRows(
  requests: readonly EditableState[],
  lookups: RequestRowLookups,
): RemarkRow[] {
  return requests
    .filter((r) => isRemark(r.fields))
    .map((r) => ({ ...requestListRow(r, lookups), floorOnly: isFloorOnlyRemark(r.fields) }));
}

/** Newest first, of the machines in `assets` when given (a machine and its parts, from the place index). */
export function listRemarks(
  rows: readonly RemarkRow[],
  assets: ReadonlySet<string> | null,
): RemarkRow[] {
  return rows
    .filter((r) => !assets || (r.assetId !== null && assets.has(r.assetId)))
    .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id));
}

/** The state the remark's page opens with after a send: it says «Sent to the mechanics» once. */
export interface RemarkSentState {
  sent?: boolean;
  /** The first photo or take that could not be attached (the queue takes the rest). */
  photoError?: string;
}

// ----- the mechanic's answer (contracts §166) -----

/**
 * The live «Seen» rows on a remark (contracts §166.2): comments of kind `seen` that were not taken
 * back, any author, in the order they were pressed. `comments` is the replica's whole comment table.
 */
export function liveSeenRows(comments: readonly EntityState[], requestId: string): AppendRow[] {
  return comments
    .filter(
      (c): c is AppendRow =>
        c.cls === "row" &&
        c.retracted_by === null &&
        c.fields.retracts == null &&
        c.fields.entity === "request" &&
        c.fields.entity_id === requestId &&
        c.fields.kind === "seen",
    )
    .sort((a, b) => seenAt(a) - seenAt(b) || a.entity_id.localeCompare(b.entity_id));
}

function seenAt(row: AppendRow): number {
  return typeof row.fields.at === "number" ? row.fields.at : 0;
}

/** Who pressed a «Seen» row: the comment's author. */
function seenBy(row: AppendRow): string {
  return typeof row.fields.by === "string" ? row.fields.by : row.actor_id;
}

/**
 * Each person's first live «Seen» on the remark, earliest first (contracts §166.1: a row per press,
 * each person's first counts, a repeat by the same person adds nothing).
 */
export function firstSeenRows(comments: readonly EntityState[], requestId: string): AppendRow[] {
  const seen = new Set<string>();
  const out: AppendRow[] = [];
  for (const row of liveSeenRows(comments, requestId)) {
    const by = seenBy(row);
    if (seen.has(by)) continue;
    seen.add(by);
    out.push(row);
  }
  return out;
}

/** Whether the person has a live «Seen» on the remark: the button reads pressed (contracts §166.2). */
export function hasSeen(
  comments: readonly EntityState[],
  requestId: string,
  personId: string | null,
): boolean {
  return personId !== null && liveSeenRows(comments, requestId).some((r) => seenBy(r) === personId);
}

/** The name a «Seen» row carries: the person's row when the replica holds it, else the row's own snapshot. */
export function seenName(row: AppendRow, names: ReadonlyMap<string, string>): string | null {
  const snapshot = row.fields.by_name;
  return (
    names.get(seenBy(row)) ?? (typeof snapshot === "string" && snapshot !== "" ? snapshot : null)
  );
}

/** The live «Fixed» rows on a remark (contracts §166.3): comments of kind `fixed`, in the order written. */
export function liveFixedRows(comments: readonly EntityState[], requestId: string): AppendRow[] {
  return comments
    .filter(
      (c): c is AppendRow =>
        c.cls === "row" &&
        c.retracted_by === null &&
        c.fields.retracts == null &&
        c.fields.entity === "request" &&
        c.fields.entity_id === requestId &&
        c.fields.kind === "fixed",
    )
    .sort((a, b) => seenAt(a) - seenAt(b) || a.entity_id.localeCompare(b.entity_id));
}

/**
 * The «Fixed» row the remark's line is read from (contracts §166.4): when two mechanics fixed one
 * remark offline both rows stand and the line names the one whose work order the remark points at
 * (`triaged_by`), else the earliest.
 */
export function fixedRowOf(
  comments: readonly EntityState[],
  requestId: string,
  triagedBy: string | null,
): AppendRow | null {
  const rows = liveFixedRows(comments, requestId);
  return (
    (triagedBy !== null ? rows.find((r) => seenBy(r) === triagedBy) : undefined) ?? rows[0] ?? null
  );
}

/** The writer reads «Seen by Tom · 14:05» while the remark is new. */
export interface RemarkSeenAnswer {
  kind: "seen";
  /** The earliest mechanic who saw it; null when neither a person row nor a snapshot names them. */
  name: string | null;
  /** When they pressed it. */
  at: number;
  /** How many others saw it as well. */
  more: number;
}

/** …and «Fixed by Tom · 14:40 — belt tightened» once a mechanic recorded the quick fix. */
export interface RemarkFixedAnswer {
  kind: "fixed";
  name: string | null;
  at: number;
  /** The `fixed` comment's body: the mechanic's line, else «Voice note», else «Fixed». */
  text: string;
  /** The remark's work order (`work_order_id`), the link of the mechanic's own screens. */
  workOrderId: string | null;
}

/** What the writer reads of the mechanic's answer (contracts §166.6). */
export type RemarkAnswer = RemarkSeenAnswer | RemarkFixedAnswer;

/** What `remarkAnswer` needs of the remark itself besides its id and status. */
export interface RemarkAnswerRemark {
  /** Who triaged it: the mechanic whose quick fix the line names. */
  triagedBy?: string | null;
  workOrderId?: string | null;
}

/**
 * Contracts §166.6: a `new` remark with «Seen» rows reads «Seen by Tom · 14:05» (the earliest, and
 * how many more); an `accepted` one with a `fixed` row reads «Fixed by Tom · 14:40 — belt
 * tightened». An `accepted` remark without a `fixed` row (an older build's Accept) and any other
 * status say nothing here (the page's own status line does). Pure and offline: names come from the
 * replica's people, else from the rows' snapshots.
 */
export function remarkAnswer(
  requestId: string,
  status: string,
  comments: readonly EntityState[],
  names: ReadonlyMap<string, string>,
  remark: RemarkAnswerRemark = {},
): RemarkAnswer | null {
  if (status === "accepted") {
    const row = fixedRowOf(comments, requestId, remark.triagedBy ?? null);
    if (!row) return null;
    const body = row.fields.body;
    return {
      kind: "fixed",
      name: seenName(row, names),
      at: seenAt(row),
      text: typeof body === "string" ? body.trim() : "",
      workOrderId: remark.workOrderId ?? null,
    };
  }
  if (status !== "new") return null;
  const rows = firstSeenRows(comments, requestId);
  const first = rows[0];
  if (!first) return null;
  return { kind: "seen", name: seenName(first, names), at: seenAt(first), more: rows.length - 1 };
}

/**
 * Whether the person may mark the remark Seen (contracts §166.2): it is `new` and the matrix lets
 * them append a `seen` comment on it — whoever may change its status, never its writer, nobody for a
 * floor-only remark they cannot read. The button asks the same predicate the server does.
 */
export function maySeen(
  actor: Actor | null,
  personId: string | null,
  remark: EditableState,
): boolean {
  if (actor === null || personId === null || !isRemark(remark.fields)) return false;
  if ((fieldString(remark, "status") ?? "new") !== "new") return false;
  const row = { id: remark.entity_id, ...remark.fields };
  return canWrite(
    actor,
    "comment",
    "append",
    { entity: "request", entity_id: remark.entity_id, body: "Seen", kind: "seen", by: personId },
    undefined,
    { parent: () => row },
  ).ok;
}

/** The minutes the Fixed sheet offers as one tap; «Other» takes any number up to a day. */
export const FIXED_MINUTES = [5, 15, 30, 60] as const;

/**
 * Whether the person may answer the remark with **Fixed** (contracts §166.1): it is `new`, has a
 * machine that still exists, the matrix lets them append a `fixed` comment on it (whoever may change
 * its status — a technician of the site, a manager or an administrator who reads it; never its writer,
 * an operator or a viewer) and create the finished work order that comes with it, assigned to
 * themselves (a custom role without «Create work orders» has none). The button asks the same
 * predicates the server does.
 */
export function mayFix(
  actor: Actor | null,
  personId: string | null,
  remark: EditableState,
  assetLive: boolean,
): boolean {
  if (actor === null || personId === null || !assetLive || !isRemark(remark.fields)) return false;
  if ((fieldString(remark, "status") ?? "new") !== "new") return false;
  const siteId = fieldString(remark, "site_id");
  const assetId = fieldString(remark, "asset_id");
  if (!siteId || !assetId) return false;
  const row = { id: remark.entity_id, ...remark.fields };
  const answers = canWrite(
    actor,
    "comment",
    "append",
    {
      entity: "request",
      entity_id: remark.entity_id,
      body: "Fixed",
      kind: "fixed",
      by: personId,
    },
    undefined,
    { parent: () => row },
  ).ok;
  return (
    answers &&
    canWrite(actor, "work_order", "create", {
      site_id: siteId,
      asset_id: assetId,
      type: "corrective",
      status: "done",
      quick_fix: true,
      assignee_id: personId,
    }).ok
  );
}

/**
 * Whether the person may record a **Quick fix** on a machine with no remark behind it (contracts
 * §166.8): the matrix lets them create the finished work order, assigned to themselves, at the
 * machine's site — a technician, a manager or an administrator; never an operator or a viewer, and not
 * a custom role without «Create work orders». The tile and the button ask what the server asks.
 */
export function mayQuickFix(actor: Actor | null, siteId: string | null, assetId: string): boolean {
  if (actor === null || siteId === null) return false;
  return canWrite(actor, "work_order", "create", {
    site_id: siteId,
    asset_id: assetId,
    type: "corrective",
    status: "done",
    quick_fix: true,
    assignee_id: actor.person_id,
  }).ok;
}

/**
 * Whether the person may make a work order from the remark (contracts §166.7): it is `new`, its
 * machine still exists, the matrix lets them move its status to `accepted` with a work order (a
 * technician of the site, a manager or an administrator who reads it; floor-only ones too for a
 * technician or an administrator; never an operator or a viewer; a custom role without triage loses
 * it) and create a work order on its machine. The button asks the same predicates the server does.
 */
export function mayMakeWorkOrder(
  actor: Actor | null,
  remark: EditableState,
  assetLive: boolean,
): boolean {
  if (actor === null || !assetLive || !isRemark(remark.fields)) return false;
  if ((fieldString(remark, "status") ?? "new") !== "new") return false;
  const siteId = fieldString(remark, "site_id");
  const assetId = fieldString(remark, "asset_id");
  if (!siteId || !assetId) return false;
  const row = { id: remark.entity_id, ...remark.fields };
  const answers = canWrite(actor, "request", "update", row, {
    status: "accepted",
    work_order_id: remark.entity_id,
    triaged_by: actor.person_id,
    triaged_at: 0,
  }).ok;
  return (
    answers &&
    canWrite(actor, "work_order", "create", {
      site_id: siteId,
      asset_id: assetId,
      type: "corrective",
      status: "open",
      source_request_id: remark.entity_id,
    }).ok
  );
}

/** Where «Make a work order» goes: the New work order form, filled from the remark. */
export function workOrderFromRemarkPath(remarkId: string): string {
  return `/work-orders/new?remark=${encodeURIComponent(remarkId)}`;
}

/** The form fields a remark fills (`WoFormValues`' site, machine, title and description). */
export interface RemarkWorkOrderValues {
  site_id: string;
  asset_id: string;
  title: string;
  description: string;
}

/**
 * What the New work order form starts with when made from a remark (contracts §166.7): its site and
 * machine always; its title and text too for a remark everyone reads. A **floor-only** remark lends
 * nothing but its machine — the title is `floorTitle` («From a floor remark», in the mechanic's
 * language) and the description is empty — because managers read the work order and must not read the
 * remark through it. Photos and voice notes are never copied either way (a work order links none).
 */
export function remarkWorkOrderValues(
  remark: EditableState,
  floorTitle: string,
): RemarkWorkOrderValues {
  const base = {
    site_id: fieldString(remark, "site_id") ?? "",
    asset_id: fieldString(remark, "asset_id") ?? "",
  };
  if (isFloorOnlyRemark(remark.fields)) return { ...base, title: floorTitle, description: "" };
  return {
    ...base,
    title: fieldString(remark, "title") ?? "",
    description: fieldString(remark, "description") ?? "",
  };
}
