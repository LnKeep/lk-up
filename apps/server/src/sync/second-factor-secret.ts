// The TOTP secret at rest (contracts §121.14, decision 7 after the review, SP3). The server has to
// read the secret to check a code, but no copy of the database — a snapshot on a NAS or a USB disk,
// the `full` backup — may carry it in plain: it is stored as
//
//   v1:<base64url(nonce ‖ ciphertext ‖ tag)>
//
// AES-256-GCM, a random 12-byte nonce, the 16-byte tag, the key from HKDF-SHA256 over the
// instance's private key (salt «lkup second factor v1», info «totp-secret»), and the additional
// data «<table>:<person_id>» so that a row copied to another person or table does not open. The
// instance key is in the `keys` backup, not in the copies: a snapshot restored where the keys were
// not put back opens to nothing, and the store calls such a row «unreadable» (the person sets the
// authenticator up again). Pure, synchronous after the key is derived; no database in here.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export const SECRET_VERSION = "v1";
const PREFIX = `${SECRET_VERSION}:`;
const SALT = Buffer.from("lkup second factor v1", "ascii");
const INFO = Buffer.from("totp-secret", "ascii");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** HKDF-SHA256(ikm = the instance's private key bytes, salt, info) → the 32-byte AES key. */
export function deriveSecretKey(privateKeyBytes: Uint8Array): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", privateKeyBytes, SALT, INFO, KEY_BYTES));
}

/**
 * The key of an instance: its Ed25519 private key's raw 32 bytes (the JWK `d`), through
 * `deriveSecretKey`. The instance key is extractable (it is read from `instance.key`).
 */
export async function instanceSecretKey(privateKey: CryptoKey): Promise<Uint8Array> {
  const jwk = await globalThis.crypto.subtle.exportKey("jwk", privateKey);
  if (typeof jwk.d !== "string") throw new Error("the instance private key cannot be exported");
  return deriveSecretKey(new Uint8Array(Buffer.from(jwk.d, "base64url")));
}

function aad(table: string, personId: string): Buffer {
  return Buffer.from(`${table}:${personId}`, "utf8");
}

/** The stored form of a secret for a row of `table` belonging to `personId`. */
export function sealSecret(
  key: Uint8Array,
  table: string,
  personId: string,
  secret: string,
): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(table, personId));
  const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `${PREFIX}${Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64url")}`;
}

/** The secret, or null for anything that does not open: another key, person or table, a changed byte, another version. */
export function openSecret(
  key: Uint8Array,
  table: string,
  personId: string,
  stored: string,
): string | null {
  if (typeof stored !== "string" || !stored.startsWith(PREFIX)) return null;
  const encoded = stored.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const raw = Buffer.from(encoded, "base64url");
  if (raw.length < NONCE_BYTES + TAG_BYTES + 1) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, NONCE_BYTES));
    decipher.setAAD(aad(table, personId));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(raw.subarray(NONCE_BYTES, raw.length - TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}
