// Contracts §121.16 test 11 (the part that needs no routes): the WebAuthn verifier against the
// software authenticator — both algorithms end to end, and every refusal of «What is verified»
// with its reason code. The challenge-row cases (unknown, used, expired, another person's) are
// `checkChallengeRow`; the route tests of the next tasks cover the same through HTTP.

import { createHash } from "node:crypto";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import {
  b64urlDecode,
  b64urlEncode,
  checkChallengeRow,
  checkClientData,
  derToRawEcdsa,
  newWebauthnChallenge,
  PASSKEYS_MAX,
  parseAuthenticatorData,
  parseClientData,
  type RegistrationInput,
  verifyAssertion,
  verifyRegistration,
  WEBAUTHN_CHALLENGE_TTL_MS,
  WEBAUTHN_TIMEOUT_MS,
  type WebauthnReason,
} from "./webauthn.ts";
import {
  derInteger,
  flipByte,
  rawToDerEcdsa,
  SoftAuthenticator,
  type SoftTweaks,
  userHandleOf,
} from "./webauthn-testkit.ts";

const RP = "plant.example";
const ORIGIN = "https://plant.example:8434";
const PERSON = "01JPERSON000000000000000A1";
const OTHER_PERSON = "01JPERSON000000000000000B2";
const enc = new TextEncoder();

const regOptions = (challenge = newWebauthnChallenge()) => ({
  challenge,
  rp: { id: RP },
  user: { id: userHandleOf(PERSON) },
});
const getOptions = (challenge = newWebauthnChallenge()) => ({ challenge, rp_id: RP });

async function register(
  auth: SoftAuthenticator,
  tweaks: SoftTweaks = {},
  patch: Partial<RegistrationInput> = {},
) {
  const options = regOptions();
  const response = auth.register(options, ORIGIN, tweaks);
  const input: RegistrationInput = {
    rp_id: RP,
    challenge: options.challenge,
    ...response,
    ...patch,
  };
  return { input, result: await verifyRegistration(input) };
}

/** A registered passkey as the table would hold it. */
async function stored(auth: SoftAuthenticator, signCount = 0, personId = PERSON) {
  const { result } = await register(auth);
  if (!result.ok) throw new Error(`registration refused: ${result.reason}`);
  return { ...result.passkey, person_id: personId, rp_id: RP, sign_count: signCount };
}

async function assertion(
  auth: SoftAuthenticator,
  opts: {
    tweaks?: SoftTweaks;
    signCount?: number;
    passkeyPatch?: Record<string, unknown>;
    patch?: Record<string, unknown>;
    challengeRp?: string;
    personId?: string;
  } = {},
) {
  const row = { ...(await stored(auth, opts.signCount ?? 0)), ...opts.passkeyPatch };
  const options = getOptions();
  const response = await auth.assert(options, ORIGIN, opts.tweaks);
  return verifyAssertion({
    person_id: opts.personId ?? PERSON,
    passkey: row,
    challenge: { challenge: options.challenge, rp_id: opts.challengeRp ?? RP },
    ...response,
    ...opts.patch,
  });
}

function expectRefused(r: { ok: boolean; reason?: WebauthnReason }, reason: WebauthnReason) {
  expect(r.ok).toBe(false);
  expect(r.reason).toBe(reason);
}

let es256: SoftAuthenticator;
let rs256: SoftAuthenticator;
const fresh = async () => SoftAuthenticator.create({ alg: "ES256" });

beforeAll(async () => {
  es256 = await SoftAuthenticator.create({ alg: "ES256", transports: ["internal", "hybrid"] });
  rs256 = await SoftAuthenticator.create({ alg: "RS256" });
});

