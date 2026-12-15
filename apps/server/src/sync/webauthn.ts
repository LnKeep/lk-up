// Passkeys of the second factor (contracts §121.10, pass 2): the WebAuthn verifier. Pure functions, no
// database, no clock of its own — the caller passes the stored rows and `now`. `node:crypto` and
// WebCrypto only, no dependency. Attestation `none` only: no attestation object is read, the COSE
// key inside the authenticator data is not parsed (the registration brings the key as SPKI), AAGUIDs
// are ignored. Inputs are untrusted JSON: every field is type-checked, a malformed input is a reason
// code, never a throw. The route looks the challenge row up by the `challenge` that `parseClientData`
// returns and marks it used BEFORE it calls `verifyRegistration` / `verifyAssertion` (single use
// whatever the outcome), so parsing and verifying are separate steps.

import { createHash, randomBytes } from "node:crypto";

// ----- constants ------------------------------------------------------------------------------

/** COSE algorithms accepted: ES256 (ECDSA P-256, SHA-256) and RS256 (RSASSA-PKCS1-v1_5, SHA-256). */
export const ALG_ES256 = -7;
export const ALG_RS256 = -257;
export const PASSKEY_ALGS = [ALG_ES256, ALG_RS256] as const;
export type PasskeyAlg = (typeof PASSKEY_ALGS)[number];

/** Contracts §121.10: passkeys per person. */
export const PASSKEYS_MAX = 10;
/** A WebAuthn challenge works this long (contracts §121.10). */
export const WEBAUTHN_CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** The `timeout_ms` of the options the routes hand out. */
export const WEBAUTHN_TIMEOUT_MS = 120_000;

export const CLIENT_DATA_MAX = 4096;
export const AUTH_DATA_MIN = 37;
export const AUTH_DATA_MAX = 2048;
export const PUBLIC_KEY_MAX = 1024;
export const SIGNATURE_MAX = 1024;
/** `L` of the attested credential data: 1–1023 bytes. */
export const CREDENTIAL_ID_MAX = 1023;
export const TRANSPORTS_MAX = 8;
export const TRANSPORT_LENGTH_MAX = 32;
export const RSA_MIN_BITS = 2048;

export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_AT = 0x40;

// ----- reason codes ---------------------------------------------------------------------------

/** Each failure has its own stable code: the audit (`passkey_refused { reason }`) and the tests name them. */
export type WebauthnReason =
  // the challenge row (checkChallengeRow)
  | "challenge_unknown"
  | "challenge_used"
  | "challenge_expired"
  | "challenge_wrong_purpose"
  | "challenge_wrong_person"
  | "challenge_wrong_session"
  // clientDataJSON
  | "client_data_invalid"
  | "client_data_size"
  | "wrong_type"
  | "challenge_mismatch"
  | "origin_invalid"
  | "origin_scheme"
  | "origin_host"
  | "cross_origin"
  | "top_origin"
  // authenticatorData
  | "auth_data_invalid"
  | "auth_data_size"
  | "auth_data_truncated"
  | "rp_id_hash"
  | "user_present"
  | "attested_data_missing"
  | "credential_id_length"
  | "credential_id_mismatch"
  // the registration's own fields
  | "id_invalid"
  | "public_key_invalid"
  | "public_key_size"
  | "alg_unsupported"
  | "key_unsupported"
  | "rsa_too_small"
  // the assertion
  | "wrong_passkey"
  | "rp_id_mismatch"
  | "user_handle"
  | "signature_invalid"
  | "signature_size"
  | "bad_signature"
  | "sign_count"
  // a bug, never a normal outcome: the verifier met an exception
  | "verify_error";

export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: WebauthnReason };

function fail(reason: WebauthnReason): { ok: false; reason: WebauthnReason } {
  return { ok: false, reason };
}

function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

// ----- base64url ------------------------------------------------------------------------------

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

/** base64url without padding. */
export function b64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/**
 * Strict base64url decode: only `A-Za-z0-9_-`, no padding, no whitespace, canonical (the last
 * character carries no stray bits). Anything else → null.
 */
export function b64urlDecode(text: unknown): Uint8Array | null {
  if (typeof text !== "string" || !B64URL_RE.test(text) || text.length % 4 === 1) return null;
  const bytes = new Uint8Array(Buffer.from(text, "base64url"));
  return b64urlEncode(bytes) === text ? bytes : null;
}

