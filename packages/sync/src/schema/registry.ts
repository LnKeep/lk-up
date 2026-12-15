// The policy registry built from @lkup/schema (plan 4.1, 5.2, 5.11): entity classes and
// `lwwFields` from `TABLES`, payload validation from `PAYLOAD_SCHEMAS`, numbering from
// `COUNTERS` and the org's formats (the defaults when unset), invariants for foreign keys and
// the status machine, and checklist answers that name an item of their work order in its kind,
// checklist limits and required items before Done (contracts §24, §38), downtime that never
// ends before it starts (contracts §29), restricted documents only from the instance and never
// linked (contracts §50), links on their document's site (contracts §27), components with one serial per site, one installed instance
// per position, installed only in a live position (contracts §37), counter readings that never
// go down (contracts §38), helpers that exist and are never the assignee (contracts §40), parts
// (contracts §35):
// `P-{n:4}` codes unique per site, one storeroom per site, one live compatibility per part and
// machine on the part's site, custom fields with the required close fields (contracts §41),
// deleting (contracts §46): a location, asset, request, PM schedule, procedure (§53) or meter
// (§58.3) goes only while nothing live still hangs on it, a work order's checklist copy locked
// once answered (§53), procedures on their record's site (§58.2), a meter an active schedule
// follows kept a counter on its asset (§58.3), and the four numbering rules reading the
// organization's formats from the
// live `org` row (contracts §44: `wo_number_format`, `request_number_format`,
// `asset_code_format`, `part_code_format`; the default when absent or invalid), and failure codes
// (contracts §55): one code per kind among live codes, a fixed kind, and work-order codes of the
// column's kind; a status transition only for the status change it was written with (§60.2);
// and the start by the first checklist answer (contracts §60.1, `auto-start.ts`): a marked start
// only on an `open` work order, and the client drops a refused auto-start without asking
// (`quietRefusal`); the work order timer (contracts §64, `timer.ts`): one running timer per person,
// one row per work order and person, a start not in the future, and a stop's labour entries only
// for the run still running (refused quietly otherwise).
// Rounds (contracts §62, `rounds.ts`): a work order's extra assets on its
// site, never its main asset or twice, at most 50, kept once it is finished; answers per asset of
// the round; a schedule's extra assets on its site.
// Org-wide parts (contracts §76, `parts.ts`): a code never shared with an org-wide part, and an
// org-wide part made a site's only while it is used on that site alone.
// Teams (contracts §69, `teams.ts`): a name unique among the live teams of its scope, members
// that exist and a lead among them, and a work order's or a schedule's team live and in scope.
// Skills (contracts §87, `skills.ts`): a name unique among the live skills of its scope.
// Shifts (contracts §88, `shifts.ts`): a name unique among the live shifts of its site, a roster
// line on its shift's site with its end never before its start.
// Work order templates (contracts §77, `templates.ts`): a name unique among the live templates of
// its scope, the things a template names in its scope, and a work order's template kept.
// Approvals and hold reasons (contracts §78, `approvals.ts`): a start waits for an approval over
// the threshold, an approval sits on its work order's site and never on a finished one, a hold
// reason's label is unique in its scope and a work order names one only held with `other`.
// A hold's transition names the reason of the plant's own only for a hold with `other`, of the work
// order's site or org-wide (contracts §112.3, `approvals.ts`).
// Work order import (contracts §82, `wo-import.ts`): a create into `done` / `closed` only with an
// external ref, and one live work order per external ref and site.
// Floor plans (contracts §102.6, `floor-plans.ts`): a pin's asset at the plan's location or below,
// on the pin's site, and one pin per asset on a plan.
// Vendors (contracts §84, `vendors.ts`): a name unique among the live vendors of its scope, and an
// asset's or a part's vendor live and in scope.
// Vendor prices and documents (contracts §101, `vendor-parts.ts`): an offer in its part's scope
// with a live vendor of that scope, one per part, vendor and scope, one preferred per part and
// scope; a vendor's document in its vendor's scope.
// GL codes and budgets (contracts §122, `budgets.ts`): a code's key unique within reach and its scope
// fixed, a category's, purchase order line's, cost's and budget's code in their scope, one live budget
// per site, year and code with its keys fixed.
// Storerooms (contracts §100, `storerooms.ts`): the default storeroom of a site is its greatest id,
// a storeroom keeps its site, code and location in it, and the default and one with stock are
// kept; one limits row per part and storeroom; movements in a storeroom of their site; the two
// halves of a transfer.
// Contractor people (contracts §99.2,
// `contractors.ts`): a contractor names a live site and keeps its kind; no membership names one.
// Reservations (contracts §105, `reservations.ts`): a reservation in its work order's site (the
// storeroom of it, the part of it or org-wide), its keys fixed, its total positive and whole for a
// count unit; what it holds is a projection, never a rule here.
// Parts tidy-up (contracts §94, `part-tidy.ts`): one live limits row per org-wide part and site,
// only for an org-wide part, max never below min; a part merged only into a live, unmerged part.
// Downtime reasons (contracts §86, `downtime-reasons.ts`): the same for a stop — a def's label is
// unique in its scope, a stop names one only with `other` and of its site or org-wide.
// Asset templates (contracts §85, `asset-templates.ts`): the same name and scope rules over the PM
// lines' procedures and teams and the BOM lines' parts.
// Count sessions (contracts §104, `stock-counts.ts`): a session counts a storeroom of its site, one
// open per storeroom, final once closed or cancelled; a line on its session's site and of a part
// there; a `count` movement of an open session, its site and storeroom, once per part.
// Custom roles (contracts §118, `custom-roles.ts`): a membership names a live custom role built on
// its own role (never admin), a role's name is unique among the live ones, its switches applicable to
// its base with the implications held, its base fixed, and a role in use is not deleted.
// Operator checks (contracts §170, `inspection.ts`): a check on its machine's site with the machine
// live, and a machine's check procedure a live one with the switch Operator check, of its site or
// org-wide, and not a washdown list; its washdown checklist (§172) a live list of the same scope; a
// deleted procedure refuses no check.
// Tools (contracts §106, `tools.ts`): one live tool row per asset on its site; checkouts and
// check-ins on their asset's site, a holder of that site, a check-in of a checkout of the same
// asset — and nothing else refused, so two offline checkouts of one tool are both kept.

