import { beforeEach, describe, expect, it, vi } from "vitest";

// The facade of the phone notification service (contracts §178, §180). On the web the plugin is its web
// stub and nothing happens; in a native shell (faked) the arguments are checked before the plugin is
// touched, the status is completed with the defaults, and a tap's path is checked. The iPhone's plugin
// also carries the networks to start on (§180.3) and the states `unavailable` and `waiting`.
const shell = vi.hoisted(() => ({
  native: false,
  platform: "web",
  plugin: {
    start: vi.fn(),
    stop: vi.fn(),
    status: vi.fn(),
    setForeground: vi.fn(),
    requestBatteryExemption: vi.fn(),
    registerPush: vi.fn(),
    addListener: vi.fn(),
  },
  listener: undefined as ((event: { link: string; instance_id?: string }) => void) | undefined,
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      isNativePlatform: () => shell.native,
      getPlatform: () => shell.platform,
    },
    // The plugin is bound when the module loads: the choice between the shell and the stub is made per call.
    registerPlugin: (_name: string, impls: { web: () => object }) => {
      const web = impls.web() as Record<string, unknown>;
      return new Proxy(
        {},
        {
          get: (_target, prop: string) =>
            (shell.native ? (shell.plugin as Record<string, unknown>) : web)[prop],
        },
      );
    },
  };
});

import {
  hasNotifyService,
  hasPushRegistration,
  localPushState,
  notifyServiceStatus,
  onNotifyOpened,
  pushRegistrationState,
  registerPush,
  requestNotifyBatteryExemption,
  setNotifyForeground,
  startNotifyService,
  stopNotifyService,
} from "./notify-service";

const STATUS = {
  state: "connected",
  stopReason: undefined,
  hasToken: true,
  url: "https://plant.test:8434",
  person: "P1",
  batteryExempt: false,
  notificationsAllowed: true,
};

function android(): void {
  shell.native = true;
  shell.platform = "android";
}

function iphone(): void {
  shell.native = true;
  shell.platform = "ios";
}

const TOKEN = "ab".repeat(32);

describe("the notification service facade on the web", () => {
  beforeEach(() => {
    shell.native = false;
    shell.platform = "web";
    for (const fn of Object.values(shell.plugin)) fn.mockReset();
  });

  it("is off, and every call is a no-op", async () => {
    expect(hasNotifyService()).toBe(false);
    await expect(notifyServiceStatus()).resolves.toMatchObject({ state: "off", hasToken: false });
    await expect(
      startNotifyService({ url: "https://plant.test:8434", plantName: "North", person: "P1" }),
    ).resolves.toMatchObject({ state: "off" });
    await expect(stopNotifyService()).resolves.toBeUndefined();
    await expect(setNotifyForeground(true)).resolves.toBeUndefined();
    await expect(requestNotifyBatteryExemption()).resolves.toBeUndefined();
    expect(() => onNotifyOpened(() => undefined)()).not.toThrow();
  });

  it("registers with no push service and reads no push state", async () => {
    expect(hasPushRegistration()).toBe(false);
    await expect(registerPush()).resolves.toBeNull();
    await expect(pushRegistrationState()).resolves.toBeNull();
    android();
    expect(hasPushRegistration()).toBe(false);
    await expect(registerPush()).resolves.toBeNull();
    await expect(pushRegistrationState()).resolves.toBeNull();
    expect(shell.plugin.registerPush).not.toHaveBeenCalled();
    expect(shell.plugin.status).not.toHaveBeenCalled();
  });

  it("reads no local push state either", async () => {
    await expect(localPushState()).resolves.toBeNull();
    android();
    await expect(localPushState()).resolves.toBeNull();
    expect(shell.plugin.status).not.toHaveBeenCalled();
  });

  it("still refuses a bad address or token before anything else", async () => {
    await expect(
      startNotifyService({ url: "http://plant.test", plantName: "", person: "P1" }),
    ).rejects.toThrow(/https/);
    await expect(
      startNotifyService({ url: "https://plant.test", plantName: "", person: "P1", token: "abc" }),
    ).rejects.toThrow(/phone token/);
  });
});

