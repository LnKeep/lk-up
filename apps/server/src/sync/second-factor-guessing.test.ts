// Contracts §121.5, §121.6 after the review of pass 1 (M2, M3): what guessing a code costs the
// guesser and what it costs the others. A shared address is not locked out by five typos; the
// wrong-code count is a seven-day window that a right TOTP code does not reset; the person is mailed
// when a half session that heard a wrong code ends without a right proof.

import { afterEach, describe, expect, it } from "vitest";
import { stepOf, TOTP_LOCK_AFTER, totpCode } from "./second-factor.ts";
import {
  auditAll,
  call,
  codeAt,
  enrolDirect,
  factorToken,
  freshCode,
  newDevice,
  own,
  releaseServers,
  type SfWorld,
  sessionFor,
  settleMail,
  sfWorld,
  signIn,
  sweepNotices,
  wrongCodeFor,
} from "./second-factor-testkit.ts";

afterEach(releaseServers);

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The wire field `then` of the lost-phone path (contracts §121.5), built from text so that no object literal names it. */
const onward = (value: string): Record<string, string> =>
  JSON.parse(`{"then":${JSON.stringify(value)}}`) as Record<string, string>;

const FAILED_SUBJECT = "A wrong sign-in code was entered on your LineKeeper Up account";

const failedMails = (w: SfWorld) => w.sent.filter((m) => m.subject === FAILED_SUBJECT);

/** The half session of a person who has a factor. */
async function halfSession(w: SfWorld, who: { email: string; password: string }, ip?: string) {
  const answer = await signIn(w, who, await newDevice(), ip ? { ip } : {});
  expect(answer.body.step).toBe("second_factor");
  return factorToken(answer);
}

describe("one shared address (contracts §121.5, review M2)", () => {
  it("five typos by five people (four of them signed in right after) block nobody: the fifth person's right code is 200, the sixth signs in", async () => {
    const w = await sfWorld();
    const NAT = "203.0.113.7";
    const people: Array<{ email: string; password: string; secret: string }> = [];
    for (let i = 0; i < 6; i++) {
      const p = await w.s.runtime.createPerson({
        name: `Tech ${i}`,
        role: "technician",
        email: `tech${i}@plant.example`,
      });
      if (!("person_id" in p)) throw new Error("person");
      await w.s.runtime.setPassword(p.person_id, `tech password ${i}`);
      const { secret } = enrolDirect(w, p.person_id);
      people.push({ email: `tech${i}@plant.example`, password: `tech password ${i}`, secret });
    }
    const at = (i: number) => people[i] as (typeof people)[number];
    for (let i = 0; i < 5; i++) {
      const p = at(i);
      w.s.clock.advance(30_000);
      const step = await signIn(w, p, await newDevice(), { ip: NAT });
      expect(step.status).toBe(200);
      const t = factorToken(step);
      const typo = await call(
        w,
        "POST",
        "/api/sign-in/factor",
        { factor_token: t, code: wrongCodeFor(w, p.secret) },
        { ip: NAT },
      );
      expect(typo.status).toBe(403);
      const ok = await call(
        w,
        "POST",
        "/api/sign-in/factor",
        { factor_token: t, code: codeAt(w, p.secret) },
        { ip: NAT },
      );
      expect(ok.status, `person ${i}`).toBe(200);
      expect(typeof ok.body.token).toBe("string");
    }
    // The sixth person, right password: the password step is open.
    const sixth = await signIn(w, at(5), await newDevice(), { ip: NAT });
    expect(sixth.status).toBe(200);
    expect(sixth.body.step).toBe("second_factor");
    // And so is the first person, who just signed in fine.
    const again = await signIn(w, at(0), await newDevice(), { ip: NAT });
    expect(again.status).toBe(200);
  });

  it("factor failures count under factor-ip:<address> — 20 per 5 minutes, factor routes only; the password step at that address stays open", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    const ip = "10.7.7.7";
    // 4 half sessions × 5 wrong recovery codes (they do not touch the person's TOTP lock)
    for (let k = 0; k < 4; k++) {
      const t = await halfSession(w, w.mona, ip);
      for (let i = 0; i < 5; i++) {
        const r = await call(
          w,
          "POST",
          "/api/sign-in/factor",
          { factor_token: t, recovery_code: "AAAAAAAAAAAA" },
          { ip },
        );
        expect(r.status).toBe(403);
      }
    }
    // the twenty-first answer from the address is 429 — whatever it carries
    const t = await halfSession(w, w.mona, ip);
    const blocked = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, recovery_code: "AAAAAAAAAAAA" },
      { ip },
    );
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({ error: "too_many_attempts" });
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    // the password step at the address was never blocked by them
    expect((await signIn(w, w.mona, await newDevice(), { ip })).status).toBe(200);
    // another address is untouched; the window ends 5 minutes after the first failure
    const other = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, recovery_code: "AAAAAAAAAAAA" },
      { ip: "10.7.7.8" },
    );
    expect(other.status).toBe(403);
    w.s.clock.advance(5 * MIN + 1000);
    const free = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: await halfSession(w, w.mona, ip), recovery_code: "AAAAAAAAAAAA" },
      { ip },
    );
    expect(free.status).toBe(403);
  });

  it("password failures never count under factor-ip: — wrong passwords from an address leave the factor step open", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const ip = "10.7.8.8";
    const t = await halfSession(w, w.mona, ip);
    for (let i = 0; i < 6; i++) {
      await signIn(w, w.mona, await newDevice(), { ip, password: "wrong wrong 1" });
    }
    const ok = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, code: freshCode(w, secret) },
      { ip },
    );
    expect(ok.status).toBe(200);
  });
});

