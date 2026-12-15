// Contracts §121.7–121.8 after the review of pass 1 (SP1, SP2, SP4, SP5): sessions that end when a
// factor is reset or a phone is lost, the administrator's own proof on a reset, the enrolments made
// at the password step shown to the administrators, and the mail for new recovery codes.

import { afterEach, describe, expect, it } from "vitest";
import {
  adminCall,
  auditAll,
  call,
  codeAt,
  enrolDirect,
  enrolThroughSignIn,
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
  wrongCodeFor,
} from "./second-factor-testkit.ts";
import { pairClient } from "./testkit.ts";

afterEach(releaseServers);

const MIN = 60_000;

/** The wire field `then` of the lost-phone path, built from text so that no object literal names it. */
const onward = (value: string): Record<string, string> =>
  JSON.parse(`{"then":${JSON.stringify(value)}}`) as Record<string, string>;

const resetPath = (id: string): string => `/api/admin/people/${id}/second-factor/reset`;

/** Is the session still good? */
async function alive(w: SfWorld, token: string): Promise<boolean> {
  return (await call(w, "GET", "/api/session", undefined, { token })).status === 200;
}

describe("the administrator proves themselves before a reset (contracts §121.8, review SP2)", () => {
  it("an administrator with a password sends it: none, a wrong one and a malformed body change nothing; the right one resets", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    enrolDirect(w, w.mona.person_id);
    const none = await adminCall(w, admin, "POST", resetPath(w.mona.person_id));
    expect(none.status).toBe(400);
    expect(none.body).toEqual({ error: "invalid" });
    const empty = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {});
    expect(empty.status).toBe(400);
    const wrong = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: "not the admin password",
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toEqual({ error: "bad_credentials" });
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    // the refusal is audited like any wrong proof
    expect(
      auditAll(w, "sign_in_failed").some(
        (e) =>
          e.detail?.reason === "wrong_current_password" && e.detail?.context === "second_factor",
      ),
    ).toBe(true);
    const ok = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
    });
    expect(ok.status).toBe(204);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
  });

  it("wrong proofs are counted: the sixth call is 429, even with the right password", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    enrolDirect(w, w.mona.person_id);
    for (let i = 0; i < 5; i++) {
      const r = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
        password: `no ${i}`,
      });
      expect(r.status).toBe(403);
    }
    const blocked = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
    });
    expect(blocked.status).toBe(429);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    w.s.clock.advance(5 * MIN + 1000);
    expect(
      (
        await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
          password: w.adminWho.password,
        })
      ).status,
    ).toBe(204);
  });

  it("an administrator who has a factor sends a code (or a recovery code) as well; the password alone is not enough", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const adminFactor = enrolDirect(w, w.adminWho.person_id);
    enrolDirect(w, w.mona.person_id);
    enrolDirect(w, w.tom.person_id);
    const alone = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
    });
    expect(alone.status).toBe(400);
    const wrong = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
      code: wrongCodeFor(w, adminFactor.secret),
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toEqual({ error: "wrong_code" });
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    const ok = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
      code: freshCode(w, adminFactor.secret),
    });
    expect(ok.status).toBe(204);
    // a recovery code is the other proof, and is used up
    const viaRecovery = await adminCall(w, admin, "POST", resetPath(w.tom.person_id), {
      password: w.adminWho.password,
      recovery_code: adminFactor.codes[0],
    });
    expect(viaRecovery.status).toBe(204);
    expect(w.s.runtime.secondFactor.recoveryLeft(w.adminWho.person_id)).toBe(9);
  });

  it("an administrator with neither a password nor a factor (the Mac app's, signed in by an invite) is let through as before", async () => {
    const w = await sfWorld();
    const mac = await w.s.runtime.createPerson({ name: "Mac Admin", role: "admin" });
    if (!("person_id" in mac)) throw new Error("person");
    const invite = await w.s.runtime.createInvite(mac.person_id, 60_000);
    const token = (await pairClient(w.s, invite.code)).token;
    enrolDirect(w, w.mona.person_id);
    const ok = await adminCall(w, token, "POST", resetPath(w.mona.person_id));
    expect(ok.status).toBe(204);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
  });

  it("an administrator with a factor and no password proves with the factor: nothing, a wrong code and the password alone are refused; a code or a recovery code resets (review2 N1)", async () => {
    const w = await sfWorld();
    // A second administrator whose password a colleague has cleared: a factor, no password.
    const made = await w.s.runtime.createPerson({
      name: "Second Admin",
      role: "admin",
      email: "second.admin@plant.example",
    });
    if (!("person_id" in made)) throw new Error("person");
    await w.s.runtime.setPassword(made.person_id, "second admin password 1");
    const second = await sessionFor(w, {
      email: "second.admin@plant.example",
      password: "second admin password 1",
    });
    const factor = enrolDirect(w, made.person_id);
    enrolDirect(w, w.mona.person_id);
    enrolDirect(w, w.tom.person_id);
    const first = await sessionFor(w, w.adminWho);
    expect(
      (await adminCall(w, first, "DELETE", `/api/admin/people/${made.person_id}/password`)).status,
    ).toBe(204);
    expect(w.s.runtime.hasPassword(made.person_id)).toBe(false);

    const none = await adminCall(w, second, "POST", resetPath(w.mona.person_id), {});
    expect(none.status).toBe(400);
    const bare = await adminCall(w, second, "POST", resetPath(w.mona.person_id));
    expect(bare.status).toBe(400);
    const wrong = await adminCall(w, second, "POST", resetPath(w.mona.person_id), {
      code: wrongCodeFor(w, factor.secret),
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toEqual({ error: "wrong_code" });
    // a password (there is none) is no proof
    const pw = await adminCall(w, second, "POST", resetPath(w.mona.person_id), {
      password: "second admin password 1",
    });
    expect(pw.status).toBe(400);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);

    const ok = await adminCall(w, second, "POST", resetPath(w.mona.person_id), {
      code: freshCode(w, factor.secret),
    });
    expect(ok.status).toBe(204);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
    const viaRecovery = await adminCall(w, second, "POST", resetPath(w.tom.person_id), {
      recovery_code: factor.codes[0],
    });
    expect(viaRecovery.status).toBe(204);
    expect(w.s.runtime.secondFactor.has(w.tom.person_id)).toBe(false);
    expect(w.s.runtime.secondFactor.recoveryLeft(made.person_id)).toBe(9);
  });

  it("a stolen administrator session cannot clear its own password to skip the proof: the clear is 409 own_password and the reset still asks (review2 N1)", async () => {
    const w = await sfWorld();
    // The stolen session: opened before the administrator set up a factor of their own.
    const stolen = await sessionFor(w, w.adminWho);
    enrolDirect(w, w.adminWho.person_id);
    enrolDirect(w, w.mona.person_id);
    const path = resetPath(w.mona.person_id);

    const refused = await adminCall(w, stolen, "POST", path, {});
    expect(refused.status).toBe(400);
    const wrong = await adminCall(w, stolen, "POST", path, { password: "a guess", code: "123456" });
    expect(wrong.status).toBe(403);

    const cleared = await adminCall(
      w,
      stolen,
      "DELETE",
      `/api/admin/people/${w.adminWho.person_id}/password`,
    );
    expect(cleared.status).toBe(409);
    expect(cleared.body).toEqual({ error: "own_password" });
    expect(w.s.runtime.hasPassword(w.adminWho.person_id)).toBe(true);

    const reset = await adminCall(w, stolen, "POST", path, {});
    expect(reset.status).toBe(400);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    // another person's password is still the administrators' to clear
    const other = await adminCall(
      w,
      stolen,
      "DELETE",
      `/api/admin/people/${w.tom.person_id}/password`,
    );
    expect(other.status).toBe(204);
  });
});

