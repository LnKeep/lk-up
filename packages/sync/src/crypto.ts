// Ed25519 and SHA-256 through WebCrypto (`globalThis.crypto.subtle`), available in Node 24, Bun and
// modern browsers — no dependency. Keys travel as base64: raw 32 bytes for public keys, PKCS#8 for
// private keys.

import {
  canonicalizeOp,
  canonicalizeReceipt,
  type Op,
  type Receipt,
  type UnsignedOp,
  type UnsignedReceipt,
} from "./op.ts";

const ED25519 = { name: "Ed25519" } as const;
const encoder = new TextEncoder();

export interface KeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  /** Raw public key, base64 — what the node registry stores. */
  publicKeyB64: string;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function generateKeyPair(): Promise<KeyPair> {
  const pair = (await globalThis.crypto.subtle.generateKey(ED25519, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    publicKeyB64: await exportPublicKeyB64(pair.publicKey),
  };
}

export async function exportPublicKeyB64(key: CryptoKey): Promise<string> {
  return bytesToBase64(new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", key)));
}

export function importPublicKeyB64(b64: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey("raw", base64ToBytes(b64), ED25519, true, ["verify"]);
}

export async function exportPrivateKeyB64(key: CryptoKey): Promise<string> {
  return bytesToBase64(new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", key)));
}

export function importPrivateKeyB64(b64: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey("pkcs8", base64ToBytes(b64), ED25519, true, ["sign"]);
}

export async function importKeyPair(publicKeyB64: string, privateKeyB64: string): Promise<KeyPair> {
  return {
    publicKey: await importPublicKeyB64(publicKeyB64),
    privateKey: await importPrivateKeyB64(privateKeyB64),
    publicKeyB64,
  };
}

export async function signBytes(privateKey: CryptoKey, data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const sig = await globalThis.crypto.subtle.sign(ED25519, privateKey, bytes as BufferSource);
  return bytesToBase64(new Uint8Array(sig));
}

export async function verifyBytes(
  publicKey: CryptoKey,
  data: string | Uint8Array,
  sigB64: string,
): Promise<boolean> {
  try {
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    return await globalThis.crypto.subtle.verify(
      ED25519,
      publicKey,
      base64ToBytes(sigB64),
      bytes as BufferSource,
    );
  } catch {
    // Malformed base64 or wrong signature length: treat as "does not verify".
    return false;
  }
}

/**
 * The bytes a device signs to prove it holds its key when a sign-in re-binds it to another person
 * (contracts §128.3): the node id and the moment, `at` an integer in epoch milliseconds.
 */
/**
 * The bytes a node signs to prove it holds its key (contracts §128.3, format 2 of 2026-10-09): the
 * server's instance id, the node id and the moment in epoch ms. Naming the server binds the proof
 * to it, as a WebAuthn assertion names its relying party: a proof made for one server verifies on
 * no other.
 */
export function nodeProofMessage(instanceId: string, nodeId: string, at: number): string {
  return `lkup-node-proof/2\n${instanceId}\n${nodeId}\n${at}`;
}

export async function signOp(unsigned: UnsignedOp, nodePrivateKey: CryptoKey): Promise<Op> {
  const sig = await signBytes(nodePrivateKey, canonicalizeOp(unsigned));
  return { ...unsigned, sig };
}

export function verifyOp(op: Op, nodePublicKey: CryptoKey): Promise<boolean> {
  return verifyBytes(nodePublicKey, canonicalizeOp(op), op.sig);
}

export async function signReceipt(
  unsigned: UnsignedReceipt,
  instancePrivateKey: CryptoKey,
): Promise<Receipt> {
  const sig = await signBytes(instancePrivateKey, canonicalizeReceipt(unsigned));
  return { ...unsigned, sig };
}

export function verifyReceipt(receipt: Receipt, instancePublicKey: CryptoKey): Promise<boolean> {
  return verifyBytes(instancePublicKey, canonicalizeReceipt(receipt), receipt.sig);
}
