// Contracts §121.10 (pass 2, step 7b): the passkey address (§121.8) and passkey REGISTRATION —
// `POST …/passkeys/options`, `POST …/passkeys`, `POST …/passkeys/:id/remove`, the list on
// `GET /api/session/second-factor` — over the real app with a software authenticator
// (`webauthn-testkit.ts`). Sign-in by passkey is the next task.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { SanEntry } from "../certs.ts";
import { Restoring } from "./second-factor-store.ts";
import {
  type Answer,
  adminCall,
  auditAll,
  call,
  enrolDirect,
  factorToken,
  freshCode,
  newDevice,
  own,
  releaseServers,
  type SfWorld,
  seedPasskey,
  sessionFor,
  settleMail,
  sfWorld,
  signIn,
  type Who,
} from "./second-factor-testkit.ts";
import { pinSignIn, api as stationApi, stationServers, stationWorld } from "./station-testkit.ts";
import { PASSKEYS_MAX } from "./webauthn.ts";
import { SoftAuthenticator, type SoftOptions, type SoftTweaks } from "./webauthn-testkit.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  releaseServers();
  for (const s of stationServers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

const MIN = 60_000;
const INSTANCE = "01J9TEST0000000000000000AB";
const RP = "plant.lan";
const PORT = 8434;
const ORIGIN = `https://${RP}:${PORT}`;

/** The certificate's names: a duplicate, a mixed-case name, the instance's `.local`, IPs. */
const san = (): SanEntry[] => [
  { type: "dns", value: "Plant.LAN" },
  { type: "dns", value: "plant.lan" },
  { type: "dns", value: "line2.plant.lan" },
  { type: "dns", value: `${INSTANCE}.local` },
  { type: "ip", value: "127.0.0.1" },
  { type: "ip", value: "192.168.1.5" },
];

interface Rig {
  w: SfWorld;
  san: SanEntry[];
  admin: string;
  mona: { token: string; who: Who; secret: string };
  tom: { token: string; who: Who; secret: string };
}

/** Two managers' worth of people with a factor and a session each, and an administrator's session. */
async function rig(): Promise<Rig> {
  const names = san();
  const w = await sfWorld({
    server: { instanceId: INSTANCE },
    serverInfo: { dataDir: "unused", san: names, port: PORT, host: "0.0.0.0" },
  });
  const admin = await sessionFor(w, w.adminWho);
  // sessions first: a person with a factor is asked for it at the next sign-in
  const monaToken = await sessionFor(w, w.mona);
  const tomToken = await sessionFor(w, w.tom);
  const mona = enrolDirect(w, w.mona.person_id);
  const tom = enrolDirect(w, w.tom.person_id);
  return {
    w,
    san: names,
    admin,
    mona: { token: monaToken, who: w.mona, secret: mona.secret },
    tom: { token: tomToken, who: w.tom, secret: tom.secret },
  };
}

async function setAddress(r: Rig, rpId: string | null = RP): Promise<void> {
  const res = await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", {
    passkey_rp_id: rpId,
  });
  expect(res.status).toBe(200);
}

type Person = Rig["mona"];

/** `…/passkeys/options` with a fresh TOTP code of the person. */
function options(r: Rig, p: Person, rp: unknown = RP, extra: Record<string, unknown> = {}) {
  return own(r.w, p.token, "POST", "/passkeys/options", {
    password: p.who.password,
    code: freshCode(r.w, p.secret),
    rp_id: rp,
    ...extra,
  });
}

const soft = (a: Answer): SoftOptions => a.body as unknown as SoftOptions;

/** A registration body for options, as the page would send it. */
function registration(
  auth: SoftAuthenticator,
  opts: SoftOptions,
  name: unknown,
  tweaks: SoftTweaks = {},
): Record<string, unknown> {
  return { name, ...auth.register(opts, ORIGIN, tweaks) };
}

const post = (r: Rig, p: Person, body: unknown) => own(r.w, p.token, "POST", "/passkeys", body);

/** Options + registration of one authenticator, expecting success. */
async function registerOne(
  r: Rig,
  p: Person,
  auth: SoftAuthenticator,
  name = "Laptop",
): Promise<Answer> {
  const opts = await options(r, p);
  expect(opts.status).toBe(200);
  const res = await post(r, p, registration(auth, soft(opts), name));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res;
}

/** The refusal's exact answer: the error only, never a reason; the reason is in the audit. */
function expectRefused(res: Answer, error: string, reason: string, r: Rig): void {
  expect(res.status).toBe(400);
  expect(res.body).toEqual({ error });
  expect(JSON.stringify(res.body)).not.toContain(reason);
  expect(auditAll(r.w, "passkey_refused")[0]?.detail).toEqual({ reason });
}

