// Automations (contracts §119.5, §119.6): the pure planner. Given the current state and one action
// of a run it says what the action would do now — nothing (a guard says why), the ops to write,
// the notices to draft, a webhook to post — and never touches a database, a clock or the network.
// The pump (`automations.ts`) asks for one action at a time, checks the owner (`writeCheckFor`),
// pushes, and asks for the next one on the state that push left (each action re-reads the record
// after the one before). `Try on a record` (§119.18) runs this same planner and writes nothing.
//
// **What an action may be** (119.5, 119.17): monotone — it fills an empty field, raises, tells, or
// makes a new work order — and none changes a status, closes, deletes, approves, touches roles,
// money or stock, or writes another record than its own (but a stop's link to the work order made
// for it). `ALLOWED_WRITES` says it in data and `assertAllowed` holds every write to it: the planner
// runs each write through it before returning, and the pump runs it again before pushing, so the
// promise does not rest on the planner's care alone.

import {
  AUTOMATION_PEOPLE_MAX,
  type AutomationAction,
  type AutomationActionType,
  type AutomationLine,
  type AutomationNotePlaceholder,
  type AutomationRecipient,
  fillNote,
  PRIORITIES,
  roleAt,
  roleAtLeast,
} from "@lkup/schema";
import type { ActorCtx, EntityState } from "@lkup/sync";
import { fieldOf, type Subject, subjectOf } from "./automation-match.ts";
import {
  categoryResponsible,
  isLivePerson,
  type NotificationDraft,
  OPEN_WO_STATUSES,
  siteLeads,
} from "./notify-rules.ts";
import { derivedUlid, type PmStateView, pmChecklistOf, pmTeamOf } from "./pm.ts";
import type { InstanceWrite } from "./runtime.ts";
import { matrixActor } from "./session-actor.ts";

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

// ----- ids (119.12) -----

/** The id of the `n`-th op of action `i` of a run: derived from the run's id and its `created_at`. */
export function actionOpId(run: Pick<PlanRun, "id" | "created_at">, i: number, n: number): string {
  return derivedUlid(run.created_at, `auto-op|${run.id}|${i}|${n}`);
}

/** The id of the work order action `i` of a run makes. */
export function createdWorkOrderId(run: Pick<PlanRun, "id" | "created_at">, i: number): string {
  return derivedUlid(run.created_at, `auto-wo|${run.id}|${i}`);
}

/** The ids of one person's notice from action `i` of a run. */
export function noticeIds(
  run: Pick<PlanRun, "id" | "created_at">,
  i: number,
  personId: string,
): { notification: string; op: string } {
  const key = `auto-notice|${run.id}|${i}|${personId}`;
  return {
    notification: derivedUlid(run.created_at, key),
    op: derivedUlid(run.created_at, `${key}|op`),
  };
}

// ----- what an action may write (119.5, 119.17) -----

/** One write of the planner: an instance write with its derived op id. */
export type PlannedWrite = InstanceWrite & { op_id: string };

interface WriteRule {
  kinds: readonly string[];
  /** The payload keys the write may carry (the marker `_rule` and `_base` are always allowed). */
  fields: ReadonlySet<string>;
}

const set = (...names: string[]): ReadonlySet<string> => new Set(names);

/**
 * Every write an action can make, as data: the entity, the op kind and the fields. A work order
 * update fills an assignee, a team, a category, a due date, or raises the priority; a request's
 * triage fields likewise; a stop gets its link; a work order is created `open`. There is no status,
 * no `closed_*`, no `deleted_*`, no approval, no money (a price, a cost, an invoice amount), no
 * stock movement, no membership or role, and no other record.
 */
export const ALLOWED_WRITES: Readonly<Record<string, readonly WriteRule[]>> = {
  work_order: [
    {
      kinds: ["update"],
      fields: set("assignee_id", "team_id", "priority", "category_id", "due_at", "updated_at"),
    },
    {
      kinds: ["create"],
      fields: set(
        "type",
        "status",
        "site_id",
        "title",
        "description",
        "priority",
        "category_id",
        "procedure_id",
        "checklist_snapshot",
        "estimate_min",
        "team_id",
        "require_scan",
        "asset_id",
        "template_id",
        "assignee_id",
        "source_work_order_id",
        "created_at",
        "updated_at",
      ),
    },
  ],
  request: [{ kinds: ["update"], fields: set("priority", "category_id", "updated_at") }],
  downtime_event: [{ kinds: ["update"], fields: set("work_order_id", "updated_at") }],
};

