// Ed25519 for WebViews whose WebCrypto has no Ed25519 (contracts §3 As built 2026-10-09). The node
// key pair, every op signature and every receipt check (`@lkup/sync` crypto.ts) go through
// `crypto.subtle` with `{ name: "Ed25519" }`. Chromium shipped that algorithm in 137 (2025-05); the
// Android System WebView of older phones (Android 7 stays on 119 for good, the Android 16 emulator
// image ships 133) answers "Algorithm: Unrecognized name", and the app could not open its database.
// Here the five Ed25519 methods of `SubtleCrypto` are replaced by @noble/ed25519 on such a device;
// every other algorithm (AES-GCM, SHA-256, …) stays native. Key formats are the WebCrypto ones, so a
// key stored by the polyfill imports natively once the WebView is updated, and the other way round:
// raw 32 bytes for a public key, PKCS#8 (RFC 8410, the 16-byte prefix + the 32-byte seed) for a
// private key.

import * as ed from "@noble/ed25519";

const ED25519 = "Ed25519";

// noble hashes through the native SHA-512 of the real `SubtleCrypto`, bound here once: the methods
// refuse any other `this`, and the global `crypto.subtle` is what this module patches.
const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
ed.hashes.sha512Async = async (message: Uint8Array) =>
  new Uint8Array(await realDigest("SHA-512", message as BufferSource));

/** PKCS#8 PrivateKeyInfo for Ed25519 (RFC 8410 §7): everything before the 32-byte seed. */
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

/** A key object with the shape of `CryptoKey`; the bytes stay inside the module (a WeakMap). */
export class PolyfillEd25519Key {
  readonly algorithm = { name: ED25519 } as const;
  constructor(
    readonly type: "public" | "private",
    readonly extractable: boolean,
    readonly usages: KeyUsage[],
    bytes: Uint8Array,
  ) {
    keyBytes.set(this, bytes);
  }
}

const keyBytes = new WeakMap<PolyfillEd25519Key, Uint8Array>();

function bytesOf(key: unknown): Uint8Array {
  const bytes = key instanceof PolyfillEd25519Key ? keyBytes.get(key) : undefined;
  if (!bytes)
    throw new DOMException("key is not an Ed25519 key of this polyfill", "InvalidAccessError");
  return bytes;
}