describe("nobody replaces their own password through the administrators' route (contracts §121.8, review2 N1)", () => {
  it("a stolen session of an administrator with a password cannot set a new one and prove with it: 409 own_password, the password stays, the reset still refuses", async () => {
    const w = await sfWorld();
    const stolen = await sessionFor(w, w.adminWho);
    enrolDirect(w, w.mona.person_id);
    const own = `/api/admin/people/${w.adminWho.person_id}/password`;

    const set = await adminCall(w, stolen, "POST", own, { new_password: "the thief's password 1" });
    expect(set.status).toBe(409);
    expect(set.body).toEqual({ error: "own_password" });

    // the thief's password proves nothing; the administrator's own still does
    const path = resetPath(w.mona.person_id);
    const thief = await adminCall(w, stolen, "POST", path, { password: "the thief's password 1" });
    expect(thief.status).toBe(403);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    const owner = await adminCall(w, stolen, "POST", path, { password: w.adminWho.password });
    expect(owner.status).toBe(204);
  });

  it("a first password is still made there (the Mac app's setup assistant), once; another person's password is the administrators' to set", async () => {
    const w = await sfWorld();
    const mac = await w.s.runtime.createPerson({ name: "Mac Admin", role: "admin" });
    if (!("person_id" in mac)) throw new Error("person");
    const invite = await w.s.runtime.createInvite(mac.person_id, 60_000);
    const token = (await pairClient(w.s, invite.code)).token;
    const own = `/api/admin/people/${mac.person_id}/password`;

    const first = await adminCall(w, token, "POST", own, { new_password: "first password 1" });
    expect(first.status).toBe(204);
    expect(w.s.runtime.hasPassword(mac.person_id)).toBe(true);
    const second = await adminCall(w, token, "POST", own, { new_password: "second password 1" });
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ error: "own_password" });

    const other = await adminCall(
      w,
      token,
      "POST",
      `/api/admin/people/${w.tom.person_id}/password`,
      {
        new_password: "tom's new password 1",
      },
    );
    expect(other.status).toBe(204);
  });
});

