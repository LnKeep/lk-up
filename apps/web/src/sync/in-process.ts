// A `SyncTransport` + `SessionTransport` over an in-process `Authority` from `@lkup/sync`: no
// HTTP, the same error codes. Used by the sync tests and available to the e2e stand. The options
// emulate what the HTTP layer adds in the tails: `X-Server-Time` (§8), the version gate (§7), the
// offline limit (§9), a forgotten node (§10) and a pruned log (§11). Blobs (§2.2, §23) land in an
// in-memory store with the same checks as the server (`hash_mismatch`, `size_mismatch`).

import {
  type Authority,
  AuthorityError,
  type BootstrapResult,
  type Op,
  type PullResult,
  type PushResult,
  type RecoverPayload,
  type RecoverReport,
  sha256Hex,
} from "@lkup/sync";
import { CLIENT_VERSION, clientOlderThan } from "../lib/version.ts";
import type { PasskeyRequestOptions } from "../lib/webauthn.ts";
import {
  type AccessPoll,
  type AccessRequest,
  type AccessTicket,
  type BlobTransport,
  type EnrollResult,
  type EnrollSetup,
  type FactorRequest,
  type NodeProof,
  type PairRequest,
  type PairResult,
  type ServerTimeListener,
  type SessionInfo,
  type SessionTransport,
  type SignInRequest,
  type SignInStep,
  type SsoAppCallbackRequest,
  type SsoFinishRequest,
  type SsoFinishResult,
  type SsoLinkStartRequest,
  type SsoStarted,
  type SsoStartRequest,
  SyncError,
  type SyncTransport,
} from "./transport.ts";

const HTTP_BY_CODE: Record<string, number> = {
  node_unknown: 401,
  node_revoked: 403,
  node_forgotten: 403,
  actor_unknown: 403,
  cursor_unknown: 409,
  epoch_changed: 409,
  log_pruned: 409,
};

function toSyncError(e: unknown): unknown {
  if (e instanceof AuthorityError) return new SyncError(HTTP_BY_CODE[e.code] ?? 400, e.code);
  return e;
}

export interface InProcessOptions {
  /** Who this node is on the authority; `pair` binds the node to this person. */
  personId: string;
  /** Called after each push commit; return true to drop the response (scenario 7). */
  dropPushResponse?: () => boolean;
  /** Return true to fail every call with a network error (offline). */
  offline?: () => boolean;
  /** Invite codes `pair` accepts; others fail with `invite_invalid`. */
  invites?: Set<string>;
  /** Logins (lower case) → password `signInWithPassword` accepts; others fail `bad_credentials`. */
  passwords?: Map<string, string>;
  /** After this many failures in a row every attempt is `429 too_many_attempts` (plan 5.5). */
  signInAttempts?: number;
  /** The server's clock (unix ms), reported like `X-Server-Time` through `onServerTime` (§8). */
  serverTime?: () => number;
  /** The device's wall clock for `sentAt` / `receivedAt`; default `Date.now`. */
  localNow?: () => number;
  onServerTime?: ServerTimeListener;
  /** The server's `min_client_version` (§7): every call fails with 426 while the app is older. */
  minClientVersion?: () => string | null;
  /** `offline_limit_s` of pair and session responses (§9). */
  offlineLimitS?: () => number;
  /** Return true and every call fails with `403 node_forgotten` (§10). */
  forgotten?: () => boolean;
  /** Return true and every call fails with `403 node_revoked` (checked after `forgotten` and `removed`). */
  revoked?: () => boolean;
  /**
   * Return true and every call fails with `401 { error: "unauthorized", reason: "person_removed" }`
   * (checked after `forgotten`, before `revoked`: Revoke on a removed person's device changes
   * nothing): the person was removed from the plant (contracts §127.4).
   */
  removed?: () => boolean;
  /** The server's log floor (§11): a pull with `since` below it fails with `409 log_pruned`. */
  logFloor?: () => number;
  /** Return an error code and every blob call fails with that code (`HTTP 503`), e.g. `busy`. */
  blobFailure?: () => string | null;
  /** A refusal `requestAccess` answers with (§26), e.g. `node_known` or `too_many_attempts`. */
  accessRefusal?: () => SyncError | null;
  /** The emulated second step of a password sign-in (contracts §121.5); absent = none. */
  secondFactor?: InProcessSecondFactor;
  /** Single sign-on as the unit tests need it (contracts §120.2); absent = the routes answer `404 sso_off`. */
  sso?: InProcessSso;
}

