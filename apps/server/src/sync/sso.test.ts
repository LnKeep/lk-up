// Contracts §120, the service half (`sso.ts`, `runtime.sso`, the sign-in lines of `runtime.ts` and
// `auth.ts`): the web flow end to end, start's refusals, the callback, the finish, who the identity
// is (120.7) case by case, linking while signed in (120.8), «required» and the hard expiry
// (120.9), the provider's checks (120.3), a restore, a delete, and the secret scan (120.16). The
// IdP is the fake of `sso-testkit.ts` injected as `SyncRuntimeOptions.sso.fetch`; the clock is the
// test server's; nothing touches a network.
//
// The route half (`sso-routes.ts`, task A4) is at the end: the public and the admin routes over
// HTTP — the gates, a manager's `403` on every admin route, the per-address limits with
// `Retry-After` and one `sso_rate_limited` row per window, the `303` of the callback and its
// headers, `restoring` → `503` but the callback, `GET /api/sign-in/options`, every answer's body,
// and the forced 500 of the secret scan. `POST /api/sso/app-callback` (pass C) is not tested: it is
// not built.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ulid } from "@lkup/schema";
import { ClientNode, generateKeyPair, testkit } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createCa } from "../certs.ts";
import {
  generateSessionToken,
  insertSession,
  isSessionLive,
  SESSION_TTL_MS,
  sessionTokenHash,
  touchSession,
} from "./auth.ts";
import { serverPolicies } from "./policies.ts";
import type { PairResult } from "./runtime.ts";
import { TOTP_LOCK_AFTER } from "./second-factor.ts";
import {
  type Answer,
  auditAll,
  call,
  codeAt,
  type Device,
  enrolDirect,
  freshCode,
  newDevice,
  releaseServers,
  type SfWorld,
  settleMail,
  sfWorld,
  signIn,
  wrongCodeFor,
} from "./second-factor-testkit.ts";
import {
  type SsoActor,
  type SsoCallbackResult,
  type SsoFinished,
  type SsoRefusal,
  type SsoStarted,
  ssoHash,
  verifiedEmail,
} from "./sso.ts";
import {
  randomToken,
  SSO_APP_REDIRECT_URI,
  SSO_FLOW_TTL_MS,
  SSO_FLOWS_LIVE_MAX,
  SSO_FLOWS_PER_IP_MAX,
  SSO_TICKET_TTL_MS,
} from "./sso-oidc.ts";
import {
  createFakeIdp,
  type FakeDiscoveryOptions,
  type FakeIdentity,
  type FakeIdp,
  type FakeMisbehaviour,
} from "./sso-testkit.ts";
import { pinSignIn, stationServers, stationWorld } from "./station-testkit.ts";
import type { FetchLike } from "./telegram.ts";
import {
  clientFor,
  FINGERPRINT,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
} from "./testkit.ts";

const NOW = Date.UTC(2026, 9, 4, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const ISSUER = "https://idp.plant.example/realms/plant";
const REDIRECT_BASE = "https://cmms.plant.example:8434";
const CLIENT_ID = "lkup-client";
const CLIENT_SECRET = "s3cr3t-Valu3:with%chars";
const IP = "10.0.0.5";

afterEach(() => {
  releaseServers();
});

// ----- the world -------------------------------------------------------------------------------

interface SsoWorld extends SfWorld {
  idp: FakeIdp;
  /** What the token endpoint answered, per call (ID, access and refresh tokens in it). */
  tokenAnswers: string[];
  actor: SsoActor;
  /** Replaces the network (the IdP is down, or answers something else) until `null`. */
  net: (fetch: FetchLike | null) => void;
}

const PROVIDER_BODY = {
  name: "Plant SSO",
  issuer: ISSUER,
  client_id: CLIENT_ID,
  client_secret: CLIENT_SECRET,
  redirect_base: REDIRECT_BASE,
  enabled: true,
};

async function ssoWorld(
  opts: {
    provider?: false | Record<string, unknown>;
    discovery?: FakeDiscoveryOptions;
    alg?: "RS256" | "ES256";
  } = {},
): Promise<SsoWorld> {
  const clock = new testkit.ManualClock(NOW);
  const idp = createFakeIdp({
    issuer: ISSUER,
    alg: opts.alg ?? "RS256",
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    now: () => clock.now(),
    discovery: opts.discovery,
  });
  const tokenAnswers: string[] = [];
  let override: FetchLike | null = null;
  const w = (await sfWorld({
    server: {
      clock,
      sso: {
        fetch: async (input, init) => {
          if (override) return override(input, init);
          const res = await idp.fetch(input, init);
          if (new URL(input).pathname.endsWith("/token"))
            tokenAnswers.push(await res.clone().text());
          return res;
        },
      },
    },
  })) as SsoWorld;
  w.idp = idp;
  w.net = (fetch) => {
    override = fetch;
  };
  w.tokenAnswers = tokenAnswers;
  w.actor = { person_id: w.admin.person_id, node_id: w.admin.node.node_id, ip: IP };
  // The world's passwords were set at the world's one clock tick, the same as the sessions it
  // opens: make them older than every session (contracts §120.8, review2 N-A refuses a password
  // newer than the session; a test that wants a newer one sets it after the session).
  w.s.runtime.db.run("UPDATE person_secret SET updated_at = $t", { t: NOW - 1000 });
  if (opts.provider !== false) {
    const saved = await w.s.runtime.sso.saveProvider(
      { ...PROVIDER_BODY, ...(opts.provider ?? {}) },
      w.actor,
    );
    if (!saved.ok) throw new Error(`provider: ${JSON.stringify(saved)}`);
  }
  return w;
}

function must<T extends { ok: boolean }>(res: T | SsoRefusal): Exclude<T, SsoRefusal> {
  if (!res.ok) throw new Error(`refused: ${JSON.stringify(res)}`);
  return res as Exclude<T, SsoRefusal>;
}

const tomClaims = (extra: Partial<FakeIdentity> = {}): FakeIdentity => ({
  sub: "sub-tom",
  email: "tom@plant.example",
  email_verified: true,
  name: "Tom Technician",
  ...extra,
});

interface Run {
  started: SsoStarted;
  tab_secret: string;
  device: Device;
  /** What the IdP sent the browser back with. */
  back: { code: string | null; state: string | null; error: string | null; iss: string | null };
  cb: SsoCallbackResult;
}

/** `start` as the browser's page does it: a fresh tab secret and its binding. */
async function startFlow(
  w: SsoWorld,
  device?: Device,
  over: { origin?: string | null; tab_secret?: string } = {},
): Promise<{ started: SsoStarted; tab_secret: string; device: Device }> {
  const d = device ?? (await newDevice());
  const tab_secret = over.tab_secret ?? randomToken();
  const started = must(
    await w.s.runtime.sso.start({
      node: d,
      tab_binding: ssoHash("tab", tab_secret),
      client: "web",
      origin: over.origin === undefined ? REDIRECT_BASE : over.origin,
      ip: IP,
    }),
  );
  return { started, tab_secret, device: d };
}

/** The IdP's authorize step: queue the identity, follow the authorize URL once, read the redirect back. */
async function authorizeAt(w: SsoWorld, started: SsoStarted, identity: FakeIdentity) {
  w.idp.queue(identity);
  const res = await w.idp.fetch(started.authorize_url);
  const loc = new URL(res.headers.get("location") ?? "https://invalid.example/");
  return {
    code: loc.searchParams.get("code"),
    state: loc.searchParams.get("state"),
    error: loc.searchParams.get("error"),
    iss: loc.searchParams.get("iss"),
  };
}

/** start → the IdP → callback. */
async function viaIdp(w: SsoWorld, identity: FakeIdentity, device?: Device): Promise<Run> {
  const { started, tab_secret, device: d } = await startFlow(w, device);
  const back = await authorizeAt(w, started, identity);
  const cb = await w.s.runtime.sso.callback(
    {
      code: back.code ?? undefined,
      state: back.state ?? undefined,
      error: back.error ?? undefined,
      iss: back.iss ?? undefined,
    },
    IP,
  );
  return { started, tab_secret, device: d, back, cb };
}

async function finishOf(
  w: SsoWorld,
  run: Run,
  over: { tab_secret?: string; ticket?: string } = {},
) {
  if (!run.cb.ok) throw new Error(`no ticket: ${run.cb.error}`);
  return w.s.runtime.sso.finish({
    flow_id: run.started.flow_id,
    ticket: over.ticket ?? run.cb.ticket,
    tab_secret: over.tab_secret ?? run.tab_secret,
    ip: IP,
  });
}

/** The whole sign-in: start → the IdP → callback → finish. */
async function signInBy(w: SsoWorld, identity: FakeIdentity, device?: Device) {
  const run = await viaIdp(w, identity, device);
  const fin = run.cb.ok ? await finishOf(w, run) : null;
  return { ...run, fin };
}

function sessionOf(fin: SsoFinished | SsoRefusal | null): PairResult {
  if (!fin || !fin.ok || fin.kind !== "sign_in")
    throw new Error(`no session: ${JSON.stringify(fin)}`);
  return fin.session;
}

/** The last `sso_sign_in_failed` row's detail. */
function lastFailure(w: SsoWorld): Record<string, unknown> | null {
  return auditAll(w, "sso_sign_in_failed")[0]?.detail ?? null;
}

const flowRows = (w: SsoWorld) =>
  w.s.runtime.db.all<Record<string, unknown>>("SELECT * FROM sso_flow ORDER BY created_at, id");
const identityRows = (w: SsoWorld) =>
  w.s.runtime.db.all<{
    id: string;
    person_id: string;
    subject: string;
    linked_by: string;
    email: string | null;
    last_sign_in_at: number | null;
  }>("SELECT * FROM sso_identity ORDER BY linked_at, id");

async function ops(w: SsoWorld, writes: Parameters<SfWorld["s"]["runtime"]["instanceOps"]>[0]) {
  const res = await w.s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
}

/** A staff person with a membership, made by the server (the way a person card is). */
async function person(
  w: SsoWorld,
  name: string,
  role: "viewer" | "operator" | "technician" | "manager" | "admin",
  email?: string,
): Promise<string> {
  const res = await w.s.runtime.createPerson({ name, role, ...(email ? { email } : {}) });
  if (!("person_id" in res)) throw new Error(`person ${name}: ${JSON.stringify(res)}`);
  return res.person_id;
}

/** A second site (the organisation's, like the page makes it). */
async function secondSite(w: SsoWorld, name = "Plant B"): Promise<string> {
  const org = [...w.s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const id = ulid(w.s.clock.now());
  await ops(w, [
    {
      entity: "site",
      entity_id: id,
      kind: "create",
      payload: {
        org_id: org,
        name,
        timezone: "UTC",
        locale: "en-US",
        currency: "USD",
        created_at: 1,
        updated_at: 1,
      },
    },
  ]);
  return id;
}

const remove = (w: SsoWorld, personId: string) =>
  ops(w, [
    {
      entity: "person",
      entity_id: personId,
      kind: "delete",
      payload: { deleted_at: w.s.clock.now() },
    },
  ]);

/** A live session row of a person (the one that asks for a link). */
function sessionFor(w: SsoWorld, personId: string): string {
  return insertSession(w.s.runtime.db, {
    token_hash: `link-${randomToken()}`,
    person_id: personId,
    role: w.s.runtime.roleOf(personId) ?? "viewer",
    node_id: w.admin.node.node_id,
    now: w.s.clock.now(),
  }).id;
}

/** The start of a link flow of a signed-in person. */
async function linkStartFor(w: SsoWorld, personId: string, sessionId?: string) {
  const tab_secret = randomToken();
  const started = must(
    await w.s.runtime.sso.linkStart({
      person_id: personId,
      session_id: sessionId ?? sessionFor(w, personId),
      tab_binding: ssoHash("tab", tab_secret),
      client: "web",
      origin: REDIRECT_BASE,
      ip: IP,
    }),
  );
  return { started, tab_secret };
}

/** The IdP and the callback of a started link flow. */
async function linkReturn(w: SsoWorld, started: SsoStarted, identity: FakeIdentity) {
  const back = await authorizeAt(w, started, identity);
  const cb = await w.s.runtime.sso.callback(
    { code: back.code ?? undefined, state: back.state ?? undefined },
    IP,
  );
  return { back, cb };
}

/** A link flow of a signed-in person: start → the IdP → callback (→ finish). */
async function linkBy(
  w: SsoWorld,
  personId: string,
  identity: FakeIdentity,
  over: { finish?: boolean; tab_secret?: string } = {},
) {
  const { started, tab_secret } = await linkStartFor(w, personId);
  const { back, cb } = await linkReturn(w, started, identity);
  const fin =
    cb.ok && over.finish !== false
      ? await w.s.runtime.sso.finish({
          flow_id: started.flow_id,
          ticket: cb.ticket,
          tab_secret: over.tab_secret ?? tab_secret,
          ip: IP,
        })
      : null;
  return { started, tab_secret, back, cb, fin };
}

const save = (w: SsoWorld, body: unknown) => w.s.runtime.sso.saveProvider(body, w.actor);

// ----- the web flow ---------------------------------------------------------------------------

describe("the web flow end to end (contracts §120.2)", () => {
  it("start → the IdP → callback → finish: /api/session names the person, the node is registered, sign_in { method: sso } is audited", async () => {
    const w = await ssoWorld();
    const device = await newDevice();
    const run = await signInBy(w, tomClaims(), device);
    expect(run.cb.ok).toBe(true);
    const session = sessionOf(run.fin);
    expect(session).toMatchObject({ person_id: w.tom.person_id, role: "technician" });
    expect(session.node_id).toBe(device.node_id);

    const me = await call(w, "GET", "/api/session", undefined, { token: session.token });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ person_id: w.tom.person_id, node_id: device.node_id });
    const node = w.s.runtime.db.get<{ person_id: string; kind: string }>(
      "SELECT person_id, kind FROM node WHERE id = $id",
      { id: device.node_id },
    );
    expect(node).toEqual({ person_id: w.tom.person_id, kind: "browser" });

    const row = auditAll(w, "sign_in").find(
      (e) => (e.detail as { method?: string })?.method === "sso",
    );
    expect(row).toMatchObject({ who: w.tom.person_id, node: device.node_id, ip: IP });
    expect(row?.detail).toMatchObject({
      method: "sso",
      provider_id: w.s.runtime.sso.provider()?.id,
      linked_by: "email",
    });
  });

  it("a sign-in by an identity already linked says the same and keeps the link's own how", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const again = await signInBy(w, tomClaims({ email: undefined, email_verified: undefined }));
    expect(sessionOf(again.fin).person_id).toBe(w.tom.person_id);
    expect(identityRows(w)).toHaveLength(1);
    expect(identityRows(w)[0]?.last_sign_in_at).toBe(w.s.clock.now());
  });

  it("the flow row keeps hashes only and, once the flow is done, no nonce, verifier or ticket", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    const during = w.s.runtime.db.get<Record<string, unknown>>(
      "SELECT * FROM sso_flow WHERE id = $id",
      { id: run.started.flow_id },
    );
    // after the callback: `returned`, the verifier already gone, the ticket only as a hash
    expect(during).toMatchObject({ status: "returned", code_verifier: null });
    const ticket = (run.cb as { ticket: string }).ticket;
    expect(during?.ticket_hash).toBe(ssoHash("ticket", ticket));
    expect(during?.state_hash).toBe(ssoHash("state", run.back.state ?? ""));
    expect(during?.tab_binding).toBe(ssoHash("tab", run.tab_secret));
    expect(JSON.stringify(during)).not.toContain(ticket);
    expect(JSON.stringify(during)).not.toContain(run.back.state ?? "?");
    expect(JSON.stringify(during)).not.toContain(run.back.code ?? "?");
    await finishOf(w, run);
    const done = w.s.runtime.db.get<Record<string, unknown>>(
      "SELECT * FROM sso_flow WHERE id = $id",
      {
        id: run.started.flow_id,
      },
    );
    expect(done).toMatchObject({
      status: "done",
      code_verifier: null,
      ticket_hash: null,
      nonce: "",
    });
  });

  it("the authorize URL carries the code flow with PKCE S256, the flow's state and nonce, and the provider's prompt", async () => {
    const w = await ssoWorld({ provider: { prompt: "select_account" } });
    const { started } = await startFlow(w);
    const url = new URL(started.authorize_url);
    expect(url.origin + url.pathname).toBe(
      `${new URL(ISSUER).origin}${new URL(ISSUER).pathname}/authorize`,
    );
    const q = url.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe(CLIENT_ID);
    expect(q.get("redirect_uri")).toBe(`${REDIRECT_BASE}/api/sso/callback`);
    expect(q.get("scope")).toBe("openid email profile");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("prompt")).toBe("select_account");
    expect(started.expires_at).toBe(w.s.clock.now() + SSO_FLOW_TTL_MS);
    const flow = flowRows(w)[0];
    expect(flow?.state_hash).toBe(ssoHash("state", q.get("state") ?? ""));
    expect(flow?.nonce).toBe(q.get("nonce"));
    expect(flow?.redirect_uri).toBe(`${REDIRECT_BASE}/api/sso/callback`);
  });

  it("an ES256 provider signs people in the same way", async () => {
    const w = await ssoWorld({ alg: "ES256" });
    const run = await signInBy(w, tomClaims());
    expect(sessionOf(run.fin).person_id).toBe(w.tom.person_id);
  });

  it("a key rotated since the cached copy is fetched once more when the copy is older than 5 minutes, and not before", async () => {
    const w = await ssoWorld();
    const first = await startFlow(w);
    w.idp.rotateKey();
    const early = await authorizeAt(w, first.started, tomClaims());
    const refused = await w.s.runtime.sso.callback({ code: early.code, state: early.state }, IP);
    expect(refused).toEqual({ ok: false, error: "token_invalid" });
    expect(lastFailure(w)).toMatchObject({ reason: "key_not_found" });
    w.s.clock.advance(6 * 60 * 1000);
    const later = await signInBy(w, tomClaims());
    expect(sessionOf(later.fin).person_id).toBe(w.tom.person_id);
    expect(w.s.runtime.sso.provider()?.jwks?.keys).toHaveLength(2);
  });

  it("the discovery and the keys are cached and refreshed at a start when older than 24 hours", async () => {
    const w = await ssoWorld();
    const hits = () => w.idp.seen.filter((r) => r.path.endsWith("/openid-configuration")).length;
    const before = hits();
    await startFlow(w);
    await startFlow(w);
    expect(hits()).toBe(before);
    w.s.clock.advance(25 * 60 * 60 * 1000);
    await startFlow(w);
    expect(hits()).toBe(before + 1);
  });

  it("a failed refresh keeps the cached discovery and writes last_test_error", async () => {
    const w = await ssoWorld();
    w.s.clock.advance(25 * 60 * 60 * 1000);
    // the IdP is gone: every fetch fails
    w.net(async () => {
      throw new TypeError("fetch failed");
    });
    const { started } = await startFlow(w);
    expect(started.authorize_url).toContain("/authorize");
    expect(w.s.runtime.sso.provider()?.last_test_error).toMatch(/_unreachable$/);
    expect(w.s.runtime.sso.provider()?.discovery).not.toBeNull();
  });
});

// ----- start's refusals -----------------------------------------------------------------------

describe("start's refusals (contracts §120.2 step 2)", () => {
  const start = (w: SsoWorld, over: Record<string, unknown> = {}) =>
    newDevice().then((node) =>
      w.s.runtime.sso.start({
        node,
        tab_binding: ssoHash("tab", "x"),
        client: "web",
        origin: REDIRECT_BASE,
        ip: IP,
        ...over,
      }),
    );

  it("without a provider, or with it turned off: 404 sso_off", async () => {
    const none = await ssoWorld({ provider: false });
    expect(await start(none)).toMatchObject({ ok: false, status: 404, body: { error: "sso_off" } });
    const off = await ssoWorld({ provider: { enabled: false } });
    expect(await start(off)).toMatchObject({ ok: false, status: 404, body: { error: "sso_off" } });
  });

  it("another origin than redirect_base: 409 sso_wrong_origin naming the origin to use", async () => {
    const w = await ssoWorld();
    for (const origin of ["https://10.0.0.7:8434", "http://cmms.plant.example:8434", null]) {
      expect(await start(w, { origin })).toMatchObject({
        ok: false,
        status: 409,
        body: { error: "sso_wrong_origin", redirect_origin: REDIRECT_BASE },
      });
    }
    expect(flowRows(w)).toHaveLength(0);
  });

  it("a node the gate refuses (revoked) answers the gate's 403 and starts nothing", async () => {
    const w = await ssoWorld();
    const first = await signInBy(w, tomClaims());
    const device = first.device;
    expect(w.s.runtime.revokeNode(device.node_id)).toBe(true);
    const res = await start(w, { node: device });
    expect(res).toMatchObject({ ok: false, status: 403, body: { error: "node_revoked" } });
    expect(flowRows(w)).toHaveLength(1); // the first sign-in's, nothing new
  });

  it("a malformed node, binding or client: 400 invalid", async () => {
    const w = await ssoWorld();
    for (const over of [
      { node: { node_id: "nope" } },
      { node: null },
      { node: "x" },
      { tab_binding: "short" },
      { tab_binding: "G".repeat(64) },
      { tab_binding: 5 },
      { client: "tv" },
    ]) {
      expect(await start(w, over)).toMatchObject({
        ok: false,
        status: 400,
        body: { error: "invalid" },
      });
    }
  });

  it("the app client needs app_enabled: 409 app_off, and skips the Origin check", async () => {
    const w = await ssoWorld();
    expect(await start(w, { client: "app", origin: null })).toMatchObject({
      ok: false,
      status: 409,
      body: { error: "app_off" },
    });
    expect((await save(w, { app_enabled: true })).ok).toBe(true);
    const res = must(await start(w, { client: "app", origin: null }));
    expect(new URL(res.authorize_url).searchParams.get("redirect_uri")).toBe(
      "https://qr.linekeeper.net/sso/callback",
    );
  });

  it("at the cap of unexpired started flows: 503 busy; an expired one does not count; flows older than 24 hours are deleted", async () => {
    const w = await ssoWorld();
    const provider = w.s.runtime.sso.provider();
    const db = w.s.runtime.db;
    const fill = (n: number, from: number, expiresAt: number, createdAt: number) =>
      db.transaction(() => {
        for (let i = 0; i < n; i++) {
          db.run(
            `INSERT INTO sso_flow (id, provider_id, issuer, purpose, client, redirect_uri, state_hash, nonce, tab_binding, status, created_at, expires_at)
             VALUES ($id, $p, $iss, 'sign_in', 'web', 'https://x/', $h, 'n', 't', 'started', $c, $e)`,
            {
              id: `f${from + i}`,
              p: provider?.id ?? "",
              iss: ISSUER,
              h: `h${from + i}`,
              c: createdAt,
              e: expiresAt,
            },
          );
        }
      });
    fill(SSO_FLOWS_LIVE_MAX, 0, w.s.clock.now() + 60_000, w.s.clock.now());
    expect(await start(w)).toMatchObject({ ok: false, status: 503, body: { error: "busy" } });
    // the same rows, expired: not counted, and a day old: deleted by the next start
    db.run("UPDATE sso_flow SET expires_at = $e, created_at = $c", {
      e: w.s.clock.now() - 1,
      c: w.s.clock.now() - 25 * 60 * 60 * 1000,
    });
    must(await start(w));
    expect(flowRows(w)).toHaveLength(1);
  });
});

// ----- the callback ---------------------------------------------------------------------------

