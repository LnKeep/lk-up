import fc from "fast-check";
import type { SqliteDriver } from "../src/driver.ts";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import { ulid } from "../src/ids.ts";
import { migrate } from "../src/migrate.ts";
import type { Actor, ReadContext, Role, Row, WriteAction } from "../src/permissions.ts";
import { type EntityName, isEntityName, TABLES } from "../src/registry.ts";
import { ROLES } from "../src/tables/people.ts";

export function openDb(): SqliteDriver {
  const driver = createBetterSqlite3Driver(":memory:");
  migrate(driver);
  return driver;
}

export const T0 = 1_700_000_000_000;

/** Stable ids so failing assertions read well. */
export const IDS = {
  org: ulid(T0),
  siteA: ulid(T0 + 1),
  siteB: ulid(T0 + 2),
  operator: ulid(T0 + 10),
  technician: ulid(T0 + 11),
  manager: ulid(T0 + 12),
  admin: ulid(T0 + 13),
  otherPerson: ulid(T0 + 14),
  viewer: ulid(T0 + 15),
  locationA: ulid(T0 + 20),
  assetA: ulid(T0 + 21),
  assetB: ulid(T0 + 22),
  woMine: ulid(T0 + 30),
  woTheirs: ulid(T0 + 31),
  woSiteB: ulid(T0 + 32),
  part: ulid(T0 + 40),
  storeroom: ulid(T0 + 41),
  reqMine: ulid(T0 + 100),
  reqTheirs: ulid(T0 + 101),
  reqAnon: ulid(T0 + 102),
  reqSiteB: ulid(T0 + 103),
  reqAccepted: ulid(T0 + 104),
  // Contracts §165: an operator's remarks (a colleague's, a floor-only one, one of site B).
  remarkTheirs: ulid(T0 + 105),
  remarkFloor: ulid(T0 + 106),
  remarkSiteB: ulid(T0 + 107),
  notifOperator: ulid(T0 + 120),
  notifTechnician: ulid(T0 + 121),
  pmA: ulid(T0 + 122),
  pmSiteB: ulid(T0 + 123),
  categoryAsset: ulid(T0 + 140),
  categoryWo: ulid(T0 + 141),
  downMine: ulid(T0 + 142),
  downTheirs: ulid(T0 + 143),
  downAnon: ulid(T0 + 144),
  downSiteB: ulid(T0 + 145),
  docA: ulid(T0 + 170),
  docSiteB: ulid(T0 + 171),
  docRestricted: ulid(T0 + 172),
  positionA: ulid(T0 + 180),
  componentInstalled: ulid(T0 + 181),
  componentSpare: ulid(T0 + 182),
  componentSiteB: ulid(T0 + 183),
  meterA: ulid(T0 + 190),
  meterSiteB: ulid(T0 + 191),
  partSiteB: ulid(T0 + 200),
  compatA: ulid(T0 + 201),
  compatSiteB: ulid(T0 + 202),
  storeroomB: ulid(T0 + 203),
  categoryPart: ulid(T0 + 204),
  woHelped: ulid(T0 + 220),
  // Contracts §166.1: a quick fix — a done work order the technician recorded from a remark.
  woQuickFix: ulid(T0 + 116),
  viewOperator: ulid(T0 + 230),
  viewManager: ulid(T0 + 231),
  defVoltage: ulid(T0 + 200),
  defPermit: ulid(T0 + 201),
  defRetired: ulid(T0 + 202),
  procOrg: ulid(T0 + 230),
  procA: ulid(T0 + 231),
  procSiteB: ulid(T0 + 232),
  teamOrg: ulid(T0 + 240),
  teamA: ulid(T0 + 241),
  teamTechs: ulid(T0 + 242),
  teamSiteB: ulid(T0 + 243),
  // Contracts §172.2: a Washdown crew of site A with the operator in it.
  teamCrew: ulid(T0 + 244),
  tplOrg: ulid(T0 + 250),
  tplA: ulid(T0 + 251),
  tplSiteB: ulid(T0 + 252),
  hrOrg: ulid(T0 + 260),
  hrA: ulid(T0 + 261),
  hrSiteB: ulid(T0 + 262),
  apRequestedMine: ulid(T0 + 263),
  apApprovedTheirs: ulid(T0 + 264),
  apRejectedSiteB: ulid(T0 + 265),
  lkDupMine: ulid(T0 + 400),
  lkParentTheirs: ulid(T0 + 401),
  lkRelatedHelped: ulid(T0 + 402),
  lkCrossSite: ulid(T0 + 403),
  // Contracts §107: the requester's answer on the accepted request.
  fbAccepted: ulid(T0 + 600),
  vendorOrg: ulid(T0 + 266),
  vendorA: ulid(T0 + 267),
  vendorSiteB: ulid(T0 + 268),
  // Contracts §101: offers and vendor documents (org-wide, of A, of B).
  vpOrg: ulid(T0 + 500),
  vpA: ulid(T0 + 501),
  vpSiteB: ulid(T0 + 502),
  vdocOrg: ulid(T0 + 503),
  vdocA: ulid(T0 + 504),
  vdocSiteB: ulid(T0 + 505),
  // Contracts §103: purchase orders of A and of B, a line of each, approvals of each.
  poA: ulid(T0 + 600),
  poSiteB: ulid(T0 + 601),
  poLineA: ulid(T0 + 602),
  poLineSiteB: ulid(T0 + 603),
  poApprovalA: ulid(T0 + 604),
  poApprovalSiteB: ulid(T0 + 605),
  drOrg: ulid(T0 + 270),
  drA: ulid(T0 + 271),
  drSiteB: ulid(T0 + 272),
  atplOrg: ulid(T0 + 280),
  atplA: ulid(T0 + 281),
  atplSiteB: ulid(T0 + 282),
  skillOrg: ulid(T0 + 290),
  skillA: ulid(T0 + 291),
  skillSiteB: ulid(T0 + 292),
  certTech: ulid(T0 + 293),
  certOther: ulid(T0 + 294),
  shiftDay: ulid(T0 + 300),
  shiftNight: ulid(T0 + 301),
  shiftSiteB: ulid(T0 + 302),
  lineTechnician: ulid(T0 + 303),
  lineOperator: ulid(T0 + 304),
  lineSiteB: ulid(T0 + 305),
  // Contracts §118: custom roles.
  customRoleNoParts: ulid(T0 + 1200),
  customRoleNoCosts: ulid(T0 + 1201),
  // Contracts §122: GL codes (org-wide, of A, of B) and budgets (A's total, A's line, B's total).
  glOrg: ulid(T0 + 1300),
  glA: ulid(T0 + 1301),
  glSiteB: ulid(T0 + 1302),
  budgetA: ulid(T0 + 1303),
  budgetGlA: ulid(T0 + 1304),
  budgetSiteB: ulid(T0 + 1305),
  limitsA: ulid(T0 + 275),
  limitsSiteB: ulid(T0 + 276),
  roomLimitsA: ulid(T0 + 277),
  roomLimitsSiteB: ulid(T0 + 278),
  reservationA: ulid(T0 + 279),
  reservationSiteB: ulid(T0 + 280),
  reportMine: ulid(T0 + 320),
  reportShared: ulid(T0 + 321),
  reportOrgShared: ulid(T0 + 322),
  reportSiteB: ulid(T0 + 323),
  dashMine: ulid(T0 + 324),
  dashShared: ulid(T0 + 325),
  dashOrgShared: ulid(T0 + 326),
  // Contracts §102.6 (far from the other tracks' numbers).
  pinA: ulid(T0 + 1020),
  pinSiteB: ulid(T0 + 1021),
  // Contracts §106: tools, checkouts, check-ins.
  toolA: ulid(T0 + 340),
  toolSiteB: ulid(T0 + 341),
  checkoutOperator: ulid(T0 + 342),
  checkoutTechnician: ulid(T0 + 343),
  checkoutSiteB: ulid(T0 + 344),
  checkinOperator: ulid(T0 + 345),
  checkinTechnician: ulid(T0 + 346),
  checkinSiteB: ulid(T0 + 347),
  // Contracts §104: count sessions and lines (far from the other tracks' numbers).
  countA: ulid(T0 + 1100),
  countSiteB: ulid(T0 + 1101),
  countLineTech: ulid(T0 + 1102),
  countLineSiteB: ulid(T0 + 1103),
  countMovement: ulid(T0 + 1104),
  // Contracts §170: checks of the machines (the operator's own, a colleague's, one of site B) and
  // the procedures switched to Operator check (a site's, an org-wide one, one of site B).
  checkMine: ulid(T0 + 1400),
  checkTheirs: ulid(T0 + 1401),
  checkSiteB: ulid(T0 + 1402),
  procCheckA: ulid(T0 + 1403),
  procCheckOrg: ulid(T0 + 1404),
  procCheckSiteB: ulid(T0 + 1405),
  // Contracts §172: washdown checklists (a site's, one of site B) and a run of the site's list.
  procWashdownA: ulid(T0 + 1406),
  procWashdownSiteB: ulid(T0 + 1407),
  runMine: ulid(T0 + 1408),
};

/** A shift (contracts §88) with every column; `extra` overrides. */
function shiftRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    name: "Day",
    starts: "07:00",
    ends: "15:30",
    days: [1, 2, 3, 4, 5],
    ...stamps,
    ...extra,
  };
}

/** A roster line (contracts §88) with every column; `extra` overrides. */
function lineRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    person_id: IDS.technician,
    shift_id: IDS.shiftDay,
    from_date: "2026-10-01",
    to_date: null,
    ...stamps,
    ...extra,
  };
}

