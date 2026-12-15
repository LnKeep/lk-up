// The OIDC client of single sign-on (contracts §120.4–120.6): discovery, the signing keys, the
// authorize URL, the code exchange and the ID token check. Pure but for the injected `fetch` and
// the clock: no database, no logs, no audit. `sso.ts` (`SsoService`) calls these, writes the rows
// and decides what to audit; nothing here keeps a secret, a code or a token anywhere.
//
// No dependency: JOSE is WebCrypto (RS256 and ES256 verify, JWK import) and base64url by hand,
// HTTP is the injected `fetch` (Bun's `tls: { ca }` carries a private CA for this provider's
// requests only), hashes and `timingSafeEqual` come from `node:crypto`.
//
// Every refusal is a code, never a response body: a document or a token endpoint answer is read
// (within its cap), checked and dropped, and only its verdict leaves this module.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FetchLike } from "./telegram.ts";
import { checkWebhookUrl, DEFAULT_SELF, type SelfListener } from "./webhook-url.ts";

// ----- constants (contracts §120 «Constants») -------------------------------------------------

/** A started flow lives this long (§120.2). */
export const SSO_FLOW_TTL_MS = 10 * 60 * 1000;
/** The ticket the callback hands the browser works this long (§120.2). */
export const SSO_TICKET_TTL_MS = 60 * 1000;
/** Clock skew accepted on `exp`, `iat` and `nbf`, in seconds (§120.6). */
export const SSO_CLOCK_SKEW_S = 120;
/** How old an ID token's `iat` may be, in seconds (§120.6). */
export const SSO_IAT_MAX_AGE_S = 600;
/** One request to the IdP (§120.4). */
export const SSO_FETCH_TIMEOUT_MS = 10_000;
/** The discovery document and the JWKS, in bytes (§120.4). */
export const SSO_DOC_MAX_BYTES = 262_144;
/** The token endpoint's answer, in bytes (§120.5). */
export const SSO_TOKEN_MAX_BYTES = 65_536;
/** An ID token, in characters (§120.6). */
export const SSO_ID_TOKEN_MAX = 16_384;
/** Discovery and JWKS are refreshed at a start when older than this (§120.4). */
export const SSO_CACHE_MS = 24 * 60 * 60 * 1000;
/** An unknown `kid` refetches the JWKS once when the copy is older than this (§120.4). */
export const SSO_JWKS_MISS_MS = 5 * 60 * 1000;
/** Unexpired `started` flows at most (§120.2: `503 busy`). */
export const SSO_FLOWS_LIVE_MAX = 1000;
/**
 * Unexpired `started` flows at most per peer address (§120.2: `503 busy`, as the global cap): a
 * person has a handful of tabs, never ten; one address cannot fill the whole cap. Where the peer
 * address is unknown there is no per-address cap.
 */
export const SSO_FLOWS_PER_IP_MAX = 10;
/** The provider's `session_days`: null = the sliding 30 days (§120.9). */
export const SSO_SESSION_DAYS = [7, 30, 90, null] as const;
/** The ID token algorithms, nothing else (§120.6, §120.16 (7)). */
export const SSO_ALGS = ["RS256", "ES256"] as const;
export const SSO_SCOPE = "openid email profile";
/** The iPhone app's redirect (pass C, §120.14). */
export const SSO_APP_REDIRECT_URI = "https://qr.linekeeper.net/sso/callback";

/** Usable keys kept from a JWKS (§120.4). */
const JWKS_KEYS_MAX = 50;
/** An RSA key's modulus, in bits (§120.4). */
const RSA_MIN_BITS = 2048;
/** The longest `issuer` we echo back in `issuer_mismatch { discovered }`. */
const DISCOVERED_ECHO_MAX = 500;

export type SsoAlg = (typeof SSO_ALGS)[number];
export type SsoAuthMethod = "client_secret_basic" | "client_secret_post";

// ----- base64url, PKCE, random values ---------------------------------------------------------

const B64URL = /^[A-Za-z0-9_-]*$/;

/** base64url without padding (RFC 4648 §5). */
export function base64urlEncode(data: Uint8Array | string): string {
  return Buffer.from(data).toString("base64url");
}

