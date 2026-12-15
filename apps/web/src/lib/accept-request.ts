// Accept a request as a work order (contracts §22, §65, §29): the one batch the manager's Accept
// sheet writes and a mechanic's **Take it** (contracts §168.3) writes too — the work order carrying
// `source_request_id`, the request's custom values copied into it, the request `accepted` with
// `work_order_id`, `triaged_by` and `triaged_at`, and the request's open stop given the work order.
// Pure: the page hands in what its hooks read, so the Free tasks list and the request's page cannot
// drift apart.

import type { Actor, Priority } from "@lkup/schema";
import type { EditableState, LocalWrite, Payload } from "@lkup/sync";
import { fieldString } from "../sync/replica.ts";
import { type CustomFieldDef, type CustomValueRow, copyToWorkOrder } from "./custom-fields.ts";
import { acceptPatches, type DowntimeEvent } from "./downtime.ts";

/** What the Accept sheet asks, and what a Take fixes (the person, the request's own priority, no due date). */
export interface AcceptInput {
  assigneeId: string | null;
  priority: Priority;
  /** End of the chosen day in the site's time zone (unix ms), or null. */
  dueAt: number | null;
}

export interface AcceptRequestInput {
  request: EditableState;
  /** The new work order's id (the caller takes it from the node). */
  workOrderId: string;
  input: AcceptInput;
  /** The request's category when it is live (a removed one stays behind), else null (contracts §65.3). */
  liveCategoryId: string | null;
  customDefs: readonly CustomFieldDef[];
  /** The request's custom values by definition (contracts §65.2). */
  requestValues: ReadonlyMap<string, CustomValueRow>;
  downtime: readonly DowntimeEvent[];
  actor: Actor | null;
  /** Who accepts: the request's `triaged_by`. */
  personId: string | null;
  /** Physical time: the request's `triaged_at`. */
  now: number;
}

/** The writes of one Accept, in the order the authority needs them (the work order first). */
export function acceptRequestWrites(c: AcceptRequestInput): LocalWrite[] {
  const { request: req, workOrderId: woId, input } = c;
  const siteId = fieldString(req, "site_id") ?? "";
  const description = fieldString(req, "description");
  const payload: Payload = {
    site_id: siteId,
    title: fieldString(req, "title") ?? "",
    type: "corrective",
    status: "open",
    priority: input.priority,
    source_request_id: req.entity_id,
  };
  if (description) payload.description = description;
  const assetId = fieldString(req, "asset_id");
  if (assetId) payload.asset_id = assetId;
  if (input.assigneeId) payload.assignee_id = input.assigneeId;
  if (input.dueAt !== null) payload.due_at = input.dueAt;
  // Contracts §107.5: a follow-up's work order becomes the new one's «from» (§45, §97 Links).
  const followUpOf = fieldString(req, "source_work_order_id");
  if (followUpOf) payload.source_work_order_id = followUpOf;
  // Contracts §65.3: the request's category goes with it (a removed one stays behind).
  if (c.liveCategoryId) payload.category_id = c.liveCategoryId;
  return [
    { entity: "work_order", entity_id: woId, kind: "create", payload },
    // Contracts §65.2: the values into the work order's fields of the same key and kind.
    ...copyToWorkOrder(c.customDefs, c.requestValues, { id: woId, site_id: siteId }),
    {
      entity: "request",
      entity_id: req.entity_id,
      kind: "update",
      payload: {
        status: "accepted",
        work_order_id: woId,
        triaged_by: c.personId,
        triaged_at: c.now,
      },
    },
    ...acceptPatches(c.downtime, c.actor, req.entity_id, woId).map(
      (p): LocalWrite => ({
        entity: "downtime_event",
        entity_id: p.id,
        kind: "update",
        payload: { ...p.patch },
      }),
    ),
  ];
}
