// One resolver for everything that names a place to open (plan 5.8; contracts §21, §39): the text
// the in-app scanner read, a code typed into the Scan field, and a label link the phone's own
// camera handed to the app (`onAppLink` of `@lkup/mobile`, `shell/NativeConnectGate.tsx`). Pure:
// the text and the replica's view → where to navigate, or why not. The Scan screen words the
// errors; the shell's link opener sends a link that opened nothing to the Scan screen, so the
// same message shows on both paths.
//
// Agreed with the phase-2 session (2026-09-27): a machine opens `/assets/:id?from=scan` — the
// landing by role reads `from=scan` (contracts §39). A location label (`/l/`, `lib/label-qr.ts`,
// track QS) opens `/locations/:id?from=scan`; a part label (`/p/`, `lib/part-qr.ts`, track PT,
// contracts §35) opens `/parts/:id?from=scan`. A typed code resolves assets first, then locations,
// then parts.

import { type ConnectQr, parseConnectQr } from "@lkup/mobile";
import type { AssetRow, LocationRow } from "./asset-tree.ts";
import { parseLabelQr, resolveLabelTarget } from "./label-qr.ts";
import { isPartQrUrl, parsePartQr } from "./part-qr.ts";
import { type PartRef, partByBarcode } from "./parts.tsx";

export interface ScanContext {
  /** The live assets of the replica. */
  assets: readonly AssetRow[];
  /** The live locations of the replica (line and area labels, contracts §39); none = assets only. */
  locations?: readonly LocationRow[];
  /** This server's `instance_id` (`GET /api/health`), null while unknown. */
  instanceId: string | null;
  /** The live parts of the replica (contracts §35); none = no part labels or codes resolve. */
  parts?: readonly PartRef[];
  /** The Parts module (contracts §45): `false` = a part label or code says the module is off. */
  partsEnabled?: boolean;
}

export type ScanError =
  /** Not a plant QR, not a label, not a code. */
  | { code: "not_label" }
  /** A label printed by another LineKeeper Up server. */
  | { code: "other_instance" }
  /** Not in this device's replica: the code typed, or null when a label's id was unknown. */
  | { code: "not_found"; assetCode: string | null }
  /** A location label (`/l/`) whose id is not in this device's replica (contracts §39). */
  | { code: "location_not_found" }
  /** A part label (`/p/`) whose id is not in this device's replica (contracts §35). */
  | { code: "part_not_found" }
  /** A part label or code while the Parts module is off for the organization (contracts §45). */
  | { code: "parts_off" };

export type ScanTarget = {
  to: string;
  /** For `/connect`: the plant or invite QR it should act on. */
  state?: { connectQr: ConnectQr };
};

export type ScanResult = ScanTarget | { error: ScanError };

/** Where a scanned or typed text leads, given what this device knows. */
export function resolveScan(text: string, ctx: ScanContext): ScanResult {
  // Only the plant poster's own scheme: a bare https URL is a label or someone else's.
  if (/^\s*lkup:/i.test(text)) {
    const connectQr = parseConnectQr(text);
    if (connectQr) return { to: "/connect", state: { connectQr } };
  }
  // Contracts §35 (track PT): a part label (`/p/…`) opens the part; unknown here → not synced, or
  // another server's (the instance id tells them apart, as for a machine label).
  if (isPartQrUrl(text)) {
    if (ctx.partsEnabled === false) return { error: { code: "parts_off" } };
    const part = parsePartQr(text);
    const parts = ctx.parts ?? [];
    if (part && "id" in part) {
      const ref = parts.find((p) => p.id === part.id);
      // contracts §94.2: a merged duplicate's label opens the part it was merged into
      if (ref?.merged_into) return { to: `/parts/${ref.merged_into}?from=scan` };
      if (ref) return { to: `/parts/${part.id}?from=scan` };
      if (part.instance_id && ctx.instanceId && part.instance_id !== ctx.instanceId) {
        return { error: { code: "other_instance" } };
      }
    }
    return { error: { code: "part_not_found" } };
  }
  const target = parseLabelQr(text);
  if (!target) return { error: { code: "not_label" } };
  const found = resolveLabelTarget(target, ctx.assets, ctx.locations ?? [], ctx.instanceId);
  switch (found.kind) {
    case "asset":
      return { to: `/assets/${found.id}?from=scan` };
    case "location":
      return { to: `/locations/${found.id}?from=scan` };
    case "other_instance":
      return { error: { code: "other_instance" } };
    default: {
      if ("id" in target && target.kind === "location") {
        return { error: { code: "location_not_found" } };
      }
      // A typed code neither machine nor location knows may be a part's (`P-0042`, contracts §35),
      // or the vendor's barcode on its box — the manufacturer part number (contracts §139.1).
      const part = found.code ? partByBarcode(ctx.parts ?? [], found.code) : undefined;
      if (part) {
        if (ctx.partsEnabled === false) return { error: { code: "parts_off" } };
        return { to: `/parts/${part.id}?from=scan` };
      }
      return { error: { code: "not_found", assetCode: found.code } };
    }
  }
}
