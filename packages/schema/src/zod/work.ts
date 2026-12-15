import { z } from "zod";
import { HOLD_REASON_LABEL_MAX, type hold_reason_def } from "../tables/hold-reasons.ts";
import {
  APPROVAL_DECISIONS,
  APPROVAL_NOTE_MAX,
  type approval,
  type comment,
  EXTERNAL_REF_MAX,
  IMPORT_FILE_MAX,
  type inventory_movement,
  WO_LINK_KINDS,
  WO_TEMPLATE_CUSTOM_VALUES_MAX,
  WO_TEMPLATE_NAME_MAX,
  type wo_link,
  type wo_status_transition,
  type work_order,
  type work_order_template,
} from "../tables/work.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  JsonObjectSchema,
  LongText,
  ShortText,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";
import { CustomFieldKeySchema, CustomValueSchema } from "./custom-fields.ts";
import {
  CommentableEntitySchema,
  CommentKindSchema,
  HoldReasonSchema,
  MovementReasonSchema,
  PrioritySchema,
  WoStatusSchema,
  WoTypeSchema,
} from "./enums.ts";
import { EstimateMinSchema } from "./labor.ts";
import { RequireScanSchema } from "./scan.ts";
import { RequiredSkillIdsSchema } from "./skills.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

/** A work order names at most this many helpers (contracts §40). */
export const HELPERS_MAX = 20;

/** The five whys (contracts §55): at most five answers, each at most 500 characters. */
export const RCA_WHYS_MAX = 5;
export const RCA_TEXT_MAX = 500;

/** `work_order.rca`: `{ whys, root_cause? }` (contracts §55). */
export const RcaSchema = z
  .object({
    whys: z.array(z.string().trim().min(1).max(RCA_TEXT_MAX)).max(RCA_WHYS_MAX),
    root_cause: z.string().trim().min(1).max(RCA_TEXT_MAX).optional(),
  })
  .strict();

// work_order --------------------------------------------------------------------------------

const holdReasonRequired = {
  message: "hold_reason is required when status is on_hold",
  path: ["hold_reason"],
};

const quickFixDone = {
  message: "quick_fix is only for a work order created done",
  path: ["quick_fix"],
};

/**
 * Contracts §166.1, §166.4: a quick fix is a corrective repair with no checklist copy and no PM —
 * that is why the checklist gates and the PM's own checklist never judge it; a create born `done`
 * with a checklist, a PM or another type would skip them.
 */
const quickFixPlain = {
  message: "quick_fix is only for a corrective work order with no checklist and no PM",
  path: ["quick_fix"],
};

