import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ROLE_SWITCHES } from "../src/custom-roles.ts";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import { ulid } from "../src/ids.ts";
import {
  type Actor,
  canAdminister,
  canOpenRestricted,
  canRead,
  canReadBlob,
  canWrite,
  isLiveGrant,
  type Row,
  readFilter,
  visibleEntityIds,
  type WriteAction,
} from "../src/permissions.ts";
import {
  APPEND_ONLY_ENTITIES,
  EDITABLE_ENTITIES,
  ENTITY_NAMES,
  type EntityName,
  SERVER_ONLY_ENTITIES,
  TABLES,
} from "../src/registry.ts";
import { ROLES } from "../src/tables/people.ts";
import { REQUEST_STATUSES } from "../src/tables/requests.ts";
import { OPERATOR_DOWNTIME_FIELDS } from "../src/zod/downtime.ts";
import type { Role } from "../src/zod/enums.ts";
import { RECIPIENT_NOTIFICATION_FIELDS } from "../src/zod/notifications.ts";
import { REPORTER_REQUEST_FIELDS, REQUEST_TRIAGE_FIELDS } from "../src/zod/requests.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

type RowKey = keyof typeof ROWS;

// Plan 5.11 — who sees what. Columns: role, entity, which fixture row, visible?
const READ_MATRIX: Array<[Role, EntityName, RowKey, boolean]> = [
  // operator: assets and locations of their sites
  ["operator", "asset", "assetA", true],
  ["operator", "asset", "assetB", false],
  ["operator", "location", "locationA", true],
  ["operator", "site", "siteA", true],
  ["operator", "site", "siteB", false],
  ["operator", "org", "org", true],
  // operator: only work orders assigned to them
  ["operator", "work_order", "woMine", true],
  ["operator", "work_order", "woTheirs", false],
  ["operator", "work_order", "woSiteB", false], // assigned to them but outside their sites
  ["technician", "work_order", "woTheirs", true],
  ["technician", "work_order", "woMine", true],
  ["manager", "work_order", "woMine", true],
  ["admin", "work_order", "woSiteB", false], // admin is site-bound for operational data
  // requests (contracts §22): an operator sees what they reported; technicians and up all of
  // their sites, anonymous reports included
  ["operator", "request", "reqMine", true],
  ["operator", "request", "reqTheirs", false],
  ["operator", "request", "reqAnon", false],
  ["operator", "request", "reqSiteB", false], // reported by them but outside their sites
  ["operator", "request", "reqAccepted", true], // still theirs after triage
  ["technician", "request", "reqMine", true],
  ["technician", "request", "reqAnon", true],
  ["technician", "request", "reqSiteB", false],
  ["manager", "request", "reqAnon", true],
  ["admin", "request", "reqSiteB", false], // site-bound like every operational row
  ["operator", "comment", "commentOnReqMine", true],
  ["operator", "comment", "commentOnReqAnon", false],
  ["technician", "comment", "commentOnReqAnon", true],
  ["operator", "attachment_link", "attachmentOnReqMine", true],
  ["operator", "attachment_link", "attachmentOnReqAnon", false],
  ["technician", "attachment_link", "attachmentOnReqAnon", true],
  // PM (contracts §24): schedules for technicians and up in their sites; answers follow the WO
  ["operator", "pm_schedule", "pmA", false],
  ["technician", "pm_schedule", "pmA", true],
  ["technician", "pm_schedule", "pmSiteB", false],
  ["manager", "pm_schedule", "pmA", true],
  ["admin", "pm_schedule", "pmSiteB", false],
  ["operator", "checklist_result", "resultOnMine", true],
  ["operator", "checklist_result", "resultOnTheirs", false],
  ["operator", "checklist_result", "resultOnSiteB", false],
  ["technician", "checklist_result", "resultOnTheirs", true],
  ["technician", "checklist_result", "resultOnSiteB", false],
  // categories (contracts §28): everyone, soft-deleted ones too (old rows keep their name)
  ["operator", "category", "categoryAsset", true],
  ["technician", "category", "categoryWo", true],
  ["admin", "category", "categoryAsset", true],
  // downtime (contracts §29): whoever reads the asset's site, operators too
  ["operator", "downtime_event", "downMine", true],
  ["operator", "downtime_event", "downTheirs", true],
  ["operator", "downtime_event", "downAnon", true],
  ["operator", "downtime_event", "downSiteB", false],
  ["technician", "downtime_event", "downSiteB", false],
  ["manager", "downtime_event", "downAnon", true],
  ["admin", "downtime_event", "downSiteB", false],
  // components (contracts §37): technicians and up in their sites; operators never; the records
  // follow their component
  ["operator", "component_instance", "componentInstalled", false],
  ["operator", "component_instance", "componentSpare", false],
  ["technician", "component_instance", "componentInstalled", true],
  ["technician", "component_instance", "componentSiteB", false],
  ["manager", "component_instance", "componentSpare", true],
  ["admin", "component_instance", "componentSiteB", false], // site-bound
  ["operator", "installation_record", "recordOnInstalled", false],
  ["technician", "installation_record", "recordOnInstalled", true],
  ["technician", "installation_record", "recordSiteB", false],
  ["manager", "installation_record", "recordOnInstalled", true],
  // documents (contracts §27): everyone of the site reads general documents, their revisions
  // and links; restricted ones are phase 3 and read by nobody here
  ["operator", "document", "docA", true],
  ["operator", "document", "docSiteB", false],
  ["technician", "document", "docA", true],
  ["admin", "document", "docSiteB", false], // site-bound like every operational row
  ["operator", "document", "docRestricted", false],
  ["admin", "document", "docRestricted", false],
  ["operator", "document_revision", "revisionOnDocA", true],
  ["operator", "document_revision", "revisionOnDocSiteB", false],
  ["manager", "document_revision", "revisionOnRestricted", false],
  ["operator", "document_link", "linkOnDocA", true],
  ["technician", "document_link", "linkOnDocSiteB", false],
  // meters (contracts §38): technicians and up in their sites, never operators; readings with
  // their meter
  ["operator", "meter", "meterA", false],
  ["technician", "meter", "meterA", true],
  ["technician", "meter", "meterSiteB", false],
  ["manager", "meter", "meterA", true],
  ["admin", "meter", "meterSiteB", false],
  ["operator", "meter_reading", "readingOnMeterA", false],
  ["technician", "meter_reading", "readingOnMeterA", true],
  ["technician", "meter_reading", "readingOnMeterSiteB", false],
  ["manager", "meter_reading", "readingOnMeterA", true],
  // helpers, labour and cost (contracts §40): an operator reads the work orders they help on;
  // entries and costs are read with their work order
  ["operator", "work_order", "woHelped", true],
  ["technician", "work_order", "woHelped", true],
  ["operator", "labor_entry", "laborOnMine", true],
  ["operator", "labor_entry", "laborOnTheirs", false],
  ["operator", "labor_entry", "laborOnHelped", true],
  ["operator", "labor_entry", "laborOnSiteB", false],
  ["technician", "labor_entry", "laborOnTheirs", true],
  ["technician", "labor_entry", "laborOnSiteB", false],
  ["manager", "labor_entry", "laborOnMine", true],
  ["admin", "labor_entry", "laborOnSiteB", false], // site-bound
  ["operator", "additional_cost", "costOnMine", true],
  ["operator", "additional_cost", "costOnTheirs", false],
  ["technician", "additional_cost", "costOnTheirs", true],
  ["manager", "additional_cost", "costOnSiteB", false],
  // custom fields (contracts §41): definitions for everyone, deleted ones too; values with the
  // record they sit on
  ["operator", "custom_field_def", "defVoltage", true],
  ["operator", "custom_field_def", "defPermit", true],
  ["technician", "custom_field_def", "defRetired", true],
  ["operator", "custom_field_value", "valueOnAssetA", true],
  ["operator", "custom_field_value", "valueOnAssetB", false],
  ["operator", "custom_field_value", "valueOnWoMine", true],
  ["operator", "custom_field_value", "valueOnWoTheirs", false],
  ["operator", "custom_field_value", "valueOnWoSiteB", false],
  ["technician", "custom_field_value", "valueOnWoTheirs", true],
  ["technician", "custom_field_value", "valueOnWoSiteB", false],
  ["manager", "custom_field_value", "valueOnWoMine", true],
  ["admin", "custom_field_value", "valueOnAssetB", false], // site-bound like the asset
  // dependent rows follow the parent
  ["operator", "comment", "commentOnMine", true],
  ["operator", "comment", "commentOnTheirs", false],
  ["operator", "comment", "commentOnAsset", true],
  ["technician", "comment", "commentOnTheirs", true],
  ["operator", "wo_status_transition", "transitionMine", true],
  ["operator", "wo_status_transition", "transitionTheirs", false],
  ["manager", "wo_status_transition", "transitionTheirs", true],
  ["operator", "attachment_link", "attachmentOnMine", true],
  ["operator", "attachment_link", "attachmentOnTheirs", false],
  ["technician", "attachment_link", "attachmentOnTheirs", true],
  // inventory: never for operators
  ["operator", "inventory_movement", "consumptionByTech", false],
  ["technician", "inventory_movement", "consumptionByTech", true],
  ["manager", "inventory_movement", "adjustmentByManager", true],
  // parts, compatibility, the storeroom (contracts §35): technicians and up in their sites
  ["operator", "part", "partA", false],
  ["technician", "part", "partA", true],
  ["technician", "part", "partSiteB", false],
  ["manager", "part", "partA", true],
  ["admin", "part", "partSiteB", false], // site-bound like every operational row
  ["operator", "part_compatibility", "compatA", false],
  ["technician", "part_compatibility", "compatA", true],
  ["technician", "part_compatibility", "compatSiteB", false],
  ["operator", "storeroom", "storeroomA", false],
  ["technician", "storeroom", "storeroomA", true],
  ["manager", "storeroom", "storeroomB", false],
  ["operator", "category", "categoryPart", true],
  // persons: operator only themselves; technician/manager colleagues of their sites; admin all
  ["operator", "person", "personOperator", true],
  ["operator", "person", "personTechnician", false],
  ["technician", "person", "personOperator", true],
  ["technician", "person", "personOther", false],
  ["manager", "person", "personOther", false],
  ["admin", "person", "personOther", true],
  // memberships: operator only their own
  ["operator", "membership", "membershipOperator", true],
  ["operator", "membership", "membershipTechnician", false],
  ["technician", "membership", "membershipOperator", true],
  ["technician", "membership", "membershipSiteB", false],
  ["admin", "membership", "membershipSiteB", true],
  // notifications (contracts §25): the recipient only, whatever the role
  ["operator", "notification", "notifOperator", true],
  ["technician", "notification", "notifOperator", false],
  ["manager", "notification", "notifOperator", false],
  ["admin", "notification", "notifOperator", false],
  ["technician", "notification", "notifTechnician", true],
  ["operator", "notification", "notifTechnician", false],
  // saved views (contracts §56): the owner only, whatever the role; admins see nobody else's
  ["operator", "saved_view", "viewOperator", true],
  ["technician", "saved_view", "viewOperator", false],
  ["manager", "saved_view", "viewOperator", false],
  ["admin", "saved_view", "viewOperator", false],
  ["manager", "saved_view", "viewManager", true],
  ["admin", "saved_view", "viewManager", false],
  ["operator", "saved_view", "viewManager", false],
  // server-only: nobody, ever, through sync
  ["admin", "person_secret", "personSecret", false],
  ["admin", "session", "session", false],
  ["admin", "node", "node", false],
  ["operator", "person_secret", "personSecret", false],
  ["technician", "session", "session", false],
  ["manager", "node", "node", false],
];

describe("canRead (plan 5.11)", () => {
  for (const [role, entity, rowKey, expected] of READ_MATRIX) {
    it(`${role} ${expected ? "sees" : "does not see"} ${entity} ${rowKey}`, () => {
      expect(canRead(actor(role), entity, ROWS[rowKey], CTX)).toBe(expected);
    });
  }

  it("dependent rows are invisible without a parent resolver", () => {
    expect(canRead(actor("manager"), "comment", ROWS.commentOnMine)).toBe(false);
    expect(canRead(actor("admin"), "wo_status_transition", ROWS.transitionMine, {})).toBe(false);
  });

  it("visibleEntityIds filters a result set", () => {
    const rows = [ROWS.woMine, ROWS.woTheirs, ROWS.woSiteB];
    expect(visibleEntityIds(actor("operator"), "work_order", rows)).toEqual([IDS.woMine]);
    expect(visibleEntityIds(actor("technician"), "work_order", rows)).toEqual([
      IDS.woMine,
      IDS.woTheirs,
    ]);
  });

  it("a blob is readable through any readable attachment link", () => {
    expect(canReadBlob(actor("operator"), [ROWS.attachmentOnTheirs], [], CTX)).toBe(false);
    expect(
      canReadBlob(actor("operator"), [ROWS.attachmentOnTheirs, ROWS.attachmentOnMine], [], CTX),
    ).toBe(true);
    expect(canReadBlob(actor("operator"), [], [], CTX)).toBe(false);
  });

  it("a blob is readable through any readable document revision (contracts §27)", () => {
    const op = actor("operator");
    expect(canReadBlob(op, [], [ROWS.revisionOnDocA], CTX)).toBe(true);
    expect(canReadBlob(op, [], [ROWS.revisionOnDocSiteB], CTX)).toBe(false);
    expect(canReadBlob(op, [], [ROWS.revisionOnDocSiteB, ROWS.revisionOnDocA], CTX)).toBe(true);
    // either list is enough; neither readable → no
    expect(canReadBlob(op, [ROWS.attachmentOnTheirs], [ROWS.revisionOnDocA], CTX)).toBe(true);
    expect(canReadBlob(op, [ROWS.attachmentOnTheirs], [ROWS.revisionOnDocSiteB], CTX)).toBe(false);
    expect(canReadBlob(actor("admin"), [], [ROWS.revisionOnRestricted], CTX)).toBe(false);
    // without the parent resolver a revision grants nothing
    expect(canReadBlob(op, [], [ROWS.revisionOnDocA])).toBe(false);
  });
});