/**
 * The bytes of a base64url text, or null when it is not exactly what `base64urlEncode` writes: the
 * alphabet only, no padding, no stray trailing bits (so a token has one spelling).
 */
export function base64urlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  if (!B64URL.test(text) || text.length % 4 === 1) return null;
  const bytes = new Uint8Array(Buffer.from(text, "base64url"));
  return base64urlEncode(bytes) === text ? bytes : null;
}

/** 32 random bytes, base64url (43 characters): `state`, `nonce`, `code_verifier`, a ticket. */
export function randomToken(): string {
  return base64urlEncode(randomBytes(32));
}

/** `code_challenge` = base64url(SHA-256(`code_verifier`)) (RFC 7636 §4.2, method S256). */
export function codeChallenge(verifier: string): string {
  return base64urlEncode(createHash("sha256").update(verifier, "ascii").digest());
}

/** The three random values of a flow (§120.2): 32 bytes each, so a 43-character verifier. */
export function newFlowSecrets(): { state: string; nonce: string; code_verifier: string } {
  return { state: randomToken(), nonce: randomToken(), code_verifier: randomToken() };
}

/** `application/x-www-form-urlencoded` of one value (RFC 6749 appendix B). */
function formEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

/**
 * `Authorization: Basic base64(urlencode(client_id) ":" urlencode(client_secret))` (RFC 6749 §2.3.1,
 * contracts §120.5): a `:` or `%` in the secret is percent-encoded, so the first `:` splits.
 */
export function basicAuthHeader(clientId: string, clientSecret: string): string {
  const pair = `${formEncode(clientId)}:${formEncode(clientSecret)}`;
  return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

// ----- the network ----------------------------------------------------------------------------

/** What every call here needs from the outside. */
export interface SsoHttpDeps {
  fetch: FetchLike;
  /** For `User-Agent: LineKeeperUp/<version>`. */
  version: string;
  /** The own listener `checkWebhookUrl` refuses (§120.16 (11)); default: the default port, no names. */
  self?: SelfListener;
}

export type NetworkDetail = "connect" | "timeout" | "tls";

const TLS_CODE = /CERT|TLS|SSL|ALTNAME|SELF_SIGNED|UNABLE_TO_VERIFY|EPROTO|CERTIFICATE/i;

/** `timeout`, `tls` or `connect` for a failed `fetch` (never the message: it may carry a URL). */
function networkDetail(err: unknown): NetworkDetail {
  const e = err as { name?: string; code?: string; message?: string; cause?: unknown } | null;
  const cause = (e?.cause ?? null) as { code?: string; message?: string } | null;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timeout";
  const code = cause?.code ?? e?.code ?? "";
  const message = cause?.message ?? e?.message ?? "";
  return TLS_CODE.test(code) || TLS_CODE.test(message) ? "tls" : "connect";
}

type Raw =
  | { kind: "answer"; status: number; text: string | null }
  | { kind: "failed"; detail: NetworkDetail };

/** The body as text within `cap` bytes, or null when it is longer (the rest is never read). */
async function readCapped(res: Response, cap: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null; // not UTF-8 text: no JSON in it
  }
}

/**
 * One request of §120.4: no redirect followed, 10 s, TLS verified (never switched off), this
 * provider's CA added when it has one. A 3xx is returned unread (`text: null`).
 */
