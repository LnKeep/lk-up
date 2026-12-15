// Who is signed in, in the words the avatar menu, the More sheet and Settings use (contracts
// §182.6, §185.1): the person's name and initials, their role and the site they work at.

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Role } from "@lkup/schema";
import { useMemo } from "react";
import { useRoleLabels } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRole } from "../sync/replica.ts";

export interface Me {
  /** The person's name, null until the replica holds their row. */
  name: string | null;
  /** The first letters of the first two words of the name, upper case; null: draw the `people` icon. */
  initials: string | null;
  /** The highest role of the person's memberships. */
  role: Role | null;
  /** «Manager»; null while the role is unknown. */
  roleWord: string | null;
  /** The site's name; «2 sites» for a person at more than one; null while unknown. */
  site: string | null;
  /** «Manager · Hall A»: the second line of the avatar menu and the sheet's head. */
  detail: string | null;
  /** «Tom Becker · Manager»: the label of Settings' header (name and role word, whichever are known). */
  label: string | null;
}

/** «Tom Becker» → «TB», «tom» → «T», nothing → null. */
export function initialsOf(name: string | null | undefined): string | null {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 2);
  if (words.length === 0) return null;
  return words.map((word) => [...word][0]?.toUpperCase() ?? "").join("");
}

/** The parts that are known, joined by « · »; null when none is. */
function joined(parts: ReadonlyArray<string | null>): string | null {
  const known = parts.filter((part): part is string => part !== null && part !== "");
  return known.length === 0 ? null : known.join(" · ");
}

/** The signed-in person, as the replica knows them (name as `DashboardPage`'s greeting reads it). */
export function useMe(): Me {
  const { t } = useLingui();
  const sync = useSync();
  const people = useLive("person");
  const sites = useLive("site");
  const actor = useActor();
  const role = useRole();
  const roleLabels = useRoleLabels();
  const me = people.find((p) => p.entity_id === sync.personId);
  const name = (fieldString(me, "name") ?? "").trim() || null;
  const roleWord = role === null ? null : roleLabels[role];
  const siteIds = actor?.site_ids ?? [];
  const onlySite = siteIds.length === 1 ? siteIds[0] : undefined;
  const onlySiteName = onlySite
    ? (fieldString(
        sites.find((s) => s.entity_id === onlySite),
        "name",
      ) ?? null)
    : null;
  const site =
    siteIds.length > 1
      ? t`${plural(siteIds.length, { one: "# site", other: "# sites" })}`
      : onlySiteName;
  return useMemo(
    () => ({
      name,
      initials: initialsOf(name),
      role,
      roleWord,
      site,
      detail: joined([roleWord, site]),
      label: joined([name, roleWord]),
    }),
    [name, role, roleWord, site],
  );
}