/**
 * The server's single sign-on routes as the web tests need them: a flow is kept with the tab's
 * binding, and a finish needs the ticket the emulated callback "gave" plus the matching secret —
 * any mismatch is `403 sso_refused`, as on the server (contracts §120.2 step 5).
 */
export interface InProcessSso {
  /** The ticket the emulated callback hands out for every flow. */
  ticket: string;
  /** Where `authorize_url` points; default `https://idp.example/authorize`. */
  authorizeUrl?: string;
  /** A refusal for a start (`sso_wrong_origin`, `busy`, …); null = go on. */
  startRefusal?: () => SyncError | null;
  /** A refusal for the finish after the ticket and the tab passed (`no_access`, `not_linked`, …). */
  finishRefusal?: () => SyncError | null;
  /** «Required» (contracts §120.9): a right password is answered `403 sso_required`. */
  passwordRefused?: boolean;
}

/** A flow as the emulated server keeps it (contracts §120.2); the binding is the hash, never the secret. */
export interface InProcessSsoFlow {
  flow_id: string;
  purpose: "sign_in" | "link";
  tab_binding: string;
  node: PairRequest["node"] | null;
  /** The finish was tried with a wrong ticket or secret: the flow is dead (a ticket works once). */
  failed: boolean;
  done: boolean;
}

/**
 * The server's second step as the unit tests need it: what a password sign-in answers, the codes
 * the factor step accepts, and the set-up it hands out. Five wrong answers end the half session.
 */
export interface InProcessSecondFactor {
  /** The step the half session starts in. */
  step: "second_factor" | "enroll";
  /** The answer's `methods`; default `totp` and `recovery_code` for a factor step. */
  methods?: string[];
  /** TOTP locked (contracts §121.6): a code is `403 factor_locked`. */
  locked?: boolean;
  /** The secret does not open (contracts §121.14): no `totp` method, `totp_state: "unreadable"`; a code is `403 factor_unreadable`. */
  unreadable?: boolean;
  /**
   * A passkey the person holds (contracts §121.10): `passkey` joins `methods`, `rp_ids` are the
   * `passkey_rp_ids` of the step, `id` is the credential the factor step accepts.
   */
  passkey?: { rp_ids: string[]; id: string };
  /** The code the factor step accepts. */
  code: string;
  recoveryCodes: string[];
  /** What `signInEnroll` hands out and the code `signInEnrollConfirm` takes. */
  setup?: {
    secret: string;
    otpauth_uri: string;
    code: string;
    recovery_codes: string[];
    clock_offset_s?: number;
  };
}

/** A request for access as the emulated server keeps it (§26); the test decides it. */
export interface InProcessAccessRequest {
  request_id: string;
  poll_token: string;
  node: PairRequest["node"];
  name: string;
  note: string | null;
  status: "pending" | "approved" | "rejected" | "expired" | "claimed" | "cancelled";
}

/** A blob the in-process server holds, with who uploaded it. */
export interface StoredBlob {
  bytes: Uint8Array;
  mime: string;
  created_by: string;
}

export class InProcessTransport implements SyncTransport, SessionTransport, BlobTransport {
  readonly authority: Authority;
  /** The node the session names; `pair` / `signInWithPassword` bind it to the node they get. */
  nodeId: string;
  private readonly opts: InProcessOptions;
  private token: string | null = null;

  constructor(authority: Authority, nodeId: string, opts: InProcessOptions) {
    this.authority = authority;
    this.nodeId = nodeId;
    this.opts = opts;
  }

  /** Calls made so far, for tests that count round trips. */
  calls = 0;

  /** What the HTTP middleware does before any handler: offline, version gate, forgotten node. */
  private guard(): void {
    this.calls += 1;
    if (this.opts.offline?.()) throw new TypeError("Failed to fetch");
    this.reportTime();
    const min = this.opts.minClientVersion?.() ?? null;
    if (min !== null && clientOlderThan(min)) {
      throw new SyncError(426, "client_too_old", undefined, {
        error: "client_too_old",
        min_client_version: min,
        client_version: CLIENT_VERSION,
      });
    }
    if (this.opts.forgotten?.()) throw new SyncError(403, "node_forgotten");
    if (this.opts.removed?.()) {
      throw new SyncError(401, "unauthorized", undefined, {
        error: "unauthorized",
        reason: "person_removed",
      });
    }
    if (this.opts.revoked?.()) throw new SyncError(403, "node_revoked");
  }

