// Free tasks, and **Take it** (contracts §168). A mechanic takes a work order nobody holds with one
// update, `{ assignee_id: <self>, _take: "free" }`, and nothing else. `assignee_id` is plain LWW, so
// two people who take at once would leave the later stamp's name and the earlier person would never
// hear; the marker makes the update conditional on the state it lands on: the authority refuses it
// (`already_taken`) when the work order's assignee is another person, whatever the stamps say. Free,
// or already the author's (a retry, a second device), it is accepted. The first op in the server's
// order wins. An update without the marker — the Edit form, a bulk assign, a manager's reassignment,
// an automation — stays LWW: a deliberate reassignment overrides, a Take does not.
//
// **Take and start** puts the same marker on the Start's status update, so a Take that was refused
// refuses its Start too: nobody starts a work order they did not get. The marker is a `_`-prefixed
// payload key (`isMetaKey`): signed with the op, stripped before the schema, the matrix and the
// merge, and ignored by a server that does not know it (which then takes it as a plain assignment).

import type { LocalWrite } from "../client.ts";
import type { Invariant } from "../policy.ts";

/** The op metadata key that marks the ops of a Take. */
export const TAKE_KEY = "_take";
/** Its value for a task taken from the free list. */
export const TAKE_FREE = "free";

/** The authority's reason for a marked update on a work order another person already holds. */
export const ALREADY_TAKEN = "already_taken";

/** The Take of a work order: the person becomes its assignee, and nothing else changes. */
export function takeWrite(workOrderId: string, personId: string): LocalWrite {
  return {
    entity: "work_order",
    entity_id: workOrderId,
    kind: "update",
    payload: { assignee_id: personId, [TAKE_KEY]: TAKE_FREE },
  };
}

/**
 * A marked update lands only on a work order nobody else holds (authority). The record is judged as
 * the ops before this one left it; a missing work order is the generic `not_found`'s.
 */
export const woTakeInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || !(TAKE_KEY in op.payload)) return null;
  if (current?.cls !== "editable") return null;
  const holder = current.fields.assignee_id;
  return typeof holder === "string" && holder !== op.actor_id ? ALREADY_TAKEN : null;
};
