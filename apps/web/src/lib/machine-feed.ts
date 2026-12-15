// The machine's feed (contracts §167): what happened on a machine as one story, newest first —
// remarks and how they ended, stops (with the reason, from a LineKeeper device too), fixes (quick
// fixes and finished corrective or preventive work orders), the requests made about it and the
// operators' checks (contracts §170.5) and washdowns (§171.4, §172.3). It is
// built on the asset History, not beside it: the work order, request and downtime sources of
// `asset-history.ts` produce the items and this reader folds each story to one row, reading the
// record behind an item only for what the item does not carry (a remark's answer, a stop's end and
// source). Pure and offline, over the replica; there is **no role logic here** — a floor-only remark
// is absent from a manager's feed because a manager's replica does not hold it (contracts §165.2),
// and a person whose replica holds no remark, stop or fix gets none.

import type { MessageDescriptor } from "@lingui/core";
import { isFloorOnlyRemark } from "@lkup/schema";
import { isWoType } from "@lkup/schema/report-data";
import type { EditableState, EntityState } from "@lkup/sync";
import {
  answerComments,
  buildAssetHistory,
  downtimeSource,
  type HistoryInput,
  inspectionSource,
  requestSource,
  washdownSource,
  workOrderSource,
} from "./asset-history.ts";
import { downtimeFromFields, durationMs } from "./downtime.ts";
import { type RemarkAnswer, remarkAnswer } from "./remarks.ts";
import { namesOf } from "./work-orders.tsx";

/** The kinds of row (contracts §167.1, `check` since §170.5, `washdown` since §171.4). */
export const FEED_KINDS = ["remark", "stop", "fix", "request", "check", "washdown"] as const;
export type FeedKind = (typeof FEED_KINDS)[number];

/**
 * What an operator's landing lists (contracts §167.4): the machine's remarks of anyone, the repairs
 * their device holds, the checks of the machine (every role of the site reads them, §170.3) and its
 * washdowns (§171.4: they are comments of the machine) — no stops, and no requests (they hold only
 * their own, §22).
 */
export const OPERATOR_FEED_KINDS: readonly FeedKind[] = ["remark", "fix", "check", "washdown"];

/** A stop leads to the Downtime block of the machine's page (there is no page of a stop). */
export const DOWNTIME_ANCHOR = "#downtime-title";
/** A washdown has no page either: its row leads to the machine's History. */
export const HISTORY_ANCHOR = "#asset-history-title";

/** The history sources the feed folds: the same objects `historySources` lists, not copies. */
export const FEED_SOURCES = [
  workOrderSource,
  requestSource,
  downtimeSource,
  inspectionSource,
  washdownSource,
];

/** A work order a request or remark became: its id, and its number when the replica holds it. */
export interface WorkOrderRef {
  id: string;
  number: string | null;
}

interface FeedBase {
  /** Stable for React and tests: `request/<id>/remark_created`. */
  key: string;
  /** When the story began (a stop: when it started; a fix: when it was finished). */
  at: number;
  entity: string;
  entity_id: string;
  /** The machine or one of its parts. */
  asset_id: string;
  /** Where a tap leads: the record's page, or an anchor on the machine's page for a stop. */
  href: string;
  /** The words of the row: a remark's first line, a stop's note line, a record's number and title. */
  title: string;
  /** Who: the remark's writer, the fixer, the reporter; null when nobody names them. */
  who: string | null;
}

export interface FeedRemark extends FeedBase {
  kind: "remark";
  floorOnly: boolean;
  status: string;
  /** «Seen by Tom» / «Fixed by Tom» (`remarkAnswer`, contracts §166.6), or null. */
  answer: RemarkAnswer | null;
  workOrder: WorkOrderRef | null;
}

export interface FeedRequest extends FeedBase {
  kind: "request";
  status: string;
  workOrder: WorkOrderRef | null;
}

