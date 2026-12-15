// Contracts §121.16 tests 6, 9 and 12: one's own factor (§121.7), the administrators' routes
// (§121.8), the policy against every role, a restore that keeps the live factors (§121.13) and the
// reset that deletes the six tables' rows and nothing else. Over the real app.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PASSWORD_ROLES } from "./runtime.ts";
import {
  FACTOR_ROLES,
  factorRequired,
  SECOND_FACTOR_POLICIES,
  TOTP_LOCK_AFTER,
} from "./second-factor.ts";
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
  scanEverything,
  sessionFor,
  settleMail,
  sfWorld,
  signIn,
  wrongCodeFor,
} from "./second-factor-testkit.ts";
import { pinSignIn, api as stationApi, stationServers, stationWorld } from "./station-testkit.ts";
import { pairClient } from "./testkit.ts";

afterEach(async () => {
  releaseServers();
  for (const s of stationServers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

const MIN = 60_000;

/** A person who signs in by invite only: a session without a password. */
async function pairedWithoutPassword(
  w: SfWorld,
  name: string,
  role: "operator" | "technician" | "manager",
): Promise<string> {
  const person = await w.s.runtime.createPerson({ name, role });
  if (!("person_id" in person)) throw new Error("person");
  const invite = await w.s.runtime.createInvite(person.person_id, 60_000);
  return (await pairClient(w.s, invite.code)).token;
}

describe("GET /api/session/second-factor and who may use the routes (contracts §121.7)", () => {
  it("tells a person with a password where they stand", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    const off = await own(w, token, "GET", "");
    expect(off.status).toBe(200);
    expect(off.body).toEqual({
      eligible: true,
      required: false,
      policy: "optional",
      state: "off",
      enrolled_at: null,
      recovery_codes_left: 0,
      passkeys: [],
      passkey_url: null,
    });
    expect(off.headers.get("Cache-Control")).toBe("no-store");
    enrolDirect(w, w.mona.person_id);
    w.s.runtime.secondFactor.setPolicy("managers");
    const on = await own(w, token, "GET", "");
    expect(on.body).toMatchObject({
      eligible: true,
      required: true,
      policy: "managers",
      state: "on",
      enrolled_at: w.s.clock.now(),
      recovery_codes_left: 10,
    });
  });

  it("a person with no password is not eligible; an operator, a station, no session and an old client are refused", async () => {
    const w = await sfWorld();
    const nora = await pairedWithoutPassword(w, "Nina NoPassword", "technician");
    const got = await own(w, nora, "GET", "");
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ eligible: false, state: "off" });
    for (const [method, tail] of [
      ["POST", "/totp"],
      ["POST", "/totp/confirm"],
      ["POST", "/remove"],
      ["POST", "/recovery-codes"],
    ] as const) {
      const res = await own(w, nora, method, tail, { password: "x", code: "123456" });
      expect(res.status, `${method} ${tail}`).toBe(409);
      expect(res.body).toEqual({ error: "no_password" });
    }
    const olga = await pairedWithoutPassword(w, "Olga Operator", "operator");
    const op = await own(w, olga, "POST", "/totp", { password: "x" });
    expect(op.status).toBe(403);
    expect(op.body).toEqual({ error: "role_not_eligible" });
    expect((await own(w, olga, "GET", "")).body).toMatchObject({ eligible: false });
    expect((await own(w, "", "GET", "")).status).toBe(401);
    const old = await call(w, "GET", "/api/session/second-factor", undefined, {
      token: await sessionFor(w, w.mona),
      headers: { "X-Lkup-Client": "0.1.0" },
    });
    expect(old.status).toBe(426);
    w.s.runtime.restoring = true;
    expect((await own(w, "x", "GET", "")).status).toBe(503);
    w.s.runtime.restoring = false;
  });

  it("a station session is forbidden", async () => {
    const w = await stationWorld();
    const signedIn = await pinSignIn(w, w.ann, "1234");
    expect(signedIn.status).toBe(200);
    const token = String(signedIn.body.token);
    for (const [method, path] of [
      ["GET", "/api/session/second-factor"],
      ["POST", "/api/session/second-factor/totp"],
      ["POST", "/api/session/second-factor/remove"],
    ] as const) {
      const res = await stationApi(w.s, method, path, method === "GET" ? undefined : {}, token);
      expect(res.status, path).toBe(403);
      expect(res.body).toEqual({ error: "forbidden" });
    }
  });
});

