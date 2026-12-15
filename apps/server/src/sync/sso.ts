// Single sign-on, the service half (contracts §120): the provider an administrator sets up, the
// browser flow (start → the IdP → callback → ticket → finish), who an identity is (`resolve`),
// linking while signed in, and the session an identity opens. `sso-oidc.ts` does the protocol
// (discovery, keys, the exchange, the ID token) with an injected `fetch`; this file keeps the rows,
// decides who the token's holder is and what is audited. The routes (`sso-routes.ts`, task A4) only
// read a request, call a method here and write its answer.
//
// What is never kept or written anywhere but its own row: the client secret (`sso_provider`, plain,
// like `smtp.password`), `code`, `state`, `nonce`, `code_verifier`, `ticket`, `tab_secret`, the ID
// token and everything the token endpoint answers. The flow row holds only hashes of `state`,
// `ticket` and the tab's binding; `nonce` and `code_verifier` wait there until the callback takes
// them (the verifier is nulled in the very UPDATE that makes the flow `returned`, the nonce is
// blanked when the flow ends). Audit details carry codes, reasons and counts, never a value above.
//
// An SSO sign-in opens its session through `runtime.openSession` with a hard end (`session_days`)
// and never meets the second factor of §121 — the IdP's own MFA is the factor, and the factor
// lives in `POST /api/sign-in` only. The password step (`verifyPasswordSignIn`) is not called here.

import { createHash, timingSafeEqual } from "node:crypto";
import {
  isPersonRemoved,
  type Role,
  type SqliteDriver,
  type SsoFlowClient,
  type SsoFlowPurpose,
  type SsoFlowStatus,
  type SsoLinkedBy,
  ulid,
} from "@lkup/schema";
import { parseCertificate } from "../certs.ts";
import { isSessionLive, type SessionRow } from "./auth.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { NodeInput, PairResult, SyncRuntime } from "./runtime.ts";
import {
  buildAuthorizeUrl,
  classifyIdpError,
  discoverIssuer,
  exchangeCode,
  fetchJwks,
  issParamOk,
  isTokenRefusal,
  jwksRefresher,
  newFlowSecrets,
  randomToken,
  SSO_APP_REDIRECT_URI,
  SSO_FLOW_TTL_MS,
  SSO_FLOWS_LIVE_MAX,
  SSO_FLOWS_PER_IP_MAX,
  SSO_SESSION_DAYS,
  SSO_TICKET_TTL_MS,
  type SsoClaims,
  type SsoDiscovery,
  type SsoHttpDeps,
  type SsoJwks,
  ssoCacheStale,
  testSsoProvider,
  verifyIdToken,
} from "./sso-oidc.ts";
import type { FetchLike } from "./telegram.ts";
import { checkWebhookUrl, DEFAULT_SELF, type SelfListener } from "./webhook-url.ts";

// ----- constants ------------------------------------------------------------------------------

/** One provider per plant in v1 (contracts §120.3, decision 6). */
export const SSO_PROVIDERS_MAX = 1;
/** Flows older than this are deleted at the next start (contracts §120.2). */
export const SSO_FLOW_KEEP_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A sign-in flow's `linked_by` while its link (or new person) waits for the finish: `email_pending`, `created_pending`. */
const PENDING = "_pending";

/** The fragment codes of the callback's redirect and of a refused finish (contracts §120.10). */
export type SsoFragmentError =
  | "cancelled"
  | "idp_error"
  | "expired"
  | "unavailable"
  | "rate_limited"
  | "sso_off"
  | "exchange_failed"
  | "token_invalid"
  | "domain_not_allowed"
  | "not_linked"
  | "no_access"
  | "identity_in_use"
  | "already_linked";

/** An answer the route writes as it stands: `status` and the JSON `body` (always has `error`). */
export interface SsoRefusal {
  ok: false;
  status: number;
  body: { error: string; [key: string]: unknown };
}

function refuse(status: number, error: string, extra: Record<string, unknown> = {}): SsoRefusal {
  return { ok: false, status, body: { error, ...extra } };
}

