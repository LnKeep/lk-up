/**
 * The bearer session token handed out by `POST /api/pair` (phase 1 contracts §2.1). Kept in
 * localStorage on the web and inside the Capacitor WebView; the sync loop sends it on every request.
 * `authHeaders()` also carries `X-Lkup-Client` (tails §7), so every request to `/api/pair`,
 * `/api/session`, `/sync/*`, `/blobs/*` and `/api/admin/*` reports the app version.
 */

import { CLIENT_VERSION } from "./version.ts";

const STORAGE_KEY = "lkup.session_token";
export const CLIENT_HEADER = "X-Lkup-Client";

let cached: string | null | undefined;

export function getSessionToken(): string | null {
  if (cached !== undefined) return cached;
  try {
    cached = globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
  } catch {
    cached = null;
  }
  return cached;
}

export function setSessionToken(token: string): void {
  cached = token;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, token);
  } catch {
    // Storage blocked: the token still applies for this session.
  }
}

export function clearSessionToken(): void {
  cached = null;
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/** Headers for a request to the server: the app version, and the bearer token when signed in. */
export function authHeaders(): Record<string, string> {
  const token = getSessionToken();
  const headers: Record<string, string> = { [CLIENT_HEADER]: CLIENT_VERSION };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}