import {
  COUNTERS,
  formatNumber,
  isSyncedEntity,
  type NumberFormatKey,
  numberFormatOf,
  parsePayload,
  SCHEMA_VERSION,
  SYNCED_ENTITIES,
  type SyncedEntityName,
  TABLES,
} from "@lkup/schema";
import { entityFields, type Op } from "../op.ts";
import {
  type EntityPolicy,
  type NumberingRule,
  PolicyRegistry,
  type StateScan,
} from "../policy.ts";
import {
  approvalInvariant,
  approvalRequiredInvariant,
  holdReasonDefInvariant,
  holdReasonLabelInvariant,
  transitionReasonDefInvariant,
} from "./approvals.ts";
import { assetTemplateNameInvariant, assetTemplateScopeInvariant } from "./asset-templates.ts";
import { quietAutoStartRefusal, woAutoStartInvariant } from "./auto-start.ts";
import {
  budgetDuplicateInvariant,
  budgetKeyFixedInvariant,
  glCodeInvariant,
  glCodeScopeFixedInvariant,
  glCodeScopeInvariant,
} from "./budgets.ts";
import { contractorMembershipInvariant, contractorPersonInvariant } from "./contractors.ts";
import {
  customRoleInvariant,
  customRoleStaleSwitchesInvariant,
  membershipCustomRoleInvariant,
} from "./custom-roles.ts";
import { downtimeReasonDefInvariant, downtimeReasonLabelInvariant } from "./downtime-reasons.ts";
import { changeReasonInvariant, signatureProofInvariant } from "./electronic-records.ts";
import {
  failureCodeDuplicateInvariant,
  failureCodeFixedKindInvariant,
  failureCodeKindInvariant,
} from "./failure-codes.ts";
import { floorPlanPinScopeInvariant, floorPlanPinTakenInvariant } from "./floor-plans.ts";
import { woTakeInvariant } from "./free-tasks.ts";
import {
  checkProcedureScopeInvariant,
  inspectionInvariant,
  washdownProcedureScopeInvariant,
} from "./inspection.ts";
import {
  checklistIncompleteInvariant,
  checklistItemInvariant,
  checklistLimitsInvariant,
  checklistLockedInvariant,
  closeFieldsInvariant,
  compatibilitySiteInvariant,
  componentPositionInvariant,
  customFieldDefInvariant,
  customValueInvariant,
  deleteBlockedInvariant,
  documentLinkSiteInvariant,
  downtimeEndInvariant,
  duplicateCompatibilityInvariant,
  fixedNeedsWorkOrderInvariant,
  foreignKeyInvariant,
  helpersInvariant,
  meterInUseInvariant,
  meterReadingDecreasingInvariant,
  partMaxBelowMinInvariant,
  pmMeterInvalidInvariant,
  procedureInUseInvariant,
  procedureSiteInvariant,
  requestCategoryInvariant,
  requestCreateStatusInvariant,
  requestMergeInvariant,
  requestTransitionInvariant,
  restrictedNoLinksInvariant,
  restrictedServerOnlyInvariant,
  siteCodeTaken,
  transitionAppliedInvariant,
  transitionAttentionPairing,
  uniqueCustomKeyInvariant,
  uniqueSerialInvariant,
  uniqueSiteCodeInvariant,
  woTransitionInvariant,
} from "./invariants.ts";
import {
  partMergeInvariant,
  partSiteLimitsDuplicateInvariant,
  partSiteLimitsSharedInvariant,
} from "./part-tidy.ts";
import {
  bomQtyInvariant,
  partCodeTakenInvariant,
  partNumberTaken,
  partScopeInvariant,
} from "./parts.ts";
import {
  membershipFixedInvariant,
  membershipSelfInvariant,
  membershipSiteTakenInvariant,
  personSelfRemoveInvariant,
} from "./people.ts";
import { quietPmEarlyRefusal } from "./pm-early.ts";
import { pmAbsorbInvariant } from "./pm-groups.ts";
import {
  poApprovalInvariant,
  poReceiptInvariant,
  purchaseOrderInvariant,
  purchaseOrderLineInvariant,
  purchaseOrderStatusInvariant,
  quietDerivedCreateRefusal,
} from "./purchasing.ts";
import { followUpSiteInvariant, surveyAnswerInvariant } from "./request-survey.ts";
import {
  reservationFixedInvariant,
  reservationQtyInvariant,
  reservationScopeInvariant,
} from "./reservations.ts";
import { reservedIdInvariant } from "./reserved-id.ts";
import {
  checklistAssetInvariant,
  pmAssetsInvariant,
  roundAssetInvariant,
  roundMainInvariant,
} from "./rounds.ts";
import {
  shiftAssignmentDatesInvariant,
  shiftAssignmentScopeInvariant,
  shiftNameInvariant,
} from "./shifts.ts";
import { skillNameInvariant } from "./skills.ts";
import {
  countMovementInvariant,
  stockCountInvariant,
  stockCountLineInvariant,
} from "./stock-counts.ts";
import {
  movementStoreroomSiteInvariant,
  partStoreroomLimitsDuplicateInvariant,
  partStoreroomLimitsSiteInvariant,
  storeroomCodeInvariant,
  storeroomDeleteInvariant,
  storeroomLocationInvariant,
  storeroomOrderInvariant,
  storeroomSiteFixedInvariant,
  transferInvariant,
} from "./storerooms.ts";
import { teamMembersInvariant, teamNameInvariant, teamScopeInvariant } from "./teams.ts";
import {
  templateFixedInvariant,
  templateNameInvariant,
  templateScopeInvariant,
} from "./templates.ts";
import { laborRunInvariant, quietTimerRefusal, workTimerInvariant } from "./timer.ts";
import { toolCheckinInvariant, toolCheckoutInvariant, toolInvariant } from "./tools.ts";
import {
  vendorDocumentScopeInvariant,
  vendorPartScopeInvariant,
  vendorPartUniqueInvariant,
} from "./vendor-parts.ts";
import { vendorNameInvariant, vendorScopeInvariant } from "./vendors.ts";
import { externalRefInvariant, woCreateStatusInvariant } from "./wo-import.ts";
import { woLinkInvariant } from "./wo-links.ts";