/** sha256 hex of `sso-<kind>:<value>`: what the flow row keeps of `state`, a ticket and the tab secret. */
export function ssoHash(kind: "state" | "ticket" | "tab", value: string): string {
  return createHash("sha256").update(`sso-${kind}:${value}`, "utf8").digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

// ----- rows -----------------------------------------------------------------------------------

/** `sso_provider` as the service uses it: booleans and JSON columns decoded. */
export interface SsoProviderRow {
  id: string;
  kind: string;
  name: string;
  issuer: string;
  client_id: string;
  client_secret: string;
  ca_pem: string | null;
  redirect_base: string;
  prompt: "select_account" | "login" | null;
  allowed_domains: string[];
  link_by_email: boolean;
  auto_create: boolean;
  auto_create_site_id: string | null;
  session_days: number | null;
  app_enabled: boolean;
  enabled: boolean;
  required: boolean;
  discovery: SsoDiscovery | null;
  discovered_at: number | null;
  jwks: SsoJwks | null;
  jwks_fetched_at: number | null;
  last_test_at: number | null;
  last_test_error: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

interface RawProvider
  extends Omit<
    SsoProviderRow,
    | "allowed_domains"
    | "discovery"
    | "jwks"
    | "link_by_email"
    | "auto_create"
    | "app_enabled"
    | "enabled"
    | "required"
  > {
  allowed_domains: string | null;
  discovery: string | null;
  jwks: string | null;
  link_by_email: number | boolean;
  auto_create: number | boolean;
  app_enabled: number | boolean;
  enabled: number | boolean;
  required: number | boolean;
}

function json<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function decodeProvider(raw: RawProvider): SsoProviderRow {
  const domains = json<unknown>(raw.allowed_domains);
  return {
    ...raw,
    allowed_domains: Array.isArray(domains)
      ? domains.filter((d): d is string => typeof d === "string")
      : [],
    link_by_email: Boolean(raw.link_by_email),
    auto_create: Boolean(raw.auto_create),
    app_enabled: Boolean(raw.app_enabled),
    enabled: Boolean(raw.enabled),
    required: Boolean(raw.required),
    discovery: json<SsoDiscovery>(raw.discovery),
    jwks: json<SsoJwks>(raw.jwks),
  };
}

/** `sso_identity`. */
export interface SsoIdentityRow {
  id: string;
  provider_id: string;
  issuer: string;
  subject: string;
  person_id: string;
  email: string | null;
  name: string | null;
  linked_by: SsoLinkedBy;
  linked_at: number;
  last_sign_in_at: number | null;
}

/** `sso_flow`. */
export interface SsoFlowRow {
  id: string;
  provider_id: string;
  issuer: string;
  purpose: SsoFlowPurpose;
  client: SsoFlowClient;
  redirect_uri: string;
  state_hash: string;
  nonce: string;
  code_verifier: string | null;
  tab_binding: string;
  node_id: string | null;
  node_public_key: string | null;
  node_kind: string | null;
  node_label: string | null;
  person_id: string | null;
  status: SsoFlowStatus;
  error: string | null;
  linked_by: string | null;
  ticket_hash: string | null;
  ticket_expires_at: number | null;
  ip: string | null;
  created_at: number;
  expires_at: number;
}

// ----- the verified address and the claims (contracts §120.7) -----------------------------------

/**
 * The address of a token that may identify a person (contracts §120.7): `email` trimmed and
 * lower-cased when it is a string with one `@`, at most 200 characters, **and** `email_verified`
 * or `xms_edov` is the boolean `true` (the string `"true"` is not true). Else null.
 */
export function verifiedEmail(
  claims: Pick<SsoClaims, "email" | "email_verified" | "xms_edov">,
): string | null {
  const email = wellFormedEmail(claims.email);
  if (email === null) return null;
  return claims.email_verified === true || claims.xms_edov === true ? email : null;
}

/**
 * The trimmed, lower-cased address when it is a string with exactly one `@`, at most 200 characters
 * and **only ASCII** (contracts §120.7): Unicode case folding makes «K» (the Kelvin sign) a `k`, so
 * a look-alike address would meet another person's. A non-ASCII address is never matched by address.
 * Checked before the lower-casing.
 */
function wellFormedEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  for (const ch of trimmed) if ((ch.codePointAt(0) ?? 0) > 0x7f) return null;
  const email = trimmed.toLowerCase();
  if (email.length === 0 || email.length > 200) return null;
  return email.split("@").length === 2 ? email : null;
}

/** A control character (C0 or DEL) anywhere in the text. */
function hasControlCharacter(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const clip = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text === "" ? null : text.slice(0, max);
};

/** The refusal `resolve` gives (contracts §120.7). */
export interface SsoResolveRefusal {
  ok: false;
  error: "domain_not_allowed" | "not_linked" | "no_access";
  /** For the audit only. */
  reason: string;
  /** The person the refusal is about, when there is one (for the audit's `who`). */
  person_id?: string;
}

/** What `resolve` answers (contracts §120.7): the person of an identity that is linked already … */
export interface SsoResolved {
  ok: true;
  person_id: string;
  identity_id: string;
  linked_by: SsoLinkedBy;
}

/**
 * … or a link that is still to be written — the live staff person the address names (`email`), or a
 * new operator (`created`, no person yet). `resolve` only decides; the rows are written by
 * `commitResolution` at the finish, after the ticket and the tab's binding have passed.
 */
export interface SsoPlanned {
  ok: true;
  planned: true;
  person_id: string | null;
  identity_id: null;
  linked_by: "email" | "created";
}

export type SsoResolution = SsoResolved | SsoPlanned | SsoResolveRefusal;

/** The part of a provider `resolve` reads. */
export type SsoResolveProvider = Pick<
  SsoProviderRow,
  "id" | "issuer" | "allowed_domains" | "link_by_email" | "auto_create" | "auto_create_site_id"
>;

// ----- the provider's body (contracts §120.3) ---------------------------------------------------

const VISIBLE = /^[\x21-\x7e]+$/;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const PROMPTS = ["select_account", "login"] as const;
const FIELD_NAMES = [
  "name",
  "issuer",
  "client_id",
  "client_secret",
  "ca_pem",
  "redirect_base",
  "prompt",
  "allowed_domains",
  "link_by_email",
  "auto_create",
  "auto_create_site_id",
  "session_days",
  "app_enabled",
  "enabled",
  "required",
] as const;

/** Who did it, for the audit rows of the admin methods. */
export interface SsoActor {
  person_id: string;
  node_id?: string | null;
  ip?: string | null;
}

/** `ProviderView` of contracts §120.11: the columns but the secret, the documents; plus what the page shows. */
export function providerView(
  row: SsoProviderRow,
  opts: { certificateHosts?: readonly string[] } = {},
): Record<string, unknown> {
  const { client_secret, discovery: _d, jwks: _j, ...rest } = row;
  const host = new URL(row.redirect_base).hostname.toLowerCase();
  return {
    ...rest,
    secret_hint: client_secret.slice(-4),
    redirect_uri: `${row.redirect_base}/api/sso/callback`,
    app_redirect_uri: SSO_APP_REDIRECT_URI,
    redirect_base_in_certificate: (opts.certificateHosts ?? []).some(
      (h) => h.toLowerCase().replace(/^\[|\]$/g, "") === host.replace(/^\[|\]$/g, ""),
    ),
  };
}

export interface SsoServiceOptions {
  /** Default the platform's `fetch`. */
  fetch?: FetchLike;
  /** For `User-Agent: LineKeeperUp/<version>`. */
  version: string;
}

/** The own listener `checkWebhookUrl` refuses: a value, or a function (the addresses change). */
export type SelfSource = SelfListener | (() => SelfListener);

/** What a start / link start needs (contracts §120.2, §120.8). */
export interface SsoStartInput {
  tab_binding: unknown;
  /** `web` | `app`; link start of the web sends `web`. */
  client: unknown;
  /** Sign-in: the browser's node (`{ node_id, public_key, kind, label? }`). */
  node?: unknown;
  /** The request's `Origin` header (null when absent). */
  origin: string | null;
  ip: string | null;
}

export interface SsoStarted {
  ok: true;
  flow_id: string;
  authorize_url: string;
  expires_at: number;
}

export type SsoFinished =
  | { ok: true; kind: "sign_in"; session: PairResult }
  | { ok: true; kind: "link" };

export type SsoCallbackResult =
  | { ok: true; ticket: string }
  | { ok: false; error: SsoFragmentError };

// ----- the service ----------------------------------------------------------------------------

export class SsoService {
  private self: SelfSource = DEFAULT_SELF;
  private readonly fetchFn: FetchLike;
  /** `resolve` and the link writes run one at a time: two first sign-ins of one address must not create two people. */
  private chain: Promise<unknown> = Promise.resolve();
  /**
   * The verified claims of a flow, from the callback to the finish: a link still to be written (a link
   * flow, or a first sign-in by address or by auto-create), or a linked identity's fields to be
   * refreshed (contracts §120.7, review2 N-C) — (at most the ticket's
   * 60 s, memory only): the flow row has no place for a subject, and the link — and a new person —
   * must be written at the finish, after the ticket and the tab's binding have been checked, never
   * at the callback (contracts §120.16 (3): an attacker's link flow completed by a lured victim's
   * browser must link nothing; a flow that never finishes leaves no row). A restart or a restore
   * drops them; the flow then fails and is started again.
   */
  private readonly pendingLinks = new Map<string, { claims: SsoClaims; until: number }>();
  /**
   * The session that started a link flow (memory only, like `pendingLinks`): the link is written at
   * the finish only while that session is live — a session revoked or ended in the minute (a stolen
   * one the owner just signed out) links nothing.
   */
  private readonly linkSessions = new Map<string, { session_id: string; until: number }>();

  constructor(
    private readonly rt: SyncRuntime,
    private readonly opts: SsoServiceOptions,
  ) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  /** The routes tell the service which listener is the server's own (contracts §120.16 (11)); default the default port, no names. */
  setSelf(source: SelfSource): void {
    this.self = source;
  }

  private selfNow(): SelfListener {
    return typeof this.self === "function" ? this.self() : this.self;
  }

  private deps(): SsoHttpDeps {
    return { fetch: this.fetchFn, version: this.opts.version, self: this.selfNow() };
  }

  private get db(): SqliteDriver {
    return this.rt.db;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  // ----- reading the provider ---------------------------------------------------------------

  /** The plant's provider (at most one), or null. */
  provider(): SsoProviderRow | null {
    const raw = this.db.get<RawProvider>(
      "SELECT * FROM sso_provider ORDER BY created_at, id LIMIT 1",
    );
    return raw ? decodeProvider(raw) : null;
  }

  /** The provider while it is turned on, or null. */
  enabledProvider(): SsoProviderRow | null {
    const p = this.provider();
    return p?.enabled ? p : null;
  }

  /**
   * What `GET /api/sign-in/options` adds (contracts §120.10): `sso` only while enabled, `app` =
   * `app_enabled`; `sso_required` only while enabled.
   */
  publicOptions(): {
    sso: { name: string; redirect_origin: string; app: boolean } | null;
    sso_required: boolean;
  } {
    const p = this.enabledProvider();
    if (!p) return { sso: null, sso_required: false };
    return {
      sso: { name: p.name, redirect_origin: new URL(p.redirect_base).origin, app: p.app_enabled },
      sso_required: p.required,
    };
  }

  /**
   * Whether «required» (while enabled) turns this role's password sign-in away (contracts §120.9):
   * everyone but an administrator, break-glass. Called by the password step after the password
   * verified.
   */
  passwordRefused(role: Role | null): boolean {
    const p = this.enabledProvider();
    return p !== null && p.required && role !== "admin";
  }

  /** Whether a live administrator has a password (contracts §120.3, §120.9: «required» needs one). */
  adminHasPassword(): boolean {
    for (const state of this.rt.authority.store.editable.values()) {
      if (state.entity !== "person" || isPersonRemoved(state.fields)) continue;
      if (state.fields.kind != null) continue;
      if (this.rt.roleOf(state.entity_id) === "admin" && this.rt.hasPassword(state.entity_id)) {
        return true;
      }
    }
    return false;
  }

  /** `GET /api/admin/sso` (contracts §120.11); the route adds the certificate's hosts for `redirect_base_in_certificate`. */
  adminOverview(opts: { certificateHosts?: readonly string[] } = {}): {
    provider: Record<string, unknown> | null;
    identities: Array<{
      id: string;
      person_id: string;
      person_name: string;
      email: string | null;
      name: string | null;
      linked_by: SsoLinkedBy;
      linked_at: number;
      last_sign_in_at: number | null;
    }>;
    default_redirect_base: string | null;
    admin_has_password: boolean;
  } {
    const p = this.provider();
    const rows = this.db.all<SsoIdentityRow>("SELECT * FROM sso_identity ORDER BY linked_at, id");
    return {
      provider: p ? providerView(p, opts) : null,
      identities: rows.map((r) => {
        const person = this.rt.authority.store.get("person", r.person_id);
        const name = person?.cls === "editable" ? person.fields.name : null;
        return {
          id: r.id,
          person_id: r.person_id,
          person_name: typeof name === "string" ? name : "",
          email: r.email,
          name: r.name,
          linked_by: r.linked_by,
          linked_at: r.linked_at,
          last_sign_in_at: r.last_sign_in_at,
        };
      }),
      default_redirect_base: this.rt.linkUrl(),
      admin_has_password: this.adminHasPassword(),
    };
  }

  // ----- writing the provider (contracts §120.3) ----------------------------------------------

  private updateProvider(id: string, cols: Record<string, unknown>): void {
    const names = Object.keys(cols);
    if (names.length === 0) return;
    const params: Record<string, unknown> = { id };
    for (const name of names) {
      const value = cols[name];
      params[name] =
        typeof value === "boolean"
          ? value
            ? 1
            : 0
          : value !== null && typeof value === "object"
            ? JSON.stringify(value)
            : (value ?? null);
    }
    this.db.run(
      `UPDATE sso_provider SET ${names.map((n) => `${n} = $${n}`).join(", ")} WHERE id = $id`,
      params as never,
    );
  }

  /** `ca_pem` null, or 1–10 `CERTIFICATE` blocks and nothing else, each parsed and not expired. */
  private checkCa(value: unknown): { ok: true; pem: string | null } | SsoRefusal {
    if (value === null) return { ok: true, pem: null };
    const bad = (detail: string): SsoRefusal =>
      refuse(400, "ca_invalid", { field: "ca_pem", detail });
    if (typeof value !== "string") return refuse(400, "invalid", { field: "ca_pem" });
    const pem = value.trim();
    if (pem.length > 65_536) return bad("too_long");
    const blocks = pem.match(CERT_BLOCK) ?? [];
    if (blocks.length === 0) return bad("no_certificate");
    if (blocks.length > 10) return bad("too_many");
    // A private key or anything else pasted beside the certificates is refused, not ignored.
    if (pem.replace(CERT_BLOCK, "").trim() !== "") return bad("not_certificate");
    const now = this.rt.now();
    for (const block of blocks) {
      try {
        if (parseCertificate(block).notAfter.getTime() <= now) return bad("expired");
      } catch {
        return bad("parse");
      }
    }
    return { ok: true, pem };
  }

  /**
   * `PUT /api/admin/sso/provider` (contracts §120.3): makes the provider (`201`) or changes it
   * (`200`). Omitted fields keep their value (the defaults when making); `client_secret` is
   * required when making. Switching on — and a change of `issuer` or `ca_pem` while on — runs
   * the test with the new values first and saves nothing on a failure (`409 discovery_failed`).
   */
  async saveProvider(
    body: unknown,
    actor: SsoActor,
  ): Promise<{ ok: true; created: boolean; provider: SsoProviderRow } | SsoRefusal> {
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return refuse(400, "invalid");
    }
    const b = body as Record<string, unknown>;
    const prev = this.provider();
    const given = (key: string): boolean => b[key] !== undefined;
    const bad = (field: string): SsoRefusal => refuse(400, "invalid", { field });
    const self = this.selfNow();

    // name
    let name = prev?.name;
    if (given("name") || !prev) {
      if (typeof b.name !== "string") return bad("name");
      const text = b.name.trim();
      if (text.length < 1 || text.length > 40 || hasControlCharacter(text)) return bad("name");
      name = text;
    }
    // issuer
    let issuer = prev?.issuer;
    if (given("issuer") || !prev) {
      if (typeof b.issuer !== "string") return bad("issuer");
      const text = b.issuer.trim();
      if (text.length < 1 || text.length > 500) return bad("issuer");
      const checked = checkWebhookUrl(text, self);
      if (!checked.ok) return refuse(400, checked.error, { field: "issuer" });
      const url = new URL(text);
      if (url.protocol !== "https:") return refuse(400, "url_scheme", { field: "issuer" });
      if (url.search !== "" || url.hash !== "" || text.includes("?") || text.includes("#")) {
        return refuse(400, "url_invalid", { field: "issuer" });
      }
      issuer = text;
    }
    // client_id
    let clientId = prev?.client_id;
    if (given("client_id") || !prev) {
      if (
        typeof b.client_id !== "string" ||
        b.client_id.length < 1 ||
        b.client_id.length > 255 ||
        !VISIBLE.test(b.client_id)
      ) {
        return bad("client_id");
      }
      clientId = b.client_id;
    }
    // client_secret: required when making, omitted = kept, "" invalid
    let clientSecret = prev?.client_secret;
    if (given("client_secret") || !prev) {
      if (
        typeof b.client_secret !== "string" ||
        b.client_secret.length < 1 ||
        b.client_secret.length > 1024 ||
        !VISIBLE.test(b.client_secret)
      ) {
        return bad("client_secret");
      }
      clientSecret = b.client_secret;
    }
    // ca_pem
    let caPem = prev?.ca_pem ?? null;
    if (b.ca_pem !== undefined) {
      const checked = this.checkCa(b.ca_pem);
      if (!checked.ok) return checked;
      caPem = checked.pem;
    }
    // redirect_base: an https origin, stored as `URL.origin`
    let redirectBase = prev?.redirect_base;
    if (given("redirect_base") || !prev) {
      if (typeof b.redirect_base !== "string") return bad("redirect_base");
      const text = b.redirect_base.trim();
      if (text.length < 1 || text.length > 200 || text.includes("?") || text.includes("#")) {
        return bad("redirect_base");
      }
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        return bad("redirect_base");
      }
      if (
        url.protocol !== "https:" ||
        url.username !== "" ||
        url.password !== "" ||
        url.pathname !== "/" ||
        url.hostname === ""
      ) {
        return bad("redirect_base");
      }
      redirectBase = url.origin;
    }
    // prompt
    let prompt = prev?.prompt ?? null;
    if (b.prompt !== undefined) {
      if (b.prompt !== null && !(PROMPTS as readonly unknown[]).includes(b.prompt)) {
        return bad("prompt");
      }
      prompt = b.prompt as SsoProviderRow["prompt"];
    }
    // allowed_domains: lower-cased host names, deduplicated, sorted
    let domains = prev?.allowed_domains ?? [];
    if (b.allowed_domains !== undefined) {
      if (!Array.isArray(b.allowed_domains) || b.allowed_domains.length > 100) {
        return bad("allowed_domains");
      }
      const set = new Set<string>();
      for (const d of b.allowed_domains) {
        if (typeof d !== "string") return bad("allowed_domains");
        const host = d.trim().toLowerCase();
        if (host.length > 253 || !HOST.test(host)) return bad("allowed_domains");
        set.add(host);
      }
      if (set.size > 20) return bad("allowed_domains");
      domains = [...set].sort();
    }
    // booleans
    const flags = {
      link_by_email: prev?.link_by_email ?? true,
      auto_create: prev?.auto_create ?? false,
      app_enabled: prev?.app_enabled ?? false,
      enabled: prev?.enabled ?? false,
      required: prev?.required ?? false,
    };
    for (const key of Object.keys(flags) as Array<keyof typeof flags>) {
      if (b[key] === undefined) continue;
      if (typeof b[key] !== "boolean") return bad(key);
      flags[key] = b[key] as boolean;
    }
    // session_days: 7 | 30 | 90 | null (made at 30)
    let sessionDays = prev ? prev.session_days : 30;
    if (b.session_days !== undefined) {
      if (!(SSO_SESSION_DAYS as readonly unknown[]).includes(b.session_days)) {
        return bad("session_days");
      }
      sessionDays = b.session_days as number | null;
    }
    // auto_create's site and domains
    let siteId = prev?.auto_create_site_id ?? null;
    if (b.auto_create_site_id !== undefined) {
      if (b.auto_create_site_id !== null && typeof b.auto_create_site_id !== "string") {
        return bad("auto_create_site_id");
      }
      siteId = b.auto_create_site_id as string | null;
    }
    if (flags.auto_create && siteId === null) return bad("auto_create_site_id");
    if (siteId !== null && !this.siteIsLive(siteId)) return refuse(404, "site_not_found");
    if (flags.auto_create && domains.length === 0) return bad("allowed_domains");
    // required needs enabled and an administrator who can still sign in with a password
    if (flags.required && !flags.enabled) return bad("required");
    if (flags.required && !this.adminHasPassword()) return refuse(409, "no_admin_password");

    // The issuer of a provider with links is not changed (an identity is the pair issuer + sub).
    const issuerChanged = prev !== null && issuer !== prev.issuer;
    const caChanged = prev !== null && (caPem ?? null) !== prev.ca_pem;
    if (issuerChanged) {
      const count = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sso_identity")?.n ?? 0;
      if (count > 0) return refuse(409, "issuer_has_links", { count });
    }

    const now = this.rt.now();
    const next = {
      name: name as string,
      issuer: issuer as string,
      client_id: clientId as string,
      client_secret: clientSecret as string,
      ca_pem: caPem,
      redirect_base: redirectBase as string,
      prompt,
      allowed_domains: domains,
      link_by_email: flags.link_by_email,
      auto_create: flags.auto_create,
      auto_create_site_id: siteId,
      session_days: sessionDays,
      app_enabled: flags.app_enabled,
      enabled: flags.enabled,
      required: flags.required,
    };

    // Switching on, and a new issuer or CA while on, are tested first and save nothing on a failure.
    let tested: Awaited<ReturnType<typeof testSsoProvider>> | null = null;
    if (next.enabled && (!prev || !prev.enabled || issuerChanged || caChanged)) {
      tested = await testSsoProvider({ issuer: next.issuer, ca_pem: next.ca_pem }, this.deps());
      if (this.rt.restoring) return refuse(503, "restoring");
      if (!tested.ok) return refuse(409, "discovery_failed", { reason: tested.error });
    }

    const keepDocs = prev !== null && !issuerChanged && !caChanged;
    const changed = FIELD_NAMES.filter((field) => {
      if (!prev) return b[field] !== undefined;
      if (b[field] === undefined) return false;
      const was = prev[field as keyof SsoProviderRow];
      const is = next[field as keyof typeof next];
      return JSON.stringify(was) !== JSON.stringify(is);
    });

    let id: string;
    if (!prev) {
      id = ulid(now);
      this.db.run(
        `INSERT INTO sso_provider (id, kind, name, issuer, client_id, client_secret, ca_pem, redirect_base, prompt,
           allowed_domains, link_by_email, auto_create, auto_create_site_id, session_days, app_enabled, enabled, required,
           discovery, discovered_at, jwks, jwks_fetched_at, last_test_at, last_test_error, created_by, created_at, updated_at)
         VALUES ($id, 'oidc', $name, $issuer, $client_id, $client_secret, $ca_pem, $redirect_base, $prompt,
           $allowed_domains, $link_by_email, $auto_create, $auto_create_site_id, $session_days, $app_enabled, $enabled, $required,
           $discovery, $discovered_at, $jwks, $jwks_fetched_at, $last_test_at, $last_test_error, $created_by, $now, $now)`,
        {
          id,
          name: next.name,
          issuer: next.issuer,
          client_id: next.client_id,
          client_secret: next.client_secret,
          ca_pem: next.ca_pem,
          redirect_base: next.redirect_base,
          prompt: next.prompt,
          allowed_domains: JSON.stringify(next.allowed_domains),
          link_by_email: next.link_by_email ? 1 : 0,
          auto_create: next.auto_create ? 1 : 0,
          auto_create_site_id: next.auto_create_site_id,
          session_days: next.session_days,
          app_enabled: next.app_enabled ? 1 : 0,
          enabled: next.enabled ? 1 : 0,
          required: next.required ? 1 : 0,
          discovery: tested?.ok ? JSON.stringify(tested.discovery) : null,
          discovered_at: tested?.ok ? now : null,
          jwks: tested?.ok ? JSON.stringify(tested.jwks) : null,
          jwks_fetched_at: tested?.ok ? now : null,
          last_test_at: tested?.ok ? now : null,
          last_test_error: null,
          created_by: actor.person_id,
          now,
        },
      );
    } else {
      id = prev.id;
      const docs: Record<string, unknown> = tested?.ok
        ? {
            discovery: tested.discovery,
            discovered_at: now,
            jwks: tested.jwks,
            jwks_fetched_at: now,
            last_test_at: now,
            last_test_error: null,
          }
        : keepDocs
          ? {}
          : { discovery: null, discovered_at: null, jwks: null, jwks_fetched_at: null };
      this.updateProvider(id, { ...next, ...docs, updated_at: now });
    }
    const saved = this.provider() as SsoProviderRow;
    this.rt.audit({
      who: actor.person_id,
      what: "sso_provider_saved",
      node: actor.node_id ?? null,
      ip: actor.ip ?? null,
      detail: {
        provider_id: saved.id,
        created: !prev,
        fields: changed,
        issuer: saved.issuer,
        client_id: saved.client_id,
        enabled: saved.enabled,
        required: saved.required,
      },
    });
    return { ok: true, created: !prev, provider: saved };
  }

  /**
   * `POST /api/admin/sso/provider/test` (contracts §120.4): discovery and keys now, for the stored
   * provider; what is fetched is kept. `404 provider_not_found` without a provider. It cannot check
   * the client secret (no grant without a person).
   */
  async testProvider(actor: SsoActor): Promise<
    | {
        ok: true;
        issuer: string;
        authorization_endpoint: string;
        token_endpoint: string;
        keys: number;
        algs: string[];
        auth_method: string;
      }
    | {
        ok: false;
        error: string;
        http_status?: number;
        detail?: string;
        discovered?: string;
        which?: string;
      }
    | SsoRefusal
  > {
    const p = this.provider();
    if (!p) return refuse(404, "provider_not_found");
    const res = await testSsoProvider(p, this.deps());
    if (this.rt.restoring) return refuse(503, "restoring");
    const now = this.rt.now();
    // Only the provider that was tested is written (a delete or a change meanwhile is not undone).
    const still = this.provider();
    if (still && still.id === p.id && still.issuer === p.issuer && still.ca_pem === p.ca_pem) {
      if (res.ok) {
        this.updateProvider(p.id, {
          discovery: res.discovery,
          discovered_at: now,
          jwks: res.jwks,
          jwks_fetched_at: now,
          last_test_at: now,
          last_test_error: null,
        });
      } else {
        this.updateProvider(p.id, { last_test_at: now, last_test_error: res.error });
      }
    }
    this.rt.audit({
      who: actor.person_id,
      what: "sso_provider_tested",
      node: actor.node_id ?? null,
      ip: actor.ip ?? null,
      detail: { ok: res.ok, ...(res.ok ? {} : { error: res.error }) },
    });
    if (res.ok) {
      return {
        ok: true,
        issuer: res.issuer,
        authorization_endpoint: res.authorization_endpoint,
        token_endpoint: res.token_endpoint,
        keys: res.keys,
        algs: res.algs,
        auth_method: res.auth_method,
      };
    }
    const { ok: _ok, ...rest } = res;
    return { ok: false, ...rest };
  }

  /**
   * `DELETE /api/admin/sso/provider` (contracts §120.3): the identities and flows go in the same
   * transaction; sessions stay (nobody is signed out).
   */
  deleteProvider(actor: SsoActor): { ok: true } | SsoRefusal {
    const p = this.provider();
    if (!p) return refuse(404, "provider_not_found");
    let identities = 0;
    this.db.transaction(() => {
      this.db.run("DELETE FROM sso_flow WHERE provider_id = $id", { id: p.id });
      identities = this.db.run("DELETE FROM sso_identity WHERE provider_id = $id", {
        id: p.id,
      }).changes;
      this.db.run("DELETE FROM sso_provider WHERE id = $id", { id: p.id });
    });
    this.pendingLinks.clear();
    this.rt.audit({
      who: actor.person_id,
      what: "sso_provider_deleted",
      node: actor.node_id ?? null,
      ip: actor.ip ?? null,
      detail: { provider_id: p.id, identities },
    });
    return { ok: true };
  }

  private siteIsLive(siteId: string): boolean {
    const site = this.rt.authority.store.get("site", siteId);
    return site?.cls === "editable" && !site.fields.deleted_at;
  }

  // ----- identities: unlinking and the person's own view --------------------------------------

  /** `DELETE /api/admin/sso/identities/:id` (contracts §120.11). Ends no session (decision 12). */
  unlinkIdentity(identityId: string, actor: SsoActor): { ok: true } | SsoRefusal {
    const row = this.db.get<SsoIdentityRow>("SELECT * FROM sso_identity WHERE id = $id", {
      id: identityId,
    });
    if (!row) return refuse(404, "identity_not_found");
    this.db.run("DELETE FROM sso_identity WHERE id = $id", { id: identityId });
    this.rt.audit({
      who: actor.person_id,
      what: "sso_unlinked",
      node: actor.node_id ?? null,
      ip: actor.ip ?? null,
      detail: { identity_id: row.id, person_id: row.person_id, by: "admin" },
    });
    return { ok: true };
  }

  /** `GET /api/session/sso` (contracts §120.8). */
  selfView(personId: string): {
    provider: { name: string } | null;
    identity: { email: string | null; linked_by: SsoLinkedBy; linked_at: number } | null;
  } {
    const p = this.provider();
    if (!p) return { provider: null, identity: null };
    const row = this.db.get<SsoIdentityRow>(
      "SELECT * FROM sso_identity WHERE provider_id = $p AND person_id = $person",
      { p: p.id, person: personId },
    );
    return {
      provider: { name: p.name },
      identity: row
        ? { email: row.email, linked_by: row.linked_by, linked_at: row.linked_at }
        : null,
    };
  }

  /** `DELETE /api/session/sso` (contracts §120.8): the person's own link goes; `404 not_linked` when there is none. */
  unlinkSelf(personId: string, actor: SsoActor): { ok: true } | SsoRefusal {
    const row = this.db.get<SsoIdentityRow>(
      "SELECT * FROM sso_identity WHERE person_id = $person ORDER BY linked_at LIMIT 1",
      { person: personId },
    );
    if (!row) return refuse(404, "not_linked");
    this.db.run("DELETE FROM sso_identity WHERE id = $id", { id: row.id });
    this.rt.audit({
      who: actor.person_id,
      what: "sso_unlinked",
      node: actor.node_id ?? null,
      ip: actor.ip ?? null,
      detail: { identity_id: row.id, person_id: row.person_id, by: "self" },
    });
    return { ok: true };
  }

  // ----- discovery and keys of the stored provider --------------------------------------------

  /** The discovery of a started flow: the cached copy while fresh, else fetched; a failed refresh keeps the cached copy (contracts §120.4). */
  private async freshDiscovery(p: SsoProviderRow): Promise<SsoDiscovery | null> {
    if (p.discovery && !ssoCacheStale(p.discovered_at, this.rt.now())) return p.discovery;
    const got = await discoverIssuer(p, this.deps());
    if (this.rt.restoring) return null;
    const now = this.rt.now();
    const still = this.provider();
    const mine = still !== null && still.id === p.id && still.issuer === p.issuer;
    if (got.ok) {
      if (mine) {
        this.updateProvider(p.id, {
          discovery: got.discovery,
          discovered_at: now,
          last_test_error: null,
        });
      }
      return got.discovery;
    }
    if (mine) this.updateProvider(p.id, { last_test_error: got.error });
    return p.discovery;
  }

  /** The keys: the cached copy while fresh, else fetched; a failed refresh keeps the cached copy. */
  private async freshKeys(p: SsoProviderRow, discovery: SsoDiscovery): Promise<SsoJwks | null> {
    if (p.jwks && !ssoCacheStale(p.jwks_fetched_at, this.rt.now())) return p.jwks;
    const got = await fetchJwks({ jwks_uri: discovery.jwks_uri, ca_pem: p.ca_pem }, this.deps());
    if (this.rt.restoring) return null;
    const now = this.rt.now();
    const still = this.provider();
    const mine = still !== null && still.id === p.id && still.issuer === p.issuer;
    if (got.ok) {
      if (mine) this.updateProvider(p.id, { jwks: got.jwks, jwks_fetched_at: now });
      return got.jwks;
    }
    if (mine) this.updateProvider(p.id, { last_test_error: got.error });
    return p.jwks;
  }

  // ----- the browser flow (contracts §120.2) --------------------------------------------------

  private readFlow(id: string): SsoFlowRow | undefined {
    return this.db.get<SsoFlowRow>("SELECT * FROM sso_flow WHERE id = $id", { id });
  }

  /** `POST /api/sso/start` (contracts §120.2): a flow for a browser that wants to sign in. */
  async start(input: SsoStartInput): Promise<SsoStarted | SsoRefusal> {
    return this.begin("sign_in", input, null);
  }

  /**
   * `POST /api/sso/link/start` (contracts §120.8): a flow for a signed-in person who wants to link an
   * account. `session_id` is the session that asks: the finish needs it to be live still.
   *
   * With `checkOnly` it runs the refusals that need no secret and writes nothing (no sweep, no flow,
   * no network): the route asks the proof of the person only after these, so a refused start never
   * spends a recovery code. `null` = none of them applies.
   */
  async linkStart(
    input: Omit<SsoStartInput, "node"> & { person_id: string; session_id: string },
    options: { checkOnly: true },
  ): Promise<SsoRefusal | null>;
  async linkStart(
    input: Omit<SsoStartInput, "node"> & { person_id: string; session_id: string },
  ): Promise<SsoStarted | SsoRefusal>;
  async linkStart(
    input: Omit<SsoStartInput, "node"> & { person_id: string; session_id: string },
    options?: { checkOnly: true },
  ): Promise<SsoStarted | SsoRefusal | null> {
    const res = await this.begin(
      "link",
      input,
      input.person_id,
      input.session_id,
      options?.checkOnly === true,
    );
    return res === "checked" ? null : res;
  }

  private async begin(
    purpose: SsoFlowPurpose,
    input: SsoStartInput,
    personId: string | null,
    sessionId?: string | null,
    checkOnly?: false,
  ): Promise<SsoStarted | SsoRefusal>;
  private async begin(
    purpose: SsoFlowPurpose,
    input: SsoStartInput,
    personId: string | null,
    sessionId: string | null,
    checkOnly: boolean,
  ): Promise<SsoStarted | SsoRefusal | "checked">;
  private async begin(
    purpose: SsoFlowPurpose,
    input: SsoStartInput,
    personId: string | null,
    sessionId: string | null = null,
    checkOnly = false,
  ): Promise<SsoStarted | SsoRefusal | "checked"> {
    const provider = this.enabledProvider();
    if (!provider) return refuse(404, "sso_off");
    if (input.client !== "web" && input.client !== "app") return refuse(400, "invalid");
    const client: SsoFlowClient = input.client;
    if (typeof input.tab_binding !== "string" || !/^[0-9a-f]{64}$/.test(input.tab_binding)) {
      return refuse(400, "invalid");
    }
    if (client === "web") {
      const redirectOrigin = new URL(provider.redirect_base).origin;
      if (input.origin !== redirectOrigin) {
        return refuse(409, "sso_wrong_origin", { redirect_origin: redirectOrigin });
      }
    } else if (!provider.app_enabled) {
      return refuse(409, "app_off");
    }
    let node: NodeInput | null = null;
    if (purpose === "sign_in") {
      if (input.node === null || typeof input.node !== "object" || Array.isArray(input.node)) {
        return refuse(400, "invalid");
      }
      node = await this.rt.validateNode(input.node as Parameters<SyncRuntime["validateNode"]>[0]);
      if (!node) return refuse(400, "invalid");
      const gate = this.rt.nodeGate(node);
      if ("ok" in gate) return refuse(gate.status, gate.error);
    } else if (personId !== null) {
      const taken = this.db.get(
        "SELECT 1 AS one FROM sso_identity WHERE provider_id = $p AND person_id = $person",
        { p: provider.id, person: personId },
      );
      if (taken) return refuse(409, "already_linked");
    }
    if (this.rt.restoring) return refuse(503, "restoring");

    const now = this.rt.now();
    // A check-only start writes nothing (contracts §120.8): the sweep waits for the real one.
    if (!checkOnly) {
      this.db.run("DELETE FROM sso_flow WHERE created_at < $before", {
        before: now - SSO_FLOW_KEEP_MS,
      });
      for (const [flowId, held] of this.pendingLinks) {
        if (held.until <= now) this.pendingLinks.delete(flowId);
      }
      for (const [flowId, held] of this.linkSessions) {
        if (held.until <= now) this.linkSessions.delete(flowId);
      }
    }
    const live =
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sso_flow WHERE status = 'started' AND expires_at > $now",
        { now },
      )?.n ?? 0;
    if (live >= SSO_FLOWS_LIVE_MAX) return refuse(503, "busy");
    if (input.ip !== null) {
      const mine =
        this.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM sso_flow WHERE status = 'started' AND expires_at > $now AND ip = $ip",
          { now, ip: input.ip },
        )?.n ?? 0;
      if (mine >= SSO_FLOWS_PER_IP_MAX) return refuse(503, "busy");
    }
    if (checkOnly) return "checked";

    const discovery = await this.freshDiscovery(provider);
    if (!discovery) return refuse(503, this.rt.restoring ? "restoring" : "unavailable");
    const keys = await this.freshKeys(provider, discovery);
    if (!keys) return refuse(503, this.rt.restoring ? "restoring" : "unavailable");
    // The provider may have been changed or deleted while the documents were fetched.
    const current = this.enabledProvider();
    if (!current || current.id !== provider.id || current.issuer !== provider.issuer) {
      return refuse(404, "sso_off");
    }

    const secrets = newFlowSecrets();
    const id = randomToken();
    const redirectUri =
      client === "app" ? SSO_APP_REDIRECT_URI : `${provider.redirect_base}/api/sso/callback`;
    const expiresAt = now + SSO_FLOW_TTL_MS;
    this.db.run(
      `INSERT INTO sso_flow (id, provider_id, issuer, purpose, client, redirect_uri, state_hash, nonce, code_verifier,
         tab_binding, node_id, node_public_key, node_kind, node_label, person_id, status, ip, created_at, expires_at)
       VALUES ($id, $provider_id, $issuer, $purpose, $client, $redirect_uri, $state_hash, $nonce, $code_verifier,
         $tab_binding, $node_id, $node_public_key, $node_kind, $node_label, $person_id, 'started', $ip, $now, $expires_at)`,
      {
        id,
        provider_id: provider.id,
        issuer: provider.issuer,
        purpose,
        client,
        redirect_uri: redirectUri,
        state_hash: ssoHash("state", secrets.state),
        nonce: secrets.nonce,
        code_verifier: secrets.code_verifier,
        tab_binding: input.tab_binding,
        node_id: node?.node_id ?? null,
        node_public_key: node?.public_key ?? null,
        node_kind: node?.kind ?? null,
        node_label: node?.label ?? null,
        person_id: personId,
        ip: input.ip,
        now,
        expires_at: expiresAt,
      },
    );
    if (sessionId !== null) {
      this.linkSessions.set(id, { session_id: sessionId, until: expiresAt + SSO_TICKET_TTL_MS });
    }
    return {
      ok: true,
      flow_id: id,
      authorize_url: buildAuthorizeUrl({
        authorization_endpoint: discovery.authorization_endpoint,
        client_id: provider.client_id,
        redirect_uri: redirectUri,
        state: secrets.state,
        nonce: secrets.nonce,
        code_verifier: secrets.code_verifier,
        prompt: provider.prompt,
      }),
      expires_at: expiresAt,
    };
  }

  /** Whether `state` is the state of a flow we hold (any status): what the callback's limiter counts as a failure. */
  knowsState(state: unknown): boolean {
    if (typeof state !== "string" || state === "" || state.length > 512) return false;
    return (
      this.db.get("SELECT 1 AS one FROM sso_flow WHERE state_hash = $h", {
        h: ssoHash("state", state),
      }) !== undefined
    );
  }

  /** Ends a flow: the status, the code, and the secrets it still held are gone. */
  private endFlow(id: string, status: "failed" | "done", error: string | null): void {
    this.db.run(
      "UPDATE sso_flow SET status = $status, error = $error, code_verifier = NULL, ticket_hash = NULL, nonce = '' WHERE id = $id",
      { id, status, error },
    );
    this.pendingLinks.delete(id);
    this.linkSessions.delete(id);
  }

  /** A refusal of a started flow: the flow fails and one `sso_sign_in_failed` is written (codes only). */
  private failFlow<E extends string>(
    flow: SsoFlowRow,
    error: E,
    reason: string,
    seen: { email?: string | null; subject?: string | null; person_id?: string | null } = {},
    ip: string | null = flow.ip,
  ): { ok: false; error: E } {
    this.endFlow(flow.id, "failed", error);
    this.rt.audit({
      who: seen.person_id ?? flow.person_id ?? null,
      what: "sso_sign_in_failed",
      node: flow.node_id,
      ip,
      detail: {
        provider_id: flow.provider_id,
        purpose: flow.purpose,
        error,
        reason,
        ...(seen.email ? { email: seen.email } : {}),
        ...(seen.subject ? { subject: seen.subject } : {}),
      },
    });
    return { ok: false, error };
  }

  /**
   * `GET /api/sso/callback` (contracts §120.2 step 4, §120.5, §120.6): the IdP sent the browser back.
   * A ticket for the browser that started the flow, or the fragment code of the failure. An
   * unknown, used or expired `state` changes nothing (`expired`). The route turns the answer into
   * the `303` and counts the failures.
   */
  async callback(
    query: { code?: unknown; state?: unknown; error?: unknown; iss?: unknown },
    ip: string | null = null,
  ): Promise<SsoCallbackResult> {
    const expired: SsoCallbackResult = { ok: false, error: "expired" };
    const state = query.state;
    if (typeof state !== "string" || state === "" || state.length > 512) return expired;
    const found = this.db.get<SsoFlowRow>("SELECT * FROM sso_flow WHERE state_hash = $h", {
      h: ssoHash("state", state),
    });
    if (!found || found.client !== "web") return expired;
    return this.exchangeReturn(found, query, ip);
  }

  /**
   * The shared part of both returns (contracts §120.2 step 4, §120.14): the flow `found` goes from
   * `started` to `returned` once, the code is exchanged, the token checked, the person resolved. The
   * web callback hands the ticket to the browser; the app's `appCallback` finishes in the same request.
   */
  private async exchangeReturn(
    found: SsoFlowRow,
    query: { code?: unknown; state?: unknown; error?: unknown; iss?: unknown },
    ip: string | null,
  ): Promise<SsoCallbackResult> {
    const expired: SsoCallbackResult = { ok: false, error: "expired" };
    const now = this.rt.now();
    // A state works once: one guarded UPDATE moves the flow to `returned` and takes the verifier.
    const moved = this.db.run(
      "UPDATE sso_flow SET status = 'returned', code_verifier = NULL WHERE id = $id AND status = 'started' AND expires_at > $now",
      { id: found.id, now },
    );
    if (moved.changes === 0) return expired;
    const flow: SsoFlowRow = { ...found, status: "returned" };
    const verifier = found.code_verifier;
    const fail = <E extends SsoFragmentError>(
      error: E,
      reason: string,
      seen: { email?: string | null; subject?: string | null; person_id?: string | null } = {},
    ): { ok: false; error: E } => this.failFlow(flow, error, reason, seen, ip ?? flow.ip);

    // RFC 9207: an `iss` parameter, when present, is the flow's issuer.
    const iss = query.iss;
    if (iss !== undefined && (typeof iss !== "string" || !issParamOk(iss, flow.issuer))) {
      return fail("token_invalid", "iss_param");
    }
    if (query.error !== undefined) {
      const classified = classifyIdpError(typeof query.error === "string" ? query.error : "");
      return fail(classified.error, classified.idp_code);
    }
    const provider = this.provider();
    if (
      !provider ||
      !provider.enabled ||
      provider.id !== flow.provider_id ||
      provider.issuer !== flow.issuer
    ) {
      return fail("sso_off", "provider_changed");
    }
    const code = query.code;
    if (typeof code !== "string" || code === "" || code.length > 4096) {
      return fail("idp_error", "no_code");
    }
    if (verifier === null) return fail("exchange_failed", "no_verifier");

    const discovery = await this.freshDiscovery(provider);
    if (this.rt.restoring) return { ok: false, error: "unavailable" };
    if (!discovery) return fail("exchange_failed", "discovery");
    const exchanged = await exchangeCode(
      {
        token_endpoint: discovery.token_endpoint,
        auth_method: discovery.auth_method,
        client_id: provider.client_id,
        client_secret: provider.client_secret,
        ca_pem: provider.ca_pem,
      },
      { code, code_verifier: verifier, redirect_uri: flow.redirect_uri },
      this.deps(),
    );
    if (this.rt.restoring) return { ok: false, error: "unavailable" };
    if (!exchanged.ok) {
      return fail(
        "exchange_failed",
        exchanged.oauth_error ??
          exchanged.detail ??
          (exchanged.http_status !== undefined ? `http_${exchanged.http_status}` : "bad_answer"),
      );
    }

    const keys = await this.freshKeys(provider, discovery);
    if (this.rt.restoring) return { ok: false, error: "unavailable" };
    const refresher = jwksRefresher({
      jwks_uri: discovery.jwks_uri,
      ca_pem: provider.ca_pem,
      fetchedAt: keys ? (this.provider()?.jwks_fetched_at ?? null) : null,
      now: () => this.rt.now(),
      deps: this.deps(),
      onFetched: (jwks, at) => {
        if (!this.rt.restoring) this.updateProvider(provider.id, { jwks, jwks_fetched_at: at });
      },
    });
    const claims = await verifyIdToken(exchanged.id_token, {
      issuer: flow.issuer,
      clientId: provider.client_id,
      nonce: flow.nonce,
      jwks: keys,
      algs: discovery.algs,
      now: this.rt.now(),
      refreshJwks: refresher,
    });
    if (this.rt.restoring) return { ok: false, error: "unavailable" };
    if (isTokenRefusal(claims)) return fail("token_invalid", claims.reason);
    const seen = { email: clip(claims.email, 200), subject: claims.sub };

    let personId: string | null;
    let linkedBy: string;
    if (flow.purpose === "link") {
      if (flow.person_id === null) return fail("exchange_failed", "no_person", seen);
      const checked = this.checkLink(provider, claims, flow.person_id);
      if (!checked.ok) {
        return fail(checked.error, checked.reason, { ...seen, person_id: checked.person_id });
      }
      personId = flow.person_id;
      linkedBy = "self";
    } else {
      const resolved = await this.resolve(provider, claims);
      if (this.rt.restoring) return { ok: false, error: "unavailable" };
      if (!resolved.ok) {
        return fail(resolved.error, resolved.reason, { ...seen, person_id: resolved.person_id });
      }
      personId = resolved.person_id;
      // A link still to be written (by address, or a new operator) waits for the finish.
      linkedBy = "planned" in resolved ? `${resolved.linked_by}${PENDING}` : resolved.linked_by;
    }

    const ticket = randomToken();
    const ticketExpiresAt = this.rt.now() + SSO_TICKET_TTL_MS;
    this.db.run(
      "UPDATE sso_flow SET person_id = $person, linked_by = $linked_by, ticket_hash = $ticket, ticket_expires_at = $until WHERE id = $id AND status = 'returned'",
      {
        id: flow.id,
        person: personId,
        linked_by: linkedBy,
        ticket: ssoHash("ticket", ticket),
        until: ticketExpiresAt,
      },
    );
    // The claims wait in memory for the finish whatever the flow is: a link or a new person is written
    // from them, and a linked identity's «Last sign-in» (email, name) is refreshed from them (§120.7).
    this.pendingLinks.set(flow.id, { claims, until: ticketExpiresAt });
    return { ok: true, ticket };
  }

  /**
   * `POST /api/sso/app-callback` (contracts §120.14): the iPhone app's system sheet ended at
   * `SSO_APP_REDIRECT_URI?…` and the app hands that URL over, with the tab's secret. The flow is found
   * by `flow_id` (an app flow, `started`); the tab binding is checked FIRST, then the state's hash
   * (either mismatch: `403 sso_refused`, the flow fails); then the exchange of `exchangeReturn` and
   * `finish` run in this request — no ticket leaves the server. A failure of the exchange answers
   * `403 { error: <fragment code> }`.
   */
  async appCallback(input: {
    flow_id: unknown;
    url: unknown;
    tab_secret: unknown;
    node_proof?: unknown;
    ip: string | null;
  }): Promise<SsoFinished | SsoRefusal> {
    const { flow_id, url, tab_secret } = input;
    if (
      typeof flow_id !== "string" ||
      flow_id.length < 1 ||
      flow_id.length > 200 ||
      typeof url !== "string" ||
      url.length > 8192 ||
      !url.startsWith(`${SSO_APP_REDIRECT_URI}?`) ||
      typeof tab_secret !== "string" ||
      tab_secret.length < 1 ||
      tab_secret.length > 512
    ) {
      return refuse(400, "invalid");
    }
    let params: URLSearchParams;
    try {
      params = new URL(url).searchParams;
    } catch {
      return refuse(400, "invalid");
    }
    const refused = refuse(403, "sso_refused");
    const flow = this.readFlow(flow_id);
    if (!flow || flow.client !== "app" || flow.status !== "started") return refused;
    const ip = input.ip ?? flow.ip;
    if (flow.expires_at <= this.rt.now()) return refused;
    // The tab binding first, then the state's hash; both are compared whatever the first says.
    const bindingOk = safeEqual(ssoHash("tab", tab_secret), flow.tab_binding);
    const state = params.get("state");
    const stateOk =
      state !== null &&
      state !== "" &&
      state.length <= 512 &&
      safeEqual(ssoHash("state", state), flow.state_hash);
    if (!bindingOk || !stateOk) {
      this.failFlow(flow, "sso_refused", !bindingOk ? "tab_binding" : "state", {}, ip);
      return refused;
    }
    const returned = await this.exchangeReturn(
      flow,
      {
        code: params.get("code") ?? undefined,
        state,
        error: params.get("error") ?? undefined,
        iss: params.get("iss") ?? undefined,
      },
      ip,
    );
    if (!returned.ok) return refuse(403, returned.error);
    return this.finish({
      flow_id,
      ticket: returned.ticket,
      tab_secret,
      node_proof: input.node_proof,
      ip,
    });
  }

  /**
   * `POST /api/sso/finish` (contracts §120.2 step 5): the browser that started the flow shows the
   * ticket the callback gave it and the tab's secret. **Any** mismatch is `403 sso_refused` and the
   * flow fails (a ticket is never tried twice). Then who the identity is is asked again (a person
   * may have been removed in the minute), the node's gate again, and the session opens through
   * `runtime.openSession` with the provider's hard end — or, for a link, the link is written now.
   */
  async finish(input: {
    flow_id: unknown;
    ticket: unknown;
    tab_secret: unknown;
    /** The body's `node_proof` (contracts §128.3): what a re-bind of the device must carry. */
    node_proof?: unknown;
    ip: string | null;
  }): Promise<SsoFinished | SsoRefusal> {
    const { flow_id, ticket, tab_secret } = input;
    if (
      typeof flow_id !== "string" ||
      flow_id.length < 1 ||
      flow_id.length > 200 ||
      typeof ticket !== "string" ||
      ticket.length < 1 ||
      ticket.length > 200 ||
      typeof tab_secret !== "string" ||
      tab_secret.length < 1 ||
      tab_secret.length > 512
    ) {
      return refuse(400, "invalid");
    }
    const refused = refuse(403, "sso_refused");
    const flow = this.readFlow(flow_id);
    if (!flow) return refused;
    // Every comparison runs, whatever the first one says (one refusal code, no early exit).
    const now = this.rt.now();
    const ticketOk =
      flow.ticket_hash !== null && safeEqual(ssoHash("ticket", ticket), flow.ticket_hash);
    const bindingOk = safeEqual(ssoHash("tab", tab_secret), flow.tab_binding);
    const fresh = flow.ticket_expires_at !== null && flow.ticket_expires_at > now;
    if (flow.status !== "returned" || !ticketOk || !bindingOk || !fresh) {
      if (flow.status === "returned") {
        this.failFlow(
          flow,
          "sso_refused",
          !bindingOk ? "tab_binding" : !ticketOk ? "ticket" : "ticket_expired",
          {},
          input.ip ?? flow.ip,
        );
      }
      return refused;
    }
    // One winner: the ticket is spent and the flow is `done` here, before anything is awaited, so a
    // second finish at the same moment finds a flow that is no longer `returned` (it is refused and
    // does not disturb the first). A later failure of this one makes the flow `failed` again.
    const claimed = this.db.run(
      "UPDATE sso_flow SET status = 'done', ticket_hash = NULL WHERE id = $id AND status = 'returned' AND ticket_hash = $h",
      { id: flow.id, h: ssoHash("ticket", ticket) },
    );
    if (claimed.changes === 0) return refused;

    const ip = input.ip ?? flow.ip;
    const refuseAndFail = (status: number, error: string, reason: string): SsoRefusal => {
      this.failFlow(flow, error, reason, { person_id: flow.person_id }, ip);
      return refuse(status, error);
    };
    const provider = this.provider();
    if (
      !provider ||
      !provider.enabled ||
      provider.id !== flow.provider_id ||
      provider.issuer !== flow.issuer
    ) {
      return refuseAndFail(403, "sso_off", "provider_changed");
    }
    let personId = flow.person_id;
    let linkedBy = flow.linked_by;
    if (flow.purpose === "sign_in" && flow.linked_by?.endsWith(PENDING)) {
      // The link by address, or the new operator, is written now: the ticket and the tab have passed.
      const held = this.pendingLinks.get(flow.id);
      this.pendingLinks.delete(flow.id);
      if (!held || held.until <= now) return refuseAndFail(403, "sso_refused", "lost");
      const by = flow.linked_by.slice(0, -PENDING.length) as "email" | "created";
      const committed = await this.commitResolution(provider, held.claims, {
        ok: true,
        planned: true,
        person_id: flow.person_id,
        identity_id: null,
        linked_by: by,
      });
      if (!committed.ok) {
        return refuseAndFail(403, committed.error, committed.reason);
      }
      personId = committed.person_id;
      linkedBy = committed.linked_by;
      this.db.run("UPDATE sso_flow SET person_id = $person, linked_by = $by WHERE id = $id", {
        id: flow.id,
        person: personId,
        by: linkedBy,
      });
    }
    // A sign-in as an identity that was linked already (no link to write): its claims wait for the
    // write of «Last sign-in» below (contracts §120.7, review2 N-C).
    let signedInClaims: SsoClaims | null = null;
    if (flow.purpose === "sign_in" && !flow.linked_by?.endsWith(PENDING)) {
      const held = this.pendingLinks.get(flow.id);
      this.pendingLinks.delete(flow.id);
      if (held && held.until > now) signedInClaims = held.claims;
    }
    if (personId === null) return refuseAndFail(403, "sso_refused", "no_person");

    if (flow.purpose === "link") {
      const held = this.pendingLinks.get(flow.id);
      this.pendingLinks.delete(flow.id);
      if (!held || held.until <= now) return refuseAndFail(403, "sso_refused", "lost");
      // The session that started the link is still the person's, and live (revoked, signed out, expired: nothing is linked).
      const startedBy = this.linkSessions.get(flow.id);
      this.linkSessions.delete(flow.id);
      if (!startedBy || !this.sessionLive(startedBy.session_id, personId, now)) {
        return refuseAndFail(403, "sso_refused", "session_ended");
      }
      const linked = this.completeLink(provider, held.claims, personId, flow, ip);
      if (!linked.ok) return refuseAndFail(403, linked.error, linked.reason);
      this.endFlow(flow.id, "done", null);
      return { ok: true, kind: "link" };
    }

    // The person may still sign in (contracts §120.7 step 5, again): removed in the minute, gone from every site …
    const may = this.maySignIn(personId);
    if (!may.ok) return refuseAndFail(403, "no_access", may.reason);
    if (flow.node_id === null || flow.node_public_key === null || flow.node_kind === null) {
      return refuseAndFail(403, "sso_refused", "no_node");
    }
    const node: NodeInput = {
      node_id: flow.node_id,
      public_key: flow.node_public_key,
      kind: flow.node_kind,
      label: flow.node_label,
    };
    const gate = this.rt.nodeGate(node);
    if ("ok" in gate) return refuseAndFail(gate.status, gate.error, "node_gate");
    const days = provider.session_days;
    const session = await this.rt.openSession(node, gate.existing, personId, undefined, {
      hardExpiresAt: days === null ? null : this.rt.now() + days * DAY_MS,
      nodeProof: input.node_proof,
    });
    // A re-bind without proof of the device's key (contracts §128.3) fails the flow like the other
    // refusals here, with its reason in the audit row (never the signature).
    if ("ok" in session) {
      return refuseAndFail(session.status, session.error, session.reason ?? "open_session");
    }
    this.endFlow(flow.id, "done", null);
    // Contracts §120.7 (review2 N-C): what a sign-in changes on the identity — «Last sign-in», the
    // verified address (or null, L3) and the name — is written here, after the ticket and the tab
    // passed, never at the callback: a lured victim's unfinished flow must not move «Last sign-in».
    if (signedInClaims) {
      this.db.run(
        "UPDATE sso_identity SET email = $email, name = $name, last_sign_in_at = $now WHERE provider_id = $p AND person_id = $person",
        {
          email: verifiedEmail(signedInClaims),
          name: clip(signedInClaims.name, 200),
          now: this.rt.now(),
          p: provider.id,
          person: personId,
        },
      );
    } else {
      this.db.run(
        "UPDATE sso_identity SET last_sign_in_at = $now WHERE provider_id = $p AND person_id = $person",
        { now: this.rt.now(), p: provider.id, person: personId },
      );
    }
    this.rt.audit({
      who: personId,
      what: "sign_in",
      node: session.node_id,
      ip,
      detail: { method: "sso", provider_id: provider.id, linked_by: linkedBy },
    });
    return { ok: true, kind: "sign_in", session };
  }

  private sessionLive(sessionId: string, personId: string, now: number): boolean {
    const row = this.db.get<SessionRow>("SELECT * FROM session WHERE id = $id", { id: sessionId });
    return row !== undefined && row.person_id === personId && isSessionLive(row, now);
  }

  /** Drops every flow (and the claims waiting for a finish): `runtime.restore()` calls it right after the restored file is opened (contracts §120.3). */
  dropFlows(): void {
    this.db.run("DELETE FROM sso_flow");
    this.pendingLinks.clear();
    this.linkSessions.clear();
  }

  // ----- who the identity is (contracts §120.7) -----------------------------------------------

  /** Whether a person may get a session by SSO at all (contracts §120.7 step 5): live, staff, with a role. Every role, an operator too. */
  maySignIn(personId: string): { ok: true } | { ok: false; reason: string } {
    if (personId === SYSTEM_ACTOR_ID) return { ok: false, reason: "person_removed" };
    if (!this.rt.livePerson(personId)) return { ok: false, reason: "person_removed" };
    const state = this.rt.authority.store.get("person", personId);
    if (state?.cls === "editable" && state.fields.kind != null) {
      return { ok: false, reason: "contractor" };
    }
    if (this.rt.roleOf(personId) === null) return { ok: false, reason: "no_role" };
    return { ok: true };
  }

  /** Contracts §120.7 step 1: the allowed domains (and a Workspace `hd`) — for linked identities too. */
  private domainRefusal(
    provider: Pick<SsoProviderRow, "allowed_domains">,
    claims: SsoClaims,
  ): string | null {
    if (provider.allowed_domains.length === 0) return null;
    const verified = verifiedEmail(claims);
    if (verified === null) {
      return wellFormedEmail(claims.email) === null ? "no_email" : "email_unverified";
    }
    const domain = verified.slice(verified.indexOf("@") + 1);
    if (!provider.allowed_domains.includes(domain)) return "domain";
    if (
      typeof claims.hd === "string" &&
      !provider.allowed_domains.includes(claims.hd.trim().toLowerCase())
    ) {
      return "hd";
    }
    return null;
  }

  /**
   * Who a verified token is (contracts §120.7): `domain_not_allowed`, the identity's person, the
   * live staff person with that verified address (never an administrator, never one who already
   * has an identity here), or — only when switched on — a new operator; then whether that person
   * may sign in. A link that is not there yet and a new person are only planned (`SsoPlanned`):
   * `commitResolution` writes them at the finish. A refusal is only a verdict (the flow's failure
   * is audited by the caller). Runs one at a time.
   */
  resolve(provider: SsoResolveProvider, claims: SsoClaims): Promise<SsoResolution> {
    return this.serial(async () => this.resolveNow(provider, claims));
  }

  /**
   * The finish's half of `resolve` (contracts §120.7, §120.8): asks again who the token is and
   * writes what `resolve` planned — the link by address, or the new operator and the link — and
   * their audit rows. A token that is an identity by now (the same `sub`, a second finish at the
   * same moment) simply is that person. Runs one at a time.
   */
  commitResolution(
    provider: SsoResolveProvider,
    claims: SsoClaims,
    planned: SsoPlanned,
  ): Promise<SsoResolved | SsoResolveRefusal> {
    return this.serial(() => this.commitNow(provider, claims, planned));
  }

  private people(): Array<{ id: string; fields: Readonly<Record<string, unknown>> }> {
    const out: Array<{ id: string; fields: Readonly<Record<string, unknown>> }> = [];
    for (const state of this.rt.authority.store.editable.values()) {
      if (state.entity === "person") out.push({ id: state.entity_id, fields: state.fields });
    }
    return out;
  }

  private identityOf(provider: { id: string }, personId: string): SsoIdentityRow | undefined {
    return this.db.get<SsoIdentityRow>(
      "SELECT * FROM sso_identity WHERE provider_id = $p AND person_id = $person",
      { p: provider.id, person: personId },
    );
  }

  private insertIdentity(
    provider: SsoResolveProvider,
    claims: SsoClaims,
    personId: string,
    by: SsoLinkedBy,
  ): SsoIdentityRow | null {
    const now = this.rt.now();
    const row: SsoIdentityRow = {
      id: ulid(now),
      provider_id: provider.id,
      issuer: provider.issuer,
      subject: claims.sub,
      person_id: personId,
      email: verifiedEmail(claims),
      name: clip(claims.name, 200),
      linked_by: by,
      linked_at: now,
      last_sign_in_at: null,
    };
    try {
      this.db.run(
        `INSERT INTO sso_identity (id, provider_id, issuer, subject, person_id, email, name, linked_by, linked_at, last_sign_in_at)
         VALUES ($id, $provider_id, $issuer, $subject, $person_id, $email, $name, $linked_by, $linked_at, NULL)`,
        { ...row },
      );
    } catch {
      return null; // the unique indexes: (issuer, sub) or (provider, person) is taken
    }
    return row;
  }

  /**
   * Contracts §120.7 step 3, «written by someone else»: the newest `change_log` line that changed
   * the person's `email` was signed by another actor and left the address that is on the card now
   * (`verified`, after the same ASCII rule). No line, or another value: not counted.
   */
  private writtenBySomeoneElse(personId: string, verified: string): boolean {
    const line = this.rt.changeLog.lastEmailWrite(personId);
    return line !== null && line.actor_id !== personId && wellFormedEmail(line.after) === verified;
  }

  private resolveNow(provider: SsoResolveProvider, claims: SsoClaims): SsoResolution {
    const domainReason = this.domainRefusal(provider, claims);
    if (domainReason !== null) {
      return { ok: false, error: "domain_not_allowed", reason: domainReason };
    }
    const notLinked = (reason: string, person_id?: string): SsoResolveRefusal => ({
      ok: false,
      error: "not_linked",
      reason,
      ...(person_id ? { person_id } : {}),
    });
    const noAccess = (personId: string): SsoResolveRefusal | null => {
      const may = this.maySignIn(personId);
      return may.ok
        ? null
        : { ok: false, error: "no_access", reason: may.reason, person_id: personId };
    };

    // 2. the link wins
    const identity = this.db.get<SsoIdentityRow>(
      "SELECT * FROM sso_identity WHERE issuer = $iss AND subject = $sub",
      { iss: claims.iss, sub: claims.sub },
    );
    if (!identity) {
      const verified = verifiedEmail(claims);
      if (verified === null) {
        return notLinked(wellFormedEmail(claims.email) === null ? "no_email" : "email_unverified");
      }
      const people = this.people();
      let reason = "link_by_email_off";
      // 3. by email: one live staff person, not an administrator, with no identity here yet
      if (provider.link_by_email) {
        const holders = people.filter(
          (p) =>
            p.id !== SYSTEM_ACTOR_ID &&
            !isPersonRemoved(p.fields) &&
            p.fields.kind == null &&
            wellFormedEmail(p.fields.email) === verified,
        );
        // Contracts §120.7 step 3 (owner 2026-10-04, review M1): an address counts only when someone
        // other than the person wrote it; the rest are dropped BEFORE «exactly one», so a copy
        // neither links nor blocks. Auto-create below still counts every card.
        const matches = holders.filter((p) => this.writtenBySomeoneElse(p.id, verified));
        if (matches.length > 1) return notLinked("ambiguous_email");
        if (matches.length === 0 && holders.length > 0) {
          // The audit says why: a line by the person, or no line that vouches for the address.
          const self = holders.some(
            (p) => this.rt.changeLog.lastEmailWrite(p.id)?.actor_id === p.id,
          );
          reason = self ? "email_self_written" : "email_no_history";
        }
        const only = matches[0];
        if (only) {
          if (this.rt.roleOf(only.id) === "admin") return notLinked("admin_must_link", only.id);
          if (this.identityOf(provider, only.id)) {
            return notLinked("person_linked_elsewhere", only.id);
          }
          // 5. may sign in — before any row: a person with no role gets no link (`no_access` wins)
          const refused = noAccess(only.id);
          if (refused) return refused;
          return {
            ok: true,
            planned: true,
            person_id: only.id,
            identity_id: null,
            linked_by: "email",
          };
        }
        if (holders.length === 0) reason = "unknown_email";
      }
      // 4. auto-create: only an operator, only for an address nobody has (live or deleted, staff or contractor)
      if (provider.auto_create && provider.allowed_domains.length > 0) {
        const taken = people.some(
          (p) =>
            typeof p.fields.email === "string" && p.fields.email.trim().toLowerCase() === verified,
        );
        if (taken) return notLinked("email_taken");
        if (
          provider.auto_create_site_id === null ||
          !this.siteIsLive(provider.auto_create_site_id)
        ) {
          return notLinked("auto_create_failed");
        }
        return {
          ok: true,
          planned: true,
          person_id: null,
          identity_id: null,
          linked_by: "created",
        };
      }
      return notLinked(reason);
    }

    // An administrator is never signed in through a link that an address made (contracts §120.7
    // step 3): promoted since, they must link themselves (unlink here, then link while signed in).
    if (identity.linked_by === "email" && this.rt.roleOf(identity.person_id) === "admin") {
      return notLinked("admin_must_link", identity.person_id);
    }
    // 5. may sign in: the link stays until unlinked
    const refused = noAccess(identity.person_id);
    if (refused) return refused;
    // Writes nothing (contracts §120.7, review2 N-C): the identity's email, name and «Last sign-in»
    // are updated by the finish.
    return {
      ok: true,
      person_id: identity.person_id,
      identity_id: identity.id,
      linked_by: identity.linked_by,
    };
  }

  private async commitNow(
    provider: SsoResolveProvider,
    claims: SsoClaims,
    planned: SsoPlanned,
  ): Promise<SsoResolved | SsoResolveRefusal> {
    // A person removed, or left without a role, since the callback is `no_access` (as the finish says it).
    if (planned.person_id !== null) {
      const may = this.maySignIn(planned.person_id);
      if (!may.ok) {
        return { ok: false, error: "no_access", reason: may.reason, person_id: planned.person_id };
      }
    }
    const again = this.resolveNow(provider, claims);
    if (!again.ok) return again;
    if (!("planned" in again)) return again;
    if (again.linked_by !== planned.linked_by || again.person_id !== planned.person_id) {
      return { ok: false, error: "not_linked", reason: "changed" };
    }
    if (this.rt.restoring) return { ok: false, error: "not_linked", reason: "restoring" };
    if (again.linked_by === "email") {
      const personId = again.person_id as string;
      const identity = this.insertIdentity(provider, claims, personId, "email");
      if (!identity)
        return {
          ok: false,
          error: "not_linked",
          reason: "person_linked_elsewhere",
          person_id: personId,
        };
      this.rt.audit({
        who: personId,
        what: "sso_linked",
        detail: { person_id: personId, provider_id: provider.id, by: "email" },
      });
      return { ok: true, person_id: personId, identity_id: identity.id, linked_by: "email" };
    }
    const verified = verifiedEmail(claims) as string;
    const local = verified.slice(0, verified.indexOf("@"));
    const name = clip(claims.name, 200) ?? local;
    const created = await this.rt.createPerson({
      name,
      role: "operator",
      site_id: provider.auto_create_site_id as string,
      email: verified,
    });
    if (!("person_id" in created))
      return { ok: false, error: "not_linked", reason: "auto_create_failed" };
    const identity = this.insertIdentity(provider, claims, created.person_id, "created");
    if (!identity) {
      return {
        ok: false,
        error: "not_linked",
        reason: "auto_create_failed",
        person_id: created.person_id,
      };
    }
    this.rt.audit({
      who: created.person_id,
      what: "person_created",
      detail: { person_id: created.person_id, via: "sso", provider_id: provider.id },
    });
    this.rt.audit({
      who: created.person_id,
      what: "sso_linked",
      detail: { person_id: created.person_id, provider_id: provider.id, by: "created" },
    });
    return {
      ok: true,
      person_id: created.person_id,
      identity_id: identity.id,
      linked_by: "created",
    };
  }

  // ----- linking while signed in (contracts §120.8) -------------------------------------------

  /**
   * What a link flow's callback may say, without writing: domains (120.7.1), then the pair (`iss`,
   * `sub`) — another person's → `identity_in_use`; this person's → done —, a person who has an
   * identity here already → `already_linked`, a person who may not sign in → `no_access`.
   */
  private checkLink(
    provider: SsoResolveProvider,
    claims: SsoClaims,
    personId: string,
  ):
    | { ok: true; already: boolean }
    | { ok: false; error: SsoFragmentError; reason: string; person_id?: string } {
    const domainReason = this.domainRefusal(provider, claims);
    if (domainReason !== null)
      return { ok: false, error: "domain_not_allowed", reason: domainReason };
    const existing = this.db.get<SsoIdentityRow>(
      "SELECT * FROM sso_identity WHERE issuer = $iss AND subject = $sub",
      { iss: claims.iss, sub: claims.sub },
    );
    if (existing && existing.person_id !== personId) {
      return { ok: false, error: "identity_in_use", reason: "other_person" };
    }
    if (!existing && this.identityOf(provider, personId)) {
      return { ok: false, error: "already_linked", reason: "has_identity" };
    }
    const may = this.maySignIn(personId);
    if (!may.ok) return { ok: false, error: "no_access", reason: may.reason, person_id: personId };
    return { ok: true, already: existing !== undefined };
  }

  /** The finish of a link flow: the checks again, then the identity (`linked_by self`) and its audit row. */
  private completeLink(
    provider: SsoProviderRow,
    claims: SsoClaims,
    personId: string,
    flow: SsoFlowRow,
    ip: string | null,
  ): { ok: true } | { ok: false; error: SsoFragmentError; reason: string } {
    const checked = this.checkLink(provider, claims, personId);
    if (!checked.ok) return checked;
    if (checked.already) return { ok: true };
    if (this.rt.restoring) return { ok: false, error: "sso_off", reason: "restoring" };
    const row = this.insertIdentity(provider, claims, personId, "self");
    if (!row) return { ok: false, error: "identity_in_use", reason: "taken" };
    this.rt.audit({
      who: personId,
      what: "sso_linked",
      node: flow.node_id,
      ip,
      detail: { person_id: personId, provider_id: provider.id, by: "self" },
    });
    return { ok: true };
  }
}
