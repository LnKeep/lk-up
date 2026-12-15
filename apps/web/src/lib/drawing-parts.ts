// The part numbers on the machine's drawing, as the machine's page uses them (contracts §189.3). The
// device sends the drawing's parts as one snapshot; nothing is written by it. This file is the pure
// part of the page: which state each number is in (already on this machine / in the catalog / not in
// the catalog), the texts a person's tap writes (the part's name and description, the compatibility
// note), the writes of **Add to this machine**, **Add as a new part** and **Add all**, and the one
// call to the server (hide or show a number). A number is matched by `codeKey` equality alone: no
// series letter dropped, never by words. A part made from a drawing has no stock (no movement), no
// minimum, no cost, no vendor.

import { t } from "@lingui/core/macro";
import { PART_COMPATIBILITY_NOTE_MAX, PART_DESCRIPTION_MAX } from "@lkup/schema";
import type { LocalWrite } from "@lkup/sync";
import { codeKey } from "./asset-qr.ts";
import type {
  DrawingDocument,
  DrawingPart,
  DrawingPartsSnapshot,
  FetchLike,
} from "./lk-device-asset.ts";
import { type CompatRow, compareParts, type PartRow } from "./parts.tsx";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/** Longest `part.name` the page writes. */
export const DRAWING_PART_NAME_MAX = 200;

/** Where a number on the drawing stands among the machine's parts. */
export type DrawingPartState =
  /** A part with this number already fits this machine; `others` = more parts with the number. */
  | { kind: "linked"; part: PartRow; others: number }
  /** A part with this number is in the catalog but does not fit this machine yet. */
  | { kind: "catalog"; part: PartRow; others: number }
  /** No part has this number. */
  | { kind: "new" };

/** The key a number is known by on both sides (§189.1). */
export function partKey(catalog: string): string {
  return codeKey(catalog);
}

/**
 * The live parts that carry the number as their manufacturer part number: not merged away, of the
 * machine's site or org-wide, the first by `compareParts` first. Exact `codeKey` equality only.
 */
export function partsWithNumber(
  catalog: string,
  parts: readonly PartRow[],
  siteId: string | null,
): PartRow[] {
  const key = partKey(catalog);
  if (key === "") return [];
  return parts
    .filter(
      (p) =>
        !p.merged_into_id &&
        (p.site_id === null || p.site_id === siteId) &&
        p.manufacturer_part_no !== null &&
        partKey(p.manufacturer_part_no) === key,
    )
    .sort(compareParts);
}

/**
 * The state of one number: `linked` when a part with the number has a live compatibility row to
 * this machine (the first such by `compareParts`), else `catalog` with the first part with the
 * number, else `new`. `others` counts the other parts with the number («+N with this number»).
 */
export function stateOfNumber(
  item: Pick<DrawingPart, "catalog">,
  parts: readonly PartRow[],
  compat: readonly CompatRow[],
  assetId: string,
  siteId: string | null,
): DrawingPartState {
  const found = partsWithNumber(item.catalog, parts, siteId);
  if (found.length === 0) return { kind: "new" };
  const fitting = new Set(compat.filter((c) => c.asset_id === assetId).map((c) => c.part_id));
  const linked = found.find((p) => fitting.has(p.id));
  const part = linked ?? found[0];
  if (!part) return { kind: "new" };
  return { kind: linked ? "linked" : "catalog", part, others: found.length - 1 };
}

/** The numbers the page lists: the snapshot's items, hidden ones apart. */
export function splitHidden(
  snapshot: Pick<DrawingPartsSnapshot, "parts">,
  hidden: readonly string[],
): { shown: DrawingPart[]; hidden: DrawingPart[] } {
  const gone = new Set(hidden);
  const shown: DrawingPart[] = [];
  const folded: DrawingPart[] = [];
  for (const item of snapshot.parts) (gone.has(partKey(item.catalog)) ? folded : shown).push(item);
  return { shown, hidden: folded };
}