describe("a malformed reset body spends none of the administrator's proof (contracts §121.8, review2 N7)", () => {
  it("a bad sign_out is 400 before the code or the recovery code is checked: both stay good for the next, well-formed call", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const factor = enrolDirect(w, w.adminWho.person_id);
    enrolDirect(w, w.mona.person_id);
    enrolDirect(w, w.tom.person_id);
    const code = freshCode(w, factor.secret);
    const bad = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
      code,
      sign_out: "yes",
    });
    expect(bad.status).toBe(400);
    // the same code, the same step: spent by a check that ran, still good if none did
    const ok = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
      code,
    });
    expect(ok.status).toBe(204);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
    // nor is a recovery code used up by a malformed body
    const badRecovery = await adminCall(w, admin, "POST", resetPath(w.tom.person_id), {
      password: w.adminWho.password,
      recovery_code: factor.codes[0],
      sign_out: 1,
    });
    expect(badRecovery.status).toBe(400);
    expect(w.s.runtime.secondFactor.recoveryLeft(w.adminWho.person_id)).toBe(10);
    // a wrong password is not counted by it either
    const badWrong = await adminCall(w, admin, "POST", resetPath(w.tom.person_id), {
      password: "not the admin password",
      sign_out: null,
    });
    expect(badWrong.status).toBe(400);
    expect(
      auditAll(w, "sign_in_failed").filter((e) => e.detail?.reason === "wrong_current_password"),
    ).toHaveLength(0);
    const viaRecovery = await adminCall(w, admin, "POST", resetPath(w.tom.person_id), {
      password: w.adminWho.password,
      recovery_code: factor.codes[0],
    });
    expect(viaRecovery.status).toBe(204);
  });
});

