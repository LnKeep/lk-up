// Links between work orders (contracts §97), checked on the authority only (plan 5.2), and the
// readers the web and the server share. A link is a `wo_link` row read from `from_id` to `to_id`:
// `from` is a duplicate of `to` (`duplicate_of`), the parent of `to` (`parent_of`), or related to
// it (`related`, either way round). Unlink retracts the row. On an append the authority refuses:
//   - `wo_link_self`: a work order linked to itself;
//   - `wo_link_site_mismatch`: the row's `site_id` is not the `from` work order's (the read
//     predicate's denormalised copy);
//   - `wo_link_other_site`: a `duplicate_of` between work orders of two sites;
//   - `wo_link_taken`: a live link of the same kind between the same two work orders already
//     exists (a `related` pair either way round — it is one relation);
//   - `wo_link_two_parents`: the child already has a live parent (one parent per work order);
//   - `wo_link_one_original`: the work order is already a live duplicate of another;
//   - `wo_link_cycle`: the new `parent_of` (or `duplicate_of`) closes a loop of that kind — a work
//     order that would be its own ancestor (or a duplicate of its own duplicate).
// The judgement is `linkRefusal`, one pure function over the live links, which the web asks
// before it writes. The follow-up of §45 (`work_order.source_work_order_id`) is shown as
// `related` (`followUpLinks`) without a row being written for it.

