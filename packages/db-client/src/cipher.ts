// Outbox encryption at rest (plan 5.11; phase 1 tails §12). `SqlClientDb` stores `outbox.op`,
// `outbox.receipt` and `attention.item` through an `OutboxCipher`; this module is the AES-GCM
// implementation over a key provider, so the apps only have to say where a person's key lives
// (IndexedDB on the web, Keychain / Keystore on the phones).
//
// Stored form: `enc:v1:<base64 iv>:<base64 ciphertext>` — AES-GCM-256, a fresh 12-byte IV per
// value, and the row's `actor_id` as additional authenticated data, so a value cannot be moved to
// another person's row. A value without the prefix is plain JSON (a database written before the
// cipher existed) and stays readable. The bytes of a queued blob (contracts §23) use the same
// envelope over the raw bytes (`encryptBytes` / `decryptBytes`).

import { base64ToBytes } from "@lkup/sync";
import type { OutboxCipher } from "./types.ts";

export const ENC_PREFIX = "enc:v1:";
export const ENC_IV_BYTES = 12;

/** Thrown by `decrypt` for a malformed or tampered value, or one under another key. */
export class CipherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CipherError";
  }
}

export function isEncrypted(stored: string): boolean {
  return stored.startsWith(ENC_PREFIX);
}

/**
 * Thrown by `encrypt` when the person's key cannot be had right now and must not be made: the
 * device holds values sealed for that person, so a fresh key would orphan them (an iPhone's
 * Keychain answers "no such item" while the phone is locked). The write fails and is tried again.
 */
export class KeyUnavailableError extends Error {
  constructor(actorId: string) {
    super(`the outbox key of ${actorId} is not available`);
    this.name = "KeyUnavailableError";
  }
}

/** What a key is wanted for: `open` only reads values, `seal` writes one. */
export type KeyUse = "seal" | "open";

/**
 * Gives the AES-GCM key of a person, or null when there is none. `open` must never make one: a
 * value under a key that is gone stays unreadable, and a new key would not open it anyway.
 */
export type KeyProvider = (actorId: string, use: KeyUse) => Promise<CryptoKey | null>;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/**
 * Base64 of `bytes` in 32 KiB slices: a queued photo is megabytes, and one `fromCharCode` per
 * byte (the helper `@lkup/sync` uses for keys and signatures) is too slow for that.
 */
export function bytesToB64(bytes: Uint8Array): string {
  const step = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
}

/** The inverse of `bytesToB64`; throws on malformed input. */
export function b64ToBytes(b64: string): Uint8Array {
  return base64ToBytes(b64);
}

/** An `OutboxCipher` over WebCrypto (browsers, Capacitor WebViews, Node 20+). */
export function aesGcmOutboxCipher(keyFor: KeyProvider): OutboxCipher {
  const params = (iv: Uint8Array, actorId: string): AesGcmParams => ({
    name: "AES-GCM",
    iv: iv as BufferSource,
    additionalData: utf8.encode(actorId) as BufferSource,
  });
  const seal = async (actorId: string, plaintext: Uint8Array): Promise<string> => {
    const key = await keyFor(actorId, "seal");
    if (!key) throw new KeyUnavailableError(actorId);
    const iv = crypto.getRandomValues(new Uint8Array(ENC_IV_BYTES));
    const ciphertext = await crypto.subtle.encrypt(
      params(iv, actorId),
      key,
      plaintext as BufferSource,
    );
    return `${ENC_PREFIX}${bytesToB64(iv)}:${bytesToB64(new Uint8Array(ciphertext))}`;
  };
  const open = async (actorId: string, stored: string): Promise<Uint8Array> => {
    if (!isEncrypted(stored)) throw new CipherError("value is not encrypted");
    const parts = stored.slice(ENC_PREFIX.length).split(":");
    const [ivB64, ctB64] = parts;
    if (parts.length !== 2 || !ivB64 || !ctB64) throw new CipherError("malformed value");
    let iv: Uint8Array;
    let ciphertext: Uint8Array;
    try {
      iv = b64ToBytes(ivB64);
      ciphertext = b64ToBytes(ctB64);
    } catch {
      throw new CipherError("malformed value");
    }
    if (iv.byteLength !== ENC_IV_BYTES) throw new CipherError("malformed value");
    const key = await keyFor(actorId, "open");
    if (!key) throw new CipherError("no key for this person");
    try {
      const plaintext = await crypto.subtle.decrypt(
        params(iv, actorId),
        key,
        ciphertext as BufferSource,
      );
      return new Uint8Array(plaintext);
    } catch {
      throw new CipherError("decryption failed");
    }
  };
  return {
    encrypt: (actorId, plaintext) => seal(actorId, utf8.encode(plaintext)),
    async decrypt(actorId, stored) {
      return fromUtf8.decode(await open(actorId, stored));
    },
    encryptBytes: seal,
    decryptBytes: open,
  };
}

/** A fresh non-extractable AES-GCM-256 key (the shape every key store hands out). */
export function generateOutboxKey(extractable = false): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, extractable, [
    "encrypt",
    "decrypt",
  ]);
}

/** Imports 32 raw key bytes (a native secure store keeps bytes, not `CryptoKey`s). */
export function importOutboxKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.byteLength !== 32) throw new RangeError("an outbox key is 32 bytes");
  return crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
