import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { CheckWhen } from "../check-due.ts";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";
import { person } from "./people.ts";
import type { Checklist } from "./pm.ts";

/** Longest procedure title (contracts §53). */
export const PROCEDURE_TITLE_MAX = 200;

/**
 * What an **Operator check** procedure is used as (contracts §172.2): `washdown` = a washdown
 * checklist the crew answers on Washdown done; null (or absent) = the machine's check. It means
 * something only while `operator_check` is on.
 */
export const PROCEDURE_CHECK_KINDS = ["washdown"] as const;
export type ProcedureCheckKind = (typeof PROCEDURE_CHECK_KINDS)[number];

/**
 * A procedure of the library (plan 6.1 П1; contracts §53), editable with soft delete: a titled
 * checklist a work order or a PM schedule takes a copy of. `site_id` null = org-wide (every
 * site's technicians read it, any manager writes it); else the site's. The version lives in the
 * checklist (`version` +1 on every edit of the items). A work order keeps its own copy
 * (`work_order.checklist_snapshot`), so an edit reaches the next copy, never an open work order.
 */
export const procedure = sqliteTable(
  "procedure",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    title: text("title").notNull(),
    description: text("description"),
    checklist: text("checklist", { mode: "json" }).$type<Checklist>().notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    /**
     * Contracts §170.2 (migration `0076_operator_check`): the manager's switch **Operator check** — the
     * site's operators read this procedure (and an org-wide one everywhere) and answer it from the
     * scan of a machine that names it (`asset.check_procedure_id`) as one `inspection`.
     */
    operator_check: integer("operator_check", { mode: "boolean" }).notNull().default(false),
    /**
     * Contracts §171.2 (migration `0077_check_when`): when this check is asked besides by hand —
     * `{ moments, since, missed_min? }`: shift start, shift end, after a washdown, after a stop. Null =
     * asked by hand only. A machine's moments are its check's; computed «due» is never stored.
     */
    check_when: text("check_when", { mode: "json" }).$type<CheckWhen>(),
    /**
     * Contracts §172.2 (migration `0078_washdown_list`): `washdown` marks the procedure a washdown
     * checklist (with the switch **Operator check**); null = the machine's check. A list keeps
     * `check_when` stored and asks nothing of it.
     */
    check_kind: text("check_kind").$type<ProcedureCheckKind>(),
    created_by: text("created_by").references(() => person.id),
    ...editableColumns(),
  },
  (t) => [index("procedure_site_idx").on(t.site_id)],
);