/** 32 random bytes, base64url: a WebAuthn challenge (contracts §121.10). */
export function newWebauthnChallenge(): string {
  return randomBytes(32).toString("base64url");
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

/** Base64url length of `n` bytes, to refuse an oversize field before decoding it. */
function b64urlLength(n: number): number {
  return Math.ceil((n * 4) / 3);
}

// ----- the challenge row ----------------------------------------------------------------------

/** The columns of a `webauthn_challenge` row this module reads (structural: no schema import). */
export interface ChallengeRow {
  challenge: string;
  purpose: "register" | "sign_in";
  person_id: string;
  rp_id: string;
  session_id: string | null;
  sign_in_id: string | null;
  expires_at: number;
  used_at: number | null;
}

/**
 * Contracts §121.10: a stored row of this purpose, this person and this session / half session,
 * unused and unexpired. `row` is what the route found by `challenge` (null: unknown). The route
 * marks the row used before it acts on the answer of this check.
 */
export function checkChallengeRow(
  row: ChallengeRow | null | undefined,
  expect: {
    purpose: "register" | "sign_in";
    person_id: string;
    /** The session id (register) or the half session's id (sign_in). */
    binding_id: string;
  },
  now: number,
): Outcome<ChallengeRow> {
  if (!row) return fail("challenge_unknown");
  if (row.used_at !== null) return fail("challenge_used");
  if (row.expires_at <= now) return fail("challenge_expired");
  if (row.purpose !== expect.purpose) return fail("challenge_wrong_purpose");
  if (row.person_id !== expect.person_id) return fail("challenge_wrong_person");
  const bound = expect.purpose === "register" ? row.session_id : row.sign_in_id;
  if (bound !== expect.binding_id) return fail("challenge_wrong_session");
  return ok(row);
}

// ----- clientDataJSON -------------------------------------------------------------------------

export interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  /** Absent in most browsers; `checkClientData` wants absent or `false`. */
  crossOrigin: unknown;
  /** Absent unless the page is in a frame; `checkClientData` wants absent. */
  topOrigin: unknown;
}

/**
 * `clientDataJSON` (base64url): ≤ 4 KB, valid UTF-8, a JSON object with string `type`, `challenge`
 * and `origin`. Parsing only — the checks of `checkClientData` come after the challenge row has
 * been found and marked used.
 */
export function parseClientData(clientDataJsonB64url: unknown): Outcome<ClientData> {
  if (typeof clientDataJsonB64url !== "string") return fail("client_data_invalid");
  if (clientDataJsonB64url.length > b64urlLength(CLIENT_DATA_MAX)) return fail("client_data_size");
  const bytes = b64urlDecode(clientDataJsonB64url);
  if (!bytes) return fail("client_data_invalid");
  if (bytes.length > CLIENT_DATA_MAX) return fail("client_data_size");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("client_data_invalid");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return fail("client_data_invalid");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return fail("client_data_invalid");
  }
  const o = json as Record<string, unknown>;
  if (
    typeof o.type !== "string" ||
    typeof o.challenge !== "string" ||
    typeof o.origin !== "string"
  ) {
    return fail("client_data_invalid");
  }
  return ok({
    type: o.type,
    challenge: o.challenge,
    origin: o.origin,
    crossOrigin: o.crossOrigin,
    topOrigin: o.topOrigin,
  });
}

/**
 * Contracts §121.10: `type` as asked; `origin` is a URL with `https:` whose hostname is the row's
 * `rp_id` (any port; nothing but scheme, host and port); `crossOrigin` absent or false; `topOrigin`
 * absent.
 */
export function checkClientData(
  parsed: ClientData,
  expect: { type: "webauthn.create" | "webauthn.get"; rpId: string },
): Outcome<null> {
  if (parsed.type !== expect.type) return fail("wrong_type");
  let url: URL;
  try {
    url = new URL(parsed.origin);
  } catch {
    return fail("origin_invalid");
  }
  if (url.protocol !== "https:") return fail("origin_scheme");
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return fail("origin_invalid");
  }
  if (url.hostname !== expect.rpId.toLowerCase()) return fail("origin_host");
  if (parsed.crossOrigin !== undefined && parsed.crossOrigin !== false) return fail("cross_origin");
  if (parsed.topOrigin !== undefined) return fail("top_origin");
  return ok(null);
}

// ----- authenticatorData ----------------------------------------------------------------------

export interface AuthenticatorData {
  up: boolean;
  uv: boolean;
  at: boolean;
  sign_count: number;
  /** A registration only: the credential id inside the attested credential data. */
  credential_id: Uint8Array | null;
}

/**
 * `authenticatorData`: 37 bytes to 2 KB; bytes 0–31 = SHA-256 of the RP ID; flags: UP required,
 * UV read and not required, AT required for a registration; bytes 33–36 the signCount (u32 big
 * endian). A registration also: AAGUID (37–52) ignored, `L` u16 big endian at 53 in 1–1023, bytes
 * 55 to 55+L−1 equal to the base64url-decoded `credentialId`, the length ≥ 56 + L (the COSE key
 * follows and is not parsed).
 */