import type { WoLinkKind, WoStatus } from "@lkup/schema";
import type { LocalWrite } from "../client.ts";
import { entityFields } from "../op.ts";
import type { Invariant, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";
import { type WoStatusChange, woStatusWrites } from "./auto-start.ts";

export const WO_LINK_SELF = "wo_link_self";
export const WO_LINK_SITE_MISMATCH = "wo_link_site_mismatch";
export const WO_LINK_OTHER_SITE = "wo_link_other_site";
export const WO_LINK_TAKEN = "wo_link_taken";
export const WO_LINK_TWO_PARENTS = "wo_link_two_parents";
export const WO_LINK_ONE_ORIGINAL = "wo_link_one_original";
export const WO_LINK_CYCLE = "wo_link_cycle";

const KINDS: ReadonlySet<string> = new Set(["duplicate_of", "parent_of", "related"]);

/** One live link as the rule and the screens read it. */
export interface WoLinkLine {
  id: string;
  from: string;
  to: string;
  kind: WoLinkKind;
  /** Who linked them (the author may unlink). */
  by: string | null;
  at: number;
}

/** A live fact of its own: not cancelled, and not itself a retract row. */
function liveRow(s: EntityState): s is Extract<EntityState, { cls: "row" }> {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** The live link of a `wo_link` state, or null (retracted, a retract row, or malformed). */
export function linkLineOf(s: EntityState): WoLinkLine | null {
  if (!liveRow(s)) return null;
  const from = str(s.fields.from_id);
  const to = str(s.fields.to_id);
  const kind = s.fields.kind;
  if (!from || !to || typeof kind !== "string" || !KINDS.has(kind)) return null;
  const at = s.fields.at;
  return {
    id: s.entity_id,
    from,
    to,
    kind: kind as WoLinkKind,
    by: str(s.fields.by),
    at: typeof at === "number" ? at : 0,
  };
}

/** Every live link (any order). */
export function liveLinks(states: Iterable<EntityState>): WoLinkLine[] {
  const out: WoLinkLine[] = [];
  for (const s of states) {
    const line = linkLineOf(s);
    if (line) out.push(line);
  }
  return out;
}

/** A link someone is about to make, with the sites of its two work orders when known. */
export interface LinkCandidate {
  from: string;
  to: string;
  kind: WoLinkKind;
  /** The two work orders' sites; `wo_link_other_site` is judged only when both are known. */
  fromSite?: string | null;
  toSite?: string | null;
}

/** Whether `start` reaches `target` along live links of `kind` (from → to). */
function reaches(lines: readonly WoLinkLine[], kind: WoLinkKind, start: string, target: string) {
  const next = new Map<string, string[]>();
  for (const l of lines) {
    if (l.kind !== kind) continue;
    const list = next.get(l.from);
    if (list) list.push(l.to);
    else next.set(l.from, [l.to]);
  }
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const at = queue.shift() as string;
    if (at === target) return true;
    for (const n of next.get(at) ?? []) {
      if (!seen.has(n)) {
        seen.add(n);
        queue.push(n);
      }
    }
  }
  return false;
}

/**
 * Why the authority would refuse the link (contracts §97.1), or null when it would take it — over
 * the live links as they are (`lines`). The web asks it before it writes; the invariant is it.
 */
export function linkRefusal(lines: readonly WoLinkLine[], c: LinkCandidate): string | null {
  if (c.from === c.to) return WO_LINK_SELF;
  if (
    c.kind === "duplicate_of" &&
    c.fromSite != null &&
    c.toSite != null &&
    c.fromSite !== c.toSite
  ) {
    return WO_LINK_OTHER_SITE;
  }
  const same = (l: WoLinkLine) =>
    l.kind === c.kind &&
    ((l.from === c.from && l.to === c.to) ||
      (c.kind === "related" && l.from === c.to && l.to === c.from));
  if (lines.some(same)) return WO_LINK_TAKEN;
  if (c.kind === "parent_of" && lines.some((l) => l.kind === "parent_of" && l.to === c.to)) {
    return WO_LINK_TWO_PARENTS;
  }
  if (
    c.kind === "duplicate_of" &&
    lines.some((l) => l.kind === "duplicate_of" && l.from === c.from)
  ) {
    return WO_LINK_ONE_ORIGINAL;
  }
  if ((c.kind === "parent_of" || c.kind === "duplicate_of") && reaches(lines, c.kind, c.to, c.from))
    return WO_LINK_CYCLE;
  return null;
}

/** Contracts §97.1: the invariants of an appended link (retracts are the matrix's alone). */
export const woLinkInvariant: Invariant = ({ op, lookup, scan }) => {
  if (op.kind !== "append") return null;
  const f = entityFields(op.payload);
  const from = str(f.from_id);
  const to = str(f.to_id);
  const kind = f.kind;
  if (!from || !to || typeof kind !== "string" || !KINDS.has(kind)) return null;
  if (from === to) return WO_LINK_SELF;
  const fromWo = lookup("work_order", from);
  const toWo = lookup("work_order", to);
  // A missing work order is the FK invariant's.
  if (fromWo?.cls !== "editable" || toWo?.cls !== "editable") return null;
  if (f.site_id !== fromWo.fields.site_id) return WO_LINK_SITE_MISMATCH;
  return linkRefusal(liveLinks(scan("wo_link")), {
    from,
    to,
    kind: kind as WoLinkKind,
    fromSite: str(fromWo.fields.site_id),
    toSite: str(toWo.fields.site_id),
  });
};

/**
 * How a link reads from one work order (contracts §97.2): `parent` (the other is its parent),
 * `child`, `duplicate_of` (this one duplicates the other), `duplicate` (the other duplicates this
 * one), `related`. `follow_up` and `source` are the §45 follow-up read as related, without a row.
 */
export type WoLinkRole =
  | "parent"
  | "child"
  | "duplicate_of"
  | "duplicate"
  | "related"
  | "follow_up"
  | "source";

export interface WoLinkEntry {
  role: WoLinkRole;
  /** The other work order. */
  other: string;
  /** The link row (Unlink retracts it); null for the §45 follow-up. */
  link: WoLinkLine | null;
}

/** The links of one work order, oldest first (the §45 follow-ups not included). */
export function linksOfWorkOrder(lines: readonly WoLinkLine[], id: string): WoLinkEntry[] {
  const out: WoLinkEntry[] = [];
  const sorted = [...lines].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  for (const l of sorted) {
    if (l.from === id) {
      const role: WoLinkRole =
        l.kind === "parent_of" ? "child" : l.kind === "duplicate_of" ? "duplicate_of" : "related";
      out.push({ role, other: l.to, link: l });
    } else if (l.to === id) {
      const role: WoLinkRole =
        l.kind === "parent_of" ? "parent" : l.kind === "duplicate_of" ? "duplicate" : "related";
      out.push({ role, other: l.from, link: l });
    }
  }
  return out;
}

/** The work order `id` duplicates (its live `duplicate_of`), or null. */
export function originalOf(lines: readonly WoLinkLine[], id: string): string | null {
  return lines.find((l) => l.kind === "duplicate_of" && l.from === id)?.to ?? null;
}

/** The parent of `id` (its live `parent_of` from another), or null. */
export function parentOf(lines: readonly WoLinkLine[], id: string): string | null {
  return lines.find((l) => l.kind === "parent_of" && l.to === id)?.from ?? null;
}

/** The children of `id`, in the order they were linked. */
export function childrenOf(lines: readonly WoLinkLine[], id: string): string[] {
  return linksOfWorkOrder(lines, id)
    .filter((e) => e.role === "child")
    .map((e) => e.other);
}

/**
 * The §45 follow-up read as `related` (contracts §97.2): the work order this one was created from
 * (`source`) and the ones created from it (`follow_up`), from `source_work_order_id` — no row is
 * written for them, and they are not unlinked. A pair already linked as `related` is not repeated.
 */
export function followUpLinks(
  workOrders: Iterable<EntityState>,
  wo: EntityState,
  linked: readonly WoLinkEntry[],
): WoLinkEntry[] {
  const already = new Set(linked.filter((e) => e.role === "related").map((e) => e.other));
  const out: WoLinkEntry[] = [];
  const source = wo.cls === "editable" ? str(wo.fields.source_work_order_id) : null;
  if (source && source !== wo.entity_id && !already.has(source))
    out.push({ role: "source", other: source, link: null });
  for (const w of workOrders) {
    if (w.cls !== "editable" || w.entity_id === wo.entity_id) continue;
    if (w.fields.deleted_at != null) continue;
    if (str(w.fields.source_work_order_id) !== wo.entity_id) continue;
    if (!already.has(w.entity_id)) out.push({ role: "follow_up", other: w.entity_id, link: null });
  }
  return out;
}

/** The fields of a retract of `link` (Unlink): the row's own fields and `retracts`. */
export function unlinkPayload(link: WoLinkLine, siteId: string): Record<string, unknown> {
  return {
    from_id: link.from,
    to_id: link.to,
    kind: link.kind,
    site_id: siteId,
    retracts: link.id,
  };
}

/**
 * Close as duplicate (contracts §97.2): the work order goes to `done` with `action` (the caller's
 * words, «Duplicate of WO-12») — through `in_progress` when it is `open` or `on_hold` (the status
 * machine has no shorter way) — as the status changes and their transitions of `woStatusWrites`,
 * for one `writeMany`. Nothing when it is already `done` or `closed`.
 */
export function closeAsDuplicateWrites(input: {
  workOrderId: string;
  status: WoStatus;
  action: string;
  personId: string | null;
  now: number;
  /** Clears a configurable hold reason when it leaves `on_hold` (contracts §78.5). */
  clearReasonDef?: boolean;
}): LocalWrite[] {
  const { workOrderId, status, personId, now } = input;
  const base: Omit<WoStatusChange, "from" | "to"> = { workOrderId, personId, now };
  if (status === "done" || status === "closed") return [];
  const writes: LocalWrite[] = [];
  if (status === "open" || status === "on_hold") {
    writes.push(
      ...woStatusWrites({
        ...base,
        from: status,
        to: "in_progress",
        clearReasonDef: input.clearReasonDef === true,
      }),
    );
  }
  writes.push(
    ...woStatusWrites({
      ...base,
      from: "in_progress",
      to: "done",
      extra: { action: input.action },
    }),
  );
  return writes;
}

/** The live links of the replica or the authority (`scan("wo_link")`). */
export function linksIn(scan: StateScan): WoLinkLine[] {
  return liveLinks(scan("wo_link"));
}
