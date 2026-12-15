// The second factor of a password sign-in (contracts §121): pure functions, no database, no clock
// of their own. TOTP per RFC 6238 (HMAC-SHA1, 6 digits, 30-second steps) over RFC 4226's HOTP,
// by `node:crypto` — no dependency; RFC 4648 base32 for the secret an authenticator app takes;
// the recovery codes; the policy; the `otpauth://` link. The store (`second-factor-store.ts`) and
// the routes (`second-factor-routes.ts`) call these and write the result in one synchronous block.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Role } from "@lkup/schema";
import { INVITE_ALPHABET } from "./auth.ts";

// ----- constants ------------------------------------------------------------------------------

export const TOTP_STEP_MS = 30_000;
export const TOTP_DIGITS = 6;
/** 160 bits, the size RFC 4226 recommends. */
export const TOTP_SECRET_BYTES = 20;
/** The set-up accepts a code from this many steps either side of the server's clock (±5 minutes). */
export const SETUP_WINDOW_STEPS = 10;
/** A set-up secret works this long (contracts §121.3). */
export const SETUP_TTL_MS = 10 * 60 * 1000;
/** Contracts §121.3: wrong confirms a set-up takes; the fifth deletes it. */
export const SETUP_ATTEMPTS = 5;
/** Contracts §121.6: wrong codes (any route) within one window after which TOTP is locked. */
export const TOTP_LOCK_AFTER = 10;
/** Contracts §121.6: the window of the wrong-code count, from the first failure of the count. */
export const TOTP_FAILURE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Contracts §121.6: at most one «a half session ended on a wrong code» mail per person per day. */
export const FACTOR_FAILED_MAIL_EVERY_MS = 24 * 60 * 60 * 1000;
/** Contracts §121.5: wrong answers per address in 5 minutes before the factor routes answer 429. */
export const FACTOR_IP_ATTEMPTS = 20;
/** Contracts §121.4: recovery codes per person. */
export const RECOVERY_CODES = 10;
export const RECOVERY_CODE_LENGTH = 12;
/** Contracts §121.5: the half session — its life, the wrong answers it takes, how many may be open. */
export const FACTOR_TTL_MS = 5 * 60 * 1000;
export const FACTOR_ATTEMPTS = 5;
export const FACTOR_OPEN_MAX = 5;
/** Rows of the challenge tables expired for this long are deleted at each insert. */
export const FACTOR_KEEP_EXPIRED_MS = 24 * 60 * 60 * 1000;
/**
 * `426 client_too_old` for a person who needs a factor: the first release that sends `second_factor: 1`.
 * The release that first carries the factor must have exactly this number — the integrator checks it
 * at the tag (an old phone is told to install this version; it must exist).
 */
export const SECOND_FACTOR_CLIENT = "0.18.0";
/** The wrong-code warning shows from this many seconds of difference (contracts §121.3). */
export const CLOCK_WARNING_S = 60;
export const OTPAUTH_ISSUER = "LineKeeper Up";
/** The half session's handle: 32 random bytes, base64url. */
export const FACTOR_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Contracts §121.2: whom the organisation asks for a second factor. */
export const SECOND_FACTOR_POLICIES = ["optional", "admins", "managers", "everyone"] as const;
export type SecondFactorPolicy = (typeof SECOND_FACTOR_POLICIES)[number];

export function isSecondFactorPolicy(value: unknown): value is SecondFactorPolicy {
  return typeof value === "string" && (SECOND_FACTOR_POLICIES as readonly string[]).includes(value);
}

/**
 * The roles that may have a password and so a factor (contracts §121.2) — the same list as
 * `PASSWORD_ROLES` of the runtime (a test keeps them equal); written here so that this module
 * imports nothing from the runtime.
 */
export const FACTOR_ROLES: readonly Role[] = ["viewer", "technician", "manager", "admin"];

/**
 * Contracts §121.2: does the policy require a factor of a person whose highest membership has this
 * base role? `optional` → never; `admins` → admin; `managers` → manager or admin; `everyone` → any
 * role that may have a password. A role outside the list (an operator, no membership) is never asked.
 */
export function factorRequired(policy: SecondFactorPolicy, role: Role | null): boolean {
  if (role === null || !FACTOR_ROLES.includes(role)) return false;
  switch (policy) {
    case "optional":
      return false;
    case "admins":
      return role === "admin";
    case "managers":
      return role === "manager" || role === "admin";
    case "everyone":
      return true;
  }
}

// ----- RFC 4648 base32 -----------------------------------------------------------------------

/** RFC 4648 base32, upper case, no padding. */
export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += INVITE_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += INVITE_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Accepts lower case, spaces and `=`; anything else outside the alphabet is null. */
export function base32Decode(text: string): Uint8Array | null {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const index = INVITE_ALPHABET.indexOf(ch);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Uint8Array.from(out);
}