describe("the callback (contracts §120.2 step 4, §120.5, §120.6)", () => {
  it("an unknown state changes nothing: expired", async () => {
    const w = await ssoWorld();
    await startFlow(w);
    const before = JSON.stringify(flowRows(w));
    expect(await w.s.runtime.sso.callback({ code: "c", state: "never-issued" })).toEqual({
      ok: false,
      error: "expired",
    });
    for (const state of [undefined, "", 5, "x".repeat(600)]) {
      expect(await w.s.runtime.sso.callback({ code: "c", state })).toEqual({
        ok: false,
        error: "expired",
      });
    }
    expect(JSON.stringify(flowRows(w))).toBe(before);
    expect(auditAll(w, "sso_sign_in_failed")).toHaveLength(0);
  });

  it("a state works once: the second return is expired and does not disturb the first's ticket", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    expect(run.cb.ok).toBe(true);
    const again = await w.s.runtime.sso.callback(
      { code: run.back.code, state: run.back.state },
      IP,
    );
    expect(again).toEqual({ ok: false, error: "expired" });
    expect(sessionOf(await finishOf(w, run)).person_id).toBe(w.tom.person_id);
  });

  it("an expired flow (10 minutes) answers expired and changes nothing", async () => {
    const w = await ssoWorld();
    const { started } = await startFlow(w);
    const back = await authorizeAt(w, started, tomClaims());
    w.s.clock.advance(SSO_FLOW_TTL_MS + 1);
    expect(await w.s.runtime.sso.callback({ code: back.code, state: back.state })).toEqual({
      ok: false,
      error: "expired",
    });
    expect(flowRows(w)[0]).toMatchObject({ status: "started" });
  });

  it("the IdP's deny comes back as cancelled, any other error as idp_error with its code in the audit only", async () => {
    const w = await ssoWorld();
    const denied = await viaIdp(w, tomClaims({ misbehave: "deny" }));
    expect(denied.cb).toEqual({ ok: false, error: "cancelled" });
    expect(lastFailure(w)).toMatchObject({
      error: "cancelled",
      reason: "access_denied",
      purpose: "sign_in",
    });
    const { started } = await startFlow(w);
    const cb = await w.s.runtime.sso.callback(
      { error: "server_error", state: stateOf(started) },
      IP,
    );
    expect(cb).toEqual({ ok: false, error: "idp_error" });
    expect(lastFailure(w)).toMatchObject({ error: "idp_error", reason: "server_error" });
  });

  it("an iss parameter that is not the flow's issuer is token_invalid (iss_param) before anything is exchanged", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims({ misbehave: "iss_param" }));
    expect(run.cb).toEqual({ ok: false, error: "token_invalid" });
    expect(lastFailure(w)).toMatchObject({ reason: "iss_param" });
    expect(w.idp.seen.filter((r) => r.path.endsWith("/token"))).toHaveLength(0);
  });

  it("the provider turned off or changed between start and callback: sso_off", async () => {
    const w = await ssoWorld();
    const { started } = await startFlow(w);
    const back = await authorizeAt(w, started, tomClaims());
    expect((await save(w, { enabled: false })).ok).toBe(true);
    expect(await w.s.runtime.sso.callback({ code: back.code, state: back.state })).toEqual({
      ok: false,
      error: "sso_off",
    });
  });

  it("a code that is missing is idp_error", async () => {
    const w = await ssoWorld();
    const { started } = await startFlow(w);
    expect(await w.s.runtime.sso.callback({ state: stateOf(started) })).toEqual({
      ok: false,
      error: "idp_error",
    });
    expect(lastFailure(w)).toMatchObject({ reason: "no_code" });
  });

  const TOKEN_CASES: Array<[FakeMisbehaviour, "token_invalid" | "exchange_failed", string]> = [
    ["wrong_aud", "token_invalid", "aud"],
    ["aud_array_no_azp", "token_invalid", "aud"],
    ["wrong_azp", "token_invalid", "azp"],
    ["expired", "token_invalid", "expired"],
    ["old_iat", "token_invalid", "iat"],
    ["future_iat", "token_invalid", "iat"],
    ["nbf_future", "token_invalid", "nbf"],
    ["bad_signature", "token_invalid", "signature"],
    ["alg_none", "token_invalid", "alg"],
    ["alg_hs256", "token_invalid", "alg"],
    ["alg_ps256", "token_invalid", "alg"],
    ["crit", "token_invalid", "crit"],
    ["wrong_nonce", "token_invalid", "nonce"],
    ["no_nonce", "token_invalid", "nonce"],
    ["other_issuer", "token_invalid", "iss"],
    ["unknown_kid", "token_invalid", "key_not_found"],
    ["rotated", "token_invalid", "key_not_found"],
    ["token_error", "exchange_failed", "server_error"],
    ["token_redirect", "exchange_failed", "http_302"],
    ["token_not_json", "exchange_failed", "http_200"],
    ["no_id_token", "exchange_failed", "http_200"],
  ];
  it.each(TOKEN_CASES)(
    "%s is refused as %s (reason %s in the audit) and no ticket is made",
    async (misbehave, error, reason) => {
      const w = await ssoWorld();
      const run = await viaIdp(w, tomClaims({ misbehave }));
      expect(run.cb).toEqual({ ok: false, error });
      expect(lastFailure(w)).toMatchObject({ error, reason, purpose: "sign_in" });
      expect(flowRows(w)[0]).toMatchObject({
        status: "failed",
        error,
        ticket_hash: null,
        code_verifier: null,
        nonce: "",
      });
      expect(
        await w.s.runtime.sso.finish({
          flow_id: run.started.flow_id,
          ticket: "x",
          tab_secret: run.tab_secret,
          ip: IP,
        }),
      ).toMatchObject({
        ok: false,
        status: 403,
        body: { error: "sso_refused" },
      });
    },
  );

  it("the audit of a refused token names the claimed address and sub once the token passed the checks, not before", async () => {
    const w = await ssoWorld();
    await viaIdp(
      w,
      tomClaims({ email: "ghost@elsewhere.example", email_verified: false, sub: "sub-ghost" }),
    );
    expect(lastFailure(w)).toMatchObject({
      error: "not_linked",
      reason: "email_unverified",
      email: "ghost@elsewhere.example",
      subject: "sub-ghost",
    });
    await viaIdp(w, tomClaims({ misbehave: "wrong_nonce", email: "late@plant.example" }));
    expect(lastFailure(w)).toMatchObject({ error: "token_invalid" });
    expect(lastFailure(w)).not.toHaveProperty("email");
    expect(lastFailure(w)).not.toHaveProperty("subject");
  });

  it("the code is redeemed at the provider's token endpoint with the verifier and the flow's redirect_uri, client_secret_basic by default", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const call = w.idp.seen.find((r) => r.path.endsWith("/token"));
    expect(call?.headers.authorization).toMatch(/^Basic /);
    const form = new URLSearchParams(call?.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("redirect_uri")).toBe(`${REDIRECT_BASE}/api/sso/callback`);
    expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(form.get("client_id")).toBe(CLIENT_ID);
    expect(form.has("client_secret")).toBe(false);
  });

  it("an IdP that lists only client_secret_post gets the secret in the form", async () => {
    const w = await ssoWorld({ discovery: { auth_methods: ["client_secret_post"] } });
    await signInBy(w, tomClaims());
    const call = w.idp.seen.find((r) => r.path.endsWith("/token"));
    expect(call?.headers.authorization).toBeUndefined();
    expect(new URLSearchParams(call?.body).get("client_secret")).toBe(CLIENT_SECRET);
  });
});

const stateOf = (started: SsoStarted): string =>
  new URL(started.authorize_url).searchParams.get("state") ?? "";

// ----- the finish -----------------------------------------------------------------------------

describe("the finish (contracts §120.2 step 5, §120.16 (2), (6))", () => {
  it("a wrong tab_secret fails the flow, and the right one afterwards is refused too", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    const wrong = await finishOf(w, run, { tab_secret: "someone-elses-tab" });
    expect(wrong).toMatchObject({ ok: false, status: 403, body: { error: "sso_refused" } });
    expect(flowRows(w)[0]).toMatchObject({ status: "failed" });
    expect(lastFailure(w)).toMatchObject({ error: "sso_refused", reason: "tab_binding" });
    expect(await finishOf(w, run)).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "sso_refused" },
    });
    expect(
      w.s.runtime.db.all("SELECT 1 FROM session WHERE person_id = $p AND node_id = $n", {
        p: w.tom.person_id,
        n: run.device.node_id,
      }),
    ).toHaveLength(0);
  });

  it("a ticket that is not the callback's fails the flow", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    expect(await finishOf(w, run, { ticket: randomToken() })).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "sso_refused" },
    });
    expect(flowRows(w)[0]).toMatchObject({ status: "failed" });
    expect(await finishOf(w, run)).toMatchObject({ ok: false, status: 403 });
  });

  it("no ticket at all (a flow that never came back) is refused and does not fail it", async () => {
    const w = await ssoWorld();
    const { started, tab_secret } = await startFlow(w);
    const res = await w.s.runtime.sso.finish({
      flow_id: started.flow_id,
      ticket: randomToken(),
      tab_secret,
      ip: IP,
    });
    expect(res).toMatchObject({ ok: false, status: 403, body: { error: "sso_refused" } });
    expect(flowRows(w)[0]).toMatchObject({ status: "started" });
  });

  it("an unknown flow, and a body that is not three strings, are refused (403, 400)", async () => {
    const w = await ssoWorld();
    expect(
      await w.s.runtime.sso.finish({ flow_id: "nope", ticket: "t", tab_secret: "s", ip: IP }),
    ).toMatchObject({ ok: false, status: 403, body: { error: "sso_refused" } });
    for (const body of [
      { flow_id: 1, ticket: "t", tab_secret: "s" },
      { flow_id: "f", ticket: null, tab_secret: "s" },
      { flow_id: "f", ticket: "t", tab_secret: "" },
      { flow_id: "f", ticket: "t".repeat(300), tab_secret: "s" },
    ]) {
      expect(await w.s.runtime.sso.finish({ ...body, ip: IP })).toMatchObject({
        ok: false,
        status: 400,
        body: { error: "invalid" },
      });
    }
  });

  it("a ticket works for 60 seconds: an expired one is refused", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    w.s.clock.advance(SSO_TICKET_TTL_MS + 1);
    expect(await finishOf(w, run)).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "sso_refused" },
    });
    expect(lastFailure(w)).toMatchObject({ reason: "ticket_expired" });
  });

  it("a second finish is refused and opens no second session", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    expect((await finishOf(w, run)).ok).toBe(true);
    expect(await finishOf(w, run)).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "sso_refused" },
    });
    expect(
      w.s.runtime.db.all("SELECT 1 FROM session WHERE node_id = $n", { n: run.device.node_id }),
    ).toHaveLength(1);
  });

  it("two finishes at the same moment open one session", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    const [a, b] = await Promise.all([finishOf(w, run), finishOf(w, run)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(
      w.s.runtime.db.all("SELECT 1 FROM session WHERE node_id = $n", { n: run.device.node_id }),
    ).toHaveLength(1);
  });

  it("the node revoked between start and finish: the gate's 403, no session, the flow failed", async () => {
    const w = await ssoWorld();
    const device = (await signInBy(w, tomClaims())).device; // registers the node
    const run = await viaIdp(w, tomClaims(), device);
    expect(run.cb.ok).toBe(true);
    expect(w.s.runtime.revokeNode(device.node_id)).toBe(true);
    expect(await finishOf(w, run)).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "node_revoked" },
    });
    expect(flowRows(w).find((f) => f.id === run.started.flow_id)).toMatchObject({
      status: "failed",
      error: "node_revoked",
    });
  });

  it("the person removed between the callback and the finish gets no session: no_access", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    await remove(w, w.tom.person_id);
    expect(await finishOf(w, run)).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "no_access" },
    });
    expect(lastFailure(w)).toMatchObject({ error: "no_access", reason: "person_removed" });
  });

  it("the provider turned off between the callback and the finish: sso_off, no session", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    await save(w, { enabled: false });
    expect(await finishOf(w, run)).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "sso_off" },
    });
  });

  it("the session token is minted at the finish and is nowhere in the flow's rows or the audit", async () => {
    const w = await ssoWorld();
    const run = await signInBy(w, tomClaims());
    const token = sessionOf(run.fin).token;
    expect(JSON.stringify(flowRows(w))).not.toContain(token);
    expect(JSON.stringify(auditAll(w))).not.toContain(token);
  });
});

// ----- who the identity is --------------------------------------------------------------------

describe("who the identity is (contracts §120.7)", () => {
  it("the link wins over the address: an identity linked to Tom signs Tom in whatever address it brings", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const run = await signInBy(w, tomClaims({ email: "vera@plant.example" }));
    expect(sessionOf(run.fin).person_id).toBe(w.tom.person_id);
    expect(identityRows(w)).toHaveLength(1);
  });

  it("an address that is not verified is not_linked (email_unverified); no address is no_email", async () => {
    const w = await ssoWorld();
    const unverified = await signInBy(w, tomClaims({ email_verified: false }));
    expect(unverified.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "email_unverified" });
    const absent = await signInBy(w, tomClaims({ email_verified: undefined }));
    expect(absent.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "email_unverified" });
    const none = await signInBy(w, tomClaims({ email: undefined, email_verified: true }));
    expect(none.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "no_email" });
    expect(identityRows(w)).toHaveLength(0);
  });

  it('the string "true" is not true: email_verified "true" and xms_edov "true" link nobody', async () => {
    const w = await ssoWorld();
    for (const claims of [
      tomClaims({ email_verified: "true" }),
      tomClaims({ email_verified: undefined, xms_edov: "true" }),
      tomClaims({ email_verified: 1 }),
    ]) {
      const run = await signInBy(w, claims);
      expect(run.cb).toEqual({ ok: false, error: "not_linked" });
      expect(lastFailure(w)).toMatchObject({ reason: "email_unverified" });
    }
    expect(identityRows(w)).toHaveLength(0);
  });

  it("xms_edov true (Entra, no email_verified) is as good as email_verified, and the case and spaces of the address do not matter", async () => {
    const w = await ssoWorld();
    const run = await signInBy(
      w,
      tomClaims({ email: "  TOM@Plant.Example ", email_verified: undefined, xms_edov: true }),
    );
    expect(sessionOf(run.fin).person_id).toBe(w.tom.person_id);
    expect(identityRows(w)[0]).toMatchObject({ person_id: w.tom.person_id, linked_by: "email" });
    expect(auditAll(w, "sso_linked")[0]).toMatchObject({
      what: "sso_linked",
      detail: {
        person_id: w.tom.person_id,
        provider_id: w.s.runtime.sso.provider()?.id,
        by: "email",
      },
    });
  });

  it("an address of an unknown person is not_linked (unknown_email)", async () => {
    const w = await ssoWorld();
    const run = await signInBy(w, tomClaims({ email: "stranger@plant.example", sub: "sub-x" }));
    expect(run.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "unknown_email" });
  });

  it("two live staff people with the address (any case) are ambiguous: not_linked, nobody linked", async () => {
    const w = await ssoWorld();
    await person(w, "Twin One", "technician", "twin@plant.example");
    await person(w, "Twin Two", "technician", "TWIN@Plant.example");
    const run = await signInBy(w, tomClaims({ email: "twin@plant.example", sub: "sub-twin" }));
    expect(run.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "ambiguous_email" });
    expect(identityRows(w)).toHaveLength(0);
  });

  it("a person who is deleted or a contractor is not a match for an address", async () => {
    const w = await ssoWorld();
    const gone = await person(w, "Gone Gail", "technician", "gail@plant.example");
    await remove(w, gone);
    const contractorId = ulid(w.s.clock.now());
    await ops(w, [
      {
        entity: "person",
        entity_id: contractorId,
        kind: "create",
        payload: {
          name: "Acme",
          kind: "contractor",
          email: "acme@vendor.example",
          contractor_site_id: mainSiteId(w.s),
          created_at: w.s.clock.now(),
          updated_at: w.s.clock.now(),
        },
      },
    ]);
    for (const email of ["gail@plant.example", "acme@vendor.example"]) {
      const run = await signInBy(w, tomClaims({ email, sub: `sub-${email}` }));
      expect(run.cb).toEqual({ ok: false, error: "not_linked" });
      expect(lastFailure(w)).toMatchObject({ reason: "unknown_email" });
    }
  });

  it("a person who already has an identity here is not linked a second time by address (person_linked_elsewhere)", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const run = await signInBy(w, tomClaims({ sub: "sub-tom-second-account" }));
    expect(run.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "person_linked_elsewhere" });
    expect(identityRows(w)).toHaveLength(1);
  });

  it("an administrator is never linked by address (admin_must_link), then links himself and signs in", async () => {
    const w = await ssoWorld();
    await ops(w, [
      {
        entity: "person",
        entity_id: w.admin.person_id,
        kind: "update",
        payload: { email: "boss@plant.example", updated_at: w.s.clock.now() },
      },
    ]);
    const claims = {
      sub: "sub-boss",
      email: "boss@plant.example",
      email_verified: true,
      name: "Boss",
    };
    const refused = await signInBy(w, claims);
    expect(refused.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "admin_must_link" });
    expect(auditAll(w, "sso_sign_in_failed")[0]?.who).toBe(w.admin.person_id);
    expect(identityRows(w)).toHaveLength(0);

    const linked = await linkBy(w, w.admin.person_id, claims);
    expect(linked.fin).toEqual({ ok: true, kind: "link" });
    expect(identityRows(w)[0]).toMatchObject({ person_id: w.admin.person_id, linked_by: "self" });
    expect(auditAll(w, "sso_linked")[0]?.detail).toMatchObject({
      by: "self",
      person_id: w.admin.person_id,
    });

    const again = await signInBy(w, claims);
    const session = sessionOf(again.fin);
    expect(session).toMatchObject({ person_id: w.admin.person_id, role: "admin" });
  });

  it("review R2 (L1): a link made by address stops working once the person is an administrator (admin_must_link); a link they made themselves keeps working; unlinking and linking again by themselves gets them in", async () => {
    const w = await ssoWorld();
    expect(sessionOf((await signInBy(w, tomClaims())).fin).role).toBe("technician");
    expect(identityRows(w)[0]).toMatchObject({ person_id: w.tom.person_id, linked_by: "email" });
    const m = [...w.s.runtime.authority.store.scan("membership")].find(
      (x) =>
        x.cls === "editable" &&
        x.fields.person_id === w.tom.person_id &&
        x.fields.site_id === mainSiteId(w.s),
    );
    await ops(w, [
      {
        entity: "membership",
        entity_id: m?.entity_id as string,
        kind: "update",
        payload: { role: "admin", updated_at: w.s.clock.now() },
      },
    ]);
    expect(w.s.runtime.roleOf(w.tom.person_id)).toBe("admin");
    const again = await signInBy(w, { sub: "sub-tom" });
    expect(again.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "admin_must_link" });
    expect(auditAll(w, "sso_sign_in_failed")[0]?.who).toBe(w.tom.person_id);
    // the way back: unlink, link while signed in (`self`), then the link works for an administrator
    expect(w.s.runtime.sso.unlinkSelf(w.tom.person_id, w.actor).ok).toBe(true);
    expect((await linkBy(w, w.tom.person_id, { sub: "sub-tom" })).fin).toEqual({
      ok: true,
      kind: "link",
    });
    expect(identityRows(w)[0]).toMatchObject({ linked_by: "self" });
    const back = await signInBy(w, { sub: "sub-tom" });
    expect(sessionOf(back.fin)).toMatchObject({ person_id: w.tom.person_id, role: "admin" });
  });

  it("a person who is an administrator at any site is refused by address, whatever their other roles are", async () => {
    const w = await ssoWorld();
    const id = await person(w, "Mixed Max", "viewer", "max@plant.example");
    const siteB = await secondSite(w);
    await ops(w, [
      {
        entity: "membership",
        entity_id: ulid(w.s.clock.now()),
        kind: "create",
        payload: { person_id: id, site_id: siteB, role: "admin", created_at: 1, updated_at: 1 },
      },
    ]);
    const run = await signInBy(w, tomClaims({ email: "max@plant.example", sub: "sub-max" }));
    expect(lastFailure(w)).toMatchObject({ reason: "admin_must_link" });
    expect(run.cb).toEqual({ ok: false, error: "not_linked" });
  });

  it("a deleted person, a contractor and a person without a membership are no_access, their link staying", async () => {
    const w = await ssoWorld();
    const db = w.s.runtime.db;
    const provider = w.s.runtime.sso.provider();
    const link = (personId: string, sub: string) =>
      db.run(
        `INSERT INTO sso_identity (id, provider_id, issuer, subject, person_id, linked_by, linked_at) VALUES ($id, $p, $iss, $sub, $person, 'self', 1)`,
        { id: ulid(w.s.clock.now()), p: provider?.id ?? "", iss: ISSUER, sub, person: personId },
      );
    // a deleted person
    const gone = await person(w, "Gone Gus", "technician", "gus@plant.example");
    link(gone, "sub-gone");
    await remove(w, gone);
    // a contractor
    const contractorId = ulid(w.s.clock.now());
    await ops(w, [
      {
        entity: "person",
        entity_id: contractorId,
        kind: "create",
        payload: {
          name: "Acme",
          kind: "contractor",
          contractor_site_id: mainSiteId(w.s),
          created_at: w.s.clock.now(),
          updated_at: w.s.clock.now(),
        },
      },
    ]);
    link(contractorId, "sub-contractor");
    // a person who lost every membership
    const bare = await person(w, "Bare Bea", "technician", "bea@plant.example");
    link(bare, "sub-bare");
    const memberships = [...w.s.runtime.authority.store.scan("membership")].filter(
      (m) => m.cls === "editable" && m.fields.person_id === bare && !m.fields.deleted_at,
    );
    await ops(
      w,
      memberships.map((m) => ({
        entity: "membership",
        entity_id: m.entity_id,
        kind: "delete" as const,
        payload: { deleted_at: w.s.clock.now() },
      })),
    );
    expect(w.s.runtime.roleOf(bare)).toBeNull();

    const cases: Array<[string, string]> = [
      ["sub-gone", "person_removed"],
      ["sub-contractor", "contractor"],
      ["sub-bare", "no_role"],
    ];
    for (const [sub, reason] of cases) {
      const run = await signInBy(w, { sub, email: "x@plant.example", email_verified: true });
      expect(run.cb, sub).toEqual({ ok: false, error: "no_access" });
      expect(lastFailure(w), sub).toMatchObject({ error: "no_access", reason });
    }
    expect(identityRows(w)).toHaveLength(3);
  });

  it("review R7: a person with no role gets no link row by address (no_access wins), and the audit has no sso_linked", async () => {
    const w = await ssoWorld();
    const ms = [...w.s.runtime.authority.store.scan("membership")].filter(
      (m) => m.cls === "editable" && m.fields.person_id === w.tom.person_id && !m.fields.deleted_at,
    );
    await ops(
      w,
      ms.map((m) => ({
        entity: "membership",
        entity_id: m.entity_id,
        kind: "delete" as const,
        payload: { deleted_at: w.s.clock.now() },
      })),
    );
    const run = await signInBy(w, tomClaims());
    expect(run.cb).toEqual({ ok: false, error: "no_access" });
    expect(lastFailure(w)).toMatchObject({ reason: "no_role" });
    expect(identityRows(w)).toHaveLength(0);
    expect(auditAll(w, "sso_linked")).toHaveLength(0);
  });

  it("review L2: a link by address is written at the finish, not at the callback: a flow that never finishes, or whose tab is wrong, leaves no row and no audit; the finish writes it", async () => {
    const w = await ssoWorld();
    const abandoned = await viaIdp(w, tomClaims());
    expect(abandoned.cb.ok).toBe(true);
    expect(identityRows(w)).toHaveLength(0);
    expect(auditAll(w, "sso_linked")).toHaveLength(0);
    // a wrong tab secret at the finish: refused, nothing written
    expect(await finishOf(w, abandoned, { tab_secret: "not-the-tab" })).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "sso_refused" },
    });
    expect(identityRows(w)).toHaveLength(0);
    expect(auditAll(w, "sso_linked")).toHaveLength(0);
    // the same address through a flow that finishes
    const run = await viaIdp(w, tomClaims());
    expect(identityRows(w)).toHaveLength(0);
    const session = sessionOf(await finishOf(w, run));
    expect(session.person_id).toBe(w.tom.person_id);
    expect(identityRows(w)).toHaveLength(1);
    expect(identityRows(w)[0]).toMatchObject({ person_id: w.tom.person_id, linked_by: "email" });
    expect(auditAll(w, "sso_linked")).toHaveLength(1);
    expect(auditAll(w, "sign_in")[0]?.detail).toMatchObject({ method: "sso", linked_by: "email" });
  });

  it("review L2: a person who became an administrator between the callback and the finish is not linked by address", async () => {
    const w = await ssoWorld();
    const run = await viaIdp(w, tomClaims());
    expect(run.cb.ok).toBe(true);
    const site = mainSiteId(w.s);
    const m = [...w.s.runtime.authority.store.scan("membership")].find(
      (x) =>
        x.cls === "editable" && x.fields.person_id === w.tom.person_id && x.fields.site_id === site,
    );
    await ops(w, [
      {
        entity: "membership",
        entity_id: m?.entity_id as string,
        kind: "update",
        payload: { role: "admin", updated_at: w.s.clock.now() },
      },
    ]);
    expect(await finishOf(w, run)).toMatchObject({ ok: false, status: 403 });
    expect(identityRows(w)).toHaveLength(0);
    expect(lastFailure(w)).toMatchObject({ reason: "admin_must_link" });
  });

  it("review R8 (L3): the identity keeps the address only when it is verified; a claimed one that is not verified is not stored or shown, at the link and at every sign-in", async () => {
    const w = await ssoWorld();
    const linked = await linkBy(w, w.tom.person_id, {
      sub: "sub-x",
      email: "ceo@plant.example",
      email_verified: false,
    });
    expect(linked.fin).toEqual({ ok: true, kind: "link" });
    expect(identityRows(w)[0]?.email).toBeNull();
    expect(w.s.runtime.sso.adminOverview().identities[0]?.email).toBeNull();
    // a sign-in with another unverified address does not store it either; a verified one is stored (lower case)
    await signInBy(w, { sub: "sub-x", email: "Other@Plant.Example", email_verified: false });
    expect(identityRows(w)[0]?.email).toBeNull();
    await signInBy(w, { sub: "sub-x", email: "Tom@Plant.Example", email_verified: true });
    expect(identityRows(w)[0]?.email).toBe("tom@plant.example");
    expect(w.s.runtime.sso.adminOverview().identities[0]?.email).toBe("tom@plant.example");
    // xms_edov is the same proof as email_verified; a "true" string is not
    await signInBy(w, { sub: "sub-x", email: "edov@plant.example", xms_edov: true });
    expect(identityRows(w)[0]?.email).toBe("edov@plant.example");
    await signInBy(w, { sub: "sub-x", email: "str@plant.example", email_verified: "true" });
    expect(identityRows(w)[0]?.email).toBeNull();
  });

  it("review2 S6b (N-C): a callback that is never finished leaves email, name and last_sign_in_at of a linked identity untouched; a finished one updates them", async () => {
    const w = await ssoWorld();
    await linkBy(w, w.tom.person_id, {
      sub: "sub-tom",
      email: "tom@plant.example",
      email_verified: true,
      name: "Tom Technician",
    });
    const before = identityRows(w)[0];
    expect(before).toMatchObject({ email: "tom@plant.example", last_sign_in_at: null });
    const other = {
      sub: "sub-tom",
      email: "tom.new@plant.example",
      email_verified: true,
      name: "Tom Newname",
    };
    // a lured victim's flow: the callback passes, nobody finishes
    w.s.clock.advance(5 * 60_000);
    const run = await viaIdp(w, other);
    expect(run.cb.ok).toBe(true);
    expect(identityRows(w)[0]).toEqual(before);
    // …not even after the ticket has expired
    w.s.clock.advance(5 * 60_000);
    expect(identityRows(w)[0]).toEqual(before);
    // a finished sign-in writes them, once the ticket and the tab binding have passed
    w.s.clock.advance(1000);
    const done = await signInBy(w, other);
    expect(sessionOf(done.fin).person_id).toBe(w.tom.person_id);
    expect(identityRows(w)[0]).toMatchObject({
      email: "tom.new@plant.example",
      name: "Tom Newname",
      last_sign_in_at: w.s.clock.now(),
    });
    // a finish with a wrong tab secret writes nothing either (L3: an unverified address is null)
    const stamp = identityRows(w)[0];
    w.s.clock.advance(1000);
    const bad = await viaIdp(w, {
      sub: "sub-tom",
      email: "x@plant.example",
      email_verified: false,
    });
    expect(await finishOf(w, bad, { tab_secret: randomToken() })).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(identityRows(w)[0]).toEqual(stamp);
    w.s.clock.advance(1000);
    await signInBy(w, { sub: "sub-tom", email: "x@plant.example", email_verified: false });
    expect(identityRows(w)[0]?.email).toBeNull();
  });

  it("review R3 (N1): an address with any non-ASCII character is never matched by address (the Kelvin sign folds to k); a link by sub still signs in", async () => {
    // the Kelvin sign U+212A lower-cases to the ASCII k
    const kelvin = "\u212Aate@plant.example";
    expect(verifiedEmail({ email: kelvin, email_verified: true, xms_edov: null })).toBeNull();
    expect(
      verifiedEmail({ email: " Kate@Plant.Example ", email_verified: true, xms_edov: null }),
    ).toBe("kate@plant.example");
    const w = await ssoWorld();
    await person(w, "Kate", "technician", "kate@plant.example");
    // the token's side: a look-alike claim links nobody
    const claim = await signInBy(w, { sub: "sub-kelvin", email: kelvin, email_verified: true });
    expect(claim.cb).toEqual({ ok: false, error: "not_linked" });
    expect(identityRows(w)).toHaveLength(0);
    // an identity that exists signs in whatever its address is
    await linkBy(w, w.tom.person_id, {
      sub: "sub-uni",
      email: "tom@plant.example",
      email_verified: true,
    });
    const back = await signInBy(w, {
      sub: "sub-uni",
      email: "t\u00F6m@plant.example",
      email_verified: true,
    });
    expect(sessionOf(back.fin).person_id).toBe(w.tom.person_id);
    expect(identityRows(w)[0]?.email).toBeNull();
  });

  it("every role may sign in by SSO, an operator and a viewer too (PASSWORD_ROLES does not apply)", async () => {
    const w = await ssoWorld();
    await person(w, "Olive Operator", "operator", "olive@plant.example");
    const run = await signInBy(w, tomClaims({ email: "olive@plant.example", sub: "sub-olive" }));
    expect(sessionOf(run.fin).role).toBe("operator");
    const viewer = await signInBy(w, tomClaims({ email: w.vera.email, sub: "sub-vera" }));
    expect(sessionOf(viewer.fin).role).toBe("viewer");
  });

  it("link_by_email off: an address links nobody, an identity already linked still signs in", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    expect((await save(w, { link_by_email: false })).ok).toBe(true);
    const run = await signInBy(w, tomClaims({ email: w.vera.email, sub: "sub-vera" }));
    expect(run.cb).toEqual({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "link_by_email_off" });
    expect(sessionOf((await signInBy(w, tomClaims())).fin).person_id).toBe(w.tom.person_id);
  });

  it("allowed domains: an address in a listed domain passes, any other, an unverified one or a foreign hd is domain_not_allowed", async () => {
    const w = await ssoWorld();
    expect(
      (await save(w, { allowed_domains: ["Plant.Example", "plant.example", "other.example"] })).ok,
    ).toBe(true);
    expect(w.s.runtime.sso.provider()?.allowed_domains).toEqual(["other.example", "plant.example"]);
    const ok = await signInBy(w, tomClaims({ hd: "plant.example" }));
    expect(sessionOf(ok.fin).person_id).toBe(w.tom.person_id);
    const refuse = async (claims: FakeIdentity, reason: string) => {
      const run = await signInBy(w, claims);
      expect(run.cb, reason).toEqual({ ok: false, error: "domain_not_allowed" });
      expect(lastFailure(w), reason).toMatchObject({ error: "domain_not_allowed", reason });
    };
    await refuse(tomClaims({ hd: "evil.example" }), "hd");
    await refuse(tomClaims({ email: "tom@evil.example", sub: "sub-evil" }), "domain");
    await refuse(tomClaims({ email_verified: false, sub: "sub-unv" }), "email_unverified");
    await refuse(tomClaims({ email: undefined, sub: "sub-noemail" }), "no_email");
  });

  it("allowed domains apply to a linked identity too", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    expect((await save(w, { allowed_domains: ["other.example"] })).ok).toBe(true);
    const run = await signInBy(w, tomClaims());
    expect(run.cb).toEqual({ ok: false, error: "domain_not_allowed" });
  });

  describe("auto-create", () => {
    const on = (w: SsoWorld) =>
      save(w, {
        auto_create: true,
        auto_create_site_id: mainSiteId(w.s),
        allowed_domains: ["plant.example"],
      });

    it("makes an operator at the chosen site named from the token, links it (created) and signs it in", async () => {
      const w = await ssoWorld();
      expect((await on(w)).ok).toBe(true);
      const run = await signInBy(w, {
        sub: "sub-nia",
        email: "Nia@Plant.Example",
        email_verified: true,
        name: "  Nia New ",
      });
      const session = sessionOf(run.fin);
      expect(session).toMatchObject({ role: "operator", site_ids: [mainSiteId(w.s)] });
      const made = w.s.runtime.listPeople().find((p) => p.person_id === session.person_id);
      expect(made).toMatchObject({
        name: "Nia New",
        email: "nia@plant.example",
        role: "operator",
        site_ids: [mainSiteId(w.s)],
      });
      expect(identityRows(w)[0]).toMatchObject({
        person_id: session.person_id,
        linked_by: "created",
      });
      expect(auditAll(w, "person_created")[0]).toMatchObject({
        who: session.person_id,
        detail: {
          person_id: session.person_id,
          via: "sso",
          provider_id: w.s.runtime.sso.provider()?.id,
        },
      });
      expect(auditAll(w, "sso_linked")[0]?.detail).toMatchObject({ by: "created" });
      const row = auditAll(w, "sign_in").find(
        (e) => (e.detail as { method?: string })?.method === "sso",
      );
      expect(row?.detail).toMatchObject({ linked_by: "created" });
    });

    it("review L2: nobody is made and nothing is linked before the finish; the finish makes the person once", async () => {
      const w = await ssoWorld();
      await on(w);
      const before = w.s.runtime.listPeople().length;
      const claims = { sub: "sub-late", email: "late@plant.example", email_verified: true };
      const abandoned = await viaIdp(w, claims);
      expect(abandoned.cb.ok).toBe(true);
      expect(w.s.runtime.listPeople()).toHaveLength(before);
      expect(identityRows(w)).toHaveLength(0);
      expect(auditAll(w, "person_created")).toHaveLength(0);
      // a refused finish (wrong tab) makes nobody either
      expect((await finishOf(w, abandoned, { tab_secret: "wrong" })).ok).toBe(false);
      expect(w.s.runtime.listPeople()).toHaveLength(before);
      const run = await viaIdp(w, claims);
      expect(w.s.runtime.listPeople()).toHaveLength(before);
      const session = sessionOf(await finishOf(w, run));
      expect(w.s.runtime.listPeople()).toHaveLength(before + 1);
      expect(identityRows(w)).toHaveLength(1);
      expect(identityRows(w)[0]).toMatchObject({
        person_id: session.person_id,
        linked_by: "created",
      });
    });

    it("takes the address's local part for a name the token does not have", async () => {
      const w = await ssoWorld();
      await on(w);
      const run = await signInBy(w, {
        sub: "sub-zed",
        email: "zed@plant.example",
        email_verified: true,
      });
      const made = w.s.runtime
        .listPeople()
        .find((p) => p.person_id === sessionOf(run.fin).person_id);
      expect(made?.name).toBe("zed");
    });

    it("is never done for an address any person has: deleted, a contractor, or live (then it is a link)", async () => {
      const w = await ssoWorld();
      await on(w);
      const gone = await person(w, "Gone Gil", "technician", "gil@plant.example");
      await remove(w, gone);
      const before = w.s.runtime.listPeople().length;
      const run = await signInBy(w, {
        sub: "sub-gil",
        email: "gil@plant.example",
        email_verified: true,
      });
      expect(run.cb).toEqual({ ok: false, error: "not_linked" });
      expect(lastFailure(w)).toMatchObject({ reason: "email_taken" });
      expect(w.s.runtime.listPeople()).toHaveLength(before);
      // a live person with the address is linked, nobody is made
      const tom = await signInBy(w, tomClaims());
      expect(sessionOf(tom.fin).person_id).toBe(w.tom.person_id);
      expect(w.s.runtime.listPeople()).toHaveLength(before);
    });

    it("needs a verified address, a listed domain, the switch and a live site: otherwise nobody is made", async () => {
      const w = await ssoWorld();
      const before = w.s.runtime.listPeople().length;
      // switch off
      await signInBy(w, { sub: "sub-a", email: "a@plant.example", email_verified: true });
      const siteB = await secondSite(w);
      await save(w, {
        auto_create: true,
        auto_create_site_id: siteB,
        allowed_domains: ["plant.example"],
      });
      // unverified
      await signInBy(w, { sub: "sub-b", email: "b@plant.example", email_verified: false });
      // another domain
      await signInBy(w, { sub: "sub-c", email: "c@elsewhere.example", email_verified: true });
      expect(w.s.runtime.listPeople()).toHaveLength(before);
      // the site deleted afterwards: the create is refused, auto_create_failed, nobody made
      await ops(w, [
        {
          entity: "site",
          entity_id: siteB,
          kind: "delete",
          payload: { deleted_at: w.s.clock.now() },
        },
      ]);
      const run = await signInBy(w, {
        sub: "sub-d",
        email: "d@plant.example",
        email_verified: true,
      });
      expect(run.cb).toEqual({ ok: false, error: "not_linked" });
      expect(lastFailure(w)).toMatchObject({ reason: "auto_create_failed" });
    });

    it("two first sign-ins of one new address at the same moment make one person", async () => {
      const w = await ssoWorld();
      await on(w);
      const claims = {
        sub: "sub-dup",
        email: "dup@plant.example",
        email_verified: true,
        name: "Dup",
      };
      const before = w.s.runtime.listPeople().length;
      const [a, b] = await Promise.all([viaIdp(w, claims), viaIdp(w, claims)]);
      expect([a.cb.ok, b.cb.ok].filter(Boolean)).toHaveLength(2);
      const [fa, fb] = await Promise.all([finishOf(w, a), finishOf(w, b)]);
      expect(sessionOf(fa).person_id).toBe(sessionOf(fb).person_id);
      expect(w.s.runtime.listPeople()).toHaveLength(before + 1);
      expect(identityRows(w)).toHaveLength(1);
    });
  });
});