export function parseAuthenticatorData(
  bytes: Uint8Array,
  opts: { rpId: string; registration: boolean; credentialId?: string },
): Outcome<AuthenticatorData> {
  if (bytes.length > AUTH_DATA_MAX) return fail("auth_data_size");
  if (bytes.length < AUTH_DATA_MIN) return fail("auth_data_truncated");
  const rpHash = sha256(new TextEncoder().encode(opts.rpId));
  if (!bytesEqual(bytes.subarray(0, 32), rpHash)) return fail("rp_id_hash");
  const flags = bytes[32] as number;
  if ((flags & FLAG_UP) === 0) return fail("user_present");
  const at = (flags & FLAG_AT) !== 0;
  if (opts.registration && !at) return fail("attested_data_missing");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const data: AuthenticatorData = {
    up: true,
    uv: (flags & FLAG_UV) !== 0,
    at,
    sign_count: view.getUint32(33, false),
    credential_id: null,
  };
  if (!opts.registration) return ok(data);
  if (bytes.length < 55) return fail("auth_data_truncated");
  const len = view.getUint16(53, false);
  if (len < 1 || len > CREDENTIAL_ID_MAX) return fail("credential_id_length");
  if (bytes.length < 56 + len) return fail("auth_data_truncated");
  const expected = b64urlDecode(opts.credentialId);
  if (!expected) return fail("id_invalid");
  const id = bytes.subarray(55, 55 + len);
  if (!bytesEqual(id, expected)) return fail("credential_id_mismatch");
  data.credential_id = new Uint8Array(id);
  return ok(data);
}

// ----- ECDSA signature: DER → raw -------------------------------------------------------------

/** One DER INTEGER body of 1–33 bytes → 32 bytes, left-padded; or null. */
function derUnsigned32(body: Uint8Array): Uint8Array | null {
  if (body.length < 1 || body.length > 33) return null;
  let value = body;
  if (body[0] === 0x00) {
    // a leading zero only before a byte ≥ 0x80 (so also never alone)
    if (body.length < 2 || (body[1] as number) < 0x80) return null;
    value = body.subarray(1);
  } else if ((body[0] as number) >= 0x80) {
    return null; // negative
  }
  if (value.length > 32) return null;
  const out = new Uint8Array(32);
  out.set(value, 32 - value.length);
  return out;
}

/**
 * `SEQUENCE { INTEGER r, INTEGER s }` → 64-byte `r ‖ s`, or null. Short-form lengths only, each
 * INTEGER 1–33 bytes, a leading `0x00` only before a byte ≥ `0x80`, at most 32 bytes after it,
 * left-padded to 32, no byte after the sequence. Never throws.
 */
export function derToRawEcdsa(der: Uint8Array): Uint8Array | null {
  // 0x30 len 0x02 lr r 0x02 ls s
  if (der.length < 8 || der[0] !== 0x30) return null;
  const seqLen = der[1] as number;
  if (seqLen >= 0x80 || der.length !== 2 + seqLen) return null;
  if (der[2] !== 0x02) return null;
  const rLen = der[3] as number;
  if (rLen >= 0x80 || rLen < 1 || rLen > 33) return null;
  const rEnd = 4 + rLen;
  if (der[rEnd] !== 0x02) return null;
  const sLen = der[rEnd + 1] as number;
  if (sLen === undefined || sLen >= 0x80 || sLen < 1 || sLen > 33) return null;
  const sStart = rEnd + 2;
  if (sStart + sLen !== der.length) return null; // trailing byte, or the sequence is short
  const r = derUnsigned32(der.subarray(4, rEnd));
  const s = derUnsigned32(der.subarray(sStart, sStart + sLen));
  if (!r || !s) return null;
  const raw = new Uint8Array(64);
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

// ----- keys -----------------------------------------------------------------------------------

function isPasskeyAlg(alg: unknown): alg is PasskeyAlg {
  return alg === ALG_ES256 || alg === ALG_RS256;
}

function importSpki(
  spki: Uint8Array,
  alg: PasskeyAlg,
  extractable: boolean,
): Promise<CryptoKey | null> {
  const params =
    alg === ALG_ES256
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  return crypto.subtle
    .importKey("spki", spki as BufferSource, params, extractable, ["verify"])
    .catch(() => null);
}

// ----- registration ---------------------------------------------------------------------------

/** The body of `POST /api/session/second-factor/passkeys`, as sent: every field untrusted. */
export interface RegistrationInput {
  /** The challenge row's `rp_id`. */
  rp_id: string;
  /** The challenge row's `challenge`: the clientData must carry it. */
  challenge: string;
  id: unknown;
  client_data_json: unknown;
  authenticator_data: unknown;
  public_key: unknown;
  public_key_alg: unknown;
  transports: unknown;
}

export interface VerifiedPasskey {
  /** The credential id, base64url. */
  id: string;
  /** SPKI DER, base64url. */
  public_key: string;
  alg: PasskeyAlg;
  sign_count: number;
  /** The transports as sent (≤ 8 strings of ≤ 32 characters, unknown values kept), else null. */
  transports: string[] | null;
}

export type RegistrationResult =
  | { ok: true; passkey: VerifiedPasskey }
  | { ok: false; error: "passkey_invalid" | "passkey_unsupported"; reason: WebauthnReason };

const UNSUPPORTED: ReadonlySet<WebauthnReason> = new Set([
  "alg_unsupported",
  "key_unsupported",
  "rsa_too_small",
]);

function refuse(reason: WebauthnReason): RegistrationResult {
  return {
    ok: false,
    error: UNSUPPORTED.has(reason) ? "passkey_unsupported" : "passkey_invalid",
    reason,
  };
}

function cleanTransports(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > TRANSPORTS_MAX) return null;
  for (const t of value) {
    if (typeof t !== "string" || t.length > TRANSPORT_LENGTH_MAX) return null;
  }
  return value.slice() as string[];
}

