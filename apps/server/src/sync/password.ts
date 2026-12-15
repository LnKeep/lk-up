// Password and PIN hashing (plan 5.5): scrypt from node:crypto, which Bun implements too, so the
// same code runs in the binary and under vitest on Node (`Bun.password` does not). The stored
// string is `scrypt$N$r$p$<salt>$<hash>` with base64url salt (16 bytes) and hash (32 bytes); the
// parameters travel with the hash so they can be raised later without a migration.

import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export const SCRYPT_N = 16384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
/** `N * r * 128` bytes plus headroom; the default 32 MiB is exactly the N=16384, r=8 need. */
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** Policy (plan 5.5): shown on Settings → Security and enforced by every password endpoint. */
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;
/** PIN: 4–6 digits, operators and technicians (plan 5.5). */
export const PIN_PATTERN = /^\d{4,6}$/;

const STORED = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function derive(
  password: string,
  salt: Uint8Array,
  n: number,
  r: number,
  p: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize("NFKC"),
      salt,
      HASH_BYTES,
      { N: n, r, p, maxmem: SCRYPT_MAXMEM },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

/** `scrypt$16384$8$1$<salt>$<hash>`; `salt` is injectable for the fixed test vector only. */
export async function hashPassword(password: string, salt?: Uint8Array): Promise<string> {
  const s = salt ?? new Uint8Array(randomBytes(SALT_BYTES));
  const key = await derive(password, s, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${b64url(s)}$${b64url(key)}`;
}

/**
 * A hash of the server's own parameters that no password matches (its hash is all zero bytes):
 * an unknown login at the sign-in verifies the typed password against it, so that it costs the
 * same one scrypt as a known login and does not answer faster.
 */
export const DUMMY_PASSWORD_HASH = `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${b64url(new Uint8Array(SALT_BYTES))}$${b64url(new Uint8Array(HASH_BYTES))}`;

/** False for a wrong password and for a stored value that is not ours (never throws). */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const m = stored === null ? null : STORED.exec(stored);
  if (!m?.[1] || !m[2] || !m[3] || !m[4] || !m[5]) return false;
  const n = Number(m[1]);
  const r = Number(m[2]);
  const p = Number(m[3]);
  if (![n, r, p].every((v) => Number.isInteger(v) && v > 0) || (n & (n - 1)) !== 0) return false;
  const salt = Buffer.from(m[4], "base64url");
  const expected = Buffer.from(m[5], "base64url");
  if (salt.length === 0 || expected.length !== HASH_BYTES) return false;
  try {
    const actual = await derive(password, salt, n, r, p);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export type PasswordProblem = "too_short" | "too_long";

/** The policy check every password endpoint runs; null when the password is acceptable. */
export function passwordProblem(password: string): PasswordProblem | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "too_short";
  if (password.length > MAX_PASSWORD_LENGTH) return "too_long";
  return null;
}

export function isValidPin(pin: unknown): pin is string {
  return typeof pin === "string" && PIN_PATTERN.test(pin);
}
