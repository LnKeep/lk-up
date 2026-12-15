// Entity invariants checked on the authority only (plan 5.2): referential integrity from the
// Drizzle foreign keys, the status machines of work orders and requests from @lkup/schema,
// checklist answers that name an item of their work order's checklist and answer it in the item's
// kind (contracts §24, §38), checklist limits and required items (§38), a downtime that never
// ends before it starts (contracts §29), documents: restricted ones only from the instance and
// never linked (contracts §50), links on the document's site (contracts §27), components: one serial per site, one installed instance per
// position, installed only in a live position (contracts §37), counter readings that never go
// down (§38), a meter schedule on a live counter of its asset and the meter kept so while an
// active schedule follows it (§54, §58.3), procedures on their record's site (§58.2) and kept
// there while in use (§59.2),
// helpers that exist and are never the assignee (§40), and parts (contracts §35): one
// storeroom per site, one live compatibility per part and machine, on the part's site, and
// movements that name a part and a storeroom that exist; and custom fields (§41): one key per
// entity among live definitions, a select with options, values that fit their definition and sit
// once on a record of the definition's entity and site, and the fields a work order needs before
// it is finished; and deleting (contracts §46): a create never names a soft-deleted parent, and a
// location, asset, request or PM schedule is deleted only while nothing live still hangs on it.

