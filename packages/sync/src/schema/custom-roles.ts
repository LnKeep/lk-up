// Custom role invariants (contracts §118.1), checked on the authority only (plan 5.2). A custom role
// is a base role minus switches; the matrix applies the switches (`takeAway` in @lkup/schema), these
// invariants keep the data coherent so that it can:
//   - a membership that names a custom role names a live one built on the membership's own role,
//     never `admin` (`custom_role_deleted`, `custom_role_mismatch`; a missing role is the foreign
//     key's `fk_missing`, a create naming a deleted one its `parent_deleted: custom_role`);
//   - a custom role's name is unique among the live ones, in any case (`custom_role_name_taken`);
//   - its switches are applicable to its base and the implications hold, the first offending key
//     in catalog order named (`custom_role_switches: <key>`);
//   - its base never changes (`custom_role_base_fixed`; the same value again passes);
//   - a role in use is not deleted (`delete_in_use: membership`, in `deleteBlockers`);
//   - an update that names `switches` says which value it saw and that is the value the role holds
//     now (`stale_write: switches`): the field is one LWW value, so a save from a view that is
//     behind would turn back on what another admin took away.
// The membership policy's `strictFields` (`role`, `custom_role_id`) make the *after* state exact: a
// write that would lose LWW on either is `stale_write: <field>` instead of being accepted and then
// ignored, so the base-role check below judges what the record really holds. The custom role policy
// has `strictFields: ["switches"]` for the same, and the base check above for the case `strictFields`
// cannot see (the stamp of a later op that did not see the current value is greater, and wins).

import { closedSwitches, isRoleSwitch, ROLE_SWITCHES, type Role } from "@lkup/schema";
import { baseOf } from "../merge.ts";
import { entityFields } from "../op.ts";
import type { Invariant, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";

type Fields = Readonly<Record<string, unknown>>;

export const CUSTOM_ROLE_DELETED = "custom_role_deleted";
export const CUSTOM_ROLE_MISMATCH =
  "custom_role_mismatch: a membership with a custom role keeps the custom role's base role; choose the role again";
export const CUSTOM_ROLE_NAME_TAKEN = "custom_role_name_taken";
export const CUSTOM_ROLE_BASE_FIXED = "custom_role_base_fixed";
/** A `switches` write made from a view that is not the role's current value (contracts §118.1, review M1). */
export const CUSTOM_ROLE_STALE_SWITCHES = "stale_write: switches";
/** The prefix of `custom_role_switches: <key>`. */
export const CUSTOM_ROLE_SWITCHES = "custom_role_switches";

/** How two custom role names compare: trimmed, any case. */
export function customRoleNameKey(name: unknown): string | null {
  return typeof name === "string" && name.trim() !== "" ? name.trim().toLowerCase() : null;
}

/** Whether a live custom role other than `exceptId` holds `name`. A soft-deleted role frees its name. */
export function customRoleNameTaken(scan: StateScan, name: unknown, exceptId: string): boolean {
  const key = customRoleNameKey(name);
  if (key === null) return false;
  for (const s of scan("custom_role")) {
    if (s.cls !== "editable" || s.entity_id === exceptId || s.fields.deleted_at != null) continue;
    if (customRoleNameKey(s.fields.name) === key) return true;
  }
  return false;
}

/**
 * The first key (catalog order) that makes `switches` invalid for `base`: one that does not apply to
 * the base, or one an off key implies that is not off itself. Null when the list is coherent. (A key
 * the catalog does not know never reaches here — the payload schema refuses it — but is named first.)
 */
export function offendingSwitch(base: unknown, switches: unknown): string | null {
  const list = Array.isArray(switches) ? switches : [];
  const stranger = list.find((k) => !isRoleSwitch(k));
  if (stranger !== undefined) return String(stranger);
  const have = new Set<unknown>(list);
  const closed = new Set<unknown>(closedSwitches(base as Role, list));
  return ROLE_SWITCHES.find((k) => have.has(k) !== closed.has(k)) ?? null;
}

const fieldsOf = (current: EntityState | undefined): Fields =>
  current?.cls === "editable" ? current.fields : {};

/**
 * A `membership` create or update: a non-null `custom_role_id` after the op names a live custom role
 * (`custom_role_deleted`) whose base role equals the membership's `role` after the op, `admin` never
 * matching (`custom_role_mismatch`). *After* is the record's fields with the op's over them;
 * `strictFields` on the policy keep that exact. A soft-deleted membership is left alone.
 */
export const membershipCustomRoleInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const after: Fields = { ...fieldsOf(current), ...entityFields(op.payload) };
  if (after.deleted_at != null) return null;
  const roleId = after.custom_role_id;
  if (roleId == null) return null;
  if (typeof roleId !== "string") return CUSTOM_ROLE_DELETED;
  const custom = lookup("custom_role", roleId);
  if (custom?.cls !== "editable" || custom.fields.deleted_at != null) return CUSTOM_ROLE_DELETED;
  if (after.role === "admin" || custom.fields.base_role !== after.role) return CUSTOM_ROLE_MISMATCH;
  return null;
};

/**
 * A `custom_role` update that names `switches` carries `_base.switches`, the op_id of the value it saw
 * (what `localWrite` adds to every update), and it is the clock of the value the role holds now;
 * otherwise `stale_write: switches` (the card words it «This role was changed on another device.
 * Reload and try again.»). An op that does not say what it saw is as stale as one that saw another
 * value. A rename that does not name `switches` is not judged.
 */
export const customRoleStaleSwitchesInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || current?.cls !== "editable" || !("switches" in op.payload)) {
    return null;
  }
  const seen = baseOf(op)?.switches ?? null;
  const now = current._clocks.switches?.op_id ?? null;
  return seen === now ? null : CUSTOM_ROLE_STALE_SWITCHES;
};

/**
 * A `custom_role` create or update: a live name no other live role holds (`custom_role_name_taken`);
 * the switches after the op applicable to the base with the implications held
 * (`custom_role_switches: <first offending key in catalog order>`); on an update the base never
 * changes (`custom_role_base_fixed`).
 */
export const customRoleInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  const now = fieldsOf(current);
  if (
    op.kind === "update" &&
    "base_role" in fields &&
    (fields.base_role ?? null) !== (now.base_role ?? null)
  ) {
    return CUSTOM_ROLE_BASE_FIXED;
  }
  const after: Fields = { ...now, ...fields };
  if (after.deleted_at != null) return null;
  if (customRoleNameTaken(scan, after.name, op.entity_id)) return CUSTOM_ROLE_NAME_TAKEN;
  const bad = offendingSwitch(after.base_role, after.switches ?? []);
  return bad === null ? null : `${CUSTOM_ROLE_SWITCHES}: ${bad}`;
};