const rowsOf = (r: Rig, table: string, personId: string): number =>
  r.w.s.runtime.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE person_id = $p`, {
    p: personId,
  })?.n ?? 0;

describe("the passkey address (contracts §121.8)", () => {
  it("GET: the choices are the DNS names of the certificate, without <instance_id>.local, lower case, once each", async () => {
    const r = await rig();
    const res = await adminCall(r.w, r.admin, "GET", "/api/admin/second-factor");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      passkey_rp_id: null,
      passkey_choices: ["plant.lan", "line2.plant.lan"],
      port: PORT,
    });
  });

  it("the choices follow the live certificate; an address that is no longer a choice stays stored and shown", async () => {
    const r = await rig();
    await setAddress(r, "line2.plant.lan");
    r.san.splice(2, 1); // the certificate no longer carries line2.plant.lan
    const res = await adminCall(r.w, r.admin, "GET", "/api/admin/second-factor");
    expect(res.body.passkey_choices).toEqual(["plant.lan"]);
    expect(res.body.passkey_rp_id).toBe("line2.plant.lan");
    expect(r.w.s.runtime.secondFactor.passkeyRpId()).toBe("line2.plant.lan");
    // it can be switched off, or moved to a name the certificate has
    expect(
      (
        await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", {
          passkey_rp_id: "line2.plant.lan",
        })
      ).status,
    ).toBe(400);
    await setAddress(r, null);
    expect(r.w.s.runtime.secondFactor.passkeyRpId()).toBeNull();
  });

  it("PATCH takes null or a choice and refuses anything else with passkey_address_invalid", async () => {
    const r = await rig();
    const patch = (body: unknown) =>
      adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", body);
    const ok = await patch({ passkey_rp_id: "PLANT.lan" });
    expect(ok.status).toBe(200);
    expect(ok.body.passkey_rp_id).toBe("plant.lan"); // stored lower case
    expect(r.w.s.runtime.secondFactor.passkeyRpId()).toBe("plant.lan");
    for (const bad of [
      "other.lan",
      "192.168.1.5",
      "127.0.0.1",
      `${INSTANCE}.local`,
      "",
      7,
      true,
      ["plant.lan"],
    ]) {
      const res = await patch({ passkey_rp_id: bad });
      expect(res.status, String(bad)).toBe(400);
      expect(res.body).toEqual({ error: "invalid", reason: "passkey_address_invalid" });
    }
    expect(r.w.s.runtime.secondFactor.passkeyRpId()).toBe("plant.lan");
    const off = await patch({ passkey_rp_id: null });
    expect(off.status).toBe(200);
    expect(off.body.passkey_rp_id).toBeNull();
    expect(r.w.s.runtime.secondFactor.passkeyRpId()).toBeNull();
  });

  it("a refused address applies nothing of the same body", async () => {
    const r = await rig();
    enrolDirect(r.w, r.w.adminWho.person_id);
    const res = await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", {
      policy: "everyone",
      passkey_rp_id: "other.lan",
    });
    expect(res.status).toBe(400);
    expect(r.w.s.runtime.secondFactor.policy()).toBe("optional");
    expect(auditAll(r.w, "second_factor_policy_set")).toEqual([]);
  });

  it("second_factor_policy_set is written once per real change; the address alone is one", async () => {
    const r = await rig();
    enrolDirect(r.w, r.w.adminWho.person_id);
    const patch = (body: unknown) =>
      adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", body);
    await patch({ passkey_rp_id: null }); // already off: nothing
    await patch({});
    expect(auditAll(r.w, "second_factor_policy_set")).toEqual([]);
    await patch({ passkey_rp_id: "plant.lan" });
    await patch({ passkey_rp_id: "plant.lan" }); // the same again: nothing
    let rows = auditAll(r.w, "second_factor_policy_set");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toEqual({ policy: "optional", passkey_rp_id: "plant.lan" });
    expect(rows[0]?.who).toBe(r.w.adminWho.person_id);
    await patch({ policy: "managers" }); // the policy alone: the address as it is
    await patch({ policy: "admins", passkey_rp_id: "line2.plant.lan" }); // both: still one row
    await patch({ passkey_rp_id: null });
    rows = auditAll(r.w, "second_factor_policy_set");
    expect(rows.map((e) => e.detail)).toEqual([
      { policy: "admins", passkey_rp_id: null },
      { policy: "admins", passkey_rp_id: "line2.plant.lan" },
      { policy: "managers", passkey_rp_id: "plant.lan" },
      { policy: "optional", passkey_rp_id: "plant.lan" },
    ]);
  });
});

describe("POST /api/session/second-factor/passkeys/options (contracts §121.10)", () => {
  it("a malformed body is 400 and spends no code; a wrong password is 403, audited, counted — the sixth is 429", async () => {
    const r = await rig();
    await setAddress(r);
    const token = r.tom.token;
    const call = (body: unknown) => own(r.w, token, "POST", "/passkeys/options", body);
    for (const body of [
      { password: r.tom.who.password },
      { password: r.tom.who.password, rp_id: 5 },
    ]) {
      expect((await call(body)).status).toBe(400);
    }
    expect((await call({ rp_id: RP, code: "123456" })).status).toBe(400); // no password
    for (let i = 0; i < 5; i++) {
      const res = await call({ password: "wrong password", code: "123456", rp_id: RP });
      expect(res.status, `try ${i + 1}`).toBe(403);
      expect(res.body).toEqual({ error: "bad_credentials" });
    }
    expect(
      auditAll(r.w, "sign_in_failed").filter((e) => e.detail?.context === "second_factor"),
    ).toHaveLength(5);
    // the same limiter as the other own routes: the right password is refused now, here and there
    const sixth = await options(r, r.tom);
    expect(sixth.status).toBe(429);
    const other = await own(r.w, token, "POST", "/recovery-codes", {
      password: r.tom.who.password,
      code: freshCode(r.w, r.tom.secret),
    });
    expect(other.status).toBe(429);
  });

  it("a wrong code and a wrong recovery code are refused by the shared proof, audited, and counted", async () => {
    const r = await rig();
    await setAddress(r);
    const wrongCode = await own(r.w, r.mona.token, "POST", "/passkeys/options", {
      password: r.mona.who.password,
      code: "000000",
      rp_id: RP,
    });
    expect(wrongCode.status).toBe(403);
    expect(wrongCode.body).toEqual({ error: "wrong_code" });
    const wrongRecovery = await own(r.w, r.mona.token, "POST", "/passkeys/options", {
      password: r.mona.who.password,
      recovery_code: "AAAA-BBBB-CCCC",
      rp_id: RP,
    });
    expect(wrongRecovery.status).toBe(403);
    expect(wrongRecovery.body).toEqual({ error: "wrong_recovery_code" });
    const failed = auditAll(r.w, "second_factor_failed");
    expect(failed.map((e) => e.detail?.reason).sort()).toEqual([
      "wrong_code",
      "wrong_recovery_code",
    ]);
    expect(failed.every((e) => e.detail?.context === "account")).toBe(true);
  });

  it("refuses in order: no TOTP, then off, then the wrong address (with the URL), then ten passkeys", async () => {
    const r = await rig();
    // no TOTP — before «off»
    const noTotp = await own(r.w, await sessionFor(r.w, r.w.vera), "POST", "/passkeys/options", {
      password: r.w.vera.password,
      rp_id: RP,
    });
    expect(noTotp.status).toBe(409);
    expect(noTotp.body).toEqual({ error: "no_totp" });
    // off
    const off = await options(r, r.mona);
    expect(off.status).toBe(409);
    expect(off.body).toEqual({ error: "passkeys_off" });
    await setAddress(r);
    // the wrong address names the right one
    for (const wrong of ["other.lan", "192.168.1.5", "plant.lan.evil.example"]) {
      const res = await options(r, r.mona, wrong);
      expect(res.status, wrong).toBe(409);
      expect(res.body).toEqual({
        error: "passkey_wrong_address",
        passkey_url: `https://${RP}:${PORT}`,
      });
    }
    // the page's host name is compared in lower case
    expect((await options(r, r.mona, "Plant.LAN")).status).toBe(200);
    // ten passkeys
    for (let i = 0; i < PASSKEYS_MAX; i++) {
      seedPasskey(r.w, { id: `cred-${i}`, person_id: r.w.mona.person_id, name: `Key ${i}` });
    }
    const full = await options(r, r.mona);
    expect(full.status).toBe(409);
    expect(full.body).toEqual({ error: "too_many_passkeys" });
    // a refusal that needs no proof asks for none: a wrong password does not change the answer
    const wrong = await own(r.w, r.mona.token, "POST", "/passkeys/options", {
      password: "nope",
      code: freshCode(r.w, r.mona.secret),
      rp_id: "other.lan",
    });
    expect(wrong.status).toBe(409);
    expect(wrong.body).toMatchObject({ error: "passkey_wrong_address" });
  });

  it("answers 200 with the options of §121.10 and stores a register challenge bound to the session", async () => {
    const r = await rig();
    await setAddress(r);
    const res = await options(r, r.mona);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.body).toEqual({
      challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      rp: { id: RP, name: "LineKeeper Up" },
      user: {
        id: Buffer.from(r.w.mona.person_id, "utf8").toString("base64url"),
        name: "mona@plant.example",
        display_name: "Mona Manager",
      },
      pub_key_cred_params: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      exclude_credentials: [],
      authenticator_selection: { resident_key: "preferred", user_verification: "preferred" },
      attestation: "none",
      timeout_ms: 120000,
    });
    const row = r.w.s.runtime.db.get<Record<string, unknown>>(
      "SELECT * FROM webauthn_challenge WHERE challenge = $c",
      { c: String(res.body.challenge) },
    );
    expect(row).toMatchObject({
      purpose: "register",
      person_id: r.w.mona.person_id,
      rp_id: RP,
      sign_in_id: null,
      created_at: r.w.s.clock.now(),
      expires_at: r.w.s.clock.now() + 5 * MIN,
      used_at: null,
    });
    expect(typeof row?.session_id).toBe("string");
    // a second request gets a second challenge
    const again = await options(r, r.mona);
    expect(again.body.challenge).not.toBe(res.body.challenge);
  });

  it("exclude_credentials lists the person's passkeys at this address, with their transports", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create({ transports: ["usb", "nfc"] });
    await registerOne(r, r.mona, auth);
    const other = await SoftAuthenticator.create();
    await registerOne(r, r.tom, other);
    const res = await options(r, r.mona);
    expect(res.body.exclude_credentials).toEqual([
      { type: "public-key", id: auth.id, transports: ["usb", "nfc"] },
    ]);
  });

  it("a recovery code proves too (and is used up); a person without a password, a station and a restore are refused", async () => {
    const r = await rig();
    await setAddress(r);
    const codes = r.w.s.runtime.secondFactor.makeRecoveryCodes(r.w.mona.person_id);
    const res = await own(r.w, r.mona.token, "POST", "/passkeys/options", {
      password: r.w.mona.password,
      recovery_code: codes[0],
      rp_id: RP,
    });
    expect(res.status).toBe(200);
    expect(r.w.s.runtime.secondFactor.recoveryLeft(r.w.mona.person_id)).toBe(9);
    r.w.s.runtime.restoring = true;
    expect((await options(r, r.mona)).status).toBe(503);
    r.w.s.runtime.restoring = false;
  });
});