import {
  type ChecklistShowIf,
  closeFieldsMissingReason,
  type ForeignKeyRef,
  foreignKeysOf,
  isAnswerableKind,
  maxBelowMin,
  missingCloseFields,
  pmMeterShapeOk,
  REQUEST_STATUSES,
  type RequestStatus,
  requestTransitionError,
  requiredCloseFieldsOf,
  SYSTEM_ACTOR_ID,
  type SyncedEntityName,
  transitionError,
  valueFitsKind,
  WO_STATUSES,
  type WoStatus,
} from "@lkup/schema";
import { compareHlc } from "../hlc.ts";
import { entityFields, type Op, type Payload } from "../op.ts";
import type { AttentionPairing, Invariant, InvariantCtx, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";
import { type AnswerSlot, countingAnswers } from "./counting.ts";
import { CHANGE_REASON_KEY, changeReasonText } from "./electronic-records.ts";
import { roundSlots, scheduleLists, workOrdersListing } from "./rounds.ts";

/**
 * References the tables do not declare as SQL foreign keys but the authority checks all the same
 * (contracts §35): `inventory_movement.part_id` / `storeroom_id` were written before the parts
 * tables existed and keep their columns (no table rebuild in SQLite); a movement now has to name a
 * part and a storeroom that are in state.
 */
export const EXTRA_FOREIGN_KEYS: Readonly<
  Partial<Record<SyncedEntityName, readonly ForeignKeyRef[]>>
> = {
  inventory_movement: [
    { column: "part_id", entity: "part", refColumn: "id" },
    { column: "storeroom_id", entity: "storeroom", refColumn: "id" },
    // Contracts §104.5: an `ALTER TABLE ADD` column without an SQL key.
    { column: "count_id", entity: "stock_count", refColumn: "id" },
  ],
};

/**
 * References a *create* may still point at a soft-deleted record (contracts §46 keeps §41's As
 * built): a custom value for a definition an administrator removed meanwhile is accepted — an
 * offline phone may have written it before it knew, and the export keeps it. The same for a work
 * order made from a template deleted meanwhile (contracts §77.2: `template_id` only records where
 * it came from), and for a stop recorded offline with a downtime reason a manager deleted meanwhile
 * (contracts §86.1: the stop is a fact of the floor; refusing it would lose the stop).
 */
const DELETED_PARENT_ALLOWED: ReadonlySet<string> = new Set([
  "custom_field_value.def_id",
  "work_order.template_id",
  "downtime_event.reason_def_id",
]);

/** A soft-deleted editable record (`deleted_at` set). */
function isDeleted(state: EntityState | undefined): boolean {
  return state?.cls === "editable" && state.fields.deleted_at != null;
}

/**
 * Every foreign-key column present and non-null in the op's fields must name an existing record
 * in state, else `fk_missing: <column>`. Keeps the in-memory state in step with the server's
 * SQLite projection (`foreign_keys=ON`). A self-reference satisfied by the op itself is skipped.
 * `EXTRA_FOREIGN_KEYS` are checked the same way. A **create** that names a soft-deleted parent
 * is refused `parent_deleted: <entity>` (contracts §46: a new record never points at history);
 * updates, appends and the `source_*` links (no FK) may — they may name history.
 */
export function foreignKeyInvariant(entity: SyncedEntityName): Invariant {
  const refs = [...foreignKeysOf(entity), ...(EXTRA_FOREIGN_KEYS[entity] ?? [])];
  if (refs.length === 0) return () => null;
  return ({ op, lookup, scan }) => {
    if (op.kind === "delete") return null;
    const fields = entityFields(op.payload);
    for (const ref of refs) {
      const value = fields[ref.column];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string") return `fk_missing: ${ref.column}`;
      if (ref.entity === op.entity && value === op.entity_id) continue;
      if (ref.refColumn !== "id") {
        if (!some(scan(ref.entity), (s) => s.fields[ref.refColumn] === value))
          return `fk_missing: ${ref.column}`;
        continue;
      }
      const target = lookup(ref.entity, value);
      if (target === undefined) return `fk_missing: ${ref.column}`;
      if (
        op.kind === "create" &&
        isDeleted(target) &&
        !DELETED_PARENT_ALLOWED.has(`${entity}.${ref.column}`)
      ) {
        return `parent_deleted: ${ref.entity}`;
      }
    }
    return null;
  };
}

// ----- deleting records (contracts §46) -----

/** What a delete would leave behind: live children, or records that still depend on it. */
export type DeleteBlockerCode = "delete_has_children" | "delete_in_use";

/** The kind of record that blocks the delete (the `<what>` of `delete_has_children: <what>`). */
export type DeleteBlockerWhat =
  | "location"
  | "asset"
  | "component_instance"
  | "pm_schedule"
  | "work_order"
  | "request"
  // Contracts §118.1: a custom role some membership still names.
  | "membership";

export interface DeleteBlocker {
  code: DeleteBlockerCode;
  what: DeleteBlockerWhat;
  /** How many live records of `what` stand in the way. */
  count: number;
}

/** A work order that is still to be done; `done` and `closed` are history and block nothing. */
export function isOpenWoStatus(status: unknown): boolean {
  return status !== "done" && status !== "closed";
}

type Fields = Readonly<Record<string, unknown>>;

/** The fields of every live (not soft-deleted) editable record of `entity`, except `except`. */
function* liveFields(scan: StateScan, entity: string, except: string): Iterable<Fields> {
  for (const s of scan(entity)) {
    if (s.cls === "editable" && s.fields.deleted_at == null && s.entity_id !== except)
      yield s.fields;
  }
}

/**
 * What stands in the way of deleting the record `id` of `entity`, in the order the authority
 * reports them (contracts §46) — the pages read the same list from the replica's view, so the
 * confirm sheet names it before the server has to:
 * - `delete_has_children`: a location with live locations or assets inside; an asset with live
 *   child assets, an installed component instance on it (§37) or live PM schedules (paused ones
 *   too) — as their main asset or among a round's extra assets (`asset_ids`, §62);
 * - `delete_in_use`: an asset with open work orders (status not `done` / `closed`) — its main
 *   asset or one listed in the round (`work_order_asset`, §62) — or new requests; a location with new requests (its work orders come through its assets, which
 *   block first); a PM schedule with an open work order it generated; a request a work order
 *   was created from (`source_request_id`, whatever its status — reject the request instead);
 *   a procedure an active PM schedule uses (contracts §53: `procedure_id`; a paused schedule falls
 *   back to its own checklist and blocks nothing); a meter an active meter schedule follows
 *   (contracts §58.3; a paused one blocks nothing, as for procedures); a custom role a live
 *   membership holds (contracts §118.1: `custom_role_id`).
 * A work order is deletable whatever it holds: its labour, movements and answers are history and
 * keep naming it. An `accepted` request is history of its work order and blocks nothing.
 * Every other entity: nothing.
 */
export function deleteBlockers(entity: string, id: string, scan: StateScan): DeleteBlocker[] {
  const out: DeleteBlocker[] = [];
  const add = (
    code: DeleteBlockerCode,
    what: DeleteBlockerWhat,
    test: (fields: Fields) => boolean,
  ): void => {
    let count = 0;
    for (const f of liveFields(scan, what, id)) if (test(f)) count += 1;
    if (count > 0) out.push({ code, what, count });
  };
  // Contracts §62.1: an open work order whose main asset it is, or which lists it in a round.
  const addOpenListing = (assetId: string): void => {
    const listing = workOrdersListing(assetId, scan);
    let count = 0;
    for (const s of scan("work_order")) {
      if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
      if (s.fields.asset_id !== assetId && !listing.has(s.entity_id)) continue;
      if (isOpenWoStatus(s.fields.status)) count += 1;
    }
    if (count > 0) out.push({ code: "delete_in_use", what: "work_order", count });
  };
  switch (entity) {
    case "location":
      add("delete_has_children", "location", (f) => f.parent_id === id);
      add("delete_has_children", "asset", (f) => f.location_id === id);
      add("delete_in_use", "request", (f) => f.location_id === id && (f.status ?? "new") === "new");
      break;
    case "asset":
      add("delete_has_children", "asset", (f) => f.parent_id === id);
      add(
        "delete_has_children",
        "component_instance",
        (f) => f.position_id === id && f.status === "installed",
      );
      // Contracts §62.1: a schedule listing it among a round's assets, like its main asset.
      add("delete_has_children", "pm_schedule", (f) => f.asset_id === id || scheduleLists(f, id));
      addOpenListing(id);
      add("delete_in_use", "request", (f) => f.asset_id === id && (f.status ?? "new") === "new");
      break;
    case "pm_schedule":
      add("delete_in_use", "work_order", (f) => f.source_pm_id === id && isOpenWoStatus(f.status));
      break;
    case "request":
      add("delete_in_use", "work_order", (f) => f.source_request_id === id);
      break;
    case "procedure":
      add("delete_in_use", "pm_schedule", (f) => f.procedure_id === id && f.active !== false);
      break;
    case "meter":
      add("delete_in_use", "pm_schedule", (f) => followsMeter(f, id));
      break;
    case "custom_role":
      // Contracts §118.1: a role some live membership holds stays; give them another role first.
      add("delete_in_use", "membership", (f) => f.custom_role_id === id);
      break;
    default:
      break;
  }
  return out;
}

/**
 * A `delete` is refused with the first of `deleteBlockers` (`delete_has_children: asset`,
 * `delete_in_use: work_order`, …). A record that is already soft-deleted is left alone: a
 * repeated delete (two phones, a retry) changes nothing and is accepted as before.
 */
export function deleteBlockedInvariant(entity: string): Invariant {
  return ({ op, current, scan }) => {
    if (op.kind !== "delete" || isDeleted(current)) return null;
    const first = deleteBlockers(entity, op.entity_id, scan)[0];
    return first ? `${first.code}: ${first.what}` : null;
  };
}

/**
 * `(site_id, code)` is unique per entity in the server's SQLite projection (`asset_site_code_uq`,
 * `location_site_code_uq`): a second row with the same pair would fail the commit transaction and
 * stop the server. A create or update that would give the record a code another record of the
 * same site already holds is refused as `duplicate_code` instead. Soft-deleted rows keep their
 * code in the table, so they count; null codes never collide (SQLite NULLs are distinct).
 */
export function uniqueSiteCodeInvariant(entity: string): Invariant {
  return ({ op, current, scan }) => {
    if (op.kind !== "create" && op.kind !== "update") return null;
    const fields = entityFields(op.payload);
    if (!("code" in fields) && !("site_id" in fields)) return null;
    const code = "code" in fields ? fields.code : current?.fields.code;
    const site = "site_id" in fields ? fields.site_id : current?.fields.site_id;
    if (typeof code !== "string" || typeof site !== "string") return null;
    const clash = some(
      scan(entity),
      (s) => s.entity_id !== op.entity_id && s.fields.site_id === site && s.fields.code === code,
    );
    return clash ? "duplicate_code" : null;
  };
}

/** True when another record of `entity` on the op's site already holds `code`. */
export function siteCodeTaken(
  entity: string,
  code: string,
  op: Op,
  scan: (entity: string) => Iterable<EntityState>,
): boolean {
  const site = op.payload.site_id;
  return some(
    scan(entity),
    (s) => s.entity_id !== op.entity_id && s.fields.site_id === site && s.fields.code === code,
  );
}

function some<T>(items: Iterable<T>, test: (item: T) => boolean): boolean {
  for (const item of items) if (test(item)) return true;
  return false;
}

function isWoStatus(value: unknown): value is WoStatus {
  return typeof value === "string" && (WO_STATUSES as readonly string[]).includes(value);
}

/**
 * `status` may only move from the *current* status along `WO_TRANSITIONS` (`transitionError`
 * from @lkup/schema, including the hold-reason rule). `strictFields: ["status"]` on the policy
 * already refuses a write stamped behind the current value (`stale_write`).
 */
export const woTransitionInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || !("status" in op.payload)) return null;
  if (current?.cls !== "editable") return "not_found";
  const from = current.fields.status ?? "open";
  const to = op.payload.status;
  if (!isWoStatus(from) || !isWoStatus(to)) return "status_invalid";
  const holdReason = op.payload.hold_reason;
  return transitionError(from, to, {
    hold_reason: typeof holdReason === "string" ? holdReason : null,
  });
};