/** Why a write is not one an automation may make, or null. */
export function writeProblem(
  write: Pick<InstanceWrite, "entity" | "kind" | "payload">,
): string | null {
  const rules = ALLOWED_WRITES[write.entity];
  const rule = rules?.find((r) => r.kinds.includes(write.kind));
  if (!rule) return `not_allowed: ${write.kind} ${write.entity}`;
  for (const key of Object.keys(write.payload)) {
    if (key === "_rule" || key === "_base") continue;
    if (!rule.fields.has(key)) return `not_allowed: ${write.entity}.${key}`;
  }
  // A created work order is born `open`: nothing here moves a status.
  if (write.entity === "work_order" && write.kind === "create" && write.payload.status !== "open") {
    return "not_allowed: work_order.status";
  }
  return null;
}

/** Throws when a write is not one an automation may make (the pump's last look before a push). */
export function assertAllowed(write: Pick<InstanceWrite, "entity" | "kind" | "payload">): void {
  const problem = writeProblem(write);
  if (problem) throw new Error(`automation write refused: ${problem}`);
}

// ----- the inputs -----

/** The run an action belongs to: what the derived ids and the notices read. */
export interface PlanRun {
  id: string;
  created_at: number;
  rule: { id: string; name: string };
  /** The trigger with `.` → `_`: the variant of the notice. */
  line: AutomationLine;
  entity: string;
  entity_id: string;
  /** The record's site as the trigger saw it (a part's: the event's). */
  site_id: string | null;
  /** Minutes the record had waited (a wait), else null. */
  minutes: number | null;
  /** The people earlier actions of this run assigned: they have `wo_assigned`, a notice leaves them out. */
  assigned: ReadonlySet<string>;
}

/** What the planner reads besides the state: the people's actors and the webhooks. */
export interface PlanEnv {
  state: PmStateView;
  /** `authority.getActor`: the actor a person's sessions sign with; undefined for nobody. */
  getActor(personId: string): ActorCtx | undefined;
  /** `runtime.canReadState`: pull's predicate. */
  canReadState(actor: ActorCtx, state: EntityState): boolean;
  /** The webhook `id` names, or undefined when there is none (`post_webhook`). */
  webhook?(id: string): { site_id: string | null } | undefined;
}

/** What one action would do now. */
export type ActionPlan =
  | { outcome: "skip"; reason: string }
  | {
      outcome: "write";
      writes: PlannedWrite[];
      /** The record the action made (a work order). */
      created: { entity: string; id: string } | null;
      /** The people the action affects (an assignee). */
      people: string[];
      /** A note on a `done` result (`not_at_site`: the work order was made without its assignee). */
      reason: string | null;
    }
  | {
      outcome: "notify";
      drafts: NotificationDraft[];
      people: string[];
      /** More people than `AUTOMATION_PEOPLE_MAX` were due. */
      cut: boolean;
    }
  | { outcome: "webhook"; webhook_id: string };

const skip = (reason: string): ActionPlan => ({ outcome: "skip", reason });

// ----- helpers -----

function liveEditable(
  state: EntityState | undefined,
): state is Extract<EntityState, { cls: "editable" }> {
  return state?.cls === "editable" && state.fields.deleted_at == null;
}

function isOpenWorkOrder(subject: Subject): boolean {
  return (
    subject.entity === "work_order" &&
    (OPEN_WO_STATUSES as readonly unknown[]).includes(
      fieldOf("work_order", subject.state.fields, "status"),
    )
  );
}

/** The `_base` of a filled field: the op id of the value the planner saw, or null (119.5). */
function baseOf(subject: Subject, field: string): Record<string, string | null> {
  return { [field]: subject.state._clocks[field]?.op_id ?? null };
}

/** The `_rule` of an op a rule makes: the id only — the name is History's, filled on the server (119.16). */
function metaOf(run: PlanRun): { id: string } {
  return { id: run.rule.id };
}

/**
 * Whether the person may take a work order of the site: a live person who is a technician, a
 * manager or an admin there (119.5 `assign`).
 */
export function assignableAt(env: PlanEnv, personId: string, siteId: string | null): boolean {
  if (siteId === null || !isLivePerson(env.state, personId)) return false;
  const actor = env.getActor(personId);
  return actor !== undefined && roleAtLeast(roleAt(matrixActor(actor), siteId), "technician");
}

