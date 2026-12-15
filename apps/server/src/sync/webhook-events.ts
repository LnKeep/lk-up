// The event catalog of the outgoing webhooks (contracts §116.6–116.8): a pure function from one
// loud accepted op, the live state and the log to 0–2 events. The first consumer is the webhooks
// (`webhooks.ts`); the automations (§119) read the same events as their triggers, so nothing here
// knows about a webhook, a delivery or a format.
//
// An event is made a moment after the commit, from the record **as the server holds it then**
// (`record`) and from the op alone (`changed`: the exact before and after of what the op wrote).
// Its id derives from the op id and the kind, never from the epoch or the sequence number, so an op
// that is replayed into a new epoch makes the same event. Only what the section lists leaves:
// no `_clocks`, `_extra`, `work_order.checklist_snapshot`, `request.reporter_contact`; people
// appear as ids and names and nothing else; no blob, restricted document, token or server-only
// row is part of any kind (116.8).

import { isRemark, SYSTEM_ACTOR_ID, WEBHOOK_BODY_MAX, type WebhookEventKind } from "@lkup/schema";
import {
  type AcceptedOp,
  type EntityState,
  entityFields,
  type LogEntry,
  parseHlc,
} from "@lkup/sync";
import { isContractor, personName } from "./notify-rules.ts";
import { recordPath } from "./notify-texts.ts";
import { derivedUlid, type PmStateView } from "./pm.ts";
import { limitsOf, type StockCase, stockKeyOf, sweepCasesOf } from "./stock-alerts.ts";

/** The kind of the administrator's «Send a test event» (116.11): never produced from an op. */
export const WEBHOOK_TEST_KIND = "webhook.test" as const;
export type EventKind = WebhookEventKind | typeof WEBHOOK_TEST_KIND;

export interface WebhookActor {
  id: string;
  /** Null for the system (instance-signed ops) and for a person the state does not know. */
  name: string | null;
  /** `contractor` is a person of a contractor link (§99); `system` an instance-signed op. */
  kind: "person" | "contractor" | "system";
}

/** The `json` envelope (116.6), in this key order. */
export interface WebhookEvent {
  v: 1;
  id: string;
  kind: EventKind;
  /** The op's HLC physical time, ISO 8601 UTC: the device's moment. */
  at: string;
  epoch: string;
  seq: number;
  site_id: string | null;
  entity: string;
  actor: WebhookActor;
  record: Record<string, unknown>;
  changed: Record<string, [unknown, unknown]> | null;
  detail: Record<string, unknown> | null;
  /** Person id → name, for the actor and each person id in the record. */
  people: Record<string, string>;
  url: string | null;
  /** The record shrank to `{ id, number }` to fit `WEBHOOK_BODY_MAX`. */
  truncated?: true;
  /** Set on the administrator's test event only. */
  test?: true;
}

/** What `eventsOf` reads besides the op: the state, the log (for lookbacks), the epoch, the link. */
export interface EventContext {
  store: PmStateView;
  log: readonly Pick<LogEntry, "op">[];
  epoch: string;
  /** `runtime.linkUrl()`: where links point, or null (then `url` is null). */
  linkUrl: string | null;
  /**
   * The stock case behind a movement op (`part.below_min`): from a replay of the movement history
   * limited to the (part, site) pairs of the batch's own movements, made once per batch.
   */
  cases?: (op: AcceptedOp) => StockCase | undefined;
}

/**
 * The context of one batch. The stock replay (`sweepCasesOf`) runs at most once, only when a
 * movement needs it, and only over the (part, site) pairs of the movements in `batch` — a batch of
 * a few movements does not replay the whole history of every part (contracts §116.7, review M2).
 * An op that is not in `batch` gets a replay of its own pair.
 */
