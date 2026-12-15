// Station mode (contracts §90): a paired device an administrator turned into a shared tablet for
// one site. Who may act through it is decided here, on the server, and nowhere else:
//
//  - A node is a station only while a `station` row names it (server-only, written by the admin
//    endpoints). Its own sessions are refused from then on (`node_station`), and `/api/pair` and
//    `/api/sign-in` refuse its key, so the tablet never holds a personal session again.
//  - Before anybody is signed in the station speaks with its node key (`@lkup/sync` station
//    requests): `hello` for the site, the mode and the tiles, `sign_in` with a person and a PIN.
//  - A PIN sign-in opens a station session: an ordinary `session` row with `station_id` = the
//    node, a hard end 12 hours after sign-in and an idle end `station_idle_min` after the last
//    touch (the sign-in, a push that carried ops, or `POST /api/station/touch`). One person at a
//    time: a new sign-in ends the previous person's session.
//  - The authority asks `actorFor` for every op the station's key signed: accepted only for a
//    person whose station session is live right now and who is an operator or technician of the
//    station's site, and judged as that person scoped to that site (the station never writes or
//    reads another site of theirs).
//
// Nothing about PINs leaves the server: no hash, no allow-list. A station signs people in only
// while the server answers (contracts §90 As built explains why the offline allow-list was not
// built); a session already open keeps working offline and its queue goes out on the next contact,
// or — when the session ended meanwhile — the next time that person signs in on the station.

import {
  knownSiteSwitches,
  type Role,
  type RoleSwitch,
  roleAt,
  type SqliteDriver,
  type StationMode,
  stationIdleMin,
  stationModeOf,
  ulid,
} from "@lkup/schema";
import {
  type ActorCtx,
  type Authority,
  parseStationRequest,
  type SignedStationRequest,
  STATION_REQUEST_SKEW_MS,
  type StationPurpose,
  verifyStationRequest,
} from "@lkup/sync";
import { getNodeRow, type NodeRow, type SessionRow } from "./auth.ts";
import { RateLimiter } from "./ratelimit.ts";
import { matrixActor } from "./session-actor.ts";

/** A station session ends 12 hours after the PIN sign-in, whatever happens (contracts §90.1). */
export const STATION_SESSION_MAX_MS = 12 * 60 * 60 * 1000;
/** `last_seen_at` of a station session is rewritten at most this often. */
export const STATION_TOUCH_MS = 15_000;
/** Wrong PINs per person and station in the window (contracts §90.2). */
export const STATION_PIN_ATTEMPTS = 5;
/** Wrong PINs on one station in the window, whoever was picked: no cycling through the tiles. */
export const STATION_ATTEMPTS = 20;
export const STATION_PIN_WINDOW_MS = 5 * 60 * 1000;
/**
 * Who may sign in on a station: the roles that may have a PIN (`PIN_ROLES` of the runtime, plan
 * 5.5), at the station's site. A manager or an admin never gets a station session.
 */
export const STATION_ROLES: readonly Role[] = ["operator", "technician"];

export interface StationRow {
  node_id: string;
  site_id: string;
  created_by: string | null;
  created_at: number;
}

/** What `hello`, `GET /api/session` and the sign-in answer tell the station about itself. */
export interface StationInfo {
  node_id: string;
  site_id: string;
  site_name: string;
  mode: StationMode;
  idle_min: number;
}

export interface StationPerson {
  person_id: string;
  name: string;
}

export type StationFailure = {
  ok: false;
  status: number;
  error: string;
  /** For the audit only. */
  reason?: string;
  retry_after_s?: number;
};

// ----- rows -----

export function getStationRow(db: SqliteDriver, nodeId: string): StationRow | undefined {
  return db.get<StationRow>("SELECT * FROM station WHERE node_id = $id", { id: nodeId });
}

export function allStationRows(db: SqliteDriver): StationRow[] {
  return db.all<StationRow>("SELECT * FROM station ORDER BY created_at, node_id");
}

/** The live station session of a person on a station, if any (`stationSessionState` = live). */
export function liveStationSession(
  db: SqliteDriver,
  nodeId: string,
  personId: string,
  now: number,
  idleMs: number,
): SessionRow | undefined {
  return db.get<SessionRow>(
    `SELECT * FROM session WHERE node_id = $node AND person_id = $person AND station_id = $node
       AND revoked_at IS NULL AND expires_at > $now AND last_seen_at > $idle
     ORDER BY created_at DESC LIMIT 1`,
    { node: nodeId, person: personId, now, idle: now - idleMs },
  );
}