export interface FeedStop extends FeedBase {
  kind: "stop";
  /** «Not specified» when nobody said, the built-in words, or the site's own (History's detail). */
  reason: string | MessageDescriptor;
  /** A LineKeeper device recorded it (`downtime_event.source`, contracts §147). */
  device: boolean;
  /** Null while the machine is still stopped. */
  endedAt: number | null;
  /** Until now while it runs. */
  durationMs: number;
}

export interface FeedFix extends FeedBase {
  kind: "fix";
  /** A quick fix (contracts §166): then `minutes` and `who` are its labour. */
  quick: boolean;
  minutes: number | null;
  /** A finished work order's cause and action. */
  detail: string | null;
}

/** An operator's check (contracts §170.5): «Check · 1 No», «Olga · Start-up check», the check's page. */
export interface FeedCheck extends FeedBase {
  kind: "check";
  /** The number of No among the answers; 0 reads «all Yes». */
  no: number;
}

/**
 * Contracts §171.4: «Washdown done» by someone (a comment of the machine); `who` is the name. With a
 * washdown run (contracts §172.3) the row is the run's: `no` is its number of No (0 reads «all Yes»)
 * and it leads to the run's page; a comment with no run has `no` null and leads to the History.
 */
export interface FeedWashdown extends FeedBase {
  kind: "washdown";
  no: number | null;
}

export type FeedRow = FeedRemark | FeedRequest | FeedStop | FeedFix | FeedCheck | FeedWashdown;

export interface MachineFeedOptions {
  /** Which kinds to list (default all four). */
  kinds?: readonly FeedKind[];
  /**
   * Whether remarks that are still `new` are listed (default true). The scan landing lists those with
   * their buttons already (`MachineRemarks`), so its feed leaves them out and says them once.
   */
  openRemarks?: boolean;
  /** At most this many rows, the newest. */
  limit?: number;
}

function str(state: EntityState | undefined, key: string): string | null {
  const v = state?.fields[key];
  return typeof v === "string" ? v : null;
}

/** The first line of a note that has any text; the alarm line of a device stop (contracts §148). */
export function firstLine(note: string): string | null {
  for (const line of note.split(/\r?\n/)) {
    const text = line.trim();
    if (text !== "") return text;
  }
  return null;
}

/**
 * The machine's story from the replica: `input.assetIds` are the machine (and its parts), `states`
 * the replica's view. Rows come newest first, ties in the History's fixed order.
 */