const workOrderFields = z
  .object({
    ...editableCreateBase,
    type: WoTypeSchema.default("corrective"),
    site_id: UlidSchema,
    asset_id: UlidSchema.nullable().optional(),
    title: ShortText,
    description: LongText.nullable().optional(),
    status: WoStatusSchema.default("open"),
    hold_reason: HoldReasonSchema.nullable().optional(),
    priority: PrioritySchema.default("medium"),
    due_at: UnixMsSchema.nullable().optional(),
    assignee_id: UlidSchema.nullable().optional(),
    /** People helping the assignee (contracts §40); never the assignee (`helper_is_assignee`). */
    helper_ids: z.array(UlidSchema).max(HELPERS_MAX).nullable().optional(),
    source_request_id: UlidSchema.nullable().optional(),
    source_pm_id: UlidSchema.nullable().optional(),
    /** The work order this one was created from (contracts §38). */
    source_work_order_id: UlidSchema.nullable().optional(),
    cause: LongText.nullable().optional(),
    action: LongText.nullable().optional(),
    closed_at: UnixMsSchema.nullable().optional(),
    closed_by: UlidSchema.nullable().optional(),
    checklist_snapshot: JsonObjectSchema.nullable().optional(),
    /** The procedure whose copy `checklist_snapshot` holds (contracts §53). */
    procedure_id: UlidSchema.nullable().optional(),
    /** A work-order category (contracts §28). */
    category_id: UlidSchema.nullable().optional(),
    /** Failure codes of the column's kind (contracts §55, `failure_code_kind`). */
    problem_code_id: UlidSchema.nullable().optional(),
    cause_code_id: UlidSchema.nullable().optional(),
    action_code_id: UlidSchema.nullable().optional(),
    /** The five whys and the root cause (contracts §55). */
    rca: RcaSchema.nullable().optional(),
    /** Minutes the work should take (contracts §64). */
    estimate_min: EstimateMinSchema.nullable().optional(),
    /** The team (contracts §69.2): a live team in scope (`team_out_of_scope`). */
    team_id: UlidSchema.nullable().optional(),
    /** The template it was made from (contracts §77.2); never changed after (`template_fixed`). */
    template_id: UlidSchema.nullable().optional(),
    /**
     * A configurable hold reason (contracts §78.5): only with `hold_reason = other`
     * (`hold_reason_def_needs_other`), in scope (`hold_reason_out_of_scope`).
     */
    hold_reason_def_id: UlidSchema.nullable().optional(),
    /** The id in the old CMMS (contracts §82); unique per site among live ones (`external_ref_taken`). */
    external_ref: z.string().trim().min(1).max(EXTERNAL_REF_MAX).nullable().optional(),
    /**
     * Contracts §166.1: a quick fix, set at the create only (`WorkOrderUpdateSchema` omits it) and
     * only on a work order born `done`; the matrix lets it through only as one's own assignment.
     */
    quick_fix: z.boolean().default(false),
    /** When the work was reported in the old CMMS (contracts §82.2). */
    reported_at: UnixMsSchema.nullable().optional(),
    /** The file it was imported from (contracts §82.2). */
    import_file: z.string().trim().min(1).max(IMPORT_FILE_MAX).nullable().optional(),
    /** Contracts §87.1: the skills the work needs; assigning without them only warns. */
    required_skill_ids: RequiredSkillIdsSchema.nullable().optional(),
    /** The label scan it asks for (contracts §89); unset = `none`; managers and up (the matrix). */
    require_scan: RequireScanSchema.optional(),
  })
  .strict();

/** Create payload. `number` is never in a payload: the authority assigns it (plan 5.2). */
export const WorkOrderInsertSchema = workOrderFields
  .refine((v) => v.status !== "on_hold" || v.hold_reason != null, holdReasonRequired)
  .refine((v) => !v.quick_fix || v.status === "done", quickFixDone)
  .refine(
    (v) =>
      !v.quick_fix ||
      (v.type === "corrective" && v.checklist_snapshot == null && v.source_pm_id == null),
    quickFixPlain,
  );
export const WorkOrderUpdateSchema = updateOf(workOrderFields.omit({ quick_fix: true }))
  .strict()
  .refine((v) => v.status !== "on_hold" || v.hold_reason != null, holdReasonRequired);
export type WorkOrderInsert = z.infer<typeof WorkOrderInsertSchema>;
export type WorkOrderUpdate = z.infer<typeof WorkOrderUpdateSchema>;
type WorkOrderRow = typeof work_order.$inferInsert;
type _WoOk = Assert<Extends<WorkOrderInsert, WorkOrderRow>>;
type _WoKeys = Assert<SameKeys<WorkOrderInsert, Omit<WorkOrderRow, SyncColumns | "number">>>;

// work_order_template (contracts §77) ------------------------------------------------------

export const WoTemplateNameSchema = z.string().trim().min(1).max(WO_TEMPLATE_NAME_MAX);

/** A template's custom values: a work-order field key → its value, at most 100 keys. */
export const WoTemplateCustomValuesSchema = z
  .record(CustomFieldKeySchema, CustomValueSchema)
  .refine((v) => Object.keys(v).length <= WO_TEMPLATE_CUSTOM_VALUES_MAX, {
    message: `at most ${WO_TEMPLATE_CUSTOM_VALUES_MAX} custom values`,
  });

/**
 * Create payload of a work order template. Every default is optional (null = the form keeps its
 * own); the scope rules (`template_out_of_scope`) and the unique name (`template_name_taken`) are
 * the authority's.
 */
