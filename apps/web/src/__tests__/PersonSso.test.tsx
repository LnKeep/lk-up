// The «Single sign-on» row of the person page (contracts §120.13, §120.8): one's own — «Linked as
// {email}» with Unlink, or Link → the proof dialog (the password; a code or a recovery code while a
// second factor exists; the words of Sign-in security) → the tab leaves for the provider with only
// the tab's hash and the proof sent to the start; another person's — an administrator sees the link
// and Unlink, never a Link; «Linked.» after the return. The server is a scripted `fetch` for the
// admin routes and the rig's transport for the link start.

import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { OwnSecondFactor, SsoLinkedBy } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SSO_FLOW_KEY, tabBinding } from "../lib/sso.ts";
import { PersonPage } from "../pages/settings/PersonPage.tsx";
import { PersonSso } from "../pages/settings/PersonSso.tsx";
import { type SsoLinkStartRequest, SyncError } from "../sync/transport.ts";
import { addPerson, createAdminRig, type FakeCall } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const HERE = window.location.origin;
const NAME = "Acme ID";
const IDP = "https://idp.example/authorize";
const PASSWORD = "my own password";

interface World {
  /** Null = no provider. */
  provider: { name: string } | null;
  /** The sign-in options say SSO is on (the provider is enabled) and where it is done. */
  redirectOrigin: string | null;
  /** The sign-in options say password sign-in is closed to everyone but administrators. */
  required: boolean;
  /** The link of the person whose page it is, by whom. */
  identity: { id: string; email: string | null; linked_by: SsoLinkedBy } | null;
  hasPassword: boolean;
  factor: OwnSecondFactor["state"];
  /** The id of the person on whose page we are (for `GET /api/admin/sso`). */
  personId: string;
  personName: string;
}

function world(over: Partial<World> = {}): World {
  return {
    provider: { name: NAME },
    redirectOrigin: HERE,
    required: false,
    identity: null,
    hasPassword: true,
    factor: "off",
    personId: "",
    personName: "Tom Tech",
    ...over,
  };
}

/** The routes the person page and its SSO row ask, over a mutable world. */
function server(w: World) {
  return (c: FakeCall) => {
    if (c.method === "GET" && c.path === "/api/admin/people") {
      return {
        status: 200,
        body: {
          people: [
            {
              person_id: w.personId,
              name: w.personName,
              email: null,
              role: "technician",
              site_ids: [],
              created_at: 0,
              has_password: w.hasPassword,
              has_pin: false,
              second_factor: "off",
              nodes: [],
            },
          ],
        },
      };
    }
    if (c.method === "GET" && c.path === "/api/admin/nodes")
      return { status: 200, body: { nodes: [] } };
    if (c.method === "GET" && c.path.startsWith("/api/admin/sessions"))
      return { status: 200, body: { sessions: [] } };
    if (c.method === "GET" && c.path.startsWith("/api/admin/invites"))
      return { status: 200, body: { invites: [] } };
    if (c.method === "GET" && c.path === "/api/session/sso") {
      return {
        status: 200,
        body: {
          provider: w.provider,
          identity: w.identity
            ? { email: w.identity.email, linked_by: w.identity.linked_by, linked_at: 1 }
            : null,
        },
      };
    }
    if (c.method === "DELETE" && c.path === "/api/session/sso") {
      if (!w.identity) return { status: 404, body: { error: "not_linked" } };
      w.identity = null;
      return { status: 204 };
    }
    if (c.method === "GET" && c.path === "/api/admin/sso") {
      return {
        status: 200,
        body: {
          provider: w.provider ? { ...w.provider, enabled: true } : null,
          identities: w.identity
            ? [
                {
                  id: w.identity.id,
                  person_id: w.personId,
                  person_name: w.personName,
                  email: w.identity.email,
                  name: null,
                  linked_by: w.identity.linked_by,
                  linked_at: 1,
                  last_sign_in_at: null,
                },
              ]
            : [],
          default_redirect_base: null,
          admin_has_password: true,
        },
      };
    }
    if (c.method === "DELETE" && c.path.startsWith("/api/admin/sso/identities/")) {
      w.identity = null;
      return { status: 204 };
    }
    if (c.method === "GET" && c.path === "/api/session/second-factor") {
      return {
        status: 200,
        body: {
          eligible: true,
          required: false,
          policy: "optional",
          state: w.factor,
          enrolled_at: w.factor === "off" ? null : 1,
          recovery_codes_left: 5,
          passkeys: [],
          passkey_url: null,
        } satisfies OwnSecondFactor,
      };
    }
    return undefined;
  };
}

