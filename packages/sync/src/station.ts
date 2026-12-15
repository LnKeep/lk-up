// Station requests (contracts §90): before anybody is signed in, a shared station speaks to the
// server with its node key instead of a session token. The device signs what the request is for,
// its node, the time and a random nonce — never the PIN: an Ed25519 signature anybody can check
// with the public key, made over a PIN, would let whoever saw the request try every PIN offline.
// The server checks the signature with the key it registered at pairing, the time within
// `STATION_REQUEST_SKEW_MS` of its own, and that the nonce was not seen in that window.

import { canonicalJson } from "./canonical.ts";
import { bytesToBase64, importPublicKeyB64, signBytes, verifyBytes } from "./crypto.ts";

export const STATION_PURPOSES = ["hello", "sign_in"] as const;
export type StationPurpose = (typeof STATION_PURPOSES)[number];

/** How far the device's clock may be from the server's for a station request. */
export const STATION_REQUEST_SKEW_MS = 2 * 60_000;

/** The signed part of a station request; the body may carry more (the PIN) unsigned. */
export interface StationRequest {
  node_id: string;
  /** The device's clock (ms) when it signed. */
  at: number;
  /** 16 random bytes, base64: one request, once. */
  nonce: string;
  /** The person picked on the tiles; null on the PIN pad and for `hello`. */
  person_id: string | null;
}

export interface SignedStationRequest extends StationRequest {
  /** Ed25519 by the node key over `stationRequestText(purpose, request)`, base64. */
  sig: string;
}

/** The exact text a station signs; the purpose keeps a `hello` from passing as a `sign_in`. */
export function stationRequestText(purpose: StationPurpose, req: StationRequest): string {
  return canonicalJson({
    purpose: `lkup-station:${purpose}`,
    node_id: req.node_id,
    at: req.at,
    nonce: req.nonce,
    person_id: req.person_id,
  });
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

export async function signStationRequest(
  privateKey: CryptoKey,
  purpose: StationPurpose,
  fields: { node_id: string; person_id?: string | null; at: number; nonce?: string },
): Promise<SignedStationRequest> {
  const req: StationRequest = {
    node_id: fields.node_id,
    at: fields.at,
    nonce: fields.nonce ?? randomNonce(),
    person_id: fields.person_id ?? null,
  };
  return { ...req, sig: await signBytes(privateKey, stationRequestText(purpose, req)) };
}

/** Shape check of a body's signed fields; null when anything is missing or of the wrong type. */
export function parseStationRequest(body: unknown): SignedStationRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.node_id !== "string" || b.node_id.length === 0 || b.node_id.length > 64) return null;
  if (typeof b.at !== "number" || !Number.isSafeInteger(b.at)) return null;
  if (typeof b.nonce !== "string" || b.nonce.length < 16 || b.nonce.length > 64) return null;
  if (typeof b.sig !== "string" || b.sig.length > 200) return null;
  const person = b.person_id ?? null;
  if (person !== null && (typeof person !== "string" || person.length > 64)) return null;
  return { node_id: b.node_id, at: b.at, nonce: b.nonce, person_id: person, sig: b.sig };
}

/** Whether the signature is the node key's over this purpose and these fields. */
export async function verifyStationRequest(
  publicKeyB64: string,
  purpose: StationPurpose,
  req: SignedStationRequest,
): Promise<boolean> {
  try {
    const key = await importPublicKeyB64(publicKeyB64);
    return await verifyBytes(key, stationRequestText(purpose, req), req.sig);
  } catch {
    return false;
  }
}