/**
 * Validates an op payload with the entity's Zod schema. Conventions (docs/PHASE1_CONTRACTS.md §1):
 * a payload never carries `id` (the row id is `op.entity_id`, injected here for create / append /
 * retract); `update` payloads are patches; keys starting with `_` are op metadata and are
 * stripped first, except `_extra`, a real column. The reason is `parsePayload`'s.
 */
export function validatePayload(op: Op): string | null {
  if (!isSyncedEntity(op.entity)) return `unknown_entity: ${op.entity}`;
  if ("id" in op.payload) return "field_not_allowed: id";
  const fields = entityFields(op.payload);
  const subject =
    op.kind === "update" || op.kind === "delete" ? fields : { id: op.entity_id, ...fields };
  const result = parsePayload(op.entity, op.kind, subject);
  return result.ok ? null : result.reason;
}

/**
 * The number format the organization holds under `key`, read from the live `org` row of current
 * state the way `closeFieldsInvariant` reads its settings (contracts §44); the default when there
 * is no org yet, the key is absent, or the stored value is not a format (`numberFormatValid`) —
 * so `formatNumber` never throws inside the authority. The org is a single row on an instance.
 */
export function orgNumberFormat(scan: StateScan, key: NumberFormatKey): string {
  for (const o of scan("org")) {
    if (o.cls === "editable" && o.fields.deleted_at == null) {
      return numberFormatOf(o.fields.settings, key);
    }
  }
  return numberFormatOf(null, key);
}

