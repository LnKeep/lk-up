// Deleting records from the UI (plan 4.4; contracts §46): the entities the pages offer Delete…
// for (the five of §46, the procedures of §53 and the meters of §58.3), where their lists are, what the confirm sheet and the toast call the record, who
// may delete it (the matrix, so the button mirrors what the server will accept), and what would
// block it — `deleteBlockers` of @lkup/sync, the very list the authority refuses with, read from
// the replica's view so the sheet says it before the server has to.

import { type Actor, canWrite } from "@lkup/schema";
import { type DeleteBlocker, deleteBlockers, type EditableState } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useStore } from "../sync/replica.ts";

export const DELETABLE_ENTITIES = [
  "work_order",
  "request",
  "asset",
  "location",
  "pm_schedule",
  "procedure",
  "meter",
] as const;
export type DeletableEntity = (typeof DELETABLE_ENTITIES)[number];

/** Where the page goes after the delete (locations live under the assets tree). */
export const LIST_PATH: Record<DeletableEntity, string> = {
  work_order: "/work-orders",
  request: "/requests",
  asset: "/assets",
  location: "/assets",
  pm_schedule: "/pm",
  procedure: "/procedures",
  // a meter has no list of its own: its page goes back to its asset (`DeleteAction`'s `back`)
  meter: "/assets",
};

/** What the sheet and the toast call the record: its number or code, else its title or name. */
export function recordLabel(entity: DeletableEntity, record: EditableState): string {
  switch (entity) {
    case "work_order":
    case "request":
      return fieldString(record, "number") ?? fieldString(record, "title") ?? "";
    case "asset":
    case "location": {
      const code = fieldString(record, "code");
      const name = fieldString(record, "name") ?? "";
      return code ? `${code} · ${name}` : name;
    }
    case "pm_schedule":
    case "procedure":
      return fieldString(record, "title") ?? "";
    case "meter":
      return fieldString(record, "name") ?? "";
  }
}

/** May this person delete the record (the matrix: manager and up, in their sites)? */
export function mayDelete(
  actor: Actor | null,
  entity: DeletableEntity,
  record: EditableState,
): boolean {
  return actor !== null && canWrite(actor, entity, "delete", record.fields).ok;
}

/** What would block deleting the record now, from the replica's view; empty = nothing. */
export function useDeleteBlockers(entity: DeletableEntity, id: string): DeleteBlocker[] {
  const store = useStore();
  return useMemo(() => (store ? deleteBlockers(entity, id, store.scan) : []), [store, entity, id]);
}
