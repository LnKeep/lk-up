import type { z } from "zod";
import type { SyncedEntityName } from "../registry.ts";
import { AssetTemplateInsertSchema, AssetTemplateUpdateSchema } from "./asset-templates.ts";
import { AttachmentLinkAppendSchema, AttachmentLinkRetractSchema } from "./attachment.ts";
import {
  BudgetInsertSchema,
  BudgetUpdateSchema,
  GlCodeInsertSchema,
  GlCodeUpdateSchema,
} from "./budgets.ts";
import { CategoryInsertSchema, CategoryUpdateSchema } from "./categories.ts";
import { DeletePayloadSchema } from "./common.ts";
import {
  ComponentInstanceInsertSchema,
  ComponentInstanceUpdateSchema,
  InstallationRecordAppendSchema,
  InstallationRecordRetractSchema,
} from "./components.ts";
import {
  AssetInsertSchema,
  AssetUpdateSchema,
  LocationInsertSchema,
  LocationUpdateSchema,
  OrgInsertSchema,
  OrgUpdateSchema,
  SiteInsertSchema,
  SiteUpdateSchema,
} from "./core.ts";
import {
  CustomFieldDefInsertSchema,
  CustomFieldDefUpdateSchema,
  CustomFieldValueInsertSchema,
  CustomFieldValueUpdateSchema,
} from "./custom-fields.ts";
import {
  DocumentInsertSchema,
  DocumentLinkInsertSchema,
  DocumentLinkUpdateSchema,
  DocumentRevisionAppendSchema,
  DocumentRevisionRetractSchema,
  DocumentUpdateSchema,
} from "./documents.ts";
import {
  DowntimeEventInsertSchema,
  DowntimeEventUpdateSchema,
  DowntimeReasonDefInsertSchema,
  DowntimeReasonDefUpdateSchema,
} from "./downtime.ts";
import type { OpKind } from "./enums.ts";
import { SignatureProofAppendSchema, SignatureProofRetractSchema } from "./esign.ts";
import { FailureCodeInsertSchema, FailureCodeUpdateSchema } from "./failure-codes.ts";
import { FloorPlanPinInsertSchema, FloorPlanPinUpdateSchema } from "./floor-plans.ts";
import { InspectionAppendSchema, InspectionRetractSchema } from "./inspections.ts";
import {
  AdditionalCostAppendSchema,
  AdditionalCostRetractSchema,
  LaborEntryAppendSchema,
  LaborEntryRetractSchema,
  WorkTimerInsertSchema,
  WorkTimerUpdateSchema,
} from "./labor.ts";
import {
  MeterInsertSchema,
  MeterReadingAppendSchema,
  MeterReadingRetractSchema,
  MeterUpdateSchema,
} from "./meters.ts";
import { NotificationInsertSchema, NotificationUpdateSchema } from "./notifications.ts";
import {
  PartCompatibilityInsertSchema,
  PartCompatibilityUpdateSchema,
  PartInsertSchema,
  PartReservationInsertSchema,
  PartReservationUpdateSchema,
  PartSiteLimitsInsertSchema,
  PartSiteLimitsUpdateSchema,
  PartStoreroomLimitsInsertSchema,
  PartStoreroomLimitsUpdateSchema,
  PartUpdateSchema,
  StoreroomInsertSchema,
  StoreroomUpdateSchema,
} from "./parts.ts";
import {
  CustomRoleInsertSchema,
  CustomRoleUpdateSchema,
  MembershipInsertSchema,
  MembershipUpdateSchema,
  PersonInsertSchema,
  PersonUpdateSchema,
} from "./people.ts";
import {
  ChecklistResultAppendSchema,
  ChecklistResultRetractSchema,
  PmScheduleInsertSchema,
  PmScheduleUpdateSchema,
} from "./pm.ts";
import { ProcedureInsertSchema, ProcedureUpdateSchema } from "./procedures.ts";
import {
  PoApprovalAppendSchema,
  PoApprovalRetractSchema,
  PurchaseOrderInsertSchema,
  PurchaseOrderLineInsertSchema,
  PurchaseOrderLineUpdateSchema,
  PurchaseOrderUpdateSchema,
} from "./purchasing.ts";
import {
  DashboardInsertSchema,
  DashboardUpdateSchema,
  SavedReportInsertSchema,
  SavedReportUpdateSchema,
} from "./reports.ts";
import {
  RequestFeedbackAppendSchema,
  RequestFeedbackRetractSchema,
  RequestInsertSchema,
  RequestUpdateSchema,
} from "./requests.ts";
import { SavedViewInsertSchema, SavedViewUpdateSchema } from "./saved-views.ts";
import { ScanConfirmationAppendSchema, ScanConfirmationRetractSchema } from "./scan.ts";
import {
  ShiftAssignmentInsertSchema,
  ShiftAssignmentUpdateSchema,
  ShiftInsertSchema,
  ShiftUpdateSchema,
} from "./shifts.ts";
import {
  CertificationInsertSchema,
  CertificationUpdateSchema,
  SkillInsertSchema,
  SkillUpdateSchema,
} from "./skills.ts";
import {
  StockCountInsertSchema,
  StockCountLineAppendSchema,
  StockCountLineRetractSchema,
  StockCountUpdateSchema,
} from "./stock-counts.ts";
import { TeamInsertSchema, TeamUpdateSchema } from "./teams.ts";
import {
  ToolCheckinAppendSchema,
  ToolCheckinRetractSchema,
  ToolCheckoutAppendSchema,
  ToolCheckoutRetractSchema,
  ToolInsertSchema,
  ToolUpdateSchema,
} from "./tools.ts";
import {
  VendorDocumentInsertSchema,
  VendorDocumentUpdateSchema,
  VendorPartInsertSchema,
  VendorPartUpdateSchema,
} from "./vendor-parts.ts";
import { VendorInsertSchema, VendorUpdateSchema } from "./vendors.ts";
import {
  ApprovalAppendSchema,
  ApprovalRetractSchema,
  CommentAppendSchema,
  CommentRetractSchema,
  HoldReasonDefInsertSchema,
  HoldReasonDefUpdateSchema,
  InventoryMovementAppendSchema,
  InventoryMovementRetractSchema,
  WoLinkAppendSchema,
  WoLinkRetractSchema,
  WorkOrderInsertSchema,
  WorkOrderTemplateInsertSchema,
  WorkOrderTemplateUpdateSchema,
  WorkOrderUpdateSchema,
  WoStatusTransitionAppendSchema,
  WoStatusTransitionRetractSchema,
} from "./work.ts";
import { WorkOrderAssetInsertSchema, WorkOrderAssetUpdateSchema } from "./work-order-assets.ts";