/** Why a `wo_status_transition` the status it names never took is refused (contracts §60.2). */
export const TRANSITION_NOT_APPLIED = "transition_not_applied";

/**
 * Contracts §60.2: a status transition shares the fate of its status change. A
 * `wo_status_transition` append is accepted only when
 *   1. the work order's status, as the authority holds it after the ops before it, equals
 *      `to_status`, and
 *   2. that status was set by the paired status change: the pushing node's last op on the work
 *      order (`priorOfNode`) is an accepted `update` by the same person that wrote
 *      `status: to_status`, and it is the op the status field's clock names (nothing moved the
 *      status since).
 * The status change and its transition are written one after the other on a node (`writeMany`
 * keeps them in one push), so the node's last op on the work order before the transition *is*
 * the paired change; a refused one (the status machine said no) or none at all means the
 * transition describes something that never happened. Otherwise `transition_not_applied`.
 * Retracts are left alone; a missing work order is the FK invariant's.
 * Contracts §166.4: the node's last op may also be the same person's accepted `create` of a quick
 * fix (`quick_fix: true`, born `done`) when the transition is `open → done`.
 */
export const transitionAppliedInvariant: Invariant = ({ op, lookup, priorOfNode }) => {
  if (op.kind !== "append") return null;
  const woId = op.payload.work_order_id;
  const to = op.payload.to_status;
  if (typeof woId !== "string") return null;
  const wo = lookup("work_order", woId);
  if (wo?.cls !== "editable") return null;
  if ((wo.fields.status ?? "open") !== to) return TRANSITION_NOT_APPLIED;
  const paired = priorOfNode?.("work_order", woId);
  if (
    paired?.result.status !== "accepted" ||
    !(paired.kind === "update" || quickFixBirth(paired, op.payload)) ||
    paired.actor_id !== op.actor_id ||
    paired.payload.status !== to ||
    wo._clocks.status?.op_id !== paired.op_id
  ) {
    return TRANSITION_NOT_APPLIED;
  }
  return null;
};

/**
 * Contracts §166.4: the one `create` a `wo_status_transition` may pair with — a quick fix born
 * `done`, whose transition is `open → done` (the history a done work order has, so the digest,
 * webhooks and automations see it). Any other create has no transition to pair with.
 */
function quickFixBirth(paired: Op, transition: Payload): boolean {
  return (
    paired.kind === "create" &&
    paired.payload.quick_fix === true &&
    paired.payload.status === "done" &&
    transition.to_status === "done" &&
    transition.from_status === "open"
  );
}

/**
 * Needs attention (contracts §60.2): a refused transition rides with the refused status change it
 * was written with — the same person's latest refused `work_order` update of that work order
 * that wrote `status: to_status` before it. Retried with it: the transition is written again from
 * the status the record had just before the retry to the retried status (dropped when the retry
 * no longer changes the status).
 */
export const transitionAttentionPairing: AttentionPairing = {
  partner: (op, earlier) => {
    if (op.kind !== "append") return null;
    let found: Op | null = null;
    for (const e of earlier) {
      if (
        e.entity === "work_order" &&
        e.entity_id === op.payload.work_order_id &&
        e.kind === "update" &&
        e.actor_id === op.actor_id &&
        e.payload.status === op.payload.to_status &&
        compareHlc(e.hlc, op.hlc) < 0 &&
        (found === null || compareHlc(e.hlc, found.hlc) > 0)
      ) {
        found = e;
      }
    }
    return found?.op_id ?? null;
  },
  retryPayload: (op, retried, before) => {
    const to = retried.payload.status;
    const from = before?.cls === "editable" ? (before.fields.status ?? "open") : "open";
    if (!isWoStatus(to) || to === from) return null;
    const holdReason = retried.payload.hold_reason;
    const reason =
      to !== "on_hold"
        ? // Contracts §108.3: a reopen keeps its reason — the retried change's, else its own.
          (from === "done" || from === "closed") && to !== "closed"
          ? (changeReasonText(retried.payload[CHANGE_REASON_KEY]) ??
            changeReasonText(op.payload.reason))
          : null
        : typeof holdReason === "string"
          ? holdReason
          : (op.payload.reason ?? null);
    // Contracts §112.2: a retried hold with `other` keeps the reason of the plant's own — the
    // retried change's, else the refused transition's; any other reason names none.
    const retriedDef = retried.payload.hold_reason_def_id;
    const ownDef =
      to === "on_hold" && reason === "other" ? (retriedDef ?? op.payload.reason_def_id) : null;
    return {
      work_order_id: op.payload.work_order_id,
      from_status: from,
      to_status: to,
      reason,
      ...(typeof ownDef === "string" ? { reason_def_id: ownDef } : {}),
    };
  },
};

function isRequestStatus(value: unknown): value is RequestStatus {
  return typeof value === "string" && (REQUEST_STATUSES as readonly string[]).includes(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A request is born `new` (contracts §22); triage is always a later update. */
export const requestCreateStatusInvariant: Invariant = ({ op }) => {
  if (op.kind !== "create") return null;
  return (op.payload.status ?? "new") === "new" ? null : "create_status_must_be_new";
};

/**
 * `status` moves only from the current status along `REQUEST_TRANSITIONS`, carrying what the
 * decision needs in the same payload (`requestTransitionError`). `strictFields: ["status"]`
 * refuses a write stamped behind the current value first (`stale_write: status`).
 */
export const requestTransitionInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || !("status" in op.payload)) return null;
  if (current?.cls !== "editable") return "not_found";
  const from = current.fields.status ?? "new";
  const to = op.payload.status;
  if (!isRequestStatus(from) || !isRequestStatus(to)) return "status_invalid";
  return requestTransitionError(from, to, {
    work_order_id: stringOrNull(op.payload.work_order_id),
    merged_into_id: stringOrNull(op.payload.merged_into_id),
    reject_reason: stringOrNull(op.payload.reject_reason),
  });
};

/** Why a `fixed` comment on a remark that names no work order is refused (contracts §166.4, review of I.2b). */
export const FIXED_NEEDS_WORK_ORDER = "fixed_needs_work_order";

/**
 * Contracts §166.4 (review of I.2b): the writer is told «Fixed» only when the remark names the work
 * order that fixed it. A `comment` append of kind `fixed` is accepted only when the request's
 * `work_order_id` is set in the state the op lands on — the remark's update of the same batch comes
 * first (`quickFixWrites`), so a batch whose work order create was refused (a role taken away
 * offline, the machine deleted) leaves the remark `new` and its `fixed` comment refused, instead of
 * a remark that says «Fixed by Tom» with no work order. A second mechanic's batch on a remark the
 * first one already fixed keeps its comment (the remark names the first one's work order). A missing
 * remark is the matrix's (`parent row not found`); retracts are left alone.
 */
export const fixedNeedsWorkOrderInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append" || op.payload.kind !== "fixed") return null;
  if (op.payload.entity !== "request" || typeof op.payload.entity_id !== "string") return null;
  const remark = lookup("request", op.payload.entity_id);
  if (remark?.cls !== "editable") return null;
  return typeof remark.fields.work_order_id === "string" && remark.fields.work_order_id !== ""
    ? null
    : FIXED_NEEDS_WORK_ORDER;
};

/**
 * A request merges into another live request of the same site that is still `new` or already
 * `accepted` — never into itself, a merged or rejected one, or across sites (contracts §22).
 * The FK invariant has already checked that the target exists.
 */
export const requestMergeInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind === "delete") return null;
  const targetId = op.payload.merged_into_id;
  if (typeof targetId !== "string") return null;
  if (targetId === op.entity_id) return "merge_into_self";
  const target = lookup("request", targetId);
  if (target?.cls !== "editable" || target.fields.deleted_at != null) return "merge_target_missing";
  const targetStatus = target.fields.status ?? "new";
  if (targetStatus !== "new" && targetStatus !== "accepted") return "merge_target_closed";
  const site = op.payload.site_id ?? (current?.cls === "editable" ? current.fields.site_id : null);
  return target.fields.site_id === site ? null : "merge_target_other_site";
};

/** A checklist item as a snapshot or a schedule holds it; the shape the invariants read. */
export interface SnapshotItem {
  id: string;
  label: string;
  kind: string;
  required: boolean;
  unit: string | null;
  min: number | null;
  max: number | null;
  /** A Fail on this pass/fail item makes a corrective work order (contracts §48). */
  fail_creates_wo: boolean;
  /** Shown only after this verdict on an earlier pass/fail item (contracts §53). */
  show_if: ChecklistShowIf | null;
}

function showIfOf(value: unknown): ChecklistShowIf | null {
  if (typeof value !== "object" || value === null) return null;
  const { item, answer } = value as { item?: unknown; answer?: unknown };
  if (typeof item !== "string" || (answer !== "pass" && answer !== "fail")) return null;
  return { item, answer };
}

/** The items of a checklist (`{ items: [...] }`), read defensively; null when it is not one. */
export function checklistItemsOf(checklist: unknown): SnapshotItem[] | null {
  if (typeof checklist !== "object" || checklist === null) return null;
  const items = (checklist as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;
  const out: SnapshotItem[] = [];
  for (const raw of items) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string") continue;
    out.push({
      id: item.id,
      label: typeof item.label === "string" ? item.label : "",
      kind: typeof item.kind === "string" ? item.kind : "pass_fail",
      required: item.required === true,
      unit: typeof item.unit === "string" && item.unit !== "" ? item.unit : null,
      min: typeof item.min === "number" && Number.isFinite(item.min) ? item.min : null,
      max: typeof item.max === "number" && Number.isFinite(item.max) ? item.max : null,
      fail_creates_wo: item.fail_creates_wo === true,
      show_if: showIfOf(item.show_if),
    });
  }
  return out;
}

/**
 * A checklist's limits make sense (contracts §38): a number item with both bounds has `min ≤ max`,
 * else the schedule create or update is refused `checklist_limits`.
 */
export const checklistLimitsInvariant: Invariant = ({ op }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  if (!("checklist" in op.payload)) return null;
  const items = checklistItemsOf(op.payload.checklist);
  if (!items) return null;
  return items.some((i) => i.min !== null && i.max !== null && i.min > i.max)
    ? "checklist_limits"
    : null;
};

/**
 * Whether the answer row's fields answer an item of `kind` (contracts §38, §53): a verdict for
 * `pass_fail`, a text for `text`, a finite `value` for `number`, a `blob_sha` for `photo`, a
 * `blob_sha` and the signer's typed name (a non-empty `text`) for `signature`; a `section` is a
 * heading and takes no answer. An unknown kind reads as `pass_fail` (the known cost of Part X).
 */
export function answersKind(kind: string, fields: Readonly<Record<string, unknown>>): boolean {
  const hasText = typeof fields.text === "string" && fields.text.trim() !== "";
  const hasBlob = typeof fields.blob_sha === "string" && fields.blob_sha !== "";
  switch (kind) {
    case "number":
      return typeof fields.value === "number" && Number.isFinite(fields.value);
    case "photo":
      return hasBlob;
    case "signature":
      return hasBlob && hasText;
    case "section":
      return false;
    case "text":
      return hasText;
    default:
      return typeof fields.pass === "boolean";
  }
}

/**
 * A checklist answer names an item of its work order's checklist (contracts §24) and answers it
 * in the item's kind (contracts §38, §53): when the work order carries a `checklist_snapshot` with
 * an `items` list, `item_id` must be one of its ids, else `checklist_item_unknown`; a `number` item
 * takes a finite `value`, a `photo` item a `blob_sha`, a `signature` a `blob_sha` and a typed name
 * (`text`), `pass_fail` a verdict and `text` a text, and a `section` nothing at all, else
 * `checklist_answer_kind`. An answer to an item hidden by `show_if` is accepted: the item may show
 * later, and it does not count while hidden. A work order without a checklist snapshot takes any item id (a
 * later schema may add checklists by other means); the FK invariant has checked the work order.
 */
export const checklistItemInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append" && op.kind !== "retract") return null;
  const workOrderId = op.payload.work_order_id;
  if (typeof workOrderId !== "string") return null;
  const wo = lookup("work_order", workOrderId);
  if (wo?.cls !== "editable") return null;
  const items = checklistItemsOf(wo.fields.checklist_snapshot);
  if (!items) return null;
  const item = items.find((i) => i.id === op.payload.item_id);
  if (!item) return "checklist_item_unknown";
  return answersKind(item.kind, op.payload) ? null : "checklist_answer_kind";
};

/**
 * The newest live answer's verdict per item of one work order (contracts §53): rows of
 * `checklist_result` that are not retracted (a correction's own row counts), newest `at` first,
 * the op clock breaking ties — as the web's `latestAnswers` reads them; `pass` when that row
 * carries a verdict, else null.
 */
export function latestVerdicts(
  workOrderId: string,
  scan: (entity: string) => Iterable<EntityState>,
): Map<string, boolean | null> {
  const best = new Map<string, { at: number; hlc: string; pass: boolean | null }>();
  for (const row of scan("checklist_result")) {
    if (row.cls !== "row" || row.retracted_by !== null) continue;
    const f = row.fields;
    if (f.work_order_id !== workOrderId || typeof f.item_id !== "string") continue;
    const at = typeof f.at === "number" ? f.at : 0;
    const current = best.get(f.item_id);
    if (current && (current.at > at || (current.at === at && current.hlc > row.hlc))) continue;
    best.set(f.item_id, { at, hlc: row.hlc, pass: typeof f.pass === "boolean" ? f.pass : null });
  }
  return new Map([...best].map(([id, v]) => [id, v.pass]));
}

