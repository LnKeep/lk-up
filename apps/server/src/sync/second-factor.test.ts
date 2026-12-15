// Contracts §121.16 tests 1–2: the RFC vectors (RFC 4226 appendix D, RFC 6238 appendix B, RFC 4648
// base32), the window, the drift that follows a slow server clock, replay, the set-up window,
// recovery codes and the policy. The pure module has no database and no clock of its own.

import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  checkTotp,
  checkTotpSetup,
  FACTOR_ROLES,
  factorRequired,
  factorTokenHash,
  formatRecoveryCode,
  hotp,
  newFactorToken,
  newRecoveryCode,
  newRecoveryCodeSet,
  newTotpSecret,
  normalizeRecoveryCode,
  normalizeTotpCode,
  otpauthAccount,
  otpauthUri,
  RECOVERY_CODES,
  recoveryCodeHash,
  SECOND_FACTOR_POLICIES,
  stepOf,
  TOTP_LOCK_AFTER,
  type TotpState,
  totpCode,
} from "./second-factor.ts";

const RFC_KEY = new TextEncoder().encode("12345678901234567890");
const RFC_SECRET = base32Encode(RFC_KEY);

describe("RFC 4226 appendix D: HOTP, SHA-1, 6 digits, counters 0-9", () => {
  const expected = [
    "755224",
    "287082",
    "359152",
    "969429",
    "338314",
    "254676",
    "287922",
    "162583",
    "399871",
    "520489",
  ];
  it.each(expected.map((code, counter) => [counter, code] as const))(
    "counter %i is %s",
    (counter, code) => {
      expect(hotp(RFC_KEY, counter)).toBe(code);
    },
  );
});

describe("RFC 6238 appendix B: TOTP, SHA-1", () => {
  const vectors: Array<[number, string]> = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  it.each(vectors)(
    "at %i seconds the 8-digit code is %s and the 6-digit code its last six digits",
    (seconds, code) => {
      const step = stepOf(seconds * 1000);
      expect(hotp(RFC_KEY, step, 8)).toBe(code);
      expect(hotp(RFC_KEY, step, 6)).toBe(code.slice(-6));
      expect(totpCode(RFC_SECRET, step)).toBe(code.slice(-6));
    },
  );
});

describe("RFC 4648 base32", () => {
  const vectors: Array<[string, string]> = [
    ["", ""],
    ["f", "MY"],
    ["fo", "MZXQ"],
    ["foo", "MZXW6"],
    ["foob", "MZXW6YQ"],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI"],
  ];
  it.each(vectors)("%j <-> %s, both ways", (plain, encoded) => {
    const bytes = new TextEncoder().encode(plain);
    expect(base32Encode(bytes)).toBe(encoded);
    expect(new TextDecoder().decode(base32Decode(encoded) ?? new Uint8Array())).toBe(plain);
  });

  it("decodes lower case, spaces and padding; anything else is null", () => {
    expect(new TextDecoder().decode(base32Decode("mzxw 6ytb oi======") ?? undefined)).toBe(
      "foobar",
    );
    expect(base32Decode("MZXW1")).toBeNull();
    expect(base32Decode("MZXW-6")).toBeNull();
    expect(base32Decode("MZXW6!")).toBeNull();
  });

  it("a secret is 20 random bytes as 32 characters of the alphabet", () => {
    const a = newTotpSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(a)?.length).toBe(20);
    expect(newTotpSecret()).not.toBe(a);
  });
});

// A state with the given counters; the secret is the RFC's.
const fresh = (over: Partial<TotpState> = {}): TotpState & { totp_secret: string } => ({
  totp_secret: RFC_SECRET,
  last_step: 0,
  drift_steps: 0,
  failures: 0,
  failures_since: null,
  locked_at: null,
  ...over,
});
const NOW = 1_800_000_000_000; // a step boundary is not needed: the step is floor(NOW / 30 s)
const T = stepOf(NOW);
const code = (step: number): string => totpCode(RFC_SECRET, step) ?? "";
/** A six-digit code that is the code of none of the steps around `T`. */
const wrongCode = (): string =>
  ["000000", "111111", "222222", "333333"].find(
    (c) => ![T - 3, T - 2, T - 1, T, T + 1, T + 2, T + 3].some((s) => code(s) === c),
  ) ?? "";

