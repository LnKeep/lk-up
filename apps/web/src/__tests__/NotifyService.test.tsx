// The shell's side of the phone notification service (contracts §178.1 (b), (f), (k), (l)): when the
// service is started and with what, that it is told whether the page is in front, that a tap routes the
// record, that it is stopped when the shell stops being active, and the one battery question. On the
// iPhone (contracts §180.3): the notification extension is configured with the networks of the person's
// sites, a token is minted only for a build that can run it, and the page's visibility raises and lowers
// the lease; (contracts §180.4): the push registration after sign-in and the tap on a push. The plugin,
// the sync context and the server are stand-ins; the rules are `lib/notify-service.test.ts` and
// `lib/push-register.test.ts`, the facade `apps/mobile/src/notify-service.test.ts`.

import { I18nProvider } from "@lingui/react";
import type { EditableState } from "@lkup/sync";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { BATTERY_ASKED_KEY } from "../lib/notify-service.ts";
import { forgetPushRegistration } from "../lib/push-register.ts";
import { setServerBase } from "../lib/server.ts";
import { clearSessionToken, setSessionToken } from "../lib/session.ts";
import { NotifyService } from "../shell/NotifyService.tsx";

const phone = vi.hoisted(() => ({
  android: true,
  ios: false,
  registerPush: vi.fn(),
  allowed: true,
  status: {} as Record<string, unknown>,
  start: vi.fn(),
  stop: vi.fn(),
  foreground: vi.fn(),
  battery: vi.fn(),
  opened: undefined as ((link: string, instanceId?: string) => void) | undefined,
  unsubscribed: vi.fn(),
}));

vi.mock("@lkup/mobile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lkup/mobile")>();
  return {
    ...actual,
    // either native shell has the service: Android's foreground service, the iPhone's extension
    hasNotifyService: () => phone.android || phone.ios,
    hasPushRegistration: () => phone.ios,
    registerPush: phone.registerPush,
    ensureLocalNotificationPermission: async () => phone.allowed,
    notifyServiceStatus: async () => phone.status,
    startNotifyService: phone.start,
    stopNotifyService: phone.stop,
    setNotifyForeground: phone.foreground,
    requestNotifyBatteryExemption: phone.battery,
    onNotifyOpened: (listener: (link: string, instanceId?: string) => void) => {
      phone.opened = listener;
      return phone.unsubscribed;
    },
  };
});

const ctx = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("../sync/context.tsx", () => ({ useSync: () => ctx.value }));

const rows = vi.hoisted(() => ({ value: {} as Record<string, unknown[]> }));
vi.mock("../sync/replica.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sync/replica.ts")>();
  return { ...actual, useLive: (entity: string) => rows.value[entity] ?? [] };
});

const navigate = vi.hoisted(() => vi.fn());
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return { ...actual, useNavigate: () => navigate };
});

const URL_A = "https://plant.test:8434";

