// Links between work orders (contracts §97) as the web reads and writes them: the live links of
// the replica (`liveLinks` of @lkup/sync — the authority reads the same rows), how they read from
// one work order with the §45 follow-ups as `related` (no row written for them), a parent's
// progress over its children, the search of Link… over the work orders on this device, and the
// writes: Link… appends a `wo_link` (after `linkRefusal`, the authority's own judgement, and the
// matrix), Unlink retracts it, Close as duplicate is `closeAsDuplicateWrites` in one `writeMany`.

import { useLingui } from "@lingui/react/macro";
import { type Actor, canWrite, type Row, type WoLinkKind } from "@lkup/schema";
import {
  type EditableState,
  type EntityState,
  followUpLinks,
  type LocalWrite,
  linkRefusal,
  linksOfWorkOrder,
  liveLinks,
  type ReadableStore,
  unlinkPayload,
  WO_LINK_CYCLE,
  WO_LINK_ONE_ORIGINAL,
  WO_LINK_OTHER_SITE,
  WO_LINK_SELF,
  WO_LINK_SITE_MISMATCH,
  WO_LINK_TAKEN,
  WO_LINK_TWO_PARENTS,
  type WoLinkEntry,
  type WoLinkLine,
} from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";
import { fold } from "./asset-tree.ts";
import { naturalKey } from "./lists/work-orders.tsx";

/**
 * What Link… offers, from the work order on screen: it is a duplicate of the other, the parent of
 * the other, a child of the other (the other is its parent), or related to it.
 */
export const LINK_CHOICES = ["duplicate_of", "parent_of", "child_of", "related"] as const;
export type LinkChoice = (typeof LINK_CHOICES)[number];

/** The row a choice writes: `child_of` is the other's `parent_of`. */
export function linkEnds(
  choice: LinkChoice,
  here: string,
  other: string,
): { from: string; to: string; kind: WoLinkKind } {
  if (choice === "child_of") return { from: other, to: here, kind: "parent_of" };
  return { from: here, to: other, kind: choice };
}

/** The live links of the replica. */
export function useLinkLines(): WoLinkLine[] {
  const rows = useReplica("wo_link");
  return useMemo(() => liveLinks(rows), [rows]);
}

/** One line of the Links section: the link (or the follow-up) and the other work order. */
export interface LinkRow extends WoLinkEntry {
  /** The other work order when this device holds it (a link is read only with both). */
  state: EditableState | undefined;
}

export interface WoLinks {
  rows: LinkRow[];
  /** The work order this one duplicates (its live `duplicate_of`), when held here. */
  original: EditableState | null;
  /** Children done (or closed) and all children, for «3 of 5 done». */
  progress: { done: number; total: number };
}

function isFinished(state: EditableState | undefined): boolean {
  const status = state?.fields.status;
  return status === "done" || status === "closed";
}

/** The links of one work order, from the lines and the work orders of the replica. */
export function woLinksOf(
  wo: EditableState,
  lines: readonly WoLinkLine[],
  workOrders: readonly EditableState[],
): WoLinks {
  const byId = new Map(workOrders.map((w) => [w.entity_id, w]));
  const linked = linksOfWorkOrder(lines, wo.entity_id);
  const entries = [...linked, ...followUpLinks(workOrders, wo, linked)];
  const rows = entries.map((e) => ({ ...e, state: byId.get(e.other) }));
  const originalRow = rows.find((r) => r.role === "duplicate_of");
  const children = rows.filter((r) => r.role === "child");
  return {
    rows,
    original: originalRow?.state ?? null,
    progress: { done: children.filter((r) => isFinished(r.state)).length, total: children.length },
  };
}

/** `woLinksOf` over the replica. */
export function useWoLinks(wo: EditableState): WoLinks {
  const lines = useLinkLines();
  const workOrders = useLive("work_order");
  return useMemo(() => woLinksOf(wo, lines, workOrders), [wo, lines, workOrders]);
}

/** The matrix's context over the replica: a work order by id. */
function parentContext(store: ReadableStore | null) {
  return {
    parent: (entity: string, id: string): Row | undefined => {
      const s = store?.get(entity, id);
      return s ? { id: s.entity_id, ...s.fields } : undefined;
    },
  };
}

/**
 * Why this link cannot be made here, or null: the authority's judgement (`linkRefusal` over the
 * live links of the replica), then the matrix (`not_allowed`).
 */
export function linkProblem(input: {
  actor: Actor | null;
  store: ReadableStore | null;
  lines: readonly WoLinkLine[];
  choice: LinkChoice;
  here: EditableState;
  other: EditableState;
}): string | null {
  const { here, other } = input;
  const ends = linkEnds(input.choice, here.entity_id, other.entity_id);
  const from = ends.from === here.entity_id ? here : other;
  const to = ends.to === here.entity_id ? here : other;
  const refused = linkRefusal(input.lines, {
    ...ends,
    fromSite: fieldString(from, "site_id"),
    toSite: fieldString(to, "site_id"),
  });
  if (refused) return refused;
  if (!input.actor) return "not_allowed";
  const row = { ...ends, site_id: fieldString(from, "site_id") };
  const decision = canWrite(
    input.actor,
    "wo_link",
    "append",
    { from_id: row.from, to_id: row.to, kind: row.kind, site_id: row.site_id },
    undefined,
    parentContext(input.store),
  );
  return decision.ok ? null : "not_allowed";
}

