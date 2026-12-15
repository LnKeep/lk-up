import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import { ulid } from "../src/ids.ts";
import { migrate } from "../src/migrate.ts";
import { SYNCED_ENTITIES, type SyncedEntityName } from "../src/registry.ts";
import * as tables from "../src/tables/index.ts";
import { isLinkUrl, linkUrlSetting, partsEnabled, reportsEnabled } from "../src/tables/index.ts";
import {
  AdditionalCostAppendSchema,
  AssetInsertSchema,
  AssetUpdateSchema,
  BudgetInsertSchema,
  BudgetUpdateSchema,
  CategoryInsertSchema,
  ChecklistResultAppendSchema,
  ChecklistSchema,
  CheckWhenSchema,
  CommentAppendSchema,
  ComponentInstanceInsertSchema,
  ComponentInstanceUpdateSchema,
  CustomFieldDefInsertSchema,
  CustomFieldDefUpdateSchema,
  CustomFieldValueInsertSchema,
  CustomFieldValueUpdateSchema,
  DeletePayloadSchema,
  DocumentInsertSchema,
  DocumentLinkInsertSchema,
  DocumentLinkUpdateSchema,
  DocumentRevisionAppendSchema,
  DocumentUpdateSchema,
  DowntimeEventInsertSchema,
  DowntimeEventUpdateSchema,
  GlCodeInsertSchema,
  GlCodeUpdateSchema,
  InspectionAnswerSchema,
  InspectionAppendSchema,
  InspectionRetractSchema,
  InstallationRecordAppendSchema,
  InventoryMovementAppendSchema,
  LaborEntryAppendSchema,
  MeterInsertSchema,
  MeterReadingAppendSchema,
  MeterUpdateSchema,
  OrgSettingsSchema,
  OrgUpdateSchema,
  PAYLOAD_SCHEMAS,
  PartInsertSchema,
  PartUpdateSchema,
  PmScheduleInsertSchema,
  PmScheduleUpdateSchema,
  ProcedureInsertSchema,
  ProcedureUpdateSchema,
  PurchaseOrderLineInsertSchema,
  PurchaseOrderLineUpdateSchema,
  parsePayload,
  RequestInsertSchema,
  RequestUpdateSchema,
  SiteInsertSchema,
  SiteUpdateSchema,
  SiteWifiSsidsSchema,
  StoreroomInsertSchema,
  TeamInsertSchema,
  TeamUpdateSchema,
  UlidSchema,
  WorkOrderInsertSchema,
  WorkOrderUpdateSchema,
} from "../src/zod/index.ts";
import { IDS, REPORT_SPEC, ROWS, T0 } from "./helpers.ts";

/** Payload = row without the columns the engine or the authority fills in. */
function payload(row: Record<string, unknown>, drop: string[] = []): Record<string, unknown> {
  const out = { ...row };
  for (const k of ["_clocks", "deleted_at", "deleted_by", "number", ...drop]) delete out[k];
  return out;
}

/** One valid create/append fixture and one broken variant per synced entity. */
const FIXTURES: Record<
  SyncedEntityName,
  { valid: Record<string, unknown>; broken: Record<string, unknown>; why: string }
> = {
  org: { valid: payload(ROWS.org), broken: { ...payload(ROWS.org), name: "" }, why: "empty name" },
  site: {
    valid: payload(ROWS.siteA),
    broken: { ...payload(ROWS.siteA), currency: "dollars" },
    why: "currency not ISO 4217",
  },
  location: {
    valid: payload(ROWS.locationA),
    broken: { ...payload(ROWS.locationA), site_id: "not-a-ulid" },
    why: "site_id not a ULID",
  },
  asset: {
    valid: payload(ROWS.assetA),
    broken: { ...payload(ROWS.assetA), kind: "robot" },
    why: "unknown kind",
  },
  work_order: {
    valid: payload(ROWS.woMine),
    broken: { ...payload(ROWS.woMine), status: "on_hold" },
    why: "on_hold without hold_reason",
  },
  request: {
    valid: payload(ROWS.reqAnon),
    broken: { ...payload(ROWS.reqMine), status: "rejected" },
    why: "rejected without reject_reason",
  },
  person: {
    valid: payload(ROWS.personTechnician),
    broken: { ...payload(ROWS.personTechnician), pin_hash: "secret" },
    why: "secrets do not belong on person",
  },
  notification: {
    valid: payload(ROWS.notifOperator),
    broken: { ...payload(ROWS.notifOperator), kind: "wo_exploded" },
    why: "unknown kind",
  },
  saved_view: {
    valid: payload(ROWS.viewManager),
    broken: { ...payload(ROWS.viewManager), list: "calendar" },
    why: "unknown list",
  },
  custom_role: {
    valid: payload(ROWS.customRoleNoParts),
    broken: { ...payload(ROWS.customRoleNoParts), base_role: "admin" },
    why: "a custom role built on admin",
  },
  membership: {
    valid: payload(ROWS.membershipOperator),
    broken: { ...payload(ROWS.membershipOperator), role: "owner" },
    why: "unknown role",
  },
  wo_status_transition: {
    valid: ROWS.transitionMine,
    broken: { ...ROWS.transitionMine, to_status: "on_hold", reason: null },
    why: "on_hold without reason",
  },
  comment: {
    valid: ROWS.commentOnMine,
    broken: { ...ROWS.commentOnMine, body: "   " },
    why: "blank body",
  },
  inventory_movement: {
    valid: ROWS.consumptionByTech,
    broken: { ...ROWS.consumptionByTech, delta: 2 },
    why: "consumption with positive delta",
  },
  attachment_link: {
    valid: ROWS.attachmentOnMine,
    broken: { ...ROWS.attachmentOnMine, blob_sha: "abc" },
    why: "blob_sha not sha256 hex",
  },
  pm_schedule: {
    valid: payload(ROWS.pmA),
    broken: { ...payload(ROWS.pmA), interval_count: 0 },
    why: "an interval of zero",
  },
  checklist_result: {
    valid: ROWS.resultOnMine,
    broken: { ...ROWS.resultOnMine, pass: null, text: null },
    why: "an answer without pass or text",
  },
  category: {
    valid: payload(ROWS.categoryAsset),
    broken: { ...payload(ROWS.categoryAsset), applies_to: "cost" },
    why: "a scope of a later phase",
  },
  failure_code: {
    valid: {
      id: IDS.categoryAsset,
      kind: "cause",
      code: "WEA",
      name: "Wear",
      created_at: T0,
      updated_at: T0,
    },
    broken: {
      id: IDS.categoryAsset,
      kind: "cause",
      code: "W E A",
      name: "Wear",
      created_at: T0,
      updated_at: T0,
    },
    why: "a code with spaces",
  },
  part: {
    valid: payload(ROWS.partA),
    broken: { ...payload(ROWS.partA), unit_cost: -1 },
    why: "a negative unit cost",
  },
  part_site_limits: {
    valid: payload(ROWS.limitsA),
    broken: { ...payload(ROWS.limitsA), min_qty: -1 },
    why: "a negative minimum",
  },
  part_reservation: {
    valid: payload(ROWS.reservationA),
    broken: { ...payload(ROWS.reservationA), qty: "2" },
    why: "a quantity that is not a number",
  },
  part_storeroom_limits: {
    valid: payload(ROWS.roomLimitsA),
    broken: { ...payload(ROWS.roomLimitsA), storeroom_id: "MAIN" },
    why: "storeroom_id not a ULID",
  },
  part_compatibility: {
    valid: payload(ROWS.compatA),
    broken: { ...payload(ROWS.compatA), asset_id: "A-0001" },
    why: "asset_id not a ULID",
  },
  storeroom: {
    valid: payload(ROWS.storeroomA),
    broken: { ...payload(ROWS.storeroomA), name: "" },
    why: "empty name",
  },

  downtime_event: {
    valid: payload(ROWS.downAnon),
    broken: { ...payload(ROWS.downMine), reason: "coffee" },
    why: "an unknown reason",
  },
  document: {
    valid: payload(ROWS.docA),
    broken: { ...payload(ROWS.docA), kind: "brochure" },
    why: "unknown kind",
  },
  document_revision: {
    valid: ROWS.revisionOnDocA,
    broken: { ...ROWS.revisionOnDocA, size: 200 * 1024 * 1024 + 1 },
    why: "a file over the 200 MB cap (contracts §74.1)",
  },
  document_link: {
    valid: payload(ROWS.linkOnDocA),
    broken: { ...payload(ROWS.linkOnDocA), entity: "request" },
    why: "a record documents are not linked to",
  },
  component_instance: {
    valid: payload(ROWS.componentInstalled),
    broken: { ...payload(ROWS.componentSpare), serial: " " },
    why: "an empty serial",
  },
  custom_field_def: {
    valid: payload(ROWS.defPermit),
    broken: { ...payload(ROWS.defVoltage), key: "Voltage" },
    why: "a key that is not a slug",
  },
  custom_field_value: {
    valid: payload(ROWS.valueOnAssetA),
    broken: { ...payload(ROWS.valueOnWoMine), value: { nested: true } },
    why: "a value that is not a scalar",
  },
  installation_record: {
    valid: ROWS.recordOnInstalled,
    broken: { ...ROWS.recordOnInstalled, action: "replaced" },
    why: "an unknown action",
  },
  meter: {
    valid: payload(ROWS.meterA),
    broken: { ...payload(ROWS.meterA), kind: "odometer" },
    why: "unknown kind",
  },
  meter_reading: {
    valid: ROWS.readingOnMeterA,
    broken: { ...ROWS.readingOnMeterA, value: Number.NaN },
    why: "a value that is not a number",
  },
  labor_entry: {
    valid: ROWS.laborOnTheirs,
    broken: { ...ROWS.laborOnTheirs, minutes: 1_441 },
    why: "more than a day of minutes",
  },
  additional_cost: {
    valid: ROWS.costOnTheirs,
    broken: { ...ROWS.costOnTheirs, amount: -1 },
    why: "a negative amount",
  },
  work_timer: {
    valid: payload(ROWS.timerTheirs),
    broken: { ...payload(ROWS.timerTheirs), started_at: "now" },
    why: "a start that is not unix ms",
  },
  scan_confirmation: {
    valid: ROWS.scanManual,
    broken: { ...ROWS.scanManual, reason: null },
    why: "a confirmation by hand without a reason",
  },
  signature_proof: {
    valid: ROWS.proofOnTheirs,
    broken: { ...ROWS.proofOnTheirs, meaning: "witnessed" },
    why: "a meaning that is not one of the four",
  },
  work_order_asset: {
    valid: payload(ROWS.roundAssetOnMine),
    broken: { ...payload(ROWS.roundAssetOnMine), skipped_reason: "x".repeat(201) },
    why: "a skip reason over 200 characters",
  },
  procedure: {
    valid: payload(ROWS.procA),
    broken: { ...payload(ROWS.procA), checklist: null },
    why: "a procedure without a checklist",
  },
  team: {
    valid: payload(ROWS.teamA),
    broken: { ...payload(ROWS.teamA), lead_id: IDS.manager },
    why: "a lead who is not a member",
  },
  vendor: {
    valid: payload(ROWS.vendorA),
    broken: { ...payload(ROWS.vendorA), email: "not an email" },
    why: "an email that is not one",
  },
  vendor_part: {
    valid: payload(ROWS.vpA),
    broken: { ...payload(ROWS.vpA), unit_price: 1.23456 },
    why: "a unit price with five decimals",
  },
  purchase_order: {
    valid: payload(ROWS.poA),
    broken: { ...payload(ROWS.poA), invoice_amount: 10.005 },
    why: "an invoice amount below the cent",
  },
  purchase_order_line: {
    valid: payload(ROWS.poLineA),
    broken: { ...payload(ROWS.poLineA), qty: 0 },
    why: "a line of nothing",
  },
  po_approval: {
    valid: payload(ROWS.poApprovalA),
    broken: { ...payload(ROWS.poApprovalA), decision: "approved", amount: null },
    why: "an approval without the amount the manager saw",
  },
  gl_code: {
    valid: payload(ROWS.glA),
    broken: { ...payload(ROWS.glA), code: "   " },
    why: "a code of spaces only",
  },
  budget: {
    valid: payload(ROWS.budgetA),
    broken: { ...payload(ROWS.budgetA), amount: 10.001 },
    why: "an amount with three decimals",
  },
  vendor_document: {
    valid: payload(ROWS.vdocA),
    broken: { ...payload(ROWS.vdocA), valid_until: "2027-02-30" },
    why: "a date that is not on the calendar",
  },
  work_order_template: {
    valid: payload(ROWS.tplA),
    broken: { ...payload(ROWS.tplA), custom_values: { "Not a key": 1 } },
    why: "a custom value under a key that is not a slug",
  },
  hold_reason_def: {
    valid: payload(ROWS.hrA),
    broken: { ...payload(ROWS.hrA), label: "x".repeat(61) },
    why: "a label longer than 60",
  },
  saved_report: {
    valid: payload(ROWS.reportMine),
    broken: {
      ...payload(ROWS.reportMine),
      spec: { ...REPORT_SPEC, group: ["asset", "month", "day"] },
    },
    why: "a spec that is not in its saved shape (three groups)",
  },
  dashboard: {
    valid: payload(ROWS.dashMine),
    broken: { ...payload(ROWS.dashMine), items: [{ kind: "block", block: "nonsense" }] },
    why: "an unknown block",
  },
  downtime_reason_def: {
    valid: payload(ROWS.drA),
    broken: { ...payload(ROWS.drA), planned: "yes" },
    why: "planned that is not a boolean",
  },
  approval: {
    valid: ROWS.approvalApprovedTheirs,
    broken: { ...ROWS.approvalApprovedTheirs, amount: null },
    why: "an approval without the amount",
  },
  request_feedback: {
    valid: ROWS.feedbackOnAccepted,
    broken: { ...ROWS.feedbackOnAccepted, via: "phone" },
    why: "an answer that came neither from the app nor by email",
  },
  wo_link: {
    valid: ROWS.linkDupMine,
    broken: { ...ROWS.linkDupMine, kind: "child_of" },
    why: "a link of a kind that does not exist",
  },
  floor_plan_pin: {
    valid: payload(ROWS.pinA),
    broken: { ...payload(ROWS.pinA), x: 100.5 },
    why: "x beyond 100 per cent",
  },
  asset_template: {
    valid: payload(ROWS.atplA),
    broken: { ...payload(ROWS.atplA), bom: [{ part_id: IDS.part, qty: 0 }] },
    why: "a BOM line without a positive quantity",
  },
  skill: {
    valid: payload(ROWS.skillA),
    broken: { ...payload(ROWS.skillA), name: "  " },
    why: "a blank name",
  },
  person_certification: {
    valid: payload(ROWS.certTech),
    broken: { ...payload(ROWS.certTech), valid_until: "2027-02-30" },
    why: "a date that is not on the calendar",
  },
  shift: {
    valid: payload(ROWS.shiftNight),
    broken: { ...payload(ROWS.shiftNight), ends: "24:00" },
    why: "an end that is not a time of day",
  },
  tool: {
    valid: payload(ROWS.toolA),
    broken: { ...payload(ROWS.toolA), loan_hours: 0 },
    why: "a loan of zero hours",
  },
  tool_checkout: {
    valid: ROWS.checkoutTechnician,
    broken: { ...ROWS.checkoutTechnician, note: "x".repeat(201) },
    why: "a note over 200 characters",
  },
  tool_checkin: {
    valid: ROWS.checkinTechnician,
    broken: { ...ROWS.checkinTechnician, checkout_id: null },
    why: "a check-in of no checkout",
  },
  stock_count: {
    valid: payload(ROWS.countA),
    broken: { ...payload(ROWS.countA), status: "closed" },
    why: "a count that starts closed",
  },
  stock_count_line: {
    valid: ROWS.countLineTech,
    broken: { ...ROWS.countLineTech, qty: -1 },
    why: "a negative count",
  },
  shift_assignment: {
    valid: payload(ROWS.lineOperator),
    broken: { ...payload(ROWS.lineOperator), to_date: "2026-09-30" },
    why: "an end before the start",
  },
  inspection: {
    valid: ROWS.checkMine,
    broken: { ...ROWS.checkMine, answers: [{ ...ROWS.checkMine.answers[2], pass: true }] },
    why: "a number out of its limits marked as passed",
  },
};

