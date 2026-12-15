// Contracts §121.5 and §121.10 «Sign-in» (pass 2, step 7c): a passkey as the second factor at the
// password step — the step body's `methods` / `passkey_rp_ids`, `POST /api/sign-in/factor/passkey`
// (the challenge) and `POST /api/sign-in/factor { passkey }` (the answer) — over the real app with
// a software authenticator. Registration is in `second-factor-passkey.test.ts`.

import { afterEach, describe, expect, it } from "vitest";
import type { SanEntry } from "../certs.ts";
import {
  type Answer,
  adminCall,
  auditAll,
  call,
  codeAt,
  type Device,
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
import { b64urlEncode } from "./webauthn.ts";
import {
  flipByte,
  SoftAuthenticator,
  type SoftOptions,
  type SoftTweaks,
} from "./webauthn-testkit.ts";

afterEach(releaseServers);

const MIN = 60_000;
const INSTANCE = "01J9TEST0000000000000000AB";
const RP = "plant.lan";
const OLD_RP = "line2.plant.lan";
const PORT = 8434;
const ORIGIN = `https://${RP}:${PORT}`;
const IP = "10.1.2.3";

const san = (): SanEntry[] => [
  { type: "dns", value: RP },
  { type: "dns", value: OLD_RP },
  { type: "dns", value: `${INSTANCE}.local` },
  { type: "ip", value: "127.0.0.1" },
];

interface Rig {
  w: SfWorld;
  admin: string;
  mona: { who: Who; secret: string; auth: SoftAuthenticator };
  tom: { who: Who; secret: string; auth: SoftAuthenticator };
}

/** Stores a passkey of the authenticator for a person (the registration route has its own tests). */
function addPasskey(
  w: SfWorld,
  personId: string,
  auth: SoftAuthenticator,
  over: { rp_id?: string; sign_count?: number } = {},
): void {
  seedPasskey(w, {
    id: auth.id,
    person_id: personId,
    rp_id: over.rp_id ?? RP,
    public_key: b64urlEncode(auth.publicKeySpki),
    alg: auth.coseAlg,
    sign_count: over.sign_count ?? 0,
    transports: auth.transports,
    name: "Key",
  });
}

/** Mona and Tom have a factor and a passkey each, at the passkey address `plant.lan`. */
async function rig(alg: "ES256" | "RS256" = "ES256"): Promise<Rig> {
  const w = await sfWorld({
    server: { instanceId: INSTANCE },
    serverInfo: { dataDir: "unused", san: san(), port: PORT, host: "0.0.0.0" },
  });
  const admin = await sessionFor(w, w.adminWho);
  const mona = enrolDirect(w, w.mona.person_id);
  const tom = enrolDirect(w, w.tom.person_id);
  const res = await adminCall(w, admin, "PATCH", "/api/admin/second-factor", {
    passkey_rp_id: RP,
  });
  expect(res.status).toBe(200);
  const monaAuth = await SoftAuthenticator.create({ alg });
  const tomAuth = await SoftAuthenticator.create();
  addPasskey(w, w.mona.person_id, monaAuth);
  addPasskey(w, w.tom.person_id, tomAuth);
  return {
    w,
    admin,
    mona: { who: w.mona, secret: mona.secret, auth: monaAuth },
    tom: { who: w.tom, secret: tom.secret, auth: tomAuth },
  };
}

interface Half {
  token: string;
  device: Device;
  body: Record<string, unknown>;
}

async function half(w: SfWorld, who: Who, ip: string | undefined = IP): Promise<Half> {
  const device = await newDevice();
  const res = await signIn(w, who, device, ip ? { ip } : {});
  expect(res.body.step, JSON.stringify(res.body)).toBe("second_factor");
  return { token: factorToken(res), device, body: res.body };
}

const challengeOf = (w: SfWorld, h: Half, rp: unknown = RP, ip: string | undefined = IP) =>
  call(w, "POST", "/api/sign-in/factor/passkey", { factor_token: h.token, rp_id: rp }, { ip });

const soft = (a: Answer): SoftOptions => a.body as unknown as SoftOptions;

const answerWith = (w: SfWorld, h: Half, passkey: unknown, ip: string | undefined = IP) =>
  call(w, "POST", "/api/sign-in/factor", { factor_token: h.token, passkey }, { ip });

/** Challenge + assertion + answer of one authenticator on a half session. */
async function signInWith(
  w: SfWorld,
  h: Half,
  auth: SoftAuthenticator,
  tweaks: SoftTweaks = {},
): Promise<Answer> {
  const opts = await challengeOf(w, h);
  expect(opts.status, JSON.stringify(opts.body)).toBe(200);
  return answerWith(w, h, await auth.assert(soft(opts), ORIGIN, tweaks));
}

const failuresOf = (w: SfWorld, personId: string) =>
  w.s.runtime.secondFactor.row(personId)?.failures ?? -1;

/** The wire field `then` of the lost-phone path, built from text so that no object literal names it. */
const onward = (value: string): Record<string, string> =>
  JSON.parse(`{"then":${JSON.stringify(value)}}`) as Record<string, string>;

/** The `sign_in` rows of a person (the administrator's own session is in the log too). */
const signIns = (w: SfWorld, personId: string) =>
  auditAll(w, "sign_in").filter((e) => e.who === personId);

const nodeIds = (w: SfWorld): string[] => w.s.runtime.listNodes().map((n) => n.node_id);

describe("the step body offers a passkey only where one can be used (contracts §121.5)", () => {
  it("on: methods list passkey after totp and the recovery codes; passkey_rp_ids is the address", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    expect(h.body.methods).toEqual(["totp", "recovery_code", "passkey"]);
    expect(h.body.passkey_rp_ids).toEqual([RP]);
  });

  it("off: no passkey and no RP IDs, though the passkeys are kept", async () => {
    const r = await rig();
    await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", { passkey_rp_id: null });
    const h = await half(r.w, r.mona.who);
    expect(h.body.methods).toEqual(["totp", "recovery_code"]);
    expect(h.body.passkey_rp_ids).toEqual([]);
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.mona.person_id)).toHaveLength(1);
  });

  it("a person without a passkey, and one whose passkey is of an older address, are not offered one", async () => {
    const r = await rig();
    // Vera has a factor and no passkey
    enrolDirect(r.w, r.w.vera.person_id);
    const vera = await half(r.w, r.w.vera);
    expect(vera.body.methods).toEqual(["totp", "recovery_code"]);
    expect(vera.body.passkey_rp_ids).toEqual([]);
    // Tom's only passkey is moved to an older address: kept, never offered
    r.w.s.runtime.db.run("UPDATE passkey SET rp_id = $rp WHERE person_id = $p", {
      rp: OLD_RP,
      p: r.w.tom.person_id,
    });
    const tom = await half(r.w, r.w.tom);
    expect(tom.body.methods).toEqual(["totp", "recovery_code"]);
    expect(tom.body.passkey_rp_ids).toEqual([]);
    expect(r.w.s.runtime.secondFactor.passkeysOf(r.w.tom.person_id)).toHaveLength(1);
    // with one passkey of each address, only the current one counts
    addPasskey(r.w, r.w.tom.person_id, await SoftAuthenticator.create());
    expect((await half(r.w, r.w.tom)).body.passkey_rp_ids).toEqual([RP]);
  });
});

