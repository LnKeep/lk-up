import { z } from "zod";
import { type request, type request_feedback, SURVEY_VIA } from "../tables/requests.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  LongText,
  ShortText,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";
import { PrioritySchema, RequestKindSchema, RequestStatusSchema } from "./enums.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// request (contracts §22) ------------------------------------------------------------------

const requestFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    asset_id: UlidSchema.nullable().optional(),
    location_id: UlidSchema.nullable().optional(),
    title: ShortText,
    description: LongText.nullable().optional(),
    priority: PrioritySchema.default("medium"),
    status: RequestStatusSchema.default("new"),
    reporter_id: UlidSchema.nullable().optional(),
    reporter_name: ShortText.nullable().optional(),
    reporter_contact: ShortText.nullable().optional(),
    work_order_id: UlidSchema.nullable().optional(),
    merged_into_id: UlidSchema.nullable().optional(),
    reject_reason: z.string().trim().min(1).max(2_000).nullable().optional(),
    category_id: UlidSchema.nullable().optional(),
    triaged_by: UlidSchema.nullable().optional(),
    triaged_at: UnixMsSchema.nullable().optional(),
    /** Contracts §107.5: the work order a follow-up request comes from (a triage field). */
    source_work_order_id: UlidSchema.nullable().optional(),
    /** Contracts §165: `remark` is an operator's note to the mechanics; set at the create only. */
    kind: RequestKindSchema.default("request"),
    /** Contracts §165: a remark kept from managers and viewers; `true` only with `kind: "remark"`. */
    floor_only: z.boolean().default(false),
  })
  .strict();

type TriageShape = {
  status?: string;
  work_order_id?: string | null;
  merged_into_id?: string | null;
  reject_reason?: string | null;
};

/**
 * What a triage decision must carry with it, in the same payload as the status (like
 * `hold_reason` with `on_hold`): accepted → the work order, merged → the other request,
 * rejected → a reason.
 */
function triageIssue(v: TriageShape): { message: string; path: string[] } | null {
  if (v.status === "accepted" && v.work_order_id == null) {
    return {
      message: "work_order_id is required when status is accepted",
      path: ["work_order_id"],
    };
  }
  if (v.status === "merged" && v.merged_into_id == null) {
    return {
      message: "merged_into_id is required when status is merged",
      path: ["merged_into_id"],
    };
  }
  if (v.status === "rejected" && v.reject_reason == null) {
    return {
      message: "reject_reason is required when status is rejected",
      path: ["reject_reason"],
    };
  }
  return null;
}

function refineTriage(v: TriageShape, ctx: z.RefinementCtx): void {
  const issue = triageIssue(v);
  if (issue) ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
}

/** Contracts §165.1: «floor only» belongs to a remark; a request has no such mark. */
function refineRemark(v: { kind?: string; floor_only?: boolean }, ctx: z.RefinementCtx): void {
  if (v.floor_only === true && v.kind !== "remark") {
    ctx.addIssue({
      code: "custom",
      message: "floor_only is only for a remark",
      path: ["floor_only"],
    });
  }
}

/** Create payload. `number` is never in a payload: the authority assigns it (plan 5.2). */
export const RequestInsertSchema = requestFields
  .superRefine(refineTriage)
  .superRefine(refineRemark);
/**
 * Contracts §165.1: `kind` and `floor_only` are set once — an update naming either is an invalid
 * payload (the schema is strict), so no device ever holds a remark that turns floor-only later.
 */
export const RequestUpdateSchema = updateOf(requestFields.omit({ kind: true, floor_only: true }))
  .strict()
  .superRefine(refineTriage);
export type RequestInsert = z.infer<typeof RequestInsertSchema>;
export type RequestUpdate = z.infer<typeof RequestUpdateSchema>;
type RequestRow = typeof request.$inferInsert;
type _RequestOk = Assert<Extends<RequestInsert, RequestRow>>;
type _RequestKeys = Assert<SameKeys<RequestInsert, Omit<RequestRow, SyncColumns | "number">>>;

/**
 * Fields the reporter may change on their own request while it is `new` (permissions): what is
 * wrong and where, not its fate.
 */
export const REPORTER_REQUEST_FIELDS = [
  "title",
  "description",
  "asset_id",
  "location_id",
  "priority",
  // Contracts §65.3: what kind of problem it is.
  "category_id",
  "updated_at",
] as const;

/** Contracts §165.3: the longest text of a remark (its `description`; the first line is its `title`). */
export const REMARK_TEXT_MAX = 2_000;

/**
 * Contracts §165.3: what the reporter of a remark may change while it is `new` — what and where,
 * no priority, no category.
 */
export const REPORTER_REMARK_FIELDS = [
  "title",
  "description",
  "asset_id",
  "location_id",
  "updated_at",
] as const;

/**
 * Contracts §165.3: a technician's answer to a remark (room for the answers of Next I.2): the
 * status with what a decision carries (`REQUEST_TRANSITIONS`, `triageIssue`) and its stamp.
 */
export const REMARK_ANSWER_FIELDS = [
  "status",
  "work_order_id",
  "merged_into_id",
  "reject_reason",
  "triaged_by",
  "triaged_at",
  "updated_at",
] as const;

/**
 * Contracts §168.3: what a technician may write on a plain `new` request when they **Take** it —
 * accept it into a work order assigned to themselves: the status, the work order, the stamp of who
 * and when, and `updated_at`. Reject, Merge and every other field stay the manager's.
 */
export const REQUEST_TAKE_FIELDS = [
  "status",
  "work_order_id",
  "triaged_by",
  "triaged_at",
  "updated_at",
] as const;

/** Triage fields: set by a manager (or the server) only, never by a reporter's create. */
export const REQUEST_TRIAGE_FIELDS = [
  "status",
  "work_order_id",
  "merged_into_id",
  "reject_reason",
  "triaged_by",
  "triaged_at",
  // Contracts §107.5: a follow-up's work order is the server's (or a manager's).
  "source_work_order_id",
] as const;

// request_feedback (contracts §107.1) --------------------------------------------------------

/** The longest note of an answer (contracts §107.1). */
export const SURVEY_NOTE_MAX = 2_000;

export const SurveyViaSchema = z.enum(SURVEY_VIA);
export type SurveyVia = z.infer<typeof SurveyViaSchema>;

const requestFeedbackFields = z.object({
  ...appendBase,
  request_id: UlidSchema,
  work_order_id: UlidSchema,
  /** The request's site (the authority's `survey_site_mismatch`). */
  site_id: UlidSchema,
  helped: z.boolean(),
  note: z.string().trim().min(1).max(SURVEY_NOTE_MAX).nullable().optional(),
  via: SurveyViaSchema,
});
const requestFeedbackPair = appendPair(requestFeedbackFields);
export const RequestFeedbackAppendSchema = requestFeedbackPair.append;
export const RequestFeedbackRetractSchema = requestFeedbackPair.retract;
export type RequestFeedbackAppend = z.infer<typeof RequestFeedbackAppendSchema>;
type RequestFeedbackRow = typeof request_feedback.$inferInsert;
type _RfOk = Assert<Extends<RequestFeedbackAppend, RequestFeedbackRow>>;
type _RfKeys = Assert<SameKeys<RequestFeedbackAppend, RequestFeedbackRow>>;