/** A rule's `format`: the org's format for `key` at the time of the create, else the default. */
function orgFormat(key: NumberFormatKey): NumberingRule["format"] {
  return (n, _op, scan) => formatNumber(orgNumberFormat(scan, key), n);
}

/**
 * `work_order.number` from the `work_order` counter: `org.settings.wo_number_format`, `WO-{n}`
 * by default (contracts §44). A number once given never changes; the counter keeps counting
 * across a format change.
 */
export const WORK_ORDER_NUMBERING: NumberingRule = {
  counter: COUNTERS.work_order,
  field: "number",
  format: orgFormat("wo_number_format"),
};

/** `request.number` from the `request` counter: `settings.request_number_format`, `REQ-{n}` by default (contracts §22, §44). */
export const REQUEST_NUMBERING: NumberingRule = {
  counter: COUNTERS.request,
  field: "number",
  format: orgFormat("request_number_format"),
};

/**
 * `asset.code` from the `asset` counter (`settings.asset_code_format`, `A-{n:4}` by default),
 * only when the create payload brings no code; a value an imported asset of the same site already
 * holds is skipped (the column is unique per site).
 */
export const ASSET_NUMBERING: NumberingRule = {
  counter: COUNTERS.asset,
  field: "code",
  format: orgFormat("asset_code_format"),
  unless: (op) => op.payload.code != null,
  taken: (code, op, scan) => siteCodeTaken("asset", code, op, scan),
};

/**
 * `part.code` from the `part` counter (`settings.part_code_format`, `P-{n:4}` by default;
 * contracts §35, §44), only when the create payload brings no code; a code an imported part of
 * the same site already holds is skipped. Contracts §76.3: the counter is the organization's (one
 * per instance), so an org-wide part (`site_id` null) is numbered from it like any other; the
 * skip also passes over a code `part_code_taken` would refuse (an org-wide part's code anywhere,
 * a site part's among the org-wide ones).
 */
export const PART_NUMBERING: NumberingRule = {
  counter: COUNTERS.part,
  field: "code",
  format: orgFormat("part_code_format"),
  unless: (op) => op.payload.code != null,
  taken: partNumberTaken,
};

/**
 * `purchase_order.number` from the organization's `po_number` counter
 * (`settings.po_number_format`, `PO-{n}` by default; contracts §103.2). A number once given never
 * changes.
 */
export const PO_NUMBERING: NumberingRule = {
  counter: COUNTERS.purchase_order,
  field: "number",
  format: orgFormat("po_number_format"),
};