/** `GET /api/sign-in/options` as the public route answers it, through the global `fetch`. */
function stubOptions(w: World): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sign-in/options") {
        return new Response(
          JSON.stringify({
            reset_by_email: false,
            ...(w.provider && w.required ? { sso_required: true } : {}),
            ...(w.provider && w.redirectOrigin
              ? { sso: { name: w.provider.name, redirect_origin: w.redirectOrigin, app: false } }
              : {}),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }),
  );
}

type Rig = Awaited<ReturnType<typeof createAdminRig>>;

interface Opened {
  rig: Rig;
  w: World;
  assign: ReturnType<typeof vi.fn>;
  starts: SsoLinkStartRequest[];
  refuse: { current: SyncError | null };
}

/** The person page of `who` ("me" or another person) with the world scripted. */
async function openPage(
  seed: number,
  who: "me" | { role: "technician" | "admin" },
  over: Partial<World> = {},
  path?: { state?: unknown },
): Promise<Opened> {
  const w = world(over);
  stubOptions(w);
  const assign = vi.fn();
  vi.stubGlobal("location", { origin: HERE, assign, hash: "", pathname: "/", search: "" });
  const refuse: { current: SyncError | null } = { current: null };
  const rig = await createAdminRig(seed, {
    api: server(w),
    sso: { ticket: "T", authorizeUrl: IDP, startRefusal: () => refuse.current },
  });
  const starts: SsoLinkStartRequest[] = [];
  const original = rig.transport.ssoLinkStart.bind(rig.transport);
  vi.spyOn(rig.transport, "ssoLinkStart").mockImplementation((req) => {
    starts.push(req);
    return original(req);
  });
  w.personId =
    who === "me"
      ? rig.person.actor_id
      : await addPerson(rig, w.personName, who.role === "admin" ? "admin" : "technician");
  const pathname = `/settings/people/${w.personId}`;
  render(
    <rig.App
      path={path?.state === undefined ? pathname : { pathname, state: path.state }}
      routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
    />,
  );
  await screen.findByTestId("account");
  return { rig, w, assign, starts, refuse };
}

