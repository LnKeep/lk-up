// The second factor's HTTP surface (contracts §121). Public, before there is a session — the half
// session of a password sign-in:
//
//   POST /api/sign-in/factor          { factor_token, code | recovery_code, then? }
//   POST /api/sign-in/enroll          { factor_token }                     → { secret, otpauth_uri }
//   POST /api/sign-in/enroll/confirm  { factor_token, code }               → the session + recovery codes
//
// (`POST /api/sign-in` itself answers `{ step, factor_token, … }` instead of a session when the
// person needs a factor; that part lives in `account.ts`.) The half session is a `sign_in_challenge`
// row: never a session — no `session` row, no node registered or bound until the factor passes.
// Failures count against the half session (5), the peer address (20 per 5 minutes under
// `factor-ip:<address>`, checked by these routes only — never under the password step's `ip:`, so five
// typos behind one shared address block nobody's sign-in) and, for wrong TOTP codes, the person (10 in
// a seven-day window lock TOTP; contracts §121.6).
//
// Nothing here logs, audits or answers a secret: the TOTP secret leaves only in the set-up answer,
// recovery codes only in the answer that makes them, the factor token only in the answer that opens
// the half session. Pass 2 (passkeys, §121.10) adds a `passkey` proof and `passkey_rp_ids` here.

import { type Context, Hono } from "hono";
import type { SanEntry } from "../certs.ts";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { DEFAULT_PORT } from "../config.ts";
import type { ClientIp } from "./account.ts";
import { orgNameOf } from "./admin-setup.ts";
import { type NodeRow, revokeSessionsOf } from "./auth.ts";
import { isNodeProofRefusal, sessionFailure } from "./node-proof.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import {
  type Failure,
  type NodeInput,
  PASSWORD_ROLES,
  type PairResult,
  type SyncRuntime,
} from "./runtime.ts";
import {
  FACTOR_IP_ATTEMPTS,
  factorRequired,
  isFactorTokenFormat,
  isSecondFactorPolicy,
  normalizeRecoveryCode,
  normalizeTotpCode,
  otpauthAccount,
  otpauthUri,
  type SecondFactorPolicy,
} from "./second-factor.ts";
import { mailFactorEvent } from "./second-factor-notices.ts";
import { type ChallengeRow, Restoring, type StoredPasskey } from "./second-factor-store.ts";
import {
  ALG_ES256,
  ALG_RS256,
  b64urlEncode,
  checkChallengeRow,
  PASSKEYS_MAX,
  parseClientData,
  verifyAssertion,
  verifyRegistration,
  WEBAUTHN_TIMEOUT_MS,
} from "./webauthn.ts";

export { mailFactorEvent };

/** The server's own listener, live: its port and the SAN set of the certificate it serves (contracts §121.8). */
export type PasskeyServer = () => { port: number; san: readonly SanEntry[] } | undefined;

export interface SecondFactorRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
  /** Factor failures per address (default 20 per 5 minutes); its own limiter, not the password step's. */
  ipLimiter?: RateLimiter;
  /**
   * 5 wrong proofs per 5 minutes per session on the routes that change one's own factor — and on
   * the person's own password change (`/api/session/password`), which shares it.
   */
  selfLimiter?: RateLimiter;
  /** What `/api/sign-in` answers for a session (the token, the person and the server's identity). */
  sessionBody: (res: PairResult) => Record<string, unknown>;
  /** The names of the certificate and the port, for the passkey address (contracts §121.8); absent = none. */
  serverAddress?: PasskeyServer;
}

/**
 * Contracts §121.13: a write of the store refused because a restore runs is a `503 restoring`, like
 * the guard in front of the routes; any other error goes on to the app's handler.
 */
export function answerRestoring(err: Error, c: Context): Response {
  if (err instanceof Restoring) return c.json({ error: "restoring" }, 503);
  throw err;
}

/**
 * The key of a SESSION in the limiter of one's own proofs (contracts §121.7, review2 N4). Not the
 * person's: whoever holds a stolen session has no password to open another, so the bound on
 * guessing stays, but five wrong tries of the thief no longer block the person's own sessions.
 * The audit stays per person.
 */