export function schemaPolicy(entity: SyncedEntityName): EntityPolicy {
  const spec = TABLES[entity];
  // Review of contracts §115 (finding 1): no record under SYSTEM_ACTOR_ID, for any entity.
  const invariants = [reservedIdInvariant, foreignKeyInvariant(entity)];
  if (spec.kind === "append-only") {
    const own =
      entity === "checklist_result"
        ? [
            checklistItemInvariant,
            checklistAssetInvariant,
            // Contracts §108.2–108.4: a reason on a finished or signed record, a password proof.
            changeReasonInvariant,
            signatureProofInvariant,
          ]
        : entity === "meter_reading"
          ? [meterReadingDecreasingInvariant]
          : entity === "wo_status_transition"
            ? // Contracts §60.2: its status change took; §108.3: the reason on a reopen; §112.3: an own
              // hold reason only on a hold with `other`, of the work order's site or org-wide.
              [transitionAppliedInvariant, changeReasonInvariant, transitionReasonDefInvariant]
            : entity === "labor_entry"
              ? [laborRunInvariant, changeReasonInvariant]
              : entity === "approval"
                ? [approvalInvariant]
                : entity === "wo_link"
                  ? [woLinkInvariant]
                  : // Contracts §107.1: one answer per request and work order, once it is done.
                    entity === "request_feedback"
                    ? [surveyAnswerInvariant]
                    : // Contracts §100.3–100.4: a storeroom of the movement's site; transfers; §103.6: a
                      // receipt from a purchase order; §104.5: a count movement of an open session; §108.3: the
                      // reason on a done work order's movement.
                      entity === "inventory_movement"
                      ? [
                          movementStoreroomSiteInvariant,
                          transferInvariant,
                          poReceiptInvariant,
                          countMovementInvariant,
                          changeReasonInvariant,
                        ]
                      : entity === "additional_cost"
                        ? // Contracts §122.8: the override of the GL code is the cost's scope's.
                          [changeReasonInvariant, glCodeScopeInvariant("additional_cost")]
                        : // Contracts §103.4: a PO's approval on its site, while it can be approved.
                          entity === "po_approval"
                          ? [poApprovalInvariant]
                          : // Contracts §106.4: malformed facts only; a tool out twice is accepted.
                            entity === "tool_checkout"
                            ? [toolCheckoutInvariant]
                            : entity === "tool_checkin"
                              ? [toolCheckinInvariant]
                              : // Contracts §104.2: a count line on its session's site.
                                entity === "stock_count_line"
                                ? [stockCountLineInvariant]
                                : // Contracts §166.4: a `fixed` comment only on a remark that names its work order.
                                  entity === "comment"
                                  ? [fixedNeedsWorkOrderInvariant]
                                  : // Contracts §170.2: a check on its machine's site, the machine live.
                                    entity === "inspection"
                                    ? [inspectionInvariant]
                                    : [];
    const policy: EntityPolicy = {
      entity,
      kind: "append-only",
      validatePayload,
      invariants: [...invariants, ...own],
    };
    // Contracts §60.2: a refused transition rides with its refused status change.
    if (entity === "wo_status_transition") {
      policy.attentionPairing = transitionAttentionPairing;
      // Contracts §60.1: a refused auto-start never reaches Needs attention.
      policy.quietRefusal = quietAutoStartRefusal;
    }
    // Contracts §64: a stop's entry refused because its run was stopped elsewhere.
    if (entity === "labor_entry") policy.quietRefusal = quietTimerRefusal;
    return policy;
  }
  const policy: EntityPolicy = {
    entity,
    kind: "editable",
    // `created_at` is not merged field by field in TABLES, but a create carries it; the update
    // schema (strict, omits it) is what keeps it immutable afterwards.
    lwwFields: [...(spec.lwwFields ?? []), "created_at"],
    validatePayload,
    invariants,
  };
  switch (entity) {
    case "work_order":
      return {
        ...policy,
        strictFields: ["status"],
        numbering: WORK_ORDER_NUMBERING,
        // Contracts §60.1: a refused auto-start; §163: a PM order made early that already exists.
        quietRefusal: (op, reason) =>
          quietAutoStartRefusal(op, reason) || quietPmEarlyRefusal(op, reason),
        invariants: [
          ...invariants,
          woCreateStatusInvariant,
          woAutoStartInvariant,
          // Contracts §168.2: a marked Take lands only on a work order nobody else holds.
          woTakeInvariant,
          woTransitionInvariant,
          // Contracts §108.2: a change of a done or closed work order needs a reason.
          changeReasonInvariant,
          approvalRequiredInvariant,
          holdReasonDefInvariant,
          checklistIncompleteInvariant,
          checklistLockedInvariant,
          helpersInvariant,
          closeFieldsInvariant,
          failureCodeKindInvariant,
          procedureSiteInvariant,
          roundMainInvariant,
          teamScopeInvariant,
          templateFixedInvariant,
          externalRefInvariant,
        ],
      };
    case "work_order_asset":
      // Contracts §62.1: on the work order's site, never its main asset or twice, at most 50, and
      // the list of a finished work order stays as it was.
      return { ...policy, invariants: [...invariants, roundAssetInvariant] };
    case "request":
      return {
        ...policy,
        strictFields: ["status"],
        numbering: REQUEST_NUMBERING,
        invariants: [
          ...invariants,
          requestCreateStatusInvariant,
          requestTransitionInvariant,
          requestMergeInvariant,
          requestCategoryInvariant,
          // Contracts §107.5: a follow-up names a work order of its own site.
          followUpSiteInvariant,
          deleteBlockedInvariant("request"),
        ],
      };
    case "asset":
      return {
        ...policy,
        numbering: ASSET_NUMBERING,
        invariants: [
          ...invariants,
          uniqueSiteCodeInvariant("asset"),
          deleteBlockedInvariant("asset"),
          vendorScopeInvariant,
          // Contracts §170.2: the machine's operator check — a live flagged procedure in its scope.
          checkProcedureScopeInvariant,
          // Contracts §172.2: the machine's washdown checklist — a live washdown list in its scope.
          washdownProcedureScopeInvariant,
        ],
      };
    case "location":
      return {
        ...policy,
        invariants: [
          ...invariants,
          uniqueSiteCodeInvariant("location"),
          deleteBlockedInvariant("location"),
        ],
      };
    case "downtime_event":
      // Contracts §86.1: a configurable reason only with `other`, of the stop's site or org-wide.
      return {
        ...policy,
        invariants: [...invariants, downtimeEndInvariant, downtimeReasonDefInvariant],
      };
    case "document":
      return { ...policy, invariants: [...invariants, restrictedServerOnlyInvariant] };
    case "document_link":
      return {
        ...policy,
        invariants: [...invariants, documentLinkSiteInvariant, restrictedNoLinksInvariant],
      };
    case "component_instance":
      return {
        ...policy,
        invariants: [...invariants, uniqueSerialInvariant, componentPositionInvariant],
      };
    case "pm_schedule":
      return {
        ...policy,
        invariants: [
          ...invariants,
          checklistLimitsInvariant,
          pmMeterInvalidInvariant,
          procedureSiteInvariant,
          pmAssetsInvariant,
          teamScopeInvariant,
          // Contracts §98: what a schedule absorbs — same site and asset, shorter, no cycle.
          pmAbsorbInvariant,
          deleteBlockedInvariant("pm_schedule"),
        ],
      };
    case "part":
      return {
        ...policy,
        numbering: PART_NUMBERING,
        invariants: [
          ...invariants,
          uniqueSiteCodeInvariant("part"),
          // Contracts §76.3–76.4: codes across scopes, and an org-wide part kept so while used
          // on other sites.
          partCodeTakenInvariant,
          partScopeInvariant,
          partMaxBelowMinInvariant,
          // Contracts §84.3: the part's vendor live and in its scope.
          vendorScopeInvariant,
          // Contracts §94.2: merged only into a live part that is not merged itself.
          partMergeInvariant,
        ],
      };
    case "part_site_limits":
      // Contracts §94.1: one live row per part and site, an org-wide part's only, max ≥ min.
      return {
        ...policy,
        invariants: [
          ...invariants,
          partSiteLimitsDuplicateInvariant,
          partSiteLimitsSharedInvariant,
          partMaxBelowMinInvariant,
        ],
      };
    case "part_compatibility":
      return {
        ...policy,
        invariants: [
          ...invariants,
          duplicateCompatibilityInvariant,
          compatibilitySiteInvariant,
          // Contracts §80.1: a BOM quantity is positive, whole for a count unit.
          bomQtyInvariant,
        ],
      };
    case "storeroom":
      // Contracts §100.1–100.2: the default is the greatest id (a create sorts below it), the site
      // fixed, a code unique in the site, a location of the site; the default and a storeroom with
      // stock are kept.
      return {
        ...policy,
        invariants: [
          ...invariants,
          storeroomOrderInvariant,
          storeroomSiteFixedInvariant,
          storeroomCodeInvariant,
          storeroomLocationInvariant,
          storeroomDeleteInvariant,
        ],
      };
    case "part_reservation":
      // Contracts §105.7: the row's site holds its work order, storeroom and part; the keys fixed;
      // a positive total, whole for a count unit.
      return {
        ...policy,
        invariants: [
          ...invariants,
          reservationScopeInvariant,
          reservationFixedInvariant,
          reservationQtyInvariant,
        ],
      };
    case "part_storeroom_limits":
      // Contracts §100.5: one live row per part and storeroom, in the row's site, max ≥ min.
      return {
        ...policy,
        invariants: [
          ...invariants,
          partStoreroomLimitsDuplicateInvariant,
          partStoreroomLimitsSiteInvariant,
          partMaxBelowMinInvariant,
        ],
      };
    case "purchase_order":
      // Contracts §103.1–103.4: a draft at its create, the edges, the site fixed, the vendor in
      // reach and fixed after the draft, lines before a submit, approval, no cancel after a receipt.
      return {
        ...policy,
        strictFields: ["status"],
        numbering: PO_NUMBERING,
        // Contracts §145.3: a create refused `already_exists` (a scan-reorder's derived id) is quiet.
        quietRefusal: quietDerivedCreateRefusal,
        invariants: [...invariants, purchaseOrderInvariant, purchaseOrderStatusInvariant],
      };
    case "purchase_order_line":
      // Contracts §103.1, §103.3: on the PO's site, one per part and storeroom, only in a draft;
      // §122.8: its override of the GL code in the line's scope.
      return {
        ...policy,
        quietRefusal: quietDerivedCreateRefusal,
        invariants: [
          ...invariants,
          purchaseOrderLineInvariant,
          glCodeScopeInvariant("purchase_order_line"),
        ],
      };
    case "category":
      // Contracts §122.2: a category is the organization's, so it names an org-wide GL code only.
      return { ...policy, invariants: [...invariants, glCodeScopeInvariant("category")] };
    case "gl_code":
      // Contracts §122.1: a key unique within reach, a scope that never changes.
      return { ...policy, invariants: [...invariants, glCodeScopeFixedInvariant, glCodeInvariant] };
    case "budget":
      // Contracts §122.4, §122.8: the keys fixed, one live row per key, a code in the site's reach.
      return {
        ...policy,
        invariants: [
          ...invariants,
          budgetKeyFixedInvariant,
          budgetDuplicateInvariant,
          glCodeScopeInvariant("budget"),
        ],
      };
    case "custom_field_def":
      return {
        ...policy,
        invariants: [...invariants, uniqueCustomKeyInvariant, customFieldDefInvariant],
      };
    case "custom_field_value":
      return { ...policy, invariants: [...invariants, customValueInvariant] };
    case "procedure":
      // Contracts §53: the schedule's checklist limits apply to a procedure's too; an active
      // schedule that uses it keeps it from being deleted, and (§59.2) any schedule or open work
      // order that names it keeps it on its site.
      return {
        ...policy,
        invariants: [
          ...invariants,
          checklistLimitsInvariant,
          procedureInUseInvariant,
          deleteBlockedInvariant("procedure"),
        ],
      };
    case "meter":
      // Contracts §58.3: an active meter schedule keeps its meter a counter on its asset, and
      // keeps it from being deleted.
      return {
        ...policy,
        invariants: [...invariants, meterInUseInvariant, deleteBlockedInvariant("meter")],
      };
    case "failure_code":
      return {
        ...policy,
        invariants: [...invariants, failureCodeDuplicateInvariant, failureCodeFixedKindInvariant],
      };
    case "team":
      // Contracts §69.1: one live name per scope, members that exist, a lead among them.
      return { ...policy, invariants: [...invariants, teamNameInvariant, teamMembersInvariant] };
    case "hold_reason_def":
      // Contracts §78.5: one live label per scope.
      return { ...policy, invariants: [...invariants, holdReasonLabelInvariant] };
    case "person":
      // Contracts §99.2: a contractor names a live site, never changes kind. Contracts §127.8:
      // nobody removes themselves.
      return {
        ...policy,
        invariants: [...invariants, contractorPersonInvariant, personSelfRemoveInvariant],
      };
    case "membership":
      // Contracts §99.2: no membership names a contractor. Contracts §118.1: a custom role it names
      // is live and built on its role; a write to `role` or `custom_role_id` that would lose LWW is
      // refused (`stale_write`), so the base-role check judges what the record really holds.
      // Contracts §127.6: the person and the site never change, one live membership per person and
      // site. Contracts §127.8: nobody takes their own last site or lowers their own role.
      return {
        ...policy,
        strictFields: ["role", "custom_role_id"],
        invariants: [
          ...invariants,
          contractorMembershipInvariant,
          membershipCustomRoleInvariant,
          membershipFixedInvariant,
          membershipSiteTakenInvariant,
          membershipSelfInvariant,
        ],
      };
    case "custom_role":
      // Contracts §118.1: one live name, the switches applicable to the base and coherent, the base
      // fixed; a role some membership holds is not deleted. `switches` is one LWW value that a stale
      // save would turn back on: an update names the value it saw (`stale_write: switches`).
      return {
        ...policy,
        strictFields: ["switches"],
        invariants: [
          ...invariants,
          customRoleStaleSwitchesInvariant,
          customRoleInvariant,
          deleteBlockedInvariant("custom_role"),
        ],
      };
    case "vendor":
      // Contracts §84.1: one live name per scope.
      return { ...policy, invariants: [...invariants, vendorNameInvariant] };
    case "vendor_part":
      // Contracts §101.1–101.2: in its part's scope, one per vendor, one preferred.
      return {
        ...policy,
        invariants: [...invariants, vendorPartScopeInvariant, vendorPartUniqueInvariant],
      };
    case "vendor_document":
      // Contracts §101.6: in its vendor's scope.
      return { ...policy, invariants: [...invariants, vendorDocumentScopeInvariant] };
    case "floor_plan_pin":
      // Contracts §102.6: the asset stands at the plan's location or below; one pin per plan.
      return {
        ...policy,
        invariants: [...invariants, floorPlanPinScopeInvariant, floorPlanPinTakenInvariant],
      };
    case "downtime_reason_def":
      // Contracts §86.1: one live label per scope.
      return { ...policy, invariants: [...invariants, downtimeReasonLabelInvariant] };
    case "skill":
      // Contracts §87.1: one live name per scope.
      return { ...policy, invariants: [...invariants, skillNameInvariant] };
    case "shift":
      // Contracts §88.1: one live name per site.
      return { ...policy, invariants: [...invariants, shiftNameInvariant] };
    case "shift_assignment":
      // Contracts §88.1: on its shift's site, the end never before the start.
      return {
        ...policy,
        invariants: [...invariants, shiftAssignmentScopeInvariant, shiftAssignmentDatesInvariant],
      };
    case "work_order_template":
      // Contracts §77.1: one live name per scope, the things it names in its scope.
      return {
        ...policy,
        invariants: [...invariants, templateNameInvariant, templateScopeInvariant],
      };
    case "asset_template":
      // Contracts §85.1: one live name per scope, the things it names in its scope.
      return {
        ...policy,
        invariants: [...invariants, assetTemplateNameInvariant, assetTemplateScopeInvariant],
      };
    case "tool":
      // Contracts §106.1: one live tool row per asset, on the asset's site.
      return { ...policy, invariants: [...invariants, toolInvariant] };
    case "stock_count":
      // Contracts §104.1: a storeroom of its site, one open per storeroom, final once closed.
      return { ...policy, invariants: [...invariants, stockCountInvariant] };
    case "work_timer":
      // Contracts §64: one running timer per person, one row per pair, a stop of its own run.
      return {
        ...policy,
        quietRefusal: quietTimerRefusal,
        invariants: [...invariants, workTimerInvariant],
      };
    default:
      return policy;
  }
}

/** One policy per synced entity, `schema_v` = `SCHEMA_VERSION` of @lkup/schema. */
export function schemaRegistry(): PolicyRegistry {
  return new PolicyRegistry(SYNCED_ENTITIES.map(schemaPolicy), SCHEMA_VERSION);
}
