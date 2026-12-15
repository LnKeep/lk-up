// Contracts §177.2 on screen: Settings → My notifications → «How this device is reached», over a
// scripted server. The line follows `streams` of `GET /api/session/notifications` for this device:
// in a browser «In this browser while it is open» or «This browser: not connected»; in the phone app
// «Phone: in the app only», «Phone: none», «Phone: local push on <networks>» (a service stream) —
// and under «Plant Wi-Fi» the networks the person's sites name, or where to name them. Contracts §179.6
// (7c): the `push` field of the same answer feeds the line («Phone: internet push» for a phone the
// relay holds) and the **Internet push** line under it — «not set up», «registered on this device»,
// «this device is not registered», «not working» — and a manager and an administrator read «Push relay:
// set / not set». Contracts §180.4 (7d): an iPhone whose build cannot register with Apple's push service
// reads «Internet push: not available on this build» whatever the relay is. Contracts §180.3 (5b): the
// same iPhone reads «Local push: not available on this build» or «Local push: waiting for the plant's
// Wi-Fi» from the plugin's own state, under the note and above the Internet push line.

import { testkit } from "@lkup/sync";
import { cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { MyNotificationsPage } from "../pages/settings/MyNotificationsPage.tsx";
import { STREAMS_POLL_MS } from "../pages/settings/NotifyChannelSection.tsx";
import { createAdminRig, type FakeCall, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

/**
 * What the iPhone's plugin says about its own APNs registration (`status().push`) and its local push
 * (`status().state`); null = not an iPhone.
 */
const device = vi.hoisted(() => ({ push: null as string | null, local: null as string | null }));
vi.mock("@lkup/mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lkup/mobile")>()),
  pushRegistrationState: async () => device.push,
  localPushState: async () => device.local,
}));

type Via = "app" | "service";

/** The `push` field of `GET /api/session/notifications` (contracts §179.2). */
interface PushField {
  relay: "off" | "on" | "error";
  device: {
    platform: "ios";
    registered_at: number;
    last_ok_at: number | null;
    failures: number;
  } | null;
}

const REGISTERED = {
  platform: "ios",
  registered_at: 1_761_134_400_000,
  last_ok_at: null,
  failures: 0,
} as const;

/** The server's side: the page's `GET /api/session/notifications`, with the streams the test sets. */
function server(opts: { withStreams?: boolean } = {}) {
  const state = {
    device: "",
    streams: [] as Array<{ node_id: string; via: Via }>,
    /** Absent = a server before §179. */
    push: undefined as PushField | undefined,
    asks: 0,
  };
  const api = (call: FakeCall) => {
    if (call.path !== "/api/session/notifications") return undefined;
    state.asks += 1;
    return {
      status: 200,
      body: {
        telegram: { state: "off", bot_username: null, linked: false, linked_at: null },
        prefs: {},
        email: { state: "off", address: null },
        email_prefs: {},
        ...(state.push === undefined ? {} : { push: state.push }),
        ...(opts.withStreams === false
          ? {}
          : {
              streams: state.streams.map((s) => ({
                node_id: s.node_id,
                label: null,
                via: s.via,
                since: 1_761_134_400_000,
              })),
            }),
      },
    };
  };
  return { state, api };
}