export const factorSelfKey = (sessionId: string): string => `factor-self:${sessionId}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

/** A device label for a mail: one line, at most 80 characters, no control characters. */
function deviceText(node: { kind: string; label: string | null }): string {
  const raw = node.label ?? node.kind;
  const text = [...raw]
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch))
    .join("")
    .trim();
  return (text === "" ? node.kind : text).slice(0, 80);
}

/**
 * The person's passkeys that can be used now (contracts §121.10): passkeys are on and the passkey
 * is stored under the current address. Passkeys stored under an older address are kept, never offered.
 */
export function usablePasskeys(runtime: SyncRuntime, personId: string): StoredPasskey[] {
  const address = runtime.secondFactor.passkeyRpId();
  if (address === null) return [];
  return runtime.secondFactor.passkeysOf(personId).filter((p) => p.rp_id === address);
}

/** What a person can answer a half session with right now (contracts §121.5). */
export function factorMethods(runtime: SyncRuntime, personId: string): string[] {
  const methods: string[] = [];
  // TOTP is offered while the secret opens and is not locked (an unreadable one leaves it out).
  if (runtime.secondFactor.stateOf(personId) === "on") methods.push("totp");
  if (runtime.secondFactor.recoveryLeft(personId) > 0) methods.push("recovery_code");
  // A passkey works while TOTP is locked or unreadable too (its success unlocks, §121.6).
  if (usablePasskeys(runtime, personId).length > 0) methods.push("passkey");
  return methods;
}

/** The answer that opens a half session (`POST /api/sign-in`, and the lost-phone path of the factor). */
export function stepBody(
  runtime: SyncRuntime,
  token: string,
  row: ChallengeRow,
  step: "second_factor" | "enroll",
): Record<string, unknown> {
  const state = runtime.secondFactor.stateOf(row.person_id);
  return {
    step,
    factor_token: token,
    expires_at: row.expires_at,
    methods: step === "second_factor" ? factorMethods(runtime, row.person_id) : [],
    // Why `totp` is not offered: locked, or unreadable (the secret does not open — set up again).
    ...(step === "second_factor" && (state === "locked" || state === "unreadable")
      ? { totp_state: state }
      : {}),
    // The RP IDs of the person's passkeys usable now: the passkey address, or none (off, or none stored there).
    passkey_rp_ids:
      step === "second_factor"
        ? [...new Set(usablePasskeys(runtime, row.person_id).map((p) => p.rp_id))]
        : [],
  };
}

type Proof =
  | { kind: "code" | "recovery_code"; value: string }
  /** The sign-in's assertion, as sent: every field is untrusted and judged by the verifier. */
  | { kind: "passkey"; value: Record<string, unknown> };

/**
 * Exactly one proof of the three, in its normal form; null for anything else. A `passkey` counts
 * as a proof only where `allowPasskey` (the sign-in's factor route): one's own routes keep
 * `password` + `code | recovery_code` (contracts §121.7), and a passkey there is a malformed body.
 */
function proofOf(body: Record<string, unknown>, allowPasskey = false): Proof | null {
  const present = ["code", "recovery_code", "passkey"].filter(
    (k) => body[k] !== undefined && body[k] !== null,
  );
  if (present.length !== 1) return null;
  if (present[0] === "code") {
    const value = normalizeTotpCode(body.code);
    return value === null ? null : { kind: "code", value };
  }
  if (present[0] === "recovery_code") {
    const value = normalizeRecoveryCode(body.recovery_code);
    return value === null ? null : { kind: "recovery_code", value };
  }
  if (allowPasskey && isRecord(body.passkey)) return { kind: "passkey", value: body.passkey };
  return null;
}

export interface ProveSelfOptions {
  /** A current `code` or `recovery_code` is asked for (the person has a factor). */
  needFactor: boolean;
  /** The password is asked for (default true; an administrator without one has none to give). */
  needPassword?: boolean;
  /** Where the proof is asked: PK's own routes (`account`) or linking an SSO account (`sso_link`, contracts §120.8). */
  context: "account" | "sso_link";
  /** The peer address for the audit lines. */
  ip: string | null;
}

/**
 * The proof of oneself that §121.7 puts in front of every change of one's own factor, and §120.8 in
 * front of linking an SSO account: the password and, once the person has a factor, a current `code`
 * or `recovery_code` (a recovery code is used up). Wrong proofs are audited with the reason and
 * count against 5 per 5 minutes per session in `selfLimiter` (one limiter for every caller); wrong
 * TOTP codes also count towards the lock of §121.6. Null while the proof holds, else the refusal.
 */
export async function proveSelf(
  runtime: SyncRuntime,
  selfLimiter: RateLimiter,
  c: Context<SyncEnv>,
  body: Record<string, unknown>,
  options: ProveSelfOptions,
): Promise<Response | null> {
  const { needFactor, needPassword = true, context, ip } = options;
  const session = c.get("session");
  if (needPassword && typeof body.password !== "string") return c.json({ error: "invalid" }, 400);
  const proof = needFactor ? proofOf(body) : null;
  if (needFactor && !proof) return c.json({ error: "invalid" }, 400);
  const now = runtime.now();
  const key = factorSelfKey(session.session_id);
  const verdict = selfLimiter.check(key, now);
  if (!verdict.allowed) {
    c.header("Retry-After", String(verdict.retryAfterS));
    return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
  }
  if (
    needPassword &&
    !(await runtime.verifyPersonPassword(session.person_id, String(body.password)))
  ) {
    selfLimiter.fail(key, now);
    runtime.audit({
      who: session.person_id,
      what: "sign_in_failed",
      node: session.node_id,
      ip,
      detail: {
        reason: "wrong_current_password",
        context: context === "account" ? "second_factor" : context,
      },
    });
    return c.json({ error: "bad_credentials" }, 403);
  }
  if (!proof) return null;
  const refused = (
    method: "totp" | "recovery_code",
    error: "wrong_code" | "wrong_recovery_code",
    failures?: number,
  ): Response => {
    selfLimiter.fail(key, now);
    runtime.audit({
      who: session.person_id,
      what: "second_factor_failed",
      node: session.node_id,
      ip,
      detail: {
        method,
        reason: error,
        context,
        ...(failures === undefined ? {} : { failures }),
      },
    });
    return c.json({ error }, 403);
  };
  if (proof.kind === "code") {
    const res = runtime.secondFactor.attemptTotp(session.person_id, proof.value);
    if (res.outcome === "no_factor") return c.json({ error: "no_second_factor" }, 409);
    if (res.outcome === "invalid") return c.json({ error: "invalid" }, 400);
    if (res.outcome === "unreadable") {
      return c.json(
        { error: "factor_unreadable", methods: factorMethods(runtime, session.person_id) },
        403,
      );
    }
    if (res.outcome === "locked") {
      return c.json(
        { error: "factor_locked", methods: factorMethods(runtime, session.person_id) },
        403,
      );
    }
    if (res.outcome === "wrong") {
      const response = refused("totp", "wrong_code", res.failures);
      if (res.locked_now) {
        runtime.audit({
          who: session.person_id,
          what: "second_factor_locked",
          node: session.node_id,
          ip,
          detail: { failures: res.failures, context },
        });
        mailFactorEvent(runtime, session.person_id, {
          event: "factor_locked",
          when: runtime.now(),
          ip,
        });
      }
      return response;
    }
    return null;
  }
  if (!runtime.secondFactor.useRecoveryCode(session.person_id, proof.value)) {
    return refused("recovery_code", "wrong_recovery_code");
  }
  const left = runtime.secondFactor.recoveryLeft(session.person_id);
  runtime.audit({
    who: session.person_id,
    what: "recovery_code_used",
    node: session.node_id,
    ip,
    detail: { left, context },
  });
  mailFactorEvent(runtime, session.person_id, {
    event: "recovery_used",
    when: runtime.now(),
    ip,
    left,
  });
  return null;
}

export function registerSecondFactorRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: SecondFactorRouteOptions,
): void {
  const r = new Hono<SyncEnv>();
  r.onError(answerRestoring);
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  const limiter = opts.ipLimiter ?? new RateLimiter({ attempts: FACTOR_IP_ATTEMPTS });
  const store = runtime.secondFactor;
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  /**
   * The names an administrator may choose the passkey address among (contracts §121.8): the DNS
   * entries of the certificate the listener serves now, without the server's own `<instance_id>.local`
   * (an address nobody would type), lower case, once each. IPs are never choices.
   */
  const passkeyChoices = (): string[] => {
    const own = `${runtime.instanceId}.local`.toLowerCase();
    const out: string[] = [];
    for (const entry of opts.serverAddress?.()?.san ?? []) {
      if (entry.type !== "dns") continue;
      const name = entry.value.trim().toLowerCase();
      if (name !== "" && name !== own && !out.includes(name)) out.push(name);
    }
    return out;
  };
  const serverPort = (): number => opts.serverAddress?.()?.port ?? DEFAULT_PORT;
  /** `https://<rp_id>:<port>` while passkeys are on, else null. */
  const passkeyUrl = (rpId: string | null = store.passkeyRpId()): string | null =>
    rpId === null ? null : `https://${rpId}:${serverPort()}`;

  r.use("/api/sign-in/*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    c.header("Cache-Control", "no-store");
    await next();
  });

  /** (1) The address is blocked: `429 too_many_attempts`, not counted. */
  const blockedByAddress = (c: Context): Response | null => {
    const ip = ipOf(c);
    if (!ip) return null;
    const verdict = limiter.check(`factor-ip:${ip}`, runtime.now());
    if (verdict.allowed) return null;
    runtime.audit({ what: "sign_in_rate_limited", ip, detail: { step: "second_factor" } });
    c.header("Retry-After", String(verdict.retryAfterS));
    return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
  };

  /** A refused answer counts against the address. */
  const countFailure = (c: Context): void => {
    const ip = ipOf(c);
    if (ip) limiter.fail(`factor-ip:${ip}`, runtime.now());
  };

  /**
   * The node of a half session, validated and gated again: a node revoked or forgotten between
   * the steps gets its `403` here, before a code or a recovery code is spent on it.
   */
  const nodeOf = async (
    ch: ChallengeRow,
  ): Promise<
    { node: NodeInput; existing: NodeRow | undefined } | { status: number; error: string }
  > => {
    const node = await runtime.validateNode({
      node_id: ch.node_id,
      public_key: ch.node_public_key,
      kind: ch.node_kind,
      label: ch.node_label,
    });
    if (!node) return { status: 400, error: "invalid" };
    const verdict = runtime.nodeGate(node);
    if ("ok" in verdict) return { status: verdict.status, error: verdict.error };
    return { node, existing: verdict.existing };
  };

  /** The person of a half session is still a live person who may have a password. */
  const personStillEligible = (ch: ChallengeRow): boolean => {
    if (!runtime.livePerson(ch.person_id)) return false;
    const role = runtime.roleOf(ch.person_id);
    return role !== null && PASSWORD_ROLES.includes(role);
  };

  /** The answer to a refused `openSession` of a half session; a missing or wrong node proof is audited (contracts §128.3, never the signature). */
  const refusedSession = (c: Context, ch: ChallengeRow, res: Failure): Response => {
    if (isNodeProofRefusal(res)) {
      runtime.audit({
        who: ch.person_id,
        what: "sign_in_failed",
        node: ch.node_id,
        ip: ipOf(c),
        detail: { login: ch.login, reason: res.reason ?? res.error },
      });
    }
    return sessionFailure(c, res);
  };

  /**
   * Contracts §128.3: a half session that would re-bind the device is refused for a missing or wrong
   * node proof before a code, a recovery code or the set-up is spent on it — the session is judged
   * again by `openSession` at the end, this is the line that spends nothing.
   */
  const nodeProofGate = async (
    c: Context,
    ch: ChallengeRow,
    resolved: { existing: NodeRow | undefined },
    proof: unknown,
  ): Promise<Response | null> => {
    const refused = await runtime.nodeProofRefusal(resolved.existing, ch.person_id, proof);
    return refused ? refusedSession(c, ch, refused) : null;
  };

  /** The session answer of a finished half session, and the audit and mail that go with it. */
  const openSessionFor = async (
    c: Context,
    ch: ChallengeRow,
    resolved: { node: NodeInput; existing: NodeRow | undefined },
    how: {
      factor: "totp" | "recovery_code" | "passkey" | "enrolled";
      extra?: Record<string, unknown>;
      /** The body's `node_proof` (contracts §128.3): what a re-bind of the device must carry. */
      nodeProof: unknown;
    },
  ): Promise<Response> => {
    const res = await runtime.openSession(
      resolved.node,
      resolved.existing,
      ch.person_id,
      undefined,
      {
        nodeProof: how.nodeProof,
      },
    );
    if ("ok" in res) return refusedSession(c, ch, res);
    runtime.audit({
      who: res.person_id,
      what: "sign_in",
      node: res.node_id,
      ip: ipOf(c),
      detail: { login: ch.login, method: "password", factor: how.factor },
    });
    // Contracts §121.11: a sign-in on a device that is new to the person is mailed to them.
    const newDevice = !resolved.existing || resolved.existing.person_id !== ch.person_id;
    if (newDevice && how.factor !== "enrolled") {
      mailFactorEvent(runtime, ch.person_id, {
        event: "new_sign_in",
        when: runtime.now(),
        ip: ipOf(c),
        device: deviceText(resolved.node),
      });
    }
    return c.json({ ...opts.sessionBody(res), ...how.extra });
  };

  const expired = (c: Context): Response => c.json({ error: "factor_expired" }, 401);

  // ----- passkeys at the password step (contracts §121.10) ---------------------------------

  /**
   * The assertion of a half session, judged: the clientData is parsed, the challenge is found and
   * marked used BEFORE any further check (single use whatever the outcome), then the row, the
   * address, the passkey and the signature, and last the count moves — conditional on the value that
   * was read, so a concurrent use of the same passkey is refused like a cloned authenticator. The
   * reason is a code for the audit, never for the answer.
   */
  const checkPasskeyAnswer = async (
    ch: ChallengeRow,
    answer: Record<string, unknown>,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const cd = parseClientData(answer.client_data_json);
    if (!cd.ok) return { ok: false, reason: cd.reason };
    const taken = store.takeWebauthnChallenge(cd.value.challenge);
    const row = checkChallengeRow(
      taken,
      { purpose: "sign_in", person_id: ch.person_id, binding_id: ch.id },
      runtime.now(),
    );
    if (!row.ok) return { ok: false, reason: row.reason };
    const address = store.passkeyRpId();
    if (address === null) return { ok: false, reason: "passkeys_off" };
    if (row.value.rp_id !== address) return { ok: false, reason: "passkey_wrong_address" };
    const stored = typeof answer.id === "string" ? store.passkey(answer.id) : undefined;
    const verified = await verifyAssertion({
      person_id: ch.person_id,
      passkey: stored,
      challenge: { challenge: row.value.challenge, rp_id: row.value.rp_id },
      id: answer.id,
      client_data_json: answer.client_data_json,
      authenticator_data: answer.authenticator_data,
      signature: answer.signature,
      user_handle: answer.user_handle,
    });
    if (!verified.ok) return { ok: false, reason: verified.reason };
    if (
      !stored ||
      !store.touchPasskey(stored.id, stored.sign_count, verified.sign_count, runtime.now())
    ) {
      return { ok: false, reason: "sign_count" };
    }
    return { ok: true };
  };

  /**
   * `POST /api/sign-in/factor/passkey { factor_token, rp_id }`: steps (1)–(2) of the factor route,
   * not counted against the half session. A new challenge voids the unused earlier ones of the same
   * half session (the store does it), so the route cannot fill the table.
   */
  r.post("/api/sign-in/factor/passkey", gate, async (c) => {
    const body = await readJson(c);
    const rpId = pageHost(body?.rp_id);
    if (!body || !isFactorTokenFormat(body.factor_token) || rpId === null) {
      return c.json({ error: "invalid" }, 400);
    }
    const blocked = blockedByAddress(c);
    if (blocked) return blocked;
    const ch = store.liveChallenge(body.factor_token, ["second_factor"]);
    if (!ch || !personStillEligible(ch)) return expired(c);
    const here = usablePasskeys(runtime, ch.person_id);
    if (here.length === 0 || here[0]?.rp_id !== rpId)
      return c.json({ error: "no_passkey_here" }, 409);
    const row = store.openWebauthnChallenge({
      purpose: "sign_in",
      person_id: ch.person_id,
      rp_id: rpId,
      sign_in_id: ch.id,
    });
    return c.json({
      challenge: row.challenge,
      rp_id: rpId,
      allow_credentials: here.map((p) => ({
        type: "public-key",
        id: p.id,
        transports: p.transports ?? [],
      })),
      user_verification: "preferred",
      timeout_ms: WEBAUTHN_TIMEOUT_MS,
    });
  });

  // ----- POST /api/sign-in/factor ------------------------------------------------------------

  r.post("/api/sign-in/factor", gate, async (c) => {
    const body = await readJson(c);
    if (!body || !isFactorTokenFormat(body.factor_token)) return c.json({ error: "invalid" }, 400);
    const proof = proofOf(body, true);
    const then = body.then;
    if (!proof || (then !== undefined && then !== null && then !== "replace")) {
      return c.json({ error: "invalid" }, 400);
    }
    const replace = then === "replace";
    if (replace && proof.kind !== "recovery_code") return c.json({ error: "invalid" }, 400);

    const blocked = blockedByAddress(c);
    if (blocked) return blocked;
    const ch = store.liveChallenge(body.factor_token, ["second_factor"]);
    if (!ch || !personStillEligible(ch)) return expired(c);
    const resolved = await nodeOf(ch);
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status as 400);
    const noProof = await nodeProofGate(c, ch, resolved, body.node_proof);
    if (noProof) return noProof;
    const left = store.takeAttempt(ch.id);
    if (left === null) return expired(c);

    const ip = ipOf(c);
    const refused = (
      method: "totp" | "recovery_code" | "passkey",
      error: "wrong_code" | "wrong_recovery_code" | "passkey_failed",
      failures?: number,
      /** The audit's reason: the verifier's code for a passkey, never in the response. */
      reason: string = error,
    ): Response => {
      countFailure(c);
      runtime.audit({
        who: ch.person_id,
        what: "second_factor_failed",
        node: ch.node_id,
        ip,
        detail: {
          login: ch.login,
          method,
          reason,
          context: "sign_in",
          ...(failures === undefined ? {} : { failures }),
        },
      });
      // Contracts §121.6: the person is told when the half session ends on a wrong answer — at
      // once when its answers are used up, else when it expires (the sweep).
      store.noteWrong(ch.id, ip);
      if (left === 0) runtime.factorNotices.sweep();
      return c.json({ error, attempts_left: left }, 403);
    };

    let factor: "totp" | "recovery_code" | "passkey";
    if (proof.kind === "passkey") {
      const verdict = await checkPasskeyAnswer(ch, proof.value);
      if (!verdict.ok) return refused("passkey", "passkey_failed", undefined, verdict.reason);
      // Contracts §121.6: a passkey success unlocks TOTP like a recovery code does.
      store.clearTotpFailures(ch.person_id);
      factor = "passkey";
    } else if (proof.kind === "code") {
      const res = store.attemptTotp(ch.person_id, proof.value);
      if (res.outcome === "no_factor") return expired(c);
      if (res.outcome === "invalid") return c.json({ error: "invalid" }, 400);
      if (res.outcome === "unreadable") {
        return c.json(
          {
            error: "factor_unreadable",
            methods: factorMethods(runtime, ch.person_id),
            attempts_left: left,
          },
          403,
        );
      }
      if (res.outcome === "locked") {
        return c.json(
          {
            error: "factor_locked",
            methods: factorMethods(runtime, ch.person_id),
            attempts_left: left,
          },
          403,
        );
      }
      if (res.outcome === "wrong") {
        const response = refused("totp", "wrong_code", res.failures);
        if (res.locked_now) {
          runtime.audit({
            who: ch.person_id,
            what: "second_factor_locked",
            node: ch.node_id,
            ip,
            detail: { login: ch.login, failures: res.failures },
          });
          mailFactorEvent(runtime, ch.person_id, {
            event: "factor_locked",
            when: runtime.now(),
            ip,
          });
        }
        return response;
      }
      factor = "totp";
    } else {
      if (!store.useRecoveryCode(ch.person_id, proof.value)) {
        return refused("recovery_code", "wrong_recovery_code");
      }
      factor = "recovery_code";
      const recoveryLeft = store.recoveryLeft(ch.person_id);
      runtime.audit({
        who: ch.person_id,
        what: "recovery_code_used",
        node: ch.node_id,
        ip,
        detail: { login: ch.login, left: recoveryLeft, context: "sign_in" },
      });
      mailFactorEvent(runtime, ch.person_id, {
        event: "recovery_used",
        when: runtime.now(),
        ip,
        left: recoveryLeft,
      });
    }

    if (replace) {
      // The lost-phone path: the same row turns into a set-up, five fresh minutes, fresh attempts.
      if (!store.toReplace(ch.id)) return expired(c);
      const row = store.liveChallenge(body.factor_token, ["replace"]);
      if (!row) return expired(c);
      return c.json(stepBody(runtime, body.factor_token, row, "enroll"));
    }
    if (!store.markUsed(ch.id)) return expired(c);
    return openSessionFor(c, ch, resolved, { factor, nodeProof: body.node_proof });
  });

  // ----- POST /api/sign-in/enroll ------------------------------------------------------------

  /** Steps (1)–(2) of an enrolment route; the half session or the answer to give. */
  const enrolStep = async (c: Context, token: unknown): Promise<ChallengeRow | Response> => {
    if (!isFactorTokenFormat(token)) return c.json({ error: "invalid" }, 400);
    const blocked = blockedByAddress(c);
    if (blocked) return blocked;
    const ch = store.liveChallenge(token, ["enroll", "replace"]);
    if (!ch || !personStillEligible(ch)) return expired(c);
    // A factor made meanwhile (another browser) closes a first set-up; a replace keeps its right.
    if (ch.step === "enroll" && store.has(ch.person_id)) {
      return c.json({ error: "enroll_not_allowed" }, 409);
    }
    return ch;
  };

  r.post("/api/sign-in/enroll", gate, async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const ch = await enrolStep(c, body.factor_token);
    if (ch instanceof Response) return ch;
    const secret = store.startSetup(ch.person_id, "sign_in");
    return c.json({ secret, otpauth_uri: otpauthUriFor(runtime, ch.person_id, secret) });
  });

  r.post("/api/sign-in/enroll/confirm", gate, async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const code = normalizeTotpCode(body.code);
    if (!isFactorTokenFormat(body.factor_token) || code === null) {
      return c.json({ error: "invalid" }, 400);
    }
    const ch = await enrolStep(c, body.factor_token);
    if (ch instanceof Response) return ch;
    const resolved = await nodeOf(ch);
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status as 400);
    const noProof = await nodeProofGate(c, ch, resolved, body.node_proof);
    if (noProof) return noProof;
    const left = store.takeAttempt(ch.id);
    if (left === null) return expired(c);
    // Review2 N5: both the first set-up and the lost-phone replace happen at the password step, and
    // both are recorded as `sign_in` with the address — the administrators' table shows the line for
    // them (the audit below still tells the two apart).
    const done = store.finishEnrolment(ch.person_id, ch.id, code, {
      via: "sign_in",
      ip: ipOf(c),
    });
    if (done.outcome === "challenge_gone") return expired(c);
    if (done.outcome === "setup_expired") return c.json({ error: "setup_expired" }, 409);
    if (done.outcome !== "ok") {
      countFailure(c);
      runtime.audit({
        who: ch.person_id,
        what: "second_factor_failed",
        node: ch.node_id,
        ip: ipOf(c),
        detail: { login: ch.login, method: "totp", reason: "wrong_code", context: "enroll" },
      });
      return c.json({ error: "wrong_code", attempts_left: left }, 403);
    }
    const ip = ipOf(c);
    // The lost-phone path (contracts §121.5): the phone that held the authenticator very likely held
    // the app too, so once the new authenticator is confirmed every other session of the person ends.
    // Before the new session is opened, which is the one that stays.
    const lostPhone = ch.step === "replace";
    const ended = lostPhone ? revokeSessionsOf(runtime.db, ch.person_id, runtime.now()) : 0;
    runtime.audit({
      who: ch.person_id,
      what: "second_factor_enrolled",
      node: ch.node_id,
      ip,
      detail: {
        login: ch.login,
        via: lostPhone ? "replace" : "sign_in",
        drift_steps: done.drift_steps,
        ...(lostPhone ? { sessions_ended: ended } : {}),
      },
    });
    runtime.audit({
      who: ch.person_id,
      what: "recovery_codes_made",
      node: ch.node_id,
      ip,
      detail: { login: ch.login, count: done.recovery_codes?.length ?? 0 },
    });
    mailFactorEvent(runtime, ch.person_id, {
      event: "factor_on",
      when: runtime.now(),
      ip,
      ...(lostPhone ? { signedOut: true } : {}),
    });
    return openSessionFor(c, ch, resolved, {
      factor: "enrolled",
      nodeProof: body.node_proof,
      extra: { recovery_codes: done.recovery_codes, clock_offset_s: done.clock_offset_s },
    });
  });

  // ----- one's own factor (contracts §121.7) -------------------------------------------------

  const ownGuards = [
    async (c: Context, next: () => Promise<void>) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      c.header("Cache-Control", "no-store");
      await next();
    },
    gate,
    requireSession(runtime),
  ];
  r.use("/api/session/second-factor", ...ownGuards);
  r.use("/api/session/second-factor/*", ...ownGuards);

  /** 5 wrong proofs per 5 minutes per session on the routes that change one's own factor. */
  const selfLimiter = opts.selfLimiter ?? new RateLimiter();
  const selfKey = factorSelfKey;

  /** A station session never changes a factor; a role without a password has none; no password, nothing to protect. */
  const mayChange = (c: Context<SyncEnv>): Response | null => {
    const session = c.get("session");
    if (session.station) return c.json({ error: "forbidden" }, 403);
    if (session.role === null || !PASSWORD_ROLES.includes(session.role)) {
      return c.json({ error: "role_not_eligible" }, 403);
    }
    if (!runtime.hasPassword(session.person_id)) return c.json({ error: "no_password" }, 409);
    return null;
  };

  /** PK's own routes: §121.7's proof for the session's person (see `proveSelf`). */
  const prove = (
    c: Context<SyncEnv>,
    body: Record<string, unknown>,
    needFactor: boolean,
    needPassword = true,
  ): Promise<Response | null> =>
    proveSelf(runtime, selfLimiter, c, body, {
      needFactor,
      needPassword,
      context: "account",
      ip: ipOf(c),
    });

  r.get("/api/session/second-factor", (c) => {
    const session = c.get("session");
    if (session.station) return c.json({ error: "forbidden" }, 403);
    const policy = store.policy();
    const row = store.row(session.person_id);
    const eligible =
      session.role !== null &&
      PASSWORD_ROLES.includes(session.role) &&
      runtime.hasPassword(session.person_id);
    return c.json({
      eligible,
      required: factorRequired(policy, session.role),
      policy,
      state: store.stateOf(session.person_id),
      enrolled_at: row?.enrolled_at ?? null,
      recovery_codes_left: store.recoveryLeft(session.person_id),
      // The person's passkeys (all of them, also while passkeys are off) and where they work.
      passkeys: store.passkeysOf(session.person_id).map((p) => ({
        id: p.id,
        name: p.name,
        rp_id: p.rp_id,
        created_at: p.created_at,
        last_used_at: p.last_used_at,
      })),
      passkey_url: passkeyUrl(),
    });
  });

  r.post("/api/session/second-factor/totp", async (c) => {
    const denied = mayChange(c);
    if (denied) return denied;
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const personId = c.get("session").person_id;
    const proved = await prove(c, body, store.has(personId));
    if (proved) return proved;
    // Review2 N6: a replace proven with a recovery code is marked on the set-up, so that the confirm
    // can end the person's other sessions (the lost phone may be one of them).
    const viaRecovery = store.has(personId) && proofOf(body)?.kind === "recovery_code";
    const secret = store.startSetup(personId, viaRecovery ? "account_recovery" : "account");
    return c.json({ secret, otpauth_uri: otpauthUriFor(runtime, personId, secret) });
  });

  r.post("/api/session/second-factor/totp/confirm", async (c) => {
    const denied = mayChange(c);
    if (denied) return denied;
    const body = await readJson(c);
    const code = normalizeTotpCode(body?.code);
    if (!body || code === null) return c.json({ error: "invalid" }, 400);
    const session = c.get("session");
    const had = store.has(session.person_id);
    const res = store.confirmSetup(session.person_id, code, {
      newCodes: !had,
      origin: "account",
      via: had ? "replace" : "account",
      ip: ipOf(c),
    });
    if (res.outcome === "setup_expired") return c.json({ error: "setup_expired" }, 409);
    if (res.outcome === "invalid") return c.json({ error: "invalid" }, 400);
    if (res.outcome === "wrong") {
      // Review L2: a wrong confirm is a guess like any other — counted in the person's limiter
      // (the fifth also deleted the set-up) and audited.
      selfLimiter.fail(selfKey(session.session_id), runtime.now());
      runtime.audit({
        who: session.person_id,
        what: "second_factor_failed",
        node: session.node_id,
        ip: ipOf(c),
        detail: { method: "totp", reason: "wrong_code", context: "account_setup" },
      });
      return c.json({ error: "wrong_code" }, 403);
    }
    const ip = ipOf(c);
    // Review2 N6: the proof of this replace was a recovery code — the phone that held the
    // authenticator may have held the app too, so every other session of the person ends now (the
    // acting one stays), as on the lost-phone path at the password step.
    const signedOut = res.recovery_proof;
    const ended = signedOut
      ? revokeSessionsOf(runtime.db, session.person_id, runtime.now(), session.session_id)
      : 0;
    runtime.audit({
      who: session.person_id,
      what: "second_factor_enrolled",
      node: session.node_id,
      ip,
      detail: {
        via: had ? "replace" : "account",
        drift_steps: res.drift_steps,
        ...(signedOut ? { sessions_ended: ended } : {}),
      },
    });
    if (res.recovery_codes) {
      runtime.audit({
        who: session.person_id,
        what: "recovery_codes_made",
        node: session.node_id,
        ip,
        detail: { count: res.recovery_codes.length, context: "account" },
      });
    }
    mailFactorEvent(runtime, session.person_id, {
      event: "factor_on",
      when: runtime.now(),
      ip,
      ...(signedOut ? { signedOut: true } : {}),
    });
    return c.json({ recovery_codes: res.recovery_codes, clock_offset_s: res.clock_offset_s });
  });

  r.post("/api/session/second-factor/remove", async (c) => {
    const denied = mayChange(c);
    if (denied) return denied;
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const session = c.get("session");
    if (!store.has(session.person_id)) return c.json({ error: "no_second_factor" }, 409);
    if (factorRequired(store.policy(), session.role)) {
      return c.json({ error: "second_factor_required" }, 409);
    }
    const proved = await prove(c, body, true);
    if (proved) return proved;
    store.removeAll(session.person_id);
    const ip = ipOf(c);
    runtime.audit({
      who: session.person_id,
      what: "second_factor_removed",
      node: session.node_id,
      ip,
      detail: { by: "self" },
    });
    mailFactorEvent(runtime, session.person_id, {
      event: "factor_off",
      when: runtime.now(),
      by: "self",
    });
    return c.body(null, 204);
  });

  r.post("/api/session/second-factor/recovery-codes", async (c) => {
    const denied = mayChange(c);
    if (denied) return denied;
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const session = c.get("session");
    if (!store.has(session.person_id)) return c.json({ error: "no_second_factor" }, 409);
    const proved = await prove(c, body, true);
    if (proved) return proved;
    const codes = store.makeRecoveryCodes(session.person_id);
    runtime.audit({
      who: session.person_id,
      what: "recovery_codes_made",
      node: session.node_id,
      ip: ipOf(c),
      detail: { count: codes.length, context: "account" },
    });
    // Review SP5: new codes are a persistent factor for whoever made them — the person is told.
    mailFactorEvent(runtime, session.person_id, {
      event: "recovery_codes_made",
      when: runtime.now(),
    });
    return c.json({ recovery_codes: codes });
  });

  // ----- passkeys (contracts §121.10) ---------------------------------------------------------

  /** `rp_id` of the page (`location.hostname`): a non-empty string of a host name's length, lower-cased. */
  const pageHost = (value: unknown): string | null =>
    typeof value === "string" && value.trim() !== "" && value.length <= 253
      ? value.trim().toLowerCase()
      : null;

  /** The first refusals that hold for the options and for the registration alike: off, wrong address. */
  const addressRefusal = (c: Context<SyncEnv>, rpId: string): Response | null => {
    const address = store.passkeyRpId();
    if (address === null) return c.json({ error: "passkeys_off" }, 409);
    if (rpId !== address) {
      return c.json({ error: "passkey_wrong_address", passkey_url: passkeyUrl(address) }, 409);
    }
    return null;
  };

  r.post("/api/session/second-factor/passkeys/options", async (c) => {
    const denied = mayChange(c);
    if (denied) return denied;
    const body = await readJson(c);
    const rpId = pageHost(body?.rp_id);
    // The body is validated before any proof is checked: a malformed one spends no code.
    if (!body || rpId === null) return c.json({ error: "invalid" }, 400);
    const session = c.get("session");
    const personId = session.person_id;
    // The refusals that need no proof come first, in the contract's order: none of them is a
    // secret from the session holder (the list and `passkey_url` show them), and a proof is spent
    // only when a challenge will be issued (a recovery code is used up, a TOTP step moves on).
    if (!store.has(personId)) return c.json({ error: "no_totp" }, 409);
    const refused = addressRefusal(c, rpId);
    if (refused) return refused;
    const have = store.passkeysOf(personId);
    if (have.length >= PASSKEYS_MAX) return c.json({ error: "too_many_passkeys" }, 409);
    // The same proof, the same limiter as every other change of one's own factor (§121.7).
    const proved = await prove(c, body, true);
    if (proved) return proved;
    const row = store.openWebauthnChallenge({
      purpose: "register",
      person_id: personId,
      rp_id: rpId,
      session_id: session.session_id,
    });
    const person = runtime.authority.store.get("person", personId);
    const name = typeof person?.fields.name === "string" ? person.fields.name.trim() : "";
    const email = typeof person?.fields.email === "string" ? person.fields.email.trim() : "";
    return c.json({
      challenge: row.challenge,
      rp: { id: rpId, name: "LineKeeper Up" },
      user: {
        id: b64urlEncode(new TextEncoder().encode(personId)),
        name: email !== "" ? email : name,
        display_name: name,
      },
      pub_key_cred_params: [
        { type: "public-key", alg: ALG_ES256 },
        { type: "public-key", alg: ALG_RS256 },
      ],
      exclude_credentials: have
        .filter((p) => p.rp_id === rpId)
        .map((p) => ({ type: "public-key", id: p.id, transports: p.transports ?? [] })),
      authenticator_selection: { resident_key: "preferred", user_verification: "preferred" },
      attestation: "none",
      timeout_ms: WEBAUTHN_TIMEOUT_MS,
    });
  });

  r.post("/api/session/second-factor/passkeys", async (c) => {
    const denied = mayChange(c);
    if (denied) return denied;
    const body = await readJson(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!body || name.length < 1 || name.length > 60) return c.json({ error: "invalid" }, 400);
    const session = c.get("session");
    const personId = session.person_id;
    /** The reason goes to the audit only, never into the answer. */
    const refuse = (error: "passkey_invalid" | "passkey_unsupported", reason: string): Response => {
      runtime.audit({
        who: personId,
        what: "passkey_refused",
        node: session.node_id,
        ip: ipOf(c),
        detail: { reason },
      });
      return c.json({ error }, 400);
    };
    const cd = parseClientData(body.client_data_json);
    if (!cd.ok) return refuse("passkey_invalid", cd.reason);
    // Single use whatever the outcome: the row is marked used before any further check.
    const taken = store.takeWebauthnChallenge(cd.value.challenge);
    const row = checkChallengeRow(
      taken,
      { purpose: "register", person_id: personId, binding_id: session.session_id },
      runtime.now(),
    );
    if (!row.ok) return refuse("passkey_invalid", row.reason);
    // Passkeys may have been switched off, or moved to another address, since the options.
    const refused = addressRefusal(c, row.value.rp_id);
    if (refused) return refused;
    const verified = await verifyRegistration({
      rp_id: row.value.rp_id,
      challenge: row.value.challenge,
      id: body.id,
      client_data_json: body.client_data_json,
      authenticator_data: body.authenticator_data,
      public_key: body.public_key,
      public_key_alg: body.public_key_alg,
      transports: body.transports,
    });
    if (!verified.ok) return refuse(verified.error, verified.reason);
    const added = store.addPasskey({
      ...verified.passkey,
      person_id: personId,
      rp_id: row.value.rp_id,
      name,
      challenge_id: taken?.id ?? "",
    });
    // What the registration rested on may have changed while WebCrypto ran (a «Turn off», a reset,
    // the administrator's switch): the store checks it again with the insert.
    if (added === "no_totp") return c.json({ error: "no_totp" }, 409);
    if (added === "passkeys_off" || added === "passkey_wrong_address") {
      return addressRefusal(c, row.value.rp_id) ?? c.json({ error: added }, 409);
    }
    if (added === "challenge_gone") return refuse("passkey_invalid", "challenge_unknown");
    if (added === "exists") return c.json({ error: "passkey_exists" }, 409);
    if (added === "too_many") return c.json({ error: "too_many_passkeys" }, 409);
    runtime.audit({
      who: personId,
      what: "passkey_added",
      node: session.node_id,
      ip: ipOf(c),
      detail: { passkey_id: verified.passkey.id, rp_id: row.value.rp_id },
    });
    // A passkey is a lasting second factor: the person is told, as for a new authenticator (SN1).
    mailFactorEvent(runtime, personId, {
      event: "passkey_added",
      when: runtime.now(),
      ip: ipOf(c),
      passkey: deviceText({ kind: name, label: null }),
    });
    const stored = store.passkey(verified.passkey.id);
    return c.json(
      {
        passkey: {
          id: verified.passkey.id,
          name,
          rp_id: row.value.rp_id,
          created_at: stored?.created_at ?? runtime.now(),
        },
      },
      201,
    );
  });

  r.post("/api/session/second-factor/passkeys/:id/remove", async (c) => {
    const denied = mayChange(c);
    if (denied) return denied;
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const session = c.get("session");
    const id = c.req.param("id");
    // A passkey of another person is the same 404 as one that is not there. Looked up before the
    // proof, so a wrong id spends no code; it tells a person nothing they cannot list themselves.
    if (store.passkey(id)?.person_id !== session.person_id) {
      return c.json({ error: "passkey_not_found" }, 404);
    }
    const proved = await prove(c, body, store.has(session.person_id));
    if (proved) return proved;
    if (!store.removePasskey(session.person_id, id)) {
      return c.json({ error: "passkey_not_found" }, 404);
    }
    runtime.audit({
      who: session.person_id,
      what: "passkey_removed",
      node: session.node_id,
      ip: ipOf(c),
      detail: { passkey_id: id },
    });
    return c.body(null, 204);
  });

  // ----- administrators (contracts §121.8) ----------------------------------------------------

  const adminGuards = [
    ...ownGuards,
    async (c: Context<SyncEnv>, next: () => Promise<void>) => {
      if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
      await next();
    },
  ];
  r.use("/api/admin/second-factor", ...adminGuards);
  r.use("/api/admin/people/:id/second-factor/reset", ...adminGuards);

  /** The policy and the people table of Settings → Security. */
  const adminView = (): Record<string, unknown> => {
    const policy = store.policy();
    const states = store.states();
    const recovery = store.recoveryLeftByPerson();
    const passkeys = store.passkeyCounts();
    const people: Array<Record<string, unknown>> = [];
    for (const state of runtime.authority.store.editable.values()) {
      if (state.entity !== "person" || state.fields.deleted_at) continue;
      const role = runtime.roleOf(state.entity_id);
      if (role === null || !PASSWORD_ROLES.includes(role)) continue;
      const hasPassword = runtime.hasPassword(state.entity_id);
      const factor = states.get(state.entity_id);
      if (!hasPassword && !factor) continue;
      people.push({
        person_id: state.entity_id,
        name: typeof state.fields.name === "string" ? state.fields.name : "",
        email: typeof state.fields.email === "string" ? state.fields.email : null,
        role,
        has_password: hasPassword,
        state: factor?.state ?? "off",
        enrolled_at: factor?.enrolled_at ?? null,
        // How and from where the authenticator was set up: an enrolment made at the password step
        // is shown to the administrators (review SP4).
        enrolled_via: factor?.enrolled_via ?? null,
        enrolled_ip: factor?.enrolled_ip ?? null,
        recovery_codes_left: recovery.get(state.entity_id) ?? 0,
        passkeys: passkeys.get(state.entity_id) ?? 0,
        required: factorRequired(policy, role),
      });
    }
    people.sort(
      (a, b) =>
        String(a.name).localeCompare(String(b.name)) ||
        String(a.person_id).localeCompare(String(b.person_id)),
    );
    return {
      policy,
      // The address passkeys work at (null = off) and the names the certificate offers. A stored
      // address that is no longer among the choices (the certificate changed) stays stored and
      // shown, so the administrator sees it and can switch passkeys off or pick another name.
      passkey_rp_id: store.passkeyRpId(),
      passkey_choices: passkeyChoices(),
      port: serverPort(),
      people,
    };
  };

  r.get("/api/admin/second-factor", (c) => c.json(adminView()));

  r.patch("/api/admin/second-factor", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    let policy: SecondFactorPolicy | undefined;
    if (body.policy !== undefined) {
      if (!isSecondFactorPolicy(body.policy)) return c.json({ error: "invalid" }, 400);
      policy = body.policy;
    }
    // Contracts §121.8: the passkey address is null (off) or one of the certificate's names.
    let rpId: string | null | undefined;
    if (body.passkey_rp_id !== undefined) {
      const value = body.passkey_rp_id;
      if (value === null) {
        rpId = null;
      } else if (
        typeof value === "string" &&
        passkeyChoices().includes(value.trim().toLowerCase())
      ) {
        rpId = value.trim().toLowerCase();
      } else {
        return c.json({ error: "invalid", reason: "passkey_address_invalid" }, 400);
      }
    }
    const session = c.get("session");
    const newPolicy = policy !== undefined && policy !== store.policy() ? policy : undefined;
    if (newPolicy !== undefined) {
      // A policy that would ask the caller for a factor at their next password sign-in, while they
      // have none, is refused: set up first. An administrator with no password (the Mac app's, signed
      // in by an invite) is never asked at a sign-in, so the policy cannot catch them (contracts §121.9).
      if (
        factorRequired(newPolicy, session.role) &&
        runtime.hasPassword(session.person_id) &&
        !store.has(session.person_id)
      ) {
        return c.json({ error: "enrol_first" }, 409);
      }
    }
    const rpChanges = rpId !== undefined && rpId !== store.passkeyRpId();
    if (newPolicy !== undefined) store.setPolicy(newPolicy);
    if (rpChanges) store.setPasskeyRpId(rpId as string | null);
    if (newPolicy !== undefined || rpChanges) {
      // One row per real change (a change of the address alone is one); the detail is the state after.
      runtime.audit({
        who: session.person_id,
        what: "second_factor_policy_set",
        node: session.node_id,
        ip: ipOf(c),
        detail: { policy: store.policy(), passkey_rp_id: store.passkeyRpId() },
      });
    }
    return c.json(adminView());
  });

  r.post("/api/admin/people/:id/second-factor/reset", async (c) => {
    const id = c.req.param("id");
    if (!runtime.livePerson(id)) return c.json({ error: "person_not_found" }, 404);
    const session = c.get("session");
    if (id === session.person_id) return c.json({ error: "own_factor" }, 409);
    const body = await readJson(c);
    // Review2 N7: the body is validated before any proof is checked — a malformed one must not spend
    // the administrator's code or recovery code (or count a wrong password) before it gets its 400.
    // Review SP1: the reset ends the person's sessions unless the administrator clears the box.
    if (body?.sign_out !== undefined && typeof body.sign_out !== "boolean") {
      return c.json({ error: "invalid" }, 400);
    }
    // Review SP2, review2 N1: removing someone's factor takes the acting administrator's own proof
    // — the password and, once they have a factor, a code or a recovery code — through the same
    // `prove` as the changes of one's own factor. One who has a factor and no password (a colleague
    // cleared it) proves with the factor alone. Only an administrator with neither (the Mac app's,
    // signed in by an invite) has nothing to prove with and is let through, as the policy route
    // lets them.
    const adminPassword = runtime.hasPassword(session.person_id);
    const adminFactor = store.has(session.person_id);
    if (adminPassword || adminFactor) {
      if (!body) return c.json({ error: "invalid" }, 400);
      const proved = await prove(c, body, adminFactor, adminPassword);
      if (proved) return proved;
    }
    const signOut = body?.sign_out !== false;
    if (!store.removeAll(id)) return c.body(null, 204);
    const ended = signOut ? revokeSessionsOf(runtime.db, id, runtime.now()) : 0;
    runtime.audit({
      who: session.person_id,
      what: "second_factor_reset",
      node: session.node_id,
      ip: ipOf(c),
      detail: { target: id, by: "admin", sign_out: signOut, sessions_ended: ended },
    });
    const admin = runtime.authority.store.get("person", session.person_id);
    mailFactorEvent(runtime, id, {
      event: "factor_off",
      when: runtime.now(),
      by: "admin",
      admin: typeof admin?.fields.name === "string" ? admin.fields.name : "",
    });
    return c.body(null, 204);
  });

  app.route("/", r);
}

/** The `otpauth://` link of a set-up: the account is «<email, else name> (<org name>)». */
export function otpauthUriFor(runtime: SyncRuntime, personId: string, secret: string): string {
  const state = runtime.authority.store.get("person", personId);
  const email = typeof state?.fields.email === "string" ? state.fields.email.trim() : "";
  const name = typeof state?.fields.name === "string" ? state.fields.name.trim() : "";
  return otpauthUri(secret, otpauthAccount(email !== "" ? email : name, orgNameOf(runtime)));
}
