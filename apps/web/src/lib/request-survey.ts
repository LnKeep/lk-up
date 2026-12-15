// The requester's «did it help?» survey on the device (contracts §107). Pure functions first —
// whether a request asks its reporter now (`surveyAsk`), the answer's write (`answerWrite`), the
// follow-up of a work order (`followUpOf`) and the Reports block (`surveyStats`, `surveyTables`) —
// then the hooks that bind them to the replica. The replica holds only the answers the person may
// read (their own; a site's managers and admins every answer of it), so a technician's Reports
// page, which they never open anyway, would hold nothing to rank them by.

import { isRemark, surveyEnabled } from "@lkup/schema";
import type { ReportTable } from "@lkup/schema/report-data";
import {
  type EditableState,
  type EntityState,
  type LocalWrite,
  SURVEY_WO_STATUSES,
  type SurveyAnswer,
  surveyAnswers,
} from "@lkup/sync";
import { useMemo } from "react";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";
import { useOrgSettings } from "./custom-fields.tsx";
import { inPeriod, type Period } from "./reports.ts";

/** The (request, work order) pair a reporter is asked about. */
export interface SurveyPair {
  request_id: string;
  work_order_id: string;
  site_id: string;
}

function live(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

/**
 * The pair a request is open for (contracts §107.3), or null: the request is live and `accepted`,
 * its work order live and `done` or `closed`. A reporter who does not read the work order (an
 * operator who is not on it) has its `wo_done` notice instead (`doneNotice`): the server's
 * `survey_not_open` still judges the answer. Whether it was answered is `answerOf`'s.
 */
export function surveyPairOf(
  request: EditableState | undefined,
  workOrderOf: (id: string) => EntityState | undefined,
  doneNotice: (requestId: string, workOrderId: string) => boolean = () => false,
): SurveyPair | null {
  if (!live(request) || request.fields.status !== "accepted") return null;
  const woId = fieldString(request, "work_order_id");
  const siteId = fieldString(request, "site_id");
  if (!woId || !siteId) return null;
  const pair = { request_id: request.entity_id, work_order_id: woId, site_id: siteId };
  const wo = workOrderOf(woId);
  if (wo === undefined) return doneNotice(request.entity_id, woId) ? pair : null;
  if (!live(wo)) return null;
  const status = fieldString(wo, "status") ?? "open";
  return (SURVEY_WO_STATUSES as readonly string[]).includes(status) ? pair : null;
}

/**
 * Whether the person's notifications hold a `wo_done` about the request (or its work order): how
 * a reporter who does not read the work order knows it is done.
 */
export function hasDoneNotice(
  notifications: readonly EditableState[],
  requestId: string,
  workOrderId: string,
): boolean {
  return notifications.some((n) => {
    if (n.fields.kind !== "wo_done") return false;
    const entity = fieldString(n, "entity");
    const id = fieldString(n, "entity_id");
    return (
      (entity === "request" && id === requestId) || (entity === "work_order" && id === workOrderId)
    );
  });
}

/** The live answer of a pair, or null. */
export function answerOf(
  answers: readonly SurveyAnswer[],
  pair: Pick<SurveyPair, "request_id" | "work_order_id">,
): SurveyAnswer | null {
  return (
    answers.find(
      (a) => a.request_id === pair.request_id && a.work_order_id === pair.work_order_id,
    ) ?? null
  );
}

/**
 * Whether `personId` is asked about this request now (contracts §107.3): the survey is on, the
 * person reported it, the pair is open and not answered. Never for a **remark** (contracts §166.7):
 * an operator's few words are answered by the mechanic's «Seen», «Fixed» or a work order made from
 * them, and the writer is told when that work order is done — no «Did it help?» card under it.
 */
export function surveyAsk(
  request: EditableState | undefined,
  workOrderOf: (id: string) => EntityState | undefined,
  answers: readonly SurveyAnswer[],
  personId: string | null,
  on: boolean,
  doneNotice?: (requestId: string, workOrderId: string) => boolean,
): SurveyPair | null {
  if (!on || !personId || !request || fieldString(request, "reporter_id") !== personId) {
    return null;
  }
  if (isRemark(request.fields)) return null;
  const pair = surveyPairOf(request, workOrderOf, doneNotice);
  return pair && !answerOf(answers, pair) ? pair : null;
}

/** The longest note (contracts §107.1). */
export const SURVEY_NOTE_MAX = 2000;

/** The answer as the app writes it: one `request_feedback` append, `via: app`. */
export function answerWrite(pair: SurveyPair, helped: boolean, note: string): LocalWrite {
  const text = note.trim();
  return {
    entity: "request_feedback",
    kind: "append",
    payload: {
      request_id: pair.request_id,
      work_order_id: pair.work_order_id,
      site_id: pair.site_id,
      helped,
      note: text === "" ? null : text.slice(0, SURVEY_NOTE_MAX),
      via: "app",
    },
  };
}

/** The live follow-up requests of a work order (contracts §107.5), oldest first. */
export function followUpsOf(
  requests: readonly EditableState[],
  workOrderId: string,
): EditableState[] {
  return requests
    .filter((r) => live(r) && fieldString(r, "source_work_order_id") === workOrderId)
    .sort(
      (a, b) =>
        Number(a.fields.created_at ?? 0) - Number(b.fields.created_at ?? 0) ||
        a.entity_id.localeCompare(b.entity_id),
    );
}

// ----- the Reports block (contracts §107.6) -----

/** One row of the block: a name, its answers, how many said Yes. */
export interface SurveyLine {
  key: string;
  answers: number;
  yes: number;
}

export interface SurveyStats {
  answers: number;
  yes: number;
  by_asset: SurveyLine[];
  by_technician: SurveyLine[];
  /** Answers whose work order and request name no asset / whose work order has no assignee. */
  no_asset: number;
  unassigned: number;
}

/** What the block needs of a work order. */
export interface SurveyWo {
  id: string;
  site_id: string;
  asset_id: string | null;
  assignee_id: string | null;
}

/** What the block needs of a request. */
export interface SurveyRequest {
  id: string;
  asset_id: string | null;
}

/** The key of the «Unassigned» row (no technician on the work order). */
export const UNASSIGNED = "";

function addTo(map: Map<string, SurveyLine>, key: string, yes: boolean): void {
  const line = map.get(key) ?? { key, answers: 0, yes: 0 };
  line.answers += 1;
  if (yes) line.yes += 1;
  map.set(key, line);
}

/**
 * The answers given in the period at the site (all sites with `site` empty): the share of Yes, by
 * asset (the request's, else the work order's) and by technician (the work order's assignee).
 * Rows go by the number of answers, then by key (`nameOf` sorts the page's names) — never by the
 * share, so the block is not a ranking.
 */
export function surveyStats(
  answers: readonly SurveyAnswer[],
  workOrders: readonly SurveyWo[],
  requests: readonly SurveyRequest[],
  period: Period,
  site: string,
  nameOf: (kind: "asset" | "technician", key: string) => string = (_k, key) => key,
): SurveyStats {
  const woById = new Map(workOrders.map((w) => [w.id, w]));
  const reqById = new Map(requests.map((r) => [r.id, r]));
  const byAsset = new Map<string, SurveyLine>();
  const byTech = new Map<string, SurveyLine>();
  let total = 0;
  let yes = 0;
  let noAsset = 0;
  let unassigned = 0;
  for (const a of answers) {
    if (!inPeriod(a.at, period) || (site !== "" && a.site_id !== site)) continue;
    total += 1;
    if (a.helped) yes += 1;
    const wo = woById.get(a.work_order_id);
    const asset = reqById.get(a.request_id)?.asset_id ?? wo?.asset_id ?? null;
    if (asset) addTo(byAsset, asset, a.helped);
    else noAsset += 1;
    const tech = wo?.assignee_id ?? null;
    if (!tech) unassigned += 1;
    addTo(byTech, tech ?? UNASSIGNED, a.helped);
  }
  const order = (kind: "asset" | "technician") => (x: SurveyLine, y: SurveyLine) =>
    y.answers - x.answers || nameOf(kind, x.key).localeCompare(nameOf(kind, y.key));
  return {
    answers: total,
    yes,
    by_asset: [...byAsset.values()].sort(order("asset")),
    by_technician: [...byTech.values()].sort(order("technician")),
    no_asset: noAsset,
    unassigned,
  };
}

/** `83%`: the share of Yes, whole percent; `—` without answers. */
export function shareText(line: Pick<SurveyLine, "answers" | "yes">): string {
  return line.answers === 0 ? "—" : `${Math.round((100 * line.yes) / line.answers)}%`;
}

/**
 * The block's table (and its CSV): one row per asset, then one per technician, each with what it
 * is (`kind`), the answers, the Yes and the share.
 */
export function surveyTable(
  stats: SurveyStats,
  nameOf: (kind: "asset" | "technician", key: string) => string,
  headers: { name: string; kind: string; answers: string; yes: string; share: string },
  kinds: { asset: string; technician: string },
): ReportTable {
  const row = (kind: "asset" | "technician", l: SurveyLine) => [
    nameOf(kind, l.key),
    kinds[kind],
    String(l.answers),
    String(l.yes),
    shareText(l),
  ];
  return {
    columns: [headers.name, headers.kind, headers.answers, headers.yes, headers.share],
    rows: [
      ...stats.by_asset.map((l) => row("asset", l)),
      ...stats.by_technician.map((l) => row("technician", l)),
    ],
  };
}

// ----- hooks -----

/** Every live answer the replica holds. */
export function useSurveyAnswers(): SurveyAnswer[] {
  const states = useReplica("request_feedback");
  return useMemo(() => surveyAnswers(states), [states]);
}

/** Whether the organization asks requesters (contracts §107.3; on by default). */
export function useSurveyOn(): boolean {
  return surveyEnabled(useOrgSettings());
}

/** The live work orders by id (for `surveyPairOf`). */
export function useWorkOrderLookup(): (id: string) => EditableState | undefined {
  const wos = useLive("work_order");
  return useMemo(() => {
    const byId = new Map(wos.map((w) => [w.entity_id, w]));
    return (id: string) => byId.get(id);
  }, [wos]);
}

/** Whether a `wo_done` notice of the person tells that the request's work order is done. */
export function useDoneNotice(): (requestId: string, workOrderId: string) => boolean {
  const notifications = useLive("notification");
  return useMemo(
    () => (requestId: string, workOrderId: string) =>
      hasDoneNotice(notifications, requestId, workOrderId),
    [notifications],
  );
}

/** Writes the signed-in person's answer (offline like any write). */
export function useAnswerSurvey(): (
  pair: SurveyPair,
  helped: boolean,
  note: string,
) => Promise<void> {
  const sync = useSync();
  return async (pair, helped, note) => {
    await sync.write(answerWrite(pair, helped, note));
  };
}