describe("POST /api/sign-in/factor/passkey (contracts §121.10)", () => {
  it("answers 200 with the challenge, the allowed credentials of the address, and a sign_in row bound to the half session", async () => {
    const r = await rig();
    const second = await SoftAuthenticator.create({ transports: ["usb"] });
    addPasskey(r.w, r.w.mona.person_id, second);
    addPasskey(r.w, r.w.mona.person_id, await SoftAuthenticator.create(), { rp_id: OLD_RP });
    const h = await half(r.w, r.mona.who);
    const res = await challengeOf(r.w, h, "Plant.LAN");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.body).toEqual({
      challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      rp_id: RP,
      allow_credentials: [
        { type: "public-key", id: r.mona.auth.id, transports: r.mona.auth.transports },
        { type: "public-key", id: second.id, transports: ["usb"] },
      ],
      user_verification: "preferred",
      timeout_ms: 120000,
    });
    const halfRow = r.w.s.runtime.db.get<{ id: string }>(
      "SELECT id FROM sign_in_challenge WHERE person_id = $p",
      {
        p: r.w.mona.person_id,
      },
    );
    const row = r.w.s.runtime.db.get<Record<string, unknown>>(
      "SELECT * FROM webauthn_challenge WHERE challenge = $c",
      { c: String(res.body.challenge) },
    );
    expect(row).toMatchObject({
      purpose: "sign_in",
      person_id: r.w.mona.person_id,
      rp_id: RP,
      session_id: null,
      sign_in_id: halfRow?.id,
      expires_at: r.w.s.clock.now() + 5 * MIN,
      used_at: null,
    });
  });

  it("is not counted against the half session; a half session keeps its three newest unused challenges", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const first = await challengeOf(r.w, h);
    for (let i = 0; i < 6; i++) expect((await challengeOf(r.w, h)).status).toBe(200);
    const attempts = r.w.s.runtime.db.get<{ attempts: number }>(
      "SELECT attempts FROM sign_in_challenge WHERE person_id = $p",
      { p: r.w.mona.person_id },
    );
    expect(attempts?.attempts).toBe(0);
    // three live challenges for the half session; the first one is gone
    const live = r.w.s.runtime.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM webauthn_challenge WHERE purpose = 'sign_in' AND used_at IS NULL",
    );
    expect(live?.n).toBe(3);
    const old = await answerWith(r.w, h, await r.mona.auth.assert(soft(first), ORIGIN));
    expect(old.status).toBe(403);
    expect(auditAll(r.w, "second_factor_failed")[0]?.detail).toMatchObject({
      reason: "challenge_unknown",
    });
    // another half session's challenge is not voided
    const other = await half(r.w, r.mona.who);
    const keep = await challengeOf(r.w, other);
    await challengeOf(r.w, h);
    const ok = await answerWith(r.w, other, await r.mona.auth.assert(soft(keep), ORIGIN));
    expect(ok.status).toBe(200);
  });

  it("a double tap does not void the challenge being signed: the answer to the first of three still signs in; a fourth voids the first", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const first = await challengeOf(r.w, h);
    await challengeOf(r.w, h);
    await challengeOf(r.w, h);
    const ok = await answerWith(r.w, h, await r.mona.auth.assert(soft(first), ORIGIN));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(auditAll(r.w, "second_factor_failed")).toEqual([]);

    const h2 = await half(r.w, r.mona.who);
    const one = await challengeOf(r.w, h2);
    const two = await challengeOf(r.w, h2);
    await challengeOf(r.w, h2);
    await challengeOf(r.w, h2);
    const voided = await answerWith(r.w, h2, await r.mona.auth.assert(soft(one), ORIGIN));
    expect(voided.status).toBe(403);
    expect(auditAll(r.w, "second_factor_failed")[0]?.detail).toMatchObject({
      reason: "challenge_unknown",
    });
    // the second of the four is still live
    const next = await answerWith(r.w, h2, await r.mona.auth.assert(soft(two), ORIGIN));
    expect(next.status).toBe(200);
  });

  it("a malformed body is 400; an unknown, used, expired, spent or enrolment token is 401 factor_expired", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    for (const body of [
      {},
      { factor_token: h.token },
      { factor_token: "short", rp_id: RP },
      { factor_token: h.token, rp_id: 5 },
    ]) {
      const res = await call(r.w, "POST", "/api/sign-in/factor/passkey", body, { ip: IP });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body).toEqual({ error: "invalid" });
    }
    const unknown = await challengeOf(r.w, { ...h, token: "a".repeat(h.token.length) });
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual({ error: "factor_expired" });
    // used: a session was opened with it
    const used = await half(r.w, r.mona.who);
    expect((await signInWith(r.w, used, r.mona.auth)).status).toBe(200);
    expect((await challengeOf(r.w, used)).status).toBe(401);
    // spent: five answers
    const spent = await half(r.w, r.mona.who);
    for (let i = 0; i < 5; i++) {
      await answerWith(r.w, spent, { client_data_json: "e30" }, `10.9.9.${i}`);
    }
    expect((await challengeOf(r.w, spent)).status).toBe(401);
    // expired
    const old = await half(r.w, r.mona.who);
    r.w.s.clock.advance(5 * MIN);
    expect((await challengeOf(r.w, old)).status).toBe(401);
    // an enrolment step: Nora has no factor and no password, so use a person asked to enrol
    r.w.s.runtime.secondFactor.setPolicy("everyone");
    const enrol = await signIn(r.w, r.w.vera, await newDevice(), { ip: IP });
    expect(enrol.body.step).toBe("enroll");
    const res = await challengeOf(r.w, {
      token: factorToken(enrol),
      device: await newDevice(),
      body: {},
    });
    expect(res.status).toBe(401);
  });

  it("409 no_passkey_here: off, no passkey of the person, another page host, a passkey of an older address", async () => {
    const r = await rig();
    enrolDirect(r.w, r.w.vera.person_id);
    for (const [who, rp] of [
      [r.w.mona, "other.lan"],
      [r.w.mona, OLD_RP],
      [r.w.mona, "192.168.1.5"],
      [r.w.vera, RP],
    ] as const) {
      const res = await challengeOf(r.w, await half(r.w, who), rp);
      expect(res.status, `${who.name} ${rp}`).toBe(409);
      expect(res.body).toEqual({ error: "no_passkey_here" });
    }
    // a passkey of an older address only
    addPasskey(r.w, r.w.vera.person_id, await SoftAuthenticator.create(), { rp_id: OLD_RP });
    const old = await challengeOf(r.w, await half(r.w, r.w.vera), OLD_RP);
    expect(old.status).toBe(409);
    // off
    await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", { passkey_rp_id: null });
    const off = await challengeOf(r.w, await half(r.w, r.w.mona));
    expect(off.status).toBe(409);
    expect(off.body).toEqual({ error: "no_passkey_here" });
    // nothing of that was counted against a half session
    expect(
      r.w.s.runtime.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sign_in_challenge WHERE attempts > 0",
      )?.n,
    ).toBe(0);
  });

  it("an address blocked by 20 refused answers gets 429, whatever the route", async () => {
    const r = await rig();
    const ip = "10.7.7.7";
    // 4 half sessions × 5 refused passkey answers: passkey failures count in factor-ip
    for (let k = 0; k < 4; k++) {
      const h = await half(r.w, r.mona.who, ip);
      for (let i = 0; i < 5; i++) {
        const res = await answerWith(r.w, h, { client_data_json: "e30" }, ip);
        expect(res.status).toBe(403);
      }
    }
    const h = await half(r.w, r.mona.who, ip);
    const blocked = await challengeOf(r.w, h, RP, ip);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    const answer = await answerWith(r.w, h, { client_data_json: "e30" }, ip);
    expect(answer.status).toBe(429);
    // another address is untouched
    expect((await challengeOf(r.w, h, RP, "10.8.8.8")).status).toBe(200);
  });
});

