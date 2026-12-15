// Read predicate from `canRead` of @lkup/schema (plan 5.11): applied per node on pull,
// bootstrap and the ws feed.

import { canRead, isSyncedEntity } from "@lkup/schema";
import type { ReadPredicate } from "../policy.ts";
import { readContext, rowOf, toActor } from "./rows.ts";

export const schemaReadPredicate: ReadPredicate = ({ actor, state, lookup, scan }) => {
  if (!isSyncedEntity(state.entity)) return false;
  return canRead(toActor(actor), state.entity, rowOf(state), readContext(lookup, scan));
};