describe("good registrations and assertions, both algorithms", () => {
  it("ES256: registers and asserts", async () => {
    const { result } = await register(es256);
    expect(result).toMatchObject({
      ok: true,
      passkey: {
        id: es256.id,
        public_key: b64urlEncode(es256.publicKeySpki),
        alg: -7,
        sign_count: 0,
        transports: ["internal", "hybrid"],
      },
    });
    expect(await assertion(es256)).toEqual({ ok: true, sign_count: 1 });
  });

  it("RS256: registers and asserts", async () => {
    const { result } = await register(rs256);
    expect(result).toMatchObject({ ok: true, passkey: { alg: -257, sign_count: 0 } });
    expect(await assertion(rs256)).toEqual({ ok: true, sign_count: 1 });
  });

  it("stores the registration's signCount and keeps unknown transports", async () => {
    const auth = await fresh();
    const { result } = await register(auth, { counter: 7, transports: ["internal", "quantum"] });
    expect(result).toMatchObject({
      ok: true,
      passkey: { sign_count: 7, transports: ["internal", "quantum"] },
    });
  });

  it("accepts a discoverable credential's user_handle and a null one", async () => {
    const auth = await fresh();
    auth.userHandle = userHandleOf(PERSON);
    expect((await assertion(auth)).ok).toBe(true);
    expect((await assertion(auth, { tweaks: { userHandle: null } })).ok).toBe(true);
  });

  it("accepts UV missing (decision 13: read, not required)", async () => {
    const auth = await fresh();
    auth.uv = false;
    expect((await assertion(auth)).ok).toBe(true);
  });
});

describe("clientData", () => {
  it("wrong type", async () => {
    const a = await fresh();
    const { result } = await register(a, { type: "webauthn.get" });
    expectRefused(result, "wrong_type");
    expectRefused(await assertion(a, { tweaks: { type: "webauthn.create" } }), "wrong_type");
  });

  it("origin of another host, a sub-domain, http:, a path, a user name", async () => {
    const a = await fresh();
    for (const [origin, reason] of [
      ["https://evil.example:8434", "origin_host"],
      ["https://sub.plant.example", "origin_host"],
      ["https://plant.example.evil.example", "origin_host"],
      ["http://plant.example:8434", "origin_scheme"],
      ["https://plant.example/path", "origin_invalid"],
      ["https://plant.example@evil.example", "origin_invalid"],
      ["https://evil.example@plant.example", "origin_invalid"],
      ["not a url", "origin_invalid"],
    ] as const) {
      const { result } = await register(a, { origin });
      expectRefused(result, reason);
    }
    // any port, and a host in capitals, are the RP's
    expect((await register(a, { origin: "https://plant.example" })).result.ok).toBe(true);
    expect((await register(a, { origin: "https://PLANT.example:9443" })).result.ok).toBe(true);
  });

  it("crossOrigin true or odd, topOrigin present; false is fine", async () => {
    const a = await fresh();
    expectRefused((await register(a, { crossOrigin: true })).result, "cross_origin");
    expect((await register(a, { crossOrigin: false })).result.ok).toBe(true);
    expectRefused(
      (await register(a, { clientData: (d) => ({ ...d, crossOrigin: "no" }) })).result,
      "cross_origin",
    );
    expectRefused((await register(a, { topOrigin: "https://plant.example" })).result, "top_origin");
    expectRefused(await assertion(a, { tweaks: { crossOrigin: true } }), "cross_origin");
    expectRefused(await assertion(a, { tweaks: { topOrigin: ORIGIN } }), "top_origin");
  });

  it("a challenge other than the row's", async () => {
    const a = await fresh();
    const { result } = await register(a, { challenge: newWebauthnChallenge() });
    expectRefused(result, "challenge_mismatch");
    expectRefused(
      await assertion(a, { tweaks: { challenge: newWebauthnChallenge() } }),
      "challenge_mismatch",
    );
  });

  it("oversize, not base64url, not UTF-8, not JSON, not an object, missing fields", async () => {
    const a = await fresh();
    const big = b64urlEncode(enc.encode(JSON.stringify({ pad: "x".repeat(4100) })));
    expectRefused((await register(a, {}, { client_data_json: big })).result, "client_data_size");
    for (const bad of [
      "not base64url!",
      "AAA=",
      b64urlEncode(new Uint8Array([0xff, 0xfe, 0xfd])),
      b64urlEncode(enc.encode("{nope")),
      b64urlEncode(enc.encode("[1]")),
      b64urlEncode(enc.encode("null")),
      b64urlEncode(enc.encode('{"type":"webauthn.create"}')),
      b64urlEncode(enc.encode('{"type":1,"challenge":"x","origin":"y"}')),
      42,
      null,
      undefined,
    ]) {
      const { result } = await register(a, {}, { client_data_json: bad });
      expectRefused(result, "client_data_invalid");
    }
  });

  it("parseClientData returns the fields; checkClientData is separate", () => {
    const json = b64urlEncode(
      enc.encode(
        JSON.stringify({
          type: "webauthn.get",
          challenge: "c",
          origin: "https://h",
          crossOrigin: false,
        }),
      ),
    );
    const parsed = parseClientData(json);
    expect(parsed).toEqual({
      ok: true,
      value: {
        type: "webauthn.get",
        challenge: "c",
        origin: "https://h",
        crossOrigin: false,
        topOrigin: undefined,
      },
    });
    if (!parsed.ok) throw new Error("unreachable");
    expect(checkClientData(parsed.value, { type: "webauthn.get", rpId: "h" }).ok).toBe(true);
    expectRefused(
      checkClientData(parsed.value, { type: "webauthn.get", rpId: "x" }),
      "origin_host",
    );
  });
});