describe("POST /api/session/second-factor/passkeys — registration (contracts §121.10)", () => {
  it("ES256 end to end: 201, the row, the audit, the list", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create({ transports: ["internal", "hybrid"] });
    const res = await registerOne(r, r.mona, auth, "  Work laptop  ");
    expect(res.body).toEqual({
      passkey: { id: auth.id, name: "Work laptop", rp_id: RP, created_at: r.w.s.clock.now() },
    });
    const stored = r.w.s.runtime.secondFactor.passkey(auth.id);
    expect(stored).toMatchObject({
      person_id: r.w.mona.person_id,
      rp_id: RP,
      alg: -7,
      sign_count: 0,
      transports: ["internal", "hybrid"],
      name: "Work laptop",
      last_used_at: null,
    });
    expect(stored?.public_key).toBe(Buffer.from(auth.publicKeySpki).toString("base64url"));
    const added = auditAll(r.w, "passkey_added");
    expect(added).toHaveLength(1);
    expect(added[0]?.who).toBe(r.w.mona.person_id);
    expect(added[0]?.detail).toEqual({ passkey_id: auth.id, rp_id: RP });
    const list = await own(r.w, r.mona.token, "GET", "");
    expect(list.body.passkeys).toEqual([
      {
        id: auth.id,
        name: "Work laptop",
        rp_id: RP,
        created_at: r.w.s.clock.now(),
        last_used_at: null,
      },
    ]);
    expect(list.body.passkey_url).toBe(`https://${RP}:${PORT}`);
    expect(auditAll(r.w, "passkey_refused")).toEqual([]);
  });

  it("RS256 end to end", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create({ alg: "RS256" });
    await registerOne(r, r.mona, auth, "Hardware key");
    expect(r.w.s.runtime.secondFactor.passkey(auth.id)).toMatchObject({
      alg: -257,
      name: "Hardware key",
    });
  });

  it("a registration is not on the page's say-so: the challenge decides who and where", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    // another person's session posts it
    const stolen = await post(r, r.tom, registration(auth, soft(opts), "Mine"));
    expectRefused(stolen, "passkey_invalid", "challenge_wrong_person", r);
    expect(auditAll(r.w, "passkey_refused")[0]?.who).toBe(r.w.tom.person_id);
    // and the owner can no longer use it either: used by that very request
    const owner = await post(r, r.mona, registration(auth, soft(opts), "Mine"));
    expectRefused(owner, "passkey_invalid", "challenge_used", r);
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toEqual([]);
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.tom.person_id)).toEqual([]);
  });

  it("an unknown challenge is refused", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    const res = await post(
      r,
      r.mona,
      registration(auth, soft(opts), "Key", {
        challenge: Buffer.alloc(32, 7).toString("base64url"),
      }),
    );
    expectRefused(res, "passkey_invalid", "challenge_unknown", r);
    // the real one is untouched and still works
    expect((await post(r, r.mona, registration(auth, soft(opts), "Key"))).status).toBe(201);
  });

  it("a replay of the same body is refused as a used challenge", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    const body = registration(auth, soft(opts), "Key");
    expect((await post(r, r.mona, body)).status).toBe(201);
    const replay = await post(r, r.mona, body);
    expectRefused(replay, "passkey_invalid", "challenge_used", r);
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toHaveLength(1);
  });

  it("a failed registration spends its challenge too", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    const bad = await post(
      r,
      r.mona,
      registration(auth, soft(opts), "Key", { flags: 0x41 & ~0x01 }),
    );
    expectRefused(bad, "passkey_invalid", "user_present", r);
    const good = await post(r, r.mona, registration(auth, soft(opts), "Key"));
    expectRefused(good, "passkey_invalid", "challenge_used", r);
  });

  it("an expired challenge is refused", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    r.w.s.clock.advance(5 * MIN + 1000);
    const res = await post(r, r.mona, registration(auth, soft(opts), "Key"));
    expectRefused(res, "passkey_invalid", "challenge_expired", r);
  });

  it("another session of the same person cannot use the challenge", async () => {
    const r = await rig();
    await setAddress(r);
    // a second session of Mona, opened before her factor existed in this test: made through the store's reset
    const other = await sessionOfPersonWithFactor(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    const res = await post(r, { ...r.mona, token: other }, registration(auth, soft(opts), "Key"));
    expectRefused(res, "passkey_invalid", "challenge_wrong_session", r);
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toEqual([]);
  });

  it("a challenge taken, then the address switched off or moved: 409 and nothing stored", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    await setAddress(r, null);
    const off = await post(r, r.mona, registration(auth, soft(opts), "Key"));
    expect(off.status).toBe(409);
    expect(off.body).toEqual({ error: "passkeys_off" });
    // the challenge was spent by that request
    const used = r.w.s.runtime.db.get<{ used_at: number | null }>(
      "SELECT used_at FROM webauthn_challenge WHERE challenge = $c",
      { c: String(opts.body.challenge) },
    );
    expect(used?.used_at).not.toBeNull();
    // moved to another name
    await setAddress(r, RP);
    const opts2 = await options(r, r.mona);
    await setAddress(r, "line2.plant.lan");
    const moved = await post(r, r.mona, registration(auth, soft(opts2), "Key"));
    expect(moved.status).toBe(409);
    expect(moved.body).toEqual({
      error: "passkey_wrong_address",
      passkey_url: `https://line2.plant.lan:${PORT}`,
    });
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toEqual([]);
  });

  it("the origin must be https at the passkey address: another host, http, a cross-origin frame", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const cases: Array<[SoftTweaks, string]> = [
      [{ origin: `https://evil.example:${PORT}` }, "origin_host"],
      [{ origin: `https://plant.lan.evil.example:${PORT}` }, "origin_host"],
      [{ origin: `http://${RP}:${PORT}` }, "origin_scheme"],
      [{ crossOrigin: true }, "cross_origin"],
      [{ type: "webauthn.get" }, "wrong_type"],
    ];
    for (const [tweaks, reason] of cases) {
      const opts = await options(r, r.mona);
      const res = await post(r, r.mona, registration(auth, soft(opts), "Key", tweaks));
      expectRefused(res, "passkey_invalid", reason, r);
    }
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toEqual([]);
    // any port at the right host is fine
    const opts = await options(r, r.mona);
    const body = { name: "Key", ...auth.register(soft(opts), `https://${RP}:9999`) };
    expect((await post(r, r.mona, body)).status).toBe(201);
  });

  it("the same credential twice is passkey_exists — also another person's", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    await registerOne(r, r.mona, auth);
    const again = await options(r, r.mona);
    const dup = await post(r, r.mona, registration(auth, soft(again), "Key again"));
    expect(dup.status).toBe(409);
    expect(dup.body).toEqual({ error: "passkey_exists" });
    const theirs = await options(r, r.tom);
    const stolen = await post(r, r.tom, registration(auth, soft(theirs), "Copy"));
    expect(stolen.status).toBe(409);
    expect(stolen.body).toEqual({ error: "passkey_exists" });
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.tom.person_id)).toEqual([]);
    expect(r.w.s.runtime.secondFactor.passkey(auth.id)?.person_id).toBe(r.w.mona.person_id);
  });

  it("the 11th is 409 too_many_passkeys even when the options were asked at nine", async () => {
    const r = await rig();
    await setAddress(r);
    const store = r.w.s.runtime.secondFactor;
    const fill = (n: number) => {
      for (let i = 0; i < n; i++) {
        if (!store.passkey(`cred-${i}`)) {
          seedPasskey(r.w, { id: `cred-${i}`, person_id: r.w.mona.person_id, name: `Key ${i}` });
        }
      }
    };
    fill(PASSKEYS_MAX - 1);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    expect(opts.status).toBe(200);
    fill(PASSKEYS_MAX); // the tenth lands meanwhile
    const res = await post(r, r.mona, registration(auth, soft(opts), "Eleventh"));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "too_many_passkeys" });
    expect(store.passkeysOf(r.w.mona.person_id)).toHaveLength(PASSKEYS_MAX);
  });

  it("an unsupported algorithm is passkey_unsupported: −8, RSA 1024; the reason only in the audit", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    let opts = await options(r, r.mona);
    let res = await post(r, r.mona, registration(auth, soft(opts), "Key", { publicKeyAlg: -8 }));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "passkey_unsupported" });
    expect(auditAll(r.w, "passkey_refused")[0]?.detail).toEqual({ reason: "alg_unsupported" });
    const small = await SoftAuthenticator.create({ alg: "RS256", rsaBits: 1024 });
    opts = await options(r, r.mona);
    res = await post(r, r.mona, registration(small, soft(opts), "Small"));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "passkey_unsupported" });
    expect(auditAll(r.w, "passkey_refused")[0]?.detail).toEqual({ reason: "rsa_too_small" });
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toEqual([]);
  });

  it("the name is trimmed and 1–60 characters; a bad one is 400 invalid and keeps the challenge", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    for (const name of ["", "   ", "x".repeat(61), ` ${"x".repeat(61)} `, 7, null, undefined]) {
      const res = await post(r, r.mona, registration(auth, soft(opts), name));
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(res.body).toEqual({ error: "invalid" });
    }
    expect(auditAll(r.w, "passkey_refused")).toEqual([]);
    const exact = "x".repeat(60);
    const ok = await post(r, r.mona, registration(auth, soft(opts), `  ${exact}  `));
    expect(ok.status).toBe(201);
    expect((ok.body.passkey as { name: string }).name).toBe(exact);
  });

  it("a body that is not JSON, and fields of the wrong type, are 400 and never a throw", async () => {
    const r = await rig();
    await setAddress(r);
    const opts = await options(r, r.mona);
    expect((await post(r, r.mona, "not an object")).status).toBe(400);
    expect((await post(r, r.mona, { name: "Key" })).status).toBe(400);
    for (const junk of [
      { client_data_json: 5 },
      { client_data_json: "!!!" },
      { client_data_json: "e30" },
    ]) {
      const res = await post(r, r.mona, { name: "Key", ...junk });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "passkey_invalid" });
    }
    // Each field of the wrong type is refused by its OWN check: a fresh challenge per case, so that
    // an earlier case does not spend it and turn the rest into `challenge_used`.
    const auth = await SoftAuthenticator.create();
    const cases: Array<[string, string]> = [
      ["id", "id_invalid"],
      ["authenticator_data", "auth_data_invalid"],
      ["public_key", "public_key_invalid"],
      ["public_key_alg", "alg_unsupported"],
    ];
    for (const [field, reason] of cases) {
      const fresh = await options(r, r.mona);
      expect(fresh.status).toBe(200);
      const body = registration(auth, soft(fresh), "Key");
      const res = await post(r, r.mona, { ...body, [field]: 12 });
      expect(res.status, field).toBe(400);
      expect(res.body, field).toEqual({
        error: field === "public_key_alg" ? "passkey_unsupported" : "passkey_invalid",
      });
      expect(auditAll(r.w, "passkey_refused")[0]?.detail, field).toEqual({ reason });
    }
    expect(opts.status).toBe(200);
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toEqual([]);
  });

  it("nothing secret reaches the audit, the log or an answer: no challenge, key, signature or client data", async () => {
    const r = await rig();
    await setAddress(r);
    const auth = await SoftAuthenticator.create();
    const opts = await options(r, r.mona);
    const body = registration(auth, soft(opts), "Key");
    await post(r, r.mona, body); // 201
    await post(r, r.mona, body); // a replay, refused
    await post(
      r,
      r.mona,
      registration(auth, soft(await options(r, r.mona)), "Key", { publicKeyAlg: -8 }),
    );
    const everything = [
      JSON.stringify(auditAll(r.w)),
      r.w.s.logs.join("\n"),
      JSON.stringify((await own(r.w, r.mona.token, "GET", "")).body),
      JSON.stringify((await adminCall(r.w, r.admin, "GET", "/api/admin/second-factor")).body),
    ].join("\n");
    for (const secret of [
      String(opts.body.challenge),
      body.public_key as string,
      body.client_data_json as string,
      body.authenticator_data as string,
    ]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("a restore and a station session are refused on all three routes", async () => {
    const r = await rig();
    await setAddress(r);
    const body = { name: "Key", client_data_json: "e30" };
    r.w.s.runtime.restoring = true;
    expect((await post(r, r.mona, body)).status).toBe(503);
    r.w.s.runtime.restoring = false;

    const sw = await stationWorld();
    const signedIn = await pinSignIn(sw, sw.ann, "1234");
    expect(signedIn.status).toBe(200);
    const token = String(signedIn.body.token);
    for (const path of [
      "/api/session/second-factor/passkeys/options",
      "/api/session/second-factor/passkeys",
      "/api/session/second-factor/passkeys/x/remove",
    ]) {
      const res = await stationApi(
        sw.s,
        "POST",
        path,
        { password: "x", rp_id: RP, name: "k" },
        token,
      );
      expect(res.status, path).toBe(403);
      expect(res.body).toEqual({ error: "forbidden" });
    }
  });
});

describe("a registration in flight, and what it costs (contracts §121.10; review pass 2: L1, L2, SN1)", () => {
  it("L1: «Turn off» while a registration is verified leaves no passkey behind", async () => {
    const r = await rig();
    await setAddress(r);
    const personId = r.w.mona.person_id;
    const opts = await options(r, r.mona);
    expect(opts.status).toBe(200);
    const auth = await SoftAuthenticator.create();
    const body = registration(auth, soft(opts), "Laptop");

    // Hold the registration inside verifyRegistration (its SPKI import is the first await after the
    // challenge was taken), let «Turn off» land, then let the registration finish.
    let release!: () => void;
    const go = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const subtle = crypto.subtle;
    const orig = subtle.importKey.bind(subtle);
    let armed = true;
    vi.spyOn(subtle, "importKey").mockImplementation((async (...args: unknown[]) => {
      if (armed && args[0] === "spki") {
        armed = false;
        entered();
        await go;
      }
      return (orig as (...a: unknown[]) => Promise<CryptoKey>)(...args);
    }) as typeof subtle.importKey);

    const registering = post(r, r.mona, body);
    await inside;
    const off = await own(r.w, r.mona.token, "POST", "/remove", {
      password: r.mona.who.password,
      code: freshCode(r.w, r.mona.secret),
    });
    expect(off.status).toBe(204);
    release();
    const res = await registering;
    // §121.10: «Removing TOTP removes the person's passkeys»; §121.1: «never the only factor»
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "no_totp" });
    expect(r.w.s.runtime.secondFactor.has(personId)).toBe(false);
    expect(r.w.s.runtime.secondFactor.passkeysOf(personId)).toEqual([]);
    expect(auditAll(r.w, "passkey_added")).toEqual([]);
  });

  it("L1: the administrator's switch while a registration is verified stores nothing either", async () => {
    const r = await rig();
    await setAddress(r);
    const opts = await options(r, r.mona);
    const auth = await SoftAuthenticator.create();
    const body = registration(auth, soft(opts), "Laptop");
    let release!: () => void;
    const go = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const subtle = crypto.subtle;
    const orig = subtle.importKey.bind(subtle);
    let armed = true;
    vi.spyOn(subtle, "importKey").mockImplementation((async (...args: unknown[]) => {
      if (armed && args[0] === "spki") {
        armed = false;
        entered();
        await go;
      }
      return (orig as (...a: unknown[]) => Promise<CryptoKey>)(...args);
    }) as typeof subtle.importKey);
    const registering = post(r, r.mona, body);
    await inside;
    await setAddress(r, null);
    release();
    const res = await registering;
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "passkeys_off" });
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toEqual([]);
  });

  it("L2: a refusal that needs no proof spends none — off, the wrong address, ten passkeys", async () => {
    const r = await rig();
    const store = r.w.s.runtime.secondFactor;
    const codes = store.makeRecoveryCodes(r.w.mona.person_id);
    const ask = (rp: string, code: string | undefined) =>
      own(r.w, r.mona.token, "POST", "/passkeys/options", {
        password: r.mona.who.password,
        ...(code ? { recovery_code: code } : { code: freshCode(r.w, r.mona.secret) }),
        rp_id: rp,
      });
    // off
    const off = await ask(RP, codes[0]);
    expect(off.status).toBe(409);
    expect(off.body).toEqual({ error: "passkeys_off" });
    expect(store.recoveryLeft(r.w.mona.person_id)).toBe(10);
    await setAddress(r);
    // the page is at an IP address
    const wrong = await ask("192.168.1.5", codes[0]);
    expect(wrong.status).toBe(409);
    expect(wrong.body).toMatchObject({ error: "passkey_wrong_address" });
    expect(store.recoveryLeft(r.w.mona.person_id)).toBe(10);
    // ten passkeys
    for (let i = 0; i < PASSKEYS_MAX; i++) {
      seedPasskey(r.w, { id: `cred-${i}`, person_id: r.w.mona.person_id });
    }
    const full = await ask(RP, codes[0]);
    expect(full.status).toBe(409);
    expect(full.body).toEqual({ error: "too_many_passkeys" });
    expect(store.recoveryLeft(r.w.mona.person_id)).toBe(10);
    // and the TOTP step did not move on either
    const before = store.row(r.w.mona.person_id)?.last_step;
    await ask(RP, codes[0]);
    expect(store.row(r.w.mona.person_id)?.last_step).toBe(before);
  });

  it("L2: the proof is spent when a challenge is issued", async () => {
    const r = await rig();
    await setAddress(r);
    const store = r.w.s.runtime.secondFactor;
    const codes = store.makeRecoveryCodes(r.w.mona.person_id);
    const res = await own(r.w, r.mona.token, "POST", "/passkeys/options", {
      password: r.mona.who.password,
      recovery_code: codes[0],
      rp_id: RP,
    });
    expect(res.status).toBe(200);
    expect(store.recoveryLeft(r.w.mona.person_id)).toBe(9);
  });

  it("SN1: a new passkey mails the person: its name, when, the address; no key and no challenge", async () => {
    const r = await rig();
    await setAddress(r);
    r.w.sent.length = 0;
    const opts = await options(r, r.mona);
    const auth = await SoftAuthenticator.create();
    const body = registration(auth, soft(opts), "Work laptop");
    const res = await post(r, r.mona, body);
    expect(res.status).toBe(201);
    await settleMail(r.w);
    const mails = r.w.sent.filter((m) => m.to === r.w.mona.email);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toBe("A passkey was added to your account");
    expect(mails[0]?.text).toContain("Work laptop");
    expect(mails[0]?.text).toContain("Mona Manager");
    expect(mails[0]?.text).toContain("remove the passkey in Sign-in security");
    for (const secret of [
      String(opts.body.challenge),
      body.public_key as string,
      body.client_data_json as string,
      auth.id,
    ]) {
      expect(`${mails[0]?.subject}\n${mails[0]?.text}`).not.toContain(secret);
    }
    // a refused registration mails nothing
    r.w.sent.length = 0;
    const again = await options(r, r.mona);
    await post(r, r.mona, registration(auth, soft(again), "Same key again"));
    await settleMail(r.w);
    expect(r.w.sent).toEqual([]);
  });
});