// ----- linking while signed in ----------------------------------------------------------------

describe("linking while signed in (contracts §120.8)", () => {
  it("is written at the finish, not at the callback", async () => {
    const w = await ssoWorld();
    const claims = {
      sub: "sub-vera",
      email: "someone@else.example",
      email_verified: false,
      name: "V",
    };
    const run = await linkBy(w, w.vera.person_id, claims, { finish: false });
    expect(run.cb.ok).toBe(true);
    expect(identityRows(w)).toHaveLength(0);
    const fin = await w.s.runtime.sso.finish({
      flow_id: run.started.flow_id,
      ticket: (run.cb as { ticket: string }).ticket,
      tab_secret: run.tab_secret,
      ip: IP,
    });
    expect(fin).toEqual({ ok: true, kind: "link" });
    expect(identityRows(w)[0]).toMatchObject({
      person_id: w.vera.person_id,
      linked_by: "self",
      subject: "sub-vera",
    });
    expect(w.s.runtime.sso.selfView(w.vera.person_id)).toMatchObject({
      provider: { name: "Plant SSO" },
      identity: { email: null, linked_by: "self" }, // the address was not verified: not kept (review L3)
    });
  });

  it("an attacker's link flow finished from a lured victim's browser links nothing (the tab binding is the attacker's)", async () => {
    const w = await ssoWorld();
    // the attacker (Vera) starts a link flow; the victim opens its authorize URL and authenticates at the IdP
    const run = await linkBy(
      w,
      w.vera.person_id,
      { sub: "sub-victim", email: "victim@plant.example", email_verified: true },
      { finish: false },
    );
    expect(run.cb.ok).toBe(true);
    // the victim's browser holds the ticket but not the attacker's tab secret
    const lured = await w.s.runtime.sso.finish({
      flow_id: run.started.flow_id,
      ticket: (run.cb as { ticket: string }).ticket,
      tab_secret: "the-victims-own-tab",
      ip: IP,
    });
    expect(lured).toMatchObject({ ok: false, status: 403, body: { error: "sso_refused" } });
    // the attacker has the tab secret but not the ticket
    const attacker = await w.s.runtime.sso.finish({
      flow_id: run.started.flow_id,
      ticket: randomToken(),
      tab_secret: run.tab_secret,
      ip: IP,
    });
    expect(attacker).toMatchObject({ ok: false, status: 403 });
    expect(identityRows(w)).toHaveLength(0);
    // the victim can still sign in as himself later: nothing of theirs was bound to Vera
    expect(w.s.runtime.sso.selfView(w.vera.person_id).identity).toBeNull();
  });

  it("an identity linked to another person is identity_in_use at the callback", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims()); // Tom's link: sub-tom
    const inUse = await linkBy(w, w.vera.person_id, tomClaims());
    expect(inUse.cb).toEqual({ ok: false, error: "identity_in_use" });
    expect(lastFailure(w)).toMatchObject({ purpose: "link", error: "identity_in_use" });
    expect(identityRows(w)).toHaveLength(1);
  });

  it("an identity linked to this very person meanwhile is done (nothing written twice); another identity there meanwhile is already_linked", async () => {
    const w = await ssoWorld();
    const mine = { sub: "sub-v", email: w.vera.email, email_verified: true };
    const first = await linkStartFor(w, w.vera.person_id);
    // between start and the callback Vera signs in by SSO and is linked by her address
    await signInBy(w, mine);
    expect(identityRows(w)).toHaveLength(1);
    const back = await linkReturn(w, first.started, mine);
    expect(back.cb.ok).toBe(true);
    const fin = await w.s.runtime.sso.finish({
      flow_id: first.started.flow_id,
      ticket: (back.cb as { ticket: string }).ticket,
      tab_secret: first.tab_secret,
      ip: IP,
    });
    expect(fin).toEqual({ ok: true, kind: "link" });
    expect(identityRows(w)).toHaveLength(1);
    // …and another account of hers coming back is already_linked
    const second = await linkStartFor(w, w.tom.person_id);
    await signInBy(w, tomClaims());
    const other = await linkReturn(w, second.started, tomClaims({ sub: "sub-tom-2" }));
    expect(other.cb).toEqual({ ok: false, error: "already_linked" });
    expect(identityRows(w)).toHaveLength(2);
  });

  it("review R9 (N3): the link is written only while the session that started it is live; a session revoked or ended meanwhile gets the single 403 sso_refused and links nothing", async () => {
    const w = await ssoWorld();
    const claims = { sub: "sub-thief", email: "thief@gmail.example", email_verified: true };
    const finishOfLink = async (
      personId: string,
      end: (sessionId: string) => void,
    ): Promise<SsoFinished | SsoRefusal> => {
      const sessionId = sessionFor(w, personId);
      const { started, tab_secret } = await linkStartFor(w, personId, sessionId);
      const { cb } = await linkReturn(w, started, claims);
      expect(cb.ok).toBe(true);
      end(sessionId);
      return w.s.runtime.sso.finish({
        flow_id: started.flow_id,
        ticket: (cb as { ticket: string }).ticket,
        tab_secret,
        ip: IP,
      });
    };
    const db = w.s.runtime.db;
    // revoked (the owner signed everything out)
    expect(
      await finishOfLink(w.vera.person_id, (id) =>
        db.run("UPDATE session SET revoked_at = $now WHERE id = $id", { now: w.s.clock.now(), id }),
      ),
    ).toMatchObject({ ok: false, status: 403, body: { error: "sso_refused" } });
    expect(identityRows(w)).toHaveLength(0);
    expect(lastFailure(w)).toMatchObject({
      purpose: "link",
      error: "sso_refused",
      reason: "session_ended",
    });
    // expired
    expect(
      await finishOfLink(w.vera.person_id, (id) =>
        db.run("UPDATE session SET expires_at = $at WHERE id = $id", {
          at: w.s.clock.now() - 1,
          id,
        }),
      ),
    ).toMatchObject({ ok: false, status: 403, body: { error: "sso_refused" } });
    expect(identityRows(w)).toHaveLength(0);
    // a session that is live links, as ever
    expect(await finishOfLink(w.vera.person_id, () => undefined)).toEqual({
      ok: true,
      kind: "link",
    });
    expect(identityRows(w)).toHaveLength(1);
  });

  it("a person who has an identity cannot start another link: 409 already_linked", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const res = await w.s.runtime.sso.linkStart({
      person_id: w.tom.person_id,
      session_id: sessionFor(w, w.tom.person_id),
      tab_binding: ssoHash("tab", "x"),
      client: "web",
      origin: REDIRECT_BASE,
      ip: IP,
    });
    expect(res).toMatchObject({ ok: false, status: 409, body: { error: "already_linked" } });
  });

  it("allowed domains apply to a link too", async () => {
    const w = await ssoWorld();
    await save(w, { allowed_domains: ["other.example"] });
    const run = await linkBy(w, w.vera.person_id, {
      sub: "sub-v",
      email: "v@plant.example",
      email_verified: true,
    });
    expect(run.cb).toEqual({ ok: false, error: "domain_not_allowed" });
  });

  it("the person's own unlink removes it (404 not_linked the second time) and audits sso_unlinked by self; the session stays", async () => {
    const w = await ssoWorld();
    const run = await signInBy(w, tomClaims());
    const token = sessionOf(run.fin).token;
    expect(
      w.s.runtime.sso.unlinkSelf(w.tom.person_id, { person_id: w.tom.person_id, ip: IP }),
    ).toEqual({ ok: true });
    expect(identityRows(w)).toHaveLength(0);
    expect(w.s.runtime.sso.selfView(w.tom.person_id).identity).toBeNull();
    expect(
      w.s.runtime.sso.unlinkSelf(w.tom.person_id, { person_id: w.tom.person_id }),
    ).toMatchObject({
      ok: false,
      status: 404,
      body: { error: "not_linked" },
    });
    expect(auditAll(w, "sso_unlinked")[0]?.detail).toMatchObject({
      by: "self",
      person_id: w.tom.person_id,
    });
    expect((await call(w, "GET", "/api/session", undefined, { token })).status).toBe(200);
  });
});

// ----- «required» -----------------------------------------------------------------------------

describe("«required» (contracts §120.9)", () => {
  const login = (
    w: SsoWorld,
    who: { email: string; password: string },
    over: { password?: string } = {},
  ) => newDevice().then((d) => signIn(w, who, d, { ip: IP, ...over }));

  it("a non-administrator with the right password is 403 sso_required, audited with the login, and not counted by the limiter", async () => {
    const w = await ssoWorld();
    expect((await save(w, { required: true })).ok).toBe(true);
    for (let i = 0; i < 8; i++) {
      const res = await login(w, w.tom);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "sso_required" });
    }
    const rows = auditAll(w, "sign_in_failed").filter(
      (e) => (e.detail as { reason?: string })?.reason === "sso_required",
    );
    expect(rows).toHaveLength(8);
    expect(rows[0]).toMatchObject({
      ip: IP,
      detail: { login: w.tom.email, reason: "sso_required" },
    });
    // …and Tom's address is not blocked: a wrong password is still a plain bad_credentials
    expect((await login(w, w.tom, { password: "wrong password" })).body).toEqual({
      error: "bad_credentials",
    });
  });

  it("a wrong password stays bad_credentials: the answer reveals no account", async () => {
    const w = await ssoWorld();
    await save(w, { required: true });
    for (const who of [w.tom, w.mona, w.vera]) {
      expect((await login(w, who, { password: "not the password" })).body).toEqual({
        error: "bad_credentials",
      });
    }
    expect(
      (await login(w, { email: "nobody@plant.example", password: "whatever password" })).body,
    ).toEqual({ error: "bad_credentials" });
  });

  it("an administrator signs in with the password, always", async () => {
    const w = await ssoWorld();
    await save(w, { required: true });
    const res = await login(w, w.adminWho);
    expect(res.status).toBe(200);
    expect(res.body.person_id).toBe(w.admin.person_id);
  });

  it("applies only while the provider is on: off, the password works for everyone again", async () => {
    const w = await ssoWorld();
    await save(w, { required: true });
    expect((await login(w, w.tom)).status).toBe(403);
    expect((await save(w, { required: false, enabled: false })).ok).toBe(true);
    expect((await login(w, w.tom)).status).toBe(200);
  });

  it("needs the provider on (400 field required) and a live administrator with a password (409 no_admin_password)", async () => {
    const w = await ssoWorld();
    expect(await save(w, { enabled: false, required: true })).toMatchObject({
      ok: false,
      status: 400,
      body: { error: "invalid", field: "required" },
    });
    w.s.runtime.db.run("UPDATE person_secret SET password_hash = NULL WHERE person_id = $p", {
      p: w.admin.person_id,
    });
    expect(w.s.runtime.sso.adminHasPassword()).toBe(false);
    expect(await save(w, { required: true })).toMatchObject({
      ok: false,
      status: 409,
      body: { error: "no_admin_password" },
    });
    expect(w.s.runtime.sso.provider()?.required).toBe(false);
  });

  it("clearing the administrator's password afterwards is allowed (the page warns); required stays", async () => {
    const w = await ssoWorld();
    await save(w, { required: true });
    await w.s.runtime.setPassword(w.admin.person_id, null);
    expect(w.s.runtime.sso.provider()?.required).toBe(true);
    expect(w.s.runtime.sso.adminHasPassword()).toBe(false);
  });

  it("the order is the password, then sso_required, then the second factor: a person who would be asked for a factor is turned away first, with no half session", async () => {
    const w = await ssoWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    await save(w, { required: true });
    const tom = await login(w, w.tom);
    expect(tom.body).toEqual({ error: "sso_required" });
    expect(w.s.runtime.db.all("SELECT 1 FROM sign_in_challenge")).toHaveLength(0);
    // the administrator is still asked for the factor: PK's step is untouched
    const admin = await login(w, w.adminWho);
    expect(admin.status).toBe(200);
    expect(admin.body.step).toBe("enroll");
    expect("token" in admin.body).toBe(false);
  });

  it("an SSO sign-in never meets the factor step, whatever the policy says", async () => {
    const w = await ssoWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const run = await signInBy(w, tomClaims());
    expect(sessionOf(run.fin).person_id).toBe(w.tom.person_id);
    expect(w.s.runtime.db.all("SELECT 1 FROM sign_in_challenge")).toHaveLength(0);
  });

  it("invites, pair requests' sessions, setting a password and a PIN are unchanged by it", async () => {
    const w = await ssoWorld();
    await save(w, { required: true });
    const invite = await inviteFor(w.admin, "Ivy Invited", "technician");
    const phone = await pairClient(w.s, invite.code);
    expect(phone.person_id).toBe(invite.person_id);
    await w.s.runtime.setPassword(w.tom.person_id, "a new password 1");
    expect(w.s.runtime.hasPassword(w.tom.person_id)).toBe(true);
    await w.s.runtime.setPin(w.tom.person_id, "4821");
    expect(w.s.runtime.hasPin(w.tom.person_id)).toBe(true);
    expect(w.s.runtime.sso.passwordRefused("technician")).toBe(true);
    expect(w.s.runtime.sso.passwordRefused("admin")).toBe(false);
  });

  it("publicOptions says required only while the provider is on", async () => {
    const w = await ssoWorld();
    expect(w.s.runtime.sso.publicOptions()).toEqual({
      sso: { name: "Plant SSO", redirect_origin: REDIRECT_BASE, app: false },
      sso_required: false,
    });
    await save(w, { required: true, app_enabled: true });
    expect(w.s.runtime.sso.publicOptions()).toEqual({
      sso: { name: "Plant SSO", redirect_origin: REDIRECT_BASE, app: true },
      sso_required: true,
    });
    await save(w, { required: false, enabled: false });
    expect(w.s.runtime.sso.publicOptions()).toEqual({ sso: null, sso_required: false });
  });
});

// ----- sessions: the hard end -----------------------------------------------------------------