export type StationSessionState = "live" | "revoked" | "expired" | "idle";

/** Why a station session is (not) live: revoked, past its 12 hours, or idle too long. */
export function stationSessionState(
  row: SessionRow,
  now: number,
  idleMs: number,
): StationSessionState {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at <= now) return "expired";
  if (row.last_seen_at <= now - idleMs) return "idle";
  return "live";
}

/** Revokes every not-yet-revoked session on the node (all of them, station or not). */
export function revokeNodeSessions(db: SqliteDriver, nodeId: string, now: number): number {
  return db.run("UPDATE session SET revoked_at = $now WHERE node_id = $id AND revoked_at IS NULL", {
    now,
    id: nodeId,
  }).changes;
}

// ----- the service -----

export interface StationsOptions {
  db: () => SqliteDriver;
  authority: () => Authority;
  now: () => number;
  /** The organization's settings (`org.settings`), for the idle time and the mode. */
  settings: () => unknown;
  /** `has a PIN` and `verify a PIN` of the runtime (scrypt, `person_secret.pin_hash`). */
  hasPin: (personId: string) => boolean;
  verifyPin: (personId: string, pin: string) => Promise<boolean>;
}

export class Stations {
  private readonly byNode = new Map<string, StationRow>();
  /** Nonces of verified station requests, with when they may be forgotten. */
  private readonly nonces = new Map<string, number>();
  readonly perPerson = new RateLimiter({
    attempts: STATION_PIN_ATTEMPTS,
    windowMs: STATION_PIN_WINDOW_MS,
  });
  readonly perStation = new RateLimiter({
    attempts: STATION_ATTEMPTS,
    windowMs: STATION_PIN_WINDOW_MS,
  });
  private readonly opts: StationsOptions;

  constructor(opts: StationsOptions) {
    this.opts = opts;
  }

  /** Reads the registry from the database (start, restore). */
  load(): void {
    this.byNode.clear();
    for (const row of allStationRows(this.opts.db())) this.byNode.set(row.node_id, row);
  }

  get(nodeId: string): StationRow | undefined {
    return this.byNode.get(nodeId);
  }

  isStation(nodeId: string): boolean {
    return this.byNode.has(nodeId);
  }

  idleMs(): number {
    return stationIdleMin(this.opts.settings()) * 60_000;
  }

  /** Inserts or moves the station to `siteId`. */
  put(nodeId: string, siteId: string, by: string | null): StationRow {
    const row: StationRow = {
      node_id: nodeId,
      site_id: siteId,
      created_by: by,
      created_at: this.opts.now(),
    };
    this.opts.db().run(
      `INSERT INTO station (node_id, site_id, created_by, created_at)
       VALUES ($node_id, $site_id, $created_by, $created_at)
       ON CONFLICT(node_id) DO UPDATE SET site_id = excluded.site_id,
         created_by = excluded.created_by, created_at = excluded.created_at`,
      { ...row },
    );
    this.byNode.set(nodeId, row);
    return row;
  }

  remove(nodeId: string): boolean {
    const res = this.opts.db().run("DELETE FROM station WHERE node_id = $id", { id: nodeId });
    this.byNode.delete(nodeId);
    return res.changes > 0;
  }

  info(row: StationRow): StationInfo {
    const site = this.opts.authority().store.get("site", row.site_id);
    const name = site?.cls === "editable" ? site.fields.name : null;
    return {
      node_id: row.node_id,
      site_id: row.site_id,
      site_name: typeof name === "string" ? name : "",
      mode: stationModeOf(this.opts.settings()),
      idle_min: stationIdleMin(this.opts.settings()),
    };
  }

  /** The person's role at the station's site when they may sign in there; null otherwise. */
  stationRole(row: StationRow, personId: string): Role | null {
    const person = this.opts.authority().store.get("person", personId);
    if (person?.cls !== "editable" || person.fields.deleted_at) return null;
    const actor = this.opts.authority().getActor(personId);
    if (!actor) return null;
    const role = roleAt(matrixActor(actor), row.site_id);
    return role !== null && STATION_ROLES.includes(role) ? role : null;
  }

