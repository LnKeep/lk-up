// Wording for payload fields and enum values in the Retry form (contracts §20): the column
// names of `@lkup/schema` as a person reads them. Hooks, because the lingui macro binds `t` to
// the component. A column without a label here shows its name.

import { useLingui } from "@lingui/react/macro";
import { useRoleLabels } from "../pages/settings/shared.tsx";
import { useComponentLabels } from "./components.tsx";
import { useDocumentKindLabels } from "./documents.tsx";
import { useDowntimeReasonLabels } from "./downtime-hooks.ts";
import { usePoStatusLabels } from "./lists/purchase-orders.tsx";
import { usePmLabels } from "./pm-labels.tsx";
import { useRequestStatusLabels } from "./requests.tsx";
import { useWoLabels } from "./work-orders.tsx";

/** Column name → label. */
export function useFieldLabels(): (field: string) => string {
  const { t } = useLingui();
  const labels: Record<string, string> = {
    access_class: t`Access`,
    action: t`Action taken`,
    action_code_id: t`Action code`,
    active: t`Active`,
    amount: t`Amount`,
    applies_to: t`Used for`,
    asset_id: t`Asset`,
    assignee_id: t`Assignee`,
    blob_sha: t`File`,
    body: t`Comment`,
    // Contracts §166.1: the name a comment was signed with (a display snapshot).
    by_name: t`Author's name`,
    category_id: t`Category`,
    cause: t`Cause`,
    cause_code_id: t`Cause code`,
    // Contracts §170.2: the machine's operator check, and the procedure's switch for it.
    check_procedure_id: t`Operator check`,
    // Contracts §172.2: what a check procedure is used as (the machine's check or a washdown list).
    check_kind: t`Use it as`,
    // Contracts §171.2: the procedure's moments for the check.
    check_when: t`When to ask`,
    checklist: t`Checklist`,
    checklist_snapshot: t`Checklist`,
    closed_at: t`Closed at`,
    closed_by: t`Closed by`,
    code: t`Code`,
    completeness: t`Completeness`,
    criticality: t`Criticality`,
    currency: t`Currency`,
    // Contracts §118.10: the custom role of a membership (its value reads as the role's name).
    custom_role_id: t`Custom role`,
    current_revision_id: t`Current revision`,
    def_id: t`Field`,
    delta: t`Quantity`,
    description: t`Description`,
    document_id: t`Document`,
    due_at: t`Due`,
    email: t`Email`,
    ended_at: t`Running again at`,
    entity: t`Record type`,
    entity_id: t`Record`,
    file_name: t`File name`,
    from_status: t`From status`,
    // Contracts §122.10: the GL code of a category, a PO line or a cost; a budget's year.
    gl_code_id: t`GL code`,
    helper_ids: t`Helpers`,
    hold_reason: t`Hold reason`,
    hourly_rate: t`Hourly rate`,
    installed_at: t`Installed at`,
    instance_id: t`Component`,
    interval_count: t`Every`,
    interval_unit: t`Unit`,
    item_id: t`Checklist item`,
    // Contracts §165: a remark kept from managers and viewers.
    floor_only: t`Floor only`,
    key: t`Key`,
    kind: t`Kind`,
    label: t({ message: "Label", context: "of a revision or a custom field" }),
    last_work_order_id: t`Last work order`,
    lead_days: t`Lead time, days`,
    locale: t`Locale`,
    location_id: t`Location`,
    machine_note: t`Machine note`,
    manufacturer: t`Manufacturer`,
    max: t`Maximum`,
    meter_id: t`Meter`,
    mime: t`File type`,
    min: t`Minimum`,
    minutes: t`Minutes`,
    mode: t`Schedule type`,
    model: t`Model`,
    name: t`Name`,
    number: t`Number`,
    next_due_at: t`Next due`,
    note: t`Note`,
    // Contracts §65.2: a request field shown on the public report page.
    on_report: t`On the report page`,
    operator_check: t`Operator check`,
    options: t`Options`,
    org_id: t`Organization`,
    parent_id: t`Parent`,
    part_id: t`Part`,
    pass: t`Pass`,
    person_id: t`Person`,
    photo_blob_sha: t`Photo`,
    // Contracts §102: the asset's purchase and the floor plan.
    plan_blob_sha: t`Floor plan`,
    // Contracts §166.1: a finished repair recorded in one tap on a remark.
    quick_fix: t`Quick fix`,
    purchase_date: t`Purchase date`,
    purchase_cost: t`Purchase cost`,
    expected_life_months: t`Expected life (months)`,
    pinned: t({ message: "Pinned", context: "document link" }),
    position: t({ message: "Order", context: "of a custom field in its list" }),
    position_id: t`Position`,
    priority: t`Priority`,
    procedure_id: t`Procedure`,
    problem_code_id: t`Problem code`,
    rate_at: t`Hourly rate at the time`,
    read_at: t`Read at`,
    rca: t`Root cause analysis`,
    reason: t`Reason`,
    reason_def_id: t`Reason`,
    reported_by: t`Reported by`,
    request_id: t`Request`,
    required: t`Required`,
    required_on_close: t`Required to finish`,
    // Contracts §87.1: the skills a work order or a schedule needs; a certificate's fields.
    required_skill_ids: t`Required skills`,
    absorbs_ids: t`Absorbs`,
    skill_id: t`Skill`,
    valid_until: t`Valid until`,
    reset: t`Counter reset`,
    // Contracts §65.3: a category's responsible person.
    responsible_id: t`Responsible`,
    role: t`Role`,
    serial: t`Serial number`,
    settings: t`Settings`,
    setup_completed_at: t`Setup completed`,
    site_id: t`Site`,
    size: t`Size, bytes`,
    // Contracts §147: where a stop came from.
    source: t`Source`,
    source_pm_id: t`PM schedule`,
    source_request_id: t`Source request`,
    source_work_order_id: t`From work order`,
    start_at: t`First due date`,
    started_at: t`Stopped at`,
    status: t`Status`,
    storeroom_id: t`Storeroom`,
    text: t`Text`,
    timezone: t`Timezone`,
    title: t`Title`,
    to_status: t`To status`,
    type: t`Type`,
    unit: t`Unit`,
    unit_cost_at: t`Unit cost`,
    value: t`Value`,
    work_order_id: t`Work order`,
    worked_on: t`Day worked`,
    // Contracts §122.4: the year of a site's budget (named by the calendar year it starts in).
    year: t`Fiscal year`,
    // Contracts §117.15: every column of the records a history shows has a label.
    auto: t`Drafted by the server`,
    bin: t`Bin`,
    contact: t`Contact`,
    count_id: t`Count`,
    created_by: t`Created by`,
    decision: t`Decision`,
    estimate_min: t`Estimate, minutes`,
    expected_on: t`Expected on`,
    external_ref: t`Id in the old system`,
    from_id: t`From work order`,
    hold_reason_def_id: t`Hold reason`,
    helped: t`Did it help?`,
    import_file: t`Imported from`,
    invoice_amount: t`Invoice amount`,
    invoice_date: t`Invoice date`,
    invoice_no: t`Invoice number`,
    lead_time_days: t`Lead time, days`,
    manual: t`Entered by hand`,
    manufacturer_part_no: t`Manufacturer part number`,
    max_qty: t`Maximum`,
    meaning: t`Meaning`,
    merged_into_id: t`Merged into`,
    meter_due: t`Next due (meter)`,
    meter_interval: t`Every (meter units)`,
    meter_lead: t`Lead (meter units)`,
    min_order_qty: t`Minimum order`,
    min_qty: t`Minimum`,
    moment: t`Moment`,
    over_receipt: t`Received over the order`,
    po_line_id: t`Order line`,
    preferred: t`Preferred`,
    proof_id: t`Password confirmation`,
    purchase_order_id: t`Purchase order`,
    qty: t`Quantity`,
    reject_reason: t`Reason for rejecting`,
    reported_at: t`Reported at`,
    reporter_contact: t`Reporter contact`,
    reporter_id: t`Reporter`,
    reporter_name: t`Reporter name`,
    require_scan: t`Scan required`,
    sent_at: t`Sent at`,
    service_contract: t`Service contract`,
    skipped_reason: t`Skipped because`,
    source_sha: t`Original file`,
    team_id: t`Team`,
    template_id: t`Template`,
    to_id: t`To work order`,
    transfer_id: t`Transfer`,
    triaged_at: t`Triaged at`,
    triaged_by: t`Triaged by`,
    unit_cost: t`Unit cost`,
    unit_price: t`Unit price`,
    vendor_id: t`Vendor`,
    vendor_part_no: t`Vendor part number`,
    via: t`Answered through`,
    warranty_until: t`Warranty until`,
    // Contracts §172.2: the machine's washdown checklist.
    washdown_procedure_id: t`Washdown checklist`,
    website: t`Website`,
    // Contracts §177: the Wi-Fi names a site gives its phones.
    wifi_ssids: t`Plant Wi-Fi networks`,
    phone: t`Phone`,
    asset_ids: t`Assets`,
  };
  return (field: string) => labels[field] ?? field;
}

