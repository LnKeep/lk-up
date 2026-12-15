import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";
import { person } from "./people.ts";

/** Longest skill name (contracts §87.1). */
export const SKILL_NAME_MAX = 80;

/** Longest note on a certification (contracts §87.1). */
export const CERTIFICATION_NOTE_MAX = 500;

/** Most required skills a work order or a PM schedule names (contracts §87.1). */
export const REQUIRED_SKILLS_MAX = 20;

/**
 * A skill a person may be certified for (plan 6.1 П2; contracts §87, migration
 * `0036_certifications`): «Forklift», «Welding», «LOTO». Reference data under §68.3: `site_id`
 * null = the whole organization. Read by everyone of its site (an org-wide one by everyone, like a
 * category — an operator sees the skills of their own certificates and of their work orders);
 * written by a manager at the skill's site, an org-wide one by a manager of any site. `name` is
 * unique among the live skills of one scope, any case (`skill_name_taken`). Soft delete: a
 * deleted skill stays readable for the certificates and work orders that name it.
 */
export const skill = sqliteTable(
  "skill",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    name: text("name").notNull(),
    ...editableColumns(),
  },
  (t) => [index("skill_site_idx").on(t.site_id)],
);

/**
 * A person's certification for a skill (contracts §87.1): valid through `valid_until` (a calendar
 * date `YYYY-MM-DD`, inclusive; null = does not expire) with a note, and the certificate's scan as
 * `attachment_link { entity: "person_certification" }`. Not site-scoped — it belongs to the
 * person: read by the person themselves and by the managers and admins of a site the person
 * belongs to; written by those managers and admins (and admins anywhere). A renewal is a new row:
 * the best live one per skill decides (no expiry, else the latest date). Never changes owner.
 */
export const person_certification = sqliteTable(
  "person_certification",
  {
    id: id(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    skill_id: text("skill_id")
      .notNull()
      .references(() => skill.id),
    valid_until: text("valid_until"),
    note: text("note"),
    ...editableColumns(),
  },
  (t) => [
    index("person_certification_person_idx").on(t.person_id),
    index("person_certification_skill_idx").on(t.skill_id),
  ],
);
