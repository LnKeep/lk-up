import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";
import { person } from "./people.ts";

/** Longest team name (contracts §69.1). */
export const TEAM_NAME_MAX = 80;

/** Most members a team holds (contracts §69.1). */
export const TEAM_MEMBERS_MAX = 100;

/**
 * What a team is marked as (contracts §172.2, migration `0079_team_kind`): `washdown` = the
 * **Washdown crew** — its members' Home lists the machines with a washdown checklist; null (or
 * absent) = a plain team. The mark shapes only the Home and the order of the scan's tiles.
 */
export const TEAM_KINDS = ["washdown"] as const;
export type TeamKind = (typeof TEAM_KINDS)[number];

/**
 * A team (plan 6.1 П1; contracts §69): named people a work order or a PM schedule may be assigned
 * to beside (or instead of) one person. Editable with soft delete — a deleted team stays readable
 * for the names on old work orders. `site_id` null = the whole organization (contracts §68.3, the
 * first reference table under that rule): read like a procedure (§53) — a viewer or technician
 * and up at the team's site, an org-wide team everywhere; an operator reads only the teams they
 * are a member of. Written by a manager at the team's site, an org-wide one by a manager of any
 * site. `name` is unique among live teams of one scope, any case (`team_name_taken`);
 * `member_ids` is one LWW field (person ids, deduplicated, ≤ 100); `lead_id` is a member.
 */
export const team = sqliteTable(
  "team",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    name: text("name").notNull(),
    member_ids: text("member_ids", { mode: "json" }).$type<string[]>().notNull(),
    lead_id: text("lead_id").references(() => person.id),
    /**
     * Contracts §172.2 (migration `0079_team_kind`): `washdown` marks the **Washdown crew**; null =
     * a plain team. No backfill. An older build ignores the column and its team edits clear nothing.
     */
    kind: text("kind").$type<TeamKind>(),
    ...editableColumns(),
  },
  (t) => [index("team_site_idx").on(t.site_id)],
);
