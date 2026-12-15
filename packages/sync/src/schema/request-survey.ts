// The requester's «did it help?» answer (contracts §107), checked on the authority only (plan
// 5.2), and the readers the web and the server share. An answer is a `request_feedback` row, final
// (the matrix lets nobody retract it). On an append the authority refuses:
//   - `survey_not_open`: the request is not live and `accepted` into that very work order, or the
//     work order is not live and `done` or `closed`;
//   - `survey_site_mismatch`: the row's `site_id` is not the request's (the read predicate's copy);
//   - `survey_answered`: a live answer for the same (request, work order) exists already.
// A follow-up request names the work order it comes from (`source_work_order_id`, §107.5); that
// work order must be of the request's own site (`follow_up_site_mismatch`).

import type { WoStatus } from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant, StateLookup, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";

export const SURVEY_NOT_OPEN = "survey_not_open";
export const SURVEY_SITE_MISMATCH = "survey_site_mismatch";
export const SURVEY_ANSWERED = "survey_answered";
export const FOLLOW_UP_SITE_MISMATCH = "follow_up_site_mismatch";

/** The statuses of a work order whose requester may be asked (contracts §107.3). */
export const SURVEY_WO_STATUSES: readonly WoStatus[] = ["done", "closed"];

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function liveEditable(s: EntityState | undefined): s is Extract<EntityState, { cls: "editable" }> {
  return s?.cls === "editable" && s.fields.deleted_at == null;
}

/** A live fact of its own: not cancelled, and not itself a retract row. */
function liveRow(s: EntityState): s is Extract<EntityState, { cls: "row" }> {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

/** One live answer as the rule and the screens read it. */
export interface SurveyAnswer {
  id: string;
  request_id: string;
  work_order_id: string;
  site_id: string;
  helped: boolean;
  note: string | null;
  via: "app" | "email";
  /** The person in the app, the survey link's id by email. */
  by: string;
  at: number;
}

/** The live answer of a `request_feedback` state, or null (retracted, a retract row, malformed). */
export function surveyAnswerOf(s: EntityState): SurveyAnswer | null {
  if (!liveRow(s)) return null;
  const f = s.fields;
  const request_id = str(f.request_id);
  const work_order_id = str(f.work_order_id);
  const site_id = str(f.site_id);
  const by = str(f.by);
  if (!request_id || !work_order_id || !site_id || !by || typeof f.helped !== "boolean") {
    return null;
  }
  return {
    id: s.entity_id,
    request_id,
    work_order_id,
    site_id,
    helped: f.helped,
    note: str(f.note),
    via: f.via === "email" ? "email" : "app",
    by,
    at: typeof f.at === "number" ? f.at : 0,
  };
}

/** Every live answer (any order). */
export function surveyAnswers(states: Iterable<EntityState>): SurveyAnswer[] {
  const out: SurveyAnswer[] = [];
  for (const s of states) {
    const a = surveyAnswerOf(s);
    if (a) out.push(a);
  }
  return out;
}

/** The live answer for a request and its work order, or null. */
export function answerFor(
  answers: readonly SurveyAnswer[],
  requestId: string,
  workOrderId: string,
): SurveyAnswer | null {
  return answers.find((a) => a.request_id === requestId && a.work_order_id === workOrderId) ?? null;
}

/**
 * The (request, work order) pair a request is asked about (contracts §107.3), or null: the request
 * is live and `accepted`, its work order live and `done` or `closed`. Whether it was answered is
 * the caller's (`answerFor`).
 */
export function surveyPair(
  lookup: StateLookup,
  requestId: string,
): { request_id: string; work_order_id: string; site_id: string } | null {
  const request = lookup("request", requestId);
  if (!liveEditable(request) || request.fields.status !== "accepted") return null;
  const woId = str(request.fields.work_order_id);
  const siteId = str(request.fields.site_id);
  if (!woId || !siteId) return null;
  const wo = lookup("work_order", woId);
  if (!liveEditable(wo)) return null;
  const status = (str(wo.fields.status) ?? "open") as WoStatus;
  if (!SURVEY_WO_STATUSES.includes(status)) return null;
  return { request_id: requestId, work_order_id: woId, site_id: siteId };
}

/**
 * A `request_feedback` append (contracts §107.1): the request is open for this work order, the
 * site is the request's, and no live answer exists for the pair. A missing request or work order
 * is the FK invariant's.
 */
export const surveyAnswerInvariant: Invariant = ({ op, lookup, scan }) => {
  if (op.kind !== "append") return null;
  const f = entityFields(op.payload);
  if (f.retracts != null) return null;
  const requestId = str(f.request_id);
  const woId = str(f.work_order_id);
  if (!requestId || !woId) return null;
  const request = lookup("request", requestId);
  if (request?.cls === "editable" && f.site_id !== request.fields.site_id) {
    return SURVEY_SITE_MISMATCH;
  }
  const pair = surveyPair(lookup, requestId);
  if (!pair || pair.work_order_id !== woId) return SURVEY_NOT_OPEN;
  return answerFor(surveyAnswers(scan("request_feedback")), requestId, woId)
    ? SURVEY_ANSWERED
    : null;
};

/**
 * A request create or update naming `source_work_order_id` (contracts §107.5): the work order is
 * of the request's own site. A missing work order is the FK invariant's.
 */
export const followUpSiteInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const f = entityFields(op.payload);
  if (!("source_work_order_id" in f)) return null;
  const woId = str(f.source_work_order_id);
  if (!woId) return null;
  const site =
    "site_id" in f ? f.site_id : current?.cls === "editable" ? current.fields.site_id : undefined;
  const wo = lookup("work_order", woId);
  if (wo?.cls !== "editable") return null;
  return wo.fields.site_id === site ? null : FOLLOW_UP_SITE_MISMATCH;
};

/** The live follow-up requests of a work order (contracts §107.5), oldest first. */
export function followUpRequestsOf(scan: StateScan, workOrderId: string): string[] {
  const out: Array<{ id: string; at: number }> = [];
  for (const s of scan("request")) {
    if (!liveEditable(s) || s.fields.source_work_order_id !== workOrderId) continue;
    const at = s.fields.created_at;
    out.push({ id: s.entity_id, at: typeof at === "number" ? at : 0 });
  }
  return out.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).map((r) => r.id);
}
