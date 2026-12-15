// Contracts §121.10, §121.12: the browser side of passkeys — base64url, what a browser can do, and the
// two ceremonies — over a fake `navigator.credentials` (no real browser, no authenticator).

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  createPasskey,
  getPasskeyAssertion,
  isPasskeyError,
  type PasskeyCreationOptions,
  PasskeyError,
  type PasskeyRequestOptions,
  passkeysSupported,
  toCreationOptions,
  toRequestOptions,
} from "./webauthn.ts";

/** Bytes 0…n-1, so every position is told apart. */
const seq = (n: number, from = 0) => Uint8Array.from({ length: n }, (_, i) => (from + i) & 0xff);
const buf = (bytes: Uint8Array): ArrayBuffer => bytes.buffer.slice(0) as ArrayBuffer;
const b64u = (bytes: Uint8Array) => bytesToBase64Url(bytes);

const CHALLENGE = b64u(seq(32, 100));
const USER_ID = b64u(new TextEncoder().encode("01JPERSON"));
const CRED_ID = b64u(seq(16, 200));

const CREATION: PasskeyCreationOptions = {
  challenge: CHALLENGE,
  rp: { id: "plant.lan", name: "LineKeeper Up" },
  user: { id: USER_ID, name: "ann@plant.example", display_name: "Ann Admin" },
  pub_key_cred_params: [
    { type: "public-key", alg: -7 },
    { type: "public-key", alg: -257 },
  ],
  exclude_credentials: [{ type: "public-key", id: CRED_ID, transports: ["internal", "hybrid"] }],
  authenticator_selection: { resident_key: "preferred", user_verification: "preferred" },
  attestation: "none",
  timeout_ms: 120_000,
};

const REQUEST: PasskeyRequestOptions = {
  challenge: CHALLENGE,
  rp_id: "plant.lan",
  allow_credentials: [
    { type: "public-key", id: CRED_ID, transports: ["internal"] },
    { type: "public-key", id: b64u(seq(8)), transports: [] },
  ],
  user_verification: "preferred",
  timeout_ms: 120_000,
};

/** A browser with WebAuthn; `get`/`create` are the test's own functions. */
function stubBrowser(opts: {
  create?: (options: CredentialCreationOptions) => Promise<unknown>;
  get?: (options: CredentialRequestOptions) => Promise<unknown>;
  getPublicKey?: boolean;
}) {
  vi.stubGlobal("PublicKeyCredential", class {});
  vi.stubGlobal(
    "AuthenticatorAttestationResponse",
    opts.getPublicKey === false
      ? class {}
      : class {
          getPublicKey() {}
        },
  );
  vi.stubGlobal("navigator", {
    credentials: {
      ...(opts.create ? { create: opts.create } : {}),
      ...(opts.get ? { get: opts.get } : {}),
    },
  });
}

class FakeDomError extends Error {
  constructor(name: string) {
    super(name);
    this.name = name;
  }
}

describe("base64url", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is exact for every length mod 3, with no padding and the URL alphabet", () => {
    for (const n of [0, 1, 2, 3, 4, 5, 31, 32, 33, 255]) {
      const bytes = seq(n, 250);
      const text = b64u(bytes);
      expect(text).not.toMatch(/[+/=]/);
      expect([...base64UrlToBytes(text)]).toEqual([...bytes]);
    }
    // 0xfb 0xff 0xbf is «+/+/» in plain base64: «-_-_» here
    expect(b64u(Uint8Array.from([0xfb, 0xff, 0xbf]))).toBe("-_-_");
    expect([...base64UrlToBytes("-_-_")]).toEqual([0xfb, 0xff, 0xbf]);
    // RFC 4648 vectors
    expect(b64u(new TextEncoder().encode("fooba"))).toBe("Zm9vYmE");
    expect(b64u(new TextEncoder().encode("foobar"))).toBe("Zm9vYmFy");
  });

  it("reads padded and plain base64 too, and an ArrayBuffer or a view as input", () => {
    expect([...base64UrlToBytes("Zm9vYg==")]).toEqual([...new TextEncoder().encode("foob")]);
    expect([...base64UrlToBytes("+/+/")]).toEqual([0xfb, 0xff, 0xbf]);
    const bytes = seq(10, 3);
    expect(bytesToBase64Url(buf(bytes))).toBe(b64u(bytes));
    // a view into a bigger buffer encodes only its own bytes
    const big = seq(20);
    expect(bytesToBase64Url(big.subarray(5, 9))).toBe(b64u(seq(4, 5)));
  });

  it("refuses text that is not base64", () => {
    expect(() => base64UrlToBytes("not base64!")).toThrow(TypeError);
  });
});

