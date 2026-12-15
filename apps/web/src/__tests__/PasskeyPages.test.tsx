// Contracts §121.10, §121.12 (pass 2): the passkey parts of the sign-in step and of Sign-in security —
// over a fake `navigator.credentials` and a scripted server, no real browser. Where a passkey is
// offered (the exact conditions), what the browser's answer becomes on the wire, a closed prompt, a
// refused passkey, and the honest sentences where a passkey cannot be made. The passkey address of
// Settings → Security is in `SecondFactorPages.test.tsx`.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { OwnPasskey, OwnSecondFactor } from "../lib/admin.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { bytesToBase64Url } from "../lib/webauthn.ts";
import { MySecurityPage } from "../pages/settings/MySecurityPage.tsx";
import { deviceLabel } from "../sync/context.tsx";
import type { InProcessSecondFactor } from "../sync/in-process.ts";
import { SyncError } from "../sync/transport.ts";
import { createAdminRig, type FakeCall, type FakeReply } from "./admin-rig.tsx";
import { createSignInRig, RIG_LOGIN, RIG_PASSWORD } from "./signin-rig.tsx";

const T0 = Date.UTC(2026, 9, 4, 9, 0, 0);
const T1 = Date.UTC(2026, 9, 5, 7, 30, 0);
const seq = (n: number, from = 0) => Uint8Array.from({ length: n }, (_, i) => (from + i) & 0xff);
const buf = (bytes: Uint8Array): ArrayBuffer => bytes.buffer.slice(0) as ArrayBuffer;
const b64u = (bytes: Uint8Array) => bytesToBase64Url(bytes);

/** The jsdom page is open at `http://localhost:3000`, so `location.hostname` is `localhost`. */
const HOST = "localhost";
const CRED_ID = b64u(seq(16, 200));

// ----- a fake browser ------------------------------------------------------------------------------

type CredentialFn = (options: Record<string, unknown>) => Promise<unknown>;

/** A browser with WebAuthn whose `get` / `create` are the test's own. */
function installWebAuthn(
  opts: { get?: CredentialFn; create?: CredentialFn; getPublicKey?: boolean } = {},
): void {
  vi.stubGlobal("PublicKeyCredential", class {});
  vi.stubGlobal(
    "AuthenticatorAttestationResponse",
    opts.getPublicKey === false
      ? class {}
      : class {
          getPublicKey() {}
        },
  );
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get: opts.get, create: opts.create },
  });
}

function uninstallWebAuthn(): void {
  Reflect.deleteProperty(navigator, "credentials");
  vi.unstubAllGlobals();
}

/** What the browser answers a `get` with: bytes in, so the wire form can be told byte for byte. */
const ASSERTION = {
  id: CRED_ID,
  response: {
    clientDataJSON: buf(seq(30, 9)),
    authenticatorData: buf(seq(37, 60)),
    signature: buf(seq(70, 120)),
    userHandle: null,
  },
};
const ASSERTION_WIRE = {
  id: CRED_ID,
  client_data_json: b64u(seq(30, 9)),
  authenticator_data: b64u(seq(37, 60)),
  signature: b64u(seq(70, 120)),
  user_handle: null,
};

/** What the browser answers a `create` with, and the registration fields the page must post for it. */
const ATTESTATION = {
  id: b64u(seq(20, 33)),
  rawId: buf(seq(20, 33)),
  response: {
    clientDataJSON: buf(seq(40, 1)),
    getAuthenticatorData: () => buf(seq(37, 50)),
    getPublicKey: () => buf(seq(91, 7)),
    getPublicKeyAlgorithm: () => -7,
    getTransports: () => ["internal", "hybrid"],
  },
};
const ATTESTATION_WIRE = {
  id: b64u(seq(20, 33)),
  client_data_json: b64u(seq(40, 1)),
  authenticator_data: b64u(seq(37, 50)),
  public_key: b64u(seq(91, 7)),
  public_key_alg: -7,
  transports: ["internal", "hybrid"],
};

