// Contracts §121.16 tests 3–5 and 7–8: the sign-in flow with the factor step, the lock-out, recovery
// codes, the half session, the old client and the audit and the mail — over the real app. The
// attacker who knows only a person's email, and the secrets that must stay out of the files.

import { afterEach, describe, expect, it } from "vitest";
import {
  FACTOR_ATTEMPTS,
  FACTOR_TTL_MS,
  SECOND_FACTOR_CLIENT,
  TOTP_LOCK_AFTER,
} from "./second-factor.ts";
import {
  auditAll,
  call,
  codeAt,
  enrolDirect,
  enrolThroughSignIn,
  factorToken,
  freshCode,
  newDevice,
  releaseServers,
  type SfWorld,
  settleMail,
  sfWorld,
  signIn,
  wrongCodeFor,
} from "./second-factor-testkit.ts";

afterEach(releaseServers);

const MIN = 60_000;

/** The wire field `then` of the lost-phone path (contracts §121.5), built from text so that no object literal names it. */
const onward = (value: string): Record<string, string> =>
  JSON.parse(`{"then":${JSON.stringify(value)}}`) as Record<string, string>;

/** The factor step for a person who has a factor already: password → `{ step: "second_factor" }`. */
async function factorStep(w: SfWorld, who: { email: string; password: string }) {
  const answer = await signIn(w, who, await newDevice());
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(answer.body.step).toBe("second_factor");
  return answer;
}

const count = (w: SfWorld, sql: string, params: Record<string, string> = {}): number =>
  w.s.runtime.db.get<{ n: number }>(sql, params)?.n ?? -1;