// Plan 4.1 — who may write what. Columns: role, entity, action, fixture row, patch, allowed?
const P = { updated_at: T0 + 1 };
const SKIP = { skipped_reason: "No access", updated_at: T0 + 1 };
const WRITE_MATRIX: Array<[Role, EntityName, WriteAction, RowKey, Row | undefined, boolean]> = [
  // operator: report problems, close assigned work; nothing else
  ["operator", "asset", "create", "assetA", undefined, false],
  ["operator", "asset", "update", "assetA", { ...P, name: "x" }, false],
  ["operator", "location", "create", "locationA", undefined, false],
  ["operator", "work_order", "create", "woMine", undefined, false],
  ["operator", "work_order", "update", "woMine", { ...P, status: "in_progress" }, true],
  // contracts §53, decision 4: the checklist copy is never the operator's (answers are rows)
  [
    "operator",
    "work_order",
    "update",
    "woMine",
    { ...P, checklist_snapshot: { done: true } },
    false,
  ],
  ["operator", "work_order", "update", "woMine", { ...P, priority: "critical" }, false],
  ["operator", "work_order", "update", "woMine", { ...P, assignee_id: IDS.technician }, false],
  ["operator", "work_order", "update", "woTheirs", { ...P, status: "in_progress" }, false],
  ["operator", "work_order", "delete", "woMine", undefined, false],
  ["operator", "wo_status_transition", "append", "transitionMine", undefined, true],
  ["operator", "wo_status_transition", "append", "transitionTheirs", undefined, false],
  ["operator", "comment", "append", "commentOnMine", undefined, true],
  ["operator", "comment", "append", "commentOnTheirs", undefined, false],
  ["operator", "comment", "append", "commentOnAsset", undefined, true],
  ["operator", "comment", "retract", "commentOnMine", undefined, true], // own comment
  ["operator", "attachment_link", "append", "attachmentOnMine", undefined, true],
  ["operator", "attachment_link", "append", "attachmentOnTheirs", undefined, false],
  ["operator", "inventory_movement", "append", "consumptionByTech", undefined, false],
  ["operator", "person", "update", "personOperator", { ...P, name: "Olga O." }, true],
  ["operator", "person", "update", "personOperator", { ...P, hourly_rate: 99 }, false],
  ["operator", "person", "update", "personTechnician", { ...P, name: "x" }, false],
  ["operator", "membership", "create", "membershipOperator", undefined, false],
  ["operator", "site", "update", "siteA", P, false],
  ["operator", "org", "update", "org", P, false],
  // requests (contracts §22): everyone reports, an operator only as themselves; the reporter
  // may fix what and where while new; triage and deletes are the manager's
  ["operator", "request", "create", "reqMine", undefined, true],
  ["operator", "request", "create", "reqTheirs", undefined, false], // someone else as reporter
  ["operator", "request", "create", "reqAnon", undefined, false], // anonymous only via /report
  ["operator", "request", "create", "reqSiteB", undefined, false], // outside their sites
  ["operator", "request", "create", "reqAccepted", undefined, false], // triage fields on create
  ["operator", "request", "update", "reqMine", { ...P, title: "Belt squeal" }, true],
  ["operator", "request", "update", "reqMine", { ...P, priority: "critical" }, true],
  ["operator", "request", "update", "reqMine", { ...P, asset_id: null, location_id: null }, true],
  ["operator", "request", "update", "reqMine", { ...P, status: "rejected" }, false],
  ["operator", "request", "update", "reqMine", { ...P, site_id: IDS.siteA }, false],
  ["operator", "request", "update", "reqMine", { ...P, reporter_id: IDS.technician }, false],
  ["operator", "request", "update", "reqTheirs", { ...P, title: "x" }, false],
  ["operator", "request", "update", "reqAccepted", { ...P, title: "x" }, false], // not new
  ["operator", "request", "delete", "reqMine", undefined, false],
  ["operator", "comment", "append", "commentOnReqMine", undefined, true],
  ["operator", "comment", "append", "commentOnReqAnon", undefined, false],
  ["operator", "attachment_link", "append", "attachmentOnReqMine", undefined, true],
  ["operator", "attachment_link", "append", "attachmentOnReqAnon", undefined, false],
  ["technician", "request", "create", "reqTheirs", undefined, true],
  ["technician", "request", "create", "reqAnon", undefined, true],
  ["technician", "request", "update", "reqTheirs", { ...P, description: "More noise" }, true],
  ["technician", "request", "update", "reqAnon", { ...P, title: "x" }, false],
  [
    "technician",
    "request",
    "update",
    "reqAnon",
    { ...P, status: "rejected", reject_reason: "dup" },
    false,
  ],
  ["technician", "request", "delete", "reqTheirs", undefined, false],
  ["technician", "attachment_link", "append", "attachmentOnReqAnon", undefined, true],
  [
    "manager",
    "request",
    "update",
    "reqAnon",
    { ...P, status: "accepted", work_order_id: IDS.woMine, triaged_by: IDS.manager },
    true,
  ],
  ["manager", "request", "update", "reqAccepted", { ...P, title: "Belt noise, line 2" }, true],
  ["manager", "request", "update", "reqSiteB", P, false], // other site
  ["manager", "request", "update", "reqAnon", { ...P, site_id: IDS.siteB }, false], // move out
  ["manager", "request", "delete", "reqAnon", undefined, true],
  ["manager", "request", "create", "reqAccepted", undefined, true],
  ["admin", "request", "update", "reqMine", { ...P, status: "rejected" }, true],
  // PM (contracts §24): managers plan; whoever may update the work order answers its checklist
  ["operator", "pm_schedule", "create", "pmA", undefined, false],
  ["technician", "pm_schedule", "create", "pmA", undefined, false],
  ["technician", "pm_schedule", "update", "pmA", { ...P, active: false }, false],
  ["manager", "pm_schedule", "create", "pmA", undefined, true],
  ["manager", "pm_schedule", "update", "pmA", { ...P, next_due_at: T0 + 1 }, true],
  ["manager", "pm_schedule", "delete", "pmA", undefined, true],
  ["manager", "pm_schedule", "update", "pmSiteB", P, false], // other site
  ["manager", "pm_schedule", "update", "pmA", { ...P, site_id: IDS.siteB }, false], // move out
  ["admin", "pm_schedule", "create", "pmSiteB", undefined, false], // site-bound
  ["admin", "pm_schedule", "update", "pmA", { ...P, checklist: null }, true],
  ["operator", "checklist_result", "append", "resultOnMine", undefined, true],
  ["operator", "checklist_result", "append", "resultOnTheirs", undefined, false],
  ["operator", "checklist_result", "append", "resultOnSiteB", undefined, false],
  ["operator", "checklist_result", "retract", "resultOnMine", undefined, true], // own
  ["technician", "checklist_result", "append", "resultOnTheirs", undefined, true],
  ["technician", "checklist_result", "append", "resultOnMine", undefined, true],
  ["technician", "checklist_result", "append", "resultOnSiteB", undefined, false],
  ["technician", "checklist_result", "retract", "resultOnTheirs", undefined, true], // own
  ["technician", "checklist_result", "retract", "resultOnMine", undefined, false], // operator's
  ["manager", "checklist_result", "retract", "resultOnMine", undefined, true],
  ["admin", "checklist_result", "update", "resultOnMine", P, false], // append-only
  // categories (contracts §28): org-wide reference data, managers and up
  ["operator", "category", "create", "categoryAsset", undefined, false],
  ["technician", "category", "create", "categoryAsset", undefined, false],
  ["technician", "category", "update", "categoryAsset", { ...P, name: "x" }, false],
  ["manager", "category", "create", "categoryAsset", undefined, true],
  ["manager", "category", "update", "categoryAsset", { ...P, name: "Packing" }, true],
  ["manager", "category", "delete", "categoryAsset", undefined, true],
  ["manager", "category", "update", "categoryWo", { ...P, deleted_at: null }, true],
  ["admin", "category", "create", "categoryWo", undefined, true],
  ["manager", "category", "append", "categoryAsset", undefined, false],
  // downtime (contracts §29, §173): everyone records a stop in their sites (an operator only as
  // themselves); the operator ends any stop of their sites (ended_at, note), whoever recorded it;
  // technicians and up edit any; managers and up delete
  ["operator", "downtime_event", "create", "downMine", undefined, true],
  ["operator", "downtime_event", "create", "downTheirs", undefined, false], // as someone else
  ["operator", "downtime_event", "create", "downAnon", undefined, false], // anonymous: /report only
  ["operator", "downtime_event", "create", "downSiteB", undefined, false], // outside their sites
  ["operator", "downtime_event", "update", "downMine", { ...P, ended_at: T0 + 60_000 }, true],
  ["operator", "downtime_event", "update", "downMine", { ...P, note: "Belt off" }, true],
  ["operator", "downtime_event", "update", "downMine", { ...P, reason: "planned" }, false],
  ["operator", "downtime_event", "update", "downMine", { ...P, started_at: T0 - 1 }, false],
  ["operator", "downtime_event", "update", "downMine", { ...P, work_order_id: IDS.woMine }, false],
  ["operator", "downtime_event", "update", "downTheirs", { ...P, ended_at: T0 + 1 }, true],
  ["operator", "downtime_event", "update", "downTheirs", { ...P, note: "Belt off" }, true],
  ["operator", "downtime_event", "update", "downAnon", { ...P, ended_at: T0 + 1 }, true],
  ["operator", "downtime_event", "update", "downAnon", { ...P, ended_at: T0 + 1, note: "x" }, true],
  ["operator", "downtime_event", "update", "downTheirs", { ...P, reason: "planned" }, false],
  ["operator", "downtime_event", "update", "downTheirs", { ...P, reason_def_id: IDS.drA }, false],
  ["operator", "downtime_event", "update", "downTheirs", { ...P, started_at: T0 - 1 }, false],
  ["operator", "downtime_event", "update", "downAnon", { ...P, asset_id: IDS.assetA }, false],
  ["operator", "downtime_event", "update", "downAnon", { ...P, reported_by: IDS.operator }, false],
  ["operator", "downtime_event", "update", "downAnon", { ...P, request_id: IDS.reqMine }, false],
  ["operator", "downtime_event", "update", "downAnon", { ...P, work_order_id: IDS.woMine }, false],
  ["operator", "downtime_event", "update", "downAnon", { ...P, site_id: IDS.siteB }, false],
  ["operator", "downtime_event", "update", "downSiteB", { ...P, ended_at: T0 + 1 }, false], // another site's
  ["operator", "downtime_event", "delete", "downMine", undefined, false],
  ["operator", "downtime_event", "delete", "downTheirs", undefined, false],
  ["viewer", "downtime_event", "update", "downMine", { ...P, ended_at: T0 + 1 }, false],
  ["viewer", "downtime_event", "update", "downTheirs", { ...P, ended_at: T0 + 1 }, false],
  ["viewer", "downtime_event", "update", "downAnon", { ...P, note: "x" }, false],
  ["technician", "downtime_event", "create", "downAnon", undefined, true],
  ["technician", "downtime_event", "create", "downMine", undefined, true],
  ["technician", "downtime_event", "update", "downMine", { ...P, reason: "planned" }, true],
  [
    "technician",
    "downtime_event",
    "update",
    "downAnon",
    { ...P, ended_at: T0 + 1, work_order_id: IDS.woTheirs },
    true,
  ],
  ["technician", "downtime_event", "update", "downSiteB", { ...P, ended_at: T0 + 1 }, false],
  ["technician", "downtime_event", "delete", "downTheirs", undefined, false],
  ["manager", "downtime_event", "delete", "downTheirs", undefined, true],
  ["manager", "downtime_event", "update", "downMine", { ...P, site_id: IDS.siteB }, false],
  ["admin", "downtime_event", "delete", "downSiteB", undefined, false], // site-bound
  // components (contracts §37): technicians and up create, install and remove; managers delete;
  // records are appended by technicians and up, retracted by managers and up
  ["operator", "component_instance", "create", "componentSpare", undefined, false],
  ["operator", "component_instance", "update", "componentSpare", { ...P, name: "x" }, false],
  ["technician", "component_instance", "create", "componentSpare", undefined, true],
  [
    "technician",
    "component_instance",
    "update",
    "componentSpare",
    { ...P, status: "installed", position_id: IDS.positionA, installed_at: T0 + 1 },
    true,
  ],
  ["technician", "component_instance", "update", "componentSiteB", { ...P, name: "x" }, false],
  ["technician", "component_instance", "delete", "componentSpare", undefined, false],
  ["manager", "component_instance", "delete", "componentSpare", undefined, true],
  [
    "manager",
    "component_instance",
    "update",
    "componentSpare",
    { ...P, site_id: IDS.siteB },
    false,
  ],
  ["admin", "component_instance", "delete", "componentSiteB", undefined, false], // site-bound
  ["operator", "installation_record", "append", "recordOnInstalled", undefined, false],
  ["technician", "installation_record", "append", "recordOnInstalled", undefined, true],
  ["technician", "installation_record", "append", "recordSiteB", undefined, false],
  ["technician", "installation_record", "retract", "recordOnInstalled", undefined, false],
  ["manager", "installation_record", "retract", "recordOnInstalled", undefined, true],
  ["admin", "installation_record", "retract", "recordSiteB", undefined, false], // site-bound
  // custom fields (contracts §41): definitions are the administrator's; a value follows the
  // parent's update rule
  ["operator", "custom_field_def", "create", "defVoltage", undefined, false],
  ["technician", "custom_field_def", "update", "defVoltage", { ...P, label: "x" }, false],
  ["manager", "custom_field_def", "create", "defVoltage", undefined, false],
  ["manager", "custom_field_def", "delete", "defPermit", undefined, false],
  ["admin", "custom_field_def", "create", "defVoltage", undefined, true],
  ["admin", "custom_field_def", "update", "defPermit", { ...P, required_on_close: false }, true],
  ["admin", "custom_field_def", "delete", "defRetired", undefined, true],
  ["admin", "custom_field_def", "append", "defVoltage", undefined, false],
  ["operator", "custom_field_value", "create", "valueOnAssetA", undefined, false], // the asset
  ["operator", "custom_field_value", "create", "valueOnWoMine", undefined, true],
  ["operator", "custom_field_value", "update", "valueOnWoMine", { ...P, value: false }, true],
  ["operator", "custom_field_value", "delete", "valueOnWoMine", undefined, true],
  ["operator", "custom_field_value", "create", "valueOnWoTheirs", undefined, false],
  [
    "operator",
    "custom_field_value",
    "update",
    "valueOnWoMine",
    { ...P, entity_id: IDS.woTheirs },
    false,
  ], // moved to someone else's work order
  ["technician", "custom_field_value", "create", "valueOnAssetA", undefined, false], // managers edit assets
  ["technician", "custom_field_value", "create", "valueOnWoTheirs", undefined, true],
  ["technician", "custom_field_value", "update", "valueOnWoMine", { ...P, value: true }, true],
  ["technician", "custom_field_value", "create", "valueOnWoSiteB", undefined, false],
  ["manager", "custom_field_value", "create", "valueOnAssetA", undefined, true],
  ["manager", "custom_field_value", "update", "valueOnAssetA", { ...P, value: "120 V" }, true],
  ["manager", "custom_field_value", "delete", "valueOnAssetA", undefined, true],
  ["manager", "custom_field_value", "create", "valueOnAssetB", undefined, false], // other site
  ["admin", "custom_field_value", "create", "valueOnWoSiteB", undefined, false], // site-bound
  // documents (contracts §27): technicians and up add, upload, link and pin; managers delete
  ["operator", "document", "create", "docA", undefined, false],
  ["operator", "document", "update", "docA", { ...P, title: "x" }, false],
  ["technician", "document", "create", "docA", undefined, true],
  [
    "technician",
    "document",
    "update",
    "docA",
    { ...P, current_revision_id: ROWS.revisionOnDocA.id },
    true,
  ],
  ["technician", "document", "delete", "docA", undefined, false],
  ["technician", "document", "create", "docSiteB", undefined, false], // other site
  ["manager", "document", "delete", "docA", undefined, true],
  ["manager", "document", "update", "docA", { ...P, site_id: IDS.siteB }, false], // move out
  ["admin", "document", "update", "docA", { ...P, kind: "drawing" }, true],
  ["operator", "document_revision", "append", "revisionOnDocA", undefined, false],
  ["technician", "document_revision", "append", "revisionOnDocA", undefined, true],
  ["technician", "document_revision", "append", "revisionOnDocSiteB", undefined, false],
  ["technician", "document_revision", "retract", "revisionOnDocA", undefined, true], // own
  ["manager", "document_revision", "retract", "revisionOnDocA", undefined, true],
  ["manager", "document_revision", "append", "revisionOnRestricted", undefined, false],
  ["admin", "document_revision", "update", "revisionOnDocA", P, false], // append-only
  ["operator", "document_link", "create", "linkOnDocA", undefined, false],
  ["operator", "document_link", "update", "linkOnDocA", { ...P, pinned: false }, false],
  ["technician", "document_link", "create", "linkOnDocA", undefined, true],
  ["technician", "document_link", "update", "linkOnDocA", { ...P, pinned: false }, true],
  ["technician", "document_link", "delete", "linkOnDocA", undefined, true],
  [
    "technician",
    "document_link",
    "update",
    "linkOnDocA",
    { ...P, deleted_at: null, deleted_by: null },
    true,
  ],
  ["technician", "document_link", "create", "linkOnDocSiteB", undefined, false], // other site
  [
    "manager",
    "document_link",
    "update",
    "linkOnDocA",
    { ...P, document_id: IDS.docRestricted },
    false,
  ], // to a document they cannot read
  // technician: work orders, parts consumption, comments; no reference data, no deletes
  ["technician", "asset", "create", "assetA", undefined, false],
  ["technician", "asset", "update", "assetA", { ...P, status: "down" }, false],
  ["technician", "location", "update", "locationA", { ...P, name: "x" }, false],
  ["technician", "work_order", "create", "woTheirs", undefined, true],
  ["technician", "work_order", "update", "woMine", { ...P, assignee_id: IDS.technician }, true],
  ["technician", "work_order", "update", "woSiteB", P, false],
  ["technician", "work_order", "delete", "woTheirs", undefined, false],
  ["technician", "wo_status_transition", "append", "transitionMine", undefined, true],
  ["technician", "comment", "append", "commentOnMine", undefined, true],
  ["technician", "comment", "retract", "commentOnTheirs", undefined, true], // own
  ["technician", "comment", "retract", "commentOnMine", undefined, false], // operator's
  ["technician", "inventory_movement", "append", "consumptionByTech", undefined, true],
  ["technician", "inventory_movement", "append", "adjustmentByManager", undefined, false],
  ["technician", "inventory_movement", "append", "receipt", undefined, false],
  ["technician", "inventory_movement", "retract", "consumptionByTech", undefined, true], // own
  ["technician", "inventory_movement", "retract", "adjustmentByManager", undefined, false],
  ["technician", "person", "create", "personOther", undefined, false],
  ["technician", "membership", "create", "membershipTechnician", undefined, false],
  ["technician", "site", "update", "siteA", P, false],
  // parts (contracts §35): reference data of the manager; the storeroom is the server's to create
  ["technician", "part", "create", "partA", undefined, false],
  ["technician", "part", "update", "partA", { ...P, min_qty: 5 }, false],
  ["technician", "part_compatibility", "create", "compatA", undefined, false],
  ["technician", "storeroom", "update", "storeroomA", { ...P, name: "Crib" }, false],
  ["operator", "part", "create", "partA", undefined, false],
  ["manager", "part", "create", "partA", undefined, true],
  ["manager", "part", "update", "partA", { ...P, min_qty: 5 }, true],
  ["manager", "part", "delete", "partA", undefined, true],
  ["manager", "part", "create", "partSiteB", undefined, false], // other site
  ["manager", "part", "update", "partA", { ...P, site_id: IDS.siteB }, false], // move out
  ["manager", "part_compatibility", "create", "compatA", undefined, true],
  ["manager", "part_compatibility", "delete", "compatA", undefined, true],
  ["manager", "part_compatibility", "create", "compatSiteB", undefined, false], // other site
  // Contracts §100.2: managers add and remove storerooms (the invariants keep the default).
  ["technician", "storeroom", "create", "storeroomA", undefined, false],
  ["manager", "storeroom", "create", "storeroomA", undefined, true],
  ["admin", "storeroom", "create", "storeroomA", undefined, true],
  ["manager", "storeroom", "update", "storeroomA", { ...P, name: "Crib" }, true],
  ["manager", "storeroom", "delete", "storeroomA", undefined, true],
  ["technician", "storeroom", "delete", "storeroomA", undefined, false],
  ["admin", "storeroom", "delete", "storeroomA", undefined, true],
  ["admin", "part", "update", "partSiteB", P, false], // site-bound
  ["technician", "person", "create", "personOther", undefined, false],
  ["technician", "membership", "create", "membershipTechnician", undefined, false],
  ["technician", "site", "update", "siteA", P, false],
  // manager: reference data, triage, stock adjustments, retract anything in their sites
  ["manager", "asset", "create", "assetA", undefined, true],
  ["manager", "asset", "update", "assetA", { ...P, criticality: "low" }, true],
  ["manager", "asset", "delete", "assetA", undefined, true],
  ["manager", "asset", "update", "assetB", P, false], // other site
  ["manager", "location", "create", "locationA", undefined, true],
  ["manager", "location", "delete", "locationA", undefined, true],
  ["manager", "work_order", "delete", "woTheirs", undefined, true],
  ["manager", "work_order", "update", "woMine", { ...P, site_id: IDS.siteB }, false], // cannot move out
  ["manager", "inventory_movement", "append", "adjustmentByManager", undefined, true],
  ["manager", "inventory_movement", "append", "receipt", undefined, true],
  ["manager", "inventory_movement", "retract", "consumptionByTech", undefined, true],
  ["manager", "comment", "retract", "commentOnTheirs", undefined, true],
  ["manager", "site", "update", "siteA", { ...P, timezone: "UTC" }, true],
  ["manager", "site", "update", "siteB", P, false],
  ["manager", "site", "create", "siteA", undefined, false],
  ["manager", "person", "create", "personOther", undefined, false],
  ["manager", "person", "update", "personTechnician", { ...P, hourly_rate: 35 }, false],
  ["manager", "membership", "create", "membershipTechnician", undefined, false],
  ["manager", "org", "update", "org", P, false],
  // admin: people and rights, org and sites, plus everything a manager can do in their sites
  ["admin", "org", "update", "org", { ...P, name: "Acme Inc" }, true],
  ["admin", "org", "create", "org", undefined, true], // first-run seed
  ["admin", "org", "delete", "org", undefined, false],
  ["manager", "org", "create", "org", undefined, false],
  ["admin", "site", "create", "siteB", undefined, true],
  ["admin", "site", "delete", "siteB", undefined, true],
  ["admin", "person", "create", "personOther", undefined, true],
  ["admin", "person", "update", "personTechnician", { ...P, hourly_rate: 35 }, true],
  ["admin", "person", "delete", "personOther", undefined, true],
  ["admin", "membership", "create", "membershipSiteB", undefined, true],
  ["admin", "membership", "update", "membershipOperator", { ...P, role: "technician" }, true],
  ["admin", "membership", "delete", "membershipOperator", undefined, true],
  ["admin", "asset", "create", "assetA", undefined, true],
  ["admin", "asset", "update", "assetB", P, false], // operational data stays site-bound
  ["admin", "work_order", "delete", "woMine", undefined, true],
  // class rules: wrong op kind for the class is never allowed
  ["admin", "asset", "append", "assetA", undefined, false],
  ["admin", "asset", "retract", "assetA", undefined, false],
  ["admin", "comment", "update", "commentOnMine", P, false],
  ["admin", "comment", "create", "commentOnMine", undefined, false],
  ["admin", "comment", "delete", "commentOnMine", undefined, false],
  // notifications (contracts §25): created by the server only; the recipient sets read_at
  ["operator", "notification", "create", "notifOperator", undefined, false],
  ["admin", "notification", "create", "notifOperator", undefined, false],
  ["operator", "notification", "update", "notifOperator", { ...P, read_at: T0 + 1 }, true],
  ["operator", "notification", "update", "notifOperator", { ...P, read_at: null }, true],
  ["technician", "notification", "update", "notifTechnician", { ...P, read_at: T0 + 1 }, true],
  [
    "operator",
    "notification",
    "update",
    "notifOperator",
    { ...P, read_at: T0 + 1, kind: "wo_done" },
    false,
  ],
  ["operator", "notification", "update", "notifOperator", { ...P, params: { title: "x" } }, false],
  [
    "operator",
    "notification",
    "update",
    "notifOperator",
    { ...P, person_id: IDS.technician },
    false,
  ],
  ["technician", "notification", "update", "notifOperator", { ...P, read_at: T0 + 1 }, false],
  ["admin", "notification", "update", "notifOperator", { ...P, read_at: T0 + 1 }, false],
  ["operator", "notification", "delete", "notifOperator", undefined, false],
  ["admin", "notification", "delete", "notifTechnician", undefined, false],
  ["admin", "notification", "append", "notifOperator", undefined, false],
  // saved views (contracts §56): the owner creates, renames, reorders and deletes their own, every
  // role; nobody else, admins included; the owner never changes
  ["operator", "saved_view", "create", "viewOperator", undefined, true],
  ["manager", "saved_view", "create", "viewManager", undefined, true],
  ["admin", "saved_view", "create", "viewManager", undefined, false],
  ["technician", "saved_view", "create", "viewOperator", undefined, false],
  ["operator", "saved_view", "update", "viewOperator", { ...P, name: "Mine", position: 3 }, true],
  ["admin", "saved_view", "update", "viewOperator", { ...P, name: "Theirs" }, false],
  ["operator", "saved_view", "update", "viewOperator", { ...P, person_id: IDS.technician }, false],
  ["operator", "saved_view", "update", "viewOperator", { ...P, person_id: IDS.operator }, true],
  ["operator", "saved_view", "delete", "viewOperator", undefined, true],
  ["admin", "saved_view", "delete", "viewManager", undefined, false],
  ["manager", "saved_view", "append", "viewManager", undefined, false],
  // meters (contracts §38): managers keep them; technicians and up take readings; a reading is
  // retracted by managers and up only
  ["operator", "meter", "create", "meterA", undefined, false],
  ["technician", "meter", "create", "meterA", undefined, false],
  ["technician", "meter", "update", "meterA", { ...P, name: "x" }, false],
  ["manager", "meter", "create", "meterA", undefined, true],
  ["manager", "meter", "update", "meterA", { ...P, unit: "km" }, true],
  ["manager", "meter", "delete", "meterA", undefined, true],
  ["manager", "meter", "create", "meterSiteB", undefined, false], // other site
  ["admin", "meter", "create", "meterA", undefined, true],
  ["admin", "meter", "update", "meterSiteB", P, false], // site-bound like every operational row
  ["operator", "meter_reading", "append", "readingOnMeterA", undefined, false],
  ["technician", "meter_reading", "append", "readingOnMeterA", undefined, true],
  ["technician", "meter_reading", "append", "readingOnMeterSiteB", undefined, false],
  ["technician", "meter_reading", "retract", "readingOnMeterA", undefined, false], // own, still no
  ["manager", "meter_reading", "append", "readingOnMeterA", undefined, true],
  ["manager", "meter_reading", "retract", "readingOnMeterA", undefined, true],
  ["admin", "meter_reading", "retract", "readingOnMeterSiteB", undefined, false],
  // helpers, labour and cost (contracts §40): a helper moves the work order like the assignee;
  // time and costs are appended by whoever may update the work order (below manager the time is
  // the assignee's, a helper's or one's own); retract is the manager's
  ["operator", "work_order", "update", "woHelped", { ...P, status: "done" }, true],
  ["operator", "work_order", "update", "woHelped", { ...P, cause: "Worn bearing" }, true],
  ["operator", "work_order", "update", "woHelped", { ...P, helper_ids: [] }, false],
  ["operator", "work_order", "update", "woHelped", { ...P, priority: "low" }, false],
  ["technician", "work_order", "update", "woHelped", { ...P, helper_ids: [IDS.operator] }, true],
  // rounds (contracts §62): whoever may update the work order writes its assets; an operator on
  // it only skips and unskips
  ["operator", "work_order_asset", "update", "roundAssetOnMine", SKIP, true],
  ["operator", "work_order_asset", "update", "roundAssetOnHelped", SKIP, true],
  ["operator", "work_order_asset", "update", "roundAssetOnTheirs", SKIP, false],
  ["operator", "work_order_asset", "update", "roundAssetOnMine", { ...P, position: 2 }, false],
  ["operator", "work_order_asset", "create", "roundAssetOnMine", undefined, false],
  ["operator", "work_order_asset", "delete", "roundAssetOnMine", undefined, false],
  ["technician", "work_order_asset", "create", "roundAssetOnTheirs", undefined, true],
  ["technician", "work_order_asset", "update", "roundAssetOnTheirs", { ...P, position: 2 }, true],
  ["technician", "work_order_asset", "delete", "roundAssetOnTheirs", undefined, true],
  ["technician", "work_order_asset", "create", "roundAssetOnSiteB", undefined, false],
  ["manager", "work_order_asset", "create", "roundAssetOnMine", undefined, true],
  ["admin", "work_order_asset", "update", "roundAssetOnSiteB", SKIP, false], // site-bound
  ["admin", "work_order_asset", "append", "roundAssetOnMine", undefined, false], // editable
  ["operator", "labor_entry", "append", "laborOnMine", undefined, true], // own time, own WO
  ["operator", "labor_entry", "append", "laborOnHelped", undefined, true], // own time as a helper
  ["operator", "labor_entry", "append", "laborOnTheirs", undefined, false], // not on it
  ["operator", "labor_entry", "append", "laborOnSiteB", undefined, false],
  ["operator", "labor_entry", "retract", "laborOnMine", undefined, false], // never, even own
  ["technician", "labor_entry", "append", "laborOnTheirs", undefined, true],
  ["technician", "labor_entry", "append", "laborOnMine", undefined, true], // the assignee's time
  ["technician", "labor_entry", "append", "laborForOutsider", undefined, false], // a stranger's
  ["technician", "labor_entry", "append", "laborOnSiteB", undefined, false],
  ["technician", "labor_entry", "retract", "laborOnTheirs", undefined, false], // own, still no
  ["manager", "labor_entry", "append", "laborForOutsider", undefined, true], // anyone
  ["manager", "labor_entry", "retract", "laborOnTheirs", undefined, true],
  ["admin", "labor_entry", "retract", "laborOnSiteB", undefined, false], // site-bound
  ["admin", "labor_entry", "update", "laborOnMine", P, false], // append-only
  ["operator", "additional_cost", "append", "costOnMine", undefined, true],
  ["operator", "additional_cost", "append", "costOnTheirs", undefined, false],
  ["technician", "additional_cost", "append", "costOnTheirs", undefined, true],
  ["technician", "additional_cost", "append", "costOnSiteB", undefined, false],
  ["technician", "additional_cost", "retract", "costOnTheirs", undefined, false],
  ["manager", "additional_cost", "retract", "costOnTheirs", undefined, true],
  ["admin", "additional_cost", "retract", "costOnSiteB", undefined, false],
  // server-only tables are never writable through operations
  ["admin", "person_secret", "create", "personSecret", undefined, false],
  ["admin", "session", "delete", "session", undefined, false],
  ["admin", "node", "update", "node", P, false],
];

