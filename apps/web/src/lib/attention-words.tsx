// Needs attention in people's words (plan 5.10; contracts §20, §60.3): what a refused change was
// about (the work order's number and title from the replica, another record by its label, else
// the kind of record), what it tried to do ("Start", "Done", "Answer: Guard intact? Fail", field
// names through `useFieldLabels`) and why the server said no. A refused status change says who
// set the status the work order has now and when, when the replica knows it. The raw op stays
// behind Details on the card (support reads the JSON there).
//
// Contracts §60.2 (track TL): a `wo_status_transition` refused because its status change was
// refused too (`transition_not_applied`) is one card with that change: `groupAttention` pairs a
// refused transition with the refused `work_order` status update it belongs to (same work order,
// same target status, same node and person, the nearest clock after it), whatever the reason.

import { useLingui } from "@lingui/react/macro";
import type { AttentionItem, EntityState, OpKind, Payload, ReadableStore } from "@lkup/sync";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { fieldString } from "../sync/replica.ts";
import { useCloseFieldLabel, useCustomFieldDefs } from "./custom-fields.tsx";
import { customRoleHeldAt } from "./custom-roles.ts";
import { useEnumLabels, useFieldLabels } from "./field-labels.tsx";
import { fieldSpecs, parseReason, type ReasonInfo } from "./payload-form.ts";
import { checklistOf, formatReading } from "./pm.ts";
import { useSwitchLabels } from "./role-switch-labels.tsx";
import { useLinkProblemWords } from "./wo-links.ts";
import { assetLabel, isWoStatus, useWoLabels } from "./work-orders.tsx";

/** The reason the authority gives a transition row whose status change it refused (§60.2). */
export const TRANSITION_NOT_APPLIED = "transition_not_applied";

/** A record's name as a person reads it, by entity. */
export function recordLabel(entity: string, state: EntityState | undefined): string | null {
  if (!state) return null;
  switch (entity) {
    case "asset":
      return assetLabel(state);
    case "work_order":
    case "request": {
      const number = fieldString(state, "number");
      const title = fieldString(state, "title") ?? "";
      return number ? `${number} · ${title}` : title;
    }
    case "component_instance": {
      const serial = fieldString(state, "serial");
      const name = fieldString(state, "name") ?? "";
      return serial ? `${serial} · ${name}` : name;
    }
    case "custom_field_def":
      return fieldString(state, "label");
    case "procedure":
      return fieldString(state, "title");
    case "gl_code": {
      // Contracts §122.10: «6100 · Maintenance and repairs».
      const code = fieldString(state, "code");
      const name = fieldString(state, "name");
      return code ? (name ? `${code} · ${name}` : code) : name;
    }
    default:
      return fieldString(state, "name");
  }
}

/** Wording of the refusal reason of a change to `entity`. */
export function useReasonText(entity: string): (info: ReasonInfo) => string {
  const words = useReasonWords();
  return (info) => words(entity, info);
}