describe("a reset ends the person's sessions unless the administrator keeps them (contracts §121.8, review SP1)", () => {
  it("by default every session of the person ends; the others' stay; the audit records the choice and the count", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const a = await sessionFor(w, w.mona);
    const b = await sessionFor(w, w.mona);
    const tom = await sessionFor(w, w.tom);
    enrolDirect(w, w.mona.person_id);
    const res = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
    });
    expect(res.status).toBe(204);
    expect(await alive(w, a)).toBe(false);
    expect(await alive(w, b)).toBe(false);
    expect(await alive(w, tom)).toBe(true);
    expect(await alive(w, admin)).toBe(true);
    const audit = auditAll(w, "second_factor_reset");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.detail).toMatchObject({
      target: w.mona.person_id,
      by: "admin",
      sign_out: true,
      sessions_ended: 2,
    });
  });

  it("with the box cleared (sign_out: false) the sessions stay, and the audit says so", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const a = await sessionFor(w, w.mona);
    enrolDirect(w, w.mona.person_id);
    const res = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
      sign_out: false,
    });
    expect(res.status).toBe(204);
    expect(await alive(w, a)).toBe(true);
    expect(auditAll(w, "second_factor_reset")[0]?.detail).toMatchObject({
      sign_out: false,
      sessions_ended: 0,
    });
  });

  it("sign_out must be a boolean; a person with no factor is left alone with their sessions", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const a = await sessionFor(w, w.tom);
    const bad = await adminCall(w, admin, "POST", resetPath(w.tom.person_id), {
      password: w.adminWho.password,
      sign_out: "yes",
    });
    expect(bad.status).toBe(400);
    const none = await adminCall(w, admin, "POST", resetPath(w.tom.person_id), {
      password: w.adminWho.password,
    });
    expect(none.status).toBe(204);
    expect(await alive(w, a)).toBe(true);
    expect(auditAll(w, "second_factor_reset")).toEqual([]);
  });
});

describe("the lost-phone path ends the other sessions once the new authenticator is confirmed (contracts §121.5, review SP1)", () => {
  /** Mona with a factor and two sessions made before it (her phone and her laptop). */
  async function lostPhone() {
    const w = await sfWorld();
    const phone = await sessionFor(w, w.mona);
    const laptop = await sessionFor(w, w.mona);
    const mona = enrolDirect(w, w.mona.person_id);
    return { w, phone, laptop, mona };
  }

  it("a recovery code and «set up a new phone» keeps them until the confirm; the confirm signs them out, mails it and audits the count", async () => {
    const { w, phone, laptop, mona } = await lostPhone();
    const step = await signIn(w, w.mona, await newDevice("browser", "New laptop"), {
      ip: "10.4.4.4",
    });
    const token = factorToken(step);
    const lost = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: token,
      recovery_code: mona.codes[0],
      ...onward("replace"),
    });
    expect(lost.body.step).toBe("enroll");
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    // not yet: the phone has not been replaced
    expect(await alive(w, phone)).toBe(true);
    expect(await alive(w, laptop)).toBe(true);
    // a wrong first code ends nothing
    const wrong = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: wrongCodeFor(w, String(set.body.secret)),
    });
    expect(wrong.status).toBe(403);
    expect(await alive(w, phone)).toBe(true);
    const done = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: codeAt(w, String(set.body.secret)),
    });
    expect(done.status).toBe(200);
    expect(await alive(w, phone)).toBe(false);
    expect(await alive(w, laptop)).toBe(false);
    expect(await alive(w, String(done.body.token))).toBe(true);
    expect(auditAll(w, "second_factor_enrolled")[0]?.detail).toMatchObject({
      via: "replace",
      sessions_ended: 2,
    });
    await settleMail(w);
    const mails = w.sent.filter(
      (m) => m.to === w.mona.email && /Two-step sign-in is on/.test(m.subject),
    );
    expect(mails).toHaveLength(1);
    expect(mails[0]?.text).toContain("Your other devices were signed out.");
  });

  it("no other path ends sessions: a first set-up at sign-in, a code, a replace from Sign-in security", async () => {
    const w = await sfWorld();
    const early = await sessionFor(w, w.mona);
    w.s.runtime.secondFactor.setPolicy("everyone");
    // first set-up at the password step
    const enrol = await enrolThroughSignIn(w, w.mona);
    expect(await alive(w, early)).toBe(true);
    await settleMail(w);
    expect(w.sent.some((m) => /signed out/.test(m.text))).toBe(false);
    // a code at sign-in
    const step = await signIn(w, w.mona, await newDevice());
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(step),
      code: freshCode(w, enrol.secret),
    });
    expect(ok.status).toBe(200);
    expect(await alive(w, early)).toBe(true);
    // a replace from Sign-in security (password + code)
    const started = await own(w, enrol.token, "POST", "/totp", {
      password: w.mona.password,
      code: freshCode(w, enrol.secret),
    });
    const done = await own(w, enrol.token, "POST", "/totp/confirm", {
      code: codeAt(w, String(started.body.secret)),
    });
    expect(done.status).toBe(200);
    expect(await alive(w, early)).toBe(true);
    expect(await alive(w, String(ok.body.token))).toBe(true);
  });
});