function priorityRank(value: unknown): number {
  const at = (PRIORITIES as readonly unknown[]).indexOf(value);
  return at < 0 ? (PRIORITIES as readonly string[]).indexOf("medium") : at;
}

function update(
  run: PlanRun,
  i: number,
  subject: Subject,
  fields: Record<string, unknown>,
  base?: Record<string, string | null>,
): PlannedWrite {
  return {
    op_id: actionOpId(run, i, 0),
    entity: subject.entity,
    entity_id: subject.id,
    kind: "update",
    payload: {
      ...fields,
      updated_at: run.created_at,
      ...(base ? { _base: base } : {}),
      _rule: metaOf(run),
    },
  };
}

// ----- the actions -----

function planAssign(
  env: PlanEnv,
  run: PlanRun,
  i: number,
  subject: Subject,
  action: Extract<AutomationAction, { type: "assign" }>,
): ActionPlan {
  if (!isOpenWorkOrder(subject)) return skip("record_closed");
  const f = subject.state.fields;
  if (str(f.assignee_id) !== null) return skip("already_set");
  const person =
    "person_id" in action.to
      ? action.to.person_id
      : categoryResponsible(env.state, str(f.category_id));
  if (person === null) return skip("no_responsible");
  if (!assignableAt(env, person, str(f.site_id))) return skip("not_at_site");
  const helpers = Array.isArray(f.helper_ids) ? f.helper_ids : [];
  if (helpers.includes(person)) return skip("already_helper");
  return {
    outcome: "write",
    writes: [update(run, i, subject, { assignee_id: person }, baseOf(subject, "assignee_id"))],
    created: null,
    people: [person],
    reason: null,
  };
}

function planSetTeam(
  env: PlanEnv,
  run: PlanRun,
  i: number,
  subject: Subject,
  action: Extract<AutomationAction, { type: "set_team" }>,
): ActionPlan {
  if (!isOpenWorkOrder(subject)) return skip("record_closed");
  const f = subject.state.fields;
  if (str(f.team_id) !== null) return skip("already_set");
  if (pmTeamOf(env.state, { team_id: action.team_id }, str(f.site_id) ?? "") === null) {
    return skip("team_out_of_scope");
  }
  return {
    outcome: "write",
    writes: [update(run, i, subject, { team_id: action.team_id }, baseOf(subject, "team_id"))],
    created: null,
    people: [],
    reason: null,
  };
}

/** A work order that is still to be done, or a request still `new`: what the triage actions may touch. */
function isTriageOpen(subject: Subject): boolean {
  if (subject.entity === "request") {
    return fieldOf("request", subject.state.fields, "status") === "new";
  }
  return isOpenWorkOrder(subject);
}

function planRaise(
  run: PlanRun,
  i: number,
  subject: Subject,
  action: Extract<AutomationAction, { type: "raise_priority" }>,
): ActionPlan {
  if (subject.entity !== "work_order" && subject.entity !== "request") {
    return skip("action_not_for_record");
  }
  if (!isTriageOpen(subject)) return skip("record_closed");
  if (
    priorityRank(fieldOf(subject.entity, subject.state.fields, "priority")) >=
    priorityRank(action.priority)
  ) {
    return skip("already_higher");
  }
  return {
    outcome: "write",
    writes: [update(run, i, subject, { priority: action.priority })],
    created: null,
    people: [],
    reason: null,
  };
}

function planSetCategory(
  env: PlanEnv,
  run: PlanRun,
  i: number,
  subject: Subject,
  action: Extract<AutomationAction, { type: "set_category" }>,
): ActionPlan {
  if (subject.entity !== "work_order" && subject.entity !== "request") {
    return skip("action_not_for_record");
  }
  if (!isTriageOpen(subject)) return skip("record_closed");
  if (str(subject.state.fields.category_id) !== null) return skip("already_set");
  const category = env.state.get("category", action.category_id);
  if (!liveEditable(category) || category.fields.applies_to !== "work_order") {
    return skip("category_unknown");
  }
  return {
    outcome: "write",
    writes: [
      update(run, i, subject, { category_id: action.category_id }, baseOf(subject, "category_id")),
    ],
    created: null,
    people: [],
    reason: null,
  };
}