describe("passkeysSupported", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("needs PublicKeyCredential and navigator.credentials", () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    expect(passkeysSupported()).toBe(false);
    vi.stubGlobal("PublicKeyCredential", class {});
    vi.stubGlobal("navigator", {});
    expect(passkeysSupported()).toBe(false);
    stubBrowser({ get: async () => null });
    expect(passkeysSupported()).toBe(true);
    expect(passkeysSupported("sign_in")).toBe(true);
  });

  it("signing in needs `get`; adding needs `create` and `getPublicKey`", () => {
    stubBrowser({ create: async () => null });
    expect(passkeysSupported("sign_in")).toBe(false);
    expect(passkeysSupported("add")).toBe(true);

    stubBrowser({ get: async () => null, create: async () => null, getPublicKey: false });
    expect(passkeysSupported("sign_in")).toBe(true);
    expect(passkeysSupported("add")).toBe(false);

    stubBrowser({ get: async () => null });
    expect(passkeysSupported("add")).toBe(false);
  });
});

describe("the options as the browser takes them", () => {
  it("creation options: every base64url field becomes bytes, snake_case becomes camelCase", () => {
    const o = toCreationOptions(CREATION);
    expect([...(o.challenge as Uint8Array)]).toEqual([...seq(32, 100)]);
    expect(o.rp).toEqual({ id: "plant.lan", name: "LineKeeper Up" });
    expect(new TextDecoder().decode(o.user.id as Uint8Array)).toBe("01JPERSON");
    expect(o.user.name).toBe("ann@plant.example");
    expect(o.user.displayName).toBe("Ann Admin");
    expect(o.pubKeyCredParams).toEqual([
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -257 },
    ]);
    expect(o.excludeCredentials).toHaveLength(1);
    expect(Array.from(o.excludeCredentials?.[0]?.id as Uint8Array)).toEqual([...seq(16, 200)]);
    expect(o.excludeCredentials?.[0]?.transports).toEqual(["internal", "hybrid"]);
    expect(o.authenticatorSelection).toEqual({
      residentKey: "preferred",
      userVerification: "preferred",
    });
    expect(o.attestation).toBe("none");
    expect(o.timeout).toBe(120_000);
  });

  it("request options: rp_id is rpId, an empty transports list is left out", () => {
    const o = toRequestOptions(REQUEST);
    expect(o.rpId).toBe("plant.lan");
    expect(o.userVerification).toBe("preferred");
    expect(o.timeout).toBe(120_000);
    expect([...(o.challenge as Uint8Array)]).toEqual([...seq(32, 100)]);
    expect(o.allowCredentials?.map((c) => c.transports)).toEqual([["internal"], undefined]);
    expect(Array.from(o.allowCredentials?.[1]?.id as Uint8Array)).toEqual([...seq(8)]);
  });
});