// ----- the words -----------------------------------------------------------------------------------

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** «“Main panel” rev B», the revision only when the drawing has one. */
export function documentWords(doc: DrawingDocument): string {
  const title = doc.title;
  const revision = doc.revision;
  return revision ? t`“${title}” rev ${revision}` : t`“${title}”`;
}

/** The documents an item stands on: those its sheets name, else the first (or only) one. */
function documentsOf(item: DrawingPart, documents: readonly DrawingDocument[]): DrawingDocument[] {
  const named = new Set(item.sheets.flatMap((s) => (s.doc ? [s.doc] : [])));
  const found = documents.filter((d) => named.has(d.key));
  if (found.length > 0) return found;
  const first = documents[0];
  return first ? [first] : [];
}

/** The head's «“title” rev B (2026-03-01)» of one document. */
export function headDocumentWords(doc: DrawingDocument): string {
  const base = documentWords(doc);
  return doc.date ? `${base} (${doc.date})` : base;
}

/** «sheet 4 (E)» or «sheets 4, 6»; `(doc)` only with two or more documents. Empty without a sheet. */
export function sheetsWords(item: DrawingPart, documents: readonly DrawingDocument[]): string {
  if (item.sheets.length === 0) return "";
  const many = documents.length >= 2;
  const list = item.sheets
    .map((s) => (many && s.doc ? `${s.sheet} (${s.doc})` : String(s.sheet)))
    .join(", ");
  return item.sheets.length === 1 ? t`sheet ${list}` : t`sheets ${list}`;
}

/** «TS1, TS2 (temperature controller)», without the «+N» that the row adds. Empty without a ref. */
export function forWords(item: DrawingPart): string {
  const refs = item.for;
  if (refs.length === 0) return "";
  const kinds = new Set(refs.map((r) => r.kind ?? ""));
  const [only] = [...kinds];
  if (kinds.size === 1 && only) return `${refs.map((r) => r.ref).join(", ")} (${only})`;
  return refs.map((r) => (r.kind ? `${r.ref} (${r.kind})` : r.ref)).join(", ");
}

/** The compatibility row's note (≤ 500): «On the drawing: TS1, TS2 (temperature controller), sheet 4 (E), “title” rev B.» */
export function compatibilityNote(
  item: DrawingPart,
  documents: readonly DrawingDocument[],
): string {
  const pieces = [
    forWords(item),
    sheetsWords(item, documents),
    documentsOf(item, documents).map(documentWords).join(" · "),
  ].filter((p) => p !== "");
  const body = pieces.join(", ");
  const text = body === "" ? t`On the drawing.` : t`On the drawing: ${body}.`;
  return clip(text, PART_COMPATIBILITY_NOTE_MAX);
}

/** The new part's name: the words, else «maker number», else the number; ≤ 200. */
export function newPartName(item: DrawingPart): string {
  const name = item.words ?? (item.maker ? `${item.maker} ${item.catalog}` : item.catalog);
  return clip(name, DRAWING_PART_NAME_MAX);
}

/** The new part's description (§189.3): where it was read and who added it, and when. */
export function newPartDescription(
  item: DrawingPart,
  documents: readonly DrawingDocument[],
  deviceName: string,
  now: number,
): string {
  const doc = documentsOf(item, documents).map(documentWords).join(" · ");
  const where = [doc, sheetsWords(item, documents)].filter((p) => p !== "").join(", ");
  const refs = item.for.map((r) => r.ref).join(", ");
  const on = where === "" ? t`On the drawing` : t`On the drawing ${where}`;
  const text = refs === "" ? on : t`${on}, for ${refs}`;
  const date = new Date(now).toISOString().slice(0, 10);
  return clip(
    t`${text}. Added from LineKeeper device ${deviceName} on ${date}.`,
    PART_DESCRIPTION_MAX,
  );
}