function planSetDue(
  run: PlanRun,
  i: number,
  subject: Subject,
  action: Extract<AutomationAction, { type: "set_due" }>,
): ActionPlan {
  if (!isOpenWorkOrder(subject)) return skip("record_closed");
  if (subject.state.fields.due_at != null) return skip("already_set");
  return {
    outcome: "write",
    writes: [
      update(
        run,
        i,
        subject,
        { due_at: run.created_at + action.minutes * 60_000 },
        baseOf(subject, "due_at"),
      ),
    ],
    created: null,
    people: [],
    reason: null,
  };
}

function planCreateWorkOrder(
  env: PlanEnv,
  run: PlanRun,
  i: number,
  subject: Subject,
  action: Extract<AutomationAction, { type: "create_work_order" }>,
): ActionPlan {
  if (subject.entity !== "work_order" && subject.entity !== "downtime_event") {
    return skip("action_not_for_record");
  }
  const f = subject.state.fields;
  const siteId = str(f.site_id);
  if (siteId === null) return skip("record_gone");
  const template = env.state.get("work_order_template", action.template_id);
  const scope = liveEditable(template) ? (template.fields.site_id ?? null) : undefined;
  if (!liveEditable(template) || (scope !== null && scope !== siteId)) {
    return skip("template_out_of_scope");
  }
  const t = template.fields;
  const isStop = subject.entity === "downtime_event";
  // A stop that already names a request or a work order has its work (119.5).
  if (isStop && (str(f.request_id) !== null || str(f.work_order_id) !== null)) {
    return skip("stop_has_work");
  }

  const workOrderId = createdWorkOrderId(run, i);
  const create: Record<string, unknown> = {
    type: str(t.type) ?? "corrective",
    status: "open",
    site_id: siteId,
    title: str(t.title) ?? str(t.name) ?? "Work order",
    priority: str(t.priority) ?? "medium",
    template_id: action.template_id,
    created_at: run.created_at,
    updated_at: run.created_at,
  };
  const description = str(t.description);
  if (description) create.description = description;
  const category = str(t.category_id);
  const categoryState = category ? env.state.get("category", category) : undefined;
  if (category && liveEditable(categoryState) && categoryState.fields.applies_to === "work_order") {
    create.category_id = category;
  }
  const checklist = pmChecklistOf(env.state, action.template_id, {
    procedure_id: str(t.procedure_id),
    site_id: siteId,
  });
  if (checklist.snapshot) create.checklist_snapshot = checklist.snapshot;
  if (checklist.procedure_id) create.procedure_id = checklist.procedure_id;
  if (
    typeof t.estimate_min === "number" &&
    Number.isInteger(t.estimate_min) &&
    t.estimate_min > 0
  ) {
    create.estimate_min = t.estimate_min;
  }
  const team = pmTeamOf(env.state, t, siteId);
  if (team) create.team_id = team;
  if (str(t.require_scan) !== null && t.require_scan !== "none")
    create.require_scan = t.require_scan;
  const templateAsset = str(t.asset_id);
  const templateAssetState = templateAsset ? env.state.get("asset", templateAsset) : undefined;
  const asset = templateAsset && liveEditable(templateAssetState) ? templateAsset : str(f.asset_id);
  if (asset) create.asset_id = asset;
  if (subject.entity === "work_order") create.source_work_order_id = subject.id;

  let reason: string | null = null;
  const people: string[] = [];
  if (action.assign_to) {
    if (assignableAt(env, action.assign_to.person_id, siteId)) {
      create.assignee_id = action.assign_to.person_id;
      people.push(action.assign_to.person_id);
    } else {
      reason = "not_at_site";
    }
  }
  create._rule = metaOf(run);

  const writes: PlannedWrite[] = [
    {
      op_id: actionOpId(run, i, 0),
      entity: "work_order",
      entity_id: workOrderId,
      kind: "create",
      payload: create,
    },
  ];
  if (isStop) {
    // The stop's link goes in the same push, so the work order and its stop are one decision.
    writes.push({
      op_id: actionOpId(run, i, 1),
      entity: "downtime_event",
      entity_id: subject.id,
      kind: "update",
      payload: {
        work_order_id: workOrderId,
        updated_at: run.created_at,
        _base: baseOf(subject, "work_order_id"),
        _rule: metaOf(run),
      },
    });
  }
  return {
    outcome: "write",
    writes,
    created: { entity: "work_order", id: workOrderId },
    people,
    reason,
  };
}

// ----- notices (119.6) -----

