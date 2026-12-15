// HTTP transport for the sync loop (phase 1 contracts §2.1, §3; message shapes in
// packages/sync/README.md). `SyncTransport` is the small interface `SyncLoop` needs; the e2e stand
// can implement it over its own fetch or in process. `SessionTransport` adds pairing and sessions.
//
// Tails: every request carries `X-Lkup-Client` (§7, through `authHeaders()`), push and pull carry
// `X-Lkup-Unsynced` (§10), and `X-Server-Time` of every response feeds the corrected clock (§8).
// `BlobTransport` is the upload side of the blob queue (contracts §2.2, §23).
//
// Every request has a timeout (contracts §60.3): the response must start — connect, TLS and the
// server's answer up to its headers — within `REQUEST_TIMEOUT_MS`, or `SLOW_REQUEST_TIMEOUT_MS`
// for the requests that legitimately take long (a bootstrap snapshot, a recovery, a 4 MiB photo
// chunk on slow Wi-Fi). The phone sends its requests through the same `fetch` of its WebView
// (CapacitorHttp stays off for the certificate pinning, capacitor.config.ts), whose own limit is
// about a minute per attempt; without this a phone off the plant's network sat in "Connecting…"
// for minutes. A timeout is a `RequestTimeoutError`, a `TypeError` like every other network
// failure, so the quiet retries and the blob back-off treat it as one.

import type {
  BootstrapResult,
  Op,
  PullResult,
  PushResult,
  RecoverPayload,
  RecoverReport,
} from "@lkup/sync";
import { fetchHealth } from "../lib/health.ts";
import { CHUNK_SIZE, chunksOf, OCTET_STREAM } from "../lib/probe.ts";
import { apiUrl } from "../lib/server.ts";
import { authHeaders } from "../lib/session.ts";
import type { PasskeyAssertion, PasskeyRequestOptions } from "../lib/webauthn.ts";

export interface SyncTransport {
  /** The whole outbox in HLC order, with the epoch the client is in (null before the first sync). */
  push(epoch: string | null, ops: readonly Op[]): Promise<PushResult>;
  pull(since: number, cursor: number): Promise<PullResult>;
  bootstrap(): Promise<BootstrapResult>;
  recover(payload: RecoverPayload): Promise<RecoverReport>;
}

/**
 * The blob endpoints the sync loop uploads queued photos through (contracts §2.2, §23). Errors
 * are `SyncError`s like the rest of the transport (a network failure is a `TypeError`).
 */
export interface BlobTransport {
  /** `HEAD /blobs/:sha`: true when the server has the blob and this session may read it. */
  hasBlob(sha: string): Promise<boolean>;
  /** `PUT /blobs/:sha/chunks/:i` (≤ 4 MiB each), then `POST /blobs/:sha/complete { size, mime }`. */
  putBlob(sha: string, bytes: Uint8Array, mime: string): Promise<void>;
}

/** True when `t` carries the blob endpoints (the HTTP and in-process transports do). */
export function isBlobTransport(t: unknown): t is BlobTransport {
  const x = t as Partial<BlobTransport> | null;
  return typeof x?.hasBlob === "function" && typeof x.putBlob === "function";
}

export type NodeKind = "browser" | "phone" | "station";

/**
 * Proof that this device holds its key (contracts §128.3): `ClientNode.nodeProof(instanceId)`, made
 * for this server (`SessionTransport.instanceId()`). The five calls that open a session carry it
 * (`node_proof`); the server asks for it only when the sign-in would hand the device to another
 * person, and ignores it otherwise.
 */
export interface NodeProof {
  at: number;
  sig: string;
}

export interface PairRequest {
  code: string;
  node: { node_id: string; public_key: string; kind: NodeKind; label?: string };
  node_proof?: NodeProof;
}