export function eventContext(
  ctx: Pick<EventContext, "store" | "log" | "epoch">,
  linkUrl: string | null,
  batch: readonly AcceptedOp[] = [],
): EventContext {
  const byOp = new Map<string, StockCase>();
  /** The pairs already replayed: a movement of one of them with no case here has none. */
  const done = new Set<string>();
  const keyOf = (op: AcceptedOp): string | null => {
    if (op.entity !== "inventory_movement" || (op.kind !== "append" && op.kind !== "retract")) {
      return null;
    }
    const row = ctx.store.get("inventory_movement", op.entity_id);
    return row?.cls === "row" ? stockKeyOf(ctx.store, row) : null;
  };
  return {
    store: ctx.store,
    log: ctx.log,
    epoch: ctx.epoch,
    linkUrl,
    cases: (op) => {
      const key = keyOf(op);
      if (key === null) return undefined;
      if (!done.has(key)) {
        const keys = new Set<string>([key]);
        for (const other of batch) {
          const k = keyOf(other);
          if (k !== null) keys.add(k);
        }
        for (const k of keys) done.add(k);
        for (const c of sweepCasesOf(ctx.store, keys)) byOp.set(c.row.op_id, c);
      }
      return byOp.get(op.op_id);
    },
  };
}

type Fields = Readonly<Record<string, unknown>>;

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The entity whose row is the `record` of each kind (116.7's «entity» column). */
export const EVENT_ENTITY: Readonly<Record<WebhookEventKind, string>> = {
  "work_order.created": "work_order",
  "work_order.status_changed": "work_order",
  "work_order.done": "work_order",
  "request.created": "request",
  "request.accepted": "request",
  "request.rejected": "request",
  "purchase_order.submitted": "purchase_order",
  "purchase_order.approved": "purchase_order",
  "purchase_order.sent": "purchase_order",
  "purchase_order.received": "purchase_order",
  "part.below_min": "part",
  "downtime.started": "downtime_event",
  "downtime.ended": "downtime_event",
  "asset.created": "asset",
  "meter.reading": "meter_reading",
};

/** What 116.8 says of one entity's columns: those that may leave in a body, and those that never do. */
export interface ColumnPolicy {
  readonly leaves: readonly string[];
  readonly excluded: readonly string[];
}

const cols = (names: string): readonly string[] => names.split(/\s+/).filter((n) => n !== "");

/**
 * Contracts §116.8, review S4: EVERY column of every entity whose rows leave, as «may leave»
 * (`leaves`) or «excluded» (`excluded`), in one place. `cleanRecord` keeps `leaves` and nothing else,
 * so a column added to one of these tables does not leave until somebody lists it here — and a
 * test (`webhook-events.test.ts`) fails until somebody does, against the migrated schema.
 *
 * The seven entities of the catalog (`EVENT_ENTITY`) are the `record` of their events;
 * `purchase_order_line` is the `lines` of a purchase order's `detail`, which carry only the columns
 * listed as leaving (and the part's code and name). Money stays (116.8: the receiver is an
 * administrator's choice); people are ids; a hash of a photo is not a photo.
 */
export const RECORD_COLUMNS: Readonly<Record<string, ColumnPolicy>> = {
  work_order: {
    leaves:
      cols(`id number type site_id asset_id title description status hold_reason priority due_at
      assignee_id source_request_id cause action closed_at closed_by created_at updated_at deleted_at
      deleted_by source_pm_id category_id source_work_order_id helper_ids procedure_id problem_code_id
      cause_code_id action_code_id rca estimate_min team_id template_id hold_reason_def_id external_ref
      reported_at import_file required_skill_ids require_scan quick_fix`),
    excluded: cols("checklist_snapshot _clocks _extra"),
  },
  request: {
    leaves:
      cols(`id number site_id asset_id location_id title description priority status reporter_id
      reporter_name work_order_id merged_into_id reject_reason triaged_by triaged_at created_at
      updated_at deleted_at deleted_by category_id source_work_order_id kind floor_only`),
    // An anonymous reporter's phone or email.
    excluded: cols("reporter_contact _clocks _extra"),
  },
  purchase_order: {
    leaves: cols(`id site_id vendor_id number status expected_on note sent_at auto invoice_no
      invoice_amount invoice_date created_at updated_at deleted_at deleted_by`),
    excluded: cols("_clocks _extra"),
  },
  purchase_order_line: {
    // Contracts §122.2: the line's own GL code is an id like the part's; it may leave.
    leaves: cols("id part_id storeroom_id qty unit_price vendor_part_no gl_code_id"),
    excluded:
      cols(`site_id purchase_order_id note created_at updated_at deleted_at deleted_by _clocks
      _extra`),
  },
  part: {
    leaves: cols(`id site_id code name description manufacturer manufacturer_part_no unit unit_cost
      min_qty max_qty bin category_id photo_blob_sha created_at updated_at deleted_at deleted_by
      vendor_id merged_into_id`),
    excluded: cols("_clocks _extra"),
  },
  downtime_event: {
    leaves: cols(`id site_id asset_id started_at ended_at reason note request_id work_order_id
      reported_by created_at updated_at deleted_at deleted_by reason_def_id`),
    // Contracts §147: `source` (`device` on a stop the LK On bridge made) does not leave yet — a
    // field the receivers do not have today is the next task's decision, not a side effect.
    excluded: cols("source _clocks _extra"),
  },
  asset: {
    leaves: cols(`id site_id location_id parent_id name code kind manufacturer model serial status
      criticality photo_blob_sha completeness created_at updated_at deleted_at deleted_by category_id
      vendor_id warranty_until service_contract purchase_date purchase_cost expected_life_months`),
    // Contracts §153.3: `machine_note` (the pinned note) does not leave yet — the receivers have no
    // such field today; sending it is a task's decision, not a side effect.
    // Contracts §170.6: checks are not in the webhooks, and nor is the procedure a machine names for
    // them (`check_procedure_id`): a receiver has no such field today. Contracts §172.2: nor is its
    // washdown checklist (`washdown_procedure_id`).
    excluded: cols("machine_note check_procedure_id washdown_procedure_id _clocks _extra"),
  },
  meter_reading: {
    leaves: cols("id site_id meter_id value read_at work_order_id note reset by at retracts"),
    excluded: cols("_extra"),
  },
};

/**
 * `{ id, …fields }` of `entity`'s row for a body: id first, then the fields `RECORD_COLUMNS` lists
 * as leaving, in key order. Anything else — an excluded column, a `_`-prefixed key, a column nobody
 * has listed, an entity the table does not know — stays out.
 */
export function cleanRecord(entity: string, id: string, fields: Fields): Record<string, unknown> {
  const out: Record<string, unknown> = { id };
  const leaves = new Set(RECORD_COLUMNS[entity]?.leaves ?? []);
  for (const key of Object.keys(fields).sort()) {
    if (key === "id" || key.startsWith("_") || !leaves.has(key)) continue;
    out[key] = fields[key];
  }
  return out;
}

function liveFields(state: EntityState | undefined): Fields | null {
  return state ? state.fields : null;
}

function assetRef(store: PmStateView, assetId: unknown): Record<string, unknown> | null {
  const id = str(assetId);
  if (!id) return null;
  const asset = liveFields(store.get("asset", id));
  if (!asset) return null;
  return { id, code: str(asset.code), name: str(asset.name) };
}

/** `valueBefore` answers `{ known: false }` when the log no longer reaches back to the record's create. */
type Before = { known: true; value: unknown } | { known: false };

/**
 * Lookback (116.7): the value `field` of the record had just before `op` — from the entry before
 * the op back to `log[0]`, the first accepted op on the same record that is its `create` (its
 * `payload[field] ?? createDefault`) or carries `field`. None (the log was pruned, or the record
 * is from an older epoch) is unknown.
 */
export function valueBefore(
  log: readonly Pick<LogEntry, "op">[],
  op: AcceptedOp,
  field: string,
  createDefault: unknown,
): Before {
  const first = log[0]?.op.server_seq;
  if (first === undefined) return { known: false };
  let at = op.server_seq - first;
  if (log[at]?.op.op_id !== op.op_id) {
    at = log.findIndex((e) => e.op.op_id === op.op_id);
    if (at < 0) return { known: false };
  }
  for (let i = at - 1; i >= 0; i--) {
    const e = log[i]?.op;
    if (e?.result.status !== "accepted") continue;
    if (e.entity !== op.entity || e.entity_id !== op.entity_id) continue;
    if (e.kind === "create") {
      return { known: true, value: entityFields(e.payload)[field] ?? createDefault };
    }
    if (e.kind === "update") {
      const fields = entityFields(e.payload);
      if (field in fields) return { known: true, value: fields[field] };
    }
  }
  return { known: false };
}

/** What a catalog entry decides about one op, before the envelope is put round it. */
interface Draft {
  kind: WebhookEventKind;
  record: { id: string; fields: Fields };
  siteId: string | null;
  changed: Record<string, [unknown, unknown]> | null;
  detail: Record<string, unknown> | null;
  /** The page the link opens: `[entity, id]` as `recordPath` takes them. */
  link: [string, string] | null;
}

function poLines(store: PmStateView, poId: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const s of store.scan("purchase_order_line")) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    if (s.fields.purchase_order_id !== poId) continue;
    const part = liveFields(store.get("part", String(s.fields.part_id ?? "")));
    // Through the column table: a column moved to «excluded» there disappears from the lines.
    const kept = cleanRecord("purchase_order_line", s.entity_id, s.fields);
    out.push({
      id: s.entity_id,
      part_id: kept.part_id ?? null,
      part_code: part ? str(part.code) : null,
      part_name: part ? str(part.name) : null,
      storeroom_id: kept.storeroom_id ?? null,
      qty: kept.qty ?? null,
      unit_price: kept.unit_price ?? null,
      vendor_part_no: kept.vendor_part_no ?? null,
    });
  }
  return out.sort((a, b) =>
    String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0,
  );
}