describe("a replace from Sign-in security proven with a recovery code ends the other sessions (contracts §121.7, review2 N6)", () => {
  /** Mona with a factor and three sessions made before it: her phone, her laptop and the one she acts from. */
  async function world() {
    const w = await sfWorld();
    const phone = await sessionFor(w, w.mona);
    const laptop = await sessionFor(w, w.mona);
    const acting = await sessionFor(w, w.mona);
    const mona = enrolDirect(w, w.mona.person_id);
    return { w, phone, laptop, acting, mona };
  }

  it("the other sessions end once the new authenticator is confirmed, not before; the acting one stays; the mail and the audit say so", async () => {
    const { w, phone, laptop, acting, mona } = await world();
    const started = await own(w, acting, "POST", "/totp", {
      password: w.mona.password,
      recovery_code: mona.codes[0],
    });
    expect(started.status).toBe(200);
    const secret = String(started.body.secret);
    // not yet: the phone has not been replaced, a wrong code ends nothing
    expect(await alive(w, phone)).toBe(true);
    const wrong = await own(w, acting, "POST", "/totp/confirm", { code: wrongCodeFor(w, secret) });
    expect(wrong.status).toBe(403);
    expect(await alive(w, phone)).toBe(true);
    const done = await own(w, acting, "POST", "/totp/confirm", { code: codeAt(w, secret) });
    expect(done.status).toBe(200);
    expect(await alive(w, phone)).toBe(false);
    expect(await alive(w, laptop)).toBe(false);
    expect(await alive(w, acting)).toBe(true);
    expect(auditAll(w, "second_factor_enrolled")[0]?.detail).toMatchObject({
      via: "replace",
      sessions_ended: 2,
    });
    await settleMail(w);
    const mails = w.sent.filter(
      (m) => m.to === w.mona.email && /Two-step sign-in is on/.test(m.subject),
    );
    expect(mails).toHaveLength(1);
    expect(mails[0]?.text).toContain("Your other devices were signed out.");
  });

  it("a replace proven with a code ends nothing, and so does a restart with a code after one with a recovery code", async () => {
    const { w, phone, laptop, acting, mona } = await world();
    // started with a recovery code, then restarted with the authenticator's code: the proof of this set-up is the code
    await own(w, acting, "POST", "/totp", {
      password: w.mona.password,
      recovery_code: mona.codes[0],
    });
    const restarted = await own(w, acting, "POST", "/totp", {
      password: w.mona.password,
      code: freshCode(w, mona.secret),
    });
    expect(restarted.status).toBe(200);
    const done = await own(w, acting, "POST", "/totp/confirm", {
      code: codeAt(w, String(restarted.body.secret)),
    });
    expect(done.status).toBe(200);
    expect(await alive(w, phone)).toBe(true);
    expect(await alive(w, laptop)).toBe(true);
    expect(auditAll(w, "second_factor_enrolled")[0]?.detail).not.toHaveProperty("sessions_ended");
    await settleMail(w);
    expect(w.sent.some((m) => /signed out/.test(m.text))).toBe(false);
  });

  it("the set-up a recovery code started is the account path's: a half session of the password step cannot confirm it", async () => {
    const { w, acting, mona } = await world();
    const started = await own(w, acting, "POST", "/totp", {
      password: w.mona.password,
      recovery_code: mona.codes[0],
    });
    const secret = String(started.body.secret);
    const step = await signIn(w, w.mona, await newDevice(), { ip: "10.5.5.5" });
    const token = factorToken(step);
    const lost = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: token,
      recovery_code: mona.codes[1],
      ...onward("replace"),
    });
    expect(lost.body.step).toBe("enroll");
    const viaHalf = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: codeAt(w, secret),
    });
    expect(viaHalf.status).toBe(409);
    expect(viaHalf.body).toEqual({ error: "setup_expired" });
    // the account path's own confirm still works
    const done = await own(w, acting, "POST", "/totp/confirm", { code: codeAt(w, secret) });
    expect(done.status).toBe(200);
  });
});