/** `(entity, field, value)` → the value's wording; unknown values read as themselves. */
export function useEnumLabels(): (entity: string, field: string, value: string) => string {
  const { t } = useLingui();
  const wo = useWoLabels();
  const pm = usePmLabels();
  const documentKind = useDocumentKindLabels();
  const roles = useRoleLabels();
  const downtimeReason = useDowntimeReasonLabels();
  const components = useComponentLabels();
  const categoryScope: Record<string, string> = {
    asset: t`Assets`,
    work_order: t`Work orders`,
  };
  const assetStatus: Record<string, string> = {
    operational: t`Running`,
    degraded: t`Degraded`,
    down: t`Stopped`,
    retired: t`Retired`,
  };
  const assetKind: Record<string, string> = {
    machine: t`Machine`,
    sub_assembly: t`Sub-assembly`,
    position: t`Position`,
  };
  const criticality: Record<string, string> = { low: t`Low`, medium: t`Medium`, high: t`High` };
  const entities: Record<string, string> = {
    asset: t`Asset`,
    location: t`Location`,
    work_order: t`Work order`,
    person_certification: t`Certificate`,
    vendor_document: t`Vendor document`,
  };
  const attachmentKind: Record<string, string> = {
    photo: t`Photo`,
    document: t`Document`,
    audio: t`Voice note`,
    other: t`Other`,
  };
  const movement: Record<string, string> = {
    consumption: t`Consumption`,
    receipt: t`Receipt`,
    adjustment: t`Adjustment`,
    return: t`Return`,
  };
  const access: Record<string, string> = { general: t`General`, restricted: t`Restricted` };
  const meterKind: Record<string, string> = { counter: t`Counter`, gauge: t`Gauge` };
  const customEntity: Record<string, string> = { asset: t`Assets`, work_order: t`Work orders` };
  const customKind: Record<string, string> = {
    text: t`Text`,
    number: t`Number`,
    date: t`Date`,
    boolean: t`Yes / no`,
    select: t`Choice`,
  };
  const woStatus = wo.status as Record<string, string>;
  const requestStatus = useRequestStatusLabels() as Record<string, string>;
  const poStatus = usePoStatusLabels() as Record<string, string>;
  const tables: Record<string, Record<string, Record<string, string>>> = {
    // Contracts §117.15: a request's and a purchase order's history.
    request: {
      status: requestStatus,
      priority: wo.priority,
      // Contracts §165: an operator's remark is a request row of its own kind.
      kind: { request: t`Request`, remark: t`Remark` },
    },
    purchase_order: { status: poStatus },
    work_order: {
      status: woStatus,
      priority: wo.priority,
      hold_reason: wo.holdReason,
      type: wo.type,
    },
    wo_status_transition: { from_status: woStatus, to_status: woStatus },
    asset: { status: assetStatus, kind: assetKind, criticality },
    membership: { role: roles },
    comment: { entity: entities },
    // Contracts §172.2: a team marked as the Washdown crew (the audit's «Kind» then reads so).
    team: { kind: { washdown: t`Washdown crew` } },
    attachment_link: { entity: entities, kind: attachmentKind },
    inventory_movement: { reason: movement },
    pm_schedule: { priority: wo.priority, interval_unit: pm.unit, mode: pm.mode },
    category: { applies_to: categoryScope },
    downtime_event: { reason: downtimeReason, source: { device: t`LineKeeper device` } },
    document: { kind: documentKind, access_class: access },
    document_link: { entity: entities },
    component_instance: { status: components.status },
    installation_record: { action: components.action },
    meter: { kind: meterKind },
    custom_field_def: { entity: customEntity, kind: customKind },
    custom_field_value: { entity: customEntity },
  };
  return (entity: string, field: string, value: string) =>
    tables[entity]?.[field]?.[value] ?? value;
}
