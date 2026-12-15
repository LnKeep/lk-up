import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  issueKey,
  MIN_SECRET_LENGTH,
  newKid,
  parseKey,
  runKeyCli,
  verifyKey,
} from "./relay-key.ts";

const SECRET = "0123456789abcdef0123456789abcdef";
const KID = "abcdefghijklmnop";
const NONE: ReadonlySet<string> = new Set();

describe("relay keys (contracts §179.1 (f))", () => {
  it("issues lkrelay_<kid>.<sig>: 16 of a-z2-7, then 43 characters of base64url HMAC-SHA256 over lk-relay:<kid>", () => {
    const key = issueKey(SECRET, KID);
    expect(key).toMatch(/^lkrelay_[a-z2-7]{16}\.[A-Za-z0-9_-]{43}$/);
    // The vector the plant side and any other implementation can check with openssl:
    //   printf 'lk-relay:abcdefghijklmnop' | openssl dgst -sha256 -hmac "$SECRET" -binary | base64 ...
    expect(key).toBe(`lkrelay_${KID}.9_MqRRdzrD8o6pACm4-mhMfXxvg3mt2CxhTl_lSPlNk`);
    expect(key.split(".")[1]).toBe(
      createHmac("sha256", SECRET).update(`lk-relay:${KID}`).digest("base64url"),
    );
    // The same kid and secret always give the same key; a new kid gives a new one.
    expect(issueKey(SECRET, KID)).toBe(key);
    expect(issueKey(SECRET)).not.toBe(issueKey(SECRET));
  });

  it("verifies a key it issued and names its kid", () => {
    expect(verifyKey(SECRET, issueKey(SECRET, KID), NONE)).toEqual({ kid: KID });
    const fresh = issueKey(SECRET);
    expect(verifyKey(SECRET, fresh, NONE)).toEqual({ kid: parseKey(fresh)?.kid });
  });

  it("mints key ids of 16 symbols of the alphabet, not repeating", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const kid = newKid();
      expect(kid).toMatch(/^[a-z2-7]{16}$/);
      seen.add(kid);
    }
    expect(seen.size).toBe(200);
  });

  it("refuses a key with any one character of the signature changed", () => {
    const key = issueKey(SECRET, KID);
    const dot = key.indexOf(".") + 1;
    for (let i = dot; i < key.length; i += 1) {
      const other = key[i] === "A" ? "B" : "A";
      expect(verifyKey(SECRET, key.slice(0, i) + other + key.slice(i + 1), NONE)).toBeNull();
    }
  });

  it("refuses a changed kid, another secret, and a revoked kid", () => {
    const key = issueKey(SECRET, KID);
    expect(verifyKey(SECRET, key.replace(KID, "bbcdefghijklmnop"), NONE)).toBeNull();
    expect(verifyKey("another-secret-of-more-than-32-characters", key, NONE)).toBeNull();
    expect(verifyKey(SECRET, key, new Set([KID]))).toBeNull();
    expect(verifyKey(SECRET, key, new Set(["zzzzzzzzzzzzzzzz"]))).toEqual({ kid: KID });
  });

  it("refuses what is not a relay key at all", () => {
    const sig = issueKey(SECRET, KID).split(".")[1] ?? "";
    for (const bad of [
      "",
      "lkrelay_",
      sig,
      `${KID}.${sig}`,
      `LKRELAY_${KID}.${sig}`,
      `lkrelay_${KID.toUpperCase()}.${sig}`,
      `lkrelay_${KID.slice(1)}.${sig}`,
      `lkrelay_${KID}x.${sig}`,
      `lkrelay_${KID}.${sig.slice(1)}`,
      `lkrelay_${KID}.${sig}A`,
      `lkrelay_${KID}.${sig} `,
      `lkrelay_${KID}.${sig}\n`,
      `lkrelay_${KID}_${sig}`,
      `lkrelay_1abcdefghijklmno.${sig}`,
      `lkup_${KID}.${sig}`,
    ]) {
      expect(verifyKey(SECRET, bad, NONE), JSON.stringify(bad)).toBeNull();
    }
  });

  it("does not accept a second spelling of the same signature bytes", () => {
    const key = issueKey(SECRET, KID);
    const sig = key.split(".")[1] ?? "";
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // 43 characters carry 258 bits for 256: the last character's low four bits are not used, so a
    // decoder that ignores them would take 16 spellings of one key.
    const last = alphabet.indexOf(sig.slice(-1));
    const alias = alphabet.charAt((last & 0x30) | ((last + 1) & 0x0f));
    expect(alias).not.toBe(sig.slice(-1));
    const spelled = `${key.slice(0, -1)}${alias}`;
    expect(Buffer.from(spelled.split(".")[1] ?? "", "base64url")).toEqual(
      Buffer.from(sig, "base64url"),
    );
    expect(verifyKey(SECRET, spelled, NONE)).toBeNull();
  });

  it("refuses an issuing kid of the wrong shape", () => {
    expect(() => issueKey(SECRET, "SHORT")).toThrow();
  });
});

describe("the key CLI (bun apps/cloud/src/relay-key.ts issue)", () => {
  const run = (argv: string[], env: Record<string, string | undefined>) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runKeyCli(
      argv,
      env,
      (l) => out.push(l),
      (l) => err.push(l),
    );
    return { code, out, err };
  };

  it("prints a verifying key on stdout and its kid on stderr", () => {
    const r = run(["issue"], { LKUP_RELAY_SECRET: SECRET });
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    const kid = parseKey(r.out[0] ?? "")?.kid;
    expect(verifyKey(SECRET, r.out[0] ?? "", NONE)).toEqual({ kid });
    expect(r.err).toEqual([`kid ${kid}`]);
  });

  it("prints a given kid's key again", () => {
    const r = run(["issue", KID], { LKUP_RELAY_SECRET: SECRET });
    expect(r.out).toEqual([issueKey(SECRET, KID)]);
  });

  it("needs the secret, and a kid of the right shape", () => {
    expect(run(["issue"], {}).code).toBe(1);
    expect(run(["issue"], { LKUP_RELAY_SECRET: "x".repeat(MIN_SECRET_LENGTH - 1) }).code).toBe(1);
    const noSecret = run(["issue"], {});
    expect(noSecret.out).toEqual([]);
    expect(run(["issue", "NOPE"], { LKUP_RELAY_SECRET: SECRET }).code).toBe(2);
  });

  it("shows the usage for help, and refuses an unknown command", () => {
    expect(run(["help"], {}).code).toBe(0);
    expect(run([], {}).code).toBe(2);
    const unknown = run(["revoke"], { LKUP_RELAY_SECRET: SECRET });
    expect(unknown.code).toBe(2);
    expect(unknown.out).toEqual([]);
  });
});
