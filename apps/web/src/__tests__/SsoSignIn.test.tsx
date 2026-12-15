// Contracts §120.12: signing in with the provider on the web. The block on `/sign-in` (the button at
// the redirect origin, the link to it elsewhere, nothing in the native shell), the start (the flow
// kept in this tab, only the tab's hash sent, the tab sent to the provider), and `/sign-in/sso`
// (the fragment dropped at once, the finish, the session applied like a password sign-in, every
// code's text, no stored flow). `fetch` is scripted for the options; the rig's transport is the
// server.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { SSO_FLOW_KEY, tabBinding } from "../lib/sso.ts";
import { SyncError } from "../sync/transport.ts";
import { createSignInRig, RIG_INVITE, RIG_LOGIN, RIG_PASSWORD } from "./signin-rig.tsx";

const NAME = "Acme ID";
const TICKET = "TICKET-0123456789";
const SECRET = "tab-secret-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const IDP = "https://idp.example/authorize";

interface Options {
  sso?: { name: string; redirect_origin: string; app?: boolean };
  sso_required?: boolean;
}

/** `GET /api/sign-in/options` scripted: the server's answer, keys left out while SSO is off. */
function scriptOptions(opts: Options): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === "/api/sign-in/options") {
      return new Response(
        JSON.stringify({
          reset_by_email: false,
          ...(opts.sso ? { sso: { app: false, ...opts.sso } } : {}),
          ...(opts.sso && opts.sso_required !== undefined
            ? { sso_required: opts.sso_required }
            : {}),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const HERE = window.location.origin;

/** A flow as the sign-in page's start leaves it in this tab. */
function storeFlow(over: Partial<Record<string, unknown>> = {}): void {
  sessionStorage.setItem(
    SSO_FLOW_KEY,
    JSON.stringify({
      flow_id: "flow-1",
      tab_secret: SECRET,
      purpose: "sign_in",
      return_to: "/",
      name: NAME,
      ...over,
    }),
  );
}

/** The address the server's callback `303` lands on, fragment and all. */
function landOn(fragment: string): void {
  window.history.replaceState(null, "", `/sign-in/sso${fragment}`);
}

const SSO_ROOM: Parameters<typeof createSignInRig>[1] = { sso: { ticket: TICKET } };

describe("sign in with the provider: /sign-in (contracts §120.12)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    sessionStorage.clear();
  });
  afterEach(() => {
    clearSessionToken();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    window.history.replaceState(null, "", "/");
  });

  async function ready(): Promise<void> {
    const login = await screen.findByLabelText("Email or name");
    await waitFor(() => expect(login.hasAttribute("disabled")).toBe(false));
  }

  it("shows the button above the mode switch only while SSO is on and this is the redirect origin", async () => {
    scriptOptions({ sso: { name: NAME, redirect_origin: HERE } });
    const rig = await createSignInRig(300, SSO_ROOM);
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    expect(button.textContent).toBe(`Sign in with ${NAME}`);
    expect(screen.queryByTestId("signin-sso-elsewhere")).toBeNull();
    // above the Password / Invite code switch, with the «or» divider between
    const modes = screen.getByRole("group", { name: "Sign-in method" });
    expect(button.compareDocumentPosition(modes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId("signin-sso-or").textContent).toBe("or");
    // the password form is unchanged, and there is no «required» note
    expect(screen.getByRole("button", { name: "Password" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByTestId("signin-sso-required")).toBeNull();
  });

  it("offers a link to the redirect origin at any other origin, never the button", async () => {
    scriptOptions({ sso: { name: NAME, redirect_origin: "https://plant.example.com" } });
    const rig = await createSignInRig(301, SSO_ROOM);
    render(<rig.App />);
    const link = await screen.findByTestId("signin-sso-elsewhere");
    expect(link.textContent).toBe(`Sign in with ${NAME} at https://plant.example.com`);
    expect(link.getAttribute("href")).toBe("https://plant.example.com/sign-in");
    expect(screen.queryByTestId("signin-sso")).toBeNull();
  });

  it("puts nothing on the page without a provider: a server without SSO, or one that is off", async () => {
    scriptOptions({});
    const rig = await createSignInRig(302, SSO_ROOM);
    render(<rig.App />);
    await ready();
    expect(screen.queryByTestId("signin-sso")).toBeNull();
    expect(screen.queryByTestId("signin-sso-elsewhere")).toBeNull();
    expect(screen.queryByTestId("signin-sso-or")).toBeNull();
    expect(screen.queryByTestId("signin-sso-required")).toBeNull();
  });

  it("puts nothing on the page when the options cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const rig = await createSignInRig(303, SSO_ROOM);
    render(<rig.App />);
    await ready();
    expect(screen.queryByTestId("signin-sso")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is not offered in the native shell before the iPhone app's pass C, even with SSO on", async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const fetchFn = scriptOptions({ sso: { name: NAME, redirect_origin: HERE } });
    const rig = await createSignInRig(304, SSO_ROOM);
    render(<rig.App />);
    await screen.findByLabelText("Invite code");
    await waitFor(() => expect(fetchFn).toHaveBeenCalled());
    expect(screen.queryByTestId("signin-sso")).toBeNull();
    expect(screen.queryByTestId("signin-sso-elsewhere")).toBeNull();
    expect(screen.queryByTestId("signin-sso-or")).toBeNull();
  });

  it("under «required» the Password mode stays, for administrators, with its note", async () => {
    scriptOptions({ sso: { name: NAME, redirect_origin: HERE }, sso_required: true });
    const rig = await createSignInRig(305, SSO_ROOM);
    render(<rig.App />);
    expect((await screen.findByTestId("signin-sso-required")).textContent).toBe(
      "Only administrators sign in with a password here.",
    );
    await ready();
    // an administrator still signs in with the password
    fireEvent.change(screen.getByLabelText("Email or name"), { target: { value: RIG_LOGIN } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: RIG_PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
  });

  it("reads the «required» refusal of a password as «Use Sign in with {name}»", async () => {
    scriptOptions({ sso: { name: NAME, redirect_origin: HERE }, sso_required: true });
    const rig = await createSignInRig(306, { sso: { ticket: TICKET, passwordRefused: true } });
    render(<rig.App />);
    await screen.findByTestId("signin-sso");
    await ready();
    fireEvent.change(screen.getByLabelText("Email or name"), { target: { value: RIG_LOGIN } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: RIG_PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      `Your organization signs in with ${NAME}. Use “Sign in with ${NAME}”.`,
    );
    expect(getSessionToken()).toBeNull();
  });

  it("start: keeps the flow in this tab, sends only the tab's hash, and sends the tab to the provider", async () => {
    scriptOptions({ sso: { name: NAME, redirect_origin: HERE } });
    const assign = vi.fn();
    vi.stubGlobal("location", {
      origin: HERE,
      assign,
      hash: "",
      pathname: "/sign-in",
      search: "",
    });
    const rig = await createSignInRig(307, { sso: { ticket: TICKET, authorizeUrl: IDP } });
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign).toHaveBeenCalledWith(`${IDP}?flow=flow-1`);

    // what this tab kept: the flow, the secret (not in the address, not in localStorage)
    const kept = JSON.parse(sessionStorage.getItem(SSO_FLOW_KEY) ?? "null") as Record<
      string,
      string
    >;
    expect(kept).toMatchObject({
      flow_id: "flow-1",
      purpose: "sign_in",
      return_to: "/",
      name: NAME,
    });
    expect(kept.tab_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify({ ...localStorage })).not.toContain(kept.tab_secret);

    // what the server saw: this device's node and the binding — never the secret
    const [flow] = rig.transport.ssoFlows;
    expect(rig.transport.ssoFlows).toHaveLength(1);
    expect(flow?.purpose).toBe("sign_in");
    expect(flow?.node?.node_id).toBe(rig.node.node_id);
    expect(flow?.tab_binding).toBe(await tabBinding(kept.tab_secret ?? ""));
    expect(flow?.tab_binding).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(flow)).not.toContain(kept.tab_secret);
    // nothing is signed in by the start
    expect(getSessionToken()).toBeNull();
  });

  it("start: a refusal stays on the page — nothing kept, nowhere to go", async () => {
    scriptOptions({ sso: { name: NAME, redirect_origin: HERE } });
    const assign = vi.fn();
    vi.stubGlobal("location", {
      origin: HERE,
      assign,
      hash: "",
      pathname: "/sign-in",
      search: "",
    });
    const rig = await createSignInRig(308, {
      sso: { ticket: TICKET, startRefusal: () => new SyncError(503, "busy") },
    });
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The server is busy. Try again in a minute.",
    );
    expect(assign).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(SSO_FLOW_KEY)).toBeNull();
    // the button is usable again
    expect(screen.getByTestId("signin-sso").hasAttribute("disabled")).toBe(false);
  });

  it("start: a provider address that is not https never takes the tab", async () => {
    scriptOptions({ sso: { name: NAME, redirect_origin: HERE } });
    const assign = vi.fn();
    vi.stubGlobal("location", {
      origin: HERE,
      assign,
      hash: "",
      pathname: "/sign-in",
      search: "",
    });
    const rig = await createSignInRig(309, {
      sso: { ticket: TICKET, authorizeUrl: "javascript:alert(1)//" },
    });
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe("Sign-in failed (sso_bad_url).");
    expect(assign).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(SSO_FLOW_KEY)).toBeNull();
  });
});

describe("/sign-in/sso (contracts §120.12)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    sessionStorage.clear();
  });
  afterEach(() => {
    clearSessionToken();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  /** A flow the rig's server knows, started by this tab with `SECRET`. */
  async function startedFlow(rig: Awaited<ReturnType<typeof createSignInRig>>): Promise<void> {
    await rig.transport.ssoStart({
      node: { node_id: rig.node.node_id, public_key: rig.node.keys.publicKeyB64, kind: "browser" },
      tab_binding: await tabBinding(SECRET),
      client: "web",
    });
  }

  it("drops the fragment at once, finishes, and signs the device in like a password sign-in", async () => {
    const rig = await createSignInRig(310, SSO_ROOM);
    await startedFlow(rig);
    storeFlow();
    landOn(`#ticket=${TICKET}`);
    render(<rig.App path="/sign-in/sso" />);
    // «Finishing sign-in…» while the finish is on its way
    expect(screen.getByTestId("sso-return").textContent).toBe("Finishing sign-in…");
    // the fragment is gone from the address in the same breath
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(TICKET);

    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    // the same session a password sign-in opens: token, active person, the node bound to them
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
    expect(await rig.db.meta("active_actor")).toBe(rig.person.actor_id);
    expect(rig.authority.getNode(rig.node.node_id)?.actor_id).toBe(rig.person.actor_id);
    // the flow was taken and deleted; the ticket and the secret are kept nowhere
    expect(sessionStorage.getItem(SSO_FLOW_KEY)).toBeNull();
    for (const store of [sessionStorage, localStorage]) {
      const all = JSON.stringify({ ...store });
      expect(all).not.toContain(TICKET);
      expect(all).not.toContain(SECRET);
    }
    expect(rig.transport.ssoFlows[0]?.done).toBe(true);
  });

  it("finishes once under React's development double run", async () => {
    const rig = await createSignInRig(311, SSO_ROOM);
    await startedFlow(rig);
    storeFlow();
    landOn(`#ticket=${TICKET}`);
    render(
      <StrictMode>
        <rig.App path="/sign-in/sso" />
      </StrictMode>,
    );
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
  });

  const TEXTS: Array<[string, string]> = [
    ["cancelled", "Sign-in was cancelled."],
    ["idp_error", `${NAME} refused the sign-in. Try again or ask your administrator.`],
    [
      "expired",
      "This sign-in expired or was started in another tab or browser. Start it again here.",
    ],
    ["unavailable", "The server is busy. Try again in a minute."],
    ["rate_limited", "Too many sign-in attempts from this network. Try again in a few minutes."],
    ["sso_off", "Single sign-on is turned off."],
    [
      "exchange_failed",
      `The server could not finish the sign-in with ${NAME}. Ask your administrator to run Test in Settings → Sign-in.`,
    ],
    [
      "token_invalid",
      `The answer from ${NAME} failed the server's checks. Ask your administrator.`,
    ],
    ["domain_not_allowed", "Accounts of this email domain cannot sign in here."],
    [
      "not_linked",
      `Your ${NAME} account is not linked to anybody here. Ask your administrator to check the email on your person card, or sign in another way and link it.`,
    ],
    ["no_access", "Your account has no access here any more. Ask your administrator."],
    ["identity_in_use", `This ${NAME} account is linked to another person.`],
    ["already_linked", "You already have a linked account. Unlink it first."],
  ];

  it.each(TEXTS)("#error=%s reads its own text, with Back to sign-in", async (code, text) => {
    const rig = await createSignInRig(312, SSO_ROOM);
    storeFlow();
    landOn(`#error=${code}`);
    render(<rig.App path="/sign-in/sso" />);
    const error = await screen.findByTestId("sso-return-error");
    expect(error.textContent).toBe(text);
    expect(error.getAttribute("role")).toBe("alert");
    expect(window.location.hash).toBe("");
    expect(sessionStorage.getItem(SSO_FLOW_KEY)).toBeNull();
    expect(getSessionToken()).toBeNull();
    // nothing was sent: an error return has no ticket to finish with
    expect(rig.transport.ssoFlows).toHaveLength(0);
    fireEvent.click(screen.getByTestId("sso-return-back"));
    expect(await screen.findByLabelText("Email or name")).toBeTruthy();
  });

  it("#error= with a code that has no text of its own says only that the sign-in failed, and never shows the value", async () => {
    const rig = await createSignInRig(319, SSO_ROOM);
    storeFlow();
    landOn("#error=call_this_number_or_lose_access");
    render(<rig.App path="/sign-in/sso" />);
    const error = await screen.findByTestId("sso-return-error");
    expect(error.textContent).toBe("Sign-in failed. Try again.");
    expect(document.body.textContent).not.toContain("call_this_number");
    expect(window.location.hash).toBe("");
    expect(getSessionToken()).toBeNull();
    expect(rig.transport.ssoFlows).toHaveLength(0);
  });

  it("with no stored flow in this tab — started elsewhere — it is the «expired» text and nothing is sent", async () => {
    const rig = await createSignInRig(313, SSO_ROOM);
    await startedFlow(rig);
    landOn(`#ticket=${TICKET}`);
    render(<rig.App path="/sign-in/sso" />);
    expect((await screen.findByTestId("sso-return-error")).textContent).toBe(
      "This sign-in expired or was started in another tab or browser. Start it again here.",
    );
    expect(window.location.hash).toBe("");
    expect(rig.transport.ssoFlows[0]?.done).toBe(false);
    expect(rig.transport.ssoFlows[0]?.failed).toBe(false);
    expect(getSessionToken()).toBeNull();
  });

  it("a visit with no fragment at all is the «expired» text too, and takes the stored flow away", async () => {
    const rig = await createSignInRig(314, SSO_ROOM);
    storeFlow();
    render(<rig.App path="/sign-in/sso" />);
    expect((await screen.findByTestId("sso-return-error")).textContent).toContain("expired");
    expect(sessionStorage.getItem(SSO_FLOW_KEY)).toBeNull();
  });

  it("a ticket the server refuses (another tab's secret) is «expired», never a session", async () => {
    const rig = await createSignInRig(315, SSO_ROOM);
    await startedFlow(rig);
    storeFlow({ tab_secret: "another-tab-secret-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" });
    landOn(`#ticket=${TICKET}`);
    render(<rig.App path="/sign-in/sso" />);
    expect((await screen.findByTestId("sso-return-error")).textContent).toBe(
      "This sign-in expired or was started in another tab or browser. Start it again here.",
    );
    expect(getSessionToken()).toBeNull();
    expect(rig.transport.ssoFlows[0]?.failed).toBe(true);
  });

  it("a refusal at the finish (no access) reads its text and signs nobody in", async () => {
    const rig = await createSignInRig(316, {
      sso: { ticket: TICKET, finishRefusal: () => new SyncError(403, "no_access") },
    });
    await startedFlow(rig);
    storeFlow();
    landOn(`#ticket=${TICKET}`);
    render(<rig.App path="/sign-in/sso" />);
    expect((await screen.findByTestId("sso-return-error")).textContent).toBe(
      "Your account has no access here any more. Ask your administrator.",
    );
    expect(getSessionToken()).toBeNull();
  });

  it("a link flow signs nobody in and lands on the person page with «Linked.»", async () => {
    const rig = await createSignInRig(317, SSO_ROOM);
    // the person is signed in already; their own proof was asked at the start (B2's dialog)
    await rig.transport.pair({
      code: RIG_INVITE,
      node: { node_id: rig.node.node_id, public_key: rig.node.keys.publicKeyB64, kind: "browser" },
    });
    await rig.transport.ssoLinkStart({
      tab_binding: await tabBinding(SECRET),
      password: RIG_PASSWORD,
    });
    storeFlow({ purpose: "link", return_to: "/settings/people/p-1" });
    landOn(`#ticket=${TICKET}`);
    render(<rig.App path="/sign-in/sso" />);
    expect(await screen.findByRole("heading", { name: "Person" })).toBeTruthy();
    expect((await screen.findByTestId("sso-linked")).textContent).toBe("Linked.");
    // no session was applied by the finish itself
    expect(getSessionToken()).toBeNull();
  });

  it("a return_to that is not one of the two literals goes home", async () => {
    const rig = await createSignInRig(318, SSO_ROOM);
    await startedFlow(rig);
    storeFlow({ return_to: "https://evil.example/" });
    landOn(`#ticket=${TICKET}`);
    render(<rig.App path="/sign-in/sso" />);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
  });
});
