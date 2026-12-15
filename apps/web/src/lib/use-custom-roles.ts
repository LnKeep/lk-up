// Custom roles as the web reads them (contracts §118): the `custom_role` rows of the replica —
// deleted ones too, a membership or an old refusal still names them — their switches as known
// catalog keys, who holds each, and the name check before the authority's `custom_role_name_taken`.

import {
  CUSTOM_ROLE_NAME_MAX,
  type CustomRoleBase,
  isRoleSwitch,
  knownSwitches,
  type RoleSwitch,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";

export interface CustomRoleRow {
  id: string;
  name: string;
  base_role: CustomRoleBase;
  description: string | null;
  /** The catalog keys turned off, in catalog order. */
  switches: RoleSwitch[];
  deleted: boolean;
  /**
   * The op_id of the value this device holds for each field: what an update says it saw (`_base`).
   * The authority refuses a `switches` write whose base is not the role's current value.
   */
  seen: Readonly<Record<string, string>>;
}

export interface CustomRoles {
  all: CustomRoleRow[];
  live: CustomRoleRow[];
  byId: ReadonlyMap<string, CustomRoleRow>;
}

const BASES: readonly string[] = ["viewer", "operator", "technician", "manager"];

export function toCustomRoleRow(s: EditableState): CustomRoleRow | null {
  const base = s.fields.base_role;
  if (typeof base !== "string" || !BASES.includes(base)) return null;
  return {
    id: s.entity_id,
    name: fieldString(s, "name") ?? "",
    base_role: base as CustomRoleBase,
    description: fieldString(s, "description"),
    switches: knownSwitches(s.fields.switches).filter(isRoleSwitch),
    deleted: s.fields.deleted_at != null,
    seen: Object.fromEntries(
      Object.entries(s._clocks).map(([field, clock]) => [field, clock.op_id]),
    ),
  };
}

/** The roles of `states`, by name. */
export function customRolesOf(states: readonly EditableState[]): CustomRoles {
  const all: CustomRoleRow[] = [];
  for (const s of states) {
    const row = toCustomRoleRow(s);
    if (row) all.push(row);
  }
  all.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
  return { all, live: all.filter((r) => !r.deleted), byId: new Map(all.map((r) => [r.id, r])) };
}

export function useCustomRoles(): CustomRoles {
  const states = useReplica("custom_role");
  return useMemo(
    () => customRolesOf(states.filter((s): s is EditableState => s.cls === "editable")),
    [states],
  );
}

export type RoleNameProblem = "empty" | "too_long" | "taken";

/** The name check before the authority's: trimmed, 1–60, unique among live roles in any case. */
export function roleNameProblem(
  name: string,
  roles: readonly CustomRoleRow[],
  exceptId: string | null,
): RoleNameProblem | null {
  const clean = name.trim().replace(/\s+/g, " ");
  if (clean === "") return "empty";
  if (clean.length > CUSTOM_ROLE_NAME_MAX) return "too_long";
  const key = clean.toLowerCase();
  return roles.some((r) => !r.deleted && r.id !== exceptId && r.name.trim().toLowerCase() === key)
    ? "taken"
    : null;
}

/** The live memberships that name each custom role, as `{ person, site }` ids. */
export function useRoleHolders(): ReadonlyMap<string, Array<{ person: string; site: string }>> {
  const memberships = useLive("membership");
  return useMemo(() => {
    const out = new Map<string, Array<{ person: string; site: string }>>();
    for (const m of memberships) {
      const id = m.fields.custom_role_id;
      const person = m.fields.person_id;
      const site = m.fields.site_id;
      if (typeof id !== "string" || typeof person !== "string" || typeof site !== "string")
        continue;
      const list = out.get(id) ?? [];
      list.push({ person, site });
      out.set(id, list);
    }
    return out;
  }, [memberships]);
}