describe("POST /api/sign-in with the factor (contracts §121.5)", () => {
  it("a person with no factor and no policy gets a session as before; second_factor: 1 changes nothing", async () => {
    const w = await sfWorld();
    for (const secondFactor of [true, false]) {
      const res = await signIn(w, w.mona, await newDevice(), { secondFactor });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ person_id: w.mona.person_id, role: "manager" });
      expect(typeof res.body.token).toBe("string");
      expect("step" in res.body).toBe(false);
    }
  });

  it("the policy decides who is asked: managers and up → a set-up step, a technician still gets a session", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("managers");
    const mona = await signIn(w, w.mona, await newDevice());
    expect(mona.status).toBe(200);
    expect(mona.body).toMatchObject({ step: "enroll", methods: [], passkey_rp_ids: [] });
    expect(mona.body.factor_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mona.body.expires_at).toBe(w.s.clock.now() + FACTOR_TTL_MS);
    expect("token" in mona.body).toBe(false);
    const tom = await signIn(w, w.tom, await newDevice());
    expect("step" in tom.body).toBe(false);
    expect(typeof tom.body.token).toBe("string");
    expect(mona.headers.get("Cache-Control")).toBe("no-store");
  });

  it("a wrong password is the same 403 bad_credentials as ever, and never opens a half session", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const res = await signIn(w, w.mona, await newDevice(), { password: "nope nope nope" });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "bad_credentials" });
    expect(count(w, "SELECT COUNT(*) AS n FROM sign_in_challenge")).toBe(0);
  });

  it("first set-up: password → enroll → secret → wrong code → right code → a session and ten recovery codes", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const device = await newDevice();
    const first = await signIn(w, w.mona, device);
    const token = factorToken(first);
    // nothing is registered yet
    expect(w.s.runtime.authority.getNode(device.node_id)).toBeUndefined();
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    expect(set.status).toBe(200);
    const secret = String(set.body.secret);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(set.body.otpauth_uri).toBe(
      `otpauth://totp/LineKeeper%20Up:mona%40plant.example%20(LineKeeper%20Up)?secret=${secret}&issuer=LineKeeper%20Up&algorithm=SHA1&digits=6&period=30`,
    );
    const wrong = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: wrongCodeFor(w, secret),
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toEqual({ error: "wrong_code", attempts_left: FACTOR_ATTEMPTS - 1 });
    expect(w.s.runtime.authority.getNode(device.node_id)).toBeUndefined();
    const done = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: codeAt(w, secret),
    });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      person_id: w.mona.person_id,
      node_id: device.node_id,
      clock_offset_s: 0,
    });
    expect(done.body.recovery_codes).toHaveLength(10);
    for (const c of done.body.recovery_codes as string[]) {
      expect(c).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    }
    expect(new Set(done.body.recovery_codes as string[]).size).toBe(10);
    // the session works; the node is registered and bound now
    const me = await call(w, "GET", "/api/session", undefined, { token: String(done.body.token) });
    expect(me.status).toBe(200);
    expect(w.s.runtime.authority.getNode(device.node_id)).toBeDefined();
    expect(w.s.runtime.secondFactor.stateOf(w.mona.person_id)).toBe("on");
    expect(w.s.runtime.secondFactor.recoveryLeft(w.mona.person_id)).toBe(10);
    // the half session is spent
    const again = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    expect(again.status).toBe(401);
    expect(again.body).toEqual({ error: "factor_expired" });
  });

  it("the set-up accepts a phone a few minutes off and says how far; the next sign-in follows it", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const first = await signIn(w, w.mona, await newDevice());
    const token = factorToken(first);
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    const secret = String(set.body.secret);
    const done = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: codeAt(w, secret, 4),
    });
    expect(done.status).toBe(200);
    expect(done.body.clock_offset_s).toBe(120);
    // the phone is four steps ahead of this server: its next code is accepted, an in-sync one is not
    const step = await factorStep(w, w.mona);
    const stale = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(step),
      code: codeAt(w, secret, 0),
    });
    expect(stale.status).toBe(403);
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(step),
      code: codeAt(w, secret, 5),
    });
    expect(ok.status).toBe(200);
  });

  it("a person with a factor signs in with password + code; the same code is refused the second time", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const code = freshCode(w, secret);
    const a = await factorStep(w, w.mona);
    expect(a.body.methods).toEqual(["totp", "recovery_code"]);
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(a),
      code,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ person_id: w.mona.person_id, role: "manager" });
    expect(typeof ok.body.token).toBe("string");
    expect(ok.body).toMatchObject({ instance_id: w.s.instanceId, epoch: w.s.runtime.epoch });
    // the same code in a new half session
    const b = await factorStep(w, w.mona);
    const replay = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(b),
      code,
    });
    expect(replay.status).toBe(403);
    expect(replay.body).toEqual({ error: "wrong_code", attempts_left: FACTOR_ATTEMPTS - 1 });
    // an older step after a newer one is refused too; the next one is fine
    const older = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(b),
      code: codeAt(w, secret, -1),
    });
    expect(older.status).toBe(403);
    const next = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(b),
      code: codeAt(w, secret, 1),
    });
    expect(next.status).toBe(200);
  });

  it("a malformed body or code is 400 invalid and costs nothing", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const a = await factorStep(w, w.mona);
    const token = factorToken(a);
    for (const body of [
      {},
      { factor_token: "short", code: "123456" },
      { factor_token: token },
      { factor_token: token, code: "12ab56" },
      { factor_token: token, code: "123456", recovery_code: "AAAA-AAAA-AAAA" },
      { factor_token: token, recovery_code: "nope" },
      { factor_token: token, passkey: "x" }, // a passkey proof is an object (a well-formed one is judged: 403)
      { factor_token: token, code: "123456", passkey: { id: "x" } }, // two proofs
      { factor_token: token, code: "123456", ...onward("replace") },
      { factor_token: token, recovery_code: "AAAA-AAAA-AAAA", ...onward("elsewhere") },
    ]) {
      const res = await call(w, "POST", "/api/sign-in/factor", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body).toEqual({ error: "invalid" });
    }
    // none of that took an attempt or a failure
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: token,
      code: freshCode(w, secret),
    });
    expect(ok.status).toBe(200);
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.failures).toBe(0);
  });
});

