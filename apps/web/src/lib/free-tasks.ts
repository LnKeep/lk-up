// Free tasks (contracts §168): what nobody has taken yet, as the mechanic's replica reads it — work
// orders that are open with no assignee (and no team, or the person's team), requests that are new,
// and remarks that are new — in the order a mechanic should look: a stopped machine first, then the
// priority, then the oldest. Pure, no React: the page, the Home tile and the tests read the same
// function. Also the predicates that say who may Take what, asked of the same matrix the server asks.

import {
  type Actor,
  canWrite,
  isRemark,
  PRIORITIES,
  type Priority,
  roleAt,
  roleAtLeast,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { fieldString } from "../sync/replica.ts";
import { mayCreateWorkOrderAt, mayUpdateWorkOrder, priorityOf, statusOf } from "./work-orders.tsx";

/** The three things in the pool; a remark has no Take (contracts §168.4). */
export type FreeKind = "work_order" | "request" | "remark";

export interface FreeTask {
  kind: FreeKind;
  id: string;
  /** `kind:id`, unique across the list. */
  key: string;
  state: EditableState;
  siteId: string | null;
  assetId: string | null;
  priority: Priority;
  /** `created_at` (0 when the record carries none). */
  created: number;
  /** An open stop on the item's machine. */
  stopped: boolean;
  /** A work order's team (live and known to the device); null for the others. */
  teamId: string | null;
}

export interface FreeInput {
  workOrders: readonly EditableState[];
  /** Every request the replica holds: plain ones and remarks. */
  requests: readonly EditableState[];
  actor: Actor | null;
  /** The live teams the replica holds, and the ones the person belongs to (contracts §69). */
  liveTeams: ReadonlySet<string>;
  myTeams: ReadonlySet<string>;
  /** The machines with an open stop now. */
  stoppedAssets: ReadonlySet<string>;
}

/** Whether the person is a mechanic (technician or up) at that site (contracts §68.2). */
export function isMechanicAt(actor: Actor | null, siteId: string | null): boolean {
  return actor !== null && siteId !== null && roleAtLeast(roleAt(actor, siteId), "technician");
}

/** Whether the person is a mechanic at any site of theirs: the page is theirs. */
export function isMechanic(actor: Actor | null): boolean {
  return (actor?.site_ids ?? []).some((site) => isMechanicAt(actor, site));
}

function createdOf(state: EditableState): number {
  const value = Number(state.fields.created_at);
  return Number.isFinite(value) ? value : 0;
}

const RANK: Record<Priority, number> = Object.fromEntries(
  PRIORITIES.map((p, i) => [p, PRIORITIES.length - 1 - i]),
) as Record<Priority, number>;

/**
 * Critical first: `PRIORITIES` runs low → critical in the schema, so the rank is the position from
 * the top. A priority the list does not know ranks as medium (`priorityOf`).
 */
export function priorityRank(priority: Priority): number {
  return RANK[priority];
}

/** The order of the list: a stopped machine, then the priority, then the oldest, then the id. */
export function compareFree(a: FreeTask, b: FreeTask): number {
  if (a.stopped !== b.stopped) return a.stopped ? -1 : 1;
  return (
    priorityRank(a.priority) - priorityRank(b.priority) ||
    a.created - b.created ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

function taskOf(
  kind: FreeKind,
  state: EditableState,
  input: FreeInput,
  teamId: string | null,
): FreeTask {
  const assetId = fieldString(state, "asset_id");
  return {
    kind,
    id: state.entity_id,
    key: `${kind}:${state.entity_id}`,
    state,
    siteId: fieldString(state, "site_id"),
    assetId,
    priority: priorityOf(state),
    created: createdOf(state),
    stopped: assetId !== null && input.stoppedAssets.has(assetId),
    teamId,
  };
}

/**
 * The pool of the person, ordered (contracts §168.1), over the sites where they are a mechanic. A
 * work order of a team is free **for the team**: its members list it, other mechanics do not; a team
 * that is gone (deleted, or unknown to this device) is no team.
 */
export function freeTasks(input: FreeInput): FreeTask[] {
  const out: FreeTask[] = [];
  for (const wo of input.workOrders) {
    if (wo.fields.deleted_at != null || statusOf(wo) !== "open") continue;
    if (typeof wo.fields.assignee_id === "string") continue;
    if (!isMechanicAt(input.actor, fieldString(wo, "site_id"))) continue;
    const team = fieldString(wo, "team_id");
    const teamId = team !== null && input.liveTeams.has(team) ? team : null;
    if (teamId !== null && !input.myTeams.has(teamId)) continue;
    out.push(taskOf("work_order", wo, input, teamId));
  }
  for (const req of input.requests) {
    if (req.fields.deleted_at != null || (fieldString(req, "status") ?? "new") !== "new") continue;
    if (!isMechanicAt(input.actor, fieldString(req, "site_id"))) continue;
    out.push(taskOf(isRemark(req.fields) ? "remark" : "request", req, input, null));
  }
  return out.sort(compareFree);
}

// ----- who may Take what -----

/**
 * Whether the person may Take the work order (contracts §168.2): it is free, and the matrix lets them
 * write themselves as its assignee (technician and up of its site; a custom role without «edit work
 * orders» does not). Who holds it now is the authority's `already_taken`, not the matrix's.
 */
export function mayTakeWorkOrder(actor: Actor | null, wo: EditableState): boolean {
  if (actor === null || wo.fields.deleted_at != null || statusOf(wo) !== "open") return false;
  if (typeof wo.fields.assignee_id === "string") return false;
  return mayUpdateWorkOrder(
    actor,
    { id: wo.entity_id, ...wo.fields },
    { assignee_id: actor.person_id },
  );
}

/**
 * Whether the person may Take the plain, new request (contracts §168.3): the matrix lets them accept
 * it into a work order of their own — the write is judged with the work order it would make in the
 * context, as the authority judges it — and create that work order on the request's site.
 */
export function mayTakeRequest(actor: Actor | null, req: EditableState): boolean {
  if (actor === null || req.fields.deleted_at != null || isRemark(req.fields)) return false;
  if ((fieldString(req, "status") ?? "new") !== "new") return false;
  const siteId = fieldString(req, "site_id");
  if (!siteId || !mayCreateWorkOrderAt(actor, siteId)) return false;
  const made = { id: "take", assignee_id: actor.person_id, source_request_id: req.entity_id };
  return canWrite(
    actor,
    "request",
    "update",
    { id: req.entity_id, ...req.fields },
    {
      status: "accepted",
      work_order_id: made.id,
      triaged_by: actor.person_id,
      triaged_at: 0,
    },
    { parent: (_entity, id) => (id === made.id ? made : undefined) },
  ).ok;
}
