// Contracts §121.3, §121.7 after the review of pass 1 (L2, L3) and two older findings seen in
// passing in the same files: the account set-up's confirm is capped, a set-up row belongs to the
// path that started it, the runtime has no way to a session that skips the factor, a stolen session
// cannot try passwords at scrypt speed, and an unknown login costs one scrypt like a known one.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as passwordModule from "./password.ts";
import { stepOf, totpCode } from "./second-factor.ts";
import {
  auditAll,
  call,
  codeAt,
  factorToken,
  newDevice,
  own,
  releaseServers,
  sessionFor,
  settleMail,
  sfWorld,
  signIn,
  wrongCodeFor,
} from "./second-factor-testkit.ts";

afterEach(() => {
  releaseServers();
  vi.restoreAllMocks();
});

describe("the account set-up's confirm is capped (contracts §121.7, review L2)", () => {
  it("5 wrong codes delete the set-up: they are 403, audited and counted in factor-self; the 6th is 409 setup_expired and a right code after it gets nothing", async () => {
    const w = await sfWorld();
    const tok = await sessionFor(w, w.mona);
    // Mona starts a first set-up (password) and walks away before confirming.
    const start = await own(w, tok, "POST", "/totp", { password: w.mona.password });
    expect(start.status).toBe(200);
    const secret = String(start.body.secret);
    const t = stepOf(w.s.clock.now());
    const valid = new Set<string>();
    for (let s = t - 10; s <= t + 10; s++) valid.add(totpCode(secret, s) ?? "");
    const wrongs: string[] = [];
    for (let g = 0; wrongs.length < 6; g++) {
      const code = String(g).padStart(6, "0");
      if (!valid.has(code)) wrongs.push(code);
    }

    // The holder of the session (no password) guesses, from one address.
    const statuses: number[] = [];
    for (const code of wrongs) {
      const r = await own(w, tok, "POST", "/totp/confirm", { code }, { ip: "192.0.2.66" });
      statuses.push(r.status);
    }
    expect(statuses).toEqual([403, 403, 403, 403, 403, 409]);
    const failed = auditAll(w, "second_factor_failed");
    expect(failed).toHaveLength(5);
    expect(failed[0]?.detail).toMatchObject({
      method: "totp",
      reason: "wrong_code",
      context: "account_setup",
    });
    expect(failed[0]?.ip).toBe("192.0.2.66");
    expect(w.s.runtime.db.all("SELECT 1 FROM second_factor_setup")).toEqual([]);

    // A right code afterwards gets nothing: no factor, no recovery codes.
    const hit = [...valid][0] ?? "";
    const won = await own(w, tok, "POST", "/totp/confirm", { code: hit }, { ip: "192.0.2.66" });
    expect(won.status).toBe(409);
    expect(won.body).toEqual({ error: "setup_expired" });
    expect(won.body.recovery_codes).toBeUndefined();
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);

    // The five wrong confirms count in the person's factor-self limiter: even Mona's own right
    // password is refused for the next minutes at every route that asks for a proof.
    const blocked = await own(w, tok, "POST", "/totp", { password: w.mona.password });
    expect(blocked.status).toBe(429);
    w.s.clock.advance(5 * 60_000 + 1000);
    expect((await own(w, tok, "POST", "/totp", { password: w.mona.password })).status).toBe(200);
  });

  it("a right confirm still works up to the fifth try; a new start gives the new row a fresh count", async () => {
    const w = await sfWorld();
    const tok = await sessionFor(w, w.mona);
    const start = await own(w, tok, "POST", "/totp", { password: w.mona.password });
    const secret = String(start.body.secret);
    for (let i = 0; i < 4; i++) {
      const r = await own(w, tok, "POST", "/totp/confirm", { code: wrongCodeFor(w, secret) });
      expect(r.status).toBe(403);
    }
    // restart (the person's own proof): a fresh secret and a fresh count
    w.s.clock.advance(5 * 60_000 + 1000);
    const again = await own(w, tok, "POST", "/totp", { password: w.mona.password });
    expect(again.status).toBe(200);
    const secret2 = String(again.body.secret);
    for (let i = 0; i < 4; i++) {
      const r = await own(w, tok, "POST", "/totp/confirm", { code: wrongCodeFor(w, secret2) });
      expect(r.status).toBe(403);
    }
    const done = await own(w, tok, "POST", "/totp/confirm", { code: codeAt(w, secret2) });
    expect(done.status).toBe(200);
    expect(done.body.recovery_codes).toHaveLength(10);
  });

  it("each confirm route accepts only a set-up its own path started", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    // Mona starts a set-up at her password step (a half session) …
    const half = await signIn(w, w.mona, await newDevice());
    expect(half.body.step).toBe("enroll");
    const token = factorToken(half);
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    const secret = String(set.body.secret);
    // … a session of the same person (made before the policy) cannot confirm it
    w.s.runtime.secondFactor.setPolicy("optional");
    const sess = await sessionFor(w, w.mona);
    w.s.runtime.secondFactor.setPolicy("everyone");
    const viaAccount = await own(w, sess, "POST", "/totp/confirm", { code: codeAt(w, secret) });
    expect(viaAccount.status).toBe(409);
    expect(viaAccount.body).toEqual({ error: "setup_expired" });
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
    // the half session's own confirm still works
    const ok = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: codeAt(w, secret),
    });
    expect(ok.status).toBe(200);

    // And the other way: a set-up started in a session is not confirmed by a half session.
    const w2 = await sfWorld();
    w2.s.runtime.secondFactor.setPolicy("optional");
    const tok2 = await sessionFor(w2, w2.mona);
    const start = await own(w2, tok2, "POST", "/totp", { password: w2.mona.password });
    const secret2 = String(start.body.secret);
    w2.s.runtime.secondFactor.setPolicy("everyone");
    const half2 = factorToken(await signIn(w2, w2.mona, await newDevice()));
    const viaHalf = await call(w2, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: half2,
      code: codeAt(w2, secret2),
    });
    expect(viaHalf.status).toBe(409);
    expect(viaHalf.body).toEqual({ error: "setup_expired" });
    expect(w2.s.runtime.secondFactor.has(w2.mona.person_id)).toBe(false);
    // the session's own confirm works
    const fine = await own(w2, tok2, "POST", "/totp/confirm", { code: codeAt(w2, secret2) });
    expect(fine.status).toBe(200);
    await settleMail(w2);
  });
});