class DomError extends Error {
  constructor(name: string) {
    super(name);
    this.name = name;
  }
}

function inApp(): void {
  vi.stubGlobal("Capacitor", { isNativePlatform: () => true });
}

// ----- the sign-in step ----------------------------------------------------------------------------

function factor(over: Partial<InProcessSecondFactor> = {}): InProcessSecondFactor {
  return {
    step: "second_factor",
    code: "123456",
    recoveryCodes: ["RRRR-RRRR-RRRR"],
    passkey: { rp_ids: [HOST], id: CRED_ID },
    ...over,
  };
}

async function passwordStep(rig: Awaited<ReturnType<typeof createSignInRig>>) {
  render(<rig.App />);
  const login = await screen.findByLabelText("Email or name");
  await waitFor(() => expect(login.hasAttribute("disabled")).toBe(false));
  fireEvent.change(login, { target: { value: RIG_LOGIN } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: RIG_PASSWORD } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByTestId("sf-step", {}, { timeout: 5000 });
}

describe("Use a passkey at the second step (contracts §121.12)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    localStorage.clear();
  });
  afterEach(() => {
    clearSessionToken();
    vi.restoreAllMocks();
    uninstallWebAuthn();
  });

  it("is offered with a passkey at this host, a capable browser and no iPhone app; the prompt, then the factor route, then signed in", async () => {
    const get = vi.fn(async (_options: Record<string, unknown>) => ASSERTION);
    installWebAuthn({ get });
    const rig = await createSignInRig(300, { secondFactor: factor() });
    const send = vi.spyOn(rig.transport, "signInFactor");
    await passwordStep(rig);
    const button = await screen.findByTestId("sf-use-passkey");
    expect(button.textContent).toBe("Use a passkey");
    // the code form is still there beside it
    expect(screen.getByTestId("sf-code")).toBeTruthy();
    expect(getSessionToken()).toBeNull();

    fireEvent.click(button);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
    // options for this half session at this page's host
    expect(rig.transport.passkeyOptionRequests).toEqual([
      { factor_token: "half-session", rp_id: HOST },
    ]);
    // the browser was asked with the server's challenge and credentials
    const asked = get.mock.calls[0]?.[0]?.publicKey as PublicKeyCredentialRequestOptions;
    expect(asked.rpId).toBe(HOST);
    expect([...new Uint8Array(asked.challenge as Uint8Array)]).toEqual([
      ...Uint8Array.from(atob("Y2hhbGxlbmdl"), (c) => c.charCodeAt(0)),
    ]);
    expect(asked.allowCredentials).toHaveLength(1);
    // exactly the browser's fields went to the factor route, as the `passkey` proof — beside the
    // device's own proof (contracts §128.3) and nothing else
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      factor_token: "half-session",
      passkey: ASSERTION_WIRE,
      node_proof: { at: expect.any(Number), sig: expect.any(String) },
    });
  });

  it("is also offered when the authenticator's codes are blocked, and the blocked note names it", async () => {
    installWebAuthn({ get: async () => ASSERTION });
    const rig = await createSignInRig(301, { secondFactor: factor({ locked: true }) });
    await passwordStep(rig);
    expect(screen.getByTestId("sf-step").getAttribute("data-phase")).toBe("recovery");
    expect(await screen.findByTestId("sf-use-passkey")).toBeTruthy();
    expect(screen.getByTestId("sf-blocked").textContent).toBe(
      "Codes from the app are blocked after too many wrong tries. Use a recovery code or a passkey, or ask an administrator.",
    );
    fireEvent.click(screen.getByTestId("sf-use-passkey"));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
  });

  const hidden: Array<[string, () => void, Partial<InProcessSecondFactor>]> = [
    [
      "the person has no passkey (no `passkey` method)",
      () => installWebAuthn({ get: async () => ASSERTION }),
      { passkey: undefined },
    ],
    [
      "none of the passkeys is stored under this host",
      () => installWebAuthn({ get: async () => ASSERTION }),
      { passkey: { rp_ids: ["plant.lan"], id: CRED_ID } },
    ],
    ["the browser has no WebAuthn", () => {}, {}],
    [
      "the page is the iPhone app",
      () => {
        installWebAuthn({ get: async () => ASSERTION });
        inApp();
        // the app opens on the invite-code form; the person chose the password one
        localStorage.setItem("lkup.signin_mode", "password");
      },
      {},
    ],
  ];
  it.each(hidden)("is not offered when %s", async (_why, setup, over) => {
    setup();
    const rig = await createSignInRig(310 + hidden.findIndex((h) => h[0] === _why), {
      secondFactor: factor(over),
    });
    await passwordStep(rig);
    expect(screen.getByTestId("sf-code")).toBeTruthy();
    expect(screen.queryByTestId("sf-use-passkey")).toBeNull();
    // the code still signs in
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("sf-verify"));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
  });

  it("a passkey the server refuses shows the tries left like a wrong code, and the step stays", async () => {
    installWebAuthn({ get: async () => ({ ...ASSERTION, id: b64u(seq(16, 1)) }) });
    const rig = await createSignInRig(302, { secondFactor: factor() });
    await passwordStep(rig);
    fireEvent.click(await screen.findByTestId("sf-use-passkey"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That passkey was not accepted. (4 tries left)",
    );
    expect(screen.getByTestId("sf-step")).toBeTruthy();
    expect(getSessionToken()).toBeNull();
    // the button is back, and the code the person has still works
    expect((screen.getByTestId("sf-use-passkey") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("sf-verify"));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
  });

  it("a closed prompt returns to the step quietly: no banner, no call to the factor route", async () => {
    const get = vi.fn(async (_options: Record<string, unknown>) => {
      throw new DomError("NotAllowedError");
    });
    installWebAuthn({ get });
    const rig = await createSignInRig(303, { secondFactor: factor() });
    const send = vi.spyOn(rig.transport, "signInFactor");
    await passwordStep(rig);
    fireEvent.click(await screen.findByTestId("sf-use-passkey"));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect((screen.getByTestId("sf-use-passkey") as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByTestId("sf-step").getAttribute("data-phase")).toBe("code");
    expect(getSessionToken()).toBeNull();
  });

  it("another failure of the browser (an address it does not trust) is said in words", async () => {
    installWebAuthn({
      get: async () => {
        throw new DomError("SecurityError");
      },
    });
    const rig = await createSignInRig(304, { secondFactor: factor() });
    await passwordStep(rig);
    fireEvent.click(await screen.findByTestId("sf-use-passkey"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This browser does not trust this address, so it cannot use a passkey here. Use a code instead.",
    );
  });

  it("a half session that ran out is the password form again, with the note, like for a code", async () => {
    installWebAuthn({ get: async () => ASSERTION });
    const rig = await createSignInRig(305, { secondFactor: factor() });
    vi.spyOn(rig.transport, "signInFactor").mockRejectedValue(new SyncError(401, "factor_expired"));
    await passwordStep(rig);
    fireEvent.click(await screen.findByTestId("sf-use-passkey"));
    await waitFor(() => expect(screen.queryByTestId("sf-step")).toBeNull());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The sign-in took too long. Enter your password again.",
    );
    expect(screen.getByLabelText("Password")).toBeTruthy();
  });

  it("no passkey here (a 409 from the options) is said, not a banner of codes", async () => {
    installWebAuthn({ get: async () => ASSERTION });
    const rig = await createSignInRig(306, { secondFactor: factor() });
    vi.spyOn(rig.transport, "signInPasskeyOptions").mockRejectedValue(
      new SyncError(409, "no_passkey_here"),
    );
    await passwordStep(rig);
    fireEvent.click(await screen.findByTestId("sf-use-passkey"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "None of your passkeys works at this address. Use a code instead.",
    );
  });
});

// ----- Sign-in security -----------------------------------------------------------------------------

const PROOF_PASSWORD = "my password";
const PROOF_CODE = "111111";

function own(over: Partial<OwnSecondFactor> = {}): OwnSecondFactor {
  return {
    eligible: true,
    required: false,
    policy: "optional",
    state: "on",
    enrolled_at: T0,
    recovery_codes_left: 8,
    passkeys: [],
    passkey_url: `https://${HOST}:8434`,
    ...over,
  };
}

const LAPTOP: OwnPasskey = {
  id: b64u(seq(16, 1)),
  name: "Work laptop",
  rp_id: HOST,
  created_at: T0,
  last_used_at: T1,
};
const PHONE: OwnPasskey = {
  id: b64u(seq(16, 90)),
  name: "Phone",
  rp_id: HOST,
  created_at: T0,
  last_used_at: null,
};

const OPTIONS = {
  challenge: b64u(seq(32, 100)),
  rp: { id: HOST, name: "LineKeeper Up" },
  user: {
    id: b64u(new TextEncoder().encode("01JPERSON")),
    name: "ann@plant.example",
    display_name: "Ann",
  },
  pub_key_cred_params: [
    { type: "public-key", alg: -7 },
    { type: "public-key", alg: -257 },
  ],
  exclude_credentials: [],
  authenticator_selection: { resident_key: "preferred", user_verification: "preferred" },
  attestation: "none",
  timeout_ms: 120000,
};

/** A scripted server for Sign-in security with passkeys; `state` changes as the page changes it. */
function ownServer(initial: OwnSecondFactor) {
  const state = {
    own: { ...initial, passkeys: [...initial.passkeys] },
    optionsBodies: [] as Array<Record<string, unknown>>,
    addBodies: [] as Array<Record<string, unknown>>,
    removed: [] as Array<{ path: string; body: Record<string, unknown> }>,
    /** A refusal of the options route, or of the registration, to script. */
    optionsError: null as { status: number; body: Record<string, unknown> } | null,
    addError: null as { status: number; body: Record<string, unknown> } | null,
  };
  const proofError = (body: Record<string, unknown>): FakeReply => {
    if (body.password !== PROOF_PASSWORD)
      return { status: 403, body: { error: "bad_credentials" } };
    if (body.code !== PROOF_CODE && !body.recovery_code) {
      return { status: 403, body: { error: "wrong_code", attempts_left: 4 } };
    }
    return undefined;
  };
  const handler = (call: FakeCall): FakeReply => {
    const body = (call.body ?? {}) as Record<string, unknown>;
    if (call.path === "/api/session/second-factor" && call.method === "GET") {
      return { status: 200, body: state.own };
    }
    if (call.path === "/api/session/second-factor/passkeys/options") {
      state.optionsBodies.push(body);
      if (state.optionsError) return state.optionsError;
      return proofError(body) ?? { status: 200, body: OPTIONS };
    }
    if (call.path === "/api/session/second-factor/passkeys") {
      state.addBodies.push(body);
      if (state.addError) return state.addError;
      const made: OwnPasskey = {
        id: String(body.id),
        name: String(body.name),
        rp_id: HOST,
        created_at: T1,
        last_used_at: null,
      };
      state.own = { ...state.own, passkeys: [...state.own.passkeys, made] };
      return {
        status: 201,
        body: { passkey: { id: made.id, name: made.name, rp_id: made.rp_id, created_at: T1 } },
      };
    }
    const remove = /^\/api\/session\/second-factor\/passkeys\/([^/]+)\/remove$/.exec(call.path);
    if (remove) {
      const refused = proofError(body);
      if (refused) return refused;
      const id = decodeURIComponent(remove[1] ?? "");
      if (!state.own.passkeys.some((p) => p.id === id)) {
        return { status: 404, body: { error: "passkey_not_found" } };
      }
      state.removed.push({ path: call.path, body });
      state.own = { ...state.own, passkeys: state.own.passkeys.filter((p) => p.id !== id) };
      return { status: 204 };
    }
    return undefined;
  };
  return { state, handler };
}

async function myPage(initial: OwnSecondFactor, seed: number) {
  const server = ownServer(initial);
  const rig = await createAdminRig(seed, { api: server.handler, role: "manager" });
  render(
    <rig.App
      path="/settings/my-security"
      routes={<Route path="/settings/my-security" element={<MySecurityPage />} />}
    />,
  );
  await screen.findByRole("heading", { level: 1, name: "Sign-in security" });
  return { rig, server };
}

const typeInto = (label: string | RegExp, value: string, scope: HTMLElement = document.body) =>
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } });

/** Add a passkey up to the naming step: the button, the password and a code, Continue. */
async function toNaming() {
  fireEvent.click(await screen.findByTestId("passkey-add"));
  const dialog = await screen.findByRole("dialog");
  typeInto("Your password", PROOF_PASSWORD, dialog);
  typeInto("Code from your authenticator", PROOF_CODE, dialog);
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  return dialog;
}

describe("Sign-in security → Passkeys (contracts §121.12)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.restoreAllMocks();
    uninstallWebAuthn();
  });

  it("lists the person's passkeys: name, made, last used, a Remove each", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    await myPage(own({ passkeys: [LAPTOP, PHONE] }), 320);
    const rows = await screen.findAllByTestId("passkey-row");
    const fmt = (ms: number) =>
      new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(ms);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Work laptop");
    expect(rows[0]?.textContent).toContain(`Made ${fmt(T0)}`);
    expect(rows[0]?.textContent).toContain(`Last used ${fmt(T1)}`);
    expect(rows[1]?.textContent).toContain("Phone");
    expect(rows[1]?.textContent).toContain("Never used");
    expect(screen.getAllByTestId("passkey-remove")).toHaveLength(2);
    expect(screen.getByTestId("passkey-add")).toBeTruthy();
  });

  it("with two-step sign-in on and no passkeys yet it says so and offers Add", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    await myPage(own(), 321);
    expect(await screen.findByTestId("passkey-none")).toBeTruthy();
    expect(screen.queryAllByTestId("passkey-row")).toHaveLength(0);
    expect(screen.getByTestId("passkey-add")).toBeTruthy();
  });

  it("without two-step sign-in there is no Passkeys block at all", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    await myPage(own({ state: "off", enrolled_at: null, recovery_codes_left: 0 }), 322);
    await screen.findByTestId("my-security");
    expect(screen.queryByTestId("my-security-passkeys")).toBeNull();
    expect(screen.queryByTestId("passkey-add")).toBeNull();
    expect(screen.queryByTestId("passkey-off")).toBeNull();
  });

  it("Add: password and code, then a name (the device's label by default), the browser's prompt, the POST with exactly the browser's fields", async () => {
    const create = vi.fn(async (_options: Record<string, unknown>) => ATTESTATION);
    installWebAuthn({ create });
    const { server } = await myPage(own(), 323);
    await screen.findByTestId("passkey-none");

    // a wrong proof is said inside the dialog and spends nothing else
    fireEvent.click(screen.getByTestId("passkey-add"));
    const dialog = await screen.findByRole("dialog");
    typeInto("Your password", "wrong", dialog);
    typeInto("Code from your authenticator", PROOF_CODE, dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That is not your password.",
    );
    expect(create).not.toHaveBeenCalled();

    typeInto("Your password", PROOF_PASSWORD, dialog);
    typeInto("Code from your authenticator", PROOF_CODE, dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    const name = (await screen.findByTestId("passkey-name")) as HTMLInputElement;
    // the options carry the proof and the page's host
    expect(server.state.optionsBodies.at(-1)).toEqual({
      password: PROOF_PASSWORD,
      code: PROOF_CODE,
      rp_id: HOST,
    });
    // nothing is prompted until the person confirms the name
    expect(create).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(name.value).toBe(deviceLabel());
    expect(screen.queryByTestId("passkey-add")).toBeNull();

    fireEvent.change(name, { target: { value: "  Office PC " } });
    fireEvent.click(screen.getByTestId("passkey-create"));
    await waitFor(() => expect(server.state.addBodies).toHaveLength(1));
    const asked = create.mock.calls[0]?.[0]?.publicKey as PublicKeyCredentialCreationOptions;
    expect(asked.rp.id).toBe(HOST);
    expect(asked.user.displayName).toBe("Ann");
    // the body is the name and exactly the fake credential's fields
    expect(server.state.addBodies[0]).toEqual({ name: "Office PC", ...ATTESTATION_WIRE });

    const rows = await screen.findAllByTestId("passkey-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("Office PC");
    expect(screen.getByTestId("passkey-note").textContent).toBe("Passkey added.");
    expect(screen.queryByTestId("passkey-name")).toBeNull();
    expect(screen.getByTestId("passkey-add")).toBeTruthy();
  });

  it("a closed prompt changes nothing: the name stays, no banner, no POST; trying again works", async () => {
    let cancel = true;
    const create = vi.fn(async (_options: Record<string, unknown>) => {
      if (cancel) throw new DomError("NotAllowedError");
      return ATTESTATION;
    });
    installWebAuthn({ create });
    const { server } = await myPage(own(), 324);
    await toNaming();
    fireEvent.click(await screen.findByTestId("passkey-create"));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect((screen.getByTestId("passkey-create") as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(server.state.addBodies).toHaveLength(0);
    expect(screen.getByTestId("passkey-name")).toBeTruthy();
    // only one challenge was asked for
    expect(server.state.optionsBodies).toHaveLength(1);

    cancel = false;
    fireEvent.click(screen.getByTestId("passkey-create"));
    await waitFor(() => expect(server.state.addBodies).toHaveLength(1));
    expect(await screen.findByTestId("passkey-note")).toBeTruthy();
  });

  it("Cancel on the name drops the challenge and offers Add again", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    await myPage(own(), 325);
    await toNaming();
    await screen.findByTestId("passkey-name");
    fireEvent.click(
      within(screen.getByTestId("passkey-naming")).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(screen.queryByTestId("passkey-name")).toBeNull());
    expect(screen.getByTestId("passkey-add")).toBeTruthy();
  });

  const optionsRefusals: Array<[string, number, Record<string, unknown>, string]> = [
    [
      "no_totp",
      409,
      { error: "no_totp" },
      "Set up two-step sign-in first: a passkey is always added on top of it.",
    ],
    ["passkeys_off", 409, { error: "passkeys_off" }, "Passkeys are off on this server."],
    [
      "passkey_wrong_address",
      409,
      { error: "passkey_wrong_address", passkey_url: "https://plant.lan:8434" },
      `Passkeys work at https://plant.lan:8434; this page is open at ${HOST}.`,
    ],
    [
      "too_many_passkeys",
      409,
      { error: "too_many_passkeys" },
      "You have the most passkeys you can have (10). Remove one first.",
    ],
    [
      "too_many_attempts",
      429,
      { error: "too_many_attempts", retry_after_s: 300 },
      "Too many attempts. Wait 5 minutes and try again.",
    ],
    [
      "a code that is not right",
      403,
      { error: "wrong_code", attempts_left: 3 },
      "That code is not right, or it was just used. Wait for the next code. (3 tries left)",
    ],
  ];
  it.each(optionsRefusals)(
    "Add, refused with %s: its own sentence inside the dialog",
    async (_name, status, body, text) => {
      installWebAuthn({ create: async () => ATTESTATION });
      const { server } = await myPage(
        own(),
        330 + optionsRefusals.findIndex((r) => r[0] === _name),
      );
      server.state.optionsError = { status, body };
      const dialog = await toNaming();
      expect((await within(dialog).findByRole("alert")).textContent).toBe(text);
      expect(screen.queryByTestId("passkey-name")).toBeNull();
    },
  );

  const addRefusals: Array<[string, number, Record<string, unknown>, string]> = [
    [
      "passkey_exists",
      409,
      { error: "passkey_exists" },
      "This device already holds a passkey for your account.",
    ],
    [
      "passkey_invalid",
      400,
      { error: "passkey_invalid" },
      "The passkey could not be checked. Try adding it again.",
    ],
    [
      "passkey_unsupported",
      400,
      { error: "passkey_unsupported" },
      "This device makes passkeys that this server cannot use. Try another device or browser.",
    ],
    [
      "passkey_wrong_address",
      409,
      { error: "passkey_wrong_address", passkey_url: "https://plant.lan:8434" },
      `Passkeys work at https://plant.lan:8434; this page is open at ${HOST}.`,
    ],
    [
      "too_many_passkeys",
      409,
      { error: "too_many_passkeys" },
      "You have the most passkeys you can have (10). Remove one first.",
    ],
  ];
  it.each(addRefusals)(
    "the registration refused with %s: its own sentence, and the person starts again",
    async (_name, status, body, text) => {
      installWebAuthn({ create: async () => ATTESTATION });
      const { server } = await myPage(own(), 340 + addRefusals.findIndex((r) => r[0] === _name));
      await toNaming();
      server.state.addError = { status, body };
      fireEvent.click(await screen.findByTestId("passkey-create"));
      expect((await screen.findByRole("alert")).textContent).toBe(text);
      // the challenge is used up: the naming step is gone, Add is back
      await waitFor(() => expect(screen.queryByTestId("passkey-name")).toBeNull());
      expect(screen.getByTestId("passkey-add")).toBeTruthy();
    },
  );

  it("the browser's own failures are said in words: an address it does not trust, a passkey already on this device", async () => {
    let name = "SecurityError";
    installWebAuthn({
      create: async () => {
        throw new DomError(name);
      },
    });
    await myPage(own(), 350);
    await toNaming();
    fireEvent.click(await screen.findByTestId("passkey-create"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This browser does not trust this address, so it cannot make a passkey here.",
    );
    name = "InvalidStateError";
    fireEvent.click(screen.getByTestId("passkey-create"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "This device already holds a passkey for your account.",
      ),
    );
    name = "Weird";
    fireEvent.click(screen.getByTestId("passkey-create"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "The passkey could not be made. Try again.",
      ),
    );
  });

  it("Remove asks the password and a code like the other own actions, then the row goes", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    const { server } = await myPage(own({ passkeys: [LAPTOP, PHONE] }), 351);
    const rows = await screen.findAllByTestId("passkey-row");
    fireEvent.click(within(rows[0] as HTMLElement).getByTestId("passkey-remove"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(
      "Remove the passkey Work laptop? It stops working at once.",
    );
    typeInto("Your password", PROOF_PASSWORD, dialog);
    typeInto("Code from your authenticator", "000000", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "That code is not right",
    );
    expect(server.state.removed).toEqual([]);
    typeInto("Code from your authenticator", PROOF_CODE, dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(server.state.removed).toHaveLength(1));
    expect(server.state.removed[0]).toEqual({
      path: `/api/session/second-factor/passkeys/${encodeURIComponent(LAPTOP.id)}/remove`,
      body: { password: PROOF_PASSWORD, code: PROOF_CODE },
    });
    await waitFor(() => expect(screen.getAllByTestId("passkey-row")).toHaveLength(1));
    expect(screen.getByTestId("passkey-row").textContent).toContain("Phone");
    expect(screen.getByTestId("passkey-note").textContent).toBe("Passkey removed.");
  });

  it("Remove works with a recovery code instead of a code", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    const { server } = await myPage(own({ passkeys: [PHONE] }), 352);
    fireEvent.click(await screen.findByTestId("passkey-remove"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use a recovery code instead" }));
    typeInto("Your password", PROOF_PASSWORD, dialog);
    typeInto("Recovery code", "AAAA-BBBB-CCCC", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(server.state.removed).toHaveLength(1));
    expect(server.state.removed[0]?.body).toEqual({
      password: PROOF_PASSWORD,
      recovery_code: "AAAA-BBBB-CCCC",
    });
  });

  it("a passkey that is already gone is said, and the list is read again", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    const { server } = await myPage(own({ passkeys: [PHONE] }), 353);
    fireEvent.click(await screen.findByTestId("passkey-remove"));
    server.state.own = { ...server.state.own, passkeys: [] };
    const dialog = await screen.findByRole("dialog");
    typeInto("Your password", PROOF_PASSWORD, dialog);
    typeInto("Code from your authenticator", PROOF_CODE, dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That passkey is already gone.",
    );
    await waitFor(() => expect(screen.queryAllByTestId("passkey-row")).toHaveLength(0));
  });

  // ----- the honest sentences instead of the button ---------------------------------------------

  it("passkeys off on the server: the sentence, no button", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    await myPage(own({ passkey_url: null }), 360);
    expect((await screen.findByTestId("passkey-off")).textContent).toBe(
      "Passkeys are off on this server: they need a name for the server (not an IP address) that browsers trust. An administrator can set one under Settings → Security.",
    );
    expect(screen.queryByTestId("passkey-add")).toBeNull();
  });

  it("inside the iPhone app: the sentence with the passkey address, no button", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    inApp();
    await myPage(own({ passkey_url: "https://plant.lan:8434" }), 361);
    expect((await screen.findByTestId("passkey-in-app")).textContent).toBe(
      "Passkeys work in a web browser at https://plant.lan:8434, not in this app. Here you use the code from your authenticator app.",
    );
    expect(screen.queryByTestId("passkey-add")).toBeNull();
  });

  it("the page is at another address: the sentence and a link to the same path there", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    await myPage(own({ passkey_url: "https://plant.lan:8434" }), 362);
    const note = await screen.findByTestId("passkey-elsewhere");
    expect(note.textContent).toContain(
      `Passkeys work at https://plant.lan:8434; this page is open at ${HOST}.`,
    );
    expect(screen.getByTestId("passkey-elsewhere-link").getAttribute("href")).toBe(
      "https://plant.lan:8434/settings/my-security",
    );
    expect(screen.queryByTestId("passkey-add")).toBeNull();
  });

  it("a browser that cannot hand over the public key: «This browser cannot add a passkey.»", async () => {
    installWebAuthn({ create: async () => ATTESTATION, getPublicKey: false });
    await myPage(own(), 363);
    expect((await screen.findByTestId("passkey-no-browser")).textContent).toBe(
      "This browser cannot add a passkey.",
    );
    expect(screen.queryByTestId("passkey-add")).toBeNull();
  });

  it("a browser with no WebAuthn at all says the same, and the list stays so a passkey can still be removed", async () => {
    await myPage(own({ passkeys: [PHONE] }), 364);
    expect(await screen.findByTestId("passkey-no-browser")).toBeTruthy();
    expect(screen.getByTestId("passkey-remove")).toBeTruthy();
  });

  it("passkeys off still lists the passkeys that are kept, with Remove", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    await myPage(own({ passkey_url: null, passkeys: [PHONE] }), 365);
    expect(await screen.findByTestId("passkey-off")).toBeTruthy();
    expect(screen.getAllByTestId("passkey-row")).toHaveLength(1);
    expect(screen.getByTestId("passkey-remove")).toBeTruthy();
  });

  it("offline there is no Add and no Remove", async () => {
    installWebAuthn({ create: async () => ATTESTATION });
    vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(false);
    await myPage(own({ passkeys: [PHONE] }), 366);
    await screen.findByTestId("my-security-passkeys");
    expect((screen.getByTestId("passkey-add") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("passkey-remove") as HTMLButtonElement).disabled).toBe(true);
  });
});
