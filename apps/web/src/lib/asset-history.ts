// The history of an asset (plan 3.3 item 9, 4.2, 4.4; contracts §29), as pure functions over the
// replica: every source turns the records it knows into dated items — work orders (created, done
// or closed with cause and action), requests (reported, accepted, merged, rejected), downtime
// (stopped, running again with the duration), comments and files on the asset, documents linked
// to it and their later revisions (contracts §27), and, since contracts §167, a remark and the
// mechanic's answer to it and a quick fix as one line, and (contracts §170.5) an operator's check
// as one line, and (contracts §171.4) a Washdown done as one line — one line also when it was a washdown
// run with its comment (§172.3) — and the page shows them merged, newest
// first, with filter chips. The machine's feed on the scan landing (`machine-feed.ts`) folds the
// same items.
//
// A new source is one entry in `historySources`: it reads what it needs through
// `input.states(entity)`, gives each item its `group` (which chip shows it) and its `label` (a
// message descriptor, so the wording stays in the catalogs), and nothing else changes.

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { isRemark, isWashdownRun } from "@lkup/schema";
import type { AppendRow, EditableState, EntityState } from "@lkup/sync";
import { descendantsOf } from "./asset-tree.ts";
import { liveWashdowns } from "./check-due.ts";
import { downtimeFromFields, durationMs, formatDuration } from "./downtime.ts";
import { DOWNTIME_REASON_LABELS } from "./downtime-labels.ts";
import {
  checkPagePath,
  isRetractedCheck,
  liveRuns,
  noCountOf,
  retractedCheckIds,
  runnerName,
  runnerOf,
} from "./inspections.ts";
import { firstSeenRows, liveFixedRows, seenName } from "./remarks.ts";
import { namesOf } from "./work-orders.tsx";

/** Which filter chip shows an item: Work · Requests · Remarks · Downtime · Notes & files. */
export type HistoryGroup = "work" | "requests" | "remarks" | "downtime" | "notes";
export type HistoryFilter = "all" | HistoryGroup;
export const HISTORY_FILTERS: readonly HistoryFilter[] = [
  "all",
  "work",
  "requests",
  "remarks",
  "downtime",
  "notes",
];

export interface HistoryItem {
  /** When it happened (unix ms). */
  at: number;
  /** What happened, stable for tests and styling: `wo_created`, `downtime_ended`, … */
  kind: string;
  group: HistoryGroup;
  /** What happened, in the reader's language (`i18n._(label)`). */
  label: MessageDescriptor;
  /** The record it is about. */
  entity: string;
  entity_id: string;
  /** The asset it happened on: the asset itself or one of its parts. */
  asset_id: string;
  /** The record in a few words: `WO-12 · Belt slipping`, a comment's text; may be empty. */
  title: string;
  /** More: cause and action, a duration, a reason. */
  detail?: string | MessageDescriptor;
  /** Where the item leads. */
  href?: string;
  /** Contracts §167: the labour of a quick fix — what the machine's feed says in its row. */
  fix?: { minutes: number | null; by: string | null };
  /** Contracts §170.5: a check's number of No and its runner — what the machine's feed says in its row. */
  check?: { no: number; who: string | null };
}

export interface HistoryInput {
  /** The asset and, with "Include its parts", its children and their children. */
  assetIds: ReadonlySet<string>;
  /** Every state of an entity in the replica's view (soft-deleted and retracted ones too). */
  states: (entity: string) => readonly EntityState[];
  /** Now, for ongoing things. */
  now: number;
}

export interface HistorySource {
  id: string;
  build(input: HistoryInput): HistoryItem[];
}

function str(state: EntityState, key: string): string | null {
  const v = state.fields[key];
  return typeof v === "string" ? v : null;
}

function num(state: EntityState, key: string): number | null {
  const v = state.fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Live editable records of `entity` on one of the assets (`asset_id`). */
function onAssets(input: HistoryInput, entity: string): EditableState[] {
  const out: EditableState[] = [];
  for (const s of input.states(entity)) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    const asset = str(s, "asset_id");
    if (asset && input.assetIds.has(asset)) out.push(s);
  }
  return out;
}

function liveRows(input: HistoryInput, entity: string): AppendRow[] {
  const out: AppendRow[] = [];
  for (const s of input.states(entity)) {
    if (s.cls === "row" && s.retracted_by === null) out.push(s);
  }
  return out;
}