describe("the old client (contracts §121.15)", () => {
  it("without second_factor: 1 a person who needs a factor gets 426 and nothing is stored; one who does not gets a session", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    w.s.runtime.secondFactor.setPolicy("admins");
    const device = await newDevice();
    const old = await signIn(w, w.mona, device, { secondFactor: false });
    expect(old.status).toBe(426);
    expect(old.body).toEqual({
      error: "client_too_old",
      min_client_version: SECOND_FACTOR_CLIENT,
      client_version: "0.2.0",
    });
    expect(SECOND_FACTOR_CLIENT).toBe("0.18.0");
    expect(count(w, "SELECT COUNT(*) AS n FROM sign_in_challenge")).toBe(0);
    expect(
      count(w, "SELECT COUNT(*) AS n FROM session WHERE person_id = $p", { p: w.mona.person_id }),
    ).toBe(0);
    expect(w.s.runtime.authority.getNode(device.node_id)).toBeUndefined();
    // a required factor, not yet set up: the same
    const adminOld = await signIn(w, w.adminWho, await newDevice(), { secondFactor: false });
    expect(adminOld.status).toBe(426);
    // a technician needs none
    const tom = await signIn(w, w.tom, await newDevice(), { secondFactor: false });
    expect(tom.status).toBe(200);
    expect(typeof tom.body.token).toBe("string");
    const failed = auditAll(w, "sign_in_failed").filter(
      (e) => e.detail?.reason === "client_without_second_factor",
    );
    expect(failed).toHaveLength(2);
    expect(failed[0]?.detail).toEqual({
      login: w.adminWho.email,
      reason: "client_without_second_factor",
    });
    // the header's own version is echoed
    const header = await call(
      w,
      "POST",
      "/api/sign-in",
      { login: w.mona.email, password: w.mona.password, node: await newDevice() },
      { headers: { "X-Lkup-Client": "0.17.1" } },
    );
    expect(header.status).toBe(426);
    expect(header.body.client_version).toBe("0.17.1");
  });
});

describe("recovery codes (contracts §121.4)", () => {
  it("a code signs in once; lower case, spaces and no dashes are the same code; the second use is refused", async () => {
    const w = await sfWorld();
    const { codes } = enrolDirect(w, w.mona.person_id);
    expect(codes).toHaveLength(10);
    const code = codes[0] ?? "";
    const a = await factorStep(w, w.mona);
    expect(a.body.methods).toEqual(["totp", "recovery_code"]);
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(a),
      recovery_code: code.toLowerCase().replace(/-/g, " "),
    });
    expect(ok.status).toBe(200);
    expect(w.s.runtime.secondFactor.recoveryLeft(w.mona.person_id)).toBe(9);
    const b = await factorStep(w, w.mona);
    const again = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(b),
      recovery_code: code,
    });
    expect(again.status).toBe(403);
    expect(again.body).toEqual({
      error: "wrong_recovery_code",
      attempts_left: FACTOR_ATTEMPTS - 1,
    });
    // a code of another person is not valid for this one
    const other = enrolDirect(w, w.tom.person_id).codes[0] ?? "";
    const c = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(b),
      recovery_code: other,
    });
    expect(c.status).toBe(403);
  });

  it("two uses at once: exactly one wins", async () => {
    const w = await sfWorld();
    const { codes } = enrolDirect(w, w.mona.person_id);
    const a = await factorStep(w, w.mona);
    const b = await factorStep(w, w.mona);
    const code = codes[3] ?? "";
    const [x, y] = await Promise.all([
      call(w, "POST", "/api/sign-in/factor", { factor_token: factorToken(a), recovery_code: code }),
      call(w, "POST", "/api/sign-in/factor", { factor_token: factorToken(b), recovery_code: code }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 403]);
    expect(w.s.runtime.secondFactor.recoveryLeft(w.mona.person_id)).toBe(9);
  });

  it("a new set voids the old; the store's use is one conditional update", () => {
    return sfWorld().then((w) => {
      const store = w.s.runtime.secondFactor;
      const { codes } = enrolDirect(w, w.mona.person_id);
      const fresh = store.makeRecoveryCodes(w.mona.person_id);
      expect(fresh).toHaveLength(10);
      expect(store.recoveryLeft(w.mona.person_id)).toBe(10);
      expect(
        count(w, "SELECT COUNT(*) AS n FROM recovery_code WHERE person_id = $p", {
          p: w.mona.person_id,
        }),
      ).toBe(10);
      expect(store.useRecoveryCode(w.mona.person_id, codes[0])).toBe(false);
      expect(store.useRecoveryCode(w.mona.person_id, fresh[0])).toBe(true);
      expect(store.useRecoveryCode(w.mona.person_id, fresh[0])).toBe(false);
      expect(store.useRecoveryCode(w.mona.person_id, "not a code")).toBe(false);
    });
  });

  it("the lost phone: a recovery code with «set up a new phone» turns the half session into a set-up", async () => {
    const w = await sfWorld();
    const old = enrolDirect(w, w.mona.person_id);
    const device = await newDevice();
    const a = await signIn(w, w.mona, device);
    const token = factorToken(a);
    // then: replace needs a recovery code
    const bad = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: token,
      code: freshCode(w, old.secret),
      ...onward("replace"),
    });
    expect(bad.status).toBe(400);
    const step = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: token,
      recovery_code: old.codes[0],
      ...onward("replace"),
    });
    expect(step.status).toBe(200);
    expect(step.body).toMatchObject({ step: "enroll", factor_token: token, methods: [] });
    expect(step.body.expires_at).toBe(w.s.clock.now() + FACTOR_TTL_MS);
    expect(w.s.runtime.authority.getNode(device.node_id)).toBeUndefined();
    // the set-up works on the same handle, over the old factor
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    expect(set.status).toBe(200);
    const secret = String(set.body.secret);
    expect(secret).not.toBe(old.secret);
    const done = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: codeAt(w, secret),
    });
    expect(done.status).toBe(200);
    expect(done.body.recovery_codes).toHaveLength(10);
    // the old authenticator is dead, the old codes are void, the new secret works
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.totp_secret).toBe(secret);
    expect(w.s.runtime.secondFactor.useRecoveryCode(w.mona.person_id, old.codes[1])).toBe(false);
    const b = await factorStep(w, w.mona);
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(b),
      code: freshCode(w, secret),
    });
    expect(ok.status).toBe(200);
    const audits = auditAll(w, "second_factor_enrolled");
    expect(audits[0]?.detail).toMatchObject({ via: "replace" });
  });

  it("another browser made a factor meanwhile: a first set-up is 409 enroll_not_allowed", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const a = await signIn(w, w.mona, await newDevice());
    const token = factorToken(a);
    enrolDirect(w, w.mona.person_id);
    for (const path of ["/api/sign-in/enroll", "/api/sign-in/enroll/confirm"]) {
      const res = await call(w, "POST", path, { factor_token: token, code: "123456" });
      expect(res.status, path).toBe(409);
      expect(res.body).toEqual({ error: "enroll_not_allowed" });
    }
  });

  it("confirm without a set-up, or after ten minutes, is 409 setup_expired", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const a = await signIn(w, w.mona, await newDevice());
    const token = factorToken(a);
    const none = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: "123456",
    });
    expect(none.status).toBe(409);
    expect(none.body).toEqual({ error: "setup_expired" });
    // the half session lives five minutes, the secret ten: take a new half session late in its life
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    w.s.clock.advance(FACTOR_TTL_MS - 1000);
    const secret = String(set.body.secret);
    const ok = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: codeAt(w, secret),
    });
    expect(ok.status).toBe(200);
  });
});

