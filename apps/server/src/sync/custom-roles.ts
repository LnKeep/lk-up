// The audit of custom roles (contracts §118.11), written from the authority's `onAccepted` — never
// for a replay or a recovery, and muted while the demo plant is imported (`holdSideEffects`), like
// the notifier. Three kinds, `who` = the op's actor and `node` its node:
//   - `custom_role_saved { custom_role_id, name, base_role, switches }` — a create or an update;
//   - `custom_role_removed { custom_role_id, name }` — a delete;
//   - `role_assigned { membership_id, person_id, site_id, role, custom_role_id }` — a membership op
//     that names `role` or `custom_role_id` (the built-in role or a custom one).
// The detail is read from the record after the op, so an update that names only `switches` still
// says which role it is. Never a secret: ids and the role's own words. The server's own ops (instance-
// signed: the first admin, Add person, a pair approval) are not audited here — those routes audit
// themselves (`person_created`, `pair_approved`), and a «role assigned» beside each would be noise.

import { SYSTEM_ACTOR_ID } from "@lkup/schema";
import type { AcceptedOp, EntityState } from "@lkup/sync";
import type { AuditInput } from "./audit.ts";

export interface RoleAuditOptions {
  state: () => { get(entity: string, id: string): EntityState | undefined };
  audit: (input: AuditInput) => void;
}

export class RoleAudit {
  private muted = false;

  constructor(private readonly opts: RoleAuditOptions) {}

  mute(on: boolean): void {
    this.muted = on;
  }

  onAccepted(op: AcceptedOp): void {
    if (this.muted || op.actor_id === SYSTEM_ACTOR_ID) return;
    if (op.entity !== "custom_role" && op.entity !== "membership") return;
    const state = this.opts.state().get(op.entity, op.entity_id);
    if (state?.cls !== "editable") return;
    const f = state.fields;
    const base = { who: op.actor_id, node: op.node_id };
    if (op.entity === "custom_role") {
      if (op.kind === "delete") {
        this.opts.audit({
          ...base,
          what: "custom_role_removed",
          detail: { custom_role_id: op.entity_id, name: f.name ?? null },
        });
      } else if (op.kind === "create" || op.kind === "update") {
        this.opts.audit({
          ...base,
          what: "custom_role_saved",
          detail: {
            custom_role_id: op.entity_id,
            name: f.name ?? null,
            base_role: f.base_role ?? null,
            switches: Array.isArray(f.switches) ? f.switches : [],
          },
        });
      }
      return;
    }
    if (op.kind !== "create" && op.kind !== "update") return;
    if (!("role" in op.payload) && !("custom_role_id" in op.payload)) return;
    this.opts.audit({
      ...base,
      what: "role_assigned",
      detail: {
        membership_id: op.entity_id,
        person_id: f.person_id ?? null,
        site_id: f.site_id ?? null,
        role: f.role ?? null,
        custom_role_id: f.custom_role_id ?? null,
      },
    });
  }
}