describe("authenticatorData", () => {
  it("rpIdHash of another id", async () => {
    const a = await fresh();
    expectRefused((await register(a, { rpIdForHash: "other.example" })).result, "rp_id_hash");
    expectRefused(await assertion(a, { tweaks: { rpIdForHash: "other.example" } }), "rp_id_hash");
  });

  it("UP missing, AT missing on a registration", async () => {
    const a = await fresh();
    expectRefused((await register(a, { clearFlags: 0x01 })).result, "user_present");
    expectRefused(await assertion(a, { tweaks: { clearFlags: 0x01 } }), "user_present");
    expectRefused((await register(a, { clearFlags: 0x40 })).result, "attested_data_missing");
    // an assertion carries no attested data
    expect((await assertion(a, { tweaks: { clearFlags: 0x40 } })).ok).toBe(true);
  });

  it("credential id ≠ id, a bad L", async () => {
    const a = await fresh();
    const other = new Uint8Array(32).fill(7);
    expectRefused(
      (await register(a, { authDataCredentialId: other })).result,
      "credential_id_mismatch",
    );
    // same length, one byte off
    expectRefused(
      (await register(a, { authDataCredentialId: flipByte(a.credentialId, 0) })).result,
      "credential_id_mismatch",
    );
    const setL = (n: number) => (b: Uint8Array) => {
      const c = new Uint8Array(b);
      c[53] = n >> 8;
      c[54] = n & 0xff;
      return c;
    };
    expectRefused((await register(a, { corruptAuthData: setL(0) })).result, "credential_id_length");
    expectRefused(
      (await register(a, { corruptAuthData: setL(1024) })).result,
      "credential_id_length",
    );
    // L longer than the data that follows
    expectRefused(
      (await register(a, { corruptAuthData: setL(900) })).result,
      "auth_data_truncated",
    );
    // L shorter than the id: the compared bytes differ
    expectRefused(
      (await register(a, { corruptAuthData: setL(31) })).result,
      "credential_id_mismatch",
    );
  });

  it("truncated authData", async () => {
    const a = await fresh();
    for (const n of [0, 10, 36]) {
      expectRefused(
        (await register(a, { corruptAuthData: (b) => b.subarray(0, n) })).result,
        "auth_data_truncated",
      );
    }
    // the header but not the attested data
    expectRefused(
      (await register(a, { corruptAuthData: (b) => b.subarray(0, 54) })).result,
      "auth_data_truncated",
    );
    // cut right after the credential id: no COSE key (≥ 56 + L)
    expectRefused(
      (await register(a, { corruptAuthData: (b) => b.subarray(0, 55 + 32) })).result,
      "auth_data_truncated",
    );
    expectRefused(
      await assertion(a, { tweaks: { corruptAuthData: (b) => b.subarray(0, 36) } }),
      "auth_data_truncated",
    );
  });

  it("oversize authData, not base64url", async () => {
    const a = await fresh();
    expectRefused(
      (
        await register(a, {
          corruptAuthData: (b) => new Uint8Array([...b, ...new Uint8Array(2048)]),
        })
      ).result,
      "auth_data_size",
    );
    for (const bad of ["***", 5, null]) {
      expectRefused(
        (await register(a, {}, { authenticator_data: bad })).result,
        "auth_data_invalid",
      );
    }
  });

  it("the signCount is read as u32 big endian", () => {
    const rp = new Uint8Array(createHash("sha256").update(RP).digest());
    const bytes = new Uint8Array(37);
    bytes.set(rp, 0);
    bytes[32] = 0x05;
    bytes.set([0xff, 0x00, 0x00, 0x01], 33);
    const r = parseAuthenticatorData(bytes, { rpId: RP, registration: false });
    expect(r).toMatchObject({ ok: true, value: { up: true, uv: true, sign_count: 0xff000001 } });
  });
});

