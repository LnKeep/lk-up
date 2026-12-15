// The OIDC client (contracts §120.4–120.6) against the fake IdP of `sso-testkit.ts`: RFC 7636's PKCE
// vector, the basic-auth encoding of a secret, every discovery and JWKS refusal, the code exchange,
// and the ID token — RS256 and ES256 accepted, each misbehaviour of the section refused with its
// reason, the key rotation refetched once. No network and no real timers: `fetch` is the fake (or a
// stub), the clock is a number.

import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  base64urlDecode,
  base64urlEncode,
  basicAuthHeader,
  buildAuthorizeUrl,
  classifyIdpError,
  codeChallenge,
  discoverIssuer,
  discoveryUrl,
  exchangeCode,
  fetchJwks,
  type IdTokenReason,
  issParamOk,
  isTokenRefusal,
  jwksRefresher,
  newFlowSecrets,
  SSO_ALGS,
  SSO_APP_REDIRECT_URI,
  SSO_CACHE_MS,
  SSO_CLOCK_SKEW_S,
  SSO_DOC_MAX_BYTES,
  SSO_FETCH_TIMEOUT_MS,
  SSO_FLOW_TTL_MS,
  SSO_FLOWS_LIVE_MAX,
  SSO_IAT_MAX_AGE_S,
  SSO_ID_TOKEN_MAX,
  SSO_JWKS_MISS_MS,
  SSO_SCOPE,
  SSO_SESSION_DAYS,
  SSO_TICKET_TTL_MS,
  SSO_TOKEN_MAX_BYTES,
  type SsoAuthMethod,
  type SsoHttpDeps,
  type SsoJwks,
  ssoCacheStale,
  testSsoProvider,
  usableKeys,
  verifyIdToken,
} from "./sso-oidc.ts";
import {
  createFakeIdp,
  FAKE_MISBEHAVIOURS,
  type FakeDiscoveryOptions,
  type FakeIdentity,
  type FakeIdp,
  type FakeMisbehaviour,
} from "./sso-testkit.ts";
import type { FetchLike } from "./telegram.ts";

const NOW = Date.UTC(2026, 9, 4, 12, 0, 0);
const ISSUER = "https://idp.plant.example/realms/plant";
const CLIENT_ID = "lkup-client";
const SECRET = "s3cr:et%pass";
const VERSION = "9.9.9-test";
const NONCE = "flow-nonce-0123456789";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"; // RFC 7636 appendix B
const REDIRECT_URI = "https://plant.example/api/sso/callback";
const JWKS_URI = `${ISSUER}/jwks`;
const PERSON: FakeIdentity = {
  sub: "sub-1",
  email: "ana@plant.example",
  email_verified: true,
  name: "Ana",
};

function fakeIdp(
  alg: "RS256" | "ES256",
  discovery?: FakeDiscoveryOptions,
  issuer = ISSUER,
): FakeIdp {
  return createFakeIdp({
    issuer,
    alg,
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    now: () => NOW,
    discovery,
  });
}
const depsOf = (idp: FakeIdp): SsoHttpDeps => ({ fetch: idp.fetch, version: VERSION });
const jwksRequests = (idp: FakeIdp): number =>
  idp.seen.filter((s) => s.path.endsWith("/jwks")).length;

/** A `fetch` that answers every call the same way and records what it was asked. */
function stub(answer: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit & { tls?: { ca: string } } }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init: (init ?? {}) as RequestInit & { tls?: { ca: string } } });
    return answer();
  };
  return { fetch, calls, deps: { fetch, version: VERSION } as SsoHttpDeps };
}
const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const throwing = (err: unknown) => stub(() => Promise.reject(err));
const failsIfCalled = () =>
  stub(() => {
    throw new Error("no request expected");
  });

const GOOD_DOC = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: JWKS_URI,
};

async function jwksOf(idp: FakeIdp): Promise<SsoJwks> {
  const got = await fetchJwks({ jwks_uri: JWKS_URI, ca_pem: null }, depsOf(idp));
  if (!got.ok) throw new Error(`jwks: ${got.error}`);
  return got.jwks;
}
const verify = (
  token: string,
  jwks: SsoJwks | null,
  extra: Partial<Parameters<typeof verifyIdToken>[1]> = {},
) =>
  verifyIdToken(token, {
    issuer: ISSUER,
    clientId: CLIENT_ID,
    nonce: NONCE,
    jwks,
    algs: null,
    now: NOW,
    ...extra,
  });
const mint = (idp: FakeIdp, identity: Partial<FakeIdentity> = {}, no_kid = false): string =>
  idp.mintIdToken({ ...PERSON, ...identity }, { nonce: NONCE, no_kid });

/** `/authorize` at the fake, as the browser would follow it: the `Location` it answers. */
async function authorize(idp: FakeIdp, identity: FakeIdentity) {
  idp.queue(identity);
  const url = buildAuthorizeUrl({
    authorization_endpoint: `${ISSUER}/authorize`,
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    state: "state-1",
    nonce: NONCE,
    code_verifier: VERIFIER,
    prompt: null,
  });
  const res = await idp.fetch(url, { redirect: "manual" });
  const location = new URL(res.headers.get("location") ?? "https://none.invalid/");
  return { status: res.status, location, code: location.searchParams.get("code") ?? "" };
}
const provider = (
  auth_method: SsoAuthMethod = "client_secret_basic",
  ca_pem: string | null = null,
) => ({
  token_endpoint: `${ISSUER}/token`,
  auth_method,
  client_id: CLIENT_ID,
  client_secret: SECRET,
  ca_pem,
});
const flowOf = (code: string) => ({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT_URI });

// ----- constants ------------------------------------------------------------------------------

describe("the constants of contracts §120", () => {
  it("carry exactly the stated values", () => {
    expect(SSO_FLOW_TTL_MS).toBe(600_000);
    expect(SSO_TICKET_TTL_MS).toBe(60_000);
    expect(SSO_CLOCK_SKEW_S).toBe(120);
    expect(SSO_IAT_MAX_AGE_S).toBe(600);
    expect(SSO_FETCH_TIMEOUT_MS).toBe(10_000);
    expect(SSO_DOC_MAX_BYTES).toBe(262_144);
    expect(SSO_TOKEN_MAX_BYTES).toBe(65_536);
    expect(SSO_ID_TOKEN_MAX).toBe(16_384);
    expect(SSO_CACHE_MS).toBe(86_400_000);
    expect(SSO_JWKS_MISS_MS).toBe(300_000);
    expect(SSO_FLOWS_LIVE_MAX).toBe(1000);
    expect([...SSO_SESSION_DAYS]).toEqual([7, 30, 90, null]);
    expect([...SSO_ALGS]).toEqual(["RS256", "ES256"]);
    expect(SSO_SCOPE).toBe("openid email profile");
    expect(SSO_APP_REDIRECT_URI).toBe("https://qr.linekeeper.net/sso/callback");
  });
});

// ----- PKCE and the request -------------------------------------------------------------------

