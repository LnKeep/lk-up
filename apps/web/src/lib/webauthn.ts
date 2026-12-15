// The browser side of passkeys (contracts §121.10, §121.12): base64url ↔ bytes, whether this browser
// can make or use a passkey, and the two ceremonies — `navigator.credentials.create` (adding one,
// from Sign-in security) and `navigator.credentials.get` (the second step of a sign-in). The server's
// options and the bodies posted back are in the shapes of §121.10 (snake_case, base64url strings).
//
// A prompt the person closes (`NotAllowedError`, `AbortError`) is a result, not a failure: the page
// goes back to where it was without a banner. Any other failure is a `PasskeyError` with a code the
// pages turn into words. Nothing here is used inside the iPhone app — the page decides that.

/** A credential the server names: `allow_credentials` of a sign-in, `exclude_credentials` of a registration. */
export interface PasskeyCredentialDescriptor {
  type: "public-key";
  /** base64url. */
  id: string;
  transports: string[];
}

/** `POST /api/session/second-factor/passkeys/options` answers this (contracts §121.10). */
export interface PasskeyCreationOptions {
  /** base64url, 32 random bytes. */
  challenge: string;
  rp: { id: string; name: string };
  /** `id` is base64url of the person id's UTF-8. */
  user: { id: string; name: string; display_name: string };
  pub_key_cred_params: Array<{ type: "public-key"; alg: number }>;
  exclude_credentials: PasskeyCredentialDescriptor[];
  authenticator_selection: { resident_key: string; user_verification: string };
  attestation: string;
  timeout_ms: number;
}

/** `POST /api/sign-in/factor/passkey` answers this (contracts §121.10). */
export interface PasskeyRequestOptions {
  challenge: string;
  rp_id: string;
  allow_credentials: PasskeyCredentialDescriptor[];
  user_verification: string;
  timeout_ms: number;
}

/** What `POST /api/session/second-factor/passkeys` takes besides the `name` (base64url, and numbers). */
export interface PasskeyRegistration {
  id: string;
  client_data_json: string;
  authenticator_data: string;
  public_key: string;
  public_key_alg: number;
  transports: string[];
}

/** The `passkey` proof of `POST /api/sign-in/factor`. `user_handle` is null when the key sent none. */
export interface PasskeyAssertion {
  id: string;
  client_data_json: string;
  authenticator_data: string;
  signature: string;
  user_handle: string | null;
}

/** Why a ceremony failed (never a closed prompt — that is `cancelled`). */
export type PasskeyErrorCode =
  /** The browser cannot (no WebAuthn, no `getPublicKey`, an answer without the parts the server needs). */
  | "unsupported"
  /** `SecurityError`: the page's address is not a valid domain for the passkey, or the certificate is not trusted. */
  | "security"
  /** `InvalidStateError`: the authenticator already holds a passkey of this account. */
  | "already_registered"
  /** Anything else. */
  | "failed";

export class PasskeyError extends Error {
  readonly code: PasskeyErrorCode;
  constructor(code: PasskeyErrorCode, message?: string) {
    super(message ?? `passkey ${code}`);
    this.name = "PasskeyError";
    this.code = code;
  }
}

export function isPasskeyError(e: unknown, code?: PasskeyErrorCode): e is PasskeyError {
  return e instanceof PasskeyError && (code === undefined || e.code === code);
}

/** What a ceremony resolves: the answer, or `cancelled` when the person closed the browser's prompt. */
export type PasskeyResult<T> = { status: "done"; value: T } | { status: "cancelled" };

// ----- base64url ------------------------------------------------------------------------------------