describe("createPasskey", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** What a browser answers a registration with. */
  function attestation(over: Record<string, unknown> = {}) {
    return {
      id: CRED_ID,
      rawId: buf(seq(16, 200)),
      response: {
        clientDataJSON: buf(seq(40, 1)),
        getAuthenticatorData: () => buf(seq(37, 50)),
        getPublicKey: () => buf(seq(91, 7)),
        getPublicKeyAlgorithm: () => -7,
        getTransports: () => ["internal", "hybrid"],
        ...over,
      },
    };
  }

  it("calls create with the converted options and returns the fields of the registration body, byte for byte", async () => {
    const create = vi.fn(async (_options: CredentialCreationOptions) => attestation());
    stubBrowser({ create });
    const result = await createPasskey(CREATION);
    expect(create).toHaveBeenCalledTimes(1);
    const sent = create.mock.calls[0]?.[0]?.publicKey;
    expect(sent?.rp.id).toBe("plant.lan");
    expect(Array.from(sent?.challenge as Uint8Array)).toEqual([...seq(32, 100)]);
    expect(result).toEqual({
      status: "done",
      value: {
        id: CRED_ID,
        client_data_json: b64u(seq(40, 1)),
        authenticator_data: b64u(seq(37, 50)),
        public_key: b64u(seq(91, 7)),
        public_key_alg: -7,
        transports: ["internal", "hybrid"],
      },
    });
  });

  it("an RS256 key reports its algorithm; a browser without getTransports sends none", async () => {
    stubBrowser({
      create: async () =>
        attestation({ getPublicKeyAlgorithm: () => -257, getTransports: undefined }),
    });
    const result = await createPasskey(CREATION);
    expect(result.status === "done" && result.value.public_key_alg).toBe(-257);
    expect(result.status === "done" && result.value.transports).toEqual([]);
  });

  it("a closed prompt (NotAllowedError, AbortError) is `cancelled`, not an error", async () => {
    for (const name of ["NotAllowedError", "AbortError"]) {
      stubBrowser({
        create: async () => {
          throw new FakeDomError(name);
        },
      });
      expect(await createPasskey(CREATION)).toEqual({ status: "cancelled" });
    }
  });

  it("every other failure is a typed PasskeyError", async () => {
    const cases: Array<[string, string]> = [
      ["SecurityError", "security"],
      ["InvalidStateError", "already_registered"],
      ["NotSupportedError", "unsupported"],
      ["UnknownError", "failed"],
    ];
    for (const [name, code] of cases) {
      stubBrowser({
        create: async () => {
          throw new FakeDomError(name);
        },
      });
      const err = await createPasskey(CREATION).catch((e: unknown) => e);
      expect(isPasskeyError(err, code as never)).toBe(true);
    }
  });

  it("a browser that cannot hand over the public key is `unsupported`, before and after the prompt", async () => {
    // no getPublicKey on the prototype: the prompt is never shown
    const create = vi.fn(async () => attestation());
    stubBrowser({ create, getPublicKey: false });
    await expect(createPasskey(CREATION)).rejects.toMatchObject({ code: "unsupported" });
    expect(create).not.toHaveBeenCalled();
    // an answer without the parts the server needs
    stubBrowser({ create: async () => attestation({ getPublicKey: () => null }) });
    await expect(createPasskey(CREATION)).rejects.toBeInstanceOf(PasskeyError);
    stubBrowser({ create: async () => attestation({ getPublicKeyAlgorithm: undefined }) });
    await expect(createPasskey(CREATION)).rejects.toMatchObject({ code: "unsupported" });
    stubBrowser({ create: async () => null });
    await expect(createPasskey(CREATION)).rejects.toMatchObject({ code: "unsupported" });
  });
});

describe("getPasskeyAssertion", () => {
  afterEach(() => vi.unstubAllGlobals());

  function assertion(userHandle: ArrayBuffer | null) {
    return {
      id: CRED_ID,
      response: {
        clientDataJSON: buf(seq(30, 9)),
        authenticatorData: buf(seq(37, 60)),
        signature: buf(seq(70, 120)),
        userHandle,
      },
    };
  }

  it("calls get with the converted options and returns the proof of the factor route, byte for byte", async () => {
    const get = vi.fn(async (_options: CredentialRequestOptions) =>
      assertion(buf(new TextEncoder().encode("01JPERSON"))),
    );
    stubBrowser({ get });
    const result = await getPasskeyAssertion(REQUEST);
    const sent = get.mock.calls[0]?.[0]?.publicKey;
    expect(sent?.rpId).toBe("plant.lan");
    expect(sent?.allowCredentials).toHaveLength(2);
    expect(result).toEqual({
      status: "done",
      value: {
        id: CRED_ID,
        client_data_json: b64u(seq(30, 9)),
        authenticator_data: b64u(seq(37, 60)),
        signature: b64u(seq(70, 120)),
        user_handle: USER_ID,
      },
    });
  });

  it("no user handle (null or empty) is null", async () => {
    stubBrowser({ get: async () => assertion(null) });
    const none = await getPasskeyAssertion(REQUEST);
    expect(none.status === "done" && none.value.user_handle).toBeNull();
    stubBrowser({ get: async () => assertion(new ArrayBuffer(0)) });
    const empty = await getPasskeyAssertion(REQUEST);
    expect(empty.status === "done" && empty.value.user_handle).toBeNull();
  });

  it("a closed prompt is `cancelled`; a bad address and anything else are typed errors", async () => {
    stubBrowser({
      get: async () => {
        throw new FakeDomError("NotAllowedError");
      },
    });
    expect(await getPasskeyAssertion(REQUEST)).toEqual({ status: "cancelled" });
    stubBrowser({
      get: async () => {
        throw new FakeDomError("SecurityError");
      },
    });
    await expect(getPasskeyAssertion(REQUEST)).rejects.toMatchObject({ code: "security" });
    stubBrowser({
      get: async () => {
        throw new Error("boom");
      },
    });
    await expect(getPasskeyAssertion(REQUEST)).rejects.toMatchObject({ code: "failed" });
  });

  it("without WebAuthn it is `unsupported` and nothing is asked", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    await expect(getPasskeyAssertion(REQUEST)).rejects.toMatchObject({ code: "unsupported" });
  });
});