describe("session_days and the hard end (contracts §120.9)", () => {
  const sessionRow = (w: SsoWorld, personId: string) =>
    w.s.runtime.db.get<{
      id: string;
      expires_at: number;
      hard_expires_at: number | null;
      last_seen_at: number;
    }>(
      "SELECT id, expires_at, hard_expires_at, last_seen_at FROM session WHERE person_id = $p ORDER BY created_at DESC, id DESC LIMIT 1",
      { p: personId },
    );
  const me = (w: SsoWorld, token: string) => call(w, "GET", "/api/session", undefined, { token });

  it("an SSO session ends session_days after the sign-in: at +31 days it is 401", async () => {
    const w = await ssoWorld(); // made at 30
    const run = await signInBy(w, tomClaims());
    const token = sessionOf(run.fin).token;
    const row = sessionRow(w, w.tom.person_id);
    expect(row?.hard_expires_at).toBe(NOW + 30 * DAY);
    expect(row?.expires_at).toBe(NOW + 30 * DAY);
    expect((await me(w, token)).status).toBe(200);
    w.s.clock.advance(31 * DAY);
    expect((await me(w, token)).status).toBe(401);
  });

  it("a touch never moves expires_at past hard_expires_at, and a session that reached it is not touched at all", async () => {
    const w = await ssoWorld();
    const token = sessionOf((await signInBy(w, tomClaims())).fin).token;
    w.s.clock.advance(20 * DAY);
    expect((await me(w, token)).status).toBe(200);
    let row = sessionRow(w, w.tom.person_id);
    expect(row?.last_seen_at).toBe(NOW + 20 * DAY); // it did touch
    expect(row?.expires_at).toBe(NOW + 30 * DAY); // …but 20 + 30 days would be past the hard end
    w.s.clock.advance(9 * DAY + 23 * 60 * 60 * 1000);
    expect((await me(w, token)).status).toBe(200);
    row = sessionRow(w, w.tom.person_id);
    expect(row?.expires_at).toBeLessThanOrEqual(row?.hard_expires_at ?? 0);
    w.s.clock.advance(2 * 60 * 60 * 1000);
    expect((await me(w, token)).status).toBe(401);
    expect(sessionRow(w, w.tom.person_id)?.last_seen_at).toBe(NOW + 29 * DAY + 23 * 60 * 60 * 1000);
  });

  it("session_days 7 and 90 set the end; 90 still idles out after 30 quiet days", async () => {
    const w7 = await ssoWorld({ provider: { session_days: 7 } });
    await signInBy(w7, tomClaims());
    expect(sessionRow(w7, w7.tom.person_id)?.hard_expires_at).toBe(NOW + 7 * DAY);
    expect(sessionRow(w7, w7.tom.person_id)?.expires_at).toBe(NOW + 7 * DAY);
    const w90 = await ssoWorld({ provider: { session_days: 90 } });
    const token = sessionOf((await signInBy(w90, tomClaims())).fin).token;
    const row = sessionRow(w90, w90.tom.person_id);
    expect(row?.hard_expires_at).toBe(NOW + 90 * DAY);
    expect(row?.expires_at).toBe(NOW + 30 * DAY);
    w90.s.clock.advance(29 * DAY);
    expect((await me(w90, token)).status).toBe(200);
    expect(sessionRow(w90, w90.tom.person_id)?.expires_at).toBe(NOW + 59 * DAY);
    w90.s.clock.advance(31 * DAY);
    expect((await me(w90, token)).status).toBe(401);
  });

  it("session_days null slides like every session: no hard end, alive past 90 days while used", async () => {
    const w = await ssoWorld({ provider: { session_days: null } });
    const token = sessionOf((await signInBy(w, tomClaims())).fin).token;
    expect(sessionRow(w, w.tom.person_id)?.hard_expires_at).toBeNull();
    for (let i = 0; i < 4; i++) {
      w.s.clock.advance(29 * DAY);
      expect((await me(w, token)).status).toBe(200);
    }
    expect(sessionRow(w, w.tom.person_id)?.hard_expires_at).toBeNull();
  });

  it("a password or invite session has no hard end and slides as before", async () => {
    const w = await ssoWorld();
    const res = await signIn(w, w.tom, await newDevice());
    expect(sessionRow(w, w.tom.person_id)?.hard_expires_at).toBeNull();
    const token = String(res.body.token);
    w.s.clock.advance(29 * DAY);
    expect((await me(w, token)).status).toBe(200);
    expect(sessionRow(w, w.tom.person_id)?.expires_at).toBe(NOW + 59 * DAY);
  });

  it("a hard-expired session is not listed as live and cannot be revoked by id", async () => {
    const w = await ssoWorld();
    const token = sessionOf((await signInBy(w, tomClaims())).fin).token;
    const id = sessionRow(w, w.tom.person_id)?.id ?? "";
    expect(w.s.runtime.listSessions(w.tom.person_id).map((s) => s.id)).toContain(id);
    // a row whose sliding expiry is (wrongly) beyond its hard end: the hard end still decides
    w.s.runtime.db.run("UPDATE session SET expires_at = $e WHERE id = $id", {
      e: NOW + 100 * DAY,
      id,
    });
    w.s.clock.advance(31 * DAY);
    expect(w.s.runtime.listSessions(w.tom.person_id).map((s) => s.id)).not.toContain(id);
    expect(w.s.runtime.revokeSessionById(id)).toBe(false);
    expect((await me(w, token)).status).toBe(401);
  });

  it("isSessionLive and touchSession honour hard_expires_at on their own (the row, not the route)", async () => {
    const w = await ssoWorld();
    const db = w.s.runtime.db;
    const row = insertSession(db, {
      token_hash: `h-${ulid(NOW)}`,
      person_id: w.tom.person_id,
      role: "technician",
      node_id: w.admin.node.node_id,
      now: NOW,
      hardExpiresAt: NOW + 2 * DAY,
    });
    expect(row.expires_at).toBe(NOW + 2 * DAY);
    expect(isSessionLive(row, NOW + 2 * DAY - 1)).toBe(true);
    expect(isSessionLive(row, NOW + 2 * DAY)).toBe(false);
    expect(isSessionLive({ ...row, expires_at: NOW + SESSION_TTL_MS }, NOW + 2 * DAY)).toBe(false);
    touchSession(db, row, NOW + DAY);
    expect(row.expires_at).toBe(NOW + 2 * DAY);
    const dead = { ...row, last_seen_at: NOW };
    touchSession(db, dead, NOW + 3 * DAY);
    expect(dead.last_seen_at).toBe(NOW); // a session past its hard end is not touched
    // no hard end: the sliding thirty days, as ever
    const plain = insertSession(db, {
      token_hash: `h2-${ulid(NOW)}`,
      person_id: w.tom.person_id,
      role: "technician",
      node_id: w.admin.node.node_id,
      now: NOW,
    });
    expect(plain.hard_expires_at).toBeNull();
    expect(plain.expires_at).toBe(NOW + SESSION_TTL_MS);
  });

  it("a removed person's SSO session is over whatever the IdP says (§127), and so is a new sign-in", async () => {
    const w = await ssoWorld();
    const token = sessionOf((await signInBy(w, tomClaims())).fin).token;
    await remove(w, w.tom.person_id);
    const res = await me(w, token);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ reason: "person_removed" });
    const again = await signInBy(w, tomClaims());
    expect(again.cb).toEqual({ ok: false, error: "no_access" });
  });

  it("disabling a person at the IdP ends nothing here, and unlinking or turning SSO off ends no session", async () => {
    const w = await ssoWorld();
    const token = sessionOf((await signInBy(w, tomClaims())).fin).token;
    const id = identityRows(w)[0]?.id ?? "";
    expect(w.s.runtime.sso.unlinkIdentity(id, w.actor)).toEqual({ ok: true });
    await save(w, { enabled: false });
    expect(w.s.runtime.sso.deleteProvider(w.actor)).toEqual({ ok: true });
    expect((await me(w, token)).status).toBe(200);
  });
});

// ----- the provider (contracts §120.3) --------------------------------------------------------

describe("the provider's checks (contracts §120.3)", () => {
  const invalid = (field: string, error = "invalid") =>
    expect.objectContaining({
      ok: false,
      status: 400,
      body: expect.objectContaining({ error, field }),
    });

  const BAD: Array<[string, Record<string, unknown>, string, string]> = [
    ["a name that is empty", { name: "   " }, "name", "invalid"],
    ["a name of 41 characters", { name: "x".repeat(41) }, "name", "invalid"],
    ["a name that is not text", { name: 5 }, "name", "invalid"],
    [
      "an issuer over 500 characters",
      { issuer: `https://idp.example/${"a".repeat(500)}` },
      "issuer",
      "invalid",
    ],
    ["an issuer that is http", { issuer: "http://idp.example/realm" }, "issuer", "url_scheme"],
    [
      "an issuer with a query",
      { issuer: "https://idp.example/realm?x=1" },
      "issuer",
      "url_invalid",
    ],
    [
      "an issuer with an empty query",
      { issuer: "https://idp.example/realm?" },
      "issuer",
      "url_invalid",
    ],
    [
      "an issuer with a fragment",
      { issuer: "https://idp.example/realm#top" },
      "issuer",
      "url_invalid",
    ],
    [
      "an issuer with credentials",
      { issuer: "https://u:p@idp.example/" },
      "issuer",
      "url_credentials",
    ],
    [
      "an issuer that is link-local",
      { issuer: "https://169.254.169.254/" },
      "issuer",
      "url_link_local",
    ],
    ["an issuer that is no URL", { issuer: "idp" }, "issuer", "url_invalid"],
    ["a client_id with a space", { client_id: "a b" }, "client_id", "invalid"],
    ["a client_id of 256 characters", { client_id: "a".repeat(256) }, "client_id", "invalid"],
    ["an empty client_secret", { client_secret: "" }, "client_secret", "invalid"],
    [
      "a client_secret that is not visible ASCII",
      { client_secret: "sécret" },
      "client_secret",
      "invalid",
    ],
    [
      "a redirect_base with a path",
      { redirect_base: "https://cmms.example/app" },
      "redirect_base",
      "invalid",
    ],
    [
      "a redirect_base that is http",
      { redirect_base: "http://cmms.example" },
      "redirect_base",
      "invalid",
    ],
    [
      "a redirect_base with credentials",
      { redirect_base: "https://u:p@cmms.example" },
      "redirect_base",
      "invalid",
    ],
    [
      "a redirect_base with a query",
      { redirect_base: "https://cmms.example/?x" },
      "redirect_base",
      "invalid",
    ],
    [
      "a redirect_base over 200 characters",
      { redirect_base: `https://${"a".repeat(200)}.example` },
      "redirect_base",
      "invalid",
    ],
    ["a prompt that is not one of the two", { prompt: "consent" }, "prompt", "invalid"],
    [
      "allowed_domains that is not a list",
      { allowed_domains: "plant.example" },
      "allowed_domains",
      "invalid",
    ],
    [
      "a domain that is not a host name",
      { allowed_domains: ["not a host"] },
      "allowed_domains",
      "invalid",
    ],
    ["a domain without a dot", { allowed_domains: ["localhost"] }, "allowed_domains", "invalid"],
    [
      "21 domains",
      { allowed_domains: Array.from({ length: 21 }, (_, i) => `d${i}.example`) },
      "allowed_domains",
      "invalid",
    ],
    ["a flag that is not a boolean", { link_by_email: "yes" }, "link_by_email", "invalid"],
    ["session_days 5", { session_days: 5 }, "session_days", "invalid"],
    [
      "auto_create without a site",
      { auto_create: true, allowed_domains: ["plant.example"] },
      "auto_create_site_id",
      "invalid",
    ],
    [
      "auto_create without domains",
      { auto_create: true, auto_create_site_id: "X" },
      "allowed_domains",
      "invalid",
    ],
    ["required without enabled", { enabled: false, required: true }, "required", "invalid"],
  ];
  it.each(BAD)("refuses %s: 400 with the field", async (_why, patch, field, error) => {
    const w = await ssoWorld({ provider: false });
    const body: Record<string, unknown> = { ...PROVIDER_BODY, enabled: false, ...patch };
    if (patch.auto_create_site_id === "X") body.auto_create_site_id = mainSiteId(w.s);
    expect(await save(w, body)).toEqual(invalid(field, error));
    expect(w.s.runtime.sso.provider()).toBeNull();
    expect(auditAll(w, "sso_provider_saved")).toHaveLength(0);
  });

  it("refuses a body that is no object, and a missing required field when making", async () => {
    const w = await ssoWorld({ provider: false });
    for (const body of [null, "x", [], 5])
      expect(await save(w, body)).toMatchObject({ ok: false, status: 400 });
    expect(await save(w, { ...PROVIDER_BODY, client_secret: undefined })).toEqual(
      invalid("client_secret"),
    );
    expect(await save(w, { ...PROVIDER_BODY, redirect_base: undefined })).toEqual(
      invalid("redirect_base"),
    );
  });

  it("a site that is not live: 404 site_not_found", async () => {
    const w = await ssoWorld({ provider: false });
    expect(
      await save(w, {
        ...PROVIDER_BODY,
        enabled: false,
        auto_create: true,
        auto_create_site_id: ulid(NOW),
        allowed_domains: ["plant.example"],
      }),
    ).toMatchObject({
      ok: false,
      status: 404,
      body: { error: "site_not_found" },
    });
  });

  describe("ca_pem", () => {
    it("takes 1-10 certificate blocks and stores them", async () => {
      const w = await ssoWorld({ provider: false });
      const ca = await createCa(w.s.instanceId);
      const res = must(await save(w, { ...PROVIDER_BODY, enabled: false, ca_pem: ca.certPem }));
      expect(res.provider.ca_pem).toBe(ca.certPem.trim());
    });

    it("refuses what is not a certificate: nothing, junk, a private key beside one, an expired one, more than ten, over 64 KB", async () => {
      const w = await ssoWorld({ provider: false });
      const ca = await createCa(w.s.instanceId);
      const old = await createCa(w.s.instanceId, new Date("2000-01-01"));
      const cases: Array<[unknown, string]> = [
        ["", "no_certificate"],
        ["hello", "no_certificate"],
        [`${ca.certPem}\n${ca.keyPem}`, "not_certificate"],
        [ca.keyPem, "no_certificate"],
        ["-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", "parse"],
        [old.certPem, "expired"],
        [Array.from({ length: 11 }, () => ca.certPem).join("\n"), "too_many"],
        [`${ca.certPem}\n${"#".repeat(65_536)}`, "too_long"],
      ];
      for (const [ca_pem, detail] of cases) {
        expect(await save(w, { ...PROVIDER_BODY, enabled: false, ca_pem }), detail).toMatchObject({
          ok: false,
          status: 400,
          body: { error: "ca_invalid", field: "ca_pem", detail },
        });
      }
      expect(await save(w, { ...PROVIDER_BODY, enabled: false, ca_pem: 5 })).toEqual(
        invalid("ca_pem"),
      );
    });
  });

  it("makes the provider at 30 days with the defaults, stores redirect_base as an origin, the issuer as typed, domains sorted", async () => {
    const w = await ssoWorld({ provider: false });
    const res = must(
      await save(w, {
        ...PROVIDER_BODY,
        enabled: false,
        issuer: `  ${ISSUER}  `,
        redirect_base: "https://CMMS.plant.example:8434/",
        allowed_domains: ["b.example", "A.example"],
      }),
    );
    expect(res.created).toBe(true);
    expect(res.provider).toMatchObject({
      issuer: ISSUER,
      redirect_base: "https://cmms.plant.example:8434",
      allowed_domains: ["a.example", "b.example"],
      session_days: 30,
      link_by_email: true,
      auto_create: false,
      app_enabled: false,
      required: false,
      prompt: null,
      kind: "oidc",
      created_by: w.admin.person_id,
    });
  });

  it("omitted fields keep their value; client_secret omitted is kept; the secret is replaced when sent", async () => {
    const w = await ssoWorld();
    const res = must(await save(w, { name: "Renamed" }));
    expect(res.created).toBe(false);
    expect(res.provider).toMatchObject({
      name: "Renamed",
      client_secret: CLIENT_SECRET,
      issuer: ISSUER,
      enabled: true,
    });
    must(await save(w, { client_secret: "another-secret" }));
    expect(w.s.runtime.sso.provider()?.client_secret).toBe("another-secret");
  });

  it("one provider only: a second PUT changes it", async () => {
    const w = await ssoWorld();
    await save(w, { name: "Again" });
    expect(w.s.runtime.db.all("SELECT 1 FROM sso_provider")).toHaveLength(1);
  });

  it("saving audits sso_provider_saved with the field names that changed — never the secret or the CA", async () => {
    const w = await ssoWorld({ provider: false });
    const ca = await createCa(w.s.instanceId);
    must(await save(w, { ...PROVIDER_BODY, enabled: false, ca_pem: ca.certPem }));
    must(await save(w, { name: "Renamed", client_secret: "rotated-secret-9", session_days: 7 }));
    const rows = auditAll(w, "sso_provider_saved");
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      who: w.admin.person_id,
      detail: {
        created: true,
        issuer: ISSUER,
        client_id: CLIENT_ID,
        enabled: false,
        required: false,
      },
    });
    const fieldsOf = (row: (typeof rows)[number] | undefined): string[] =>
      [...((row?.detail as { fields?: string[] } | null)?.fields ?? [])].sort();
    expect(fieldsOf(rows[1])).toEqual(expect.arrayContaining(["name", "client_secret", "ca_pem"]));
    expect(fieldsOf(rows[0])).toEqual(["client_secret", "name", "session_days"]);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(CLIENT_SECRET);
    expect(text).not.toContain("rotated-secret-9");
    expect(text).not.toContain("BEGIN CERTIFICATE");
  });

  it("the provider's view has no secret and no documents, a hint of its last four, and the redirect URIs", async () => {
    const w = await ssoWorld();
    const view = w.s.runtime.sso.adminOverview({ certificateHosts: ["cmms.plant.example"] })
      .provider as Record<string, unknown>;
    expect(view.secret_hint).toBe("hars");
    expect(view.redirect_uri).toBe(`${REDIRECT_BASE}/api/sso/callback`);
    expect(view.app_redirect_uri).toBe("https://qr.linekeeper.net/sso/callback");
    expect(view.redirect_base_in_certificate).toBe(true);
    for (const hidden of ["client_secret", "discovery", "jwks"])
      expect(view).not.toHaveProperty(hidden);
    expect(JSON.stringify(view)).not.toContain(CLIENT_SECRET);
    expect(w.s.runtime.sso.adminOverview({ certificateHosts: ["other"] }).provider).toMatchObject({
      redirect_base_in_certificate: false,
    });
  });

  it("switching on runs the test first: a failure saves nothing (409 discovery_failed with the reason)", async () => {
    const w = await ssoWorld({
      provider: false,
      discovery: { issuer: "https://impostor.example" },
    });
    expect(await save(w, PROVIDER_BODY)).toMatchObject({
      ok: false,
      status: 409,
      body: { error: "discovery_failed", reason: "issuer_mismatch" },
    });
    expect(w.s.runtime.sso.provider()).toBeNull();
    // an existing provider stays off and unchanged
    const w2 = await ssoWorld({ provider: { enabled: false } });
    w2.net(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await save(w2, { enabled: true, name: "Changed" })).toMatchObject({
      ok: false,
      status: 409,
      body: { reason: "discovery_unreachable" },
    });
    expect(w2.s.runtime.sso.provider()).toMatchObject({ enabled: false, name: "Plant SSO" });
  });

  it("switching on keeps what the test fetched: the discovery and the keys", async () => {
    const w = await ssoWorld();
    const p = w.s.runtime.sso.provider();
    expect(p?.discovery).toMatchObject({
      issuer: ISSUER,
      algs: ["RS256"],
      auth_method: "client_secret_basic",
    });
    expect(p?.jwks?.keys).toHaveLength(1);
    expect(p).toMatchObject({
      discovered_at: NOW,
      jwks_fetched_at: NOW,
      last_test_at: NOW,
      last_test_error: null,
    });
  });

  it("an issuer cannot change while identities exist (409 issuer_has_links with the count); it can once they are gone, and the documents are cleared", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    expect(
      await save(w, { issuer: "https://other-idp.example/realm", enabled: false }),
    ).toMatchObject({
      ok: false,
      status: 409,
      body: { error: "issuer_has_links", count: 1 },
    });
    expect(w.s.runtime.sso.unlinkIdentity(identityRows(w)[0]?.id ?? "", w.actor)).toEqual({
      ok: true,
    });
    must(await save(w, { issuer: "https://other-idp.example/realm", enabled: false }));
    expect(w.s.runtime.sso.provider()).toMatchObject({
      discovery: null,
      jwks: null,
      discovered_at: null,
      jwks_fetched_at: null,
    });
  });

  it("a new ca_pem clears the documents of a provider that is off, and is tested (and re-fetched) on one that is on", async () => {
    const w = await ssoWorld({ provider: { enabled: false } });
    expect(w.s.runtime.sso.provider()?.discovery).toBeNull(); // never tested while off
    const ca = await createCa(w.s.instanceId);
    must(await save(w, { enabled: true }));
    expect(w.s.runtime.sso.provider()?.discovery).not.toBeNull();
    const seenBefore = w.idp.seen.length;
    must(await save(w, { ca_pem: ca.certPem }));
    expect(w.idp.seen.length).toBeGreaterThan(seenBefore); // tested with the new values
    expect(w.idp.seen.at(-1)?.ca).toBe(ca.certPem.trim());
    expect(w.s.runtime.sso.provider()?.discovery).not.toBeNull();
    must(await save(w, { enabled: false, ca_pem: null }));
    expect(w.s.runtime.sso.provider()).toMatchObject({ discovery: null, jwks: null, ca_pem: null });
  });

  it("a provider's requests carry its CA to fetch, and no other request does", async () => {
    const w = await ssoWorld({ provider: false });
    const ca = await createCa(w.s.instanceId);
    must(await save(w, { ...PROVIDER_BODY, ca_pem: ca.certPem }));
    const calls = w.idp.seen.filter(
      (r) => r.path.endsWith("/openid-configuration") || r.path.endsWith("/jwks"),
    );
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const c of calls) expect(c.ca).toBe(ca.certPem.trim());
  });

  describe("Test (contracts §120.4)", () => {
    it("answers ok with the issuer, the endpoints, the keys and the method, stores last_test_at, audits it, and says nothing of the secret", async () => {
      const w = await ssoWorld();
      w.s.clock.advance(1000);
      const res = await w.s.runtime.sso.testProvider(w.actor);
      expect(res).toMatchObject({
        ok: true,
        issuer: ISSUER,
        keys: 1,
        algs: ["RS256"],
        auth_method: "client_secret_basic",
      });
      expect(res).toHaveProperty("authorization_endpoint");
      expect(res).toHaveProperty("token_endpoint");
      expect(w.s.runtime.sso.provider()).toMatchObject({
        last_test_at: NOW + 1000,
        last_test_error: null,
      });
      expect(auditAll(w, "sso_provider_tested")[0]).toMatchObject({
        who: w.admin.person_id,
        detail: { ok: true },
      });
      expect(JSON.stringify(res)).not.toContain(CLIENT_SECRET);
      expect(w.idp.seen.some((r) => r.path.endsWith("/token"))).toBe(false); // no grant is tried
    });

    it("answers ok: false with a code and never a body, and keeps the code in last_test_error", async () => {
      const w = await ssoWorld();
      w.net(async () => new Response("<html>secret admin page</html>", { status: 500 }));
      const res = await w.s.runtime.sso.testProvider(w.actor);
      expect(res).toEqual({ ok: false, error: "discovery_http", http_status: 500 });
      expect(w.s.runtime.sso.provider()?.last_test_error).toBe("discovery_http");
      expect(JSON.stringify([res, auditAll(w)])).not.toContain("secret admin page");
      expect(auditAll(w, "sso_provider_tested")[0]?.detail).toEqual({
        ok: false,
        error: "discovery_http",
      });
    });

    it("404 provider_not_found without a provider", async () => {
      const w = await ssoWorld({ provider: false });
      expect(await w.s.runtime.sso.testProvider(w.actor)).toMatchObject({
        ok: false,
        status: 404,
        body: { error: "provider_not_found" },
      });
    });
  });
});

// ----- delete, restore, unlink ----------------------------------------------------------------

describe("deleting the provider, a restore and the administrators' unlink", () => {
  it("delete removes the identities and the flows in one go, audits their count and signs nobody out", async () => {
    const w = await ssoWorld();
    const token = sessionOf((await signInBy(w, tomClaims())).fin).token;
    await signInBy(w, { sub: "sub-vera", email: w.vera.email, email_verified: true });
    await startFlow(w);
    expect(identityRows(w)).toHaveLength(2);
    expect(w.s.runtime.sso.deleteProvider(w.actor)).toEqual({ ok: true });
    expect(w.s.runtime.sso.provider()).toBeNull();
    expect(identityRows(w)).toHaveLength(0);
    expect(flowRows(w)).toHaveLength(0);
    expect(auditAll(w, "sso_provider_deleted")[0]).toMatchObject({
      who: w.admin.person_id,
      detail: { identities: 2 },
    });
    expect((await call(w, "GET", "/api/session", undefined, { token })).status).toBe(200);
    expect(w.s.runtime.sso.deleteProvider(w.actor)).toMatchObject({
      ok: false,
      status: 404,
      body: { error: "provider_not_found" },
    });
    expect(w.s.runtime.sso.publicOptions()).toEqual({ sso: null, sso_required: false });
  });

  it("the administrators' unlink removes one identity, audits it by admin, and 404s an unknown one", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const id = identityRows(w)[0]?.id ?? "";
    expect(w.s.runtime.sso.unlinkIdentity("missing", w.actor)).toMatchObject({
      ok: false,
      status: 404,
      body: { error: "identity_not_found" },
    });
    expect(w.s.runtime.sso.unlinkIdentity(id, w.actor)).toEqual({ ok: true });
    expect(auditAll(w, "sso_unlinked")[0]).toMatchObject({
      who: w.admin.person_id,
      detail: { identity_id: id, person_id: w.tom.person_id, by: "admin" },
    });
    // the same sub without a verified address is refused afterwards
    const run = await signInBy(w, tomClaims({ email_verified: false }));
    expect(run.cb).toEqual({ ok: false, error: "not_linked" });
  });

  it("the overview lists the identities with the person's name and says whether an administrator has a password", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const view = w.s.runtime.sso.adminOverview();
    expect(view.identities).toEqual([
      expect.objectContaining({
        person_id: w.tom.person_id,
        person_name: "Tom Technician",
        email: "tom@plant.example",
        name: "Tom Technician",
        linked_by: "email",
      }),
    ]);
    expect(view.admin_has_password).toBe(true);
    expect(view).toHaveProperty("default_redirect_base");
  });

  it("a restore drops every flow and brings back the snapshot's provider and links", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const snapshot = w.s.runtime.snapshot();
    // after the snapshot: Tom is unlinked, Vera is linked, a flow is started, the provider is renamed
    w.s.runtime.sso.unlinkIdentity(identityRows(w)[0]?.id ?? "", w.actor);
    await signInBy(w, { sub: "sub-vera", email: w.vera.email, email_verified: true });
    const waiting = await startFlow(w);
    await save(w, { name: "Renamed after" });
    expect(flowRows(w).length).toBeGreaterThan(0);

    const res = await w.s.runtime.restore({ file: basename(snapshot.file), journal: false });
    expect("ok" in res).toBe(false);
    expect(flowRows(w)).toHaveLength(0);
    expect(identityRows(w).map((i) => i.subject)).toEqual(["sub-tom"]);
    expect(w.s.runtime.sso.provider()).toMatchObject({ name: "Plant SSO" });
    // the state of the dropped flow is as good as unknown
    const back = await authorizeAt(w, waiting.started, tomClaims());
    expect(await w.s.runtime.sso.callback({ code: back.code, state: back.state })).toEqual({
      ok: false,
      error: "expired",
    });
  });

  it("a restore drops the claims a link flow was waiting to finish with", async () => {
    const w = await ssoWorld();
    const snapshot = w.s.runtime.snapshot();
    const run = await linkBy(
      w,
      w.vera.person_id,
      { sub: "sub-v", email: "v@plant.example", email_verified: true },
      { finish: false },
    );
    expect(run.cb.ok).toBe(true);
    await w.s.runtime.restore({ file: basename(snapshot.file), journal: false });
    expect(identityRows(w)).toHaveLength(0);
    expect(
      await w.s.runtime.sso.finish({
        flow_id: run.started.flow_id,
        ticket: (run.cb as { ticket: string }).ticket,
        tab_secret: run.tab_secret,
        ip: IP,
      }),
    ).toMatchObject({
      ok: false,
      status: 403,
    });
  });
});

