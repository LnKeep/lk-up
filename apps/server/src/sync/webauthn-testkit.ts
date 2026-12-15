// A software authenticator for the tests of passkeys (contracts §121.16 test 11): WebCrypto
// `generateKey` (ECDSA P-256 or RSA 2048 / SHA-256), `exportKey("spki")`, a registration response
// as `navigator.credentials.create` would give it (clientDataJSON, authenticatorData with a real COSE
// key, the SPKI key, the algorithm) and an assertion (a signature over `authenticatorData ‖
// SHA-256(clientDataJSON)`, ECDSA's `r ‖ s` converted to DER as authenticators do). Every part
// has a hook to corrupt it. Test code only — the server never imports this file.

import { createHash, randomBytes } from "node:crypto";
import { ALG_ES256, ALG_RS256, b64urlEncode, FLAG_AT, FLAG_UP, FLAG_UV } from "./webauthn.ts";

export type SoftAlg = "ES256" | "RS256";

/** What the options routes answer, as far as the authenticator reads it. */
export interface SoftOptions {
  challenge: string;
  /** Registration options: `rp: { id }`, `user: { id }`. */
  rp?: { id: string };
  user?: { id: string };
  /** Sign-in options: `rp_id`. */
  rp_id?: string;
}

/** Hooks to corrupt a response; every field optional, applied in the order of the file. */
export interface SoftTweaks {
  // clientDataJSON
  type?: string;
  /** Replaces the challenge of the options. */
  challenge?: string;
  /** Replaces the origin. */
  origin?: string;
  crossOrigin?: boolean;
  topOrigin?: string;
  /** Rewrites the clientData object before it is serialised. */
  clientData?: (data: Record<string, unknown>) => Record<string, unknown>;
  /** Rewrites the serialised clientDataJSON (the signature still covers the original). */
  corruptClientDataJson?: (json: string) => string;
  /** The assertion signs this clientDataJSON instead of the one it sends. */
  signedClientDataJson?: string;
  // authenticatorData
  /** The RP ID the rpIdHash is made of (default: the options'). */
  rpIdForHash?: string;
  /** Replaces the whole flags byte. */
  flags?: number;
  /** Clears these flag bits. */
  clearFlags?: number;
  /** The signCount (an assertion: also stored as the authenticator's counter). */
  counter?: number;
  /** The credential id written inside the authenticatorData (default: the real one). */
  authDataCredentialId?: Uint8Array;
  corruptAuthData?: (bytes: Uint8Array) => Uint8Array;
  // key and signature
  /** Registration: another SPKI than the real one. */
  publicKey?: Uint8Array;
  /** Registration: another COSE algorithm number than the real one. */
  publicKeyAlg?: number;
  transports?: unknown;
  /** The assertion is signed by another authenticator's key. */
  signWith?: SoftAuthenticator;
  corruptSignature?: (signature: Uint8Array) => Uint8Array;
  // user handle
  /** Replaces `user_handle` (a base64url string, or null). */
  userHandle?: string | null;
}

export interface SoftRegistration {
  id: string;
  client_data_json: string;
  authenticator_data: string;
  /** SPKI DER, base64url. */
  public_key: string;
  public_key_alg: number;
  transports: unknown;
}

export interface SoftAssertion {
  id: string;
  client_data_json: string;
  authenticator_data: string;
  signature: string;
  user_handle: string | null;
}

export interface SoftOptionsInit {
  alg?: SoftAlg;
  /** RSA modulus, default 2048 (1024 to test the refusal). */
  rsaBits?: number;
  /** The credential id's size in bytes, default 32. */
  idBytes?: number;
  transports?: string[];
}

const enc = new TextEncoder();

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function u32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n >>> 0, false);
  return out;
}

function u16be(n: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, n, false);
  return out;
}

// ----- DER ------------------------------------------------------------------------------------

/** The canonical DER `INTEGER` of an unsigned big-endian value: no leading zeros but one before a high bit. */
export function derInteger(value: Uint8Array): Uint8Array {
  let at = 0;
  while (at < value.length - 1 && value[at] === 0) at++;
  let body = value.subarray(at);
  if ((body[0] as number) >= 0x80) body = concat(new Uint8Array([0]), body);
  return concat(new Uint8Array([0x02, body.length]), body);
}