export interface PairResult {
  token: string;
  person_id: string;
  role: string;
  site_ids: string[];
  node_id: string;
  instance_id: string;
  epoch: string;
  fingerprint: string;
  /** Tails §9: seconds this device may stay without contact; `0` or absent = no limit. */
  offline_limit_s?: number;
  /** Contracts §90: present when this is a PIN session on a station. */
  station?: StationInfo;
}

/** Contracts §90: what a station knows about itself (`hello`, the PIN sign-in, the session). */
export interface StationInfo {
  node_id: string;
  site_id: string;
  site_name: string;
  /** Big tiles with the site's people, or only a PIN pad (org setting). */
  mode: "tiles" | "pad";
  /** Minutes without a touch before the station signs its person out. */
  idle_min: number;
}

export interface SessionInfo {
  person_id: string;
  role: string;
  site_ids: string[];
  node_id: string;
  epoch: string;
  /** Tails §9: seconds this device may stay without contact; `0` or absent = no limit. */
  offline_limit_s?: number;
  /** Plan 5.5: whether the person has a password (the setup checklist reads it). */
  has_password?: boolean;
  /** Contracts §90: present when this is a PIN session on a station. */
  station?: StationInfo;
}

/**
 * `POST /api/sign-in` (plan 5.5): a login (email or name), a password, this device's node.
 * `second_factor: 1` (contracts §121.5) says this client can take the second step; without it a
 * person who needs one is told to update (`426 client_too_old`).
 */
export interface SignInRequest {
  login: string;
  password: string;
  node: PairRequest["node"];
  second_factor?: 1;
  node_proof?: NodeProof;
}

/**
 * What `POST /api/sign-in` answers instead of a session when the person needs a second step
 * (contracts §121.5): a half session, good for five minutes, that opens nothing but the factor
 * step. A client tells a step from a session by `"step" in body`.
 */
export interface SignInStep {
  step: "second_factor" | "enroll";
  factor_token: string;
  expires_at: number;
  /** `totp` (absent while locked), `recovery_code`, and (pass 2) `passkey`. */
  methods: string[];
  /** Why `totp` is missing from `methods`: `locked`, or `unreadable` (the secret does not open; set up again). */
  totp_state?: "locked" | "unreadable";
  /** The RP IDs of the person's passkeys while passkeys are on (pass 2); empty otherwise. */
  passkey_rp_ids: string[];
}

export function isSignInStep(res: PairResult | SignInStep): res is SignInStep {
  return "step" in res;
}

/** `POST /api/sign-in/factor`: the half session's handle and exactly one proof (contracts §121.5). */
export interface FactorRequest {
  factor_token: string;
  code?: string;
  recovery_code?: string;
  /** A passkey's answer to the challenge of `signInPasskeyOptions` (contracts §121.10). */
  passkey?: PasskeyAssertion;
  /** `"replace"` with a recovery code: instead of a session, a set-up of a new authenticator. */
  then?: "replace";
  node_proof?: NodeProof;
}

/** `POST /api/sign-in/enroll`: the secret and the link an authenticator app takes (contracts §121.5). */
export interface EnrollSetup {
  secret: string;
  otpauth_uri: string;
}

/** `POST /api/sign-in/enroll/confirm`: the session, once, with the ten recovery codes. */
export type EnrollResult = PairResult & {
  recovery_codes: string[];
  /** How far the authenticator's clock is from the server's, in seconds. */
  clock_offset_s: number;
};

/** `POST /api/pair/request` (contracts §26): this device's node and what the person typed. */
export interface AccessRequest {
  node: PairRequest["node"];
  name: string;
  note?: string;
}

/** What a device keeps while it waits for an administrator: the request and its poll token. */
export interface AccessTicket {
  request_id: string;
  poll_token: string;
  expires_at: number;
}

/**
 * `GET /api/pair/request/:id` (contracts §26): the decision so far, or — on the first poll after
 * the approval — the same session `pair` hands out.
 */