describe("setting up from Sign-in security (contracts §121.7)", () => {
  it("password → secret → code → ten recovery codes; a wrong password is refused and audited", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    const missing = await own(w, token, "POST", "/totp", {});
    expect(missing.status).toBe(400);
    const bad = await own(w, token, "POST", "/totp", { password: "not the password" });
    expect(bad.status).toBe(403);
    expect(bad.body).toEqual({ error: "bad_credentials" });
    expect(auditAll(w, "sign_in_failed")[0]?.detail).toEqual({
      reason: "wrong_current_password",
      context: "second_factor",
    });
    const started = await own(w, token, "POST", "/totp", { password: w.mona.password });
    expect(started.status).toBe(200);
    const secret = String(started.body.secret);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(started.body.otpauth_uri).toContain(`secret=${secret}`);
    const wrong = await own(w, token, "POST", "/totp/confirm", { code: wrongCodeFor(w, secret) });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toEqual({ error: "wrong_code" });
    const done = await own(w, token, "POST", "/totp/confirm", { code: codeAt(w, secret) });
    expect(done.status).toBe(200);
    expect(done.body.clock_offset_s).toBe(0);
    expect(done.body.recovery_codes).toHaveLength(10);
    const state = await own(w, token, "GET", "");
    expect(state.body).toMatchObject({ state: "on", recovery_codes_left: 10 });
    expect(auditAll(w, "second_factor_enrolled")[0]?.detail).toMatchObject({ via: "account" });
    expect(auditAll(w, "recovery_codes_made")[0]?.detail).toMatchObject({ count: 10 });
    await settleMail(w);
    expect(w.sent.map((m) => m.subject)).toEqual([
      "Two-step sign-in is on for your LineKeeper Up account",
    ]);
    // the next sign-in asks for the code
    const next = await signIn(w, w.mona, await newDevice());
    expect(next.body.step).toBe("second_factor");
  });

  it("confirming without a start, or after ten minutes, is 409 setup_expired; a malformed code is 400", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    expect((await own(w, token, "POST", "/totp/confirm", { code: "123456" })).body).toEqual({
      error: "setup_expired",
    });
    expect((await own(w, token, "POST", "/totp/confirm", { code: "12" })).status).toBe(400);
    const started = await own(w, token, "POST", "/totp", { password: w.mona.password });
    const secret = String(started.body.secret);
    w.s.clock.advance(10 * MIN + 1000);
    const late = await own(w, token, "POST", "/totp/confirm", { code: codeAt(w, secret) });
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ error: "setup_expired" });
  });

  it("a phone minutes off is accepted and the answer says by how much", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    const started = await own(w, token, "POST", "/totp", { password: w.mona.password });
    const secret = String(started.body.secret);
    const done = await own(w, token, "POST", "/totp/confirm", { code: codeAt(w, secret, -3) });
    expect(done.status).toBe(200);
    expect(done.body.clock_offset_s).toBe(-90);
  });
});