/**
 * The items of a work order's checklist that count now (contracts §53, §59.1): answerable (no
 * section) and visible over the answers that count (`countingAnswers`, the function the web's
 * Done sheet calls).
 */
export function countedItems(
  workOrderId: string,
  items: readonly SnapshotItem[],
  scan: (entity: string) => Iterable<EntityState>,
  slot?: AnswerSlot,
): SnapshotItem[] {
  const { visible } = countingAnswers(workOrderId, items, scan("checklist_result"), slot);
  return items.filter((i) => isAnswerableKind(i.kind) && visible.has(i.id));
}

/**
 * Done needs every required item answered (contracts §38): an update to `status: done` on a
 * work order whose `checklist_snapshot` has items with `required: true` is refused
 * `checklist_incomplete: <item ids>` while one of them has no counting answer in its kind
 * (retracted rows do not count). Contracts §53: only visible required items count — one hidden by
 * its `show_if` never blocks Done, sections never count. Contracts §59.1: an answer a change of
 * the item's conditions hid after it was given is spent — the item is answered again
 * (`countingAnswers`, the web's Done sheet reads the same). Items without `required` keep the 2a
 * rule: the app warns, nothing blocks.
 */
export const checklistIncompleteInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "update" || op.payload.status !== "done") return null;
  if (current?.cls !== "editable") return null;
  const items = checklistItemsOf(current.fields.checklist_snapshot);
  if (!items) return null;
  if (!items.some((i) => i.required)) return null;
  // Contracts §62.3: per asset of a round — the main one and every listed one not skipped; an
  // item missing on a listed asset reads `<item>@<asset id>`.
  const main = current.fields.asset_id;
  const rows = [...scan("checklist_result")];
  const missing: string[] = [];
  for (const slot of roundSlots(op.entity_id, main, scan)) {
    if (slot.skipped_reason !== null) continue;
    const counting = countingAnswers(op.entity_id, items, rows, { key: slot.key, main });
    for (const i of items) {
      if (!i.required || !isAnswerableKind(i.kind) || !counting.visible.has(i.id)) continue;
      const answer = counting.answers.get(i.id);
      if (answer && answersKind(i.kind, answer.fields)) continue;
      missing.push(slot.key === null ? i.id : `${i.id}@${slot.key}`);
    }
  }
  return missing.length === 0 ? null : `checklist_incomplete: ${missing.join(", ")}`;
};

/** JSON with object keys sorted: two copies of a checklist compare equal whatever the key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Whether the work order has any live `checklist_result` row (a correction's own row counts). */
function hasLiveAnswer(workOrderId: string, scan: (entity: string) => Iterable<EntityState>) {
  for (const row of scan("checklist_result")) {
    if (row.cls === "row" && row.retracted_by === null && row.fields.work_order_id === workOrderId)
      return true;
  }
  return false;
}

/**
 * A work order's checklist is locked once answered (contracts §53, decision 4 of part X): an
 * update that changes `checklist_snapshot` is refused `checklist_locked` while the work order has a
 * live `checklist_result` or its status is `done` or `closed` — the instance included (the PM
 * generator writes a copy only on create). Writing the very same copy again changes nothing and
 * passes.
 */
export const checklistLockedInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "update" || !("checklist_snapshot" in op.payload)) return null;
  if (current?.cls !== "editable") return null;
  const before = current.fields.checklist_snapshot ?? null;
  if (canonicalJson(op.payload.checklist_snapshot ?? null) === canonicalJson(before)) return null;
  const status = current.fields.status ?? "open";
  if (status === "done" || status === "closed") return "checklist_locked";
  return hasLiveAnswer(op.entity_id, scan) ? "checklist_locked" : null;
};

/**
 * A counter never goes down (contracts §38): a reading of a `counter` meter is refused
 * `meter_reading_decreasing` when it is lower than the live reading just before it (by `read_at`)
 * or higher than the one just after it, unless the reading names a reset (`reset: true`; the one
 * after a reset may be lower too). Gauges take any value; a retract is never checked.
 */
export const meterReadingDecreasingInvariant: Invariant = ({ op, lookup, scan }) => {
  if (op.kind !== "append") return null;
  const meterId = op.payload.meter_id;
  const value = op.payload.value;
  const readAt = op.payload.read_at;
  if (typeof meterId !== "string" || typeof value !== "number" || typeof readAt !== "number") {
    return null;
  }
  const meter = lookup("meter", meterId);
  if (meter?.cls !== "editable" || meter.fields.kind === "gauge") return null;
  let before: { at: number; value: number } | null = null;
  let after: { at: number; value: number; reset: boolean } | null = null;
  for (const row of scan("meter_reading")) {
    if (row.cls !== "row" || row.retracted_by !== null || row.fields.meter_id !== meterId) continue;
    const at = row.fields.read_at;
    const v = row.fields.value;
    if (typeof at !== "number" || typeof v !== "number") continue;
    if (at <= readAt) {
      if (before === null || at > before.at) before = { at, value: v };
    } else if (after === null || at < after.at) {
      after = { at, value: v, reset: row.fields.reset === true };
    }
  }
  if (op.payload.reset !== true && before !== null && before.value > value) {
    return "meter_reading_decreasing";
  }
  if (after !== null && !after.reset && after.value < value) return "meter_reading_decreasing";
  return null;
};

/** The schedule fields a meter trigger depends on (contracts §54). */
const PM_METER_KEYS = [
  "mode",
  "meter_id",
  "meter_interval",
  "meter_due",
  "meter_lead",
  "asset_id",
] as const;

/**
 * A meter schedule follows a live counter meter of its own asset (contracts §54): after a
 * create, or an update that touches the mode, the asset or a meter field, the merged record of a
 * `mode: "meter"` schedule has a meter and an interval, and the meter exists, is not deleted, is
 * a `counter` and sits on the schedule's asset; a calendar schedule carries no meter, interval,
 * due value or lead — else `pm_meter_invalid`. An update of other fields (a pause, a title) is
 * never refused for a meter that changed since: the generator skips such a schedule instead; a
 * schedule switched back on (`active: true` on a paused one) is judged (contracts §58.3).
 */
