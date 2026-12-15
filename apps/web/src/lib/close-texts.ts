// The last cause and action texts written on a machine (contracts §139.4): the Done sheet offers
// them as chips. Pure: the replica's work orders → up to three distinct texts, newest first.

import type { EditableState } from "@lkup/sync";

/** How many chips a field gets. */
export const CLOSE_PICKS = 3;

const CLOSED = new Set(["done", "closed"]);

/** When the work order was finished, for the order: closed, else done, else last updated. */
function finishedAt(wo: EditableState): number {
  for (const key of ["closed_at", "done_at", "updated_at"]) {
    const v = wo.fields[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return 0;
}

/**
 * The distinct `cause` or `action` texts of the done and closed work orders of `assetId` (the
 * current work order left out), newest first, at most `CLOSE_PICKS`; none without an asset.
 */
export function recentCloseTexts(
  workOrders: readonly EditableState[],
  assetId: string | null,
  field: "cause" | "action",
  exceptId: string,
): string[] {
  if (!assetId) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const done = workOrders
    .filter(
      (wo) =>
        wo.entity_id !== exceptId &&
        wo.fields.asset_id === assetId &&
        CLOSED.has(String(wo.fields.status ?? "")),
    )
    .sort((a, b) => finishedAt(b) - finishedAt(a));
  for (const wo of done) {
    const raw = wo.fields[field];
    const text = typeof raw === "string" ? raw.trim() : "";
    const key = text.toLowerCase();
    if (text === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= CLOSE_PICKS) break;
  }
  return out;
}