/** A fresh TOTP secret as base32: 32 characters. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(TOTP_SECRET_BYTES));
}

// ----- HOTP / TOTP ---------------------------------------------------------------------------

/** RFC 4226: HMAC-SHA1 over the 8-byte big-endian counter, dynamic truncation, `% 10^digits`. */
export function hotp(key: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(counter))));
  const mac = createHmac("sha1", key).update(message).digest();
  const offset = (mac[19] ?? 0) & 0x0f;
  const binary =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    (((mac[offset + 1] ?? 0) & 0xff) << 16) |
    (((mac[offset + 2] ?? 0) & 0xff) << 8) |
    ((mac[offset + 3] ?? 0) & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** The 30-second step a time falls in: `floor(now / 30 000)`. */
export function stepOf(nowMs: number): number {
  return Math.floor(nowMs / TOTP_STEP_MS);
}

/** The code of one step. */
export function totpCode(secretB32: string, step: number, digits = TOTP_DIGITS): string | null {
  const key = base32Decode(secretB32);
  return key ? hotp(key, step, digits) : null;
}

/** The code as typed: spaces and `-` removed; null unless exactly six digits. */
export function normalizeTotpCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(code) ? code : null;
}

function sameCode(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** What `second_factor` keeps between attempts. */
export interface TotpState {
  last_step: number;
  drift_steps: number;
  failures: number;
  /** The time of the first failure of the current count; null when there is none. */
  failures_since: number | null;
  locked_at: number | null;
}

export type TotpAttempt =
  /** Not six digits: `400 invalid`, nothing counted. */
  | { outcome: "invalid" }
  /** TOTP is locked: refused even with the right code; nothing changes. */
  | { outcome: "locked" }
  /** The code is right and new: `next` replaces the state (the failure count is left as it was). */
  | { outcome: "accepted"; step: number; next: TotpState }
  /** Wrong, or right but already used / too old: `next` has one more failure; `locked_now` at the tenth. */
  | { outcome: "wrong"; next: TotpState; locked_now: boolean };

/**
 * Contracts §121.3, §121.6: one attempt at a TOTP code against the stored state. The server's clock
 * decides: `T = floor(now / 30 s)`; the candidates are `T + d − 1`, `T + d`, `T + d + 1` for the
 * stored drift `d` and `T − 1`, `T`, `T + 1` (a server clock corrected after the set-up must not
 * leave the person locked out: the window re-centres at the next right code). The candidates are
 * a function of public state only (deduped before the secret is touched); every one is computed
 * and compared in constant time, no early exit; only a step above `last_step` counts (a code is
 * accepted once; an older step after a newer one never). The highest matching step wins.
 * Accepted: `last_step = s`, `drift_steps = s − T` within the set-up window; the failure count is
 * not reset by a TOTP success (contracts §121.6: guessing must not be undone by the person's own
 * sign-in). A wrong code opens the seven-day window of the count when there is none or the
 * window's first failure is older than seven days (`failures = 1`), else adds one; the tenth locks.
 * The function is pure; the caller reads the row, calls it and writes `next` in one synchronous
 * block.
 */
export function checkTotp(
  row: TotpState & { totp_secret: string },
  rawCode: unknown,
  now: number,
): TotpAttempt {
  const code = normalizeTotpCode(rawCode);
  if (code === null) return { outcome: "invalid" };
  if (row.locked_at !== null) return { outcome: "locked" };
  const key = base32Decode(row.totp_secret);
  const t = stepOf(now);
  const d = row.drift_steps;
  const steps = [...new Set([t + d - 1, t + d, t + d + 1, t - 1, t, t + 1])];
  let accepted: number | null = null;
  for (const s of steps) {
    const candidate = hotp(key ?? new Uint8Array(TOTP_SECRET_BYTES), s);
    // Every candidate is compared; the highest matching step above `last_step` wins.
    const match = sameCode(candidate, code) && key !== null && s >= 0 && s > row.last_step;
    if (match && (accepted === null || s > accepted)) accepted = s;
  }
  if (accepted !== null) {
    const drift = Math.max(-SETUP_WINDOW_STEPS, Math.min(SETUP_WINDOW_STEPS, accepted - t));
    return {
      outcome: "accepted",
      step: accepted,
      next: {
        last_step: accepted,
        drift_steps: drift,
        failures: row.failures,
        failures_since: row.failures_since,
        locked_at: null,
      },
    };
  }
  const fresh = row.failures_since === null || now - row.failures_since > TOTP_FAILURE_WINDOW_MS;
  const failures = fresh ? 1 : row.failures + 1;
  const lockNow = failures >= TOTP_LOCK_AFTER;
  return {
    outcome: "wrong",
    locked_now: lockNow,
    next: {
      last_step: row.last_step,
      drift_steps: row.drift_steps,
      failures,
      failures_since: fresh ? now : row.failures_since,
      locked_at: lockNow ? now : null,
    },
  };
}

export type TotpSetupCheck =
  | { outcome: "invalid" }
  | { outcome: "wrong" }
  | { outcome: "accepted"; step: number; drift_steps: number; clock_offset_s: number };

/**
 * Contracts §121.3: the confirmation of a set-up accepts a code of any step in `[T − 10, T + 10]`
 * (a phone whose clock is a few minutes off still enrols), stores `drift_steps = s − T` and
 * `last_step = s`, and reports `clock_offset_s = (s − T) × 30` for the page's warning. All 21
 * candidates are computed and compared; the nearest to `T` wins.
 */
export function checkTotpSetup(secretB32: string, rawCode: unknown, now: number): TotpSetupCheck {
  const code = normalizeTotpCode(rawCode);
  if (code === null) return { outcome: "invalid" };
  const key = base32Decode(secretB32);
  const t = stepOf(now);
  let accepted: number | null = null;
  for (let s = t - SETUP_WINDOW_STEPS; s <= t + SETUP_WINDOW_STEPS; s++) {
    const candidate = hotp(key ?? new Uint8Array(TOTP_SECRET_BYTES), s);
    const match = sameCode(candidate, code) && key !== null && s >= 0;
    if (match && (accepted === null || Math.abs(s - t) < Math.abs(accepted - t))) accepted = s;
  }
  if (accepted === null) return { outcome: "wrong" };
  return {
    outcome: "accepted",
    step: accepted,
    drift_steps: accepted - t,
    clock_offset_s: (accepted - t) * (TOTP_STEP_MS / 1000),
  };
}

// ----- the authenticator link ------------------------------------------------------------------

/** The account part of the label: «<email, else name> (<org name>)», `:` as a space, ≤ 100 characters. */
export function otpauthAccount(login: string, org: string | null): string {
  const text = `${login}${org ? ` (${org})` : ""}`.replace(/:/g, " ").trim();
  return text.slice(0, 100);
}

/**
 * Contracts §121.3: `otpauth://totp/LineKeeper%20Up:<account>?secret=<B32>&issuer=LineKeeper%20Up
 * &algorithm=SHA1&digits=6&period=30` — SHA-1, six digits, 30 seconds, what every authenticator
 * app (Google, Microsoft, Apple Passwords, 1Password) assumes.
 */
export function otpauthUri(secretB32: string, account: string): string {
  const issuer = encodeURIComponent(OTPAUTH_ISSUER);
  return (
    `otpauth://totp/${issuer}:${encodeURIComponent(account)}` +
    `?secret=${secretB32}&issuer=${issuer}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_MS / 1000}`
  );
}

// ----- recovery codes --------------------------------------------------------------------------

/** One code: 12 characters of the invite alphabet, one random byte `% 32` each (256 is a multiple of 32: unbiased). */
export function newRecoveryCode(): string {
  const bytes = randomBytes(RECOVERY_CODE_LENGTH);
  let code = "";
  for (const b of bytes) code += INVITE_ALPHABET[b % 32];
  return code;
}

/** `XXXX-XXXX-XXXX`. */
export function formatRecoveryCode(normalized: string): string {
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8)}`;
}

/** Upper case without spaces and dashes; null unless 12 characters of the alphabet. */
export function normalizeRecoveryCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 64) return null;
  const code = raw.toUpperCase().replace(/[-\s]/g, "");
  if (code.length !== RECOVERY_CODE_LENGTH) return null;
  for (const ch of code) if (!INVITE_ALPHABET.includes(ch)) return null;
  return code;
}

/** sha256 (hex) of `"recovery:" + person_id + ":" + the normalised code` — a hash domain of its own. */
export function recoveryCodeHash(personId: string, normalized: string): string {
  return createHash("sha256").update(`recovery:${personId}:${normalized}`, "utf8").digest("hex");
}

/** A set of ten distinct codes, normalised (the caller formats them for display). */
export function newRecoveryCodeSet(): string[] {
  const set = new Set<string>();
  while (set.size < RECOVERY_CODES) set.add(newRecoveryCode());
  return [...set];
}

// ----- the half session's handle ---------------------------------------------------------------

/** 32 random bytes, base64url: 43 characters. */
export function newFactorToken(): string {
  return randomBytes(32).toString("base64url");
}

/** sha256 (hex) of `"factor:" + token` — never the hash domain of a session (`session:`). */
export function factorTokenHash(token: string): string {
  return createHash("sha256").update(`factor:${token}`, "utf8").digest("hex");
}

export function isFactorTokenFormat(value: unknown): value is string {
  return typeof value === "string" && FACTOR_TOKEN_RE.test(value);
}