describe("the window and the replay rule (contracts §121.3)", () => {
  it("accepts T-1, T and T+1; refuses T-2 and T+2", () => {
    for (const d of [-1, 0, 1]) {
      expect(checkTotp(fresh(), code(T + d), NOW).outcome, `T${d}`).toBe("accepted");
    }
    for (const d of [-2, 2]) {
      expect(checkTotp(fresh(), code(T + d), NOW).outcome, `T${d}`).toBe("wrong");
    }
  });

  it("a code is accepted once: the same code a second time, and an older step after a newer one, are refused", () => {
    const first = checkTotp(fresh(), code(T), NOW);
    expect(first.outcome).toBe("accepted");
    if (first.outcome !== "accepted") return;
    const state = { ...fresh(), ...first.next };
    // the same code again
    expect(checkTotp(state, code(T), NOW).outcome).toBe("wrong");
    // a step before the accepted one, still inside the window
    expect(checkTotp(state, code(T - 1), NOW).outcome).toBe("wrong");
    // the next step is fine
    expect(checkTotp(state, code(T + 1), NOW).outcome).toBe("accepted");
  });

  it("a success stores the step and the drift (s - T) and leaves the failure count and its window alone (review M3)", () => {
    const res = checkTotp(fresh({ failures: 4, failures_since: NOW - 5000 }), code(T + 1), NOW);
    expect(res).toEqual({
      outcome: "accepted",
      step: T + 1,
      next: {
        last_step: T + 1,
        drift_steps: 1,
        failures: 4,
        failures_since: NOW - 5000,
        locked_at: null,
      },
    });
  });

  it("with drift_steps = d the window is T+d-1 .. T+d+1 and T-1 .. T+1 (review M1)", () => {
    const state = fresh({ drift_steps: 3 });
    expect(checkTotp(state, code(T + 3), NOW).outcome).toBe("accepted");
    expect(checkTotp(state, code(T + 4), NOW).outcome).toBe("accepted");
    expect(checkTotp(state, code(T + 2), NOW).outcome).toBe("accepted");
    // the server's own step and its neighbours are always candidates: a corrected clock
    expect(checkTotp(state, code(T + 1), NOW).outcome).toBe("accepted");
    expect(checkTotp(state, code(T), NOW).outcome).toBe("accepted");
    expect(checkTotp(state, code(T - 1), NOW).outcome).toBe("accepted");
    expect(checkTotp(state, code(T - 2), NOW).outcome).toBe("wrong");
    expect(checkTotp(state, code(T + 5), NOW).outcome).toBe("wrong");
  });

  it("a corrected server clock re-centres at the next right code (review M1)", () => {
    // The set-up stored d = -10 (the server ran five minutes fast); the clock is fixed; the phone's
    // code is the code of the server's own step T.
    const state = fresh({ drift_steps: -10 });
    const res = checkTotp(state, code(T), NOW);
    expect(res.outcome).toBe("accepted");
    if (res.outcome !== "accepted") return;
    expect(res.step).toBe(T);
    expect(res.next.drift_steps).toBe(0);
    // and the same for the other side
    const ahead = checkTotp(fresh({ drift_steps: 10 }), code(T + 1), NOW);
    expect(ahead).toMatchObject({ outcome: "accepted", next: { drift_steps: 1 } });
  });

  it("the highest matching step above last_step wins when both windows match; the drift is clamped to ±10 (review M1)", () => {
    // d = 0: both windows are the same three steps (deduped); the highest is taken.
    expect(checkTotp(fresh(), code(T + 1), NOW)).toMatchObject({ step: T + 1 });
    // d = 10: T+11 is a candidate of the drift window; stored, the drift stays inside the set-up window
    const edge = checkTotp(fresh({ drift_steps: 10 }), code(T + 11), NOW);
    expect(edge).toMatchObject({ outcome: "accepted", step: T + 11, next: { drift_steps: 10 } });
    const low = checkTotp(fresh({ drift_steps: -10 }), code(T - 11), NOW);
    expect(low).toMatchObject({ outcome: "accepted", step: T - 11, next: { drift_steps: -10 } });
    // a step at or below last_step is no candidate in either window
    expect(checkTotp(fresh({ drift_steps: -4, last_step: T }), code(T), NOW).outcome).toBe("wrong");
  });

  it("follows a server clock that drifts slowly: each accepted code re-centres the window", () => {
    // The authenticator runs ahead by one step more every few logins; each success moves the window.
    let state = fresh();
    let now = NOW;
    let phoneAhead = 0;
    for (let i = 0; i < 6; i++) {
      now += 10 * 60_000; // ten minutes later
      phoneAhead += 1; // the server clock lost one more step against the phone
      const res = checkTotp(state, code(stepOf(now) + phoneAhead), now);
      expect(res.outcome, `login ${i}`).toBe("accepted");
      if (res.outcome !== "accepted") return;
      state = { ...state, ...res.next };
      expect(state.drift_steps).toBe(phoneAhead);
    }
  });

  it("the server's clock is authoritative: a phone minutes off is refused after set-up, a skewed server clock moves the window", () => {
    // The same code is wrong when the server's clock moves two steps on.
    expect(checkTotp(fresh(), code(T), NOW + 2 * 30_000).outcome).toBe("wrong");
    // ... and right when the stored drift covers it
    expect(checkTotp(fresh({ drift_steps: -2 }), code(T), NOW + 2 * 30_000).outcome).toBe(
      "accepted",
    );
  });

  it("a code that is not six digits is invalid and not counted; spaces and dashes are removed", () => {
    for (const bad of ["12345", "1234567", "abcdef", "", "12 34", null, 123456, undefined]) {
      expect(checkTotp(fresh(), bad, NOW), String(bad)).toEqual({ outcome: "invalid" });
    }
    const c = code(T);
    expect(checkTotp(fresh(), `${c.slice(0, 3)} ${c.slice(3)}`, NOW).outcome).toBe("accepted");
    expect(checkTotp(fresh(), `${c.slice(0, 3)}-${c.slice(3)}`, NOW).outcome).toBe("accepted");
    expect(normalizeTotpCode(" 123 456 ")).toBe("123456");
  });

  it("a wrong code adds a failure; the tenth in a row locks, the right code is then refused and changes nothing", () => {
    let state = fresh();
    for (let i = 1; i < TOTP_LOCK_AFTER; i++) {
      const res = checkTotp(state, wrongCode(), NOW);
      expect(res.outcome).toBe("wrong");
      if (res.outcome !== "wrong") return;
      expect(res.locked_now).toBe(false);
      state = { ...state, ...res.next };
      expect(state.failures).toBe(i);
    }
    const tenth = checkTotp(state, wrongCode(), NOW);
    expect(tenth.outcome).toBe("wrong");
    if (tenth.outcome !== "wrong") return;
    expect(tenth.locked_now).toBe(true);
    expect(tenth.next).toMatchObject({ failures: TOTP_LOCK_AFTER, locked_at: NOW });
    const locked = { ...state, ...tenth.next };
    expect(checkTotp(locked, code(T), NOW)).toEqual({ outcome: "locked" });
    // a locked state is not changed by further attempts: the caller writes nothing for `locked`
  });

  it("a success changes no failure count (review M3): the tenth wrong code still locks after it", () => {
    let state = fresh({ failures: TOTP_LOCK_AFTER - 1, failures_since: NOW - 1000 });
    const ok = checkTotp(state, code(T), NOW);
    expect(ok.outcome).toBe("accepted");
    if (ok.outcome !== "accepted") return;
    state = { ...state, ...ok.next };
    expect(state.failures).toBe(TOTP_LOCK_AFTER - 1);
    expect(state.failures_since).toBe(NOW - 1000);
    expect(state.locked_at).toBeNull();
    const wrong = checkTotp(state, wrongCode(), NOW);
    expect(wrong).toMatchObject({ outcome: "wrong", locked_now: true });
  });

  it("the count is a seven-day window: the first failure opens it, an older one restarts it at 1 (review M3)", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const first = checkTotp(fresh(), wrongCode(), NOW);
    expect(first).toMatchObject({
      outcome: "wrong",
      next: { failures: 1, failures_since: NOW, locked_at: null },
    });
    const state = fresh({ failures: 9, failures_since: NOW });
    // inside the window the count goes on (and locks at 10)
    expect(checkTotp(state, wrongCode(), NOW + 7 * DAY)).toMatchObject({
      outcome: "wrong",
      locked_now: true,
      next: { failures: 10, failures_since: NOW },
    });
    // older than seven days it restarts
    expect(checkTotp(state, wrongCode(), NOW + 7 * DAY + 1)).toMatchObject({
      outcome: "wrong",
      locked_now: false,
      next: { failures: 1, failures_since: NOW + 7 * DAY + 1, locked_at: null },
    });
  });
});

