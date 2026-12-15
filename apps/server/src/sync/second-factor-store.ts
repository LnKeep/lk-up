// The second factor's rows (contracts §121): `second_factor`, `second_factor_setup`,
// `recovery_code`, `sign_in_challenge` and the policy (a `server_secret` row). Nothing is cached:
// every use reads the database as it is now — a reset by an administrator, by the CLI or by a
// restore is seen by the very next request (§121.9). A check and its write run in one synchronous
// stretch (a `transaction`, which takes the write lock), so two requests with the same code cannot
// both win, and the CLI in another process cannot slip between the read and the write.
//
// Secrets here: the TOTP secret (AES-256-GCM under a key derived from the instance's private key,
// `second-factor-secret.ts` — decision 7 after the review, SP3: no copy of the database holds it in
// plain; a row that does not open is «unreadable»), recovery codes (only `sha256` of person + code),
// the half session's handle (only its hash). None of them is ever returned except by the two
// set-up answers and the answer that makes recovery codes.

import type { Role } from "@lkup/schema";
import {
  type EnrolledVia,
  type SetupOrigin,
  type SignInStep,
  type SqliteDriver,
  ulid,
} from "@lkup/schema";
import {
  checkTotp,
  checkTotpSetup,
  FACTOR_ATTEMPTS,
  FACTOR_FAILED_MAIL_EVERY_MS,
  FACTOR_KEEP_EXPIRED_MS,
  FACTOR_OPEN_MAX,
  FACTOR_TTL_MS,
  factorRequired,
  factorTokenHash,
  formatRecoveryCode,
  isSecondFactorPolicy,
  newFactorToken,
  newRecoveryCodeSet,
  newTotpSecret,
  normalizeRecoveryCode,
  recoveryCodeHash,
  SETUP_ATTEMPTS,
  SETUP_TTL_MS,
  type SecondFactorPolicy,
  type TotpAttempt,
} from "./second-factor.ts";
import { openSecret, sealSecret } from "./second-factor-secret.ts";
import { newWebauthnChallenge, PASSKEYS_MAX, WEBAUTHN_CHALLENGE_TTL_MS } from "./webauthn.ts";

export const POLICY_SECRET = "second_factor.policy";
/** Contracts §121.10: the passkey address (an RP ID, lower case); absent = passkeys off. */
export const PASSKEY_RP_ID_SECRET = "second_factor.passkey_rp_id";

/** One row of `second_factor` as stored: the secret is `v1:` ciphertext. */
export interface StoredFactorRow {
  person_id: string;
  totp_secret: string;
  enrolled_at: number;
  enrolled_via: EnrolledVia | null;
  enrolled_ip: string | null;
  last_step: number;
  drift_steps: number;
  failures: number;
  failures_since: number | null;
  locked_at: number | null;
  failed_mail_at: number | null;
  updated_at: number;
}

/** A row as the store hands it out: the secret opened, or null when it does not open (unreadable). */
export interface SecondFactorRow extends Omit<StoredFactorRow, "totp_secret"> {
  totp_secret: string | null;
}

/** One row of `sign_in_challenge`: the half session. */
export interface ChallengeRow {
  id: string;
  token_hash: string;
  person_id: string;
  step: SignInStep;
  login: string;
  node_id: string;
  node_public_key: string;
  node_kind: string;
  node_label: string | null;
  ip: string | null;
  created_at: number;
  expires_at: number;
  attempts: number;
  wrong_at: number | null;
  wrong_ip: string | null;
  noticed_at: number | null;
  used_at: number | null;
}

