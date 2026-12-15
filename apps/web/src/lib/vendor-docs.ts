// Vendor documents in the app (plan 6.1 П3; contracts §101.6, §101.8): the `vendor_document` rows
// of the replica, their files (`attachment_link { entity: "vendor_document" }`), the state of each
// on the reader's day (`vendorDocState` of @lkup/schema: «Expires in N days» in the last 30, red
// once expired), the form, and **`useVendorInsuranceWarning`** — the hook the contractor link of §99
// (track SGN) calls to warn the manager who makes a link that the vendor's insurance is missing,
// expired or about to expire. A warning only: nothing refuses the link on it.

import {
  type Actor,
  canWrite,
  isCalendarDate,
  VENDOR_DOCUMENT_KINDS,
  VENDOR_DOCUMENT_TITLE_MAX,
  VENDOR_PART_NOTE_MAX,
  type VendorDocumentKind,
  type VendorDocWarning,
  vendorInsuranceWarning,
} from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";
import { todayIn } from "./skills.ts";

export interface VendorDocRow {
  id: string;
  /** The vendor's scope (kept equal to it). */
  site_id: string | null;
  vendor_id: string;
  kind: VendorDocumentKind;
  title: string;
  /** `YYYY-MM-DD`, inclusive; null = does not expire. */
  valid_until: string | null;
  note: string | null;
  deleted: boolean;
}

function kindOf(v: unknown): VendorDocumentKind {
  return (VENDOR_DOCUMENT_KINDS as readonly unknown[]).includes(v)
    ? (v as VendorDocumentKind)
    : "other";
}

export function toVendorDocRow(s: EditableState): VendorDocRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    vendor_id: fieldString(s, "vendor_id") ?? "",
    kind: kindOf(s.fields.kind),
    title: fieldString(s, "title") ?? "",
    valid_until: fieldString(s, "valid_until"),
    note: fieldString(s, "note"),
    deleted: s.fields.deleted_at != null,
  };
}

/** Every vendor document of the replica (the read matrix decides which), deleted ones included. */
export function useVendorDocuments(): VendorDocRow[] {
  const states = useReplica("vendor_document");
  return useMemo(
    () => states.filter((s): s is EditableState => s.cls === "editable").map(toVendorDocRow),
    [states],
  );
}

/** The files of each document id (live attachment links), oldest first. */
export function useVendorDocFiles(): Map<string, Array<{ id: string; sha: string }>> {
  const links = useReplica("attachment_link");
  return useMemo(() => {
    const out = new Map<string, Array<{ id: string; sha: string }>>();
    for (const l of links) {
      if (l.cls !== "row" || l.retracted_by !== null || l.fields.retracts != null) continue;
      if (l.fields.entity !== "vendor_document") continue;
      const owner = l.fields.entity_id;
      const sha = l.fields.blob_sha;
      if (typeof owner !== "string" || typeof sha !== "string") continue;
      out.set(owner, [...(out.get(owner) ?? []), { id: l.entity_id, sha }]);
    }
    return out;
  }, [links]);
}

/**
 * Contracts §101.8, for §99 (SGN): the warning about vendor `vendorId`'s certificate of insurance
 * on the reader's day — missing, expired or expiring within 30 days — or null. Reads the replica
 * (a manager who may make a link reads the vendor and its documents). Never a reason to refuse.
 */
export function useVendorInsuranceWarning(vendorId: string | null): VendorDocWarning | null {
  const docs = useVendorDocuments();
  const today = todayIn(null);
  return useMemo(
    () => (vendorId ? vendorInsuranceWarning(docs, vendorId, today) : null),
    [docs, vendorId, today],
  );
}

/** May this person write a document of a vendor of scope `siteId`? */
export function mayWriteVendorDoc(actor: Actor | null, siteId: string | null): boolean {
  return actor !== null && canWrite(actor, "vendor_document", "create", { site_id: siteId }).ok;
}

// ----- the form -----

export interface VendorDocForm {
  kind: VendorDocumentKind;
  title: string;
  valid_until: string;
  note: string;
}

export function vendorDocForm(d: VendorDocRow | null, defaultTitle: string): VendorDocForm {
  return {
    kind: d?.kind ?? "insurance",
    title: d?.title ?? defaultTitle,
    valid_until: d?.valid_until ?? "",
    note: d?.note ?? "",
  };
}

export type VendorDocProblem = "title" | "date" | "long";

export function checkVendorDocForm(
  form: VendorDocForm,
): { field: keyof VendorDocForm; problem: VendorDocProblem } | null {
  const title = form.title.trim();
  if (title === "") return { field: "title", problem: "title" };
  if (title.length > VENDOR_DOCUMENT_TITLE_MAX) return { field: "title", problem: "long" };
  if (form.valid_until !== "" && !isCalendarDate(form.valid_until))
    return { field: "valid_until", problem: "date" };
  if (form.note.trim().length > VENDOR_PART_NOTE_MAX) return { field: "note", problem: "long" };
  return null;
}

/** The write that saves the form: a create in the vendor's scope, or an update of what changed. */
export function vendorDocWrite(
  form: VendorDocForm,
  vendor: { id: string; site_id: string | null },
  before: VendorDocRow | null,
): LocalWrite | null {
  const next = {
    kind: form.kind,
    title: form.title.trim().replace(/\s+/g, " "),
    valid_until: form.valid_until === "" ? null : form.valid_until,
    note: form.note.trim() === "" ? null : form.note.trim(),
  };
  if (before === null) {
    return {
      entity: "vendor_document",
      kind: "create",
      payload: { site_id: vendor.site_id, vendor_id: vendor.id, ...next },
    };
  }
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    if ((before[k as keyof VendorDocRow] ?? null) !== v) patch[k] = v;
  }
  return Object.keys(patch).length === 0
    ? null
    : { entity: "vendor_document", entity_id: before.id, kind: "update", payload: patch };
}

/**
 * Contracts §101.6: a vendor's scope change carries its live documents in the same `writeMany`
 * (the authority's `vendor_document_out_of_scope` keeps them in the vendor's scope).
 */
export function vendorScopeWrites(
  vendorId: string,
  siteId: string | null,
  docs: readonly VendorDocRow[],
): LocalWrite[] {
  return docs
    .filter((d) => d.vendor_id === vendorId && !d.deleted && d.site_id !== siteId)
    .map((d) => ({
      entity: "vendor_document",
      entity_id: d.id,
      kind: "update" as const,
      payload: { site_id: siteId },
    }));
}