describe("a set-up at the password step is shown to the administrators (contracts §121.8, review SP4)", () => {
  it("the table says how and from where each factor was set up; the audit has the context and the address", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    w.s.runtime.secondFactor.setPolicy("everyone");
    // Mona at the password step, from an address; Tom from Sign-in security, from another
    const dev = await newDevice();
    const first = await signIn(w, w.mona, dev, { ip: "203.0.113.5" });
    const t = factorToken(first);
    const set = await call(
      w,
      "POST",
      "/api/sign-in/enroll",
      { factor_token: t },
      { ip: "203.0.113.5" },
    );
    const done = await call(
      w,
      "POST",
      "/api/sign-in/enroll/confirm",
      { factor_token: t, code: codeAt(w, String(set.body.secret)) },
      { ip: "203.0.113.5" },
    );
    expect(done.status).toBe(200);
    w.s.runtime.secondFactor.setPolicy("optional");
    const tomTok = await sessionFor(w, w.tom);
    const started = await own(
      w,
      tomTok,
      "POST",
      "/totp",
      { password: w.tom.password },
      { ip: "198.51.100.9" },
    );
    await own(
      w,
      tomTok,
      "POST",
      "/totp/confirm",
      { code: codeAt(w, String(started.body.secret)) },
      { ip: "198.51.100.9" },
    );

    const table = await adminCall(w, admin, "GET", "/api/admin/second-factor");
    const people = table.body.people as Array<Record<string, unknown>>;
    const mona = people.find((p) => p.person_id === w.mona.person_id);
    const tom = people.find((p) => p.person_id === w.tom.person_id);
    expect(mona).toMatchObject({ enrolled_via: "sign_in", enrolled_ip: "203.0.113.5" });
    expect(tom).toMatchObject({ enrolled_via: "account", enrolled_ip: "198.51.100.9" });
    expect(people.find((p) => p.person_id === w.vera.person_id)).toMatchObject({
      enrolled_via: null,
      enrolled_ip: null,
    });
    // the audit: context and address
    const enrolled = auditAll(w, "second_factor_enrolled");
    const atSignIn = enrolled.find((e) => e.who === w.mona.person_id);
    expect(atSignIn?.ip).toBe("203.0.113.5");
    expect(atSignIn?.detail).toMatchObject({ via: "sign_in" });
    // a reset clears it with the row; a later set-up writes its own
    w.s.runtime.secondFactor.removeAll(w.mona.person_id);
    const after = await adminCall(w, admin, "GET", "/api/admin/second-factor");
    expect(
      (after.body.people as Array<Record<string, unknown>>).find(
        (p) => p.person_id === w.mona.person_id,
      ),
    ).toMatchObject({ enrolled_via: null, enrolled_ip: null });
  });
});