export const pmMeterInvalidInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  // Contracts §58.3: a schedule switched back on is judged too — its meter may have changed
  // while it was paused (a paused schedule blocks no meter edit or delete).
  const switchedOn = "active" in patch && patch.active !== false && now.active === false;
  if (op.kind === "update" && !switchedOn && !PM_METER_KEYS.some((k) => k in patch)) return null;
  const merged: Fields = { ...now, ...patch };
  if (!pmMeterShapeOk(merged)) return "pm_meter_invalid";
  if (merged.mode !== "meter") return null;
  const meterId = merged.meter_id;
  const meter = typeof meterId === "string" ? lookup("meter", meterId) : undefined;
  if (meter?.cls !== "editable" || meter.fields.deleted_at != null) return "pm_meter_invalid";
  if ((meter.fields.kind ?? "counter") !== "counter") return "pm_meter_invalid";
  if (typeof merged.asset_id !== "string" || meter.fields.asset_id !== merged.asset_id) {
    return "pm_meter_invalid";
  }
  return null;
};

/** A live, active meter schedule that follows meter `meterId` (contracts §54, §58.3). */
function followsMeter(f: Fields, meterId: string): boolean {
  return f.mode === "meter" && f.meter_id === meterId && f.active !== false;
}

/**
 * A meter a schedule follows stays what the schedule needs (contracts §58.3): an update that
 * turns a counter into another kind, or moves the meter to another asset, is refused
 * `meter_in_use` while a live **active** meter schedule names it. A paused one blocks nothing
 * (it is judged when it is switched on again, `pm_meter_invalid`); what already exists stays the
 * generator's skip and the schedule page's warning.
 */
export const meterInUseInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  if (!("kind" in patch) && !("asset_id" in patch)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const wasCounter = (now.kind ?? "counter") === "counter";
  const leavesCounter = "kind" in patch && wasCounter && (patch.kind ?? "counter") !== "counter";
  const moves = "asset_id" in patch && patch.asset_id !== now.asset_id;
  if (!leavesCounter && !moves) return null;
  for (const f of liveFields(scan, "pm_schedule", "")) {
    if (followsMeter(f, op.entity_id)) return "meter_in_use";
  }
  return null;
};

// ----- procedures on their site (contracts §58.2) -----

/** The site of a procedure: null for an org-wide one (or one that is not in state). */
function procedureSite(lookup: InvariantCtx["lookup"], procedureId: unknown): string | null {
  if (typeof procedureId !== "string") return null;
  const procedure = lookup("procedure", procedureId);
  if (procedure?.cls !== "editable") return null;
  const site = procedure.fields.site_id;
  return typeof site === "string" ? site : null;
}

/**
 * A work order or a PM schedule names a procedure of its own site or an org-wide one (contracts
 * §58.2): a create that names one, or an update that changes `procedure_id` or `site_id`, is
 * refused `procedure_site` when the merged record's procedure sits on another site; a PM schedule
 * switched back to active is judged too (since §59.2 a paused schedule keeps its procedure from
 * moving, but one paused before may name a procedure that moved). An update that writes the same
 * values again changes nothing and passes (a
 * form resend); a work order's copy never follows its procedure, so a moved procedure never
 * refuses an edit of other fields. A procedure that is not in state is the FK invariant's.
 */
export const procedureSiteInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "update") {
    const changes = (key: string) => key in patch && (patch[key] ?? null) !== (now[key] ?? null);
    const reactivated =
      op.entity === "pm_schedule" &&
      "active" in patch &&
      patch.active !== false &&
      now.active === false;
    if (!changes("procedure_id") && !changes("site_id") && !reactivated) return null;
  }
  const merged: Fields = { ...now, ...patch };
  if (typeof merged.procedure_id !== "string") return null;
  const site = procedureSite(lookup, merged.procedure_id);
  return site === null || site === merged.site_id ? null : "procedure_site";
};

/** What uses a procedure (contracts §59.2): the schedules and the open work orders naming it. */
export interface ProcedureUse {
  /** Live PM schedules naming it, active or paused. */
  schedules: number;
  /** Live work orders carrying it (`procedure_id`) that are not done or closed. */
  workOrders: number;
}

/** How many live PM schedules and open work orders name procedure `procedureId` (§59.2). */
export function procedureUse(scan: StateScan, procedureId: string): ProcedureUse {
  let schedules = 0;
  for (const f of liveFields(scan, "pm_schedule", "")) {
    if (f.procedure_id === procedureId) schedules += 1;
  }
  let workOrders = 0;
  for (const f of liveFields(scan, "work_order", "")) {
    if (f.procedure_id === procedureId && isOpenWoStatus(f.status)) workOrders += 1;
  }
  return { schedules, workOrders };
}

/**
 * A procedure in use cannot move — only be copied (contracts §59.2, replacing §58.2's move rule):
 * an update that changes `site_id` (to another site or to all sites) is refused
 * `procedure_in_use` while a live PM schedule names it, active or paused, or an open work order
 * carries it (`procedureUse`). The same site again changes nothing and passes (a form resend).
 */
export const procedureInUseInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "update" || !("site_id" in op.payload)) return null;
  const to = op.payload.site_id ?? null;
  const from = current?.cls === "editable" ? (current.fields.site_id ?? null) : null;
  if (to === from) return null;
  const use = procedureUse(scan, op.entity_id);
  return use.schedules + use.workOrders > 0 ? "procedure_in_use" : null;
};

/**
 * A downtime event never ends before it starts (contracts §29): after a create or update the
 * record's `ended_at` (when set) is at or after its `started_at`, else
 * `downtime_end_before_start`. An update may carry either field alone; the other is the current
 * one. Two ongoing events of one asset are allowed.
 */
export const downtimeEndInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("started_at" in fields) && !("ended_at" in fields)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const started = "started_at" in fields ? fields.started_at : now.started_at;
  const ended = "ended_at" in fields ? fields.ended_at : now.ended_at;
  if (typeof started !== "number" || typeof ended !== "number") return null;
  return ended < started ? "downtime_end_before_start" : null;
};

/**
 * A part's maximum is never below its minimum (contracts §72.1): after a create or update the
 * record's `max_qty` (when set) is at or above its `min_qty` (when set), else
 * `part_max_below_min`. An update may carry either field alone; the other is the current one.
 */
export const partMaxBelowMinInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("min_qty" in fields) && !("max_qty" in fields)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const min = "min_qty" in fields ? fields.min_qty : now.min_qty;
  const max = "max_qty" in fields ? fields.max_qty : now.max_qty;
  if (typeof min !== "number" || typeof max !== "number") return null;
  return maxBelowMin(min, max) ? "part_max_below_min" : null;
};

/** A document's access class in state: absent = the schema default, `general`. */
function isRestrictedState(state: EntityState | undefined): boolean {
  return state?.cls === "editable" && state.fields.access_class === "restricted";
}

/**
 * A restricted document lives on the server only (contracts §50): a `document` op that names
 * `access_class: restricted`, moves a document to or from it, or touches a document that is
 * restricted now (an update or a delete of one) is accepted only when it is the instance's own
 * (`SYSTEM_ACTOR_ID`, the admin endpoints), refused `restricted_server_only` for every node — a
 * phone never learns of one, so nothing it writes may create, change or reveal one.
 */