async function nameNetworks(rig: Awaited<ReturnType<typeof createAdminRig>>, names: string[]) {
  await testkit.pushAccepted(rig.authority, rig.system, [
    await rig.system.op("site", SITE_1, "update", { wifi_ssids: names }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

async function open(
  s: ReturnType<typeof server>,
  role: "technician" | "manager" | "admin" = "technician",
  networks: string[] = [],
) {
  const rig = await createAdminRig(1776, { role, sites: [SITE_1], api: s.api });
  s.state.device = rig.node.node_id;
  if (networks.length > 0) await nameNetworks(rig, networks);
  render(
    <rig.App
      path="/settings/my-notifications"
      routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
    />,
  );
  return rig;
}

const line = async () => (await screen.findByTestId("notify-channel")).textContent;

function setNative(on: boolean, platform?: "android" | "ios"): void {
  (globalThis as { Capacitor?: unknown }).Capacitor = on
    ? { isNativePlatform: () => true, getPlatform: () => platform ?? "" }
    : undefined;
}

describe("Settings → My notifications → How this device is reached (contracts §177.2)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setNative(false);
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    setNative(false);
  });

  it("a browser with its stream open: «In this browser while it is open», and the site's networks under Plant Wi-Fi", async () => {
    const s = server();
    // the device id is known once the rig exists: point the stream at it before the first answer
    const rig = await createAdminRig(1776, { role: "technician", sites: [SITE_1], api: s.api });
    s.state.streams = [{ node_id: rig.node.node_id, via: "app" }];
    await nameNetworks(rig, ["Plant-Floor", "Plant guest"]);
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    expect(await line()).toBe("In this browser while it is open");
    const section = screen.getByTestId("notify-channel-section");
    expect(section.textContent).toContain("While this page is open and in front");
    expect(screen.getByTestId("notify-channel").getAttribute("data-kind")).toBe("none");
    const wifi = await screen.findByTestId("plant-wifi");
    await waitFor(() => expect(wifi.textContent).toContain("Plant-Floor, Plant guest"));
    expect(within(wifi).getByText("Site 1")).toBeTruthy();
    expect(screen.queryByTestId("plant-wifi-none")).toBeNull();
  });

  it("a browser whose stream is not open yet says so, and the line follows the next answer", async () => {
    const s = server();
    const rig = await open(s);
    expect(await line()).toBe("This browser: not connected");
    s.state.streams = [{ node_id: rig.node.node_id, via: "app" }];
    await waitFor(
      async () =>
        expect(screen.getByTestId("notify-channel").textContent).toBe(
          "In this browser while it is open",
        ),
      { timeout: STREAMS_POLL_MS + 3_000 },
    );
    expect(s.state.asks).toBeGreaterThanOrEqual(2);
  }, 20_000);

  it("another device's stream is not this device's", async () => {
    const s = server();
    s.state.streams = [
      { node_id: "01DEVICEOTHER00000000000B", via: "service" },
      { node_id: "01DEVICEOTHER00000000000B", via: "app" },
    ];
    await open(s);
    expect(await line()).toBe("This browser: not connected");
  });

  it("an older server (no streams in the answer) reads as not connected; the section still shows the networks", async () => {
    const s = server({ withStreams: false });
    await open(s, "technician", ["Plant-Floor"]);
    expect(await line()).toBe("This browser: not connected");
    await waitFor(() =>
      expect(screen.getByTestId("plant-wifi").textContent).toContain("Plant-Floor"),
    );
  });

  it("the phone app: «in the app only» with the app stream, «none» without any — and it does not promise more", async () => {
    setNative(true);
    const s = server();
    const rig = await open(s);
    expect(await line()).toBe("Phone: none");
    const text = screen.getByTestId("notify-channel-section").textContent ?? "";
    expect(text).toContain(
      "Notifications reach this phone while the app is open, and when it syncs.",
    );
    // an iPhone is no longer told that the app lacks a phone service
    expect(text).not.toContain("which this version of the app does not have yet");
    expect(text).not.toContain("The phone service that brings them");
    s.state.streams = [{ node_id: rig.node.node_id, via: "app" }];
    await waitFor(
      async () =>
        expect(screen.getByTestId("notify-channel").textContent).toBe("Phone: in the app only"),
      { timeout: STREAMS_POLL_MS + 3_000 },
    );
  }, 20_000);

  it("an Android phone without its service says the service is not running, and what to do (contracts §178)", async () => {
    setNative(true, "android");
    const s = server();
    await open(s);
    expect(await line()).toBe("Phone: none");
    const text = screen.getByTestId("notify-channel-section").textContent ?? "";
    expect(text).toContain(
      "The phone service that brings them while the app is closed is not running",
    );
    expect(text).not.toContain("which this version of the app does not have yet");
    expect(screen.queryByTestId("notify-local")).toBeNull();
  });

  it("the phone app with its service connected: local push on the networks of the person's sites", async () => {
    setNative(true);
    const s = server();
    const rig = await createAdminRig(1776, { role: "technician", sites: [SITE_1], api: s.api });
    s.state.streams = [{ node_id: rig.node.node_id, via: "service" }];
    await nameNetworks(rig, ["Plant-Floor", "Plant guest"]);
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    await waitFor(async () =>
      expect(await line()).toBe("Phone: local push on Plant-Floor, Plant guest"),
    );
    expect(screen.getByTestId("notify-channel").getAttribute("data-kind")).toBe("local");
    expect(screen.getByTestId("notify-channel-section").textContent).toContain("without internet");
  });

  it("local push with no network named reads «Phone: local push» and points to where to name them", async () => {
    setNative(true);
    const s = server();
    const rig = await createAdminRig(1776, { role: "technician", sites: [SITE_1], api: s.api });
    s.state.streams = [{ node_id: rig.node.node_id, via: "service" }];
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    expect(await line()).toBe("Phone: local push");
    const none = screen.getByTestId("plant-wifi-none");
    // a technician is told to ask; they have no link to a page they cannot open
    expect(none.textContent).toContain(
      "An administrator adds it under Settings → Organization → Sites.",
    );
    expect(within(none).queryByRole("link")).toBeNull();
  });

  it("an administrator and a manager get the link to Settings → Organization when no network is named", async () => {
    for (const role of ["admin", "manager"] as const) {
      const s = server();
      await open(s, role);
      const none = await screen.findByTestId("plant-wifi-none");
      expect(within(none).getByRole("link").getAttribute("href")).toBe("/settings/organization");
      cleanup();
      clearSessionToken();
    }
  });
});

describe("Settings → My notifications → Internet push (contracts §179.6)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setNative(false);
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    setNative(false);
  });

  const push = async () => (await screen.findByTestId("notify-push")).textContent;

  it("no relay set: «Internet push: not set up», and the phone line stays «none»", async () => {
    setNative(true);
    const s = server();
    s.state.push = { relay: "off", device: null };
    await open(s);
    expect(await push()).toBe("Internet push: not set up");
    expect(screen.getByTestId("notify-push").getAttribute("data-state")).toBe("off");
    expect(await line()).toBe("Phone: none");
    expect(screen.getByTestId("notify-channel-section").textContent).toContain(
      "Without a push relay a notification reaches this device on the plant's Wi-Fi and in the app only",
    );
  });

  it("the relay holds this phone: «Phone: internet push» and «registered on this device»", async () => {
    setNative(true);
    const s = server();
    s.state.push = { relay: "on", device: REGISTERED };
    await open(s);
    expect(await push()).toBe("Internet push: registered on this device");
    expect(await line()).toBe("Phone: internet push");
    expect(screen.getByTestId("notify-channel").getAttribute("data-kind")).toBe("internet");
    expect(screen.getByTestId("notify-channel-section").textContent).toContain(
      "reaches it through the push relay",
    );
  });

  it("the relay works and holds no token for this phone: not registered, the line stays «none»; in a browser it says phones do", async () => {
    setNative(true);
    const s = server();
    s.state.push = { relay: "on", device: null };
    await open(s);
    expect(await push()).toBe("Internet push: this device is not registered");
    expect(await line()).toBe("Phone: none");
    expect(screen.getByTestId("notify-channel-section").textContent).toContain(
      "This phone has not registered with the push relay",
    );
    cleanup();
    clearSessionToken();
    setNative(false);
    const browser = server();
    browser.state.push = { relay: "on", device: null };
    await open(browser);
    expect(await push()).toBe("Internet push: this device is not registered");
    expect(screen.getByTestId("notify-channel-section").textContent).toContain(
      "A browser does not receive push over the internet; phones do.",
    );
  });

  it("a relay that refuses the server's key: «not working», and a registered phone is not reached through it", async () => {
    setNative(true);
    const s = server();
    s.state.push = { relay: "error", device: REGISTERED };
    await open(s);
    expect(await push()).toBe("Internet push: not working");
    expect(screen.getByTestId("notify-push").getAttribute("data-state")).toBe("error");
    expect(await line()).toBe("Phone: none");
  });

  it("a browser keeps its own line whatever the relay says; the registered state shows beneath it", async () => {
    const s = server();
    s.state.push = { relay: "on", device: REGISTERED };
    const rig = await open(s);
    s.state.streams = [{ node_id: rig.node.node_id, via: "app" }];
    expect(await push()).toBe("Internet push: registered on this device");
    await waitFor(
      async () =>
        expect(screen.getByTestId("notify-channel").textContent).toBe(
          "In this browser while it is open",
        ),
      { timeout: STREAMS_POLL_MS + 3_000 },
    );
  }, 20_000);

  it("an older server sends no push field: no Internet push line, and the page reads as before", async () => {
    setNative(true);
    const s = server();
    await open(s);
    expect(await line()).toBe("Phone: none");
    expect(screen.queryByTestId("notify-push")).toBeNull();
    expect(screen.queryByTestId("push-relay-line")).toBeNull();
  });

  it("the line follows the next answer: set up while the page is open", async () => {
    const s = server();
    s.state.push = { relay: "off", device: null };
    await open(s);
    expect(await push()).toBe("Internet push: not set up");
    s.state.push = { relay: "on", device: REGISTERED };
    await waitFor(
      async () =>
        expect(screen.getByTestId("notify-push").textContent).toBe(
          "Internet push: registered on this device",
        ),
      { timeout: STREAMS_POLL_MS + 3_000 },
    );
  }, 20_000);

  it("a manager and an administrator read «Push relay: set / not set»; only the administrator gets the link to where it is set; a technician reads neither", async () => {
    for (const [role, relay, words, link] of [
      ["technician", "off", null, false],
      ["manager", "off", "Push relay: not set", false],
      ["manager", "on", "Push relay: set", false],
      ["admin", "off", "Push relay: not set · Settings → Notifications", true],
      ["admin", "error", "Push relay: set · Settings → Notifications", true],
    ] as const) {
      const s = server();
      s.state.push = { relay, device: null };
      await open(s, role);
      await push();
      const row = screen.queryByTestId("push-relay-line");
      if (words === null) expect(row, role).toBeNull();
      else {
        expect(row?.textContent, `${role} ${relay}`).toBe(words);
        const anchor = within(row as HTMLElement).queryByRole("link");
        expect(anchor?.getAttribute("href") ?? null).toBe(link ? "/settings/notifications" : null);
      }
      cleanup();
      clearSessionToken();
    }
  });
});