describe("payload schemas", () => {
  it("an update never fills in create-time defaults for the fields it leaves out", () => {
    const now = T0 + 1000;
    const wo = parsePayload("work_order", "update", { priority: "high", updated_at: now });
    expect(wo).toEqual({ ok: true, data: { priority: "high", updated_at: now } });
    const asset = AssetUpdateSchema.parse({ name: "Press 2", updated_at: now });
    expect(asset).toEqual({ name: "Press 2", updated_at: now });
    const request = RequestUpdateSchema.parse({ title: "Oil", updated_at: now });
    expect(request).toEqual({ title: "Oil", updated_at: now });
    // the defaults still apply on create
    const created = WorkOrderInsertSchema.parse({
      id: ulid(),
      title: "Pump",
      site_id: ulid(),
      created_at: now,
      updated_at: now,
    });
    expect(created).toMatchObject({ type: "corrective", status: "open", priority: "medium" });
  });

  it("has a fixture for every synced entity", () => {
    expect(Object.keys(FIXTURES).sort()).toEqual([...SYNCED_ENTITIES].sort());
  });

  for (const entity of SYNCED_ENTITIES) {
    const { valid, broken, why } = FIXTURES[entity];
    const kind = "create" in PAYLOAD_SCHEMAS[entity] ? "create" : "append";
    it(`${entity}: ${kind} accepts a valid payload`, () => {
      const result = parsePayload(entity, kind, valid);
      expect(result.ok, result.ok ? "" : result.reason).toBe(true);
    });
    it(`${entity}: ${kind} rejects ${why}`, () => {
      const result = parsePayload(entity, kind, broken);
      expect(result.ok).toBe(false);
    });
    it(`${entity}: rejects unknown top-level fields (use _extra)`, () => {
      expect(parsePayload(entity, kind, { ...valid, surprise: 1 }).ok).toBe(false);
      expect(parsePayload(entity, kind, { ...valid, _extra: { surprise: 1 } }).ok).toBe(true);
    });
    it(`${entity}: op kinds of the other class are invalid`, () => {
      const wrong = kind === "create" ? "append" : "update";
      const result = parsePayload(entity, wrong, valid);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(/not valid/);
    });
  }

  it("update payloads are partial but need updated_at", () => {
    expect(AssetUpdateSchema.safeParse({ name: "Press 2", updated_at: T0 }).success).toBe(true);
    expect(AssetUpdateSchema.safeParse({ name: "Press 2" }).success).toBe(false);
    expect(AssetUpdateSchema.safeParse({ id: IDS.assetA, updated_at: T0 }).success).toBe(false);
  });

  it("work order on_hold needs a hold_reason on create and update", () => {
    const base = payload(ROWS.woMine);
    expect(
      WorkOrderInsertSchema.safeParse({ ...base, status: "on_hold", hold_reason: "waiting_parts" })
        .success,
    ).toBe(true);
    expect(WorkOrderUpdateSchema.safeParse({ status: "on_hold", updated_at: T0 }).success).toBe(
      false,
    );
    expect(
      WorkOrderUpdateSchema.safeParse({ status: "on_hold", hold_reason: "other", updated_at: T0 })
        .success,
    ).toBe(true);
  });

  it("request triage decisions carry what they decide (contracts §22)", () => {
    const base = payload(ROWS.reqMine);
    expect(RequestInsertSchema.safeParse(base).success).toBe(true);
    expect(RequestInsertSchema.safeParse({ ...base, priority: "urgent" }).success).toBe(false);
    expect(RequestInsertSchema.safeParse({ ...base, status: "open" }).success).toBe(false);
    expect(RequestInsertSchema.safeParse({ ...base, number: "REQ-9" }).success).toBe(false);
    const update = (patch: Record<string, unknown>) =>
      RequestUpdateSchema.safeParse({ ...patch, updated_at: T0 }).success;
    expect(update({ status: "accepted" })).toBe(false);
    expect(update({ status: "accepted", work_order_id: IDS.woMine })).toBe(true);
    expect(update({ status: "merged" })).toBe(false);
    expect(update({ status: "merged", merged_into_id: IDS.reqTheirs })).toBe(true);
    expect(update({ status: "rejected" })).toBe(false);
    expect(update({ status: "rejected", reject_reason: "   " })).toBe(false);
    expect(update({ status: "rejected", reject_reason: "Duplicate of REQ-2" })).toBe(true);
    expect(update({ status: "new", reject_reason: null })).toBe(true);
    expect(update({ title: "Belt squeal" })).toBe(true);
    expect(update({ reporter_contact: "x".repeat(201) })).toBe(false);
  });

  it("PM schedules: interval, lead days and the checklist are bounded (contracts §24)", () => {
    const base = payload(ROWS.pmA);
    const ok = (extra: Record<string, unknown>) =>
      PmScheduleInsertSchema.safeParse({ ...base, ...extra }).success;
    expect(ok({})).toBe(true);
    expect(ok({ interval_count: 365, interval_unit: "day" })).toBe(true);
    expect(ok({ interval_count: 366 })).toBe(false);
    expect(ok({ interval_count: 1.5 })).toBe(false);
    expect(ok({ interval_unit: "hour" })).toBe(false);
    expect(ok({ mode: "floating" })).toBe(true);
    expect(ok({ mode: "meter" })).toBe(false);
    expect(ok({ lead_days: 0 })).toBe(true);
    expect(ok({ lead_days: 61 })).toBe(false);
    expect(ok({ checklist: null })).toBe(true);
    expect(ok({ active: "yes" })).toBe(false);
    // defaults on create: medium, fixed, three days of lead, active
    const { priority, mode, lead_days, active, ...bare } = base;
    expect(PmScheduleInsertSchema.parse(bare)).toMatchObject({
      priority: "medium",
      mode: "fixed",
      lead_days: 3,
      active: true,
    });
    // an update fills in none of them
    expect(PmScheduleUpdateSchema.parse({ active: false, updated_at: T0 })).toEqual({
      active: false,
      updated_at: T0,
    });
    expect(
      PmScheduleUpdateSchema.safeParse({
        next_due_at: T0,
        last_work_order_id: IDS.woMine,
        updated_at: T0,
      }).success,
    ).toBe(true);
  });

  it("PM by meter: a meter schedule has its meter and interval; calendar ones carry no meter fields (contracts §54)", () => {
    const base = payload(ROWS.pmA);
    const ok = (extra: Record<string, unknown>) =>
      PmScheduleInsertSchema.safeParse({ ...base, ...extra }).success;
    const meter = { mode: "meter", meter_id: IDS.woMine, meter_interval: 250 };
    expect(ok(meter)).toBe(true);
    expect(ok({ ...meter, meter_due: 12_500, meter_lead: 25 })).toBe(true);
    expect(ok({ ...meter, meter_due: null })).toBe(true);
    expect(ok({ ...meter, meter_id: null })).toBe(false);
    expect(ok({ ...meter, meter_interval: undefined })).toBe(false);
    expect(ok({ ...meter, meter_interval: 0 })).toBe(false);
    expect(ok({ ...meter, meter_interval: Number.POSITIVE_INFINITY })).toBe(false);
    expect(ok({ ...meter, meter_lead: -1 })).toBe(false);
    expect(ok({ mode: "fixed", meter_id: IDS.woMine })).toBe(false);
    expect(ok({ mode: "floating", meter_interval: 5 })).toBe(false);
    expect(ok({ meter_due: 5 })).toBe(false);
    expect(ok({ meter_lead: 5 })).toBe(false);
    expect(ok({ meter_lead: 0, meter_id: null, meter_interval: null, meter_due: null })).toBe(true);
    const bad = PmScheduleInsertSchema.safeParse({ ...base, mode: "meter" });
    expect(bad.success ? null : bad.error.issues[0]?.message).toBe("pm_meter_invalid");
    // a create gets the default lead of zero
    expect(PmScheduleInsertSchema.parse({ ...base, ...meter }).meter_lead).toBe(0);
    // an update is judged on what it says; the merged record is the authority's invariant
    const upd = (extra: Record<string, unknown>) =>
      PmScheduleUpdateSchema.safeParse({ ...extra, updated_at: T0 }).success;
    expect(upd({ meter_due: 300 })).toBe(true);
    expect(upd({ mode: "meter" })).toBe(true);
    expect(upd({ mode: "meter", meter_id: null })).toBe(false);
    expect(upd({ mode: "fixed", meter_interval: 5 })).toBe(false);
    expect(upd({ mode: "fixed", meter_id: null, meter_interval: null, meter_lead: 0 })).toBe(true);
    expect(PmScheduleUpdateSchema.parse({ active: false, updated_at: T0 })).not.toHaveProperty(
      "meter_lead",
    );
  });

  it("a checklist has at most 50 items of the four kinds with distinct ids", () => {
    const item = (i: number, kind = "pass_fail") => ({ id: `i${i}`, label: `Item ${i}`, kind });
    const items = (n: number) => Array.from({ length: n }, (_, i) => item(i));
    expect(ChecklistSchema.safeParse({ version: 1, items: items(50) }).success).toBe(true);
    expect(ChecklistSchema.safeParse({ version: 1, items: items(51) }).success).toBe(false);
    expect(ChecklistSchema.safeParse({ version: 1, items: [item(1), item(1)] }).success).toBe(
      false,
    );
    expect(ChecklistSchema.safeParse({ version: 1, items: [item(1, "number")] }).success).toBe(
      true,
    );
    expect(ChecklistSchema.safeParse({ version: 1, items: [item(1, "photo")] }).success).toBe(true);
    expect(ChecklistSchema.safeParse({ version: 1, items: [item(1, "date")] }).success).toBe(false);
    expect(ChecklistSchema.safeParse({ version: 0, items: [] }).success).toBe(false);
    expect(
      ChecklistSchema.safeParse({ version: 1, items: [{ id: "a b", label: "x", kind: "text" }] })
        .success,
    ).toBe(false);
    expect(
      ChecklistSchema.safeParse({ version: 1, items: [{ id: "a", label: "  ", kind: "text" }] })
        .success,
    ).toBe(false);
  });

  it("typed checklist items: required, a unit and finite limits; a shape only (contracts §38)", () => {
    const one = (item: Record<string, unknown>) =>
      ChecklistSchema.safeParse({ version: 1, items: [{ id: "a", label: "Heater", ...item }] })
        .success;
    expect(one({ kind: "number", unit: "°C", min: 150, max: 180, required: true })).toBe(true);
    expect(one({ kind: "number", unit: "bar", max: 7 })).toBe(true);
    expect(one({ kind: "photo", required: true })).toBe(true);
    expect(one({ kind: "pass_fail", required: false })).toBe(true);
    // min ≤ max is the authority's invariant (`checklist_limits`), not the schema's
    expect(one({ kind: "number", min: 180, max: 150 })).toBe(true);
    expect(one({ kind: "number", min: Number.NaN })).toBe(false);
    expect(one({ kind: "number", unit: "" })).toBe(false);
    expect(one({ kind: "number", unit: "x".repeat(21) })).toBe(false);
    expect(one({ kind: "number", required: "yes" })).toBe(false);
    expect(one({ kind: "number", limits: [1, 2] })).toBe(false);
    // contracts §48: a Fail on a pass/fail item may create a corrective work order (a shape only:
    // the flag is a boolean, absent = off; the kind it makes sense on is the editor's business)
    expect(one({ kind: "pass_fail", fail_creates_wo: true })).toBe(true);
    expect(one({ kind: "pass_fail", fail_creates_wo: false })).toBe(true);
    expect(one({ kind: "pass_fail", fail_creates_wo: "yes" })).toBe(false);
    expect(one({ kind: "pass_fail", fail_creates_wo: 1 })).toBe(false);
  });

  it("sections, signatures and conditional items (contracts §53)", () => {
    const list = (items: Record<string, unknown>[]) =>
      ChecklistSchema.safeParse({ version: 1, items });
    const reason = (items: Record<string, unknown>[]) => {
      const r = list(items);
      return r.success ? null : (r.error.issues[0]?.message ?? "");
    };
    const guard = { id: "guard", label: "Guard intact?", kind: "pass_fail" };
    const photo = { id: "photo", label: "Photo", kind: "photo", required: true };
    expect(list([{ id: "s", label: "Safety", kind: "section" }, guard]).success).toBe(true);
    expect(list([{ id: "sig", label: "Signed", kind: "signature", required: true }]).success).toBe(
      true,
    );
    expect(list([guard, { ...photo, show_if: { item: "guard", answer: "fail" } }]).success).toBe(
      true,
    );
    expect(list([guard, { ...photo, show_if: { item: "guard", answer: "pass" } }]).success).toBe(
      true,
    );
    // a signature may be conditional too
    expect(
      list([
        guard,
        {
          id: "sig",
          label: "Signed",
          kind: "signature",
          show_if: { item: "guard", answer: "fail" },
        },
      ]).success,
    ).toBe(true);
    // show_if names an earlier pass/fail item of the same list
    expect(reason([{ ...photo, show_if: { item: "guard", answer: "fail" } }, guard])).toMatch(
      /^show_if_invalid/,
    );
    expect(reason([guard, { ...photo, show_if: { item: "nowhere", answer: "fail" } }])).toMatch(
      /^show_if_invalid/,
    );
    expect(
      reason([
        { id: "t", label: "Text", kind: "text" },
        { ...photo, show_if: { item: "t", answer: "fail" } },
      ]),
    ).toMatch(/^show_if_invalid/);
    expect(reason([{ ...guard, show_if: { item: "guard", answer: "fail" } }])).toMatch(
      /^show_if_invalid/,
    );
    expect(list([guard, { ...photo, show_if: { item: "guard", answer: "maybe" } }]).success).toBe(
      false,
    );
    expect(list([guard, { ...photo, show_if: { item: "guard" } }]).success).toBe(false);
    // a section carries nothing but its label
    for (const extra of [
      { required: true },
      { required: false },
      { unit: "°C" },
      { min: 1 },
      { max: 2 },
      { fail_creates_wo: true },
      { show_if: { item: "guard", answer: "fail" } },
    ]) {
      expect(reason([guard, { id: "s", label: "Safety", kind: "section", ...extra }])).toMatch(
        /^section_invalid/,
      );
    }
    // contracts §108.4: a meaning only on a signature item, one of the four
    for (const meaning of ["performed", "reviewed", "approved", "verified"]) {
      expect(list([{ id: "sig", label: "Signed", kind: "signature", meaning }]).success).toBe(true);
    }
    expect(
      list([{ id: "sig", label: "Signed", kind: "signature", meaning: "witnessed" }]).success,
    ).toBe(false);
    expect(reason([{ ...guard, meaning: "reviewed" }])).toMatch(/^meaning_invalid/);
    // the cap stays 50, sections included
    const many = Array.from({ length: 51 }, (_, i) => ({
      id: `s${i}`,
      label: `Part ${i}`,
      kind: i % 2 === 0 ? "section" : "pass_fail",
    }));
    expect(list(many.slice(0, 50)).success).toBe(true);
    expect(list(many).success).toBe(false);
    // the authority's reason names the code
    const refused = parsePayload("pm_schedule", "create", {
      ...payload(ROWS.pmA),
      checklist: { version: 1, items: [{ ...photo, show_if: { item: "guard", answer: "fail" } }] },
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toMatch(/show_if_invalid/);
  });

  it("procedures: a title, an optional site (null = org-wide), a checklist; schedules and work orders name one (contracts §53)", () => {
    const base = payload(ROWS.procA);
    expect(ProcedureInsertSchema.parse(base)).toMatchObject({ active: true, site_id: IDS.siteA });
    expect(ProcedureInsertSchema.safeParse({ ...base, site_id: null }).success).toBe(true);
    const { site_id: _site, active: _active, ...bare } = base;
    expect(ProcedureInsertSchema.parse(bare)).toMatchObject({ active: true });
    expect(ProcedureInsertSchema.safeParse({ ...base, title: " " }).success).toBe(false);
    expect(ProcedureInsertSchema.safeParse({ ...base, title: "x".repeat(201) }).success).toBe(
      false,
    );
    expect(ProcedureInsertSchema.safeParse({ ...base, site_id: "Plant A" }).success).toBe(false);
    expect(
      ProcedureInsertSchema.safeParse({
        ...base,
        checklist: { version: 1, items: [{ id: "a", label: "A", kind: "date" }] },
      }).success,
    ).toBe(false);
    expect(ProcedureInsertSchema.safeParse({ ...base, number: "PR-1" }).success).toBe(false);
    expect(ProcedureUpdateSchema.parse({ active: false, updated_at: T0 })).toEqual({
      active: false,
      updated_at: T0,
    });
    expect(ProcedureUpdateSchema.safeParse({ created_at: T0, updated_at: T0 }).success).toBe(false);
    expect(
      PmScheduleInsertSchema.safeParse({ ...payload(ROWS.pmA), procedure_id: IDS.procA }).success,
    ).toBe(true);
    expect(PmScheduleUpdateSchema.safeParse({ procedure_id: null, updated_at: T0 }).success).toBe(
      true,
    );
    expect(
      WorkOrderInsertSchema.safeParse({
        ...payload(ROWS.woMine),
        procedure_id: IDS.procA,
        checklist_snapshot: {
          ...ROWS.procA.checklist,
          procedure_id: IDS.procA,
          procedure_title: ROWS.procA.title,
        },
      }).success,
    ).toBe(true);
    expect(WorkOrderUpdateSchema.safeParse({ procedure_id: "x", updated_at: T0 }).success).toBe(
      false,
    );
  });

  it("procedures: Operator check is a switch, off unless set (contracts §170.2)", () => {
    const base = payload(ROWS.procA);
    expect(ProcedureInsertSchema.parse(base)).toMatchObject({ operator_check: false });
    expect(ProcedureInsertSchema.parse(payload(ROWS.procCheckA))).toMatchObject({
      operator_check: true,
    });
    const { operator_check: _flag, ...bare } = base;
    expect(ProcedureInsertSchema.parse(bare)).toMatchObject({ operator_check: false });
    expect(ProcedureInsertSchema.safeParse({ ...base, operator_check: "yes" }).success).toBe(false);
    // an update that leaves the switch out keeps no default
    expect(ProcedureUpdateSchema.parse({ title: "Start-up", updated_at: T0 })).toEqual({
      title: "Start-up",
      updated_at: T0,
    });
    expect(ProcedureUpdateSchema.parse({ operator_check: true, updated_at: T0 })).toEqual({
      operator_check: true,
      updated_at: T0,
    });
  });

  it("procedures: check_when is moments, since and N, strict; null or absent = by hand only (contracts §171.2)", () => {
    const base = payload(ROWS.procCheckA);
    const when = { moments: ["after_stop", "washdown_done"], since: T0 };
    expect(CheckWhenSchema.safeParse(when).success).toBe(true);
    expect(CheckWhenSchema.safeParse({ ...when, missed_min: 5 }).success).toBe(true);
    expect(CheckWhenSchema.safeParse({ ...when, missed_min: 480 }).success).toBe(true);
    expect(CheckWhenSchema.safeParse({ ...when, missed_min: 4 }).success).toBe(false);
    expect(CheckWhenSchema.safeParse({ ...when, missed_min: 481 }).success).toBe(false);
    expect(CheckWhenSchema.safeParse({ ...when, missed_min: 7.5 }).success).toBe(false);
    // 1–4 distinct moments, all known
    expect(CheckWhenSchema.safeParse({ ...when, moments: [] }).success).toBe(false);
    expect(
      CheckWhenSchema.safeParse({
        ...when,
        moments: ["shift_start", "shift_end", "washdown_done", "after_stop"],
      }).success,
    ).toBe(true);
    expect(
      CheckWhenSchema.safeParse({ ...when, moments: ["after_stop", "after_stop"] }).success,
    ).toBe(false);
    expect(CheckWhenSchema.safeParse({ ...when, moments: ["lunch"] }).success).toBe(false);
    // since: whole non-negative unix ms; no stray key
    expect(CheckWhenSchema.safeParse({ moments: ["after_stop"] }).success).toBe(false);
    expect(CheckWhenSchema.safeParse({ ...when, since: -1 }).success).toBe(false);
    expect(CheckWhenSchema.safeParse({ ...when, since: 1.5 }).success).toBe(false);
    expect(CheckWhenSchema.safeParse({ ...when, extra: true }).success).toBe(false);
    // on the procedure: optional, nullable, and an update may clear it
    expect(ProcedureInsertSchema.safeParse(base).success).toBe(true);
    expect(ProcedureInsertSchema.safeParse({ ...base, check_when: null }).success).toBe(true);
    expect(ProcedureInsertSchema.safeParse({ ...base, check_when: when }).success).toBe(true);
    expect(ProcedureInsertSchema.safeParse({ ...base, check_when: { moments: [] } }).success).toBe(
      false,
    );
    expect(ProcedureUpdateSchema.parse({ check_when: when, updated_at: T0 })).toEqual({
      check_when: when,
      updated_at: T0,
    });
    expect(ProcedureUpdateSchema.parse({ check_when: null, updated_at: T0 })).toEqual({
      check_when: null,
      updated_at: T0,
    });
  });

  it("procedures: check_kind marks a washdown checklist; null or absent = the machine's check (contracts §172.2)", () => {
    const base = payload(ROWS.procCheckA);
    expect(ProcedureInsertSchema.safeParse(base).success).toBe(true);
    expect(ProcedureInsertSchema.safeParse({ ...base, check_kind: null }).success).toBe(true);
    expect(ProcedureInsertSchema.parse(payload(ROWS.procWashdownA))).toMatchObject({
      operator_check: true,
      check_kind: "washdown",
    });
    // only a known kind; «check» is not written (null says it)
    expect(ProcedureInsertSchema.safeParse({ ...base, check_kind: "check" }).success).toBe(false);
    expect(ProcedureInsertSchema.safeParse({ ...base, check_kind: "rinse" }).success).toBe(false);
    // an update may flip it either way, and one that leaves it out keeps no default
    expect(ProcedureUpdateSchema.parse({ check_kind: "washdown", updated_at: T0 })).toEqual({
      check_kind: "washdown",
      updated_at: T0,
    });
    expect(ProcedureUpdateSchema.parse({ check_kind: null, updated_at: T0 })).toEqual({
      check_kind: null,
      updated_at: T0,
    });
    expect(ProcedureUpdateSchema.parse({ title: "Start-up", updated_at: T0 })).toEqual({
      title: "Start-up",
      updated_at: T0,
    });
  });

  it("an asset names its washdown checklist by id or none (contracts §172.2)", () => {
    const base = payload(ROWS.assetA);
    expect(
      AssetInsertSchema.safeParse({ ...base, washdown_procedure_id: IDS.procWashdownA }).success,
    ).toBe(true);
    expect(AssetInsertSchema.safeParse({ ...base, washdown_procedure_id: null }).success).toBe(
      true,
    );
    expect(AssetInsertSchema.safeParse({ ...base, washdown_procedure_id: "x" }).success).toBe(
      false,
    );
    expect(AssetUpdateSchema.parse({ washdown_procedure_id: null, updated_at: T0 })).toEqual({
      washdown_procedure_id: null,
      updated_at: T0,
    });
  });

  it("an inspection is a check unless its kind says washdown; a check writes no kind (contracts §172.2)", () => {
    const bare: Record<string, unknown> = { ...ROWS.runMine };
    delete bare.kind;
    expect(InspectionAppendSchema.safeParse(ROWS.runMine).success).toBe(true);
    expect(InspectionAppendSchema.parse(ROWS.runMine)).toMatchObject({ kind: "washdown" });
    // a check without the key is the payload an older server takes; null is what the column reads as
    expect(InspectionAppendSchema.safeParse(bare).success).toBe(true);
    expect(InspectionAppendSchema.parse(ROWS.checkMine)).not.toHaveProperty("kind");
    expect(InspectionAppendSchema.safeParse({ ...bare, kind: null }).success).toBe(true);
    expect(InspectionAppendSchema.safeParse({ ...bare, kind: "check" }).success).toBe(true);
    expect(InspectionAppendSchema.safeParse({ ...bare, kind: "rinse" }).success).toBe(false);
    // the retract row is a full copy, kind included
    expect(
      InspectionRetractSchema.safeParse({ ...ROWS.runMine, retracts: IDS.checkTheirs }).success,
    ).toBe(true);
  });

  it("a team is plain unless its kind says washdown; a crew is the mark, null clears it (contracts §172.2)", () => {
    const bare: Record<string, unknown> = payload(ROWS.teamA);
    delete bare.kind;
    // the payload of an older client (no kind) and the column's null both go in
    expect(TeamInsertSchema.safeParse(bare).success).toBe(true);
    expect(TeamInsertSchema.safeParse({ ...bare, kind: null }).success).toBe(true);
    expect(TeamInsertSchema.parse(payload(ROWS.teamCrew))).toMatchObject({ kind: "washdown" });
    // only a known kind; «plain» is not written (null says it)
    expect(TeamInsertSchema.safeParse({ ...bare, kind: "plain" }).success).toBe(false);
    expect(TeamInsertSchema.safeParse({ ...bare, kind: "rinse" }).success).toBe(false);
    // an update names only the field it changes, and may flip it either way
    expect(TeamUpdateSchema.parse({ kind: "washdown", updated_at: T0 })).toEqual({
      kind: "washdown",
      updated_at: T0,
    });
    expect(TeamUpdateSchema.parse({ kind: null, updated_at: T0 })).toEqual({
      kind: null,
      updated_at: T0,
    });
    expect(TeamUpdateSchema.parse({ name: "Mechanics", updated_at: T0 })).toEqual({
      name: "Mechanics",
      updated_at: T0,
    });
  });

  it("a site names up to ten Wi-Fi networks: trimmed, 1–32 characters and 32 bytes, each once; null and absent mean none (contracts §177.1)", () => {
    const bare: Record<string, unknown> = payload(ROWS.siteA);
    delete bare.wifi_ssids;
    // an older client's payload (no list) and the column's null both go in
    expect(SiteInsertSchema.safeParse(bare).success).toBe(true);
    expect(SiteInsertSchema.safeParse({ ...bare, wifi_ssids: null }).success).toBe(true);
    expect(SiteInsertSchema.safeParse({ ...bare, wifi_ssids: [] }).success).toBe(true);
    const names = (n: number) => Array.from({ length: n }, (_, i) => `Plant ${i + 1}`);
    // ten pass, the eleventh does not
    expect(SiteWifiSsidsSchema.safeParse(names(10)).success).toBe(true);
    expect(SiteWifiSsidsSchema.safeParse(names(11)).success).toBe(false);
    // a name is trimmed on parse and is 1–32 characters
    expect(SiteWifiSsidsSchema.parse(["  Plant Wi-Fi  "])).toEqual(["Plant Wi-Fi"]);
    expect(SiteWifiSsidsSchema.safeParse(["a".repeat(32)]).success).toBe(true);
    expect(SiteWifiSsidsSchema.safeParse(["a".repeat(33)]).success).toBe(false);
    expect(SiteWifiSsidsSchema.safeParse([""]).success).toBe(false);
    expect(SiteWifiSsidsSchema.safeParse(["   "]).success).toBe(false);
    // 32 bytes is the network's own limit: sixteen two-byte characters are 32 bytes, seventeen are 34
    expect(SiteWifiSsidsSchema.safeParse(["é".repeat(16)]).success).toBe(true);
    expect(SiteWifiSsidsSchema.safeParse(["é".repeat(17)]).success).toBe(false);
    // each name once: exactly, and after the trim; capitals and inner spaces make a different name
    expect(SiteWifiSsidsSchema.safeParse(["Plant", "Plant"]).success).toBe(false);
    expect(SiteWifiSsidsSchema.safeParse(["Plant", " Plant "]).success).toBe(false);
    expect(SiteWifiSsidsSchema.safeParse(["Plant", "plant", "Plant 2", "Pl ant"]).success).toBe(
      true,
    );
    // not a list, not strings
    expect(SiteWifiSsidsSchema.safeParse("Plant").success).toBe(false);
    expect(SiteWifiSsidsSchema.safeParse([1]).success).toBe(false);
    expect(SiteInsertSchema.safeParse({ ...bare, wifi_ssids: "Plant" }).success).toBe(false);
    // an update names only the field it changes, and may clear it
    expect(SiteUpdateSchema.parse({ wifi_ssids: ["Plant"], updated_at: T0 })).toEqual({
      wifi_ssids: ["Plant"],
      updated_at: T0,
    });
    expect(SiteUpdateSchema.parse({ wifi_ssids: null, updated_at: T0 })).toEqual({
      wifi_ssids: null,
      updated_at: T0,
    });
    expect(SiteUpdateSchema.parse({ name: "Plant A", updated_at: T0 })).toEqual({
      name: "Plant A",
      updated_at: T0,
    });
    expect(SiteUpdateSchema.safeParse({ wifi_ssids: names(11), updated_at: T0 }).success).toBe(
      false,
    );
  });

  it("a comment may be a washdown; any other kind is refused (contracts §171.4)", () => {
    const base = {
      ...payload(ROWS.washdownOnAsset),
    };
    expect(CommentAppendSchema.safeParse(base).success).toBe(true);
    expect(CommentAppendSchema.safeParse({ ...base, kind: "seen" }).success).toBe(true);
    expect(CommentAppendSchema.safeParse({ ...base, kind: null }).success).toBe(true);
    expect(CommentAppendSchema.safeParse({ ...base, kind: "rinse" }).success).toBe(false);
  });

  it("an asset names its operator check by id or none (contracts §170.2)", () => {
    const base = payload(ROWS.assetA);
    expect(
      AssetInsertSchema.safeParse({ ...base, check_procedure_id: IDS.procCheckA }).success,
    ).toBe(true);
    expect(AssetInsertSchema.safeParse({ ...base, check_procedure_id: null }).success).toBe(true);
    expect(AssetInsertSchema.safeParse({ ...base, check_procedure_id: "x" }).success).toBe(false);
    expect(AssetUpdateSchema.parse({ check_procedure_id: null, updated_at: T0 })).toEqual({
      check_procedure_id: null,
      updated_at: T0,
    });
  });

  it("an inspection is born complete: the answers refine within the row (contracts §170.2)", () => {
    const row = ROWS.checkMine;
    expect(InspectionAppendSchema.safeParse(row).success).toBe(true);
    expect(InspectionRetractSchema.safeParse({ ...row, retracts: IDS.checkTheirs }).success).toBe(
      true,
    );
    // strict: a column the schema does not know is refused
    expect(InspectionAppendSchema.safeParse({ ...row, status: "done" }).success).toBe(false);
    expect(InspectionAppendSchema.safeParse({ ...row, answers: [] }).success).toBe(true);
    expect(InspectionAppendSchema.safeParse({ ...row, title: "" }).success).toBe(false);
    expect(InspectionAppendSchema.safeParse({ ...row, version: 0 }).success).toBe(false);
    expect(InspectionAppendSchema.safeParse({ ...row, procedure_id: null }).success).toBe(true);
    // at most 50 answers, each item once
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        item_id: `i${i}`,
        label: `Item ${i}`,
        kind: "pass_fail",
        pass: true,
      }));
    expect(InspectionAppendSchema.safeParse({ ...row, answers: many(50) }).success).toBe(true);
    expect(InspectionAppendSchema.safeParse({ ...row, answers: many(51) }).success).toBe(false);
    const dup = InspectionAppendSchema.safeParse({
      ...row,
      answers: [...many(1), ...many(1)],
    });
    expect(dup.success).toBe(false);
    if (!dup.success) expect(dup.error.issues[0]?.message).toMatch(/answered once/);
    // a Yes / No answer holds no number; a number holds a finite value and a pass that matches
    const yes = { item_id: "g", label: "Guard", kind: "pass_fail", pass: true };
    const num = {
      item_id: "n",
      label: "Bar",
      kind: "number",
      pass: true,
      value: 6,
      min: 5,
      max: 7,
    };
    const answers = (a: unknown) => InspectionAppendSchema.safeParse({ ...row, answers: [a] });
    expect(answers(yes).success).toBe(true);
    expect(answers({ ...yes, value: 1 }).success).toBe(false);
    expect(answers({ ...yes, unit: "bar" }).success).toBe(false);
    expect(answers({ ...yes, min: 1 }).success).toBe(false);
    expect(answers(num).success).toBe(true);
    expect(answers({ ...num, value: undefined }).success).toBe(false);
    expect(answers({ ...num, value: Number.NaN }).success).toBe(false);
    expect(answers({ ...num, value: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(answers({ ...num, value: 7.5 }).success).toBe(false); // out of limits yet passed
    expect(answers({ ...num, value: 7.5, pass: false }).success).toBe(true);
    expect(answers({ ...num, value: 4, pass: true }).success).toBe(false);
    expect(answers({ ...num, value: 5, pass: true }).success).toBe(true); // the limits are inclusive
    expect(answers({ ...num, value: 7, pass: true }).success).toBe(true);
    // no limits → always a pass
    const free = { item_id: "n", label: "Hours", kind: "number", value: 1200 };
    expect(answers({ ...free, pass: true }).success).toBe(true);
    expect(answers({ ...free, pass: false }).success).toBe(false);
    expect(answers({ ...free, min: 100, pass: true }).success).toBe(true);
    // a remark belongs to a No only
    expect(answers({ ...yes, pass: false, remark_id: IDS.reqMine }).success).toBe(true);
    expect(answers({ ...yes, remark_id: IDS.reqMine }).success).toBe(false);
    // no text, photo or signature item is ever answered
    expect(answers({ ...yes, kind: "text" }).success).toBe(false);
    expect(answers({ ...yes, kind: "photo" }).success).toBe(false);
    expect(answers({ ...yes, kind: "signature" }).success).toBe(false);
    expect(answers({ ...yes, extra: 1 }).success).toBe(false);
    expect(InspectionAnswerSchema.safeParse(yes).success).toBe(true);
  });

  it("a checklist answer carries pass, text, a value or a photo; a generated work order its schedule", () => {
    const r = ROWS.resultOnMine;
    expect(ChecklistResultAppendSchema.safeParse({ ...r, pass: false }).success).toBe(true);
    expect(ChecklistResultAppendSchema.safeParse({ ...r, pass: null, value: 172.5 }).success).toBe(
      true,
    );
    expect(
      ChecklistResultAppendSchema.safeParse({ ...r, pass: null, value: Number.NaN }).success,
    ).toBe(false);
    expect(
      ChecklistResultAppendSchema.safeParse({ ...r, pass: null, blob_sha: "a".repeat(64) }).success,
    ).toBe(true);
    expect(
      ChecklistResultAppendSchema.safeParse({ ...r, pass: null, blob_sha: "abc" }).success,
    ).toBe(false);
    // contracts §108.4: a signature names the server's password confirmation
    const signed = { ...r, pass: null, blob_sha: "a".repeat(64), text: "Tom" };
    expect(
      ChecklistResultAppendSchema.safeParse({ ...signed, proof_id: IDS.woTheirs }).success,
    ).toBe(true);
    expect(ChecklistResultAppendSchema.safeParse({ ...signed, proof_id: "nope" }).success).toBe(
      false,
    );
    expect(
      WorkOrderInsertSchema.safeParse({
        ...payload(ROWS.woMine),
        source_work_order_id: IDS.woTheirs,
      }).success,
    ).toBe(true);
    expect(ChecklistResultAppendSchema.safeParse({ ...r, pass: null, text: "Low" }).success).toBe(
      true,
    );
    expect(ChecklistResultAppendSchema.safeParse({ ...r, pass: null, text: "   " }).success).toBe(
      false,
    );
    expect(ChecklistResultAppendSchema.safeParse({ ...r, pass: undefined }).success).toBe(false);
    expect(ChecklistResultAppendSchema.safeParse({ ...r, pass: "yes" }).success).toBe(false);
    expect(
      WorkOrderInsertSchema.safeParse({
        ...payload(ROWS.woMine),
        type: "preventive",
        source_pm_id: IDS.pmA,
        checklist_snapshot: ROWS.pmA.checklist,
      }).success,
    ).toBe(true);
  });

  it("meters: a name, a unit of 1–20 characters, counter by default; a reading is a finite value at a moment (contracts §38)", () => {
    const base = payload(ROWS.meterA);
    const { kind, ...bare } = base;
    expect(MeterInsertSchema.parse(bare)).toMatchObject({ kind: "counter" });
    expect(MeterInsertSchema.safeParse({ ...base, kind: "gauge", unit: "°C" }).success).toBe(true);
    expect(MeterInsertSchema.safeParse({ ...base, unit: "" }).success).toBe(false);
    expect(MeterInsertSchema.safeParse({ ...base, unit: "u".repeat(21) }).success).toBe(false);
    expect(MeterInsertSchema.safeParse({ ...base, asset_id: null }).success).toBe(false);
    expect(MeterUpdateSchema.parse({ note: "Reset at overhaul", updated_at: T0 })).toEqual({
      note: "Reset at overhaul",
      updated_at: T0,
    });
    const r = ROWS.readingOnMeterA;
    const { reset, ...noReset } = r;
    expect(MeterReadingAppendSchema.parse(noReset)).toMatchObject({ reset: false });
    expect(MeterReadingAppendSchema.safeParse({ ...r, reset: true, value: 0 }).success).toBe(true);
    expect(MeterReadingAppendSchema.safeParse({ ...r, value: "12" }).success).toBe(false);
    expect(MeterReadingAppendSchema.safeParse({ ...r, read_at: -1 }).success).toBe(false);
    expect(MeterReadingAppendSchema.safeParse({ ...r, note: "" }).success).toBe(false);
    expect(MeterReadingAppendSchema.safeParse({ ...r, work_order_id: IDS.woMine }).success).toBe(
      true,
    );
  });

  it("parts: bounded texts, non-negative cost and minimum, a unit of pc by default (contracts §35)", () => {
    const base = payload(ROWS.partA);
    const parsed = PartInsertSchema.safeParse({ ...base, unit: undefined, bin: " B-07 " });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ unit: "pc", bin: "B-07" });
    expect(PartInsertSchema.safeParse({ ...base, code: null, min_qty: null }).success).toBe(true);
    expect(PartInsertSchema.safeParse({ ...base, name: " " }).success).toBe(false);
    expect(PartInsertSchema.safeParse({ ...base, min_qty: -0.5 }).success).toBe(false);
    // contracts §72.1: a maximum like the minimum (its order against the minimum is the authority's)
    expect(PartInsertSchema.safeParse({ ...base, min_qty: 10, max_qty: 50 }).success).toBe(true);
    expect(PartInsertSchema.safeParse({ ...base, max_qty: null }).success).toBe(true);
    expect(PartInsertSchema.safeParse({ ...base, max_qty: -1 }).success).toBe(false);
    expect(PartUpdateSchema.safeParse({ max_qty: 5, updated_at: T0 }).success).toBe(true);
    expect(PartInsertSchema.safeParse({ ...base, unit_cost: Number.NaN }).success).toBe(false);
    expect(PartInsertSchema.safeParse({ ...base, bin: "x".repeat(41) }).success).toBe(false);
    expect(PartInsertSchema.safeParse({ ...base, unit: "x".repeat(17) }).success).toBe(false);
    expect(PartInsertSchema.safeParse({ ...base, category_id: IDS.categoryPart }).success).toBe(
      true,
    );
    // an update leaves the unit alone unless it is in the patch (no default sneaks in)
    const update = PartUpdateSchema.safeParse({ min_qty: 3, updated_at: T0 });
    expect(update.success).toBe(true);
    expect(update.data).toEqual({ min_qty: 3, updated_at: T0 });
    // the storeroom's name and code default to the server's
    const room = StoreroomInsertSchema.safeParse({
      ...payload(ROWS.storeroomA),
      name: undefined,
      code: undefined,
    });
    expect(room.data).toMatchObject({ name: "Storeroom", code: "MAIN" });
    // part categories are a scope of their own
    expect(CategoryInsertSchema.safeParse({ ...payload(ROWS.categoryPart) }).success).toBe(true);
    // the org may name a part code format
    expect(
      OrgUpdateSchema.safeParse({ settings: { part_code_format: "SP-{n:5}" }, updated_at: T0 })
        .success,
    ).toBe(true);
  });

  it("labour and cost: whole minutes 1–1440, a rate ≥ 0 or none, a labelled amount ≥ 0; helpers are ids (contracts §40)", () => {
    const entry = ROWS.laborOnTheirs;
    expect(LaborEntryAppendSchema.safeParse(entry).success).toBe(true);
    expect(LaborEntryAppendSchema.safeParse({ ...entry, rate_at: null }).success).toBe(true);
    expect(LaborEntryAppendSchema.safeParse({ ...entry, minutes: 0 }).success).toBe(false);
    expect(LaborEntryAppendSchema.safeParse({ ...entry, minutes: 90.5 }).success).toBe(false);
    expect(LaborEntryAppendSchema.safeParse({ ...entry, minutes: 1_440 }).success).toBe(true);
    expect(LaborEntryAppendSchema.safeParse({ ...entry, rate_at: -1 }).success).toBe(false);
    const { worked_on: _day, ...noDay } = entry;
    expect(LaborEntryAppendSchema.safeParse(noDay).success).toBe(false);
    expect(LaborEntryAppendSchema.safeParse({ ...entry, note: "" }).success).toBe(false);
    const cost = ROWS.costOnTheirs;
    expect(AdditionalCostAppendSchema.safeParse(cost).success).toBe(true);
    expect(AdditionalCostAppendSchema.safeParse({ ...cost, amount: 0 }).success).toBe(true);
    expect(AdditionalCostAppendSchema.safeParse({ ...cost, label: " " }).success).toBe(false);
    expect(AdditionalCostAppendSchema.safeParse({ ...cost, label: "x".repeat(81) }).success).toBe(
      false,
    );
    expect(AdditionalCostAppendSchema.safeParse({ ...cost, amount: Number.NaN }).success).toBe(
      false,
    );
    // helpers on the work order: a list of ids, null to clear, never a bare string
    const now = T0 + 1;
    const helpers = (helper_ids: unknown) =>
      WorkOrderUpdateSchema.safeParse({ helper_ids, updated_at: now }).success;
    expect(helpers([IDS.operator, IDS.manager])).toBe(true);
    expect(helpers([])).toBe(true);
    expect(helpers(null)).toBe(true);
    expect(helpers(IDS.operator)).toBe(false);
    expect(helpers(["nope"])).toBe(false);
    expect(helpers(Array.from({ length: 21 }, (_, i) => ulid(T0 + 300 + i)))).toBe(false);
  });

  it("categories: a name of 1–80 characters and one of the three scopes (contracts §28, §35)", () => {
    const base = payload(ROWS.categoryAsset);
    expect(CategoryInsertSchema.safeParse({ ...base, name: "  Utilities  " }).data?.name).toBe(
      "Utilities",
    );
    expect(CategoryInsertSchema.safeParse({ ...base, name: " " }).success).toBe(false);
    expect(CategoryInsertSchema.safeParse({ ...base, name: "x".repeat(81) }).success).toBe(false);
    expect(CategoryInsertSchema.safeParse({ ...base, applies_to: "work_order" }).success).toBe(
      true,
    );
    expect(CategoryInsertSchema.safeParse({ ...base, applies_to: undefined }).success).toBe(false);
    // assets and work orders carry one (or none)
    const asset = { ...payload(ROWS.assetA), category_id: IDS.categoryAsset };
    expect(AssetInsertSchema.safeParse(asset).success).toBe(true);
    expect(AssetInsertSchema.safeParse({ ...asset, category_id: "packaging" }).success).toBe(false);
    expect(WorkOrderUpdateSchema.safeParse({ category_id: null, updated_at: T0 }).success).toBe(
      true,
    );
  });

  it("downtime: required asset and start, no reason by default, a short note (contracts §29, §144)", () => {
    const base = payload(ROWS.downMine);
    const { reason: _reason, ...withoutReason } = base;
    expect(DowntimeEventInsertSchema.parse(withoutReason).reason).toBe("unspecified");
    for (const reason of ["operator_error", "bad_material", "unspecified"]) {
      expect(DowntimeEventInsertSchema.safeParse({ ...base, reason }).success, reason).toBe(true);
    }
    expect(DowntimeEventInsertSchema.safeParse({ ...base, reason: "crane" }).success).toBe(false);
    for (const missing of ["asset_id", "started_at", "site_id"]) {
      const { [missing]: _gone, ...rest } = base;
      expect(DowntimeEventInsertSchema.safeParse(rest).success, missing).toBe(false);
    }
    expect(DowntimeEventInsertSchema.safeParse({ ...base, note: "n".repeat(2_001) }).success).toBe(
      false,
    );
    expect(DowntimeEventInsertSchema.safeParse({ ...base, started_at: -1 }).success).toBe(false);
    // the end before the start is the authority's invariant, not the schema's
    expect(
      DowntimeEventInsertSchema.safeParse({ ...base, started_at: T0, ended_at: T0 - 1 }).success,
    ).toBe(true);
    // an update that ends it carries only the end
    expect(
      DowntimeEventUpdateSchema.parse({ ended_at: T0 + 60_000, updated_at: T0 + 60_000 }),
    ).toEqual({ ended_at: T0 + 60_000, updated_at: T0 + 60_000 });
  });

  it("documents: bounded texts, kinds and access classes; a link may be revived (contracts §27)", () => {
    const doc = payload(ROWS.docA);
    expect(
      DocumentInsertSchema.parse({ ...doc, kind: undefined, access_class: undefined }),
    ).toMatchObject({
      kind: "manual",
      access_class: "general",
    });
    expect(DocumentInsertSchema.safeParse({ ...doc, access_class: "restricted" }).success).toBe(
      true,
    );
    expect(DocumentInsertSchema.safeParse({ ...doc, title: " " }).success).toBe(false);
    expect(DocumentInsertSchema.safeParse({ ...doc, description: "x".repeat(5_001) }).success).toBe(
      false,
    );
    expect(DocumentUpdateSchema.parse({ title: "Manual", updated_at: T0 })).toEqual({
      title: "Manual",
      updated_at: T0,
    });
    const rev = ROWS.revisionOnDocA;
    expect(DocumentRevisionAppendSchema.safeParse({ ...rev, label: "x".repeat(41) }).success).toBe(
      false,
    );
    expect(DocumentRevisionAppendSchema.safeParse({ ...rev, file_name: "" }).success).toBe(false);
    expect(
      DocumentRevisionAppendSchema.safeParse({ ...rev, file_name: "a".repeat(256) }).success,
    ).toBe(false);
    expect(
      DocumentRevisionAppendSchema.safeParse({ ...rev, note: "n".repeat(2_001) }).success,
    ).toBe(false);
    expect(DocumentRevisionAppendSchema.safeParse({ ...rev, size: -1 }).success).toBe(false);
    expect(DocumentRevisionAppendSchema.safeParse({ ...rev, label: null }).success).toBe(true);
    // unlink is a delete; linking again clears deleted_at, never sets it through an update
    expect(
      DocumentLinkUpdateSchema.safeParse({ deleted_at: null, deleted_by: null, updated_at: T0 })
        .success,
    ).toBe(true);
    expect(DocumentLinkUpdateSchema.safeParse({ deleted_at: T0, updated_at: T0 }).success).toBe(
      false,
    );
    expect(DocumentLinkInsertSchema.parse(payload(ROWS.linkOnDocA))).toMatchObject({
      pinned: true,
    });
    expect(
      DocumentLinkInsertSchema.parse({ ...payload(ROWS.linkOnDocA), pinned: undefined }).pinned,
    ).toBe(false);
  });

  it("custom fields: a slug key, a label of 1–80, distinct options for a select, scalar values (contracts §41)", () => {
    const def = payload(ROWS.defVoltage);
    expect(CustomFieldDefInsertSchema.safeParse(def).success).toBe(true);
    expect(CustomFieldDefInsertSchema.safeParse({ ...def, key: "volt-age" }).success).toBe(false);
    expect(CustomFieldDefInsertSchema.safeParse({ ...def, key: "a".repeat(41) }).success).toBe(
      false,
    );
    expect(CustomFieldDefInsertSchema.safeParse({ ...def, label: " " }).success).toBe(false);
    expect(CustomFieldDefInsertSchema.safeParse({ ...def, kind: "url" }).success).toBe(false);
    expect(CustomFieldDefInsertSchema.safeParse({ ...def, entity: "part" }).success).toBe(false);
    expect(CustomFieldDefInsertSchema.safeParse({ ...def, options: [] }).success).toBe(false);
    expect(
      CustomFieldDefInsertSchema.safeParse({ ...def, options: ["480 V", "480 V"] }).success,
    ).toBe(false);
    expect(
      CustomFieldDefInsertSchema.safeParse({
        ...def,
        options: Array.from({ length: 51 }, (_, i) => `o${i}`),
      }).success,
    ).toBe(false);
    // defaults are create-only: an update that leaves them out fills nothing in
    const parsedDef = CustomFieldDefInsertSchema.parse({
      ...def,
      required_on_close: undefined,
      position: undefined,
    });
    expect(parsedDef.required_on_close).toBe(false);
    expect(parsedDef.position).toBe(0);
    expect(
      CustomFieldDefUpdateSchema.parse({ label: "Voltage (nominal)", updated_at: T0 }),
    ).toEqual({
      label: "Voltage (nominal)",
      updated_at: T0,
    });
    expect(CustomFieldDefUpdateSchema.safeParse({ key: "x", updated_at: T0 }).success).toBe(true);

    const value = payload(ROWS.valueOnAssetA);
    for (const v of ["480 V", 12.5, true, null]) {
      expect(CustomFieldValueInsertSchema.safeParse({ ...value, value: v }).success).toBe(true);
    }
    expect(CustomFieldValueInsertSchema.safeParse({ ...value, value: undefined }).success).toBe(
      true,
    );
    expect(CustomFieldValueInsertSchema.safeParse({ ...value, value: ["a"] }).success).toBe(false);
    expect(CustomFieldValueInsertSchema.safeParse({ ...value, value: Number.NaN }).success).toBe(
      false,
    );
    expect(
      CustomFieldValueInsertSchema.safeParse({ ...value, value: "x".repeat(2001) }).success,
    ).toBe(false);
    // contracts §65.2: requests carry custom values too; nothing else does
    expect(CustomFieldValueInsertSchema.safeParse({ ...value, entity: "request" }).success).toBe(
      true,
    );
    expect(CustomFieldValueInsertSchema.safeParse({ ...value, entity: "part" }).success).toBe(
      false,
    );
    expect(parsedDef.on_report).toBe(false);
    expect(parsedDef.required).toBe(false);
    expect(
      CustomFieldDefInsertSchema.safeParse({
        ...def,
        entity: "request",
        on_report: true,
        required: true,
      }).success,
    ).toBe(true);
    expect(CustomFieldValueUpdateSchema.parse({ value: null, updated_at: T0 })).toEqual({
      value: null,
      updated_at: T0,
    });
    // the org setting: names of the built-ins and cf:<id>, each once
    const ok = { settings: { required_close_fields: ["cause", `cf:${IDS.defPermit}`] } };
    expect(OrgUpdateSchema.safeParse({ ...ok, updated_at: T0 }).success).toBe(true);
    for (const bad of [["title"], ["cf:nope"], ["cause", "cause"], "cause"]) {
      expect(
        OrgUpdateSchema.safeParse({
          settings: { required_close_fields: bad },
          updated_at: T0,
        }).success,
      ).toBe(false);
    }
  });

  it("org settings: a number format holds {n} exactly once, 1–32 characters (contracts §44)", () => {
    const ok = (settings: Record<string, unknown>) =>
      OrgUpdateSchema.safeParse({ settings, updated_at: T0 });
    for (const key of [
      "wo_number_format",
      "request_number_format",
      "asset_code_format",
      "part_code_format",
    ]) {
      for (const good of ["WO-{n}", "{n}", "M-{n:3}", "REQ-{n:9}", `${"x".repeat(29)}{n}`]) {
        expect(ok({ [key]: good }).success, `${key}=${good}`).toBe(true);
      }
      for (const bad of [
        "WO-",
        "WO-{n}-{n}",
        "{n:0}",
        "{n:10}",
        "{n:04}",
        "",
        `${"x".repeat(30)}{n}`,
      ]) {
        const r = ok({ [key]: bad });
        expect(r.success, `${key}=${bad}`).toBe(false);
        if (bad !== "" && bad.length <= 32) {
          expect(r.error?.issues[0]?.message).toBe("format_invalid");
          expect(r.error?.issues[0]?.path).toEqual(["settings", key]);
        }
      }
      expect(ok({ [key]: 12 }).success).toBe(false);
    }
    // all four at once, beside the other keys
    expect(
      ok({
        wo_number_format: "M-{n:3}",
        request_number_format: "R{n}",
        asset_code_format: "EQ-{n:5}",
        part_code_format: "SP-{n}",
        anonymous_reports: false,
      }).success,
    ).toBe(true);
    expect(ok({}).success).toBe(true);
  });

  it("org settings: anonymous reports are on unless explicitly off", () => {
    expect(
      OrgUpdateSchema.safeParse({ settings: { anonymous_reports: false }, updated_at: T0 }).success,
    ).toBe(true);
    expect(
      OrgUpdateSchema.safeParse({ settings: { anonymous_reports: "no" }, updated_at: T0 }).success,
    ).toBe(false);
    expect(reportsEnabled(null)).toBe(true);
    expect(reportsEnabled({})).toBe(true);
    expect(reportsEnabled({ wo_number_format: "WO-{n}" })).toBe(true);
    expect(reportsEnabled({ anonymous_reports: true })).toBe(true);
    expect(reportsEnabled({ anonymous_reports: false })).toBe(false);
  });

  it("org settings: the logo is a blob's sha256, absent = no logo (contracts §66.1)", () => {
    const parse = (settings: unknown) =>
      OrgUpdateSchema.safeParse({ settings, updated_at: T0 }).success;
    expect(parse({ logo_sha: "a".repeat(64) })).toBe(true);
    expect(parse({ anonymous_reports: false, logo_sha: "0123456789abcdef".repeat(4) })).toBe(true);
    expect(parse({ logo_sha: "A".repeat(64) })).toBe(false);
    expect(parse({ logo_sha: "a".repeat(63) })).toBe(false);
    expect(parse({ logo_sha: null })).toBe(false);
    expect(parse({ logo: "a".repeat(64) })).toBe(false);
  });

  it("org settings: the file limit is a whole number of MB from 1 to 200 (contracts §74.1)", () => {
    const parse = (settings: unknown) =>
      OrgUpdateSchema.safeParse({ settings, updated_at: T0 }).success;
    expect(parse({ max_file_mb: 1 })).toBe(true);
    expect(parse({ max_file_mb: 25, logo_sha: "a".repeat(64) })).toBe(true);
    expect(parse({ max_file_mb: 200 })).toBe(true);
    expect(parse({ max_file_mb: 0 })).toBe(false);
    expect(parse({ max_file_mb: 201 })).toBe(false);
    expect(parse({ max_file_mb: 2.5 })).toBe(false);
    expect(parse({ max_file_mb: "25" })).toBe(false);
    expect(parse({ max_file_mb: null })).toBe(false);
  });

  // ----- contracts §45 (track UX): the module switches -----
  it("org settings: modules.parts is a switch that is on unless explicitly off (contracts §45)", () => {
    const parse = (settings: unknown) =>
      OrgUpdateSchema.safeParse({ settings, updated_at: T0 }).success;
    expect(parse({ modules: { parts: false } })).toBe(true);
    expect(parse({ modules: { parts: true } })).toBe(true);
    expect(parse({ modules: {} })).toBe(true);
    expect(parse({ modules: { parts: "off" } })).toBe(false);
    // Contracts §95.1: documents became a module; a key outside `ORG_MODULES` is still refused.
    expect(parse({ modules: { documents: false } })).toBe(true);
    expect(parse({ modules: { invoices: false } })).toBe(false);
    expect(parse({ modules: null })).toBe(false);
    expect(partsEnabled(null)).toBe(true);
    expect(partsEnabled(undefined)).toBe(true);
    expect(partsEnabled({})).toBe(true);
    expect(partsEnabled({ anonymous_reports: false })).toBe(true);
    expect(partsEnabled({ modules: {} })).toBe(true);
    expect(partsEnabled({ modules: { parts: true } })).toBe(true);
    expect(partsEnabled({ modules: { parts: false } })).toBe(false);
    expect(partsEnabled({ modules: null })).toBe(true);
  });
  // ----- end contracts §45 -----

  it("org settings: the address for links is https://host[:port] and nothing else (contracts §32)", () => {
    const ok = (link_url: unknown) =>
      OrgUpdateSchema.safeParse({ settings: { link_url }, updated_at: T0 }).success;
    for (const good of [
      "https://192.168.1.44:8434",
      "https://plant-pc.local:8434",
      "https://cmms.example.com",
      "https://CMMS.Example.com:443",
      "https://[fd00::1]:8434",
    ]) {
      expect(ok(good), good).toBe(true);
      expect(isLinkUrl(good), good).toBe(true);
    }
    for (const bad of [
      "http://192.168.1.44:8434",
      "https://192.168.1.44:8434/",
      "https://192.168.1.44:8434/work-orders",
      "https://192.168.1.44:8434?x=1",
      "https://user@192.168.1.44:8434",
      "https://192.168.1.44:0",
      "https://192.168.1.44:65536",
      "https://-bad-.example.com",
      "https://",
      "192.168.1.44:8434",
      " https://192.168.1.44:8434",
      `https://${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(40)}.com`,
      "",
      8434,
    ]) {
      expect(ok(bad), String(bad)).toBe(false);
      expect(isLinkUrl(bad), String(bad)).toBe(false);
    }
    expect(linkUrlSetting({ link_url: "https://10.0.0.5:8434", anonymous_reports: false })).toBe(
      "https://10.0.0.5:8434",
    );
    expect(linkUrlSetting({ link_url: "https://10.0.0.5:8434/" })).toBeNull();
    expect(linkUrlSetting({ wo_number_format: "WO-{n}" })).toBeNull();
    expect(linkUrlSetting(null)).toBeNull();
  });

  it("notification params are flat and small; the kind and the entity are closed sets (contracts §25)", () => {
    const base = payload(ROWS.notifOperator);
    expect(parsePayload("notification", "create", base).ok).toBe(true);
    const nested = { ...base, params: { title: { en: "x" } } };
    expect(parsePayload("notification", "create", nested).ok).toBe(false);
    // the daily digest is the widest notification (contracts §169.3): 24 params, not 25
    const wide = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`k${i}`, i]));
    expect(parsePayload("notification", "create", { ...base, params: wide }).ok).toBe(true);
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
    expect(parsePayload("notification", "create", { ...base, params: many }).ok).toBe(false);
    expect(parsePayload("notification", "create", { ...base, entity: "org" }).ok).toBe(false);
    expect(parsePayload("notification", "create", { ...base, text: "Hello" }).ok).toBe(false);
    const read = { read_at: T0 + 5, updated_at: T0 + 5 };
    expect(parsePayload("notification", "update", read).ok).toBe(true);
  });

  it("a timer moves only its start; estimates are whole minutes 1–10080 (contracts §64)", () => {
    const base = payload(ROWS.timerTheirs);
    expect(parsePayload("work_timer", "create", { ...base, started_at: null }).ok).toBe(true);
    const stop = { started_at: null, updated_at: T0 + 5 };
    expect(parsePayload("work_timer", "update", stop).ok).toBe(true);
    expect(parsePayload("work_timer", "update", { started_at: T0, updated_at: T0 }).ok).toBe(true);
    for (const moved of [{ person_id: IDS.manager }, { work_order_id: IDS.woMine }]) {
      expect(parsePayload("work_timer", "update", { ...moved, updated_at: T0 }).ok).toBe(false);
    }
    const wo = payload(ROWS.woMine);
    const pm = payload(ROWS.pmA);
    for (const [ok, estimate_min] of [
      [true, 1],
      [true, 90],
      [true, 10_080],
      [true, null],
      [false, 0],
      [false, 10_081],
      [false, 1.5],
    ] as const) {
      expect(parsePayload("work_order", "create", { ...wo, estimate_min }).ok).toBe(ok);
      expect(parsePayload("pm_schedule", "create", { ...pm, estimate_min }).ok).toBe(ok);
      const patch = { estimate_min, updated_at: T0 };
      expect(parsePayload("work_order", "update", patch).ok).toBe(ok);
      expect(parsePayload("pm_schedule", "update", patch).ok).toBe(ok);
    }
  });

  it("a round's asset: the skip and the order change, the work order, asset and site never; a schedule lists at most 50 distinct assets (contracts §62)", () => {
    const base = payload(ROWS.roundAssetOnMine);
    expect(parsePayload("work_order_asset", "create", base).ok).toBe(true);
    expect(parsePayload("work_order_asset", "create", { ...base, position: -1 }).ok).toBe(false);
    expect(parsePayload("work_order_asset", "create", { ...base, skipped_reason: " " }).ok).toBe(
      false,
    );
    const skip = { skipped_reason: "No access", updated_at: T0 + 5 };
    expect(parsePayload("work_order_asset", "update", skip).ok).toBe(true);
    const unskip = { skipped_reason: null, updated_at: T0 + 6 };
    expect(parsePayload("work_order_asset", "update", unskip).ok).toBe(true);
    expect(parsePayload("work_order_asset", "update", { position: 3, updated_at: T0 }).ok).toBe(
      true,
    );
    for (const moved of ["work_order_id", "asset_id", "site_id"]) {
      const patch = { [moved]: IDS.woTheirs, updated_at: T0 + 7 };
      expect(parsePayload("work_order_asset", "update", patch).ok).toBe(false);
    }
    const pm = payload(ROWS.pmA);
    const ids = Array.from({ length: 50 }, (_, i) => ulid(T0 + 5000 + i));
    expect(parsePayload("pm_schedule", "create", { ...pm, asset_ids: ids }).ok).toBe(true);
    const many = [...ids, ulid(T0 + 6000)];
    expect(parsePayload("pm_schedule", "create", { ...pm, asset_ids: many }).ok).toBe(false);
    const twice = [IDS.assetB, IDS.assetB];
    expect(parsePayload("pm_schedule", "create", { ...pm, asset_ids: twice }).ok).toBe(false);
    expect(parsePayload("pm_schedule", "create", { ...pm, asset_ids: null }).ok).toBe(true);
    const answer = { ...ROWS.resultOnMine, asset_id: IDS.assetB };
    expect(ChecklistResultAppendSchema.safeParse(answer).success).toBe(true);
    expect(ChecklistResultAppendSchema.safeParse({ ...answer, asset_id: "x" }).success).toBe(false);
  });

  it("a saved view has a name up to 60, a query up to 2000 without ?, one of five lists (contracts §56)", () => {
    const base = payload(ROWS.viewManager);
    expect(parsePayload("saved_view", "create", base).ok).toBe(true);
    expect(parsePayload("saved_view", "create", { ...base, name: "x".repeat(60) }).ok).toBe(true);
    expect(parsePayload("saved_view", "create", { ...base, name: "x".repeat(61) }).ok).toBe(false);
    expect(parsePayload("saved_view", "create", { ...base, name: "   " }).ok).toBe(false);
    expect(parsePayload("saved_view", "create", { ...base, query: "" }).ok).toBe(true);
    const long = `q=${"a".repeat(1998)}`;
    expect(parsePayload("saved_view", "create", { ...base, query: long }).ok).toBe(true);
    expect(parsePayload("saved_view", "create", { ...base, query: `${long}b` }).ok).toBe(false);
    expect(parsePayload("saved_view", "create", { ...base, query: "?q=pump" }).ok).toBe(false);
    // contracts §70.1: the document and procedure lists save views too; §84.1 the vendor list
    for (const list of [
      "work_orders",
      "requests",
      "assets",
      "parts",
      "pm",
      "documents",
      "procedures",
      "vendors",
      // contracts §103.9: the purchase order list
      "purchase_orders",
    ]) {
      expect(parsePayload("saved_view", "create", { ...base, list }).ok).toBe(true);
    }
    const rename = { name: "Urgent", position: 2.5, updated_at: T0 + 5 };
    expect(parsePayload("saved_view", "update", rename).ok).toBe(true);
  });

  it("a shift has a name up to 60, HH:MM times and distinct ISO weekdays; a roster line has dates in order and keeps its person, shift and site (contracts §88)", () => {
    const shift = payload(ROWS.shiftNight);
    const ok = (p: Record<string, unknown>) => parsePayload("shift", "create", p).ok;
    expect(ok(shift)).toBe(true);
    expect(ok({ ...shift, starts: "07:00", ends: "07:00" })).toBe(true);
    expect(ok({ ...shift, name: "x".repeat(60) })).toBe(true);
    expect(ok({ ...shift, name: "x".repeat(61) })).toBe(false);
    expect(ok({ ...shift, name: " " })).toBe(false);
    for (const time of ["7:00", "24:00", "07:60", "0700", "", "07:00:00"]) {
      expect(ok({ ...shift, starts: time }), time).toBe(false);
    }
    expect(ok({ ...shift, days: [7] })).toBe(true);
    for (const days of [[], [0], [8], [1, 1], [1.5], ["1"]]) {
      expect(ok({ ...shift, days }), JSON.stringify(days)).toBe(false);
    }
    expect(ok({ ...shift, site_id: null })).toBe(false);
    expect(parsePayload("shift", "update", { ends: "06:30", updated_at: T0 }).ok).toBe(true);
    expect(parsePayload("shift", "update", { site_id: IDS.siteB, updated_at: T0 }).ok).toBe(false);

    const line = payload(ROWS.lineOperator);
    const lineOk = (p: Record<string, unknown>) => parsePayload("shift_assignment", "create", p).ok;
    expect(lineOk(line)).toBe(true);
    expect(lineOk({ ...line, to_date: null })).toBe(true);
    expect(lineOk({ ...line, to_date: line.from_date })).toBe(true);
    expect(lineOk({ ...line, to_date: "2026-09-30" })).toBe(false);
    expect(lineOk({ ...line, from_date: "2026-02-30" })).toBe(false);
    expect(lineOk({ ...line, from_date: "2026-10-1" })).toBe(false);
    const update = (p: Record<string, unknown>) =>
      parsePayload("shift_assignment", "update", { ...p, updated_at: T0 }).ok;
    expect(update({ to_date: "2027-01-31" })).toBe(true);
    expect(update({ from_date: "2027-02-01", to_date: "2027-01-31" })).toBe(false);
    expect(update({ shift_id: IDS.shiftDay })).toBe(false);
    expect(update({ person_id: IDS.manager })).toBe(false);
    expect(update({ site_id: IDS.siteB })).toBe(false);
  });

  it("a team has a name up to 80, at most 100 distinct members and a lead among them; work orders and schedules carry a team (contracts §69)", () => {
    const base = payload(ROWS.teamA);
    expect(parsePayload("team", "create", base).ok).toBe(true);
    expect(parsePayload("team", "create", { ...base, site_id: null }).ok).toBe(true);
    expect(parsePayload("team", "create", { ...base, name: "x".repeat(80) }).ok).toBe(true);
    expect(parsePayload("team", "create", { ...base, name: "x".repeat(81) }).ok).toBe(false);
    expect(parsePayload("team", "create", { ...base, name: "  " }).ok).toBe(false);
    expect(parsePayload("team", "create", { ...base, member_ids: [] }).ok).toBe(false);
    expect(parsePayload("team", "create", { ...base, member_ids: [], lead_id: null }).ok).toBe(
      true,
    );
    const twice = [IDS.technician, IDS.technician];
    expect(parsePayload("team", "create", { ...base, member_ids: twice }).ok).toBe(false);
    const many = Array.from({ length: 101 }, (_, i) => ulid(T0 + 10_000 + i));
    expect(parsePayload("team", "create", { ...base, member_ids: many, lead_id: null }).ok).toBe(
      false,
    );
    expect(
      parsePayload("team", "create", { ...base, member_ids: many.slice(0, 100), lead_id: null }).ok,
    ).toBe(true);
    // an update judges the lead against the members only when both come in the patch
    expect(parsePayload("team", "update", { lead_id: IDS.manager, updated_at: T0 }).ok).toBe(true);
    expect(
      parsePayload("team", "update", {
        lead_id: IDS.manager,
        member_ids: [IDS.technician],
        updated_at: T0,
      }).ok,
    ).toBe(false);
    expect(parsePayload("team", "create", { ...base, extra: 1 }).ok).toBe(false);
    expect(
      parsePayload("work_order", "create", { ...payload(ROWS.woMine), team_id: IDS.teamA }).ok,
    ).toBe(true);
    expect(parsePayload("work_order", "update", { team_id: null, updated_at: T0 }).ok).toBe(true);
    expect(parsePayload("work_order", "update", { team_id: "x", updated_at: T0 }).ok).toBe(false);
    expect(parsePayload("pm_schedule", "update", { team_id: IDS.teamA, updated_at: T0 }).ok).toBe(
      true,
    );
  });

  it("a work order template has a name up to 80 and optional defaults; a work order carries its template (contracts §77)", () => {
    const base = payload(ROWS.tplA);
    const ok = (p: Record<string, unknown>) => parsePayload("work_order_template", "create", p).ok;
    expect(ok(base)).toBe(true);
    expect(ok({ ...base, site_id: null })).toBe(true);
    expect(ok({ id: base.id, created_at: T0, updated_at: T0, name: "Bare" })).toBe(true);
    expect(ok({ ...base, name: "x".repeat(80) })).toBe(true);
    expect(ok({ ...base, name: "x".repeat(81) })).toBe(false);
    expect(ok({ ...base, name: " " })).toBe(false);
    expect(ok({ ...base, estimate_min: 0 })).toBe(false);
    expect(ok({ ...base, type: "urgent" })).toBe(false);
    expect(ok({ ...base, priority: null, type: null, title: null })).toBe(true);
    expect(ok({ ...base, custom_values: { a: "x", b: 2, c: true, d: null } })).toBe(true);
    expect(ok({ ...base, custom_values: { a: { nested: 1 } } })).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, i]));
    expect(ok({ ...base, custom_values: many })).toBe(false);
    expect(ok({ ...base, extra: 1 })).toBe(false);
    // contracts §96.4: the scan a work order made from it asks for
    expect(ok({ ...base, require_scan: "both" })).toBe(true);
    expect(ok({ ...base, require_scan: null })).toBe(true);
    expect(ok({ ...base, require_scan: "always" })).toBe(false);
    expect(parsePayload("work_order_template", "update", { name: "Belt", updated_at: T0 }).ok).toBe(
      true,
    );
    expect(
      parsePayload("work_order", "create", { ...payload(ROWS.woMine), template_id: IDS.tplA }).ok,
    ).toBe(true);
    expect(
      parsePayload("work_order", "create", { ...payload(ROWS.woMine), template_id: "x" }).ok,
    ).toBe(false);
  });

  it("a vendor has a name up to 120 and optional contacts; assets and parts carry a vendor and a warranty (contracts §84)", () => {
    const base = payload(ROWS.vendorA);
    const ok = (p: Record<string, unknown>) => parsePayload("vendor", "create", p).ok;
    expect(ok(base)).toBe(true);
    expect(ok({ ...base, site_id: null })).toBe(true);
    expect(ok({ id: base.id, created_at: T0, updated_at: T0, name: "Bare" })).toBe(true);
    expect(ok({ ...base, name: "x".repeat(120) })).toBe(true);
    expect(ok({ ...base, name: "x".repeat(121) })).toBe(false);
    expect(ok({ ...base, name: "  " })).toBe(false);
    expect(ok({ ...base, phone: "x".repeat(41) })).toBe(false);
    expect(ok({ ...base, email: null, phone: null, website: null, contact: null })).toBe(true);
    expect(ok({ ...base, extra: 1 })).toBe(false);
    expect(parsePayload("vendor", "update", { name: "Acme", updated_at: T0 }).ok).toBe(true);
    const asset = payload(ROWS.assetA);
    const assetOk = (p: Record<string, unknown>) => parsePayload("asset", "create", p).ok;
    expect(
      assetOk({
        ...asset,
        vendor_id: IDS.vendorA,
        warranty_until: T0,
        service_contract: "Annual",
      }),
    ).toBe(true);
    expect(assetOk({ ...asset, warranty_until: -1 })).toBe(false);
    expect(assetOk({ ...asset, service_contract: "x".repeat(501) })).toBe(false);
    expect(assetOk({ ...asset, vendor_id: "x" })).toBe(false);
    expect(
      parsePayload("part", "create", { ...payload(ROWS.partA), vendor_id: IDS.vendorOrg }).ok,
    ).toBe(true);
  });

  it("an asset template has a name up to 80, optional defaults, PM lines by calendar or counter and one BOM line per part (contracts §85)", () => {
    const base = payload(ROWS.atplA);
    const ok = (p: Record<string, unknown>) => parsePayload("asset_template", "create", p).ok;
    expect(ok(base)).toBe(true);
    expect(ok({ ...base, site_id: null })).toBe(true);
    expect(ok({ id: base.id, created_at: T0, updated_at: T0, name: "Bare" })).toBe(true);
    expect(ok({ ...base, name: "x".repeat(80) })).toBe(true);
    expect(ok({ ...base, name: "x".repeat(81) })).toBe(false);
    expect(ok({ ...base, name: " " })).toBe(false);
    expect(ok({ ...base, kind: "robot" })).toBe(false);
    expect(ok({ ...base, criticality: "extreme" })).toBe(false);
    expect(ok({ ...base, kind: null, criticality: null, model: null })).toBe(true);
    expect(ok({ ...base, extra: 1 })).toBe(false);
    // contracts §96.2: a vendor (its scope is the authority's)
    expect(ok({ ...base, vendor_id: IDS.vendorOrg })).toBe(true);
    expect(ok({ ...base, vendor_id: null })).toBe(true);
    expect(ok({ ...base, vendor_id: "x" })).toBe(false);
    const cal = { title: "Grease", mode: "fixed", interval_count: 2, interval_unit: "week" };
    const meter = {
      title: "Oil",
      mode: "meter",
      meter_name: "Hours",
      meter_unit: "h",
      meter_interval: 250,
    };
    expect(ok({ ...base, pm: [cal, { ...cal, mode: "floating", lead_days: 5 }, meter] })).toBe(
      true,
    );
    expect(ok({ ...base, pm: [{ ...cal, interval_count: 0 }] })).toBe(false);
    expect(ok({ ...base, pm: [{ ...cal, interval_unit: null }] })).toBe(false);
    expect(ok({ ...base, pm: [{ ...cal, meter_name: "Hours" }] })).toBe(false);
    expect(ok({ ...base, pm: [{ ...meter, meter_unit: null }] })).toBe(false);
    expect(ok({ ...base, pm: [{ ...meter, meter_interval: 0 }] })).toBe(false);
    expect(ok({ ...base, pm: [{ ...meter, interval_count: 1 }] })).toBe(false);
    expect(ok({ ...base, pm: [{ ...meter, meter_lead: 10, estimate_min: 30 }] })).toBe(true);
    expect(ok({ ...base, pm: [{ ...cal, assignee_id: IDS.technician }] })).toBe(false);
    expect(ok({ ...base, pm: Array.from({ length: 20 }, () => cal) })).toBe(true);
    expect(ok({ ...base, pm: Array.from({ length: 21 }, () => cal) })).toBe(false);
    expect(
      ok({
        ...base,
        bom: [
          { part_id: IDS.part, qty: 2.5 },
          { part_id: IDS.partSiteB, qty: 1 },
        ],
      }),
    ).toBe(true);
    expect(
      ok({
        ...base,
        bom: [
          { part_id: IDS.part, qty: 1 },
          { part_id: IDS.part, qty: 2 },
        ],
      }),
    ).toBe(false);
    expect(ok({ ...base, bom: [{ part_id: IDS.part, qty: -1 }] })).toBe(false);
    expect(ok({ ...base, bom: [{ part_id: "x", qty: 1 }] })).toBe(false);
    const parts = Array.from({ length: 201 }, (_, i) => ({
      part_id: ulid(T0 + 10_000 + i),
      qty: 1,
    }));
    expect(ok({ ...base, bom: parts.slice(0, 200) })).toBe(true);
    expect(ok({ ...base, bom: parts })).toBe(false);
    expect(parsePayload("asset_template", "update", { pm: null, updated_at: T0 }).ok).toBe(true);
  });

  it("a scan confirms start, close or a round's item; by hand needs a reason up to 200, a scan has none; work orders and schedules ask for one (contracts §89)", () => {
    const ok = (p: Record<string, unknown>) => parsePayload("scan_confirmation", "append", p).ok;
    expect(ok(ROWS.scanOnMine)).toBe(true);
    expect(ok({ ...ROWS.scanOnMine, manual: undefined })).toBe(true);
    expect(ok({ ...ROWS.scanOnMine, moment: "item" })).toBe(true);
    expect(ok({ ...ROWS.scanOnMine, moment: "midway" })).toBe(false);
    expect(ok({ ...ROWS.scanOnMine, reason: "Because" })).toBe(false);
    expect(ok(ROWS.scanManual)).toBe(true);
    expect(ok({ ...ROWS.scanManual, reason: " " })).toBe(false);
    expect(ok({ ...ROWS.scanManual, reason: "x".repeat(200) })).toBe(true);
    expect(ok({ ...ROWS.scanManual, reason: "x".repeat(201) })).toBe(false);
    expect(ok({ ...ROWS.scanOnMine, asset_id: null })).toBe(false);
    expect(
      parsePayload("scan_confirmation", "retract", { ...ROWS.scanOnMine, retracts: IDS.woMine }).ok,
    ).toBe(true);
    for (const require_scan of ["none", "start", "close", "both"]) {
      expect(
        parsePayload("work_order", "create", { ...payload(ROWS.woMine), require_scan }).ok,
      ).toBe(true);
      expect(parsePayload("pm_schedule", "update", { require_scan, updated_at: T0 }).ok).toBe(true);
    }
    expect(
      parsePayload("work_order", "create", { ...payload(ROWS.woMine), require_scan: "always" }).ok,
    ).toBe(false);
    expect(parsePayload("work_order", "update", { require_scan: null, updated_at: T0 }).ok).toBe(
      false,
    );
  });

  it("a transition into a hold may name a hold reason of the plant's own: a ULID, null or absent, on append and retract alike (contracts §112.1)", () => {
    const def = ulid(T0 + 900);
    const hold = {
      work_order_id: IDS.woMine,
      from_status: "in_progress",
      to_status: "on_hold",
      reason: "other",
      by: IDS.operator,
      at: T0,
    };
    const ok = (kind: "append" | "retract", p: Record<string, unknown>) =>
      parsePayload("wo_status_transition", kind, p).ok;
    const id = ulid(T0 + 901);
    expect(ok("append", { id, ...hold })).toBe(true);
    expect(ok("append", { id, ...hold, reason_def_id: def })).toBe(true);
    expect(ok("append", { id, ...hold, reason_def_id: null })).toBe(true);
    expect(ok("append", { id, ...hold, reason_def_id: "crane" })).toBe(false);
    expect(ok("append", { id, ...hold, reason_def_id: "" })).toBe(false);
    // a retract copies the cancelled row, the key included
    expect(ok("retract", { id, ...hold, reason_def_id: def, retracts: ulid(T0 + 902) })).toBe(true);
    expect(ok("retract", { id, ...hold, reason_def_id: "x", retracts: ulid(T0 + 902) })).toBe(
      false,
    );
    // the rule that a hold has a reason stands
    expect(ok("append", { id, ...hold, reason: null, reason_def_id: def })).toBe(false);
  });

  it("work order payloads never carry a number (authority assigns it)", () => {
    expect(
      WorkOrderInsertSchema.safeParse({ ...payload(ROWS.woMine), number: "WO-9" }).success,
    ).toBe(false);
  });

  it("movement sign follows the reason", () => {
    const m = ROWS.consumptionByTech;
    expect(
      InventoryMovementAppendSchema.safeParse({ ...m, reason: "receipt", delta: -1 }).success,
    ).toBe(false);
    expect(
      InventoryMovementAppendSchema.safeParse({ ...m, reason: "adjustment", delta: -1 }).success,
    ).toBe(true);
    expect(
      InventoryMovementAppendSchema.safeParse({ ...m, delta: 0, reason: "adjustment" }).success,
    ).toBe(false);
  });

  it("retract payloads require retracts; append payloads forbid it", () => {
    const original = ROWS.commentOnMine;
    const correction = { ...original, id: ulid(), retracts: original.id };
    expect(parsePayload("comment", "retract", correction).ok).toBe(true);
    expect(parsePayload("comment", "retract", original).ok).toBe(false);
    expect(parsePayload("comment", "append", correction).ok).toBe(false);
  });

  it("delete payload is just deleted_at", () => {
    expect(DeletePayloadSchema.safeParse({ deleted_at: T0 }).success).toBe(true);
    expect(DeletePayloadSchema.safeParse({ deleted_at: T0, name: "x" }).success).toBe(false);
    expect(parsePayload("asset", "delete", { deleted_at: T0 }).ok).toBe(true);
  });

  it("ULIDs are 26 Crockford base32 characters", () => {
    expect(UlidSchema.safeParse(ulid()).success).toBe(true);
    expect(UlidSchema.safeParse("01ARZ3NDEKTSV4RRFFQ69G5FAV").success).toBe(true);
    expect(UlidSchema.safeParse("01ARZ3NDEKTSV4RRFFQ69G5FAI").success).toBe(false); // I not allowed
    expect(UlidSchema.safeParse("too-short").success).toBe(false);
  });

  it("rejection reasons name the entity, kind and field", () => {
    const result = parsePayload("asset", "create", { ...payload(ROWS.assetA), kind: "robot" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/invalid create payload for asset at kind/);
  });

  it("a parsed create payload inserts through Drizzle into the migrated tables", () => {
    const sqlite = new Database(":memory:");
    const driver = createBetterSqlite3Driver(":memory:");
    driver.close();
    // Reuse migrate() over a thin driver on the same connection.
    migrate({
      exec: (sql) => void sqlite.exec(sql),
      run: (sql, params) => {
        const info = sqlite.prepare(sql).run(...((params as unknown[]) ?? []));
        return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
      },
      all: (sql) => sqlite.prepare(sql).all() as never,
      get: (sql) => sqlite.prepare(sql).get() as never,
      transaction: (fn) => sqlite.transaction(fn)(),
      close: () => sqlite.close(),
    });
    const db = drizzle(sqlite);
    db.insert(tables.org).values(AssetFixtureDeps.org).run();
    db.insert(tables.site).values(AssetFixtureDeps.site).run();
    db.insert(tables.location).values(AssetFixtureDeps.location).run();
    const parsed = AssetInsertSchema.parse(payload(ROWS.assetA));
    db.insert(tables.asset).values(parsed).run();
    const stored = db.select().from(tables.asset).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.code).toBe("A-0001");
    expect(stored[0]?._clocks).toEqual({});
    sqlite.close();
  });
});