describe("sign-in by passkey (contracts §121.5, §121.10)", () => {
  for (const alg of ["ES256", "RS256"] as const) {
    it(`${alg} end to end: the session, the node registered only then, the audit, the count`, async () => {
      const r = await rig(alg);
      const h = await half(r.w, r.mona.who);
      expect(nodeIds(r.w)).not.toContain(h.device.node_id);
      const res = await signInWith(r.w, h, r.mona.auth);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(typeof res.body.token).toBe("string");
      expect(res.body.person_id).toBe(r.w.mona.person_id);
      expect(nodeIds(r.w)).toContain(h.device.node_id);
      const signed = signIns(r.w, r.w.mona.person_id)[0];
      expect(signed?.who).toBe(r.w.mona.person_id);
      expect(signed?.detail).toMatchObject({
        login: r.w.mona.email,
        method: "password",
        factor: "passkey",
      });
      expect(r.w.s.runtime.secondFactor.passkey(r.mona.auth.id)).toMatchObject({
        sign_count: 1,
        last_used_at: r.w.s.clock.now(),
      });
      expect(auditAll(r.w, "second_factor_failed")).toEqual([]);
      // the session works
      const me = await own(r.w, String(res.body.token), "GET", "");
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({ state: "on" });
      // the half session is spent, and so is the challenge
      expect((await challengeOf(r.w, h)).status).toBe(401);
      // a second sign-in moves the count on
      const again = await signInWith(r.w, await half(r.w, r.mona.who), r.mona.auth);
      expect(again.status).toBe(200);
      expect(r.w.s.runtime.secondFactor.passkey(r.mona.auth.id)?.sign_count).toBe(2);
    });
  }

  it("a counter of 0 with a stored 0 (a synced passkey) is accepted", async () => {
    const r = await rig();
    const res = await signInWith(r.w, await half(r.w, r.mona.who), r.mona.auth, { counter: 0 });
    expect(res.status).toBe(200);
    expect(r.w.s.runtime.secondFactor.passkey(r.mona.auth.id)?.sign_count).toBe(0);
    expect(r.w.s.runtime.secondFactor.passkey(r.mona.auth.id)?.last_used_at).toBe(
      r.w.s.clock.now(),
    );
  });

  it("two answers with the same assertion at once give exactly one session", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const opts = await challengeOf(r.w, h);
    const assertion = await r.mona.auth.assert(soft(opts), ORIGIN);
    const [a, b] = await Promise.all([
      answerWith(r.w, h, assertion),
      answerWith(r.w, h, assertion),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 403]);
    expect(signIns(r.w, r.w.mona.person_id)).toHaveLength(1);
    expect(r.w.s.runtime.secondFactor.passkey(r.mona.auth.id)?.sign_count).toBe(1);
  });

  it("two proofs in one body, and a replace with a passkey, are 400 invalid and cost nothing", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    for (const body of [
      { factor_token: h.token, passkey: { id: "x" }, code: "123456" },
      { factor_token: h.token, passkey: { id: "x" }, recovery_code: "AAAA-AAAA-AAAA" },
      { factor_token: h.token, passkey: { id: "x" }, ...onward("replace") },
      { factor_token: h.token, passkey: "x" },
      { factor_token: h.token, passkey: [] },
    ]) {
      const res = await call(r.w, "POST", "/api/sign-in/factor", body, { ip: IP });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body).toEqual({ error: "invalid" });
    }
    expect(
      r.w.s.runtime.db.get<{ attempts: number }>(
        "SELECT attempts FROM sign_in_challenge WHERE person_id = $p",
        {
          p: r.w.mona.person_id,
        },
      )?.attempts,
    ).toBe(0);
    expect((await signInWith(r.w, h, r.mona.auth)).status).toBe(200);
  });

  it("a passkey is not a proof on one's own routes", async () => {
    const r = await rig();
    const token = await (async () => {
      const w = r.w;
      // a session of Mona, made through her factor
      const h = await half(w, r.mona.who);
      const res = await call(w, "POST", "/api/sign-in/factor", {
        factor_token: h.token,
        code: freshCode(w, r.mona.secret),
      });
      return String(res.body.token);
    })();
    for (const tail of ["/totp", "/remove", "/recovery-codes", "/passkeys/options"]) {
      const res = await own(r.w, token, "POST", tail, {
        password: r.w.mona.password,
        rp_id: RP,
        passkey: { id: r.mona.auth.id },
      });
      expect(res.status, tail).toBe(400);
      expect(res.body).toEqual({ error: "invalid" });
    }
  });
});