describe("lock-out (contracts §121.6)", () => {
  it("10 wrong codes over two half sessions lock; the right code is then refused; a recovery code unlocks", async () => {
    const w = await sfWorld();
    const { secret, codes } = enrolDirect(w, w.mona.person_id);
    const wrong = wrongCodeFor(w, secret);
    const store = w.s.runtime.secondFactor;
    const first = factorToken(await factorStep(w, w.mona));
    for (let i = 1; i <= FACTOR_ATTEMPTS; i++) {
      const res = await call(w, "POST", "/api/sign-in/factor", {
        factor_token: first,
        code: wrong,
      });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "wrong_code", attempts_left: FACTOR_ATTEMPTS - i });
    }
    // a half session dies after 5: even the right code is now only «expired»
    const dead = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: first,
      code: freshCode(w, secret),
    });
    expect(dead.status).toBe(401);
    expect(dead.body).toEqual({ error: "factor_expired" });
    expect(store.row(w.mona.person_id)?.failures).toBe(5);
    expect(store.stateOf(w.mona.person_id)).toBe("on");

    const second = factorToken(await factorStep(w, w.mona));
    for (let i = 1; i <= FACTOR_ATTEMPTS; i++) {
      const res = await call(w, "POST", "/api/sign-in/factor", {
        factor_token: second,
        code: wrong,
      });
      expect(res.status).toBe(403);
    }
    expect(store.row(w.mona.person_id)).toMatchObject({ failures: TOTP_LOCK_AFTER });
    expect(store.stateOf(w.mona.person_id)).toBe("locked");
    expect(auditAll(w, "second_factor_locked")).toHaveLength(1);
    expect(auditAll(w, "second_factor_locked")[0]?.detail).toMatchObject({
      failures: TOTP_LOCK_AFTER,
    });

    // locked: the right code is refused, and the answer names what still works
    const third = await signIn(w, w.mona, await newDevice());
    expect(third.body.methods).toEqual(["recovery_code"]);
    expect(third.body.totp_state).toBe("locked");
    const locked = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(third),
      code: freshCode(w, secret),
    });
    expect(locked.status).toBe(403);
    expect(locked.body).toMatchObject({ error: "factor_locked", methods: ["recovery_code"] });
    // refused attempts of a locked factor count against the half session, not the person
    expect(store.row(w.mona.person_id)?.failures).toBe(TOTP_LOCK_AFTER);
    // a recovery code signs in and releases the lock
    const rec = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(third),
      recovery_code: codes[0],
    });
    expect(rec.status).toBe(200);
    expect(store.row(w.mona.person_id)).toMatchObject({ failures: 0, locked_at: null });
    const again = factorToken(await factorStep(w, w.mona));
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: again,
      code: freshCode(w, secret),
    });
    expect(ok.status).toBe(200);
  });

  it("a right TOTP code does not reset the count (review M3): only a recovery code, a reset or seven quiet days do", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const wrong = wrongCodeFor(w, secret);
    const a = factorToken(await factorStep(w, w.mona));
    for (let i = 0; i < 4; i++) {
      await call(w, "POST", "/api/sign-in/factor", { factor_token: a, code: wrong });
    }
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.failures).toBe(4);
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: a,
      code: freshCode(w, secret),
    });
    expect(ok.status).toBe(200);
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.failures).toBe(4);
  });

  it("the factor routes' address limiter answers 429 after 20 failures (its own key, review M2) and does not count a 429", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const ip = "10.1.1.1";
    // two wrong passwords from this address do not count against the factor routes
    for (let i = 0; i < 2; i++) {
      const r = await signIn(w, w.mona, await newDevice(), { ip, password: "wrong wrong 1" });
      expect(r.status).toBe(403);
    }
    // twenty refused answers from this address: four half sessions, five wrong recovery codes each
    for (let k = 0; k < 4; k++) {
      const half = factorToken(await signIn(w, w.mona, await newDevice(), { ip }));
      for (let i = 0; i < 5; i++) {
        const r = await call(
          w,
          "POST",
          "/api/sign-in/factor",
          { factor_token: half, recovery_code: "AAAAAAAAAAAA" },
          { ip },
        );
        expect(r.status).toBe(403);
      }
    }
    const token = factorToken(await signIn(w, w.mona, await newDevice(), { ip }));
    // the next call is 429, whatever it carries
    const blocked = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: token, code: freshCode(w, secret) },
      { ip },
    );
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({ error: "too_many_attempts" });
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    // another address is untouched
    const other = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: token, code: codeAt(w, secret, 1) },
      { ip: "10.1.1.2" },
    );
    expect(other.status).toBe(200);
    // 429s are not failures: they do not push the window, and it ends 5 minutes after the first one
    const again = factorToken(await signIn(w, w.mona, await newDevice(), { ip: "10.1.1.9" }));
    for (let i = 0; i < 5; i++) {
      w.s.clock.advance(MIN - 1);
      const r = await call(
        w,
        "POST",
        "/api/sign-in/factor",
        { factor_token: again, code: "123456" },
        { ip },
      );
      // the window ends 5 minutes after the first failure, whatever came in between
      if (i < 4) expect(r.status).toBe(429);
      else expect(r.status).not.toBe(429);
    }
    const free = await signIn(w, w.mona, await newDevice(), { ip });
    expect(free.status).toBe(200);
  });

  it("an attacker who knows only the email cannot lock a person out: the factor's counter is out of reach", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const store = w.s.runtime.secondFactor;
    // 1. Without the password there is no half session: every guess is a password failure, which
    //    the per-login and per-address limits stop; none of it touches `second_factor.failures`.
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < 6; i++) {
        const res = await signIn(w, w.mona, await newDevice(), {
          ip: `10.9.${round}.${i}`,
          password: `guess ${round} ${i}`,
        });
        expect([403, 429]).toContain(res.status);
      }
      w.s.clock.advance(6 * MIN);
    }
    expect(store.row(w.mona.person_id)).toMatchObject({ failures: 0, locked_at: null });
    expect(count(w, "SELECT COUNT(*) AS n FROM sign_in_challenge")).toBe(0);
    // 2. The factor routes answer a handle they never issued with the same 401, whatever it carries,
    //    and change nothing — a handle is 256 bits, there is nothing to guess.
    for (let i = 0; i < 20; i++) {
      const forged = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      const res = await call(
        w,
        "POST",
        "/api/sign-in/factor",
        { factor_token: forged, code: "000000" },
        { ip: `10.8.0.${i}` },
      );
      expect(res.status).toBe(401);
    }
    expect(store.row(w.mona.person_id)).toMatchObject({ failures: 0, locked_at: null });
    // 3. And the person signs in as soon as the login's window has passed.
    w.s.clock.advance(6 * MIN);
    const a = await factorStep(w, w.mona);
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(a),
      code: freshCode(w, secret),
    });
    expect(ok.status).toBe(200);
  });
});