describe("the wrong-code count is a seven-day window (contracts §121.6, review M3)", () => {
  /** Wrong codes over half sessions from fresh addresses; returns how many were answered. */
  async function wrongCodes(w: SfWorld, secret: string, n: number): Promise<void> {
    let left = n;
    let k = 0;
    while (left > 0) {
      const t = await halfSession(w, w.mona, `10.50.${k % 200}.1`);
      for (let i = 0; i < 5 && left > 0; i++, left--) {
        const r = await call(
          w,
          "POST",
          "/api/sign-in/factor",
          { factor_token: t, code: wrongCodeFor(w, secret) },
          { ip: `10.51.${k % 200}.1` },
        );
        expect(r.status).toBe(403);
      }
      k++;
    }
  }

  it("a right TOTP code does not reset the count: nine wrong, her own sign-in, the tenth locks", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const store = w.s.runtime.secondFactor;
    await wrongCodes(w, secret, 9);
    expect(store.row(w.mona.person_id)).toMatchObject({ failures: 9, locked_at: null });
    // her own right code, hours later
    w.s.clock.advance(3 * HOUR);
    const own1 = await halfSession(w, w.mona, "10.0.0.5");
    const ok = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: own1, code: freshCode(w, secret) },
      { ip: "10.0.0.5" },
    );
    expect(ok.status).toBe(200);
    expect(store.row(w.mona.person_id)).toMatchObject({ failures: 9, locked_at: null });
    // one more wrong code is the tenth
    await wrongCodes(w, secret, 1);
    expect(store.stateOf(w.mona.person_id)).toBe("locked");
    expect(auditAll(w, "second_factor_locked")).toHaveLength(1);
  });

  it("the count restarts when the first failure of the count is older than seven days; inside the seven days it goes on", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const store = w.s.runtime.secondFactor;
    const t0 = w.s.clock.now();
    await wrongCodes(w, secret, 9);
    expect(store.row(w.mona.person_id)).toMatchObject({ failures: 9, failures_since: t0 });
    // 6 days 23 hours later the tenth still locks
    w.s.clock.advance(7 * DAY - HOUR);
    await wrongCodes(w, secret, 1);
    expect(store.stateOf(w.mona.person_id)).toBe("locked");
    // a second person on the same server: 8 days, the count is 1 again
    const w2 = await sfWorld();
    const s2 = enrolDirect(w2, w2.mona.person_id);
    await wrongCodes(w2, s2.secret, 9);
    w2.s.clock.advance(7 * DAY + 1000);
    await wrongCodes(w2, s2.secret, 1);
    expect(w2.s.runtime.secondFactor.row(w2.mona.person_id)).toMatchObject({
      failures: 1,
      failures_since: w2.s.clock.now(),
      locked_at: null,
    });
  });

  it("an honest person who mistypes once every three days is never locked", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    for (let k = 0; k < 30; k++) {
      await wrongCodes(w, secret, 1);
      w.s.clock.advance(3 * DAY);
    }
    expect(w.s.runtime.secondFactor.stateOf(w.mona.person_id)).toBe("on");
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.failures ?? 99).toBeLessThanOrEqual(3);
  });

  it("a recovery-code success resets the count and the window, and releases a lock", async () => {
    const w = await sfWorld();
    const { secret, codes } = enrolDirect(w, w.mona.person_id);
    const store = w.s.runtime.secondFactor;
    await wrongCodes(w, secret, 6);
    const t = await halfSession(w, w.mona, "10.0.0.9");
    const ok = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, recovery_code: codes[0] },
      { ip: "10.0.0.9" },
    );
    expect(ok.status).toBe(200);
    expect(store.row(w.mona.person_id)).toMatchObject({
      failures: 0,
      failures_since: null,
      locked_at: null,
    });
  });

  it("an administrator's reset and the CLI's start the count from nothing (the row is gone)", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    await wrongCodes(w, secret, 4);
    w.s.runtime.secondFactor.removeAll(w.mona.person_id);
    const again = enrolDirect(w, w.mona.person_id);
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)).toMatchObject({
      failures: 0,
      failures_since: null,
    });
    expect(again.secret).not.toBe(secret);
  });
});