describe("a refused passkey answer (contracts §121.5 (5), §121.10)", () => {
  /** The refusal: 403 passkey_failed with the attempts left, never the reason; the reason is in the audit. */
  async function expectFailed(
    r: Rig,
    res: Answer,
    reason: string,
    h: Half,
    left = 4,
    personId = r.w.mona.person_id,
  ): Promise<void> {
    expect(res.status, `${reason}: ${JSON.stringify(res.body)}`).toBe(403);
    expect(res.body).toEqual({ error: "passkey_failed", attempts_left: left });
    expect(JSON.stringify(res.body)).not.toContain(reason);
    expect(auditAll(r.w, "second_factor_failed")[0]).toMatchObject({
      who: personId,
      detail: { login: expect.any(String), method: "passkey", reason, context: "sign_in" },
    });
    expect(nodeIds(r.w)).not.toContain(h.device.node_id);
    expect(signIns(r.w, personId)).toEqual([]);
  }

  const tweakCases: Array<[string, SoftTweaks]> = [
    ["origin_host", { origin: `https://evil.example:${PORT}` }],
    ["origin_host", { origin: `https://plant.lan.evil.example:${PORT}` }],
    ["origin_scheme", { origin: `http://${RP}:${PORT}` }],
    ["wrong_type", { type: "webauthn.create" }],
    ["cross_origin", { crossOrigin: true }],
    ["bad_signature", { corruptSignature: (s) => flipByte(s) }],
    ["bad_signature", { signedClientDataJson: "{}" }],
    ["rp_id_hash", { rpIdForHash: "other.lan" }],
    ["user_present", { clearFlags: 0x01 }],
    ["user_handle", { userHandle: b64urlEncode(new TextEncoder().encode("someone-else")) }],
    ["challenge_unknown", { challenge: Buffer.alloc(32, 9).toString("base64url") }],
  ];
  for (const [reason, tweaks] of tweakCases) {
    it(`${reason}: ${Object.keys(tweaks).join(", ")}`, async () => {
      const r = await rig();
      const h = await half(r.w, r.mona.who);
      const res = await signInWith(r.w, h, r.mona.auth, tweaks);
      await expectFailed(r, res, reason, h);
      // a TOTP count is for wrong TOTP codes only
      expect(failuresOf(r.w, r.w.mona.person_id)).toBe(0);
      expect(r.w.s.runtime.secondFactor.passkey(r.mona.auth.id)).toMatchObject({
        sign_count: 0,
        last_used_at: null,
      });
    });
  }

  it("a replay of a used challenge; the challenge is spent by a failed answer too", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const opts = await challengeOf(r.w, h);
    const bad = await answerWith(
      r.w,
      h,
      await r.mona.auth.assert(soft(opts), ORIGIN, { corruptSignature: (s) => flipByte(s) }),
    );
    await expectFailed(r, bad, "bad_signature", h);
    const good = await answerWith(r.w, h, await r.mona.auth.assert(soft(opts), ORIGIN));
    await expectFailed(r, good, "challenge_used", h, 3);
  });

  it("an expired challenge", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const opts = await challengeOf(r.w, h);
    // the half session expires with it, so the row's clock is moved instead
    r.w.s.runtime.db.run("UPDATE webauthn_challenge SET expires_at = $now WHERE challenge = $c", {
      now: r.w.s.clock.now(),
      c: String(opts.body.challenge),
    });
    const res = await answerWith(r.w, h, await r.mona.auth.assert(soft(opts), ORIGIN));
    await expectFailed(r, res, "challenge_expired", h);
  });

  it("the challenge of another person; of another half session of the same person; a register challenge", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    // Tom's challenge, answered on Mona's half session
    const tomsHalf = await half(r.w, r.tom.who);
    const toms = await challengeOf(r.w, tomsHalf);
    const stolen = await answerWith(r.w, h, await r.mona.auth.assert(soft(toms), ORIGIN));
    await expectFailed(r, stolen, "challenge_wrong_person", h);
    // another half session of Mona's own
    const other = await half(r.w, r.mona.who);
    const theirs = await challengeOf(r.w, other);
    const wrongHalf = await answerWith(r.w, h, await r.mona.auth.assert(soft(theirs), ORIGIN));
    await expectFailed(r, wrongHalf, "challenge_wrong_session", h, 3);
    // a challenge of a registration
    const reg = r.w.s.runtime.secondFactor.openWebauthnChallenge({
      purpose: "register",
      person_id: r.w.mona.person_id,
      rp_id: RP,
      session_id: "some-session",
    });
    const wrongPurpose = await answerWith(
      r.w,
      h,
      await r.mona.auth.assert({ challenge: reg.challenge, rp_id: RP }, ORIGIN),
    );
    await expectFailed(r, wrongPurpose, "challenge_wrong_purpose", h, 2);
  });

  it("another person's credential, and a passkey whose address is not the challenge's", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const theirs = await signInWith(r.w, h, r.tom.auth);
    await expectFailed(r, theirs, "wrong_passkey", h);
    // an older address's passkey of Mona's own
    const old = await SoftAuthenticator.create();
    addPasskey(r.w, r.w.mona.person_id, old, { rp_id: OLD_RP });
    const res = await signInWith(r.w, h, old);
    await expectFailed(r, res, "rp_id_mismatch", h, 3);
  });

  it("an unknown credential id", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const stranger = await SoftAuthenticator.create();
    const res = await signInWith(r.w, h, stranger);
    await expectFailed(r, res, "wrong_passkey", h);
  });

  it("the count: 5 → 5 and 5 → 3 are refused as a cloned authenticator; 5 → 6 is accepted", async () => {
    const r = await rig();
    r.w.s.runtime.db.run("UPDATE passkey SET sign_count = 5 WHERE id = $id", {
      id: r.mona.auth.id,
    });
    const h = await half(r.w, r.mona.who);
    await expectFailed(r, await signInWith(r.w, h, r.mona.auth, { counter: 5 }), "sign_count", h);
    await expectFailed(
      r,
      await signInWith(r.w, h, r.mona.auth, { counter: 3 }),
      "sign_count",
      h,
      3,
    );
    expect(r.w.s.runtime.secondFactor.passkey(r.mona.auth.id)?.sign_count).toBe(5);
    const ok = await signInWith(r.w, h, r.mona.auth, { counter: 6 });
    expect(ok.status).toBe(200);
    expect(r.w.s.runtime.secondFactor.passkey(r.mona.auth.id)?.sign_count).toBe(6);
  });

  it("passkeys switched off, or moved, between the challenge and the answer", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const opts = await challengeOf(r.w, h);
    const assertion = await r.mona.auth.assert(soft(opts), ORIGIN);
    await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", { passkey_rp_id: null });
    await expectFailed(r, await answerWith(r.w, h, assertion), "passkeys_off", h);
    await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", { passkey_rp_id: OLD_RP });
    await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", { passkey_rp_id: RP });
    const opts2 = await challengeOf(r.w, h);
    await adminCall(r.w, r.admin, "PATCH", "/api/admin/second-factor", { passkey_rp_id: OLD_RP });
    const moved = await answerWith(r.w, h, await r.mona.auth.assert(soft(opts2), ORIGIN));
    await expectFailed(r, moved, "passkey_wrong_address", h, 3);
  });

  it("malformed answers are 403 passkey_failed, never a throw", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    const junk = [
      {},
      { client_data_json: 5 },
      { client_data_json: "!!!" },
      { id: 5, client_data_json: "e30" },
    ];
    let left = 4;
    for (const j of junk) {
      const res = await answerWith(r.w, h, j);
      expect(res.status, JSON.stringify(j)).toBe(403);
      expect(res.body).toEqual({ error: "passkey_failed", attempts_left: left-- });
    }
  });

  it("attempts_left goes down; the fifth failure ends the half session and mails the person; a failure is not a wrong TOTP code", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    for (let left = 4; left >= 0; left--) {
      const res = await signInWith(r.w, h, r.mona.auth, { corruptSignature: (s) => flipByte(s) });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "passkey_failed", attempts_left: left });
    }
    // the half session is over: the answer route says so (the challenge route would too)
    const after = await answerWith(
      r.w,
      h,
      await r.mona.auth.assert({ challenge: "x", rp_id: RP }, ORIGIN),
    );
    expect(after.status).toBe(401);
    expect(after.body).toEqual({ error: "factor_expired" });
    expect(failuresOf(r.w, r.w.mona.person_id)).toBe(0);
    expect(r.w.s.runtime.secondFactor.stateOf(r.w.mona.person_id)).toBe("on");
    // the wrong answers were heard: the person is told at once, as for the other proofs
    await settleMail(r.w);
    expect(auditAll(r.w, "second_factor_failed_notice")).toHaveLength(1);
    expect(
      r.w.sent.some((m) => m.to === r.w.mona.email && /wrong sign-in code/i.test(m.subject)),
    ).toBe(true);
    const failed = auditAll(r.w, "second_factor_failed");
    expect(failed).toHaveLength(5);
    expect(failed.every((e) => e.detail?.reason === "bad_signature")).toBe(true);
  });

  it("the half session notes its first wrong answer (wrong_at, wrong_ip)", async () => {
    const r = await rig();
    const h = await half(r.w, r.mona.who);
    await signInWith(r.w, h, r.mona.auth, { corruptSignature: (s) => flipByte(s) });
    const row = r.w.s.runtime.db.get<{ wrong_at: number | null; wrong_ip: string | null }>(
      "SELECT wrong_at, wrong_ip FROM sign_in_challenge WHERE person_id = $p",
      { p: r.w.mona.person_id },
    );
    expect(row).toEqual({ wrong_at: r.w.s.clock.now(), wrong_ip: IP });
  });
});