  private reportTime(): void {
    if (!this.opts.serverTime || !this.opts.onServerTime) return;
    const now = this.opts.localNow ?? (() => Date.now());
    const at = now();
    this.opts.onServerTime(this.opts.serverTime(), at, at);
  }

  async push(epoch: string | null, ops: readonly Op[]): Promise<PushResult> {
    this.guard();
    try {
      const res = await this.authority.push(ops, { node_id: this.nodeId }, epoch ?? undefined);
      if (this.opts.dropPushResponse?.()) throw new TypeError("Failed to fetch");
      return res;
    } catch (e) {
      throw toSyncError(e);
    }
  }

  async pull(since: number, cursor: number): Promise<PullResult> {
    this.guard();
    const floor = this.opts.logFloor?.() ?? 0;
    if (since < floor) throw new SyncError(409, "log_pruned");
    try {
      return await this.authority.pull(since, { node_id: this.nodeId }, cursor);
    } catch (e) {
      throw toSyncError(e);
    }
  }

  async bootstrap(): Promise<BootstrapResult> {
    this.guard();
    try {
      return await this.authority.bootstrap({ node_id: this.nodeId });
    } catch (e) {
      throw toSyncError(e);
    }
  }

  async recover(payload: RecoverPayload): Promise<RecoverReport> {
    this.guard();
    try {
      return await this.authority.recover(payload);
    } catch (e) {
      throw toSyncError(e);
    }
  }

  async instanceId(): Promise<string> {
    return "in-process";
  }

  async pair(req: PairRequest): Promise<PairResult> {
    this.guard();
    if (this.opts.invites && !this.opts.invites.has(req.code)) {
      throw new SyncError(403, "invite_invalid");
    }
    return this.open(req.node);
  }

  /** Failed password attempts in a row, for the emulated limit. */
  failures = 0;

  /** The half session of the emulated second step: the node it waits to open a session on. */
  private half: {
    token: string;
    node: PairRequest["node"];
    attempts: number;
    step: string;
  } | null = null;

  async signInWithPassword(req: SignInRequest): Promise<PairResult | SignInStep> {
    this.guard();
    const limit = this.opts.signInAttempts ?? Number.POSITIVE_INFINITY;
    if (this.failures >= limit) {
      throw new SyncError(429, "too_many_attempts", undefined, {
        error: "too_many_attempts",
        retry_after_s: 300,
      });
    }
    const expected = this.opts.passwords?.get(req.login.trim().toLowerCase());
    if (expected === undefined || expected !== req.password) {
      this.failures += 1;
      throw new SyncError(403, "bad_credentials");
    }
    this.failures = 0;
    // Contracts §120.9: «required» turns the password away only after it verified.
    if (this.opts.sso?.passwordRefused) throw new SyncError(403, "sso_required");
    const factor = this.opts.secondFactor;
    if (!factor) return this.open(req.node);
    // Contracts §121.15: an old client cannot take the second step.
    if (req.second_factor !== 1) {
      throw new SyncError(426, "client_too_old", undefined, {
        error: "client_too_old",
        min_client_version: "0.18.0",
        client_version: CLIENT_VERSION,
      });
    }
    this.half = { token: "half-session", node: req.node, attempts: 0, step: factor.step };
    return this.stepAnswer();
  }

  private stepAnswer(): SignInStep {
    const factor = this.opts.secondFactor;
    const half = this.half;
    if (!factor || !half) throw new SyncError(401, "factor_expired");
    const step = half.step === "second_factor" ? "second_factor" : "enroll";
    return {
      step,
      factor_token: half.token,
      expires_at: Date.now() + 5 * 60_000,
      methods:
        step === "enroll"
          ? []
          : (factor.methods ?? [
              ...(factor.locked || factor.unreadable ? [] : ["totp"]),
              "recovery_code",
              ...(factor.passkey ? ["passkey"] : []),
            ]),
      ...(step === "second_factor" && (factor.locked || factor.unreadable)
        ? { totp_state: factor.unreadable ? ("unreadable" as const) : ("locked" as const) }
        : {}),
      passkey_rp_ids: step === "second_factor" ? (factor.passkey?.rp_ids ?? []) : [],
    };
  }