async function request(
  deps: SsoHttpDeps,
  url: string,
  ca_pem: string | null,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  cap: number,
): Promise<Raw> {
  try {
    const res = await deps.fetch(url, {
      method: init.method ?? "GET",
      body: init.body,
      redirect: "manual",
      signal: AbortSignal.timeout(SSO_FETCH_TIMEOUT_MS),
      headers: {
        Accept: "application/json",
        "User-Agent": `LineKeeperUp/${deps.version}`,
        ...init.headers,
      },
      ...(ca_pem ? { tls: { ca: ca_pem } } : {}),
    } as RequestInit);
    if (res.status >= 300 && res.status <= 399) {
      await res.body?.cancel().catch(() => {});
      return { kind: "answer", status: res.status, text: null };
    }
    return { kind: "answer", status: res.status, text: await readCapped(res, cap) };
  } catch (err) {
    return { kind: "failed", detail: networkDetail(err) };
  }
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// ----- discovery and keys (contracts §120.4) --------------------------------------------------

/** The codes Test answers (§120.4) and the discovery / key helpers fail with. */
export type SsoTestError =
  | "url_invalid"
  | "url_scheme"
  | "url_credentials"
  | "url_self"
  | "url_link_local"
  | "discovery_unreachable"
  | "discovery_http"
  | "discovery_redirect"
  | "discovery_invalid"
  | "issuer_mismatch"
  | "endpoint_invalid"
  | "pkce_unsupported"
  | "alg_unsupported"
  | "auth_method_unsupported"
  | "jwks_unreachable"
  | "jwks_http"
  | "jwks_redirect"
  | "jwks_invalid";

/** A failed discovery or key fetch: a code and its few facts, never a body. */
export interface SsoFailure {
  ok: false;
  error: SsoTestError;
  /** `discovery_unreachable` and `jwks_unreachable`. */
  detail?: NetworkDetail;
  /** `*_http` and `*_redirect`. */
  http_status?: number;
  /** `issuer_mismatch`: the issuer the document named. */
  discovered?: string;
  /** `endpoint_invalid`: `authorization_endpoint`, `token_endpoint` or `jwks_uri`. */
  which?: string;
}

/** What `sso_provider.discovery` keeps (those fields only). */
export interface SsoDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  /** The ID token algorithms both sides take (the document's list met with `SSO_ALGS`; all of them when unlisted). */
  algs: SsoAlg[];
  auth_method: SsoAuthMethod;
}

export type SsoJwk =
  | { kty: "RSA"; kid?: string; n: string; e: string }
  | { kty: "EC"; kid?: string; crv: "P-256"; x: string; y: string };

/** What `sso_provider.jwks` keeps: the usable keys, the first 50. */
export interface SsoJwks {
  keys: SsoJwk[];
}

/** Whether a cached copy fetched at `at` is older than 24 h (or missing). */
export function ssoCacheStale(at: number | null, now: number): boolean {
  return at === null || now - at > SSO_CACHE_MS;
}