// ----- the writes ----------------------------------------------------------------------------------

/** What the writes need besides the item. */
export interface AddContext {
  siteId: string;
  assetId: string;
  documents: readonly DrawingDocument[];
  deviceName: string;
  now: number;
  newId: () => string;
}

/** **Add to this machine**: one compatibility row (`qty` null = Also fits) to the part in the catalog. */
export function addToMachineWrite(item: DrawingPart, part: PartRow, ctx: AddContext): LocalWrite {
  return {
    entity: "part_compatibility",
    entity_id: ctx.newId(),
    kind: "create",
    payload: {
      site_id: ctx.siteId,
      part_id: part.id,
      asset_id: ctx.assetId,
      note: compatibilityNote(item, ctx.documents),
    },
  };
}

/**
 * **Add as a new part**: a part with no stock and no code (the authority numbers it), at the
 * machine's site, and its compatibility row. Nothing else is written: no movement, no minimum, no
 * cost, no vendor.
 */
export function addNewPartWrites(item: DrawingPart, ctx: AddContext): LocalWrite[] {
  const partId = ctx.newId();
  const payload: Record<string, unknown> = {
    site_id: ctx.siteId,
    name: newPartName(item),
    manufacturer_part_no: item.catalog,
    description: newPartDescription(item, ctx.documents, ctx.deviceName, ctx.now),
  };
  if (item.maker) payload.manufacturer = item.maker;
  return [
    { entity: "part", entity_id: partId, kind: "create", payload },
    {
      entity: "part_compatibility",
      entity_id: ctx.newId(),
      kind: "create",
      payload: {
        site_id: ctx.siteId,
        part_id: partId,
        asset_id: ctx.assetId,
        note: compatibilityNote(item, ctx.documents),
      },
    },
  ];
}

/** What **Add all** would do: the numbers it links to parts the plant has, and those it makes new. */
export interface AddAllPlan {
  links: Array<{ item: DrawingPart; part: PartRow }>;
  created: DrawingPart[];
}

/** Every shown number not yet on the machine: `catalog` ones link, `new` ones make a part. */
export function addAllPlan(
  shown: readonly DrawingPart[],
  stateOf: (item: DrawingPart) => DrawingPartState,
): AddAllPlan {
  const plan: AddAllPlan = { links: [], created: [] };
  for (const item of shown) {
    const state = stateOf(item);
    if (state.kind === "catalog") plan.links.push({ item, part: state.part });
    else if (state.kind === "new") plan.created.push(item);
  }
  return plan;
}

/** The writes of **Add all**, for one push: the links first, then each new part with its row. */
export function addAllWrites(plan: AddAllPlan, ctx: AddContext): LocalWrite[] {
  return [
    ...plan.links.map((l) => addToMachineWrite(l.item, l.part, ctx)),
    ...plan.created.flatMap((item) => addNewPartWrites(item, ctx)),
  ];
}

// ----- hide / show again -----------------------------------------------------------------------

/**
 * `POST /api/assets/:id/drawing-parts/hidden`: hide a number of this machine's list, or show it
 * again. Answers the machine's hidden keys; throws on any refusal.
 */
export async function setNumberHidden(
  assetId: string,
  catalog: string,
  hidden: boolean,
  fetchFn: FetchLike = (input, init) => fetch(input, init),
): Promise<string[]> {
  const res = await fetchFn(
    apiUrl(`/api/assets/${encodeURIComponent(assetId)}/drawing-parts/hidden`),
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ catalog, hidden }),
      cache: "no-store",
    },
  );
  if (!res.ok) throw new Error(`${res.status}`);
  const body: unknown = await res.json();
  const list =
    typeof body === "object" && body !== null && "hidden" in body
      ? (body as { hidden: unknown }).hidden
      : null;
  if (!Array.isArray(list)) throw new Error("not a hidden answer");
  return list.filter((k): k is string => typeof k === "string");
}