describe("canWrite (plan 4.1)", () => {
  for (const [role, entity, action, rowKey, patch, expected] of WRITE_MATRIX) {
    const label = patch
      ? ` (${
          Object.keys(patch)
            .filter((k) => k !== "updated_at")
            .join(",") || "touch"
        })`
      : "";
    it(`${role} ${expected ? "may" : "may not"} ${action} ${entity} ${rowKey}${label}`, () => {
      const decision = canWrite(actor(role), entity, action, ROWS[rowKey], patch, CTX);
      expect(decision.ok, decision.ok ? "" : decision.reason).toBe(expected);
      if (!decision.ok) expect(decision.reason.length).toBeGreaterThan(0);
    });
  }

  it("dependent writes need the parent resolver", () => {
    const d = canWrite(actor("manager"), "comment", "append", ROWS.commentOnMine);
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toMatch(/ctx.parent/);
  });

  it("server-only tables are administered, not synced", () => {
    expect(canAdminister(actor("admin"), "session")).toBe(true);
    expect(canAdminister(actor("manager"), "session")).toBe(false);
    expect(canAdminister(actor("admin"), "asset")).toBe(false);
  });
});

describe("readFilter (SQL side of canRead)", () => {
  it("scopes by site and, for operators, by assignee or helper (contracts §40)", () => {
    const f = readFilter(actor("operator"), "work_order", "wo");
    expect(f).toEqual({
      kind: "where",
      sql: "wo.site_id IN (?) AND (wo.assignee_id = ? OR EXISTS (SELECT 1 FROM json_each(wo.helper_ids) WHERE json_each.value = ?))",
      params: [IDS.siteA, IDS.operator, IDS.operator],
    });
    expect(readFilter(actor("operator"), "labor_entry")).toEqual({
      kind: "via-parent",
      parent: TABLES.labor_entry.parent,
    });
    expect(readFilter(actor("manager"), "additional_cost")).toEqual({
      kind: "via-parent",
      parent: TABLES.additional_cost.parent,
    });
    // Contracts §62: a round's assets come with their work order.
    expect(readFilter(actor("operator"), "work_order_asset")).toEqual({
      kind: "via-parent",
      parent: { entity: "work_order", idColumn: "work_order_id" },
    });
    expect(readFilter(actor("technician"), "asset")).toEqual({
      kind: "where",
      sql: "site_id IN (?)",
      params: [IDS.siteA],
    });
  });

  it("scopes requests by site and, for operators, by reporter or remark (contracts §22, §165)", () => {
    expect(readFilter(actor("operator"), "request", "r")).toEqual({
      kind: "where",
      sql: "r.site_id IN (?) AND (r.reporter_id = ? OR r.kind = 'remark')",
      params: [IDS.siteA, IDS.operator],
    });
    expect(readFilter(actor("technician"), "request")).toEqual({
      kind: "where",
      sql: "site_id IN (?)",
      params: [IDS.siteA],
    });
  });

  it("scopes notifications to the recipient for every role (contracts §25)", () => {
    for (const role of ROLES) {
      expect(readFilter(actor(role), "notification", "n")).toEqual({
        kind: "where",
        sql: "n.person_id = ?",
        params: [IDS[role]],
      });
    }
    for (const role of ROLES) {
      expect(readFilter(actor(role), "saved_view", "v")).toEqual({
        kind: "where",
        sql: "v.person_id = ?",
        params: [IDS[role]],
      });
    }
    expect(readFilter(actor("admin"), "telegram_link")).toEqual({ kind: "none" });
    expect(readFilter(actor("admin"), "notify_pref")).toEqual({ kind: "none" });
    expect(readFilter(actor("admin"), "push_device")).toEqual({ kind: "none" });
    expect(readFilter(actor("admin"), "server_secret")).toEqual({ kind: "none" });
  });

  it("scopes PM schedules by site and hides them from operators (contracts §24)", () => {
    expect(readFilter(actor("operator"), "pm_schedule")).toEqual({ kind: "none" });
    expect(readFilter(actor("technician"), "pm_schedule", "p")).toEqual({
      kind: "where",
      sql: "p.site_id IN (?)",
      params: [IDS.siteA],
    });
    expect(readFilter(actor("operator"), "checklist_result")).toEqual({
      kind: "via-parent",
      parent: TABLES.checklist_result.parent,
    });
  });

  it("categories are all for everyone; downtime by site for everyone (contracts §28, §29)", () => {
    for (const role of ROLES) {
      expect(readFilter(actor(role), "category")).toEqual({ kind: "all" });
      expect(readFilter(actor(role), "downtime_event", "d")).toEqual({
        kind: "where",
        sql: "d.site_id IN (?)",
        params: [IDS.siteA],
      });
    }
  });

  it("scopes documents by site, never restricted; revisions and links via the document (contracts §27)", () => {
    for (const role of ROLES) {
      expect(readFilter(actor(role), "document", "d")).toEqual({
        kind: "where",
        sql: "d.site_id IN (?) AND d.access_class <> 'restricted'",
        params: [IDS.siteA],
      });
    }
    expect(readFilter(actor("operator"), "document_revision")).toEqual({
      kind: "via-parent",
      parent: { entity: "document", idColumn: "document_id" },
    });
    expect(readFilter(actor("operator"), "document_link")).toEqual({
      kind: "via-parent",
      parent: { entity: "document", idColumn: "document_id" },
    });
  });

  it("scopes meters by site for technicians and up, none for operators; readings via the meter (contracts §38)", () => {
    const tech = actor("technician");
    expect(readFilter(tech, "meter")).toEqual({
      kind: "where",
      sql: "site_id IN (?)",
      params: [IDS.siteA],
    });
    expect(readFilter(actor("operator"), "meter")).toEqual({ kind: "none" });
    expect(readFilter(tech, "meter_reading")).toEqual({
      kind: "via-parent",
      parent: TABLES.meter_reading.parent,
    });
  });

  it("scopes parts, compatibility and the storeroom by site, none for operators (contracts §35)", () => {
    // Contracts §76.2: the parts filter also lets the org-wide parts through.
    expect(readFilter(actor("operator"), "part")).toEqual({ kind: "none" });
    expect(readFilter(actor("technician", [IDS.siteA]), "part")).toEqual({
      kind: "where",
      sql: "(site_id IS NULL OR site_id IN (?))",
      params: [IDS.siteA],
    });
    for (const entity of ["part_compatibility", "storeroom"] as const) {
      expect(readFilter(actor("operator"), entity)).toEqual({ kind: "none" });
      expect(readFilter(actor("technician", [IDS.siteA]), entity)).toEqual({
        kind: "where",
        sql: "site_id IN (?)",
        params: [IDS.siteA],
      });
      expect(readFilter(actor("admin", [IDS.siteA, IDS.siteB]), entity)).toEqual({
        kind: "where",
        sql: "site_id IN (?, ?)",
        params: [IDS.siteA, IDS.siteB],
      });
    }
  });

  it("custom field definitions are all for everyone; values via the parent (contracts §41)", () => {
    for (const role of ROLES) {
      expect(readFilter(actor(role), "custom_field_def")).toEqual({ kind: "all" });
      expect(readFilter(actor(role), "custom_field_value")).toEqual({
        kind: "via-parent",
        parent: TABLES.custom_field_value.parent,
      });
    }
  });

  it("returns none for server-only tables and operator inventory, all for admin on sites", () => {
    expect(readFilter(actor("admin"), "session")).toEqual({ kind: "none" });
    expect(readFilter(actor("operator"), "inventory_movement")).toEqual({ kind: "none" });
    expect(readFilter(actor("admin"), "site")).toEqual({ kind: "all" });
  });

  it("dependent entities need a join on the parent", () => {
    expect(readFilter(actor("manager"), "comment").kind).toBe("via-parent");
    expect(readFilter(actor("manager"), "wo_status_transition")).toEqual({
      kind: "via-parent",
      parent: TABLES.wo_status_transition.parent,
    });
  });

  it("an actor with no sites sees no site-scoped rows — nor any other, but their own person row (contracts §127.1)", () => {
    const f = readFilter(actor("manager", []), "asset");
    expect(f).toEqual({ kind: "none" });
    // the only thing they read is who they are
    expect(readFilter(actor("manager", []), "person")).toEqual({
      kind: "where",
      sql: "id = ?",
      params: [IDS.manager],
    });
    expect(readFilter(actor("manager", []), "person", "t")).toEqual({
      kind: "where",
      sql: "t.id = ?",
      params: [IDS.manager],
    });
  });
});