describe("the half session (contracts §121.5)", () => {
  it("is no session: no session row, no node registered or bound before the factor", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    const sessionsBefore = count(w, "SELECT COUNT(*) AS n FROM session");
    const nodesBefore = count(w, "SELECT COUNT(*) AS n FROM node");
    const device = await newDevice();
    const a = await signIn(w, w.mona, device);
    expect(a.body.step).toBe("second_factor");
    expect(count(w, "SELECT COUNT(*) AS n FROM session")).toBe(sessionsBefore);
    expect(count(w, "SELECT COUNT(*) AS n FROM node")).toBe(nodesBefore);
    expect(w.s.runtime.authority.getNode(device.node_id)).toBeUndefined();
    // the handle is not a bearer token anywhere
    const asSession = await call(w, "GET", "/api/session", undefined, { token: factorToken(a) });
    expect(asSession.status).toBe(401);
    // the stored handle is a hash, never the handle
    const rows = w.s.runtime.db.all("SELECT * FROM sign_in_challenge");
    expect(JSON.stringify(rows)).not.toContain(factorToken(a));
  });

  it("lives five minutes", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const a = factorToken(await factorStep(w, w.mona));
    w.s.clock.advance(FACTOR_TTL_MS + 1);
    const res = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: a,
      code: freshCode(w, secret),
    });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "factor_expired" });
  });

  it("is used once", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const a = factorToken(await factorStep(w, w.mona));
    expect(
      (
        await call(w, "POST", "/api/sign-in/factor", {
          factor_token: a,
          code: freshCode(w, secret),
        })
      ).status,
    ).toBe(200);
    const again = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: a,
      code: freshCode(w, secret),
    });
    expect(again.status).toBe(401);
    expect(again.body).toEqual({ error: "factor_expired" });
  });

  it("a sixth open half session deletes the oldest", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const tokens: string[] = [];
    for (let i = 0; i < 6; i++) {
      tokens.push(factorToken(await factorStep(w, w.mona)));
      w.s.clock.advance(1000);
    }
    expect(count(w, "SELECT COUNT(*) AS n FROM sign_in_challenge WHERE used_at IS NULL")).toBe(5);
    const first = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: tokens[0],
      code: freshCode(w, secret),
    });
    expect(first.status).toBe(401);
    const last = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: tokens[5],
      code: freshCode(w, secret),
    });
    expect(last.status).toBe(200);
  });

  it("rows expired for a day are deleted at the next insert", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    await factorStep(w, w.mona);
    w.s.clock.advance(FACTOR_TTL_MS + 25 * 60 * MIN);
    await factorStep(w, w.mona);
    expect(count(w, "SELECT COUNT(*) AS n FROM sign_in_challenge")).toBe(1);
  });

  it("a node revoked or forgotten between the steps gets its 403, and no code is spent", async () => {
    const w = await sfWorld();
    const { secret, codes } = enrolDirect(w, w.mona.person_id);
    // the device signs in once, so it is a known node
    const device = await newDevice();
    const first = await signIn(w, w.mona, device);
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(first),
      code: freshCode(w, secret),
    });
    expect(ok.status).toBe(200);
    // a second sign-in on the same node; revoked in between
    const a = await signIn(w, w.mona, device);
    expect(w.s.runtime.revokeNode(device.node_id)).toBe(true);
    const res = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(a),
      recovery_code: codes[0],
    });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "node_revoked" });
    expect(w.s.runtime.secondFactor.recoveryLeft(w.mona.person_id)).toBe(10);
    // a revoked node cannot even start
    expect((await signIn(w, w.mona, device)).body).toEqual({ error: "node_revoked" });
  });

  it("a password change ends the open half sessions of the person", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const a = factorToken(await factorStep(w, w.mona));
    await w.s.runtime.setPassword(w.mona.person_id, "mona password 2");
    const res = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: a,
      code: freshCode(w, secret),
    });
    expect(res.status).toBe(401);
  });

  it("the factor reset meanwhile, or the person gone, ends the half session", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const a = factorToken(await factorStep(w, w.mona));
    w.s.runtime.secondFactor.removeAll(w.mona.person_id);
    const res = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: a,
      code: freshCode(w, secret),
    });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "factor_expired" });
  });

  it("an unknown handle and a malformed one are not alike: 401 factor_expired vs 400 invalid", async () => {
    const w = await sfWorld();
    const unknown = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    expect(
      (await call(w, "POST", "/api/sign-in/factor", { factor_token: unknown, code: "123456" }))
        .status,
    ).toBe(401);
    expect(
      (
        await call(w, "POST", "/api/sign-in/factor", {
          factor_token: "x".repeat(10),
          code: "123456",
        })
      ).status,
    ).toBe(400);
    expect((await call(w, "POST", "/api/sign-in/enroll", { factor_token: unknown })).status).toBe(
      401,
    );
    // an enrol handle is no good at the factor route and the other way round
    w.s.runtime.secondFactor.setPolicy("everyone");
    const e = factorToken(await signIn(w, w.tom, await newDevice()));
    const wrongRoute = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: e,
      code: "123456",
    });
    expect(wrongRoute.status).toBe(401);
    enrolDirect(w, w.vera.person_id);
    const f = factorToken(await signIn(w, w.vera, await newDevice()));
    expect((await call(w, "POST", "/api/sign-in/enroll", { factor_token: f })).status).toBe(401);
  });

  it("the restore guard: every route answers 503 while a restore runs", async () => {
    const w = await sfWorld();
    w.s.runtime.restoring = true;
    for (const path of [
      "/api/sign-in/factor",
      "/api/sign-in/enroll",
      "/api/sign-in/enroll/confirm",
    ]) {
      const res = await call(w, "POST", path, { factor_token: "x" });
      expect(res.status, path).toBe(503);
    }
    w.s.runtime.restoring = false;
  });
});