describe("Settings → My notifications → Internet push on a build that cannot register (contracts §180.4)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setNative(true, "ios");
    device.push = "unavailable";
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    setNative(false);
    device.push = null;
  });

  const push = async () => (await screen.findByTestId("notify-push")).textContent;

  it("no relay set: «not available on this build» instead of «not set up», and nothing else is claimed", async () => {
    const s = server();
    s.state.push = { relay: "off", device: null };
    await open(s);
    expect(await push()).toBe("Internet push: not available on this build");
    expect(screen.getByTestId("notify-push").getAttribute("data-state")).toBe("unavailable");
    expect(await line()).toBe("Phone: none");
    expect(screen.getByTestId("notify-channel-section").textContent).toContain(
      "cannot receive notifications through the internet yet",
    );
  });

  it("a relay that works, or refuses the key, changes nothing for this build", async () => {
    for (const relay of ["on", "error"] as const) {
      const s = server();
      s.state.push = { relay, device: null };
      await open(s);
      expect(await push(), relay).toBe("Internet push: not available on this build");
      cleanup();
      clearSessionToken();
    }
  });

  it("an older server (no push field): the line is still there, a fact about this build", async () => {
    const s = server();
    await open(s);
    expect(await push()).toBe("Internet push: not available on this build");
    expect(screen.queryByTestId("push-relay-line")).toBeNull();
  });

  it("a manager still reads the relay as the server has it", async () => {
    const s = server();
    s.state.push = { relay: "on", device: null };
    await open(s, "manager");
    expect(await push()).toBe("Internet push: not available on this build");
    expect(screen.getByTestId("push-relay-line").textContent).toBe("Push relay: set");
  });

  it("the other states of the phone leave the server's line alone", async () => {
    for (const state of ["pending", "registered", "denied", null]) {
      device.push = state;
      const s = server();
      s.state.push = { relay: "on", device: REGISTERED };
      await open(s);
      expect(await push(), String(state)).toBe("Internet push: registered on this device");
      cleanup();
      clearSessionToken();
    }
  });
});