// ----- the secret scan ------------------------------------------------------------------------

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

describe("the secret scan (contracts §120.16 (1))", () => {
  it("after a sign-in and a refusal: no code, state, ticket, tab secret or token in any file, the audit, the log or the exports; the client secret only in the provider's row", async () => {
    const w = await ssoWorld();
    const ok = await signInBy(w, tomClaims());
    const session = sessionOf(ok.fin);
    // a refusal after the flow started, and a token the IdP issued that the server refused
    const refused = await viaIdp(w, tomClaims({ misbehave: "wrong_nonce", sub: "sub-bad" }));
    const wrongTab = await viaIdp(w, tomClaims({ sub: "sub-other", email: w.vera.email }));
    await finishOf(w, wrongTab, { tab_secret: "not-the-tab" });

    const answers = w.tokenAnswers.map((a) => JSON.parse(a) as Record<string, string>);
    const tokens = answers
      .flatMap((a) => [a.id_token, a.access_token, a.refresh_token])
      .filter((t): t is string => typeof t === "string");
    expect(tokens.length).toBeGreaterThanOrEqual(6);
    const never: string[] = [
      ...tokens,
      ok.tab_secret,
      refused.tab_secret,
      wrongTab.tab_secret,
      ...[ok, refused, wrongTab]
        .flatMap((r) => [r.back.code, r.back.state])
        .filter((s): s is string => Boolean(s)),
      ...[ok, wrongTab].map((r) => (r.cb as { ticket: string }).ticket),
    ];
    // the values the flow rows held until the callback took them
    const nonceOf = (s: SsoStarted) => new URL(s.authorize_url).searchParams.get("nonce") ?? "";
    const nonces = [ok.started, refused.started, wrongTab.started].map(nonceOf);

    w.s.runtime.snapshot();
    w.s.runtime.journal.exportNow();
    const files = filesUnder(w.s.dir);
    expect(files.some((f) => f.endsWith("audit.db"))).toBe(true);
    for (const f of files) {
      const bytes = readFileSync(f);
      for (const secret of never)
        expect(bytes.includes(Buffer.from(secret)), `${f} holds a value that is never stored`).toBe(
          false,
        );
      // the client secret lives in the provider's row: the database, its log and a snapshot, nowhere else
      const mayHoldSecret =
        /lkup\.db(-wal|-shm)?$/.test(f) || f.includes(`${join("backups", "snapshots")}`);
      if (!mayHoldSecret) {
        expect(bytes.includes(Buffer.from(CLIENT_SECRET)), `${f} holds the client secret`).toBe(
          false,
        );
      }
    }
    // positive control: the provider's row, as the snapshot carries it, holds the secret
    expect(
      files.some(
        (f) => f.includes("snapshots") && readFileSync(f).includes(Buffer.from(CLIENT_SECRET)),
      ),
    ).toBe(true);

    const everything = await w.admin.fetch("/api/export/everything.json");
    expect(everything.status).toBe(200);
    const texts = [
      await everything.text(),
      w.s.logs.join("\n"),
      JSON.stringify(auditAll(w)),
      JSON.stringify(w.s.runtime.listNodes()),
      JSON.stringify(w.s.runtime.listPeople()),
      JSON.stringify(w.s.runtime.listSessions()),
      JSON.stringify(w.s.runtime.sso.adminOverview()),
      JSON.stringify(w.s.runtime.sso.publicOptions()),
      JSON.stringify(w.s.runtime.sso.selfView(w.tom.person_id)),
    ];
    for (const path of [
      "/api/admin/audit?limit=1000",
      "/api/admin/nodes",
      "/api/admin/people",
      "/api/admin/sessions",
      "/api/admin/server",
    ]) {
      texts.push(await (await w.admin.fetch(path)).text());
    }
    for (const t of texts) {
      for (const secret of [...never, CLIENT_SECRET, session.token])
        expect(t).not.toContain(secret);
    }
    // the flow rows no longer hold a nonce, a verifier or a ticket
    const rows = JSON.stringify(flowRows(w));
    for (const nonce of nonces) expect(rows).not.toContain(nonce);
    for (const r of flowRows(w))
      expect(r).toMatchObject({ code_verifier: null, ticket_hash: null });
    // …and the secret is in the provider's row
    expect(
      w.s.runtime.db.get<{ client_secret: string }>("SELECT client_secret FROM sso_provider")
        ?.client_secret,
    ).toBe(CLIENT_SECRET);
  });
});

// ======================================================================================
// The route half (contracts §120.10, §120.11, §120.16): `sso-routes.ts` over HTTP
// ======================================================================================

const X = "01K00000000000000000000000";
const FRAGMENT_BASE = "/sign-in/sso#";
const WINDOW = 10 * 60 * 1000;

/** The routes the admin API of §120.11 has, as p8 lists them. */
const ADMIN_ROUTES: Array<[string, string]> = [
  ["GET", "/api/admin/sso"],
  ["PUT", "/api/admin/sso/provider"],
  ["POST", "/api/admin/sso/provider/test"],
  ["DELETE", "/api/admin/sso/provider"],
  ["DELETE", `/api/admin/sso/identities/${X}`],
];

/** `POST /api/sso/start` as the page sends it: the tab's binding, the node, the redirect origin as `Origin`. */
async function routeStart(
  w: SfWorld,
  over: {
    device?: Device;
    tab_secret?: string;
    ip?: string;
    origin?: string | null;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const device = over.device ?? (await newDevice());
  const tab_secret = over.tab_secret ?? randomToken();
  const origin = over.origin === undefined ? REDIRECT_BASE : over.origin;
  const answer = await call(
    w,
    "POST",
    "/api/sso/start",
    over.body ?? { node: device, tab_binding: ssoHash("tab", tab_secret), client: "web" },
    {
      ip: over.ip ?? IP,
      headers: { ...(origin === null ? {} : { Origin: origin }), ...over.headers },
    },
  );
  return { answer, device, tab_secret };
}

/** `GET /api/sso/callback` with what the IdP sent the browser back with. */
function routeCallback(
  w: SfWorld,
  back: Record<string, string | null>,
  opts: { ip?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(back)) if (value !== null) query.set(key, value);
  return call(w, "GET", `/api/sso/callback?${query}`, undefined, {
    ip: opts.ip ?? IP,
    headers: opts.headers,
  });
}

/** What follows `#` in a callback's `Location` (`ticket=…` or `error=<code>`), or the whole odd `Location`. */
function fragmentOf(a: Answer): string {
  const loc = a.headers.get("location") ?? "";
  return loc.startsWith(FRAGMENT_BASE) ? loc.slice(FRAGMENT_BASE.length) : `?${loc}`;
}
const errorOf = (a: Answer): string | null => new URLSearchParams(fragmentOf(a)).get("error");
const ticketOf = (a: Answer): string | null => new URLSearchParams(fragmentOf(a)).get("ticket");

/** start → the IdP → callback, all over HTTP. */
async function routeFlow(
  w: SsoWorld,
  identity: FakeIdentity,
  over: { device?: Device; ip?: string } = {},
) {
  const s = await routeStart(w, over);
  expect(s.answer.status).toBe(200);
  const started = s.answer.body as unknown as SsoStarted;
  const back = await authorizeAt(w, started, identity);
  const cb = await routeCallback(w, back, { ip: over.ip });
  return { ...s, started, back, cb, ticket: ticketOf(cb) };
}
type RouteRun = Awaited<ReturnType<typeof routeFlow>>;

const finishVia = (
  w: SfWorld,
  run: RouteRun,
  over: { flow_id?: string; ticket?: string | null; tab_secret?: string; ip?: string } = {},
) =>
  call(
    w,
    "POST",
    "/api/sso/finish",
    {
      flow_id: over.flow_id ?? run.started.flow_id,
      ticket: over.ticket === undefined ? run.ticket : over.ticket,
      tab_secret: over.tab_secret ?? run.tab_secret,
    },
    { ip: over.ip ?? IP },
  );

/** A password session of a person of the world (the token a page keeps). */
async function tokenOf(w: SfWorld, who: { email: string; password: string }): Promise<string> {
  const res = await signIn(w, who, await newDevice(), { ip: "10.9.9.9" });
  expect(res.status).toBe(200);
  return String(res.body.token);
}

const NO_SECRET_KEYS = ["client_secret", "discovery", "jwks"];

/** Claims of the world's people by number (an address links one person once): Tom, Vera, Mona, Nora. */
const claimsOf = (w: SfWorld, n: number): FakeIdentity => {
  const who = [w.tom, w.vera, w.mona, w.nora][n] as SfWorld["tom"];
  return { sub: `sub-${n}`, email: who.email, email_verified: true, name: who.name };
};

describe("GET /api/sign-in/options (contracts §120.10)", () => {
  it("a plant that has SSO off answers as it always did; on, the name, the redirect origin and the app flag; required only while on", async () => {
    const w = await ssoWorld({ provider: false });
    const off = await call(w, "GET", "/api/sign-in/options");
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ reset_by_email: true });
    expect(off.headers.get("cache-control")).toBe("no-store");

    expect((await save(w, { ...PROVIDER_BODY, enabled: false })).ok).toBe(true);
    expect((await call(w, "GET", "/api/sign-in/options")).body).toEqual({ reset_by_email: true });

    expect((await save(w, { enabled: true })).ok).toBe(true);
    expect((await call(w, "GET", "/api/sign-in/options")).body).toEqual({
      reset_by_email: true,
      sso: { name: "Plant SSO", redirect_origin: REDIRECT_BASE, app: false },
      sso_required: false,
    });
    expect((await save(w, { app_enabled: true, required: true })).ok).toBe(true);
    expect((await call(w, "GET", "/api/sign-in/options")).body).toEqual({
      reset_by_email: true,
      sso: { name: "Plant SSO", redirect_origin: REDIRECT_BASE, app: true },
      sso_required: true,
    });
    // no session and no version gate, and no secret in it
    const old = await call(w, "GET", "/api/sign-in/options", undefined, {
      headers: { "X-Lkup-Client": "0.1.0" },
    });
    expect(old.status).toBe(200);
    expect(JSON.stringify(old.body)).not.toContain(CLIENT_SECRET);
    // switching it off again drops the keys
    expect((await save(w, { required: false, enabled: false })).ok).toBe(true);
    expect((await call(w, "GET", "/api/sign-in/options")).body).toEqual({ reset_by_email: true });
  });
});

describe("POST /api/sso/start over HTTP (contracts §120.10)", () => {
  it("answers 200 { flow_id, authorize_url, expires_at } with no-store, for the redirect origin", async () => {
    const w = await ssoWorld();
    const { answer } = await routeStart(w);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(answer.body).sort()).toEqual(["authorize_url", "expires_at", "flow_id"]);
    expect(String(answer.body.authorize_url)).toContain(`${ISSUER}/authorize`);
    expect(answer.body.expires_at).toBe(w.s.clock.now() + SSO_FLOW_TTL_MS);
    expect(flowRows(w)).toHaveLength(1);
    expect(flowRows(w)[0]).toMatchObject({ id: answer.body.flow_id, ip: IP, status: "started" });
  });

  it("404 sso_off without a provider and with it turned off", async () => {
    const none = await ssoWorld({ provider: false });
    const a = await routeStart(none);
    expect(a.answer).toMatchObject({ status: 404, body: { error: "sso_off" } });
    expect(a.answer.headers.get("cache-control")).toBe("no-store");
    const off = await ssoWorld();
    expect((await save(off, { enabled: false })).ok).toBe(true);
    expect((await routeStart(off)).answer).toMatchObject({
      status: 404,
      body: { error: "sso_off" },
    });
  });

  it("409 sso_wrong_origin names the origin to use, for another origin and for none", async () => {
    const w = await ssoWorld();
    for (const origin of ["https://other.example:8434", "http://cmms.plant.example:8434", null]) {
      const { answer } = await routeStart(w, { origin });
      expect(answer.status).toBe(409);
      expect(answer.body).toEqual({ error: "sso_wrong_origin", redirect_origin: REDIRECT_BASE });
    }
    expect(flowRows(w)).toHaveLength(0);
  });

  it("400 invalid for a body that is not an object, a missing or malformed node, binding or client", async () => {
    const w = await ssoWorld();
    const node = await newDevice();
    const binding = ssoHash("tab", "x");
    const bodies: unknown[] = [
      "not json at all",
      [],
      5,
      {},
      { node, tab_binding: binding },
      { node, tab_binding: binding, client: "tv" },
      { node: "x", tab_binding: binding, client: "web" },
      { node: { node_id: "nope" }, tab_binding: binding, client: "web" },
      { node, tab_binding: "short", client: "web" },
      { node, tab_binding: 5, client: "web" },
    ];
    for (const body of bodies) {
      const a = await call(w, "POST", "/api/sso/start", body, {
        ip: IP,
        headers: { Origin: REDIRECT_BASE },
      }).catch(() => null);
      expect(a).not.toBeNull();
      // a body that is not JSON is sent as the JSON string of it, which is not an object either
      expect(a, JSON.stringify(body)).toMatchObject({ status: 400, body: { error: "invalid" } });
    }
    const raw = await w.app.request("/api/sso/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: REDIRECT_BASE, "x-test-ip": IP },
      body: "{not json",
    });
    expect(raw.status).toBe(400);
    expect(await raw.json()).toEqual({ error: "invalid" });
    expect(flowRows(w)).toHaveLength(0);
  });

  it("the node gate's own 403 for a revoked node, and 409 app_off for the app client", async () => {
    const w = await ssoWorld();
    const device = (await signInBy(w, tomClaims())).device;
    expect(w.s.runtime.revokeNode(device.node_id)).toBe(true);
    const gated = await routeStart(w, { device });
    expect(gated.answer).toMatchObject({ status: 403, body: { error: "node_revoked" } });
    const app = await routeStart(w, {
      origin: null,
      body: { node: await newDevice(), tab_binding: ssoHash("tab", "x"), client: "app" },
    });
    expect(app.answer).toMatchObject({ status: 409, body: { error: "app_off" } });
  });

  it("503 busy at the cap of started flows", async () => {
    const w = await ssoWorld();
    const provider = w.s.runtime.sso.provider();
    const db = w.s.runtime.db;
    db.transaction(() => {
      for (let i = 0; i < SSO_FLOWS_LIVE_MAX; i++) {
        db.run(
          `INSERT INTO sso_flow (id, provider_id, issuer, purpose, client, redirect_uri, state_hash, nonce, tab_binding, status, created_at, expires_at)
           VALUES ($id, $p, $iss, 'sign_in', 'web', 'https://x/', $h, 'n', 't', 'started', $c, $e)`,
          {
            id: `f${i}`,
            p: provider?.id ?? "",
            iss: ISSUER,
            h: `h${i}`,
            c: w.s.clock.now(),
            e: w.s.clock.now() + 60_000,
          },
        );
      }
    });
    const { answer } = await routeStart(w);
    expect(answer).toMatchObject({ status: 503, body: { error: "busy" } });
  });

  it("the client version gate refuses an old client with 426 before anything else; the callback has no gate", async () => {
    const w = await ssoWorld();
    const old = { "X-Lkup-Client": "0.1.0" };
    const start = await routeStart(w, { headers: old });
    expect(start.answer.status).toBe(426);
    expect(start.answer.body).toMatchObject({ error: "client_too_old" });
    const fin = await call(w, "POST", "/api/sso/finish", {}, { ip: IP, headers: old });
    expect(fin.status).toBe(426);
    const link = await call(w, "POST", "/api/sso/link/start", {}, { headers: old });
    expect(link.status).toBe(426);
    expect(flowRows(w)).toHaveLength(0);
    const cb = await routeCallback(w, { state: "x" }, { headers: old });
    expect(cb.status).toBe(303);
  });
});

describe("GET /api/sso/callback over HTTP (contracts §120.2 step 4, §120.10, §120.16 (4))", () => {
  it("303 to /sign-in/sso#ticket=… with no-store and no-referrer, and no body", async () => {
    const w = await ssoWorld();
    const run = await routeFlow(w, tomClaims());
    expect(run.cb.status).toBe(303);
    expect(run.cb.headers.get("cache-control")).toBe("no-store");
    expect(run.cb.headers.get("referrer-policy")).toBe("no-referrer");
    const location = run.cb.headers.get("location") ?? "";
    expect(location).toMatch(/^\/sign-in\/sso#ticket=[A-Za-z0-9_-]{43}$/);
    expect(run.cb.body).toEqual({});
    expect(flowRows(w)[0]).toMatchObject({ status: "returned", code_verifier: null });
  });

  it("every refusal is a 303 to #error=<code> with the same headers: unknown state, used state, deny, an IdP error, iss", async () => {
    const w = await ssoWorld();
    const check = (a: Answer, code: string) => {
      expect(a.status).toBe(303);
      expect(a.headers.get("location")).toBe(`${FRAGMENT_BASE}error=${code}`);
      expect(a.headers.get("cache-control")).toBe("no-store");
      expect(a.headers.get("referrer-policy")).toBe("no-referrer");
    };
    check(await routeCallback(w, { state: "unknown", code: "c" }), "expired");
    check(await routeCallback(w, {}), "expired");
    check(await call(w, "GET", "/api/sso/callback"), "expired");
    // a state works once
    const first = await routeFlow(w, tomClaims());
    expect(ticketOf(first.cb)).not.toBeNull();
    check(await routeCallback(w, first.back), "expired");
    // the IdP's deny, and any other error, by code
    const denied = await routeStart(w);
    const deny = await authorizeAt(
      w,
      denied.answer.body as unknown as SsoStarted,
      tomClaims({ misbehave: "deny" }),
    );
    check(await routeCallback(w, deny), "cancelled");
    const other = await routeStart(w);
    const q = new URL((other.answer.body as { authorize_url: string }).authorize_url).searchParams;
    check(await routeCallback(w, { error: "server_error", state: q.get("state") }), "idp_error");
    // a foreign iss
    const iss = await routeStart(w);
    const back = await authorizeAt(w, iss.answer.body as unknown as SsoStarted, tomClaims());
    check(await routeCallback(w, { ...back, iss: "https://evil.example" }), "token_invalid");
  });

  it("the Location is one fixed relative path: nothing of the request is echoed, no return parameter is read", async () => {
    const w = await ssoWorld();
    for (const query of [
      "state=x&return_to=https://evil.example/",
      "state=x&next=//evil.example&redirect=https://evil.example&url=https://evil.example",
      "error=access_denied&state=x&error_description=%3Cscript%3E&error_uri=https://evil.example",
      "state=https://evil.example/&code=https://evil.example/",
    ]) {
      const a = await call(w, "GET", `/api/sso/callback?${query}`, undefined, { ip: IP });
      expect(a.status).toBe(303);
      expect(a.headers.get("location")).toBe(`${FRAGMENT_BASE}error=expired`);
    }
    const flow = await routeStart(w);
    const q = new URL((flow.answer.body as { authorize_url: string }).authorize_url).searchParams;
    const denied = await call(
      w,
      "GET",
      `/api/sso/callback?error=access_denied&state=${q.get("state")}&return_to=https://evil.example`,
      undefined,
      { ip: IP },
    );
    expect(denied.headers.get("location")).toBe(`${FRAGMENT_BASE}error=cancelled`);
  });

  it("while a restore runs it is #error=unavailable, never a 503", async () => {
    const w = await ssoWorld();
    w.s.runtime.restoring = true;
    const a = await routeCallback(w, { state: "x", code: "y" });
    expect(a.status).toBe(303);
    expect(a.headers.get("location")).toBe(`${FRAGMENT_BASE}error=unavailable`);
    expect(a.headers.get("cache-control")).toBe("no-store");
    expect(a.headers.get("referrer-policy")).toBe("no-referrer");
    w.s.runtime.restoring = false;
    expect((await routeCallback(w, { state: "x" })).headers.get("location")).toBe(
      `${FRAGMENT_BASE}error=expired`,
    );
  });
});

describe("the web flow over HTTP, and POST /api/sso/finish (contracts §120.2, §120.10)", () => {
  it("start → the IdP → callback → finish: the /api/pair body, /api/session names the person, sign_in { method: sso } with the address", async () => {
    const w = await ssoWorld();
    const run = await routeFlow(w, tomClaims());
    expect(run.ticket).not.toBeNull();
    const fin = await finishVia(w, run);
    expect(fin.status).toBe(200);
    expect(fin.headers.get("cache-control")).toBe("no-store");
    expect(fin.body).toMatchObject({
      person_id: w.tom.person_id,
      role: "technician",
      node_id: run.device.node_id,
      instance_id: w.s.instanceId,
      epoch: w.s.runtime.epoch,
      fingerprint: FINGERPRINT,
      offline_limit_s: expect.any(Number),
    });
    expect(Array.isArray(fin.body.site_ids)).toBe(true);
    expect(typeof fin.body.token).toBe("string");
    const me = await call(w, "GET", "/api/session", undefined, { token: String(fin.body.token) });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ person_id: w.tom.person_id });
    expect(w.s.runtime.listNodes().some((n) => n.node_id === run.device.node_id)).toBe(true);
    expect(auditAll(w, "sign_in")[0]).toMatchObject({
      who: w.tom.person_id,
      node: run.device.node_id,
      ip: IP,
      detail: { method: "sso", linked_by: "email" },
    });
  });

  it("one refusal code whichever check failed: a wrong tab secret, a wrong ticket, an unknown flow and a spent flow answer the same 403 sso_refused", async () => {
    const w = await ssoWorld();
    const wrongTab = await routeFlow(w, claimsOf(w, 0));
    const a = await finishVia(w, wrongTab, { tab_secret: "not-the-tab" });
    const wrongTicket = await routeFlow(w, claimsOf(w, 1));
    const b = await finishVia(w, wrongTicket, { ticket: "x".repeat(43) });
    const unknown = await routeFlow(w, claimsOf(w, 2));
    const c = await finishVia(w, unknown, { flow_id: "no-such-flow" });
    const spent = await routeFlow(w, claimsOf(w, 3));
    expect((await finishVia(w, spent)).status).toBe(200);
    const d = await finishVia(w, spent);
    for (const answer of [a, b, c, d]) {
      expect(answer.status).toBe(403);
      expect(answer.body).toEqual({ error: "sso_refused" });
    }
    // the right secret after a wrong one is refused too: the flow failed
    expect((await finishVia(w, wrongTab)).body).toEqual({ error: "sso_refused" });
    expect(flowRows(w).find((f) => f.id === wrongTab.started.flow_id)).toMatchObject({
      status: "failed",
    });
  });

  it("an expired ticket is refused, and a body that is not three strings is 400 invalid", async () => {
    const w = await ssoWorld();
    const run = await routeFlow(w, tomClaims());
    w.s.clock.advance(SSO_TICKET_TTL_MS + 1000);
    expect((await finishVia(w, run)).body).toEqual({ error: "sso_refused" });
    for (const body of [
      {},
      { flow_id: 1, ticket: "t", tab_secret: "s" },
      { flow_id: "f", ticket: null, tab_secret: "s" },
      [],
    ]) {
      const a = await call(w, "POST", "/api/sso/finish", body, { ip: IP });
      expect(a, JSON.stringify(body)).toMatchObject({ status: 400, body: { error: "invalid" } });
    }
    const raw = await w.app.request("/api/sso/finish", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-ip": IP },
      body: "{broken",
    });
    expect(raw.status).toBe(400);
    expect(raw.headers.get("cache-control")).toBe("no-store");
  });

  it("the gate's 403 for a node revoked between start and finish, and 403 no_access for a person removed in the minute", async () => {
    const w = await ssoWorld();
    const device = (await signInBy(w, tomClaims())).device;
    const revoked = await routeFlow(w, tomClaims(), { device });
    expect(w.s.runtime.revokeNode(device.node_id)).toBe(true);
    expect(await finishVia(w, revoked)).toMatchObject({
      status: 403,
      body: { error: "node_revoked" },
    });
    const gone = await routeFlow(w, tomClaims());
    await remove(w, w.tom.person_id);
    expect(await finishVia(w, gone)).toMatchObject({ status: 403, body: { error: "no_access" } });
  });

  it("a link flow finishes with 200 { linked: true } and the person's own routes show and drop the link", async () => {
    const w = await ssoWorld();
    const token = await tokenOf(w, w.vera);
    const none = await call(w, "GET", "/api/session/sso", undefined, { token });
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ provider: { name: "Plant SSO" }, identity: null });
    expect(none.headers.get("cache-control")).toBe("no-store");

    const tab_secret = randomToken();
    // §120.8 (owner 2026-10-04): the start carries the person's own password
    const start = await call(
      w,
      "POST",
      "/api/sso/link/start",
      { tab_binding: ssoHash("tab", tab_secret), password: w.vera.password },
      { token, ip: IP, headers: { Origin: REDIRECT_BASE } },
    );
    expect(start.status).toBe(200);
    expect(Object.keys(start.body).sort()).toEqual(["authorize_url", "expires_at", "flow_id"]);
    const started = start.body as unknown as SsoStarted;
    const back = await authorizeAt(w, started, {
      sub: "sub-vera",
      email: "someone@elsewhere.example",
      email_verified: true,
    });
    const cb = await routeCallback(w, back);
    const ticket = ticketOf(cb);
    expect(ticket).not.toBeNull();
    // a link writes nothing before the finish
    expect(identityRows(w)).toHaveLength(0);
    const fin = await call(
      w,
      "POST",
      "/api/sso/finish",
      { flow_id: started.flow_id, ticket, tab_secret },
      { ip: IP },
    );
    expect(fin).toMatchObject({ status: 200, body: { linked: true } });
    expect(Object.keys(fin.body)).toEqual(["linked"]);

    const mine = await call(w, "GET", "/api/session/sso", undefined, { token });
    expect(mine.body).toMatchObject({
      provider: { name: "Plant SSO" },
      identity: { email: "someone@elsewhere.example", linked_by: "self" },
    });
    expect(Object.keys((mine.body.identity ?? {}) as object).sort()).toEqual([
      "email",
      "linked_at",
      "linked_by",
    ]);
    const again = await call(
      w,
      "POST",
      "/api/sso/link/start",
      { tab_binding: ssoHash("tab", "x") },
      { token, ip: IP, headers: { Origin: REDIRECT_BASE } },
    );
    expect(again).toMatchObject({ status: 409, body: { error: "already_linked" } });

    const drop = await call(w, "DELETE", "/api/session/sso", undefined, { token });
    expect(drop.status).toBe(204);
    expect(drop.headers.get("cache-control")).toBe("no-store");
    expect(auditAll(w, "sso_unlinked")[0]).toMatchObject({
      who: w.vera.person_id,
      detail: { by: "self", person_id: w.vera.person_id },
    });
    const gone = await call(w, "DELETE", "/api/session/sso", undefined, { token });
    expect(gone).toMatchObject({ status: 404, body: { error: "not_linked" } });
    expect((await call(w, "GET", "/api/session/sso", undefined, { token })).body).toEqual({
      provider: { name: "Plant SSO" },
      identity: null,
    });
  });

  it("the session routes need a session (401), refuse another origin for a link (409) and a malformed body (400)", async () => {
    const w = await ssoWorld();
    const token = await tokenOf(w, w.vera);
    for (const [method, path] of [
      ["POST", "/api/sso/link/start"],
      ["GET", "/api/session/sso"],
      ["DELETE", "/api/session/sso"],
    ] as const) {
      const anon = await call(w, method, path, method === "POST" ? {} : undefined, { ip: IP });
      expect(anon.status, `${method} ${path} without a session`).toBe(401);
    }
    const wrongOrigin = await call(
      w,
      "POST",
      "/api/sso/link/start",
      { tab_binding: ssoHash("tab", "x") },
      { token, ip: IP, headers: { Origin: "https://other.example" } },
    );
    expect(wrongOrigin).toMatchObject({
      status: 409,
      body: { error: "sso_wrong_origin", redirect_origin: REDIRECT_BASE },
    });
    for (const body of [{}, { tab_binding: "short" }, []]) {
      const a = await call(w, "POST", "/api/sso/link/start", body, {
        token,
        ip: IP,
        headers: { Origin: REDIRECT_BASE },
      });
      expect(a, JSON.stringify(body)).toMatchObject({ status: 400, body: { error: "invalid" } });
    }
    expect(flowRows(w)).toHaveLength(0);
  });

  it("a station session cannot start a link: 403 forbidden, and no flow is made", async () => {
    const sw = await stationWorld();
    try {
      const pin = await pinSignIn(sw, sw.ann, "1234");
      expect(pin.status).toBe(200);
      const res = await sw.s.app.request("/api/sso/link/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${String(pin.body.token)}`,
          Origin: REDIRECT_BASE,
        },
        body: JSON.stringify({ tab_binding: ssoHash("tab", "x") }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
      expect(sw.s.runtime.db.all("SELECT * FROM sso_flow")).toHaveLength(0);
    } finally {
      for (const s of stationServers.splice(0)) s.destroy();
    }
  });

  it("review N3: a station session cannot read or remove a link either: GET and DELETE /api/session/sso are 403 forbidden", async () => {
    const sw = await stationWorld();
    try {
      const pin = await pinSignIn(sw, sw.ann, "1234");
      expect(pin.status).toBe(200);
      for (const method of ["GET", "DELETE"]) {
        const res = await sw.s.app.request("/api/session/sso", {
          method,
          headers: { Authorization: `Bearer ${String(pin.body.token)}` },
        });
        expect(res.status, method).toBe(403);
        expect(await res.json(), method).toEqual({ error: "forbidden" });
      }
    } finally {
      for (const s of stationServers.splice(0)) s.destroy();
    }
  });
});