export const WorkOrderTemplateInsertSchema = z
  .object({
    ...editableCreateBase,
    /** Null = the whole organization (contracts §68.3). */
    site_id: UlidSchema.nullable().optional(),
    name: WoTemplateNameSchema,
    title: ShortText.nullable().optional(),
    description: LongText.nullable().optional(),
    type: WoTypeSchema.nullable().optional(),
    priority: PrioritySchema.nullable().optional(),
    category_id: UlidSchema.nullable().optional(),
    procedure_id: UlidSchema.nullable().optional(),
    estimate_min: EstimateMinSchema.nullable().optional(),
    team_id: UlidSchema.nullable().optional(),
    /** Only on a site's template (`template_out_of_scope`). */
    asset_id: UlidSchema.nullable().optional(),
    custom_values: WoTemplateCustomValuesSchema.nullable().optional(),
    /** Contracts §96.4: the scan a work order made from it asks for; null = the form's default. */
    require_scan: RequireScanSchema.nullable().optional(),
  })
  .strict();
export const WorkOrderTemplateUpdateSchema = updateOf(WorkOrderTemplateInsertSchema).strict();
export type WorkOrderTemplateInsert = z.infer<typeof WorkOrderTemplateInsertSchema>;
export type WorkOrderTemplateUpdate = z.infer<typeof WorkOrderTemplateUpdateSchema>;
type WoTemplateRow = typeof work_order_template.$inferInsert;
type _WoTemplateOk = Assert<Extends<WorkOrderTemplateInsert, WoTemplateRow>>;
type _WoTemplateKeys = Assert<SameKeys<WorkOrderTemplateInsert, Omit<WoTemplateRow, SyncColumns>>>;

/**
 * Fields an operator may change on a work order assigned to them, or one they help on
 * (contracts §40: a helper moves the status, writes cause and action and answers the checklist
 * like the assignee; permissions). Never the checklist itself (contracts §53, decision 4): the
 * answers are `checklist_result` rows.
 * Contracts §55: the three failure codes go with cause and action.
 */
export const OPERATOR_WO_FIELDS = [
  "status",
  "hold_reason",
  // Contracts §78.5: the configurable hold reason goes with the built-in one.
  "hold_reason_def_id",
  "cause",
  "action",
  "problem_code_id",
  "cause_code_id",
  "action_code_id",
  "closed_at",
  "closed_by",
  "updated_at",
] as const;

/**
 * The fields of imported history (contracts §82): written only by a manager and up at the work
 * order's site (the matrix), never by the forms.
 */
export const WO_IMPORT_FIELDS = ["external_ref", "reported_at", "import_file"] as const;

// wo_status_transition ----------------------------------------------------------------------

const transitionFields = z.object({
  ...appendBase,
  work_order_id: UlidSchema,
  from_status: WoStatusSchema,
  to_status: WoStatusSchema,
  reason: ShortText.nullable().optional(),
  /** Contracts §112: the hold reason of the plant's own (`hold_reason_def`) a hold names. */
  reason_def_id: UlidSchema.nullable().optional(),
});
const transitionPair = appendPair(transitionFields);
const holdReasonOnTransition = (v: { to_status: string; reason?: string | null }) =>
  v.to_status !== "on_hold" || v.reason != null;
const holdReasonMessage = {
  message: "reason is required when moving to on_hold",
  path: ["reason"],
};
export const WoStatusTransitionAppendSchema = transitionPair.append.refine(
  holdReasonOnTransition,
  holdReasonMessage,
);
export const WoStatusTransitionRetractSchema = transitionPair.retract.refine(
  holdReasonOnTransition,
  holdReasonMessage,
);
export type WoStatusTransitionAppend = z.infer<typeof WoStatusTransitionAppendSchema>;
type TransitionRow = typeof wo_status_transition.$inferInsert;
type _TrOk = Assert<Extends<WoStatusTransitionAppend, TransitionRow>>;
type _TrKeys = Assert<SameKeys<WoStatusTransitionAppend, TransitionRow>>;

// approval (contracts §78.2) ------------------------------------------------------------------

export const ApprovalDecisionSchema = z.enum(APPROVAL_DECISIONS);

