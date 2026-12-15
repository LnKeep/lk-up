// Reading the local replica from React (plan 5.10; contracts §3). The hooks take the node's
// *view* — the server-confirmed replica with this person's pending ops applied on top — so a
// change written a moment ago shows at once, offline too; `{ confirmed: true }` reads the
// replica alone. Everything is recomputed on the provider's `version`, which bumps after every
// local write and every sync round. Contracts §57: the node builds one view per change of the
// replica or of the outbox and every hook reads that same object, so a bump that changed nothing
// keeps every memo, and a change costs one view in O(pending ops), not one clone per hook.

import {
  type Actor,
  ROLES,
  type Role,
  readsLikeTechnician,
  roleAt,
  siteRoleGroups,
  siteSwitchesOf,
} from "@lkup/schema";
import type { EditableState, EntityState, ReadableStore } from "@lkup/sync";
import { useMemo } from "react";
import { useSync } from "./context.tsx";

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/** The higher of two roles in `ROLES` order (viewer < operator < technician < manager < admin). */
export function higherRole(a: Role | null, b: Role): Role {
  return a === null || ROLES.indexOf(b) > ROLES.indexOf(a) ? b : a;
}

/** Editable states that are not soft-deleted. */
export function liveEditable(states: Iterable<EntityState>): EditableState[] {
  const out: EditableState[] = [];
  for (const state of states) {
    if (state.cls === "editable" && !state.fields.deleted_at) out.push(state);
  }
  return out;
}

/** A string field of a state, or null when missing / not a string. */
export function fieldString(state: EntityState | undefined, key: string): string | null {
  const value = state?.fields[key];
  return typeof value === "string" ? value : null;
}

export interface ReplicaOptions {
  /** Read the server-confirmed replica only, without this person's pending ops. */
  confirmed?: boolean;
}

/**
 * The current store to read from: the node's view (or its confirmed replica), the same object
 * for every hook until the replica or the outbox changes. Read-only: never write into a record.
 */
export function useStore(options: ReplicaOptions = {}): ReadableStore | null {
  const { node, version } = useSync();
  const confirmed = options.confirmed === true;
  return useMemo(
    () => ({
      version,
      store: node === null ? null : confirmed ? node.node.confirmedView() : node.view(),
    }),
    [node, version, confirmed],
  ).store;
}

/** Every state of `entity` (soft-deleted ones included). */
export function useReplica(entity: string, options: ReplicaOptions = {}): EntityState[] {
  const store = useStore(options);
  return useMemo(() => (store ? [...store.scan(entity)] : []), [store, entity]);
}

/** Live (not soft-deleted) editable states of `entity`. */
export function useLive(entity: string, options: ReplicaOptions = {}): EditableState[] {
  const states = useReplica(entity, options);
  return useMemo(() => liveEditable(states), [states]);
}

/** One editable state by id from the view, or undefined. */
export function useRecord(entity: string, id: string | undefined): EditableState | undefined {
  const store = useStore();
  if (!store || !id) return undefined;
  const state = store.get(entity, id);
  return state?.cls === "editable" ? state : undefined;
}

/**
 * The signed-in person's highest role from their live memberships in the view, or null while
 * nothing is known (before the first bootstrap, or a person without any membership).
 */
export function useRole(): Role | null {
  const { personId } = useSync();
  const memberships = useLive("membership");
  return useMemo(() => {
    let role: Role | null = null;
    for (const m of memberships) {
      if (m.fields.person_id === personId && isRole(m.fields.role)) {
        role = higherRole(role, m.fields.role);
      }
    }
    return role;
  }, [memberships, personId]);
}

/**
 * The permission matrix's actor of a person from the view's live memberships and custom roles
 * (contracts §68.2, §118.6): the highest role, the sites those cover, the role at each site, and
 * the switches the custom roles of those memberships turn off (`site_switches`, derived by the same
 * `siteSwitchesOf` the server uses; left out when none). Pure: `customRole` is the view's
 * `custom_role` by id, deleted ones included (a deleted role still takes away). Null while the person
 * has no membership.
 */