describe("the set-up window (contracts §121.3)", () => {
  it("accepts T-10 .. T+10 and refuses T-11 and T+11", () => {
    for (const d of [-10, -5, 0, 7, 10]) {
      expect(checkTotpSetup(RFC_SECRET, code(T + d), NOW).outcome, `T${d}`).toBe("accepted");
    }
    for (const d of [-11, 11]) {
      expect(checkTotpSetup(RFC_SECRET, code(T + d), NOW).outcome, `T${d}`).toBe("wrong");
    }
  });

  it("reports the step, the drift and clock_offset_s = (s - T) x 30", () => {
    expect(checkTotpSetup(RFC_SECRET, code(T + 4), NOW)).toEqual({
      outcome: "accepted",
      step: T + 4,
      drift_steps: 4,
      clock_offset_s: 120,
    });
    expect(checkTotpSetup(RFC_SECRET, code(T - 2), NOW)).toMatchObject({
      drift_steps: -2,
      clock_offset_s: -60,
    });
    expect(checkTotpSetup(RFC_SECRET, code(T), NOW)).toMatchObject({ clock_offset_s: 0 });
  });

  it("a code that is not six digits is invalid", () => {
    expect(checkTotpSetup(RFC_SECRET, "12", NOW)).toEqual({ outcome: "invalid" });
  });
});

