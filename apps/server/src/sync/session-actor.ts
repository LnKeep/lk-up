// The matrix's `Actor` for a session or a sync actor (contracts §68.2): the highest role, the
// sites and the role at each site. Every server route that asks `canRead` / `roleAt` builds the
// actor here, so none of them drops the per-site roles.

import { type Actor, knownSiteSwitches } from "@lkup/schema";
import type { ActorCtx } from "@lkup/sync";
import type { SessionCtx } from "./runtime.ts";

/** The session as the matrix sees it; null without a role (no membership any more). */
export function sessionActor(session: SessionCtx): Actor | null {
  if (session.role === null) return null;
  const actor: Actor = {
    person_id: session.person_id,
    role: session.role,
    site_ids: session.site_ids,
    site_roles: session.site_roles,
  };
  // Contracts §118.3: the switches the person's custom roles take away (left out when none).
  const switches = knownSiteSwitches(session.site_switches);
  return switches ? { ...actor, site_switches: switches } : actor;
}

/** A sync actor (`ActorCtx`) as the matrix's `Actor`. */
export function matrixActor(actor: ActorCtx): Actor {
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
  // Contracts §118.3: the switches a custom role takes away (left out when none).
  const switches = knownSiteSwitches(actor.site_switches);
  return switches ? { ...surveyed, site_switches: switches } : surveyed;
}