  /**
   * The authority's `nodeActor` (contracts §90.1): undefined for a node that is not a station; for
   * a station the person scoped to its site while their station session is live, else the reason.
   */
  actorFor(nodeId: string, personId: string): ActorCtx | string | undefined {
    const row = this.byNode.get(nodeId);
    if (!row) return undefined;
    const now = this.opts.now();
    if (!liveStationSession(this.opts.db(), nodeId, personId, now, this.idleMs())) {
      return "station_session_required";
    }
    const role = this.stationRole(row, personId);
    if (role === null) return "station_not_member";
    // Contracts §118.8: signing in at a station must not get round a custom role's switches.
    const switches = this.switchesAt(row, personId);
    return {
      actor_id: personId,
      role,
      site_ids: [row.site_id],
      site_roles: { [row.site_id]: role },
      ...(switches ? { site_switches: { [row.site_id]: switches } } : {}),
    };
  }

  /**
   * The capabilities the person's custom role takes away at the station's site (contracts §118.8),
   * or undefined when none: what a station session and a station's actor carry beside the role.
   */
  switchesAt(row: StationRow, personId: string): RoleSwitch[] | undefined {
    const actor = this.opts.authority().getActor(personId);
    return knownSiteSwitches(actor?.site_switches)?.[row.site_id];
  }

  /** The tiles (contracts §90.2): who may sign in here and has a PIN, by name. */
  people(row: StationRow): StationPerson[] {
    const out: StationPerson[] = [];
    const seen = new Set<string>();
    for (const m of this.opts.authority().store.scan("membership")) {
      const personId = m.fields.person_id;
      if (m.fields.deleted_at || m.fields.site_id !== row.site_id) continue;
      if (typeof personId !== "string" || seen.has(personId)) continue;
      seen.add(personId);
      if (this.stationRole(row, personId) === null || !this.opts.hasPin(personId)) continue;
      const person = this.opts.authority().store.get("person", personId);
      const name = person?.cls === "editable" ? person.fields.name : null;
      out.push({ person_id: personId, name: typeof name === "string" ? name : "" });
    }
    return out.sort(
      (a, b) => a.name.localeCompare(b.name) || a.person_id.localeCompare(b.person_id),
    );
  }

  /**
   * Checks a station request: shape, the clock, the node's key, a fresh nonce, the node still
   * registered and a station. The order keeps every answer before the signature check free of
   * anything a stranger could learn about the node.
   */
  async verify(
    purpose: StationPurpose,
    body: unknown,
  ): Promise<{ req: SignedStationRequest; node: NodeRow; station: StationRow } | StationFailure> {
    const req = parseStationRequest(body);
    if (!req) return { ok: false, status: 400, error: "invalid" };
    const now = this.opts.now();
    if (Math.abs(now - req.at) > STATION_REQUEST_SKEW_MS) {
      return { ok: false, status: 401, error: "clock_skew" };
    }
    const node = getNodeRow(this.opts.db(), req.node_id);
    if (!node || !(await verifyStationRequest(node.public_key, purpose, req))) {
      return { ok: false, status: 401, error: "bad_signature" };
    }
    this.pruneNonces(now);
    if (this.nonces.has(req.nonce)) return { ok: false, status: 401, error: "replayed" };
    this.nonces.set(req.nonce, now + 2 * STATION_REQUEST_SKEW_MS);
    if (node.forgotten_at !== null) return { ok: false, status: 403, error: "node_forgotten" };
    if (node.revoked_at !== null) return { ok: false, status: 403, error: "node_revoked" };
    const station = this.byNode.get(node.id);
    if (!station) return { ok: false, status: 404, error: "not_a_station" };
    return { req, node, station };
  }

  private pruneNonces(now: number): void {
    for (const [nonce, until] of this.nonces) if (until <= now) this.nonces.delete(nonce);
  }

