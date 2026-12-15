// Custom roles on the device (contracts §118): which custom role a person holds at a site, read
// from the view. Pure; the actor with its switches is `actorFromReplica` in `sync/replica.ts`.

import type { EntityState } from "@lkup/sync";

type Fields = Readonly<Record<string, unknown>>;

const RANK = ["viewer", "operator", "technician", "manager", "admin"];

/**
 * The custom role the person holds at the site: the live membership there with the highest role
 * (two on one site: the higher one's), when it names a custom role the view holds — deleted or not,
 * the name still shows. Null for a built-in role, or no membership there.
 */
export function customRoleHeldAt(
  personId: string,
  siteId: string,
  memberships: Iterable<EntityState>,
  roleById: (id: string) => Fields | undefined,
): { id: string; name: string } | null {
  let best: { rank: number; roleId: string | null } | null = null;
  for (const m of memberships) {
    if (m.cls !== "editable" || m.fields.deleted_at != null) continue;
    if (m.fields.person_id !== personId || m.fields.site_id !== siteId) continue;
    const rank = RANK.indexOf(String(m.fields.role));
    if (rank < 0 || (best !== null && rank <= best.rank)) continue;
    const roleId = m.fields.custom_role_id;
    best = { rank, roleId: typeof roleId === "string" ? roleId : null };
  }
  if (best?.roleId == null) return null;
  const name = roleById(best.roleId)?.name;
  return typeof name === "string" && name !== "" ? { id: best.roleId, name } : null;
}