export const restrictedServerOnlyInvariant: Invariant = ({ op, current }) => {
  if (op.actor_id === SYSTEM_ACTOR_ID) return null;
  if (op.kind !== "create" && op.kind !== "update" && op.kind !== "delete") return null;
  const names = "access_class" in op.payload;
  if (names && op.payload.access_class === "restricted") return "restricted_server_only";
  if (isRestrictedState(current)) return "restricted_server_only";
  return null;
};

/**
 * Links are replica objects and a restricted document never reaches a replica (contracts §50): a
 * `document_link` create or update whose document (the op's `document_id`, else the link's
 * current one) is restricted is refused `restricted_no_links`, for the instance too. A link made
 * while the document was general stays in state and simply stops being read with it.
 */
export const restrictedNoLinksInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = current?.cls === "editable" ? current.fields : {};
  const documentId = "document_id" in op.payload ? op.payload.document_id : fields.document_id;
  if (typeof documentId !== "string") return null;
  return isRestrictedState(lookup("document", documentId)) ? "restricted_no_links" : null;
};

/**
 * A document link carries its document's site (contracts §27): a create or update whose
 * `site_id` differs from the document's is refused as `document_link_site_mismatch`. The FK
 * invariant has already checked that the document exists.
 */
export const documentLinkSiteInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  if (!("site_id" in op.payload) && !("document_id" in op.payload)) return null;
  const fields = current?.cls === "editable" ? current.fields : {};
  const site = "site_id" in op.payload ? op.payload.site_id : fields.site_id;
  const documentId = "document_id" in op.payload ? op.payload.document_id : fields.document_id;
  if (typeof documentId !== "string") return null;
  const doc = lookup("document", documentId);
  if (doc?.cls !== "editable") return null;
  return doc.fields.site_id === site ? null : "document_link_site_mismatch";
};

/**
 * A component's serial is unique per site among live rows (contracts §37): a create or update that
 * would give a live `component_instance` the serial another live one of the same site holds is
 * refused as `duplicate_serial`. Unlike codes, a soft-deleted component frees its serial (a scrapped
 * motor's number may come back on a rebuilt one).
 */
export const uniqueSerialInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("serial" in fields) && !("site_id" in fields)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const serial = "serial" in fields ? fields.serial : now.serial;
  const site = "site_id" in fields ? fields.site_id : now.site_id;
  if (typeof serial !== "string" || typeof site !== "string") return null;
  // The state keeps what the ops carried (the schema trims, the store does not): compare trimmed.
  const wanted = serial.trim();
  const clash = some(
    scan("component_instance"),
    (s) =>
      s.cls === "editable" &&
      s.entity_id !== op.entity_id &&
      s.fields.deleted_at == null &&
      s.fields.site_id === site &&
      typeof s.fields.serial === "string" &&
      s.fields.serial.trim() === wanted,
  );
  return clash ? "duplicate_serial" : null;
};

/**
 * Where a component may be (contracts §37), on the record as it will be after a create or update:
 * an `installed` instance names a live asset of `kind: position` on its own site
 * (`position_invalid`), and that position holds no other live installed instance
 * (`position_occupied` — two phones installing offline: the second lands in Needs attention and goes
 * through once the first is removed); `removed` and `spare` have no position (`position_invalid`).
 * A position that does not exist at all is the FK invariant's `fk_missing: position_id`.
 */
export const componentPositionInvariant: Invariant = ({ op, current, lookup, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("status" in fields) && !("position_id" in fields) && !("site_id" in fields)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const status = ("status" in fields ? fields.status : now.status) ?? "spare";
  const position = "position_id" in fields ? fields.position_id : now.position_id;
  const site = "site_id" in fields ? fields.site_id : now.site_id;
  if (status !== "installed") return position == null ? null : "position_invalid";
  if (typeof position !== "string") return "position_invalid";
  const asset = lookup("asset", position);
  if (asset?.cls !== "editable" || asset.fields.deleted_at != null) return "position_invalid";
  if (asset.fields.kind !== "position" || asset.fields.site_id !== site) return "position_invalid";
  const occupied = some(
    scan("component_instance"),
    (s) =>
      s.cls === "editable" &&
      s.entity_id !== op.entity_id &&
      s.fields.deleted_at == null &&
      s.fields.status === "installed" &&
      s.fields.position_id === position,
  );
  return occupied ? "position_occupied" : null;
};

/**
 * One live compatibility row per `(part_id, asset_id)` (contracts §35): a create or an update
 * that would give a second live row the same pair is refused as `duplicate_compatibility` — or,
 * contracts §80.2, as `bom_duplicate` when the row it would leave carries a BOM quantity (two
 * managers adding the same part to a machine's BOM offline: the second one's line). A
 * soft-deleted pair does not count: removing and adding it again is a new row.
 */
export const duplicateCompatibilityInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  if (!("part_id" in op.payload) && !("asset_id" in op.payload)) return null;
  const fields = current?.cls === "editable" ? current.fields : {};
  const partId = "part_id" in op.payload ? op.payload.part_id : fields.part_id;
  const assetId = "asset_id" in op.payload ? op.payload.asset_id : fields.asset_id;
  const qty = "qty" in op.payload ? op.payload.qty : fields.qty;
  if (typeof partId !== "string" || typeof assetId !== "string") return null;
  const clash = some(
    scan("part_compatibility"),
    (s) =>
      s.cls === "editable" &&
      s.entity_id !== op.entity_id &&
      s.fields.part_id === partId &&
      s.fields.asset_id === assetId &&
      s.fields.deleted_at == null,
  );
  if (!clash) return null;
  return qty === null || qty === undefined ? "duplicate_compatibility" : "bom_duplicate";
};

/**
 * A compatibility row sits on its part's site, and the machine is on that site too (contracts
 * §35): otherwise `compatibility_site_mismatch`. An org-wide part (`site_id` null, contracts §76.2)
 * fits a machine of any site: the row sits on the machine's site. The FK invariant has already
 * checked that the part and the asset exist.
 */
export const compatibilitySiteInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  if (!("site_id" in op.payload) && !("part_id" in op.payload) && !("asset_id" in op.payload)) {
    return null;
  }
  const fields = current?.cls === "editable" ? current.fields : {};
  const site = "site_id" in op.payload ? op.payload.site_id : fields.site_id;
  const partId = "part_id" in op.payload ? op.payload.part_id : fields.part_id;
  const assetId = "asset_id" in op.payload ? op.payload.asset_id : fields.asset_id;
  if (typeof site !== "string") return null;
  if (typeof partId === "string") {
    const part = lookup("part", partId);
    if (part?.cls === "editable" && part.fields.site_id != null && part.fields.site_id !== site) {
      return "compatibility_site_mismatch";
    }
  }
  if (typeof assetId === "string") {
    const asset = lookup("asset", assetId);
    if (asset?.cls === "editable" && asset.fields.site_id !== site) {
      return "compatibility_site_mismatch";
    }
  }
  return null;
};