const AssetFixtureDeps = {
  org: { id: IDS.org, name: "Acme", created_at: T0, updated_at: T0 },
  site: {
    id: IDS.siteA,
    org_id: IDS.org,
    name: "Plant A",
    timezone: "UTC",
    locale: "en-US",
    currency: "USD",
    created_at: T0,
    updated_at: T0,
  },
  location: {
    id: IDS.locationA,
    site_id: IDS.siteA,
    name: "Line 1",
    created_at: T0,
    updated_at: T0,
  },
};

describe("components (contracts §37)", () => {
  it("an instance: serial and name required, a spare by default, a short note; a record names an action", () => {
    const base = payload(ROWS.componentSpare);
    const parsed = ComponentInstanceInsertSchema.parse({ ...base, status: undefined });
    expect(parsed.status).toBe("spare");
    expect(ComponentInstanceInsertSchema.safeParse({ ...base, serial: "" }).success).toBe(false);
    expect(
      ComponentInstanceInsertSchema.safeParse({ ...base, serial: "x".repeat(81) }).success,
    ).toBe(false);
    expect(ComponentInstanceInsertSchema.safeParse({ ...base, name: " " }).success).toBe(false);
    expect(ComponentInstanceInsertSchema.safeParse({ ...base, status: "broken" }).success).toBe(
      false,
    );
    expect(
      ComponentInstanceInsertSchema.safeParse({ ...base, note: "n".repeat(2001) }).success,
    ).toBe(false);
    // the serial is trimmed like a code typed on the floor
    expect(ComponentInstanceInsertSchema.parse({ ...base, serial: " SN-7 " }).serial).toBe("SN-7");
    // an update may move the status alone; it never fills in the create default
    const moved = ComponentInstanceUpdateSchema.parse({
      status: "removed",
      position_id: null,
      updated_at: T0,
    });
    expect(moved).toEqual({ status: "removed", position_id: null, updated_at: T0 });
    expect(ComponentInstanceUpdateSchema.parse({ name: "Pump head", updated_at: T0 })).toEqual({
      name: "Pump head",
      updated_at: T0,
    });
    const record = InstallationRecordAppendSchema.safeParse(ROWS.recordOnInstalled);
    expect(record.success).toBe(true);
    expect(
      InstallationRecordAppendSchema.safeParse({ ...ROWS.recordOnInstalled, action: "moved" })
        .success,
    ).toBe(false);
    expect(
      InstallationRecordAppendSchema.safeParse({ ...ROWS.recordOnInstalled, retracts: IDS.docA })
        .success,
    ).toBe(false);
  });
});

