// API tokens (contracts §115): the node of a token and whom it may act for. A token is a node the
// server owns (`node.kind = api_token`) bound to ONE staff person (`node.person_id`); its Ed25519
// private key lives in the server-only `api_token` table and never leaves the server. The REST API
// v1 signs the writes of a request with that key as the person (`SyncRuntime.tokenOps`) and they go
// through the ordinary validation chain — the matrix, the invariants, the numbering and
// `onAccepted`; never `instanceOps`, which bypasses the matrix. Whom the node may act for is
// decided here, in the authority's `nodeActor` hook:
//
//  - the token node always answers (never "the default rule"): the person's ordinary `ActorCtx`
//    while the token is active and its scope is `write`, anything else is refused with a reason;
//  - a token's state is computed at every use, never stored: revoked, expired, or its person gone
//    (deleted, a contractor, without a membership). A revoke takes effect on the next op. A phone's
//    `notify` token (contracts §174.1 (c)) is also bound to the session that minted it: it works only
//    while that session is live on its device (`device_gone` otherwise).
//
// The secret (`lkup_` + 43 url-safe characters) is shown once to the admin who made the token and
// never stored: the table keeps sha256 (hex) of `"api-token:" + secret` and a 4-character hint,
// like invites and password resets keep theirs.

import { createHash, randomBytes } from "node:crypto";
import {
  CALENDAR_SCOPE,
  isPersonalTokenScope,
  NOTIFY_SCOPE,
  type SqliteDriver,
  SYSTEM_ACTOR_ID,
  ulid,
} from "@lkup/schema";
import {
  type ActorCtx,
  type Authority,
  exportPrivateKeyB64,
  generateKeyPair,
  importKeyPair,
  type KeyPair,
} from "@lkup/sync";
import { insertNodeRow } from "./auth.ts";

/** The choices of «Expires» (contracts §115.2), in days; absent = a year, `null` = never. */
export const API_TOKEN_DAYS = [30, 90, 365] as const;
export const API_TOKEN_DEFAULT_DAYS = 365;
/** At most this many tokens in state `active` (`too_many_tokens`). */
export const API_TOKENS_MAX = 50;
/** A token's name, trimmed. */
export const API_TOKEN_NAME_MAX = 80;
/** `last_used_at` and `node.last_seen_at` are rewritten at most once a minute per token. */
export const API_TOKEN_TOUCH_MS = 60_000;
/** The prefix of every secret. */
export const API_TOKEN_PREFIX = "lkup_";
/** The refusals of the authority's hook (contracts §115.3). */
export const API_TOKEN_NO_SYNC = "api_token_no_sync";
export const API_TOKEN_INACTIVE = "api_token_inactive";
export const READ_ONLY_TOKEN = "read_only_token";
/**
 * Decision 11a (review of §115, finding 7): a token for an admin at any site must expire — `never`
 * is refused `400 invalid` with this reason, so an admin's key is never a standing impersonation.
 */
export const ADMIN_TOKEN_MUST_EXPIRE = "admin_token_must_expire";
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The scope of a token: `read` lists and gets, `write` also creates and patches, `calendar` (contracts
 * §158) reads the person's own iCalendar feed and nothing else, `notify` (contracts §174) reads the
 * person's own notification stream and nothing else.
 */
export type ApiTokenScope = "read" | "write" | typeof CALENDAR_SCOPE | typeof NOTIFY_SCOPE;

/** The name of the token a person's calendar link is (contracts §158.1). */
export const CALENDAR_TOKEN_NAME = "Calendar link";

/** The name of the token a phone's notification service reads the stream with (contracts §174.1 (c)). */
export const PHONE_TOKEN_NAME = "Phone notifications";

/** One row of the server-only `api_token` table (migration `00NN_api_tokens`). */
export interface ApiTokenRow {
  node_id: string;
  name: string;
  person_id: string;
  token_hash: string;
  hint: string;
  private_key: string;
  scope: ApiTokenScope;
  /**
   * 1 = an AI assistant connected through MCP may make changes with this token (the write tools are
   * offered to it and may be called); 0 = it may not. A `write` token's switch, default 0 — a token
   * made for a script or an ERP is not an assistant's (contracts §123.12 (4)); REST v1 ignores it.
   */
  assistant_writes: number;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
  /** Contracts §174.1 (c): the device (session node) a `notify` token belongs to; null for every other token. */
  device_node_id: string | null;
  /** Contracts §174.1 (c): the session a `notify` token was minted with (it lives and dies with it); null for every other token. */
  session_id: string | null;
}