/** One passkey as the store hands it out: `transports` parsed. The public key is a public value, never a secret. */
export interface StoredPasskey {
  id: string;
  person_id: string;
  rp_id: string;
  /** SPKI DER, base64url. */
  public_key: string;
  alg: number;
  sign_count: number;
  transports: string[] | null;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

/** Why `addPasskey` stored nothing. */
export type AddPasskeyRefusal =
  | "no_totp"
  | "challenge_gone"
  | "passkeys_off"
  | "passkey_wrong_address"
  | "exists"
  | "too_many";

/** A half session keeps this many unused sign-in challenges (a double tap must not void the honest one). */
export const SIGN_IN_CHALLENGES_KEPT = 3;

/** One row of `webauthn_challenge` (structurally the verifier's `ChallengeRow`). */
export interface WebauthnChallengeRow {
  id: string;
  challenge: string;
  purpose: "register" | "sign_in";
  person_id: string;
  rp_id: string;
  session_id: string | null;
  sign_in_id: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

/** A half session that ended on a wrong answer and whose person is to be told (contracts §121.6). */
export interface FailedNotice {
  person_id: string;
  /** The first wrong answer of the half session, and the address it came from. */
  wrong_at: number;
  wrong_ip: string | null;
}

/**
 * `off`: no factor; `on`: a factor; `locked`: a factor whose TOTP is locked (§121.6); `unreadable`:
 * a factor whose secret does not open under this instance's key (a snapshot restored without the
 * keys file): recovery codes still work, an administrator's reset or the CLI is the way out.
 */
export type FactorState = "off" | "on" | "locked" | "unreadable";

/** The tables a person's factor lives in, in the order a reset deletes them. */
export const FACTOR_TABLES = [
  "webauthn_challenge",
  "passkey",
  "sign_in_challenge",
  "recovery_code",
  "second_factor_setup",
  "second_factor",
] as const;

/** What a restore carries from the live database to the restored one (contracts §121.13). */
export interface FactorCarry {
  /** The ids of the people the live database has: for them the live rows replace the file's. */
  people: string[];
  second_factor: StoredFactorRow[];
  recovery_code: Array<Record<string, string | number | null>>;
  passkey: Array<Record<string, string | number | null>>;
  /** The `second_factor.*` rows of `server_secret`: the policy and (pass 2) the passkey address. */
  settings: Array<{ name: string; value: string }>;
}

export interface SecondFactorStoreOptions {
  db: () => SqliteDriver;
  now: () => number;
  /**
   * Contracts §121.13: false while a restore swaps the database. Checked synchronously inside every
   * write of the store, right before the write, so nothing a request that began before the restore
   * does can land in the file about to be replaced (and be overwritten by the carry).
   */
  writable?: () => boolean;
  /**
   * The key the TOTP secrets are stored under (`instanceSecretKey`). Without one nothing can be
   * read or written — the CLI's store only deletes rows, which needs no key.
   */
  secretKey?: Uint8Array;
}

/** Thrown by a write of the store while a restore runs; the routes answer `503 restoring`. */
export class Restoring extends Error {
  constructor() {
    super("restoring");
  }
}

/** What `attemptTotp` answers: the pure verdict, or that the person has no factor (any more). */
export type StoreTotpAttempt =
  | { outcome: "no_factor" }
  /** The secret does not open: no code is judged and nothing is counted. */
  | { outcome: "unreadable" }
  | (
      | Exclude<TotpAttempt, { outcome: "wrong" }>
      | (Extract<TotpAttempt, { outcome: "wrong" }> & { failures: number })
    );

export type SetupResult =
  | { outcome: "setup_expired" }
  | { outcome: "invalid" }
  | { outcome: "wrong" }
  | {
      outcome: "ok";
      drift_steps: number;
      clock_offset_s: number;
      /** The new codes, formatted `XXXX-XXXX-XXXX`; null when this set-up kept the old ones. */
      recovery_codes: string[] | null;
      /** The set-up was started with a recovery code as the proof (review2 N6): the other sessions end. */
      recovery_proof: boolean;
    };

/** The path a set-up belongs to: only that path's confirm accepts it (contracts §121.3). */
export type SetupPath = "account" | "sign_in";
const setupPathOf = (origin: SetupOrigin): SetupPath =>
  origin === "sign_in" ? "sign_in" : "account";

/** The half sessions the sweep still has to tell about: a wrong answer heard, never used, not told yet. */
const TO_BE_TOLD =
  "step = 'second_factor' AND wrong_at IS NOT NULL AND noticed_at IS NULL AND used_at IS NULL";

/** Thrown inside a transaction to roll it back when the half session was spent meanwhile. */
class ChallengeGone extends Error {}

export class SecondFactorStore {
  private readonly opts: SecondFactorStoreOptions;

  constructor(opts: SecondFactorStoreOptions) {
    this.opts = opts;
  }

  private get db(): SqliteDriver {
    return this.opts.db();
  }

  /** Called first in every write: throws while a restore swaps the database (contracts §121.13). */
  private writable(): void {
    if (this.opts.writable && !this.opts.writable()) throw new Restoring();
  }

  // ----- the policy ----------------------------------------------------------------------------

  /** The organisation's policy; absent or unreadable = `optional`. */
  policy(): SecondFactorPolicy {
    const row = this.db.get<{ value: string }>("SELECT value FROM server_secret WHERE name = $n", {
      n: POLICY_SECRET,
    });
    return row && isSecondFactorPolicy(row.value) ? row.value : "optional";
  }

  setPolicy(policy: SecondFactorPolicy): void {
    this.writable();
    this.db.run(
      "INSERT INTO server_secret (name, value) VALUES ($n, $v) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      { n: POLICY_SECRET, v: policy },
    );
  }

  // ----- the passkey address -------------------------------------------------------------------

  /** The passkey address (contracts §121.10), lower case; null = passkeys off. */
  passkeyRpId(): string | null {
    const row = this.db.get<{ value: string }>("SELECT value FROM server_secret WHERE name = $n", {
      n: PASSKEY_RP_ID_SECRET,
    });
    const value = row?.value.trim().toLowerCase() ?? "";
    return value === "" ? null : value;
  }

  /**
   * Sets the passkey address (lower-cased) or switches passkeys off (null); stored passkeys are kept
   * either way. «Off» is stored as the empty value, never as an absent row: a restore carries the
   * live `second_factor.*` settings and `restore-keys` leaves them alone, and neither could see an
   * absent row, so an administrator's «off» would come back as the snapshot's address (contracts
   * §121.13). Only a server that never set the address (no row at all) takes the snapshot's.
   */
  setPasskeyRpId(value: string | null): void {
    this.writable();
    const text = value === null ? "" : value.trim().toLowerCase();
    this.db.run(
      "INSERT INTO server_secret (name, value) VALUES ($n, $v) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      { n: PASSKEY_RP_ID_SECRET, v: text },
    );
  }

  /** Contracts §121.2: a `second_factor` row exists, or the policy requires one of this role. */
  needsFactor(personId: string, role: Role | null): boolean {
    return this.has(personId) || factorRequired(this.policy(), role);
  }

  // ----- the factor ----------------------------------------------------------------------------

  /** The secret of a row of `table` for the person, opened; null when it does not open. */
  private open(table: string, personId: string, stored: string): string | null {
    const key = this.opts.secretKey;
    return key ? openSecret(key, table, personId, stored) : null;
  }