/** The PO status that makes each kind (116.7). */
const PO_KINDS: Readonly<Record<string, WebhookEventKind>> = {
  submitted: "purchase_order.submitted",
  approved: "purchase_order.approved",
  sent: "purchase_order.sent",
  received: "purchase_order.received",
};

function draftsOf(
  op: AcceptedOp,
  ctx: EventContext,
  wanted: ReadonlySet<WebhookEventKind>,
): Draft[] {
  const { store } = ctx;
  const want = (kind: WebhookEventKind): boolean => wanted.has(kind);
  const fields = entityFields(op.payload);
  const out: Draft[] = [];

  switch (op.entity) {
    case "work_order": {
      // An imported work order (§82) is history, not news.
      if (op.kind !== "create" || !want("work_order.created") || str(fields.external_ref)) break;
      const wo = store.get("work_order", op.entity_id);
      if (!wo) break;
      out.push({
        kind: "work_order.created",
        record: { id: op.entity_id, fields: wo.fields },
        siteId: str(wo.fields.site_id),
        changed: null,
        detail: { asset: assetRef(store, wo.fields.asset_id) },
        link: ["work_order", op.entity_id],
      });
      break;
    }
    case "wo_status_transition": {
      // A retract of a transition makes none: the corrected row is history.
      if (op.kind !== "append") break;
      const wanting = (["work_order.status_changed", "work_order.done"] as const).filter((k) =>
        want(k),
      );
      if (wanting.length === 0) break;
      const woId = str(fields.work_order_id);
      const wo = woId ? store.get("work_order", woId) : undefined;
      if (!woId || !wo) break;
      const from = fields.from_status ?? null;
      const to = fields.to_status ?? null;
      const base = {
        record: { id: woId, fields: wo.fields },
        siteId: str(wo.fields.site_id),
        changed: { status: [from, to] } as Record<string, [unknown, unknown]>,
        detail: {
          transition_id: op.entity_id,
          reason: str(fields.reason),
          asset: assetRef(store, wo.fields.asset_id),
        },
        link: ["work_order", woId] as [string, string],
      };
      if (want("work_order.status_changed"))
        out.push({ kind: "work_order.status_changed", ...base });
      if (want("work_order.done") && to === "done") out.push({ kind: "work_order.done", ...base });
      break;
    }
    case "request": {
      const req = store.get("request", op.entity_id);
      if (!req) break;
      // Contracts §165.4: this path reads the authority's state without the read check, so no
      // `request.*` event is made for a remark (a remark event is a later task).
      if (isRemark(req.fields)) break;
      const base = {
        record: { id: op.entity_id, fields: req.fields },
        siteId: str(req.fields.site_id),
        detail: { asset: assetRef(store, req.fields.asset_id) },
        link: ["request", op.entity_id] as [string, string],
      };
      if (op.kind === "create") {
        if (want("request.created")) out.push({ kind: "request.created", changed: null, ...base });
      } else if (op.kind === "update" && "status" in fields) {
        // The status is strict and `REQUEST_TRANSITIONS` has no self edge: accepted and rejected
        // are reached from `new` only.
        const to = fields.status;
        if (to === "accepted" && want("request.accepted")) {
          out.push({ kind: "request.accepted", changed: { status: ["new", to] }, ...base });
        } else if (to === "rejected" && want("request.rejected")) {
          out.push({ kind: "request.rejected", changed: { status: ["new", to] }, ...base });
        }
      }
      break;
    }
    case "purchase_order": {
      if (op.kind !== "update" || !("status" in fields)) break;
      const to = typeof fields.status === "string" ? fields.status : null;
      const kind = to ? PO_KINDS[to] : undefined;
      if (!to || !kind || !want(kind)) break;
      const before = valueBefore(ctx.log, op, "status", "draft");
      // A status written again (`poTransitionAllowed` lets it pass) is no event; unknown counts.
      if (before.known && before.value === to) break;
      const po = store.get("purchase_order", op.entity_id);
      if (!po) break;
      const vendorId = str(po.fields.vendor_id);
      const vendor = vendorId ? liveFields(store.get("vendor", vendorId)) : null;
      out.push({
        kind,
        record: { id: op.entity_id, fields: po.fields },
        siteId: str(po.fields.site_id),
        changed: { status: [before.known ? before.value : null, to] },
        detail: {
          vendor: vendorId && vendor ? { id: vendorId, name: str(vendor.name) } : null,
          lines: poLines(store, op.entity_id),
        },
        link: ["purchase_order", op.entity_id],
      });
      break;
    }
    case "inventory_movement": {
      if ((op.kind !== "append" && op.kind !== "retract") || !want("part.below_min")) break;
      const c = (ctx.cases ?? eventContext(ctx, null).cases)?.(op);
      if (!c?.kinds.includes("stock_low")) break;
      const limits = limitsOf(store, c.part, c.siteId);
      out.push({
        kind: "part.below_min",
        record: { id: c.part.entity_id, fields: c.part.fields },
        siteId: c.siteId,
        changed: { stock: [c.before, c.after] },
        detail: {
          movement_id: op.entity_id,
          storeroom_id: c.storeroomId,
          work_order_id: str(c.row.fields.work_order_id),
          min_qty: limits.min_qty,
          max_qty: limits.max_qty,
          unit: str(c.part.fields.unit),
        },
        link: ["part", c.part.entity_id],
      });
      break;
    }
    case "downtime_event": {
      const stop = store.get("downtime_event", op.entity_id);
      if (!stop) break;
      const base = {
        record: { id: op.entity_id, fields: stop.fields },
        siteId: str(stop.fields.site_id),
        detail: { asset: assetRef(store, stop.fields.asset_id) },
        link: (str(stop.fields.asset_id) ? ["asset", String(stop.fields.asset_id)] : null) as
          | [string, string]
          | null,
      };
      if (op.kind === "create") {
        const ended = fields.ended_at ?? null;
        // A stop made already ended is one event: `ended` (decision 11).
        if (ended === null && want("downtime.started")) {
          out.push({ kind: "downtime.started", changed: null, ...base });
        } else if (ended !== null && want("downtime.ended")) {
          out.push({ kind: "downtime.ended", changed: { ended_at: [null, ended] }, ...base });
        }
      } else if (op.kind === "update" && fields.ended_at != null && want("downtime.ended")) {
        const before = valueBefore(ctx.log, op, "ended_at", null);
        // Only the write that ends a stop that was running; unknown counts.
        if (before.known && before.value != null) break;
        out.push({
          kind: "downtime.ended",
          changed: { ended_at: [null, fields.ended_at] },
          ...base,
        });
      }
      break;
    }
    case "asset": {
      if (op.kind !== "create" || !want("asset.created")) break;
      const asset = store.get("asset", op.entity_id);
      if (!asset) break;
      out.push({
        kind: "asset.created",
        record: { id: op.entity_id, fields: asset.fields },
        siteId: str(asset.fields.site_id),
        changed: null,
        detail: null,
        link: ["asset", op.entity_id],
      });
      break;
    }
    case "meter_reading": {
      if (op.kind !== "append" || !want("meter.reading")) break;
      const row = store.get("meter_reading", op.entity_id);
      if (!row) break;
      const meterId = str(row.fields.meter_id);
      const meter = meterId ? liveFields(store.get("meter", meterId)) : null;
      const assetId = meter ? str(meter.asset_id) : null;
      out.push({
        kind: "meter.reading",
        record: { id: op.entity_id, fields: row.fields },
        siteId: str(row.fields.site_id),
        changed: null,
        detail: {
          meter:
            meterId && meter
              ? {
                  id: meterId,
                  name: str(meter.name),
                  unit: str(meter.unit),
                  kind: str(meter.kind),
                  asset_id: assetId,
                }
              : null,
          asset: assetRef(store, assetId),
        },
        link: assetId ? ["asset", assetId] : null,
      });
      break;
    }
  }
  return out;
}