/**
 * Contracts §121.10, registration: the clientData (`webauthn.create`, this challenge, the origin
 * of the RP ID), the authenticatorData (attested credential data of `id`), then the key. The
 * caller has already found the challenge row, checked it with `checkChallengeRow` and marked it
 * used; it still checks that `id` is not stored yet and that the name is 1–60 characters.
 */
export async function verifyRegistration(input: RegistrationInput): Promise<RegistrationResult> {
  try {
    return await verifyRegistrationInner(input);
  } catch {
    return refuse("verify_error");
  }
}

async function verifyRegistrationInner(input: RegistrationInput): Promise<RegistrationResult> {
  const cd = parseClientData(input.client_data_json);
  if (!cd.ok) return refuse(cd.reason);
  const cdCheck = checkClientData(cd.value, { type: "webauthn.create", rpId: input.rp_id });
  if (!cdCheck.ok) return refuse(cdCheck.reason);
  if (cd.value.challenge !== input.challenge) return refuse("challenge_mismatch");

  // the credential id (≤ 1023 bytes)
  if (typeof input.id !== "string" || input.id.length > b64urlLength(CREDENTIAL_ID_MAX)) {
    return refuse("id_invalid");
  }
  const idBytes = b64urlDecode(input.id);
  if (!idBytes || idBytes.length < 1) return refuse("id_invalid");

  if (
    typeof input.authenticator_data !== "string" ||
    input.authenticator_data.length > b64urlLength(AUTH_DATA_MAX)
  ) {
    return refuse(
      typeof input.authenticator_data === "string" ? "auth_data_size" : "auth_data_invalid",
    );
  }
  const authBytes = b64urlDecode(input.authenticator_data);
  if (!authBytes) return refuse("auth_data_invalid");
  const ad = parseAuthenticatorData(authBytes, {
    rpId: input.rp_id,
    registration: true,
    credentialId: input.id,
  });
  if (!ad.ok) return refuse(ad.reason);

  // the key
  if (!isPasskeyAlg(input.public_key_alg)) return refuse("alg_unsupported");
  const alg = input.public_key_alg;
  if (
    typeof input.public_key !== "string" ||
    input.public_key.length > b64urlLength(PUBLIC_KEY_MAX)
  ) {
    return refuse(typeof input.public_key === "string" ? "public_key_size" : "public_key_invalid");
  }
  const spki = b64urlDecode(input.public_key);
  if (!spki || spki.length === 0) return refuse("public_key_invalid");
  if (spki.length > PUBLIC_KEY_MAX) return refuse("public_key_size");
  const key = await importSpki(spki, alg, true);
  if (!key) return refuse("key_unsupported");
  if (alg === ALG_RS256) {
    const bits = (key.algorithm as RsaHashedKeyAlgorithm).modulusLength;
    if (typeof bits !== "number" || bits < RSA_MIN_BITS) return refuse("rsa_too_small");
  }

  return {
    ok: true,
    passkey: {
      id: input.id,
      public_key: input.public_key,
      alg,
      sign_count: ad.value.sign_count,
      transports: cleanTransports(input.transports),
    },
  };
}