describe("PersonPage → Single sign-on (contracts §120.13, §120.8)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
  });

  it("one's own page, linked: «Linked as {email}» and Unlink, which removes it and offers Link", async () => {
    const o = await openPage(7201, "me", {
      identity: { id: "I1", email: "me@acme.example", linked_by: "self" },
    });
    const row = await screen.findByTestId("person-sso");
    expect(row.textContent).toContain("Linked as me@acme.example");
    expect(within(row).queryByTestId("person-sso-link")).toBeNull();
    fireEvent.click(within(row).getByTestId("person-sso-unlink"));
    // it asks first, in words about oneself; nothing is sent until it is confirmed
    const ask = await screen.findByTestId("person-sso-unlink-dialog");
    expect(ask.textContent).toContain(`Unlink your ${NAME} account?`);
    expect(ask.textContent).toContain(
      `You will no longer sign in with ${NAME} until you link again.`,
    );
    expect(o.rig.calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(within(ask).getByTestId("person-sso-unlink-confirm"));
    await waitFor(() =>
      expect(o.rig.calls.some((c) => c.method === "DELETE" && c.path === "/api/session/sso")).toBe(
        true,
      ),
    );
    expect(screen.queryByTestId("person-sso-unlink-dialog")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("person-sso-link")).toBeTruthy());
    expect(screen.getByTestId("person-sso").textContent).toContain("Not linked");
    // the link of an own page is removed by the person's own route, never the admin one
    expect(o.rig.calls.some((c) => c.path.startsWith("/api/admin/sso/identities/"))).toBe(false);
  });

  it("Cancel on the Unlink confirm keeps the link and sends nothing", async () => {
    const o = await openPage(7234, "me", {
      identity: { id: "I1", email: "me@acme.example", linked_by: "self" },
    });
    fireEvent.click(await screen.findByTestId("person-sso-unlink"));
    const ask = await screen.findByTestId("person-sso-unlink-dialog");
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("person-sso-unlink-dialog")).toBeNull());
    expect(o.rig.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(screen.getByTestId("person-sso").textContent).toContain("Linked as me@acme.example");
  });

  it("a linked account without a verified address reads «Linked to {name}»", async () => {
    await openPage(7202, "me", { identity: { id: "I1", email: null, linked_by: "self" } });
    expect((await screen.findByTestId("person-sso")).textContent).toContain(`Linked to ${NAME}`);
  });

  it("Link my … account asks the password first; the start carries the tab's hash and the proof, and the tab leaves", async () => {
    const o = await openPage(7203, "me");
    const button = await screen.findByTestId("person-sso-link");
    expect(button.textContent).toBe(`Link my ${NAME} account`);
    fireEvent.click(button);
    const dialog = await screen.findByTestId("person-sso-dialog");
    expect(dialog.textContent).toContain(`Link my ${NAME} account`);
    // no second factor: the password only
    await waitFor(() =>
      expect((within(dialog).getByTestId("person-sso-password") as HTMLInputElement).disabled).toBe(
        false,
      ),
    );
    expect(within(dialog).queryByTestId("person-sso-proof")).toBeNull();
    const go = within(dialog).getByTestId("person-sso-continue") as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    expect(o.starts).toEqual([]);
    fireEvent.change(within(dialog).getByTestId("person-sso-password"), {
      target: { value: PASSWORD },
    });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(o.assign).toHaveBeenCalledTimes(1));
    expect(o.assign).toHaveBeenCalledWith(`${IDP}?flow=flow-1`);

    // the start saw the proof and the binding (never the secret); the flow is kept for this tab only
    const kept = JSON.parse(sessionStorage.getItem(SSO_FLOW_KEY) ?? "null") as Record<
      string,
      string
    >;
    expect(o.starts).toHaveLength(1);
    expect(o.starts[0]).toEqual({
      tab_binding: await tabBinding(kept.tab_secret ?? ""),
      password: PASSWORD,
    });
    expect(kept).toMatchObject({
      flow_id: "flow-1",
      purpose: "link",
      return_to: `/settings/people/${o.w.personId}`,
      name: NAME,
    });
    // the password is kept nowhere
    expect(sessionStorage.getItem(SSO_FLOW_KEY)).not.toContain(PASSWORD);
    expect(JSON.stringify({ ...localStorage })).not.toContain(PASSWORD);
    expect(o.rig.transport.ssoFlows[0]?.purpose).toBe("link");
    expect(JSON.stringify(o.rig.transport.ssoFlows)).not.toContain(PASSWORD);
  });

  it("with a second factor the proof is a code from the app, or a recovery code instead", async () => {
    const o = await openPage(7204, "me", { factor: "on" });
    fireEvent.click(await screen.findByTestId("person-sso-link"));
    const dialog = await screen.findByTestId("person-sso-dialog");
    const proof = await within(dialog).findByLabelText("Code from your authenticator");
    const go = within(dialog).getByTestId("person-sso-continue") as HTMLButtonElement;
    fireEvent.change(within(dialog).getByTestId("person-sso-password"), {
      target: { value: PASSWORD },
    });
    // a password alone is not enough while a factor exists
    expect(go.disabled).toBe(true);
    fireEvent.change(proof, { target: { value: " 123456 " } });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(o.starts).toHaveLength(1));
    expect(o.starts[0]).toMatchObject({ password: PASSWORD, code: "123456" });
    expect("recovery_code" in (o.starts[0] ?? {})).toBe(false);
  });

  it("a recovery code goes as recovery_code; an unreadable authenticator offers only the recovery code", async () => {
    const o = await openPage(7205, "me", { factor: "on" });
    fireEvent.click(await screen.findByTestId("person-sso-link"));
    const dialog = await screen.findByTestId("person-sso-dialog");
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "Use a recovery code instead" }),
    );
    fireEvent.change(within(dialog).getByTestId("person-sso-password"), {
      target: { value: PASSWORD },
    });
    fireEvent.change(within(dialog).getByLabelText("Recovery code"), {
      target: { value: "ABCD-EFGH" },
    });
    fireEvent.click(within(dialog).getByTestId("person-sso-continue"));
    await waitFor(() => expect(o.starts).toHaveLength(1));
    expect(o.starts[0]).toMatchObject({ password: PASSWORD, recovery_code: "ABCD-EFGH" });
    expect("code" in (o.starts[0] ?? {})).toBe(false);

    cleanup();
    await openPage(7206, "me", { factor: "unreadable" });
    fireEvent.click(await screen.findByTestId("person-sso-link"));
    const unreadable = await screen.findByTestId("person-sso-dialog");
    expect(await within(unreadable).findByLabelText("Recovery code")).toBeTruthy();
    expect(within(unreadable).queryByRole("button", { name: /^Use a / })).toBeNull();
  });

  const refusals: Array<[string, SyncError, string]> = [
    ["bad_credentials", new SyncError(403, "bad_credentials"), "That is not your password."],
    [
      "wrong_code",
      new SyncError(403, "wrong_code", undefined, { error: "wrong_code", attempts_left: 4 }),
      "That code is not right, or it was just used. Wait for the next code. (4 tries left)",
    ],
    [
      "wrong_recovery_code",
      new SyncError(403, "wrong_recovery_code"),
      "That recovery code is not right, or it was already used.",
    ],
    [
      "factor_locked",
      new SyncError(403, "factor_locked"),
      "Codes from the app are blocked after too many wrong tries. Use a recovery code instead.",
    ],
    [
      "factor_unreadable",
      new SyncError(403, "factor_unreadable"),
      "Your authenticator has to be set up again. Use a recovery code instead.",
    ],
    [
      "too_many_attempts",
      new SyncError(429, "too_many_attempts", undefined, { retry_after_s: 240 }),
      "Too many attempts. Wait 4 minutes and try again.",
    ],
    [
      "password_too_new",
      new SyncError(409, "password_too_new"),
      "Your password was set or changed after you signed in here. Sign out and sign in again with it, then link your account.",
    ],
    [
      "already_linked",
      new SyncError(409, "already_linked"),
      "You already have a linked account. Unlink it first.",
    ],
    ["sso_off", new SyncError(404, "sso_off"), "Single sign-on is turned off."],
    [
      "sso_wrong_origin",
      new SyncError(409, "sso_wrong_origin", undefined, {
        error: "sso_wrong_origin",
        redirect_origin: "https://plant.acme.example",
      }),
      "Linking is done at https://plant.acme.example. Open LineKeeper Up there and try again.",
    ],
    ["busy", new SyncError(503, "busy"), "The server is busy. Try again in a minute."],
    [
      "no_password",
      new SyncError(409, "no_password"),
      "Set a password first: an administrator is never linked by email.",
    ],
    [
      "unknown",
      new SyncError(500, "internal_error"),
      "The server refused the request (internal_error).",
    ],
  ];
  it.each(refusals)(
    "words a refused start: %s — and nothing leaves, nothing is kept",
    async (_code, refusal, text) => {
      const o = await openPage(7210, "me");
      fireEvent.click(await screen.findByTestId("person-sso-link"));
      const dialog = await screen.findByTestId("person-sso-dialog");
      await waitFor(() =>
        expect(
          (within(dialog).getByTestId("person-sso-password") as HTMLInputElement).disabled,
        ).toBe(false),
      );
      fireEvent.change(within(dialog).getByTestId("person-sso-password"), {
        target: { value: PASSWORD },
      });
      o.refuse.current = refusal;
      fireEvent.click(within(dialog).getByTestId("person-sso-continue"));
      expect((await within(dialog).findByTestId("person-sso-error")).textContent).toBe(text);
      expect(o.assign).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(SSO_FLOW_KEY)).toBeNull();
      expect(o.rig.transport.ssoFlows).toEqual([]);
      // the dialog stays, the password stays for another try, and Cancel leaves
      expect((within(dialog).getByTestId("person-sso-password") as HTMLInputElement).value).toBe(
        PASSWORD,
      );
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByTestId("person-sso-dialog")).toBeNull());
    },
  );

  /**
   * `password_too_new` for `role` on one's own row, with `required` as the sign-in options say. Only
   * administrators reach the Account section of the person page (`canEdit`), so a person who is not
   * one is shown through the row itself.
   */
  async function tooNew(
    seed: number,
    role: "admin" | "technician",
    required: boolean,
  ): Promise<string> {
    const w = world({ required });
    stubOptions(w);
    vi.stubGlobal("location", {
      origin: HERE,
      assign: vi.fn(),
      hash: "",
      pathname: "/",
      search: "",
    });
    const refuse: { current: SyncError | null } = {
      current: new SyncError(409, "password_too_new"),
    };
    const rig = await createAdminRig(seed, {
      api: server(w),
      sso: { ticket: "T", authorizeUrl: IDP, startRefusal: () => refuse.current },
    });
    w.personId = rig.person.actor_id;
    render(
      <rig.App
        path="/row"
        routes={
          <Route
            path="/row"
            element={
              <dl>
                <PersonSso
                  personId={w.personId}
                  personName={w.personName}
                  isSelf
                  role={role}
                  hasPassword
                  removed={false}
                />
              </dl>
            }
          />
        }
      />,
    );
    fireEvent.click(await screen.findByTestId("person-sso-link"));
    const dialog = await screen.findByTestId("person-sso-dialog");
    await waitFor(() =>
      expect((within(dialog).getByTestId("person-sso-password") as HTMLInputElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.change(within(dialog).getByTestId("person-sso-password"), {
      target: { value: PASSWORD },
    });
    fireEvent.click(within(dialog).getByTestId("person-sso-continue"));
    return (await within(dialog).findByTestId("person-sso-error")).textContent ?? "";
  }

  it("password_too_new under «required»: a person who is not an administrator is never told to sign out", async () => {
    const text = await tooNew(7230, "technician", true);
    expect(text).toBe(
      `Your password was set or changed after you signed in here. Ask your administrator to put your company address on your card: then “Sign in with ${NAME}” links you.`,
    );
    expect(text.toLowerCase()).not.toContain("sign out");
    expect(text.toLowerCase()).not.toContain("sign in again");
  });

  it("password_too_new keeps «sign in again» for an administrator under «required» (their password works) and for anyone without «required»", async () => {
    const again =
      "Your password was set or changed after you signed in here. Sign out and sign in again with it, then link your account.";
    expect(await tooNew(7231, "admin", true)).toBe(again);
    cleanup();
    expect(await tooNew(7232, "technician", false)).toBe(again);
  });

  it("a wrong code empties the box for the next one", async () => {
    const o = await openPage(7211, "me", { factor: "on" });
    fireEvent.click(await screen.findByTestId("person-sso-link"));
    const dialog = await screen.findByTestId("person-sso-dialog");
    const proof = (await within(dialog).findByTestId("person-sso-proof")) as HTMLInputElement;
    fireEvent.change(within(dialog).getByTestId("person-sso-password"), {
      target: { value: PASSWORD },
    });
    fireEvent.change(proof, { target: { value: "000000" } });
    o.refuse.current = new SyncError(403, "wrong_code");
    fireEvent.click(within(dialog).getByTestId("person-sso-continue"));
    await within(dialog).findByTestId("person-sso-error");
    expect(proof.value).toBe("");
  });

  it("an administrator without a password is told to set one first, with no dialog to open", async () => {
    await openPage(7212, "me", { hasPassword: false });
    const row = await screen.findByTestId("person-sso");
    await waitFor(() => expect(within(row).getByTestId("person-sso-no-password")).toBeTruthy());
    expect(within(row).getByTestId("person-sso-no-password").textContent).toBe(
      "Set a password first: an administrator is never linked by email.",
    );
    expect(within(row).queryByTestId("person-sso-link")).toBeNull();
  });

  it("away from the redirect origin the person is pointed there, with no button", async () => {
    await openPage(7213, "me", { redirectOrigin: "https://plant.acme.example" });
    const link = await screen.findByTestId("person-sso-elsewhere");
    expect(link.textContent).toBe(`Link my ${NAME} account at https://plant.acme.example`);
    expect(link.getAttribute("href")).toMatch(
      /^https:\/\/plant\.acme\.example\/settings\/people\/[A-Za-z0-9_-]+$/,
    );
    expect(screen.queryByTestId("person-sso-link")).toBeNull();
  });

  it("nothing to link with while the provider is off, in the native shell, or on a link that is not https", async () => {
    await openPage(7214, "me", { redirectOrigin: null });
    expect((await screen.findByTestId("person-sso")).textContent).toContain("Not linked");
    expect(screen.queryByTestId("person-sso-link")).toBeNull();
    expect(screen.queryByTestId("person-sso-elsewhere")).toBeNull();
    cleanup();

    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    await openPage(7215, "me");
    expect((await screen.findByTestId("person-sso")).textContent).toContain("Not linked");
    expect(screen.queryByTestId("person-sso-link")).toBeNull();
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    cleanup();

    await openPage(7216, "me", { redirectOrigin: "http://plant.acme.example" });
    await screen.findByTestId("person-sso");
    expect(screen.queryByTestId("person-sso-elsewhere")).toBeNull();
    expect(screen.queryByTestId("person-sso-link")).toBeNull();
  });

  it("no row at all without a provider, or when the server cannot be asked", async () => {
    await openPage(7217, "me", { provider: null });
    expect(screen.queryByTestId("person-sso")).toBeNull();
    cleanup();
    const rig = await createAdminRig(7218);
    stubOptions(world());
    render(
      <rig.App
        path={`/settings/people/${rig.person.actor_id}`}
        routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
      />,
    );
    await screen.findByTestId("account");
    expect(screen.queryByTestId("person-sso")).toBeNull();
  });

  it("another person's page: an administrator sees the link and Unlink — and never a Link", async () => {
    const o = await openPage(
      7220,
      { role: "technician" },
      {
        identity: { id: "I9", email: "tom@acme.example", linked_by: "email" },
      },
    );
    const row = await screen.findByTestId("person-sso");
    await waitFor(() => expect(row.textContent).toContain("Linked as tom@acme.example"));
    expect(within(row).queryByTestId("person-sso-link")).toBeNull();
    fireEvent.click(within(row).getByTestId("person-sso-unlink"));
    // Settings' words for another person
    const ask = await screen.findByTestId("person-sso-unlink-dialog");
    expect(ask.textContent).toContain("Unlink Tom Tech?");
    expect(ask.textContent).toContain(
      `Tom Tech can no longer sign in with ${NAME} until they are linked again.`,
    );
    expect(o.rig.calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(within(ask).getByTestId("person-sso-unlink-confirm"));
    await waitFor(() =>
      expect(
        o.rig.calls.some((c) => c.method === "DELETE" && c.path === "/api/admin/sso/identities/I9"),
      ).toBe(true),
    );
    // the own-link route is not the admin's way of removing someone else's link
    expect(o.rig.calls.some((c) => c.path === "/api/session/sso")).toBe(false);
    await waitFor(() =>
      expect(screen.getByTestId("person-sso").textContent).toContain("Not linked"),
    );
    expect(screen.queryByTestId("person-sso-link")).toBeNull();
    expect(screen.queryByTestId("person-sso-elsewhere")).toBeNull();
  });

  it("another person, not linked: no Link, and nothing said about administrators for a technician", async () => {
    await openPage(7221, { role: "technician" });
    const row = await screen.findByTestId("person-sso");
    await waitFor(() => expect(row.textContent).toContain("Not linked"));
    expect(within(row).queryByTestId("person-sso-link")).toBeNull();
    expect(row.textContent).not.toContain("An administrator is never linked by email");
  });

  it("an administrator is never linked by email — said on their card; a link made by email before they became one is flagged", async () => {
    await openPage(7222, { role: "admin" });
    const row = await screen.findByTestId("person-sso");
    await waitFor(() => expect(row.textContent).toContain("Not linked"));
    expect(row.textContent).toContain(
      "An administrator is never linked by email: they link their own account on their own page.",
    );
    expect(within(row).queryByTestId("person-sso-stale")).toBeNull();
    cleanup();

    await openPage(
      7223,
      { role: "admin" },
      {
        identity: { id: "I8", email: "ann@acme.example", linked_by: "email" },
      },
    );
    const stale = await screen.findByTestId("person-sso-stale");
    expect(stale.textContent).toContain("so it no longer signs them in");
    // a link the person made themselves is not flagged
    cleanup();
    await openPage(
      7224,
      { role: "admin" },
      {
        identity: { id: "I7", email: "ann@acme.example", linked_by: "self" },
      },
    );
    await screen.findByTestId("person-sso");
    await waitFor(() =>
      expect(screen.getByTestId("person-sso").textContent).toContain("Linked as"),
    );
    expect(screen.queryByTestId("person-sso-stale")).toBeNull();
  });

  it("«Linked.» shows after the return from the provider, and only then", async () => {
    await openPage(7230, "me", {}, { state: { sso_linked: true } });
    expect((await screen.findByTestId("sso-linked")).textContent).toBe("Linked.");
    cleanup();
    await openPage(7231, "me");
    await screen.findByTestId("person-sso");
    expect(screen.queryByTestId("sso-linked")).toBeNull();
  });
});