describe("the registration key", () => {
  it("an algorithm other than −7 and −257 is unsupported", async () => {
    const a = await fresh();
    for (const alg of [-8, -35, 0, 7, "−7", Number.NaN, -7.5]) {
      const { result } = await register(a, { publicKeyAlg: alg as number });
      expect(result).toMatchObject({
        ok: false,
        error: "passkey_unsupported",
        reason: "alg_unsupported",
      });
    }
  });

  it("a 1024-bit RSA key is unsupported", async () => {
    const weak = await SoftAuthenticator.create({ alg: "RS256", rsaBits: 1024 });
    const { result } = await register(weak);
    expect(result).toMatchObject({
      ok: false,
      error: "passkey_unsupported",
      reason: "rsa_too_small",
    });
  });

  it("a key that is not SPKI, or does not fit the algorithm, is unsupported", async () => {
    const a = await fresh();
    const rsa = await SoftAuthenticator.create({ alg: "RS256" });
    for (const key of [new Uint8Array(64).fill(1), a.publicKeySpki.subarray(0, 40)]) {
      const { result } = await register(a, { publicKey: key });
      expect(result).toMatchObject({
        ok: false,
        error: "passkey_unsupported",
        reason: "key_unsupported",
      });
    }
    // an RSA key under −7, an EC key under −257
    expect((await register(a, { publicKey: rsa.publicKeySpki })).result).toMatchObject({
      reason: "key_unsupported",
    });
    expect((await register(a, { publicKeyAlg: -257 })).result).toMatchObject({
      reason: "key_unsupported",
    });
  });

  it("public_key over 1 KB, not base64url, not a string", async () => {
    const a = await fresh();
    const { result } = await register(a, { publicKey: new Uint8Array(1025).fill(3) });
    expect(result).toMatchObject({
      ok: false,
      error: "passkey_invalid",
      reason: "public_key_size",
    });
    for (const bad of ["a=b", 3, null]) {
      const r = await register(a, {}, { public_key: bad });
      expect(r.result).toMatchObject({ ok: false, error: "passkey_invalid" });
    }
    expectRefused((await register(a, {}, { public_key: "" })).result, "public_key_invalid");
  });

  it("transports: more than 8, a long one, a non-string, a non-array → null", async () => {
    const a = await fresh();
    const cases: unknown[] = [
      Array.from({ length: 9 }, () => "usb"),
      ["x".repeat(33)],
      ["usb", 5],
      "usb",
      { 0: "usb" },
      null,
      undefined,
    ];
    for (const transports of cases) {
      const { result } = await register(a, { transports });
      expect(result).toMatchObject({ ok: true, passkey: { transports: null } });
    }
    const edge = await register(a, { transports: Array.from({ length: 8 }, () => "x".repeat(32)) });
    expect(edge.result).toMatchObject({ ok: true });
  });

  it("id: not base64url, empty, over 1023 bytes", async () => {
    const a = await fresh();
    for (const id of ["a b", "", 5, null, "A".repeat(1400)]) {
      const { result } = await register(a, {}, { id: id as string });
      expectRefused(result, "id_invalid");
    }
  });
});