/** Wording of a refusal reason, by the entity of the refused change. */
export function useReasonWords(): (entity: string, info: ReasonInfo) => string {
  const { t } = useLingui();
  const fieldLabel = useFieldLabels();
  const enumLabel = useEnumLabels();
  const closeLabel = useCloseFieldLabel(useCustomFieldDefs());
  const linkWords = useLinkProblemWords();
  const switchLabel = useSwitchLabels();
  // The `<what>` of a §46 refusal, in words (the entity name as the server spells it otherwise).
  const deleteBlockerLabel = (what: string): string => {
    switch (what) {
      case "location":
        return t`locations`;
      case "asset":
        return t`assets`;
      case "component_instance":
        return t`installed components`;
      case "pm_schedule":
        return t`PM schedules`;
      case "work_order":
        return t`open work orders`;
      case "request":
        return t`requests`;
      default:
        return what;
    }
  };
  // The `<entity>` of `parent_deleted`, one of them, in words.
  const parentLabel = (parent: string): string => {
    switch (parent) {
      case "location":
        return t`location`;
      case "asset":
        return t`asset`;
      case "work_order":
        return t`work order`;
      case "person":
        return t`person`;
      case "site":
        return t`site`;
      case "pm_schedule":
        return t`PM schedule`;
      case "document":
        return t`document`;
      case "part":
        return t`part`;
      case "category":
        return t`category`;
      case "procedure":
        return t`procedure`;
      default:
        return parent;
    }
  };
  return (entity, info) => {
    switch (info.kind) {
      case "stale_write": {
        // Contracts §118.1: a save of a role's switches from a view that was behind (review M1).
        if (entity === "custom_role" && info.field === "switches") {
          return t`This role was changed on another device. Reload and try again.`;
        }
        const field = fieldLabel(info.field);
        return t`Someone changed ${field} on the server after this change was made, so the server kept their value. Compare it with the value now and send yours again if it is still right.`;
      }
      case "transition": {
        const from = enumLabel(entity, "status", info.from);
        const to = enumLabel(entity, "status", info.to);
        return t`The status cannot move from ${from} to ${to}. Choose a status that can follow the one it has now.`;
      }
      case "hold_reason_required":
        return t`Putting a work order on hold needs a reason.`;
      case "fk_missing": {
        const field = fieldLabel(info.field);
        return t`${field} points to a record the server does not have: it was removed, or has not synced yet. Pick another one.`;
      }
      case "invalid_payload": {
        if (!info.field) return t`The server does not accept this change as it is.`;
        const field = fieldLabel(info.field);
        return t`The server does not accept the value of ${field}.`;
      }
      case "field_not_allowed": {
        const field = fieldLabel(info.field);
        return t`${field} cannot be changed on this record.`;
      }
      case "permission":
        return info.fields.length > 0
          ? t`You are not allowed to change the highlighted fields. Leave them out and send the rest, or discard the change.`
          : t`You are not allowed to make this change. Discard it, or ask a manager to make it.`;
      case "role_switch_off": {
        // Contracts §118.6: the person's custom role took it away; `reasonText` names the role.
        const what = switchLabel[info.key];
        return t`Your role does not allow this: ${what}. Discard the change, or ask an administrator.`;
      }
      case "not_found":
        return t`The record no longer exists on the server. Discard this change.`;
      case "already_exists":
        return t`A record with this id already exists on the server.`;
      case "create_status":
        return t`A new work order starts as Open.`;
      case "duplicate_serial":
        return t`Another component of this site already has this serial number. Check the number and send again.`;
      case "position_occupied":
        return t`The position already holds an installed component. Remove it on the position's page first, then send again.`;
      case "position_invalid":
        return t`A component is installed only in a position of its own site; a spare, a removed or an at-repair one has no position. Pick a position, or leave it out.`;
      case "duplicate_key":
        return t`Another field of this list already has this key. Choose another key.`;
      case "duplicate_value":
        return t`The record already has a value in this field (written elsewhere meanwhile). Discard this change and edit the value on the record's page.`;
      case "custom_value_kind":
        return t`The value does not fit the field: a number for a number field, a date, yes or no, or one of the field's options.`;
      case "custom_value_entity":
        return t`This field belongs to another kind of record.`;
      case "custom_value_site_mismatch":
        return t`The value names a site other than the record's.`;
      case "custom_field_options":
        return t`A choice field needs at least one option.`;
      case "custom_field_required_scope":
        return t`Only a work-order field can be required to finish a work order.`;
      case "custom_field_request_scope":
        return t`Only a request field can be shown on the report page or required when reporting.`;
      case "category_scope":
        return t`A request takes a work-order category only. Choose another category, or none.`;
      case "close_fields_missing": {
        const fields = info.names.map(closeLabel).join(", ");
        return t`The work order cannot be finished until these fields have a value: ${fields}. Fill them in on the work order's page, then send again.`;
      }
      // contracts §46: the record was deleted here while something live still hung on it on
      // the server (an offline race), or a new record names a parent deleted meanwhile
      case "delete_has_children":
      case "delete_in_use": {
        const what = deleteBlockerLabel(info.what);
        return entity === "request" && info.what === "work_order"
          ? t`A work order was created from this request, so the request stays as its history. Discard this change; reject the request instead.`
          : t`It cannot be deleted while ${what} still name it. Delete or move them first, then send again — or discard this change.`;
      }
      case "parent_deleted": {
        const parent = parentLabel(info.entity);
        return t`The ${parent} this record names was deleted meanwhile. Pick another one, or discard this change.`;
      }
      case "checklist_locked":
        return t`The checklist was answered or the work order finished before this change arrived, so its procedure can no longer change. Discard this change.`;
      // contracts §58.2
      case "procedure_site":
        return entity === "procedure"
          ? t`Active PM schedules of another site use this procedure, so it cannot move to this site. Keep it for all sites, or give those schedules another procedure first.`
          : t`The procedure belongs to another site. Pick a procedure of this site or one for all sites, or discard this change.`;
      // contracts §59.2
      case "procedure_in_use":
        return t`PM schedules or open work orders use this procedure, so it stays on its site. Make a copy of it for the other site, or discard this change.`;
      // contracts §58.3
      case "meter_in_use":
        return t`Active PM schedules follow this meter, so it stays a counter on its asset. Pause those schedules first, or discard this change.`;
      case "pm_meter_invalid":
        return t`The schedule's meter is gone, is no longer a counter or is on another asset. Pick a counter meter of its asset, or discard this change.`;
      // contracts §64
      case "timer_running":
        return t`Your timer was already running on another work order when this start arrived. Stop that timer first and start this one again, or discard this change.`;
      case "timer_duplicate":
        return t`This timer already exists (another device made it). Discard this change.`;
      case "timer_in_future":
        return t`The timer starts ahead of the server's clock. Check this device's date and time, discard this change and start the timer again.`;
      case "timer_not_running":
        return t`This timer had already been stopped elsewhere. Discard this change.`;
      // contracts §62
      case "round_asset_invalid":
        return info.why === "main"
          ? t`That asset is already the work order's main asset. Discard this change.`
          : info.why === "duplicate"
            ? t`The work order already lists that asset. Discard this change.`
            : t`A work order lists only assets of its own site. Discard this change.`;
      case "round_assets_max":
        return t`A work order lists at most 50 assets. Discard this change.`;
      case "round_locked":
        return t`The work order was finished before this change arrived, so its assets no longer change. Discard this change.`;
      case "checklist_asset_unknown":
        return t`The asset this answer is for was taken off the work order meanwhile. Discard this answer.`;
      case "pm_assets_invalid":
        return t`One of the schedule's assets was deleted, is on another site or is its main asset. Take it off the list, or discard this change.`;
      // contracts §98
      case "pm_absorb_invalid":
        return t`A schedule absorbs only shorter calendar schedules of the same asset and site, and one of those it names is not. Take it off Absorbs, or discard this change.`;
      case "pm_absorb_cycle":
        return t`Those schedules already absorb this one, so it cannot absorb them. Take them off Absorbs, or discard this change.`;
      // contracts §168.2
      case "already_taken":
        return t`Someone else took this work order first. Discard this change.`;
      // contracts §82
      case "import_status_needs_ref":
        return t`A work order is created open; only imported history with its id from the old system may start done or closed. Discard this change.`;
      case "external_ref_taken":
        return t`Another work order of this site was already imported with this id. Discard this change, or update that work order from the file.`;
      // contracts §97.1
      case "wo_link": {
        const why = linkWords(info.code);
        return t`${why} Discard this change.`;
      }
      // contracts §122.8
      case "gl_budget":
        switch (info.code) {
          case "gl_code_taken":
            return t`There is already a GL code like this. Change the code, or use the existing one.`;
          case "gl_code_scope_fixed":
            return t`A GL code stays with its site. Add another code for the other site.`;
          case "gl_code_out_of_scope":
            return t`This GL code belongs to another site.`;
          case "budget_duplicate":
            return t`This site already has a budget for this year and code (it was written elsewhere meanwhile). Discard this change and edit that one.`;
          case "budget_key_fixed":
            return t`A budget's site, year and code cannot change. Add another budget instead.`;
        }
        break;
      // contracts §127.6, §127.8: the people rules; the sentences are the server's own, in words
      case "people_rule":
        switch (info.code) {
          case "membership_exists":
            return t`This person is already on that site. Discard this change.`;
          case "membership_fixed":
            return t`A membership keeps its person and its site. Remove it and add a new one instead. Discard this change.`;
          case "self_membership":
            return t`You cannot take your own last site or lower your own role; another administrator can. Discard this change.`;
          case "self_remove":
            return t`You cannot remove yourself; another administrator can. Discard this change.`;
        }
        break;
      // contracts §108
      case "electronic_records":
        switch (info.code) {
          case "reason_required":
            return t`Electronic records mode is on: a change of a done, closed or signed work order needs a reason. Send again and give the reason, or discard this change.`;
          case "signature_password_required":
            return t`Electronic records mode is on: a signature needs your password at the moment of signing. Discard this signature and sign again while connected to the server.`;
          case "signature_proof_expired":
            return t`The password confirmation was more than ten minutes old when the signature arrived. Discard this signature and sign again.`;
          default:
            return t`That password confirmation was already used by another signature. Discard this signature and sign again.`;
        }
      default:
        return t`The server refused this change.`;
    }
  };
}