/** A custom field definition (contracts §41) with every column; `extra` overrides. */
function defRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    entity: "asset",
    key: "voltage",
    label: "Voltage",
    kind: "select",
    options: ["120 V", "480 V"],
    required_on_close: false,
    position: 0,
    ...stamps,
    ...extra,
  };
}

/** A custom field value on a record (contracts §41); `extra` overrides. */
function valueRow(
  id: string,
  def_id: string,
  entity: string,
  entity_id: string,
  value: unknown,
  extra: Record<string, unknown> = {},
) {
  return { id, site_id: IDS.siteA, entity, entity_id, def_id, value, ...stamps, ...extra };
}

/** A component instance row (contracts §37) with every column; `extra` overrides. */
function componentRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    serial: `SN-${id.slice(-4)}`,
    name: "Motor 2.2 kW",
    part_id: null,
    manufacturer: "SEW",
    model: "DRN90",
    status: "spare",
    position_id: null,
    installed_at: null,
    note: null,
    ...stamps,
    ...extra,
  };
}

/** An installation record of `instance_id` on the position (contracts §37). */
function installationRow(
  id: string,
  instance_id: string,
  by: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    instance_id,
    position_id: IDS.positionA,
    action: "installed",
    work_order_id: null,
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A downtime event row (contracts §29) with every column; `extra` overrides. */
function downtimeRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    started_at: T0,
    ended_at: null,
    reason: "breakdown",
    reason_def_id: null,
    note: null,
    request_id: null,
    work_order_id: null,
    reported_by: IDS.operator,
    ...stamps,
    ...extra,
  };
}

/** A notification row (contracts §25) for `person_id` about the operator's work order. */
function notificationRow(id: string, person_id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    person_id,
    kind: "wo_assigned",
    entity: "work_order",
    entity_id: IDS.woMine,
    params: { number: "WO-1", title: "Belt slipping" },
    read_at: null,
    ...stamps,
    ...extra,
  };
}

/** A saved list view (contracts §56) with every column; `extra` overrides. */
function savedViewRow(id: string, person_id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    person_id,
    list: "work_orders",
    name: "My open work orders",
    query: "status=open,in_progress&assignee=me",
    position: 0,
    ...stamps,
    ...extra,
  };
}

/** A report spec in its saved shape (contracts §91.1): open work orders by asset this month. */
export const REPORT_SPEC = {
  v: 1,
  dataset: "work_orders",
  query: "status=open,in_progress,on_hold",
  period: { kind: "month" },
  group: ["asset"],
  metric: { op: "count" },
  chart: "bar",
};

/** A saved report (contracts §91.2) with every column; `extra` overrides. */
function savedReportRow(id: string, person_id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    person_id,
    site_id: IDS.siteA,
    shared: false,
    name: "Open work by machine",
    spec: REPORT_SPEC,
    ...stamps,
    ...extra,
  };
}

/** A dashboard (contracts §91.2) with every column; `extra` overrides. */
function dashboardRow(id: string, person_id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    person_id,
    site_id: IDS.siteA,
    shared: false,
    name: "Monday meeting",
    items: [
      { kind: "report", report_id: IDS.reportShared },
      { kind: "block", block: "downtime", wide: true },
    ],
    period: "month",
    ...stamps,
    ...extra,
  };
}

/** A request row (contracts §22) with every column; `extra` overrides. */
function requestRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    number: null,
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    location_id: null,
    title: "Belt noise",
    description: null,
    priority: "medium",
    status: "new",
    reporter_id: IDS.operator,
    reporter_name: null,
    reporter_contact: null,
    work_order_id: null,
    merged_into_id: null,
    reject_reason: null,
    triaged_by: null,
    triaged_at: null,
    ...stamps,
    ...extra,
  };
}

/** A PM schedule row (contracts §24) with every column; `extra` overrides. */
function pmRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    title: "Weekly lubrication",
    description: null,
    priority: "medium",
    assignee_id: IDS.technician,
    interval_count: 1,
    interval_unit: "week",
    mode: "fixed",
    start_at: T0,
    lead_days: 3,
    checklist: {
      version: 1,
      items: [
        { id: "i1", label: "Grease the bearings", kind: "pass_fail" },
        { id: "i2", label: "Oil level", kind: "text" },
      ],
    },
    active: true,
    next_due_at: null,
    last_work_order_id: null,
    ...stamps,
    ...extra,
  };
}

/** A procedure (contracts §53) with every column; `extra` overrides (`site_id` null = org-wide). */
function procedureRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    title: "Guard check",
    description: null,
    checklist: {
      version: 1,
      items: [
        { id: "s1", label: "Before you start", kind: "section" },
        { id: "guard", label: "Guard intact?", kind: "pass_fail" },
        {
          id: "photo",
          label: "Photo of the damage",
          kind: "photo",
          required: true,
          show_if: { item: "guard", answer: "fail" },
        },
        { id: "sign", label: "Technician", kind: "signature", required: true },
      ],
    },
    active: true,
    operator_check: false,
    created_by: IDS.manager,
    ...stamps,
    ...extra,
  };
}

/**
 * A check an operator ran (contracts §170) with every column; `extra` overrides. One Yes, one No
 * and a number out of limits, as a real run would be.
 */
function inspectionRow(
  id: string,
  by: string,
  by_name: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    procedure_id: IDS.procCheckA,
    title: "Start-up check",
    version: 1,
    answers: [
      { item_id: "guard", label: "Guard intact?", kind: "pass_fail", pass: true },
      { item_id: "leak", label: "No oil on the floor?", kind: "pass_fail", pass: false },
      {
        item_id: "bar",
        label: "Air pressure",
        kind: "number",
        pass: false,
        value: 7.2,
        unit: "bar",
        min: 5,
        max: 7,
      },
    ],
    by_name,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A team (contracts §69) with every column; `extra` overrides (`site_id` null = org-wide). */
function teamRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    name: "Mechanics",
    member_ids: [IDS.operator, IDS.technician],
    lead_id: IDS.technician,
    kind: null,
    ...stamps,
    ...extra,
  };
}

/** A work order template (contracts §77) with every column; `extra` overrides. */
function templateRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    name: "Belt change",
    title: "Change the conveyor belt",
    description: "Lock out, release tension, swap the belt.",
    type: "corrective",
    priority: "high",
    category_id: null,
    procedure_id: IDS.procA,
    estimate_min: 90,
    team_id: IDS.teamA,
    asset_id: null,
    custom_values: { shift: "B" },
    ...stamps,
    ...extra,
  };
}

/** A configurable hold reason (contracts §78.5) with every column; `extra` overrides. */
function holdReasonRow(id: string, extra: Record<string, unknown>) {
  return { id, site_id: IDS.siteA, label: "Waiting for the crane", ...stamps, ...extra };
}

/** A configurable downtime reason (contracts §86.1) with every column; `extra` overrides. */
function downtimeReasonRow(id: string, extra: Record<string, unknown>) {
  return { id, site_id: IDS.siteA, label: "Mould change", planned: true, ...stamps, ...extra };
}

/** An approval of a work order (contracts §78.2) with every column; `extra` overrides. */
function approvalRow(
  id: string,
  work_order_id: string,
  by: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    work_order_id,
    site_id: IDS.siteA,
    decision: "requested",
    amount: 1250,
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A vendor (contracts §84) with every column; `extra` overrides (`site_id` null = org-wide). */
function vendorRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    name: "Acme Conveyors",
    contact: "Dana Ruiz",
    phone: "+1 555 0100",
    email: "service@acme.example",
    website: "acme.example",
    note: null,
    ...stamps,
    ...extra,
  };
}

/** A GL code (contracts §122.1) with every column; `extra` overrides (`site_id` null = org-wide). */
function glCodeRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    code: "6100",
    name: "Maintenance and repairs",
    active: true,
    ...stamps,
    ...extra,
  };
}

/** A site's budget for a fiscal year (contracts §122.4) with every column; `extra` overrides. */
function budgetRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    year: 2026,
    gl_code_id: null,
    amount: 10_000,
    ...stamps,
    ...extra,
  };
}

/** A part's offer from a vendor (contracts §101.1) with every column; `extra` overrides. */
function vendorPartRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    part_id: IDS.part,
    vendor_id: IDS.vendorA,
    vendor_part_no: "AC-6204",
    unit_price: 12.345,
    lead_time_days: 5,
    min_order_qty: 10,
    preferred: true,
    note: null,
    ...stamps,
    ...extra,
  };
}

/** A purchase order (contracts §103.1) with every column; `extra` overrides. */
function purchaseOrderRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    vendor_id: IDS.vendorA,
    number: "PO-1",
    status: "draft",
    expected_on: null,
    note: null,
    sent_at: null,
    auto: false,
    invoice_no: null,
    invoice_amount: null,
    invoice_date: null,
    ...stamps,
    ...extra,
  };
}

/** A purchase order line (contracts §103.1) with every column; `extra` overrides. */
function purchaseOrderLineRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    purchase_order_id: IDS.poA,
    part_id: IDS.part,
    storeroom_id: IDS.storeroom,
    qty: 10,
    unit_price: 12.5,
    vendor_part_no: "AC-6204",
    note: null,
    ...stamps,
    ...extra,
  };
}

/** A purchase order's approval (contracts §103.4); `extra` overrides. */
function poApprovalRow(id: string, poId: string, by: string, extra: Record<string, unknown>) {
  return {
    id,
    purchase_order_id: poId,
    site_id: IDS.siteA,
    decision: "requested",
    amount: null,
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A vendor's document (contracts §101.6) with every column; `extra` overrides. */
function vendorDocumentRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    vendor_id: IDS.vendorA,
    kind: "insurance",
    title: "Certificate of insurance",
    valid_until: "2027-03-12",
    note: null,
    ...stamps,
    ...extra,
  };
}