describe("the assertion", () => {
  it("a flipped byte of the signature, and a signature over another clientDataJSON", async () => {
    for (const a of [es256, rs256]) {
      expectRefused(
        await assertion(a, { tweaks: { corruptSignature: (s) => flipByte(s, 10) } }),
        "bad_signature",
      );
      expectRefused(
        await assertion(a, {
          tweaks: { signedClientDataJson: JSON.stringify({ type: "webauthn.get", other: 1 }) },
        }),
        "bad_signature",
      );
    }
  });

  it("a signature by another key", async () => {
    const other = await fresh();
    expectRefused(await assertion(es256, { tweaks: { signWith: other } }), "bad_signature");
    const otherRsa = await SoftAuthenticator.create({ alg: "RS256" });
    expectRefused(await assertion(rs256, { tweaks: { signWith: otherRsa } }), "bad_signature");
    // an RSA signature where ES256 is stored, and the other way round
    expectRefused(await assertion(es256, { tweaks: { signWith: rs256 } }), "bad_signature");
    expectRefused(await assertion(rs256, { tweaks: { signWith: es256 } }), "bad_signature");
  });

  it("authenticator_data missing from an assertion", async () => {
    expectRefused(
      await assertion(es256, { patch: { authenticator_data: undefined } }),
      "auth_data_invalid",
    );
  });

  it("signature over 1 KB, not base64url, not a string", async () => {
    expectRefused(
      await assertion(es256, { patch: { signature: b64urlEncode(new Uint8Array(1025)) } }),
      "signature_size",
    );
    expectRefused(await assertion(es256, { patch: { signature: "a=" } }), "signature_invalid");
    expectRefused(await assertion(es256, { patch: { signature: 5 } }), "signature_invalid");
  });

  it("DER: a trailing byte, a long-form length, an odd integer → bad_signature", async () => {
    const a = es256;
    const tweak = (f: (der: Uint8Array) => Uint8Array): SoftTweaks => ({ corruptSignature: f });
    for (const f of [
      (d: Uint8Array) => new Uint8Array([...d, 0]),
      (d: Uint8Array) => new Uint8Array([0x30, 0x81, d[1] as number, ...d.subarray(2)]),
      (d: Uint8Array) => d.subarray(0, d.length - 1),
      () => new Uint8Array(),
      () => new Uint8Array(64),
    ]) {
      expectRefused(await assertion(a, { tweaks: tweak(f) }), "bad_signature");
    }
  });

  it("another person's credential, a credential that does not exist", async () => {
    expectRefused(await assertion(es256, { personId: OTHER_PERSON }), "wrong_passkey");
    expectRefused(
      await assertion(es256, { passkeyPatch: { person_id: OTHER_PERSON } }),
      "wrong_passkey",
    );
    const auth = await fresh();
    const options = getOptions();
    const response = await auth.assert(options, ORIGIN);
    expectRefused(
      await verifyAssertion({
        person_id: PERSON,
        passkey: null,
        challenge: { challenge: options.challenge, rp_id: RP },
        ...response,
      }),
      "wrong_passkey",
    );
    // the body names another id than the row found
    expectRefused(await assertion(es256, { patch: { id: "AAAA" } }), "wrong_passkey");
  });

  it("a passkey whose rp_id is not the challenge's", async () => {
    expectRefused(
      await assertion(es256, { passkeyPatch: { rp_id: "other.example" } }),
      "rp_id_mismatch",
    );
    expectRefused(await assertion(es256, { challengeRp: "other.example" }), "rp_id_mismatch");
  });

  it("a user_handle of another person", async () => {
    const a = await fresh();
    expectRefused(
      await assertion(a, { tweaks: { userHandle: userHandleOf(OTHER_PERSON) } }),
      "user_handle",
    );
    expectRefused(await assertion(a, { tweaks: { userHandle: "" } }), "user_handle");
    expectRefused(await assertion(a, { patch: { user_handle: 5 } }), "user_handle");
  });

  it("signCount: 5 → 5 and 5 → 3 refused, 0 → 0 accepted, 5 → 6 accepted", async () => {
    const a = await fresh();
    expectRefused(await assertion(a, { signCount: 5, tweaks: { counter: 5 } }), "sign_count");
    expectRefused(await assertion(a, { signCount: 5, tweaks: { counter: 3 } }), "sign_count");
    expectRefused(await assertion(a, { signCount: 5, tweaks: { counter: 0 } }), "sign_count");
    expect(await assertion(a, { signCount: 0, tweaks: { counter: 0 } })).toEqual({
      ok: true,
      sign_count: 0,
    });
    expect(await assertion(a, { signCount: 5, tweaks: { counter: 6 } })).toEqual({
      ok: true,
      sign_count: 6,
    });
    expect(await assertion(a, { signCount: 0, tweaks: { counter: 1 } })).toEqual({
      ok: true,
      sign_count: 1,
    });
    expect(
      await assertion(a, { signCount: 0xffffffff - 1, tweaks: { counter: 0xffffffff } }),
    ).toEqual({
      ok: true,
      sign_count: 0xffffffff,
    });
  });

  it("the signCount is judged after the signature: a bad signature wins", async () => {
    const a = await fresh();
    expectRefused(
      await assertion(a, {
        signCount: 5,
        tweaks: { counter: 5, corruptSignature: (s) => flipByte(s, 8) },
      }),
      "bad_signature",
    );
  });

  it("never throws on junk", async () => {
    const r = await verifyAssertion({
      person_id: PERSON,
      passkey: { id: "x", person_id: PERSON, rp_id: RP, public_key: "!!", alg: -7, sign_count: 0 },
      challenge: { challenge: "c", rp_id: RP },
      id: "x",
      client_data_json: { not: "a string" },
      authenticator_data: 1,
      signature: [],
      user_handle: {},
    });
    expect(r.ok).toBe(false);
    const reg = await verifyRegistration({
      rp_id: RP,
      challenge: "c",
      id: {},
      client_data_json: [],
      authenticator_data: false,
      public_key: 1,
      public_key_alg: "x",
      transports: 3,
    });
    expect(reg.ok).toBe(false);
  });
});