describe("PKCE (RFC 7636)", () => {
  it("matches appendix B: the verifier's S256 challenge", () => {
    expect(codeChallenge(VERIFIER)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("makes state, nonce and code_verifier of 43 base64url characters, all different", () => {
    const a = newFlowSecrets();
    const b = newFlowSecrets();
    for (const v of [a.state, a.nonce, a.code_verifier]) expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set([a.state, a.nonce, a.code_verifier, b.state]).size).toBe(4);
  });

  it("builds the authorize URL: the code flow, S256, the flow's values, the endpoint's own query kept", () => {
    const url = new URL(
      buildAuthorizeUrl({
        authorization_endpoint: "https://idp.example/authorize?tenant=t1&state=evil",
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        state: "st",
        nonce: "no",
        code_verifier: VERIFIER,
        prompt: "select_account",
      }),
    );
    const q = url.searchParams;
    expect(`${url.origin}${url.pathname}`).toBe("https://idp.example/authorize");
    expect(q.get("tenant")).toBe("t1");
    expect(q.getAll("state")).toEqual(["st"]);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe(CLIENT_ID);
    expect(q.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(q.get("scope")).toBe("openid email profile");
    expect(q.get("nonce")).toBe("no");
    expect(q.get("code_challenge")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("prompt")).toBe("select_account");
    expect(url.search).toContain("scope=openid%20email%20profile");
  });

  it("sends no prompt unless one is set, and never the verifier itself", () => {
    const text = buildAuthorizeUrl({
      authorization_endpoint: "https://idp.example/authorize",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      state: "st",
      nonce: "no",
      code_verifier: VERIFIER,
      prompt: null,
    });
    expect(new URL(text).searchParams.has("prompt")).toBe(false);
    expect(text).not.toContain(VERIFIER);
  });

  it("discovers at the issuer minus one trailing slash", () => {
    expect(discoveryUrl("https://idp.example/realms/x/")).toBe(
      "https://idp.example/realms/x/.well-known/openid-configuration",
    );
    expect(discoveryUrl("https://idp.example")).toBe(
      "https://idp.example/.well-known/openid-configuration",
    );
  });
});

describe("client authentication", () => {
  it("encodes the id and the secret before base64 (RFC 6749 §2.3.1): a ':' and a '%' in the secret", () => {
    const header = basicAuthHeader(CLIENT_ID, "p:a%ss");
    expect(header.startsWith("Basic ")).toBe(true);
    expect(Buffer.from(header.slice(6), "base64").toString("utf8")).toBe(`${CLIENT_ID}:p%3Aa%25ss`);
  });

  it("form-encodes spaces as '+' and leaves unreserved characters alone", () => {
    const decoded = Buffer.from(
      basicAuthHeader("my app", "a b~*-._").slice(6),
      "base64",
    ).toString();
    expect(decoded).toBe("my+app:a+b%7E*-._");
  });
});

describe("base64url", () => {
  it("round-trips and refuses padding, other alphabets and stray trailing bits", () => {
    const bytes = new Uint8Array([251, 255, 190, 1, 2]);
    expect(base64urlDecode(base64urlEncode(bytes))).toEqual(bytes);
    expect(base64urlDecode("+/==")).toBeNull();
    expect(base64urlDecode("QQ==")).toBeNull();
    expect(base64urlDecode("QR")).toBeNull(); // 'Q' decodes with unused bits set
    expect(base64urlDecode("A")).toBeNull();
    expect(base64urlDecode("")).toEqual(new Uint8Array(0));
  });
});

// ----- discovery (§120.4) ---------------------------------------------------------------------

describe("discovery", () => {
  it("accepts a clean provider and keeps those fields only", async () => {
    const idp = fakeIdp("RS256");
    const got = await discoverIssuer({ issuer: ISSUER, ca_pem: null }, depsOf(idp));
    expect(got).toEqual({
      ok: true,
      discovery: {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: JWKS_URI,
        algs: ["RS256"],
        auth_method: "client_secret_basic",
      },
    });
  });

  it("asks once, with GET, no redirect followed, a timeout, the JSON Accept and the User-Agent", async () => {
    const s = stub(() => jsonResponse(GOOD_DOC));
    await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps);
    expect(s.calls).toHaveLength(1);
    const call = s.calls[0];
    expect(call?.url).toBe(`${ISSUER}/.well-known/openid-configuration`);
    expect(call?.init.method).toBe("GET");
    expect(call?.init.redirect).toBe("manual");
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(call?.init.headers).toMatchObject({
      Accept: "application/json",
      "User-Agent": `LineKeeperUp/${VERSION}`,
    });
  });

  it("adds tls.ca only when the provider has a CA, and puts nothing else in tls", async () => {
    const without = stub(() => jsonResponse(GOOD_DOC));
    await discoverIssuer({ issuer: ISSUER, ca_pem: null }, without.deps);
    expect(without.calls[0]?.init.tls).toBeUndefined();
    const withCa = stub(() => jsonResponse(GOOD_DOC));
    await discoverIssuer({ issuer: ISSUER, ca_pem: "-----BEGIN CERTIFICATE-----x" }, withCa.deps);
    expect(withCa.calls[0]?.init.tls).toEqual({ ca: "-----BEGIN CERTIFICATE-----x" });
  });

  it("reaches an issuer stored with a trailing slash at the URL without it", async () => {
    const idp = fakeIdp("ES256", undefined, `${ISSUER}/`);
    const got = await discoverIssuer({ issuer: `${ISSUER}/`, ca_pem: null }, depsOf(idp));
    expect(got.ok).toBe(true);
    expect(idp.seen[0]?.path).toBe("/realms/plant/.well-known/openid-configuration");
  });

  describe("refuses, asking nothing, an issuer that is", () => {
    it.each([
      ["http:", "http://idp.plant.example", "url_scheme"],
      ["not a URL", "not a url", "url_invalid"],
      ["with a query", `${ISSUER}?x=1`, "url_invalid"],
      ["with a fragment", `${ISSUER}#x`, "url_invalid"],
      ["with credentials", "https://user:pw@idp.plant.example", "url_credentials"],
      ["link-local", "https://169.254.169.254/", "url_link_local"],
      ["a scheme of another kind", "ftp://idp.plant.example", "url_scheme"],
    ])("%s", async (_name, issuer, error) => {
      const s = failsIfCalled();
      expect(await discoverIssuer({ issuer, ca_pem: null }, s.deps)).toEqual({ ok: false, error });
      expect(s.calls).toHaveLength(0);
    });

    it("this server's own listener", async () => {
      const s = failsIfCalled();
      const got = await discoverIssuer(
        { issuer: "https://127.0.0.1:9443", ca_pem: null },
        { ...s.deps, self: { port: 9443, hosts: [] } },
      );
      expect(got).toEqual({ ok: false, error: "url_self" });
    });
  });

  describe("a failed request is discovery_unreachable with only connect, timeout or tls", () => {
    it("timeout", async () => {
      const s = throwing(new DOMException("The operation timed out", "TimeoutError"));
      expect(await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps)).toEqual({
        ok: false,
        error: "discovery_unreachable",
        detail: "timeout",
      });
    });
    it("tls", async () => {
      const s = throwing(
        Object.assign(new Error("self signed"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
      );
      expect(await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps)).toEqual({
        ok: false,
        error: "discovery_unreachable",
        detail: "tls",
      });
    });
    it("connect, and the error's message is not carried", async () => {
      const s = throwing(
        Object.assign(new Error("connect to 10.1.2.3 secret"), { code: "ECONNREFUSED" }),
      );
      const got = await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps);
      expect(got).toEqual({ ok: false, error: "discovery_unreachable", detail: "connect" });
      expect(JSON.stringify(got)).not.toContain("10.1.2.3");
    });
  });

  it("refuses an HTTP error as discovery_http with its status, never the body", async () => {
    const idp = fakeIdp("RS256", { status: 503 });
    const got = await discoverIssuer({ issuer: ISSUER, ca_pem: null }, depsOf(idp));
    expect(got).toEqual({ ok: false, error: "discovery_http", http_status: 503 });
    const s = stub(() => jsonResponse("secret body", 404));
    const other = await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps);
    expect(JSON.stringify(other)).not.toContain("secret");
    expect(other).toMatchObject({ error: "discovery_http", http_status: 404 });
  });

  it("refuses a 3xx as discovery_redirect, and follows nothing", async () => {
    const idp = fakeIdp("RS256", { redirect: true });
    const got = await discoverIssuer({ issuer: ISSUER, ca_pem: null }, depsOf(idp));
    expect(got).toEqual({ ok: false, error: "discovery_redirect", http_status: 302 });
    expect(idp.seen).toHaveLength(1);
  });

  describe("refuses a document that is not usable as discovery_invalid", () => {
    it("not JSON", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { not_json: true })),
      );
      expect(got).toEqual({ ok: false, error: "discovery_invalid" });
    });
    it("larger than SSO_DOC_MAX_BYTES", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { oversize: true })),
      );
      expect(got).toEqual({ ok: false, error: "discovery_invalid" });
    });
    it("a JSON array", async () => {
      const s = stub(() => jsonResponse([GOOD_DOC]));
      expect(await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps)).toEqual({
        ok: false,
        error: "discovery_invalid",
      });
    });
    it("without an issuer", async () => {
      const { issuer: _gone, ...rest } = GOOD_DOC;
      const s = stub(() => jsonResponse(rest));
      expect(await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps)).toEqual({
        ok: false,
        error: "discovery_invalid",
      });
    });
    it("whose response types lack code", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { response_types: ["id_token", "token"] })),
      );
      expect(got).toEqual({ ok: false, error: "discovery_invalid" });
    });
  });

  describe("compares the issuer as a string (issuer_mismatch)", () => {
    it("another issuer, and says which", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { issuer: "https://login.example/common/v2.0" })),
      );
      expect(got).toEqual({
        ok: false,
        error: "issuer_mismatch",
        discovered: "https://login.example/common/v2.0",
      });
    });
    it("a stray trailing slash", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { trailing_slash: true })),
      );
      expect(got).toEqual({ ok: false, error: "issuer_mismatch", discovered: `${ISSUER}/` });
    });
  });

  describe("refuses an endpoint as endpoint_invalid, naming it", () => {
    it("http: endpoints", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { http_endpoints: true })),
      );
      expect(got).toEqual({
        ok: false,
        error: "endpoint_invalid",
        which: "authorization_endpoint",
      });
    });
    it("a link-local jwks_uri", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { link_local_jwks: true })),
      );
      expect(got).toEqual({ ok: false, error: "endpoint_invalid", which: "jwks_uri" });
    });
    it("the own listener as jwks_uri", async () => {
      const idp = fakeIdp("RS256", { jwks_uri: "https://127.0.0.1:9443/jwks" });
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        { ...depsOf(idp), self: { port: 9443, hosts: [] } },
      );
      expect(got).toEqual({ ok: false, error: "endpoint_invalid", which: "jwks_uri" });
    });
    it("a missing token_endpoint", async () => {
      const { token_endpoint: _gone, ...rest } = GOOD_DOC;
      const s = stub(() => jsonResponse(rest));
      expect(await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps)).toEqual({
        ok: false,
        error: "endpoint_invalid",
        which: "token_endpoint",
      });
    });
    it("an endpoint with a fragment", async () => {
      const s = stub(() => jsonResponse({ ...GOOD_DOC, token_endpoint: `${ISSUER}/token#x` }));
      expect(await discoverIssuer({ issuer: ISSUER, ca_pem: null }, s.deps)).toMatchObject({
        error: "endpoint_invalid",
        which: "token_endpoint",
      });
    });
  });

  describe("PKCE", () => {
    it("refuses methods without S256 as pkce_unsupported", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { pkce_methods: ["plain"] })),
      );
      expect(got).toEqual({ ok: false, error: "pkce_unsupported" });
    });
    it("goes on when the document does not list methods (PKCE is sent anyway)", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { pkce_methods: [] })),
      );
      expect(got.ok).toBe(true);
    });
  });

  describe("algorithms", () => {
    it("refuses a list without RS256 or ES256 as alg_unsupported", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { algs: ["PS256", "EdDSA"] })),
      );
      expect(got).toEqual({ ok: false, error: "alg_unsupported" });
    });
    it("keeps the listed algorithms we speak", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { algs: ["PS256", "ES256", "RS256", "HS256"] })),
      );
      expect(got.ok && got.discovery.algs).toEqual(["RS256", "ES256"]);
    });
    it("takes both when the document does not list them", async () => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { algs: [] })),
      );
      expect(got.ok && got.discovery.algs).toEqual(["RS256", "ES256"]);
    });
  });

  describe("the authentication method", () => {
    const method = async (auth_methods: string[]) => {
      const got = await discoverIssuer(
        { issuer: ISSUER, ca_pem: null },
        depsOf(fakeIdp("RS256", { auth_methods })),
      );
      return got.ok ? got.discovery.auth_method : got.error;
    };
    it("is basic when listed, even beside post", async () => {
      expect(await method(["client_secret_post", "client_secret_basic"])).toBe(
        "client_secret_basic",
      );
    });
    it("is post when basic is not listed", async () => {
      expect(await method(["private_key_jwt", "client_secret_post"])).toBe("client_secret_post");
    });
    it("is basic when the document lists none", async () => {
      expect(await method([])).toBe("client_secret_basic");
    });
    it("is refused without basic or post (auth_method_unsupported)", async () => {
      expect(await method(["private_key_jwt", "tls_client_auth"])).toBe("auth_method_unsupported");
    });
  });
});

