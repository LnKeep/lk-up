// Checklists with sections, signatures and conditional items (contracts §53), as pure functions the
// authority's invariants (`@lkup/sync`), the server's PM generator and the web app share: which
// items are visible after the answers so far, which ones are answered at all, and the copy of a
// procedure a work order carries.

import type { ChecklistCopy, ChecklistItem, ChecklistShowIf } from "./tables/pm.ts";

/** The part of an item visibility reads; `SnapshotItem` of `@lkup/sync` and `ChecklistItem` fit. */
export interface VisibilityItem {
  id: string;
  kind: string;
  show_if?: ChecklistShowIf | null;
}

/**
 * The ids of the visible items (contracts §53). An item without `show_if` is visible; one with it
 * is visible while the named item is visible itself and its newest live answer is the wanted
 * verdict — `verdictOf(itemId)` gives that answer's `pass` (true = Pass, false = Fail) or
 * null / undefined when there is none, so no answer = hidden. A reference to an unknown or later
 * item hides the item (the schema refuses such a checklist; old copies are read defensively).
 * Sections carry no `show_if`, so they are always visible.
 */
export function visibleItemIds(
  items: readonly VisibilityItem[],
  verdictOf: (itemId: string) => boolean | null | undefined,
): Set<string> {
  const visible = new Set<string>();
  for (const item of items) {
    const cond = item.show_if;
    if (!cond) {
      visible.add(item.id);
      continue;
    }
    if (!visible.has(cond.item)) continue;
    const verdict = verdictOf(cond.item);
    if (typeof verdict !== "boolean") continue;
    if (verdict === (cond.answer === "pass")) visible.add(item.id);
  }
  return visible;
}

/** A section is a heading: never answered, never required, never counted (contracts §53). */
export function isAnswerableKind(kind: string): boolean {
  return kind !== "section";
}

/**
 * The copy of a procedure a work order carries (contracts §53): its checklist's version and items
 * with `procedure_id` and `procedure_title` beside them. Null when the procedure holds no checklist
 * with items.
 */
export function procedureCopyOf(
  procedureId: string,
  fields: Readonly<Record<string, unknown>>,
): ChecklistCopy | null {
  const checklist = fields.checklist;
  if (typeof checklist !== "object" || checklist === null || Array.isArray(checklist)) return null;
  const { version, items } = checklist as { version?: unknown; items?: unknown };
  if (!Array.isArray(items) || items.length === 0) return null;
  const title = typeof fields.title === "string" ? fields.title : "";
  return {
    version: typeof version === "number" && version >= 1 ? version : 1,
    items: items as ChecklistItem[],
    procedure_id: procedureId,
    procedure_title: title,
  };
}

/** Whether a procedure's fields make it one to copy now: live and active (contracts §53). */
export function procedureUsable(fields: Readonly<Record<string, unknown>> | undefined): boolean {
  return fields !== undefined && fields.deleted_at == null && fields.active !== false;
}