describe("the «set up at sign-in» line is sticky (contracts §121.8, review2 N5)", () => {
  /** The administrator's table row of a person. */
  async function row(
    w: SfWorld,
    admin: string,
    personId: string,
  ): Promise<Record<string, unknown>> {
    const table = await adminCall(w, admin, "GET", "/api/admin/second-factor");
    const found = (table.body.people as Array<Record<string, unknown>>).find(
      (p) => p.person_id === personId,
    );
    if (!found) throw new Error("no row");
    return found;
  }

  /** A first set-up at the password step, from an address. */
  async function enrolAt(w: SfWorld, who: { email: string; password: string }, ip: string) {
    const first = await signIn(w, who, await newDevice(), { ip });
    const t = factorToken(first);
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: t }, { ip });
    const secret = String(set.body.secret);
    const done = await call(
      w,
      "POST",
      "/api/sign-in/enroll/confirm",
      { factor_token: t, code: codeAt(w, secret) },
      { ip },
    );
    expect(done.status).toBe(200);
    return { secret, token: String(done.body.token) };
  }

  /** A replace from Sign-in security (password + code), from an address. */
  async function replaceFromAccount(
    w: SfWorld,
    token: string,
    who: { password: string },
    secret: string,
    ip: string,
  ) {
    const started = await own(
      w,
      token,
      "POST",
      "/totp",
      { password: who.password, code: freshCode(w, secret) },
      { ip },
    );
    expect(started.status).toBe(200);
    const next = String(started.body.secret);
    const done = await own(w, token, "POST", "/totp/confirm", { code: codeAt(w, next) }, { ip });
    expect(done.status).toBe(200);
    return next;
  }

  it("a replace from Sign-in security keeps «set up at sign-in» and its address; only an administrator's reset clears them", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    w.s.runtime.secondFactor.setPolicy("everyone");
    const enrolled = await enrolAt(w, w.mona, "203.0.113.5");
    w.s.runtime.secondFactor.setPolicy("optional");
    expect(await row(w, admin, w.mona.person_id)).toMatchObject({
      enrolled_via: "sign_in",
      enrolled_ip: "203.0.113.5",
    });
    // the person, with the password and the old authenticator, replaces it from another address
    const secret2 = await replaceFromAccount(
      w,
      enrolled.token,
      w.mona,
      enrolled.secret,
      "198.51.100.77",
    );
    expect(await row(w, admin, w.mona.person_id)).toMatchObject({
      enrolled_via: "sign_in",
      enrolled_ip: "203.0.113.5",
    });
    // and once more
    await replaceFromAccount(w, enrolled.token, w.mona, secret2, "198.51.100.78");
    expect(await row(w, admin, w.mona.person_id)).toMatchObject({
      enrolled_via: "sign_in",
      enrolled_ip: "203.0.113.5",
    });
    // the audit still records each replace with its own address
    const enrolments = auditAll(w, "second_factor_enrolled").filter(
      (e) => e.who === w.mona.person_id,
    );
    expect(enrolments.map((e) => e.ip).sort()).toEqual(
      ["198.51.100.77", "198.51.100.78", "203.0.113.5"].sort(),
    );
    // an administrator's reset deletes the row, and with it the marker; a later set-up writes its own
    const factorReset = await adminCall(w, admin, "POST", resetPath(w.mona.person_id), {
      password: w.adminWho.password,
    });
    expect(factorReset.status).toBe(204);
    expect(await row(w, admin, w.mona.person_id)).toMatchObject({
      enrolled_via: null,
      enrolled_ip: null,
    });
    const monaTok = await sessionFor(w, w.mona);
    const started = await own(w, monaTok, "POST", "/totp", { password: w.mona.password });
    await own(
      w,
      monaTok,
      "POST",
      "/totp/confirm",
      { code: codeAt(w, String(started.body.secret)) },
      { ip: "192.0.2.9" },
    );
    expect(await row(w, admin, w.mona.person_id)).toMatchObject({
      enrolled_via: "account",
      enrolled_ip: "192.0.2.9",
    });
  });

  it("a person who set up from Sign-in security is not marked by a later replace from there; the line is for the password step only", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const tok = await sessionFor(w, w.tom);
    const started = await own(w, tok, "POST", "/totp", { password: w.tom.password });
    const secret = String(started.body.secret);
    await own(w, tok, "POST", "/totp/confirm", { code: codeAt(w, secret) }, { ip: "198.51.100.9" });
    expect(await row(w, admin, w.tom.person_id)).toMatchObject({
      enrolled_via: "account",
      enrolled_ip: "198.51.100.9",
    });
    await replaceFromAccount(w, tok, w.tom, secret, "198.51.100.10");
    expect(await row(w, admin, w.tom.person_id)).toMatchObject({
      enrolled_via: "replace",
      enrolled_ip: "198.51.100.10",
    });
  });

  it("the lost-phone enrolment at the password step is recorded as «sign_in» with its address, so the line shows for it", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const mona = enrolDirect(w, w.mona.person_id); // set up from Sign-in security, no address
    expect(await row(w, admin, w.mona.person_id)).toMatchObject({ enrolled_via: "account" });
    const ip = "203.0.113.44";
    const step = await signIn(w, w.mona, await newDevice("browser", "New laptop"), { ip });
    const token = factorToken(step);
    const lost = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: token, recovery_code: mona.codes[0], ...onward("replace") },
      { ip },
    );
    expect(lost.body.step).toBe("enroll");
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token }, { ip });
    const done = await call(
      w,
      "POST",
      "/api/sign-in/enroll/confirm",
      { factor_token: token, code: codeAt(w, String(set.body.secret)) },
      { ip },
    );
    expect(done.status).toBe(200);
    expect(await row(w, admin, w.mona.person_id)).toMatchObject({
      enrolled_via: "sign_in",
      enrolled_ip: ip,
    });
    // the audit keeps telling the two apart
    expect(auditAll(w, "second_factor_enrolled")[0]?.detail).toMatchObject({ via: "replace" });
  });
});