  /**
   * Who a PIN signs in (contracts §90.2): the picked person when the PIN is theirs; on the PIN pad
   * (no person) the one person of the site whose PIN it is — two people with the same PIN sign in
   * neither (`pin_ambiguous`, for the audit). Every refusal is `bad_pin` to the caller. The rate
   * limit counts per person and station (the pad counts as one "person") and per station.
   */
  async checkPin(
    station: StationRow,
    personId: string | null,
    pin: string,
  ): Promise<{ person_id: string; role: Role } | StationFailure> {
    const now = this.opts.now();
    const personKey = `${station.node_id}|${personId ?? "pad"}`;
    const blocked = [
      this.perPerson.check(personKey, now),
      this.perStation.check(station.node_id, now),
    ].find((v) => !v.allowed);
    if (blocked) {
      return {
        ok: false,
        status: 429,
        error: "too_many_attempts",
        retry_after_s: blocked.retryAfterS,
      };
    }
    const fail = (reason: string): StationFailure => {
      this.perPerson.fail(personKey, now);
      this.perStation.fail(station.node_id, now);
      return { ok: false, status: 403, error: "bad_pin", reason };
    };
    if (personId !== null) {
      const role = this.stationRole(station, personId);
      if (role === null) return fail("not_eligible");
      if (!this.opts.hasPin(personId)) return fail("no_pin");
      if (!(await this.opts.verifyPin(personId, pin))) return fail("wrong_pin");
      this.perPerson.clear(personKey);
      return { person_id: personId, role };
    }
    const matches: Array<{ person_id: string; role: Role }> = [];
    for (const p of this.people(station)) {
      if (await this.opts.verifyPin(p.person_id, pin)) {
        const role = this.stationRole(station, p.person_id);
        if (role !== null) matches.push({ person_id: p.person_id, role });
      }
    }
    if (matches.length === 0) return fail("wrong_pin");
    if (matches.length > 1) return fail("pin_ambiguous");
    this.perPerson.clear(personKey);
    return matches[0] as { person_id: string; role: Role };
  }

  /** Opens a station session (the PIN was checked): 12 hours at most, idle from now. */
  insertSession(row: {
    token_hash: string;
    person_id: string;
    role: Role;
    node_id: string;
  }): SessionRow {
    const now = this.opts.now();
    const session: SessionRow = {
      id: ulid(now),
      token_hash: row.token_hash,
      person_id: row.person_id,
      role: row.role,
      node_id: row.node_id,
      station_id: row.node_id,
      created_at: now,
      last_seen_at: now,
      expires_at: now + STATION_SESSION_MAX_MS,
      revoked_at: null,
    };
    this.opts
      .db()
      .run(
        "INSERT INTO session (id, token_hash, person_id, role, node_id, station_id, created_at, last_seen_at, expires_at, revoked_at) VALUES ($id, $token_hash, $person_id, $role, $node_id, $station_id, $created_at, $last_seen_at, $expires_at, $revoked_at)",
        { ...session },
      );
    return session;
  }

  /** Live station sessions on the node (normally one), to end before another person signs in. */
  liveSessionsOn(nodeId: string): SessionRow[] {
    const now = this.opts.now();
    return this.opts.db().all<SessionRow>(
      `SELECT * FROM session WHERE node_id = $node AND station_id = $node AND revoked_at IS NULL
           AND expires_at > $now AND last_seen_at > $idle`,
      { node: nodeId, now, idle: now - this.idleMs() },
    );
  }

  /** Live station sessions of a person anywhere (their PIN changed or was cleared). */
  liveSessionsOf(personId: string): SessionRow[] {
    const now = this.opts.now();
    return this.opts.db().all<SessionRow>(
      `SELECT * FROM session WHERE person_id = $person AND station_id IS NOT NULL
           AND revoked_at IS NULL AND expires_at > $now AND last_seen_at > $idle`,
      { person: personId, now, idle: now - this.idleMs() },
    );
  }

  revoke(sessionId: string): void {
    this.opts
      .db()
      .run("UPDATE session SET revoked_at = $now WHERE id = $id AND revoked_at IS NULL", {
        now: this.opts.now(),
        id: sessionId,
      });
  }

  /** A touch on the station (input, a push with ops): the idle clock starts again. */
  touch(sessionId: string): void {
    const now = this.opts.now();
    this.opts.db().run(
      `UPDATE session SET last_seen_at = $now
       WHERE id = $id AND station_id IS NOT NULL AND revoked_at IS NULL AND expires_at > $now
         AND last_seen_at <= $since AND last_seen_at > $idle`,
      { now, id: sessionId, since: now - STATION_TOUCH_MS, idle: now - this.idleMs() },
    );
  }
}