// ----- assertion ------------------------------------------------------------------------------

/** The columns of a `passkey` row this module reads. */
export interface PasskeyRow {
  id: string;
  person_id: string;
  rp_id: string;
  public_key: string;
  alg: number;
  sign_count: number;
}

/** The body of the sign-in's `passkey` object, as sent: every field untrusted. */
export interface AssertionInput {
  person_id: string;
  /** The row found by the body's `id` (null when there is none). */
  passkey: PasskeyRow | null | undefined;
  /** The challenge row (found by the clientData's challenge, already marked used). */
  challenge: { challenge: string; rp_id: string };
  id: unknown;
  client_data_json: unknown;
  authenticator_data: unknown;
  signature: unknown;
  user_handle: unknown;
}

export type AssertionResult =
  | { ok: true; sign_count: number }
  | { ok: false; reason: WebauthnReason };

/**
 * Contracts §121.10, assertion: the passkey is this person's and of the challenge's RP ID; the
 * clientData (`webauthn.get`, this challenge, the origin of the RP ID); the authenticatorData;
 * `user_handle` null or the UTF-8 of the person id; the signature over `authenticatorData ‖
 * SHA-256(clientDataJSON)`; the signCount rule. On `ok` the caller stores `sign_count`, conditional
 * on the value it read (`last_used_at`, `failures = 0`, `locked_at` null).
 */
export async function verifyAssertion(input: AssertionInput): Promise<AssertionResult> {
  try {
    return await verifyAssertionInner(input);
  } catch {
    return fail("verify_error");
  }
}

async function verifyAssertionInner(input: AssertionInput): Promise<AssertionResult> {
  const pk = input.passkey;
  if (!pk || pk.person_id !== input.person_id || input.id !== pk.id) return fail("wrong_passkey");
  if (pk.rp_id !== input.challenge.rp_id) return fail("rp_id_mismatch");

  const cd = parseClientData(input.client_data_json);
  if (!cd.ok) return fail(cd.reason);
  const cdCheck = checkClientData(cd.value, { type: "webauthn.get", rpId: input.challenge.rp_id });
  if (!cdCheck.ok) return fail(cdCheck.reason);
  if (cd.value.challenge !== input.challenge.challenge) return fail("challenge_mismatch");
  // clientDataJSON as sent: the signature covers its exact bytes
  const clientDataBytes = b64urlDecode(input.client_data_json) as Uint8Array;

  if (typeof input.authenticator_data !== "string") return fail("auth_data_invalid");
  if (input.authenticator_data.length > b64urlLength(AUTH_DATA_MAX)) return fail("auth_data_size");
  const authBytes = b64urlDecode(input.authenticator_data);
  if (!authBytes) return fail("auth_data_invalid");
  const ad = parseAuthenticatorData(authBytes, {
    rpId: input.challenge.rp_id,
    registration: false,
  });
  if (!ad.ok) return fail(ad.reason);

  if (input.user_handle !== null && input.user_handle !== undefined) {
    const handle = b64urlDecode(input.user_handle);
    if (!handle || !bytesEqual(handle, new TextEncoder().encode(input.person_id))) {
      return fail("user_handle");
    }
  }

  if (typeof input.signature !== "string") return fail("signature_invalid");
  if (input.signature.length > b64urlLength(SIGNATURE_MAX)) return fail("signature_size");
  const sig = b64urlDecode(input.signature);
  if (!sig) return fail("signature_invalid");
  if (sig.length > SIGNATURE_MAX) return fail("signature_size");

  if (!isPasskeyAlg(pk.alg)) return fail("alg_unsupported");
  const spki = b64urlDecode(pk.public_key);
  if (!spki) return fail("public_key_invalid");
  const key = await importSpki(spki, pk.alg, false);
  if (!key) return fail("key_unsupported");

  const signed = new Uint8Array(authBytes.length + 32);
  signed.set(authBytes, 0);
  signed.set(sha256(clientDataBytes), authBytes.length);

  let valid = false;
  if (pk.alg === ALG_ES256) {
    const raw = derToRawEcdsa(sig);
    if (!raw) return fail("bad_signature");
    valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      raw as BufferSource,
      signed as BufferSource,
    );
  } else {
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      sig as BufferSource,
      signed as BufferSource,
    );
  }
  if (!valid) return fail("bad_signature");

  // signCount: new n, stored m — n > m, or n = m = 0 (synced passkeys); anything else is a clone
  const n = ad.value.sign_count;
  const m = pk.sign_count;
  if (!(n > m || (n === 0 && m === 0))) return fail("sign_count");
  return { ok: true, sign_count: n };
}