function toBytes(data: BufferSource): Uint8Array {
  // `ArrayBuffer.isView` instead of `instanceof`: buffers from another realm (an iframe, jsdom) pass.
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

function isEd25519(algorithm: unknown): boolean {
  if (typeof algorithm === "string") return algorithm === ED25519;
  return (algorithm as { name?: unknown } | null)?.name === ED25519;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

export async function polyfillGenerateKey(
  extractable: boolean,
  usages: KeyUsage[],
): Promise<{ publicKey: PolyfillEd25519Key; privateKey: PolyfillEd25519Key }> {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const pub = await ed.getPublicKeyAsync(seed);
  return {
    publicKey: new PolyfillEd25519Key(
      "public",
      true,
      usages.filter((u) => u === "verify"),
      pub,
    ),
    privateKey: new PolyfillEd25519Key(
      "private",
      extractable,
      usages.filter((u) => u === "sign"),
      seed,
    ),
  };
}

export async function polyfillImportKey(
  format: string,
  data: BufferSource,
  extractable: boolean,
  usages: KeyUsage[],
): Promise<PolyfillEd25519Key> {
  const bytes = toBytes(data);
  if (format === "raw") {
    if (bytes.length !== 32)
      throw new DOMException("Ed25519 public key must be 32 bytes", "DataError");
    return new PolyfillEd25519Key("public", true, usages, bytes.slice());
  }
  if (format === "pkcs8") {
    const ok =
      bytes.length === PKCS8_PREFIX.length + 32 && PKCS8_PREFIX.every((b, i) => bytes[i] === b);
    if (!ok) throw new DOMException("not a PKCS#8 Ed25519 private key", "DataError");
    return new PolyfillEd25519Key("private", extractable, usages, bytes.slice(PKCS8_PREFIX.length));
  }
  throw new DOMException(
    `Ed25519 import format ${format} is not supported here`,
    "NotSupportedError",
  );
}

export async function polyfillExportKey(
  format: string,
  key: PolyfillEd25519Key,
): Promise<ArrayBuffer> {
  const bytes = bytesOf(key);
  if (format === "raw" && key.type === "public") return toArrayBuffer(bytes);
  if (format === "pkcs8" && key.type === "private") {
    if (!key.extractable) throw new DOMException("key is not extractable", "InvalidAccessError");
    const out = new Uint8Array(PKCS8_PREFIX.length + 32);
    out.set(PKCS8_PREFIX);
    out.set(bytes, PKCS8_PREFIX.length);
    return toArrayBuffer(out);
  }
  throw new DOMException(
    `cannot export a ${key.type} Ed25519 key as ${format}`,
    "NotSupportedError",
  );
}

export async function polyfillSign(
  key: PolyfillEd25519Key,
  data: BufferSource,
): Promise<ArrayBuffer> {
  if (key.type !== "private")
    throw new DOMException("sign needs a private key", "InvalidAccessError");
  return toArrayBuffer(await ed.signAsync(toBytes(data), bytesOf(key)));
}

export async function polyfillVerify(
  key: PolyfillEd25519Key,
  signature: BufferSource,
  data: BufferSource,
): Promise<boolean> {
  if (key.type !== "public")
    throw new DOMException("verify needs a public key", "InvalidAccessError");
  const sig = toBytes(signature);
  if (sig.length !== 64) return false;
  return ed.verifyAsync(sig, toBytes(data), bytesOf(key));
}

/** True when `subtle` can generate an Ed25519 key pair itself. */
export async function hasNativeEd25519(subtle: SubtleCrypto = crypto.subtle): Promise<boolean> {
  try {
    await subtle.generateKey({ name: ED25519 }, false, ["sign", "verify"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Replaces the Ed25519 branch of `subtle.generateKey` / `importKey` / `exportKey` / `sign` / `verify`;
 * other algorithms and other keys go to the native methods. Idempotent.
 */
export function installEd25519Polyfill(subtle: SubtleCrypto = crypto.subtle): void {
  const s = subtle as SubtleCrypto & { __lkupEd25519?: true };
  if (s.__lkupEd25519) return;
  s.__lkupEd25519 = true;
  // Bound to the real object: `SubtleCrypto` methods refuse any other `this`.
  const real = globalThis.crypto.subtle;
  const native = {
    generateKey: subtle.generateKey.bind(real),
    importKey: subtle.importKey.bind(real),
    exportKey: subtle.exportKey.bind(real),
    sign: subtle.sign.bind(real),
    verify: subtle.verify.bind(real),
  };
  const ours = (key: unknown) => key instanceof PolyfillEd25519Key;
  s.generateKey = ((algorithm: unknown, extractable: boolean, usages: KeyUsage[]) =>
    isEd25519(algorithm)
      ? polyfillGenerateKey(extractable, usages)
      : native.generateKey(algorithm as never, extractable, usages)) as SubtleCrypto["generateKey"];
  s.importKey = ((
    format: string,
    data: unknown,
    algorithm: unknown,
    extractable: boolean,
    usages: KeyUsage[],
  ) =>
    isEd25519(algorithm)
      ? polyfillImportKey(format, data as BufferSource, extractable, usages)
      : native.importKey(
          format as never,
          data as never,
          algorithm as never,
          extractable,
          usages,
        )) as SubtleCrypto["importKey"];
  s.exportKey = ((format: string, key: unknown) =>
    ours(key)
      ? polyfillExportKey(format, key as PolyfillEd25519Key)
      : native.exportKey(format as never, key as CryptoKey)) as SubtleCrypto["exportKey"];
  s.sign = ((algorithm: unknown, key: unknown, data: BufferSource) =>
    ours(key)
      ? polyfillSign(key as PolyfillEd25519Key, data)
      : native.sign(algorithm as never, key as CryptoKey, data)) as SubtleCrypto["sign"];
  s.verify = ((algorithm: unknown, key: unknown, signature: BufferSource, data: BufferSource) =>
    ours(key)
      ? polyfillVerify(key as PolyfillEd25519Key, signature, data)
      : native.verify(
          algorithm as never,
          key as CryptoKey,
          signature,
          data,
        )) as SubtleCrypto["verify"];
}

/** Called once at start, before the client database opens: installs the polyfill where needed. */
export async function ensureEd25519(
  subtle: SubtleCrypto = crypto.subtle,
): Promise<"native" | "polyfill"> {
  if (await hasNativeEd25519(subtle)) return "native";
  installEd25519Polyfill(subtle);
  return "polyfill";
}