describe("GL codes and budgets (contracts §122)", () => {
  const code = payload(ROWS.glA);
  const budget = payload(ROWS.budgetGlA);

  it("a GL code: trimmed 1-40 code, 1-120 name, active by default, org-wide with a null site", () => {
    expect(
      GlCodeInsertSchema.parse({ ...code, code: " 5.1.02 ", active: undefined }),
    ).toMatchObject({
      code: "5.1.02",
      active: true,
    });
    expect(GlCodeInsertSchema.parse({ ...code, site_id: null }).site_id).toBeNull();
    expect(GlCodeInsertSchema.safeParse({ ...code, code: "" }).success).toBe(false);
    expect(GlCodeInsertSchema.safeParse({ ...code, code: "c".repeat(41) }).success).toBe(false);
    expect(GlCodeInsertSchema.safeParse({ ...code, code: "c".repeat(40) }).success).toBe(true);
    expect(GlCodeInsertSchema.safeParse({ ...code, name: " " }).success).toBe(false);
    expect(GlCodeInsertSchema.safeParse({ ...code, name: "n".repeat(121) }).success).toBe(false);
    expect(GlCodeInsertSchema.safeParse({ ...code, extra: 1 }).success).toBe(false);
    // an update never fills in the create default and has no deleted_at: a code is deactivated
    expect(GlCodeUpdateSchema.parse({ name: "Repairs", updated_at: T0 })).toEqual({
      name: "Repairs",
      updated_at: T0,
    });
    expect(GlCodeUpdateSchema.parse({ active: false, updated_at: T0 })).toEqual({
      active: false,
      updated_at: T0,
    });
    expect(GlCodeUpdateSchema.safeParse({ deleted_at: T0, updated_at: T0 }).success).toBe(false);
  });

  it("a budget: a site, a year 2000-2100, a money amount to the cent, a code or the site's total", () => {
    expect(BudgetInsertSchema.parse(budget)).toEqual(budget);
    const total = BudgetInsertSchema.parse({ ...budget, gl_code_id: undefined });
    expect(total.gl_code_id).toBeUndefined();
    expect(BudgetInsertSchema.safeParse({ ...budget, gl_code_id: null }).success).toBe(true);
    expect(BudgetInsertSchema.safeParse({ ...budget, site_id: null }).success).toBe(false);
    expect(BudgetInsertSchema.safeParse({ ...budget, year: 1999 }).success).toBe(false);
    expect(BudgetInsertSchema.safeParse({ ...budget, year: 2101 }).success).toBe(false);
    expect(BudgetInsertSchema.safeParse({ ...budget, year: 2026.5 }).success).toBe(false);
    expect(BudgetInsertSchema.safeParse({ ...budget, amount: -1 }).success).toBe(false);
    expect(BudgetInsertSchema.safeParse({ ...budget, amount: 1.005 }).success).toBe(false);
    expect(BudgetInsertSchema.safeParse({ ...budget, amount: 0 }).success).toBe(true);
    expect(BudgetUpdateSchema.parse({ amount: 12.5, updated_at: T0 })).toEqual({
      amount: 12.5,
      updated_at: T0,
    });
    expect(BudgetUpdateSchema.safeParse({ deleted_at: T0, updated_at: T0 }).success).toBe(false);
  });

  it("the three gl_code_id columns are optional and nullable on a category, a PO line and a cost", () => {
    const category = payload(ROWS.categoryWo);
    expect(CategoryInsertSchema.safeParse({ ...category, gl_code_id: IDS.glOrg }).success).toBe(
      true,
    );
    expect(CategoryInsertSchema.safeParse({ ...category, gl_code_id: null }).success).toBe(true);
    expect(CategoryInsertSchema.safeParse({ ...category, gl_code_id: "6100" }).success).toBe(false);
    const line = payload(ROWS.poLineA);
    expect(PurchaseOrderLineInsertSchema.safeParse({ ...line, gl_code_id: IDS.glA }).success).toBe(
      true,
    );
    expect(PurchaseOrderLineInsertSchema.safeParse(line).success).toBe(true);
    expect(PurchaseOrderLineUpdateSchema.parse({ gl_code_id: null, updated_at: T0 })).toEqual({
      gl_code_id: null,
      updated_at: T0,
    });
    const cost = ROWS.costOnMine;
    expect(AdditionalCostAppendSchema.safeParse({ ...cost, gl_code_id: IDS.glOrg }).success).toBe(
      true,
    );
    expect(AdditionalCostAppendSchema.safeParse({ ...cost, gl_code_id: null }).success).toBe(true);
    expect(AdditionalCostAppendSchema.safeParse(cost).success).toBe(true);
    expect(AdditionalCostAppendSchema.safeParse({ ...cost, gl_code_id: 7 }).success).toBe(false);
  });

  it("the fiscal start month is an integer 1-12 in the organization settings, or absent", () => {
    for (const month of [1, 4, 12])
      expect(OrgSettingsSchema.safeParse({ fiscal_year_start_month: month }).success).toBe(true);
    for (const bad of [0, 13, 4.5, "4", null])
      expect(
        OrgSettingsSchema.safeParse({ fiscal_year_start_month: bad }).success,
        String(bad),
      ).toBe(false);
    expect(OrgSettingsSchema.safeParse({}).success).toBe(true);
  });
});
