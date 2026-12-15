// The reserved id (review of contracts §115, finding 1). `SYSTEM_ACTOR_ID` is the actor of the
// instance's own ops: the authority answers for it with an admin over every live site and
// `serverPolicies().writeCheck` and the e-records invariants let it past. It has no person row, and
// must never get one — a record under that id (a `person` above all) would let whatever binds "a
// person" to a request (an API token, an invite, a session) act as the instance. Nothing in the
// server makes a record under it (it only appears as an `actor_id`, `by` or `created_by`), so the
// refusal is unconditional: whoever sends it, instance included.

import { SYSTEM_ACTOR_ID } from "@lkup/schema";
import type { Invariant } from "../policy.ts";

/** The reason: a create, append or retract whose `entity_id` is `SYSTEM_ACTOR_ID`. */
export const RESERVED_ENTITY_ID = "entity_id_reserved";

/**
 * Global (registered for every synced entity before its own invariants): refuses any op that
 * makes a record under the reserved id. An update or a delete names a record that exists, and none
 * can exist under it.
 */
export const reservedIdInvariant: Invariant = ({ op }) =>
  op.entity_id === SYSTEM_ACTOR_ID &&
  (op.kind === "create" || op.kind === "append" || op.kind === "retract")
    ? RESERVED_ENTITY_ID
    : null;