  private seal(table: string, personId: string, secret: string): string {
    const key = this.opts.secretKey;
    if (!key) throw new Error("the second factor's store has no secret key");
    return sealSecret(key, table, personId, secret);
  }

  row(personId: string): SecondFactorRow | undefined {
    const stored = this.db.get<StoredFactorRow>(
      "SELECT * FROM second_factor WHERE person_id = $p",
      {
        p: personId,
      },
    );
    if (!stored) return undefined;
    return {
      ...stored,
      totp_secret: this.open("second_factor", stored.person_id, stored.totp_secret),
    };
  }

  has(personId: string): boolean {
    return (
      this.db.get("SELECT 1 AS x FROM second_factor WHERE person_id = $p", { p: personId }) !==
      undefined
    );
  }

  stateOf(personId: string): FactorState {
    const row = this.row(personId);
    if (!row) return "off";
    if (row.totp_secret === null) return "unreadable";
    return row.locked_at === null ? "on" : "locked";
  }

  /** Every person's state at once (the admin table). */
  states(): Map<
    string,
    {
      state: FactorState;
      enrolled_at: number;
      enrolled_via: EnrolledVia | null;
      enrolled_ip: string | null;
    }
  > {
    const out = new Map<
      string,
      {
        state: FactorState;
        enrolled_at: number;
        enrolled_via: EnrolledVia | null;
        enrolled_ip: string | null;
      }
    >();
    for (const row of this.db.all<{
      person_id: string;
      enrolled_at: number;
      enrolled_via: EnrolledVia | null;
      enrolled_ip: string | null;
      locked_at: number | null;
      totp_secret: string;
    }>(
      "SELECT person_id, enrolled_at, enrolled_via, enrolled_ip, locked_at, totp_secret FROM second_factor",
    )) {
      const readable = this.open("second_factor", row.person_id, row.totp_secret) !== null;
      out.set(row.person_id, {
        state: !readable ? "unreadable" : row.locked_at === null ? "on" : "locked",
        enrolled_at: row.enrolled_at,
        enrolled_via: row.enrolled_via,
        enrolled_ip: row.enrolled_ip,
      });
    }
    return out;
  }

  /** How many secrets do not open under this instance's key (logged once at start). */
  unreadableCount(): number {
    let n = 0;
    for (const row of this.db.all<{ person_id: string; totp_secret: string }>(
      "SELECT person_id, totp_secret FROM second_factor",
    )) {
      if (this.open("second_factor", row.person_id, row.totp_secret) === null) n += 1;
    }
    return n;
  }

  /** Unused recovery codes of the person. */
  recoveryLeft(personId: string): number {
    return (
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM recovery_code WHERE person_id = $p AND used_at IS NULL",
        { p: personId },
      )?.n ?? 0
    );
  }

  /** Every person's unused recovery codes at once. */
  recoveryLeftByPerson(): Map<string, number> {
    return new Map(
      this.db
        .all<{ person_id: string; n: number }>(
          "SELECT person_id, COUNT(*) AS n FROM recovery_code WHERE used_at IS NULL GROUP BY person_id",
        )
        .map((r) => [r.person_id, r.n]),
    );
  }

  /**
   * One attempt at a TOTP code (contracts §121.3, §121.6), read, judged and written in one
   * transaction. The pure verdict is returned with the failure count after it.
   */
  attemptTotp(personId: string, code: unknown): StoreTotpAttempt {
    this.writable();
    const now = this.opts.now();
    return this.db.transaction((): StoreTotpAttempt => {
      const row = this.row(personId);
      if (!row) return { outcome: "no_factor" };
      if (row.totp_secret === null) return { outcome: "unreadable" };
      const res = checkTotp({ ...row, totp_secret: row.totp_secret }, code, now);
      if (res.outcome === "accepted" || res.outcome === "wrong") {
        this.db.run(
          "UPDATE second_factor SET last_step = $ls, drift_steps = $d, failures = $f, failures_since = $fs, locked_at = $l, updated_at = $now WHERE person_id = $p",
          {
            ls: res.next.last_step,
            d: res.next.drift_steps,
            f: res.next.failures,
            fs: res.next.failures_since,
            l: res.next.locked_at,
            now,
            p: personId,
          },
        );
      }
      return res.outcome === "wrong" ? { ...res, failures: res.next.failures } : res;
    });
  }

  /**
   * Contracts §121.4: uses a recovery code — one conditional UPDATE is the only success. A use
   * sets the person's wrong-code count and its window to nothing and releases a lock (§121.6).
   */
  useRecoveryCode(personId: string, raw: unknown): boolean {
    this.writable();
    const normalized = normalizeRecoveryCode(raw);
    if (normalized === null) return false;
    const hash = recoveryCodeHash(personId, normalized);
    const now = this.opts.now();
    return this.db.transaction(() => {
      const res = this.db.run(
        "UPDATE recovery_code SET used_at = $now WHERE person_id = $p AND code_hash = $h AND used_at IS NULL",
        { now, p: personId, h: hash },
      );
      if (res.changes !== 1) return false;
      this.clearTotpFailures(personId);
      return true;
    });
  }

  /**
   * Contracts §121.6: the person's wrong-TOTP count, its window and the lock go — what a recovery
   * code and a passkey success do (a TOTP success does not). A no-op without a factor row.
   */
  clearTotpFailures(personId: string): void {
    this.writable();
    this.db.run(
      "UPDATE second_factor SET failures = 0, failures_since = NULL, locked_at = NULL, updated_at = $now WHERE person_id = $p",
      { now: this.opts.now(), p: personId },
    );
  }