/** Whether the MCP endpoint offers this token its write tools and lets it call them (a `write` token with the switch on). */
export function assistantMayWrite(row: Pick<ApiTokenRow, "scope" | "assistant_writes">): boolean {
  return row.scope === "write" && row.assistant_writes === 1;
}

/**
 * Why a token does or does not work now (computed, never stored). `device_gone`: a phone token whose
 * minting session is over or whose device is no longer signed in (signed out, revoked or forgotten).
 */
export type ApiTokenState = "active" | "revoked" | "expired" | "person_inactive" | "device_gone";

/** What `tokenState` needs to know about the person a token acts for. */
export interface TokenPerson {
  /** The person exists and is not soft-deleted. */
  live: boolean;
  /** Staff: not a contractor (`person.kind` unset). */
  staff: boolean;
  /** The person has a membership (`runtime.roleOf(person) !== null`). */
  has_role: boolean;
}

/**
 * The state of a token (contracts §115.2), in this order: `revoked`, `expired` (`expires_at ≤
 * now`), `person_inactive` (the person deleted, not staff, or without a membership), else `active`.
 */
export function tokenState(
  row: Pick<ApiTokenRow, "revoked_at" | "expires_at">,
  person: TokenPerson | undefined,
  now: number,
): ApiTokenState {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at !== null && row.expires_at <= now) return "expired";
  if (!person?.live || !person.staff || !person.has_role) return "person_inactive";
  return "active";
}