/** `WO-12 · Belt slipping`, or the title alone while the number is pending. */
function numbered(state: EditableState): string {
  const number = str(state, "number");
  const title = str(state, "title") ?? "";
  return number ? `${number} · ${title}` : title;
}

/** Whether a work order is a quick fix (contracts §166.1): a repair recorded finished, in one go. */
function isQuickFix(wo: EntityState): boolean {
  return wo.fields.quick_fix === true || wo.fields.quick_fix === 1;
}

/**
 * The labour of each quick fix among `orders`: the live minutes summed, and who did the work —
 * the one who closed it, else its assignee, else the first labour row's person. A name the replica
 * lacks is null (an operator holds no colleague's person row).
 */
function quickFixLabour(
  input: HistoryInput,
  orders: readonly EditableState[],
): Map<string, { minutes: number | null; by: string | null }> {
  const out = new Map<string, { minutes: number | null; by: string | null }>();
  const quick = new Map(orders.filter(isQuickFix).map((wo) => [wo.entity_id, wo]));
  if (quick.size === 0) return out;
  const names = namesOf(input.states("person"));
  const sums = new Map<string, { minutes: number; person: string | null }>();
  for (const row of liveRows(input, "labor_entry")) {
    const woId = str(row, "work_order_id");
    const minutes = num(row, "minutes");
    if (!woId || !quick.has(woId) || row.fields.retracts != null || minutes === null) continue;
    const sum = sums.get(woId) ?? { minutes: 0, person: str(row, "person_id") };
    sum.minutes += minutes;
    sums.set(woId, sum);
  }
  for (const [id, wo] of quick) {
    const sum = sums.get(id);
    const person = str(wo, "closed_by") ?? str(wo, "assignee_id") ?? sum?.person ?? null;
    out.set(id, {
      minutes: sum ? sum.minutes : null,
      by: person ? (names.get(person) ?? null) : null,
    });
  }
  return out;
}

/**
 * Work orders on the asset: created; done or closed (cause and action on the latest). A quick fix
 * (contracts §167.2) is one line, **Quick fix**, with its minutes and who — it is born done, so
 * «created» and «done» would be the same minute twice.
 */
export const workOrderSource: HistorySource = {
  id: "work_orders",
  build(input) {
    const items: HistoryItem[] = [];
    const orders = onAssets(input, "work_order");
    if (orders.length === 0) return items;
    const byId = new Map(orders.map((wo) => [wo.entity_id, wo]));
    const labour = quickFixLabour(input, orders);
    const closings = new Map<string, AppendRow[]>();
    for (const row of liveRows(input, "wo_status_transition")) {
      const woId = str(row, "work_order_id");
      const to = row.fields.to_status;
      if (!woId || !byId.has(woId) || (to !== "done" && to !== "closed")) continue;
      const list = closings.get(woId) ?? [];
      list.push(row);
      closings.set(woId, list);
    }
    for (const wo of orders) {
      const base = {
        group: "work" as const,
        entity: "work_order",
        entity_id: wo.entity_id,
        asset_id: str(wo, "asset_id") ?? "",
        title: numbered(wo),
        href: `/work-orders/${wo.entity_id}`,
      };
      const created = num(wo, "created_at");
      const fix = labour.get(wo.entity_id);
      if (fix) {
        const at = num(wo, "closed_at") ?? created;
        if (at === null) continue;
        const detail = [fix.minutes !== null ? formatDuration(fix.minutes * 60_000) : null, fix.by]
          .filter(Boolean)
          .join(" · ");
        const item: HistoryItem = { ...base, at, kind: "quick_fix", label: msg`Quick fix`, fix };
        if (detail) item.detail = detail;
        items.push(item);
        continue;
      }
      if (created !== null) {
        items.push({ ...base, at: created, kind: "wo_created", label: msg`Work order created` });
      }
      const outcome = [str(wo, "cause"), str(wo, "action")].filter(Boolean).join(" · ");
      const rows = (closings.get(wo.entity_id) ?? [])
        .map((row) => ({ row, at: num(row, "at") }))
        .filter((r): r is { row: AppendRow; at: number } => r.at !== null)
        .sort((a, b) => a.at - b.at);
      rows.forEach(({ row, at }, i) => {
        const done = row.fields.to_status === "done";
        const item: HistoryItem = {
          ...base,
          at,
          kind: done ? "wo_done" : "wo_closed",
          label: done ? msg`Work order done` : msg`Work order closed`,
        };
        if (i === rows.length - 1 && outcome) item.detail = outcome;
        items.push(item);
      });
      // No transition in the replica (retention pruned it): the close-out fields still tell.
      const status = wo.fields.status;
      const closedAt = num(wo, "closed_at");
      if (rows.length === 0 && closedAt !== null && (status === "done" || status === "closed")) {
        const item: HistoryItem = {
          ...base,
          at: closedAt,
          kind: status === "done" ? "wo_done" : "wo_closed",
          label: status === "done" ? msg`Work order done` : msg`Work order closed`,
        };
        if (outcome) item.detail = outcome;
        items.push(item);
      }
    }
    return items;
  },
};