  /** The half session if the handle is its own and it is not spent (five wrong answers). */
  private liveHalf(token: string, steps: readonly string[]): NonNullable<typeof this.half> {
    const half = this.half;
    if (!half || half.token !== token || half.attempts >= 5 || !steps.includes(half.step)) {
      throw new SyncError(401, "factor_expired");
    }
    return half;
  }

  async signInFactor(req: FactorRequest): Promise<PairResult | SignInStep> {
    this.guard();
    const factor = this.opts.secondFactor;
    const half = this.liveHalf(req.factor_token, ["second_factor"]);
    if (!factor) throw new SyncError(401, "factor_expired");
    half.attempts += 1;
    const left = 5 - half.attempts;
    if (req.code !== undefined) {
      if (factor.locked || factor.unreadable) {
        const error = factor.unreadable ? "factor_unreadable" : "factor_locked";
        throw new SyncError(403, error, undefined, { error, methods: ["recovery_code"] });
      }
      if (req.code.replace(/[\s-]/g, "") !== factor.code) {
        throw new SyncError(403, "wrong_code", undefined, {
          error: "wrong_code",
          attempts_left: left,
        });
      }
    } else if (req.passkey !== undefined) {
      if (!factor.passkey || req.passkey.id !== factor.passkey.id) {
        throw new SyncError(403, "passkey_failed", undefined, {
          error: "passkey_failed",
          attempts_left: left,
        });
      }
    } else if (req.recovery_code !== undefined) {
      const wanted = req.recovery_code.replace(/[\s-]/g, "").toUpperCase();
      if (!factor.recoveryCodes.some((c) => c.replace(/-/g, "") === wanted)) {
        throw new SyncError(403, "wrong_recovery_code", undefined, {
          error: "wrong_recovery_code",
          attempts_left: left,
        });
      }
    } else {
      throw new SyncError(400, "invalid");
    }
    if (req.then === "replace") {
      half.step = "replace";
      half.attempts = 0;
      return this.stepAnswer();
    }
    this.half = null;
    return this.open(half.node);
  }

  /** The challenges handed out, in order (a test reads what the page was told to sign). */
  readonly passkeyOptionRequests: Array<{ factor_token: string; rp_id: string }> = [];

  async signInPasskeyOptions(req: {
    factor_token: string;
    rp_id: string;
  }): Promise<PasskeyRequestOptions> {
    this.guard();
    this.liveHalf(req.factor_token, ["second_factor"]);
    const passkey = this.opts.secondFactor?.passkey;
    if (!passkey?.rp_ids.includes(req.rp_id)) {
      throw new SyncError(409, "no_passkey_here");
    }
    this.passkeyOptionRequests.push({ factor_token: req.factor_token, rp_id: req.rp_id });
    return {
      challenge: "Y2hhbGxlbmdl",
      rp_id: req.rp_id,
      allow_credentials: [{ type: "public-key", id: passkey.id, transports: ["internal"] }],
      user_verification: "preferred",
      timeout_ms: 120_000,
    };
  }

  async signInEnroll(req: { factor_token: string }): Promise<EnrollSetup> {
    this.guard();
    this.liveHalf(req.factor_token, ["enroll", "replace"]);
    const setup = this.opts.secondFactor?.setup;
    if (!setup) throw new SyncError(409, "enroll_not_allowed");
    return { secret: setup.secret, otpauth_uri: setup.otpauth_uri };
  }

  async signInEnrollConfirm(req: {
    factor_token: string;
    code: string;
    node_proof?: NodeProof;
  }): Promise<EnrollResult> {
    this.guard();
    const half = this.liveHalf(req.factor_token, ["enroll", "replace"]);
    const setup = this.opts.secondFactor?.setup;
    if (!setup) throw new SyncError(409, "enroll_not_allowed");
    half.attempts += 1;
    if (req.code.replace(/[\s-]/g, "") !== setup.code) {
      throw new SyncError(403, "wrong_code", undefined, {
        error: "wrong_code",
        attempts_left: 5 - half.attempts,
      });
    }
    this.half = null;
    return {
      ...(await this.open(half.node)),
      recovery_codes: setup.recovery_codes,
      clock_offset_s: setup.clock_offset_s ?? 0,
    };
  }

  /** Requests for access (§26), in the order they were made; decide them with `decideAccess`. */
  readonly accessRequests: InProcessAccessRequest[] = [];