export type AccessPoll =
  | { status: "pending" | "rejected" | "expired" | "claimed" }
  | ({ status: "approved" } & PairResult);

/**
 * `POST /api/sso/start` (contracts §120.2, §120.10): this device's node and the tab's binding —
 * `sha256Hex("sso-tab:" + tab_secret)`, never the secret itself. `client` is `"web"` here.
 */
export interface SsoStartRequest {
  node: PairRequest["node"];
  tab_binding: string;
  client: "web" | "app";
}

/** One's own proof for linking an account (contracts §120.8): the password and a code or a recovery code with a factor. */
export interface SsoLinkProof {
  password: string;
  code?: string;
  recovery_code?: string;
}

/** `POST /api/sso/link/start` (contracts §120.8): the tab's binding and one's own proof, at the start only. */
export interface SsoLinkStartRequest extends SsoLinkProof {
  tab_binding: string;
}

/** What both start routes answer: where to send this tab (`location.assign`). */
export interface SsoStarted {
  flow_id: string;
  authorize_url: string;
  expires_at: number;
}

/** `POST /api/sso/finish` (contracts §120.2 step 5): the flow, the callback's ticket and the tab's secret. */
export interface SsoFinishRequest {
  flow_id: string;
  ticket: string;
  tab_secret: string;
  node_proof?: NodeProof;
}

/**
 * `POST /api/sso/app-callback` (contracts §120.14): the iPhone app hands over the address the system
 * sheet intercepted (the provider's redirect, code and state inside) with the flow and the tab's secret.
 */
export interface SsoAppCallbackRequest {
  flow_id: string;
  url: string;
  tab_secret: string;
  node_proof?: NodeProof;
}

/** The `/api/pair` body for a sign-in, `{ linked: true }` for a link (contracts §120.10). */
export type SsoFinishResult = PairResult | { linked: true };

export function isSsoLinked(res: SsoFinishResult): res is { linked: true } {
  return "linked" in res;
}

export interface SessionTransport {
  /**
   * The server's instance id before any session (`GET /api/health`, contracts §128.3): what the
   * node's proof names, so a proof made here holds on no other server.
   */
  instanceId(): Promise<string>;
  pair(req: PairRequest): Promise<PairResult>;
  /**
   * The same session as `pair`, from a password; `403 bad_credentials`, `429 too_many_attempts`.
   * A person who needs a second step gets a `SignInStep` instead (contracts §121.5).
   */
  signInWithPassword(req: SignInRequest): Promise<PairResult | SignInStep>;
  /**
   * The factor step (contracts §121.5): a code or a recovery code for the half session. The session
   * (or, with `then: "replace"`, the set-up step); `403 wrong_code | wrong_recovery_code | passkey_failed
   * { attempts_left }`, `403 factor_locked`, `401 factor_expired`.
   */
  signInFactor(req: FactorRequest): Promise<PairResult | SignInStep>;
  /**
   * Contracts §121.10: the challenge a passkey signs for this half session at this page's host
   * (`location.hostname`); `409 no_passkey_here`, `401 factor_expired`, `429 too_many_attempts`.
   * Not counted against the half session's five answers.
   */
  signInPasskeyOptions(req: {
    factor_token: string;
    rp_id: string;
  }): Promise<PasskeyRequestOptions>;
  /** A new authenticator's secret for a half session in a set-up step; `409 enroll_not_allowed`. */
  signInEnroll(req: { factor_token: string }): Promise<EnrollSetup>;
  /** The first code of the new authenticator: the session and the recovery codes, once. */
  signInEnrollConfirm(req: {
    factor_token: string;
    code: string;
    node_proof?: NodeProof;
  }): Promise<EnrollResult>;
  /** Asks for access without an invite; `429 too_many_attempts`, `403 node_known` and the node codes. */
  requestAccess(req: AccessRequest): Promise<AccessTicket>;
  /** Polls a request with its own token (never the session token); `404 request_not_found`. */
  pollAccess(ticket: Pick<AccessTicket, "request_id" | "poll_token">): Promise<AccessPoll>;
  /**
   * Contracts §32: withdraws the request with its own token; `404 request_not_found` once it is
   * gone, `409 request_closed` when it was already decided or expired.
   */
  cancelAccess(ticket: Pick<AccessTicket, "request_id" | "poll_token">): Promise<void>;
  /**
   * Contracts §120.2: starts a single sign-on flow for this browser; `404 sso_off`,
   * `409 sso_wrong_origin { redirect_origin }`, `429 too_many_attempts`, `503 busy` and the node codes.
   */
  ssoStart(req: SsoStartRequest): Promise<SsoStarted>;
  /**
   * Contracts §120.8: starts linking one's own account (a session, one's own proof); `409 no_password |
   * password_too_new | already_linked`, `403 bad_credentials | wrong_code | …`.
   */
  ssoLinkStart(req: SsoLinkStartRequest): Promise<SsoStarted>;
  /**
   * Contracts §120.2 step 5: the session (a sign-in, not applied yet) or `{ linked: true }`; any
   * mismatch is `403 sso_refused`, a refused person `403 no_access`, the node's gate its own `403`.
   */
  ssoFinish(req: SsoFinishRequest): Promise<SsoFinishResult>;
  /**
   * Contracts §120.14: finishes an `client: "app"` flow in one request (no ticket); `400 invalid`,
   * `403 sso_refused`, a fragment code (`403 { error }`), `409 app_off` at the start.
   */
  ssoAppCallback(req: SsoAppCallbackRequest): Promise<PairResult>;
  session(): Promise<SessionInfo>;
  signOut(): Promise<void>;
}