/** «<code> <name>» of an asset, or just one of them; null for none. */
export function assetLabel(state: PmStateView, assetId: string | null): string | null {
  const asset = assetId ? state.get("asset", assetId) : undefined;
  if (asset?.cls !== "editable") return null;
  const label = [str(asset.fields.code), str(asset.fields.name)].filter(Boolean).join(" ");
  return label === "" ? null : label;
}

/** The record a notice opens: a stop opens its asset (119.6). */
function noticeTarget(subject: Subject): { entity: NotificationDraft["entity"]; id: string } {
  if (subject.entity === "downtime_event") {
    return { entity: "asset", id: str(subject.state.fields.asset_id) ?? subject.id };
  }
  return { entity: subject.entity, id: subject.id };
}

/** The values a note's placeholders and the notice's params read. */
export interface NoticeValues {
  number: string | null;
  title: string;
  asset: string | null;
  site: string | null;
}

function noticeValues(env: PlanEnv, subject: Subject, siteId: string | null): NoticeValues {
  const f = subject.state.fields;
  const site = siteId ? env.state.get("site", siteId) : undefined;
  const siteName = site?.cls === "editable" ? str(site.fields.name) : null;
  switch (subject.entity) {
    case "part":
      return { number: str(f.code), title: str(f.name) ?? "", asset: null, site: siteName };
    case "purchase_order":
      return { number: str(f.number), title: "", asset: null, site: siteName };
    case "downtime_event":
      return {
        number: null,
        title: "",
        asset: assetLabel(env.state, str(f.asset_id)),
        site: siteName,
      };
    default:
      return {
        number: str(f.number),
        title: str(f.title) ?? "",
        asset: assetLabel(env.state, str(f.asset_id)),
        site: siteName,
      };
  }
}

/** The people one recipient names, before any filter (119.6). */
function peopleOfRecipient(
  env: PlanEnv,
  subject: Subject,
  recipient: AutomationRecipient,
): string[] {
  const f = subject.state.fields;
  if ("person_id" in recipient) return [recipient.person_id];
  if ("team_id" in recipient) {
    const team = env.state.get("team", recipient.team_id);
    if (!liveEditable(team) || !Array.isArray(team.fields.member_ids)) return [];
    return team.fields.member_ids.filter((m): m is string => typeof m === "string");
  }
  if ("role" in recipient) return subject.site_id ? siteLeads(env.state, subject.site_id) : [];
  if ("assignee" in recipient) {
    if (subject.entity !== "work_order") return [];
    const out: string[] = [];
    const assignee = str(f.assignee_id);
    if (assignee) out.push(assignee);
    if (Array.isArray(f.helper_ids)) {
      for (const h of f.helper_ids) if (typeof h === "string") out.push(h);
    }
    return out;
  }
  const responsible = categoryResponsible(env.state, str(f.category_id));
  return responsible === null ? [] : [responsible];
}

/**
 * The people a `notify` reaches now (119.6): the recipients resolved on the record as it stands,
 * live people whose actor may read it, once each, sorted, minus those this run assigned (they have
 * `wo_assigned`), at most `AUTOMATION_PEOPLE_MAX` (`cut` says there were more).
 */
export function recipientsOf(
  env: PlanEnv,
  run: Pick<PlanRun, "assigned">,
  subject: Subject,
  to: readonly AutomationRecipient[],
): { people: string[]; cut: boolean } {
  const wanted = new Set<string>();
  for (const recipient of to) {
    for (const person of peopleOfRecipient(env, subject, recipient)) wanted.add(person);
  }
  const people: string[] = [];
  for (const person of [...wanted].sort()) {
    if (run.assigned.has(person) || !isLivePerson(env.state, person)) continue;
    const actor = env.getActor(person);
    if (!actor || !env.canReadState(actor, subject.state)) continue;
    people.push(person);
  }
  return {
    people: people.slice(0, AUTOMATION_PEOPLE_MAX),
    cut: people.length > AUTOMATION_PEOPLE_MAX,
  };
}

/**
 * The params of the `automation_notice` line of a run's record (119.6): the rule, which of its
 * lines this is, the record's number and title, its asset «code name», the minutes it waited and the
 * work order's status now (a status-change notice says «is now …»), and the rule's note filled with
 * the language-neutral values (null without one). A Slack or Teams message of the webhook action says
 * the same line (119.23).
 */