/** One card of Needs attention: the change the person made, and a paired row refused with it. */
export interface AttentionGroup {
  /** The item the card speaks for (the status change of a pair). */
  main: AttentionItem;
  /** `main` first, then the item refused with it (a transition row), if any. */
  items: AttentionItem[];
}

function isStatusUpdate(item: AttentionItem): boolean {
  return (
    item.op.entity === "work_order" &&
    item.op.kind === "update" &&
    typeof item.op.payload.status === "string"
  );
}

function isTransitionRow(item: AttentionItem): boolean {
  return (
    item.op.entity === "wo_status_transition" &&
    (item.op.kind === "append" || item.op.kind === "create")
  );
}

/** A transition row written with this status change (same work order, status, node, person). */
function belongsTo(row: AttentionItem, status: AttentionItem): boolean {
  return (
    row.op.payload.work_order_id === status.op.entity_id &&
    row.op.payload.to_status === status.op.payload.status &&
    row.op.node_id === status.op.node_id &&
    row.op.actor_id === status.op.actor_id
  );
}

/**
 * The cards of Needs attention, in the order of the list: a refused transition row joins the
 * refused status change it was written with (the nearest one before it by clock, or after it when
 * none is before); everything else is a card of its own.
 */
export function groupAttention(items: readonly AttentionItem[]): AttentionGroup[] {
  const rows = items.filter(isTransitionRow);
  const statuses = items.filter(isStatusUpdate);
  const partnerOf = new Map<string, AttentionItem>();
  const taken = new Set<string>();
  // Each row picks its status change: the latest one written before it, else the earliest after.
  for (const row of rows) {
    const candidates = statuses.filter((s) => !partnerOf.has(s.op.op_id) && belongsTo(row, s));
    if (candidates.length === 0) continue;
    const before = candidates.filter((s) => s.op.hlc <= row.op.hlc);
    const pick =
      before.length > 0
        ? before.reduce((a, b) => (b.op.hlc > a.op.hlc ? b : a))
        : candidates.reduce((a, b) => (b.op.hlc < a.op.hlc ? b : a));
    partnerOf.set(pick.op.op_id, row);
    taken.add(row.op.op_id);
  }
  const out: AttentionGroup[] = [];
  for (const item of items) {
    if (taken.has(item.op.op_id)) {
      // A paired row: its card is the status change's, placed where the earlier of the two is.
      const status = [...partnerOf].find(([, row]) => row.op.op_id === item.op.op_id)?.[0];
      const main = statuses.find((s) => s.op.op_id === status);
      if (main && !out.some((g) => g.main === main)) out.push({ main, items: [main, item] });
      continue;
    }
    if (out.some((g) => g.main === item)) continue;
    const row = partnerOf.get(item.op.op_id);
    out.push({ main: item, items: row ? [item, row] : [item] });
  }
  return out;
}