describe("the notification service facade in the Android shell", () => {
  beforeEach(() => {
    android();
    for (const fn of Object.values(shell.plugin)) fn.mockReset();
    shell.listener = undefined;
    shell.plugin.addListener.mockImplementation(
      async (_name: string, listener: (event: { link: string }) => void) => {
        shell.listener = listener;
        return { remove: vi.fn(async () => undefined) };
      },
    );
  });

  it("passes the address without a trailing slash, the trimmed and cut name, the person and the token", async () => {
    shell.plugin.start.mockResolvedValue(STATUS);
    const long = "N".repeat(120);
    const status = await startNotifyService({
      url: "https://plant.test:8434/",
      plantName: `  ${long}  `,
      person: "P1",
      token: "lkup_abc",
    });
    expect(shell.plugin.start).toHaveBeenCalledWith({
      url: "https://plant.test:8434",
      plantName: "N".repeat(80),
      person: "P1",
      token: "lkup_abc",
    });
    expect(status.stopReason).toBeNull();
    expect(status.state).toBe("connected");
  });

  it("leaves the token out when there is none, so the stored one is used", async () => {
    shell.plugin.start.mockResolvedValue(STATUS);
    await startNotifyService({ url: "https://plant.test", plantName: "North", person: "P1" });
    expect(shell.plugin.start.mock.calls[0]?.[0]).not.toHaveProperty("token");
  });

  it("completes a status the native side sent without the optional keys", async () => {
    shell.plugin.status.mockResolvedValue({ state: "stopped", stopReason: "token_gone" });
    await expect(notifyServiceStatus()).resolves.toEqual({
      state: "stopped",
      stopReason: "token_gone",
      hasToken: false,
      url: null,
      person: null,
      batteryExempt: false,
      notificationsAllowed: false,
    });
  });

  it("forwards stop, the foreground flag and the battery request", async () => {
    await stopNotifyService();
    await setNotifyForeground(true);
    await setNotifyForeground(false);
    await requestNotifyBatteryExemption();
    expect(shell.plugin.stop).toHaveBeenCalledTimes(1);
    expect(shell.plugin.setForeground.mock.calls).toEqual([
      [{ foreground: true }],
      [{ foreground: false }],
    ]);
    expect(shell.plugin.requestBatteryExemption).toHaveBeenCalledTimes(1);
  });

  it("hands on the path of a tap and nothing that is not a path on the server", async () => {
    const opened: string[] = [];
    const off = onNotifyOpened((link) => opened.push(link));
    await Promise.resolve();
    shell.listener?.({ link: "/work-orders/W1" });
    shell.listener?.({ link: "//evil.example/x" });
    shell.listener?.({ link: "https://evil.example/x" });
    shell.listener?.({ link: 7 as unknown as string });
    expect(opened).toEqual(["/work-orders/W1"]);
    off();
  });
});