describe("the authenticator link (contracts §121.3)", () => {
  it("is otpauth://totp/LineKeeper%20Up:<account> with SHA1, 6 digits and 30 seconds, no spaces", () => {
    const account = otpauthAccount("ann@plant.example", "Acme: Plant");
    expect(account).toBe("ann@plant.example (Acme  Plant)");
    const uri = otpauthUri("JBSWY3DPEHPK3PXP", account);
    expect(uri).toBe(
      "otpauth://totp/LineKeeper%20Up:ann%40plant.example%20(Acme%20%20Plant)?secret=JBSWY3DPEHPK3PXP&issuer=LineKeeper%20Up&algorithm=SHA1&digits=6&period=30",
    );
    expect(uri).not.toContain(" ");
  });

  it("the account is at most 100 characters before encoding", () => {
    expect(otpauthAccount("x".repeat(300), "Org").length).toBe(100);
  });
});

describe("recovery codes (contracts §121.4)", () => {
  it("a set is ten distinct codes of twelve characters of the alphabet", () => {
    const set = newRecoveryCodeSet();
    expect(set).toHaveLength(RECOVERY_CODES);
    expect(new Set(set).size).toBe(RECOVERY_CODES);
    for (const c of set) expect(c).toMatch(/^[A-Z2-7]{12}$/);
    expect(formatRecoveryCode(set[0] ?? "")).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
  });

  it("normalises lower case, spaces and dashes; anything else is null", () => {
    const c = newRecoveryCode();
    const shown = formatRecoveryCode(c);
    expect(normalizeRecoveryCode(shown)).toBe(c);
    expect(normalizeRecoveryCode(shown.toLowerCase())).toBe(c);
    expect(normalizeRecoveryCode(` ${shown.replace(/-/g, " ")} `)).toBe(c);
    expect(normalizeRecoveryCode(c.slice(1))).toBeNull();
    expect(normalizeRecoveryCode(`${c}A`)).toBeNull();
    expect(normalizeRecoveryCode(`${c.slice(0, 11)}1`)).toBeNull();
    expect(normalizeRecoveryCode(12345)).toBeNull();
    expect(normalizeRecoveryCode("A".repeat(500))).toBeNull();
  });

  it("the hash binds the person: the same code of another person hashes differently; the code never appears in its hash", () => {
    const c = newRecoveryCode();
    expect(recoveryCodeHash("p1", c)).toMatch(/^[0-9a-f]{64}$/);
    expect(recoveryCodeHash("p1", c)).not.toBe(recoveryCodeHash("p2", c));
    expect(recoveryCodeHash("p1", c)).not.toContain(c.toLowerCase());
  });

  it("the code characters are spread over the whole alphabet (one byte % 32: unbiased)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) for (const ch of newRecoveryCode()) seen.add(ch);
    expect(seen.size).toBe(32);
  });
});

describe("the half session's handle (contracts §121.5)", () => {
  it("is 43 url-safe characters and its hash is in a domain of its own", () => {
    const t = newFactorToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(factorTokenHash(t)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("factorRequired (contracts §121.2)", () => {
  const expected: Record<string, Record<string, boolean>> = {
    optional: { viewer: false, technician: false, manager: false, admin: false },
    admins: { viewer: false, technician: false, manager: false, admin: true },
    managers: { viewer: false, technician: false, manager: true, admin: true },
    everyone: { viewer: true, technician: true, manager: true, admin: true },
  };
  it("every policy against every role that may have a password", () => {
    for (const policy of SECOND_FACTOR_POLICIES) {
      for (const role of FACTOR_ROLES) {
        expect(factorRequired(policy, role), `${policy} x ${role}`).toBe(
          expected[policy]?.[role] ?? false,
        );
      }
    }
  });

  it("an operator and a person without a role are never asked", () => {
    for (const policy of SECOND_FACTOR_POLICIES) {
      expect(factorRequired(policy, "operator")).toBe(false);
      expect(factorRequired(policy, null)).toBe(false);
    }
  });
});
