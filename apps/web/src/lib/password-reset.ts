// Client of the password reset routes (contracts §65.1) and of the sign-in options: whether the server
// mails reset links and the single sign-on provider (`GET /api/sign-in/options`, contracts §120.12),
// "Forgot password?" (`POST /api/sign-in/forgot`, always 202 — the page never learns whether the
// address has an account) and the new password from the emailed link (`POST /api/sign-in/reset`).
// No session. Errors come back as `ResetError` with the server's code.

import { apiUrl } from "./server.ts";

export class ResetError extends Error {
  readonly status: number;
  /** The server's `error` (`reset_link_invalid`, `password_too_short`, …) or `network`. */
  readonly code: string;
  readonly retryAfterS: number | null;
  constructor(status: number, code: string, retryAfterS: number | null = null) {
    super(`${code} (HTTP ${status})`);
    this.name = "ResetError";
    this.status = status;
    this.code = code;
    this.retryAfterS = retryAfterS;
  }
}

type FetchLike = typeof fetch;

async function call(
  path: string,
  init: RequestInit | undefined,
  fetchFn: FetchLike,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(apiUrl(path), { cache: "no-store", ...init });
  } catch {
    throw new ResetError(0, "network");
  }
  if (res.ok) return res;
  let code = `http_${res.status}`;
  let retry: number | null = null;
  try {
    const body = (await res.json()) as { error?: unknown; retry_after_s?: unknown };
    if (typeof body.error === "string") code = body.error;
    if (typeof body.retry_after_s === "number") retry = body.retry_after_s;
  } catch {
    // Not JSON: keep the status code.
  }
  throw new ResetError(res.status, code, retry);
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", accept: "application/json" },
  body: JSON.stringify(body),
});

/** The provider as `GET /api/sign-in/options` shows it while single sign-on is on (contracts §120.10). */
export interface SsoOption {
  name: string;
  /** The one origin a flow starts and ends at (`redirect_base`'s origin). */
  redirect_origin: string;
  /** The iPhone app may sign in too (`app_enabled`, contracts §120.14): the native shell offers the button only then. */
  app: boolean;
}

export interface SignInOptions {
  reset_by_email: boolean;
  /** Null from a server without SSO or while it is off: the keys are left out there (contracts §120.10, §120.12). */
  sso: SsoOption | null;
  /** SSO is «required»: a person who is not an administrator cannot use a password here (contracts §120.9). */
  sso_required: boolean;
}

function readSso(value: unknown): SsoOption | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as { name?: unknown; redirect_origin?: unknown; app?: unknown };
  if (typeof v.name !== "string" || v.name === "") return null;
  if (typeof v.redirect_origin !== "string" || v.redirect_origin === "") return null;
  return { name: v.name, redirect_origin: v.redirect_origin, app: v.app === true };
}

/**
 * `GET /api/sign-in/options` (contracts §65.1, §120.10, §120.12): whether the server mails reset
 * links and the single sign-on provider. A server before 0.14 has no such route (404): all off.
 * A missing `sso` or `sso_required` key reads as off; «required» counts only with a provider.
 */
export async function fetchSignInOptions(fetchFn: FetchLike = fetch): Promise<SignInOptions> {
  try {
    const res = await call(
      "/api/sign-in/options",
      { headers: { accept: "application/json" } },
      fetchFn,
    );
    const body = (await res.json()) as {
      reset_by_email?: unknown;
      sso?: unknown;
      sso_required?: unknown;
    };
    const sso = readSso(body.sso);
    return {
      reset_by_email: body.reset_by_email === true,
      sso,
      sso_required: sso !== null && body.sso_required === true,
    };
  } catch (e) {
    if (e instanceof ResetError && e.status === 404) {
      return { reset_by_email: false, sso: null, sso_required: false };
    }
    throw e;
  }
}

/** Whether "Forgot password?" sends a link by email (SMTP on); false on a server without it. */
export async function fetchResetByEmail(fetchFn: FetchLike = fetch): Promise<boolean> {
  return (await fetchSignInOptions(fetchFn)).reset_by_email;
}

/** Asks for a link; resolves the same way whether or not the address has an account. */
export async function requestReset(email: string, fetchFn: FetchLike = fetch): Promise<void> {
  await call("/api/sign-in/forgot", json({ email: email.trim() }), fetchFn);
}

/** Sets the new password with the emailed token. */
export async function resetPassword(
  token: string,
  newPassword: string,
  fetchFn: FetchLike = fetch,
): Promise<void> {
  await call("/api/sign-in/reset", json({ token, new_password: newPassword }), fetchFn);
}