  async requestAccess(req: AccessRequest): Promise<AccessTicket> {
    this.guard();
    const refusal = this.opts.accessRefusal?.() ?? null;
    if (refusal) throw refusal;
    const n = this.accessRequests.length + 1;
    const request: InProcessAccessRequest = {
      request_id: `req-${n}`,
      poll_token: `poll-${n}`,
      node: req.node,
      name: req.name,
      note: req.note ?? null,
      status: "pending",
    };
    // One open request per node key, as on the server.
    for (const r of this.accessRequests) {
      if (r.node.public_key === req.node.public_key && r.status === "pending") r.status = "expired";
    }
    this.accessRequests.push(request);
    return {
      request_id: request.request_id,
      poll_token: request.poll_token,
      expires_at: (this.opts.serverTime?.() ?? Date.now()) + 24 * 60 * 60 * 1000,
    };
  }

  /** What an administrator does on the server: approve (for `personId`), reject, or let expire. */
  decideAccess(requestId: string, status: "approved" | "rejected" | "expired"): void {
    const request = this.accessRequests.find((r) => r.request_id === requestId);
    if (!request) throw new Error(`no access request ${requestId}`);
    request.status = status;
  }

  async pollAccess(ticket: Pick<AccessTicket, "request_id" | "poll_token">): Promise<AccessPoll> {
    this.guard();
    const request = this.accessRequests.find(
      (r) => r.request_id === ticket.request_id && r.poll_token === ticket.poll_token,
    );
    if (!request || request.status === "cancelled") throw new SyncError(404, "request_not_found");
    if (request.status !== "approved") return { status: request.status };
    request.status = "claimed";
    return { status: "approved", ...(await this.open(request.node)) };
  }

  /** Contracts §32: an open request (pending or approved) becomes `cancelled`. */
  async cancelAccess(ticket: Pick<AccessTicket, "request_id" | "poll_token">): Promise<void> {
    this.guard();
    const request = this.accessRequests.find(
      (r) => r.request_id === ticket.request_id && r.poll_token === ticket.poll_token,
    );
    if (!request || request.status === "cancelled") throw new SyncError(404, "request_not_found");
    if (request.status !== "pending" && request.status !== "approved") {
      throw new SyncError(409, "request_closed");
    }
    request.status = "cancelled";
  }

  /** Flows the emulated server has started, in order. */
  readonly ssoFlows: InProcessSsoFlow[] = [];

  private ssoFlow(
    purpose: "sign_in" | "link",
    tabBinding: string,
    node: PairRequest["node"] | null,
  ): SsoStarted {
    const sso = this.opts.sso;
    if (!sso) throw new SyncError(404, "sso_off");
    const refusal = sso.startRefusal?.() ?? null;
    if (refusal) throw refusal;
    const flow: InProcessSsoFlow = {
      flow_id: `flow-${this.ssoFlows.length + 1}`,
      purpose,
      tab_binding: tabBinding,
      node,
      failed: false,
      done: false,
    };
    this.ssoFlows.push(flow);
    return {
      flow_id: flow.flow_id,
      authorize_url: `${sso.authorizeUrl ?? "https://idp.example/authorize"}?flow=${flow.flow_id}`,
      expires_at: Date.now() + 10 * 60_000,
    };
  }

  async ssoStart(req: SsoStartRequest): Promise<SsoStarted> {
    this.guard();
    return this.ssoFlow("sign_in", req.tab_binding, req.node);
  }

  async ssoLinkStart(req: SsoLinkStartRequest): Promise<SsoStarted> {
    this.guard();
    if (this.token === null) throw new SyncError(401, "unauthorized");
    return this.ssoFlow("link", req.tab_binding, null);
  }

  async ssoFinish(req: SsoFinishRequest): Promise<SsoFinishResult> {
    this.guard();
    const sso = this.opts.sso;
    if (!sso) throw new SyncError(404, "sso_off");
    const flow = this.ssoFlows.find((f) => f.flow_id === req.flow_id);
    const refused = new SyncError(403, "sso_refused");
    if (!flow || flow.failed || flow.done) throw refused;
    const bound = (await sha256Hex(`sso-tab:${req.tab_secret}`)) === flow.tab_binding;
    if (!bound || req.ticket !== sso.ticket) {
      flow.failed = true;
      throw refused;
    }
    const refusal = sso.finishRefusal?.() ?? null;
    if (refusal) {
      flow.failed = true;
      throw refusal;
    }
    flow.done = true;
    if (flow.purpose === "link" || flow.node === null) return { linked: true };
    return this.open(flow.node);
  }