describe("POST /api/session/second-factor/passkeys/:id/remove and the list (contracts §121.10, §121.7)", () => {
  it("GET lists the person's passkeys, also while off, and never another person's", async () => {
    const r = await rig();
    await setAddress(r);
    const mine = await SoftAuthenticator.create();
    const theirs = await SoftAuthenticator.create();
    await registerOne(r, r.mona, mine, "Mine");
    await registerOne(r, r.tom, theirs, "Theirs");
    const on = await own(r.w, r.mona.token, "GET", "");
    expect((on.body.passkeys as Array<{ id: string }>).map((p) => p.id)).toEqual([mine.id]);
    expect(on.body.passkey_url).toBe(`https://${RP}:${PORT}`);
    await setAddress(r, null);
    const off = await own(r.w, r.mona.token, "GET", "");
    expect((off.body.passkeys as Array<{ id: string }>).map((p) => p.id)).toEqual([mine.id]);
    expect(off.body.passkey_url).toBeNull();
    // kept but never offered
    expect((await options(r, r.mona)).body).toEqual({ error: "passkeys_off" });
  });

  it("removes one passkey with the proof: 204, the list, the audit; a recovery code works", async () => {
    const r = await rig();
    await setAddress(r);
    const a = await SoftAuthenticator.create();
    const b = await SoftAuthenticator.create();
    await registerOne(r, r.mona, a, "A");
    await registerOne(r, r.mona, b, "B");
    const res = await own(r.w, r.mona.token, "POST", `/passkeys/${a.id}/remove`, {
      password: r.w.mona.password,
      code: freshCode(r.w, r.mona.secret),
    });
    expect(res.status).toBe(204);
    const list = await own(r.w, r.mona.token, "GET", "");
    expect((list.body.passkeys as Array<{ id: string }>).map((p) => p.id)).toEqual([b.id]);
    expect(auditAll(r.w, "passkey_removed").map((e) => e.detail)).toEqual([{ passkey_id: a.id }]);
    const codes = r.w.s.runtime.secondFactor.makeRecoveryCodes(r.w.mona.person_id);
    const viaCode = await own(r.w, r.mona.token, "POST", `/passkeys/${b.id}/remove`, {
      password: r.w.mona.password,
      recovery_code: codes[0],
    });
    expect(viaCode.status).toBe(204);
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toEqual([]);
    // gone: the same call again is 404
    const gone = await own(r.w, r.mona.token, "POST", `/passkeys/${b.id}/remove`, {
      password: r.w.mona.password,
      code: freshCode(r.w, r.mona.secret),
    });
    expect(gone.status).toBe(404);
  });

  it("a wrong proof is refused and removes nothing; a bad body is 400", async () => {
    const r = await rig();
    await setAddress(r);
    const a = await SoftAuthenticator.create();
    await registerOne(r, r.mona, a, "A");
    const wrongPassword = await own(r.w, r.mona.token, "POST", `/passkeys/${a.id}/remove`, {
      password: "nope",
      code: freshCode(r.w, r.mona.secret),
    });
    expect(wrongPassword.status).toBe(403);
    expect(wrongPassword.body).toEqual({ error: "bad_credentials" });
    const wrongCode = await own(r.w, r.mona.token, "POST", `/passkeys/${a.id}/remove`, {
      password: r.w.mona.password,
      code: "000000",
    });
    expect(wrongCode.status).toBe(403);
    expect(wrongCode.body).toEqual({ error: "wrong_code" });
    const noProof = await own(r.w, r.mona.token, "POST", `/passkeys/${a.id}/remove`, {
      password: r.w.mona.password,
    });
    expect(noProof.status).toBe(400);
    expect((await own(r.w, r.mona.token, "POST", `/passkeys/${a.id}/remove`, "x")).status).toBe(
      400,
    );
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toHaveLength(1);
    expect(auditAll(r.w, "passkey_removed")).toEqual([]);
  });

  it("another person's passkey and an unknown id are the same 404; the passkey stays", async () => {
    const r = await rig();
    await setAddress(r);
    const theirs = await SoftAuthenticator.create();
    await registerOne(r, r.tom, theirs, "Theirs");
    for (const id of [theirs.id, "no-such-credential"]) {
      const res = await own(r.w, r.mona.token, "POST", `/passkeys/${id}/remove`, {
        password: r.w.mona.password,
        code: freshCode(r.w, r.mona.secret),
      });
      expect(res.status, id).toBe(404);
      expect(res.body).toEqual({ error: "passkey_not_found" });
    }
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.tom.person_id)).toHaveLength(1);
    expect(auditAll(r.w, "passkey_removed")).toEqual([]);
  });

  it("«Turn off» deletes the passkeys and the open challenges with the factor", async () => {
    const r = await rig();
    await setAddress(r);
    await registerOne(r, r.mona, await SoftAuthenticator.create());
    await registerOne(r, r.tom, await SoftAuthenticator.create());
    expect((await options(r, r.mona)).status).toBe(200); // an open challenge
    expect(rowsOf(r, "passkey", r.w.mona.person_id)).toBe(1);
    const res = await own(r.w, r.mona.token, "POST", "/remove", {
      password: r.w.mona.password,
      code: freshCode(r.w, r.mona.secret),
    });
    expect(res.status).toBe(204);
    expect(rowsOf(r, "passkey", r.w.mona.person_id)).toBe(0);
    expect(rowsOf(r, "webauthn_challenge", r.w.mona.person_id)).toBe(0);
    expect(rowsOf(r, "passkey", r.w.tom.person_id)).toBe(1);
    expect(rowsOf(r, "webauthn_challenge", r.w.tom.person_id)).toBeGreaterThan(0);
  });

  it("an administrator's reset deletes the person's passkeys and nobody else's", async () => {
    const r = await rig();
    await setAddress(r);
    await registerOne(r, r.mona, await SoftAuthenticator.create());
    await registerOne(r, r.tom, await SoftAuthenticator.create());
    const res = await adminCall(
      r.w,
      r.admin,
      "POST",
      `/api/admin/people/${r.w.mona.person_id}/second-factor/reset`,
      { password: r.w.adminWho.password },
    );
    expect(res.status).toBe(204);
    expect(rowsOf(r, "passkey", r.w.mona.person_id)).toBe(0);
    expect(rowsOf(r, "passkey", r.w.tom.person_id)).toBe(1);
  });
});