function rec(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

function off(over: Record<string, unknown> = {}) {
  return {
    state: "off",
    stopReason: null,
    hasToken: false,
    url: null,
    person: null,
    batteryExempt: true,
    notificationsAllowed: true,
    ...over,
  };
}

function setCtx(over: Record<string, unknown> = {}) {
  ctx.value = { signedIn: true, personId: "P1", station: null, ...over };
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

function mount() {
  return render(
    <I18nProvider i18n={i18n}>
      <NotifyService />
    </I18nProvider>,
  );
}

const minted = vi.fn();

describe("NotifyService (contracts §178)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    phone.android = true;
    phone.ios = false;
    phone.allowed = true;
    phone.status = off();
    phone.opened = undefined;
    forgetPushRegistration();
    for (const fn of [
      phone.start,
      phone.stop,
      phone.foreground,
      phone.battery,
      phone.registerPush,
      navigate,
      minted,
    ]) {
      fn.mockReset();
    }
    phone.start.mockImplementation(async (o: { url: string; person: string }) =>
      off({ state: "connecting", hasToken: true, url: o.url, person: o.person }),
    );
    phone.stop.mockResolvedValue(undefined);
    phone.foreground.mockResolvedValue(undefined);
    phone.battery.mockResolvedValue(undefined);
    minted.mockImplementation(
      async () => new Response(JSON.stringify({ token: "lkup_minted" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", minted);
    setServerBase(URL_A);
    setSessionToken("session");
    rows.value = {
      org: [rec("org", "O1", { name: "Acme Foods" })],
      site: [rec("site", "S1", { name: "North plant" })],
    };
    setCtx();
    setVisibility("visible");
    globalThis.localStorage?.removeItem(BATTERY_ASKED_KEY);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    setServerBase(null);
    clearSessionToken();
  });

  it("after sign-in on an Android phone it mints a token and starts the service with the plant's name", async () => {
    mount();
    await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(1));
    expect(phone.start).toHaveBeenCalledWith({
      url: URL_A,
      plantName: "Acme Foods",
      person: "P1",
      token: "lkup_minted",
    });
    const [url, init] = minted.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${URL_A}/api/session/notifications/phone-token`);
    expect(init.method).toBe("POST");
    expect(phone.foreground).toHaveBeenCalledWith(true);
  });

  it("a token stored for this person on this server is used again with no request", async () => {
    phone.status = off({ hasToken: true, url: URL_A, person: "P1", stopReason: "time_limit" });
    mount();
    await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(1));
    expect(phone.start.mock.calls[0]?.[0]).toEqual({
      url: URL_A,
      plantName: "Acme Foods",
      person: "P1",
    });
    expect(minted).not.toHaveBeenCalled();
  });

  it("without the permission to notify it starts nothing", async () => {
    phone.allowed = false;
    mount();
    await waitFor(() => expect(phone.foreground).toHaveBeenCalledWith(true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(phone.start).not.toHaveBeenCalled();
    expect(minted).not.toHaveBeenCalled();
  });

  it("a server that refuses the mint (older, or a station's) starts nothing and says nothing", async () => {
    minted.mockImplementation(async () => new Response("{}", { status: 404 }));
    mount();
    await waitFor(() => expect(minted).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(phone.start).not.toHaveBeenCalled();
    expect(screen.queryByTestId("battery-dialog")).toBeNull();
  });

  it("on the web, on a station, and signed out it does nothing", async () => {
    phone.android = false;
    mount();
    cleanup();
    phone.android = true;
    setCtx({ station: { id: "ST1" } });
    mount();
    cleanup();
    setCtx({ signedIn: false });
    mount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(phone.start).not.toHaveBeenCalled();
    expect(phone.foreground).not.toHaveBeenCalled();
    expect(minted).not.toHaveBeenCalled();
  });

  it("tells the service whether the page is in front, and looks at it again on the way back", async () => {
    phone.status = off({ hasToken: true, url: URL_A, person: "P1" });
    mount();
    await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(1));
    act(() => setVisibility("hidden"));
    expect(phone.foreground).toHaveBeenLastCalledWith(false);
    act(() => setVisibility("visible"));
    expect(phone.foreground).toHaveBeenLastCalledWith(true);
    await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(2));
  });

  it("stops the service and lowers the flag when the shell stops being active", async () => {
    const view = mount();
    await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(1));
    setCtx({ signedIn: false });
    view.rerender(
      <I18nProvider i18n={i18n}>
        <NotifyService />
      </I18nProvider>,
    );
    await waitFor(() => expect(phone.stop).toHaveBeenCalledTimes(1));
    expect(phone.foreground).toHaveBeenLastCalledWith(false);
    expect(phone.unsubscribed).toHaveBeenCalled();
  });

  it("a token minted after the person signed out is never handed to the service", async () => {
    let answer: (r: Response) => void = () => undefined;
    minted.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    const view = mount();
    await waitFor(() => expect(minted).toHaveBeenCalledTimes(1));
    setCtx({ signedIn: false });
    view.rerender(
      <I18nProvider i18n={i18n}>
        <NotifyService />
      </I18nProvider>,
    );
    await act(async () => {
      answer(new Response(JSON.stringify({ token: "lkup_late" }), { status: 201 }));
      await Promise.resolve();
    });
    expect(phone.start).not.toHaveBeenCalled();
  });

  it("a tap on a notification of the service opens the record", async () => {
    mount();
    await waitFor(() => expect(phone.opened).toBeDefined());
    act(() => phone.opened?.("/work-orders/W1"));
    expect(navigate).toHaveBeenCalledWith("/work-orders/W1");
  });

  it("the plant's name falls back to the first site, and a changed name refreshes the service", async () => {
    rows.value = {
      org: [],
      site: [
        rec("site", "S2", { name: "South plant" }),
        rec("site", "S1", { name: "North plant" }),
      ],
    };
    const view = mount();
    await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(1));
    expect(phone.start.mock.calls[0]?.[0].plantName).toBe("North plant");
    // The organization arrives with the sync: the service is refreshed with its name, the token kept.
    phone.status = off({ hasToken: true, url: URL_A, person: "P1", state: "connected" });
    rows.value = { org: [rec("org", "O1", { name: "Acme Foods" })], site: rows.value.site ?? [] };
    view.rerender(
      <I18nProvider i18n={i18n}>
        <NotifyService />
      </I18nProvider>,
    );
    await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(2));
    expect(phone.start.mock.calls[1]?.[0]).toEqual({
      url: URL_A,
      plantName: "Acme Foods",
      person: "P1",
    });
    expect(minted).toHaveBeenCalledTimes(1);
  });

  it("a site's Wi-Fi is nothing Android starts for: no networks are passed, no second start", async () => {
    rows.value = {
      org: [rec("org", "O1", { name: "Acme Foods" })],
      site: [rec("site", "S1", { name: "North plant", wifi_ssids: ["Plant-Floor"] })],
    };
    const view = mount();
    await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(1));
    expect(phone.start.mock.calls[0]?.[0]).not.toHaveProperty("ssids");
    rows.value = {
      org: rows.value.org ?? [],
      site: [rec("site", "S1", { name: "North plant", wifi_ssids: ["Plant-Floor", "Other"] })],
    };
    view.rerender(
      <I18nProvider i18n={i18n}>
        <NotifyService />
      </I18nProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(phone.start).toHaveBeenCalledTimes(1);
  });

  describe("the question about the battery", () => {
    function running() {
      phone.start.mockImplementation(async (o: { url: string; person: string }) =>
        off({
          state: "connected",
          hasToken: true,
          url: o.url,
          person: o.person,
          batteryExempt: false,
        }),
      );
      phone.status = off({ batteryExempt: false });
    }

    it("is asked once after the service starts, and Allow opens the system's request", async () => {
      running();
      phone.status = off({
        hasToken: true,
        url: URL_A,
        person: "P1",
        state: "connected",
        batteryExempt: false,
      });
      mount();
      const allow = await screen.findByTestId("battery-allow");
      expect(screen.getByTestId("battery-dialog").textContent).toContain(
        "Xiaomi, Huawei, OPPO and Samsung",
      );
      fireEvent.click(allow);
      expect(phone.battery).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("battery-dialog")).toBeNull();
      expect(globalThis.localStorage?.getItem(BATTERY_ASKED_KEY)).toBe("1");
    });

    it("Not now closes it, asks the system nothing, and it does not come back", async () => {
      phone.status = off({
        hasToken: true,
        url: URL_A,
        person: "P1",
        state: "connected",
        batteryExempt: false,
      });
      const view = mount();
      fireEvent.click(await screen.findByTestId("battery-later"));
      expect(phone.battery).not.toHaveBeenCalled();
      view.unmount();
      mount();
      await waitFor(() => expect(phone.start.mock.calls.length).toBeGreaterThan(1));
      expect(screen.queryByTestId("battery-dialog")).toBeNull();
    });

    it("is not asked when the phone already lets the app run", async () => {
      phone.status = off({
        hasToken: true,
        url: URL_A,
        person: "P1",
        state: "connected",
        batteryExempt: true,
      });
      mount();
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByTestId("battery-dialog")).toBeNull();
    });
  });
  describe("on the iPhone: the push registration (contracts §180.4)", () => {
    const TOKEN = "c3".repeat(32);
    const pushPosts = () =>
      minted.mock.calls.filter(
        ([url]) => typeof url === "string" && url.endsWith("/api/session/push-device"),
      ) as Array<[string, RequestInit]>;

    beforeEach(() => {
      phone.android = false;
      phone.ios = true;
      // a build with no entitlement: the extension is out of the picture, only APNs is looked at here
      phone.status = off({ platform: "ios", state: "unavailable" });
      phone.registerPush.mockResolvedValue({ token: TOKEN, environment: "sandbox" });
      minted.mockImplementation(async (url: string) => {
        if (url.endsWith("/api/session/push-device")) return new Response(null, { status: 204 });
        if (url.endsWith("/api/health")) {
          return new Response(JSON.stringify({ version: "0.0.0", instance_id: "I1" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      });
    });

    it("registers the phone after sign-in: the token and its environment, with the session as bearer", async () => {
      mount();
      await waitFor(() => expect(pushPosts()).toHaveLength(1));
      const [url, init] = pushPosts()[0] as [string, RequestInit];
      expect(url).toBe(`${URL_A}/api/session/push-device`);
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer session");
      expect(JSON.parse(init.body as string)).toEqual({
        platform: "ios",
        token: TOKEN,
        environment: "sandbox",
      });
      // the build cannot run the extension: no phone token is minted, nothing is started
      expect(phone.start).not.toHaveBeenCalled();
      expect(minted.mock.calls.some(([u]) => String(u).includes("phone-token"))).toBe(false);
    });

    it("posts the same token once per launch, and again for a new token", async () => {
      const view = mount();
      await waitFor(() => expect(pushPosts()).toHaveLength(1));
      view.unmount();
      const again = mount();
      await waitFor(() => expect(phone.registerPush).toHaveBeenCalledTimes(2));
      await act(async () => {
        await Promise.resolve();
      });
      expect(pushPosts()).toHaveLength(1);
      again.unmount();
      phone.registerPush.mockResolvedValue({ token: "d4".repeat(32), environment: "sandbox" });
      mount();
      await waitFor(() => expect(pushPosts()).toHaveLength(2));
      expect(JSON.parse(pushPosts()[1]?.[1].body as string).token).toBe("d4".repeat(32));
    });

    it("a build that cannot register (no token) posts nothing and shows nothing", async () => {
      phone.registerPush.mockResolvedValue(null);
      mount();
      await waitFor(() => expect(phone.registerPush).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.resolve();
      });
      expect(pushPosts()).toHaveLength(0);
      expect(screen.queryByTestId("battery-dialog")).toBeNull();
    });

    it("an older server (404) leaves it quiet, and the next sign-in tries again", async () => {
      minted.mockImplementation(async () => new Response("{}", { status: 404 }));
      const view = mount();
      await waitFor(() => expect(pushPosts()).toHaveLength(1));
      view.unmount();
      minted.mockImplementation(async () => new Response(null, { status: 204 }));
      mount();
      await waitFor(() => expect(pushPosts()).toHaveLength(2));
    });

    it("without the permission to notify the plugin is not asked to register", async () => {
      phone.allowed = false;
      mount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(phone.registerPush).not.toHaveBeenCalled();
      expect(pushPosts()).toHaveLength(0);
    });

    it("a station and a signed-out phone register nothing", async () => {
      setCtx({ station: { id: "ST1" } });
      mount();
      cleanup();
      setCtx({ signedIn: false });
      mount();
      await act(async () => {
        await Promise.resolve();
      });
      expect(phone.registerPush).not.toHaveBeenCalled();
      expect(pushPosts()).toHaveLength(0);
      expect(phone.opened).toBeUndefined();
    });

    it("a tap on a push opens its record; one from another server opens Home", async () => {
      mount();
      await waitFor(() => expect(phone.opened).toBeDefined());
      act(() => phone.opened?.("/work-orders/W1"));
      expect(navigate).toHaveBeenLastCalledWith("/work-orders/W1");
      act(() => phone.opened?.("/work-orders/W2", "I1"));
      await waitFor(() => expect(navigate).toHaveBeenLastCalledWith("/work-orders/W2"));
      act(() => phone.opened?.("/work-orders/W3", "I2"));
      await waitFor(() => expect(navigate).toHaveBeenLastCalledWith("/"));
    });
  });
  describe("on the iPhone: local push (contracts §180.3)", () => {
    const phoneTokenPosts = () =>
      minted.mock.calls.filter(
        ([url, init]) =>
          typeof url === "string" &&
          url.endsWith("/api/session/notifications/phone-token") &&
          (init as RequestInit).method === "POST",
      );

    function ios(over: Record<string, unknown> = {}) {
      return off({ platform: "ios", ...over });
    }

    /**
     * The iPhone's plugin as far as the shell sees it: a build with the entitlement saves the
     * configuration (`waiting` away from the plant's Wi-Fi) and keeps a token it is given; a build
     * without says `unavailable` and keeps nothing.
     */
    function plugin(entitled: boolean) {
      let hasToken = false;
      phone.status = ios({ state: entitled ? "off" : "unavailable" });
      phone.start.mockImplementation(
        async (o: { url: string; person: string; token?: string; ssids?: string[] }) => {
          if (!entitled) return ios({ state: "unavailable" });
          if (o.token !== undefined) hasToken = true;
          phone.status = ios({
            state: hasToken ? "waiting" : "off",
            hasToken,
            url: o.url,
            person: o.person,
            ssids: o.ssids ?? [],
          });
          return phone.status;
        },
      );
    }

    beforeEach(() => {
      phone.android = false;
      phone.ios = true;
      phone.registerPush.mockResolvedValue(null);
      minted.mockImplementation(async (url: string) => {
        if (url.endsWith("/api/session/notifications/phone-token")) {
          return new Response(JSON.stringify({ token: "lkup_minted" }), { status: 201 });
        }
        if (url.endsWith("/api/session/push-device")) return new Response(null, { status: 204 });
        return new Response("{}", { status: 404 });
      });
      rows.value = {
        org: [rec("org", "O1", { name: "Acme Foods" })],
        site: [
          rec("site", "S1", { name: "North plant", wifi_ssids: ["Plant-Floor", "Plant guest"] }),
          rec("site", "S2", { name: "Annex", wifi_ssids: ["Annex-WiFi", "Plant-Floor"] }),
        ],
      };
    });

    function rerender(view: ReturnType<typeof mount>) {
      view.rerender(
        <I18nProvider i18n={i18n}>
          <NotifyService />
        </I18nProvider>,
      );
    }

    it("a build that can: the configuration is saved with the sites' networks, then one token is minted and handed over", async () => {
      plugin(true);
      mount();
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(2));
      // the sites' networks in site-name order, each once (Annex, then North plant)
      const ssids = ["Annex-WiFi", "Plant-Floor", "Plant guest"];
      expect(phone.start.mock.calls[0]?.[0]).toEqual({
        url: URL_A,
        plantName: "Acme Foods",
        person: "P1",
        ssids,
      });
      expect(phone.start.mock.calls[1]?.[0]).toEqual({
        url: URL_A,
        plantName: "Acme Foods",
        person: "P1",
        ssids,
        token: "lkup_minted",
      });
      expect(phoneTokenPosts()).toHaveLength(1);
      expect(screen.queryByTestId("battery-dialog")).toBeNull();
    });

    it("a build that cannot: no phone token is minted, nothing is started and nothing is shown", async () => {
      plugin(false);
      mount();
      await waitFor(() => expect(phone.foreground).toHaveBeenCalledWith(true));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(phone.start).not.toHaveBeenCalled();
      expect(phoneTokenPosts()).toHaveLength(0);
      expect(screen.queryByTestId("battery-dialog")).toBeNull();
    });

    it("a build whose configuration cannot be saved is found out by the first start, and mints nothing", async () => {
      plugin(false);
      phone.status = ios({ state: "off" });
      mount();
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(phone.start.mock.calls[0]?.[0]).not.toHaveProperty("token");
      expect(phoneTokenPosts()).toHaveLength(0);
      expect(screen.queryByTestId("battery-dialog")).toBeNull();
    });

    it("coming back to the front mints nothing more, whether waiting for the plant's Wi-Fi or connected", async () => {
      plugin(true);
      mount();
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(2));
      let starts = 2;
      for (const state of ["waiting", "connected", "reconnecting", "waiting"]) {
        phone.status = ios({ state, hasToken: true, url: URL_A, person: "P1" });
        act(() => setVisibility("hidden"));
        act(() => setVisibility("visible"));
        starts += 1;
        await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(starts));
      }
      expect(phoneTokenPosts()).toHaveLength(1);
      // the later starts carry no token: the stored one is used
      for (const call of phone.start.mock.calls.slice(2)) {
        expect(call[0]).not.toHaveProperty("token");
      }
    });

    it("a build that cannot is asked again at each return to the front and still mints nothing", async () => {
      plugin(false);
      mount();
      await waitFor(() => expect(phone.foreground).toHaveBeenCalledWith(true));
      for (let i = 0; i < 5; i += 1) {
        act(() => setVisibility("hidden"));
        act(() => setVisibility("visible"));
      }
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(phoneTokenPosts()).toHaveLength(0);
      expect(phone.start).not.toHaveBeenCalled();
    });

    it("the networks follow the replica: a changed list starts the service again with the new one", async () => {
      plugin(true);
      const view = mount();
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(2));
      rows.value = {
        org: rows.value.org ?? [],
        site: [rec("site", "S1", { name: "North plant", wifi_ssids: ["Plant-Floor"] })],
      };
      rerender(view);
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(3));
      expect(phone.start.mock.calls[2]?.[0]).toEqual({
        url: URL_A,
        plantName: "Acme Foods",
        person: "P1",
        ssids: ["Plant-Floor"],
      });
      // the same list again is nothing to start for
      rows.value = { org: rows.value.org ?? [], site: [...(rows.value.site ?? [])] };
      rerender(view);
      await act(async () => {
        await Promise.resolve();
      });
      expect(phone.start).toHaveBeenCalledTimes(3);
      expect(phoneTokenPosts()).toHaveLength(1);
    });

    it("a person whose sites name no Wi-Fi still gets the configuration call, with no networks", async () => {
      plugin(true);
      rows.value = { org: [], site: [rec("site", "S1", { name: "North plant" })] };
      mount();
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(2));
      expect(phone.start.mock.calls[0]?.[0].ssids).toEqual([]);
    });

    it("the lease is raised while the page shows and lowered when it hides; nothing starts from behind the screen", async () => {
      plugin(true);
      setVisibility("hidden");
      const view = mount();
      await waitFor(() => expect(phone.foreground).toHaveBeenCalledWith(false));
      await act(async () => {
        await Promise.resolve();
      });
      expect(phone.foreground).not.toHaveBeenCalledWith(true);
      expect(phone.start).not.toHaveBeenCalled();
      act(() => setVisibility("visible"));
      expect(phone.foreground).toHaveBeenLastCalledWith(true);
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(2));
      act(() => setVisibility("hidden"));
      expect(phone.foreground).toHaveBeenLastCalledWith(false);
      const raised = phone.foreground.mock.calls.filter(([v]) => v === true).length;
      expect(raised).toBe(1);
      view.unmount();
      expect(phone.foreground).toHaveBeenLastCalledWith(false);
    });

    it("the extension is stopped when the shell stops being active", async () => {
      plugin(true);
      const view = mount();
      await waitFor(() => expect(phone.start).toHaveBeenCalledTimes(2));
      setCtx({ signedIn: false });
      rerender(view);
      await waitFor(() => expect(phone.stop).toHaveBeenCalledTimes(1));
      expect(phone.foreground).toHaveBeenLastCalledWith(false);
    });

    it("a token minted after the person signed out is never handed over", async () => {
      plugin(true);
      let answer: (r: Response) => void = () => undefined;
      minted.mockImplementation((url: string) =>
        url.endsWith("/phone-token")
          ? new Promise<Response>((resolve) => {
              answer = resolve;
            })
          : Promise.resolve(new Response(null, { status: 204 })),
      );
      const view = mount();
      await waitFor(() => expect(phoneTokenPosts()).toHaveLength(1));
      setCtx({ signedIn: false });
      rerender(view);
      await act(async () => {
        answer(new Response(JSON.stringify({ token: "lkup_late" }), { status: 201 }));
        await Promise.resolve();
      });
      expect(phone.start.mock.calls.every(([o]) => o.token === undefined)).toBe(true);
    });

    it("without the permission to notify, a station and a signed-out phone, nothing is configured", async () => {
      plugin(true);
      phone.allowed = false;
      mount();
      cleanup();
      phone.allowed = true;
      setCtx({ station: { id: "ST1" } });
      mount();
      cleanup();
      setCtx({ signedIn: false });
      mount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(phone.start).not.toHaveBeenCalled();
      expect(phoneTokenPosts()).toHaveLength(0);
    });

    it("a refusal of the mint (an older server, too many mints) leaves the configuration saved and says nothing", async () => {
      plugin(true);
      minted.mockImplementation(async () => new Response("{}", { status: 429 }));
      mount();
      await waitFor(() => expect(minted).toHaveBeenCalled());
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(phone.start).toHaveBeenCalledTimes(1);
      expect(phone.start.mock.calls[0]?.[0]).not.toHaveProperty("token");
      expect(screen.queryByTestId("battery-dialog")).toBeNull();
    });
  });
});