  /**
   * A new set of ten recovery codes; every older row of the person is deleted in the same
   * transaction. Returns the codes formatted for display — the only time they exist in plain.
   */
  makeRecoveryCodes(personId: string): string[] {
    this.writable();
    const now = this.opts.now();
    return this.db.transaction(() => {
      this.db.run("DELETE FROM recovery_code WHERE person_id = $p", { p: personId });
      const codes = newRecoveryCodeSet();
      for (const code of codes) {
        this.db.run(
          "INSERT INTO recovery_code (id, person_id, code_hash, created_at) VALUES ($id, $p, $h, $now)",
          { id: ulid(now), p: personId, h: recoveryCodeHash(personId, code), now },
        );
      }
      return codes.map(formatRecoveryCode);
    });
  }

  // ----- the set-up ----------------------------------------------------------------------------

  /**
   * A new set-up secret (10 minutes) for the path that starts it; a new start replaces the old
   * one, its count of wrong confirms starts again. Rows long expired go. `account_recovery` is the
   * Sign-in security path with a recovery code as the proof (review2 N6).
   */
  startSetup(personId: string, origin: SetupOrigin): string {
    this.writable();
    const now = this.opts.now();
    const secret = newTotpSecret();
    this.db.transaction(() => {
      this.prune(now);
      this.db.run(
        `INSERT INTO second_factor_setup (person_id, totp_secret, origin, attempts, created_at, expires_at)
         VALUES ($p, $s, $o, 0, $now, $exp)
         ON CONFLICT(person_id) DO UPDATE SET totp_secret = excluded.totp_secret,
           origin = excluded.origin, attempts = 0,
           created_at = excluded.created_at, expires_at = excluded.expires_at`,
        {
          p: personId,
          s: this.seal("second_factor_setup", personId, secret),
          o: origin,
          now,
          exp: now + SETUP_TTL_MS,
        },
      );
    });
    return secret;
  }

  /**
   * The secret of an open set-up of this path, or undefined (none, another path's, or older than 10
   * minutes). A set-up of the Sign-in security path may carry the mark `account_recovery`.
   */
  setupSecret(personId: string, path: SetupPath): string | undefined {
    return this.setupOf(personId, path)?.secret;
  }

  private setupOf(
    personId: string,
    path: SetupPath,
  ): { secret: string; recoveryProof: boolean } | undefined {
    const row = this.db.get<{ totp_secret: string; expires_at: number; origin: SetupOrigin }>(
      "SELECT totp_secret, expires_at, origin FROM second_factor_setup WHERE person_id = $p",
      { p: personId },
    );
    if (!row || setupPathOf(row.origin) !== path || row.expires_at <= this.opts.now()) {
      return undefined;
    }
    const secret = this.open("second_factor_setup", personId, row.totp_secret);
    return secret === null
      ? undefined
      : { secret, recoveryProof: row.origin === "account_recovery" };
  }

  /**
   * Confirms a set-up with a code (contracts §121.3): writes the `second_factor` row — over an
   * old one on a replace, passkeys untouched — deletes the set-up row and, when `newCodes`, makes
   * a new set of recovery codes (the old ones void), all in one transaction. Only a set-up of the
   * caller's own `origin` counts; a wrong code counts against the set-up and the fifth deletes it
   * (review L2: the confirm is a guessing surface like any other). Sticky (review2 N5): a factor
   * that was set up at the password step (`enrolled_via = sign_in`) keeps that mark and its address
   * through a later replace from Sign-in security; only the password step itself rewrites them, and
   * an administrator's reset (the row is deleted) clears them.
   */
  confirmSetup(
    personId: string,
    code: unknown,
    opts: { newCodes: boolean; origin: SetupPath; via: EnrolledVia; ip: string | null },
  ): SetupResult {
    this.writable();
    const now = this.opts.now();
    return this.db.transaction((): SetupResult => {
      const setup = this.setupOf(personId, opts.origin);
      if (setup === undefined) return { outcome: "setup_expired" };
      const secret = setup.secret;
      const check = checkTotpSetup(secret, code, now);
      if (check.outcome === "wrong") {
        const row = this.db.get<{ attempts: number }>(
          "SELECT attempts FROM second_factor_setup WHERE person_id = $p",
          { p: personId },
        );
        const attempts = (row?.attempts ?? 0) + 1;
        if (attempts >= SETUP_ATTEMPTS) {
          this.db.run("DELETE FROM second_factor_setup WHERE person_id = $p", { p: personId });
        } else {
          this.db.run("UPDATE second_factor_setup SET attempts = $a WHERE person_id = $p", {
            a: attempts,
            p: personId,
          });
        }
        return { outcome: "wrong" };
      }
      if (check.outcome !== "accepted") return { outcome: check.outcome };
      this.db.run(
        `INSERT INTO second_factor (person_id, totp_secret, enrolled_at, enrolled_via, enrolled_ip, last_step, drift_steps, failures, locked_at, updated_at)
         VALUES ($p, $s, $now, $via, $ip, $step, $d, 0, NULL, $now)
         ON CONFLICT(person_id) DO UPDATE SET totp_secret = excluded.totp_secret,
           enrolled_at = excluded.enrolled_at,
           enrolled_via = CASE WHEN second_factor.enrolled_via = 'sign_in' AND excluded.enrolled_via <> 'sign_in'
             THEN second_factor.enrolled_via ELSE excluded.enrolled_via END,
           enrolled_ip = CASE WHEN second_factor.enrolled_via = 'sign_in' AND excluded.enrolled_via <> 'sign_in'
             THEN second_factor.enrolled_ip ELSE excluded.enrolled_ip END,
           last_step = excluded.last_step,
           drift_steps = excluded.drift_steps, failures = 0, failures_since = NULL,
           locked_at = NULL, updated_at = excluded.updated_at`,
        {
          p: personId,
          s: this.seal("second_factor", personId, secret),
          now,
          via: opts.via,
          ip: opts.ip,
          step: check.step,
          d: check.drift_steps,
        },
      );
      this.db.run("DELETE FROM second_factor_setup WHERE person_id = $p", { p: personId });
      return {
        outcome: "ok",
        drift_steps: check.drift_steps,
        clock_offset_s: check.clock_offset_s,
        recovery_codes: opts.newCodes ? this.makeRecoveryCodes(personId) : null,
        recovery_proof: setup.recoveryProof,
      };
    });
  }