/** A new secret (`lkup_` + 32 random bytes, base64url: 43 characters), its hash and its hint. */
export function newApiToken(): { secret: string; hash: string; hint: string } {
  const secret = `${API_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { secret, hash: apiTokenHash(secret), hint: apiTokenHint(secret) };
}

/** sha256 (hex) of `"api-token:" + secret` — another hash domain than `session:` and `invite:`. */
export function apiTokenHash(secret: string): string {
  return createHash("sha256").update(`api-token:${secret}`, "utf8").digest("hex");
}

/** The first 4 characters after the prefix (shown `lkup_AbCd…`). */
export function apiTokenHint(secret: string): string {
  return secret.slice(API_TOKEN_PREFIX.length, API_TOKEN_PREFIX.length + 4);
}

/** Whether a string can be a token at all: length and alphabet only, no lookup. */
export function isApiTokenFormat(value: string): boolean {
  return /^lkup_[A-Za-z0-9_-]{43}$/.test(value);
}

/**
 * `expires_days` of the make-a-token request (contracts §115.2): absent = a year, `null` = never,
 * else one of the choices; anything else is null (invalid). Returns the number of days or `null`
 * for never, wrapped so that "invalid" differs from "never".
 */
export function expiresDaysOf(value: unknown): { days: number | null } | null {
  if (value === undefined) return { days: API_TOKEN_DEFAULT_DAYS };
  if (value === null) return { days: null };
  return typeof value === "number" && (API_TOKEN_DAYS as readonly number[]).includes(value)
    ? { days: value }
    : null;
}

export function expiresAtOf(now: number, days: number | null): number | null {
  return days === null ? null : now + days * DAY_MS;
}

// ----- rows ------------------------------------------------------------------------------------

export function tokenById(db: SqliteDriver, nodeId: string): ApiTokenRow | undefined {
  return db.get<ApiTokenRow>("SELECT * FROM api_token WHERE node_id = $id", { id: nodeId });
}

/** By the hash, through the unique index (the caller controls the preimage, not the hash). */
export function tokenByHash(db: SqliteDriver, hash: string): ApiTokenRow | undefined {
  return db.get<ApiTokenRow>("SELECT * FROM api_token WHERE token_hash = $hash", { hash });
}

/** Every token, newest first. */
export function allTokens(db: SqliteDriver): ApiTokenRow[] {
  return db.all<ApiTokenRow>("SELECT * FROM api_token ORDER BY created_at DESC, node_id DESC");
}

/** The tokens of one person that are calendar links (contracts §158.1), newest first, revoked ones too. */
export function calendarTokensOf(db: SqliteDriver, personId: string): ApiTokenRow[] {
  return db.all<ApiTokenRow>(
    "SELECT * FROM api_token WHERE person_id = $p AND scope = $scope ORDER BY created_at DESC, node_id DESC",
    { p: personId, scope: CALENDAR_SCOPE },
  );
}

/** The phone tokens (contracts §174.1 (c)) of one person on one device, newest first, revoked ones too. */
export function phoneTokensOf(
  db: SqliteDriver,
  personId: string,
  deviceNodeId: string,
): ApiTokenRow[] {
  return db.all<ApiTokenRow>(
    "SELECT * FROM api_token WHERE person_id = $p AND scope = $scope AND device_node_id = $d ORDER BY created_at DESC, node_id DESC",
    { p: personId, scope: NOTIFY_SCOPE, d: deviceNodeId },
  );
}

// ----- the service -----------------------------------------------------------------------------

export interface ApiTokensOptions {
  db: () => SqliteDriver;
  authority: () => Authority;
  now: () => number;
  /** The contact report of the runtime (`node.last_seen_at`). */
  touchNode: (nodeId: string, now: number) => void;
  /**
   * Contracts §174.1 (c): whether the device (a session node) is neither revoked nor forgotten and
   * the session the token was minted with (`sessionId`) is still that person's live, non-station
   * session on that node: any other session of the node, older or newer, does not count, so a
   * sign-in after the token's death never brings it back. Asked for every use of a phone token.
   */
  deviceSignedIn: (deviceNodeId: string, personId: string, sessionId: string | null) => boolean;
}

export interface CreateTokenInput {
  name: string;
  personId: string;
  scope: ApiTokenScope;
  /** Contracts §123.12 (4): an assistant may write with this `write` token; default off, and never on a `read` token. */
  assistantWrites?: boolean;
  /** Days until it expires; null = never. */
  days: number | null;
  by: string;
  /** Contracts §174.1 (c): the device a `notify` token belongs to (the session's node); required for that scope. */
  deviceNodeId?: string;
  /** Contracts §174.1 (c): the session that mints a `notify` token (the token lives with it); required for that scope. */
  sessionId?: string;
}

export type CreateTokenResult =
  | { ok: true; row: ApiTokenRow; secret: string }
  | { ok: false; status: 404 | 409; error: string };

export class ApiTokens {
  private readonly opts: ApiTokensOptions;
  /** Node ids of token rows: the hook answers `undefined` at once for every other node. */
  private ids = new Set<string>();
  private readonly keyCache = new Map<string, Promise<KeyPair>>();
  private readonly touches = new Map<string, number>();

  constructor(opts: ApiTokensOptions) {
    this.opts = opts;
  }

  /** Reads the token node ids and forgets the cached keys (start, restore). */
  load(): void {
    this.ids = new Set(
      this.opts
        .db()
        .all<{ node_id: string }>("SELECT node_id FROM api_token")
        .map((r) => r.node_id),
    );
    this.keyCache.clear();
    this.touches.clear();
  }

  isToken(nodeId: string): boolean {
    return this.ids.has(nodeId);
  }

  rowOf(nodeId: string): ApiTokenRow | undefined {
    return this.ids.has(nodeId) ? tokenById(this.opts.db(), nodeId) : undefined;
  }

  /** The facts `tokenState` needs about a person. */
  personFacts(personId: string): TokenPerson {
    // The system actor is no person (review 04.10, finding 1): `getActor` answers for it with an
    // admin over every site, which must never read as "a person with a role".
    if (personId === SYSTEM_ACTOR_ID) return { live: false, staff: false, has_role: false };
    const store = this.opts.authority().store;
    const state = store.get("person", personId);
    const live = state?.cls === "editable" && !state.fields.deleted_at;
    const staff = state?.cls === "editable" && !state.fields.kind;
    const actor = this.opts.authority().getActor(personId);
    return { live, staff, has_role: actor !== undefined && actor.site_ids.length > 0 };
  }

  /**
   * The state of a token right now. A token with a device (contracts §174.1 (c)) is `active` only
   * while the session it was minted with is live on that device: so a sign-out, the admin's session
   * revoke, Forget / Revoke device, a station made of the device and a removal stop it without a hook
   * in any of those paths.
   */
  state(row: ApiTokenRow): ApiTokenState {
    const state = tokenState(row, this.personFacts(row.person_id), this.opts.now());
    if (state !== "active" || row.device_node_id === null) return state;
    return this.opts.deviceSignedIn(row.device_node_id, row.person_id, row.session_id)
      ? "active"
      : "device_gone";
  }

  /** Whether the token is `active` now, read fresh by its node id (a stream asks this before each frame). */
  holds(nodeId: string): boolean {
    const row = this.rowOf(nodeId);
    return row !== undefined && this.state(row) === "active";
  }

  /**
   * How many tokens are `active` (for `too_many_tokens`). A person's own tokens — the calendar link
   * (contracts §158.1) and the phone's notification token (§174.1) — are not integrations: every
   * person may have them, and they are not one of the 50.
   */
  activeCount(): number {
    return allTokens(this.opts.db()).filter(
      (r) => !isPersonalTokenScope(r.scope) && this.state(r) === "active",
    ).length;
  }

  /** The node's key pair (`importKeyPair(node.public_key, private_key)`), cached per node id. */
  keysOf(nodeId: string): Promise<KeyPair> {
    const cached = this.keyCache.get(nodeId);
    if (cached) return cached;
    const row = this.rowOf(nodeId);
    const node = this.opts
      .db()
      .get<{ public_key: string }>("SELECT public_key FROM node WHERE id = $id", { id: nodeId });
    if (!row || !node) return Promise.reject(new Error("unknown API token"));
    const pair = importKeyPair(node.public_key, row.private_key);
    this.keyCache.set(nodeId, pair);
    pair.catch(() => this.keyCache.delete(nodeId));
    return pair;
  }

  /**
   * Makes a token for a staff person (contracts §115.1, §115.4): a fresh key pair, one `node` row
   * and one `api_token` row in one transaction, then the node is registered with the authority —
   * bound to ITSELF, so the default rule can never let it act. The checks sit after the key is
   * made, in the same synchronous stretch as the insert, so two requests cannot both take the
   * last free place. The secret is in the result and nowhere else.
   */
  async create(input: CreateTokenInput): Promise<CreateTokenResult> {
    // A token acts as nobody but a staff person; the instance's own actor is not one.
    if (input.personId === SYSTEM_ACTOR_ID) {
      return { ok: false, status: 409, error: "person_not_eligible" };
    }
    const keys = await generateKeyPair();
    const privateKey = await exportPrivateKeyB64(keys.privateKey);
    const now = this.opts.now();
    const person = this.opts.authority().store.get("person", input.personId);
    if (person?.cls !== "editable" || person.fields.deleted_at) {
      return { ok: false, status: 404, error: "person_not_found" };
    }
    const facts = this.personFacts(input.personId);
    if (!facts.staff || !facts.has_role) {
      return { ok: false, status: 409, error: "person_not_eligible" };
    }
    if (input.scope === NOTIFY_SCOPE && (!input.deviceNodeId || !input.sessionId)) {
      throw new Error("a notify token needs its device and its session");
    }
    if (!isPersonalTokenScope(input.scope) && this.activeCount() >= API_TOKENS_MAX) {
      return { ok: false, status: 409, error: "too_many_tokens" };
    }
    const { secret, hash, hint } = newApiToken();
    const nodeId = ulid(now);
    const row: ApiTokenRow = {
      node_id: nodeId,
      name: input.name,
      person_id: input.personId,
      token_hash: hash,
      hint,
      private_key: privateKey,
      scope: input.scope,
      assistant_writes: input.scope === "write" && input.assistantWrites === true ? 1 : 0,
      created_by: input.by,
      created_at: now,
      expires_at: expiresAtOf(now, input.days),
      last_used_at: null,
      revoked_at: null,
      revoked_by: null,
      device_node_id: input.scope === NOTIFY_SCOPE ? (input.deviceNodeId ?? null) : null,
      session_id: input.scope === NOTIFY_SCOPE ? (input.sessionId ?? null) : null,
    };
    const db = this.opts.db();
    db.transaction(() => {
      insertNodeRow(db, {
        id: nodeId,
        person_id: input.personId,
        kind: "api_token",
        public_key: keys.publicKeyB64,
        label: input.name,
        created_at: now,
      });
      db.run(
        `INSERT INTO api_token (node_id, name, person_id, token_hash, hint, private_key, scope,
           assistant_writes, created_by, created_at, expires_at, last_used_at, revoked_at, revoked_by,
           device_node_id, session_id)
         VALUES ($node_id, $name, $person_id, $token_hash, $hint, $private_key, $scope,
           $assistant_writes, $created_by, $created_at, $expires_at, $last_used_at, $revoked_at,
           $revoked_by, $device_node_id, $session_id)`,
        { ...row },
      );
    });
    this.ids.add(nodeId);
    this.keyCache.set(nodeId, Promise.resolve(keys));
    await this.opts.authority().registerNode({
      node_id: nodeId,
      actor_id: nodeId,
      public_key: keys.publicKeyB64,
      revoked: false,
    });
    return { ok: true, row, secret };
  }

  /**
   * Revokes a token (contracts §115.4): `api_token.revoked_at` / `revoked_by`, the node row and the
   * authority's node — the next request is 401, an op in flight `node_revoked`. False when it was
   * revoked already (or is no token).
   */
  revoke(nodeId: string, by: string): boolean {
    if (!this.ids.has(nodeId)) return false;
    const db = this.opts.db();
    const now = this.opts.now();
    const changed = db.transaction(
      () =>
        db.run(
          "UPDATE api_token SET revoked_at = $now, revoked_by = $by WHERE node_id = $id AND revoked_at IS NULL",
          { id: nodeId, by, now },
        ).changes > 0,
    );
    if (!changed) return false;
    db.run("UPDATE node SET revoked_at = $now WHERE id = $id AND revoked_at IS NULL", {
      id: nodeId,
      now,
    });
    this.opts.authority().revokeNode(nodeId);
    return true;
  }

  /** `last_used_at` and `node.last_seen_at`, at most once a minute per token (contracts §115.2). */
  touch(nodeId: string): void {
    const now = this.opts.now();
    const last = this.touches.get(nodeId);
    if (last !== undefined && now - last < API_TOKEN_TOUCH_MS) return;
    this.touches.set(nodeId, now);
    this.opts
      .db()
      .run("UPDATE api_token SET last_used_at = $now WHERE node_id = $id", { id: nodeId, now });
    this.opts.touchNode(nodeId, now);
  }

  /**
   * Every revoked row as `{ node_id, revoked_at, revoked_by }`: what a restore carries over to the
   * database it swaps in (contracts §115.1), so a revoke is never undone by a snapshot.
   */
  revocations(): Array<{ node_id: string; revoked_at: number; revoked_by: string | null }> {
    return this.opts
      .db()
      .all<{ node_id: string; revoked_at: number; revoked_by: string | null }>(
        "SELECT node_id, revoked_at, revoked_by FROM api_token WHERE revoked_at IS NOT NULL",
      );
  }

  /** Sets carried-over revocations on the rows (and nodes) of this database not yet revoked. */
  applyRevocations(
    list: ReadonlyArray<{ node_id: string; revoked_at: number; revoked_by: string | null }>,
  ): void {
    const db = this.opts.db();
    db.transaction(() => {
      for (const r of list) {
        db.run(
          "UPDATE api_token SET revoked_at = $at, revoked_by = $by WHERE node_id = $id AND revoked_at IS NULL",
          { id: r.node_id, at: r.revoked_at, by: r.revoked_by },
        );
        db.run("UPDATE node SET revoked_at = $at WHERE id = $id AND revoked_at IS NULL", {
          id: r.node_id,
          at: r.revoked_at,
        });
      }
    });
  }

  /**
   * The authority's `nodeActor` for a token node (contracts §115.3): undefined for a node that is
   * not a token; for a token NEVER undefined — `api_token_no_sync` when asked for the node's own
   * id (pull, bootstrap), `api_token_inactive` unless the token is active, `read_only_token` for a
   * `read` scope (or a calendar link, or a phone's notify token), `actor_mismatch` for any person but its own, else that person's ordinary
   * `ActorCtx` (every site and the role at each) — and never the system actor's.
   */
  actorFor(nodeId: string, actorId: string): ActorCtx | string | undefined {
    if (!this.ids.has(nodeId)) return undefined;
    if (actorId === nodeId) return API_TOKEN_NO_SYNC;
    const row = tokenById(this.opts.db(), nodeId);
    if (!row || this.state(row) !== "active") return API_TOKEN_INACTIVE;
    // `read`, the calendar link (contracts §158.2) and the phone token (§174.1 (d)): a node that only
    // reads a feed or a stream signs nothing.
    if (row.scope !== "write") return READ_ONLY_TOKEN;
    if (actorId !== row.person_id) return "actor_mismatch";
    // Last line (review 04.10, finding 1): never the system actor, whatever the facts say.
    if (row.person_id === SYSTEM_ACTOR_ID) return API_TOKEN_INACTIVE;
    const actor = this.opts.authority().getActor(row.person_id);
    return actor && actor.actor_id !== SYSTEM_ACTOR_ID ? actor : API_TOKEN_INACTIVE;
  }
}