// Property tests (CLAUDE.md: the matrix has fast-check tests).
const arbUlid = fc.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const arbRole = fc.constantFrom(...ROLES);
const arbActor: fc.Arbitrary<Actor> = fc.record({
  person_id: arbUlid,
  role: arbRole,
  site_ids: fc.uniqueArray(arbUlid, { maxLength: 3 }),
});
const arbAction = fc.constantFrom<WriteAction>("create", "update", "append", "delete", "retract");
/**
 * Contracts §68.2: actors with a role per site (viewers included) beside the single-role ones, for
 * the properties that hold whatever the roles (the SQL filter ≡ `canRead`).
 */
const arbSiteRolesActor: fc.Arbitrary<Actor> = fc
  .tuple(
    arbUlid,
    fc.uniqueArray(fc.tuple(arbUlid, arbRole), { maxLength: 3, selector: (t) => t[0] }),
  )
  .map(([person_id, pairs]) => {
    let role: Role = "viewer";
    for (const [, r] of pairs) if (ROLES.indexOf(r) > ROLES.indexOf(role)) role = r;
    return {
      person_id,
      role,
      site_ids: pairs.map(([s]) => s),
      site_roles: Object.fromEntries(pairs),
    };
  });
/**
 * Contracts §118.3: the same actors with custom-role switches turned off at their sites (and at a
 * site they do not have). Reads never look at the switches, so every read property that holds for
 * `arbAnyActor` holds unchanged.
 */
const arbSwitchedSiteRolesActor: fc.Arbitrary<Actor> = arbSiteRolesActor.chain((a) =>
  fc
    .tuple(
      fc.subarray([...ROLE_SWITCHES]),
      fc.subarray([...ROLE_SWITCHES]),
      fc.subarray([...ROLE_SWITCHES]),
    )
    .map(([first, second, other]) => ({
      ...a,
      site_switches: {
        ...Object.fromEntries(a.site_ids.map((s, i) => [s, i % 2 === 0 ? first : second])),
        "01SITEDNOBODY0000000000000": other,
      },
    })),
);
const arbAnyActor: fc.Arbitrary<Actor> = fc.oneof(
  arbActor,
  arbSiteRolesActor,
  arbSwitchedSiteRolesActor,
);

