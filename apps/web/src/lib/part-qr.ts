// The part label QR (plan 5.8, contracts §35): `https://qr.linekeeper.net/p/<part ulid>?s=<instance_id>`,
// the asset label's host and shape with `/p/` for parts (the host is frozen: printed labels are
// permanent; `lib/asset-qr.ts` holds the decision). The in-app scanner and the shell's link opener
// resolve it through `lib/asset-open.ts`; a bare `P-0042` typed or scanned resolves through the
// replica by code, upper-cased. This file is the pure parser and formatter only.

import { codeKey } from "./asset-qr.ts";

/** Scheme + host + path prefix of a part QR. */
export const PART_QR_BASE = "https://qr.linekeeper.net/p/";

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const HOST = "qr.linekeeper.net";
/** The longest code the schema allows (`Code` in @lkup/schema). */
const MAX_CODE = 64;

/** What a scanned or typed text names: a part of a server, or a code to look up. */
export type PartQrTarget = { id: string; instance_id: string | null } | { code: string };

/** The QR text for a part of this server. */
export function formatPartQr(id: string, instanceId: string): string {
  return `${PART_QR_BASE}${encodeURIComponent(id)}?s=${encodeURIComponent(instanceId)}`;
}

/** True for a URL of the part label shape (`/p/…` on the qr host), whatever it names. */
export function isPartQrUrl(text: string): boolean {
  const value = text.trim();
  if (!/^https?:/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.hostname.toLowerCase() === HOST && /^\/p\/[^/]+\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * Reads a scanned or typed text: a part QR URL (http or https, any case of the host, with or
 * without `?s=`) → `{ id, instance_id }`; a bare ULID → `{ id, instance_id: null }`; a short
 * one-line text → `{ code }` (the replica resolves it, upper-cased). Anything else (an asset
 * label, another site's URL, an empty text, a paragraph) → null.
 */
export function parsePartQr(text: string): PartQrTarget | null {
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
    const match = /^\/p\/([^/]+)\/?$/.exec(url.pathname);
    if (!match?.[1]) return null;
    const id = decodeURIComponent(match[1]).toUpperCase();
    if (!ULID.test(id)) return null;
    const s = url.searchParams.get("s");
    return { id, instance_id: s && s.trim() !== "" ? s.trim() : null };
  }
  if (ULID.test(value.toUpperCase()) && value.length === 26) {
    return { id: value.toUpperCase(), instance_id: null };
  }
  if (value.length > MAX_CODE || /[\r\n]/.test(value)) return null;
  return { code: codeKey(value) };
}
