// Contracts §120.14 (web half): the iPhone app signs in through the native system sheet. The plugin
// `LkUpAuth` is a fake here (the native side is another task): available -> the button shows in the
// native shell, `startSso` sends `client: "app"`, runs the sheet with the contract's host and path,
// posts the intercepted address to `/api/sso/app-callback` and signs in; a closed sheet is quiet; a
// failure, `app_off` and `sso_refused` use the SSO error texts; no plugin -> the old behaviour.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { SSO_FLOW_KEY } from "../lib/sso.ts";
import { resetLkUpAuth } from "../lib/sso-native.ts";
import { SyncError } from "../sync/transport.ts";
import { createSignInRig } from "./signin-rig.tsx";

const NAME = "Acme ID";
const TICKET = "TICKET-0123456789";
const CALLBACK = `https://qr.linekeeper.net/sso/callback?code=${TICKET}&state=S`;

function scriptOptions(app: boolean): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === "/api/sign-in/options") {
      return new Response(
        JSON.stringify({
          reset_by_email: false,
          sso: { name: NAME, redirect_origin: "https://elsewhere.example", app },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

interface FakePlugin {
  isAvailable: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
}

function installPlugin(plugin: FakePlugin | null): void {
  resetLkUpAuth();
  (globalThis as { Capacitor?: unknown }).Capacitor = {
    isNativePlatform: () => true,
    registerPlugin: () => plugin,
  };
}

function fake(over: Partial<FakePlugin> = {}): FakePlugin {
  return {
    isAvailable: vi.fn(async () => ({ available: true })),
    start: vi.fn(async () => ({ url: CALLBACK })),
    ...over,
  };
}

describe("sign in with the provider in the iPhone app (contracts §120.14)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    sessionStorage.clear();
  });
  afterEach(() => {
    clearSessionToken();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    resetLkUpAuth();
  });

  it("available: starts as an app flow, runs the sheet, posts the address and signs in; nothing is stored", async () => {
    scriptOptions(true);
    const plugin = fake();
    installPlugin(plugin);
    const rig = await createSignInRig(320, { sso: { ticket: TICKET } });
    const callback = vi.spyOn(rig.transport, "ssoAppCallback");
    const start = vi.spyOn(rig.transport, "ssoStart");
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();

    expect(start).toHaveBeenCalledWith(expect.objectContaining({ client: "app" }));
    expect(plugin.start).toHaveBeenCalledTimes(1);
    expect(plugin.start).toHaveBeenCalledWith({
      url: "https://idp.example/authorize?flow=flow-1",
      host: "qr.linekeeper.net",
      path: "/sso/callback",
    });
    expect(callback).toHaveBeenCalledTimes(1);
    const body = callback.mock.calls[0]?.[0];
    expect(body).toMatchObject({ flow_id: "flow-1", url: CALLBACK });
    expect(body?.tab_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(getSessionToken()).not.toBeNull();
    // the tab's secret and the returned code live in memory only
    expect(sessionStorage.getItem(SSO_FLOW_KEY)).toBeNull();
    expect(JSON.stringify({ ...localStorage })).not.toContain(body?.tab_secret ?? "?");
    expect(JSON.stringify({ ...localStorage })).not.toContain(TICKET);
  });

  it("cancelled: back on the sign-in page, no error, usable again", async () => {
    scriptOptions(true);
    const plugin = fake({
      start: vi.fn(async () => {
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }),
    });
    installPlugin(plugin);
    const rig = await createSignInRig(321, { sso: { ticket: TICKET } });
    const callback = vi.spyOn(rig.transport, "ssoAppCallback");
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("signin-sso").hasAttribute("disabled")).toBe(false),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(callback).not.toHaveBeenCalled();
    expect(getSessionToken()).toBeNull();
  });

  it("failed sheet, app_off and sso_refused show the SSO error text", async () => {
    scriptOptions(true);
    const plugin = fake({
      start: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    installPlugin(plugin);
    const rig = await createSignInRig(322, { sso: { ticket: TICKET } });
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The sign-in sheet could not be opened. Try again.",
    );
    expect(getSessionToken()).toBeNull();
  });

  it("app_off at the start reads as the administrator's switch", async () => {
    scriptOptions(true);
    installPlugin(fake());
    const rig = await createSignInRig(323, {
      sso: { ticket: TICKET, startRefusal: () => new SyncError(409, "app_off") },
    });
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toContain("Allow the iPhone app");
  });

  it("a refused callback (sso_refused) shows the expired text and signs nobody in", async () => {
    scriptOptions(true);
    installPlugin(
      fake({
        start: vi.fn(async () => ({ url: "https://qr.linekeeper.net/sso/callback?code=WRONG" })),
      }),
    );
    const rig = await createSignInRig(324, { sso: { ticket: TICKET } });
    render(<rig.App />);
    const button = await screen.findByTestId("signin-sso");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This sign-in expired or was started in another tab or browser. Start it again here.",
    );
    expect(getSessionToken()).toBeNull();
  });

  it("unavailable plugin or a build without it: no button in the native shell, as before", async () => {
    const fetchFn = scriptOptions(true);
    installPlugin(fake({ isAvailable: vi.fn(async () => ({ available: false })) }));
    const rig = await createSignInRig(325, { sso: { ticket: TICKET } });
    render(<rig.App />);
    await screen.findByLabelText("Invite code");
    await waitFor(() => expect(fetchFn).toHaveBeenCalled());
    expect(screen.queryByTestId("signin-sso")).toBeNull();
  });

  it("a plugin that rejects (not implemented) counts as unavailable", async () => {
    const fetchFn = scriptOptions(true);
    installPlugin(
      fake({
        isAvailable: vi.fn(async () => {
          throw new Error("not implemented");
        }),
      }),
    );
    const rig = await createSignInRig(326, { sso: { ticket: TICKET } });
    render(<rig.App />);
    await screen.findByLabelText("Invite code");
    await waitFor(() => expect(fetchFn).toHaveBeenCalled());
    expect(screen.queryByTestId("signin-sso")).toBeNull();
  });

  it("the server not allowing the app (app: false) hides the button even with the sheet available", async () => {
    const fetchFn = scriptOptions(false);
    const plugin = fake();
    installPlugin(plugin);
    const rig = await createSignInRig(327, { sso: { ticket: TICKET } });
    render(<rig.App />);
    await screen.findByLabelText("Invite code");
    await waitFor(() => expect(fetchFn).toHaveBeenCalled());
    await waitFor(() => expect(plugin.isAvailable).toHaveBeenCalled());
    expect(screen.queryByTestId("signin-sso")).toBeNull();
  });
});