describe("permission invariants", () => {
  it("operators only ever read work orders assigned to them, or they help on, in their sites", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        arbUlid,
        fc.option(fc.uniqueArray(arbUlid, { maxLength: 3 }), { nil: null }),
        fc.boolean(),
        (a, site_id, assignee_id, others, helps) => {
          const helper_ids = helps ? [...(others ?? []), a.person_id] : others;
          const wo = { ...ROWS.woMine, site_id, assignee_id, helper_ids };
          const visible = canRead({ ...a, role: "operator" }, "work_order", wo);
          return (
            visible === (a.site_ids.includes(site_id) && (assignee_id === a.person_id || helps))
          );
        },
      ),
    );
  });

  it("a helper moves a work order exactly as its assignee would, whatever the role (contracts §40)", () => {
    const columns = Object.keys(ROWS.woTheirs).filter((k) => k !== "id");
    fc.assert(
      fc.property(
        arbActor,
        fc.uniqueArray(fc.constantFrom(...columns), { minLength: 1, maxLength: 4 }),
        (a, keys) => {
          fc.pre(a.site_ids.length > 0);
          const site_id = a.site_ids[0];
          const asHelper = {
            ...ROWS.woTheirs,
            site_id,
            assignee_id: IDS.otherPerson,
            helper_ids: [a.person_id],
          };
          const asAssignee = {
            ...ROWS.woTheirs,
            site_id,
            assignee_id: a.person_id,
            helper_ids: null,
          };
          const patch = Object.fromEntries(
            keys.map((k) => [k, ROWS.woTheirs[k as keyof typeof ROWS.woTheirs]]),
          );
          const helper = canWrite(a, "work_order", "update", asHelper, patch, CTX);
          const assignee = canWrite(a, "work_order", "update", asAssignee, patch, CTX);
          return (
            helper.ok === assignee.ok &&
            canRead(a, "work_order", asHelper) === canRead(a, "work_order", asAssignee)
          );
        },
      ),
    );
  });

  it("a round's assets: read exactly with the work order; written exactly by whoever may update it, an operator only skipping (contracts §62)", () => {
    const columns = ["position", "skipped_reason", "updated_at"] as const;
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom("assignee", "helper", "none"),
        fc.boolean(),
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.uniqueArray(fc.constantFrom(...columns), { minLength: 1, maxLength: 3 }),
        (a, site, involvement, mine, action, keys) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const wo = {
            ...ROWS.woTheirs,
            site_id,
            assignee_id: involvement === "assignee" ? a.person_id : IDS.technician,
            helper_ids: involvement === "helper" ? [a.person_id] : [IDS.manager],
          };
          const ctx = { ...CTX, parent: () => wo };
          const row = { ...ROWS.roundAssetOnTheirs, site_id, work_order_id: wo.id };
          const patch =
            action === "update"
              ? Object.fromEntries(
                  keys.map((k) => [k, k === "position" ? 3 : k === "updated_at" ? T0 + 9 : "Gone"]),
                )
              : undefined;
          const decision = canWrite(a, "work_order_asset", action, row, patch, ctx);
          const onWo = canWrite(a, "work_order", "update", wo, {}, ctx).ok;
          const editable = action === "create" || action === "update" || action === "delete";
          const operatorOk =
            action === "update" && keys.every((k) => k === "skipped_reason" || k === "updated_at");
          const expected =
            editable &&
            a.site_ids.includes(site_id) &&
            onWo &&
            (a.role !== "operator" || operatorOk);
          return (
            decision.ok === expected &&
            canRead(a, "work_order_asset", row, ctx) === canRead(a, "work_order", wo, ctx)
          );
        },
      ),
    );
  });

  it("time and costs: appended exactly when the work order may be updated and the person is allowed; retracted by managers (contracts §40)", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom("assignee", "helper", "none"),
        fc.constantFrom("self", "assignee", "helper", "stranger"),
        fc.boolean(),
        (a, site, involvement, who, mine) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const wo = {
            ...ROWS.woTheirs,
            site_id,
            assignee_id: involvement === "assignee" ? a.person_id : IDS.technician,
            helper_ids: involvement === "helper" ? [a.person_id, IDS.manager] : [IDS.manager],
          };
          const ctx = { ...CTX, parent: () => wo };
          const person_id =
            who === "self"
              ? a.person_id
              : who === "assignee"
                ? wo.assignee_id
                : who === "helper"
                  ? IDS.manager
                  : IDS.otherPerson;
          const entry = {
            ...ROWS.laborOnTheirs,
            site_id,
            work_order_id: wo.id,
            person_id,
            by: a.person_id,
          };
          const cost = { ...ROWS.costOnTheirs, site_id, work_order_id: wo.id, by: a.person_id };
          const onWo = canWrite(a, "work_order", "update", wo, {}, ctx).ok;
          const manager = a.role === "manager" || a.role === "admin";
          const personOk =
            manager ||
            person_id === a.person_id ||
            (a.role !== "operator" &&
              (person_id === wo.assignee_id || wo.helper_ids.includes(person_id)));
          const appendTime = canWrite(a, "labor_entry", "append", entry, undefined, ctx);
          const appendCost = canWrite(a, "additional_cost", "append", cost, undefined, ctx);
          const retract = canWrite(a, "labor_entry", "retract", entry, entry, ctx);
          const readsWo = canRead(a, "work_order", wo, ctx);
          return (
            appendTime.ok === (onWo && personOk) &&
            appendCost.ok === onWo &&
            retract.ok === (manager && readsWo) &&
            canRead(a, "labor_entry", entry, ctx) === readsWo &&
            canRead(a, "additional_cost", cost, ctx) === readsWo
          );
        },
      ),
    );
  });

  it("timers: one's own runs where one may update the work order, stops where one reads it; managers stop anyone's, nobody deletes or moves one (contracts §64)", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom("assignee", "helper", "none"),
        fc.constantFrom("self", "other"),
        fc.boolean(),
        fc.constantFrom("start", "stop", "stopAndMore", "create", "delete", "move"),
        (a, site, involvement, who, mine, what) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const wo = {
            ...ROWS.woTheirs,
            site_id,
            assignee_id: involvement === "assignee" ? a.person_id : IDS.technician,
            helper_ids: involvement === "helper" ? [a.person_id] : [IDS.manager],
          };
          const ctx = { ...CTX, parent: () => wo };
          const person_id = who === "self" ? a.person_id : IDS.otherPerson;
          const timer = { ...ROWS.timerTheirs, site_id, work_order_id: wo.id, person_id };
          const onWo = canWrite(a, "work_order", "update", wo, {}, ctx).ok;
          const readsWo = canRead(a, "work_order", wo, ctx);
          const inSite = a.site_ids.includes(site_id);
          const manager = a.role === "manager" || a.role === "admin";
          const own = who === "self";
          let decision: ReturnType<typeof canWrite>;
          let expected: boolean;
          switch (what) {
            case "start":
              decision = canWrite(a, "work_timer", "update", timer, { started_at: T0 }, ctx);
              expected = own && onWo;
              break;
            case "create":
              decision = canWrite(a, "work_timer", "create", timer, undefined, ctx);
              expected = own && onWo;
              break;
            case "stop":
              decision = canWrite(
                a,
                "work_timer",
                "update",
                timer,
                { started_at: null, updated_at: T0 },
                ctx,
              );
              // contracts §68.1: a viewer runs no timer, not even to stop a stale one of theirs
              // (a manager does)
              expected = a.role !== "viewer" && inSite && readsWo && (own || manager);
              break;
            case "stopAndMore":
              // Anything besides the stop is a start-like write: one's own only.
              decision = canWrite(
                a,
                "work_timer",
                "update",
                timer,
                { started_at: null, _extra: null },
                ctx,
              );
              expected = own && onWo;
              break;
            case "delete":
              decision = canWrite(a, "work_timer", "delete", timer, undefined, ctx);
              expected = false;
              break;
            case "move":
              decision = canWrite(
                a,
                "work_timer",
                "update",
                timer,
                { person_id: IDS.manager, started_at: null },
                ctx,
              );
              expected = false;
              break;
          }
          return (
            decision.ok === expected &&
            (decision.ok || decision.reason.length > 0) &&
            canRead(a, "work_timer", timer, ctx) === readsWo
          );
        },
      ),
    );
    // The fixtures: an operator runs their own timer on their work order, a manager stops the
    // technician's, a technician cannot stop the manager's.
    const ctx = { ...CTX };
    expect(
      canWrite(actor("operator"), "work_timer", "create", ROWS.timerMine, undefined, ctx).ok,
    ).toBe(true);
    const stop = { started_at: null, updated_at: T0 };
    expect(canWrite(actor("manager"), "work_timer", "update", ROWS.timerTheirs, stop, ctx).ok).toBe(
      true,
    );
    expect(
      canWrite(actor("technician"), "work_timer", "update", ROWS.timerStopped, stop, ctx).ok,
    ).toBe(false);
    expect(canRead(actor("admin"), "work_timer", ROWS.timerSiteB, ctx)).toBe(false);
  });

  it("operators only ever read requests they reported in their sites", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.option(arbUlid, { nil: null }),
        (a, site_id, reporter_id) => {
          const req = { ...ROWS.reqMine, site_id, reporter_id };
          const visible = canRead({ ...a, role: "operator" }, "request", req);
          return visible === (a.site_ids.includes(site_id) && reporter_id === a.person_id);
        },
      ),
    );
  });

  it("below manager, a request changes only in the reporter's fields, by the reporter, while new", () => {
    const columns = Object.keys(ROWS.reqMine).filter((k) => k !== "id");
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom<Role>("operator", "technician"),
        fc.constantFrom(...REQUEST_STATUSES),
        fc.boolean(),
        fc.uniqueArray(fc.constantFrom(...columns), { minLength: 1, maxLength: 5 }),
        (a, role, status, own, keys) => {
          fc.pre(a.site_ids.length > 0);
          const site_id = a.site_ids[0];
          const row = {
            ...ROWS.reqMine,
            site_id,
            status,
            reporter_id: own ? a.person_id : IDS.otherPerson,
          };
          const patch = Object.fromEntries(keys.map((k) => [k, row[k as keyof typeof row]]));
          const d = canWrite({ ...a, role }, "request", "update", row, patch, CTX);
          const allowedKeys = keys.every((k) =>
            (REPORTER_REQUEST_FIELDS as readonly string[]).includes(k),
          );
          return d.ok === (own && status === "new" && allowedKeys);
        },
      ),
    );
  });

  it("triage fields on a request are never set below manager, and always may be in-site above", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...REQUEST_TRIAGE_FIELDS),
        fc.constantFrom<WriteAction>("create", "update"),
        (a, field, action) => {
          fc.pre(a.site_ids.length > 0);
          const row = { ...ROWS.reqMine, site_id: a.site_ids[0], reporter_id: a.person_id };
          const value = field === "status" ? "rejected" : field === "triaged_at" ? T0 : IDS.woMine;
          const d =
            action === "create"
              ? canWrite(a, "request", "create", { ...row, [field]: value }, undefined, CTX)
              : canWrite(a, "request", "update", row, { ...P, [field]: value }, CTX);
          const manager = a.role === "manager" || a.role === "admin";
          // a create's `status` is the authority's invariant (born `new`), not the matrix's; a
          // viewer creates nothing (contracts §68.1)
          if (action === "create" && field === "status") return d.ok === (a.role !== "viewer");
          return d.ok === manager;
        },
      ),
    );
  });

  it("a notification is read by its recipient and nobody else, whatever the role and sites — a recipient without a site reads none (contracts §127.1)", () => {
    fc.assert(
      fc.property(arbActor, fc.boolean(), arbUlid, (a, mine, other) => {
        const person_id = mine ? a.person_id : other;
        const row = { ...ROWS.notifOperator, person_id };
        return (
          canRead(a, "notification", row) === (a.site_ids.length > 0 && person_id === a.person_id)
        );
      }),
    );
  });

  it("operators never read PM schedules; technicians and up exactly those of their sites", () => {
    fc.assert(
      fc.property(arbActor, arbUlid, (a, site_id) => {
        const schedule = { ...ROWS.pmA, site_id };
        const visible = canRead(a, "pm_schedule", schedule);
        return visible === (a.role !== "operator" && a.site_ids.includes(site_id));
      }),
    );
  });

  it("no client ever creates or deletes a notification, not even for themselves", () => {
    fc.assert(
      fc.property(arbActor, fc.boolean(), (a, mine) => {
        const row = { ...ROWS.notifOperator, person_id: mine ? a.person_id : IDS.otherPerson };
        return (
          !canWrite(a, "notification", "create", row, undefined, CTX).ok &&
          !canWrite(a, "notification", "delete", row, undefined, CTX).ok
        );
      }),
    );
  });

  it("a notification update passes iff the recipient touches only read_at", () => {
    const columns = Object.keys(ROWS.notifOperator).filter((k) => k !== "id");
    fc.assert(
      fc.property(
        arbActor,
        fc.boolean(),
        fc.uniqueArray(fc.constantFrom(...columns), { minLength: 1, maxLength: 4 }),
        (a, mine, keys) => {
          const row = { ...ROWS.notifOperator, person_id: mine ? a.person_id : IDS.otherPerson };
          const patch = Object.fromEntries(keys.map((k) => [k, row[k as keyof typeof row]]));
          const d = canWrite(a, "notification", "update", row, patch, CTX);
          const onlyRead = keys.every((k) =>
            (RECIPIENT_NOTIFICATION_FIELDS as readonly string[]).includes(k),
          );
          // Contracts §118.3: an actor with no sites writes nothing, their own notification included.
          return d.ok === (a.site_ids.length > 0 && mine && onlyRead);
        },
      ),
    );
  });

  it("PM schedules are written by managers and admins in their sites only", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        (a, site_id, action) => {
          const schedule = { ...ROWS.pmA, site_id };
          const patch = action === "update" ? { ...P, lead_days: 5 } : undefined;
          const d = canWrite(a, "pm_schedule", action, schedule, patch, CTX);
          const manager = a.role === "manager" || a.role === "admin";
          return d.ok === (manager && a.site_ids.includes(site_id));
        },
      ),
    );
  });

  it("a checklist answer is allowed exactly when the work order may be updated", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.option(arbUlid, { nil: null }),
        fc.boolean(),
        (a, site, assignee, mine) => {
          const wo = {
            ...ROWS.woMine,
            site_id: mine && a.site_ids[0] ? a.site_ids[0] : site,
            assignee_id: mine ? a.person_id : assignee,
          };
          const ctx = { ...CTX, parent: () => wo };
          const answer = { ...ROWS.resultOnMine, work_order_id: wo.id, by: a.person_id };
          const d = canWrite(a, "checklist_result", "append", answer, undefined, ctx);
          const onWo = canWrite(a, "work_order", "update", wo, {}, ctx);
          const read = canRead(a, "checklist_result", answer, ctx);
          return d.ok === onWo.ok && read === canRead(a, "work_order", wo, ctx);
        },
      ),
    );
  });

  it("categories are read by everyone with a site and written by managers and admins only", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom("asset", "work_order"),
        fc.boolean(),
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        (a, applies_to, deleted, action) => {
          const row = { ...ROWS.categoryAsset, applies_to, deleted_at: deleted ? T0 : null };
          const patch = action === "update" ? { ...P, name: "Renamed" } : undefined;
          const d = canWrite(a, "category", action, row, patch, CTX);
          // Contracts §118.3: …and with a site: an actor with none writes nothing.
          const manager = (a.role === "manager" || a.role === "admin") && a.site_ids.length > 0;
          // Contracts §127.1: everyone with a site reads them; one without reads none.
          return canRead(a, "category", row) === a.site_ids.length > 0 && d.ok === manager;
        },
      ),
    );
  });

  it("custom field definitions are read by everyone with a site and written by administrators only", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom("asset", "work_order"),
        fc.boolean(),
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        (a, entity, deleted, action) => {
          const row = { ...ROWS.defVoltage, entity, deleted_at: deleted ? T0 : null };
          const patch = action === "update" ? { ...P, label: "Renamed" } : undefined;
          const d = canWrite(a, "custom_field_def", action, row, patch, CTX);
          // Contracts §118.3: an actor with no sites writes nothing, an admin included.
          // Contracts §127.1: ...and reads them with one: an actor with none reads no definition.
          return (
            canRead(a, "custom_field_def", row) === a.site_ids.length > 0 &&
            d.ok === (a.role === "admin" && a.site_ids.length > 0)
          );
        },
      ),
    );
  });

  it("a custom value is read with its work order and written exactly when the work order may be updated", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.option(arbUlid, { nil: null }),
        fc.boolean(),
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        (a, site, assignee, mine, action) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const wo = { ...ROWS.woMine, site_id, assignee_id: mine ? a.person_id : assignee };
          const ctx = { ...CTX, parent: () => wo };
          const value = { ...ROWS.valueOnWoMine, site_id, entity_id: wo.id };
          const patch = action === "update" ? { ...P, value: false } : undefined;
          const d = canWrite(a, "custom_field_value", action, value, patch, ctx);
          const onWo = canWrite(a, "work_order", "update", wo, {}, ctx);
          const read = canRead(a, "custom_field_value", value, ctx);
          return d.ok === onWo.ok && read === canRead(a, "work_order", wo, ctx);
        },
      ),
    );
  });

  it("a custom value on an asset is read in the actor's sites and written by managers and up there", () => {
    fc.assert(
      fc.property(arbActor, arbUlid, fc.boolean(), (a, site, mine) => {
        const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
        const asset = { ...ROWS.assetA, site_id };
        const ctx = { ...CTX, parent: () => asset };
        const value = { ...ROWS.valueOnAssetA, site_id };
        const inSite = a.site_ids.includes(site_id);
        const manager = a.role === "manager" || a.role === "admin";
        const d = canWrite(a, "custom_field_value", "create", value, undefined, ctx);
        return (
          canRead(a, "custom_field_value", value, ctx) === inSite && d.ok === (inSite && manager)
        );
      }),
    );
  });

  it("a custom value on a request is read with the request and written exactly when the request may be updated (contracts §65.2)", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.option(arbUlid, { nil: null }),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom(...REQUEST_STATUSES),
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        (a, site, reporter, mine, inSite, status, action) => {
          const site_id = inSite && a.site_ids[0] ? a.site_ids[0] : site;
          const req = {
            ...ROWS.reqMine,
            site_id,
            status,
            reporter_id: mine ? a.person_id : reporter,
          };
          const ctx = { ...CTX, parent: () => req };
          const value = {
            ...ROWS.valueOnWoMine,
            site_id,
            entity: "request",
            entity_id: req.id,
          };
          const patch = action === "update" ? { ...P, value: "Night" } : undefined;
          const d = canWrite(a, "custom_field_value", action, value, patch, ctx);
          const onRequest = canWrite(a, "request", "update", req, {}, ctx);
          const read = canRead(a, "custom_field_value", value, ctx);
          // the reporter's rule spelled out: a manager in the site, or the reporter while new
          const here = a.site_ids.includes(site_id);
          const expected =
            here &&
            (a.role === "manager" ||
              a.role === "admin" ||
              (a.role !== "viewer" && req.reporter_id === a.person_id && status === "new"));
          return d.ok === onRequest.ok && d.ok === expected && read === canRead(a, "request", req);
        },
      ),
    );
  });

  it("a request's category is the reporter's to change while it is new, like what and where (contracts §65.3)", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.boolean(),
        fc.constantFrom(...REQUEST_STATUSES),
        fc.option(arbUlid, { nil: null }),
        (a, mine, status, category_id) => {
          const site_id = a.site_ids[0] ?? IDS.siteA;
          const req = {
            ...ROWS.reqMine,
            site_id,
            status,
            reporter_id: mine ? a.person_id : IDS.technician,
          };
          const d = canWrite(a, "request", "update", req, { ...P, category_id }, CTX);
          const manager = a.role === "manager" || a.role === "admin";
          const here = a.site_ids.includes(site_id);
          const reporter =
            a.role !== "viewer" && req.reporter_id === a.person_id && status === "new";
          return d.ok === (here && (manager || reporter));
        },
      ),
    );
  });

  it("a category's responsible person is set by managers and admins only (contracts §65.3)", () => {
    fc.assert(
      fc.property(arbActor, fc.option(arbUlid, { nil: null }), (a, responsible_id) => {
        const row = { ...ROWS.categoryAsset, applies_to: "work_order" };
        const d = canWrite(a, "category", "update", row, { ...P, responsible_id }, CTX);
        // Contracts §118.3: an actor with no sites writes nothing.
        return d.ok === ((a.role === "manager" || a.role === "admin") && a.site_ids.length > 0);
      }),
    );
  });

  it("downtime is read exactly in the actor's sites, whatever the role and the reporter", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.option(arbUlid, { nil: null }),
        (a, site_id, reported_by) => {
          const row = { ...ROWS.downMine, site_id, reported_by };
          return canRead(a, "downtime_event", row) === a.site_ids.includes(site_id);
        },
      ),
    );
  });

  it("an operator updates any stop of their sites, whoever recorded it, and changes only ended_at and note (contracts §173)", () => {
    const columns = [...Object.keys(ROWS.downMine).filter((k) => k !== "id"), "source"];
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom("self", "other", "nobody"),
        fc.boolean(),
        arbUlid,
        fc.uniqueArray(fc.constantFrom(...columns), { minLength: 1, maxLength: 5 }),
        (a, reporter, inSite, elsewhere, keys) => {
          fc.pre(a.site_ids.length > 0 && !a.site_ids.includes(elsewhere));
          const row = {
            ...ROWS.downMine,
            site_id: inSite ? a.site_ids[0] : elsewhere,
            reported_by:
              reporter === "self" ? a.person_id : reporter === "other" ? IDS.otherPerson : null,
          };
          const patch = Object.fromEntries(
            keys.map((k) => [k, k === "source" ? "device" : row[k as keyof typeof row]]),
          );
          const decide = (role: Role) =>
            canWrite({ ...a, role }, "downtime_event", "update", row, patch, CTX);
          const allowedKeys = keys.every((k) =>
            (OPERATOR_DOWNTIME_FIELDS as readonly string[]).includes(k),
          );
          // the recorder does not matter: the same write by an operator, whoever recorded the stop
          const sameFor = (other: string | null) =>
            canWrite(
              { ...a, role: "operator" },
              "downtime_event",
              "update",
              { ...row, reported_by: other },
              patch,
              CTX,
            ).ok;
          return (
            decide("operator").ok === (inSite && allowedKeys) &&
            sameFor(null) === (inSite && allowedKeys) &&
            sameFor(a.person_id) === (inSite && allowedKeys) &&
            decide("technician").ok === (inSite && !keys.includes("source")) &&
            !decide("viewer").ok
          );
        },
      ),
    );
  });

  it("an operator and a viewer never delete a stop, whatever its site or recorder", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.option(arbUlid, { nil: null }),
        (a, site_id, reported_by) => {
          const row = { ...ROWS.downMine, site_id, reported_by };
          return (["operator", "viewer"] as const).every(
            (role) => !canWrite({ ...a, role }, "downtime_event", "delete", row, undefined, CTX).ok,
          );
        },
      ),
    );
  });

  it("the role at the stop's site decides: an operator of one site and manager of another ends the first's stop as an operator (contracts §68.2, §173)", () => {
    const both = siteActor(IDS.operator, { [IDS.siteA]: "operator", [IDS.siteB]: "manager" });
    const stopA = ROWS.downTheirs;
    const stopB = ROWS.downSiteB;
    const end = { ...P, ended_at: T0 + 60_000 };
    for (const stop of [stopA, stopB]) {
      expect(canWrite(both, "downtime_event", "update", stop, end, CTX).ok).toBe(true);
    }
    // the reason is a technician's: the operator's site refuses it, the manager's site takes it
    const reason = { ...P, reason: "planned" };
    expect(canWrite(both, "downtime_event", "update", stopA, reason, CTX).ok).toBe(false);
    expect(canWrite(both, "downtime_event", "update", stopB, reason, CTX).ok).toBe(true);
    // delete is the manager's: only at the site where they are one
    expect(canWrite(both, "downtime_event", "delete", stopA, undefined, CTX).ok).toBe(false);
    expect(canWrite(both, "downtime_event", "delete", stopB, undefined, CTX).ok).toBe(true);
  });

  it("downtime is created by every role in their sites, by an operator only as themselves", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.option(arbUlid, { nil: null }),
        fc.boolean(),
        (a, site, other, mine) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const reported_by = mine ? a.person_id : other;
          const row = { ...ROWS.downMine, site_id, reported_by };
          const d = canWrite(a, "downtime_event", "create", row, undefined, CTX);
          const inSite = a.site_ids.includes(site_id);
          const self = reported_by === a.person_id;
          // contracts §68.1: a viewer records nothing
          return d.ok === (inSite && a.role !== "viewer" && (a.role !== "operator" || self));
        },
      ),
    );
  });

  it("documents: everyone of the site reads general ones; technicians and up write, managers delete", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom("general", "restricted"),
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        (a, site_id, access_class, action) => {
          const doc = { ...ROWS.docA, site_id, access_class };
          const here = a.site_ids.includes(site_id);
          const read = canRead(a, "document", doc);
          const patch = action === "update" ? { ...P, title: "Rev C manual" } : undefined;
          const d = canWrite(a, "document", action, doc, patch, CTX);
          const minimum = action === "delete" ? "manager" : "technician";
          const allowed = ROLES.indexOf(a.role) >= ROLES.indexOf(minimum);
          return read === (here && access_class === "general") && d.ok === (here && allowed);
        },
      ),
    );
  });

  it("a revision or a link is read exactly with its document; written by technicians and up who read it", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.boolean(),
        fc.constantFrom("general", "restricted"),
        (a, site, mine, access_class) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const doc = { ...ROWS.docA, site_id, access_class };
          const ctx = { ...CTX, parent: () => doc };
          const revision = { ...ROWS.revisionOnDocA, by: a.person_id };
          const link = { ...ROWS.linkOnDocA, site_id };
          const readsDoc = canRead(a, "document", doc, ctx);
          const writer = a.role !== "operator" && a.role !== "viewer";
          const append = canWrite(a, "document_revision", "append", revision, undefined, ctx);
          const pin = canWrite(a, "document_link", "update", link, { ...P, pinned: true }, ctx);
          return (
            canRead(a, "document_revision", revision, ctx) === readsDoc &&
            canRead(a, "document_link", link, ctx) === readsDoc &&
            append.ok === (writer && readsDoc) &&
            pin.ok === (writer && readsDoc && a.site_ids.includes(site_id))
          );
        },
      ),
    );
  });

  it("meters are read by technicians and up exactly in their sites and written by managers and up (contracts §38)", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        (a, site_id, action) => {
          const meter = { ...ROWS.meterA, site_id };
          const inSite = a.site_ids.includes(site_id);
          const patch = action === "update" ? { ...P, unit: "km" } : undefined;
          const write = canWrite(a, "meter", action, meter, patch, CTX);
          const manager = a.role === "manager" || a.role === "admin";
          return (
            canRead(a, "meter", meter) === (a.role !== "operator" && inSite) &&
            write.ok === (manager && inSite)
          );
        },
      ),
    );
  });

  it("a reading is read with its meter, appended by technicians and up who read it, retracted by managers and up (contracts §38)", () => {
    fc.assert(
      fc.property(arbActor, arbUlid, fc.boolean(), fc.boolean(), (a, site, mine, own) => {
        const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
        const meter = { ...ROWS.meterA, site_id };
        const ctx = { ...CTX, parent: () => meter };
        const reading = {
          ...ROWS.readingOnMeterA,
          site_id,
          by: own ? a.person_id : IDS.otherPerson,
        };
        const readsMeter = canRead(a, "meter", meter, ctx);
        const append = canWrite(a, "meter_reading", "append", reading, undefined, ctx);
        const retract = canWrite(a, "meter_reading", "retract", reading, undefined, ctx);
        const manager = a.role === "manager" || a.role === "admin";
        return (
          canRead(a, "meter_reading", reading, ctx) === readsMeter &&
          append.ok === (a.role !== "operator" && a.role !== "viewer" && readsMeter) &&
          retract.ok === (manager && readsMeter)
        );
      }),
    );
  });

  it("a blob held by a revision is readable exactly when the revision is", () => {
    fc.assert(
      fc.property(arbActor, arbUlid, fc.boolean(), (a, site, mine) => {
        const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
        const doc = { ...ROWS.docA, site_id };
        const ctx = { ...CTX, parent: () => doc };
        return (
          canReadBlob(a, [], [ROWS.revisionOnDocA], ctx) ===
          canRead(a, "document_revision", ROWS.revisionOnDocA, ctx)
        );
      }),
    );
  });

  it("components are read by technicians and up exactly in their sites, never by operators", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom("installed", "removed", "spare"),
        (a, site_id, status) => {
          const row = { ...ROWS.componentSpare, site_id, status };
          const readable = a.role !== "operator" && a.site_ids.includes(site_id);
          const record = { ...ROWS.recordOnInstalled, site_id, instance_id: row.id };
          const ctx = { ...CTX, parent: () => row };
          const filter = readFilter(a, "component_instance");
          return (
            canRead(a, "component_instance", row) === readable &&
            canRead(a, "installation_record", record, ctx) === readable &&
            // Contracts §127.1: an actor with no sites has no filter either (`none`, not `IN (NULL)`).
            (a.role === "operator" || a.site_ids.length === 0
              ? filter.kind === "none"
              : filter.kind === "where")
          );
        },
      ),
    );
  });

  it("a component is created and changed by technicians and up in their sites, deleted by managers", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.boolean(),
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        fc.constantFrom("installed", "removed", "spare"),
        (a, site, mine, action, status) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const row = { ...ROWS.componentSpare, site_id };
          const patch =
            action === "update"
              ? { ...P, status, position_id: status === "installed" ? IDS.positionA : null }
              : undefined;
          const d = canWrite(a, "component_instance", action, row, patch, CTX);
          const here = a.site_ids.includes(site_id);
          const minimum = action === "delete" ? "manager" : "technician";
          return d.ok === (here && ROLES.indexOf(a.role) >= ROLES.indexOf(minimum));
        },
      ),
    );
  });

  it("a record is appended by technicians and up who read its component; retracted by managers", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.boolean(),
        fc.constantFrom("installed", "removed"),
        (a, site, mine, action) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const component = { ...ROWS.componentInstalled, site_id };
          const ctx = { ...CTX, parent: () => component };
          const record = {
            ...ROWS.recordOnInstalled,
            site_id,
            action,
            by: a.person_id,
          };
          const reads = canRead(a, "component_instance", component);
          const append = canWrite(a, "installation_record", "append", record, undefined, ctx);
          const retract = canWrite(a, "installation_record", "retract", record, record, ctx);
          const manager = a.role === "manager" || a.role === "admin";
          // a viewer reads the component and writes nothing on it (contracts §68.1)
          const writer = a.role !== "viewer";
          return append.ok === (reads && writer) && retract.ok === (reads && manager);
        },
      ),
    );
  });

  it("parts, compatibility and the storeroom are read by technicians and up in their sites only (contracts §35)", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom("part", "part_compatibility", "storeroom") as fc.Arbitrary<
          "part" | "part_compatibility" | "storeroom"
        >,
        (a, site_id, entity) => {
          const row = { ...ROWS.partA, ...ROWS.compatA, ...ROWS.storeroomA, site_id };
          const here = a.site_ids.includes(site_id);
          const expected = here && a.role !== "operator";
          const filter = readFilter(a, entity);
          // Contracts §127.1: no sites → no filter either (`none`), whatever the role.
          const filterAgrees =
            a.role === "operator" || a.site_ids.length === 0
              ? filter.kind === "none"
              : filter.kind === "where";
          return canRead(a, entity, row) === expected && filterAgrees;
        },
      ),
    );
  });

  it("parts, compatibility and storerooms are written by managers and admins in their sites (contracts §100.2)", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        fc.constantFrom("part", "part_compatibility") as fc.Arbitrary<
          "part" | "part_compatibility"
        >,
        (a, site_id, action, entity) => {
          const row = { ...(entity === "part" ? ROWS.partA : ROWS.compatA), site_id };
          const patch = action === "update" ? { ...P, note: "x", min_qty: 1 } : undefined;
          const d = canWrite(a, entity, action, row, patch, CTX);
          const allowed =
            a.site_ids.includes(site_id) && ROLES.indexOf(a.role) >= ROLES.indexOf("manager");
          const s = canWrite(
            a,
            "storeroom",
            action,
            { ...ROWS.storeroomA, site_id },
            action === "update" ? { ...P, name: "Crib" } : undefined,
            CTX,
          );
          return d.ok === allowed && s.ok === allowed;
        },
      ),
    );
  });

  it("no operator ever reads a part, a movement or a storeroom, whatever the sites (plan 4.1)", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(
          "part",
          "part_compatibility",
          "storeroom",
          "inventory_movement",
        ) as fc.Arbitrary<"part" | "part_compatibility" | "storeroom" | "inventory_movement">,
        fc.boolean(),
        (a, entity, mine) => {
          fc.pre(a.role === "operator");
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : IDS.siteB;
          const row = { ...ROWS.consumptionByTech, ...ROWS.partA, site_id, by: a.person_id };
          return !canRead(a, entity, row) && readFilter(a, entity).kind === "none";
        },
      ),
    );
  });

  it("server-only tables are never readable or writable through sync", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SERVER_ONLY_ENTITIES),
        arbAction,
        (a, entity, action) => {
          return !canRead(a, entity, {}) && !canWrite(a, entity, action, {}).ok;
        },
      ),
    );
  });

  it("editable entities reject append/retract; append-only reject create/update/delete", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...EDITABLE_ENTITIES), (a, entity) => {
        return !canWrite(a, entity, "append", {}).ok && !canWrite(a, entity, "retract", {}).ok;
      }),
    );
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...APPEND_ONLY_ENTITIES), (a, entity) => {
        return (
          !canWrite(a, entity, "create", {}).ok &&
          !canWrite(a, entity, "update", {}).ok &&
          !canWrite(a, entity, "delete", {}).ok
        );
      }),
    );
  });

  it("nobody reads or writes other people's site-scoped rows outside their sites", () => {
    const scoped = ENTITY_NAMES.filter(
      (n) => TABLES[n].siteColumn === "site_id" && TABLES[n].syncable,
    );
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...scoped),
        arbUlid,
        arbAction,
        (a, entity, site_id, action) => {
          fc.pre(!a.site_ids.includes(site_id));
          // Assigned to the actor, but in a site they do not belong to.
          const row = {
            id: IDS.assetA,
            site_id,
            assignee_id: a.person_id,
            by: a.person_id,
            person_id: IDS.otherPerson,
          };
          // membership is a cross-site admin table: admin sees and edits it everywhere.
          if (entity === "membership" && a.role === "admin") return true;
          return !canRead(a, entity, row) && !canWrite(a, entity, action, row, undefined, CTX).ok;
        },
      ),
    );
  });

  it("operators and technicians never delete assets, locations, work orders, requests or PM schedules; managers and up delete them only in their sites (contracts §46)", () => {
    const rows = {
      asset: ROWS.assetA,
      location: ROWS.locationA,
      work_order: ROWS.woMine,
      request: ROWS.reqMine,
      pm_schedule: ROWS.pmA,
    } as const;
    const entities = Object.keys(rows) as Array<keyof typeof rows>;
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...entities),
        arbUlid,
        fc.boolean(),
        (a, entity, site, mine) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          // The row is as much "theirs" as a row can be: their site, assigned to and reported
          // by them — an operator or technician still never deletes it.
          const row = {
            ...rows[entity],
            site_id,
            assignee_id: a.person_id,
            reporter_id: a.person_id,
          };
          const decision = canWrite(a, entity, "delete", row, undefined, CTX);
          const inSite = a.site_ids.includes(site_id);
          const managerUp = a.role === "manager" || a.role === "admin";
          return decision.ok === (inSite && managerUp);
        },
      ),
    );
  });

  it("every decision is deterministic and every denial has a reason", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...ENTITY_NAMES), arbAction, (a, entity, action) => {
        const d1 = canWrite(a, entity, action, ROWS.assetA, P, CTX);
        const d2 = canWrite(a, entity, action, ROWS.assetA, P, CTX);
        return JSON.stringify(d1) === JSON.stringify(d2) && (d1.ok || d1.reason.length > 0);
      }),
    );
  });
});

