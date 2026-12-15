// Actor context from state (docs/PHASE1_CONTRACTS.md §1): `role` = the highest role among the
// person's non-deleted memberships, `site_ids` = their sites, `site_roles` = the role at each
// site (§68.2; the highest one should two live memberships name the same site), `site_switches` =
// the capabilities the custom roles of those memberships take away, by site (§118.3, derived by
// `siteSwitchesOf`, the function the device uses too; left out when no site has one). The server
// re-derives it after every accepted `membership` op, and after a `custom_role` op for the people
// who hold that role; tests do the same through `membershipActorHook`.

import { ROLES, type Role, siteSwitchesOf } from "@lkup/schema";
import type { AuthorityHooks } from "../authority.ts";
import type { ActorCtx, StateLookup, StateScan } from "../policy.ts";

/** `ActorCtx` of a person from their memberships in state; null when they have none. */
export function actorFromMemberships(personId: string, scan: StateScan): ActorCtx | null {
  let best = -1;
  const sites: string[] = [];
  const siteRoles: Record<string, Role> = {};
  const held: Array<Readonly<Record<string, unknown>>> = [];
  for (const m of scan("membership")) {
    if (m.cls !== "editable") continue;
    const f = m.fields;
    if (f.person_id !== personId || f.deleted_at != null) continue;
    held.push(f);
    const rank = ROLES.indexOf(f.role as Role);
    if (rank > best) best = rank;
    if (typeof f.site_id !== "string") continue;
    if (!sites.includes(f.site_id)) sites.push(f.site_id);
    const known = Object.hasOwn(siteRoles, f.site_id) ? siteRoles[f.site_id] : undefined;
    if (rank >= 0 && (known === undefined || rank > ROLES.indexOf(known))) {
      siteRoles[f.site_id] = f.role as Role;
    }
  }
  const role = ROLES[best];
  if (!role) return null;
  const actor: ActorCtx = {
    actor_id: personId,
    role,
    site_ids: sites.sort(),
    site_roles: siteRoles,
  };
  const switches = switchesOf(personId, held, scan);
  return switches ? { ...actor, site_switches: switches } : actor;
}

/**
 * The actor of a person whose memberships are all deleted (contracts §127.2): the highest role
 * among their membership rows, no sites. Null for a person who never had a row, and for one with a
 * live membership, and for a removed person (a soft-deleted `person` row, when `lookup` is given):
 * their sessions are refused (§127.4), nothing pulls for them. The matrix gives
 * such an actor their own person row and nothing else (§127.1) and refuses every write (§118.3),
 * so the role decides nothing; the actor exists so the person's devices still pull and are told
 * to forget what they may no longer see, also with a fresh registry after a start or a restore.
 */
export function exMemberActor(
  personId: string,
  scan: StateScan,
  lookup?: StateLookup,
): ActorCtx | null {
  const row = lookup?.("person", personId);
  if (row?.cls === "editable" && row.fields.deleted_at != null) return null;
  let best = -1;
  for (const m of scan("membership")) {
    if (m.cls !== "editable" || m.fields.person_id !== personId) continue;
    // A live membership makes them a member, not an ex-member: `actorFromMemberships` answers.
    if (m.fields.deleted_at == null) return null;
    const rank = ROLES.indexOf(m.fields.role as Role);
    if (rank > best) best = rank;
  }
  const role = ROLES[best];
  return role ? { actor_id: personId, role, site_ids: [], site_roles: {} } : null;
}

/**
 * The person's switches by site (contracts §118.3), or undefined when none is off. The custom
 * roles are scanned only when a membership names one — most people hold none.
 */
function switchesOf(
  personId: string,
  held: ReadonlyArray<Readonly<Record<string, unknown>>>,
  scan: StateScan,
): Record<string, string[]> | undefined {
  if (!held.some((f) => typeof f.custom_role_id === "string")) return undefined;
  const roles = new Map<string, Readonly<Record<string, unknown>>>();
  for (const s of scan("custom_role")) if (s.cls === "editable") roles.set(s.entity_id, s.fields);
  const switches = siteSwitchesOf(personId, held, (id) => roles.get(id));
  return Object.keys(switches).length > 0 ? switches : undefined;
}

/**
 * `AuthorityHooks.onAccepted` that keeps the actor registry in step with membership ops. A
 * person left without a membership keeps their last role and loses every site: they can still
 * sync and receive the `forget`s for what they may no longer see (with no previous actor, a fresh
 * registry, the highest role among their deleted rows: `exMemberActor`, contracts §127.2).
 */
export const membershipActorHook: NonNullable<AuthorityHooks["onAccepted"]> = (op, authority) => {
  // Contracts §118.11: a custom role's switches changed — everyone who holds it is re-derived.
  if (op.entity === "custom_role") {
    const people = new Set<string>();
    for (const m of authority.store.scan("membership")) {
      const f = m.cls === "editable" ? m.fields : undefined;
      if (
        f?.custom_role_id === op.entity_id &&
        f.deleted_at == null &&
        typeof f.person_id === "string"
      )
        people.add(f.person_id);
    }
    for (const personId of people) {
      const derived = actorFromMemberships(personId, authority.store.scan);
      if (derived) authority.setActor(derived);
    }
    return;
  }
  if (op.entity !== "membership") return;
  const personId = authority.store.get("membership", op.entity_id)?.fields.person_id;
  if (typeof personId !== "string") return;
  const derived = actorFromMemberships(personId, authority.store.scan);
  if (derived) {
    authority.setActor(derived);
    return;
  }
  const previous = authority.getActor(personId);
  if (previous) {
    authority.setActor({ ...previous, site_ids: [], site_roles: {} });
    return;
  }
  const ex = exMemberActor(personId, authority.store.scan, (e, id) => authority.store.get(e, id));
  if (ex) authority.setActor(ex);
};