describe("Settings → My notifications → Local push on an iPhone (contracts §180.3)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setNative(true, "ios");
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    setNative(false);
    device.local = null;
    device.push = null;
  });

  const local = async () => (await screen.findByTestId("notify-local")).textContent;

  it("a build that cannot: «Local push: not available on this build», and nothing else is claimed", async () => {
    device.local = "unavailable";
    const s = server();
    await open(s);
    expect(await local()).toBe("Local push: not available on this build");
    expect(screen.getByTestId("notify-local").getAttribute("data-state")).toBe("unavailable");
    expect(await line()).toBe("Phone: none");
    expect(screen.getByTestId("notify-channel-section").textContent).toContain(
      "cannot keep a connection to the plant's server while the app is closed yet",
    );
  });

  it("both lines of a build with neither entitlement: local push and internet push say so, one under the other", async () => {
    device.local = "unavailable";
    device.push = "unavailable";
    const s = server();
    s.state.push = { relay: "on", device: null };
    await open(s);
    expect(await local()).toBe("Local push: not available on this build");
    expect((await screen.findByTestId("notify-push")).textContent).toBe(
      "Internet push: not available on this build",
    );
    const lines = [
      ...screen.getByTestId("notify-channel-section").querySelectorAll("[data-testid]"),
    ]
      .map((el) => el.getAttribute("data-testid"))
      .filter((id) => id === "notify-channel" || id === "notify-local" || id === "notify-push");
    expect(lines).toEqual(["notify-channel", "notify-local", "notify-push"]);
  });

  it("configured but not on a named network: «Local push: waiting for the plant's Wi-Fi»", async () => {
    device.local = "waiting";
    const s = server();
    await open(s, "technician", ["Plant-Floor"]);
    expect(await local()).toBe("Local push: waiting for the plant's Wi-Fi");
    expect(screen.getByTestId("notify-local").getAttribute("data-state")).toBe("waiting");
    expect(await line()).toBe("Phone: none");
  });

  it("the extension connected: the line reads «Phone: local push on …» from the server's presence, and no second line", async () => {
    device.local = "connected";
    const s = server();
    const rig = await createAdminRig(1776, { role: "technician", sites: [SITE_1], api: s.api });
    s.state.streams = [{ node_id: rig.node.node_id, via: "service" }];
    await nameNetworks(rig, ["Plant-Floor"]);
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    await waitFor(async () => expect(await line()).toBe("Phone: local push on Plant-Floor"));
    expect(screen.queryByTestId("notify-local")).toBeNull();
  });

  it("while the server still shows the extension connected, «waiting» does not contradict it", async () => {
    device.local = "waiting";
    const s = server();
    const rig = await createAdminRig(1776, { role: "technician", sites: [SITE_1], api: s.api });
    s.state.streams = [{ node_id: rig.node.node_id, via: "service" }];
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    expect(await line()).toBe("Phone: local push");
    expect(screen.queryByTestId("notify-local")).toBeNull();
  });

  it("the other states say nothing of their own", async () => {
    for (const state of ["off", "connecting", "reconnecting", "stopped", null]) {
      device.local = state;
      const s = server();
      await open(s);
      expect(await line(), String(state)).toBe("Phone: none");
      expect(screen.queryByTestId("notify-local"), String(state)).toBeNull();
      cleanup();
      clearSessionToken();
    }
  });

  it("a browser and an Android phone have no such line", async () => {
    device.local = "unavailable";
    setNative(false);
    const browser = server();
    await open(browser);
    expect(await line()).toBe("This browser: not connected");
    expect(screen.queryByTestId("notify-local")).toBeNull();
    cleanup();
    clearSessionToken();
    setNative(true, "android");
    device.local = null; // the facade answers null off the iPhone
    const android = server();
    await open(android);
    expect(await line()).toBe("Phone: none");
    expect(screen.queryByTestId("notify-local")).toBeNull();
  });
});