// Contracts §39 (decision 4 of part VII): "I see it too" adds nothing to the matrix — an operator
// still reads only the requests they reported, in their sites, whatever the request looks like; a
// comment on a request is readable exactly when the request is. The operator's count of open
// reports comes from a route that carries no request content (apps/server open-reports.test.ts).
describe("requests stay the reporter's for operators, whatever they look like (contracts §39)", () => {
  const siteOf = { A: IDS.siteA, B: IDS.siteB, other: ulid(T0 + 999) } as const;
  const reporterOf = {
    operator: IDS.operator,
    technician: IDS.technician,
    other: IDS.otherPerson,
    anonymous: null,
  } as const;
  const requestArb = fc.record({
    site: fc.constantFrom(...(Object.keys(siteOf) as Array<keyof typeof siteOf>)),
    reporter: fc.constantFrom(...(Object.keys(reporterOf) as Array<keyof typeof reporterOf>)),
    status: fc.constantFrom(...REQUEST_STATUSES),
    asset: fc.constantFrom(IDS.assetA, IDS.assetB, null),
    location: fc.constantFrom(IDS.locationA, null),
    title: fc.string({ maxLength: 40 }),
  });

  it("canRead(request) and canRead(comment on it) follow the site and the reporter only", () => {
    fc.assert(
      fc.property(requestArb, fc.constantFrom(...ROLES), (r, role) => {
        const id = ulid(T0 + 500);
        const row: Row = {
          id,
          site_id: siteOf[r.site],
          reporter_id: reporterOf[r.reporter],
          status: r.status,
          asset_id: r.asset,
          location_id: r.location,
          title: r.title,
          number: "REQ-9",
          created_at: T0,
          updated_at: T0,
          deleted_at: null,
        };
        const who = actor(role);
        const inSite = row.site_id === IDS.siteA;
        const expected = role === "operator" ? inSite && row.reporter_id === who.person_id : inSite;
        expect(canRead(who, "request", row)).toBe(expected);
        const comment: Row = {
          op_id: ulid(T0 + 501),
          entity: "request",
          entity_id: id,
          body: "sees it too",
          by: IDS.operator,
          at: T0,
        };
        const ctx = {
          parent: (entity: EntityName, pid: string) =>
            entity === "request" && pid === id ? row : undefined,
        };
        expect(canRead(who, "comment", comment, ctx)).toBe(expected);
        expect(canRead(who, "comment", comment)).toBe(false);
      }),
    );
  });
});