describe("no way to a session that skips the factor (contracts §121.5, review L3)", () => {
  it("the runtime has no signInWithPassword; the only caller of the password step is the route that asks for the factor", () => {
    const root = join(import.meta.dirname, "..");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) files.push(path);
      }
    };
    walk(root);
    const calls = files.filter((f) => /\.signInWithPassword\(/.test(readFileSync(f, "utf8")));
    expect(calls, "a server file calls runtime.signInWithPassword").toEqual([]);
    const defined = files.filter((f) =>
      /\basync signInWithPassword\(/.test(readFileSync(f, "utf8")),
    );
    expect(defined, "a server file defines signInWithPassword").toEqual([]);
    // every file that runs the password step also asks whether a factor is needed
    const steps = files.filter((f) => /\.verifyPasswordSignIn\(/.test(readFileSync(f, "utf8")));
    expect(steps.map((f) => f.slice(root.length + 1).replaceAll("\\", "/"))).toEqual([
      "sync/account.ts",
    ]);
    for (const f of steps) expect(readFileSync(f, "utf8")).toContain("needsFactor(");
  });
});

describe("a stolen session cannot try passwords at scrypt speed (/api/session/password)", () => {
  it("a wrong current password counts in the factor-self limiter: the sixth try is 429, even with the right one; the factor routes share the count", async () => {
    const w = await sfWorld();
    const tok = await sessionFor(w, w.mona);
    const change = (current: string) =>
      call(
        w,
        "POST",
        "/api/session/password",
        { current_password: current, new_password: "a brand new password 1" },
        { token: tok },
      );
    for (let i = 0; i < 5; i++) expect((await change(`not her password ${i}`)).status).toBe(403);
    const sixth = await change(w.mona.password);
    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({ error: "too_many_attempts" });
    expect(Number(sixth.headers.get("Retry-After"))).toBeGreaterThan(0);
    // the same bucket the factor routes use
    const viaFactor = await own(w, tok, "POST", "/totp", { password: w.mona.password });
    expect(viaFactor.status).toBe(429);
    // five minutes later the right password changes it
    w.s.clock.advance(5 * 60_000 + 1000);
    expect((await change(w.mona.password)).status).toBe(204);
  });
});

