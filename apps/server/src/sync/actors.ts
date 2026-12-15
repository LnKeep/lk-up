// ActorCtx upkeep (contracts §1): a person's `role` and `site_ids` come from their memberships in
// state through `actorFromMemberships` of the @lkup/sync adapter. The server re-derives them after
// every accepted `membership` op (and a `custom_role` op, for the people who hold the role: contracts
// §118.11), on every op while replaying (the authority's `onAccepted` is
// silent during recovery and never runs for `loadLog`), and for everyone at start. The system
// actor (instance-signed ops) is an admin over every live site.

import {
  type ActorCtx,
  type Authority,
  actorFromMemberships,
  type EntityStore,
  exMemberActor,
} from "@lkup/sync";
import { SYSTEM_ACTOR_ID } from "./policies.ts";

/** Every site id that is not soft-deleted. */
export function liveSiteIds(store: EntityStore): string[] {
  const out: string[] = [];
  for (const state of store.editable.values()) {
    if (state.entity === "site" && !state.fields.deleted_at) out.push(state.entity_id);
  }
  return out;
}

export function systemActor(store: EntityStore): ActorCtx {
  return { actor_id: SYSTEM_ACTOR_ID, role: "admin", site_ids: liveSiteIds(store) };
}

/**
 * Re-derives one person's actor. A person left without a membership keeps their last role and
 * loses every site (the adapter's rule): they can still sync and receive the `forget`s. With no
 * previous actor (a fresh registry after a start or a restore) the registry takes the highest role
 * among their deleted memberships (`exMemberActor`, contracts §127.2), so their devices still pull
 * and are told to forget; a person who never had a membership has none, nor has a removed one.
 */
export function syncPersonActor(authority: Authority, personId: string): ActorCtx | null {
  const derived = actorFromMemberships(personId, authority.store.scan);
  if (derived) {
    authority.setActor(derived);
    return derived;
  }
  const previous = authority.getActor(personId);
  if (previous) {
    authority.setActor({ ...previous, site_ids: [], site_roles: {} });
    return null;
  }
  const ex = exMemberActor(personId, authority.store.scan, (e, id) => authority.store.get(e, id));
  if (ex) authority.setActor(ex);
  return null;
}

/** Re-derives every actor (server start, restore). */
export function syncAllActors(authority: Authority): void {
  authority.setActor(systemActor(authority.store));
  const people = new Set<string>();
  for (const state of authority.store.editable.values()) {
    if (state.entity === "membership" && typeof state.fields.person_id === "string") {
      people.add(state.fields.person_id);
    }
  }
  for (const personId of people) syncPersonActor(authority, personId);
}

/** The people with a live membership that names the custom role (contracts §118.11). */
export function peopleHolding(authority: Authority, customRoleId: string): string[] {
  const people = new Set<string>();
  for (const m of authority.store.scan("membership")) {
    const f = m.cls === "editable" ? m.fields : undefined;
    if (
      f?.custom_role_id === customRoleId &&
      f.deleted_at == null &&
      typeof f.person_id === "string"
    )
      people.add(f.person_id);
  }
  return [...people];
}

/** After an accepted op: which actors may have changed. */
export function syncActorsAfter(
  authority: Authority,
  op: { entity: string; entity_id: string; payload: Record<string, unknown> },
): void {
  switch (op.entity) {
    case "membership": {
      const state = authority.store.get("membership", op.entity_id);
      const personId = state?.cls === "editable" ? state.fields.person_id : op.payload.person_id;
      if (typeof personId === "string") syncPersonActor(authority, personId);
      break;
    }
    case "site":
      authority.setActor(systemActor(authority.store));
      break;
    case "custom_role":
      // Contracts §118.11: everyone who holds the role gets the switches it has now.
      for (const personId of peopleHolding(authority, op.entity_id)) {
        syncPersonActor(authority, personId);
      }
      break;
    default:
      break;
  }
}