export function actorFromReplica(
  personId: string,
  memberships: Iterable<EditableState>,
  customRole: (id: string) => Readonly<Record<string, unknown>> | undefined,
): Actor | null {
  let role: Role | null = null;
  const sites: string[] = [];
  const siteRoles: Record<string, Role> = {};
  const held: Array<Readonly<Record<string, unknown>>> = [];
  for (const m of memberships) {
    if (m.fields.person_id !== personId || !isRole(m.fields.role)) continue;
    held.push(m.fields);
    role = higherRole(role, m.fields.role);
    const site = m.fields.site_id;
    if (typeof site !== "string") continue;
    if (!sites.includes(site)) sites.push(site);
    siteRoles[site] = higherRole(siteRoles[site] ?? null, m.fields.role);
  }
  if (role === null) return null;
  const actor: Actor = { person_id: personId, role, site_ids: sites, site_roles: siteRoles };
  const switches = siteSwitchesOf(personId, held, customRole);
  return Object.keys(switches).length > 0 ? { ...actor, site_switches: switches } : actor;
}

/**
 * The signed-in person as the permission matrix sees them (`Actor` of `@lkup/schema`): the
 * highest role of their live memberships, the sites those cover, the role at each site
 * (contracts §68.2) and the switches of their custom roles (contracts §118.6). Null while unknown.
 * The UI asks `canWrite` with it, so buttons mirror what the server will accept (plan 4.1, 5.11).
 */
export function useActor(): Actor | null {
  const { personId } = useSync();
  const memberships = useLive("membership");
  const customRoles = useReplica("custom_role");
  return useMemo(() => {
    if (!personId) return null;
    const byId = new Map<string, Readonly<Record<string, unknown>>>();
    for (const state of customRoles)
      if (state.cls === "editable") byId.set(state.entity_id, state.fields);
    return actorFromReplica(personId, memberships, (id) => byId.get(id));
  }, [memberships, customRoles, personId]);
}

/**
 * Whether the signed-in person has no site left (contracts §127.3): the view holds their own
 * `person` row — the one thing the matrix lets such a person read (§127.1) — and no live
 * membership of theirs. The own row is the positive signal: an empty view (a bootstrap in
 * flight, a cleared replica) never says so, so the screen cannot flash while the first sync lands.
 */
export function useNoSiteAccess(): boolean {
  const { personId } = useSync();
  const actor = useActor();
  const own = useRecord("person", personId ?? undefined);
  return personId !== null && own !== undefined && actor === null;
}

/**
 * The signed-in person's role at one site (contracts §68.2): null outside their sites (and while
 * unknown); an admin is admin at every site of theirs. Record pages and forms decide by it, the
 * navigation by the highest role (`useRole`).
 */
export function useRoleAt(siteId: string | null | undefined): Role | null {
  const actor = useActor();
  return actor && siteId ? roleAt(actor, siteId) : null;
}

/**
 * Whether the signed-in person reads a site's records like a technician at some site of theirs
 * (contracts §68: technicians and up, and viewers — not an operator everywhere); null while
 * unknown. The screens of work orders, PM, procedures, the calendar and parts open on it.
 */
export function useReadsSomewhere(): boolean | null {
  const actor = useActor();
  if (!actor) return null;
  return siteRoleGroups(actor).some((g) => readsLikeTechnician(g.role));
}

/** Whether the signed-in person is a viewer at every site of theirs (contracts §68.1). */
export function useViewOnly(): boolean {
  const actor = useActor();
  return (
    actor !== null &&
    actor.site_ids.length > 0 &&
    actor.site_ids.every((s) => roleAt(actor, s) === "viewer")
  );
}

/** `entity/entity_id` of every record this person has an op for in the outbox. */
export function usePendingKeys(): ReadonlySet<string> {
  const { node, version } = useSync();
  return useMemo(() => {
    const keys = new Set<string>();
    if (node) for (const op of node.pendingOps()) keys.add(`${op.entity}/${op.entity_id}`);
    return { version, keys };
  }, [node, version]).keys;
}