export function noticeParams(
  env: PlanEnv,
  run: PlanRun,
  subject: Subject,
  note: string | null,
): NotificationDraft["params"] {
  const values = noticeValues(env, subject, subject.site_id);
  const filled: Partial<Record<AutomationNotePlaceholder, string | number | null>> = {
    number: values.number,
    title: values.title,
    asset: values.asset,
    site: values.site,
    minutes: run.minutes,
    rule: run.rule.name,
  };
  const status = subject.state.fields.status;
  return {
    rule: run.rule.name,
    line: run.line,
    number: values.number,
    title: values.title,
    asset: values.asset,
    minutes: run.minutes,
    // `{to}`: the work order's status now (a status-change notice says «is now …», 119.22).
    to: run.line === "work_order_status_changed" && typeof status === "string" ? status : null,
    note: note === null ? null : fillNote(note, filled),
  };
}

function planNotify(
  env: PlanEnv,
  run: PlanRun,
  i: number,
  subject: Subject,
  action: Extract<AutomationAction, { type: "notify" }>,
): ActionPlan {
  const { people, cut } = recipientsOf(env, run, subject, action.to);
  if (people.length === 0) return skip("no_recipients");
  const target = noticeTarget(subject);
  const note = action.note && action.note.trim() !== "" ? action.note : null;
  const params = noticeParams(env, run, subject, note);
  const drafts = people.map((person): NotificationDraft => {
    const ids = noticeIds(run, i, person);
    return {
      id: ids.notification,
      op_id: ids.op,
      person_id: person,
      kind: "automation_notice",
      entity: target.entity,
      entity_id: target.id,
      params: { ...params },
    };
  });
  return { outcome: "notify", drafts, people, cut };
}

function planWebhook(
  env: PlanEnv,
  subject: Subject,
  action: Extract<AutomationAction, { type: "post_webhook" }>,
): ActionPlan {
  const hook = env.webhook?.(action.webhook_id);
  if (!hook) return skip("webhook_unknown");
  if (hook.site_id !== null && hook.site_id !== subject.site_id) return skip("webhook_out_of_site");
  return { outcome: "webhook", webhook_id: action.webhook_id };
}

// ----- the planner -----

/**
 * What action `i` of a run would do on the state as it is now. A skipped plan carries the reason
 * the section names (`record_closed`, `already_set`, `no_responsible`, `not_at_site`,
 * `already_helper`, `team_out_of_scope`, `already_higher`, `category_unknown`,
 * `template_out_of_scope`, `stop_has_work`, `no_recipients`, `webhook_unknown`,
 * `webhook_out_of_site`); `record_gone` when the record no longer exists; `unknown_action` for a type
 * this code does not know (it never writes one).
 */
export function planAction(
  env: PlanEnv,
  run: PlanRun,
  action: AutomationAction,
  i: number,
): ActionPlan {
  const subject = subjectOf(
    env.state,
    run.entity as Subject["entity"],
    run.entity_id,
    run.entity === "part" ? run.site_id : undefined,
  );
  if (!subject) return skip("record_gone");
  const type: AutomationActionType = action.type;
  let plan: ActionPlan;
  switch (type) {
    case "assign":
      plan = planAssign(
        env,
        run,
        i,
        subject,
        action as Extract<AutomationAction, { type: "assign" }>,
      );
      break;
    case "set_team":
      plan = planSetTeam(
        env,
        run,
        i,
        subject,
        action as Extract<AutomationAction, { type: "set_team" }>,
      );
      break;
    case "raise_priority":
      plan = planRaise(
        run,
        i,
        subject,
        action as Extract<AutomationAction, { type: "raise_priority" }>,
      );
      break;
    case "set_category":
      plan = planSetCategory(
        env,
        run,
        i,
        subject,
        action as Extract<AutomationAction, { type: "set_category" }>,
      );
      break;
    case "set_due":
      plan = planSetDue(run, i, subject, action as Extract<AutomationAction, { type: "set_due" }>);
      break;
    case "create_work_order":
      plan = planCreateWorkOrder(
        env,
        run,
        i,
        subject,
        action as Extract<AutomationAction, { type: "create_work_order" }>,
      );
      break;
    case "notify":
      plan = planNotify(
        env,
        run,
        i,
        subject,
        action as Extract<AutomationAction, { type: "notify" }>,
      );
      break;
    case "post_webhook":
      plan = planWebhook(
        env,
        subject,
        action as Extract<AutomationAction, { type: "post_webhook" }>,
      );
      break;
    default:
      return skip("unknown_action");
  }
  if (plan.outcome === "write") {
    for (const w of plan.writes) assertAllowed(w);
  }
  return plan;
}