describe("silent guessing is told to the person (contracts §121.6, review M3)", () => {
  it("round 1 (nine wrong codes, then her own sign-in) mails factor_failed once; round 2 locks TOTP and mails the lock", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    let guess = 0;
    const wrongRound = async (round: number): Promise<void> => {
      for (let k = 0; k < 2; k++) {
        const t = await halfSession(w, w.mona, `198.51.100.${round * 2 + k}`);
        const n = k === 0 ? 5 : 4;
        for (let i = 0; i < n; i++) {
          const t0 = stepOf(w.s.clock.now());
          const around = [-1, 0, 1].map((d) => totpCode(secret, t0 + d));
          let code: string;
          do {
            code = String(guess++ % 1_000_000).padStart(6, "0");
          } while (around.includes(code));
          await call(
            w,
            "POST",
            "/api/sign-in/factor",
            { factor_token: t, code },
            { ip: `192.0.2.${round * 2 + k}` },
          );
        }
      }
    };
    await wrongRound(0);
    // the second half session is left to expire; the sweep finds both
    w.s.clock.advance(6 * MIN);
    await sweepNotices(w);
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)).toMatchObject({
      failures: 9,
      locked_at: null,
    });
    expect(failedMails(w)).toHaveLength(1);
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(1);
    // her own sign-in a few hours later
    w.s.clock.advance(3 * HOUR);
    const own1 = await halfSession(w, w.mona, "10.0.0.5");
    const ok = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: own1, code: freshCode(w, secret) },
      { ip: "10.0.0.5" },
    );
    expect(ok.status).toBe(200);
    // round 2: the first wrong code is the tenth
    await wrongRound(1);
    w.s.clock.advance(6 * MIN);
    await sweepNotices(w);
    await settleMail(w);
    expect(w.s.runtime.secondFactor.stateOf(w.mona.person_id)).toBe("locked");
    expect(auditAll(w, "second_factor_locked")).toHaveLength(1);
    expect(w.sent.some((m) => /blocked/i.test(m.subject))).toBe(true);
    // still one factor_failed mail: at most one per person per 24 hours
    expect(failedMails(w)).toHaveLength(1);
  });

  it("a typo followed by the right code in the same half session mails nothing, whenever the sweep runs", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const t = await halfSession(w, w.mona, "10.1.0.1");
    await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, code: wrongCodeFor(w, secret) },
      { ip: "10.1.0.1" },
    );
    const ok = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, code: freshCode(w, secret) },
      { ip: "10.1.0.1" },
    );
    expect(ok.status).toBe(200);
    await sweepNotices(w);
    w.s.clock.advance(HOUR);
    await sweepNotices(w);
    expect(failedMails(w)).toHaveLength(0);
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(0);
  });

  it("a half session abandoned after a wrong code is mailed when it expires, in the person's language, once per 24 hours", async () => {
    const w = await sfWorld();
    await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: w.mona.person_id,
        kind: "update",
        payload: { locale: "es", updated_at: w.s.clock.now() },
      },
    ]);
    const { secret } = enrolDirect(w, w.mona.person_id);
    const t = await halfSession(w, w.mona, "10.1.0.2");
    const wrongAt = w.s.clock.now();
    await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, code: wrongCodeFor(w, secret) },
      { ip: "10.1.0.3" },
    );
    // not yet: the half session is alive and may still be answered
    await sweepNotices(w);
    expect(w.sent.filter((m) => m.to === w.mona.email && /código/i.test(m.subject))).toHaveLength(
      0,
    );
    // five minutes on it has expired: a few minutes late at most (the sweep runs every minute)
    w.s.clock.advance(5 * MIN + 1000);
    await sweepNotices(w);
    const mails = w.sent.filter((m) => m.to === w.mona.email && /incorrecto/i.test(m.subject));
    expect(mails).toHaveLength(1);
    const text = mails[0]?.text ?? "";
    expect(text).toContain(
      "alguien ingresó su contraseña y luego un código de inicio de sesión incorrecto",
    );
    expect(text).toContain("10.1.0.3");
    expect(text).toContain(new Date(wrongAt).toISOString().slice(0, 16).replace("T", " "));
    expect(text).toContain("cambie su contraseña");
    const audit = auditAll(w, "second_factor_failed_notice");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.who).toBe(w.mona.person_id);
    expect(JSON.stringify(audit[0]?.detail)).not.toContain(secret);
    // a second abandoned half session an hour later: no second mail; a day later: again
    w.s.clock.advance(HOUR);
    const t2 = await halfSession(w, w.mona, "10.1.0.2");
    await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t2, code: wrongCodeFor(w, secret) },
      { ip: "10.1.0.4" },
    );
    w.s.clock.advance(6 * MIN);
    await sweepNotices(w);
    expect(w.sent.filter((m) => /incorrecto/i.test(m.subject))).toHaveLength(1);
    w.s.clock.advance(DAY);
    const t3 = await halfSession(w, w.mona, "10.1.0.2");
    await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t3, code: wrongCodeFor(w, secret) },
      { ip: "10.1.0.5" },
    );
    w.s.clock.advance(6 * MIN);
    await sweepNotices(w);
    expect(w.sent.filter((m) => /incorrecto/i.test(m.subject))).toHaveLength(2);
  });

  it("when its answers are used up the mail goes at once, without waiting for the sweep; a wrong recovery code counts like a wrong code", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    const t = await halfSession(w, w.mona, "10.1.1.1");
    for (let i = 0; i < 5; i++) {
      await call(
        w,
        "POST",
        "/api/sign-in/factor",
        { factor_token: t, recovery_code: "BBBBBBBBBBBB" },
        { ip: "10.1.1.2" },
      );
      await settleMail(w);
      expect(failedMails(w)).toHaveLength(i === 4 ? 1 : 0);
    }
    const text = failedMails(w)[0]?.text ?? "";
    expect(text).toContain("someone entered your password and then a wrong sign-in code on");
    expect(text).toContain("from address 10.1.1.2");
    expect(text).toContain("If this was not you, change your password now.");
    expect(text).not.toContain("BBBBBBBBBBBB");
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(1);
  });

  it("wrong codes on the account routes (a session is present) send no such mail; nor does the lost-phone path that proved with a recovery code", async () => {
    const w = await sfWorld();
    const tok = await sessionFor(w, w.mona);
    const { secret, codes } = enrolDirect(w, w.mona.person_id);
    for (let i = 0; i < 4; i++) {
      const r = await own(w, tok, "POST", "/totp", {
        password: w.mona.password,
        code: wrongCodeFor(w, secret),
      });
      expect(r.status).toBe(403);
    }
    // the lost-phone path: a wrong TOTP code, then a recovery code and «set up a new phone», abandoned
    const t = await halfSession(w, w.mona, "10.1.2.1");
    await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, code: wrongCodeFor(w, secret) },
      { ip: "10.1.2.1" },
    );
    const lost = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, recovery_code: codes[0], ...onward("replace") },
      { ip: "10.1.2.1" },
    );
    expect(lost.status).toBe(200);
    w.s.clock.advance(20 * MIN);
    await sweepNotices(w);
    await settleMail(w);
    expect(failedMails(w)).toHaveLength(0);
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(0);
  });

  it("a half session with a wrong code that a password change ends is still told, once per 24 hours; one with no wrong code is deleted and tells nothing (review2 N2)", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const t = await halfSession(w, w.mona, "10.1.3.1");
    await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, code: wrongCodeFor(w, secret) },
      { ip: "10.1.3.1" },
    );
    const quiet = await halfSession(w, w.mona, "10.1.3.2");
    await w.s.runtime.setPassword(w.mona.person_id, "a new password 1");
    // the one with the wrong code is ended, not deleted; the quiet one is gone
    const rows = w.s.runtime.db.all<{ wrong_at: number | null; expires_at: number }>(
      "SELECT wrong_at, expires_at FROM sign_in_challenge WHERE person_id = $p",
      { p: w.mona.person_id },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.wrong_at).not.toBeNull();
    expect(rows[0]?.expires_at).toBeLessThanOrEqual(w.s.clock.now());
    // neither can be answered any more
    for (const token of [t, quiet]) {
      const late = await call(
        w,
        "POST",
        "/api/sign-in/factor",
        { factor_token: token, code: freshCode(w, secret) },
        { ip: "10.1.3.3" },
      );
      expect(late.status).toBe(401);
      expect(late.body.error).toBe("factor_expired");
    }
    w.s.clock.advance(10 * MIN);
    await sweepNotices(w);
    expect(failedMails(w)).toHaveLength(1);
    expect(failedMails(w)[0]?.text).toContain("10.1.3.1");
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(1);
    // a second change in the same day tells nobody again (the one-per-24-hours cap)
    const fresh = await signIn(
      w,
      { email: w.mona.email, password: "a new password 1" },
      await newDevice(),
      { ip: "10.1.3.4" },
    );
    expect(fresh.body.step).toBe("second_factor");
    await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: factorToken(fresh), code: wrongCodeFor(w, secret) },
      { ip: "10.1.3.5" },
    );
    await w.s.runtime.setPassword(w.mona.person_id, "a newer password 1");
    w.s.clock.advance(10 * MIN);
    await sweepNotices(w);
    expect(failedMails(w)).toHaveLength(1);
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(1);
  });

  it("a locked factor's refusals are not wrong codes: they open no notice", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    w.s.runtime.db.run(
      "UPDATE second_factor SET failures = 10, locked_at = $now WHERE person_id = $p",
      { now: w.s.clock.now(), p: w.mona.person_id },
    );
    const t = await halfSession(w, w.mona, "10.1.4.1");
    const r = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: t, code: freshCode(w, secret) },
      { ip: "10.1.4.1" },
    );
    expect(r.body.error).toBe("factor_locked");
    w.s.clock.advance(10 * MIN);
    await sweepNotices(w);
    expect(failedMails(w)).toHaveLength(0);
    expect(TOTP_LOCK_AFTER).toBe(10);
  });
});