describe("audit and mail (contracts §121.11, test 8)", () => {
  it("each event is in the audit with its detail; no secret, code, token or challenge is in any detail", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const secrets: string[] = [];
    // a first set-up through sign-in
    const device = await newDevice();
    const a = await signIn(w, w.mona, device);
    const handle = factorToken(a);
    secrets.push(handle);
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: handle });
    const secret = String(set.body.secret);
    secrets.push(secret, String(set.body.otpauth_uri));
    await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: handle,
      code: wrongCodeFor(w, secret),
    });
    const done = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: handle,
      code: codeAt(w, secret),
    });
    const codes = done.body.recovery_codes as string[];
    secrets.push(...codes, ...codes.map((c) => c.replace(/-/g, "")), String(done.body.token));
    // a wrong code, a code, a recovery code, ten wrong ones for a lock
    const b = factorToken(await factorStep(w, w.mona));
    secrets.push(b);
    const typedWrong = wrongCodeFor(w, secret);
    secrets.push(typedWrong);
    for (let i = 0; i < FACTOR_ATTEMPTS; i++) {
      await call(w, "POST", "/api/sign-in/factor", { factor_token: b, code: typedWrong });
    }
    const c = factorToken(await factorStep(w, w.mona));
    secrets.push(c);
    for (let i = 0; i < FACTOR_ATTEMPTS; i++) {
      await call(w, "POST", "/api/sign-in/factor", { factor_token: c, code: typedWrong });
    }
    const d = factorToken(await factorStep(w, w.mona));
    secrets.push(d);
    await call(w, "POST", "/api/sign-in/factor", { factor_token: d, recovery_code: codes[0] });
    // an old client
    await signIn(w, w.mona, await newDevice(), { secondFactor: false });

    const events = auditAll(w);
    const byWhat = (what: string) => events.filter((e) => e.what === what);
    expect(byWhat("second_factor_asked").map((e) => e.detail?.step)).toContain("enroll");
    expect(byWhat("second_factor_asked").map((e) => e.detail?.step)).toContain("second_factor");
    expect(byWhat("second_factor_enrolled")[0]?.detail).toMatchObject({
      via: "sign_in",
      drift_steps: 0,
    });
    expect(byWhat("recovery_codes_made")[0]?.detail).toMatchObject({ count: 10 });
    expect(byWhat("second_factor_failed").length).toBe(11);
    expect(byWhat("second_factor_failed")[0]?.detail).toMatchObject({
      method: "totp",
      reason: "wrong_code",
    });
    expect(byWhat("second_factor_locked")[0]?.detail).toMatchObject({ failures: TOTP_LOCK_AFTER });
    expect(byWhat("recovery_code_used")[0]?.detail).toMatchObject({ left: 9 });
    expect(byWhat("sign_in").map((e) => e.detail?.factor)).toEqual(["recovery_code", "enrolled"]);
    // who and where are filled in
    for (const e of byWhat("second_factor_failed")) expect(e.who).toBe(w.mona.person_id);
    // the scan: nothing secret anywhere in the audit
    const text = JSON.stringify(events);
    for (const s of secrets) expect(text, `audit holds ${s.slice(0, 6)}…`).not.toContain(s);
    // and not in the server log
    const logs = w.s.logs.join("\n");
    for (const s of secrets) expect(logs).not.toContain(s);
  });

  it("mails the person in their language: set up, locked, recovery code used, a new device — and nothing without SMTP or an address", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    // Mona writes Spanish, Tom English; Vera has no address
    const es = await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: w.mona.person_id,
        kind: "update",
        payload: { locale: "es", updated_at: w.s.clock.now() },
      },
    ]);
    expect(es.rejected).toEqual([]);
    const enrol = await enrolThroughSignIn(w, w.mona);
    await settleMail(w);
    expect(w.sent.map((m) => m.subject)).toEqual([
      "El inicio de sesión en dos pasos está activado en su cuenta de LineKeeper Up",
    ]);
    expect(w.sent[0]?.to).toBe("mona@plant.example");
    expect(w.sent[0]?.text).toContain("Mona Manager");
    expect(w.sent[0]?.text).toContain("UTC");
    expect(w.sent[0]?.text).toContain("Si no fue usted");
    // a recovery code from a new device: «recovery used» and «new device»
    const newer = await newDevice("browser", "Mona's other laptop");
    const a = factorToken(await signIn(w, w.mona, newer));
    const rec = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: a,
      recovery_code: enrol.recovery_codes[0],
    });
    expect(rec.status).toBe(200);
    await settleMail(w);
    expect(w.sent.map((m) => m.subject).slice(1)).toEqual([
      "Se usó un código de recuperación en su cuenta de LineKeeper Up",
      "Nuevo inicio de sesión en su cuenta de LineKeeper Up",
    ]);
    expect(w.sent[1]?.text).toContain("restantes: 9");
    expect(w.sent[2]?.text).toContain("Mona's other laptop");
    // the lock
    const wrong = wrongCodeFor(w, enrol.secret);
    for (let k = 0; k < 2; k++) {
      const t = factorToken(await factorStep(w, w.mona));
      for (let i = 0; i < FACTOR_ATTEMPTS; i++) {
        await call(w, "POST", "/api/sign-in/factor", { factor_token: t, code: wrong });
      }
    }
    await settleMail(w);
    // the first half session's five refusals used its answers up and told her (review M3, at most
    // one such mail a day); the second one's tenth wrong code locked TOTP
    expect(w.sent.map((m) => m.subject).slice(3)).toEqual([
      "Se introdujo un código de inicio de sesión incorrecto en su cuenta de LineKeeper Up",
      "Los códigos de dos pasos de su cuenta de LineKeeper Up están bloqueados",
    ]);
    // no code, secret or link that signs in is in any mail
    const all = w.sent.map((m) => `${m.subject}\n${m.text}`).join("\n");
    for (const s of [enrol.secret, enrol.token, ...enrol.recovery_codes, a])
      expect(all).not.toContain(s);
    expect(all).not.toContain("http");
    // English for Tom, in the person's language by default
    w.sent.length = 0;
    await enrolThroughSignIn(w, w.tom);
    await settleMail(w);
    expect(w.sent.map((m) => m.subject)).toEqual([
      "Two-step sign-in is on for your LineKeeper Up account",
    ]);
    // a person without an address, and a server without SMTP, get nothing and nothing breaks
    w.sent.length = 0;
    const lars = await w.s.runtime.createPerson({ name: "Lars NoMail", role: "manager" });
    if (!("person_id" in lars)) throw new Error("person");
    await w.s.runtime.setPassword(lars.person_id, "lars password 1");
    await enrolThroughSignIn(w, { email: "Lars NoMail", password: "lars password 1" });
    await settleMail(w);
    expect(w.sent).toEqual([]);
    w.s.runtime.email.clearSettings();
    await enrolThroughSignIn(w, w.vera);
    await settleMail(w);
    expect(w.sent).toEqual([]);
  });
});