// ----- the keys (§120.4) ----------------------------------------------------------------------

describe("the JWKS", () => {
  it.each(["RS256", "ES256"] as const)("keeps the usable %s key", async (alg) => {
    const idp = fakeIdp(alg);
    const jwks = await jwksOf(idp);
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]?.kty).toBe(alg === "RS256" ? "RSA" : "EC");
  });

  it("keeps only kty, kid and the public members of a key", async () => {
    const jwks = await jwksOf(fakeIdp("RS256"));
    expect(Object.keys(jwks.keys[0] ?? {}).sort()).toEqual(["e", "kid", "kty", "n"]);
  });

  it("refuses an RSA 1024 key as jwks_invalid", async () => {
    const got = await fetchJwks(
      { jwks_uri: JWKS_URI, ca_pem: null },
      depsOf(fakeIdp("RS256", { rsa_1024: true })),
    );
    expect(got).toEqual({ ok: false, error: "jwks_invalid" });
  });

  it("refuses a document with no key, one that is not JSON and one over the cap as jwks_invalid", async () => {
    for (const d of [{ jwks_empty: true }, { jwks_not_json: true }, { jwks_oversize: true }]) {
      const got = await fetchJwks(
        { jwks_uri: JWKS_URI, ca_pem: null },
        depsOf(fakeIdp("RS256", d)),
      );
      expect(got).toEqual({ ok: false, error: "jwks_invalid" });
    }
  });

  it("answers jwks_http with the status and jwks_redirect for a 3xx, following nothing", async () => {
    const http = await fetchJwks(
      { jwks_uri: JWKS_URI, ca_pem: null },
      depsOf(fakeIdp("RS256", { jwks_status: 500 })),
    );
    expect(http).toEqual({ ok: false, error: "jwks_http", http_status: 500 });
    const idp = fakeIdp("RS256", { jwks_redirect: true });
    const redirect = await fetchJwks({ jwks_uri: JWKS_URI, ca_pem: null }, depsOf(idp));
    expect(redirect).toEqual({ ok: false, error: "jwks_redirect", http_status: 302 });
    expect(idp.seen).toHaveLength(1);
  });

  it("answers jwks_unreachable with connect, timeout or tls", async () => {
    const t = throwing(new DOMException("x", "AbortError"));
    expect(await fetchJwks({ jwks_uri: JWKS_URI, ca_pem: null }, t.deps)).toEqual({
      ok: false,
      error: "jwks_unreachable",
      detail: "timeout",
    });
  });

  it("checks jwks_uri again at fetch time (link-local) and asks nothing", async () => {
    const s = failsIfCalled();
    expect(
      await fetchJwks({ jwks_uri: "https://169.254.169.254/jwks", ca_pem: null }, s.deps),
    ).toEqual({
      ok: false,
      error: "endpoint_invalid",
      which: "jwks_uri",
    });
  });

  it("uses only RSA ≥ 2048 bits and EC P-256 with use absent or sig, the first 50", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({
      format: "jwk",
    });
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({
      format: "jwk",
    });
    const keys = [
      { ...ec, kid: "enc", use: "enc" },
      { ...p384, kid: "p384" },
      { kty: "OKP", crv: "Ed25519", x: "AAAA", kid: "okp" },
      { ...ec, kid: "sig", use: "sig" },
      { ...ec, kid: "unused-use" },
      "not an object",
      null,
      ...Array.from({ length: 60 }, (_, i) => ({ ...ec, kid: `many-${i}` })),
    ];
    const usable = usableKeys({ keys });
    expect(usable).toHaveLength(50);
    expect(usable.slice(0, 2).map((k) => k.kid)).toEqual(["sig", "unused-use"]);
    expect(usable.some((k) => ["enc", "p384", "okp"].includes(k.kid ?? ""))).toBe(false);
    expect(usableKeys(null)).toEqual([]);
    expect(usableKeys({ keys: "x" })).toEqual([]);
  });

  it("says when a cached copy is older than 24 hours", () => {
    expect(ssoCacheStale(null, NOW)).toBe(true);
    expect(ssoCacheStale(NOW - SSO_CACHE_MS, NOW)).toBe(false);
    expect(ssoCacheStale(NOW - SSO_CACHE_MS - 1, NOW)).toBe(true);
  });
});

