// Contracts §121.14, decision 7 (reversed after the review, SP3): the TOTP secret is stored as
// `v1:<base64url(nonce ‖ ciphertext ‖ tag)>` — AES-256-GCM, a random 12-byte nonce, a key from
// HKDF-SHA256 over the instance's private key, the table and the person bound as additional data.

import { createDecipheriv, hkdfSync } from "node:crypto";
import { generateKeyPair } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  deriveSecretKey,
  instanceSecretKey,
  openSecret,
  SECRET_VERSION,
  sealSecret,
} from "./second-factor-secret.ts";

const IKM = Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 1);
const OTHER = Uint8Array.from({ length: 32 }, (_, i) => i * 11 + 3);
const PLAIN = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

describe("the key (HKDF-SHA256, salt «lkup second factor v1», info «totp-secret»)", () => {
  it("is the HKDF of the private key bytes with exactly those parameters, 32 bytes, and differs per instance", () => {
    const key = deriveSecretKey(IKM);
    expect(key).toHaveLength(32);
    const expected = Buffer.from(
      hkdfSync(
        "sha256",
        IKM,
        Buffer.from("lkup second factor v1", "ascii"),
        Buffer.from("totp-secret", "ascii"),
        32,
      ),
    );
    expect(Buffer.from(key).equals(expected)).toBe(true);
    expect(Buffer.from(deriveSecretKey(IKM)).equals(Buffer.from(key))).toBe(true);
    expect(Buffer.from(deriveSecretKey(OTHER)).equals(Buffer.from(key))).toBe(false);
  });

  it("comes from the instance's private key (the same key pair twice gives the same key, another pair another)", async () => {
    const a = await generateKeyPair();
    const b = await generateKeyPair();
    const k1 = await instanceSecretKey(a.privateKey);
    const k2 = await instanceSecretKey(a.privateKey);
    const k3 = await instanceSecretKey(b.privateKey);
    expect(k1).toHaveLength(32);
    expect(Buffer.from(k1).equals(Buffer.from(k2))).toBe(true);
    expect(Buffer.from(k1).equals(Buffer.from(k3))).toBe(false);
  });
});

describe("sealing", () => {
  const key = deriveSecretKey(IKM);

  it("round trip; the stored text is v1: and base64url of nonce (12) + ciphertext + tag (16), and holds no form of the secret", () => {
    const stored = sealSecret(key, "second_factor", "P1", PLAIN);
    expect(SECRET_VERSION).toBe("v1");
    expect(stored).toMatch(/^v1:[A-Za-z0-9_-]+$/);
    const raw = Buffer.from(stored.slice(3), "base64url");
    expect(raw.length).toBe(12 + PLAIN.length + 16);
    expect(openSecret(key, "second_factor", "P1", stored)).toBe(PLAIN);
    expect(stored).not.toContain(PLAIN);
    expect(raw.includes(Buffer.from(PLAIN))).toBe(false);
  });

  it("every seal has its own nonce", () => {
    const a = sealSecret(key, "second_factor", "P1", PLAIN);
    const b = sealSecret(key, "second_factor", "P1", PLAIN);
    expect(a).not.toBe(b);
    expect(openSecret(key, "second_factor", "P1", a)).toBe(PLAIN);
    expect(openSecret(key, "second_factor", "P1", b)).toBe(PLAIN);
  });

  it("binds the table and the person as additional data: «<table>:<person_id>»", () => {
    const stored = sealSecret(key, "second_factor", "P1", PLAIN);
    // an independent decipher with that exact additional data opens it
    const raw = Buffer.from(stored.slice(3), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from("second_factor:P1", "utf8"));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(12, raw.length - 16)),
      decipher.final(),
    ]).toString("utf8");
    expect(plain).toBe(PLAIN);
    // a row copied to another person, or into the other table, does not decrypt
    expect(openSecret(key, "second_factor", "P2", stored)).toBeNull();
    expect(openSecret(key, "second_factor_setup", "P1", stored)).toBeNull();
  });

  it("a wrong key, a changed tag, a changed ciphertext or nonce, a short value, a bad prefix or version: null, never a throw", () => {
    const stored = sealSecret(key, "second_factor", "P1", PLAIN);
    expect(openSecret(deriveSecretKey(OTHER), "second_factor", "P1", stored)).toBeNull();
    const raw = Buffer.from(stored.slice(3), "base64url");
    const flip = (i: number): string => {
      const copy = Buffer.from(raw);
      copy[i] = (copy[i] ?? 0) ^ 0x01;
      return `v1:${copy.toString("base64url")}`;
    };
    expect(openSecret(key, "second_factor", "P1", flip(raw.length - 1))).toBeNull(); // tag
    expect(openSecret(key, "second_factor", "P1", flip(12))).toBeNull(); // ciphertext
    expect(openSecret(key, "second_factor", "P1", flip(0))).toBeNull(); // nonce
    expect(
      openSecret(key, "second_factor", "P1", `v1:${raw.subarray(0, 20).toString("base64url")}`),
    ).toBeNull();
    expect(openSecret(key, "second_factor", "P1", "v1:")).toBeNull();
    expect(openSecret(key, "second_factor", "P1", `v2:${stored.slice(3)}`)).toBeNull();
    expect(openSecret(key, "second_factor", "P1", stored.slice(3))).toBeNull();
    expect(openSecret(key, "second_factor", "P1", PLAIN)).toBeNull();
    expect(openSecret(key, "second_factor", "P1", "")).toBeNull();
    expect(openSecret(key, "second_factor", "P1", "v1:***not base64***")).toBeNull();
  });
});
