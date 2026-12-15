// How complete an asset's card is (contracts §45 item 7; plan 3.3 item 16): ten named checks —
// code, location, category, manufacturer, model, serial, criticality, photo, at least one
// document link, at least one PM schedule — each worth a tenth. Pure: the page hands in the
// asset row and what it counted in the replica. `asset.completeness` in the schema stays
// untouched (never computed, never written).

export const COMPLETENESS_CHECKS = [
  "code",
  "location",
  "category",
  "manufacturer",
  "model",
  "serial",
  "criticality",
  "photo",
  "document",
  "pm",
] as const;

export type CompletenessCheck = (typeof COMPLETENESS_CHECKS)[number];

/** The fields the checks read; every one may be missing on rows built before its column. */
export interface CompletenessAsset {
  code?: string | null;
  location_id?: string | null;
  category_id?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  serial?: string | null;
  criticality?: string | null;
  photo_blob_sha?: string | null;
}

/** What the page counted in the replica for this asset. */
export interface CompletenessContext {
  /** Live document links of the asset (contracts §27). */
  documentLinks: number;
  /** Live PM schedules on the asset (contracts §24). */
  pmSchedules: number;
}

export interface Completeness {
  /** 0–100, whole; every check is worth the same. */
  percent: number;
  /** The checks not met, in the order of `COMPLETENESS_CHECKS`. */
  missing: CompletenessCheck[];
}

function filled(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

export function assetCompleteness(
  asset: CompletenessAsset,
  ctx: CompletenessContext,
): Completeness {
  const met: Record<CompletenessCheck, boolean> = {
    code: filled(asset.code),
    location: filled(asset.location_id),
    category: filled(asset.category_id),
    manufacturer: filled(asset.manufacturer),
    model: filled(asset.model),
    serial: filled(asset.serial),
    criticality: filled(asset.criticality),
    photo: filled(asset.photo_blob_sha),
    document: ctx.documentLinks > 0,
    pm: ctx.pmSchedules > 0,
  };
  const missing = COMPLETENESS_CHECKS.filter((check) => !met[check]);
  const done = COMPLETENESS_CHECKS.length - missing.length;
  return { percent: Math.round((100 * done) / COMPLETENESS_CHECKS.length), missing };
}