describe("Test (discovery, then the keys)", () => {
  it("answers the facts of §120.4 and keeps the two documents for the caller", async () => {
    const got = await testSsoProvider({ issuer: ISSUER, ca_pem: null }, depsOf(fakeIdp("ES256")));
    expect(got).toMatchObject({
      ok: true,
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      keys: 1,
      algs: ["ES256"],
      auth_method: "client_secret_basic",
    });
  });

  it("stops at the first refusal (a bad document before any key)", async () => {
    const idp = fakeIdp("RS256", { trailing_slash: true });
    const got = await testSsoProvider({ issuer: ISSUER, ca_pem: null }, depsOf(idp));
    expect(got).toMatchObject({ ok: false, error: "issuer_mismatch" });
    expect(jwksRequests(idp)).toBe(0);
  });

  it("answers a key refusal after a good discovery", async () => {
    const got = await testSsoProvider(
      { issuer: ISSUER, ca_pem: null },
      depsOf(fakeIdp("RS256", { jwks_empty: true })),
    );
    expect(got).toEqual({ ok: false, error: "jwks_invalid" });
  });
});

// ----- the exchange (§120.5) ------------------------------------------------------------------

describe("the callback's parameters", () => {
  it("takes an absent iss or the flow's own, and refuses any other (iss_param)", async () => {
    expect(issParamOk(undefined, ISSUER)).toBe(true);
    expect(issParamOk(null, ISSUER)).toBe(true);
    expect(issParamOk(ISSUER, ISSUER)).toBe(true);
    expect(issParamOk(`${ISSUER}/`, ISSUER)).toBe(false);
    expect(issParamOk("", ISSUER)).toBe(false);
  });

  it("iss_param: the fake IdP's mix-up redirect carries an iss that is refused", async () => {
    const idp = fakeIdp("RS256");
    const back = await authorize(idp, { ...PERSON, misbehave: "iss_param" });
    expect(back.status).toBe(302);
    expect(back.location.searchParams.get("code")).not.toBe("");
    expect(issParamOk(back.location.searchParams.get("iss"), ISSUER)).toBe(false);
  });

  it("deny: the IdP's access_denied is cancelled, the description is not looked at", async () => {
    const idp = fakeIdp("RS256");
    const back = await authorize(idp, { ...PERSON, misbehave: "deny" });
    expect(back.location.searchParams.get("code")).toBeNull();
    const error = back.location.searchParams.get("error") ?? "";
    expect(classifyIdpError(error)).toEqual({ error: "cancelled", idp_code: "access_denied" });
  });

  it("calls any other IdP error idp_error, with its code only when it is [a-z_]{1,64}", () => {
    expect(classifyIdpError("server_error")).toEqual({
      error: "idp_error",
      idp_code: "server_error",
    });
    expect(classifyIdpError("Access Denied!")).toEqual({ error: "idp_error", idp_code: "other" });
    expect(classifyIdpError("a".repeat(65))).toEqual({ error: "idp_error", idp_code: "other" });
    expect(classifyIdpError("")).toEqual({ error: "idp_error", idp_code: "other" });
  });
});