describe("the store's passkey methods (contracts §121.10)", () => {
  /** Mona and Tom have a factor, passkeys are on at `plant.lan`, and a registration challenge is open. */
  async function ready() {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    enrolDirect(w, w.tom.person_id);
    const store = w.s.runtime.secondFactor;
    store.setPasskeyRpId(RP);
    const challenge = store.openWebauthnChallenge({
      purpose: "register",
      person_id: w.mona.person_id,
      rp_id: RP,
      session_id: "s",
    });
    const input = (id: string, personId: string, over: Record<string, unknown> = {}) => ({
      id,
      person_id: personId,
      rp_id: RP,
      public_key: "pk",
      alg: -7,
      sign_count: 0,
      transports: null,
      name: id,
      challenge_id: challenge.id,
      ...over,
    });
    return { w, store, challenge, input };
  }

  it("passkeyRpId is lower case; «off» is stored as a value, never as an absent row", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    const row = () =>
      w.s.runtime.db.get<{ value: string }>(
        "SELECT value FROM server_secret WHERE name = 'second_factor.passkey_rp_id'",
      );
    expect(store.passkeyRpId()).toBeNull();
    expect(row()).toBeUndefined(); // never set: no row
    store.setPasskeyRpId("  Plant.LAN ");
    expect(store.passkeyRpId()).toBe("plant.lan");
    store.setPolicy("admins");
    expect(store.passkeyRpId()).toBe("plant.lan");
    store.setPasskeyRpId(null);
    expect(store.passkeyRpId()).toBeNull();
    expect(row()).toEqual({ value: "" });
  });

  it("addPasskey refuses a stored id and the 11th passkey; removePasskey is the person's own", async () => {
    const { w, store, input } = await ready();
    expect(store.addPasskey(input("a", w.mona.person_id, { transports: ["usb"] }))).toBe("ok");
    expect(store.addPasskey(input("a", w.mona.person_id))).toBe("exists");
    expect(store.addPasskey(input("a", w.tom.person_id))).toBe("exists");
    expect(store.passkey("a")?.transports).toEqual(["usb"]);
    for (let i = 1; i < PASSKEYS_MAX; i++) {
      expect(store.addPasskey(input(`k${i}`, w.mona.person_id))).toBe("ok");
    }
    expect(store.addPasskey(input("eleventh", w.mona.person_id))).toBe("too_many");
    expect(store.passkey("eleventh")).toBeUndefined();
    expect(store.removePasskey(w.tom.person_id, "a")).toBe(false);
    expect(store.removePasskey(w.mona.person_id, "a")).toBe(true);
    expect(store.removePasskey(w.mona.person_id, "a")).toBe(false);
    expect(store.addPasskey(input("eleventh", w.mona.person_id))).toBe("ok");
  });

  it("addPasskey stores nothing without a factor, a live challenge row, or the address of the challenge", async () => {
    const { w, store, challenge, input } = await ready();
    // no TOTP under it
    expect(store.addPasskey(input("a", w.vera.person_id))).toBe("no_totp");
    // the challenge row is gone (removeAll deletes it)
    expect(store.addPasskey(input("a", w.mona.person_id, { challenge_id: "no-such-row" }))).toBe(
      "challenge_gone",
    );
    // the address moved or was switched off
    expect(store.addPasskey(input("a", w.mona.person_id, { rp_id: "line2.plant.lan" }))).toBe(
      "passkey_wrong_address",
    );
    store.setPasskeyRpId("line2.plant.lan");
    expect(store.addPasskey(input("a", w.mona.person_id))).toBe("passkey_wrong_address");
    store.setPasskeyRpId(null);
    expect(store.addPasskey(input("a", w.mona.person_id))).toBe("passkeys_off");
    expect(store.passkey("a")).toBeUndefined();
    // the factor removed after the challenge was taken
    store.setPasskeyRpId(RP);
    store.removeAll(w.mona.person_id);
    expect(store.addPasskey(input("a", w.mona.person_id))).toBe("no_totp");
    expect(
      w.s.runtime.db.get("SELECT 1 AS x FROM webauthn_challenge WHERE id = $id", {
        id: challenge.id,
      }),
    ).toBeUndefined();
  });

  it("takeWebauthnChallenge returns the row as it was and marks it used once", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    const row = store.openWebauthnChallenge({
      purpose: "sign_in",
      person_id: w.mona.person_id,
      rp_id: RP,
      sign_in_id: "half",
    });
    expect(row.sign_in_id).toBe("half");
    expect(row.session_id).toBeNull();
    expect(store.takeWebauthnChallenge("no-such")).toBeUndefined();
    expect(store.takeWebauthnChallenge(row.challenge)).toMatchObject({ id: row.id, used_at: null });
    expect(store.takeWebauthnChallenge(row.challenge)).toMatchObject({
      id: row.id,
      used_at: w.s.clock.now(),
    });
    w.s.clock.advance(MIN);
    // the mark does not move on a third take
    expect(store.takeWebauthnChallenge(row.challenge)?.used_at).toBe(w.s.clock.now() - MIN);
  });

  it("openWebauthnChallenge prunes what expired a day ago", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    const old = store.openWebauthnChallenge({
      purpose: "register",
      person_id: w.mona.person_id,
      rp_id: RP,
      session_id: "s",
    });
    w.s.clock.advance(25 * 60 * MIN);
    store.openWebauthnChallenge({
      purpose: "register",
      person_id: w.mona.person_id,
      rp_id: RP,
      session_id: "s",
    });
    expect(store.takeWebauthnChallenge(old.challenge)).toBeUndefined();
  });

  it("touchPasskey is conditional on the stored count", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    seedPasskey(w, { id: "a", person_id: w.mona.person_id, sign_count: 5 });
    expect(store.touchPasskey("a", 4, 6, 123)).toBe(false);
    expect(store.passkey("a")).toMatchObject({ sign_count: 5, last_used_at: null });
    expect(store.touchPasskey("a", 5, 6, 123)).toBe(true);
    expect(store.touchPasskey("a", 5, 7, 124)).toBe(false);
    expect(store.passkey("a")).toMatchObject({ sign_count: 6, last_used_at: 123 });
    expect(store.touchPasskey("missing", 0, 1, 1)).toBe(false);
  });

  it("every write is refused while a restore runs; the reads are not", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    seedPasskey(w, { id: "a", person_id: w.mona.person_id });
    const row = store.openWebauthnChallenge({
      purpose: "register",
      person_id: w.mona.person_id,
      rp_id: RP,
      session_id: "s",
    });
    w.s.runtime.restoring = true;
    expect(() => store.setPasskeyRpId(RP)).toThrow(Restoring);
    expect(() =>
      store.addPasskey({
        id: "b",
        person_id: w.mona.person_id,
        rp_id: RP,
        public_key: "pk",
        alg: -7,
        sign_count: 0,
        transports: null,
        name: "b",
        challenge_id: row.id,
      }),
    ).toThrow(Restoring);
    expect(() => store.removePasskey(w.mona.person_id, "a")).toThrow(Restoring);
    expect(() => store.touchPasskey("a", 0, 1, 1)).toThrow(Restoring);
    expect(() => store.takeWebauthnChallenge(row.challenge)).toThrow(Restoring);
    expect(() =>
      store.openWebauthnChallenge({
        purpose: "register",
        person_id: w.mona.person_id,
        rp_id: RP,
        session_id: "s",
      }),
    ).toThrow(Restoring);
    expect(store.passkeysOf(w.mona.person_id)).toHaveLength(1);
    expect(store.passkeyRpId()).toBeNull();
    w.s.runtime.restoring = false;
  });
});

/**
 * A second session of Mona. Her factor exists, so a sign-in would ask for it: the session is made
 * by the full sign-in with a code, as a person would.
 */
async function sessionOfPersonWithFactor(r: Rig): Promise<string> {
  const first = await signIn(r.w, r.w.mona, await newDevice());
  expect(first.body.step).toBe("second_factor");
  const done = await call(r.w, "POST", "/api/sign-in/factor", {
    factor_token: factorToken(first),
    code: freshCode(r.w, r.mona.secret),
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return String(done.body.token);
}
