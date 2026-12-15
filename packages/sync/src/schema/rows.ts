// Bridges between sync state / ops and the row-based matrix of @lkup/schema (plan 4.1, 5.11).

import { type Actor, knownSiteSwitches, type ReadContext, type Row } from "@lkup/schema";
import { entityFields, type Op } from "../op.ts";
import type { ActorCtx, StateLookup, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";

/** `ActorCtx` of the sync core as the `Actor` the matrix expects. */
export function toActor(actor: ActorCtx): Actor {
  const base: Actor = actor.site_roles
    ? {
        person_id: actor.actor_id,
        role: actor.role,
        site_ids: actor.site_ids,
        site_roles: actor.site_roles,
      }
    : { person_id: actor.actor_id, role: actor.role, site_ids: actor.site_ids };
  // Contracts §99.3: a contractor's link stays confined to its work order; §107.2: a survey
  // link answers only its own request.
  const confined =
    actor.confined_to === undefined ? base : { ...base, confined_to: actor.confined_to };
  const surveyed =
    actor.survey_of === undefined ? confined : { ...confined, survey_of: actor.survey_of };
  // Contracts §118.3: the switches a custom role takes away, known keys only, left out when no site
  // has one — every actor of before stays deep-equal.
  const switches = knownSiteSwitches(actor.site_switches);
  return switches ? { ...surveyed, site_switches: switches } : surveyed;
}

/** A state as the row `canRead` / `canWrite` expect: `id` plus the fields (rows carry by/at). */
export function rowOf(state: EntityState): Row {
  return { id: state.entity_id, ...state.fields };
}

/** The row a create / append / retract op produces: `id` = `entity_id`, op metadata stripped. */
export function payloadRow(op: Op): Row {
  return { id: op.entity_id, ...entityFields(op.payload) };
}

/** The patch of an update: the payload without op metadata. */
export function patchOf(op: Op): Row {
  return entityFields(op.payload);
}

/** Sites of a person's non-deleted memberships, from state. */
export function personSites(personId: string, scan: StateScan): string[] {
  const sites: string[] = [];
  for (const m of scan("membership")) {
    if (m.cls !== "editable") continue;
    const f = m.fields;
    if (f.person_id !== personId || f.deleted_at != null) continue;
    if (typeof f.site_id === "string" && !sites.includes(f.site_id)) sites.push(f.site_id);
  }
  return sites;
}

/** The matrix's `ReadContext` over the authority's state: parents by lookup, sites by scan. */
export function readContext(lookup: StateLookup, scan: StateScan): ReadContext {
  return {
    parent: (entity, id) => {
      const state = lookup(entity, id);
      return state ? rowOf(state) : undefined;
    },
    personSites: (personId) => personSites(personId, scan),
  };
}