export function machineFeed(input: HistoryInput, options: MachineFeedOptions = {}): FeedRow[] {
  const kinds = new Set<FeedKind>(options.kinds ?? FEED_KINDS);
  const openRemarks = options.openRemarks !== false;
  const records = new Map<string, Map<string, EditableState>>();
  const record = (entity: string, id: string | null): EditableState | undefined => {
    if (id === null) return undefined;
    let byId = records.get(entity);
    if (!byId) {
      byId = new Map();
      for (const s of input.states(entity)) {
        if (s.cls === "editable") byId.set(s.entity_id, s);
      }
      records.set(entity, byId);
    }
    return byId.get(id);
  };
  let names: Map<string, string> | null = null;
  const nameOf = (id: string | null): string | null => {
    if (id === null) return null;
    names ??= namesOf(input.states("person"));
    return names.get(id) ?? null;
  };
  let comments: EntityState[] | null = null;
  const workOrderRef = (id: string | null): WorkOrderRef | null =>
    id === null ? null : { id, number: str(record("work_order", id), "number") };

  const rows: FeedRow[] = [];
  for (const item of buildAssetHistory(input, FEED_SOURCES)) {
    const base = {
      key: `${item.entity}/${item.entity_id}/${item.kind}`,
      at: item.at,
      entity: item.entity,
      entity_id: item.entity_id,
      asset_id: item.asset_id,
    };
    switch (item.kind) {
      case "remark_created": {
        if (!kinds.has("remark")) break;
        const req = record("request", item.entity_id);
        if (!req) break;
        const status = str(req, "status") ?? "new";
        if (status === "new" && !openRemarks) break;
        comments ??= answerComments(input);
        const workOrderId = str(req, "work_order_id");
        names ??= namesOf(input.states("person"));
        rows.push({
          ...base,
          kind: "remark",
          href: `/requests/${item.entity_id}`,
          title: str(req, "title") ?? "",
          who: nameOf(str(req, "reporter_id")) ?? str(req, "reporter_name"),
          floorOnly: isFloorOnlyRemark(req.fields),
          status,
          answer: remarkAnswer(item.entity_id, status, comments, names, {
            triagedBy: str(req, "triaged_by"),
            workOrderId,
          }),
          workOrder: workOrderRef(workOrderId),
        });
        break;
      }
      case "request_created": {
        if (!kinds.has("request")) break;
        const req = record("request", item.entity_id);
        if (!req) break;
        rows.push({
          ...base,
          kind: "request",
          href: item.href ?? `/requests/${item.entity_id}`,
          title: item.title,
          who: nameOf(str(req, "reporter_id")) ?? str(req, "reporter_name"),
          status: str(req, "status") ?? "new",
          workOrder: workOrderRef(str(req, "work_order_id")),
        });
        break;
      }
      case "downtime_started": {
        if (!kinds.has("stop")) break;
        const state = record("downtime_event", item.entity_id);
        if (!state) break;
        const e = downtimeFromFields(item.entity_id, state.fields);
        rows.push({
          ...base,
          kind: "stop",
          href: DOWNTIME_ANCHOR,
          title: e.note !== null ? (firstLine(e.note) ?? "") : item.title,
          who: null,
          reason: item.detail ?? "",
          device: e.source === "device",
          endedAt: e.ended_at,
          durationMs: durationMs(e, input.now),
        });
        break;
      }
      case "quick_fix": {
        if (!kinds.has("fix")) break;
        rows.push({
          ...base,
          kind: "fix",
          href: item.href ?? `/work-orders/${item.entity_id}`,
          title: item.title,
          who: item.fix?.by ?? null,
          quick: true,
          minutes: item.fix?.minutes ?? null,
          detail: null,
        });
        break;
      }
      case "wo_done": {
        if (!kinds.has("fix")) break;
        const wo = record("work_order", item.entity_id);
        if (!wo) break;
        const type = isWoType(wo.fields.type) ? wo.fields.type : "corrective";
        if (type !== "corrective" && type !== "preventive") break;
        rows.push({
          ...base,
          kind: "fix",
          href: item.href ?? `/work-orders/${item.entity_id}`,
          title: item.title,
          who: nameOf(str(wo, "closed_by") ?? str(wo, "assignee_id")),
          quick: false,
          minutes: null,
          detail: typeof item.detail === "string" ? item.detail : null,
        });
        break;
      }
      case "check": {
        if (!kinds.has("check")) break;
        rows.push({
          ...base,
          kind: "check",
          href: item.href ?? `/inspections/${item.entity_id}`,
          title: item.title,
          who: item.check?.who ?? null,
          no: item.check?.no ?? 0,
        });
        break;
      }
      case "washdown": {
        if (!kinds.has("washdown")) break;
        // A run's line carries the runner and the count (`check`), a lone comment the name as its detail.
        const run = item.entity === "inspection";
        rows.push({
          ...base,
          kind: "washdown",
          href: run ? (item.href ?? HISTORY_ANCHOR) : HISTORY_ANCHOR,
          title: run ? item.title : "",
          who: run
            ? (item.check?.who ?? null)
            : typeof item.detail === "string"
              ? item.detail
              : null,
          no: run ? (item.check?.no ?? 0) : null,
        });
        break;
      }
      default:
        break;
    }
  }
  return options.limit === undefined ? rows : rows.slice(0, options.limit);
}