/** An asset template (contracts §85) with every column; `extra` overrides. */
function assetTemplateRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    name: "Filler",
    kind: "machine",
    category_id: null,
    manufacturer: "Krones",
    model: "Modulfill",
    criticality: "high",
    custom_values: { shift: "B" },
    pm: [
      {
        title: "Lubricate",
        mode: "fixed",
        interval_count: 1,
        interval_unit: "month",
        procedure_id: IDS.procA,
        team_id: IDS.teamA,
      },
      {
        title: "Overhaul",
        mode: "meter",
        meter_name: "Run hours",
        meter_unit: "h",
        meter_interval: 500,
      },
    ],
    bom: [{ part_id: IDS.part, qty: 2 }],
    ...stamps,
    ...extra,
  };
}

/** A link between two work orders (contracts §97.1) with every column; `extra` overrides. */
function woLinkRow(
  id: string,
  from_id: string,
  to_id: string,
  by: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    from_id,
    to_id,
    kind: "related",
    site_id: IDS.siteA,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A part row (contracts §35) with every column; `extra` overrides. */
function partRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    code: "P-0001",
    name: "Bearing 6205-2RS",
    description: null,
    manufacturer: "SKF",
    manufacturer_part_no: "6205-2RS1",
    unit: "pc",
    unit_cost: 12.5,
    min_qty: 2,
    bin: "A-01",
    category_id: null,
    photo_blob_sha: null,
    ...stamps,
    ...extra,
  };
}

/** An org-wide part's limits at a site (contracts §94.1) with every column; `extra` overrides. */
function siteLimitsRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    part_id: IDS.part,
    min_qty: 4,
    max_qty: 20,
    ...stamps,
    ...extra,
  };
}

/** A part's limits in one storeroom (contracts §100.5). */
function roomLimitsRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    part_id: IDS.part,
    storeroom_id: IDS.storeroom,
    min_qty: 2,
    max_qty: 10,
    ...stamps,
    ...extra,
  };
}

/** A work order's reservation of a part in a storeroom (contracts §105.1). */
function reservationRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    work_order_id: IDS.woMine,
    part_id: IDS.part,
    storeroom_id: IDS.storeroom,
    qty: 2,
    note: null,
    ...stamps,
    ...extra,
  };
}

/** A "fits that machine" row (contracts §35). */
function compatRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    part_id: IDS.part,
    asset_id: IDS.assetA,
    note: null,
    ...stamps,
    ...extra,
  };
}

/** The storeroom of a site (contracts §35). */
function storeroomRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    name: "Storeroom",
    code: "MAIN",
    location_id: null,
    ...stamps,
    ...extra,
  };
}

/** A document row (contracts §27) with every column; `extra` overrides. */
function documentRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    title: "Press manual",
    description: null,
    kind: "manual",
    access_class: "general",
    current_revision_id: null,
    ...stamps,
    ...extra,
  };
}

/** A revision of `document_id` by `by` (contracts §27). */
function revisionRow(id: string, document_id: string, by: string, sha: string) {
  return {
    id,
    document_id,
    blob_sha: sha,
    file_name: "press-manual.pdf",
    mime: "application/pdf",
    size: 123_456,
    label: "Rev B",
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
  };
}

/** A meter on an asset (contracts §38) with every column; `extra` overrides. */
function meterRow(id: string, extra: Record<string, unknown>) {
  return {
    id,
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    name: "Run hours",
    unit: "h",
    kind: "counter",
    note: null,
    ...stamps,
    ...extra,
  };
}

/** A reading of `meter_id` by `by` (contracts §38). */
function readingRow(id: string, meter_id: string, by: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    site_id: IDS.siteA,
    meter_id,
    value: 1_204.5,
    read_at: T0,
    work_order_id: null,
    note: null,
    reset: false,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A labour entry on `work_order_id` for `person_id` by `by` (contracts §40). */
/** A person's timer on a work order (contracts §64): editable, read with the work order. */
function timerRow(
  id: string,
  work_order_id: string,
  person_id: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    work_order_id,
    person_id,
    started_at: T0,
    ...stamps,
    ...extra,
  };
}