/** The work order a change is about: the work order itself, or the one its row names. */
export function workOrderIdOf(item: AttentionItem): string | null {
  const { op } = item;
  if (op.entity === "work_order") return op.entity_id;
  const named = op.payload.work_order_id;
  if (typeof named === "string") return named;
  if (op.payload.entity === "work_order" && typeof op.payload.entity_id === "string") {
    return op.payload.entity_id;
  }
  return null;
}

function isLiveRow(state: EntityState): boolean {
  return state.cls === "row" && state.retracted_by === null;
}

/**
 * Who set `status` on the work order last and when, from its transition rows in the replica
 * (the person's id in `by`, else the row's actor), or null when the replica has no such row.
 */
export function statusSetBy(
  store: ReadableStore | null,
  workOrderId: string,
  status: string,
): { by: string; at: number } | null {
  if (!store) return null;
  let found: { by: string; at: number } | null = null;
  for (const row of store.scan("wo_status_transition")) {
    if (!isLiveRow(row) || row.cls !== "row") continue;
    if (row.fields.work_order_id !== workOrderId || row.fields.to_status !== status) continue;
    const at = Number(row.fields.at);
    if (!Number.isFinite(at)) continue;
    const by = typeof row.fields.by === "string" ? row.fields.by : row.actor_id;
    if (!found || at > found.at) found = { by, at };
  }
  return found;
}

