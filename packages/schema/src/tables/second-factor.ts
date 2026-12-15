// Contracts §121: the second factor of a password sign-in — an authenticator app's codes (TOTP) with
// recovery codes, and (pass 2) passkeys. Six server-only tables, never synced, never read through
// an API as rows; carried by the snapshot like `person_secret`. The TOTP secret is stored in plain
// like the other secrets the server uses in plain (webhook secrets, the SMTP password, the signer
// key — decision 7); what is only compared is hashed (recovery codes, the half session's handle).

import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { person } from "./people.ts";

/** Contracts §121.5: where a half session stands — the factor, a first set-up, a set-up that replaces. */
export const SIGN_IN_STEPS = ["second_factor", "enroll", "replace"] as const;
export type SignInStep = (typeof SIGN_IN_STEPS)[number];

/** Contracts §121.8: how the current authenticator was set up — Sign-in security, the password step, or a replace. */
export const ENROLLED_VIA = ["account", "sign_in", "replace"] as const;
export type EnrolledVia = (typeof ENROLLED_VIA)[number];

/**
 * Contracts §121.3: which path started a set-up — only that path's confirm accepts it. Review2 N6:
 * `account_recovery` is a set-up of the Sign-in security path whose proof was a recovery code (the
 * confirm then ends the person's other sessions). A text column: the value needs no migration.
 */
export const SETUP_ORIGINS = ["account", "account_recovery", "sign_in"] as const;
export type SetupOrigin = (typeof SETUP_ORIGINS)[number];

/** Contracts §121.10: what a WebAuthn challenge was issued for (pass 2). */
export const WEBAUTHN_PURPOSES = ["register", "sign_in"] as const;

/**
 * Contracts §121.3, §121.6: the person's TOTP factor, one row per person with a factor.
 * `last_step` is the highest 30-second step ever accepted (replay protection), `drift_steps` the
 * distance between the server's clock and the authenticator's as last seen, `failures` the wrong
 * codes of the current seven-day window (any route; a TOTP success does not reset it) and
 * `failures_since` the time of its first one, `locked_at` set at the tenth. `failed_mail_at` is
 * when the person was last mailed that a half session ended on a wrong code (one a day).
 * `enrolled_via` and `enrolled_ip` say how and from where the current authenticator was set up:
 * the administrators see an enrolment made at the password step (contracts §121.8).
 */
export const second_factor = sqliteTable("second_factor", {
  person_id: text("person_id")
    .primaryKey()
    .references(() => person.id),
  totp_secret: text("totp_secret").notNull(),
  enrolled_at: integer("enrolled_at").notNull(),
  enrolled_via: text("enrolled_via", { enum: ENROLLED_VIA }),
  enrolled_ip: text("enrolled_ip"),
  last_step: integer("last_step").notNull().default(0),
  drift_steps: integer("drift_steps").notNull().default(0),
  failures: integer("failures").notNull().default(0),
  failures_since: integer("failures_since"),
  locked_at: integer("locked_at"),
  failed_mail_at: integer("failed_mail_at"),
  updated_at: integer("updated_at").notNull(),
});

/**
 * Contracts §121.3: a secret handed out for a set-up and not yet confirmed (10 minutes, one per
 * person). `origin` is the path that started it (Sign-in security, or the half session of a
 * sign-in); each confirm route accepts only its own. `attempts` counts the wrong confirms: the
 * fifth deletes the row.
 */
export const second_factor_setup = sqliteTable("second_factor_setup", {
  person_id: text("person_id")
    .primaryKey()
    .references(() => person.id),
  totp_secret: text("totp_secret").notNull(),
  origin: text("origin", { enum: SETUP_ORIGINS }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  created_at: integer("created_at").notNull(),
  expires_at: integer("expires_at").notNull(),
});

/**
 * Contracts §121.4: one row per recovery code, `code_hash` = sha256 of
 * `"recovery:" + person_id + ":" + the normalised code`; the code itself is never stored. A use sets
 * `used_at` (one conditional UPDATE decides who wins).
 */
export const recovery_code = sqliteTable(
  "recovery_code",
  {
    id: text("id").primaryKey(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    code_hash: text("code_hash").notNull(),
    created_at: integer("created_at").notNull(),
    used_at: integer("used_at"),
  },
  (t) => [
    uniqueIndex("recovery_code_hash_uq").on(t.code_hash),
    index("recovery_code_person_idx").on(t.person_id),
  ],
);

/**
 * Contracts §121.5: the half session between the password and the factor. `token_hash` is sha256 of
 * `"factor:" + the handle`; the validated node fields wait here until the factor passes, so no node
 * is registered and no session opened before. Never a session: `authenticate()` hashes with
 * `session:`.
 */
export const sign_in_challenge = sqliteTable(
  "sign_in_challenge",
  {
    id: text("id").primaryKey(),
    token_hash: text("token_hash").notNull(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    step: text("step", { enum: SIGN_IN_STEPS }).notNull(),
    login: text("login").notNull(),
    node_id: text("node_id").notNull(),
    node_public_key: text("node_public_key").notNull(),
    node_kind: text("node_kind").notNull(),
    node_label: text("node_label"),
    ip: text("ip"),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    /** Contracts §121.6: the first wrong answer of a half session in `second_factor`, and from where. */
    wrong_at: integer("wrong_at"),
    wrong_ip: text("wrong_ip"),
    /** When the person was told (or the notice dropped) for a half session that ended on a wrong answer. */
    noticed_at: integer("noticed_at"),
    used_at: integer("used_at"),
  },
  (t) => [
    uniqueIndex("sign_in_challenge_token_uq").on(t.token_hash),
    index("sign_in_challenge_person_idx").on(t.person_id),
  ],
);

/**
 * Contracts §121.10 (pass 2): a passkey — the credential id (base64url) is the key, the public key
 * is SPKI DER base64url, `alg` the COSE algorithm (−7 or −257). The table exists with the first
 * migration so that the reset and the restore of pass 1 already cover it; nothing writes it yet.
 */
export const passkey = sqliteTable(
  "passkey",
  {
    id: text("id").primaryKey(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    rp_id: text("rp_id").notNull(),
    public_key: text("public_key").notNull(),
    alg: integer("alg").notNull(),
    sign_count: integer("sign_count").notNull().default(0),
    /** A JSON array of strings, or null. */
    transports: text("transports"),
    name: text("name").notNull(),
    created_at: integer("created_at").notNull(),
    last_used_at: integer("last_used_at"),
  },
  (t) => [index("passkey_person_idx").on(t.person_id)],
);

/** Contracts §121.10 (pass 2): a WebAuthn challenge, single use. */
export const webauthn_challenge = sqliteTable("webauthn_challenge", {
  id: text("id").primaryKey(),
  challenge: text("challenge").notNull().unique(),
  purpose: text("purpose", { enum: WEBAUTHN_PURPOSES }).notNull(),
  person_id: text("person_id")
    .notNull()
    .references(() => person.id),
  rp_id: text("rp_id").notNull(),
  session_id: text("session_id"),
  sign_in_id: text("sign_in_id"),
  created_at: integer("created_at").notNull(),
  expires_at: integer("expires_at").notNull(),
  used_at: integer("used_at"),
});