/** base64url (RFC 4648 §5) without padding. */
export function bytesToBase64Url(bytes: ArrayBuffer | ArrayBufferView): string {
  // `isView`, not `instanceof ArrayBuffer`: a buffer from another realm (an iframe, a WebView) is not one.
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of a base64url (or plain base64) string, padding optional. Throws on anything else. */
export function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_\-+/]*={0,2}$/.test(text)) throw new TypeError("not base64url");
  const std = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = std + "=".repeat((4 - (std.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// ----- support --------------------------------------------------------------------------------------

/**
 * Whether this browser can take part in a passkey ceremony: `window.PublicKeyCredential` and
 * `navigator.credentials`, and for adding one also `getPublicKey` on the attestation response (the
 * server needs the public key and the browser must hand it over; older Safari and Firefox do not).
 * Where it is allowed at all (not in the iPhone app, a name instead of an IP) is the page's question.
 */
export function passkeysSupported(purpose: "sign_in" | "add" = "sign_in"): boolean {
  const g = globalThis as {
    PublicKeyCredential?: unknown;
    AuthenticatorAttestationResponse?: { prototype?: { getPublicKey?: unknown } };
    navigator?: { credentials?: { create?: unknown; get?: unknown } };
  };
  if (typeof g.PublicKeyCredential === "undefined") return false;
  const credentials = g.navigator?.credentials;
  if (!credentials) return false;
  if (purpose === "sign_in") return typeof credentials.get === "function";
  return (
    typeof credentials.create === "function" &&
    typeof g.AuthenticatorAttestationResponse?.prototype?.getPublicKey === "function"
  );
}

// ----- the ceremonies -------------------------------------------------------------------------------

function descriptors(
  list: readonly PasskeyCredentialDescriptor[],
): PublicKeyCredentialDescriptor[] {
  return list.map((c) => ({
    type: "public-key",
    id: base64UrlToBytes(c.id),
    ...(c.transports.length > 0 ? { transports: c.transports as AuthenticatorTransport[] } : {}),
  }));
}

/** The server's creation options as the browser takes them. */
export function toCreationOptions(
  options: PasskeyCreationOptions,
): PublicKeyCredentialCreationOptions {
  return {
    challenge: base64UrlToBytes(options.challenge),
    rp: { id: options.rp.id, name: options.rp.name },
    user: {
      id: base64UrlToBytes(options.user.id),
      name: options.user.name,
      displayName: options.user.display_name,
    },
    pubKeyCredParams: options.pub_key_cred_params.map((p) => ({ type: p.type, alg: p.alg })),
    excludeCredentials: descriptors(options.exclude_credentials),
    authenticatorSelection: {
      residentKey: options.authenticator_selection.resident_key as ResidentKeyRequirement,
      userVerification: options.authenticator_selection
        .user_verification as UserVerificationRequirement,
    },
    attestation: options.attestation as AttestationConveyancePreference,
    timeout: options.timeout_ms,
  };
}

/** The server's request options as the browser takes them. */
export function toRequestOptions(
  options: PasskeyRequestOptions,
): PublicKeyCredentialRequestOptions {
  return {
    challenge: base64UrlToBytes(options.challenge),
    rpId: options.rp_id,
    allowCredentials: descriptors(options.allow_credentials),
    userVerification: options.user_verification as UserVerificationRequirement,
    timeout: options.timeout_ms,
  };
}

/** A closed prompt: the person said no, or the time ran out. Not a failure. */
function isCancel(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "NotAllowedError" || name === "AbortError";
}

function failure(e: unknown): PasskeyError {
  if (e instanceof PasskeyError) return e;
  const name = (e as { name?: unknown } | null)?.name;
  if (name === "SecurityError") return new PasskeyError("security");
  if (name === "InvalidStateError") return new PasskeyError("already_registered");
  if (name === "NotSupportedError") return new PasskeyError("unsupported");
  return new PasskeyError("failed", e instanceof Error ? e.message : undefined);
}

/**
 * Makes a passkey: `navigator.credentials.create` with the server's options and the fields the
 * registration route takes. `cancelled` when the person closes the prompt; a `PasskeyError` otherwise.
 */
export async function createPasskey(
  options: PasskeyCreationOptions,
): Promise<PasskeyResult<PasskeyRegistration>> {
  if (!passkeysSupported("add")) throw new PasskeyError("unsupported");
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({ publicKey: toCreationOptions(options) });
  } catch (e) {
    if (isCancel(e)) return { status: "cancelled" };
    throw failure(e);
  }
  const response = (credential as PublicKeyCredential | null)?.response;
  if (!credential || !response || !("getPublicKey" in response)) {
    throw new PasskeyError("unsupported");
  }
  const attestation = response as AuthenticatorAttestationResponse;
  const publicKey = attestation.getPublicKey?.() ?? null;
  const authenticatorData = attestation.getAuthenticatorData?.() ?? null;
  const alg = attestation.getPublicKeyAlgorithm?.();
  if (publicKey === null || authenticatorData === null || typeof alg !== "number") {
    throw new PasskeyError("unsupported");
  }
  return {
    status: "done",
    value: {
      id: credential.id,
      client_data_json: bytesToBase64Url(attestation.clientDataJSON),
      authenticator_data: bytesToBase64Url(authenticatorData),
      public_key: bytesToBase64Url(publicKey),
      public_key_alg: alg,
      transports: attestation.getTransports?.() ?? [],
    },
  };
}

/**
 * Uses a passkey: `navigator.credentials.get` with the server's options and the `passkey` proof of
 * the factor route. `cancelled` when the person closes the prompt; a `PasskeyError` otherwise.
 */
export async function getPasskeyAssertion(
  options: PasskeyRequestOptions,
): Promise<PasskeyResult<PasskeyAssertion>> {
  if (!passkeysSupported("sign_in")) throw new PasskeyError("unsupported");
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey: toRequestOptions(options) });
  } catch (e) {
    if (isCancel(e)) return { status: "cancelled" };
    throw failure(e);
  }
  const response = (credential as PublicKeyCredential | null)?.response;
  if (!credential || !response || !("signature" in response)) {
    throw new PasskeyError("unsupported");
  }
  const assertion = response as AuthenticatorAssertionResponse;
  const handle = assertion.userHandle;
  return {
    status: "done",
    value: {
      id: credential.id,
      client_data_json: bytesToBase64Url(assertion.clientDataJSON),
      authenticator_data: bytesToBase64Url(assertion.authenticatorData),
      signature: bytesToBase64Url(assertion.signature),
      user_handle: handle && handle.byteLength > 0 ? bytesToBase64Url(handle) : null,
    },
  };
}
