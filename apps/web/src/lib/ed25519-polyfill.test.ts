import {
  exportPrivateKeyB64,
  generateKeyPair,
  importKeyPair,
  signBytes,
  verifyBytes,
} from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  ensureEd25519,
  installEd25519Polyfill,
  PolyfillEd25519Key,
  polyfillExportKey,
  polyfillGenerateKey,
  polyfillImportKey,
  polyfillSign,
  polyfillVerify,
} from "./ed25519-polyfill.ts";

const text = new TextEncoder().encode("lkup-node-proof/1\n01HX\n1700000000000");

describe("Ed25519 polyfill (contracts §3, Android WebView without WebCrypto Ed25519)", () => {
  it("keys and signatures are interchangeable with native WebCrypto (Node has Ed25519)", async () => {
    const ours = await polyfillGenerateKey(true, ["sign", "verify"]);
    const pkcs8 = await polyfillExportKey("pkcs8", ours.privateKey);
    const raw = await polyfillExportKey("raw", ours.publicKey);
    expect(new Uint8Array(pkcs8).length).toBe(48);
    expect(new Uint8Array(raw).length).toBe(32);
    // The native side imports what we exported and verifies what we signed.
    const nativePriv = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, [
      "sign",
    ]);
    const nativePub = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, true, [
      "verify",
    ]);
    const sig = await polyfillSign(ours.privateKey, text);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, nativePub, sig, text)).toBe(true);
    // And we verify what the native side signed with the same key.
    const nativeSig = await crypto.subtle.sign({ name: "Ed25519" }, nativePriv, text);
    expect(await polyfillVerify(ours.publicKey, nativeSig, text)).toBe(true);
    expect(await polyfillVerify(ours.publicKey, nativeSig, new Uint8Array([1, 2, 3]))).toBe(false);
    // A key the native side made round-trips through our import.
    const nativePair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const nativePkcs8 = await crypto.subtle.exportKey("pkcs8", nativePair.privateKey);
    const imported = await polyfillImportKey("pkcs8", nativePkcs8, true, ["sign"]);
    expect(new Uint8Array(await polyfillExportKey("pkcs8", imported))).toEqual(
      new Uint8Array(nativePkcs8),
    );
    await expect(polyfillImportKey("pkcs8", new Uint8Array(10), true, ["sign"])).rejects.toThrow(
      /PKCS#8/,
    );
  });

  it("installed on a SubtleCrypto, @lkup/sync's helpers work end to end and other algorithms stay native", async () => {
    const fake = Object.create(crypto.subtle) as SubtleCrypto;
    installEd25519Polyfill(fake);
    installEd25519Polyfill(fake); // idempotent
    const pair = (await fake.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    expect(pair.privateKey).toBeInstanceOf(PolyfillEd25519Key);
    const sig = await fake.sign({ name: "Ed25519" }, pair.privateKey, text);
    expect(await fake.verify({ name: "Ed25519" }, pair.publicKey, sig, text)).toBe(true);
    const aes = await fake.generateKey({ name: "AES-GCM", length: 256 }, true, [
      "encrypt",
      "decrypt",
    ]);
    expect(aes).not.toBeInstanceOf(PolyfillEd25519Key);
    expect(new Uint8Array(await fake.exportKey("raw", aes as CryptoKey)).length).toBe(32);
    // The sync package's own helpers through the patched object.
    const saved = globalThis.crypto.subtle;
    Object.defineProperty(globalThis.crypto, "subtle", { value: fake, configurable: true });
    try {
      const keys = await generateKeyPair();
      const priv = await exportPrivateKeyB64(keys.privateKey);
      const again = await importKeyPair(keys.publicKeyB64, priv);
      const s = await signBytes(again.privateKey, "hello");
      expect(await verifyBytes(again.publicKey, "hello", s)).toBe(true);
      expect(await verifyBytes(again.publicKey, "hellp", s)).toBe(false);
    } finally {
      Object.defineProperty(globalThis.crypto, "subtle", { value: saved, configurable: true });
    }
  });

  it("ensureEd25519 leaves a capable SubtleCrypto alone and patches one that refuses Ed25519", async () => {
    expect(await ensureEd25519(crypto.subtle)).toBe("native");
    const refusing = Object.create(crypto.subtle) as SubtleCrypto;
    refusing.generateKey = (async (alg: unknown, ...rest: unknown[]) => {
      if ((alg as { name?: string }).name === "Ed25519")
        throw new DOMException("Algorithm: Unrecognized name", "NotSupportedError");
      return (crypto.subtle.generateKey as (...a: unknown[]) => Promise<unknown>)(alg, ...rest);
    }) as SubtleCrypto["generateKey"];
    expect(await ensureEd25519(refusing)).toBe("polyfill");
    const pair = (await refusing.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    expect(pair.publicKey).toBeInstanceOf(PolyfillEd25519Key);
  });
});