describe("the code exchange", () => {
  it("redeems a code with basic authentication and returns the ID token only", async () => {
    const idp = fakeIdp("RS256");
    const { code } = await authorize(idp, PERSON);
    const got = await exchangeCode(provider(), flowOf(code), depsOf(idp));
    expect(got.ok).toBe(true);
    expect(Object.keys(got).sort()).toEqual(["id_token", "ok"]);
    const req = idp.seen.at(-1);
    expect(req?.method).toBe("POST");
    expect(req?.headers.authorization).toBe(basicAuthHeader(CLIENT_ID, SECRET));
    expect(req?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const form = new URLSearchParams(req?.body);
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
      client_id: CLIENT_ID,
    });
    const claims = await verify((got.ok && got.id_token) || "", await jwksOf(idp));
    expect(claims).toMatchObject({ sub: "sub-1", email: "ana@plant.example" });
  });

  it("sends the secret in the form for client_secret_post, and no Authorization", async () => {
    const idp = fakeIdp("ES256");
    const { code } = await authorize(idp, PERSON);
    const got = await exchangeCode(provider("client_secret_post"), flowOf(code), depsOf(idp));
    expect(got.ok).toBe(true);
    const req = idp.seen.at(-1);
    expect(req?.headers.authorization).toBeUndefined();
    expect(new URLSearchParams(req?.body).get("client_secret")).toBe(SECRET);
  });

  it("makes the request of §120.4: no redirect followed, a timeout, JSON accepted, the CA when set", async () => {
    const s = stub(() => jsonResponse({ id_token: "a.b.c" }));
    await exchangeCode(provider("client_secret_basic", "PEM-TEXT"), flowOf("c"), s.deps);
    const init = s.calls[0]?.init;
    expect(s.calls[0]?.url).toBe(`${ISSUER}/token`);
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.headers).toMatchObject({
      Accept: "application/json",
      "User-Agent": `LineKeeperUp/${VERSION}`,
    });
    expect(init?.tls).toEqual({ ca: "PEM-TEXT" });
  });

  it("a code works once: the second redemption is exchange_failed with invalid_grant for the audit", async () => {
    const idp = fakeIdp("RS256");
    const { code } = await authorize(idp, PERSON);
    expect((await exchangeCode(provider(), flowOf(code), depsOf(idp))).ok).toBe(true);
    expect(await exchangeCode(provider(), flowOf(code), depsOf(idp))).toEqual({
      ok: false,
      error: "exchange_failed",
      http_status: 400,
      oauth_error: "invalid_grant",
    });
  });

  it("fails when the verifier does not match the challenge, the redirect_uri differs or the secret is wrong", async () => {
    const idp = fakeIdp("RS256");
    const a = await authorize(idp, PERSON);
    expect(
      await exchangeCode(
        provider(),
        { ...flowOf(a.code), code_verifier: `${VERIFIER}x` },
        depsOf(idp),
      ),
    ).toMatchObject({
      ok: false,
      oauth_error: "invalid_grant",
    });
    const b = await authorize(idp, PERSON);
    expect(
      await exchangeCode(
        provider(),
        { ...flowOf(b.code), redirect_uri: `${REDIRECT_URI}?x` },
        depsOf(idp),
      ),
    ).toMatchObject({
      ok: false,
      oauth_error: "invalid_grant",
    });
    const c = await authorize(idp, PERSON);
    expect(
      await exchangeCode({ ...provider(), client_secret: "wrong" }, flowOf(c.code), depsOf(idp)),
    ).toEqual({
      ok: false,
      error: "exchange_failed",
      http_status: 401,
      oauth_error: "invalid_client",
    });
  });

  it("token_error: an OAuth error answer is exchange_failed", async () => {
    const idp = fakeIdp("RS256");
    const { code } = await authorize(idp, { ...PERSON, misbehave: "token_error" });
    expect(await exchangeCode(provider(), flowOf(code), depsOf(idp))).toMatchObject({
      ok: false,
      error: "exchange_failed",
      http_status: 400,
    });
  });

  it("token_redirect: a 3xx from the token endpoint is exchange_failed and is not followed", async () => {
    const idp = fakeIdp("RS256");
    const { code } = await authorize(idp, { ...PERSON, misbehave: "token_redirect" });
    expect(await exchangeCode(provider(), flowOf(code), depsOf(idp))).toEqual({
      ok: false,
      error: "exchange_failed",
      http_status: 302,
    });
    expect(idp.seen.some((s) => s.path === "/elsewhere")).toBe(false);
  });

  it("token_not_json: a 200 that is not JSON is exchange_failed", async () => {
    const idp = fakeIdp("RS256");
    const { code } = await authorize(idp, { ...PERSON, misbehave: "token_not_json" });
    expect(await exchangeCode(provider(), flowOf(code), depsOf(idp))).toMatchObject({
      ok: false,
      error: "exchange_failed",
      http_status: 200,
    });
  });

  it("no_id_token: a 200 object without an id_token is exchange_failed", async () => {
    const idp = fakeIdp("RS256");
    const { code } = await authorize(idp, { ...PERSON, misbehave: "no_id_token" });
    expect(await exchangeCode(provider(), flowOf(code), depsOf(idp))).toMatchObject({
      ok: false,
      error: "exchange_failed",
    });
  });

  it("refuses an id_token that is not a string, and an answer over SSO_TOKEN_MAX_BYTES", async () => {
    const number = stub(() => jsonResponse({ id_token: 7 }));
    expect((await exchangeCode(provider(), flowOf("c"), number.deps)).ok).toBe(false);
    const big = stub(() =>
      jsonResponse(JSON.stringify({ id_token: "a.b.c", pad: "x".repeat(SSO_TOKEN_MAX_BYTES) })),
    );
    expect((await exchangeCode(provider(), flowOf("c"), big.deps)).ok).toBe(false);
  });

  it("a timeout or a TLS error is exchange_failed, saying which and nothing else", async () => {
    const t = throwing(new DOMException("x", "TimeoutError"));
    expect(await exchangeCode(provider(), flowOf("c"), t.deps)).toEqual({
      ok: false,
      error: "exchange_failed",
      detail: "timeout",
    });
    const tls = throwing(Object.assign(new Error("x"), { code: "CERT_HAS_EXPIRED" }));
    expect(await exchangeCode(provider(), flowOf("c"), tls.deps)).toEqual({
      ok: false,
      error: "exchange_failed",
      detail: "tls",
    });
  });

  it("keeps an OAuth error code for the audit only when it is [a-z_]{1,64}", async () => {
    const s = stub(() => jsonResponse({ error: "Bad <script>", error_description: "secret" }, 400));
    const got = await exchangeCode(provider(), flowOf("c"), s.deps);
    expect(got).toEqual({ ok: false, error: "exchange_failed", http_status: 400 });
  });

  it("asks nothing of a token endpoint that is link-local now", async () => {
    const s = failsIfCalled();
    const got = await exchangeCode(
      { ...provider(), token_endpoint: "https://169.254.169.254/token" },
      flowOf("c"),
      s.deps,
    );
    expect(got).toEqual({ ok: false, error: "exchange_failed" });
    expect(s.calls).toHaveLength(0);
  });
});

