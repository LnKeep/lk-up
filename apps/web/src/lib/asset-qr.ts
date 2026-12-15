// The asset label QR (plan 5.8, contracts §21): `https://qr.linekeeper.net/a/<asset ulid>?s=<instance_id>`.
// The host is the owner's decision of 2026-09-27 (a dedicated host for printed codes; `go.` is the
// LK Go product path). The in-app scanner parses it itself; a phone camera without the app reaches
// the page once it is published (cloud, plan 5.4). Every label also carries the code in plain text,
// so a bare `A-0042` typed or scanned resolves through the replica.

/** Scheme + host + path prefix of an asset QR. */
export const ASSET_QR_BASE = "https://qr.linekeeper.net/a/";

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const HOST = "qr.linekeeper.net";

/** What a scanned or typed text names. */
export type AssetQrTarget = { id: string; instance_id: string | null } | { code: string };

/** The QR text for an asset of this server. */
export function formatAssetQr(id: string, instanceId: string): string {
  return `${ASSET_QR_BASE}${encodeURIComponent(id)}?s=${encodeURIComponent(instanceId)}`;
}

/** The longest code the schema allows (`Code` in @lkup/schema). */
const MAX_CODE = 64;

/**
 * Reads a scanned or typed text: an asset QR URL (http or https, any case of the host, with or
 * without `?s=`) → `{ id, instance_id }`; a bare ULID → `{ id, instance_id: null }`; a short
 * one-line text → `{ code }` (the replica resolves it). Anything else (another site's URL, an
 * empty text, a paragraph) → null.
 */
export function parseAssetQr(text: string): AssetQrTarget | null {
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
    const match = /^\/a\/([^/]+)\/?$/.exec(url.pathname);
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
  return { code: value };
}

/** Normalised form for comparing codes: trimmed, upper case. */
export function codeKey(code: string): string {
  return code.trim().toUpperCase();
}