/**
 * Zod itself, for the REST API v1 (contracts §115.7, §115.11): its body schemas are built from
 * the `.shape` of the schemas above and its OpenAPI document from `z.toJSONSchema`. `apps/server`
 * has no `zod` of its own, so it takes the one this package installs (no new dependency).
 */
export { z } from "zod";
export * from "./asset-templates.ts";
export * from "./attachment.ts";
export * from "./budgets.ts";
export * from "./categories.ts";
export * from "./common.ts";
export * from "./components.ts";
export * from "./core.ts";
export * from "./custom-fields.ts";
export * from "./documents.ts";
export * from "./downtime.ts";
export * from "./enums.ts";
export * from "./esign.ts";
export * from "./failure-codes.ts";
export * from "./floor-plans.ts";
export * from "./inspections.ts";
export * from "./labor.ts";
export * from "./meters.ts";
export * from "./notifications.ts";
export * from "./parts.ts";
export * from "./people.ts";
export * from "./pm.ts";
export * from "./procedures.ts";
export * from "./purchasing.ts";
export * from "./reports.ts";
export * from "./requests.ts";
export * from "./saved-views.ts";
export * from "./scan.ts";
export * from "./shifts.ts";
export * from "./skills.ts";
export * from "./stock-counts.ts";
export * from "./teams.ts";
export * from "./tools.ts";
export * from "./transitions.ts";
export * from "./vendor-parts.ts";
export * from "./vendors.ts";
export * from "./work.ts";
export * from "./work-order-assets.ts";

/** Payload schema per op kind. Kinds absent for an entity are not valid for it. */
export type EntityPayloadSchemas = Partial<Record<OpKind, z.ZodType>>;

const editable = (create: z.ZodType, update: z.ZodType): EntityPayloadSchemas => ({
  create,
  update,
  delete: DeletePayloadSchema,
});
const appendOnly = (append: z.ZodType, retract: z.ZodType): EntityPayloadSchemas => ({
  append,
  retract,
});

/**
 * Payload schema per synced entity and op kind. The engine validates an op's payload with
 * `payloadSchema(op.entity, op.kind)` before applying it; `undefined` means the kind is not
 * valid for that entity (e.g. `update` on an append-only table) and the op is rejected.
 */