/** Time of day for today, date and time otherwise. */
function formatWhen(ms: number, locale: string, now: number): string {
  const day = (v: number) => new Date(v).toDateString();
  if (day(ms) === day(now)) {
    return new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(ms);
  }
  return formatDateTime(ms, locale);
}

function clip(text: string, max = 60): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The kind of a record in words, for a card whose record has no name. */
export function useEntityKindLabel(): (entity: string) => string {
  const { t } = useLingui();
  const kinds: Record<string, string> = {
    asset: t`Asset`,
    attachment_link: t`Attachment`,
    category: t`Category`,
    checklist_result: t`Checklist answer`,
    comment: t`Comment`,
    component_instance: t`Component`,
    custom_field_def: t`Custom field`,
    custom_field_value: t`Custom field value`,
    // Contracts §118: the roles of Settings → Roles (the word the membership's field label uses).
    custom_role: t`Custom role`,
    document: t`Document`,
    downtime_event: t`Downtime`,
    failure_code: t`Failure code`,
    // Contracts §122: GL codes and a site's yearly budget.
    gl_code: t`GL code`,
    budget: t`Budget`,
    inventory_movement: t`Stock movement`,
    location: t`Location`,
    membership: t`Membership`,
    meter: t`Meter`,
    meter_reading: t`Meter reading`,
    part: t`Part`,
    person: t`Person`,
    person_certification: t`Certificate`,
    vendor_part: t`Vendor price`,
    vendor_document: t`Vendor document`,
    pm_schedule: t`PM schedule`,
    procedure: t`Procedure`,
    request: t`Request`,
    saved_view: t`Saved view`,
    site: t`Site`,
    skill: t`Skill`,
    wo_status_transition: t`Status history`,
    work_order: t`Work order`,
    // Contracts §117.15: the rows a record's history gathers under it.
    additional_cost: t`Cost`,
    approval: t`Approval`,
    document_link: t`Linked document`,
    labor_entry: t`Time entry`,
    part_compatibility: t`Fits`,
    part_reservation: t`Reservation`,
    part_site_limits: t`Stock limits`,
    part_storeroom_limits: t`Stock limits`,
    po_approval: t`Approval`,
    purchase_order: t`Purchase order`,
    purchase_order_line: t`Order line`,
    request_feedback: t`Feedback`,
    scan_confirmation: t`Scan`,
    signature_proof: t`Password confirmation`,
    vendor: t`Vendor`,
    wo_link: t`Link`,
    work_order_asset: t`Round asset`,
    work_timer: t`Timer`,
  };
  return (entity) => {
    const known = kinds[entity];
    if (known) return known;
    const words = entity.replace(/_/g, " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
  };
}

/** A person's name from the replica, or null. */
function personName(store: ReadableStore | null, id: string): string | null {
  return fieldString(store?.get("person", id), "name");
}

/** «WO-11 · Guard gap check», the number alone while there is no title. */
function workOrderLabel(state: EntityState | undefined): string | null {
  if (!state) return null;
  const number = fieldString(state, "number");
  const title = fieldString(state, "title");
  if (number && title) return `${number} · ${title}`;
  return number ?? title;
}

/**
 * One field's value in words: `(store, entity, kind, field, value)`. An enum by its label, a
 * reference by the name of the record it points to (null when the replica cannot name it), a
 * date as a date and time, `empty` for nothing, yes or no; a field with no words (a JSON value)
 * is null. A day (`labor_entry.worked_on`, the start of a calendar day in the site's zone) is a
 * date in `zone`, the device's zone without one. Shared by Needs attention and the history of a
 * record.
 */
export function useValueWords(): (
  store: ReadableStore | null,
  entity: string,
  kind: OpKind,
  field: string,
  value: unknown,
  zone?: string,
) => string | null {
  const { t, i18n } = useLingui();
  const enumLabel = useEnumLabels();
  return (store, entity, kind, field, value, zone) => {
    if (value === null || value === undefined || value === "") return t`empty`;
    if (field === "worked_on" && typeof value === "number") {
      return new Intl.DateTimeFormat(i18n.locale, {
        dateStyle: "medium",
        ...(zone ? { timeZone: zone } : {}),
      }).format(value);
    }
    const spec = (fieldSpecs(entity, kind) ?? []).find((s) => s.name === field);
    switch (spec?.input.kind) {
      case "enum":
        return enumLabel(entity, field, String(value));
      case "ref": {
        const target = spec.input.target;
        const state = store?.get(target, String(value));
        return target === "person"
          ? personName(store, String(value))
          : target === "work_order"
            ? workOrderLabel(state)
            : recordLabel(target, state);
      }
      case "datetime":
        return typeof value === "number" ? formatDateTime(value, i18n.locale) : String(value);
      case "json":
        return null;
      default:
        break;
    }
    if (typeof value === "boolean") return value ? t`Yes` : t`No`;
    if (typeof value === "number") return String(value);
    if (typeof value === "string") return clip(enumLabel(entity, field, value));
    return null;
  };
}

/**
 * A checklist answer in words, «Answer: Guard intact? Fail»: `(store, payload, workOrderId)`, the
 * question from the work order's checklist snapshot in the replica. Shared by Needs attention and
 * the history of a record.
 */
export function useAnswerWords(): (
  store: ReadableStore | null,
  payload: Payload,
  woId: string | null,
) => string {
  const { t } = useLingui();
  return (store, payload, woId) => {
    const snapshot = woId ? store?.get("work_order", woId)?.fields.checklist_snapshot : undefined;
    const item = checklistOf(snapshot)?.items.find((i) => i.id === payload.item_id);
    const question = item?.label ?? t`a checklist item`;
    let answer = "";
    if (payload.pass === true) answer = t`Pass`;
    else if (payload.pass === false) answer = t`Fail`;
    else if (typeof payload.value === "number") {
      answer = item?.unit
        ? `${formatReading(payload.value)} ${item.unit}`
        : formatReading(payload.value);
    } else if (typeof payload.text === "string" && payload.text !== "") answer = clip(payload.text);
    else if (typeof payload.blob_sha === "string") answer = t`Photo`;
    return answer === "" ? t`Answer: ${question}` : t`Answer: ${question} ${answer}`;
  };
}

/** A card in words. */
export interface AttentionWords {
  /** «WO-11 · Guard gap check on Sealer 1», a record's label, or the kind of record. */
  record: string;
  /** «Start», «Answer: Guard intact? Fail», «Priority: High». */
  change: string;
  /** «Ann Admin already marked it Done at 7:11 PM.»; an unknown reason as the server wrote it. */
  reason: string;
  /** The work order to open from the card, when the replica has it. */
  workOrderId: string | null;
}

const STATUS_SIDE_FIELDS = new Set(["status", "hold_reason", "closed_at", "closed_by"]);
const NEVER_SHOWN = new Set([
  "id",
  "created_at",
  "updated_at",
  "by",
  "at",
  "retracts",
  "deleted_at",
]);

/**
 * `(group, store) → AttentionWords`: the words of a card. `store` is the replica the screens
 * read (`useStore()`); `now` decides between a time of day and a date.
 */
export function useAttentionWords(): (
  group: AttentionGroup,
  store: ReadableStore | null,
  now?: number,
) => AttentionWords {
  const { t, i18n } = useLingui();
  const fieldLabel = useFieldLabels();
  const enumLabel = useEnumLabels();
  const wo = useWoLabels();
  const kindLabel = useEntityKindLabel();
  const reasonWords = useReasonWords();
  const switchLabel = useSwitchLabels();

  const statusWord = (value: unknown): string =>
    isWoStatus(value) ? wo.status[value] : String(value ?? "");
  const action: Record<string, string> = {
    in_progress: t`Start`,
    on_hold: t`Hold`,
    done: t`Done`,
    closed: t`Close`,
    open: t`Reopen`,
  };

  const valueText = useValueWords();
  const answerText = useAnswerWords();

  /** «Label: value» for each field of a payload, without the stamps and the skipped ones. */
  const fieldsText = (
    store: ReadableStore | null,
    entity: string,
    kind: OpKind,
    payload: Payload,
    skip: ReadonlySet<string> = new Set(),
  ): string[] => {
    const out: string[] = [];
    for (const [field, value] of Object.entries(payload)) {
      if (field.startsWith("_") || NEVER_SHOWN.has(field) || skip.has(field)) continue;
      const label = fieldLabel(field);
      const text = valueText(store, entity, kind, field, value);
      out.push(text === null ? label : `${label}: ${text}`);
    }
    return out;
  };

  const changeText = (store: ReadableStore | null, item: AttentionItem, woId: string | null) => {
    const { op } = item;
    const payload = op.payload;
    if (op.entity === "work_order" && op.kind === "update" && typeof payload.status === "string") {
      let words = action[payload.status] ?? statusWord(payload.status);
      if (payload.status === "on_hold" && typeof payload.hold_reason === "string") {
        words = `${words}: ${enumLabel("work_order", "hold_reason", payload.hold_reason)}`;
      }
      const rest = fieldsText(store, op.entity, op.kind, payload, STATUS_SIDE_FIELDS);
      return [words, ...rest].join(" · ");
    }
    if (op.entity === "checklist_result") {
      if (op.kind === "retract") {
        const question =
          checklistOf(
            woId ? store?.get("work_order", woId)?.fields.checklist_snapshot : undefined,
          )?.items.find((i) => i.id === payload.item_id)?.label ?? t`a checklist item`;
        return t`Answer withdrawn: ${question}`;
      }
      return answerText(store, payload, woId);
    }
    if (op.entity === "wo_status_transition" && op.kind !== "retract") {
      const from = statusWord(payload.from_status);
      const to = statusWord(payload.to_status);
      return t`History: ${from} → ${to}`;
    }
    if (op.entity === "comment" && typeof payload.body === "string") {
      const body = clip(payload.body);
      return t`Comment: ${body}`;
    }
    const skip = new Set(["site_id", "work_order_id", "entity", "entity_id"]);
    if (op.kind === "create" || op.kind === "append") {
      for (const name of ["title", "name", "label", "number", "code"]) skip.add(name);
    }
    const fields = fieldsText(store, op.entity, op.kind, payload, skip).slice(0, 4);
    const verb =
      op.kind === "create" || op.kind === "append"
        ? t`New record`
        : op.kind === "delete"
          ? t`Delete`
          : op.kind === "retract"
            ? t`Withdraw`
            : null;
    const parts = verb ? [verb, ...fields] : fields;
    return parts.length > 0 ? parts.join(" · ") : t`Edit`;
  };

  const recordText = (store: ReadableStore | null, item: AttentionItem, woId: string | null) => {
    const { op } = item;
    if (woId) {
      const label = workOrderLabel(store?.get("work_order", woId));
      if (label) return label;
      if (op.entity === "work_order" && op.kind === "create") {
        const title = op.payload.title;
        if (typeof title === "string" && title !== "") return title;
      }
      return kindLabel("work_order");
    }
    const state = store?.get(op.entity, op.entity_id);
    const fromPayload: EntityState = {
      cls: "editable",
      entity: op.entity,
      entity_id: op.entity_id,
      fields: op.payload,
      _clocks: {},
    };
    const label =
      op.entity === "person"
        ? fieldString(state ?? fromPayload, "name")
        : (recordLabel(op.entity, state) ?? recordLabel(op.entity, fromPayload));
    return label && label.trim() !== "" ? label : kindLabel(op.entity);
  };

  /** The custom role the refused op's author holds at the record's site, by the view; null if none. */
  const customRoleNameFor = (
    store: ReadableStore | null,
    item: AttentionItem,
    woId: string | null,
  ): string | null => {
    if (!store) return null;
    const { op } = item;
    const siteOf = (fields: Record<string, unknown> | undefined) =>
      typeof fields?.site_id === "string" ? fields.site_id : null;
    const siteId =
      siteOf(woId ? store.get("work_order", woId)?.fields : undefined) ??
      siteOf(op.payload) ??
      siteOf(store.get(op.entity, op.entity_id)?.fields);
    if (!siteId) return null;
    const held = customRoleHeldAt(op.actor_id, siteId, store.scan("membership"), (id) => {
      const role = store.get("custom_role", id);
      return role?.cls === "editable" ? role.fields : undefined;
    });
    return held?.name ?? null;
  };

  const reasonText = (
    store: ReadableStore | null,
    item: AttentionItem,
    woId: string | null,
    now: number,
  ): string => {
    const raw = item.reason.trim();
    if (raw === TRANSITION_NOT_APPLIED) {
      return t`Its status change was not saved, so this step of the history was not saved either.`;
    }
    const info = parseReason(raw);
    if (info.kind === "transition" && item.op.entity === "work_order" && woId) {
      const set = statusSetBy(store, woId, info.from);
      const name = set ? personName(store, set.by) : null;
      if (set && name) {
        const when = formatWhen(set.at, i18n.locale, now);
        switch (info.from) {
          case "in_progress":
            return t`${name} already started it at ${when}.`;
          case "on_hold":
            return t`${name} already put it on hold at ${when}.`;
          case "done":
            return t`${name} already marked it Done at ${when}.`;
          case "closed":
            return t`${name} already closed it at ${when}.`;
          case "open":
            return t`${name} already reopened it at ${when}.`;
          default:
            break;
        }
      }
      const from = statusWord(info.from);
      if (info.from !== "open" || info.from === info.to) {
        return t`The work order is already ${from}.`;
      }
      const to = statusWord(info.to);
      return t`The work order is ${from} now, so it cannot move to ${to}.`;
    }
    if (info.kind === "role_switch_off") {
      // Contracts §118.6: «Your role «Technician without parts» does not allow this: …» — the custom
      // role the person holds at the record's site in the view; without one, the plain sentence.
      const roleName = customRoleNameFor(store, item, woId);
      if (roleName) {
        const what = switchLabel[info.key];
        return t`Your role «${roleName}» does not allow this: ${what}. Discard the change, or ask an administrator.`;
      }
    }
    if (info.kind === "other") return raw;
    return reasonWords(item.op.entity, info);
  };

  return (group, store, now = Date.now()) => {
    const item = group.main;
    const woId = workOrderIdOf(item);
    const live = woId ? store?.get("work_order", woId) : undefined;
    return {
      record: recordText(store, item, woId),
      change: changeText(store, item, woId),
      reason: reasonText(store, item, woId, now),
      workOrderId: live && live.cls === "editable" && !live.fields.deleted_at ? woId : null,
    };
  };
}
