import { isValidFingerprint } from "./trust";

/**
 * Pure helpers for the `/connect` screen (plan 5.3, 5.8; phase 1 contracts §4). No Capacitor
 * imports, so they run in any test environment and in the web bundle.
 */

/**
 * The plant QR: `lkup://connect?url=<https url>&fp=<sha256:...>&id=<instance_id>`, plus
 * `&invite=XXXX-XXXX` on the invite QR the macOS app shows next to a code (contracts §19).
 */
export const CONNECT_QR_SCHEME = "lkup:";
export const CONNECT_QR_HOST = "connect";

/** An invite code: eight base32 characters, written `XXXX-XXXX` (contracts §2.1). */
const INVITE_CODE = /^[A-Z2-7]{4}-?[A-Z2-7]{4}$/;

export interface ConnectQr {
  /** The server URL exactly as the QR carries it (`https://host:port`); normalise before use. */
  url: string;
  /** The CA SPKI fingerprint the poster was printed with, when present. */
  fingerprint?: string;
  /** The server's `instance_id`, when present. */
  instanceId?: string;
  /** A one-time invite code (`XXXX-XXXX`) the QR carries for the person scanning it, when present. */
  invite?: string;
}

/**
 * `XXXX-XXXX` from what a person typed or a QR carried (spaces dropped, upper case, the dash
 * optional on input), or null when it is not an invite code.
 */
export function normalizeInviteCode(text: string | null | undefined): string | null {
  const compact = (text ?? "").replace(/\s+/g, "").toUpperCase();
  if (!INVITE_CODE.test(compact)) return null;
  const digits = compact.replace("-", "");
  return `${digits.slice(0, 4)}-${digits.slice(4)}`;
}

/**
 * Parses the text of a scanned code. Accepts the `lkup://connect?...` form and, as a convenience
 * for hand-written stickers, a bare `https://host[:port]` URL (no fingerprint, no id). Returns
 * null for anything else, including a malformed `fp=`.
 */
export function parseConnectQr(text: string): ConnectQr | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    return { url: `${parsed.protocol}//${parsed.host}` };
  }
  if (parsed.protocol !== CONNECT_QR_SCHEME) return null;
  // `URL` treats an unknown scheme as non-special: the host is what follows `//`.
  const host = parsed.host !== "" ? parsed.host : parsed.pathname.replace(/^\/+/, "");
  if (host !== CONNECT_QR_HOST) return null;
  const url = parsed.searchParams.get("url")?.trim() ?? "";
  if (url === "") return null;
  let server: URL;
  try {
    server = new URL(url);
  } catch {
    return null;
  }
  if (server.protocol !== "https:" && server.protocol !== "http:") return null;
  const result: ConnectQr = { url: `${server.protocol}//${server.host}` };
  const fp = parsed.searchParams.get("fp")?.trim();
  if (fp) {
    if (!isValidFingerprint(fp)) return null;
    result.fingerprint = fp;
  }
  const id = parsed.searchParams.get("id")?.trim();
  if (id) result.instanceId = id;
  // A malformed invite does not spoil the QR: the address and the fingerprint still count.
  const invite = normalizeInviteCode(parsed.searchParams.get("invite"));
  if (invite) result.invite = invite;
  return result;
}

/** Builds the QR text the server prints on the plant poster (the inverse of `parseConnectQr`). */
export function formatConnectQr(qr: ConnectQr): string {
  const params = new URLSearchParams({ url: qr.url });
  if (qr.fingerprint) params.set("fp", qr.fingerprint);
  if (qr.instanceId) params.set("id", qr.instanceId);
  if (qr.invite) params.set("invite", qr.invite);
  return `${CONNECT_QR_SCHEME}//${CONNECT_QR_HOST}?${params.toString()}`;
}

/**
 * The outcome of comparing a presented chain with the fingerprint the person expects:
 *  - `match`    — the expected fingerprint is in the chain (green lamp);
 *  - `unknown`  — nothing to compare with, the person decides by eye (amber lamp);
 *  - `mismatch` — an expectation exists and the chain does not contain it (red lamp).
 */
export type FingerprintMatch = "match" | "unknown" | "mismatch";

export function compareFingerprint(
  observed: readonly string[],
  expected: string | null | undefined,
): FingerprintMatch {
  const wanted = expected?.trim();
  if (!wanted) return "unknown";
  return observed.includes(wanted) ? "match" : "mismatch";
}

/**
 * The fingerprint to pin from a presented chain: the CA, which the server sends last (leaf first).
 * A single self-signed certificate is its own CA.
 */
export function pinnableFingerprint(fingerprints: readonly string[]): string | null {
  const last = fingerprints[fingerprints.length - 1];
  return last && isValidFingerprint(last) ? last : null;
}