/**
 * An HTTP failure with the server's `code` (`epoch_changed`, `invite_used`, `client_too_old`,
 * `node_forgotten`, ...). `body` is the parsed JSON error body when there was one (a 426 carries
 * `min_client_version`).
 */
export class SyncError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Record<string, unknown> | null;
  constructor(
    status: number,
    code: string,
    message?: string,
    body: Record<string, unknown> | null = null,
  ) {
    super(message ?? `${code} (HTTP ${status})`);
    this.name = "SyncError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** The `min_client_version` of a `client_too_old` error, or "" when the body lacks it. */
export function minClientVersionOf(e: SyncError): string {
  const v = e.body?.min_client_version;
  return typeof v === "string" ? v : "";
}

export function isSyncError(e: unknown, code?: string): e is SyncError {
  return e instanceof SyncError && (code === undefined || e.code === code);
}

type FetchLike = typeof fetch;

/** Connect + the server's answer (its headers) for a sync, session or pairing request. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** The same for a bootstrap, a recovery and a photo chunk, which may take long by nature. */
export const SLOW_REQUEST_TIMEOUT_MS = 60_000;

/**
 * No answer within the timeout: the server was not reached (another network, a firewall, the
 * server's computer asleep) or did not answer. A `TypeError` like `fetch`'s own network failures.
 */
export class RequestTimeoutError extends TypeError {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`request timed out after ${Math.round(timeoutMs / 1000)} s`);
    this.name = "RequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function isRequestTimeout(e: unknown): e is RequestTimeoutError {
  return e instanceof RequestTimeoutError;
}

/**
 * `fetchFn(input, init)` that rejects with `RequestTimeoutError` when the response has not
 * started within `timeoutMs`; the request is aborted then. The body is read without a limit.
 */