describe("derToRawEcdsa", () => {
  const r32 = new Uint8Array(32).map((_, i) => 0x80 + i); // high bit: DER pads with 0x00
  const s32 = new Uint8Array(32).map((_, i) => 0x10 + i);
  const raw = new Uint8Array([...r32, ...s32]);

  it("a fixed example: a padded r, a plain s", () => {
    const der = new Uint8Array([0x30, 0x45, 0x02, 0x21, 0x00, ...r32, 0x02, 0x20, ...s32]);
    expect(rawToDerEcdsa(raw)).toEqual(der);
    expect(derToRawEcdsa(der)).toEqual(raw);
  });

  it("a short integer is left-padded to 32 bytes", () => {
    const der = new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x05, 0x02, 0x01, 0x7f]);
    const out = derToRawEcdsa(der) as Uint8Array;
    expect(out.length).toBe(64);
    expect(out[31]).toBe(5);
    expect(out[63]).toBe(0x7f);
    expect([...out.subarray(0, 31)].every((b) => b === 0)).toBe(true);
  });

  it("refuses: a long-form length", () => {
    const der = rawToDerEcdsa(raw);
    expect(
      derToRawEcdsa(new Uint8Array([0x30, 0x81, der[1] as number, ...der.subarray(2)])),
    ).toBeNull();
    // a long-form integer length
    const body = [0x02, 0x81, 0x20, ...s32, 0x02, 0x01, 0x01];
    expect(derToRawEcdsa(new Uint8Array([0x30, body.length, ...body]))).toBeNull();
  });

  it("refuses: a 34-byte integer, a 33-byte one that is not 0x00 + a high byte", () => {
    const wrap = (...ints: number[][]) => {
      const body = ints.flatMap((i) => [0x02, i.length, ...i]);
      return new Uint8Array([0x30, body.length, ...body]);
    };
    const one = [0x01];
    expect(derToRawEcdsa(wrap([0x00, 0x00, ...r32], one))).toBeNull(); // 34 bytes
    expect(derToRawEcdsa(wrap([0x01, ...r32], one))).toBeNull(); // 33 bytes, no 0x00 lead
    expect(derToRawEcdsa(wrap([0x00, ...r32], one))).not.toBeNull(); // 33 bytes, 0x00 + 0x80..
    expect(derToRawEcdsa(wrap(one, [0x00, ...new Uint8Array(32).fill(0x01)]))).toBeNull(); // extra zero
  });

  it("refuses: a missing leading zero (a negative integer), an extra leading zero, zero", () => {
    const wrap = (a: number[], b: number[]) => {
      const body = [0x02, a.length, ...a, 0x02, b.length, ...b];
      return new Uint8Array([0x30, body.length, ...body]);
    };
    expect(derToRawEcdsa(wrap([0x80], [0x01]))).toBeNull(); // missing 0x00
    expect(derToRawEcdsa(wrap([0x00, 0x7f], [0x01]))).toBeNull(); // extra 0x00
    expect(derToRawEcdsa(wrap([0x00], [0x01]))).toBeNull(); // zero
    expect(derToRawEcdsa(wrap([0x00, 0x80], [0x01]))).not.toBeNull();
    expect(derToRawEcdsa(wrap([], [0x01]))).toBeNull(); // empty integer
  });

  it("refuses: a trailing byte, a short or a long sequence, a wrong tag", () => {
    const der = rawToDerEcdsa(raw);
    expect(derToRawEcdsa(new Uint8Array([...der, 0x00]))).toBeNull();
    expect(derToRawEcdsa(der.subarray(0, der.length - 1))).toBeNull();
    expect(derToRawEcdsa(flipByte(der, 0, 0x01))).toBeNull(); // 0x31
    expect(derToRawEcdsa(flipByte(der, 2, 0x01))).toBeNull(); // 0x03 for INTEGER
    expect(derToRawEcdsa(new Uint8Array())).toBeNull();
    expect(derToRawEcdsa(new Uint8Array([0x30, 0x00]))).toBeNull();
  });

  it("property: the canonical DER of random r, s round-trips", () => {
    const bytes32 = fc.uint8Array({ minLength: 32, maxLength: 32 });
    fc.assert(
      fc.property(bytes32, bytes32, (r, s) => {
        // 0 is not a signature value (a lone 0x00 is refused); everything else must round-trip
        fc.pre(r.some((b) => b !== 0) && s.some((b) => b !== 0));
        const raw64 = new Uint8Array([...r, ...s]);
        expect(derToRawEcdsa(rawToDerEcdsa(raw64))).toEqual(raw64);
      }),
      { numRuns: 300 },
    );
  });

  it("property: it never throws on random bytes, and what it accepts re-encodes to the same bytes", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 80 }), (der) => {
        const out = derToRawEcdsa(der);
        if (out) {
          expect(out.length).toBe(64);
          expect(rawToDerEcdsa(out)).toEqual(der); // accepted ⇒ canonical
        }
      }),
      { numRuns: 500 },
    );
  });

  it("property: one mutated byte of a canonical DER is refused or still canonical", () => {
    const bytes32 = fc.uint8Array({ minLength: 32, maxLength: 32 });
    fc.assert(
      fc.property(
        bytes32,
        bytes32,
        fc.nat(80),
        fc.integer({ min: 1, max: 255 }),
        (r, s, at, mask) => {
          fc.pre(r.some((b) => b !== 0) && s.some((b) => b !== 0));
          const der = rawToDerEcdsa(new Uint8Array([...r, ...s]));
          const mutated = flipByte(der, at % der.length, mask);
          const out = derToRawEcdsa(mutated);
          if (out) expect(rawToDerEcdsa(out)).toEqual(mutated);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("derInteger is canonical", () => {
    expect(derInteger(new Uint8Array([0, 0, 5]))).toEqual(new Uint8Array([2, 1, 5]));
    expect(derInteger(new Uint8Array([0x80]))).toEqual(new Uint8Array([2, 2, 0, 0x80]));
  });
});

describe("base64url, challenges, the challenge row", () => {
  it("strict decode: no padding, no foreign characters, no stray bits", () => {
    expect(b64urlDecode("AQID")).toEqual(new Uint8Array([1, 2, 3]));
    expect(b64urlDecode("")).toEqual(new Uint8Array());
    for (const bad of ["AQI=", "AQ==", "AQI+", "AQI/", "A QI", "AQ\n", "A", "AQJ", 5, null]) {
      expect(b64urlDecode(bad)).toBeNull();
    }
    expect(b64urlEncode(new Uint8Array([251, 255]))).toBe("-_8");
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        expect(b64urlDecode(b64urlEncode(bytes))).toEqual(bytes);
      }),
    );
  });

  it("constants and challenges", () => {
    expect(b64urlDecode(newWebauthnChallenge())?.length).toBe(32);
    expect(newWebauthnChallenge()).not.toBe(newWebauthnChallenge());
    expect(PASSKEYS_MAX).toBe(10);
    expect(WEBAUTHN_CHALLENGE_TTL_MS).toBe(300_000);
    expect(WEBAUTHN_TIMEOUT_MS).toBe(120_000);
  });

  it("checkChallengeRow: unknown, used, expired, wrong purpose, person, session", () => {
    const row = {
      challenge: "c",
      purpose: "sign_in" as const,
      person_id: PERSON,
      rp_id: RP,
      session_id: null,
      sign_in_id: "half1",
      expires_at: 1000,
      used_at: null,
    };
    const expect_ = { purpose: "sign_in" as const, person_id: PERSON, binding_id: "half1" };
    expect(checkChallengeRow(row, expect_, 999).ok).toBe(true);
    expectRefused(checkChallengeRow(null, expect_, 0), "challenge_unknown");
    expectRefused(checkChallengeRow({ ...row, used_at: 5 }, expect_, 0), "challenge_used");
    expectRefused(checkChallengeRow(row, expect_, 1000), "challenge_expired");
    expectRefused(
      checkChallengeRow(row, { ...expect_, purpose: "register" }, 0),
      "challenge_wrong_purpose",
    );
    expectRefused(
      checkChallengeRow(row, { ...expect_, person_id: OTHER_PERSON }, 0),
      "challenge_wrong_person",
    );
    expectRefused(
      checkChallengeRow(row, { ...expect_, binding_id: "half2" }, 0),
      "challenge_wrong_session",
    );
    const reg = { ...row, purpose: "register" as const, session_id: "s1", sign_in_id: null };
    expect(
      checkChallengeRow(reg, { purpose: "register", person_id: PERSON, binding_id: "s1" }, 0).ok,
    ).toBe(true);
    expectRefused(
      checkChallengeRow(reg, { purpose: "register", person_id: PERSON, binding_id: "s2" }, 0),
      "challenge_wrong_session",
    );
  });
});
