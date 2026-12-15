// People and memberships (contracts §127.6, §127.8), checked on the authority only (plan 5.2).
//
// - A membership keeps its person and its site (§127.6): an update that CHANGES `person_id` or
//   `site_id` is refused `membership_fixed`; one that repeats the current values passes. Both are
//   plain last-writer-wins fields, so a changed pair was judged on the op while the merge could keep
//   half of another writer's — a second live row of a pair reached the projection and stopped the
//   server. Fixed after create, the merged pair is exactly the current one. The UI never moves a
//   membership: it removes one and adds another.
// - A membership comes back at the same site (§127.6): "Remove from site" then "Add to site" writes
//   a new row for the pair the deleted one held. The projection's unique index covers live rows
//   only (migration `person_removal`), and this invariant refuses what that index would throw on —
//   a create after which two **live** memberships name one `(person_id, site_id)` is refused
//   `membership_exists`, so the server never meets two live rows of a pair. The authority is
//   serial: the check and the write cannot interleave.
// - Nobody removes themselves (§127.8): a `person` delete whose actor is the person is refused
//   `self_remove`. The web has hidden the button since it existed; with §127.4 the removal ends
//   every session of the person, so a hand-made op of an administrator on themselves would sign
//   them out for good.
// - Nobody takes their own last site or lowers their own role (§127.8, `self_membership`): the
//   other two cases the person page guards (it locks the person's own memberships). An
//   administrator without a membership reads nothing (§127.1) and writes nothing (§118.3), and the
//   plant can be left without one. The server's rule is the narrower half of the page's: the last
//   live membership may not be deleted by its own person, a role may not be lowered by its own
//   person, and neither may the row that holds their highest role be deleted while only lower rows
//   are left (a lower row added first would have made it two ops, review2 N2); another administrator
//   may do any of it. No last-admin guard (decision 9).
//
// The reasons hold no « may not »: an old phone words a refusal that holds it as a permission and
// shows «The server refused this change.» for the rest.

import { ROLES } from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant } from "../policy.ts";

export const MEMBERSHIP_EXISTS = "membership_exists: this person is already on that site";
export const SELF_REMOVE = "self_remove: you cannot remove yourself; another administrator can";
export const MEMBERSHIP_FIXED =
  "membership_fixed: a membership keeps its person and its site; remove it and add a new one";
export const SELF_MEMBERSHIP =
  "self_membership: you cannot take your own last site or lower your own role; another administrator can";

/**
 * A membership update that CHANGES `person_id` or `site_id` is refused `membership_fixed`; the same
 * value again passes. With the pair fixed after create, `{ ...current, ...fields }` is exactly the
 * merged pair, whichever writer wins a field.
 */
export const membershipFixedInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || current?.cls !== "editable") return null;
  const fields = entityFields(op.payload);
  for (const key of ["person_id", "site_id"] as const) {
    if (key in fields && (fields[key] ?? null) !== (current.fields[key] ?? null)) {
      return MEMBERSHIP_FIXED;
    }
  }
  return null;
};

/**
 * A membership create or update that would leave two live memberships of one person at one site is
 * refused `membership_exists`. A deleted record is never judged (a delete frees the pair); an
 * update that names neither the person nor the site changes no pair and passes.
 */
export const membershipSiteTakenInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (op.kind === "update" && !("person_id" in fields) && !("site_id" in fields)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  if (typeof record.person_id !== "string" || typeof record.site_id !== "string") return null;
  for (const m of scan("membership")) {
    if (m.cls !== "editable" || m.entity_id === op.entity_id) continue;
    if (m.fields.deleted_at != null) continue;
    if (m.fields.person_id === record.person_id && m.fields.site_id === record.site_id) {
      return MEMBERSHIP_EXISTS;
    }
  }
  return null;
};

/** A `person` delete signed by the person themselves is refused `self_remove`. */
export const personSelfRemoveInvariant: Invariant = ({ op }) =>
  op.kind === "delete" && op.actor_id === op.entity_id ? SELF_REMOVE : null;

/**
 * A person's own op on their own membership (the op's actor is the membership's person): deleting
 * their last live membership, deleting the row that holds their highest role while only lower rows
 * are left (review2 N2: the two-op demotion, a lower row added and the higher one deleted), or
 * lowering the role, is refused `self_membership`. Deleting one of several rows that leaves a role
 * as high, repeating or raising the role, a create (it only adds), and every op of another actor
 * (the instance included) pass. An update that sets `deleted_at` is a delete.
 */
export const membershipSelfInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind === "create") return null;
  if (current?.cls !== "editable" || current.fields.deleted_at != null) return null;
  const person = current.fields.person_id;
  if (typeof person !== "string" || person !== op.actor_id) return null;
  const fields = entityFields(op.payload);
  if (op.kind === "delete" || fields.deleted_at != null) {
    // The row goes; what is left must hold a role as high as the row's (review2 N2): deleting the
    // row that holds the highest role, with only lower rows left, lowers it as surely as an update.
    // No row left at all is the last-membership case.
    const gone = ROLES.indexOf(current.fields.role as never);
    for (const m of scan("membership")) {
      if (m.cls !== "editable" || m.entity_id === op.entity_id) continue;
      if (m.fields.person_id !== person || m.fields.deleted_at != null) continue;
      if (ROLES.indexOf(m.fields.role as never) >= gone) return null;
    }
    return SELF_MEMBERSHIP;
  }
  if (
    "role" in fields &&
    ROLES.indexOf(fields.role as never) < ROLES.indexOf(current.fields.role as never)
  ) {
    return SELF_MEMBERSHIP;
  }
  return null;
};