describe("the limits per address, with Retry-After (contracts §120.10, §120.16 (10))", () => {
  const rateRows = (w: SfWorld) => auditAll(w, "sso_rate_limited");

  it("start: every request counts, 20 per 10 minutes; the 21st is 429 with Retry-After, one audit row however many are turned away, another address and the next window are free", async () => {
    const w = await ssoWorld();
    // refused requests count too: 20 bodies that are no object use the allowance up
    for (let i = 0; i < 20; i++) {
      const a = await call(w, "POST", "/api/sso/start", [], { ip: IP });
      expect(a.status).toBe(400);
    }
    const blocked = await routeStart(w);
    expect(blocked.answer.status).toBe(429);
    expect(blocked.answer.body).toEqual({ error: "too_many_attempts", retry_after_s: 600 });
    expect(blocked.answer.headers.get("retry-after")).toBe("600");
    expect(blocked.answer.headers.get("cache-control")).toBe("no-store");
    for (let i = 0; i < 5; i++) expect((await routeStart(w)).answer.status).toBe(429);
    expect(flowRows(w)).toHaveLength(0);
    expect(rateRows(w)).toHaveLength(1);
    expect(rateRows(w)[0]).toMatchObject({ ip: IP, detail: { route: "start" } });
    expect(Object.keys((rateRows(w)[0]?.detail ?? {}) as object)).toEqual(["route"]);
    // another address is not blocked
    expect((await routeStart(w, { ip: "10.0.0.6" })).answer.status).toBe(200);
    // the wait shrinks, and the window frees the address
    w.s.clock.advance(WINDOW - 60_000);
    expect((await routeStart(w)).answer.headers.get("retry-after")).toBe("60");
    w.s.clock.advance(60_000);
    expect((await routeStart(w)).answer.status).toBe(200);
    // …and a second block in a later window is a second row
    for (let i = 0; i < 25; i++) await routeStart(w);
    expect(rateRows(w)).toHaveLength(2);
  });

  /** A flow of its own that the IdP's deny turns into `cancelled`: one counted failure of the callback. */
  const deniedReturn = async (w: SsoWorld, startIp: string, callbackIp = IP) => {
    const s = await routeStart(w, { ip: startIp });
    expect(s.answer.status).toBe(200);
    const back = await authorizeAt(
      w,
      s.answer.body as unknown as SsoStarted,
      tomClaims({ misbehave: "deny" }),
    );
    return routeCallback(w, back, { ip: callbackIp });
  };

  it("callback: 30 failed returns of real flows per 10 minutes; the 31st is #error=rate_limited with Retry-After, one audit row; a good return is not counted", async () => {
    const w = await ssoWorld();
    const good = await routeFlow(w, tomClaims());
    expect(ticketOf(good.cb)).not.toBeNull();
    for (let i = 0; i < 30; i++) {
      expect(errorOf(await deniedReturn(w, `10.7.0.${i}`))).toBe("cancelled");
    }
    const limited = await routeCallback(w, { state: "again" });
    expect(limited.status).toBe(303);
    expect(limited.headers.get("location")).toBe(`${FRAGMENT_BASE}error=rate_limited`);
    expect(limited.headers.get("retry-after")).toBe("600");
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect(limited.headers.get("referrer-policy")).toBe("no-referrer");
    for (let i = 0; i < 4; i++) {
      expect(errorOf(await routeCallback(w, { state: "again" }))).toBe("rate_limited");
    }
    expect(rateRows(w)).toHaveLength(1);
    expect(rateRows(w)[0]).toMatchObject({ ip: IP, detail: { route: "callback" } });
    // another address is not limited; the window frees this one
    expect(
      errorOf(await call(w, "GET", "/api/sso/callback?state=x", undefined, { ip: "10.0.0.7" })),
    ).toBe("expired");
    w.s.clock.advance(WINDOW + 1000);
    expect(errorOf(await routeCallback(w, { state: "later" }))).toBe("expired");
  });

  it("review R5: a state of no flow is not counted (one host cannot lock out its address), and a legitimate return still gets its ticket; an unknown address has no key at all", async () => {
    const w = await ssoWorld();
    // 40 callbacks of a state nobody holds: the same 303 as ever, never rate_limited
    for (let i = 0; i < 40; i++) {
      expect(errorOf(await routeCallback(w, { state: `junk${i}` }))).toBe("expired");
    }
    expect(rateRows(w)).toHaveLength(0);
    const good = await routeFlow(w, tomClaims());
    expect(ticketOf(good.cb)).not.toBeNull();
    // no peer address: no shared «unknown» key either
    for (let i = 0; i < 40; i++) {
      const a = await call(w, "GET", `/api/sso/callback?state=j${i}`);
      expect(errorOf(a)).toBe("expired");
    }
    const noIp = await call(w, "GET", "/api/sso/callback?state=z&code=x");
    expect(errorOf(noIp)).toBe("expired");
    // starts and refused finishes of an unknown address are not counted or blocked
    for (let i = 0; i < 25; i++) {
      expect((await call(w, "POST", "/api/sso/start", [])).status).toBe(400);
    }
    for (let i = 0; i < 12; i++) {
      const a = await call(w, "POST", "/api/sso/finish", {
        flow_id: "x",
        ticket: "y",
        tab_secret: "z",
      });
      expect(a.status).toBe(403);
    }
    expect(rateRows(w)).toHaveLength(0);
  });

  it("finish: 10 refused per 10 minutes; the 11th is 429 with Retry-After and one audit row; a good finish is not counted", async () => {
    const w = await ssoWorld();
    const runs: RouteRun[] = [];
    for (let i = 0; i < 3; i++) runs.push(await routeFlow(w, claimsOf(w, i)));
    const ok = runs[0] as RouteRun;
    for (let i = 0; i < 9; i++) {
      expect((await finishVia(w, runs[1] as RouteRun, { tab_secret: "wrong" })).status).toBe(403);
    }
    expect((await finishVia(w, ok)).status).toBe(200);
    // the tenth refusal is still answered (the success did not count), the eleventh is turned away
    expect((await finishVia(w, runs[2] as RouteRun, { tab_secret: "wrong" })).status).toBe(403);
    const blocked = await finishVia(w, runs[2] as RouteRun);
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ error: "too_many_attempts", retry_after_s: 600 });
    expect(blocked.headers.get("retry-after")).toBe("600");
    await finishVia(w, runs[2] as RouteRun);
    expect(rateRows(w)).toHaveLength(1);
    expect(rateRows(w)[0]).toMatchObject({ ip: IP, detail: { route: "finish" } });
    w.s.clock.advance(WINDOW + 1000);
    expect((await finishVia(w, runs[2] as RouteRun)).status).toBe(403); // answered again (the flow is long failed)
  });

  it("link start: 20 per 10 minutes per address; the 21st is 429 with Retry-After and one audit row", async () => {
    const w = await ssoWorld();
    const token = await tokenOf(w, w.vera);
    // a body that is no object is refused (400) and counted: the per-address cap of live flows is not what is tried here
    const link = () =>
      call(w, "POST", "/api/sso/link/start", [], {
        token,
        ip: IP,
        headers: { Origin: REDIRECT_BASE },
      });
    for (let i = 0; i < 20; i++) expect((await link()).status).toBe(400);
    const blocked = await link();
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ error: "too_many_attempts", retry_after_s: 600 });
    expect(blocked.headers.get("retry-after")).toBe("600");
    await link();
    expect(rateRows(w)).toHaveLength(1);
    expect(rateRows(w)[0]).toMatchObject({ ip: IP, detail: { route: "link_start" } });
  });

  it("review R6: one address holds at most SSO_FLOWS_PER_IP_MAX live flows (503 busy, like the global cap); another address, an unknown one and the end of the flows are free", async () => {
    const w = await ssoWorld();
    const live = () => flowRows(w).filter((f) => f.status === "started").length;
    for (let i = 0; i < SSO_FLOWS_PER_IP_MAX; i++) {
      expect((await routeStart(w)).answer.status).toBe(200);
    }
    const busy = await routeStart(w);
    expect(busy.answer).toMatchObject({ status: 503, body: { error: "busy" } });
    expect(live()).toBe(SSO_FLOWS_PER_IP_MAX);
    // the cap is per address: the others still start
    expect((await routeStart(w, { ip: "10.2.0.1" })).answer.status).toBe(200);
    // …and so does a request whose address is not known (no key)
    const noIp = await call(
      w,
      "POST",
      "/api/sso/start",
      { node: await newDevice(), tab_binding: ssoHash("tab", "x"), client: "web" },
      { headers: { Origin: REDIRECT_BASE } },
    );
    expect(noIp.status).toBe(200);
    // a flow that ends frees its place; so does time
    w.s.clock.advance(WINDOW + 1000);
    expect((await routeStart(w)).answer.status).toBe(200);
  });
});

describe("restoring (contracts §120.10, §120.11)", () => {
  it("503 restoring on every route but the callback, public, session and admin", async () => {
    const w = await ssoWorld();
    const token = w.admin.token;
    w.s.runtime.restoring = true;
    const routes: Array<[string, string, unknown]> = [
      ["GET", "/api/sign-in/options", undefined],
      ["POST", "/api/sso/start", {}],
      ["POST", "/api/sso/finish", {}],
      ["POST", "/api/sso/app-callback", {}],
      ["POST", "/api/sso/link/start", {}],
      ["GET", "/api/session/sso", undefined],
      ["DELETE", "/api/session/sso", undefined],
      ...ADMIN_ROUTES.map(([m, p]): [string, string, unknown] => [m, p, {}]),
    ];
    for (const [method, path, body] of routes) {
      for (const bearer of [undefined, token]) {
        const a = await call(w, method, path, method === "GET" ? undefined : body, {
          token: bearer,
          ip: IP,
        });
        expect(a.status, `${method} ${path}`).toBe(503);
        expect(a.body).toEqual({ error: "restoring" });
      }
    }
    expect((await routeCallback(w, { state: "x" })).status).toBe(303);
    w.s.runtime.restoring = false;
    expect((await call(w, "GET", "/api/admin/sso", undefined, { token })).status).toBe(200);
  });
});

describe("the admin routes (contracts §120.11)", () => {
  const adminCall = (
    w: SfWorld,
    method: string,
    path: string,
    body?: unknown,
    over: { token?: string; headers?: Record<string, string> } = {},
  ) =>
    call(w, method, path, method === "GET" ? undefined : body, {
      token: over.token ?? w.admin.token,
      ip: IP,
      headers: over.headers,
    });

  it("only administrators: a manager is 403 forbidden on every route, a caller without a session 401, and nothing changes", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const manager = await tokenOf(w, w.mona);
    const before = JSON.stringify([
      w.s.runtime.sso.provider(),
      identityRows(w),
      auditAll(w).length,
    ]);
    for (const [method, path] of ADMIN_ROUTES) {
      const refused = await adminCall(w, method, path, {}, { token: manager });
      expect(refused.status, `${method} ${path} as a manager`).toBe(403);
      expect(refused.body).toEqual({ error: "forbidden" });
      const anon = await call(w, method, path, method === "GET" ? undefined : {}, { ip: IP });
      expect(anon.status, `${method} ${path} without a session`).toBe(401);
    }
    expect(JSON.stringify([w.s.runtime.sso.provider(), identityRows(w), auditAll(w).length])).toBe(
      before,
    );
  });

  it("the version gate refuses an old client (426) before the session is read", async () => {
    const w = await ssoWorld();
    for (const [method, path] of ADMIN_ROUTES) {
      const a = await adminCall(w, method, path, {}, { headers: { "X-Lkup-Client": "0.1.0" } });
      expect(a.status, `${method} ${path}`).toBe(426);
    }
  });

  it("GET /api/admin/sso: the provider's view without the secret or the documents, the people linked, the default address, whether an administrator has a password", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const a = await adminCall(w, "GET", "/api/admin/sso");
    expect(a.status).toBe(200);
    expect(a.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(a.body).sort()).toEqual([
      "admin_has_password",
      "default_redirect_base",
      "identities",
      "provider",
    ]);
    const provider = a.body.provider as Record<string, unknown>;
    for (const key of NO_SECRET_KEYS) expect(provider).not.toHaveProperty(key);
    expect(provider).toMatchObject({
      name: "Plant SSO",
      issuer: ISSUER,
      client_id: CLIENT_ID,
      secret_hint: CLIENT_SECRET.slice(-4),
      redirect_uri: `${REDIRECT_BASE}/api/sso/callback`,
      app_redirect_uri: "https://qr.linekeeper.net/sso/callback",
      redirect_base_in_certificate: false,
      enabled: true,
    });
    expect(JSON.stringify(a.body)).not.toContain(CLIENT_SECRET);
    expect(a.body.identities).toEqual([
      {
        id: expect.any(String),
        person_id: w.tom.person_id,
        person_name: "Tom Technician",
        email: "tom@plant.example",
        name: "Tom Technician",
        linked_by: "email",
        linked_at: expect.any(Number),
        last_sign_in_at: expect.any(Number),
      },
    ]);
    expect(a.body.admin_has_password).toBe(true);
    const none = await ssoWorld({ provider: false });
    expect((await adminCall(none, "GET", "/api/admin/sso")).body).toMatchObject({
      provider: null,
      identities: [],
    });
  });

  it("the certificate's names reach the view (redirect_base_in_certificate) and the issuer check refuses the server's own listener", async () => {
    const w = await ssoWorld();
    const app = createApp({
      version: "0.1.0-test",
      schemaVersion: 1,
      instanceId: w.s.instanceId,
      epoch: () => w.s.runtime.epoch,
      fingerprint: FINGERPRINT,
      mode: "authority",
      web: null,
      sync: w.s.runtime,
      sseKeepAliveMs: 50,
      clientIp: (c) => c.req.header("x-test-ip") ?? null,
      serverInfo: {
        dataDir: w.s.dir,
        san: [
          { type: "dns", value: "cmms.plant.example" },
          { type: "ip", value: "192.168.1.20" },
        ],
        port: 8434,
        host: "0.0.0.0",
      },
    });
    const on = { ...w, app };
    const view = await adminCall(on, "GET", "/api/admin/sso");
    expect(view.body.provider).toMatchObject({ redirect_base_in_certificate: true });
    expect(
      (
        await adminCall(on, "PUT", "/api/admin/sso/provider", {
          redirect_base: "https://other.example:8434",
        })
      ).body,
    ).toMatchObject({ provider: { redirect_base_in_certificate: false } });
    // the server's own address is no issuer (the self listener is wired from serverInfo)
    const own = await adminCall(on, "PUT", "/api/admin/sso/provider", {
      issuer: "https://cmms.plant.example:8434",
    });
    expect(own).toMatchObject({ status: 400, body: { error: "url_self", field: "issuer" } });
  });

  it("PUT /api/admin/sso/provider: 201 { provider } when made, 200 { provider } when changed; the secret is never answered", async () => {
    const w = await ssoWorld({ provider: false });
    const made = await adminCall(w, "PUT", "/api/admin/sso/provider", PROVIDER_BODY);
    expect(made.status).toBe(201);
    expect(made.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(made.body)).toEqual(["provider"]);
    const view = made.body.provider as Record<string, unknown>;
    expect(view).toMatchObject({
      name: "Plant SSO",
      enabled: true,
      session_days: 30,
      secret_hint: CLIENT_SECRET.slice(-4),
    });
    for (const key of NO_SECRET_KEYS) expect(view).not.toHaveProperty(key);
    expect(JSON.stringify(made.body)).not.toContain(CLIENT_SECRET);
    expect(auditAll(w, "sso_provider_saved")[0]).toMatchObject({
      who: w.admin.person_id,
      ip: IP,
      detail: {
        created: true,
        issuer: ISSUER,
        client_id: CLIENT_ID,
        enabled: true,
        required: false,
      },
    });

    const changed = await adminCall(w, "PUT", "/api/admin/sso/provider", {
      name: "Plant login",
      session_days: 7,
    });
    expect(changed.status).toBe(200);
    expect(changed.body.provider).toMatchObject({ name: "Plant login", session_days: 7 });
    expect(auditAll(w, "sso_provider_saved")[0]).toMatchObject({
      detail: { created: false, fields: expect.arrayContaining(["name", "session_days"]) },
    });
    expect(JSON.stringify(auditAll(w))).not.toContain(CLIENT_SECRET);
  });

  it("each refusal of 120.3 comes over HTTP exactly as the service gives it, writes no audit row and changes nothing", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const before = JSON.stringify(w.s.runtime.sso.provider());
    const saved = auditAll(w, "sso_provider_saved").length;
    const bodies: Array<[Record<string, unknown>, number, string]> = [
      [{ name: "   " }, 400, "invalid"],
      [{ issuer: "http://idp.example/realm" }, 400, "url_scheme"],
      [{ issuer: "https://idp.example/realm?x=1" }, 400, "url_invalid"],
      [{ client_secret: "" }, 400, "invalid"],
      [{ redirect_base: "https://cmms.plant.example/path" }, 400, "invalid"],
      [{ prompt: "consent" }, 400, "invalid"],
      [{ session_days: 45 }, 400, "invalid"],
      [{ auto_create: true }, 400, "invalid"],
      [{ ca_pem: "not a certificate" }, 400, "ca_invalid"],
      [{ issuer: "https://other-idp.example/realm" }, 409, "issuer_has_links"],
      [
        {
          auto_create: true,
          auto_create_site_id: "no-such-site",
          allowed_domains: ["plant.example"],
        },
        404,
        "site_not_found",
      ],
    ];
    for (const [body, status, error] of bodies) {
      const viaService = await w.s.runtime.sso.saveProvider(body, w.actor);
      expect(viaService.ok).toBe(false);
      const a = await adminCall(w, "PUT", "/api/admin/sso/provider", body);
      expect(a, JSON.stringify(body)).toMatchObject({ status, body: { error } });
      expect({ status: a.status, body: a.body }).toEqual({
        status: (viaService as SsoRefusal).status,
        body: (viaService as SsoRefusal).body,
      });
    }
    expect(
      (
        await adminCall(w, "PUT", "/api/admin/sso/provider", {
          issuer: "https://other-idp.example/realm",
        })
      ).body,
    ).toEqual({ error: "issuer_has_links", count: 1 });
    // a body that is not an object
    for (const body of ["x", []]) {
      expect((await adminCall(w, "PUT", "/api/admin/sso/provider", body)).status).toBe(400);
    }
    const raw = await w.app.request("/api/admin/sso/provider", {
      method: "PUT",
      headers: { Authorization: `Bearer ${w.admin.token}`, "Content-Type": "application/json" },
      body: "{oops",
    });
    expect(raw.status).toBe(400);
    expect(await raw.json()).toMatchObject({ error: "invalid" });
    expect(JSON.stringify(w.s.runtime.sso.provider())).toBe(before);
    expect(auditAll(w, "sso_provider_saved")).toHaveLength(saved);
  });

  it("turning on a provider whose discovery fails is 409 discovery_failed with the reason, and saves nothing", async () => {
    const w = await ssoWorld({ provider: false });
    w.net(async () => {
      throw new Error("connect");
    });
    const a = await adminCall(w, "PUT", "/api/admin/sso/provider", PROVIDER_BODY);
    expect(a.status).toBe(409);
    expect(a.body).toMatchObject({ error: "discovery_failed", reason: expect.any(String) });
    expect(w.s.runtime.sso.provider()).toBeNull();
    expect(auditAll(w, "sso_provider_saved")).toHaveLength(0);
  });

  it("«required» needs an administrator with a password: 409 no_admin_password over HTTP", async () => {
    const w = await ssoWorld();
    await w.s.runtime.setPassword(w.admin.person_id, null);
    const a = await adminCall(w, "PUT", "/api/admin/sso/provider", { required: true });
    expect(a).toMatchObject({ status: 409, body: { error: "no_admin_password" } });
  });

  it("POST /api/admin/sso/provider/test: 200 { ok: true, … } and 200 { ok: false, error } without a body of the IdP's; 404 provider_not_found; audited", async () => {
    const w = await ssoWorld();
    const ok = await adminCall(w, "POST", "/api/admin/sso/provider/test");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.body).toMatchObject({
      ok: true,
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      keys: expect.any(Number),
      algs: ["RS256"],
      auth_method: "client_secret_basic",
    });
    expect(auditAll(w, "sso_provider_tested")[0]).toMatchObject({
      who: w.admin.person_id,
      detail: { ok: true },
    });
    w.net(
      async () =>
        new Response("<html>internal admin console, secret page</html>", {
          status: 500,
          headers: { "content-type": "text/html" },
        }),
    );
    const failed = await adminCall(w, "POST", "/api/admin/sso/provider/test");
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ ok: false, error: "discovery_http", http_status: 500 });
    expect(JSON.stringify(failed.body)).not.toContain("internal admin console");
    expect(auditAll(w, "sso_provider_tested")[0]).toMatchObject({
      detail: { ok: false, error: "discovery_http" },
    });
    const none = await ssoWorld({ provider: false });
    expect(await adminCall(none, "POST", "/api/admin/sso/provider/test")).toMatchObject({
      status: 404,
      body: { error: "provider_not_found" },
    });
  });

  it("DELETE /api/admin/sso/identities/:id: 204 and audited by admin; 404 identity_not_found", async () => {
    const w = await ssoWorld();
    await signInBy(w, tomClaims());
    const id = identityRows(w)[0]?.id ?? "";
    expect(await adminCall(w, "DELETE", `/api/admin/sso/identities/${X}`)).toMatchObject({
      status: 404,
      body: { error: "identity_not_found" },
    });
    const gone = await adminCall(w, "DELETE", `/api/admin/sso/identities/${id}`);
    expect(gone.status).toBe(204);
    expect(gone.headers.get("cache-control")).toBe("no-store");
    expect(identityRows(w)).toHaveLength(0);
    expect(auditAll(w, "sso_unlinked")[0]).toMatchObject({
      who: w.admin.person_id,
      ip: IP,
      detail: { identity_id: id, person_id: w.tom.person_id, by: "admin" },
    });
  });

  it("DELETE /api/admin/sso/provider: 204 with the identities and flows gone and nobody signed out; 404 provider_not_found", async () => {
    const w = await ssoWorld();
    const token = sessionOf((await signInBy(w, tomClaims())).fin).token;
    await startFlow(w);
    const gone = await adminCall(w, "DELETE", "/api/admin/sso/provider");
    expect(gone.status).toBe(204);
    expect(gone.headers.get("cache-control")).toBe("no-store");
    expect(identityRows(w)).toHaveLength(0);
    expect(flowRows(w)).toHaveLength(0);
    expect(auditAll(w, "sso_provider_deleted")[0]).toMatchObject({
      who: w.admin.person_id,
      detail: { identities: 1 },
    });
    expect((await call(w, "GET", "/api/session", undefined, { token })).status).toBe(200);
    expect(await adminCall(w, "DELETE", "/api/admin/sso/provider")).toMatchObject({
      status: 404,
      body: { error: "provider_not_found" },
    });
  });

  it("every route is in p8's ADMIN_ENDPOINTS", () => {
    const p8 = readFileSync(
      join(import.meta.dirname, "../../../../e2e/tests/pilot/p8-operator-isolation.spec.ts"),
      "utf8",
    );
    for (const [method, path] of ADMIN_ROUTES) {
      // p8 writes the made-up id as ${X} inside a template literal
      const target = path.includes(X)
        ? `\`${path.split(X).join(`${String.fromCharCode(36)}{X}`)}\``
        : `"${path}"`;
      const line = `["${method}", ${target}]`;
      expect(p8, line).toContain(line);
    }
  });
});

