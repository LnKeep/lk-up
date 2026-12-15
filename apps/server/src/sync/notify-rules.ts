// Who is told what after a commit (contracts §25; plan 3.3 item 11). Pure: every rule reads the
// accepted op, the record as it was just before the op (`before`) and the authority's state after
// it, and returns drafts; `notify.ts` turns them into instance-signed `notification` creates. The
// actor is never told about their own action. Overdue work orders are a daily sweep per site at
// 07:00 site time with one notification per work order, person and day: its id is derived from
// those three, so a second sweep (a restart, two ticks) finds it and writes nothing.
//
// Contracts §47: a comment that mentions people (`@[Name](person id)`, `mentions.ts` of
// @lkup/schema) tells each of them who may read the record — the read matrix with the person's
// own role and sites, the same rule that keeps an operator from another person's request — and
// never the author; a pending device (`pair-requests.ts`) tells every admin of the org. Both
// derive their ids, so a retry writes nothing twice. `KIND_SOURCES` names the module that
// produces each kind; its test keeps a new kind from arriving without a source.

import { createHash } from "node:crypto";
import {
  type Actor,
  COMMENTABLE_ENTITIES,
  canRead,
  type EntityName,
  isPersonRemoved,
  isRemark,
  mentionExcerpt,
  type NotificationEntity,
  type NotificationKind,
  type NotificationParams,
  parseMentions,
  type RoleSwitch,
  roleAt,
  switchedOff,
  type WoStatus,
} from "@lkup/schema";
import {
  type AcceptedOp,
  actorFromMemberships,
  type EditableState,
  type EntityState,
} from "@lkup/sync";
import { derivedUlid } from "./pm.ts";
import { matrixActor } from "./session-actor.ts";

export interface NotificationDraft {
  /** The recipient. */
  person_id: string;
  kind: NotificationKind;
  entity: NotificationEntity;
  entity_id: string;
  params: NotificationParams;
  /** A fixed id (overdue: one per work order, person and day); a fresh ULID otherwise. */
  id?: string;
  /** A fixed op id (the out-of-limits rule: two runners commit one op); a fresh ULID otherwise. */
  op_id?: string;
}

export interface RuleContext {
  /** The authority's state after the op. */
  get(entity: string, id: string): EntityState | undefined;
  scan(entity: string): Iterable<EntityState>;
  /** The person who created a record (the actor of its create op); null when unknown. */
  creatorOf(entity: string, id: string): string | null;
  /** The actor of instance-signed ops: never a recipient. */
  systemActorId: string;
}

/** Statuses of a work order that is still to be done (overdue counts only these). */
export const OPEN_WO_STATUSES: readonly WoStatus[] = ["open", "in_progress", "on_hold"];

/** The modules that produce notifications (contracts §47: every kind names one). */
export const NOTIFY_SOURCES = [
  "notify-rules",
  "out-of-limits",
  "stock-alerts",
  "pair-requests",
  "digest",
  "approvals",
  "warranty",
  "cert-expiry",
  "vendor-docs",
  "purchasing-notices",
  "tool-overdue",
  "webhooks",
  "automations",
] as const;
export type NotifySource = (typeof NOTIFY_SOURCES)[number];

/**
 * Which module drafts each kind (`apps/server/src/sync/<source>.ts`). A kind added to
 * `NOTIFICATION_KINDS` without an entry here fails to type-check; `notify-rules.test.ts` also
 * checks that the named file mentions the kind. `pm_generated` is drafted here: the PM
 * generator's work order arrives like any create and `workOrderRules` chooses the kind.
 */
export const KIND_SOURCES: Readonly<Record<NotificationKind, NotifySource>> = {
  wo_assigned: "notify-rules",
  wo_done: "notify-rules",
  wo_overdue: "notify-rules",
  wo_comment: "notify-rules",
  request_new: "notify-rules",
  request_accepted: "notify-rules",
  request_rejected: "notify-rules",
  pm_generated: "notify-rules",
  checklist_out_of_limits: "out-of-limits",
  stock_negative: "stock-alerts",
  stock_low: "stock-alerts",
  device_pending: "pair-requests",
  mention: "notify-rules",
  wo_team_assigned: "notify-rules",
  daily_digest: "digest",
  wo_approval_requested: "approvals",
  wo_approval_decided: "approvals",
  warranty_ending: "warranty",
  certification_expiring: "cert-expiry",
  vendor_document_expiring: "vendor-docs",
  po_approval_requested: "purchasing-notices",
  po_drafted: "purchasing-notices",
  po_approved: "purchasing-notices",
  po_rejected: "purchasing-notices",
  tool_overdue: "tool-overdue",
  webhook_paused: "webhooks",
  automation_notice: "automations",
  automation_paused: "automations",
  remark_new: "notify-rules",
  remark_seen: "notify-rules",
  remark_fixed: "notify-rules",
};

