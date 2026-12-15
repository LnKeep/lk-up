// The sealed cursors of the REST API v1 lists (contracts §123.5 (e), §115.6; review of §123, M1).
//
// A list cursor names the last id a page WALKED — and a filtered page that ends on its scan budget
// walked ids the caller may not read. So a cursor is not data for the caller: it is sealed with
// AES-256-GCM (a fresh 12-byte nonce each, version byte 2, base64url), and what it is bound to goes
// in as the additional data — the resource, the digest of the filters and the token's person. A
// cursor carried to another resource, another filter set or another person, one a byte of which was
// changed, one forged from the public query and one an older server made (plain JSON, `v: 1`) does
// not open: the list answers `400 invalid_cursor` to all of them and never says which.
//
// The key is derived once per process by HKDF-SHA256 from the bytes of the instance's private key
// with the info `lkup api cursor v2`, so a cursor survives a restart and another instance's
// cursors do not open. Sync tokens (`epoch.seq`) are not cursors and keep their format.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { exportPrivateKeyB64, type KeyPair } from "@lkup/sync";
import type { SyncRuntime } from "./runtime.ts";

/** The HKDF info of the cursor key; the `v2` is the cursor format's version. */
export const CURSOR_KEY_INFO = "lkup api cursor v2";
/** The first byte of a sealed cursor. */
const FORMAT = 2;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** A sealed cursor is never longer than this (the lists' bodies are ~100 bytes). */
const CURSOR_CHARS_MAX = 2048;

/** What a cursor is bound to: opening it with anything else fails. */
export interface CursorBinding {
  /** The REST path of the resource. */
  resource: string;
  /** The whole sha256 digest of the filters of the listing (`listFilterHash` of `api-read.ts`, 64 hex). */
  filter: string;
  /** The token's person. */
  person: string;
}

const additionalData = (b: CursorBinding): Buffer =>
  Buffer.from(["lkup-cursor", String(FORMAT), b.resource, b.filter, b.person].join("\0"), "utf8");

export class CursorSealer {
  private readonly key: Buffer;

  private constructor(key: Buffer) {
    this.key = key;
  }

  /** The key of a secret: HKDF-SHA256, no salt, the info of `CURSOR_KEY_INFO`, 32 bytes. */
  static fromSecret(secret: Uint8Array): CursorSealer {
    const key = hkdfSync("sha256", secret, Buffer.alloc(0), CURSOR_KEY_INFO, 32);
    return new CursorSealer(Buffer.from(key));
  }

  /** The sealer of an instance: its private key's PKCS#8 bytes are the secret. */
  static async forInstance(instanceKey: KeyPair): Promise<CursorSealer> {
    const pkcs8 = Buffer.from(await exportPrivateKeyB64(instanceKey.privateKey), "base64");
    return CursorSealer.fromSecret(pkcs8);
  }

  /** The cursor for `body` (which gets `v: 2`), bound to `binding`. */
  seal(body: Record<string, unknown>, binding: CursorBinding): string {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(additionalData(binding));
    const sealed = Buffer.concat([
      cipher.update(JSON.stringify({ v: FORMAT, ...body }), "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([Buffer.from([FORMAT]), nonce, sealed, cipher.getAuthTag()]).toString(
      "base64url",
    );
  }

  /** The body of a cursor that opens with `binding`, or null for anything else. */
  open(raw: string, binding: CursorBinding): Record<string, unknown> | null {
    if (raw.length === 0 || raw.length > CURSOR_CHARS_MAX || !/^[A-Za-z0-9_-]+$/.test(raw)) {
      return null;
    }
    const bytes = Buffer.from(raw, "base64url");
    if (bytes.length < 1 + NONCE_BYTES + TAG_BYTES + 2 || bytes[0] !== FORMAT) return null;
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        bytes.subarray(1, 1 + NONCE_BYTES),
        { authTagLength: TAG_BYTES },
      );
      decipher.setAAD(additionalData(binding));
      decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
      const plain = Buffer.concat([
        decipher.update(bytes.subarray(1 + NONCE_BYTES, bytes.length - TAG_BYTES)),
        decipher.final(),
      ]);
      const body: unknown = JSON.parse(plain.toString("utf8"));
      if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
      return (body as Record<string, unknown>).v === FORMAT
        ? (body as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
}

const sealers = new WeakMap<SyncRuntime, Promise<CursorSealer>>();

/** The one sealer of a runtime, derived on first use and kept for the process. */
export function cursorSealerOf(runtime: SyncRuntime): Promise<CursorSealer> {
  let sealer = sealers.get(runtime);
  if (!sealer) {
    sealer = CursorSealer.forInstance(runtime.instanceKey);
    sealers.set(runtime, sealer);
  }
  return sealer;
}