/**
 * An operator's checks of the machine (contracts §170.5): one line **Check** per live check — the
 * procedure's title linking to the check's page, «Olga · 1 No» / «Olga · all Yes» as its detail.
 * Group `work`. A check that was retracted is no line, by either sign of it (`retractedCheckIds`:
 * a node opened on a database that missed the target's `retracted_by` still sees the retract row).
 * **A washdown run** (contracts §172.3) is the line **Washdown done** instead, with the same detail
 * («Wes · 1 No») and the run's page; `washdownSource` passes over the comment that came with it.
 */
export const inspectionSource: HistorySource = {
  id: "inspections",
  build(input) {
    const items: HistoryItem[] = [];
    const states = input.states("inspection");
    if (states.length === 0) return items;
    const retracted = retractedCheckIds(states);
    const names = namesOf(input.states("person"));
    for (const row of states) {
      if (row.cls !== "row" || row.fields.retracts != null || isRetractedCheck(row, retracted)) {
        continue;
      }
      const asset = str(row, "asset_id");
      const at = num(row, "at");
      if (!asset || !input.assetIds.has(asset) || at === null) continue;
      const no = noCountOf(row);
      const who = runnerName(runnerOf(row), names);
      const run = isWashdownRun(row.fields);
      items.push({
        at,
        kind: run ? "washdown" : "check",
        group: "work",
        label: run ? msg`Washdown done` : msg`Check`,
        entity: "inspection",
        entity_id: row.entity_id,
        asset_id: asset,
        title: str(row, "title") ?? "",
        detail:
          no === 0
            ? who
              ? msg`${who} · all Yes`
              : msg`all Yes`
            : who
              ? msg`${who} · ${no} No`
              : msg`${no} No`,
        href: checkPagePath(row.entity_id),
        check: { no, who },
      });
    }
    return items;
  },
};

/** A run and its comment are one washdown when the same person wrote them within this long (contracts §172.3). */
export const WASHDOWN_MERGE_MS = 60_000;

/**
 * **Washdown done** on the machine (contracts §171.4): one line per live `washdown` comment — the
 * operator's record that the equipment was washed — with the name as its detail. Group `work`.
 * `notesSource` passes over these comments. **One line per washdown** (contracts §172.3): a comment
 * by the same person 0–60 s after a live run of the machine is the run's own (Done writes the run at
 * T and the comment at T + 1 ms), and the run's line (`inspectionSource`) stands for both; a comment
 * with no run — an older build's, a machine with no list, a retracted run — stays this line.
 */
export const washdownSource: HistorySource = {
  id: "washdowns",
  build(input) {
    const all = liveWashdowns(input.states("comment"), (id) => input.assetIds.has(id));
    if (all.length === 0) return [];
    const runs = liveRuns(input.states("inspection")).map((run) => ({
      asset: str(run, "asset_id"),
      at: num(run, "at"),
      by: runnerOf(run).by,
    }));
    const rows =
      runs.length === 0
        ? all
        : all.filter((comment) => {
            const at = Number(comment.fields.at);
            const by = runnerOf(comment).by;
            return !runs.some(
              (run) =>
                run.asset === str(comment, "entity_id") &&
                run.by === by &&
                run.at !== null &&
                at - run.at >= 0 &&
                at - run.at <= WASHDOWN_MERGE_MS,
            );
          });
    if (rows.length === 0) return [];
    const names = namesOf(input.states("person"));
    return rows.map((row) => {
      const item: HistoryItem = {
        at: Number(row.fields.at),
        kind: "washdown",
        group: "work",
        label: msg`Washdown done`,
        entity: "comment",
        entity_id: row.entity_id,
        asset_id: str(row, "entity_id") ?? "",
        title: "",
      };
      const who = seenName(row, names);
      if (who) item.detail = who;
      return item;
    });
  },
};