/** Roles told about new requests and overdue work orders of their site. */
const SITE_LEADS = new Set(["manager", "admin"]);

type Fields = Record<string, unknown>;

function str(fields: Fields | undefined, key: string): string | null {
  const v = fields?.[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function num(fields: Fields | undefined, key: string): number | null {
  const v = fields?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

/** A person row that exists and is not soft-deleted. */
export function isLivePerson(ctx: Pick<RuleContext, "get">, id: string | null): id is string {
  if (id === null) return false;
  const state = ctx.get("person", id);
  return state?.cls === "editable" && !isPersonRemoved(state.fields);
}

/**
 * Managers and admins of the site (live people only): the role at that site (contracts §68.2),
 * so a manager of another site who is an operator here is not a lead here, and an admin is a
 * lead at every site of theirs. With `needs` (contracts §118.11) the leads whose custom role has that
 * switch off at the site are left out: they could not act on the notice. When that leaves nobody the
 * notice goes to the unfiltered leads all the same — a notice never reaches nobody (review L4): they
 * can tell someone who can act, and the thing that needs a decision is not left unseen.
 */
export function siteLeads(
  ctx: Pick<RuleContext, "get" | "scan">,
  siteId: string,
  needs?: RoleSwitch,
): string[] {
  const all: string[] = [];
  const able: string[] = [];
  for (const m of ctx.scan("membership")) {
    if (!liveEditable(m) || m.fields.site_id !== siteId) continue;
    const person = str(m.fields, "person_id");
    if (!person || all.includes(person) || !isLivePerson(ctx, person)) continue;
    const actor = actorOf(ctx, person);
    if (!actor || !SITE_LEADS.has(roleAt(actor, siteId) ?? "")) continue;
    all.push(person);
    // Contracts §118.11: a lead whose custom role took the capability away is not told about what
    // they cannot do (an approval to give, a request to triage).
    if (!needs || !switchedOff(actor, needs, siteId)) able.push(person);
  }
  return (able.length > 0 ? able : all).sort();
}

/** A person's name, or null for someone not in state. */
export function personName(ctx: Pick<RuleContext, "get">, id: string): string | null {
  const person = ctx.get("person", id);
  return person?.cls === "editable" ? str(person.fields, "name") : null;
}

/**
 * Contracts §110.5: how a notice names the person whose op it is about — `by` (the name) and, for
 * a contractor (`person.kind = contractor`, §99.2), `by_kind: "contractor"`, which the app and the
 * server's texts render as «Acme Electric (contractor link)», like the timeline.
 */
export function actorBy(ctx: Pick<RuleContext, "get">, id: string): NotificationParams {
  const name = personName(ctx, id);
  return isContractor(ctx, id) ? { by: name, by_kind: "contractor" } : { by: name };
}

/** Whether the person is a contractor of a link (contracts §99.2). */
export function isContractor(ctx: Pick<RuleContext, "get">, id: string): boolean {
  const person = ctx.get("person", id);
  return person?.cls === "editable" && person.fields.kind === "contractor";
}

/** Every live person with a live `admin` membership (the org's administrators), sorted. */
export function orgAdmins(ctx: Pick<RuleContext, "get" | "scan">): string[] {
  const out: string[] = [];
  for (const m of ctx.scan("membership")) {
    if (!liveEditable(m) || m.fields.role !== "admin") continue;
    const person = str(m.fields, "person_id");
    if (person && !out.includes(person) && isLivePerson(ctx, person)) out.push(person);
  }
  return out.sort();
}

/**
 * The person as the read matrix sees them: their highest live role and every site of their live
 * memberships (`actorFromMemberships`, the actor the server signs their session with). Null
 * without a membership — such a person reads nothing.
 */
export function actorOf(ctx: Pick<RuleContext, "scan">, personId: string): Actor | null {
  const actor = actorFromMemberships(personId, (entity) => ctx.scan(entity));
  return actor ? matrixActor(actor) : null;
}

/** The live responsible person of a live category (contracts §65.3), or null. */
export function categoryResponsible(
  ctx: Pick<RuleContext, "get">,
  categoryId: string | null,
): string | null {
  const category = categoryId ? ctx.get("category", categoryId) : undefined;
  if (!liveEditable(category)) return null;
  const person = str(category.fields, "responsible_id");
  return isLivePerson(ctx, person) ? person : null;
}

/** Whether the person, as the read matrix sees them, may read the record. */
function mayRead(
  ctx: Pick<RuleContext, "scan">,
  personId: string,
  entity: EntityName,
  fields: Fields,
): boolean {
  const actor = actorOf(ctx, personId);
  return actor !== null && canRead(actor, entity, fields);
}

/** The member ids of a team's fields (`member_ids`, contracts §69); none when unset. */
function membersOf(fields: Fields | undefined): string[] {
  const ids = fields?.member_ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** The helper ids of a work order's fields (`helper_ids`, contracts §40); none when unset. */
function helpersOf(fields: Fields | undefined): string[] {
  const ids = fields?.helper_ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

function woParams(fields: Fields): NotificationParams {
  return { number: str(fields, "number"), title: str(fields, "title") ?? "" };
}

function requestParams(fields: Fields): NotificationParams {
  return { number: str(fields, "number"), title: str(fields, "title") ?? "" };
}

/**
 * Drafts for everyone the op concerns, minus its actor, one per person and kind. `before` is the
 * record's fields just before the op (undefined for a create).
 */
export function rulesFor(
  op: AcceptedOp,
  before: Fields | undefined,
  ctx: RuleContext,
): NotificationDraft[] {
  if (op.result.status !== "accepted") return [];
  const drafts =
    op.entity === "work_order"
      ? workOrderRules(op, before, ctx)
      : op.entity === "request"
        ? requestRules(op, before, ctx)
        : op.entity === "comment"
          ? commentDrafts(op, ctx)
          : [];
  return forOthers(op, drafts, ctx);
}

/**
 * The drafts of an op's rules minus its actor and the system, for people who may be told (live,
 * with a live membership: `mayBeTold`, contracts §127.1), one per person and kind (`rulesFor`; the
 * purchasing notices of §110 in `Notifier.onAccepted`).
 */
export function forOthers(
  op: Pick<AcceptedOp, "actor_id">,
  drafts: readonly NotificationDraft[],
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
): NotificationDraft[] {
  const seen = new Set<string>();
  const may = mayBeTold(ctx);
  return drafts.filter((d) => {
    const key = `${d.person_id}/${d.kind}`;
    if (d.person_id === op.actor_id || d.person_id === ctx.systemActorId) return false;
    if (!may(d.person_id) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Whether a notice may be written for the person (contracts §127.1): a live person with a live
 * membership. A person without a site reads nothing — not even their own notification rows — and
 * is not told the number and title of a record they cannot open; a removed person never was. The
 * answer is kept per person for the life of the predicate, so a batch scans the memberships once
 * per recipient.
 */
export function mayBeTold(ctx: Pick<RuleContext, "get" | "scan">): (personId: string) => boolean {
  const known = new Map<string, boolean>();
  return (personId) => {
    let ok = known.get(personId);
    if (ok === undefined) {
      ok = isLivePerson(ctx, personId) && actorOf(ctx, personId) !== null;
      known.set(personId, ok);
    }
    return ok;
  };
}

/** The drafts whose recipients may be told (`mayBeTold`): the one filter before a notice is written. */
export function told(
  ctx: Pick<RuleContext, "get" | "scan">,
  drafts: readonly NotificationDraft[],
): NotificationDraft[] {
  const may = mayBeTold(ctx);
  return drafts.filter((d) => may(d.person_id));
}

/** A work order create that imports finished history (contracts §82.2). */
export function importedHistory(payload: Fields): boolean {
  const ref = payload.external_ref;
  return (
    typeof ref === "string" &&
    ref.trim() !== "" &&
    (payload.status === "done" || payload.status === "closed")
  );
}

function workOrderRules(
  op: AcceptedOp,
  before: Fields | undefined,
  ctx: RuleContext,
): NotificationDraft[] {
  if (op.kind !== "create" && op.kind !== "update") return [];
  // Contracts §82: imported history (a create into done or closed with the old system's id) is
  // the past — nobody is told it was assigned or done.
  if (op.kind === "create" && importedHistory(op.payload)) return [];
  // Contracts §166.3: a quick fix is born done by its own assignee; the remark's writer hears
  // `remark_fixed` from its comment, not `wo_done` ("Did it help?" stays off for it too).
  if (op.kind === "create" && op.payload.quick_fix === true) return [];
  const state = ctx.get("work_order", op.entity_id);
  if (!liveEditable(state)) return [];
  const after = state.fields;
  const out: NotificationDraft[] = [];
  const params = woParams(after);

  // Assigned: the assignee is set or changed (what the state holds after the op, so an update
  // that lost last-writer-wins tells nobody). A generated PM work order says so (track P).
  const assignee = str(after, "assignee_id");
  if (assignee && assignee !== str(before, "assignee_id")) {
    const generated =
      op.kind === "create" &&
      (op.payload.source_pm_id != null || str(after, "source_pm_id") !== null);
    out.push({
      person_id: assignee,
      kind: generated ? "pm_generated" : "wo_assigned",
      entity: "work_order",
      entity_id: op.entity_id,
      params: generated ? { ...params, due_at: num(after, "due_at") } : params,
    });
  }

  // Helpers (contracts §40): everyone newly on the list is told like an assignee; `by` names who
  // added them, so the app and the bot say "added you as a helper" instead of "assigned to you".
  const wasHelping = helpersOf(before);
  for (const helper of helpersOf(after)) {
    if (wasHelping.includes(helper)) continue;
    out.push({
      person_id: helper,
      kind: "wo_assigned",
      entity: "work_order",
      entity_id: op.entity_id,
      params: { ...params, ...actorBy(ctx, op.actor_id) },
    });
  }

  // Team (contracts §69.3): the team is set or changed — every member of the live team except the
  // assignee (told above, `wo_assigned`) and the actor (dropped by `rulesFor`), who may read the
  // work order (an operator member reads only their own work, §69.1: not told). The names of the
  // team and of whoever assigned it go in the params.
  const teamId = str(after, "team_id");
  if (teamId && teamId !== str(before, "team_id")) {
    const team = ctx.get("team", teamId);
    if (liveEditable(team)) {
      const teamParams = {
        ...params,
        team: str(team.fields, "name"),
        ...(op.actor_id === ctx.systemActorId ? { by: null } : actorBy(ctx, op.actor_id)),
      };
      for (const member of membersOf(team.fields)) {
        if (member === assignee || !mayRead(ctx, member, "work_order", after)) continue;
        out.push({
          person_id: member,
          kind: "wo_team_assigned",
          entity: "work_order",
          entity_id: op.entity_id,
          params: teamParams,
        });
      }
    }
  }

  // Done: the creator, and the reporter of the request it came from (who may not see the work
  // order: their notification opens the request).
  if (after.status === "done" && before?.status !== "done") {
    const creator = ctx.creatorOf("work_order", op.entity_id);
    // Contracts §110.5: a contractor marking the work done is named; staff are not (as before).
    const doneParams = isContractor(ctx, op.actor_id)
      ? { ...params, ...actorBy(ctx, op.actor_id) }
      : params;
    if (creator) {
      out.push({
        person_id: creator,
        kind: "wo_done",
        entity: "work_order",
        entity_id: op.entity_id,
        params: doneParams,
      });
    }
    const requestId = str(after, "source_request_id");
    const request = requestId ? ctx.get("request", requestId) : undefined;
    const reporter = request?.cls === "editable" ? str(request.fields, "reporter_id") : null;
    if (requestId && reporter && reporter !== creator && request?.cls === "editable") {
      out.push({
        person_id: reporter,
        kind: "wo_done",
        entity: "request",
        entity_id: requestId,
        params: { ...doneParams, request_number: str(request.fields, "number") },
      });
    }
  }
  return out;
}

/** The roles at a site that are told of an operator's remark (contracts §165.5). */
const REMARK_READERS = new Set(["technician", "manager", "admin"]);

/** The name (else the code) of a record's asset, or null (contracts §165.5: `Remark … on {asset}`). */
function assetNameOf(ctx: Pick<RuleContext, "get">, fields: Fields): string | null {
  const id = str(fields, "asset_id");
  const asset = id ? ctx.get("asset", id) : undefined;
  return liveEditable(asset) ? (str(asset.fields, "name") ?? str(asset.fields, "code")) : null;
}

/**
 * Contracts §165.5: a remark is told once, at its create, to every live technician, manager and
 * administrator of its site who may read it (the read matrix, as `mayRead` asks it: a floor-only one
 * reaches technicians and administrators, never a manager or a viewer); operators are not told, the writer never
 * (`forOthers`). `request_new` and `request_rejected` are never drafted for a remark. An update
 * tells the writer only that a mechanic made a work order from it (`remarkAcceptedRules`, contracts
 * §166.7); «Seen» and «Fixed» are comments (`seenRules`, `fixedRules`).
 */
function remarkRules(
  op: AcceptedOp,
  before: Fields | undefined,
  after: Fields,
  ctx: RuleContext,
): NotificationDraft[] {
  if (op.kind === "update") return remarkAcceptedRules(op, before, after, ctx);
  if (op.kind !== "create") return [];
  const site = str(after, "site_id");
  if (!site) return [];
  const params: NotificationParams = {
    ...requestParams(after),
    by: personName(ctx, op.actor_id) ?? str(after, "reporter_name"),
    asset: assetNameOf(ctx, after),
  };
  const told: string[] = [];
  for (const m of ctx.scan("membership")) {
    if (!liveEditable(m) || m.fields.site_id !== site) continue;
    const person = str(m.fields, "person_id");
    if (!person || told.includes(person) || !isLivePerson(ctx, person)) continue;
    const actor = actorOf(ctx, person);
    if (!actor || !REMARK_READERS.has(roleAt(actor, site) ?? "")) continue;
    if (canRead(actor, "request", after)) told.push(person);
  }
  return told.sort().map((person_id) => ({
    person_id,
    kind: "remark_new",
    entity: "request",
    entity_id: op.entity_id,
    params,
  }));
}

/**
 * Contracts §166.7: a remark that turns `accepted` into a work order (a mechanic's **Make a work
 * order**, the Accept path's writes) tells its writer `request_accepted`, as a request does — when
 * they may read the remark (a floor-only writer may). A quick fix is the one exception: its
 * `accepted` rides with the `fixed` comment, which tells the writer `remark_fixed` instead (the work
 * order is the one just created, `quick_fix`). A second update that leaves the status alone tells
 * nobody; the actor is never told (`forOthers`).
 */
function remarkAcceptedRules(
  op: AcceptedOp,
  before: Fields | undefined,
  after: Fields,
  ctx: RuleContext,
): NotificationDraft[] {
  if (after.status !== "accepted" || before?.status === "accepted") return [];
  const reporter = str(after, "reporter_id");
  if (!reporter || !mayRead(ctx, reporter, "request", after)) return [];
  const woId = str(after, "work_order_id");
  const wo = woId ? ctx.get("work_order", woId) : undefined;
  if (wo?.cls === "editable" && wo.fields.quick_fix === true) return [];
  return [
    {
      person_id: reporter,
      kind: "request_accepted",
      entity: "request",
      entity_id: op.entity_id,
      params: {
        ...requestParams(after),
        wo_number: wo?.cls === "editable" ? str(wo.fields, "number") : null,
      },
    },
  ];
}

function requestRules(
  op: AcceptedOp,
  before: Fields | undefined,
  ctx: RuleContext,
): NotificationDraft[] {
  const state = ctx.get("request", op.entity_id);
  if (!liveEditable(state)) return [];
  const after = state.fields;
  if (isRemark(after)) return remarkRules(op, before, after, ctx);
  const params = requestParams(after);
  if (op.kind === "create") {
    const site = str(after, "site_id");
    if (!site) return [];
    // Contracts §65.3: the category's responsible person too, when they may read the request
    // (same site, technician and up); `rulesFor` drops them when they are also a site lead.
    const responsible = categoryResponsible(ctx, str(after, "category_id"));
    const readers =
      responsible && mayRead(ctx, responsible, "request", after)
        ? [...siteLeads(ctx, site, "triage_requests"), responsible]
        : siteLeads(ctx, site, "triage_requests");
    return readers.map((person_id) => ({
      person_id,
      kind: "request_new",
      entity: "request",
      entity_id: op.entity_id,
      params: { ...params, priority: str(after, "priority") },
    }));
  }
  if (op.kind !== "update" || after.status === before?.status) return [];
  const reporter = str(after, "reporter_id");
  if (!reporter) return [];
  if (after.status === "accepted") {
    const woId = str(after, "work_order_id");
    const wo = woId ? ctx.get("work_order", woId) : undefined;
    return [
      {
        person_id: reporter,
        kind: "request_accepted",
        entity: "request",
        entity_id: op.entity_id,
        params: { ...params, wo_number: wo?.cls === "editable" ? str(wo.fields, "number") : null },
      },
    ];
  }
  if (after.status === "rejected") {
    return [
      {
        person_id: reporter,
        kind: "request_rejected",
        entity: "request",
        entity_id: op.entity_id,
        params: { ...params, reason: str(after, "reject_reason") },
      },
    ];
  }
  return [];
}

/**
 * A comment: the people it mentions who may read the record (`mention`), then the work order's
 * assignee (`wo_comment`) unless they were mentioned — a person both mentioned and assigned gets
 * `mention` only (contracts §47).
 */
function commentDrafts(op: AcceptedOp, ctx: RuleContext): NotificationDraft[] {
  const mentions = mentionRules(op, ctx);
  const mentioned = new Set(mentions.map((d) => d.person_id));
  return [
    ...mentions,
    ...commentRules(op, ctx).filter((d) => !mentioned.has(d.person_id)),
    ...seenRules(op, ctx),
    ...fixedRules(op, ctx),
  ];
}

/** The ids of the writer's `remark_seen` notice for one remark and one mechanic (a replay writes nothing twice). */
export function seenIds(
  remarkId: string,
  mechanicId: string,
  at: number,
): { notification: string; op: string } {
  const key = `remark_seen|${remarkId}|${mechanicId}`;
  return {
    notification: derivedUlid(at, `${key}|notify`),
    op: derivedUlid(at, `${key}|notify_op`),
  };
}

/**
 * Contracts §166.2: a mechanic's «Seen» (a `comment` of kind `seen` on a remark) tells the remark's
 * writer, once per mechanic: only for the actor's **first** live `seen` row there, so a second tap
 * (an offline double tap, a press from two phones) tells nobody, and the notice's ids derive from
 * the remark and the mechanic, so a replay or a retry writes nothing twice either. The writer is told
 * when they may read the remark (the matrix as `mayRead` asks it); the mechanic never is (`forOthers`).
 */
function seenRules(op: AcceptedOp, ctx: RuleContext): NotificationDraft[] {
  if (op.kind !== "append" || op.actor_id === ctx.systemActorId) return [];
  if (op.payload.entity !== "request" || op.payload.kind !== "seen") return [];
  const remarkId = str(op.payload, "entity_id");
  const remark = remarkId ? ctx.get("request", remarkId) : undefined;
  if (!remarkId || !liveEditable(remark) || !isRemark(remark.fields)) return [];
  const writer = str(remark.fields, "reporter_id");
  if (!writer || writer === op.actor_id || !mayRead(ctx, writer, "request", remark.fields))
    return [];
  // An earlier live «Seen» of the same mechanic on this remark told the writer already. The HLC
  // is the order of the presses (plain string order for valid HLCs, as `compareHlc`).
  for (const row of ctx.scan("comment")) {
    if (row.cls !== "row" || row.op_id === op.op_id) continue;
    if (row.retracted_by !== null || row.fields.retracts != null) continue;
    if (
      row.actor_id === op.actor_id &&
      row.fields.entity === "request" &&
      row.fields.entity_id === remarkId &&
      row.fields.kind === "seen" &&
      row.hlc < op.hlc
    )
      return [];
  }
  const ids = seenIds(remarkId, op.actor_id, num(op.payload, "at") ?? 0);
  return [
    {
      id: ids.notification,
      op_id: ids.op,
      person_id: writer,
      kind: "remark_seen",
      entity: "request",
      entity_id: remarkId,
      params: {
        ...requestParams(remark.fields),
        by: personName(ctx, op.actor_id) ?? str(op.payload, "by_name"),
      },
    },
  ];
}

/** The ids of the writer's `remark_fixed` notice for one remark and one mechanic (a replay writes nothing twice). */
export function fixedIds(
  remarkId: string,
  mechanicId: string,
  at: number,
): { notification: string; op: string } {
  const key = `remark_fixed|${remarkId}|${mechanicId}`;
  return {
    notification: derivedUlid(at, `${key}|notify`),
    op: derivedUlid(at, `${key}|notify_op`),
  };
}

/** How much of the mechanic's line a `remark_fixed` notice carries (contracts §166.3). */
const FIXED_TEXT_MAX = 200;

/**
 * Contracts §166.3: a mechanic's quick fix on a remark (a `comment` of kind `fixed`, written in the
 * batch that made the work order) tells the remark's writer what was done: `{ number, title, by,
 * text }`, the text being the comment's body cut at 200 — the mechanic's line, else «Voice note»,
 * else «Fixed». The writer is told when they may read the remark (a floor-only remark's writer is),
 * never the mechanic (`forOthers`); the ids derive from the remark and the mechanic, so a replay or
 * a retry writes nothing twice. The quick fix's work order is told to nobody (`workOrderRules`).
 */
function fixedRules(op: AcceptedOp, ctx: RuleContext): NotificationDraft[] {
  if (op.kind !== "append" || op.actor_id === ctx.systemActorId) return [];
  if (op.payload.entity !== "request" || op.payload.kind !== "fixed") return [];
  const remarkId = str(op.payload, "entity_id");
  const remark = remarkId ? ctx.get("request", remarkId) : undefined;
  if (!remarkId || !liveEditable(remark) || !isRemark(remark.fields)) return [];
  const writer = str(remark.fields, "reporter_id");
  if (!writer || writer === op.actor_id || !mayRead(ctx, writer, "request", remark.fields))
    return [];
  const ids = fixedIds(remarkId, op.actor_id, num(op.payload, "at") ?? 0);
  const text = mentionExcerpt(str(op.payload, "body") ?? "", FIXED_TEXT_MAX);
  return [
    {
      id: ids.notification,
      op_id: ids.op,
      person_id: writer,
      kind: "remark_fixed",
      entity: "request",
      entity_id: remarkId,
      params: {
        ...requestParams(remark.fields),
        by: personName(ctx, op.actor_id) ?? str(op.payload, "by_name"),
        text: text === "" ? null : text,
      },
    },
  ];
}

function isCommentable(value: unknown): value is (typeof COMMENTABLE_ENTITIES)[number] {
  return typeof value === "string" && (COMMENTABLE_ENTITIES as readonly string[]).includes(value);
}

/** The number and title a commented record shows: `WO-12` / `A-0042` and its title or name. */
function recordParams(fields: Fields): NotificationParams {
  const number = str(fields, "number") ?? str(fields, "code");
  const title = str(fields, "title") ?? str(fields, "name") ?? "";
  // A location or an asset without a code is named by its name, so the line never says "—".
  return { number: number ?? title, title };
}

/** The ids of one person's `mention` notice for one comment op (idempotent on a replay). */
export function mentionIds(
  commentOpId: string,
  personId: string,
  at: number,
): { notification: string; op: string } {
  const key = `mention|${commentOpId}|${personId}`;
  return {
    notification: derivedUlid(at, `${key}|notify`),
    op: derivedUlid(at, `${key}|notify_op`),
  };
}

/**
 * Contracts §47: every person the comment mentions who can read the record it hangs on — the
 * matrix with their own role and sites, so an operator is told about a request only when it is
 * theirs and about a work order only when they work on it — gets one `mention`. The author and
 * the system never do. Ids derive from the comment op and the person.
 */
export function mentionRules(op: AcceptedOp, ctx: RuleContext): NotificationDraft[] {
  if (op.kind !== "append" || op.actor_id === ctx.systemActorId) return [];
  const entity = op.payload.entity;
  const targetId = str(op.payload, "entity_id");
  const body = str(op.payload, "body");
  if (!isCommentable(entity) || !targetId || !body) return [];
  const mentions = parseMentions(body);
  if (mentions.length === 0) return [];
  const target = ctx.get(entity, targetId);
  if (!liveEditable(target)) return [];
  const at = num(op.payload, "at") ?? 0;
  const params: NotificationParams = {
    ...recordParams(target.fields),
    ...actorBy(ctx, op.actor_id),
    excerpt: mentionExcerpt(body),
  };
  const out: NotificationDraft[] = [];
  for (const m of mentions) {
    if (m.person_id === op.actor_id) continue;
    const actor = actorOf(ctx, m.person_id);
    if (!actor || !canRead(actor, entity as EntityName, target.fields)) continue;
    const ids = mentionIds(op.op_id, m.person_id, at);
    out.push({
      id: ids.notification,
      op_id: ids.op,
      person_id: m.person_id,
      kind: "mention",
      entity,
      entity_id: targetId,
      params,
    });
  }
  return out;
}

function commentRules(op: AcceptedOp, ctx: RuleContext): NotificationDraft[] {
  if (op.kind !== "append" || op.payload.entity !== "work_order") return [];
  // A comment the server writes itself ("Out of limits → WO-n", contracts §38) has its own
  // notification; the assignee is not told twice.
  if (op.actor_id === ctx.systemActorId) return [];
  const woId = typeof op.payload.entity_id === "string" ? op.payload.entity_id : null;
  const wo = woId ? ctx.get("work_order", woId) : undefined;
  if (!woId || !liveEditable(wo)) return [];
  const assignee = str(wo.fields, "assignee_id");
  if (!assignee) return [];
  return [
    {
      person_id: assignee,
      kind: "wo_comment",
      entity: "work_order",
      entity_id: woId,
      params: { ...woParams(wo.fields), ...actorBy(ctx, op.actor_id) },
    },
  ];
}

// ----- pending devices (contracts §26, §47) -----

/** What the notice of a pending device carries (the `pair_request` row, server-only). */
export interface PendingDeviceRequest {
  id: string;
  name: string;
  /** `phone | browser | station`. */
  kind: string;
  ip: string | null;
  created_at: number;
}

/** The ids of one admin's `device_pending` notice for one request (idempotent on a retry). */
export function pendingDeviceIds(
  requestId: string,
  personId: string,
  at: number,
): { notification: string; op: string } {
  const key = `pair_request|${requestId}|${personId}`;
  return {
    notification: derivedUlid(at, `${key}|notify`),
    op: derivedUlid(at, `${key}|notify_op`),
  };
}

/**
 * Contracts §47: a device that asked for access tells every admin of the org once; the notice
 * opens Settings → Devices (`entity: pair_request`). Ids derive from the request and the person,
 * so `Notifier.notify` (an existing id is left out) and the authority (`op_id_reused`) keep a
 * second call from writing twice.
 */
export function pendingDeviceDrafts(
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
  request: PendingDeviceRequest,
): NotificationDraft[] {
  const out: NotificationDraft[] = [];
  for (const person_id of orgAdmins(ctx)) {
    if (person_id === ctx.systemActorId) continue;
    const ids = pendingDeviceIds(request.id, person_id, request.created_at);
    out.push({
      id: ids.notification,
      op_id: ids.op,
      person_id,
      kind: "device_pending",
      entity: "pair_request",
      entity_id: request.id,
      params: { name: request.name, kind: request.kind, ip: request.ip },
    });
  }
  return out;
}

// ----- overdue (once a day at 07:00 site time) -----

/** The hour (site time) of the daily overdue sweep. */
export const OVERDUE_HOUR = 7;

/** `YYYY-MM-DD` and minutes since midnight of `now` in `timeZone` (UTC when the zone is unknown). */
export function siteClock(now: number, timeZone: string): { date: string; minutes: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(now);
  } catch {
    return siteClock(now, "UTC");
  }
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "00";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A ULID fixed by (work order, person, site date): the time part is the date's UTC midnight, the
 * rest 80 bits of SHA-256 of the three. The same sweep on the same day always names the same row.
 */
export function overdueNotificationId(woId: string, personId: string, date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  let time = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD.charAt(time % 32) + head;
    time = Math.floor(time / 32);
  }
  const digest = createHash("sha256").update(`wo_overdue|${woId}|${personId}|${date}`).digest();
  let bits = 0n;
  for (let i = 0; i < 10; i++) bits = (bits << 8n) | BigInt(digest[i] ?? 0);
  let tail = "";
  for (let i = 0; i < 16; i++) {
    tail = CROCKFORD.charAt(Number(bits & 31n)) + tail;
    bits >>= 5n;
  }
  return head + tail;
}

/**
 * The overdue drafts of one site on its date `date`: every open work order due before `now`, to
 * its assignee and the site's managers and admins; rows that already exist are left out.
 */
export function overdueDrafts(
  siteId: string,
  now: number,
  date: string,
  ctx: Pick<RuleContext, "get" | "scan" | "systemActorId">,
): NotificationDraft[] {
  const leads = siteLeads(ctx, siteId);
  const out: NotificationDraft[] = [];
  for (const wo of ctx.scan("work_order")) {
    if (!liveEditable(wo) || wo.fields.site_id !== siteId) continue;
    const due = num(wo.fields, "due_at");
    const status = String(wo.fields.status ?? "open") as WoStatus;
    if (due === null || due >= now || !OPEN_WO_STATUSES.includes(status)) continue;
    const people = [...leads];
    const assignee = str(wo.fields, "assignee_id");
    if (assignee && !people.includes(assignee)) people.unshift(assignee);
    for (const person_id of people) {
      if (person_id === ctx.systemActorId || !isLivePerson(ctx, person_id)) continue;
      const id = overdueNotificationId(wo.entity_id, person_id, date);
      if (ctx.get("notification", id)) continue;
      out.push({
        id,
        person_id,
        kind: "wo_overdue",
        entity: "work_order",
        entity_id: wo.entity_id,
        params: { ...woParams(wo.fields), due_at: due },
      });
    }
  }
  return out;
}