describe("changing one's own factor needs the password and a current factor (contracts §121.7)", () => {
  it("replace: a code (or a recovery code) first; the old recovery codes stay; the old authenticator dies", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    const old = enrolDirect(w, w.mona.person_id);
    // no proof of the factor
    expect((await own(w, token, "POST", "/totp", { password: w.mona.password })).status).toBe(400);
    // a wrong code
    const wrong = await own(w, token, "POST", "/totp", {
      password: w.mona.password,
      code: wrongCodeFor(w, old.secret),
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toEqual({ error: "wrong_code" });
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.failures).toBe(1);
    // a right one
    const started = await own(w, token, "POST", "/totp", {
      password: w.mona.password,
      code: freshCode(w, old.secret),
    });
    expect(started.status).toBe(200);
    const secret = String(started.body.secret);
    expect(secret).not.toBe(old.secret);
    // until it is confirmed the old authenticator still works
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.totp_secret).toBe(old.secret);
    const done = await own(w, token, "POST", "/totp/confirm", { code: codeAt(w, secret) });
    expect(done.status).toBe(200);
    expect(done.body.recovery_codes).toBeNull();
    expect(w.s.runtime.secondFactor.recoveryLeft(w.mona.person_id)).toBe(10);
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)).toMatchObject({
      totp_secret: secret,
      failures: 0,
    });
    expect(auditAll(w, "second_factor_enrolled")[0]?.detail).toMatchObject({ via: "replace" });
    // a recovery code is a proof too, and is used up
    const viaRecovery = await own(w, token, "POST", "/totp", {
      password: w.mona.password,
      recovery_code: old.codes[0],
    });
    expect(viaRecovery.status).toBe(200);
    expect(w.s.runtime.secondFactor.recoveryLeft(w.mona.person_id)).toBe(9);
    const wrongRecovery = await own(w, token, "POST", "/totp", {
      password: w.mona.password,
      recovery_code: "AAAA-AAAA-AAAA",
    });
    expect(wrongRecovery.status).toBe(403);
    expect(wrongRecovery.body).toEqual({ error: "wrong_recovery_code" });
    expect(
      auditAll(w, "second_factor_failed").map((e) => [
        e.detail?.method,
        e.detail?.reason,
        e.detail?.context,
      ]),
    ).toEqual([
      ["recovery_code", "wrong_recovery_code", "account"],
      ["totp", "wrong_code", "account"],
    ]);
  });

  it("turn off: refused while the policy requires it or when there is none; the proof removes TOTP and the codes", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    expect(
      (await own(w, token, "POST", "/remove", { password: w.mona.password, code: "123456" })).body,
    ).toEqual({
      error: "no_second_factor",
    });
    const { secret } = enrolDirect(w, w.mona.person_id);
    w.s.runtime.secondFactor.setPolicy("managers");
    const required = await own(w, token, "POST", "/remove", {
      password: w.mona.password,
      code: freshCode(w, secret),
    });
    expect(required.status).toBe(409);
    expect(required.body).toEqual({ error: "second_factor_required" });
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    w.s.runtime.secondFactor.setPolicy("admins");
    expect((await own(w, token, "POST", "/remove", { password: w.mona.password })).status).toBe(
      400,
    );
    expect(
      (
        await own(w, token, "POST", "/remove", {
          password: "nope nope nope",
          code: freshCode(w, secret),
        })
      ).status,
    ).toBe(403);
    const off = await own(w, token, "POST", "/remove", {
      password: w.mona.password,
      code: freshCode(w, secret),
    });
    expect(off.status).toBe(204);
    const store = w.s.runtime.secondFactor;
    expect(store.has(w.mona.person_id)).toBe(false);
    expect(store.recoveryLeft(w.mona.person_id)).toBe(0);
    expect((await own(w, token, "GET", "")).body).toMatchObject({
      state: "off",
      recovery_codes_left: 0,
    });
    expect(auditAll(w, "second_factor_removed")[0]?.detail).toEqual({ by: "self" });
    await settleMail(w);
    const mail = w.sent.at(-1);
    expect(mail?.subject).toBe("Two-step sign-in was turned off for your LineKeeper Up account");
    expect(mail?.text).toContain("by you");
    // and a sign-in needs no step any more
    expect("step" in (await signIn(w, w.mona, await newDevice())).body).toBe(false);
  });

  it("new recovery codes void the old ones; they need the proof; the answer is the only place they are", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    expect(
      (
        await own(w, token, "POST", "/recovery-codes", {
          password: w.mona.password,
          code: "123456",
        })
      ).body,
    ).toEqual({ error: "no_second_factor" });
    const { secret, codes } = enrolDirect(w, w.mona.person_id);
    expect(
      (await own(w, token, "POST", "/recovery-codes", { password: w.mona.password })).status,
    ).toBe(400);
    const made = await own(w, token, "POST", "/recovery-codes", {
      password: w.mona.password,
      code: freshCode(w, secret),
    });
    expect(made.status).toBe(200);
    const fresh = made.body.recovery_codes as string[];
    expect(fresh).toHaveLength(10);
    expect(fresh.some((c) => codes.includes(c))).toBe(false);
    const store = w.s.runtime.secondFactor;
    expect(store.useRecoveryCode(w.mona.person_id, codes[0])).toBe(false);
    expect(store.useRecoveryCode(w.mona.person_id, fresh[0])).toBe(true);
    expect((await own(w, token, "GET", "")).body).toMatchObject({ recovery_codes_left: 9 });
    expect(JSON.stringify(await own(w, token, "GET", ""))).not.toContain(fresh[1] ?? "?");
    expect(auditAll(w, "recovery_codes_made")[0]?.detail).toMatchObject({
      count: 10,
      context: "account",
    });
  });

  it("5 wrong proofs per 5 minutes per person: the sixth call is 429, even with the right proof", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    for (let i = 0; i < 5; i++) {
      const res = await own(w, token, "POST", "/totp", { password: "nope nope nope" });
      expect(res.status).toBe(403);
    }
    const blocked = await own(w, token, "POST", "/totp", { password: w.mona.password });
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({ error: "too_many_attempts" });
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    w.s.clock.advance(5 * MIN + 1000);
    expect((await own(w, token, "POST", "/totp", { password: w.mona.password })).status).toBe(200);
  });

  it("wrong codes from a session count towards the lock; locked, a recovery code still proves", async () => {
    const w = await sfWorld();
    const token = await sessionFor(w, w.mona);
    const { secret, codes } = enrolDirect(w, w.mona.person_id);
    const wrong = wrongCodeFor(w, secret);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 5; i++) {
        const res = await own(w, token, "POST", "/totp", {
          password: w.mona.password,
          code: wrong,
        });
        expect(res.status).toBe(403);
      }
      w.s.clock.advance(6 * MIN);
    }
    const store = w.s.runtime.secondFactor;
    expect(store.row(w.mona.person_id)).toMatchObject({ failures: TOTP_LOCK_AFTER });
    expect(store.stateOf(w.mona.person_id)).toBe("locked");
    expect(auditAll(w, "second_factor_locked")[0]?.detail).toMatchObject({ context: "account" });
    const locked = await own(w, token, "POST", "/totp", {
      password: w.mona.password,
      code: freshCode(w, secret),
    });
    expect(locked.status).toBe(403);
    expect(locked.body).toMatchObject({ error: "factor_locked", methods: ["recovery_code"] });
    expect((await own(w, token, "GET", "")).body).toMatchObject({ state: "locked" });
    const unlocked = await own(w, token, "POST", "/totp", {
      password: w.mona.password,
      recovery_code: codes[0],
    });
    expect(unlocked.status).toBe(200);
    expect(store.stateOf(w.mona.person_id)).toBe("on");
    await settleMail(w);
    expect(w.sent.map((m) => m.subject)).toContain(
      "Two-step codes are blocked on your LineKeeper Up account",
    );
  });
});

