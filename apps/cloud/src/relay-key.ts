// The relay's keys (contracts §179.1 (f)): a stateless HMAC key `lkrelay_<kid>.<sig>`, `kid` 16 of
// `[a-z2-7]`, `sig` = base64url HMAC-SHA256(`LKUP_RELAY_SECRET`, "lk-relay:" + kid), 43 characters.
// The relay verifies a key without storage and revokes by a kid list in its environment; whoever
// runs the relay mints a key with `bun apps/cloud/src/relay-key.ts issue` and gives it to a plant.
// Phase 4's pairing will mint the same format.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const KEY_PREFIX = "lkrelay_";
export const KID_RE = /^[a-z2-7]{16}$/;
const KEY_RE = /^lkrelay_([a-z2-7]{16})\.([A-Za-z0-9_-]{43})$/;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
/** A master secret shorter than this is refused at start. */
export const MIN_SECRET_LENGTH = 32;

/** A new key id: 16 random symbols of the 32-symbol alphabet (80 bits; a byte's low five bits). */
export function newKid(): string {
  let kid = "";
  for (const byte of randomBytes(16)) kid += ALPHABET.charAt(byte & 31);
  return kid;
}

/** The signature a key id carries under this secret. */
export function signatureOf(secret: string, kid: string): string {
  return createHmac("sha256", secret).update(`lk-relay:${kid}`).digest("base64url");
}

/** `lkrelay_<kid>.<sig>`; the same kid under the same secret always gives the same key. */
export function issueKey(secret: string, kid: string = newKid()): string {
  if (!KID_RE.test(kid)) throw new Error("a key id is 16 of a-z and 2-7");
  return `${KEY_PREFIX}${kid}.${signatureOf(secret, kid)}`;
}

/** Splits a key by its shape only (no secret): null for anything that is not a relay key. */
export function parseKey(raw: string): { kid: string; sig: string } | null {
  const m = KEY_RE.exec(raw);
  return m?.[1] && m[2] ? { kid: m[1], sig: m[2] } : null;
}

/**
 * The kid of a key this relay minted and has not revoked, else null: malformed, signed under another
 * secret, a changed character, revoked — one answer. The signatures are compared as text, in constant
 * time, so a non-canonical base64url spelling of the same bytes is not a second valid key.
 */
export function verifyKey(
  secret: string,
  raw: string,
  revoked: ReadonlySet<string>,
): { kid: string } | null {
  const parsed = parseKey(raw);
  if (!parsed) return null;
  const expected = Buffer.from(signatureOf(secret, parsed.kid));
  const given = Buffer.from(parsed.sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return revoked.has(parsed.kid) ? null : { kid: parsed.kid };
}

const USAGE = `usage: bun apps/cloud/src/relay-key.ts issue [kid]

  issue        print a new relay key (lkrelay_<kid>.<sig>) signed with LKUP_RELAY_SECRET;
               give it to one plant (Settings -> Notifications). With a kid (16 of a-z2-7)
               it prints that kid's key again.
  Revoke a key by adding its kid to LKUP_RELAY_REVOKED and restarting the relay.`;

/** The CLI: the key on `out`, everything else on `err`; returns the exit code. */
export function runKeyCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  out: (line: string) => void,
  err: (line: string) => void,
): number {
  const [command, kid] = argv;
  if (command === undefined || command === "help" || command === "--help") {
    err(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command !== "issue") {
    err(USAGE);
    return 2;
  }
  const secret = env.LKUP_RELAY_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    err(`LKUP_RELAY_SECRET must be set, at least ${MIN_SECRET_LENGTH} characters.`);
    return 1;
  }
  if (kid !== undefined && !KID_RE.test(kid)) {
    err("a key id is 16 of a-z and 2-7");
    return 2;
  }
  const key = issueKey(secret, kid);
  out(key);
  err(`kid ${parseKey(key)?.kid}`);
  return 0;
}

if (import.meta.main) {
  process.exit(
    runKeyCli(
      process.argv.slice(2),
      process.env,
      (line) => console.log(line),
      (line) => console.error(line),
    ),
  );
}