export const PAYLOAD_SCHEMAS: Readonly<Record<SyncedEntityName, EntityPayloadSchemas>> = {
  org: editable(OrgInsertSchema, OrgUpdateSchema),
  site: editable(SiteInsertSchema, SiteUpdateSchema),
  location: editable(LocationInsertSchema, LocationUpdateSchema),
  asset: editable(AssetInsertSchema, AssetUpdateSchema),
  work_order: editable(WorkOrderInsertSchema, WorkOrderUpdateSchema),
  work_order_template: editable(WorkOrderTemplateInsertSchema, WorkOrderTemplateUpdateSchema),
  hold_reason_def: editable(HoldReasonDefInsertSchema, HoldReasonDefUpdateSchema),
  asset_template: editable(AssetTemplateInsertSchema, AssetTemplateUpdateSchema),
  request: editable(RequestInsertSchema, RequestUpdateSchema),
  pm_schedule: editable(PmScheduleInsertSchema, PmScheduleUpdateSchema),
  category: editable(CategoryInsertSchema, CategoryUpdateSchema),
  // Contracts §122: GL codes and a site's yearly budgets.
  gl_code: editable(GlCodeInsertSchema, GlCodeUpdateSchema),
  budget: editable(BudgetInsertSchema, BudgetUpdateSchema),
  failure_code: editable(FailureCodeInsertSchema, FailureCodeUpdateSchema),
  downtime_event: editable(DowntimeEventInsertSchema, DowntimeEventUpdateSchema),
  // Contracts §86.1: configurable downtime reasons.
  downtime_reason_def: editable(DowntimeReasonDefInsertSchema, DowntimeReasonDefUpdateSchema),
  person: editable(PersonInsertSchema, PersonUpdateSchema),
  membership: editable(MembershipInsertSchema, MembershipUpdateSchema),
  // Contracts §118.1: custom roles.
  custom_role: editable(CustomRoleInsertSchema, CustomRoleUpdateSchema),
  notification: editable(NotificationInsertSchema, NotificationUpdateSchema),
  document: editable(DocumentInsertSchema, DocumentUpdateSchema),
  document_link: editable(DocumentLinkInsertSchema, DocumentLinkUpdateSchema),
  component_instance: editable(ComponentInstanceInsertSchema, ComponentInstanceUpdateSchema),
  meter: editable(MeterInsertSchema, MeterUpdateSchema),
  part: editable(PartInsertSchema, PartUpdateSchema),
  part_compatibility: editable(PartCompatibilityInsertSchema, PartCompatibilityUpdateSchema),
  // Contracts §94.1: an org-wide part's minimum and maximum at one site.
  part_site_limits: editable(PartSiteLimitsInsertSchema, PartSiteLimitsUpdateSchema),
  storeroom: editable(StoreroomInsertSchema, StoreroomUpdateSchema),
  // Contracts §100.5: a part's minimum and maximum in one storeroom.
  part_storeroom_limits: editable(PartStoreroomLimitsInsertSchema, PartStoreroomLimitsUpdateSchema),
  // Contracts §105.1: a work order's reservation of a part in one storeroom.
  part_reservation: editable(PartReservationInsertSchema, PartReservationUpdateSchema),
  // Contracts §103: purchase orders and their lines.
  purchase_order: editable(PurchaseOrderInsertSchema, PurchaseOrderUpdateSchema),
  purchase_order_line: editable(PurchaseOrderLineInsertSchema, PurchaseOrderLineUpdateSchema),
  custom_field_def: editable(CustomFieldDefInsertSchema, CustomFieldDefUpdateSchema),
  custom_field_value: editable(CustomFieldValueInsertSchema, CustomFieldValueUpdateSchema),
  procedure: editable(ProcedureInsertSchema, ProcedureUpdateSchema),
  saved_view: editable(SavedViewInsertSchema, SavedViewUpdateSchema),
  // Contracts §91.2: saved reports and dashboards.
  saved_report: editable(SavedReportInsertSchema, SavedReportUpdateSchema),
  dashboard: editable(DashboardInsertSchema, DashboardUpdateSchema),
  team: editable(TeamInsertSchema, TeamUpdateSchema),
  vendor: editable(VendorInsertSchema, VendorUpdateSchema),
  // Contracts §101: a part's offers from vendors and a vendor's documents with an expiry.
  vendor_part: editable(VendorPartInsertSchema, VendorPartUpdateSchema),
  vendor_document: editable(VendorDocumentInsertSchema, VendorDocumentUpdateSchema),
  // Contracts §102.6: pins on a location's floor plan.
  floor_plan_pin: editable(FloorPlanPinInsertSchema, FloorPlanPinUpdateSchema),
  skill: editable(SkillInsertSchema, SkillUpdateSchema),
  person_certification: editable(CertificationInsertSchema, CertificationUpdateSchema),
  shift: editable(ShiftInsertSchema, ShiftUpdateSchema),
  shift_assignment: editable(ShiftAssignmentInsertSchema, ShiftAssignmentUpdateSchema),
  work_timer: editable(WorkTimerInsertSchema, WorkTimerUpdateSchema),
  work_order_asset: editable(WorkOrderAssetInsertSchema, WorkOrderAssetUpdateSchema),
  // Contracts §106: tools, their checkouts and check-ins.
  tool: editable(ToolInsertSchema, ToolUpdateSchema),
  // Contracts §104: count sessions and their lines.
  stock_count: editable(StockCountInsertSchema, StockCountUpdateSchema),
  wo_status_transition: appendOnly(WoStatusTransitionAppendSchema, WoStatusTransitionRetractSchema),
  approval: appendOnly(ApprovalAppendSchema, ApprovalRetractSchema),
  po_approval: appendOnly(PoApprovalAppendSchema, PoApprovalRetractSchema),
  wo_link: appendOnly(WoLinkAppendSchema, WoLinkRetractSchema),
  // Contracts §107.1: the requester's answer (no retract is ever allowed by the matrix).
  request_feedback: appendOnly(RequestFeedbackAppendSchema, RequestFeedbackRetractSchema),
  comment: appendOnly(CommentAppendSchema, CommentRetractSchema),
  inventory_movement: appendOnly(InventoryMovementAppendSchema, InventoryMovementRetractSchema),
  attachment_link: appendOnly(AttachmentLinkAppendSchema, AttachmentLinkRetractSchema),
  checklist_result: appendOnly(ChecklistResultAppendSchema, ChecklistResultRetractSchema),
  document_revision: appendOnly(DocumentRevisionAppendSchema, DocumentRevisionRetractSchema),
  installation_record: appendOnly(InstallationRecordAppendSchema, InstallationRecordRetractSchema),
  meter_reading: appendOnly(MeterReadingAppendSchema, MeterReadingRetractSchema),
  labor_entry: appendOnly(LaborEntryAppendSchema, LaborEntryRetractSchema),
  additional_cost: appendOnly(AdditionalCostAppendSchema, AdditionalCostRetractSchema),
  scan_confirmation: appendOnly(ScanConfirmationAppendSchema, ScanConfirmationRetractSchema),
  tool_checkout: appendOnly(ToolCheckoutAppendSchema, ToolCheckoutRetractSchema),
  tool_checkin: appendOnly(ToolCheckinAppendSchema, ToolCheckinRetractSchema),
  signature_proof: appendOnly(SignatureProofAppendSchema, SignatureProofRetractSchema),
  stock_count_line: appendOnly(StockCountLineAppendSchema, StockCountLineRetractSchema),
  // Contracts §170: a check of a machine an operator ran from the scan, born complete.
  inspection: appendOnly(InspectionAppendSchema, InspectionRetractSchema),
};

export function payloadSchema(entity: SyncedEntityName, kind: OpKind): z.ZodType | undefined {
  return PAYLOAD_SCHEMAS[entity][kind];
}

export type PayloadParse =
  | { ok: true; data: unknown }
  | { ok: false; reason: string; issues?: z.core.$ZodIssue[] };

/** Validates an op payload; the reason is ready for `result = rejected: <reason>`. */
export function parsePayload(
  entity: SyncedEntityName,
  kind: OpKind,
  payload: unknown,
): PayloadParse {
  const schema = payloadSchema(entity, kind);
  if (!schema) return { ok: false, reason: `op kind ${kind} is not valid for ${entity}` };
  const result = schema.safeParse(payload);
  if (result.success) return { ok: true, data: result.data };
  const first = result.error.issues[0];
  const where = first?.path.length ? ` at ${first.path.join(".")}` : "";
  return {
    ok: false,
    reason: `invalid ${kind} payload for ${entity}${where}: ${first?.message ?? "invalid"}`,
    issues: result.error.issues,
  };
}