export async function fetchWithTimeout(
  fetchFn: FetchLike,
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new RequestTimeoutError(timeoutMs));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchFn(input, { ...init, signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Called with `X-Server-Time` and the local `Date.now()` before and after the request (§8). */
export type ServerTimeListener = (serverMs: number, sentAt: number, receivedAt: number) => void;

export const UNSYNCED_HEADER = "X-Lkup-Unsynced";

export interface HttpSyncTransportOptions {
  fetch?: FetchLike;
  /** Receives `X-Server-Time` (unix ms) from every response that has it, for clock correction. */
  onServerTime?: ServerTimeListener;
  /** The ops waiting on this device (active + sealed queues), sent as `X-Lkup-Unsynced` (§10). */
  unsyncedCount?: () => number;
  /** Local wall clock for the RTT bookkeeping; tests replace it. */
  now?: () => number;
  /** `REQUEST_TIMEOUT_MS` and `SLOW_REQUEST_TIMEOUT_MS` by default; tests shorten them. */
  timeoutMs?: number;
  slowTimeoutMs?: number;
}

async function readError(res: Response): Promise<SyncError> {
  let code = `http_${res.status}`;
  let parsed: Record<string, unknown> | null = null;
  try {
    const body: unknown = await res.json();
    if (body && typeof body === "object" && !Array.isArray(body)) {
      parsed = body as Record<string, unknown>;
      if (typeof parsed.code === "string") code = parsed.code;
      else if (typeof parsed.error === "string") code = parsed.error;
    }
  } catch {
    // no JSON body
  }
  return new SyncError(res.status, code, undefined, parsed);
}

export class HttpSyncTransport implements SyncTransport, SessionTransport, BlobTransport {
  private readonly fetchFn: FetchLike;
  private readonly onServerTime: ServerTimeListener | undefined;
  private readonly unsyncedCount: (() => number) | undefined;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly slowTimeoutMs: number;

  constructor(opts: HttpSyncTransportOptions = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.onServerTime = opts.onServerTime;
    this.unsyncedCount = opts.unsyncedCount;
    this.now = opts.now ?? (() => Date.now());
    this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.slowTimeoutMs = opts.slowTimeoutMs ?? SLOW_REQUEST_TIMEOUT_MS;
  }

  /**
   * One request with the auth headers and the timeout (`slow` for the long ones);
   * `X-Server-Time` of the response feeds the clock (§8).
   */
  private async send(
    method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE",
    path: string,
    body: BodyInit | undefined,
    headers: Record<string, string>,
    slow = false,
  ): Promise<Response> {
    const sentAt = this.now();
    const res = await fetchWithTimeout(
      this.fetchFn,
      apiUrl(path),
      { method, headers: { ...authHeaders(), ...headers }, body, cache: "no-store" },
      slow ? this.slowTimeoutMs : this.timeoutMs,
    );
    const receivedAt = this.now();
    const serverTime = Number(res.headers.get("x-server-time"));
    if (Number.isFinite(serverTime) && serverTime > 0) {
      this.onServerTime?.(serverTime, sentAt, receivedAt);
    }
    return res;
  }

  private async call<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
    slow = false,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", ...extra };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.send(
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
      headers,
      slow,
    );
    if (!res.ok) throw await readError(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  private unsyncedHeader(): Record<string, string> {
    return this.unsyncedCount ? { [UNSYNCED_HEADER]: String(this.unsyncedCount()) } : {};
  }

  /** `epoch` is omitted before the first bootstrap (the server allows that only then). */
  push(epoch: string | null, ops: readonly Op[]): Promise<PushResult> {
    return this.call(
      "POST",
      "/sync/push",
      epoch === null ? { ops } : { epoch, ops },
      this.unsyncedHeader(),
    );
  }

  pull(since: number, cursor: number): Promise<PullResult> {
    return this.call(
      "GET",
      `/sync/pull?since=${since}&cursor=${cursor}`,
      undefined,
      this.unsyncedHeader(),
    );
  }

  bootstrap(): Promise<BootstrapResult> {
    return this.call("GET", "/sync/bootstrap", undefined, {}, true);
  }

  recover(payload: RecoverPayload): Promise<RecoverReport> {
    return this.call("POST", "/sync/recover", payload, {}, true);
  }

  async instanceId(): Promise<string> {
    return (await fetchHealth()).instance_id;
  }

  pair(req: PairRequest): Promise<PairResult> {
    return this.call("POST", "/api/pair", req);
  }

  signInWithPassword(req: SignInRequest): Promise<PairResult | SignInStep> {
    return this.call("POST", "/api/sign-in", req);
  }

  signInFactor(req: FactorRequest): Promise<PairResult | SignInStep> {
    return this.call("POST", "/api/sign-in/factor", req);
  }

  signInPasskeyOptions(req: {
    factor_token: string;
    rp_id: string;
  }): Promise<PasskeyRequestOptions> {
    return this.call("POST", "/api/sign-in/factor/passkey", req);
  }

  signInEnroll(req: { factor_token: string }): Promise<EnrollSetup> {
    return this.call("POST", "/api/sign-in/enroll", req);
  }

  signInEnrollConfirm(req: {
    factor_token: string;
    code: string;
    node_proof?: NodeProof;
  }): Promise<EnrollResult> {
    return this.call("POST", "/api/sign-in/enroll/confirm", req);
  }

  requestAccess(req: AccessRequest): Promise<AccessTicket> {
    return this.call("POST", "/api/pair/request", req);
  }

  pollAccess(ticket: Pick<AccessTicket, "request_id" | "poll_token">): Promise<AccessPoll> {
    return this.call(
      "GET",
      `/api/pair/request/${encodeURIComponent(ticket.request_id)}`,
      undefined,
      { Authorization: `Bearer ${ticket.poll_token}` },
    );
  }

  async cancelAccess(ticket: Pick<AccessTicket, "request_id" | "poll_token">): Promise<void> {
    await this.call(
      "DELETE",
      `/api/pair/request/${encodeURIComponent(ticket.request_id)}`,
      undefined,
      { Authorization: `Bearer ${ticket.poll_token}` },
    );
  }

  ssoStart(req: SsoStartRequest): Promise<SsoStarted> {
    return this.call("POST", "/api/sso/start", req);
  }

  ssoLinkStart(req: SsoLinkStartRequest): Promise<SsoStarted> {
    return this.call("POST", "/api/sso/link/start", req);
  }

  ssoFinish(req: SsoFinishRequest): Promise<SsoFinishResult> {
    return this.call("POST", "/api/sso/finish", req);
  }

  ssoAppCallback(req: SsoAppCallbackRequest): Promise<PairResult> {
    return this.call("POST", "/api/sso/app-callback", req);
  }

  session(): Promise<SessionInfo> {
    return this.call("GET", "/api/session");
  }

  async signOut(): Promise<void> {
    await this.call("DELETE", "/api/session");
  }

  async hasBlob(sha: string): Promise<boolean> {
    const res = await this.send("HEAD", `/blobs/${sha}`, undefined, {});
    if (res.status === 404) return false;
    if (!res.ok) throw await readError(res);
    return true;
  }

  async putBlob(sha: string, bytes: Uint8Array, mime: string): Promise<void> {
    // An empty file is one empty chunk: `complete` needs at least one.
    const chunks =
      bytes.byteLength === 0 ? [{ index: 0, bytes }] : [...chunksOf(bytes, CHUNK_SIZE)];
    for (const chunk of chunks) {
      const res = await this.send(
        "PUT",
        `/blobs/${sha}/chunks/${chunk.index}`,
        chunk.bytes as BodyInit,
        { "content-type": OCTET_STREAM },
        true,
      );
      if (!res.ok) throw await readError(res);
    }
    const done = await this.send(
      "POST",
      `/blobs/${sha}/complete`,
      JSON.stringify({ size: bytes.byteLength, mime }),
      { accept: "application/json", "content-type": "application/json" },
      true,
    );
    if (!done.ok) throw await readError(done);
  }
}