/** The `seen` and `fixed` comments of the replica (contracts §166.1): all the answer helpers read. */
export function answerComments(input: HistoryInput): EntityState[] {
  return input
    .states("comment")
    .filter((c) => c.cls === "row" && (c.fields.kind === "seen" || c.fields.kind === "fixed"));
}

/**
 * Requests about the asset: reported; accepted, merged or rejected. A remark (contracts §165, §167.2)
 * reads **Remark** in the Remarks chip; its accepted line is left out when a live `fixed` comment
 * (the mechanic's «Fixed by Tom») tells the same minute.
 */
export const requestSource: HistorySource = {
  id: "requests",
  build(input) {
    const items: HistoryItem[] = [];
    const requests = onAssets(input, "request");
    const comments = requests.some((r) => isRemark(r.fields)) ? answerComments(input) : [];
    for (const req of requests) {
      const remark = isRemark(req.fields);
      const base = {
        group: remark ? ("remarks" as const) : ("requests" as const),
        entity: "request",
        entity_id: req.entity_id,
        asset_id: str(req, "asset_id") ?? "",
        title: numbered(req),
        href: `/requests/${req.entity_id}`,
      };
      const created = num(req, "created_at");
      if (created !== null) {
        items.push({
          ...base,
          at: created,
          kind: remark ? "remark_created" : "request_created",
          label: remark ? msg`Remark` : msg`Problem reported`,
        });
      }
      const triaged = num(req, "triaged_at");
      const status = req.fields.status;
      if (triaged === null) continue;
      if (status === "accepted") {
        if (remark && liveFixedRows(comments, req.entity_id).length > 0) continue;
        items.push({
          ...base,
          at: triaged,
          kind: remark ? "remark_accepted" : "request_accepted",
          label: remark ? msg`Remark accepted` : msg`Request accepted`,
        });
      } else if (status === "merged") {
        items.push({
          ...base,
          at: triaged,
          kind: remark ? "remark_merged" : "request_merged",
          label: remark ? msg`Remark merged` : msg`Request merged`,
        });
      } else if (status === "rejected") {
        const item: HistoryItem = {
          ...base,
          at: triaged,
          kind: remark ? "remark_rejected" : "request_rejected",
          label: remark ? msg`Remark rejected` : msg`Request rejected`,
        };
        const reason = str(req, "reject_reason");
        if (reason) item.detail = reason;
        items.push(item);
      }
    }
    return items;
  },
};

/**
 * The mechanic's answers to the asset's remarks (contracts §166.1, §167.2): each mechanic's first
 * live `seen` comment («Seen by Tom») and every `fixed` one («Fixed by Tom», the line as detail).
 * They are comments of the remark, shown in the Remarks chip with the remark's number and words.
 */
export const remarkAnswerSource: HistorySource = {
  id: "remark_answers",
  build(input) {
    const items: HistoryItem[] = [];
    const remarks = onAssets(input, "request").filter((r) => isRemark(r.fields));
    const comments = remarks.length > 0 ? answerComments(input) : [];
    if (comments.length === 0) return items;
    const names = namesOf(input.states("person"));
    for (const remark of remarks) {
      const base = {
        group: "remarks" as const,
        entity: "comment",
        asset_id: str(remark, "asset_id") ?? "",
        title: numbered(remark),
        href: `/requests/${remark.entity_id}`,
      };
      for (const row of firstSeenRows(comments, remark.entity_id)) {
        const at = num(row, "at");
        if (at === null) continue;
        const name = seenName(row, names);
        items.push({
          ...base,
          at,
          entity_id: row.entity_id,
          kind: "remark_seen",
          label: name ? msg`Seen by ${name}` : msg`Seen`,
        });
      }
      for (const row of liveFixedRows(comments, remark.entity_id)) {
        const at = num(row, "at");
        if (at === null) continue;
        const name = seenName(row, names);
        const item: HistoryItem = {
          ...base,
          at,
          entity_id: row.entity_id,
          kind: "remark_fixed",
          label: name ? msg`Fixed by ${name}` : msg`Fixed`,
        };
        const line = str(row, "body")?.trim();
        if (line) item.detail = line;
        items.push(item);
      }
    }
    return items;
  },
};

