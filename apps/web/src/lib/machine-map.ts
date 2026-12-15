// What a mechanism of the device's machine map mentions, on the machine's page (contracts §181.2).
// The device names a mechanism with free text a mechanic typed («Gate 2»); LK Up has no binding from
// that name to an asset (`lk_bindings` is not built), so a tap on its chip finds the records that
// say the name: sub-assets and positions of the machine, its open work orders and open requests,
// the documents linked to those assets, and the machine's own parts, by the same text match. Pure
// functions over the replica's rows; the sheet says in words that this is a match by name.

import type { EditableState } from "@lkup/sync";
import { type DocumentIndex, type LinkedDocument, linkedDocuments } from "./documents.tsx";
import { isOpenRequest } from "./open-reports.ts";
import { windowScope } from "./pm-window.ts";
import { reportedAt } from "./requests.tsx";
import { compareWorkOrders, isOpenWork, statusOf } from "./work-orders.tsx";

/** How many records of a kind the sheet lists before «N more». */
export const MAP_SHOWN = 10;

/** A name shorter than this (after white space is collapsed) matches nothing: «A» is in every text. */
export const MAP_NAME_MIN = 3;

/** A text as the match reads it: lower case, every run of white space one space, trimmed. */
export function matchKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Whether `text` mentions the group: the group's name, as `matchKey` reads it, is a substring of the
 * text so read. A name under `MAP_NAME_MIN` characters, and a missing text, match nothing.
 */
export function mentionsGroup(text: string | null | undefined, group: string): boolean {
  const name = matchKey(group);
  if ([...name].length < MAP_NAME_MIN) return false;
  if (typeof text !== "string" || text === "") return false;
  return matchKey(text).includes(name);
}

/** The first `MAP_SHOWN` of a list and how many more there are. */
export interface Capped<T> {
  shown: T[];
  more: number;
}

function capped<T>(list: readonly T[]): Capped<T> {
  return { shown: list.slice(0, MAP_SHOWN), more: Math.max(0, list.length - MAP_SHOWN) };
}

/** A part of the machine's Parts section, as the sheet needs it. */
export interface MentionedPart {
  id: string;
  code: string | null;
  name: string;
}

/** What the sheet needs from the replica. */
export interface MapSources {
  /** The machine (the asset whose page it is). */
  assetId: string;
  /** Every asset of the replica, deleted ones too (the tree the scope is read from). */
  assets: readonly EditableState[];
  /** The live work orders. */
  workOrders: readonly EditableState[];
  /** The live requests (remarks are left out by `isOpenRequest`). */
  requests: readonly EditableState[];
  documents: DocumentIndex;
  /** The parts of the machine's Parts section (its BOM lines and the parts that fit it). */
  parts: readonly MentionedPart[];
}

/** The records that mention one group, each list capped. */
export interface MapMentions {
  /** Sub-assets and positions under the machine (the machine itself never). */
  assets: Capped<EditableState>;
  workOrders: Capped<EditableState>;
  requests: Capped<EditableState>;
  documents: Capped<LinkedDocument>;
  parts: Capped<MentionedPart>;
  /** True when nothing at all mentions the group. */
  none: boolean;
}

function text(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = fields[key];
  return typeof value === "string" ? value : null;
}

/**
 * The records that mention `group` (contracts §181.2). The scope is §163.1's: a machine counts
 * itself and everything under it, a sub-assembly or a position itself only. Work orders are the open
 * ones (`open`, `in_progress`, `on_hold`), requests the open ones (`new`, `accepted`), both matched
 * by title or description; documents are the live ones linked to an asset of the scope, matched by
 * title; assets and parts by name.
 */
export function mapMentions(group: string, src: MapSources): MapMentions {
  const scope = windowScope(src.assetId, src.assets);
  const inScope = (fields: Readonly<Record<string, unknown>>): boolean => {
    const asset = text(fields, "asset_id");
    return asset !== null && scope.has(asset);
  };

  const assets = src.assets
    .filter(
      (a) =>
        a.cls === "editable" &&
        a.fields.deleted_at == null &&
        a.entity_id !== src.assetId &&
        scope.has(a.entity_id) &&
        mentionsGroup(text(a.fields, "name"), group),
    )
    .sort((a, b) => (text(a.fields, "name") ?? "").localeCompare(text(b.fields, "name") ?? ""));

  const workOrders = src.workOrders
    .filter(
      (wo) =>
        wo.fields.deleted_at == null &&
        isOpenWork(statusOf(wo)) &&
        inScope(wo.fields) &&
        (mentionsGroup(text(wo.fields, "title"), group) ||
          mentionsGroup(text(wo.fields, "description"), group)),
    )
    .sort(compareWorkOrders);

  const requests = src.requests
    .filter(
      (r) =>
        r.fields.deleted_at == null &&
        isOpenRequest(r) &&
        inScope(r.fields) &&
        (mentionsGroup(text(r.fields, "title"), group) ||
          mentionsGroup(text(r.fields, "description"), group)),
    )
    .sort((a, b) => reportedAt(b) - reportedAt(a));

  const documents = linkedDocuments(
    src.documents,
    [...scope].map((id) => ({ entity: "asset" as const, id })),
  ).filter((item) => mentionsGroup(item.document.title, group));

  const parts = src.parts.filter((p) => mentionsGroup(p.name, group));

  return {
    assets: capped(assets),
    workOrders: capped(workOrders),
    requests: capped(requests),
    documents: capped(documents),
    parts: capped(parts),
    none:
      assets.length === 0 &&
      workOrders.length === 0 &&
      requests.length === 0 &&
      documents.length === 0 &&
      parts.length === 0,
  };
}