describe("the notification service facade in the iPhone shell (contracts §180.4)", () => {
  beforeEach(() => {
    iphone();
    for (const fn of Object.values(shell.plugin)) fn.mockReset();
    shell.listener = undefined;
    shell.plugin.addListener.mockImplementation(
      async (_name: string, listener: (event: { link: string; instance_id?: string }) => void) => {
        shell.listener = listener;
        return { remove: vi.fn(async () => undefined) };
      },
    );
  });

  it("has the service and the push registration", () => {
    expect(hasPushRegistration()).toBe(true);
    expect(hasNotifyService()).toBe(true);
  });

  it("hands on the token and its environment from the plugin", async () => {
    shell.plugin.registerPush.mockResolvedValue({ token: TOKEN, environment: "sandbox" });
    await expect(registerPush()).resolves.toEqual({ token: TOKEN, environment: "sandbox" });
    shell.plugin.registerPush.mockResolvedValue({ token: TOKEN, environment: "production" });
    await expect(registerPush()).resolves.toEqual({ token: TOKEN, environment: "production" });
  });

  it("is null when APNs refuses or does not answer, and never rejects", async () => {
    shell.plugin.registerPush.mockRejectedValue(
      Object.assign(new Error("unavailable"), { code: "unavailable" }),
    );
    await expect(registerPush()).resolves.toBeNull();
    shell.plugin.registerPush.mockRejectedValue(new Error("anything else"));
    await expect(registerPush()).resolves.toBeNull();
  });

  it("is null for a token or an environment the server would refuse", async () => {
    for (const reg of [
      { token: "short", environment: "sandbox" },
      { token: TOKEN.toUpperCase(), environment: "sandbox" },
      { token: TOKEN, environment: "staging" },
      { token: TOKEN },
      { environment: "sandbox" },
      null,
    ]) {
      shell.plugin.registerPush.mockResolvedValue(reg);
      await expect(registerPush()).resolves.toBeNull();
    }
  });

  it("reads the registration state from the plugin's status", async () => {
    for (const push of ["pending", "registered", "unavailable", "denied"]) {
      shell.plugin.status.mockResolvedValue({ platform: "ios", state: "off", push });
      await expect(pushRegistrationState()).resolves.toBe(push);
    }
    shell.plugin.status.mockResolvedValue({ platform: "ios", state: "off", push: "odd" });
    await expect(pushRegistrationState()).resolves.toBeNull();
    shell.plugin.status.mockResolvedValue({ state: "off" });
    await expect(pushRegistrationState()).resolves.toBeNull();
    shell.plugin.status.mockRejectedValue(new Error("gone"));
    await expect(pushRegistrationState()).resolves.toBeNull();
  });

  it("hands on a tap's path and the server it came from, and only a path of the server", async () => {
    const opened: Array<[string, string | undefined]> = [];
    const off = onNotifyOpened((link, instanceId) => opened.push([link, instanceId]));
    await Promise.resolve();
    shell.listener?.({ link: "/work-orders/W1", instance_id: "I1" });
    shell.listener?.({ link: "/notifications" });
    shell.listener?.({ link: "/notifications", instance_id: "" });
    shell.listener?.({ link: "//evil.example/x", instance_id: "I1" });
    shell.listener?.({ link: "https://evil.example/x" });
    expect(opened).toEqual([
      ["/work-orders/W1", "I1"],
      ["/notifications", undefined],
      ["/notifications", undefined],
    ]);
    off();
  });

  it("starts the extension with the networks, without a token when there is none (contracts §180.3)", async () => {
    shell.plugin.start.mockResolvedValue({ platform: "ios", state: "waiting", ssids: ["Plant"] });
    const status = await startNotifyService({
      url: "https://plant.test:8434/",
      plantName: "North",
      person: "P1",
      ssids: ["Plant-Floor", "Plant guest"],
    });
    expect(shell.plugin.start).toHaveBeenCalledWith({
      url: "https://plant.test:8434",
      plantName: "North",
      person: "P1",
      ssids: ["Plant-Floor", "Plant guest"],
    });
    expect(shell.plugin.start.mock.calls[0]?.[0]).not.toHaveProperty("token");
    expect(status.state).toBe("waiting");
    expect(status.stopReason).toBeNull();
    await startNotifyService({
      url: "https://plant.test:8434",
      plantName: "North",
      person: "P1",
      token: "lkup_abc",
      ssids: [],
    });
    expect(shell.plugin.start.mock.calls[1]?.[0]).toMatchObject({ token: "lkup_abc", ssids: [] });
  });

  it("an address that is not https or a token that is not a phone token never reaches the plugin", async () => {
    await expect(
      startNotifyService({ url: "http://plant.test", plantName: "", person: "P1", ssids: ["A"] }),
    ).rejects.toThrow(/https/);
    await expect(
      startNotifyService({
        url: "https://plant.test",
        plantName: "",
        person: "P1",
        token: "other",
        ssids: ["A"],
      }),
    ).rejects.toThrow(/phone token/);
    expect(shell.plugin.start).not.toHaveBeenCalled();
  });

  it("an unavailable build comes back as a state, not as an error", async () => {
    shell.plugin.start.mockResolvedValue({ platform: "ios", state: "unavailable" });
    await expect(
      startNotifyService({ url: "https://plant.test", plantName: "N", person: "P1", ssids: ["A"] }),
    ).resolves.toMatchObject({ state: "unavailable", hasToken: false, url: null });
  });

  it("reads the status, stop and the foreground flag through the plugin", async () => {
    shell.plugin.status.mockResolvedValue({ platform: "ios", state: "connected", hasToken: true });
    await expect(notifyServiceStatus()).resolves.toMatchObject({
      platform: "ios",
      state: "connected",
      hasToken: true,
      stopReason: null,
    });
    await stopNotifyService();
    await setNotifyForeground(true);
    await setNotifyForeground(false);
    expect(shell.plugin.stop).toHaveBeenCalledTimes(1);
    expect(shell.plugin.setForeground.mock.calls).toEqual([
      [{ foreground: true }],
      [{ foreground: false }],
    ]);
  });

  it("reads the local push state from the plugin's status", async () => {
    for (const state of [
      "off",
      "unavailable",
      "waiting",
      "connecting",
      "connected",
      "reconnecting",
      "stopped",
    ]) {
      shell.plugin.status.mockResolvedValue({ platform: "ios", state });
      await expect(localPushState()).resolves.toBe(state);
    }
    shell.plugin.status.mockResolvedValue({ platform: "ios", state: "odd" });
    await expect(localPushState()).resolves.toBeNull();
    shell.plugin.status.mockRejectedValue(new Error("gone"));
    await expect(localPushState()).resolves.toBeNull();
  });
});