/** The actor block of an op: the person's name, `contractor` for a link's person, `system` for the instance. */
export function actorOf(store: PmStateView, actorId: string): WebhookActor {
  if (actorId === SYSTEM_ACTOR_ID) return { id: actorId, name: null, kind: "system" };
  const ctx = { get: (entity: string, id: string) => store.get(entity, id) };
  return {
    id: actorId,
    name: personName(ctx, actorId),
    kind: isContractor(ctx, actorId) ? "contractor" : "person",
  };
}

/**
 * Person id → name for the actor and for every top-level string of the record (and element of
 * `helper_ids`) that is the id of a person the state knows. Names only: no row of a person is read
 * for anything else.
 */
export function peopleOf(
  store: PmStateView,
  actor: WebhookActor,
  record: Fields,
): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (id: unknown): void => {
    if (typeof id !== "string" || id === "" || id in out) return;
    const name = personName({ get: (entity, key) => store.get(entity, key) }, id);
    if (name !== null) out[id] = name;
  };
  if (actor.name !== null) out[actor.id] = actor.name;
  for (const value of Object.values(record)) {
    if (typeof value === "string") add(value);
  }
  const helpers = record.helper_ids;
  if (Array.isArray(helpers)) for (const id of helpers) add(id);
  return out;
}

