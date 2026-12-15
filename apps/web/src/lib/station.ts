// Station mode on the device (contracts §90). Before anybody is signed in a station speaks with
// its node key — `hello` (the site, the mode, the tiles) and the PIN sign-in are signed requests,
// never a session token — and after it holds an ordinary bearer token of a station session:
// `touch` restarts the server's idle clock on input, `signOut` ends the session with its reason.
//
// What the device keeps: a flag in localStorage that it is a station (so a reload opens
// `/station`, not `/sign-in`) and, while a person is signed in, the station's site, mode and idle
// time. No PIN, no PIN hash, no list of people is stored: signing in needs the server (see the
// As built of §90 for why there is no offline allow-list).

import { type KeyPair, signStationRequest } from "@lkup/sync";
import { type PairResult, type StationInfo, SyncError } from "../sync/transport.ts";
import { apiUrl } from "./server.ts";
import { authHeaders, CLIENT_HEADER } from "./session.ts";
import { CLIENT_VERSION } from "./version.ts";

export type { StationInfo };

export interface StationPerson {
  person_id: string;
  name: string;
}

export interface StationHello extends StationInfo {
  /** The tiles; empty on the PIN pad. */
  people: StationPerson[];
}

export type StationSignIn = PairResult & { station: StationInfo };

const FLAG_KEY = "lkup.station";

/** Whether this device became a station (set on `node_station`, cleared on `not_a_station`). */
export function isStationDevice(): boolean {
  try {
    return globalThis.localStorage?.getItem(FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

export function setStationDevice(on: boolean): void {
  try {
    if (on) globalThis.localStorage?.setItem(FLAG_KEY, "1");
    else globalThis.localStorage?.removeItem(FLAG_KEY);
  } catch {
    // storage blocked: the flag lives as long as the page does
  }
}

const INFO_KEY = "lkup.station_info";

/**
 * The station's site, mode and idle time while a person is signed in on it, so a reload that
 * cannot reach the server keeps the station layout (nothing secret: what `hello` tells anyone
 * holding the station's key).
 */
export function readStationInfo(): StationInfo | null {
  try {
    const raw = globalThis.localStorage?.getItem(INFO_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<StationInfo>;
    if (typeof v.site_id !== "string" || typeof v.idle_min !== "number") return null;
    return {
      node_id: typeof v.node_id === "string" ? v.node_id : "",
      site_id: v.site_id,
      site_name: typeof v.site_name === "string" ? v.site_name : "",
      mode: v.mode === "pad" ? "pad" : "tiles",
      idle_min: v.idle_min,
    };
  } catch {
    return null;
  }
}

export function writeStationInfo(info: StationInfo | null): void {
  try {
    if (info) globalThis.localStorage?.setItem(INFO_KEY, JSON.stringify(info));
    else globalThis.localStorage?.removeItem(INFO_KEY);
  } catch {
    // storage blocked
  }
}

async function readError(res: Response): Promise<SyncError> {
  let code = `http_${res.status}`;
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
    if (typeof body.error === "string") code = body.error;
  } catch {
    // no JSON body
  }
  return new SyncError(res.status, code, undefined, body);
}

async function post<T>(path: string, body: unknown, withSession: boolean): Promise<T> {
  const headers: Record<string, string> = withSession
    ? { ...authHeaders(), "content-type": "application/json" }
    : { [CLIENT_HEADER]: CLIENT_VERSION, "content-type": "application/json" };
  const res = await fetch(apiUrl(path), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (!res.ok) throw await readError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export interface StationSigner {
  node_id: string;
  keys: KeyPair;
  /** The device's clock corrected by the server's offset (contracts tails §8). */
  now(): number;
}

/** `POST /api/station/hello`: `404 not_a_station` when the device is not (or no longer) one. */
export async function stationHello(signer: StationSigner): Promise<StationHello> {
  const req = await signStationRequest(signer.keys.privateKey, "hello", {
    node_id: signer.node_id,
    at: signer.now(),
  });
  return post<StationHello>("/api/station/hello", req, false);
}

/**
 * `POST /api/station/sign-in`: the picked person (null on the PIN pad) and the PIN. The PIN goes in
 * the body over TLS and is never part of what the key signs. `403 bad_pin`,
 * `429 too_many_attempts { retry_after_s }`.
 */
export async function stationSignIn(
  signer: StationSigner,
  personId: string | null,
  pin: string,
): Promise<StationSignIn> {
  const req = await signStationRequest(signer.keys.privateKey, "sign_in", {
    node_id: signer.node_id,
    person_id: personId,
    at: signer.now(),
  });
  return post<StationSignIn>("/api/station/sign-in", { ...req, pin }, false);
}

/** `POST /api/station/touch`: input on the tablet; the server's idle clock starts again. */
export function stationTouch(): Promise<void> {
  return post<void>("/api/station/touch", {}, true);
}

/** `POST /api/station/sign-out`: the button or the idle timer. */
export function stationSignOut(reason: "button" | "idle"): Promise<void> {
  return post<void>("/api/station/sign-out", { reason }, true);
}