const approvalFields = z.object({
  ...appendBase,
  work_order_id: UlidSchema,
  /** The work order's site (the authority's `approval_site_mismatch`). */
  site_id: UlidSchema,
  decision: ApprovalDecisionSchema,
  /** The expected cost the person saw, ≥ 0; required on `approved`. */
  amount: z.number().finite().nonnegative().nullable().optional(),
  /** ≤ 500 characters; required on `rejected`. */
  note: z.string().trim().min(1).max(APPROVAL_NOTE_MAX).nullable().optional(),
});
const approvalPair = appendPair(approvalFields);
type ApprovalShape = { decision: string; amount?: number | null; note?: string | null };
const amountOnApproved = (v: ApprovalShape) => v.decision !== "approved" || v.amount != null;
const amountMessage = { message: "amount is required when approving", path: ["amount"] };
const noteOnRejected = (v: ApprovalShape) => v.decision !== "rejected" || v.note != null;
const noteMessage = { message: "note is required when rejecting", path: ["note"] };
export const ApprovalAppendSchema = approvalPair.append
  .refine(amountOnApproved, amountMessage)
  .refine(noteOnRejected, noteMessage);
export const ApprovalRetractSchema = approvalPair.retract
  .refine(amountOnApproved, amountMessage)
  .refine(noteOnRejected, noteMessage);
export type ApprovalAppend = z.infer<typeof ApprovalAppendSchema>;
type ApprovalRow = typeof approval.$inferInsert;
type _ApOk = Assert<Extends<ApprovalAppend, ApprovalRow>>;
type _ApKeys = Assert<SameKeys<ApprovalAppend, ApprovalRow>>;

// hold_reason_def (contracts §78.5) ------------------------------------------------------------

export const HoldReasonLabelSchema = z.string().trim().min(1).max(HOLD_REASON_LABEL_MAX);

export const HoldReasonDefInsertSchema = z
  .object({
    ...editableCreateBase,
    /** Null = the whole organization (contracts §68.3). */
    site_id: UlidSchema.nullable().optional(),
    label: HoldReasonLabelSchema,
  })
  .strict();
export const HoldReasonDefUpdateSchema = updateOf(HoldReasonDefInsertSchema).strict();
export type HoldReasonDefInsert = z.infer<typeof HoldReasonDefInsertSchema>;
type HoldReasonDefRow = typeof hold_reason_def.$inferInsert;
type _HrOk = Assert<Extends<HoldReasonDefInsert, HoldReasonDefRow>>;
type _HrKeys = Assert<SameKeys<HoldReasonDefInsert, Omit<HoldReasonDefRow, SyncColumns>>>;

// wo_link (contracts §97.1) ------------------------------------------------------------------

export const WoLinkKindSchema = z.enum(WO_LINK_KINDS);
export type WoLinkKind = z.infer<typeof WoLinkKindSchema>;

const woLinkFields = z.object({
  ...appendBase,
  from_id: UlidSchema,
  to_id: UlidSchema,
  kind: WoLinkKindSchema,
  /** The `from` work order's site (the authority's `wo_link_site_mismatch`). */
  site_id: UlidSchema,
});
const woLinkPair = appendPair(woLinkFields);
export const WoLinkAppendSchema = woLinkPair.append;
export const WoLinkRetractSchema = woLinkPair.retract;
export type WoLinkAppend = z.infer<typeof WoLinkAppendSchema>;
type WoLinkRow = typeof wo_link.$inferInsert;
type _LkOk = Assert<Extends<WoLinkAppend, WoLinkRow>>;
type _LkKeys = Assert<SameKeys<WoLinkAppend, WoLinkRow>>;

// comment -----------------------------------------------------------------------------------

const commentFields = z.object({
  ...appendBase,
  entity: CommentableEntitySchema,
  entity_id: UlidSchema,
  body: z.string().trim().min(1).max(20_000),
  /** Contracts §166.1: `seen` on a remark; absent on a plain comment. The matrix places it. */
  kind: CommentKindSchema.nullable().optional(),
  /** Contracts §166.1: the author's name then, a display snapshot (never checked). */
  by_name: ShortText.nullable().optional(),
});
const commentPair = appendPair(commentFields);
export const CommentAppendSchema = commentPair.append;
export const CommentRetractSchema = commentPair.retract;
export type CommentAppend = z.infer<typeof CommentAppendSchema>;
type CommentRow = typeof comment.$inferInsert;
type _CommentOk = Assert<Extends<CommentAppend, CommentRow>>;
type _CommentKeys = Assert<SameKeys<CommentAppend, CommentRow>>;