/**
 * The helpers of a work order (contracts §40), on the record as it will be after a create or
 * update: every id in `helper_ids` names a person in state (`fk_missing: helper_ids` — the FK
 * invariant reads single columns, not a JSON list) and none of them is the assignee
 * (`helper_is_assignee`). Either field may come alone; the other is the current one.
 */
export const helpersInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("helper_ids" in fields) && !("assignee_id" in fields)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const helpers = "helper_ids" in fields ? fields.helper_ids : now.helper_ids;
  const assignee = "assignee_id" in fields ? fields.assignee_id : now.assignee_id;
  if (!Array.isArray(helpers) || helpers.length === 0) return null;
  if ("helper_ids" in fields) {
    for (const id of helpers) {
      if (typeof id !== "string" || !lookup("person", id)) return "fk_missing: helper_ids";
    }
  }
  return typeof assignee === "string" && helpers.includes(assignee) ? "helper_is_assignee" : null;
};

// ----- custom fields (contracts §41) -----

/** The definition's fields as the invariants read them, from a state or a record. */
function defFields(state: EntityState | undefined): Readonly<Record<string, unknown>> | null {
  return state?.cls === "editable" ? state.fields : null;
}

/**
 * A custom field's key is unique per entity among live definitions (contracts §41): a create or
 * update that would give a live `custom_field_def` the key another live one of the same entity
 * holds is refused as `duplicate_key`. A soft-deleted definition frees its key.
 */
export const uniqueCustomKeyInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("key" in fields) && !("entity" in fields) && !("deleted_at" in fields)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const { key, entity } = record;
  if (typeof key !== "string" || typeof entity !== "string") return null;
  const clash = some(
    scan("custom_field_def"),
    (s) =>
      s.cls === "editable" &&
      s.entity_id !== op.entity_id &&
      s.fields.deleted_at == null &&
      s.fields.entity === entity &&
      s.fields.key === key,
  );
  return clash ? "duplicate_key" : null;
};

/**
 * A definition makes sense as it will be after the op (contracts §41): a `select` field has
 * options (`custom_field_options`; the schema bounds them to 1–50), `required_on_close` sits
 * only on a work-order field (`custom_field_required_scope`), and `on_report` / `required` only on
 * a request field (`custom_field_request_scope`, contracts §65.2).
 */
export const customFieldDefInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  const now = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.kind === "select" && (!Array.isArray(record.options) || record.options.length === 0))
    return "custom_field_options";
  if (record.required_on_close === true && record.entity !== "work_order")
    return "custom_field_required_scope";
  if ((record.on_report === true || record.required === true) && record.entity !== "request")
    return "custom_field_request_scope";
  return null;
};

// ----- request categories (contracts §65.3) -----

/**
 * A request's category sorts work (contracts §65.3): `category_id`, as the request will be after
 * the op, names a category with `applies_to = work_order` (`category_scope`). A soft-deleted
 * category on an existing request blocks nothing (history); a create never names one (the FK
 * invariant's `parent_deleted`).
 */
export const requestCategoryInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  const categoryId = fields.category_id;
  if (typeof categoryId !== "string") return null;
  const category = lookup("category", categoryId);
  if (category?.cls !== "editable") return null;
  return category.fields.applies_to === "work_order" ? null : "category_scope";
};

/**
 * A custom value fits where it sits (contracts §41), on the row as it will be after the op: its
 * record exists (`fk_missing: entity_id` — the parent is polymorphic, so no table key), its
 * definition is for that kind of record (`custom_value_entity`), its `site_id` is the record's
 * (`custom_value_site_mismatch`), the value fits the definition's kind and options
 * (`custom_value_kind`), and no other live value of the same definition sits on the record
 * (`duplicate_value`). A definition that does not exist at all is the FK invariant's
 * `fk_missing: def_id`; a soft-deleted one still takes values (an offline phone may write one).
 */
export const customValueInvariant: Invariant = ({ op, current, lookup, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  const now = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  const { entity, entity_id: entityId, def_id: defId } = record;
  if (typeof entity !== "string" || typeof entityId !== "string" || typeof defId !== "string")
    return null;
  const parent = lookup(entity, entityId);
  if (parent?.cls !== "editable") return "fk_missing: entity_id";
  const def = defFields(lookup("custom_field_def", defId));
  if (!def) return null;
  if (def.entity !== entity) return "custom_value_entity";
  if ("site_id" in record && record.site_id !== parent.fields.site_id)
    return "custom_value_site_mismatch";
  if ("value" in record) {
    const options = Array.isArray(def.options) ? (def.options as string[]) : null;
    if (!valueFitsKind(String(def.kind), options, record.value)) return "custom_value_kind";
  }
  if (record.deleted_at != null) return null;
  const clash = some(
    scan("custom_field_value"),
    (s) =>
      s.cls === "editable" &&
      s.entity_id !== op.entity_id &&
      s.fields.deleted_at == null &&
      s.fields.entity_id === entityId &&
      s.fields.def_id === defId,
  );
  return clash ? "duplicate_value" : null;
};

/**
 * Done needs the fields the organization requires (contracts §41): an update to `status: done` is
 * refused `close_fields_missing: <names>` while a name of `org.settings.required_close_fields`
 * has no value on the record after the patch — a built-in field from the record, a custom field
 * from its live value row (the client writes those before the status update). A name whose
 * definition is gone blocks nothing.
 */
export const closeFieldsInvariant: Invariant = ({ op, current, lookup, scan }) => {
  if (op.kind !== "update" || op.payload.status !== "done") return null;
  if (current?.cls !== "editable") return null;
  let org: EntityState | undefined;
  for (const o of scan("org")) {
    if (o.cls === "editable" && o.fields.deleted_at == null) {
      org = o;
      break;
    }
  }
  const required = requiredCloseFieldsOf(org?.fields.settings);
  if (required.length === 0) return null;
  const record = { ...current.fields, ...entityFields(op.payload) };
  const values = new Map<string, unknown>();
  for (const v of scan("custom_field_value")) {
    if (v.cls !== "editable" || v.fields.deleted_at != null) continue;
    if (v.fields.entity !== "work_order" || v.fields.entity_id !== op.entity_id) continue;
    if (typeof v.fields.def_id === "string") values.set(v.fields.def_id, v.fields.value ?? null);
  }
  const missing = missingCloseFields(
    required,
    record,
    (id) => {
      const def = defFields(lookup("custom_field_def", id));
      return def
        ? {
            id,
            entity: String(def.entity),
            kind: String(def.kind),
            deleted: def.deleted_at != null,
          }
        : undefined;
    },
    (id) => values.get(id),
  );
  return missing.length === 0 ? null : closeFieldsMissingReason(missing);
};