/** Downtime of the asset: stopped (with the reason), running again (with the duration). */
export const downtimeSource: HistorySource = {
  id: "downtime",
  build(input) {
    const items: HistoryItem[] = [];
    const numbers = new Map<string, string>();
    for (const entity of ["work_order", "request"]) {
      for (const s of input.states(entity)) {
        const n = str(s, "number");
        if (n) numbers.set(s.entity_id, n);
      }
    }
    // Contracts §86: a configurable reason's label (deleted ones too — the words of history).
    const defLabels = new Map<string, string>();
    for (const s of input.states("downtime_reason_def")) {
      const label = str(s, "label")?.trim();
      if (label) defLabels.set(s.entity_id, label);
    }
    for (const state of onAssets(input, "downtime_event")) {
      const e = downtimeFromFields(state.entity_id, state.fields);
      const ownReason =
        e.reason === "other" && e.reason_def_id ? defLabels.get(e.reason_def_id) : undefined;
      // Without a note the stop reads as the work order or request it is linked to.
      const linked =
        (e.work_order_id ? numbers.get(e.work_order_id) : undefined) ??
        (e.request_id ? numbers.get(e.request_id) : undefined);
      const base = {
        group: "downtime" as const,
        entity: "downtime_event",
        entity_id: e.id,
        asset_id: e.asset_id,
        title: e.note ?? linked ?? "",
      };
      const href = e.work_order_id
        ? `/work-orders/${e.work_order_id}`
        : e.request_id
          ? `/requests/${e.request_id}`
          : undefined;
      const started: HistoryItem = {
        ...base,
        at: e.started_at,
        kind: "downtime_started",
        label: msg`Machine stopped`,
        detail: ownReason ?? DOWNTIME_REASON_LABELS[e.reason],
      };
      if (href) started.href = href;
      items.push(started);
      if (e.ended_at !== null) {
        const ended: HistoryItem = {
          ...base,
          at: e.ended_at,
          kind: "downtime_ended",
          label: msg`Machine running again`,
          detail: formatDuration(durationMs(e, input.now)),
        };
        if (href) ended.href = href;
        items.push(ended);
      }
    }
    return items;
  },
};

/** Comments and files on the asset itself. */
export const notesSource: HistorySource = {
  id: "notes",
  build(input) {
    const items: HistoryItem[] = [];
    for (const row of liveRows(input, "comment")) {
      const asset = str(row, "entity_id");
      const at = num(row, "at");
      if (row.fields.entity !== "asset" || !asset || !input.assetIds.has(asset) || at === null) {
        continue;
      }
      // Contracts §171.4: a washdown is its own line (`washdownSource`), not a comment.
      if (row.fields.kind === "washdown") continue;
      items.push({
        at,
        kind: "comment",
        group: "notes",
        label: msg`Comment`,
        entity: "comment",
        entity_id: row.entity_id,
        asset_id: asset,
        title: str(row, "body") ?? "",
      });
    }
    for (const row of liveRows(input, "attachment_link")) {
      const asset = str(row, "entity_id");
      const at = num(row, "at");
      if (row.fields.entity !== "asset" || !asset || !input.assetIds.has(asset) || at === null) {
        continue;
      }
      const photo = row.fields.kind === "photo";
      // Contracts §161.1: a voice note is its own line, not «File added».
      const voice = row.fields.kind === "audio";
      items.push({
        at,
        kind: photo ? "photo" : voice ? "voice" : "file",
        group: "notes",
        label: photo ? msg`Photo added` : voice ? msg`Voice note added` : msg`File added`,
        entity: "attachment_link",
        entity_id: row.entity_id,
        asset_id: asset,
        title: "",
      });
    }
    return items;
  },
};

/**
 * Documents on the asset (contracts §27), with the notes and files: a document linked to it
 * (pinned ones say so), and the revisions of a linked document uploaded after it was linked — the
 * file that came with the link is the link itself. A document linked to the machine and to one of
 * its parts shows its revisions once, on the asset it was linked to first. Deleted documents and
 * unlinked ones are left out.
 */