describe("a half session that heard a wrong code is ended, not deleted (contracts §121.5, §121.6, review2 N2)", () => {
  const wrongCodes = async (w: SfWorld, secret: string, ip: string, n: number) => {
    const t = await halfSession(w, w.mona, ip);
    for (let i = 0; i < n; i++) {
      const r = await call(
        w,
        "POST",
        "/api/sign-in/factor",
        { factor_token: t, code: wrongCodeFor(w, secret) },
        { ip },
      );
      expect(r.status).toBe(403);
    }
    return t;
  };

  it("wrong codes in a half session pushed out by five newer ones are told: nine guesses in three rounds, one notice", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const pushed: string[] = [];
    for (let round = 0; round < 3; round++) {
      const ip = `198.51.100.${round + 1}`;
      pushed.push(await wrongCodes(w, secret, ip, 3));
      // five more half sessions, nothing answered: the one with the wrong codes is pushed out
      for (let k = 0; k < 5; k++) await halfSession(w, w.mona, ip);
      const open = w.s.runtime.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sign_in_challenge WHERE person_id = $p AND used_at IS NULL AND expires_at > $now",
        { p: w.mona.person_id, now: w.s.clock.now() },
      );
      expect(open?.n).toBe(5);
      w.s.clock.advance(1000);
    }
    // an ended half session answers nothing, even with the right code
    const late = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: pushed[0], code: freshCode(w, secret) },
      { ip: "198.51.100.1" },
    );
    expect(late.status).toBe(401);
    expect(late.body.error).toBe("factor_expired");
    w.s.clock.advance(10 * MIN);
    await sweepNotices(w);
    const row = w.s.runtime.secondFactor.row(w.mona.person_id);
    expect(row?.failures).toBe(9);
    expect(row?.locked_at).toBeNull();
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(1);
    expect(failedMails(w)).toHaveLength(1);
    // the first wrong code of the first round is the one told
    expect(failedMails(w)[0]?.text).toContain("198.51.100.1");
  });

  it("a pushed-out half session with no wrong code is deleted, as before; the open count stays five", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    for (let k = 0; k < 8; k++) await halfSession(w, w.mona, "198.51.100.20");
    const all = w.s.runtime.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sign_in_challenge WHERE person_id = $p",
      { p: w.mona.person_id },
    );
    expect(all?.n).toBe(5);
    w.s.clock.advance(10 * MIN);
    await sweepNotices(w);
    expect(failedMails(w)).toHaveLength(0);
  });

  it("the control: the same three wrong codes with no push-out are told once", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    await wrongCodes(w, secret, "198.51.100.30", 3);
    w.s.clock.advance(10 * MIN);
    await sweepNotices(w);
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(1);
    expect(failedMails(w)).toHaveLength(1);
  });
});

