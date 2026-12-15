// The policy registry the emulated nodes merge with: the real one from `@lkup/sync`'s adapter
// over `@lkup/schema` (contracts §1) — entity classes, `lwwFields`, payload schemas, numbering.
// The client only needs `kind` and `schema_v` from it, but sharing the server's registry keeps
// the replica honest about which entities and op kinds exist.

import { type PolicyRegistry, schemaRegistry } from "@lkup/sync";

export function clientPolicies(): PolicyRegistry {
  return schemaRegistry();
}