  /** Contracts §120.14: the app's flow ends in the same request; `url` must carry the ticket as its `code`. */
  async ssoAppCallback(req: SsoAppCallbackRequest): Promise<PairResult> {
    this.guard();
    const sso = this.opts.sso;
    if (!sso) throw new SyncError(404, "sso_off");
    const flow = this.ssoFlows.find((f) => f.flow_id === req.flow_id);
    const refused = new SyncError(403, "sso_refused");
    if (!flow || flow.failed || flow.done) throw refused;
    const bound = (await sha256Hex(`sso-tab:${req.tab_secret}`)) === flow.tab_binding;
    if (!bound || !req.url.includes(`code=${sso.ticket}`)) {
      flow.failed = true;
      throw refused;
    }
    const refusal = sso.finishRefusal?.() ?? null;
    if (refusal) {
      flow.failed = true;
      throw refusal;
    }
    flow.done = true;
    if (flow.node === null) throw refused;
    return this.open(flow.node);
  }

  private async open(node: PairRequest["node"]): Promise<PairResult> {
    await this.authority.registerNode({
      node_id: node.node_id,
      actor_id: this.opts.personId,
      public_key: node.public_key,
      revoked: false,
    });
    this.token = `tok-${node.node_id}`;
    // As the server: the session is the node's that paired (the loop tells a mismatch, §34).
    this.nodeId = node.node_id;
    return {
      token: this.token,
      person_id: this.opts.personId,
      role: this.authority.getActor(this.opts.personId)?.role ?? "operator",
      site_ids: [...(this.authority.getActor(this.opts.personId)?.site_ids ?? [])],
      node_id: node.node_id,
      instance_id: "in-process",
      epoch: this.authority.epoch,
      fingerprint: "sha256:in-process",
      offline_limit_s: this.opts.offlineLimitS?.() ?? 0,
    };
  }

  async session(): Promise<SessionInfo> {
    this.guard();
    if (this.token === null) throw new SyncError(401, "unauthorized");
    const actor = this.authority.getActor(this.opts.personId);
    return {
      person_id: this.opts.personId,
      role: actor?.role ?? "operator",
      site_ids: [...(actor?.site_ids ?? [])],
      node_id: this.nodeId,
      epoch: this.authority.epoch,
      offline_limit_s: this.opts.offlineLimitS?.() ?? 0,
      has_password: (this.opts.passwords?.size ?? 0) > 0,
    };
  }

  async signOut(): Promise<void> {
    this.token = null;
  }

  /** Finished blobs by hash, like `blobs/<sha>` on the server. */
  readonly blobs = new Map<string, StoredBlob>();
  /** Every blob call in order (`HEAD <sha>`, `PUT <sha>/<i>`, `POST <sha>/complete`). */
  readonly blobLog: string[] = [];
  private readonly parts = new Map<string, Uint8Array[]>();

  private blobGuard(): void {
    this.guard();
    const failure = this.opts.blobFailure?.() ?? null;
    if (failure !== null) throw new SyncError(503, failure);
  }

  async hasBlob(sha: string): Promise<boolean> {
    this.blobLog.push(`HEAD ${sha}`);
    this.blobGuard();
    return this.blobs.has(sha);
  }

  async putBlob(sha: string, bytes: Uint8Array, mime: string): Promise<void> {
    const size = 4 * 1024 * 1024;
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < bytes.byteLength || offset === 0; offset += size) {
      chunks.push(bytes.slice(offset, offset + size));
      if (bytes.byteLength === 0) break;
    }
    for (const [i, chunk] of chunks.entries()) {
      this.blobLog.push(`PUT ${sha}/${i}`);
      this.blobGuard();
      const parts = this.parts.get(sha) ?? [];
      parts[i] = chunk;
      this.parts.set(sha, parts);
    }
    this.blobLog.push(`POST ${sha}/complete`);
    this.blobGuard();
    const parts = this.parts.get(sha) ?? [];
    this.parts.delete(sha);
    const total = parts.reduce((n, p) => n + p.byteLength, 0);
    const whole = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      whole.set(p, offset);
      offset += p.byteLength;
    }
    if (total !== bytes.byteLength) throw new SyncError(400, "size_mismatch");
    if ((await sha256Hex(whole)) !== sha) throw new SyncError(409, "hash_mismatch");
    if (!this.blobs.has(sha)) {
      this.blobs.set(sha, { bytes: whole, mime, created_by: this.opts.personId });
    }
  }
}