function urlOf(link: [string, string] | null, linkUrl: string | null): string | null {
  if (!link || !linkUrl) return null;
  return `${linkUrl.replace(/\/+$/, "")}${recordPath(link[0], link[1])}`;
}

/** The serialized size of a body, in bytes. */
export function bodyBytes(body: string): number {
  return Buffer.byteLength(body, "utf8");
}

/**
 * Over `WEBHOOK_BODY_MAX` the record shrinks to `{ id, number }` and `detail` goes (116.6); an
 * event that still does not fit is `too_large` at the delivery.
 */
function fit(event: WebhookEvent, store: PmStateView): WebhookEvent {
  if (bodyBytes(JSON.stringify(event)) <= WEBHOOK_BODY_MAX) return event;
  const record = { id: String(event.record.id), number: str(event.record.number) };
  return {
    ...event,
    record,
    detail: null,
    people: peopleOf(store, event.actor, record),
    truncated: true,
  };
}

/**
 * The events of one loud accepted op (116.6, 116.7): none for a rejected op or for a kind nobody
 * `wanted`; a Done transition is two (`status_changed` and `done`). Pure over the op, the state and
 * the log; the ids are stable across runs and replays.
 */
export function eventsOf(
  op: AcceptedOp,
  ctx: EventContext,
  wanted: ReadonlySet<WebhookEventKind>,
): WebhookEvent[] {
  if (op.result.status !== "accepted" || wanted.size === 0) return [];
  const drafts = draftsOf(op, ctx, wanted);
  if (drafts.length === 0) return [];
  const physical = parseHlc(op.hlc).physical;
  const actor = actorOf(ctx.store, op.actor_id);
  return drafts.map((d) => {
    const entity = EVENT_ENTITY[d.kind];
    const record = cleanRecord(entity, d.record.id, d.record.fields);
    return fit(
      {
        v: 1,
        id: derivedUlid(physical, `event|${op.op_id}|${d.kind}`),
        kind: d.kind,
        at: new Date(physical).toISOString(),
        epoch: op.epoch_id,
        seq: op.server_seq,
        site_id: d.siteId,
        entity,
        actor,
        record,
        changed: d.changed,
        detail: d.detail,
        people: peopleOf(ctx.store, actor, record),
        url: urlOf(d.link, ctx.linkUrl),
      },
      ctx.store,
    );
  });
}
