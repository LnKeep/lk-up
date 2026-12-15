// Policies injected into the authority (plan 4.1, 5.2, 5.11): the real matrix from `@lkup/schema`
// through the adapter in `@lkup/sync` (`packages/sync/src/schema/`): entity classes and
// `lwwFields` from `TABLES`, Zod payload validation, numbering, foreign-key and status-machine
// invariants, `canWrite` / `canRead`. The server adds one rule on top: its own instance-signed ops
// (first-run seed, admin endpoints) bypass the write matrix, because the server signed them itself
// and the matrix has no rule for creating the org or the first admin.

import { SYSTEM_ACTOR_ID } from "@lkup/schema";
import {
  type PolicyRegistry,
  type ReadPredicate,
  schemaReadPredicate,
  schemaRegistry,
  schemaWriteCheck,
  type WriteCheck,
} from "@lkup/sync";

/** Actor of instance-signed ops (first-run seed, admin endpoints): a valid ULID, not a person row. */
export { SYSTEM_ACTOR_ID };

export interface ServerPolicies {
  policies: PolicyRegistry;
  writeCheck: WriteCheck;
  readPredicate: ReadPredicate;
}

function basePolicies(): ServerPolicies {
  return {
    policies: schemaRegistry(),
    writeCheck: schemaWriteCheck,
    readPredicate: schemaReadPredicate,
  };
}

/** The policy set the server runtime is built with. */
export function serverPolicies(): ServerPolicies {
  const base = basePolicies();
  return {
    policies: base.policies,
    writeCheck: (ctx) => (ctx.actor.actor_id === SYSTEM_ACTOR_ID ? null : base.writeCheck(ctx)),
    readPredicate: base.readPredicate,
  };
}