  /**
   * The enrolment of a half session (contracts §121.5): the set-up confirmed, the factor and ten
   * new recovery codes written, the half session spent — one transaction, so a half session
   * another request used meanwhile leaves nothing behind.
   */
  finishEnrolment(
    personId: string,
    challengeId: string,
    code: unknown,
    how: { via: EnrolledVia; ip: string | null },
  ): SetupResult | { outcome: "challenge_gone" } {
    try {
      return this.db.transaction((): SetupResult => {
        const res = this.confirmSetup(personId, code, {
          newCodes: true,
          origin: "sign_in",
          ...how,
        });
        if (res.outcome !== "ok") return res;
        if (!this.markUsed(challengeId)) throw new ChallengeGone();
        return res;
      });
    } catch (err) {
      if (err instanceof ChallengeGone) return { outcome: "challenge_gone" };
      throw err;
    }
  }

  /**
   * Removes the person's TOTP, recovery codes, passkeys, set-up and half sessions — what «Turn
   * off», an administrator's reset and the CLI do. Returns whether a factor was there.
   */
  removeAll(personId: string): boolean {
    this.writable();
    return this.db.transaction(() => {
      const had = this.has(personId);
      for (const table of FACTOR_TABLES) {
        this.db.run(`DELETE FROM ${table} WHERE person_id = $p`, { p: personId });
      }
      return had;
    });
  }

  /**
   * Contracts §121.13: every live row of the factor, read right before a restore closes the
   * database, so that a reset, an enrolment or a policy change made after the snapshot is not
   * undone by swapping the file. `people` are the ids the live database has a `person` row for.
   */
  carry(): FactorCarry {
    return {
      people: this.db.all<{ id: string }>("SELECT id FROM person").map((r) => r.id),
      second_factor: this.db.all<StoredFactorRow>("SELECT * FROM second_factor"),
      recovery_code: this.db.all<Record<string, string | number | null>>(
        "SELECT * FROM recovery_code",
      ),
      passkey: this.db.all<Record<string, string | number | null>>("SELECT * FROM passkey"),
      settings: this.db.all<{ name: string; value: string }>(
        "SELECT name, value FROM server_secret WHERE name GLOB 'second_factor.*'",
      ),
    };
  }

  /**
   * Contracts §121.13, per person: where the live database has the person, its rows replace the
   * restored file's (a reset or an enrolment made after the snapshot stays made, whether the live
   * rows exist or not); where it has not (a fresh install of the same instance, a database made
   * anew after corruption) the file's rows stay. A live `second_factor.*` setting wins, one the
   * live database lacks stays from the file. Carried rows of a person the restored file does not
   * have are dropped. Set-ups and every half session and challenge belong to the world before
   * the restore and are emptied. Returns how many factors came from the live database and how
   * many stayed from the snapshot.
   */
  applyCarry(carry: FactorCarry): { carried: number; kept: number } {
    return this.db.transaction(() => {
      const live = new Set(carry.people);
      let kept = 0;
      let carried = 0;
      for (const table of ["second_factor", "recovery_code", "passkey"] as const) {
        for (const id of live) this.db.run(`DELETE FROM ${table} WHERE person_id = $p`, { p: id });
        if (table === "second_factor") {
          kept = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM second_factor")?.n ?? 0;
        }
        for (const row of carry[table]) {
          const known = this.db.get("SELECT 1 AS x FROM person WHERE id = $p", {
            p: String(row.person_id),
          });
          if (!known) continue;
          const columns = Object.keys(row);
          this.db.run(
            `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => `$${c}`).join(", ")})`,
            row as Record<string, string | number | null>,
          );
          if (table === "second_factor") carried += 1;
        }
      }
      for (const setting of carry.settings) {
        this.db.run(
          "INSERT INTO server_secret (name, value) VALUES ($n, $v) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
          { n: setting.name, v: setting.value },
        );
      }
      for (const table of ["second_factor_setup", "sign_in_challenge", "webauthn_challenge"]) {
        this.db.run(`DELETE FROM ${table}`);
      }
      return { carried, kept };
    });
  }

  // ----- passkeys (contracts §121.10) ----------------------------------------------------------

  private passkeyOf(
    row: Omit<StoredPasskey, "transports"> & { transports: string | null },
  ): StoredPasskey {
    let transports: string[] | null = null;
    if (row.transports !== null) {
      try {
        const parsed: unknown = JSON.parse(row.transports);
        if (Array.isArray(parsed) && parsed.every((t) => typeof t === "string")) {
          transports = parsed as string[];
        }
      } catch {
        transports = null;
      }
    }
    return { ...row, transports };
  }