describe("restricted documents (contracts §50)", () => {
  /** A grant row as the server's `document_grant` holds it. */
  const grant = (documentId: string, personId: string, revoked = false): Row => ({
    id: ulid(T0 + 900),
    document_id: documentId,
    person_id: personId,
    granted_by: IDS.admin,
    granted_at: T0,
    revoked_by: revoked ? IDS.admin : null,
    revoked_at: revoked ? T0 + 1 : null,
  });
  const arbGrants = (documentId: string, personId: string) =>
    fc.array(
      fc.record({
        doc: fc.constantFrom(documentId, IDS.docA),
        person: fc.constantFrom(personId, IDS.otherPerson),
        revoked: fc.boolean(),
      }),
      { maxLength: 4 },
    );

  it("canOpenRestricted: admins with a site always, technicians and managers of the site with a live grant, operators never", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbUlid,
        fc.boolean(),
        fc.boolean(),
        fc.array(
          fc.record({
            mine: fc.boolean(),
            thisDoc: fc.boolean(),
            revoked: fc.boolean(),
          }),
          { maxLength: 4 },
        ),
        (a, site, mine, deleted, specs) => {
          const site_id = mine && a.site_ids[0] ? a.site_ids[0] : site;
          const doc = {
            ...ROWS.docRestricted,
            site_id,
            deleted_at: deleted ? T0 + 5 : null,
          };
          const grants = specs.map((g) =>
            grant(
              g.thisDoc ? IDS.docRestricted : IDS.docA,
              g.mine ? a.person_id : IDS.otherPerson,
              g.revoked,
            ),
          );
          const live = specs.some(
            (g) => g.thisDoc && (g.mine || a.person_id === IDS.otherPerson) && !g.revoked,
          );
          // Contracts §127.1: a person without a site opens nothing, an ex-admin included.
          const expected =
            !deleted &&
            a.site_ids.length > 0 &&
            (a.role === "admin" ||
              ((a.role === "technician" || a.role === "manager") &&
                a.site_ids.includes(site_id) &&
                live));
          return canOpenRestricted(a, doc, grants) === expected;
        },
      ),
    );
  });

  it("canOpenRestricted is false after the revoke and for a general document", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Role>(...ROLES),
        arbGrants(IDS.docRestricted, IDS.technician),
        (role, specs) => {
          const who = { ...actor(role), person_id: IDS.technician };
          const doc = { ...ROWS.docRestricted, site_id: IDS.siteA };
          const grants = specs.map((g) => grant(g.doc, g.person, g.revoked));
          // every grant revoked: only the admin still opens it
          const revoked = grants.map((g) => ({ ...g, revoked_by: IDS.admin, revoked_at: T0 + 9 }));
          expect(canOpenRestricted(who, doc, revoked)).toBe(role === "admin");
          // a general document is never this rule's, whatever the grants
          expect(canOpenRestricted(who, { ...doc, access_class: "general" }, grants)).toBe(false);
          expect(canOpenRestricted(who, { ...doc, access_class: undefined }, grants)).toBe(false);
          // a grant is live for its own document and person only
          for (const g of grants) {
            expect(isLiveGrant(g, IDS.docRestricted, IDS.technician)).toBe(
              g.document_id === IDS.docRestricted &&
                g.person_id === IDS.technician &&
                g.revoked_at == null,
            );
          }
        },
      ),
    );
  });

  it("a restricted document, its revisions and its links are read by nobody through sync — admins included", () => {
    fc.assert(
      fc.property(arbActor, fc.boolean(), fc.boolean(), (a, mine, withGrants) => {
        const site_id = a.site_ids[0] && mine ? a.site_ids[0] : IDS.siteA;
        const doc = { ...ROWS.docRestricted, site_id };
        // Grants change nothing here: they are not sync data and the matrix never sees them.
        void withGrants;
        const ctx = { ...CTX, parent: () => doc };
        const revision = { ...ROWS.revisionOnRestricted, by: a.person_id };
        const link = { ...ROWS.linkOnDocA, site_id, document_id: IDS.docRestricted };
        const revisions = [revision, { ...revision, id: ulid(T0 + 901), blob_sha: "a".repeat(64) }];
        return (
          !canRead(a, "document", doc, ctx) &&
          !canRead(a, "document_revision", revision, ctx) &&
          !canRead(a, "document_link", link, ctx) &&
          visibleEntityIds(a, "document", [doc], ctx).length === 0 &&
          // its files: never through `/blobs`, not even for the uploader
          !canReadBlob(a, [], revisions, ctx) &&
          canWrite(a, "document_revision", "append", revision, undefined, ctx).ok === false &&
          canWrite(a, "document_link", "create", link, undefined, ctx).ok === false
        );
      }),
    );
  });

  it("the SQL filter never selects a restricted document for any actor", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE document (id TEXT PRIMARY KEY, site_id TEXT, access_class TEXT)");
    try {
      fc.assert(
        fc.property(
          arbAnyActor,
          fc.array(
            fc.record({
              site: fc.option(fc.nat({ max: 3 }), { nil: null }),
              access: fc.constantFrom("general", "restricted"),
            }),
            { maxLength: 8 },
          ),
          (a, docs) => {
            db.exec("DELETE FROM document");
            const rows = docs.map((d, i) => ({
              id: `doc${i}`,
              site_id: (d.site !== null ? a.site_ids[d.site] : undefined) ?? IDS.siteB,
              access_class: d.access,
            }));
            for (const r of rows) {
              db.run("INSERT INTO document VALUES (?, ?, ?)", [r.id, r.site_id, r.access_class]);
            }
            const f = readFilter(a, "document", "d");
            // Contracts §127.1: an actor with no sites has no filter (`none`), and reads no document.
            if (f.kind === "none")
              return a.site_ids.length === 0 && rows.every((r) => !canRead(a, "document", r));
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(
                `SELECT d.id FROM document d WHERE ${f.sql} ORDER BY d.id`,
                f.params,
              )
              .map((r) => r.id);
            const expected = rows
              .filter((r) => canRead(a, "document", r))
              .map((r) => r.id)
              .sort();
            return (
              JSON.stringify(got) === JSON.stringify(expected) &&
              got.every((id) => rows.find((r) => r.id === id)?.access_class === "general")
            );
          },
        ),
      );
    } finally {
      db.close();
    }
  });

  it("document_grant is server-only: no sync read, write or filter", () => {
    expect(SERVER_ONLY_ENTITIES).toContain("document_grant");
    for (const role of ROLES) {
      const who = actor(role);
      const row = grant(IDS.docRestricted, who.person_id);
      expect(canRead(who, "document_grant", row)).toBe(false);
      expect(canWrite(who, "document_grant", "create", row).ok).toBe(false);
      expect(readFilter(who, "document_grant")).toEqual({ kind: "none" });
      expect(canAdminister(who, "document_grant")).toBe(role === "admin");
    }
  });
});