/** `<issuer minus a trailing "/">/.well-known/openid-configuration`. */
export function discoveryUrl(issuer: string): string {
  return `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
}

/**
 * An https URL `checkWebhookUrl` lets through (own listener and link-local refused), without a
 * fragment. `null` when fine, else the `url_*` code.
 */
function checkEndpoint(raw: string, self: SelfListener): SsoTestError | null {
  const checked = checkWebhookUrl(raw, self);
  if (!checked.ok) return checked.error;
  const url = new URL(checked.url);
  if (url.protocol !== "https:") return "url_scheme";
  if (url.hash !== "") return "url_invalid";
  return null;
}

type Json =
  | { ok: true; json: Record<string, unknown> }
  | {
      ok: false;
      kind: "failed" | "http" | "redirect" | "invalid";
      detail?: NetworkDetail;
      status?: number;
    };

async function getJson(deps: SsoHttpDeps, url: string, ca_pem: string | null): Promise<Json> {
  const raw = await request(deps, url, ca_pem, {}, SSO_DOC_MAX_BYTES);
  if (raw.kind === "failed") return { ok: false, kind: "failed", detail: raw.detail };
  if (raw.status >= 300 && raw.status <= 399) {
    return { ok: false, kind: "redirect", status: raw.status };
  }
  if (raw.status !== 200) return { ok: false, kind: "http", status: raw.status };
  const json = raw.text === null ? null : parseObject(raw.text);
  return json ? { ok: true, json } : { ok: false, kind: "invalid" };
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? (value as string[])
    : null;
}

/**
 * GET the discovery document and check it against the stored `issuer` (§120.4): the issuer equal,
 * three https endpoints through `checkWebhookUrl`, code flow, PKCE S256 when listed, an ID token
 * algorithm of `SSO_ALGS` when listed, an authentication method we speak. The issuer itself is
 * checked first (https, no query, fragment or credentials, not the own listener, not link-local).
 */
export async function discoverIssuer(
  provider: { issuer: string; ca_pem: string | null },
  deps: SsoHttpDeps,
): Promise<{ ok: true; discovery: SsoDiscovery } | SsoFailure> {
  const self = deps.self ?? DEFAULT_SELF;
  const bad = checkEndpoint(provider.issuer, self);
  if (bad) return { ok: false, error: bad };
  const issuerUrl = new URL(provider.issuer);
  if (issuerUrl.search !== "") return { ok: false, error: "url_invalid" };

  const got = await getJson(deps, discoveryUrl(provider.issuer), provider.ca_pem);
  if (!got.ok) {
    if (got.kind === "failed") {
      return { ok: false, error: "discovery_unreachable", detail: got.detail };
    }
    if (got.kind === "http") {
      return { ok: false, error: "discovery_http", http_status: got.status };
    }
    if (got.kind === "redirect") {
      return { ok: false, error: "discovery_redirect", http_status: got.status };
    }
    return { ok: false, error: "discovery_invalid" };
  }
  const doc = got.json;

  if (typeof doc.issuer !== "string") return { ok: false, error: "discovery_invalid" };
  if (doc.issuer !== provider.issuer) {
    return {
      ok: false,
      error: "issuer_mismatch",
      discovered: doc.issuer.slice(0, DISCOVERED_ECHO_MAX),
    };
  }
  const endpoints = {} as Record<"authorization_endpoint" | "token_endpoint" | "jwks_uri", string>;
  for (const which of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    const value = doc[which];
    if (typeof value !== "string" || checkEndpoint(value, self) !== null) {
      return { ok: false, error: "endpoint_invalid", which };
    }
    endpoints[which] = value;
  }

  if ("response_types_supported" in doc) {
    const types = stringList(doc.response_types_supported);
    if (!types?.includes("code")) return { ok: false, error: "discovery_invalid" };
  }
  if ("code_challenge_methods_supported" in doc) {
    const methods = stringList(doc.code_challenge_methods_supported);
    if (!methods?.includes("S256")) return { ok: false, error: "pkce_unsupported" };
  }
  let algs: SsoAlg[] = [...SSO_ALGS];
  if ("id_token_signing_alg_values_supported" in doc) {
    const listed = stringList(doc.id_token_signing_alg_values_supported);
    if (!listed) return { ok: false, error: "discovery_invalid" };
    algs = SSO_ALGS.filter((a) => listed.includes(a));
    if (algs.length === 0) return { ok: false, error: "alg_unsupported" };
  }
  let auth_method: SsoAuthMethod = "client_secret_basic";
  if ("token_endpoint_auth_methods_supported" in doc) {
    const listed = stringList(doc.token_endpoint_auth_methods_supported);
    if (!listed) return { ok: false, error: "discovery_invalid" };
    if (listed.includes("client_secret_basic")) auth_method = "client_secret_basic";
    else if (listed.includes("client_secret_post")) auth_method = "client_secret_post";
    else return { ok: false, error: "auth_method_unsupported" };
  }
  return { ok: true, discovery: { issuer: doc.issuer, ...endpoints, algs, auth_method } };
}

/** Number of bits of a big-endian unsigned integer. */
function bitLength(bytes: Uint8Array): number {
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i++;
  if (i === bytes.length) return 0;
  return (bytes.length - i) * 8 - Math.clz32(bytes[i] as number) + 24;
}

/** One JWK of a document as a usable key, or null (§120.4: RSA ≥ 2048 bits, EC P-256, `use` absent or `sig`). */
function usableKey(raw: unknown): SsoJwk | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const k = raw as Record<string, unknown>;
  if (k.use !== undefined && k.use !== "sig") return null;
  if (k.kid !== undefined && (typeof k.kid !== "string" || k.kid.length > 255)) return null;
  const kid = typeof k.kid === "string" ? { kid: k.kid } : {};
  if (k.kty === "RSA") {
    if (typeof k.n !== "string" || typeof k.e !== "string") return null;
    const n = base64urlDecode(k.n);
    const e = base64urlDecode(k.e);
    if (!n || !e || e.length === 0 || bitLength(n) < RSA_MIN_BITS) return null;
    return { kty: "RSA", ...kid, n: k.n, e: k.e };
  }
  if (k.kty === "EC") {
    if (k.crv !== "P-256" || typeof k.x !== "string" || typeof k.y !== "string") return null;
    const x = base64urlDecode(k.x);
    const y = base64urlDecode(k.y);
    if (x?.length !== 32 || y?.length !== 32) return null;
    return { kty: "EC", ...kid, crv: "P-256", x: k.x, y: k.y };
  }
  return null;
}

/** The first 50 usable keys of a JWKS-shaped value (a fetched document or the stored column). */
export function usableKeys(doc: unknown): SsoJwk[] {
  const list = (doc as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(list)) return [];
  const out: SsoJwk[] = [];
  for (const raw of list) {
    const key = usableKey(raw);
    if (key) out.push(key);
    if (out.length === JWKS_KEYS_MAX) break;
  }
  return out;
}

/** GET `jwks_uri` (§120.4): the usable keys, or `jwks_*`. */
export async function fetchJwks(
  provider: { jwks_uri: string; ca_pem: string | null },
  deps: SsoHttpDeps,
): Promise<{ ok: true; jwks: SsoJwks } | SsoFailure> {
  if (checkEndpoint(provider.jwks_uri, deps.self ?? DEFAULT_SELF) !== null) {
    return { ok: false, error: "endpoint_invalid", which: "jwks_uri" };
  }
  const got = await getJson(deps, provider.jwks_uri, provider.ca_pem);
  if (!got.ok) {
    if (got.kind === "failed") return { ok: false, error: "jwks_unreachable", detail: got.detail };
    if (got.kind === "http") return { ok: false, error: "jwks_http", http_status: got.status };
    if (got.kind === "redirect") {
      return { ok: false, error: "jwks_redirect", http_status: got.status };
    }
    return { ok: false, error: "jwks_invalid" };
  }
  const keys = usableKeys(got.json);
  return keys.length === 0 ? { ok: false, error: "jwks_invalid" } : { ok: true, jwks: { keys } };
}

/** What Test answers on success (§120.4), plus the two documents the caller keeps. */
export interface SsoTestOk {
  ok: true;
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  keys: number;
  algs: SsoAlg[];
  auth_method: SsoAuthMethod;
  discovery: SsoDiscovery;
  jwks: SsoJwks;
}

/** Discovery, then the keys, now (§120.4 «Test»). It cannot check the client secret. */
export async function testSsoProvider(
  provider: { issuer: string; ca_pem: string | null },
  deps: SsoHttpDeps,
): Promise<SsoTestOk | SsoFailure> {
  const found = await discoverIssuer(provider, deps);
  if (!found.ok) return found;
  const keys = await fetchJwks(
    { jwks_uri: found.discovery.jwks_uri, ca_pem: provider.ca_pem },
    deps,
  );
  if (!keys.ok) return keys;
  const d = found.discovery;
  return {
    ok: true,
    issuer: d.issuer,
    authorization_endpoint: d.authorization_endpoint,
    token_endpoint: d.token_endpoint,
    keys: keys.jwks.keys.length,
    algs: d.algs,
    auth_method: d.auth_method,
    discovery: d,
    jwks: keys.jwks,
  };
}

/**
 * The `refreshJwks` of `verifyIdToken`: one refetch on an unknown `kid` (or a failed signature of a
 * token with no `kid`), and only when the copy
 * fetched at `fetchedAt` is older than 5 minutes (§120.4, rotation). A refused or failed refetch
 * is `null`; a fetched copy goes to `onFetched` (the caller stores it and its time). The function
 * works once: a second call answers `null` without a request.
 */
export function jwksRefresher(args: {
  jwks_uri: string;
  ca_pem: string | null;
  fetchedAt: number | null;
  now: () => number;
  deps: SsoHttpDeps;
  onFetched?: (jwks: SsoJwks, at: number) => void;
  onFailed?: (failure: SsoFailure) => void;
}): () => Promise<SsoJwks | null> {
  let used = false;
  return async () => {
    if (used) return null;
    used = true;
    const at = args.now();
    if (args.fetchedAt !== null && at - args.fetchedAt <= SSO_JWKS_MISS_MS) return null;
    const got = await fetchJwks(args, args.deps);
    if (!got.ok) {
      args.onFailed?.(got);
      return null;
    }
    args.onFetched?.(got.jwks, at);
    return got.jwks;
  };
}

// ----- the request and the exchange (contracts §120.5) ----------------------------------------

/**
 * `authorization_endpoint` (its own query kept, ours replacing a clashing name) + the code-flow
 * parameters with PKCE S256. Spaces are `%20`.
 */
export function buildAuthorizeUrl(args: {
  authorization_endpoint: string;
  client_id: string;
  redirect_uri: string;
  state: string;
  nonce: string;
  code_verifier: string;
  prompt: string | null;
}): string {
  const url = new URL(args.authorization_endpoint);
  const q = url.searchParams;
  q.set("response_type", "code");
  q.set("client_id", args.client_id);
  q.set("redirect_uri", args.redirect_uri);
  q.set("scope", SSO_SCOPE);
  q.set("state", args.state);
  q.set("nonce", args.nonce);
  q.set("code_challenge", codeChallenge(args.code_verifier));
  q.set("code_challenge_method", "S256");
  if (args.prompt) q.set("prompt", args.prompt);
  url.search = q.toString().replace(/\+/g, "%20");
  return url.toString();
}

/** RFC 9207: an `iss` parameter, when present, equals the flow's issuer (else `token_invalid`, reason `iss_param`). */
export function issParamOk(iss: string | undefined | null, flowIssuer: string): boolean {
  return iss === undefined || iss === null || iss === flowIssuer;
}

/**
 * The callback's `error` parameter (§120.5): `cancelled` for `access_denied`, else `idp_error`;
 * `idp_code` is the IdP's code when it is `[a-z_]{1,64}`, else `other` (for the audit only).
 */
export function classifyIdpError(code: string): {
  error: "cancelled" | "idp_error";
  idp_code: string;
} {
  const idp_code = /^[a-z_]{1,64}$/.test(code) ? code : "other";
  return { error: idp_code === "access_denied" ? "cancelled" : "idp_error", idp_code };
}

export type SsoExchange =
  | { ok: true; id_token: string }
  | {
      ok: false;
      error: "exchange_failed";
      /** For the audit only. */
      http_status?: number;
      /** The OAuth `error` of a refusal, `[a-z_]{1,64}`, for the audit only. */
      oauth_error?: string;
      detail?: NetworkDetail;
    };

/**
 * POST the code to the provider's token endpoint (§120.5): form-urlencoded, `client_secret_basic`
 * or `_post`. Only a 200 JSON object with a string `id_token` is a success; everything else of the
 * answer (`access_token`, `refresh_token`, …) is dropped unread. `userinfo` is never called.
 */
export async function exchangeCode(
  provider: {
    token_endpoint: string;
    auth_method: SsoAuthMethod;
    client_id: string;
    client_secret: string;
    ca_pem: string | null;
  },
  flow: { code: string; code_verifier: string; redirect_uri: string },
  deps: SsoHttpDeps,
): Promise<SsoExchange> {
  const fail = (
    extra: Omit<Extract<SsoExchange, { ok: false }>, "ok" | "error"> = {},
  ): SsoExchange => ({
    ok: false,
    error: "exchange_failed",
    ...extra,
  });
  // The endpoint was checked at discovery; the own listener's names may have changed since.
  if (checkEndpoint(provider.token_endpoint, deps.self ?? DEFAULT_SELF) !== null) return fail();
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: flow.code,
    redirect_uri: flow.redirect_uri,
    code_verifier: flow.code_verifier,
    client_id: provider.client_id,
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (provider.auth_method === "client_secret_post") {
    form.set("client_secret", provider.client_secret);
  } else {
    headers.Authorization = basicAuthHeader(provider.client_id, provider.client_secret);
  }
  const raw = await request(
    deps,
    provider.token_endpoint,
    provider.ca_pem,
    { method: "POST", headers, body: form.toString() },
    SSO_TOKEN_MAX_BYTES,
  );
  if (raw.kind === "failed") return fail({ detail: raw.detail });
  const json = raw.text === null ? null : parseObject(raw.text);
  if (raw.status !== 200) {
    const e = json?.error;
    return fail({
      http_status: raw.status,
      ...(typeof e === "string" && /^[a-z_]{1,64}$/.test(e) ? { oauth_error: e } : {}),
    });
  }
  if (!json || typeof json.id_token !== "string" || json.id_token === "") {
    return fail({ http_status: raw.status });
  }
  return { ok: true, id_token: json.id_token };
}

// ----- the ID token (contracts §120.6) --------------------------------------------------------

/** Why an ID token was refused; every one is `token_invalid` to the person, the reason is audited. */
export type IdTokenReason =
  | "malformed"
  | "alg"
  | "crit"
  | "key_not_found"
  | "signature"
  | "iss"
  | "aud"
  | "azp"
  | "expired"
  | "iat"
  | "nbf"
  | "nonce"
  | "sub";

/** The claims read from a token that passed (§120.6): these and nothing else. */
export interface SsoClaims {
  /** Equal to the flow's issuer (checked). */
  iss: string;
  sub: string;
  email: string | null;
  /** A boolean as sent, else null (`"true"` is not true). */
  email_verified: boolean | null;
  xms_edov: boolean | null;
  name: string | null;
  hd: string | null;
}

export interface VerifyIdTokenOptions {
  /** The flow's issuer. */
  issuer: string;
  clientId: string;
  /** The flow's nonce. */
  nonce: string;
  /** The stored keys (null: none fetched yet). */
  jwks: SsoJwks | null;
  /** The discovery's algorithms when it listed them, else null. */
  algs: readonly string[] | null;
  /** Epoch milliseconds. */
  now: number;
  /** One refetch on an unknown key (see `jwksRefresher`). */
  refreshJwks?: () => Promise<SsoJwks | null>;
}

const refuse = (reason: IdTokenReason): { reason: IdTokenReason } => ({ reason });

export function isTokenRefusal(r: SsoClaims | { reason: IdTokenReason }): r is {
  reason: IdTokenReason;
} {
  return "reason" in r;
}

function decodeObject(part: string): Record<string, unknown> | null {
  const bytes = base64urlDecode(part);
  if (!bytes) return null;
  try {
    return parseObject(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

/** The key for `kid` (or the only one) of the algorithm's `kty`; ambiguity is no key. */
function pickKey(jwks: SsoJwks | null, kty: "RSA" | "EC", kid: string | undefined): SsoJwk | null {
  const ofKind = usableKeys(jwks).filter((k) => k.kty === kty);
  const hits = kid === undefined ? ofKind : ofKind.filter((k) => k.kid === kid);
  return hits.length === 1 ? (hits[0] as SsoJwk) : null;
}

/** Imports a key from only its public members: the JWK's `alg`, `use` and `key_ops` never reach WebCrypto. */
async function importKey(jwk: SsoJwk): Promise<CryptoKey | null> {
  try {
    return jwk.kty === "RSA"
      ? await crypto.subtle.importKey(
          "jwk",
          { kty: "RSA", n: jwk.n, e: jwk.e },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        )
      : await crypto.subtle.importKey(
          "jwk",
          { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"],
        );
  } catch {
    return null;
  }
}

/**
 * Checks an ID token in the order of §120.6 and returns its claims, or `{ reason }`. Only RS256
 * and ES256 (and only what the discovery lists); `crit` refused; keys only from the stored JWKS
 * (one refetch for an unknown `kid`), never from the header; the signature over the ASCII
 * `header.payload`; then `iss`, `aud`/`azp`, `exp`, `iat`, `nbf`, `nonce`, `sub`. A token without a
 * `kid` whose signature fails gets the same one refetch (the key may have rotated).
 */
export async function verifyIdToken(
  token: string,
  opts: VerifyIdTokenOptions,
): Promise<SsoClaims | { reason: IdTokenReason }> {
  if (typeof token !== "string" || token === "" || token.length > SSO_ID_TOKEN_MAX) {
    return refuse("malformed");
  }
  const parts = token.split(".");
  if (parts.length !== 3) return refuse("malformed");
  const [h, p, s] = parts as [string, string, string];
  const header = decodeObject(h);
  const payload = decodeObject(p);
  const signature = base64urlDecode(s); // empty is a token without a signature: refused below
  if (!header || !payload || !signature) return refuse("malformed");

  const alg = header.alg;
  if (
    typeof alg !== "string" ||
    !(SSO_ALGS as readonly string[]).includes(alg) ||
    (opts.algs !== null && !opts.algs.includes(alg))
  ) {
    return refuse("alg");
  }
  if (Object.hasOwn(header, "crit")) return refuse("crit");
  // `jwk`, `jku`, `x5u` and `x5c` are never read: keys come from the stored JWKS only.
  if (header.kid !== undefined && typeof header.kid !== "string") return refuse("malformed");
  const kid = header.kid;
  const kty = alg === "RS256" ? "RSA" : "EC";

  let jwk = pickKey(opts.jwks, kty, kid);
  if (!jwk && opts.refreshJwks) jwk = pickKey(await opts.refreshJwks(), kty, kid);
  if (!jwk) return refuse("key_not_found");

  if (alg === "ES256" && signature.length !== 64) return refuse("signature");
  const signedWith = async (candidate: SsoJwk): Promise<boolean | null> => {
    const key = await importKey(candidate);
    if (!key) return null;
    try {
      return await crypto.subtle.verify(
        alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", hash: "SHA-256" },
        key,
        signature,
        new TextEncoder().encode(`${h}.${p}`),
      );
    } catch {
      return false;
    }
  };
  let valid = await signedWith(jwk);
  if (valid === null) return refuse("key_not_found");
  // A token without a `kid` met the only key of its kind: when the IdP has rotated that key, the
  // signature fails and the stored copy is the old one. Like an unknown `kid`: one refetch (the
  // refresher's 5-minute rule and single use), then one more try.
  // The token names no key, so after the refetch any key of its kind may be the one that signed it:
  // the signature decides (every candidate is published by the same issuer).
  if (!valid && kid === undefined && opts.refreshJwks) {
    const fresh = await opts.refreshJwks();
    for (const candidate of usableKeys(fresh).filter((k) => k.kty === kty)) {
      if ((await signedWith(candidate)) === true) {
        valid = true;
        break;
      }
    }
  }
  if (!valid) return refuse("signature");

  if (payload.iss !== opts.issuer) return refuse("iss");
  const aud = payload.aud;
  if (typeof aud === "string") {
    if (aud !== opts.clientId) return refuse("aud");
  } else if (
    Array.isArray(aud) &&
    aud.every((a) => typeof a === "string") &&
    aud.includes(opts.clientId)
  ) {
    if (aud.some((a) => a !== opts.clientId) && payload.azp !== opts.clientId) return refuse("aud");
  } else {
    return refuse("aud");
  }
  if (payload.azp !== undefined && payload.azp !== opts.clientId) return refuse("azp");

  const now = opts.now / 1000;
  const { exp, iat, nbf } = payload;
  if (typeof exp !== "number" || !Number.isFinite(exp) || !(exp > now - SSO_CLOCK_SKEW_S)) {
    return refuse("expired");
  }
  if (
    typeof iat !== "number" ||
    !Number.isFinite(iat) ||
    iat < now - (SSO_IAT_MAX_AGE_S + SSO_CLOCK_SKEW_S) ||
    iat > now + SSO_CLOCK_SKEW_S
  ) {
    return refuse("iat");
  }
  if (nbf !== undefined) {
    if (typeof nbf !== "number" || !Number.isFinite(nbf) || nbf > now + SSO_CLOCK_SKEW_S) {
      return refuse("nbf");
    }
  }
  if (
    typeof payload.nonce !== "string" ||
    opts.nonce === "" ||
    !safeEqual(payload.nonce, opts.nonce)
  ) {
    return refuse("nonce");
  }
  const sub = payload.sub;
  if (typeof sub !== "string" || sub.length < 1 || sub.length > 255) return refuse("sub");

  const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const flag = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  return {
    iss: opts.issuer,
    sub,
    email: text(payload.email),
    email_verified: flag(payload.email_verified),
    xms_edov: flag(payload.xms_edov),
    name: text(payload.name),
    hd: text(payload.hd),
  };
}