describe("the secret scan over HTTP (contracts §120.10, §120.16 (1))", () => {
  it("a forced 500 logs the method and path only and answers internal_error; the callback turns it into #error=unavailable; no code, state, ticket, tab secret, token or client secret in the log, the audit or any answer", async () => {
    const w = await ssoWorld();
    const run = await routeFlow(w, tomClaims());
    const fin = await finishVia(w, run);
    expect(fin.status).toBe(200);
    const flow2 = await routeFlow(w, tomClaims({ sub: "sub-second" }), { ip: "10.0.0.8" });

    const answers: Answer[] = [run.answer, run.cb, fin];
    const idToken = (JSON.parse(w.tokenAnswers[0] ?? "{}") as { id_token?: string }).id_token ?? "";
    const tokens = w.tokenAnswers
      .flatMap((a) => Object.values(JSON.parse(a) as Record<string, string>))
      .filter((v) => typeof v === "string" && v.length > 20);
    expect(idToken.length).toBeGreaterThan(20);
    const text = (a: Answer) => `${JSON.stringify(a.body)}\n${[...a.headers].flat().join("\n")}`;
    // what each answer may carry is its own: start the state (inside authorize_url), the callback the
    // ticket, finish the session's token. Nothing else of the flow shows in any of them.
    const state = (r: RouteRun) => r.back.state ?? "";
    const code = (r: RouteRun) => r.back.code ?? "";
    expect(text(run.answer)).not.toContain(code(run));
    expect(text(run.cb)).not.toContain(code(run));
    expect(text(run.cb)).not.toContain(state(run));
    expect(text(fin)).not.toContain(code(run));
    expect(text(fin)).not.toContain(state(run));
    expect(text(fin)).not.toContain(String(run.ticket));
    for (const a of answers) {
      expect(text(a)).not.toContain(run.tab_secret);
      expect(text(a)).not.toContain(CLIENT_SECRET);
      for (const t of tokens) expect(text(a)).not.toContain(t);
    }

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const forced: Answer[] = [];
    try {
      const sso = w.s.runtime.sso;
      const message = `boom ${code(flow2)} ${state(flow2)} ${flow2.tab_secret} ${CLIENT_SECRET} ${idToken}`;
      vi.spyOn(sso, "start").mockRejectedValue(new Error(message));
      vi.spyOn(sso, "finish").mockRejectedValue(new Error(message));
      vi.spyOn(sso, "callback").mockRejectedValue(new Error(message));
      vi.spyOn(sso, "adminOverview").mockImplementation(() => {
        throw new Error(message);
      });
      const started = await routeStart(w, { ip: "10.0.0.9", tab_secret: flow2.tab_secret });
      expect(started.answer).toMatchObject({ status: 500, body: { error: "internal_error" } });
      expect(started.answer.headers.get("cache-control")).toBe("no-store");
      const finished = await call(
        w,
        "POST",
        "/api/sso/finish",
        { flow_id: flow2.started.flow_id, ticket: "T".repeat(43), tab_secret: flow2.tab_secret },
        { ip: "10.0.0.9" },
      );
      expect(finished).toMatchObject({ status: 500, body: { error: "internal_error" } });
      const cb = await routeCallback(w, flow2.back, { ip: "10.0.0.9" });
      expect(cb.status).toBe(303);
      expect(cb.headers.get("location")).toBe(`${FRAGMENT_BASE}error=unavailable`);
      expect(cb.headers.get("referrer-policy")).toBe("no-referrer");
      expect(cb.headers.get("cache-control")).toBe("no-store");
      const admin = await call(w, "GET", "/api/admin/sso", undefined, { token: w.admin.token });
      expect(admin).toMatchObject({ status: 500, body: { error: "internal_error" } });
      forced.push(started.answer, finished, cb, admin);
    } finally {
      vi.restoreAllMocks();
    }
    const logged = spy.mock.calls.map((args) => args.map(String).join(" "));
    expect(logged).toEqual([
      "[lkup] unhandled error on POST /api/sso/start: Error",
      "[lkup] unhandled error on POST /api/sso/finish: Error",
      "[lkup] unhandled error on GET /api/sso/callback: Error",
      "[lkup] unhandled error on GET /api/admin/sso: Error",
    ]);

    const never = [
      code(run),
      state(run),
      String(run.ticket),
      run.tab_secret,
      code(flow2),
      state(flow2),
      flow2.tab_secret,
      CLIENT_SECRET,
      ...tokens,
    ].filter((s) => s.length > 0);
    const surfaces = [
      logged.join("\n"),
      w.s.logs.join("\n"),
      JSON.stringify(auditAll(w)),
      ...forced.map(text),
      JSON.stringify(w.s.runtime.listAudit(1000)),
    ];
    for (const surface of surfaces) {
      for (const secret of never) expect(surface).not.toContain(secret);
    }
    // the audit's rows of the whole run carry no query: the rate-limit rows hold the route only
    for (const row of auditAll(w, "sso_sign_in_failed")) {
      expect(
        Object.keys((row.detail ?? {}) as object).every((k) => k !== "code" && k !== "state"),
      ).toBe(true);
    }
  });
});

// ----- linking while signed in asks for one's own proof (contracts §120.8, review H1) ------------

/** A live session of a person with a bearer token (the person's own browser). */
async function bearerFor(w: SfWorld, personId: string): Promise<{ token: string; id: string }> {
  const token = generateSessionToken();
  const row = insertSession(w.s.runtime.db, {
    token_hash: await sessionTokenHash(token),
    person_id: personId,
    role: w.s.runtime.roleOf(personId) ?? "viewer",
    node_id: w.admin.node.node_id,
    now: w.s.clock.now(),
  });
  return { token, id: row.id };
}

const bindingBody = (extra: Record<string, unknown> = {}) => ({
  tab_binding: ssoHash("tab", randomToken()),
  ...extra,
});

/** `POST /api/sso/link/start` with a session, from the redirect origin unless told otherwise. */
const linkHttp = (
  w: SfWorld,
  token: string,
  body: unknown,
  over: { origin?: string; ip?: string } = {},
) =>
  call(w, "POST", "/api/sso/link/start", body, {
    token,
    ip: over.ip ?? IP,
    headers: { Origin: over.origin ?? REDIRECT_BASE },
  });

const factorRow = (w: SfWorld, personId: string) => w.s.runtime.secondFactor.row(personId);

describe("linking while signed in asks for the password and the factor (contracts §120.8, review H1)", () => {
  it("review R9 (H1): a stolen admin session's link/start without the password is 400, with a wrong one 403 bad_credentials; no flow, no link, nothing left after the revoke", async () => {
    const w = await ssoWorld(); // allowed_domains empty: any account of the issuer
    const thief: FakeIdentity = {
      sub: "sub-thief",
      email: "thief@gmail.example",
      email_verified: true,
    };
    const none = await linkHttp(w, w.admin.token, bindingBody());
    expect(none).toMatchObject({ status: 400, body: { error: "invalid" } });
    const wrong = await linkHttp(w, w.admin.token, bindingBody({ password: "not the password 1" }));
    expect(wrong).toMatchObject({ status: 403, body: { error: "bad_credentials" } });
    expect(auditAll(w, "sign_in_failed")[0]).toMatchObject({
      who: w.admin.person_id,
      detail: { reason: "wrong_current_password", context: "sso_link" },
    });
    expect(flowRows(w)).toHaveLength(0);
    expect(identityRows(w)).toHaveLength(0);
    // the administrator notices: every session revoked, a new password
    w.s.runtime.db.run("UPDATE session SET revoked_at = 1 WHERE person_id = $p", {
      p: w.admin.person_id,
    });
    await w.s.runtime.setPassword(w.admin.person_id, "a brand new password 9");
    const back = await signInBy(w, thief);
    expect(back.cb.ok).toBe(false);
    expect(back.fin).toBeNull();
    expect(identityRows(w)).toHaveLength(0);
  });

  it("H1 factor: with TOTP on, the password alone is 400 invalid and nothing is counted", async () => {
    const w = await ssoWorld();
    enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    const res = await linkHttp(w, token, bindingBody({ password: w.tom.password }));
    expect(res).toMatchObject({ status: 400, body: { error: "invalid" } });
    expect(factorRow(w, w.tom.person_id)?.failures).toBe(0);
    expect(flowRows(w)).toHaveLength(0);
  });

  it("H1 factor: a wrong code is 403 wrong_code and counts in §121.6's lock, audited with context sso_link; a right code links", async () => {
    const w = await ssoWorld();
    const { secret } = enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    const wrong = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, code: wrongCodeFor(w, secret) }),
    );
    expect(wrong).toMatchObject({ status: 403, body: { error: "wrong_code" } });
    expect(factorRow(w, w.tom.person_id)?.failures).toBe(1);
    expect(auditAll(w, "second_factor_failed")[0]?.detail).toMatchObject({
      method: "totp",
      reason: "wrong_code",
      context: "sso_link",
    });
    expect(flowRows(w)).toHaveLength(0);
    const right = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, code: freshCode(w, secret) }),
    );
    expect(right.status).toBe(200);
    expect(flowRows(w)).toHaveLength(1);
  });

  it("H1 factor: a recovery code links and is used up (recovery_code_used with context sso_link, the mail), and a passkey proof is 400 invalid", async () => {
    const w = await ssoWorld();
    const { codes } = enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    const passkey = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, passkey: { id: "x" } }),
    );
    expect(passkey).toMatchObject({ status: 400, body: { error: "invalid" } });
    const both = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, code: "123456", recovery_code: codes[0] }),
    );
    expect(both).toMatchObject({ status: 400, body: { error: "invalid" } });
    expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(10);
    const sentBefore = w.sent.length;
    const res = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, recovery_code: codes[0] }),
    );
    expect(res.status).toBe(200);
    expect(flowRows(w)).toHaveLength(1);
    expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(9);
    expect(auditAll(w, "recovery_code_used")[0]).toMatchObject({
      who: w.tom.person_id,
      detail: { left: 9, context: "sso_link" },
    });
    await settleMail(w);
    expect(w.sent.length).toBe(sentBefore + 1);
    expect(w.sent.at(-1)?.to).toBe(w.tom.email);
    // the same code is spent: a second start with it is wrong_recovery_code
    const again = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, recovery_code: codes[0] }),
      { ip: "10.0.0.6" },
    );
    expect(again).toMatchObject({ status: 403, body: { error: "wrong_recovery_code" } });
  });

  it("H1 factor: a recovery code is used up even when the flow then fails (the IdP is down)", async () => {
    const w = await ssoWorld();
    const { codes } = enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    // no cached documents and the IdP does not answer: the flow fails (503 unavailable) after the proof
    w.s.runtime.db.run("UPDATE sso_provider SET discovery = NULL, discovered_at = NULL");
    w.net(async () => {
      throw new Error("down");
    });
    const res = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, recovery_code: codes[0] }),
    );
    expect(res).toMatchObject({ status: 503, body: { error: "unavailable" } });
    expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(9);
    expect(auditAll(w, "recovery_code_used")).toHaveLength(1);
  });

  it("H1 factor: locked and unreadable are answered only after a right password; a recovery code still proves", async () => {
    const w = await ssoWorld();
    const { secret, codes } = enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    const now = w.s.clock.now();
    w.s.runtime.db.run(
      "UPDATE second_factor SET failures = $f, failures_since = $now, locked_at = $now WHERE person_id = $p",
      { f: TOTP_LOCK_AFTER, now, p: w.tom.person_id },
    );
    expect(w.s.runtime.secondFactor.stateOf(w.tom.person_id)).toBe("locked");
    const wrongPassword = await linkHttp(
      w,
      token,
      bindingBody({ password: "not tom's password", code: codeAt(w, secret) }),
    );
    expect(wrongPassword).toMatchObject({ status: 403, body: { error: "bad_credentials" } });
    expect(wrongPassword.body.methods).toBeUndefined();
    const locked = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, code: freshCode(w, secret) }),
    );
    expect(locked).toMatchObject({
      status: 403,
      body: { error: "factor_locked", methods: ["recovery_code"] },
    });
    // unreadable: the row of another person copied over
    const other = enrolDirect(w, w.mona.person_id);
    void other;
    const monaStored =
      w.s.runtime.db.get<{ totp_secret: string }>(
        "SELECT totp_secret FROM second_factor WHERE person_id = $p",
        { p: w.mona.person_id },
      )?.totp_secret ?? "";
    w.s.runtime.db.run(
      "UPDATE second_factor SET totp_secret = $s, locked_at = NULL, failures = 0, failures_since = NULL WHERE person_id = $p",
      { s: monaStored, p: w.tom.person_id },
    );
    expect(w.s.runtime.secondFactor.stateOf(w.tom.person_id)).toBe("unreadable");
    const unreadable = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, code: freshCode(w, secret) }),
    );
    expect(unreadable).toMatchObject({
      status: 403,
      body: { error: "factor_unreadable", methods: ["recovery_code"] },
    });
    const viaRecovery = await linkHttp(
      w,
      token,
      bindingBody({ password: w.tom.password, recovery_code: codes[0] }),
    );
    expect(viaRecovery.status).toBe(200);
  });

  it("H1 order: a wrong password with a right code is bad_credentials and the code is not judged", async () => {
    const w = await ssoWorld();
    const { secret } = enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    const before = factorRow(w, w.tom.person_id);
    const res = await linkHttp(
      w,
      token,
      bindingBody({ password: "not tom's password", code: codeAt(w, secret) }),
    );
    expect(res).toMatchObject({ status: 403, body: { error: "bad_credentials" } });
    const after = factorRow(w, w.tom.person_id);
    expect(after?.last_step).toBe(before?.last_step);
    expect(after?.failures).toBe(before?.failures);
    // …and a wrong code with a wrong password is not counted by the lock either
    await linkHttp(
      w,
      token,
      bindingBody({ password: "not tom's password", code: wrongCodeFor(w, secret) }),
    );
    expect(factorRow(w, w.tom.person_id)?.failures).toBe(0);
  });

  it("H1 order: sso_off, already_linked, sso_wrong_origin, a bad binding and busy are answered before the proof, and the recovery code is kept", async () => {
    const w = await ssoWorld();
    const { codes } = enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    const withCode = (extra: Record<string, unknown> = {}) =>
      bindingBody({ password: w.tom.password, recovery_code: codes[0], ...extra });
    const kept = () => {
      expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(10);
      expect(auditAll(w, "recovery_code_used")).toHaveLength(0);
      expect(flowRows(w).filter((f) => f.purpose === "link")).toHaveLength(0);
    };
    // a bad binding, a wrong origin
    expect(await linkHttp(w, token, withCode({ tab_binding: "short" }))).toMatchObject({
      status: 400,
      body: { error: "invalid" },
    });
    expect(await linkHttp(w, token, withCode(), { origin: "https://other.example" })).toMatchObject(
      { status: 409, body: { error: "sso_wrong_origin" } },
    );
    kept();
    // busy: this address holds its share of live flows
    for (let i = 0; i < SSO_FLOWS_PER_IP_MAX; i++) await startFlow(w);
    expect(await linkHttp(w, token, withCode())).toMatchObject({
      status: 503,
      body: { error: "busy" },
    });
    expect(factorRow(w, w.tom.person_id)?.failures).toBe(0);
    expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(10);
    expect(auditAll(w, "recovery_code_used")).toHaveLength(0);
    // already linked
    w.s.clock.advance(SSO_FLOW_TTL_MS + 1000);
    await linkBy(w, w.tom.person_id, tomClaims({ email: "tom@elsewhere.example" }));
    expect(await linkHttp(w, token, withCode(), { ip: "10.0.0.7" })).toMatchObject({
      status: 409,
      body: { error: "already_linked" },
    });
    expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(10);
    expect(auditAll(w, "recovery_code_used")).toHaveLength(0);
    // sso off
    await w.s.runtime.sso.deleteProvider(w.actor);
    expect(await linkHttp(w, token, withCode(), { ip: "10.0.0.8" })).toMatchObject({
      status: 404,
      body: { error: "sso_off" },
    });
    expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(10);
  });

  it("H1 one limiter: 5 wrong proofs at link/start make the 6th 429 with Retry-After, POST /api/session/password on that session 429 too, and another session of the person is free", async () => {
    const w = await ssoWorld();
    const a = await bearerFor(w, w.tom.person_id);
    const b = await bearerFor(w, w.tom.person_id);
    for (let i = 0; i < 5; i++) {
      const res = await linkHttp(w, a.token, bindingBody({ password: `wrong password ${i}` }));
      expect(res.status).toBe(403);
    }
    const sixth = await linkHttp(w, a.token, bindingBody({ password: w.tom.password }));
    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({ error: "too_many_attempts" });
    expect(Number(sixth.headers.get("Retry-After"))).toBeGreaterThan(0);
    const change = await call(
      w,
      "POST",
      "/api/session/password",
      { current_password: w.tom.password, new_password: "a brand new password 1" },
      { token: a.token },
    );
    expect(change.status).toBe(429);
    expect((await linkHttp(w, b.token, bindingBody({ password: w.tom.password }))).status).toBe(
      200,
    );
  });

  it("H1 one limiter: 5 wrong current passwords at POST /api/session/password make link/start on that session 429", async () => {
    const w = await ssoWorld();
    const a = await bearerFor(w, w.tom.person_id);
    for (let i = 0; i < 5; i++) {
      const res = await call(
        w,
        "POST",
        "/api/session/password",
        { current_password: `wrong password ${i}`, new_password: "a brand new password 1" },
        { token: a.token },
      );
      expect(res.status).toBe(403);
    }
    const res = await linkHttp(w, a.token, bindingBody({ password: w.tom.password }));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    w.s.clock.advance(5 * 60_000 + 1000);
    expect((await linkHttp(w, a.token, bindingBody({ password: w.tom.password }))).status).toBe(
      200,
    );
  });

  it("H1 no password: a technician without a password and an operator get 409 no_password, nothing judged or counted; the address an administrator wrote links them at the first sign-in", async () => {
    const w = await ssoWorld();
    const olga = await person(w, "Olga Operator", "operator", "olga@plant.example");
    for (const [personId, email] of [
      [w.nora.person_id, w.nora.email],
      [olga, "olga@plant.example"],
    ] as const) {
      const { token } = await bearerFor(w, personId);
      const flowsBefore = flowRows(w).length;
      // more than the 5 wrong proofs a limiter allows: none is counted, none is judged
      for (let i = 0; i < 7; i++) {
        const res = await linkHttp(w, token, bindingBody({ password: "anything at all" }));
        expect(res).toMatchObject({ status: 409, body: { error: "no_password" } });
      }
      expect(auditAll(w, "sign_in_failed")).toHaveLength(0);
      expect(flowRows(w)).toHaveLength(flowsBefore);
      const run = await signInBy(w, { sub: `sub-${personId}`, email, email_verified: true });
      expect(sessionOf(run.fin).person_id).toBe(personId);
    }
  });

  it("H1 no password: an administrator without a password gets 409 no_password and is not linked by address either (admin_must_link), until they set one", async () => {
    const w = await ssoWorld();
    const ada = await person(w, "Ada Admin", "admin", "ada@plant.example");
    const { token } = await bearerFor(w, ada);
    expect(await linkHttp(w, token, bindingBody({ password: "ada password 1" }))).toMatchObject({
      status: 409,
      body: { error: "no_password" },
    });
    const run = await signInBy(w, {
      sub: "sub-ada",
      email: "ada@plant.example",
      email_verified: true,
    });
    expect(run.cb.ok).toBe(false);
    expect(lastFailure(w)).toMatchObject({ reason: "admin_must_link" });
    expect(identityRows(w)).toHaveLength(0);
    await w.s.runtime.setPassword(ada, "ada password 1");
    // review2 N-A: the session that was open before the password is refused; a later one is not
    expect(await linkHttp(w, token, bindingBody({ password: "ada password 1" }))).toMatchObject({
      status: 409,
      body: { error: "password_too_new" },
    });
    w.s.clock.advance(1000);
    const later = await bearerFor(w, ada);
    const linked = await linkHttp(w, later.token, bindingBody({ password: "ada password 1" }));
    expect(linked.status).toBe(200);
  });

  it("H1 finish and unlink: the finish takes { flow_id, ticket, tab_secret } only and unlinking asks no proof", async () => {
    const w = await ssoWorld();
    const { token } = await bearerFor(w, w.tom.person_id);
    const tab_secret = randomToken();
    const start = await linkHttp(w, token, {
      tab_binding: ssoHash("tab", tab_secret),
      password: w.tom.password,
    });
    expect(start.status).toBe(200);
    const started = start.body as unknown as SsoStarted;
    const { cb } = await linkReturn(w, started, {
      sub: "sub-tom-self",
      email: "tom@elsewhere.example",
      email_verified: true,
    });
    if (!cb.ok) throw new Error(cb.error);
    const fin = await call(
      w,
      "POST",
      "/api/sso/finish",
      { flow_id: started.flow_id, ticket: cb.ticket, tab_secret },
      { ip: IP },
    );
    expect(fin).toMatchObject({ status: 200, body: { linked: true } });
    expect(identityRows(w)).toMatchObject([{ person_id: w.tom.person_id, linked_by: "self" }]);
    const drop = await call(w, "DELETE", "/api/session/sso", undefined, { token });
    expect(drop.status).toBe(204);
    expect(identityRows(w)).toHaveLength(0);
  });

  it("H1 secret scan: link/start's password, code and recovery code reach no log, audit row or answer", async () => {
    const w = await ssoWorld();
    const { secret, codes } = enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    const answers: Answer[] = [];
    const code = codeAt(w, secret);
    answers.push(await linkHttp(w, token, bindingBody({ password: "wrong tom password", code })));
    answers.push(
      await linkHttp(
        w,
        token,
        bindingBody({ password: w.tom.password, code: wrongCodeFor(w, secret) }),
      ),
    );
    answers.push(
      await linkHttp(w, token, bindingBody({ password: w.tom.password, recovery_code: codes[0] })),
    );
    expect(answers.map((a) => a.status)).toEqual([403, 403, 200]);
    await settleMail(w);
    const surfaces = [
      JSON.stringify(auditAll(w)),
      w.s.logs.join("\n"),
      ...answers.map((a) => `${JSON.stringify(a.body)}\n${[...a.headers].flat().join("\n")}`),
      JSON.stringify(w.sent),
    ];
    const never = [
      w.tom.password,
      "wrong tom password",
      String(codes[0]),
      String(codes[0]).replace(/-/g, ""),
    ];
    for (const surface of surfaces) {
      for (const secretText of never) expect(surface).not.toContain(secretText);
    }
    for (const row of auditAll(w)) {
      const keys = Object.keys((row.detail ?? {}) as object);
      expect(keys.filter((k) => ["password", "code", "recovery_code"].includes(k))).toEqual([]);
    }
  });
});

// ----- a password newer than the session proves nothing (contracts §120.8, §120.16 (17), review2 N-A) ---