describe("an unknown login costs one scrypt like a known one (/api/sign-in)", () => {
  it("the dummy verification runs for an unknown login, once, and not for a known one", async () => {
    const w = await sfWorld();
    const spy = vi.spyOn(passwordModule, "verifyPassword");
    const dummyCalls = () =>
      spy.mock.calls.filter(([, stored]) => stored === passwordModule.DUMMY_PASSWORD_HASH).length;

    const unknown = await signIn(
      w,
      { email: "nobody@plant.example", password: "whatever 12345" },
      await newDevice(),
    );
    expect(unknown.status).toBe(403);
    expect(unknown.body).toEqual({ error: "bad_credentials" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(dummyCalls()).toBe(1);

    spy.mockClear();
    const known = await signIn(w, w.mona, await newDevice(), { password: "a wrong password 1" });
    expect(known.status).toBe(403);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(dummyCalls()).toBe(0);

    spy.mockClear();
    const fine = await signIn(w, w.mona, await newDevice());
    expect(fine.status).toBe(200);
    expect(dummyCalls()).toBe(0);
    // the audit says what it said before
    expect(auditAll(w, "sign_in_failed").map((e) => e.detail?.reason)).toEqual([
      "wrong_password",
      "unknown_login",
    ]);
  });

  it("the dummy hash is a well-formed scrypt hash with the server's parameters that no password verifies against", async () => {
    expect(passwordModule.DUMMY_PASSWORD_HASH).toMatch(
      /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/,
    );
    expect(await passwordModule.verifyPassword("", passwordModule.DUMMY_PASSWORD_HASH)).toBe(false);
    expect(
      await passwordModule.verifyPassword("password", passwordModule.DUMMY_PASSWORD_HASH),
    ).toBe(false);
  });
});

describe("the limiter of one's own proofs is per session, not per person (contracts §121.7, §121.14, review2 N4)", () => {
  it("five wrong current passwords from a stolen session block that session only: the person's other device still changes the password", async () => {
    const w = await sfWorld();
    const stolen = await sessionFor(w, w.mona);
    const mine = await sessionFor(w, w.mona);
    const change = (token: string, current: string) =>
      call(
        w,
        "POST",
        "/api/session/password",
        { current_password: current, new_password: "my brand new password 1" },
        { token },
      );
    for (let i = 0; i < 5; i++) expect((await change(stolen, `guess ${i}`)).status).toBe(403);
    // the stolen session is stopped at the sixth, right password or not …
    const sixth = await change(stolen, w.mona.password);
    expect(sixth.status).toBe(429);
    // … the person's own session has its own five tries
    const honest = await change(mine, w.mona.password);
    expect(honest.status).toBe(204);
    // every wrong try is still audited against the person
    const wrong = auditAll(w, "sign_in_failed").filter(
      (e) => e.detail?.reason === "wrong_current_password",
    );
    expect(wrong).toHaveLength(5);
    expect(wrong.every((e) => e.who === w.mona.person_id)).toBe(true);
  });

  it("the thief cannot get round the bound by the factor routes: wrong proofs there count in the same session bucket, and not in the person's other sessions", async () => {
    const w = await sfWorld();
    const stolen = await sessionFor(w, w.mona);
    const mine = await sessionFor(w, w.mona);
    for (let i = 0; i < 5; i++) {
      const r = await own(w, stolen, "POST", "/totp", { password: `guess ${i}` });
      expect(r.status).toBe(403);
    }
    expect((await own(w, stolen, "POST", "/totp", { password: w.mona.password })).status).toBe(429);
    expect(
      (
        await call(
          w,
          "POST",
          "/api/session/password",
          { current_password: w.mona.password, new_password: "another new password 1" },
          { token: stolen },
        )
      ).status,
    ).toBe(429);
    expect((await own(w, mine, "POST", "/totp", { password: w.mona.password })).status).toBe(200);
  });

  it("five wrong confirms from a stolen session cancel the person's pending set-up (accepted, §121.14) but the restart from the person's own session is not blocked", async () => {
    const w = await sfWorld();
    const stolen = await sessionFor(w, w.mona);
    const mine = await sessionFor(w, w.mona);
    const start = await own(w, mine, "POST", "/totp", { password: w.mona.password });
    expect(start.status).toBe(200);
    const secret = String(start.body.secret);
    for (let i = 0; i < 5; i++) {
      const r = await own(w, stolen, "POST", "/totp/confirm", { code: wrongCodeFor(w, secret) });
      expect(r.status).toBe(403);
    }
    // the set-up is gone: this half is not taken (it needs a column), and the right code finds nothing
    const right = await own(w, mine, "POST", "/totp/confirm", { code: codeAt(w, secret) });
    expect(right.status).toBe(409);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
    // the restart is the person's to make, at once
    const again = await own(w, mine, "POST", "/totp", { password: w.mona.password });
    expect(again.status).toBe(200);
    const done = await own(w, mine, "POST", "/totp/confirm", {
      code: codeAt(w, String(again.body.secret)),
    });
    expect(done.status).toBe(200);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
  });
});