describe("a locked TOTP and the passkey (contracts §121.6)", () => {
  it("passkey stays offered while TOTP is locked; its success unlocks TOTP", async () => {
    const r = await rig();
    r.w.s.runtime.db.run(
      "UPDATE second_factor SET failures = 10, failures_since = $now, locked_at = $now WHERE person_id = $p",
      { now: r.w.s.clock.now(), p: r.w.mona.person_id },
    );
    expect(r.w.s.runtime.secondFactor.stateOf(r.w.mona.person_id)).toBe("locked");
    const h = await half(r.w, r.mona.who);
    expect(h.body.methods).toEqual(["recovery_code", "passkey"]);
    expect(h.body.totp_state).toBe("locked");
    // TOTP is refused even with the right code
    const code = await call(
      r.w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: h.token, code: codeAt(r.w, r.mona.secret) },
      { ip: IP },
    );
    expect(code.status).toBe(403);
    expect(code.body).toMatchObject({
      error: "factor_locked",
      methods: ["recovery_code", "passkey"],
    });
    const res = await signInWith(r.w, h, r.mona.auth);
    expect(res.status).toBe(200);
    expect(r.w.s.runtime.secondFactor.stateOf(r.w.mona.person_id)).toBe("on");
    expect(r.w.s.runtime.secondFactor.row(r.w.mona.person_id)).toMatchObject({
      failures: 0,
      failures_since: null,
      locked_at: null,
    });
  });

  it("a failed passkey answer does not unlock; a right TOTP code does not clear the count; a passkey success does", async () => {
    const r = await rig();
    r.w.s.runtime.db.run(
      "UPDATE second_factor SET failures = 4, failures_since = $now WHERE person_id = $p",
      { now: r.w.s.clock.now(), p: r.w.mona.person_id },
    );
    const h = await half(r.w, r.mona.who);
    await signInWith(r.w, h, r.mona.auth, { corruptSignature: (s) => flipByte(s) });
    expect(failuresOf(r.w, r.w.mona.person_id)).toBe(4);
    // a right TOTP code signs in and leaves the count of wrong codes as it was (§121.6)
    const viaTotp = await call(
      r.w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: (await half(r.w, r.mona.who)).token, code: freshCode(r.w, r.mona.secret) },
      { ip: IP },
    );
    expect(viaTotp.status).toBe(200);
    expect(failuresOf(r.w, r.w.mona.person_id)).toBe(4);
    const ok = await signInWith(r.w, h, r.mona.auth);
    expect(ok.status).toBe(200);
    expect(failuresOf(r.w, r.w.mona.person_id)).toBe(0); // a passkey success resets, like a recovery code
  });

  it("while TOTP is unreadable the passkey is still offered and signs in; the secret stays unreadable", async () => {
    const r = await rig();
    // Tom's row now holds Mona's ciphertext: it does not open for him (§121.14)
    const monaStored = r.w.s.runtime.db.get<{ totp_secret: string }>(
      "SELECT totp_secret FROM second_factor WHERE person_id = $p",
      { p: r.w.mona.person_id },
    )?.totp_secret;
    expect(monaStored).toBeTruthy();
    r.w.s.runtime.db.run(
      "UPDATE second_factor SET totp_secret = $s, failures = 3, failures_since = $now WHERE person_id = $p",
      { s: monaStored ?? "", now: r.w.s.clock.now(), p: r.w.tom.person_id },
    );
    const store = r.w.s.runtime.secondFactor;
    expect(store.stateOf(r.w.tom.person_id)).toBe("unreadable");
    const h = await half(r.w, r.tom.who);
    expect(h.body.methods).toEqual(["recovery_code", "passkey"]);
    expect(h.body.totp_state).toBe("unreadable");
    expect(h.body.passkey_rp_ids).toEqual([RP]);
    const res = await signInWith(r.w, h, r.tom.auth);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(signIns(r.w, r.w.tom.person_id)[0]?.detail).toMatchObject({ factor: "passkey" });
    // the contract does not say a passkey repairs the secret, and the code does not: only the
    // count of wrong codes is cleared; a new authenticator is still the way out (§121.14)
    expect(store.stateOf(r.w.tom.person_id)).toBe("unreadable");
    expect(failuresOf(r.w, r.w.tom.person_id)).toBe(0);
  });

  it("a scan of the sign-in side: no challenge, signature, key or client data in the audit, the log, the mail or an answer", async () => {
    const r = await rig();
    const seen: string[] = [];
    const run = async (tweaks: SoftTweaks) => {
      const h = await half(r.w, r.mona.who);
      const opts = await challengeOf(r.w, h);
      const a = await r.mona.auth.assert(soft(opts), ORIGIN, tweaks);
      seen.push(String(opts.body.challenge), a.signature, a.client_data_json, a.authenticator_data);
      return answerWith(r.w, h, a);
    };
    expect((await run({})).status).toBe(200);
    expect((await run({ corruptSignature: (s) => flipByte(s) })).status).toBe(403);
    expect((await run({ origin: "https://evil.example" })).status).toBe(403);
    seen.push(b64urlEncode(r.mona.auth.publicKeySpki));
    r.w.s.clock.advance(10 * MIN);
    await settleMail(r.w);
    const texts = [
      JSON.stringify(auditAll(r.w)),
      r.w.s.logs.join("\n"),
      r.w.sent.map((m) => `${m.subject}\n${m.text}`).join("\n"),
      JSON.stringify((await own(r.w, await sessionTokenFor(r), "GET", "")).body),
      JSON.stringify((await adminCall(r.w, r.admin, "GET", "/api/admin/second-factor")).body),
    ];
    for (const t of texts) for (const secret of seen) expect(t).not.toContain(secret);
    // the credential id is named in no audit row, log or mail of a sign-in (the person's own list shows it)
    for (const t of texts.slice(0, 3)) expect(t).not.toContain(r.mona.auth.id);
    // what a refusal's detail may carry
    for (const e of auditAll(r.w, "second_factor_failed")) {
      expect(Object.keys(e.detail ?? {}).sort()).toEqual(["context", "login", "method", "reason"]);
    }
  });
});

/** A session of Mona, made through her factor. */
async function sessionTokenFor(r: Rig): Promise<string> {
  const h = await half(r.w, r.mona.who);
  const res = await call(
    r.w,
    "POST",
    "/api/sign-in/factor",
    { factor_token: h.token, code: freshCode(r.w, r.mona.secret) },
    { ip: IP },
  );
  return String(res.body.token);
}