/** Whether the person may make some link from this work order (Link… is shown). */
export function mayLinkFrom(actor: Actor | null, store: ReadableStore | null, wo: EditableState) {
  if (!actor) return false;
  // A related link to itself is judged by the matrix exactly like one to another work order of
  // the same site it reads: a technician and up at its site.
  const row = {
    from_id: wo.entity_id,
    to_id: wo.entity_id,
    kind: "related",
    site_id: wo.fields.site_id,
  };
  return canWrite(actor, "wo_link", "append", row, undefined, parentContext(store)).ok;
}

/** Whether the person may Unlink this link (its author, or a manager at the `from` site). */
export function mayUnlink(actor: Actor | null, store: ReadableStore | null, link: WoLinkLine) {
  if (!actor) return false;
  const row = { from_id: link.from, to_id: link.to, kind: link.kind, by: link.by };
  const from = store?.get("work_order", link.from);
  const original = { ...row, site_id: from?.fields.site_id };
  return canWrite(actor, "wo_link", "retract", original, original, parentContext(store)).ok;
}

/** The append of Link… (the `from` work order's site on the row). */
export function linkWrite(
  choice: LinkChoice,
  here: EditableState,
  other: EditableState,
): LocalWrite {
  const ends = linkEnds(choice, here.entity_id, other.entity_id);
  const from = ends.from === here.entity_id ? here : other;
  return {
    entity: "wo_link",
    kind: "append",
    payload: {
      from_id: ends.from,
      to_id: ends.to,
      kind: ends.kind,
      site_id: fieldString(from, "site_id") ?? "",
    },
  };
}

/** A child work order at another site than its parent (the form's own refusal, no authority code). */
export const CHILD_OTHER_SITE = "child_other_site";

/**
 * «Add child work order»: the create of the new work order (its id fixed up front), the writes that
 * ride with it (a round's assets) and the `parent_of` row from the parent to it — for one
 * `writeMany`, so the child never exists without its link. The row's site is the parent's.
 */
export function childWorkOrderWrites(input: {
  parent: EditableState;
  childId: string;
  create: LocalWrite;
  rider?: readonly LocalWrite[];
}): LocalWrite[] {
  const { parent, childId } = input;
  return [
    { ...input.create, entity_id: childId },
    ...(input.rider ?? []),
    {
      entity: "wo_link",
      kind: "append",
      payload: {
        from_id: parent.entity_id,
        to_id: childId,
        kind: "parent_of",
        site_id: fieldString(parent, "site_id") ?? "",
      },
    },
  ];
}

/**
 * Why a child cannot be added under this parent, or null: the child must be at the parent's site,
 * and the authority's own judgement (`linkRefusal`) must take the `parent_of` row.
 */
export function childProblem(input: {
  lines: readonly WoLinkLine[];
  parent: EditableState;
  childId: string;
  childSite: string;
}): string | null {
  const parentSite = fieldString(input.parent, "site_id");
  if (parentSite != null && parentSite !== input.childSite) return CHILD_OTHER_SITE;
  return linkRefusal(input.lines, {
    from: input.parent.entity_id,
    to: input.childId,
    kind: "parent_of",
    fromSite: parentSite,
    toSite: input.childSite,
  });
}

/** The retract of Unlink. */
export function unlinkWrite(link: WoLinkLine, store: ReadableStore | null): LocalWrite {
  const siteId = fieldString(store?.get("work_order", link.from), "site_id") ?? "";
  return { entity: "wo_link", kind: "retract", payload: unlinkPayload(link, siteId) };
}

/**
 * Link…'s search over the work orders on this device (contracts §97.2): every word of the query in
 * the number or the title, never the work order itself or a deleted one; the newest numbers
 * first, at most `limit`.
 */
export function linkCandidates(
  workOrders: readonly EntityState[],
  query: string,
  selfId: string,
  limit = 20,
): EditableState[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const out: EditableState[] = [];
  for (const w of workOrders) {
    if (w.cls !== "editable" || w.entity_id === selfId || w.fields.deleted_at != null) continue;
    const text = fold(`${fieldString(w, "number") ?? ""} ${fieldString(w, "title") ?? ""}`);
    if (words.every((word) => text.includes(word))) out.push(w);
  }
  out.sort((a, b) =>
    naturalKey(fieldString(b, "number")).localeCompare(naturalKey(fieldString(a, "number"))),
  );
  return out.slice(0, limit);
}

/** A refused link in people's words (the dialog and Needs attention). */
export function useLinkProblemWords(): (code: string) => string {
  const { t } = useLingui();
  return (code) => {
    switch (code) {
      case WO_LINK_SELF:
        return t`A work order cannot be linked to itself.`;
      case WO_LINK_TAKEN:
        return t`These work orders are already linked this way.`;
      case WO_LINK_TWO_PARENTS:
        return t`The child work order already has a parent.`;
      case WO_LINK_ONE_ORIGINAL:
        return t`This work order is already marked as a duplicate of another.`;
      case WO_LINK_CYCLE:
        return t`This link would close a loop: a work order would end up under itself.`;
      case WO_LINK_OTHER_SITE:
        return t`A duplicate must be of a work order of the same site.`;
      case CHILD_OTHER_SITE:
        return t`A child work order must be at the same site as its parent.`;
      case WO_LINK_SITE_MISMATCH:
        return t`The link names another site than its work order's.`;
      default:
        return t`You may not link these work orders.`;
    }
  };
}