// inventory_movement ------------------------------------------------------------------------

const movementFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  part_id: UlidSchema,
  storeroom_id: UlidSchema,
  delta: z
    .number()
    .finite()
    .refine((d) => d !== 0, "delta must not be zero"),
  reason: MovementReasonSchema,
  work_order_id: UlidSchema.nullable().optional(),
  note: ShortText.nullable().optional(),
  /** Unit cost at the time of the movement; catalogue changes never rewrite history. */
  unit_cost_at: z.number().nonnegative().nullable().optional(),
  /** Contracts §100.4: the transfer both halves share; set on a `transfer` row only. */
  transfer_id: UlidSchema.nullable().optional(),
  /** Contracts §103.6: the purchase order line a receipt is for; a `receipt` row only. */
  po_line_id: UlidSchema.nullable().optional(),
  /** Contracts §103.6: «more than ordered» seen and confirmed; only with `po_line_id`. */
  over_receipt: z.boolean().nullable().optional(),
  /** Contracts §104.5: the count session whose close wrote it; set on a `count` row only. */
  count_id: UlidSchema.nullable().optional(),
});
const movementPair = appendPair(movementFields);
type MovementSign = {
  reason: string;
  delta: number;
  transfer_id?: string | null;
  po_line_id?: string | null;
  over_receipt?: boolean | null;
  count_id?: string | null;
};
/** Contracts §103.6: a PO line on a receipt only; the over-receipt flag only with a PO line. */
const poLineOnReceipt = (v: MovementSign) =>
  (v.po_line_id == null || v.reason === "receipt") &&
  (v.over_receipt == null || v.po_line_id != null);
const poLineMessage = {
  message: "po_line_id belongs to a receipt, over_receipt to a receipt with po_line_id",
  path: ["po_line_id"],
};
/** Contracts §100.4: a `transfer` row names its transfer, any other reason none. */
const transferNamed = (v: MovementSign) => (v.reason === "transfer") === (v.transfer_id != null);
const transferMessage = {
  message: "a transfer names its transfer_id, any other reason none",
  path: ["transfer_id"],
};
/** Contracts §104.5: a `count` row names its count session, any other reason none. */
const countNamed = (v: MovementSign) => (v.reason === "count") === (v.count_id != null);
const countMessage = {
  message: "a count movement names its count_id, any other reason none",
  path: ["count_id"],
};
const consumptionNegative = (v: MovementSign) => v.reason !== "consumption" || v.delta < 0;
const consumptionMessage = { message: "consumption must have a negative delta", path: ["delta"] };
const receiptPositive = (v: MovementSign) => v.reason !== "receipt" || v.delta > 0;
const receiptMessage = { message: "receipt must have a positive delta", path: ["delta"] };
export const InventoryMovementAppendSchema = movementPair.append
  .refine(consumptionNegative, consumptionMessage)
  .refine(receiptPositive, receiptMessage)
  .refine(transferNamed, transferMessage)
  .refine(poLineOnReceipt, poLineMessage)
  .refine(countNamed, countMessage);
export const InventoryMovementRetractSchema = movementPair.retract
  .refine(consumptionNegative, consumptionMessage)
  .refine(receiptPositive, receiptMessage)
  .refine(transferNamed, transferMessage)
  .refine(poLineOnReceipt, poLineMessage)
  .refine(countNamed, countMessage);
export type InventoryMovementAppend = z.infer<typeof InventoryMovementAppendSchema>;
type MovementRow = typeof inventory_movement.$inferInsert;
type _MvOk = Assert<Extends<InventoryMovementAppend, MovementRow>>;
type _MvKeys = Assert<SameKeys<InventoryMovementAppend, MovementRow>>;