describe("new recovery codes are mailed (contracts §121.11, review SP5)", () => {
  it("«Make new recovery codes» mails the person, in their language, with no code in it", async () => {
    const w = await sfWorld();
    await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: w.mona.person_id,
        kind: "update",
        payload: { locale: "es", updated_at: w.s.clock.now() },
      },
    ]);
    const tok = await sessionFor(w, w.mona);
    const { secret } = enrolDirect(w, w.mona.person_id);
    w.sent.length = 0;
    const made = await own(w, tok, "POST", "/recovery-codes", {
      password: w.mona.password,
      code: freshCode(w, secret),
    });
    expect(made.status).toBe(200);
    await settleMail(w);
    const mails = w.sent.filter((m) => m.to === w.mona.email);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toBe(
      "Se hicieron códigos de recuperación nuevos para su cuenta de LineKeeper Up",
    );
    expect(mails[0]?.text).toContain("se hicieron códigos de recuperación nuevos");
    expect(mails[0]?.text).toContain("UTC");
    for (const c of made.body.recovery_codes as string[]) {
      expect(mails[0]?.text).not.toContain(c);
      expect(mails[0]?.text).not.toContain(c.replace(/-/g, ""));
    }
    // English for Tom
    const tomTok = await sessionFor(w, w.tom);
    const tom = enrolDirect(w, w.tom.person_id);
    w.sent.length = 0;
    await own(w, tomTok, "POST", "/recovery-codes", {
      password: w.tom.password,
      code: freshCode(w, tom.secret),
    });
    await settleMail(w);
    expect(w.sent.map((m) => m.subject)).toEqual([
      "New recovery codes were made for your LineKeeper Up account",
    ]);
    expect(w.sent[0]?.text).toContain("new recovery codes were made for your account on");
    expect(w.sent[0]?.text).toContain("The old ones no longer work.");
  });
});
