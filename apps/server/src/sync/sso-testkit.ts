// A fake OpenID Provider for the single sign-on tests (contracts §120, «Tests»). One Hono app
// answers discovery, `/jwks`, `/authorize` and `/token` like a real IdP would, signs ID tokens with
// keys of its own (`node:crypto`, so the module under test verifies with WebCrypto what a different
// implementation signed), and can misbehave in every way the section lists: per identity at the
// ID token, the callback and the token endpoint, and per document at discovery and the JWKS.
//
// Injected as `SyncRuntimeOptions.sso.fetch` (`idp.fetch`) the app is the whole network of a unit
// test; the e2e stand serves `idp.app` itself (`apps/server/scripts/fake-idp.ts`) and steers it
// through `POST /_test/next`.

import {
  createHash,
  createHmac,
  createSign,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { Hono } from "hono";
import { base64urlEncode } from "./sso-oidc.ts";
import type { FetchLike } from "./telegram.ts";

/** How one queued identity misbehaves (§120 «Tests»); none = a good sign-in. */
export const FAKE_MISBEHAVIOURS = [
  "wrong_aud",
  "aud_array_no_azp",
  "wrong_azp",
  "expired",
  "old_iat",
  "future_iat",
  "nbf_future",
  "bad_signature",
  "alg_none",
  "alg_hs256",
  "alg_ps256",
  "crit",
  "wrong_nonce",
  "no_nonce",
  "other_issuer",
  "unknown_kid",
  "rotated",
  "iss_param",
  "deny",
  "token_error",
  "token_redirect",
  "token_not_json",
  "no_id_token",
] as const;
export type FakeMisbehaviour = (typeof FAKE_MISBEHAVIOURS)[number];

/** Who signs in at the fake IdP. The claims are sent as given (`email_verified: "true"` stays a string). */
export interface FakeIdentity {
  sub: string;
  email?: string;
  email_verified?: unknown;
  xms_edov?: unknown;
  name?: string;
  hd?: string;
  /** Added to (or overriding) the ID token's payload. */
  claims?: Record<string, unknown>;
  misbehave?: FakeMisbehaviour;
}

/** How the discovery document and the JWKS misbehave (all off = a clean provider). */
export interface FakeDiscoveryOptions {
  /** The `issuer` the document names, instead of the real one. */
  issuer?: string;
  /** The document names the issuer with a trailing slash. */
  trailing_slash?: boolean;
  /** The three endpoints are `http:`. */
  http_endpoints?: boolean;
  /** `jwks_uri` is a link-local address. */
  link_local_jwks?: boolean;
  /** `jwks_uri` as given (e.g. the own listener, for `checkWebhookUrl`'s `self`). */
  jwks_uri?: string;
  /** `id_token_signing_alg_values_supported`. */
  algs?: string[];
  /** `code_challenge_methods_supported`. */
  pkce_methods?: string[];
  /** `token_endpoint_auth_methods_supported`. */
  auth_methods?: string[];
  /** `response_types_supported`. */
  response_types?: string[];
  /** The document is a 3xx. */
  redirect?: boolean;
  /** The document is longer than `SSO_DOC_MAX_BYTES`. */
  oversize?: boolean;
  /** The document is not JSON. */
  not_json?: boolean;
  /** The document answers this status. */
  status?: number;
  /** `/jwks` is a 3xx. */
  jwks_redirect?: boolean;
  /** `/jwks` is longer than `SSO_DOC_MAX_BYTES`. */
  jwks_oversize?: boolean;
  /** `/jwks` answers this status. */
  jwks_status?: number;
  /** `/jwks` is not JSON. */
  jwks_not_json?: boolean;
  /** `/jwks` carries an RSA 1024 key only. */
  rsa_1024?: boolean;
  /** `/jwks` has no key. */
  jwks_empty?: boolean;
}

export interface FakeIdpOptions {
  issuer: string;
  alg: "RS256" | "ES256";
  clientId: string;
  clientSecret: string;
  /** Epoch milliseconds. */
  now: () => number;
  discovery?: FakeDiscoveryOptions;
}

/** One request the fake answered. */
export interface FakeSeen {
  method: string;
  path: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  /** `tls.ca` of the `fetch` that made it (`idp.fetch` only). */
  ca?: string;
}

export interface FakeIdp {
  app: Hono;
  fetch: FetchLike;
  /** The next `/authorize` signs this identity in (a queue; empty = `400`). */
  queue: (identity: FakeIdentity) => void;
  /** Publishes the next key and signs with it from now on (the old key stays published). */
  rotateKey: () => void;
  seen: FakeSeen[];
  /** The issuer, the endpoints and the key set as served right now. */
  issuer: string;
  jwks: () => { keys: Array<Record<string, unknown>> };
  /** An ID token for `identity`, as `/token` would issue it (for tests of the checker alone). */
  mintIdToken: (identity: FakeIdentity, params: { nonce: string; no_kid?: boolean }) => string;
}

// ----- keys -----------------------------------------------------------------------------------

interface KeyEntry {
  kid: string;
  alg: "RS256" | "ES256";
  priv: KeyObject;
  /** The public JWK, as an IdP publishes it. */
  jwk: Record<string, unknown>;
}

// Keys are made once per process and handed out in order: a test file builds many IdPs and RSA
// generation is the slow part.
const POOL = new Map<string, KeyEntry[]>();

function keyAt(alg: "RS256" | "ES256", index: number, bits = 2048): KeyEntry {
  const pool = POOL.get(`${alg}:${bits}`) ?? [];
  POOL.set(`${alg}:${bits}`, pool);
  while (pool.length <= index) {
    const kid = `fake-${alg.toLowerCase()}-${bits}-${pool.length}`;
    const pair =
      alg === "RS256"
        ? generateKeyPairSync("rsa", { modulusLength: bits })
        : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    pool.push({ kid, alg, priv: pair.privateKey, jwk: { ...jwk, kid, use: "sig", alg } });
  }
  return pool[index] as KeyEntry;
}

function signWith(entry: KeyEntry, data: string): string {
  const signer = createSign("SHA256").update(data);
  const sig =
    entry.alg === "RS256"
      ? signer.sign(entry.priv)
      : signer.sign({ key: entry.priv, dsaEncoding: "ieee-p1363" });
  return base64urlEncode(sig);
}

const json = (o: unknown): string => base64urlEncode(JSON.stringify(o));

// ----- the IdP --------------------------------------------------------------------------------

interface IssuedCode {
  identity: FakeIdentity;
  nonce: string;
  challenge: string;
  redirect_uri: string;
  client_id: string;
  used: boolean;
}

const formDecode = (s: string): string => decodeURIComponent(s.replace(/\+/g, " "));

// The CA a `fetch` call carried, by request object (so `seen` can name it).
const CA_OF = new WeakMap<Request, string>();

export function createFakeIdp(opts: FakeIdpOptions): FakeIdp {
  const d = opts.discovery ?? {};
  const origin = new URL(opts.issuer).origin;
  const base = new URL(opts.issuer).pathname.replace(/\/$/, "");
  const seen: FakeSeen[] = [];
  const queue: FakeIdentity[] = [];
  const codes = new Map<string, IssuedCode>();
  let codeCount = 0;

  // `published` is what /jwks shows; `signing` signs; `pending` is the next key, not yet published.
  let nextIndex = 0;
  const published: KeyEntry[] = [keyAt(opts.alg, nextIndex++)];
  let signing: KeyEntry = published[0] as KeyEntry;
  let pending: KeyEntry = keyAt(opts.alg, nextIndex++);

  const nowS = (): number => Math.floor(opts.now() / 1000);

  const mintIdToken = (
    identity: FakeIdentity,
    params: { nonce: string; no_kid?: boolean },
  ): string => {
    const mb = identity.misbehave;
    const t = nowS();
    const payload: Record<string, unknown> = {
      iss: opts.issuer,
      sub: identity.sub,
      aud: opts.clientId,
      exp: t + 3600,
      iat: t,
      nonce: params.nonce,
    };
    if (identity.email !== undefined) payload.email = identity.email;
    if (identity.email_verified !== undefined) payload.email_verified = identity.email_verified;
    if (identity.xms_edov !== undefined) payload.xms_edov = identity.xms_edov;
    if (identity.name !== undefined) payload.name = identity.name;
    if (identity.hd !== undefined) payload.hd = identity.hd;
    let alg: string = opts.alg;
    let kid: string | undefined = signing.kid;
    let key: KeyEntry = signing;
    const header: Record<string, unknown> = { typ: "JWT" };
    switch (mb) {
      case "wrong_aud":
        payload.aud = "someone-elses-client";
        break;
      case "aud_array_no_azp":
        payload.aud = [opts.clientId, "someone-elses-client"];
        break;
      case "wrong_azp":
        payload.azp = "someone-elses-client";
        break;
      case "expired":
        payload.exp = t - 300;
        payload.iat = t - 400;
        break;
      case "old_iat":
        payload.iat = t - 3600;
        break;
      case "future_iat":
        payload.iat = t + 3600;
        payload.exp = t + 7200;
        break;
      case "nbf_future":
        payload.nbf = t + 3600;
        break;
      case "wrong_nonce":
        payload.nonce = "not-the-flows-nonce";
        break;
      case "no_nonce":
        delete payload.nonce;
        break;
      case "other_issuer":
        payload.iss = "https://other-idp.example";
        break;
      case "crit":
        header.crit = ["exp"];
        break;
      case "unknown_kid":
        kid = "never-published";
        break;
      case "rotated":
        // Signed by the next key, which /jwks shows only after `rotateKey()`.
        key = pending;
        kid = pending.kid;
        break;
      case "alg_none":
        alg = "none";
        kid = undefined;
        break;
      case "alg_hs256":
        alg = "HS256";
        kid = undefined;
        break;
      case "alg_ps256":
        alg = "PS256"; // the signature below is the signing key's own: refused on `alg` first
        break;
      default:
        break;
    }
    Object.assign(payload, identity.claims ?? {});
    header.alg = alg;
    if (kid !== undefined && !params.no_kid) header.kid = kid;
    const head = `${json(header)}.${json(payload)}`;
    if (alg === "none") return `${head}.`;
    if (alg === "HS256") {
      return `${head}.${base64urlEncode(createHmac("sha256", opts.clientSecret).update(head).digest())}`;
    }
    const sig = signWith(key, head);
    if (mb !== "bad_signature") return `${head}.${sig}`;
    // Change one character well inside the signature (the last one carries unused bits).
    const at = 10;
    return `${head}.${sig.slice(0, at)}${sig[at] === "A" ? "B" : "A"}${sig.slice(at + 1)}`;
  };

  const jwks = (): { keys: Array<Record<string, unknown>> } => {
    if (d.jwks_empty) return { keys: [] };
    if (d.rsa_1024) return { keys: [keyAt("RS256", 0, 1024).jwk] };
    return { keys: published.map((k) => k.jwk) };
  };

  const app = new Hono();

  app.use("*", async (c, next) => {
    const raw = c.req.raw;
    const headers: Record<string, string> = {};
    raw.headers.forEach((v, k) => {
      headers[k] = v;
    });
    const url = new URL(raw.url);
    seen.push({
      method: raw.method,
      path: url.pathname,
      url: raw.url,
      headers,
      body: raw.method === "GET" || raw.method === "HEAD" ? "" : await raw.clone().text(),
      ca: CA_OF.get(raw),
    });
    await next();
  });

  // ----- discovery ----------------------------------------------------------------------------

  app.get(`${base}/.well-known/openid-configuration`, (c) => {
    if (d.redirect) return c.redirect(`${origin}/elsewhere`, 302);
    if (d.status !== undefined) return c.body("nope", d.status as 500);
    if (d.not_json) return c.text("<html>not json</html>", 200);
    const scheme = d.http_endpoints ? "http:" : "https:";
    const at = (path: string): string => `${scheme}//${new URL(origin).host}${base}${path}`;
    const doc: Record<string, unknown> = {
      issuer: d.issuer ?? (d.trailing_slash ? `${opts.issuer.replace(/\/$/, "")}/` : opts.issuer),
      authorization_endpoint: at("/authorize"),
      token_endpoint: at("/token"),
      jwks_uri: d.jwks_uri ?? (d.link_local_jwks ? "https://169.254.169.254/jwks" : at("/jwks")),
      response_types_supported: d.response_types ?? ["code", "id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: d.algs ?? [opts.alg],
      code_challenge_methods_supported: d.pkce_methods ?? ["S256"],
      token_endpoint_auth_methods_supported: d.auth_methods ?? [
        "client_secret_basic",
        "client_secret_post",
      ],
      scopes_supported: ["openid", "email", "profile"],
    };
    // Options that say «absent» leave the field out altogether.
    if (d.algs?.length === 0) delete doc.id_token_signing_alg_values_supported;
    if (d.pkce_methods?.length === 0) delete doc.code_challenge_methods_supported;
    if (d.auth_methods?.length === 0) delete doc.token_endpoint_auth_methods_supported;
    if (d.oversize) doc.padding = "x".repeat(300_000);
    return c.text(JSON.stringify(doc), 200, { "content-type": "application/json" });
  });

  app.get(`${base}/jwks`, (c) => {
    if (d.jwks_redirect) return c.redirect(`${origin}/elsewhere`, 302);
    if (d.jwks_status !== undefined) return c.body("nope", d.jwks_status as 500);
    if (d.jwks_not_json) return c.text("not json", 200);
    const doc: Record<string, unknown> = { ...jwks() };
    if (d.jwks_oversize) doc.padding = "x".repeat(300_000);
    return c.text(JSON.stringify(doc), 200, { "content-type": "application/json" });
  });

  // ----- authorize ----------------------------------------------------------------------------

  app.get(`${base}/authorize`, (c) => {
    const q = c.req.query();
    const bad = (why: string) => c.text(`invalid_request: ${why}`, 400);
    if (q.client_id !== opts.clientId) return bad("client_id");
    if (q.response_type !== "code") return bad("response_type");
    if (q.code_challenge_method !== "S256" || !q.code_challenge) return bad("code_challenge");
    if (!q.redirect_uri || !q.state || !q.nonce) return bad("redirect_uri, state or nonce");
    if (!(q.scope ?? "").split(" ").includes("openid")) return bad("scope");
    const identity = queue.shift();
    if (!identity) return c.text("no identity queued", 400);
    const back = new URL(q.redirect_uri);
    if (identity.misbehave === "deny") {
      back.searchParams.set("error", "access_denied");
      back.searchParams.set("error_description", "The user said no");
      back.searchParams.set("state", q.state);
      return c.redirect(back.toString(), 302);
    }
    const code = `code-${++codeCount}-${base64urlEncode(randomBytes(12))}`;
    codes.set(code, {
      identity,
      nonce: q.nonce,
      challenge: q.code_challenge,
      redirect_uri: q.redirect_uri,
      client_id: q.client_id,
      used: false,
    });
    back.searchParams.set("code", code);
    back.searchParams.set("state", q.state);
    if (identity.misbehave === "iss_param")
      back.searchParams.set("iss", "https://other-idp.example");
    return c.redirect(back.toString(), 302);
  });

  // ----- token --------------------------------------------------------------------------------

  app.post(`${base}/token`, async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const err = (error: string, status: 400 | 401 = 400) => c.json({ error }, status);
    // Client authentication: basic (both halves form-decoded) or in the form.
    let id: string | null = null;
    let secret: string | null = null;
    const auth = c.req.header("authorization");
    if (auth?.startsWith("Basic ")) {
      const pair = Buffer.from(auth.slice(6), "base64").toString("utf8");
      const colon = pair.indexOf(":");
      if (colon > 0) {
        id = formDecode(pair.slice(0, colon));
        secret = formDecode(pair.slice(colon + 1));
      }
    } else if (form.has("client_secret")) {
      id = form.get("client_id");
      secret = form.get("client_secret");
    }
    if (id !== opts.clientId || secret !== opts.clientSecret) return err("invalid_client", 401);
    if (form.get("grant_type") !== "authorization_code") return err("unsupported_grant_type");
    const issued = codes.get(form.get("code") ?? "");
    if (!issued || issued.used) return err("invalid_grant");
    issued.used = true; // a code works once, whatever else is wrong with the request
    if (form.get("redirect_uri") !== issued.redirect_uri) return err("invalid_grant");
    const verifier = form.get("code_verifier") ?? "";
    const challenge = base64urlEncode(createHash("sha256").update(verifier, "ascii").digest());
    if (challenge !== issued.challenge) return err("invalid_grant");
    const mb = issued.identity.misbehave;
    if (mb === "token_error") return err("server_error");
    if (mb === "token_redirect") return c.redirect(`${origin}/elsewhere`, 302);
    if (mb === "token_not_json") return c.text("<html>not json</html>", 200);
    const body: Record<string, unknown> = {
      access_token: "fake-access-token",
      refresh_token: "fake-refresh-token",
      token_type: "Bearer",
      expires_in: 3600,
    };
    if (mb !== "no_id_token") body.id_token = mintIdToken(issued.identity, { nonce: issued.nonce });
    return c.json(body);
  });

  // ----- e2e control --------------------------------------------------------------------------

  app.post("/_test/next", async (c) => {
    const identity = (await c.req.json()) as FakeIdentity;
    queue.push(identity);
    return c.json({ queued: queue.length });
  });

  return {
    app,
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const ca = (init as { tls?: { ca?: string } } | undefined)?.tls?.ca;
      if (ca) CA_OF.set(req, ca);
      return app.fetch(req);
    },
    queue: (identity) => {
      queue.push(identity);
    },
    rotateKey: () => {
      published.push(pending);
      signing = pending;
      pending = keyAt(opts.alg, nextIndex++);
    },
    seen,
    issuer: opts.issuer,
    jwks,
    mintIdToken,
  };
}