  /** The person's passkeys, oldest first (also while passkeys are off: they are kept, never offered). */
  passkeysOf(personId: string): StoredPasskey[] {
    return this.db
      .all<Omit<StoredPasskey, "transports"> & { transports: string | null }>(
        "SELECT * FROM passkey WHERE person_id = $p ORDER BY created_at, rowid",
        { p: personId },
      )
      .map((row) => this.passkeyOf(row));
  }

  /** One passkey by its credential id (any person's: the caller checks the owner). */
  passkey(id: string): StoredPasskey | undefined {
    const row = this.db.get<Omit<StoredPasskey, "transports"> & { transports: string | null }>(
      "SELECT * FROM passkey WHERE id = $id",
      { id },
    );
    return row ? this.passkeyOf(row) : undefined;
  }

  /**
   * Stores a verified passkey. Everything it rests on is checked again in the same synchronous
   * block as the insert, because the registration awaited WebCrypto since it took the challenge:
   * the person still has a factor (a «Turn off» or a reset in between removed it, and a passkey
   * must never outlive its TOTP), the challenge row still exists (`removeAll` deletes it) and the
   * passkey address is still the row's `rp_id`; then the id is not stored yet and the person has
   * fewer than ten, so two requests cannot both get in as the 11th or with the same id.
   */
  addPasskey(input: {
    id: string;
    person_id: string;
    rp_id: string;
    public_key: string;
    alg: number;
    sign_count: number;
    transports: string[] | null;
    name: string;
    /** The registration's `webauthn_challenge` row. */
    challenge_id: string;
  }): "ok" | AddPasskeyRefusal {
    this.writable();
    const now = this.opts.now();
    return this.db.transaction((): "ok" | AddPasskeyRefusal => {
      if (!this.has(input.person_id)) return "no_totp";
      if (
        !this.db.get("SELECT 1 AS x FROM webauthn_challenge WHERE id = $id", {
          id: input.challenge_id,
        })
      ) {
        return "challenge_gone";
      }
      const address = this.passkeyRpId();
      if (address === null) return "passkeys_off";
      if (address !== input.rp_id) return "passkey_wrong_address";
      if (this.db.get("SELECT 1 AS x FROM passkey WHERE id = $id", { id: input.id })) {
        return "exists";
      }
      const count =
        this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM passkey WHERE person_id = $p", {
          p: input.person_id,
        })?.n ?? 0;
      if (count >= PASSKEYS_MAX) return "too_many";
      this.db.run(
        `INSERT INTO passkey (id, person_id, rp_id, public_key, alg, sign_count, transports, name, created_at, last_used_at)
         VALUES ($id, $p, $rp, $pk, $alg, $count, $transports, $name, $now, NULL)`,
        {
          id: input.id,
          p: input.person_id,
          rp: input.rp_id,
          pk: input.public_key,
          alg: input.alg,
          count: input.sign_count,
          transports: input.transports === null ? null : JSON.stringify(input.transports),
          name: input.name,
          now,
        },
      );
      return "ok";
    });
  }

  /** Deletes one passkey of the person; false when it is not theirs (or not there). */
  removePasskey(personId: string, id: string): boolean {
    this.writable();
    return (
      this.db.run("DELETE FROM passkey WHERE id = $id AND person_id = $p", { id, p: personId })
        .changes === 1
    );
  }

  /**
   * A sign-in used a passkey: `sign_count` moves from the value the verifier read to the new one,
   * `last_used_at` is set — one conditional UPDATE, so false when another request moved the count
   * meanwhile (the caller refuses then, as for a cloned authenticator).
   */
  touchPasskey(id: string, expectedCount: number, newCount: number, now: number): boolean {
    this.writable();
    return (
      this.db.run(
        "UPDATE passkey SET sign_count = $new, last_used_at = $now WHERE id = $id AND sign_count = $expected",
        { id, expected: expectedCount, new: newCount, now },
      ).changes === 1
    );
  }

  /**
   * A new WebAuthn challenge (32 random bytes, 5 minutes), bound to a session (`register`) or to a
   * half session (`sign_in`). Rows expired for a day are pruned in the same stretch.
   */
  openWebauthnChallenge(input: {
    purpose: "register" | "sign_in";
    person_id: string;
    rp_id: string;
    session_id?: string;
    sign_in_id?: string;
  }): WebauthnChallengeRow {
    this.writable();
    const now = this.opts.now();
    const row: WebauthnChallengeRow = {
      id: ulid(now),
      challenge: newWebauthnChallenge(),
      purpose: input.purpose,
      person_id: input.person_id,
      rp_id: input.rp_id,
      session_id: input.session_id ?? null,
      sign_in_id: input.sign_in_id ?? null,
      created_at: now,
      expires_at: now + WEBAUTHN_CHALLENGE_TTL_MS,
      used_at: null,
    };
    this.db.transaction(() => {
      this.prune(now);
      // A half session keeps its newest `SIGN_IN_CHALLENGES_KEPT` unused sign-in challenges, the new
      // one included: a double tap on «Use a passkey» does not void the one the authenticator is
      // signing, and asking again and again cannot fill the table. Newest = highest rowid.
      if (input.purpose === "sign_in" && input.sign_in_id !== undefined) {
        this.db.run(
          `DELETE FROM webauthn_challenge
           WHERE purpose = 'sign_in' AND sign_in_id = $s AND used_at IS NULL
             AND rowid NOT IN (
               SELECT rowid FROM webauthn_challenge
               WHERE purpose = 'sign_in' AND sign_in_id = $s AND used_at IS NULL
               ORDER BY rowid DESC LIMIT $keep)`,
          { s: input.sign_in_id, keep: SIGN_IN_CHALLENGES_KEPT - 1 },
        );
      }
      this.db.run(
        `INSERT INTO webauthn_challenge (id, challenge, purpose, person_id, rp_id, session_id, sign_in_id, created_at, expires_at, used_at)
         VALUES ($id, $challenge, $purpose, $person_id, $rp_id, $session_id, $sign_in_id, $created_at, $expires_at, NULL)`,
        { ...row },
      );
    });
    return row;
  }

  /**
   * Finds a challenge by its value and marks it used (one conditional UPDATE: single use whatever
   * the outcome), returning the row as it was before, so the caller sees `used_at` set on a replay
   * and judges expiry, purpose, person and session with `checkChallengeRow`. Undefined: unknown.
   */
  takeWebauthnChallenge(challenge: string): WebauthnChallengeRow | undefined {
    this.writable();
    const now = this.opts.now();
    return this.db.transaction(() => {
      const row = this.db.get<WebauthnChallengeRow>(
        "SELECT * FROM webauthn_challenge WHERE challenge = $c",
        { c: challenge },
      );
      if (!row) return undefined;
      this.db.run(
        "UPDATE webauthn_challenge SET used_at = $now WHERE id = $id AND used_at IS NULL",
        {
          id: row.id,
          now,
        },
      );
      return row;
    });
  }

  /** The number of passkeys of each person. */
  passkeyCounts(): Map<string, number> {
    return new Map(
      this.db
        .all<{ person_id: string; n: number }>(
          "SELECT person_id, COUNT(*) AS n FROM passkey GROUP BY person_id",
        )
        .map((r) => [r.person_id, r.n]),
    );
  }

  /**
   * The password changed: a half session earned with the old one must not finish. One that heard a
   * wrong code and has not been told of yet is ENDED (it answers nothing more, the sweep tells the
   * person as for any half session that ended without a right proof — review2 N2); the others are
   * deleted. A no-op while a restore runs — the carry empties every half session at its end
   * (contracts §121.13).
   */
  dropChallenges(personId: string): void {
    if (this.opts.writable && !this.opts.writable()) return;
    const now = this.opts.now();
    this.db.transaction(() => {
      this.db.run(
        `UPDATE sign_in_challenge SET expires_at = MIN(expires_at, $now)
         WHERE person_id = $p AND ${TO_BE_TOLD}`,
        { p: personId, now },
      );
      this.db.run(`DELETE FROM sign_in_challenge WHERE person_id = $p AND NOT (${TO_BE_TOLD})`, {
        p: personId,
      });
    });
  }

  // ----- the half session ----------------------------------------------------------------------

  /**
   * Opens a half session (contracts §121.5): at most `FACTOR_OPEN_MAX` open per person (a sixth
   * ends the oldest — deletes it if it heard no wrong code, review2 N2); rows expired for a day
   * are deleted. Returns the handle (once) and the row.
   */
  openChallenge(input: {
    person_id: string;
    step: SignInStep;
    login: string;
    node: { node_id: string; public_key: string; kind: string; label: string | null };
    ip: string | null;
  }): { token: string; row: ChallengeRow } {
    this.writable();
    const now = this.opts.now();
    const token = newFactorToken();
    const row: ChallengeRow = {
      id: ulid(now),
      token_hash: factorTokenHash(token),
      person_id: input.person_id,
      step: input.step,
      login: input.login,
      node_id: input.node.node_id,
      node_public_key: input.node.public_key,
      node_kind: input.node.kind,
      node_label: input.node.label,
      ip: input.ip,
      created_at: now,
      expires_at: now + FACTOR_TTL_MS,
      attempts: 0,
      wrong_at: null,
      wrong_ip: null,
      noticed_at: null,
      used_at: null,
    };
    this.db.transaction(() => {
      this.prune(now);
      const open = this.db.all<{ id: string; step: SignInStep; wrong_at: number | null }>(
        "SELECT id, step, wrong_at FROM sign_in_challenge WHERE person_id = $p AND used_at IS NULL AND expires_at > $now ORDER BY created_at, id",
        { p: input.person_id, now },
      );
      for (const old of open.slice(0, Math.max(0, open.length - (FACTOR_OPEN_MAX - 1)))) {
        if (old.step === "second_factor" && old.wrong_at !== null) {
          // Review2 N2: pushed out after a wrong code, it is ended — not deleted, which would let
          // someone with the password guess in silence: the sweep still tells the person.
          this.db.run("UPDATE sign_in_challenge SET expires_at = $now WHERE id = $id", {
            id: old.id,
            now,
          });
        } else {
          this.db.run("DELETE FROM sign_in_challenge WHERE id = $id", { id: old.id });
        }
      }
      this.db.run(
        `INSERT INTO sign_in_challenge (id, token_hash, person_id, step, login, node_id, node_public_key,
           node_kind, node_label, ip, created_at, expires_at, attempts, wrong_at, wrong_ip, noticed_at, used_at)
         VALUES ($id, $token_hash, $person_id, $step, $login, $node_id, $node_public_key,
           $node_kind, $node_label, $ip, $created_at, $expires_at, 0, NULL, NULL, NULL, NULL)`,
        { ...row },
      );
    });
    return { token, row };
  }

  /**
   * The live half session for a handle in one of the steps, or undefined: unknown, expired, used,
   * out of attempts or in another step all look the same to the caller (`401 factor_expired`).
   */
  liveChallenge(token: string, steps: readonly SignInStep[]): ChallengeRow | undefined {
    const row = this.db.get<ChallengeRow>("SELECT * FROM sign_in_challenge WHERE token_hash = $h", {
      h: factorTokenHash(token),
    });
    if (
      !row ||
      row.used_at !== null ||
      row.expires_at <= this.opts.now() ||
      row.attempts >= FACTOR_ATTEMPTS ||
      !steps.includes(row.step)
    ) {
      return undefined;
    }
    return row;
  }

  /**
   * Counts one answer against the half session (conditional UPDATE, `changes = 1`); the attempts
   * it has left, or null when it ran out or was used meanwhile.
   */
  takeAttempt(id: string): number | null {
    this.writable();
    const res = this.db.run(
      "UPDATE sign_in_challenge SET attempts = attempts + 1 WHERE id = $id AND attempts < $max AND used_at IS NULL AND expires_at > $now",
      { id, max: FACTOR_ATTEMPTS, now: this.opts.now() },
    );
    if (res.changes !== 1) return null;
    const row = this.db.get<{ attempts: number }>(
      "SELECT attempts FROM sign_in_challenge WHERE id = $id",
      { id },
    );
    return row ? FACTOR_ATTEMPTS - row.attempts : null;
  }

  /** The half session is spent (conditional, `changes = 1`): false when it was used meanwhile. */
  markUsed(id: string): boolean {
    this.writable();
    return (
      this.db.run(
        "UPDATE sign_in_challenge SET used_at = $now WHERE id = $id AND used_at IS NULL",
        { id, now: this.opts.now() },
      ).changes === 1
    );
  }

  /** `then: "replace"`: the same row, five fresh minutes and fresh attempts, step `replace`. */
  toReplace(id: string): boolean {
    this.writable();
    const now = this.opts.now();
    return (
      this.db.run(
        "UPDATE sign_in_challenge SET step = 'replace', expires_at = $exp, attempts = 0 WHERE id = $id AND used_at IS NULL",
        { id, exp: now + FACTOR_TTL_MS },
      ).changes === 1
    );
  }

  /**
   * Contracts §121.6: the half session heard a wrong answer (a wrong code or a wrong recovery
   * code). The first one is kept — when and from where — for the mail that tells the person if the
   * half session ends without a right proof.
   */
  noteWrong(id: string, ip: string | null): void {
    this.writable();
    this.db.run(
      "UPDATE sign_in_challenge SET wrong_at = $now, wrong_ip = $ip WHERE id = $id AND step = 'second_factor' AND wrong_at IS NULL",
      { id, now: this.opts.now(), ip },
    );
  }

  /**
   * Contracts §121.6: the half sessions that ended without a right proof after at least one wrong
   * answer — their answers are used up or they expired, never used — and that nobody has been told
   * of yet. Each is marked told; a person gets at most one notice per 24 hours (`failed_mail_at` of
   * their `second_factor` row), the others are dropped. Rows long expired are pruned in the same
   * stretch — after the select, so a server that was down for more than a day still tells (review2
   * N9). Returns the notices to mail; a no-op while a restore runs.
   */
  takeNotices(): FailedNotice[] {
    if (this.opts.writable && !this.opts.writable()) return [];
    const now = this.opts.now();
    return this.db.transaction(() => {
      const due = this.db.all<ChallengeRow>(
        `SELECT * FROM sign_in_challenge
         WHERE step = 'second_factor' AND wrong_at IS NOT NULL AND noticed_at IS NULL AND used_at IS NULL
           AND (expires_at <= $now OR attempts >= $max)
         ORDER BY wrong_at, id`,
        { now, max: FACTOR_ATTEMPTS },
      );
      const out: FailedNotice[] = [];
      for (const ch of due) {
        this.db.run("UPDATE sign_in_challenge SET noticed_at = $now WHERE id = $id", {
          id: ch.id,
          now,
        });
        const factor = this.db.get<{ failed_mail_at: number | null }>(
          "SELECT failed_mail_at FROM second_factor WHERE person_id = $p",
          { p: ch.person_id },
        );
        if (!factor) continue;
        if (
          factor.failed_mail_at !== null &&
          now - factor.failed_mail_at < FACTOR_FAILED_MAIL_EVERY_MS
        ) {
          continue;
        }
        this.db.run("UPDATE second_factor SET failed_mail_at = $now WHERE person_id = $p", {
          now,
          p: ch.person_id,
        });
        out.push({ person_id: ch.person_id, wrong_at: ch.wrong_at ?? now, wrong_ip: ch.wrong_ip });
      }
      this.prune(now);
      return out;
    });
  }

  /**
   * Rows expired for a day go: half sessions, set-ups and (pass 2) WebAuthn challenges. A half
   * session the sweep has still to tell about stays until it has (review2 N9: a set-up or a
   * sign-in right after a long stop prunes before the first sweep).
   */
  private prune(now: number): void {
    const before = now - FACTOR_KEEP_EXPIRED_MS;
    this.db.run(
      `DELETE FROM sign_in_challenge WHERE expires_at < $before AND NOT (${TO_BE_TOLD})`,
      {
        before,
      },
    );
    for (const table of ["second_factor_setup", "webauthn_challenge"]) {
      this.db.run(`DELETE FROM ${table} WHERE expires_at < $before`, { before });
    }
  }
}