describe("the administrators' routes (contracts §121.8)", () => {
  it("are admins only: a manager, a technician and a viewer get 403, no session 401, an old client 426, a restore 503", async () => {
    const w = await sfWorld();
    const X = "01K00000000000000000000000";
    const routes = [
      ["GET", "/api/admin/second-factor", undefined],
      ["PATCH", "/api/admin/second-factor", { policy: "optional" }],
      ["POST", `/api/admin/people/${X}/second-factor/reset`, undefined],
    ] as const;
    const admin = await sessionFor(w, w.adminWho);
    for (const who of [w.mona, w.tom, w.vera]) {
      const token = await sessionFor(w, who);
      for (const [method, path, body] of routes) {
        const res = await adminCall(w, token, method, path, body);
        expect(res.status, `${who.name} ${method} ${path}`).toBe(403);
        expect(res.body).toEqual({ error: "forbidden" });
      }
    }
    for (const [method, path, body] of routes) {
      expect((await call(w, method, path, body)).status, path).toBe(401);
      const old = await call(w, method, path, body, {
        token: admin,
        headers: { "X-Lkup-Client": "0.1.0" },
      });
      expect(old.status, path).toBe(426);
      w.s.runtime.restoring = true;
      expect((await call(w, method, path, body, { token: admin })).status, path).toBe(503);
      w.s.runtime.restoring = false;
    }
    // p8 lists the three routes (the e2e proves an operator is refused too)
    const p8 = readFileSync(
      join(import.meta.dirname, "../../../../e2e/tests/pilot/p8-operator-isolation.spec.ts"),
      "utf8",
    );
    for (const line of [
      '["GET", "/api/admin/second-factor"]',
      '["PATCH", "/api/admin/second-factor"]',
      "second-factor/reset`]",
    ]) {
      expect(p8, line).toContain(line);
    }
    // p8 writes the made-up id as a template placeholder
    expect(p8).toContain(
      `["POST", \`/api/admin/people/${String.fromCharCode(36)}{X}/second-factor/reset\`]`,
    );
  });

  it("GET lists the people who have a password or a factor, by name, with their state", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    enrolDirect(w, w.mona.person_id);
    w.s.runtime.secondFactor.setPolicy("managers");
    const res = await adminCall(w, admin, "GET", "/api/admin/second-factor");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.body).toMatchObject({
      policy: "managers",
      passkey_rp_id: null,
      passkey_choices: [],
    });
    const people = res.body.people as Array<Record<string, unknown>>;
    expect(people.map((p) => p.name)).toEqual([
      "Admin",
      "Mona Manager",
      "Tom Technician",
      "Vera Viewer",
    ]);
    const mona = people.find((p) => p.name === "Mona Manager");
    expect(mona).toEqual({
      person_id: w.mona.person_id,
      name: "Mona Manager",
      email: "mona@plant.example",
      role: "manager",
      has_password: true,
      state: "on",
      enrolled_at: w.s.clock.now(),
      enrolled_via: "account",
      enrolled_ip: null,
      recovery_codes_left: 10,
      passkeys: 0,
      required: true,
    });
    expect(people.find((p) => p.name === "Tom Technician")).toMatchObject({
      state: "off",
      required: false,
      recovery_codes_left: 0,
    });
    expect(people.find((p) => p.name === "Admin")).toMatchObject({ required: true });
    // the people list of the admin API carries the state too
    const list = await adminCall(w, admin, "GET", "/api/admin/people");
    const rows = list.body.people as Array<{ person_id: string; second_factor: string }>;
    expect(rows.find((p) => p.person_id === w.mona.person_id)?.second_factor).toBe("on");
    expect(rows.find((p) => p.person_id === w.tom.person_id)?.second_factor).toBe("off");
  });

  it("PATCH sets the policy: a list of four, enrol_first, one audit row per real change", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const patch = (body: unknown) => adminCall(w, admin, "PATCH", "/api/admin/second-factor", body);
    expect((await patch({ policy: "sometimes" })).status).toBe(400);
    expect((await patch({ policy: 7 })).status).toBe(400);
    const addr = await patch({ passkey_rp_id: "plant.lan" });
    expect(addr.status).toBe(400);
    expect(addr.body).toEqual({ error: "invalid", reason: "passkey_address_invalid" });
    expect((await patch({ passkey_rp_id: null })).status).toBe(200);
    // the admin has no factor: a policy that asks one of admins is refused
    for (const policy of ["admins", "managers", "everyone"]) {
      const res = await patch({ policy });
      expect(res.status, policy).toBe(409);
      expect(res.body).toEqual({ error: "enrol_first" });
    }
    expect(w.s.runtime.secondFactor.policy()).toBe("optional");
    expect(auditAll(w, "second_factor_policy_set")).toEqual([]);
    // technicians and viewers are not asked: that policy is fine
    enrolDirect(w, w.adminWho.person_id);
    const set = await patch({ policy: "everyone" });
    expect(set.status).toBe(200);
    expect(set.body.policy).toBe("everyone");
    expect(w.s.runtime.secondFactor.policy()).toBe("everyone");
    await patch({ policy: "everyone" });
    await patch({});
    const rows = auditAll(w, "second_factor_policy_set");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toEqual({ policy: "everyone", passkey_rp_id: null });
    expect(rows[0]?.who).toBe(w.adminWho.person_id);
    await patch({ policy: "optional" });
    expect(auditAll(w, "second_factor_policy_set")).toHaveLength(2);
  });

  it("an administrator with no password (the Mac app's, signed in by an invite) can set the policy: no sign-in will ask them", async () => {
    const w = await sfWorld();
    const mac = await w.s.runtime.createPerson({ name: "Mac Admin", role: "admin" });
    if (!("person_id" in mac)) throw new Error("person");
    const invite = await w.s.runtime.createInvite(mac.person_id, 60_000);
    const token = (await pairClient(w.s, invite.code)).token;
    const withPassword = await sessionFor(w, w.adminWho);
    const set = await adminCall(w, token, "PATCH", "/api/admin/second-factor", {
      policy: "admins",
    });
    expect(set.status).toBe(200);
    expect(set.body.policy).toBe("admins");
    // and they can reset anyone else; their own factor would go through the CLI
    enrolDirect(w, w.mona.person_id);
    expect(
      (
        await adminCall(
          w,
          token,
          "POST",
          `/api/admin/people/${w.mona.person_id}/second-factor/reset`,
        )
      ).status,
    ).toBe(204);
    // an administrator who does have a password is still sent to set up first
    await adminCall(w, withPassword, "PATCH", "/api/admin/second-factor", { policy: "optional" });
    const refused = await adminCall(w, withPassword, "PATCH", "/api/admin/second-factor", {
      policy: "admins",
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: "enrol_first" });
  });

  it("reset: 404 for the unknown and the deleted, 409 for oneself, 204 and nothing for a person with no factor", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const reset = (id: string) =>
      adminCall(w, admin, "POST", `/api/admin/people/${id}/second-factor/reset`, {
        password: w.adminWho.password,
      });
    expect((await reset("01K00000000000000000000000")).status).toBe(404);
    expect((await reset("01K00000000000000000000000")).body).toEqual({ error: "person_not_found" });
    const self = await reset(w.adminWho.person_id);
    expect(self.status).toBe(409);
    expect(self.body).toEqual({ error: "own_factor" });
    const none = await reset(w.tom.person_id);
    expect(none.status).toBe(204);
    expect(auditAll(w, "second_factor_reset")).toEqual([]);
    const gone = await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: w.vera.person_id,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    expect(gone.rejected).toEqual([]);
    expect((await reset(w.vera.person_id)).status).toBe(404);
  });

  it("reset deletes the person's rows of the six tables and nothing else; audited and mailed", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const db = w.s.runtime.db;
    const rows = (personId: string) =>
      Object.fromEntries(
        [
          "second_factor",
          "second_factor_setup",
          "recovery_code",
          "sign_in_challenge",
          "passkey",
          "webauthn_challenge",
        ].map((t) => [
          t,
          db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE person_id = $p`, {
            p: personId,
          })?.n,
        ]),
      );
    const seed = async (personId: string, who: { email: string; password: string }) => {
      const { secret } = enrolDirect(w, personId);
      w.s.runtime.secondFactor.startSetup(personId, "account");
      await signIn(w, who, await newDevice()); // an open half session
      const now = w.s.clock.now();
      db.run(
        "INSERT INTO passkey (id, person_id, rp_id, public_key, alg, sign_count, transports, name, created_at) VALUES ($id, $p, 'plant.lan', 'pk', -7, 0, NULL, 'Key', $now)",
        { id: `cred-${personId}`, p: personId, now },
      );
      db.run(
        "INSERT INTO webauthn_challenge (id, challenge, purpose, person_id, rp_id, session_id, sign_in_id, created_at, expires_at) VALUES ($id, $c, 'register', $p, 'plant.lan', NULL, NULL, $now, $exp)",
        { id: `ch-${personId}`, c: `challenge-${personId}`, p: personId, now, exp: now + MIN },
      );
      return secret;
    };
    const monaSession = await sessionFor(w, w.mona); // opened before the factor: they stay with sign_out: false
    await seed(w.mona.person_id, w.mona);
    await seed(w.tom.person_id, w.tom);
    expect(Object.values(rows(w.mona.person_id))).toEqual([1, 1, 10, 1, 1, 1]);
    const other = JSON.stringify(rows(w.tom.person_id));
    const before = {
      secrets: db.all("SELECT * FROM person_secret"),
      sessions: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM session")?.n,
      people: db.all("SELECT id FROM person"),
    };
    const res = await adminCall(
      w,
      admin,
      "POST",
      `/api/admin/people/${w.mona.person_id}/second-factor/reset`,
      // the sessions stay when the administrator clears the box (review SP1: by default they end)
      { password: w.adminWho.password, sign_out: false },
    );
    expect(res.status).toBe(204);
    expect(Object.values(rows(w.mona.person_id))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(JSON.stringify(rows(w.tom.person_id))).toBe(other);
    expect(db.all("SELECT * FROM person_secret")).toEqual(before.secrets);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM session")?.n).toBe(before.sessions);
    expect(db.all("SELECT id FROM person")).toEqual(before.people);
    expect((await call(w, "GET", "/api/session", undefined, { token: monaSession })).status).toBe(
      200,
    );
    const audit = auditAll(w, "second_factor_reset");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      who: w.adminWho.person_id,
      detail: { target: w.mona.person_id, by: "admin" },
    });
    await settleMail(w);
    const mail = w.sent.filter((m) => m.to === "mona@plant.example").at(-1);
    expect(mail?.subject).toBe("Two-step sign-in was turned off for your LineKeeper Up account");
    expect(mail?.text).toContain("Admin");
    // the person signs in with the password alone again (nothing is required)
    expect("step" in (await signIn(w, w.mona, await newDevice())).body).toBe(false);
  });

  it("with the policy on, a reset sends the person through the set-up at their next password sign-in", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    enrolDirect(w, w.mona.person_id);
    const adminFactor = enrolDirect(w, w.adminWho.person_id);
    w.s.runtime.secondFactor.setPolicy("managers");
    // the administrator has a factor: the reset asks their code as well (review SP2)
    await adminCall(w, admin, "POST", `/api/admin/people/${w.mona.person_id}/second-factor/reset`, {
      password: w.adminWho.password,
      code: freshCode(w, adminFactor.secret),
    });
    const next = await signIn(w, w.mona, await newDevice());
    expect(next.body.step).toBe("enroll");
    // a lost phone and no recovery codes: the administrator's reset is the way back in
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
  });
});

describe("the policy against every role (contracts §121.16 test 6)", () => {
  it("every policy × viewer, technician, manager, admin: asked exactly when factorRequired says; a person with no password cannot sign in", async () => {
    expect([...FACTOR_ROLES]).toEqual([...PASSWORD_ROLES]);
    const w = await sfWorld();
    const people = [
      { who: w.vera, role: "viewer" as const },
      { who: w.tom, role: "technician" as const },
      { who: w.mona, role: "manager" as const },
      { who: w.adminWho, role: "admin" as const },
    ];
    for (const policy of SECOND_FACTOR_POLICIES) {
      w.s.runtime.secondFactor.setPolicy(policy);
      for (const { who, role } of people) {
        const res = await signIn(w, who, await newDevice());
        const asked = res.body.step === "enroll";
        expect(res.status, `${policy} × ${role}`).toBe(200);
        expect(asked, `${policy} × ${role}`).toBe(factorRequired(policy, role));
        if (!asked) expect(typeof res.body.token).toBe("string");
      }
      const nora = await signIn(
        w,
        { email: w.nora.email, password: "whatever 12345" },
        await newDevice(),
      );
      expect(nora.status).toBe(403);
      expect(nora.body).toEqual({ error: "bad_credentials" });
    }
  });

  it("a factor that exists is asked for under any policy, even optional", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.tom.person_id);
    for (const policy of SECOND_FACTOR_POLICIES) {
      w.s.runtime.secondFactor.setPolicy(policy);
      const res = await signIn(w, w.tom, await newDevice());
      expect(res.body.step).toBe("second_factor");
    }
  });

  it("a required person is taken through enrol at sign-in and is then asked for the code like anyone", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("managers");
    const enrolled = await enrolThroughSignIn(w, w.mona);
    expect(enrolled.recovery_codes).toHaveLength(10);
    const again = await signIn(w, w.mona, await newDevice());
    expect(again.body.step).toBe("second_factor");
    // a technician is untouched
    expect("step" in (await signIn(w, w.tom, await newDevice())).body).toBe(false);
  });
});

describe("a restore keeps the live factors (contracts §121.13, test 9)", () => {
  it("a reset after the snapshot stays; an enrolment after it stays; the policy; the half sessions and set-ups are gone", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const store = w.s.runtime.secondFactor;
    const mona = enrolDirect(w, w.mona.person_id);
    store.setPolicy("optional");
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    // after the snapshot: Mona is reset, Tom enrols, the policy changes, a half session and a set-up are open
    expect(
      (
        await adminCall(
          w,
          admin,
          "POST",
          `/api/admin/people/${w.mona.person_id}/second-factor/reset`,
          { password: w.adminWho.password },
        )
      ).status,
    ).toBe(204);
    const tom = enrolDirect(w, w.tom.person_id);
    store.setPolicy("managers");
    const handle = factorToken(await signIn(w, w.tom, await newDevice()));
    store.startSetup(w.vera.person_id, "account");
    w.s.clock.advance(1000);

    const res = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in res).toBe(false);

    // the reset is not undone
    expect(store.has(w.mona.person_id)).toBe(false);
    expect(store.recoveryLeft(w.mona.person_id)).toBe(0);
    // the enrolment stays, with the secret and the codes it had
    expect(store.row(w.tom.person_id)?.totp_secret).toBe(tom.secret);
    expect(store.recoveryLeft(w.tom.person_id)).toBe(10);
    expect(store.useRecoveryCode(w.tom.person_id, tom.codes[0])).toBe(true);
    // the policy
    expect(store.policy()).toBe("managers");
    // the half sessions and set-ups of the world before the restore are gone
    expect(w.s.runtime.db.all("SELECT 1 FROM sign_in_challenge")).toEqual([]);
    expect(w.s.runtime.db.all("SELECT 1 FROM second_factor_setup")).toEqual([]);
    expect(
      (await call(w, "POST", "/api/sign-in/factor", { factor_token: handle, code: "123456" }))
        .status,
    ).toBe(401);
    // Mona's old authenticator is dead
    expect(mona.secret).not.toBe("");
    const step = await signIn(w, w.mona, await newDevice());
    expect(step.body.step).toBe("enroll");
  });

  it("a person made after the snapshot is not in the restored file: their factor is dropped, nothing breaks", async () => {
    const w = await sfWorld();
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    const zed = await w.s.runtime.createPerson({
      name: "Zed Late",
      role: "manager",
      email: "zed@plant.example",
    });
    if (!("person_id" in zed)) throw new Error("person");
    await w.s.runtime.setPassword(zed.person_id, "zed password 1");
    enrolDirect(w, zed.person_id);
    w.s.clock.advance(1000);
    const res = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in res).toBe(false);
    expect(w.s.runtime.db.all("SELECT * FROM second_factor")).toEqual([]);
    expect(w.s.runtime.db.all("SELECT * FROM recovery_code")).toEqual([]);
  });

  it("with the journal the late person comes back and so does their factor", async () => {
    const w = await sfWorld();
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    const zed = await w.s.runtime.createPerson({
      name: "Zed Late",
      role: "manager",
      email: "zed@plant.example",
    });
    if (!("person_id" in zed)) throw new Error("person");
    const { secret } = enrolDirect(w, zed.person_id);
    w.s.clock.advance(1000);
    w.s.runtime.journal.exportNow();
    const res = await w.s.runtime.restore({ file: snap.file, journal: true });
    expect("ok" in res).toBe(false);
    expect(w.s.runtime.livePerson(zed.person_id)).toBe(true);
    expect(w.s.runtime.secondFactor.row(zed.person_id)?.totp_secret).toBe(secret);
  });
});

describe("no secret in any answer of the new routes (contracts §121.14)", () => {
  it("after set-ups, changes, a reset and a restore, the codes and handles are in no file, log, mail or answer", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const token = await sessionFor(w, w.mona);
    const started = await own(w, token, "POST", "/totp", { password: w.mona.password });
    const secret = String(started.body.secret);
    const done = await own(w, token, "POST", "/totp/confirm", { code: codeAt(w, secret) });
    const codes = [...(done.body.recovery_codes as string[])];
    const more = await own(w, token, "POST", "/recovery-codes", {
      password: w.mona.password,
      code: freshCode(w, secret),
    });
    const newer = more.body.recovery_codes as string[];
    const handle = factorToken(await signIn(w, w.mona, await newDevice()));
    const texts = [
      JSON.stringify(await own(w, token, "GET", "")),
      JSON.stringify(await adminCall(w, admin, "GET", "/api/admin/second-factor")),
      JSON.stringify(await adminCall(w, admin, "GET", "/api/admin/people")),
    ];
    await adminCall(w, admin, "POST", `/api/admin/people/${w.mona.person_id}/second-factor/reset`, {
      password: w.adminWho.password,
    });
    await settleMail(w);
    texts.push(JSON.stringify(await adminCall(w, admin, "GET", "/api/admin/second-factor")));
    // the codes of the first set were voided by the second; the second set by the reset
    await scanEverything(
      w,
      {
        codes: [
          ...codes,
          ...newer,
          ...codes.map((c) => c.replace(/-/g, "")),
          ...newer.map((c) => c.replace(/-/g, "")),
        ],
        handles: [handle],
        secrets: [secret],
        extra: [token, admin],
      },
      texts,
    );
  });
});