describe("the fake IdP's control route", () => {
  it("POST /_test/next queues the identity the next /authorize signs in", async () => {
    const idp = fakeIdp("RS256");
    const res = await idp.fetch("https://idp.plant.example/_test/next", {
      method: "POST",
      body: JSON.stringify({ sub: "queued", email: "q@plant.example" }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    const { code } = await authorize(idp, { sub: "second" });
    expect(code).not.toBe("");
    const got = await exchangeCode(provider(), flowOf(code), depsOf(idp));
    const claims = await verify((got.ok && got.id_token) || "", await jwksOf(idp));
    expect(claims).toMatchObject({ sub: "queued" });
  });
});

// ----- the ID token (§120.6) ------------------------------------------------------------------

// The misbehaviours that reach the ID token, with the reason each is refused for.
const TOKEN_REFUSALS: Array<[FakeMisbehaviour, IdTokenReason]> = [
  ["wrong_aud", "aud"],
  ["aud_array_no_azp", "aud"],
  ["wrong_azp", "azp"],
  ["expired", "expired"],
  ["old_iat", "iat"],
  ["future_iat", "iat"],
  ["nbf_future", "nbf"],
  ["bad_signature", "signature"],
  ["alg_none", "alg"],
  ["alg_hs256", "alg"],
  ["alg_ps256", "alg"],
  ["crit", "crit"],
  ["wrong_nonce", "nonce"],
  ["no_nonce", "nonce"],
  ["other_issuer", "iss"],
  ["unknown_kid", "key_not_found"],
  ["rotated", "key_not_found"],
];
// The rest of the list is the callback's and the token endpoint's, tested above.
const OTHER_MISBEHAVIOURS: FakeMisbehaviour[] = [
  "iss_param",
  "deny",
  "token_error",
  "token_redirect",
  "token_not_json",
  "no_id_token",
];

it("the tests cover every misbehaviour of the fake IdP", () => {
  const covered = [...TOKEN_REFUSALS.map(([m]) => m), ...OTHER_MISBEHAVIOURS].sort();
  expect(covered).toEqual([...FAKE_MISBEHAVIOURS].sort());
});

describe.each(["RS256", "ES256"] as const)("the ID token, %s", (alg) => {
  const setup = async (discovery?: FakeDiscoveryOptions) => {
    const idp = fakeIdp(alg, discovery);
    return { idp, jwks: await jwksOf(idp) };
  };

  it("accepts a good token and reads sub, email, email_verified, xms_edov, name, hd and the issuer", async () => {
    const { idp, jwks } = await setup();
    const claims = await verify(
      mint(idp, { xms_edov: true, hd: "plant.example", claims: { groups: ["x"], picture: "p" } }),
      jwks,
    );
    expect(claims).toEqual({
      iss: ISSUER,
      sub: "sub-1",
      email: "ana@plant.example",
      email_verified: true,
      xms_edov: true,
      name: "Ana",
      hd: "plant.example",
    });
  });

  it.each(TOKEN_REFUSALS)("refuses %s with the reason %s", async (misbehave, reason) => {
    const { idp, jwks } = await setup();
    const got = await verify(mint(idp, { misbehave }), jwks);
    expect(isTokenRefusal(got) && got.reason).toBe(reason);
  });

  describe("the rotation of keys", () => {
    it("refetches once for a key published after the copy and accepts the token", async () => {
      const idp2 = fakeIdp(alg);
      const stale = await jwksOf(idp2);
      idp2.rotateKey();
      const before = jwksRequests(idp2);
      const stored: Array<{ jwks: SsoJwks; at: number }> = [];
      const refresh = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: NOW - SSO_JWKS_MISS_MS - 1,
        now: () => NOW,
        deps: depsOf(idp2),
        onFetched: (j, at) => stored.push({ jwks: j, at }),
      });
      const got = await verify(mint(idp2), stale, { refreshJwks: refresh });
      expect(isTokenRefusal(got)).toBe(false);
      expect(jwksRequests(idp2) - before).toBe(1);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.at).toBe(NOW);
      expect(stored[0]?.jwks.keys).toHaveLength(2);
    });

    it("review N2: a token with no kid signed by a rotated key refetches once (the copy older than 5 minutes) and verifies; once, and not within 5 minutes", async () => {
      const idp2 = fakeIdp(alg);
      const stale = await jwksOf(idp2);
      expect(stale.keys).toHaveLength(1);
      // without a refresher the only key of its kind is tried and the signature fails
      idp2.rotateKey();
      const token = mint(idp2, {}, true);
      const bare = await verify(token, stale);
      expect(isTokenRefusal(bare) && bare.reason).toBe("signature");
      // an old copy: one refetch, then the token verifies against the new key
      const before = jwksRequests(idp2);
      const stored: Array<{ jwks: SsoJwks; at: number }> = [];
      const refresh = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: NOW - SSO_JWKS_MISS_MS - 1,
        now: () => NOW,
        deps: depsOf(idp2),
        onFetched: (j, at) => stored.push({ jwks: j, at }),
      });
      const got = await verify(token, stale, { refreshJwks: refresh });
      expect(isTokenRefusal(got)).toBe(false);
      expect(jwksRequests(idp2) - before).toBe(1);
      expect(stored).toHaveLength(1);
      // a fresh copy (within 5 minutes) is not refetched: the signature is refused
      const soon = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: NOW - 60_000,
        now: () => NOW,
        deps: depsOf(idp2),
      });
      const refused = await verify(token, stale, { refreshJwks: soon });
      expect(isTokenRefusal(refused) && refused.reason).toBe("signature");
      expect(jwksRequests(idp2) - before).toBe(1);
    });

    it("review N2: a forged signature of a token with no kid costs one refetch, never more, and stays refused", async () => {
      const { idp, jwks } = await setup();
      const before = jwksRequests(idp);
      const refresh = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: NOW - SSO_JWKS_MISS_MS - 1,
        now: () => NOW,
        deps: depsOf(idp),
      });
      const token = mint(idp, {}, true);
      const [h, p, sig] = token.split(".") as [string, string, string];
      const forged = `${h}.${p}.${sig.slice(0, -4)}AAAA`;
      const got = await verify(forged, jwks, { refreshJwks: refresh });
      expect(isTokenRefusal(got) && got.reason).toBe("signature");
      expect(jwksRequests(idp) - before).toBe(1);
      expect(await refresh()).toBeNull();
      expect(jwksRequests(idp) - before).toBe(1);
    });

    it("refetches only once for one token: an unknown kid that is still unknown is key_not_found", async () => {
      const { idp, jwks } = await setup();
      const before = jwksRequests(idp);
      const refresh = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: NOW - SSO_JWKS_MISS_MS - 1,
        now: () => NOW,
        deps: depsOf(idp),
      });
      const got = await verify(mint(idp, { misbehave: "unknown_kid" }), jwks, {
        refreshJwks: refresh,
      });
      expect(isTokenRefusal(got) && got.reason).toBe("key_not_found");
      expect(jwksRequests(idp) - before).toBe(1);
      expect(await refresh()).toBeNull(); // the refresher is spent
      expect(jwksRequests(idp) - before).toBe(1);
    });

    it("does not refetch a second miss within 5 minutes of the last fetch", async () => {
      const { idp, jwks } = await setup();
      const before = jwksRequests(idp);
      const refresh = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: NOW - 60_000,
        now: () => NOW,
        deps: depsOf(idp),
      });
      const got = await verify(mint(idp, { misbehave: "unknown_kid" }), jwks, {
        refreshJwks: refresh,
      });
      expect(isTokenRefusal(got) && got.reason).toBe("key_not_found");
      expect(jwksRequests(idp)).toBe(before);
    });

    it("the 5 minutes are exclusive: a copy exactly that old is not refetched, one millisecond older is", async () => {
      const { idp } = await setup();
      const before = jwksRequests(idp);
      const exactly = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: NOW - SSO_JWKS_MISS_MS,
        now: () => NOW,
        deps: depsOf(idp),
      });
      expect(await exactly()).toBeNull();
      expect(jwksRequests(idp)).toBe(before);
      const older = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: NOW - SSO_JWKS_MISS_MS - 1,
        now: () => NOW,
        deps: depsOf(idp),
      });
      expect(await older()).not.toBeNull();
      expect(jwksRequests(idp)).toBe(before + 1);
    });

    it("after a refetch the stored time stops the next token's refetch", async () => {
      const { idp, jwks } = await setup();
      let fetchedAt: number | null = NOW - SSO_CACHE_MS;
      const make = () =>
        jwksRefresher({
          jwks_uri: JWKS_URI,
          ca_pem: null,
          fetchedAt,
          now: () => NOW,
          deps: depsOf(idp),
          onFetched: (_j, at) => {
            fetchedAt = at;
          },
        });
      const before = jwksRequests(idp);
      await verify(mint(idp, { misbehave: "unknown_kid" }), jwks, { refreshJwks: make() });
      await verify(mint(idp, { misbehave: "unknown_kid" }), jwks, { refreshJwks: make() });
      expect(jwksRequests(idp) - before).toBe(1);
    });

    it("a refetch that fails is a miss: key_not_found, and the failure is reported", async () => {
      const { idp, jwks } = await setup();
      const failures: string[] = [];
      const dead = throwing(new Error("down"));
      const refresh = jwksRefresher({
        jwks_uri: JWKS_URI,
        ca_pem: null,
        fetchedAt: null,
        now: () => NOW,
        deps: dead.deps,
        onFailed: (f) => failures.push(f.error),
      });
      const got = await verify(mint(idp, { misbehave: "unknown_kid" }), jwks, {
        refreshJwks: refresh,
      });
      expect(isTokenRefusal(got) && got.reason).toBe("key_not_found");
      expect(failures).toEqual(["jwks_unreachable"]);
    });

    it("rotated: after rotateKey publishes the next key the same kind of token verifies", async () => {
      const { idp } = await setup();
      const early = mint(idp, { misbehave: "rotated" });
      idp.rotateKey();
      const jwks = await jwksOf(idp);
      expect(isTokenRefusal(await verify(early, jwks))).toBe(false);
    });
  });

  it("ignores the JWK's own alg, use and key_ops (WebCrypto never sees them)", async () => {
    const { idp, jwks } = await setup();
    const decorated = {
      keys: jwks.keys.map((k) => ({
        ...k,
        alg: alg === "RS256" ? "ES384" : "RS384",
        use: "sig",
        key_ops: ["encrypt"],
      })),
    } as unknown as SsoJwks;
    expect(isTokenRefusal(await verify(mint(idp), decorated))).toBe(false);
  });

  it("ignores the JWK's own alg in the document the IdP serves, too", async () => {
    const idp = fakeIdp(alg);
    const doc = idp.jwks();
    const served = stub(() =>
      jsonResponse({ keys: doc.keys.map((k) => ({ ...k, alg: "PS512", key_ops: ["wrapKey"] })) }),
    );
    const got = await fetchJwks({ jwks_uri: JWKS_URI, ca_pem: null }, served.deps);
    expect(got.ok).toBe(true);
    expect(isTokenRefusal(await verify(mint(idp), got.ok ? got.jwks : null))).toBe(false);
  });

  it("takes the only key of the alg's kind when the token has no kid, and refuses two", async () => {
    const { idp, jwks } = await setup();
    expect(isTokenRefusal(await verify(mint(idp, {}, true), jwks))).toBe(false);
    idp.rotateKey();
    const two = await jwksOf(idp);
    expect(two.keys).toHaveLength(2);
    const got = await verify(mint(idp, {}, true), two);
    expect(isTokenRefusal(got) && got.reason).toBe("key_not_found");
  });

  it("refuses a token without keys at all (nothing fetched yet) as key_not_found", async () => {
    const { idp } = await setup();
    const got = await verify(mint(idp), null);
    expect(isTokenRefusal(got) && got.reason).toBe("key_not_found");
  });

  it("refuses a token the discovery's algorithms do not list", async () => {
    const { idp, jwks } = await setup();
    const other = alg === "RS256" ? ["ES256"] : ["RS256"];
    const got = await verify(mint(idp), jwks, { algs: other });
    expect(isTokenRefusal(got) && got.reason).toBe("alg");
    expect(isTokenRefusal(await verify(mint(idp), jwks, { algs: [alg] }))).toBe(false);
  });

  it("never uses a key from the header: jwk, jku, x5u and x5c", async () => {
    const { jwks } = await setup();
    // A token signed by the attacker's own key, with that key offered in every header spelling.
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const header = {
      alg: "ES256",
      jwk: pair.publicKey.export({ format: "jwk" }),
      jku: "https://evil.example/jwks",
      x5u: "https://evil.example/cert",
      x5c: ["AAAA"],
    };
    const t = Math.floor(NOW / 1000);
    const payload = {
      iss: ISSUER,
      sub: "attacker",
      aud: CLIENT_ID,
      exp: t + 3600,
      iat: t,
      nonce: NONCE,
    };
    const head = `${base64urlEncode(JSON.stringify(header))}.${base64urlEncode(JSON.stringify(payload))}`;
    const sig = createSign("SHA256")
      .update(head)
      .sign({ key: pair.privateKey, dsaEncoding: "ieee-p1363" });
    const forged = `${head}.${base64urlEncode(sig)}`;
    // The IdP's key set is RSA (alg RS256) or EC (alg ES256): either way this signature fails or finds no key.
    const got = await verify(forged, jwks);
    expect(isTokenRefusal(got)).toBe(true);
    expect(isTokenRefusal(got) && ["signature", "key_not_found"].includes(got.reason)).toBe(true);
    // With the attacker's key as the only one in the header and a kid nobody published: no key.
    const withKid = `${base64urlEncode(JSON.stringify({ ...header, kid: "attacker" }))}.${base64urlEncode(JSON.stringify(payload))}`;
    const forged2 = `${withKid}.${base64urlEncode(createSign("SHA256").update(withKid).sign({ key: pair.privateKey, dsaEncoding: "ieee-p1363" }))}`;
    const got2 = await verify(forged2, jwks, { refreshJwks: async () => null });
    expect(isTokenRefusal(got2) && got2.reason).toBe("key_not_found");
  });

  describe("malformed tokens", () => {
    it.each([
      ["empty", ""],
      ["one part", "abc"],
      ["two parts", "abc.def"],
      ["four parts", "a.b.c.d"],
      ["characters outside base64url", "a+b.c/d.e="],
      ["padding", "YQ==.YQ==.YQ=="],
      ["a header that is not JSON", `${base64urlEncode("nope")}.${base64urlEncode("{}")}.AAAA`],
      [
        "a payload that is an array",
        `${base64urlEncode('{"alg":"RS256"}')}.${base64urlEncode("[]")}.AAAA`,
      ],
      ["an empty header", `.${base64urlEncode("{}")}.AAAA`],
    ])("refuses %s as malformed", async (_name, token) => {
      const { jwks } = await setup();
      const got = await verify(token, jwks);
      expect(isTokenRefusal(got) && got.reason).toBe("malformed");
    });

    it("refuses a token over 16 384 characters before decoding anything", async () => {
      const { idp, jwks } = await setup();
      const long = mint(idp, { claims: { pad: "x".repeat(SSO_ID_TOKEN_MAX) } });
      expect(long.length).toBeGreaterThan(SSO_ID_TOKEN_MAX);
      const got = await verify(long, jwks);
      expect(isTokenRefusal(got) && got.reason).toBe("malformed");
    });

    it("accepts a token just under the limit", async () => {
      const { idp, jwks } = await setup();
      const room = SSO_ID_TOKEN_MAX - mint(idp).length;
      const ok = mint(idp, { claims: { pad: "x".repeat(Math.floor((room * 3) / 4) - 20) } });
      expect(ok.length).toBeLessThanOrEqual(SSO_ID_TOKEN_MAX);
      expect(isTokenRefusal(await verify(ok, jwks))).toBe(false);
    });

    it("refuses a token without a signature as signature (its alg is fine)", async () => {
      const { idp, jwks } = await setup();
      const [h, p] = mint(idp).split(".");
      const got = await verify(`${h}.${p}.`, jwks);
      expect(isTokenRefusal(got) && got.reason).toBe("signature");
    });
  });

  describe("the claims, at their limits", () => {
    const refusal = async (claims: Record<string, unknown>) => {
      const { idp, jwks } = await setup();
      const got = await verify(mint(idp, { claims }), jwks);
      return isTokenRefusal(got) ? got.reason : "ok";
    };
    const s = NOW / 1000;

    it("iss must be the flow's, character for character", async () => {
      expect(await refusal({ iss: `${ISSUER}/` })).toBe("iss");
      expect(await refusal({ iss: undefined })).toBe("iss");
    });
    it("aud: a string or an array holding the client; others need azp", async () => {
      expect(await refusal({ aud: [CLIENT_ID] })).toBe("ok");
      expect(await refusal({ aud: [CLIENT_ID, "other"], azp: CLIENT_ID })).toBe("ok");
      expect(await refusal({ aud: [CLIENT_ID, "other"], azp: "other" })).toBe("aud");
      expect(await refusal({ aud: ["other"] })).toBe("aud");
      expect(await refusal({ aud: [CLIENT_ID, 7] })).toBe("aud");
      expect(await refusal({ aud: 7 })).toBe("aud");
      expect(await refusal({ aud: undefined })).toBe("aud");
    });
    it("azp, when present, is the client — null is present", async () => {
      expect(await refusal({ azp: CLIENT_ID })).toBe("ok");
      expect(await refusal({ azp: null })).toBe("azp");
    });
    it("exp must be a number later than now minus 120 seconds", async () => {
      expect(await refusal({ exp: s - 119 })).toBe("ok");
      expect(await refusal({ exp: s - 120 })).toBe("expired");
      expect(await refusal({ exp: String(s + 3600) })).toBe("expired");
      expect(await refusal({ exp: undefined })).toBe("expired");
    });
    it("iat must be a number within [now − 720 s, now + 120 s]", async () => {
      expect(await refusal({ iat: s - 720 })).toBe("ok");
      expect(await refusal({ iat: s - 721 })).toBe("iat");
      expect(await refusal({ iat: s + 120 })).toBe("ok");
      expect(await refusal({ iat: s + 121 })).toBe("iat");
      expect(await refusal({ iat: undefined })).toBe("iat");
      expect(await refusal({ iat: String(s) })).toBe("iat");
    });
    it("nbf, when present, is a number at most now + 120 seconds", async () => {
      expect(await refusal({ nbf: s + 120 })).toBe("ok");
      expect(await refusal({ nbf: s + 121 })).toBe("nbf");
      expect(await refusal({ nbf: "0" })).toBe("nbf");
    });
    it("sub is a string of 1 to 255 characters", async () => {
      expect(await refusal({ sub: "s".repeat(255) })).toBe("ok");
      expect(await refusal({ sub: "s".repeat(256) })).toBe("sub");
      expect(await refusal({ sub: "" })).toBe("sub");
      expect(await refusal({ sub: 7 })).toBe("sub");
      expect(await refusal({ sub: undefined })).toBe("sub");
    });
    it("nonce must be the flow's string, and a flow without one accepts nothing", async () => {
      expect(await refusal({ nonce: 7 })).toBe("nonce");
      const { idp, jwks } = await setup();
      const got = await verify(idp.mintIdToken(PERSON, { nonce: "" }), jwks, { nonce: "" });
      expect(isTokenRefusal(got) && got.reason).toBe("nonce");
    });
    it('reads email_verified and xms_edov as booleans only: the string "true" is not true', async () => {
      const { idp, jwks } = await setup();
      const got = await verify(mint(idp, { email_verified: "true", xms_edov: 1 }), jwks);
      expect(got).toMatchObject({ email_verified: null, xms_edov: null });
    });
    it("reads absent or non-string email, name and hd as null", async () => {
      const { idp, jwks } = await setup();
      const got = await verify(
        idp.mintIdToken(
          { sub: "only-sub", claims: { email: 7, name: ["x"], hd: {} } },
          { nonce: NONCE },
        ),
        jwks,
      );
      expect(got).toEqual({
        iss: ISSUER,
        sub: "only-sub",
        email: null,
        email_verified: null,
        xms_edov: null,
        name: null,
        hd: null,
      });
    });
  });

  it("checks the key type: a token of this alg is not checked against a key of the other kind", async () => {
    const { idp } = await setup();
    const otherIdp = fakeIdp(alg === "RS256" ? "ES256" : "RS256");
    const got = await verify(mint(idp), await jwksOf(otherIdp));
    expect(isTokenRefusal(got) && got.reason).toBe("key_not_found");
  });
});

describe("the ID token, ES256 signatures", () => {
  it("refuses a signature that is not 64 bytes (a DER one, a short one) as signature", async () => {
    const idp = fakeIdp("ES256");
    const jwks = await jwksOf(idp);
    const [h, p] = mint(idp).split(".");
    for (const length of [63, 65, 70, 0]) {
      const sig = base64urlEncode(new Uint8Array(length).fill(7));
      const got = await verify(`${h}.${p}.${sig}`, jwks);
      expect(isTokenRefusal(got) && got.reason).toBe("signature");
    }
  });
});

describe("the ID token, stored keys", () => {
  it("checks the stored column again: junk keys in it are no keys", async () => {
    const idp = fakeIdp("RS256");
    const junk = {
      keys: [{ kty: "RSA", n: "AQAB", e: "AQAB", kid: "tiny" }, "x", null],
    } as unknown as SsoJwks;
    const got = await verify(mint(idp), junk);
    expect(isTokenRefusal(got) && got.reason).toBe("key_not_found");
  });
});