export const documentSource: HistorySource = {
  id: "documents",
  build(input) {
    const items: HistoryItem[] = [];
    const titles = new Map<string, string>();
    for (const s of input.states("document")) {
      if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
      if (s.fields.access_class === "restricted") continue;
      titles.set(s.entity_id, str(s, "title") ?? "");
    }
    /** Document id → the asset it was linked to first, and when. */
    const linked = new Map<string, { asset_id: string; at: number }>();
    for (const link of input.states("document_link")) {
      if (link.cls !== "editable" || link.fields.deleted_at != null) continue;
      const asset = str(link, "entity_id");
      const docId = str(link, "document_id");
      const at = num(link, "created_at");
      if (link.fields.entity !== "asset" || !asset || !input.assetIds.has(asset)) continue;
      if (!docId || !titles.has(docId) || at === null) continue;
      const item: HistoryItem = {
        at,
        kind: "document_linked",
        group: "notes",
        label: msg`Document linked`,
        entity: "document_link",
        entity_id: link.entity_id,
        asset_id: asset,
        title: titles.get(docId) ?? "",
        href: `/documents/${docId}`,
      };
      if (link.fields.pinned === true) item.detail = msg`Pinned: kept on every device offline`;
      items.push(item);
      const first = linked.get(docId);
      if (!first || at < first.at) linked.set(docId, { asset_id: asset, at });
    }
    for (const rev of liveRows(input, "document_revision")) {
      const docId = str(rev, "document_id");
      const at = num(rev, "at");
      const since = docId ? linked.get(docId) : undefined;
      if (!docId || !since || at === null || at <= since.at) continue;
      items.push({
        at,
        kind: "document_revision",
        group: "notes",
        label: msg`New document revision`,
        entity: "document_revision",
        entity_id: rev.entity_id,
        asset_id: since.asset_id,
        title: titles.get(docId) ?? "",
        detail: str(rev, "label") ?? str(rev, "file_name") ?? "",
        href: `/documents/${docId}`,
      });
    }
    return items;
  },
};

/** Every source of the asset history; a new one is one more entry here. */
export const historySources: HistorySource[] = [
  workOrderSource,
  requestSource,
  remarkAnswerSource,
  inspectionSource,
  washdownSource,
  downtimeSource,
  notesSource,
  documentSource,
];

/** Newest first; ties in a fixed order so the list never jumps. */
export function compareHistory(a: HistoryItem, b: HistoryItem): number {
  if (a.at !== b.at) return b.at - a.at;
  const ka = `${a.entity}/${a.entity_id}/${a.kind}`;
  const kb = `${b.entity}/${b.entity_id}/${b.kind}`;
  return ka < kb ? 1 : ka > kb ? -1 : 0;
}

/** Every source's items, merged newest first. */
export function buildAssetHistory(
  input: HistoryInput,
  sources: readonly HistorySource[] = historySources,
): HistoryItem[] {
  return sources.flatMap((s) => s.build(input)).sort(compareHistory);
}

export function filterHistory(items: readonly HistoryItem[], filter: HistoryFilter): HistoryItem[] {
  return filter === "all" ? [...items] : items.filter((i) => i.group === filter);
}

/** How many a filter would show, per chip. */
export function countHistory(items: readonly HistoryItem[]): Record<HistoryFilter, number> {
  const counts: Record<HistoryFilter, number> = {
    all: items.length,
    work: 0,
    requests: 0,
    remarks: 0,
    downtime: 0,
    notes: 0,
  };
  for (const i of items) counts[i.group] += 1;
  return counts;
}

/**
 * The assets whose history the page shows: the asset alone, or with its parts (children and
 * their children, cycle-safe) when `includeParts`.
 */
export function historyAssetIds(
  assetId: string,
  assets: Iterable<{ id: string; parent_id: string | null }>,
  includeParts: boolean,
): Set<string> {
  const ids = includeParts ? descendantsOf(assetId, assets) : new Set<string>();
  ids.add(assetId);
  return ids;
}

/** The first page shows 20 items; Show more adds 50. */
export const HISTORY_FIRST_PAGE = 20;
export const HISTORY_PAGE = 50;