/** A 64-byte `r ‖ s` as the canonical DER `SEQUENCE { INTEGER r, INTEGER s }`. */
export function rawToDerEcdsa(raw: Uint8Array): Uint8Array {
  const body = concat(derInteger(raw.subarray(0, 32)), derInteger(raw.subarray(32, 64)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

// ----- CBOR (just the COSE keys) --------------------------------------------------------------

function cborBytes(bytes: Uint8Array): Uint8Array {
  const n = bytes.length;
  const head = n < 24 ? [0x40 + n] : n < 256 ? [0x58, n] : [0x59, n >> 8, n & 0xff];
  return concat(new Uint8Array(head), bytes);
}

function fromB64url(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64url"));
}

// ----- the authenticator ----------------------------------------------------------------------

export class SoftAuthenticator {
  readonly alg: SoftAlg;
  readonly coseAlg: number;
  /** The credential id's bytes and base64url. */
  readonly credentialId: Uint8Array;
  readonly id: string;
  /** SPKI DER of the public key. */
  readonly publicKeySpki: Uint8Array;
  readonly transports: string[];
  /** The signature counter: a registration writes it as is, an assertion adds one first. Settable. */
  counter = 0;
  /** `user.id` of the registration options (what an assertion returns as `user_handle`). */
  userHandle: string | null = null;
  /** The flags a response carries unless a tweak overrides them: UP + UV (+ AT for a registration). */
  uv = true;

  private constructor(
    alg: SoftAlg,
    private readonly privateKey: CryptoKey,
    private readonly coseKey: Uint8Array,
    credentialId: Uint8Array,
    publicKeySpki: Uint8Array,
    transports: string[],
  ) {
    this.alg = alg;
    this.coseAlg = alg === "ES256" ? ALG_ES256 : ALG_RS256;
    this.credentialId = credentialId;
    this.id = b64urlEncode(credentialId);
    this.publicKeySpki = publicKeySpki;
    this.transports = transports;
  }

  static async create(init: SoftOptionsInit = {}): Promise<SoftAuthenticator> {
    const alg = init.alg ?? "ES256";
    const subtle = crypto.subtle;
    const pair =
      alg === "ES256"
        ? await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
        : await subtle.generateKey(
            {
              name: "RSASSA-PKCS1-v1_5",
              modulusLength: init.rsaBits ?? 2048,
              publicExponent: new Uint8Array([1, 0, 1]),
              hash: "SHA-256",
            },
            true,
            ["sign", "verify"],
          );
    const spki = new Uint8Array(await subtle.exportKey("spki", pair.publicKey));
    const jwk = await subtle.exportKey("jwk", pair.publicKey);
    let cose: Uint8Array;
    if (alg === "ES256") {
      // {1: 2 (EC2), 3: -7, -1: 1 (P-256), -2: x, -3: y}
      cose = concat(
        new Uint8Array([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
        fromB64url(jwk.x as string),
        new Uint8Array([0x22, 0x58, 0x20]),
        fromB64url(jwk.y as string),
      );
    } else {
      // {1: 3 (RSA), 3: -257, -1: n, -2: e}
      cose = concat(
        new Uint8Array([0xa4, 0x01, 0x03, 0x03, 0x39, 0x01, 0x00, 0x20]),
        cborBytes(fromB64url(jwk.n as string)),
        new Uint8Array([0x21]),
        cborBytes(fromB64url(jwk.e as string)),
      );
    }
    return new SoftAuthenticator(
      alg,
      pair.privateKey,
      cose,
      new Uint8Array(randomBytes(init.idBytes ?? 32)),
      spki,
      init.transports ?? ["internal"],
    );
  }

  private clientDataJson(
    type: string,
    options: SoftOptions,
    origin: string,
    t: SoftTweaks,
  ): { sent: string; signed: string } {
    let data: Record<string, unknown> = {
      type: t.type ?? type,
      challenge: t.challenge ?? options.challenge,
      origin: t.origin ?? origin,
    };
    if (t.crossOrigin !== undefined) data.crossOrigin = t.crossOrigin;
    if (t.topOrigin !== undefined) data.topOrigin = t.topOrigin;
    if (t.clientData) data = t.clientData(data);
    const json = JSON.stringify(data);
    return { sent: t.corruptClientDataJson ? t.corruptClientDataJson(json) : json, signed: json };
  }

  private rpIdOf(options: SoftOptions, t: SoftTweaks): string {
    return t.rpIdForHash ?? options.rp?.id ?? options.rp_id ?? "";
  }

  private authData(rpId: string, t: SoftTweaks, registration: boolean, count: number): Uint8Array {
    let flags = FLAG_UP | (this.uv ? FLAG_UV : 0) | (registration ? FLAG_AT : 0);
    if (t.flags !== undefined) flags = t.flags;
    if (t.clearFlags !== undefined) flags &= ~t.clearFlags;
    const head = concat(sha256(enc.encode(rpId)), new Uint8Array([flags & 0xff]), u32be(count));
    let out = head;
    if (registration) {
      const id = t.authDataCredentialId ?? this.credentialId;
      out = concat(head, new Uint8Array(16), u16be(id.length), id, this.coseKey);
    }
    return t.corruptAuthData ? t.corruptAuthData(out) : out;
  }

  /**
   * A registration response for the options of `…/passkeys/options`, as the page would send it:
   * authData `sha256(rp_id) ‖ 0x45 ‖ count ‖ 16 zero bytes ‖ L ‖ id ‖ COSE key`.
   */
  register(options: SoftOptions, origin: string, tweaks: SoftTweaks = {}): SoftRegistration {
    this.userHandle = options.user?.id ?? this.userHandle;
    if (tweaks.counter !== undefined) this.counter = tweaks.counter;
    const cd = this.clientDataJson("webauthn.create", options, origin, tweaks);
    const auth = this.authData(this.rpIdOf(options, tweaks), tweaks, true, this.counter);
    return {
      id: this.id,
      client_data_json: b64urlEncode(enc.encode(cd.sent)),
      authenticator_data: b64urlEncode(auth),
      public_key: b64urlEncode(tweaks.publicKey ?? this.publicKeySpki),
      public_key_alg: tweaks.publicKeyAlg ?? this.coseAlg,
      transports: "transports" in tweaks ? tweaks.transports : this.transports,
    };
  }

  /**
   * An assertion for the options of `/api/sign-in/factor/passkey`: signs `authData ‖
   * SHA-256(clientDataJSON)`; the counter goes up by one unless `tweaks.counter` names it.
   */
  async assert(
    options: SoftOptions,
    origin: string,
    tweaks: SoftTweaks = {},
  ): Promise<SoftAssertion> {
    this.counter = tweaks.counter !== undefined ? tweaks.counter : this.counter + 1;
    const cd = this.clientDataJson("webauthn.get", options, origin, tweaks);
    const auth = this.authData(this.rpIdOf(options, tweaks), tweaks, false, this.counter);
    const signedJson = tweaks.signedClientDataJson ?? cd.signed;
    const message = concat(auth, sha256(enc.encode(signedJson)));
    const signer = tweaks.signWith ?? this;
    let sig = await signer.sign(message);
    if (tweaks.corruptSignature) sig = tweaks.corruptSignature(sig);
    return {
      id: this.id,
      client_data_json: b64urlEncode(enc.encode(cd.sent)),
      authenticator_data: b64urlEncode(auth),
      signature: b64urlEncode(sig),
      user_handle: tweaks.userHandle !== undefined ? tweaks.userHandle : this.userHandle,
    };
  }

  /** ES256: DER as authenticators send it; RS256: the PKCS#1 v1.5 signature. */
  async sign(message: Uint8Array): Promise<Uint8Array> {
    if (this.alg === "ES256") {
      const raw = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          this.privateKey,
          message as BufferSource,
        ),
      );
      return rawToDerEcdsa(raw);
    }
    return new Uint8Array(
      await crypto.subtle.sign("RSASSA-PKCS1-v1_5", this.privateKey, message as BufferSource),
    );
  }
}

/** A copy of `bytes` with the byte at `index` XOR-ed (default: the last one). */
export function flipByte(bytes: Uint8Array, index = bytes.length - 1, mask = 0x01): Uint8Array {
  const out = new Uint8Array(bytes);
  out[index] = (out[index] as number) ^ mask;
  return out;
}

/** `user.id` of the registration options: base64url of the UTF-8 of the person id. */
export function userHandleOf(personId: string): string {
  return b64urlEncode(enc.encode(personId));
}