function laborRow(
  id: string,
  work_order_id: string,
  person_id: string,
  by: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    work_order_id,
    person_id,
    minutes: 90,
    rate_at: 30,
    worked_on: T0,
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A scan of `asset_id`'s label for `work_order_id` by `by` (contracts §89) with every column. */
function proofRow(
  id: string,
  work_order_id: string,
  person_id: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    work_order_id,
    person_id,
    item_id: "sign",
    asset_id: null,
    meaning: "performed",
    by: SYSTEM_PROOF_BY,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** The system actor (the server writes signature proofs). */
const SYSTEM_PROOF_BY = "00000000000000000000000000";

function scanRow(
  id: string,
  work_order_id: string,
  by: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    work_order_id,
    asset_id: IDS.assetA,
    moment: "start",
    manual: false,
    reason: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A checkout of a tool (contracts §106.2) with every column; `extra` overrides. */
function checkoutRow(
  id: string,
  person_id: string,
  by: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    person_id,
    work_order_id: null,
    due_back_at: null,
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A check-in of `checkout_id` (contracts §106.2) with every column; `extra` overrides. */
function checkinRow(
  id: string,
  checkout_id: string,
  by: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    checkout_id,
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A count session (contracts §104.1) with every column; `extra` overrides. */
function stockCountRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    site_id: IDS.siteA,
    storeroom_id: IDS.storeroom,
    category_id: null,
    bin_prefix: null,
    blind: false,
    note: null,
    status: "open",
    started_by: IDS.manager,
    closed_at: null,
    closed_by: null,
    ...stamps,
    ...extra,
  };
}

/** A count line (contracts §104.2) with every column; `extra` overrides. */
function countLineRow(id: string, by: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    site_id: IDS.siteA,
    count_id: IDS.countA,
    part_id: IDS.part,
    qty: 4,
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** An extra asset of a round on `work_order_id` (contracts §62) with every column. */
function roundAssetRow(
  id: string,
  work_order_id: string,
  site_id: string,
  asset_id: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id,
    work_order_id,
    asset_id,
    position: 0,
    skipped_reason: null,
    ...stamps,
    ...extra,
  };
}

/** An additional cost on `work_order_id` by `by` (contracts §40). */
function costRow(
  id: string,
  work_order_id: string,
  by: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    site_id: IDS.siteA,
    work_order_id,
    amount: 250,
    label: "Crane hire",
    note: null,
    by,
    at: T0,
    retracts: null,
    _extra: null,
    ...extra,
  };
}

/** A link of `document_id` to a record (contracts §27). */
function linkRow(id: string, document_id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    site_id: IDS.siteA,
    document_id,
    entity: "asset",
    entity_id: IDS.assetA,
    pinned: true,
    ...stamps,
    ...extra,
  };
}

export function actor(role: Role, site_ids: readonly string[] = [IDS.siteA]): Actor {
  const person_id = IDS[role];
  return { person_id, role, site_ids };
}

/**
 * Contracts §68.2: an actor with a role per site (`role` = the highest of them, as the server
 * derives it). An admin anywhere is admin everywhere.
 */
export function siteActor(
  person_id: string,
  site_roles: Readonly<Record<string, Role>>,
): Actor & { site_roles: Readonly<Record<string, Role>> } {
  const site_ids = Object.keys(site_roles);
  let role: Role = "viewer";
  for (const r of Object.values(site_roles)) if (ROLES.indexOf(r) > ROLES.indexOf(role)) role = r;
  return { person_id, role, site_ids, site_roles };
}

const stamps = {
  created_at: T0,
  updated_at: T0,
  deleted_at: null,
  deleted_by: null,
  _clocks: {},
  _extra: null,
};

/** Row fixtures for the permission tests (plain objects, no database). */
export const ROWS = {
  org: { id: IDS.org, name: "Acme", currency: "USD", settings: null, ...stamps },
  siteA: {
    id: IDS.siteA,
    org_id: IDS.org,
    name: "Plant A",
    code: "A",
    timezone: "America/Los_Angeles",
    locale: "en-US",
    currency: "USD",
    // Contracts §177: the plant's Wi‑Fi names, none yet (the tests set them in the row they use).
    wifi_ssids: null,
    ...stamps,
  },
  siteB: {
    id: IDS.siteB,
    org_id: IDS.org,
    name: "Plant B",
    code: "B",
    timezone: "America/Chicago",
    locale: "es-MX",
    currency: "MXN",
    wifi_ssids: null,
    ...stamps,
  },
  locationA: {
    id: IDS.locationA,
    site_id: IDS.siteA,
    parent_id: null,
    name: "Line 1",
    code: "L1",
    ...stamps,
  },
  assetA: {
    id: IDS.assetA,
    site_id: IDS.siteA,
    location_id: IDS.locationA,
    parent_id: null,
    name: "Press",
    code: "A-0001",
    kind: "machine",
    manufacturer: null,
    model: null,
    serial: null,
    status: "operational",
    criticality: "high",
    photo_blob_sha: null,
    completeness: 0.5,
    ...stamps,
  },
  assetB: {
    id: IDS.assetB,
    site_id: IDS.siteB,
    location_id: null,
    parent_id: null,
    name: "Oven",
    code: "A-0002",
    kind: "machine",
    manufacturer: null,
    model: null,
    serial: null,
    status: "operational",
    criticality: null,
    photo_blob_sha: null,
    completeness: null,
    ...stamps,
  },
  woMine: {
    id: IDS.woMine,
    number: "WO-1",
    type: "corrective",
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    title: "Belt slipping",
    description: null,
    status: "open",
    hold_reason: null,
    priority: "medium",
    due_at: null,
    assignee_id: IDS.operator,
    helper_ids: null,
    source_request_id: null,
    cause: null,
    action: null,
    closed_at: null,
    closed_by: null,
    checklist_snapshot: null,
    ...stamps,
  },
  woTheirs: {
    id: IDS.woTheirs,
    number: "WO-2",
    type: "corrective",
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    title: "Oil leak",
    description: null,
    status: "in_progress",
    hold_reason: null,
    priority: "high",
    due_at: null,
    assignee_id: IDS.technician,
    helper_ids: null,
    source_request_id: null,
    cause: null,
    action: null,
    closed_at: null,
    closed_by: null,
    checklist_snapshot: null,
    ...stamps,
  },
  woQuickFix: {
    id: IDS.woQuickFix,
    number: "WO-5",
    type: "corrective",
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    title: "Quick fix: Belt squeaks",
    description: "Belt squeaks",
    status: "done",
    hold_reason: null,
    priority: "medium",
    due_at: null,
    assignee_id: IDS.technician,
    helper_ids: null,
    source_request_id: IDS.remarkTheirs,
    cause: null,
    action: "Belt tightened",
    closed_at: T0,
    closed_by: IDS.technician,
    quick_fix: true,
    checklist_snapshot: null,
    ...stamps,
  },
  woHelped: {
    id: IDS.woHelped,
    number: "WO-4",
    type: "corrective",
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    title: "Rotor bearing change",
    description: null,
    status: "in_progress",
    hold_reason: null,
    priority: "high",
    due_at: null,
    assignee_id: IDS.technician,
    helper_ids: [IDS.operator, IDS.manager],
    source_request_id: null,
    cause: null,
    action: null,
    closed_at: null,
    closed_by: null,
    checklist_snapshot: null,
    ...stamps,
  },
  woSiteB: {
    id: IDS.woSiteB,
    number: "WO-3",
    type: "corrective",
    site_id: IDS.siteB,
    asset_id: IDS.assetB,
    title: "Door",
    description: null,
    status: "open",
    hold_reason: null,
    priority: "low",
    due_at: null,
    assignee_id: IDS.operator,
    helper_ids: null,
    source_request_id: null,
    cause: null,
    action: null,
    closed_at: null,
    closed_by: null,
    checklist_snapshot: null,
    ...stamps,
  },
  pmA: pmRow(IDS.pmA, {}),
  procOrg: procedureRow(IDS.procOrg, { site_id: null, title: "Lockout / tagout" }),
  procA: procedureRow(IDS.procA, {}),
  procSiteB: procedureRow(IDS.procSiteB, { site_id: IDS.siteB }),
  // Contracts §170.2: procedures switched to Operator check — the site's, an org-wide one, site B's.
  procCheckA: procedureRow(IDS.procCheckA, { title: "Start-up check", operator_check: true }),
  procCheckOrg: procedureRow(IDS.procCheckOrg, {
    site_id: null,
    title: "Washdown check",
    operator_check: true,
  }),
  procCheckSiteB: procedureRow(IDS.procCheckSiteB, {
    site_id: IDS.siteB,
    title: "Start-up check",
    operator_check: true,
  }),
  // Contracts §172.2: washdown checklists — the Operator check switch plus `check_kind`.
  procWashdownA: procedureRow(IDS.procWashdownA, {
    title: "Washdown checklist",
    operator_check: true,
    check_kind: "washdown",
  }),
  procWashdownSiteB: procedureRow(IDS.procWashdownSiteB, {
    site_id: IDS.siteB,
    title: "Washdown checklist",
    operator_check: true,
    check_kind: "washdown",
  }),
  teamOrg: teamRow(IDS.teamOrg, {
    site_id: null,
    name: "Electricians",
    member_ids: [IDS.manager],
    lead_id: null,
  }),
  teamA: teamRow(IDS.teamA, {}),
  teamTechs: teamRow(IDS.teamTechs, {
    name: "Lubrication",
    member_ids: [IDS.technician],
    lead_id: null,
  }),
  teamSiteB: teamRow(IDS.teamSiteB, { site_id: IDS.siteB, member_ids: [IDS.operator] }),
  // Contracts §172.2: the Washdown crew — a team marked `washdown`, the operator a member.
  teamCrew: teamRow(IDS.teamCrew, {
    name: "Washdown",
    member_ids: [IDS.operator],
    lead_id: null,
    kind: "washdown",
  }),
  tplOrg: templateRow(IDS.tplOrg, {
    site_id: null,
    name: "Safety walk",
    procedure_id: IDS.procOrg,
    team_id: IDS.teamOrg,
  }),
  tplA: templateRow(IDS.tplA, {}),
  tplSiteB: templateRow(IDS.tplSiteB, { site_id: IDS.siteB, procedure_id: null, team_id: null }),
  hrOrg: holdReasonRow(IDS.hrOrg, { site_id: null, label: "QA hold" }),
  hrA: holdReasonRow(IDS.hrA, {}),
  hrSiteB: holdReasonRow(IDS.hrSiteB, { site_id: IDS.siteB, label: "Waiting for the tank" }),
  drOrg: downtimeReasonRow(IDS.drOrg, { site_id: null, label: "Waiting for QA", planned: false }),
  drA: downtimeReasonRow(IDS.drA, {}),
  drSiteB: downtimeReasonRow(IDS.drSiteB, { site_id: IDS.siteB, label: "Tank cleaning" }),
  reportMine: savedReportRow(IDS.reportMine, IDS.manager),
  reportShared: savedReportRow(IDS.reportShared, IDS.otherPerson, { shared: true }),
  reportOrgShared: savedReportRow(IDS.reportOrgShared, IDS.otherPerson, {
    site_id: null,
    shared: true,
  }),
  reportSiteB: savedReportRow(IDS.reportSiteB, IDS.otherPerson, {
    site_id: IDS.siteB,
    shared: true,
  }),
  dashMine: dashboardRow(IDS.dashMine, IDS.manager),
  dashShared: dashboardRow(IDS.dashShared, IDS.otherPerson, { shared: true }),
  dashOrgShared: dashboardRow(IDS.dashOrgShared, IDS.otherPerson, { site_id: null, shared: true }),
  // Contracts §102.6: a pin of site A's press on Line 1's plan, and one of site B's oven.
  pinA: {
    id: IDS.pinA,
    site_id: IDS.siteA,
    location_id: IDS.locationA,
    asset_id: IDS.assetA,
    x: 25.5,
    y: 60,
    ...stamps,
  },
  pinSiteB: {
    id: IDS.pinSiteB,
    site_id: IDS.siteB,
    location_id: IDS.locationA,
    asset_id: IDS.assetB,
    x: 0,
    y: 100,
    ...stamps,
  },
  approvalRequestedMine: approvalRow(IDS.apRequestedMine, IDS.woMine, IDS.operator),
  approvalApprovedTheirs: approvalRow(IDS.apApprovedTheirs, IDS.woTheirs, IDS.manager, {
    decision: "approved",
  }),
  approvalRejectedSiteB: approvalRow(IDS.apRejectedSiteB, IDS.woSiteB, IDS.otherPerson, {
    site_id: IDS.siteB,
    decision: "rejected",
    amount: null,
    note: "Too expensive this quarter",
  }),
  // Contracts §97.1: links of site A (one per kind) and one from site A to site B.
  linkDupMine: woLinkRow(IDS.lkDupMine, IDS.woMine, IDS.woTheirs, IDS.technician, {
    kind: "duplicate_of",
  }),
  linkParentTheirs: woLinkRow(IDS.lkParentTheirs, IDS.woTheirs, IDS.woHelped, IDS.manager, {
    kind: "parent_of",
  }),
  linkRelatedHelped: woLinkRow(IDS.lkRelatedHelped, IDS.woHelped, IDS.woMine, IDS.operator),
  linkCrossSite: woLinkRow(IDS.lkCrossSite, IDS.woTheirs, IDS.woSiteB, IDS.technician),
  vendorOrg: vendorRow(IDS.vendorOrg, { site_id: null, name: "Global Bearings" }),
  vendorA: vendorRow(IDS.vendorA, {}),
  vendorSiteB: vendorRow(IDS.vendorSiteB, { site_id: IDS.siteB, name: "Oven Service Co" }),
  // Contracts §101: an org-wide offer (an org-wide part would carry it; the matrix reads only the
  // row), one of A and one of B; documents of the org-wide vendor, of A's and of B's.
  // Contracts §122: an org-wide GL code, one of A, one of B; A's total and A's line for the code
  // of A, B's total.
  glOrg: glCodeRow(IDS.glOrg, { site_id: null, code: "6200", name: "Spare parts" }),
  glA: glCodeRow(IDS.glA, {}),
  glSiteB: glCodeRow(IDS.glSiteB, { site_id: IDS.siteB, code: "6300", name: "Contractors" }),
  budgetA: budgetRow(IDS.budgetA, {}),
  budgetGlA: budgetRow(IDS.budgetGlA, { gl_code_id: IDS.glA, amount: 2_000 }),
  budgetSiteB: budgetRow(IDS.budgetSiteB, { site_id: IDS.siteB, amount: 5_000 }),
  vpOrg: vendorPartRow(IDS.vpOrg, { site_id: null, vendor_id: IDS.vendorOrg }),
  vpA: vendorPartRow(IDS.vpA, {}),
  vpSiteB: vendorPartRow(IDS.vpSiteB, {
    site_id: IDS.siteB,
    part_id: IDS.partSiteB,
    vendor_id: IDS.vendorSiteB,
    preferred: false,
  }),
  vdocOrg: vendorDocumentRow(IDS.vdocOrg, { site_id: null, vendor_id: IDS.vendorOrg }),
  vdocA: vendorDocumentRow(IDS.vdocA, {}),
  vdocSiteB: vendorDocumentRow(IDS.vdocSiteB, {
    site_id: IDS.siteB,
    vendor_id: IDS.vendorSiteB,
    kind: "license",
    title: "Gas licence",
    valid_until: null,
  }),
  poA: purchaseOrderRow(IDS.poA, {}),
  poSiteB: purchaseOrderRow(IDS.poSiteB, {
    site_id: IDS.siteB,
    vendor_id: IDS.vendorSiteB,
    number: "PO-2",
    status: "approved",
  }),
  poLineA: purchaseOrderLineRow(IDS.poLineA, {}),
  poLineSiteB: purchaseOrderLineRow(IDS.poLineSiteB, {
    site_id: IDS.siteB,
    purchase_order_id: IDS.poSiteB,
    part_id: IDS.partSiteB,
    storeroom_id: IDS.storeroomB,
  }),
  poApprovalA: poApprovalRow(IDS.poApprovalA, IDS.poA, IDS.technician, {}),
  poApprovalSiteB: poApprovalRow(IDS.poApprovalSiteB, IDS.poSiteB, IDS.otherPerson, {
    site_id: IDS.siteB,
    decision: "approved",
    amount: 125,
  }),
  atplOrg: assetTemplateRow(IDS.atplOrg, { site_id: null, name: "Conveyor", pm: null, bom: null }),
  atplA: assetTemplateRow(IDS.atplA, {}),
  atplSiteB: assetTemplateRow(IDS.atplSiteB, { site_id: IDS.siteB, pm: null, bom: null }),
  // Contracts §87: skills of the whole organization, of A and of B; certifications of the
  // technician (site A) and of the other person (site B).
  skillOrg: { id: IDS.skillOrg, site_id: null, name: "LOTO", ...stamps },
  skillA: { id: IDS.skillA, site_id: IDS.siteA, name: "Forklift", ...stamps },
  skillSiteB: { id: IDS.skillSiteB, site_id: IDS.siteB, name: "Welding", ...stamps },
  certTech: {
    id: IDS.certTech,
    person_id: IDS.technician,
    skill_id: IDS.skillA,
    valid_until: "2027-03-03",
    note: "Card 4411",
    ...stamps,
  },
  certOther: {
    id: IDS.certOther,
    person_id: IDS.otherPerson,
    skill_id: IDS.skillSiteB,
    valid_until: null,
    note: null,
    ...stamps,
  },
  shiftDay: shiftRow(IDS.shiftDay, {}),
  shiftNight: shiftRow(IDS.shiftNight, { name: "Night", starts: "22:00", ends: "06:00" }),
  shiftSiteB: shiftRow(IDS.shiftSiteB, { site_id: IDS.siteB }),
  lineTechnician: lineRow(IDS.lineTechnician, {}),
  lineOperator: lineRow(IDS.lineOperator, {
    person_id: IDS.operator,
    shift_id: IDS.shiftNight,
    to_date: "2026-12-31",
  }),
  lineSiteB: lineRow(IDS.lineSiteB, { site_id: IDS.siteB, shift_id: IDS.shiftSiteB }),
  categoryAsset: {
    id: IDS.categoryAsset,
    name: "Packaging",
    applies_to: "asset",
    ...stamps,
  },
  categoryWo: {
    id: IDS.categoryWo,
    name: "Electrical",
    applies_to: "work_order",
    ...stamps,
    deleted_at: T0,
  },
  downMine: downtimeRow(IDS.downMine, {}),
  downTheirs: downtimeRow(IDS.downTheirs, { reported_by: IDS.technician, reason: "changeover" }),
  downAnon: downtimeRow(IDS.downAnon, { reported_by: null, request_id: IDS.reqAnon }),
  downSiteB: downtimeRow(IDS.downSiteB, { site_id: IDS.siteB, asset_id: IDS.assetB }),
  pmSiteB: pmRow(IDS.pmSiteB, { site_id: IDS.siteB, asset_id: IDS.assetB, assignee_id: null }),
  resultOnMine: {
    id: ulid(T0 + 130),
    work_order_id: IDS.woMine,
    item_id: "i1",
    pass: true,
    text: null,
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  resultOnTheirs: {
    id: ulid(T0 + 131),
    work_order_id: IDS.woTheirs,
    item_id: "i2",
    pass: null,
    text: "Oil at the mark",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  resultOnSiteB: {
    id: ulid(T0 + 132),
    work_order_id: IDS.woSiteB,
    item_id: "i1",
    pass: false,
    text: null,
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  partA: partRow(IDS.part, {}),
  partSiteB: partRow(IDS.partSiteB, { site_id: IDS.siteB, code: "P-0002", name: "Seal 40x62x7" }),
  compatA: compatRow(IDS.compatA, {}),
  compatSiteB: compatRow(IDS.compatSiteB, {
    site_id: IDS.siteB,
    part_id: IDS.partSiteB,
    asset_id: IDS.assetB,
  }),
  limitsA: siteLimitsRow(IDS.limitsA, {}),
  limitsSiteB: siteLimitsRow(IDS.limitsSiteB, { site_id: IDS.siteB, min_qty: null }),
  reservationA: reservationRow(IDS.reservationA, {}),
  reservationSiteB: reservationRow(IDS.reservationSiteB, {
    site_id: IDS.siteB,
    work_order_id: IDS.woSiteB,
    storeroom_id: IDS.storeroomB,
  }),
  roomLimitsA: roomLimitsRow(IDS.roomLimitsA, {}),
  roomLimitsSiteB: roomLimitsRow(IDS.roomLimitsSiteB, {
    site_id: IDS.siteB,
    storeroom_id: IDS.storeroomB,
    min_qty: null,
  }),
  storeroomA: storeroomRow(IDS.storeroom, {}),
  storeroomB: storeroomRow(IDS.storeroomB, { site_id: IDS.siteB }),
  categoryPart: {
    id: IDS.categoryPart,
    name: "Bearings",
    applies_to: "part",
    ...stamps,
  },
  docA: documentRow(IDS.docA, {}),
  docSiteB: documentRow(IDS.docSiteB, {
    site_id: IDS.siteB,
    title: "Oven drawing",
    kind: "drawing",
  }),
  docRestricted: documentRow(IDS.docRestricted, { access_class: "restricted" }),
  positionA: {
    id: IDS.positionA,
    site_id: IDS.siteA,
    location_id: IDS.locationA,
    parent_id: IDS.assetA,
    name: "Main drive motor",
    code: "A-0003",
    kind: "position",
    manufacturer: null,
    model: null,
    serial: null,
    status: "operational",
    criticality: null,
    photo_blob_sha: null,
    completeness: null,
    ...stamps,
  },
  componentInstalled: componentRow(IDS.componentInstalled, {
    status: "installed",
    position_id: IDS.positionA,
    installed_at: T0,
  }),
  componentSpare: componentRow(IDS.componentSpare, { note: "On the shelf" }),
  componentSiteB: componentRow(IDS.componentSiteB, { site_id: IDS.siteB }),
  recordOnInstalled: installationRow(ulid(T0 + 184), IDS.componentInstalled, IDS.technician),
  recordSiteB: installationRow(ulid(T0 + 185), IDS.componentSiteB, IDS.otherPerson, {
    site_id: IDS.siteB,
    position_id: IDS.assetB,
  }),
  revisionOnDocA: revisionRow(ulid(T0 + 150), IDS.docA, IDS.technician, "e".repeat(64)),
  revisionOnDocSiteB: revisionRow(ulid(T0 + 151), IDS.docSiteB, IDS.otherPerson, "f".repeat(64)),
  revisionOnRestricted: revisionRow(ulid(T0 + 152), IDS.docRestricted, IDS.manager, "0".repeat(64)),
  meterA: meterRow(IDS.meterA, {}),
  meterSiteB: meterRow(IDS.meterSiteB, {
    site_id: IDS.siteB,
    asset_id: IDS.assetB,
    unit: "cycles",
  }),
  readingOnMeterA: readingRow(ulid(T0 + 192), IDS.meterA, IDS.technician),
  readingOnMeterSiteB: readingRow(ulid(T0 + 193), IDS.meterSiteB, IDS.otherPerson, {
    site_id: IDS.siteB,
  }),
  roundAssetOnMine: roundAssetRow(ulid(T0 + 240), IDS.woMine, IDS.siteA, IDS.assetB),
  roundAssetOnTheirs: roundAssetRow(ulid(T0 + 241), IDS.woTheirs, IDS.siteA, IDS.assetB),
  roundAssetOnHelped: roundAssetRow(ulid(T0 + 242), IDS.woHelped, IDS.siteA, IDS.assetB),
  roundAssetOnSiteB: roundAssetRow(ulid(T0 + 243), IDS.woSiteB, IDS.siteB, IDS.assetA),
  laborOnMine: laborRow(ulid(T0 + 221), IDS.woMine, IDS.operator, IDS.operator, { rate_at: null }),
  laborOnTheirs: laborRow(ulid(T0 + 222), IDS.woTheirs, IDS.technician, IDS.technician),
  laborOnHelped: laborRow(ulid(T0 + 223), IDS.woHelped, IDS.operator, IDS.operator, {
    rate_at: null,
    minutes: 45,
  }),
  laborForOutsider: laborRow(ulid(T0 + 224), IDS.woTheirs, IDS.otherPerson, IDS.technician),
  laborOnSiteB: laborRow(ulid(T0 + 225), IDS.woSiteB, IDS.operator, IDS.operator, {
    site_id: IDS.siteB,
  }),
  proofOnMine: proofRow(ulid(T0 + 270), IDS.woMine, IDS.operator),
  proofOnTheirs: proofRow(ulid(T0 + 271), IDS.woTheirs, IDS.technician, { meaning: "reviewed" }),
  scanOnMine: scanRow(ulid(T0 + 260), IDS.woMine, IDS.operator),
  scanOnTheirs: scanRow(ulid(T0 + 261), IDS.woTheirs, IDS.technician, { moment: "close" }),
  scanOnHelped: scanRow(ulid(T0 + 262), IDS.woHelped, IDS.operator, { moment: "item" }),
  scanOnSiteB: scanRow(ulid(T0 + 263), IDS.woSiteB, IDS.operator, { site_id: IDS.siteB }),
  countA: stockCountRow(IDS.countA, { blind: true, bin_prefix: "A-", note: "Aisle A" }),
  countSiteB: stockCountRow(IDS.countSiteB, {
    site_id: IDS.siteB,
    storeroom_id: IDS.storeroomB,
    status: "closed",
    closed_at: T0 + 3_600_000,
    closed_by: IDS.manager,
  }),
  // Contracts §170: the operator's own check, a technician's on the same machine, one of site B.
  checkMine: inspectionRow(IDS.checkMine, IDS.operator, "Olga"),
  checkTheirs: inspectionRow(IDS.checkTheirs, IDS.technician, "Tom"),
  checkSiteB: inspectionRow(IDS.checkSiteB, IDS.manager, "Mia", {
    site_id: IDS.siteB,
    asset_id: IDS.assetB,
    procedure_id: IDS.procCheckSiteB,
  }),
  // Contracts §172.2: a run of the washdown checklist — an operator's own, `kind` set once in the row.
  runMine: inspectionRow(IDS.runMine, IDS.operator, "Olga", {
    procedure_id: IDS.procWashdownA,
    title: "Washdown checklist",
    kind: "washdown",
  }),
  countLineTech: countLineRow(IDS.countLineTech, IDS.technician, { note: "Behind the box" }),
  countLineSiteB: countLineRow(IDS.countLineSiteB, IDS.manager, {
    site_id: IDS.siteB,
    count_id: IDS.countSiteB,
    part_id: IDS.partSiteB,
    qty: 0,
  }),
  countMovement: {
    id: IDS.countMovement,
    site_id: IDS.siteA,
    part_id: IDS.part,
    storeroom_id: IDS.storeroom,
    delta: -2,
    reason: "count",
    work_order_id: null,
    note: null,
    unit_cost_at: 12.5,
    transfer_id: null,
    count_id: IDS.countA,
    by: IDS.manager,
    at: T0,
    retracts: null,
    _extra: null,
  },
  toolA: {
    id: IDS.toolA,
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    loan_hours: 8,
    ...stamps,
  },
  toolSiteB: {
    id: IDS.toolSiteB,
    site_id: IDS.siteB,
    asset_id: IDS.assetB,
    loan_hours: null,
    ...stamps,
  },
  checkoutOperator: checkoutRow(IDS.checkoutOperator, IDS.operator, IDS.operator, {
    due_back_at: T0 + 8 * 3_600_000,
  }),
  checkoutTechnician: checkoutRow(IDS.checkoutTechnician, IDS.technician, IDS.manager, {
    work_order_id: IDS.woTheirs,
    note: "Torque the guard bolts",
  }),
  checkoutSiteB: checkoutRow(IDS.checkoutSiteB, IDS.operator, IDS.operator, {
    site_id: IDS.siteB,
    asset_id: IDS.assetB,
  }),
  checkinOperator: checkinRow(IDS.checkinOperator, IDS.checkoutOperator, IDS.operator),
  checkinTechnician: checkinRow(IDS.checkinTechnician, IDS.checkoutTechnician, IDS.technician, {
    note: "Back on the board",
  }),
  checkinSiteB: checkinRow(IDS.checkinSiteB, IDS.checkoutSiteB, IDS.operator, {
    site_id: IDS.siteB,
    asset_id: IDS.assetB,
  }),
  scanManual: scanRow(ulid(T0 + 264), IDS.woTheirs, IDS.manager, {
    manual: true,
    reason: "Label torn off",
  }),
  timerMine: timerRow(ulid(T0 + 231), IDS.woMine, IDS.operator, { started_at: T0 }),
  timerTheirs: timerRow(ulid(T0 + 232), IDS.woTheirs, IDS.technician, { started_at: T0 }),
  timerStopped: timerRow(ulid(T0 + 233), IDS.woTheirs, IDS.manager, { started_at: null }),
  timerSiteB: timerRow(ulid(T0 + 234), IDS.woSiteB, IDS.operator, { site_id: IDS.siteB }),
  costOnMine: costRow(ulid(T0 + 226), IDS.woMine, IDS.operator),
  costOnTheirs: costRow(ulid(T0 + 227), IDS.woTheirs, IDS.technician, { label: "Contractor" }),
  costOnSiteB: costRow(ulid(T0 + 228), IDS.woSiteB, IDS.operator, { site_id: IDS.siteB }),
  defVoltage: defRow(IDS.defVoltage, {}),
  defPermit: defRow(IDS.defPermit, {
    entity: "work_order",
    key: "safety_permit",
    label: "Safety permit",
    kind: "boolean",
    options: null,
    required_on_close: true,
    position: 1,
  }),
  defRetired: defRow(IDS.defRetired, { key: "old", label: "Old", kind: "text", deleted_at: T0 }),
  valueOnAssetA: valueRow(ulid(T0 + 210), IDS.defVoltage, "asset", IDS.assetA, "480 V"),
  valueOnAssetB: valueRow(ulid(T0 + 211), IDS.defVoltage, "asset", IDS.assetB, "120 V", {
    site_id: IDS.siteB,
  }),
  valueOnWoMine: valueRow(ulid(T0 + 212), IDS.defPermit, "work_order", IDS.woMine, true),
  valueOnWoTheirs: valueRow(ulid(T0 + 213), IDS.defPermit, "work_order", IDS.woTheirs, false),
  valueOnWoSiteB: valueRow(ulid(T0 + 214), IDS.defPermit, "work_order", IDS.woSiteB, true, {
    site_id: IDS.siteB,
  }),
  linkOnDocA: linkRow(ulid(T0 + 160), IDS.docA),
  linkOnDocSiteB: linkRow(ulid(T0 + 161), IDS.docSiteB, {
    site_id: IDS.siteB,
    entity_id: IDS.assetB,
  }),
  reqMine: requestRow(IDS.reqMine, { number: "REQ-1" }),
  reqTheirs: requestRow(IDS.reqTheirs, { number: "REQ-2", reporter_id: IDS.technician }),
  reqAnon: requestRow(IDS.reqAnon, {
    number: "REQ-3",
    reporter_id: null,
    reporter_name: "Night shift",
    reporter_contact: "555-0100",
  }),
  reqSiteB: requestRow(IDS.reqSiteB, {
    number: "REQ-4",
    site_id: IDS.siteB,
    asset_id: IDS.assetB,
  }),
  reqAccepted: requestRow(IDS.reqAccepted, {
    number: "REQ-5",
    status: "accepted",
    work_order_id: IDS.woMine,
    triaged_by: IDS.manager,
    triaged_at: T0,
  }),
  // Contracts §165: a colleague's remark, a floor-only one, and one of site B (not floor-only).
  remarkTheirs: requestRow(IDS.remarkTheirs, {
    number: "REQ-6",
    kind: "remark",
    floor_only: false,
    title: "Belt squeaks",
    reporter_id: IDS.technician,
  }),
  remarkFloor: requestRow(IDS.remarkFloor, {
    number: "REQ-7",
    kind: "remark",
    floor_only: true,
    title: "Guard loose",
    reporter_id: IDS.technician,
  }),
  remarkSiteB: requestRow(IDS.remarkSiteB, {
    number: "REQ-8",
    kind: "remark",
    floor_only: false,
    site_id: IDS.siteB,
    asset_id: IDS.assetB,
    reporter_id: IDS.technician,
  }),
  feedbackOnAccepted: {
    id: IDS.fbAccepted,
    request_id: IDS.reqAccepted,
    work_order_id: IDS.woMine,
    site_id: IDS.siteA,
    helped: false,
    note: "Still noisy",
    via: "app",
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  commentOnReqMine: {
    id: ulid(T0 + 110),
    entity: "request",
    entity_id: IDS.reqMine,
    body: "It got louder",
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  commentOnReqAnon: {
    id: ulid(T0 + 111),
    entity: "request",
    entity_id: IDS.reqAnon,
    body: "Seen it, checking",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  // Contracts §166: a technician's «Seen» on a colleague's remark, and on a floor-only one.
  seenOnRemark: {
    id: ulid(T0 + 114),
    entity: "request",
    entity_id: IDS.remarkTheirs,
    body: "Seen",
    kind: "seen",
    by_name: "Tess",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  seenOnFloorRemark: {
    id: ulid(T0 + 115),
    entity: "request",
    entity_id: IDS.remarkFloor,
    body: "Seen",
    kind: "seen",
    by_name: "Tess",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  fixedOnRemark: {
    id: ulid(T0 + 117),
    entity: "request",
    entity_id: IDS.remarkTheirs,
    body: "Belt tightened",
    kind: "fixed",
    by_name: "Tess",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  fixedOnFloorRemark: {
    id: ulid(T0 + 118),
    entity: "request",
    entity_id: IDS.remarkFloor,
    body: "Voice note",
    kind: "fixed",
    by_name: "Tess",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  attachmentOnReqMine: {
    id: ulid(T0 + 112),
    blob_sha: "c".repeat(64),
    entity: "request",
    entity_id: IDS.reqMine,
    kind: "photo",
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  attachmentOnReqAnon: {
    id: ulid(T0 + 113),
    blob_sha: "d".repeat(64),
    entity: "request",
    entity_id: IDS.reqAnon,
    kind: "photo",
    by: "00000000000000000000000000",
    at: T0,
    retracts: null,
    _extra: null,
  },
  commentOnMine: {
    id: ulid(T0 + 50),
    entity: "work_order",
    entity_id: IDS.woMine,
    body: "Checked",
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  commentOnTheirs: {
    id: ulid(T0 + 51),
    entity: "work_order",
    entity_id: IDS.woTheirs,
    body: "Ordered seal",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  commentOnAsset: {
    id: ulid(T0 + 52),
    entity: "asset",
    entity_id: IDS.assetA,
    body: "Noisy",
    by: IDS.manager,
    at: T0,
    retracts: null,
    _extra: null,
  },
  // Contracts §171.4: «Washdown done» on a machine — an operator's own, and a technician's.
  washdownOnAsset: {
    id: ulid(T0 + 53),
    entity: "asset",
    entity_id: IDS.assetA,
    body: "Washdown done",
    kind: "washdown",
    by_name: "Olga",
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  washdownTheirs: {
    id: ulid(T0 + 54),
    entity: "asset",
    entity_id: IDS.assetA,
    body: "Washdown done",
    kind: "washdown",
    by_name: "Tess",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  transitionMine: {
    id: ulid(T0 + 60),
    work_order_id: IDS.woMine,
    from_status: "open",
    to_status: "in_progress",
    reason: null,
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  transitionTheirs: {
    id: ulid(T0 + 61),
    work_order_id: IDS.woTheirs,
    from_status: "open",
    to_status: "in_progress",
    reason: null,
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  attachmentOnMine: {
    id: ulid(T0 + 70),
    blob_sha: "a".repeat(64),
    entity: "work_order",
    entity_id: IDS.woMine,
    kind: "photo",
    by: IDS.operator,
    at: T0,
    retracts: null,
    _extra: null,
  },
  // Contracts §87.1: the scan of the technician's certificate, uploaded by the manager.
  attachmentOnCert: {
    id: ulid(T0 + 265),
    blob_sha: "c".repeat(64),
    entity: "person_certification",
    entity_id: IDS.certTech,
    kind: "document",
    by: IDS.manager,
    at: T0,
    retracts: null,
    _extra: null,
  },
  attachmentOnTheirs: {
    id: ulid(T0 + 71),
    blob_sha: "b".repeat(64),
    entity: "work_order",
    entity_id: IDS.woTheirs,
    kind: "photo",
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  consumptionByTech: {
    id: ulid(T0 + 80),
    site_id: IDS.siteA,
    part_id: IDS.part,
    storeroom_id: IDS.storeroom,
    delta: -1,
    reason: "consumption",
    work_order_id: IDS.woTheirs,
    note: null,
    unit_cost_at: 12.5,
    by: IDS.technician,
    at: T0,
    retracts: null,
    _extra: null,
  },
  adjustmentByManager: {
    id: ulid(T0 + 81),
    site_id: IDS.siteA,
    part_id: IDS.part,
    storeroom_id: IDS.storeroom,
    delta: 3,
    reason: "adjustment",
    work_order_id: null,
    note: "count",
    unit_cost_at: null,
    by: IDS.manager,
    at: T0,
    retracts: null,
    _extra: null,
  },
  receipt: {
    id: ulid(T0 + 82),
    site_id: IDS.siteA,
    part_id: IDS.part,
    storeroom_id: IDS.storeroom,
    delta: 10,
    reason: "receipt",
    work_order_id: null,
    note: null,
    unit_cost_at: 12.5,
    by: IDS.manager,
    at: T0,
    retracts: null,
    _extra: null,
  },
  personOperator: {
    id: IDS.operator,
    name: "Olga Operator",
    email: null,
    hourly_rate: null,
    locale: "es-MX",
    ...stamps,
  },
  personTechnician: {
    id: IDS.technician,
    name: "Tom Tech",
    email: "tom@example.com",
    hourly_rate: 30,
    locale: "en-US",
    ...stamps,
  },
  personOther: {
    id: IDS.otherPerson,
    name: "Outsider",
    email: null,
    hourly_rate: null,
    locale: null,
    ...stamps,
  },
  // Contracts §118.1: custom roles — a base role minus switches; org-wide, no site.
  customRoleNoParts: {
    id: IDS.customRoleNoParts,
    name: "Technician without parts",
    base_role: "technician",
    description: null,
    switches: ["use_parts"],
    ...stamps,
  },
  customRoleNoCosts: {
    id: IDS.customRoleNoCosts,
    name: "Manager without costs",
    base_role: "manager",
    description: "Sees no prices",
    switches: ["see_costs", "approve_work_orders", "approve_purchase_orders"],
    ...stamps,
  },
  membershipOperator: {
    id: ulid(T0 + 90),
    person_id: IDS.operator,
    site_id: IDS.siteA,
    role: "operator",
    ...stamps,
  },
  membershipTechnician: {
    id: ulid(T0 + 91),
    person_id: IDS.technician,
    site_id: IDS.siteA,
    role: "technician",
    ...stamps,
  },
  membershipSiteB: {
    id: ulid(T0 + 92),
    person_id: IDS.otherPerson,
    site_id: IDS.siteB,
    role: "technician",
    ...stamps,
  },
  notifOperator: notificationRow(IDS.notifOperator, IDS.operator),
  notifTechnician: notificationRow(IDS.notifTechnician, IDS.technician, {
    kind: "wo_comment",
    entity_id: IDS.woTheirs,
    params: { number: "WO-2", title: "Oil leak", by: "Olga Operator" },
    read_at: T0,
  }),
  viewOperator: savedViewRow(IDS.viewOperator, IDS.operator),
  viewManager: savedViewRow(IDS.viewManager, IDS.manager, {
    name: "Line 2 urgent",
    query: "priority=high,critical&sort=-due",
    position: 1,
  }),
  personSecret: { person_id: IDS.operator, pin_hash: "x", password_hash: null, updated_at: T0 },
  session: {
    id: ulid(T0 + 95),
    token_hash: "h",
    person_id: IDS.operator,
    role: "operator",
    node_id: ulid(T0 + 96),
    station_id: null,
    created_at: T0,
    last_seen_at: T0,
    expires_at: T0 + 1,
    revoked_at: null,
  },
  node: {
    id: ulid(T0 + 96),
    person_id: IDS.operator,
    kind: "phone",
    public_key: "pk",
    label: null,
    created_at: T0,
    last_seen_at: null,
    revoked_at: null,
  },
} satisfies Record<string, Row>;

const parents: Record<string, Row> = {
  [IDS.woMine]: ROWS.woMine,
  [IDS.woTheirs]: ROWS.woTheirs,
  [IDS.woSiteB]: ROWS.woSiteB,
  [IDS.woHelped]: ROWS.woHelped,
  [IDS.assetA]: ROWS.assetA,
  [IDS.assetB]: ROWS.assetB,
  [IDS.locationA]: ROWS.locationA,
  [IDS.reqMine]: ROWS.reqMine,
  [IDS.reqTheirs]: ROWS.reqTheirs,
  [IDS.reqAnon]: ROWS.reqAnon,
  [IDS.reqSiteB]: ROWS.reqSiteB,
  [IDS.reqAccepted]: ROWS.reqAccepted,
  [IDS.remarkTheirs]: ROWS.remarkTheirs,
  [IDS.remarkFloor]: ROWS.remarkFloor,
  [IDS.remarkSiteB]: ROWS.remarkSiteB,
  [IDS.docA]: ROWS.docA,
  [IDS.docSiteB]: ROWS.docSiteB,
  [IDS.docRestricted]: ROWS.docRestricted,
  [IDS.positionA]: ROWS.positionA,
  [IDS.componentInstalled]: ROWS.componentInstalled,
  [IDS.componentSpare]: ROWS.componentSpare,
  [IDS.componentSiteB]: ROWS.componentSiteB,
  [IDS.meterA]: ROWS.meterA,
  [IDS.meterSiteB]: ROWS.meterSiteB,
  [IDS.part]: ROWS.partA,
  [IDS.partSiteB]: ROWS.partSiteB,
  [IDS.certTech]: ROWS.certTech,
  [IDS.certOther]: ROWS.certOther,
  [IDS.checkoutOperator]: ROWS.checkoutOperator,
  [IDS.checkoutTechnician]: ROWS.checkoutTechnician,
  [IDS.checkoutSiteB]: ROWS.checkoutSiteB,
  [IDS.poA]: ROWS.poA,
  [IDS.poSiteB]: ROWS.poSiteB,
};

const personSites: Record<string, string[]> = {
  [IDS.operator]: [IDS.siteA],
  [IDS.technician]: [IDS.siteA],
  [IDS.manager]: [IDS.siteA],
  [IDS.admin]: [IDS.siteA],
  [IDS.otherPerson]: [IDS.siteB],
  [IDS.viewer]: [IDS.siteA],
};

/** Read context that resolves the fixture rows above. */
export const CTX = {
  parent: (_entity: string, id: string) => parents[id],
  personSites: (id: string) => personSites[id] ?? [],
};

// Shared by the matrix property suites (`permissions-roles.test.ts`, `permissions-custom-roles.test.ts`).

export type RowKey = keyof typeof ROWS;

/** Every syncable fixture row with its entity (`ROWS` of helpers.ts). */
export const FIXTURES: Array<[EntityName, RowKey]> = (
  [
    ["org", ["org"]],
    ["site", ["siteA", "siteB"]],
    ["location", ["locationA"]],
    ["asset", ["assetA", "assetB", "positionA"]],
    ["work_order", ["woMine", "woTheirs", "woHelped", "woQuickFix", "woSiteB"]],
    ["pm_schedule", ["pmA", "pmSiteB"]],
    [
      "procedure",
      [
        "procOrg",
        "procA",
        "procSiteB",
        "procCheckA",
        "procCheckOrg",
        "procCheckSiteB",
        "procWashdownA",
        "procWashdownSiteB",
      ],
    ],
    // Contracts §170.3: checks read by every role of the site, appended as oneself; §172: runs too.
    ["inspection", ["checkMine", "checkTheirs", "checkSiteB", "runMine"]],
    ["team", ["teamOrg", "teamA", "teamTechs", "teamSiteB", "teamCrew"]],
    ["work_order_template", ["tplOrg", "tplA", "tplSiteB"]],
    ["hold_reason_def", ["hrOrg", "hrA", "hrSiteB"]],
    ["downtime_reason_def", ["drOrg", "drA", "drSiteB"]],
    ["approval", ["approvalRequestedMine", "approvalApprovedTheirs", "approvalRejectedSiteB"]],
    // Contracts §97.1: the links of one site (a cross-site link reads with both sites' roles —
    // the per-site equivalences hold for one site; `permissions-wo-links.test.ts` has the rest).
    ["wo_link", ["linkDupMine", "linkParentTheirs", "linkRelatedHelped"]],
    ["vendor", ["vendorOrg", "vendorA", "vendorSiteB"]],
    // Contracts §101.3: offers and vendor documents, read and written like vendors.
    ["vendor_part", ["vpOrg", "vpA", "vpSiteB"]],
    // Contracts §122.7: GL codes read like vendors, a site's budget like inventory.
    ["gl_code", ["glOrg", "glA", "glSiteB"]],
    ["budget", ["budgetA", "budgetGlA", "budgetSiteB"]],
    ["vendor_document", ["vdocOrg", "vdocA", "vdocSiteB"]],
    // Contracts §103.5: purchase orders, their lines and approvals.
    ["purchase_order", ["poA", "poSiteB"]],
    ["purchase_order_line", ["poLineA", "poLineSiteB"]],
    ["po_approval", ["poApprovalA", "poApprovalSiteB"]],
    ["asset_template", ["atplOrg", "atplA", "atplSiteB"]],
    ["skill", ["skillOrg", "skillA", "skillSiteB"]],
    ["person_certification", ["certTech", "certOther"]],
    ["shift", ["shiftDay", "shiftNight", "shiftSiteB"]],
    // Contracts §102.6: floor plan pins.
    ["floor_plan_pin", ["pinA", "pinSiteB"]],
    ["shift_assignment", ["lineTechnician", "lineOperator", "lineSiteB"]],
    ["tool", ["toolA", "toolSiteB"]],
    ["tool_checkout", ["checkoutOperator", "checkoutTechnician", "checkoutSiteB"]],
    ["tool_checkin", ["checkinOperator", "checkinTechnician", "checkinSiteB"]],
    ["stock_count", ["countA", "countSiteB"]],
    ["stock_count_line", ["countLineTech", "countLineSiteB"]],
    ["category", ["categoryAsset", "categoryWo", "categoryPart"]],
    ["downtime_event", ["downMine", "downTheirs", "downAnon", "downSiteB"]],
    ["checklist_result", ["resultOnMine", "resultOnTheirs", "resultOnSiteB"]],
    ["part", ["partA", "partSiteB"]],
    ["part_compatibility", ["compatA", "compatSiteB"]],
    ["part_site_limits", ["limitsA", "limitsSiteB"]],
    ["part_storeroom_limits", ["roomLimitsA", "roomLimitsSiteB"]],
    ["part_reservation", ["reservationA", "reservationSiteB"]],
    ["storeroom", ["storeroomA", "storeroomB"]],
    ["document", ["docA", "docSiteB", "docRestricted"]],
    ["component_instance", ["componentInstalled", "componentSpare", "componentSiteB"]],
    ["installation_record", ["recordOnInstalled", "recordSiteB"]],
    ["document_revision", ["revisionOnDocA", "revisionOnDocSiteB", "revisionOnRestricted"]],
    ["meter", ["meterA", "meterSiteB"]],
    ["meter_reading", ["readingOnMeterA", "readingOnMeterSiteB"]],
    [
      "work_order_asset",
      ["roundAssetOnMine", "roundAssetOnTheirs", "roundAssetOnHelped", "roundAssetOnSiteB"],
    ],
    ["scan_confirmation", ["scanOnMine", "scanOnTheirs", "scanOnHelped", "scanManual"]],
    ["signature_proof", ["proofOnMine", "proofOnTheirs"]],
    ["labor_entry", ["laborOnMine", "laborOnTheirs", "laborOnHelped", "laborForOutsider"]],
    ["work_timer", ["timerMine", "timerTheirs", "timerStopped", "timerSiteB"]],
    ["additional_cost", ["costOnMine", "costOnTheirs", "costOnSiteB"]],
    ["custom_field_def", ["defVoltage", "defPermit", "defRetired"]],
    [
      "custom_field_value",
      ["valueOnAssetA", "valueOnAssetB", "valueOnWoMine", "valueOnWoTheirs", "valueOnWoSiteB"],
    ],
    ["document_link", ["linkOnDocA", "linkOnDocSiteB"]],
    [
      "request",
      [
        "reqMine",
        "reqTheirs",
        "reqAnon",
        "reqSiteB",
        "reqAccepted",
        "remarkTheirs",
        "remarkFloor",
        "remarkSiteB",
      ],
    ],
    [
      "comment",
      [
        "commentOnReqMine",
        "commentOnReqAnon",
        "commentOnMine",
        "commentOnTheirs",
        "commentOnAsset",
        "washdownOnAsset",
        "washdownTheirs",
        "seenOnRemark",
        "seenOnFloorRemark",
        "fixedOnRemark",
        "fixedOnFloorRemark",
      ],
    ],
    [
      "attachment_link",
      ["attachmentOnReqMine", "attachmentOnReqAnon", "attachmentOnMine", "attachmentOnCert"],
    ],
    ["wo_status_transition", ["transitionMine", "transitionTheirs"]],
    ["inventory_movement", ["consumptionByTech", "adjustmentByManager", "receipt"]],
    ["person", ["personOperator", "personTechnician", "personOther"]],
    ["membership", ["membershipOperator", "membershipTechnician", "membershipSiteB"]],
    // Contracts §118.1: custom roles, org-wide and read by everyone.
    ["custom_role", ["customRoleNoParts", "customRoleNoCosts"]],
    ["notification", ["notifOperator", "notifTechnician"]],
    ["saved_view", ["viewOperator", "viewManager"]],
    ["saved_report", ["reportMine", "reportShared", "reportOrgShared", "reportSiteB"]],
    ["dashboard", ["dashMine", "dashShared", "dashOrgShared"]],
  ] as Array<[EntityName, RowKey[]]>
).flatMap(([entity, keys]) => keys.map((key): [EntityName, RowKey] => [entity, key]));
export const SITE_C = "01SITECNOTAFIXTURESITE0000";
export const PEOPLE = [
  IDS.operator,
  IDS.technician,
  IDS.manager,
  IDS.admin,
  IDS.viewer,
  IDS.otherPerson,
];
export const ACTIONS: WriteAction[] = ["create", "update", "append", "delete", "retract"];

export const arbFixture = fc.constantFrom(...FIXTURES);
export const arbAction = fc.constantFrom(...ACTIONS);
export const arbPerson = fc.constantFrom(...PEOPLE);
export const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** A person with a random role (or none) at each of A, B and a site no fixture lives on. */
export const arbMixedActor: fc.Arbitrary<Actor> = fc
  .record({ person: arbPerson, a: arbSiteRole, b: arbSiteRole, c: arbSiteRole })
  .map(({ person, a, b, c }) => {
    const roles: Record<string, Role> = {};
    if (a) roles[IDS.siteA] = a;
    if (b) roles[IDS.siteB] = b;
    if (c) roles[SITE_C] = c;
    return siteActor(person, roles);
  });

/** A patch of 1–3 of the row's own columns (their current values), optionally with `updated_at`. */
export function arbPatchOf(row: Row): fc.Arbitrary<Row | undefined> {
  const columns = Object.keys(row).filter((k) => k !== "id" && k !== "site_id");
  if (columns.length === 0) return fc.constant(undefined);
  return fc.option(
    fc
      .uniqueArray(fc.constantFrom(...columns), { minLength: 1, maxLength: 3 })
      .map((keys) => ({ ...Object.fromEntries(keys.map((k) => [k, row[k]])), updated_at: T0 + 1 })),
    { nil: undefined },
  );
}

/** The site whose role decides a row (§68.2): its parent's for a dependent row; null = org-wide. */
export function decidingSite(entity: EntityName, row: Row, ctx: ReadContext): string | null {
  const spec = TABLES[entity];
  if (spec.parent) {
    const ref = spec.parent;
    const parentEntity = "entity" in ref ? ref.entity : row[ref.entityColumn];
    const parentId = row[ref.idColumn];
    if (isEntityName(parentEntity) && typeof parentId === "string") {
      const parent = ctx.parent?.(parentEntity, parentId);
      if (parent) return decidingSite(parentEntity, parent, ctx);
    }
  }
  if (!spec.siteColumn) return null;
  const site = row[spec.siteColumn];
  return typeof site === "string" ? site : null;
}