describe("a server that was down for more than a day still tells (contracts §121.6, review2 N9)", () => {
  /** A half session that heard two wrong codes and is left; the server then does not run for two days. */
  async function abandoned() {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const t = await halfSession(w, w.mona, "203.0.113.50");
    for (let i = 0; i < 2; i++) {
      await call(
        w,
        "POST",
        "/api/sign-in/factor",
        { factor_token: t, code: wrongCodeFor(w, secret) },
        { ip: "203.0.113.50" },
      );
    }
    w.s.clock.advance(2 * DAY);
    return { w, secret };
  }

  it("the first sweep after the stop selects the half sessions to tell before it prunes the old ones", async () => {
    const { w } = await abandoned();
    await sweepNotices(w);
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(1);
    expect(failedMails(w)).toHaveLength(1);
    expect(failedMails(w)[0]?.text).toContain("203.0.113.50");
    // told once: the row is then pruned, and a second sweep tells nothing
    await sweepNotices(w);
    expect(failedMails(w)).toHaveLength(1);
    const left = w.s.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sign_in_challenge");
    expect(left?.n).toBe(0);
  });

  it("a sign-in in the minute before that sweep does not prune the half session unheard", async () => {
    const { w } = await abandoned();
    const h = await signIn(w, w.mona, await newDevice(), { ip: "203.0.113.51" });
    expect(h.body.step).toBe("second_factor");
    await sweepNotices(w);
    expect(auditAll(w, "second_factor_failed_notice")).toHaveLength(1);
    expect(failedMails(w)).toHaveLength(1);
  });
});