// Contracts §53: the procedure library — the first reference table with an explicit org-wide case
// (`site_id` null) beside the site-scoped one.
describe("procedures (contracts §53)", () => {
  const siteChoice = fc.constantFrom("org", "mine", "other" as const);
  const siteFor = (a: Actor, which: "org" | "mine" | "other"): string | null =>
    which === "org" ? null : which === "mine" && a.site_ids[0] ? a.site_ids[0] : ulid(T0 + 998);

  it("reads: technicians and up in the procedure's site, every technician and up for an org-wide one; operators only those switched to Operator check (§170)", () => {
    expect(canRead(actor("technician"), "procedure", ROWS.procA)).toBe(true);
    expect(canRead(actor("technician"), "procedure", ROWS.procOrg)).toBe(true);
    // an org-wide procedure is read by a technician at any site (not only the procedure's)…
    expect(canRead(actor("technician", [IDS.siteB]), "procedure", ROWS.procOrg)).toBe(true);
    // …and by a technician with no site at all, no longer (contracts §127.1)
    expect(canRead(actor("technician", []), "procedure", ROWS.procOrg)).toBe(false);
    expect(canRead(actor("technician"), "procedure", ROWS.procSiteB)).toBe(false);
    expect(canRead(actor("admin"), "procedure", ROWS.procSiteB)).toBe(false);
    // an operator reads the unflagged ones nowhere (the flagged ones: `permissions-inspections.test.ts`)
    for (const row of [ROWS.procA, ROWS.procOrg, ROWS.procSiteB]) {
      expect(canRead(actor("operator", [IDS.siteA, IDS.siteB]), "procedure", row)).toBe(false);
    }
    fc.assert(
      fc.property(arbActor, siteChoice, (a, which) => {
        const site_id = siteFor(a, which);
        const row = { ...ROWS.procA, site_id };
        const expected =
          a.role !== "operator" &&
          a.site_ids.length > 0 &&
          (site_id === null || a.site_ids.includes(site_id));
        return (
          canRead(a, "procedure", row) === expected &&
          (visibleEntityIds(a, "procedure", [row]).length === 1) === expected
        );
      }),
    );
  });

  it("writes: managers and up — a site's procedure in that site, an org-wide one anywhere; below manager never", () => {
    expect(canWrite(actor("manager"), "procedure", "create", ROWS.procOrg).ok).toBe(true);
    // a manager who has a site (any one): the org-wide procedure is theirs …
    expect(
      canWrite(actor("manager", [IDS.siteB]), "procedure", "update", ROWS.procOrg, { title: "x" })
        .ok,
    ).toBe(true);
    // … a manager with no site at all is no manager (contracts §118.3)
    expect(
      canWrite(actor("manager", []), "procedure", "update", ROWS.procOrg, { title: "x" }).ok,
    ).toBe(false);
    expect(canWrite(actor("manager"), "procedure", "delete", ROWS.procSiteB).ok).toBe(false);
    expect(canWrite(actor("technician"), "procedure", "create", ROWS.procA).ok).toBe(false);
    const d = canWrite(actor("technician"), "procedure", "update", ROWS.procOrg, { title: "x" });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toBe("technician may not update procedures");
    fc.assert(
      fc.property(
        arbActor,
        siteChoice,
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        fc.option(siteChoice, { nil: undefined }),
        (a, which, action, moveTo) => {
          const site_id = siteFor(a, which);
          const row = { ...ROWS.procA, site_id };
          const target =
            moveTo === undefined || action !== "update" ? undefined : siteFor(a, moveTo);
          const patch =
            action === "update"
              ? target === undefined
                ? { title: "Renamed" }
                : { site_id: target }
              : undefined;
          const reachable = (s: string | null | undefined) =>
            s === null || (typeof s === "string" && a.site_ids.includes(s));
          // Contracts §118.3: an actor with no sites writes nothing (an org-wide procedure included).
          const managerUp = (a.role === "manager" || a.role === "admin") && a.site_ids.length > 0;
          const expected =
            managerUp && reachable(site_id) && (target === undefined || reachable(target));
          return canWrite(a, "procedure", action, row, patch, CTX).ok === expected;
        },
      ),
    );
    // append-only kinds never apply to an editable entity
    expect(canWrite(actor("admin"), "procedure", "append", ROWS.procA).ok).toBe(false);
  });

  it("the SQL filter selects exactly what canRead allows, org-wide rows included", () => {
    // Contracts §170.3: an operator's filter keeps only the procedures switched to Operator check.
    expect(readFilter(actor("operator"), "procedure")).toEqual({
      kind: "where",
      sql: "(site_id IS NULL OR site_id IN (?)) AND operator_check = 1",
      params: [IDS.siteA],
    });
    expect(readFilter(actor("technician"), "procedure", "p")).toEqual({
      kind: "where",
      sql: "(p.site_id IS NULL OR p.site_id IN (?))",
      params: [IDS.siteA],
    });
    const db = createBetterSqlite3Driver(":memory:");
    db.exec(
      "CREATE TABLE procedure (id TEXT PRIMARY KEY, site_id TEXT, operator_check INTEGER NOT NULL)",
    );
    try {
      fc.assert(
        fc.property(
          arbAnyActor,
          fc.array(
            fc.record({
              site: fc.option(fc.nat({ max: 3 }), { nil: null }),
              flagged: fc.boolean(),
            }),
            { maxLength: 8 },
          ),
          (a, generated) => {
            db.exec("DELETE FROM procedure");
            const rows = generated.map(({ site, flagged }, i) => ({
              id: `p${i}`,
              site_id: site === null ? null : (a.site_ids[site] ?? IDS.siteB),
              operator_check: flagged,
            }));
            for (const r of rows)
              db.run("INSERT INTO procedure VALUES (?, ?, ?)", [
                r.id,
                r.site_id,
                r.operator_check ? 1 : 0,
              ]);
            const expected = rows
              .filter((r) => canRead(a, "procedure", r))
              .map((r) => r.id)
              .sort();
            const f = readFilter(a, "procedure", "p");
            if (f.kind === "none") return expected.length === 0;
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(
                `SELECT p.id FROM procedure p WHERE ${f.sql} ORDER BY p.id`,
                f.params,
              )
              .map((r) => r.id);
            return JSON.stringify(got) === JSON.stringify(expected);
          },
        ),
      );
    } finally {
      db.close();
    }
  });

  it("operators change the status and the close-out of their work order, never its checklist copy or procedure", () => {
    const op = actor("operator");
    const mine = ROWS.woMine;
    expect(canWrite(op, "work_order", "update", mine, { status: "in_progress" }, CTX).ok).toBe(
      true,
    );
    for (const patch of [
      { checklist_snapshot: { version: 1, items: [] } },
      { procedure_id: IDS.procA },
    ]) {
      const d = canWrite(op, "work_order", "update", mine, patch, CTX);
      expect(d.ok).toBe(false);
    }
    expect(
      canWrite(
        actor("technician"),
        "work_order",
        "update",
        mine,
        { checklist_snapshot: { version: 1, items: [] }, procedure_id: IDS.procA },
        CTX,
      ).ok,
    ).toBe(true);
  });
});

// Contracts §56 (decision 8): a saved view is its owner's alone — no actor, operators and admins
// included, ever reads or writes another person's view, and the SQL side selects only one's own,
// so a replica carries its owner's views and nobody else's.
describe("saved views are their owner's only (contracts §56)", () => {
  const arbView = fc.record({
    list: fc.constantFrom("work_orders", "requests", "assets", "parts", "pm"),
    name: fc.string({ minLength: 1, maxLength: 60 }),
    query: fc.string({ maxLength: 80 }),
    position: fc.double({ noNaN: true, noDefaultInfinity: true }),
  });

  it("canRead(saved_view) holds exactly for the owner, whatever the role and sites — an owner without a site reads none (contracts §127.1)", () => {
    fc.assert(
      fc.property(arbActor, arbView, fc.boolean(), arbUlid, (a, view, mine, other) => {
        const person_id = mine ? a.person_id : other;
        const row = { ...ROWS.viewOperator, ...view, person_id };
        return (
          canRead(a, "saved_view", row) === (a.site_ids.length > 0 && person_id === a.person_id)
        );
      }),
    );
  });

  it("no actor ever creates, updates or deletes another person's view, nor gives one away", () => {
    const columns = Object.keys(ROWS.viewOperator).filter((k) => k !== "id");
    fc.assert(
      fc.property(
        arbActor,
        arbView,
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        fc.boolean(),
        arbUlid,
        fc.uniqueArray(fc.constantFrom(...columns), { minLength: 1, maxLength: 4 }),
        fc.constantFrom("self", "other", "absent"),
        (a, view, action, mine, other, keys, newOwner) => {
          fc.pre(other !== a.person_id);
          const row = { ...ROWS.viewOperator, ...view, person_id: mine ? a.person_id : other };
          const patch: Record<string, unknown> = {
            ...Object.fromEntries(keys.map((k) => [k, row[k as keyof typeof row]])),
            updated_at: T0 + 1,
          };
          delete patch.person_id;
          if (newOwner === "self") patch.person_id = a.person_id;
          if (newOwner === "other") patch.person_id = other;
          const d = canWrite(a, "saved_view", action, row, action === "update" ? patch : undefined);
          // Contracts §118.3: an actor with no sites writes nothing, their own view included.
          const expected =
            a.site_ids.length > 0 && mine && (action !== "update" || newOwner !== "other");
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
    );
  });

  it("append and retract never apply to a view", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom<WriteAction>("append", "retract"), (a, action) => {
        const row = { ...ROWS.viewOperator, person_id: a.person_id };
        return !canWrite(a, "saved_view", action, row).ok;
      }),
    );
  });

  it("the SQL filter selects exactly the actor's own views (the replica carries nothing else)", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE saved_view (id TEXT PRIMARY KEY, person_id TEXT, list TEXT)");
    try {
      fc.assert(
        fc.property(
          arbAnyActor,
          fc.array(fc.record({ owner: fc.nat({ max: 3 }), list: arbView.map((v) => v.list) }), {
            maxLength: 10,
          }),
          arbUlid,
          (a, views, stranger) => {
            fc.pre(stranger !== a.person_id);
            db.exec("DELETE FROM saved_view");
            // Owner 0 is the actor; the others are people who may share every site with them.
            const people = [a.person_id, stranger, IDS.admin, IDS.operator];
            const rows = views.map((v, i) => ({
              id: `view${i}`,
              person_id: people[v.owner] ?? stranger,
              list: v.list,
            }));
            for (const r of rows) {
              db.run("INSERT INTO saved_view VALUES (?, ?, ?)", [r.id, r.person_id, r.list]);
            }
            const f = readFilter(a, "saved_view", "v");
            // Contracts §127.1: an actor with no sites has no filter (`none`) and reads no view.
            if (f.kind === "none")
              return a.site_ids.length === 0 && rows.every((r) => !canRead(a, "saved_view", r));
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(
                `SELECT v.id FROM saved_view v WHERE ${f.sql} ORDER BY v.id`,
                f.params,
              )
              .map((r) => r.id);
            const expected = rows
              .filter((r) => canRead(a, "saved_view", r))
              .map((r) => r.id)
              .sort();
            return (
              JSON.stringify(got) === JSON.stringify(expected) &&
              got.every((id) => rows.find((r) => r.id === id)?.person_id === a.person_id)
            );
          },
        ),
      );
    } finally {
      db.close();
    }
  });
});
