// Labels beyond the machine's (contracts §39, plan 5.8): a line or area label is
// `https://qr.linekeeper.net/l/<location ulid>?s=<instance id>`, next to the asset label's `/a/`
// (`asset-qr.ts`, frozen). `parseLabelQr` reads any label text: an asset or a location URL, a bare
// ULID, or a short typed code that the replica resolves — assets first, then locations, upper-cased.
// Pure: the scan resolver (`asset-open.ts`, the QR session's) calls it; no React, no fetch.

import { ASSET_QR_BASE, codeKey, parseAssetQr } from "./asset-qr.ts";
import type { AssetRow, LocationRow } from "./asset-tree.ts";

/** Scheme + host + path prefix of a location label. */
export const LOCATION_QR_BASE = "https://qr.linekeeper.net/l/";

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const HOST = "qr.linekeeper.net";

/** What a scanned or typed label names. */
export type LabelTarget =
  | { kind: "asset" | "location"; id: string; instance_id: string | null }
  | { code: string };

/** The QR text of a location label of this server. */
export function formatLocationQr(id: string, instanceId: string): string {
  return `${LOCATION_QR_BASE}${encodeURIComponent(id)}?s=${encodeURIComponent(instanceId)}`;
}

/**
 * Reads a label: an asset URL → `{ kind: "asset" }` (through `parseAssetQr`), a location URL
 * (`/l/<ulid>`, http or https, any case of the host, with or without `?s=`) → `{ kind:
 * "location" }`, a bare ULID → an asset target (the replica tells which it is), a short one-line
 * text → `{ code }`. Another site's URL, an empty text or a paragraph → null.
 */
export function parseLabelQr(text: string): LabelTarget | null {
  const value = text.trim();
  if (value === "") return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.hostname.toLowerCase() !== HOST) return null;
    const location = /^\/l\/([^/]+)\/?$/.exec(url.pathname);
    if (location?.[1]) {
      const id = decodeURIComponent(location[1]).toUpperCase();
      if (!ULID.test(id)) return null;
      const s = url.searchParams.get("s");
      return { kind: "location", id, instance_id: s && s.trim() !== "" ? s.trim() : null };
    }
  }
  const asset = parseAssetQr(value);
  if (asset === null) return null;
  return "id" in asset ? { kind: "asset", id: asset.id, instance_id: asset.instance_id } : asset;
}

export type ResolvedLabel =
  | { kind: "asset"; id: string }
  | { kind: "location"; id: string }
  | { kind: "not_found"; code: string | null }
  | { kind: "other_instance" };

function byCode<T extends { id: string; code: string | null }>(
  rows: readonly T[],
  code: string,
): T | undefined {
  const key = codeKey(code);
  return rows.find((r) => r.code !== null && codeKey(r.code) === key);
}

/**
 * Where a label leads in this replica: the record the id names (an asset or a location); a label
 * printed by another server (`instance_id` differs) → `other_instance`; a typed code → the live
 * asset with that code, else the location with it (any case); else `not_found` with the code.
 */
export function resolveLabelTarget(
  target: LabelTarget,
  assets: readonly AssetRow[],
  locations: readonly LocationRow[],
  instanceId: string | null,
): ResolvedLabel {
  if ("id" in target) {
    if (target.kind === "location") {
      if (locations.some((l) => l.id === target.id)) return { kind: "location", id: target.id };
    } else {
      if (assets.some((a) => a.id === target.id)) return { kind: "asset", id: target.id };
      // A bare ULID carries no kind: it may be a location's.
      if (target.instance_id === null && locations.some((l) => l.id === target.id)) {
        return { kind: "location", id: target.id };
      }
    }
    if (target.instance_id && instanceId && target.instance_id !== instanceId) {
      return { kind: "other_instance" };
    }
    // A code that happens to look like a ULID.
    const asset = byCode(assets, target.id);
    if (asset) return { kind: "asset", id: asset.id };
    const location = byCode(locations, target.id);
    return location ? { kind: "location", id: location.id } : { kind: "not_found", code: null };
  }
  const asset = byCode(assets, target.code);
  if (asset) return { kind: "asset", id: asset.id };
  const location = byCode(locations, target.code);
  if (location) return { kind: "location", id: location.id };
  return { kind: "not_found", code: target.code };
}

export { ASSET_QR_BASE };