describe("linking refuses a password newer than the session (contracts §120.8, review2 N-A)", () => {
  const THIEF: FakeIdentity = {
    sub: "sub-thief",
    email: "thief@gmail.example",
    email_verified: true,
  };
  const tooNew = { status: 409, body: { error: "password_too_new" } };

  it("review2 S3 (N-A): a no-password technician's session sets a first password and links with it: 409 password_too_new, no flow, no identity — also under «required»", async () => {
    const w = await ssoWorld();
    const eve = await inviteFor(w.admin, "Eve", "technician");
    const eveClient = await pairClient(w.s, eve.code);
    expect(await linkHttp(w, eveClient.token, bindingBody({ password: "x" }))).toMatchObject({
      status: 409,
      body: { error: "no_password" },
    });
    w.s.clock.advance(1000);
    const set = await call(
      w,
      "POST",
      "/api/session/password",
      { new_password: "thief chosen pw 1" },
      { ip: IP, token: eveClient.token },
    );
    expect(set.status).toBe(204);
    const res = await linkHttp(w, eveClient.token, bindingBody({ password: "thief chosen pw 1" }));
    expect(res).toMatchObject(tooNew);
    expect(flowRows(w)).toHaveLength(0);
    expect(identityRows(w)).toHaveLength(0);
    // nothing to survive the revoke: with «required» the thief has no way in
    w.s.runtime.db.run("UPDATE session SET revoked_at = 1 WHERE person_id = $p", {
      p: eve.person_id,
    });
    expect((await save(w, { required: true })).ok).toBe(true);
    const back = await signInBy(w, THIEF);
    expect(back.cb.ok).toBe(false);
    expect(identityRows(w)).toHaveLength(0);
  });

  it("review2 S3 (N-A): the same person signing in again with that password (a new session) passes the check; the proof then decides", async () => {
    const w = await ssoWorld();
    const eve = await inviteFor(w.admin, "Eve", "technician");
    const eveClient = await pairClient(w.s, eve.code);
    w.s.clock.advance(1000);
    const set = await call(
      w,
      "POST",
      "/api/session/password",
      { new_password: "eve chosen pw 1" },
      { ip: IP, token: eveClient.token },
    );
    expect(set.status).toBe(204);
    w.s.clock.advance(1000);
    const again = await signIn(w, { email: "Eve", password: "eve chosen pw 1" }, await newDevice());
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    const token = String(again.body.token);
    const wrong = await linkHttp(w, token, bindingBody({ password: "not eve's password 1" }));
    expect(wrong).toMatchObject({ status: 403, body: { error: "bad_credentials" } });
    const right = await linkHttp(w, token, bindingBody({ password: "eve chosen pw 1" }));
    expect(right.status).toBe(200);
  });

  it("review2 S3 (N-A): a password changed in this session (with the current one) is too new for it; a session opened after the change is not", async () => {
    const w = await ssoWorld();
    const { token } = await bearerFor(w, w.tom.person_id);
    w.s.clock.advance(1000);
    const changed = await call(
      w,
      "POST",
      "/api/session/password",
      { current_password: w.tom.password, new_password: "tom changed pw 2" },
      { ip: IP, token },
    );
    expect(changed.status).toBe(204);
    expect(await linkHttp(w, token, bindingBody({ password: "tom changed pw 2" }))).toMatchObject(
      tooNew,
    );
    expect(flowRows(w)).toHaveLength(0);
    w.s.clock.advance(1000);
    const later = await bearerFor(w, w.tom.person_id);
    expect(
      (await linkHttp(w, later.token, bindingBody({ password: "tom changed pw 2" }))).status,
    ).toBe(200);
  });

  it("review2 S3 (N-A): a password set by an administrator's reset after the session opened is too new for that session", async () => {
    const w = await ssoWorld();
    const { token } = await bearerFor(w, w.tom.person_id);
    w.s.clock.advance(1000);
    const reset = await call(
      w,
      "POST",
      `/api/admin/people/${w.tom.person_id}/password`,
      { new_password: "reset by admin 3" },
      { token: w.admin.token },
    );
    expect(reset.status, JSON.stringify(reset.body)).toBe(204);
    expect(await linkHttp(w, token, bindingBody({ password: "reset by admin 3" }))).toMatchObject(
      tooNew,
    );
    expect(flowRows(w)).toHaveLength(0);
    expect(identityRows(w)).toHaveLength(0);
  });

  it("review2 S3 (N-A): a password older than the session is not refused; the time is strict (equal is newer, one millisecond older is not)", async () => {
    const w = await ssoWorld();
    const { token, id } = await bearerFor(w, w.tom.person_id);
    const opened = w.s.runtime.db.get<{ created_at: number }>(
      "SELECT created_at FROM session WHERE id = $id",
      { id },
    )?.created_at as number;
    const stamp = (t: number) =>
      w.s.runtime.db.run("UPDATE person_secret SET updated_at = $t WHERE person_id = $p", {
        t,
        p: w.tom.person_id,
      });
    stamp(opened);
    expect(await linkHttp(w, token, bindingBody({ password: w.tom.password }))).toMatchObject(
      tooNew,
    );
    stamp(opened + 1);
    expect(await linkHttp(w, token, bindingBody({ password: w.tom.password }))).toMatchObject(
      tooNew,
    );
    stamp(opened - 1);
    expect((await linkHttp(w, token, bindingBody({ password: w.tom.password }))).status).toBe(200);
  });

  it("review2 S3 (N-A): the refusal spends no recovery code, judges nothing, counts nothing in the factor-self limiter and writes no audit row", async () => {
    const w = await ssoWorld();
    const { codes } = enrolDirect(w, w.tom.person_id);
    const { token } = await bearerFor(w, w.tom.person_id);
    w.s.clock.advance(1000);
    const changed = await call(
      w,
      "POST",
      "/api/session/password",
      { current_password: w.tom.password, new_password: "tom changed pw 2" },
      { ip: IP, token },
    );
    expect(changed.status).toBe(204);
    const auditBefore = auditAll(w).length;
    // more than the 5 wrong proofs the limiter allows: none is judged, none is counted
    for (let i = 0; i < 7; i++) {
      const res = await linkHttp(
        w,
        token,
        bindingBody({ password: `wrong password ${i}`, recovery_code: codes[0] }),
      );
      expect(res).toMatchObject(tooNew);
    }
    expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(10);
    expect(auditAll(w, "recovery_code_used")).toHaveLength(0);
    expect(auditAll(w, "sign_in_failed")).toHaveLength(0);
    expect(auditAll(w)).toHaveLength(auditBefore);
    expect(flowRows(w)).toHaveLength(0);
    // the session's own limiter is untouched: the password change on it is not 429
    const again = await call(
      w,
      "POST",
      "/api/session/password",
      { current_password: "tom changed pw 2", new_password: "tom changed pw 3" },
      { ip: IP, token },
    );
    expect(again.status).toBe(204);
  });
});

// ----- an address the person wrote themselves is never matched (contracts §120.7 step 3, review M1) ---

/** A card made by the administrator's route, with an address (the way an administrator writes it). */
async function cardByAdmin(
  w: SfWorld,
  name: string,
  email: string,
  role: "technician" | "operator" | "viewer" = "technician",
): Promise<string> {
  const res = await call(
    w,
    "POST",
    "/api/admin/people",
    { name, role, email },
    { token: w.admin.token },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return String(res.body.person_id);
}

/**
 * A device paired with an invite, on the world's test clock (the SSO world's clock is fixed in the
 * past: a node on the wall clock would be refused as `hlc_drift`).
 */
async function pairedOnWorldClock(w: SfWorld, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(),
    keys,
    policies: serverPolicies().policies,
    clock: w.s.clock,
  });
  const res = await w.s.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone", label: "phone" },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: "viewer" | "operator" | "technician" | "manager" | "admin";
    site_ids: string[];
  };
  node.signIn(body.person_id);
  const client = clientFor(w.s, node, body);
  await client.sync();
  return client;
}

/** The person's own phone, paired with an invite: what they write is signed as them. */
async function phoneOf(w: SfWorld, personId: string): Promise<TestClient> {
  const invited = await w.admin.fetch("/api/admin/invites", {
    method: "POST",
    body: JSON.stringify({ person_id: personId }),
  });
  expect(invited.status).toBe(201);
  const { code } = (await invited.json()) as { code: string };
  return pairedOnWorldClock(w, code);
}

/** The person writes their own `email` from their phone (the real write path: a signed op, accepted). */
async function writeOwnEmail(w: SfWorld, client: TestClient, email: string): Promise<void> {
  w.s.clock.advance(1000);
  await client.node.localWrite({
    entity: "person",
    entity_id: client.person_id,
    kind: "update",
    payload: { email, updated_at: w.s.clock.now() },
  });
  const pushed = await client.sync();
  expect(pushed.push?.rejected ?? []).toEqual([]);
}

const verifiedAs = (sub: string, email: string): FakeIdentity => ({
  sub,
  email,
  email_verified: true,
});

describe("an address the person wrote themselves is never matched (contracts §120.7 step 3, review M1)", () => {
  it("review R1 (M1): a technician writes a victim's address on their own card from their phone; the victim's first sign-in is not_linked (email_self_written), no identity row, nobody signed in", async () => {
    const w = await ssoWorld();
    const eve = await inviteFor(w.admin, "Eve", "technician");
    const eveClient = await pairedOnWorldClock(w, eve.code);
    await writeOwnEmail(w, eveClient, "victor@plant.example");
    const run = await signInBy(w, verifiedAs("sub-victor", "victor@plant.example"));
    expect(run.cb).toMatchObject({ ok: false, error: "not_linked" });
    expect(run.fin).toBeNull();
    expect(lastFailure(w)).toMatchObject({ reason: "email_self_written" });
    expect(identityRows(w)).toHaveLength(0);
  });

  it("review R1b (M1): a technician copying a colleague's address does not block the colleague: Tom's first sign-in links Tom, not Eve", async () => {
    const w = await ssoWorld();
    const eve = await inviteFor(w.admin, "Eve", "technician");
    const eveClient = await pairedOnWorldClock(w, eve.code);
    await writeOwnEmail(w, eveClient, w.tom.email);
    const run = await signInBy(w, verifiedAs("sub-tom", w.tom.email));
    expect(sessionOf(run.fin).person_id).toBe(w.tom.person_id);
    expect(identityRows(w)).toMatchObject([
      { person_id: w.tom.person_id, subject: "sub-tom", linked_by: "email" },
    ]);
  });

  it("M1 who wrote it: a card made with the address by POST /api/admin/people, by a pair request's approval and by the people import (the administrator's ops) links at the first sign-in", async () => {
    const w = await ssoWorld();
    // POST /api/admin/people
    const byRoute = await cardByAdmin(w, "Rita Route", "rita@plant.example");
    // a pair request, approved with a new person
    const device = await newDevice();
    const asked = await call(w, "POST", "/api/pair/request", { node: device, name: "Pia Pending" });
    expect(asked.status).toBe(202);
    const approved = await call(
      w,
      "POST",
      `/api/admin/pair-requests/${String(asked.body.request_id)}/approve`,
      { person: { name: "Pia Pending", role: "technician", email: "pia@plant.example" } },
      { token: w.admin.token },
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const byRequest = String(approved.body.person_id);
    // the people import: the administrator's own ops (person and membership)
    const byImport = ulid(w.s.clock.now());
    w.s.clock.advance(1000);
    const now = w.s.clock.now();
    const importer = await phoneOf(w, (await inviteFor(w.admin, "Imp Admin", "admin")).person_id);
    await importer.node.localWrite({
      entity: "person",
      entity_id: byImport,
      kind: "create",
      payload: {
        name: "Ivan Import",
        email: "ivan@plant.example",
        created_at: now,
        updated_at: now,
      },
    });
    await importer.node.localWrite({
      entity: "membership",
      entity_id: ulid(now),
      kind: "create",
      payload: {
        person_id: byImport,
        site_id: mainSiteId(w.s),
        role: "technician",
        created_at: now,
        updated_at: now,
      },
    });
    const pushed = await importer.sync();
    expect(pushed.push?.rejected ?? []).toEqual([]);
    for (const [personId, email] of [
      [byRoute, "rita@plant.example"],
      [byRequest, "pia@plant.example"],
      [byImport, "ivan@plant.example"],
    ] as const) {
      const run = await signInBy(w, verifiedAs(`sub-${personId}`, email));
      expect(sessionOf(run.fin).person_id, email).toBe(personId);
    }
    expect(identityRows(w).map((r) => r.linked_by)).toEqual(["email", "email", "email"]);
  });

  it("M1 who wrote it: an address the person changed from their phone is not matched, however it was first written", async () => {
    const w = await ssoWorld();
    const pat = await cardByAdmin(w, "Pat Phone", "pat@plant.example");
    const phone = await phoneOf(w, pat);
    await writeOwnEmail(w, phone, "pat.new@plant.example");
    const run = await signInBy(w, verifiedAs("sub-pat", "pat.new@plant.example"));
    expect(run.cb).toMatchObject({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "email_self_written" });
    // the old address is not on the card any more
    const old = await signInBy(w, verifiedAs("sub-pat-old", "pat@plant.example"));
    expect(old.cb).toMatchObject({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "unknown_email" });
    expect(identityRows(w)).toHaveLength(0);
  });

  it("M1 who wrote it: re-typing the address unchanged keeps its writer (the administrator): it still links", async () => {
    const w = await ssoWorld();
    const pat = await cardByAdmin(w, "Pat Phone", "pat@plant.example");
    const phone = await phoneOf(w, pat);
    await writeOwnEmail(w, phone, "pat@plant.example");
    const run = await signInBy(w, verifiedAs("sub-pat", "pat@plant.example"));
    expect(sessionOf(run.fin).person_id).toBe(pat);
  });

  it("M1 who wrote it: an administrator, then the person, then an administrator again: the newest line is the administrator's and counts", async () => {
    const w = await ssoWorld();
    const pat = await cardByAdmin(w, "Pat Phone", "pat@plant.example");
    const phone = await phoneOf(w, pat);
    await writeOwnEmail(w, phone, "pat.mine@plant.example");
    w.s.clock.advance(1000);
    const patched = await call(
      w,
      "PATCH",
      `/api/admin/people/${pat}`,
      { email: "pat.final@plant.example" },
      { token: w.admin.token },
    );
    expect(patched.status).toBe(204);
    const run = await signInBy(w, verifiedAs("sub-pat", "pat.final@plant.example"));
    expect(sessionOf(run.fin).person_id).toBe(pat);
  });

  it("M1 who wrote it: with the person's email lines gone nothing vouches for the address (email_no_history), and a restore answers the same", async () => {
    const w = await ssoWorld();
    const lines = (id: string) =>
      "DELETE FROM change_log WHERE root_entity = 'person' AND root_id = $id AND entity = 'person' AND entity_id = $id AND json_extract(fields, '$.email') IS NOT NULL";
    w.s.runtime.db.run(lines(w.tom.person_id), { id: w.tom.person_id });
    const first = await signInBy(w, verifiedAs("sub-tom", w.tom.email));
    expect(first.cb).toMatchObject({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "email_no_history" });
    const snap = w.s.runtime.snapshot();
    const restored = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in restored).toBe(false);
    const again = await signInBy(w, verifiedAs("sub-tom", w.tom.email));
    expect(again.cb).toMatchObject({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "email_no_history" });
    expect(identityRows(w)).toHaveLength(0);
  });

  it("M1 who wrote it: after a restore a self-written address is still not matched and an administrator's still is", async () => {
    const w = await ssoWorld();
    const eve = await inviteFor(w.admin, "Eve", "technician");
    const eveClient = await pairedOnWorldClock(w, eve.code);
    await writeOwnEmail(w, eveClient, "victor@plant.example");
    const snap = w.s.runtime.snapshot();
    const restored = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in restored).toBe(false);
    const victim = await signInBy(w, verifiedAs("sub-victor", "victor@plant.example"));
    expect(victim.cb).toMatchObject({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "email_self_written" });
    const tom = await signInBy(w, verifiedAs("sub-tom", w.tom.email));
    expect(sessionOf(tom.fin).person_id).toBe(w.tom.person_id);
  });

  it("M1 who wrote it: an address the person changed between the callback and the finish is refused at the finish", async () => {
    const w = await ssoWorld();
    const pat = await cardByAdmin(w, "Pat Phone", "pat@plant.example");
    const phone = await phoneOf(w, pat);
    const run = await viaIdp(w, verifiedAs("sub-pat", "pat@plant.example"));
    expect(run.cb.ok).toBe(true); // planned: the address was the administrator's at the callback
    // the person writes another address and then this one back: the newest line is theirs
    await writeOwnEmail(w, phone, "pat.other@plant.example");
    await writeOwnEmail(w, phone, "pat@plant.example");
    const fin = await finishOf(w, run);
    expect(fin).toMatchObject({ ok: false, status: 403, body: { error: "not_linked" } });
    expect(lastFailure(w)).toMatchObject({ reason: "email_self_written" });
    expect(identityRows(w)).toHaveLength(0);
  });

  it("M1 who wrote it: a self-written copy still makes auto-create refuse an address someone has (email_taken): nobody is made", async () => {
    const w = await ssoWorld();
    await save(w, {
      ...PROVIDER_BODY,
      allowed_domains: ["plant.example"],
      auto_create: true,
      auto_create_site_id: mainSiteId(w.s),
    });
    const eve = await inviteFor(w.admin, "Eve", "technician");
    const eveClient = await pairedOnWorldClock(w, eve.code);
    await writeOwnEmail(w, eveClient, "newbie@plant.example");
    const people = () => [...w.s.runtime.authority.store.scan("person")].length;
    const before = people();
    const run = await signInBy(w, verifiedAs("sub-newbie", "newbie@plant.example"));
    expect(run.cb).toMatchObject({ ok: false, error: "not_linked" });
    expect(lastFailure(w)).toMatchObject({ reason: "email_taken" });
    expect(people()).toBe(before);
    expect(identityRows(w)).toHaveLength(0);
  });
});

// ----- the iPhone app (pass C, contracts §120.14) ----------------------------------------------

describe("POST /api/sso/app-callback (contracts §120.14)", () => {
  /** `start` as the app's page sends it (`client: "app"`, no `Origin`), then the IdP's authorize step. */
  async function appFlow(w: SsoWorld, identity: FakeIdentity, over: { ip?: string } = {}) {
    const device = await newDevice();
    const tab_secret = randomToken();
    const answer = await call(
      w,
      "POST",
      "/api/sso/start",
      { node: device, tab_binding: ssoHash("tab", tab_secret), client: "app" },
      { ip: over.ip ?? IP },
    );
    if (answer.status !== 200) return { answer, device, tab_secret };
    const started = answer.body as unknown as SsoStarted;
    const back = await authorizeAt(w, started, identity);
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(back)) if (value !== null) query.set(key, value);
    return { answer, device, tab_secret, started, back, url: `${SSO_APP_REDIRECT_URI}?${query}` };
  }
  type AppRun = Awaited<ReturnType<typeof appFlow>> & {
    started: SsoStarted;
    url: string;
    back: Record<string, string | null>;
  };

  const appCallback = (
    w: SsoWorld,
    run: AppRun,
    over: { flow_id?: string; url?: string | null; tab_secret?: string; ip?: string } = {},
  ) =>
    call(
      w,
      "POST",
      "/api/sso/app-callback",
      {
        flow_id: over.flow_id ?? run.started.flow_id,
        url: over.url === undefined ? run.url : over.url,
        tab_secret: over.tab_secret ?? run.tab_secret,
      },
      { ip: over.ip ?? IP },
    );

  const appWorld = () => ssoWorld({ provider: { app_enabled: true } });
  const flowOf = (w: SsoWorld, run: AppRun) =>
    flowRows(w).find((f) => f.id === run.started.flow_id);

  it("start with client app and app_enabled off: 409 app_off over HTTP", async () => {
    const w = await ssoWorld();
    const run = await appFlow(w, tomClaims());
    expect(run.answer).toMatchObject({ status: 409, body: { error: "app_off" } });
    expect(flowRows(w)).toHaveLength(0);
  });

  it("happy path: start (no Origin) → the IdP → app-callback answers the /api/pair body, no ticket, sign_in { method: sso } audited", async () => {
    const w = await appWorld();
    const run = (await appFlow(w, tomClaims())) as AppRun;
    expect(new URL(String(run.answer.body.authorize_url)).searchParams.get("redirect_uri")).toBe(
      SSO_APP_REDIRECT_URI,
    );
    expect(flowOf(w, run)).toMatchObject({ client: "app", redirect_uri: SSO_APP_REDIRECT_URI });
    const fin = await appCallback(w, run);
    expect(fin.status).toBe(200);
    expect(fin.headers.get("cache-control")).toBe("no-store");
    expect(fin.body).toMatchObject({
      person_id: w.tom.person_id,
      node_id: run.device.node_id,
      instance_id: w.s.instanceId,
      epoch: w.s.runtime.epoch,
      fingerprint: FINGERPRINT,
    });
    expect(typeof fin.body.token).toBe("string");
    const me = await call(w, "GET", "/api/session", undefined, { token: String(fin.body.token) });
    expect(me.body).toMatchObject({ person_id: w.tom.person_id });
    expect(flowOf(w, run)).toMatchObject({ status: "done", ticket_hash: null });
    expect(auditAll(w, "sign_in")[0]).toMatchObject({
      who: w.tom.person_id,
      detail: { method: "sso", linked_by: "email" },
    });
  });

  it("a url that does not begin exactly with the redirect address and a question mark: 400 invalid, the flow untouched", async () => {
    const w = await appWorld();
    const run = (await appFlow(w, tomClaims())) as AppRun;
    const query = run.url.slice(SSO_APP_REDIRECT_URI.length);
    for (const url of [
      `https://qr.linekeeper.net/sso/callbackx${query}`,
      `http://qr.linekeeper.net/sso/callback${query}`,
      `https://evil.example/sso/callback${query}`,
      ` ${run.url}`,
      SSO_APP_REDIRECT_URI,
      null,
    ]) {
      const a = await appCallback(w, run, { url });
      expect(a, String(url)).toMatchObject({ status: 400, body: { error: "invalid" } });
    }
    expect(flowOf(w, run)).toMatchObject({ status: "started" });
    expect((await appCallback(w, run)).status).toBe(200);
  });

  it("a wrong tab_secret is checked before the state: 403 sso_refused, the flow failed, the right secret after it is refused", async () => {
    const w = await appWorld();
    const run = (await appFlow(w, tomClaims())) as AppRun;
    // the state is wrong too: the reason recorded is the tab's
    const bad = run.url.replace(/state=[^&]*/, "state=nope");
    const a = await appCallback(w, run, { url: bad, tab_secret: "not-the-tab" });
    expect(a).toMatchObject({ status: 403, body: { error: "sso_refused" } });
    expect(flowOf(w, run)).toMatchObject({ status: "failed", error: "sso_refused" });
    expect(lastFailure(w)).toMatchObject({ error: "sso_refused", reason: "tab_binding" });
    expect((await appCallback(w, run)).body).toEqual({ error: "sso_refused" });
    expect(auditAll(w, "sign_in")).toHaveLength(0);
  });

  it("a wrong or missing state: 403 sso_refused, the flow failed, no session", async () => {
    const w = await appWorld();
    const run = (await appFlow(w, tomClaims())) as AppRun;
    const bad = run.url.replace(/state=[^&]*/, "state=nope");
    expect(await appCallback(w, run, { url: bad })).toMatchObject({
      status: 403,
      body: { error: "sso_refused" },
    });
    expect(flowOf(w, run)).toMatchObject({ status: "failed" });
    expect(lastFailure(w)).toMatchObject({ reason: "state" });
    expect((await appCallback(w, run)).status).toBe(403);
    expect(auditAll(w, "sign_in")).toHaveLength(0);
    const none = (await appFlow(w, claimsOf(w, 1))) as AppRun;
    const stripped = `${SSO_APP_REDIRECT_URI}?code=${none.back.code}`;
    expect((await appCallback(w, none, { url: stripped })).body).toEqual({ error: "sso_refused" });
  });

  it("a replay of a used flow, an unknown flow and a web flow are the same 403 sso_refused", async () => {
    const w = await appWorld();
    const run = (await appFlow(w, tomClaims())) as AppRun;
    expect((await appCallback(w, run)).status).toBe(200);
    const sessions = w.s.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM session")?.n;
    expect(await appCallback(w, run)).toMatchObject({
      status: 403,
      body: { error: "sso_refused" },
    });
    expect(await appCallback(w, run, { flow_id: "no-such-flow" })).toMatchObject({
      status: 403,
      body: { error: "sso_refused" },
    });
    expect(w.s.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM session")?.n).toBe(
      sessions,
    );
    const web = await routeFlow(w, claimsOf(w, 1));
    const asApp = `${SSO_APP_REDIRECT_URI}?code=${web.back.code}&state=${web.back.state}`;
    const cross = await call(
      w,
      "POST",
      "/api/sso/app-callback",
      { flow_id: web.started.flow_id, url: asApp, tab_secret: web.tab_secret },
      { ip: IP },
    );
    expect(cross).toMatchObject({ status: 403, body: { error: "sso_refused" } });
  });

  it("an IdP error and a refused identity answer 403 with the fragment code and fail the flow", async () => {
    const w = await appWorld();
    const run = (await appFlow(w, {
      ...tomClaims(),
      sub: "sub-stranger",
      email: "stranger@elsewhere.example",
    })) as AppRun;
    const a = await appCallback(w, run);
    expect(a.status).toBe(403);
    expect(flowOf(w, run)).toMatchObject({
      status: "failed",
      error: (a.body as { error: string }).error,
    });
    expect(auditAll(w, "sign_in")).toHaveLength(0);
    const denied = (await appFlow(w, tomClaims())) as AppRun;
    const url = `${SSO_APP_REDIRECT_URI}?error=access_denied&state=${denied.back.state}`;
    expect(await appCallback(w, denied, { url })).toMatchObject({
      status: 403,
      body: { error: "cancelled" },
    });
  });

  it("the web flow is unaffected: the app's state at /api/sso/callback is expired, a web sign-in still finishes", async () => {
    const w = await appWorld();
    const app = (await appFlow(w, tomClaims())) as AppRun;
    const cb = await routeCallback(w, app.back);
    expect(errorOf(cb)).toBe("expired");
    expect(flowOf(w, app)).toMatchObject({ status: "started" });
    expect((await appCallback(w, app)).status).toBe(200);
    const web = await routeFlow(w, claimsOf(w, 1));
    expect(web.ticket).not.toBeNull();
    expect((await finishVia(w, web)).status).toBe(200);
  });

  it("the finish limiter: 10 refusals per 10 minutes, then 429 with Retry-After; a body that is no object is 400", async () => {
    const w = await appWorld();
    const run = (await appFlow(w, tomClaims())) as AppRun;
    for (let i = 0; i < 10; i++) {
      expect((await appCallback(w, run, { tab_secret: "wrong" })).status).toBe(403);
    }
    const blocked = await appCallback(w, run);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("600");
    const other = await call(w, "POST", "/api/sso/app-callback", [], { ip: "10.9.9.8" });
    expect(other).toMatchObject({ status: 400, body: { error: "invalid" } });
  });
});
