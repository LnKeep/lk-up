// The app's rules for the phone notification service (contracts §178.1 (k), (l), §180.3): the phone
// token's mint and revoke, the plant's name, when the service is started with what token — on the iPhone
// with the networks to match, and with no token minted for a build that cannot run the extension — and
// the one question about the battery. The plugin and the server are stand-ins.

import type { NotifyServiceStart, NotifyServiceStatus } from "@lkup/mobile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BATTERY_ASKED_KEY,
  batteryAsked,
  ensureNotifyService,
  type MintResult,
  markBatteryAsked,
  mintPhoneToken,
  PHONE_TOKEN_PATH,
  plantNameOf,
  releaseNotifyService,
  revokePhoneToken,
  shouldAskBattery,
} from "./notify-service.ts";
import { setServerBase } from "./server.ts";
import { clearSessionToken, setSessionToken } from "./session.ts";

const shell = vi.hoisted(() => ({ ios: false, android: false, stop: vi.fn() }));
vi.mock("@lkup/mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lkup/mobile")>()),
  hasPushRegistration: () => shell.ios,
  // either native shell has the service (the iPhone's is the notification extension)
  hasNotifyService: () => shell.android || shell.ios,
  stopNotifyService: shell.stop,
}));

const URL_A = "https://plant.test:8434";

function status(over: Partial<NotifyServiceStatus> = {}): NotifyServiceStatus {
  return {
    state: "off",
    stopReason: null,
    hasToken: false,
    url: null,
    person: null,
    batteryExempt: false,
    notificationsAllowed: true,
    ...over,
  };
}

describe("the phone token (contracts §174.1 (c))", () => {
  beforeEach(() => {
    setServerBase(URL_A);
    setSessionToken("session-secret");
  });
  afterEach(() => {
    setServerBase(null);
    clearSessionToken();
  });

  it("mints with the session as bearer and no cache, and reads the token from the 201", async () => {
    const fetchFn = vi.fn(
      async () => new Response(JSON.stringify({ token: "lkup_abc" }), { status: 201 }),
    );
    await expect(mintPhoneToken(fetchFn as unknown as typeof fetch)).resolves.toEqual({
      kind: "ok",
      token: "lkup_abc",
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${URL_A}${PHONE_TOKEN_PATH}`);
    expect(init.method).toBe("POST");
    expect(init.cache).toBe("no-store");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer session-secret");
  });

  it("an older server, a station, no membership, too many mints: refused with the status", async () => {
    for (const code of [404, 403, 409, 429]) {
      const fetchFn = vi.fn(async () => new Response("{}", { status: code }));
      await expect(mintPhoneToken(fetchFn as unknown as typeof fetch)).resolves.toEqual({
        kind: "refused",
        status: code,
      });
    }
  });

  it("a 201 without a phone token is refused, and a dead network is offline", async () => {
    const noToken = vi.fn(
      async () => new Response(JSON.stringify({ token: "other_x" }), { status: 201 }),
    );
    await expect(mintPhoneToken(noToken as unknown as typeof fetch)).resolves.toEqual({
      kind: "refused",
      status: 201,
    });
    const down = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(mintPhoneToken(down as unknown as typeof fetch)).resolves.toEqual({
      kind: "offline",
    });
  });

  it("revokes with DELETE, and never throws when the server is not there", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    await revokePhoneToken(fetchFn as unknown as typeof fetch);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${URL_A}${PHONE_TOKEN_PATH}`);
    expect(init.method).toBe("DELETE");
    const down = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(revokePhoneToken(down as unknown as typeof fetch)).resolves.toBeUndefined();
  });

  it("gives up on a server that does not answer", async () => {
    vi.useFakeTimers();
    try {
      const hang = vi.fn(() => new Promise<Response>(() => undefined));
      const done = revokePhoneToken(hang as unknown as typeof fetch, 500);
      await vi.advanceTimersByTimeAsync(600);
      await expect(done).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the plant's name for «LK Up connected to …»", () => {
  it("the organization's, else the first site by name, else nothing", () => {
    expect(plantNameOf("  Acme Foods ", ["Z plant", "A plant"])).toBe("Acme Foods");
    expect(plantNameOf(null, ["Zeta", " Alpha ", ""])).toBe("Alpha");
    expect(plantNameOf("", [])).toBe("");
    expect(plantNameOf(undefined, ["  "])).toBe("");
  });
});

function rig(
  before: NotifyServiceStatus,
  mint: MintResult = { kind: "ok", token: "lkup_new" },
  started: (o: NotifyServiceStart) => NotifyServiceStatus = (o) =>
    status({ state: "connecting", hasToken: true, url: o.url, person: o.person }),
) {
  const starts: NotifyServiceStart[] = [];
  const port = {
    status: vi.fn(async () => before),
    start: vi.fn(async (o: NotifyServiceStart) => {
      starts.push(o);
      return started(o);
    }),
  };
  const minted = vi.fn(async () => mint);
  const input = {
    port,
    allowed: vi.fn(async () => true),
    mint: minted,
    url: URL_A,
    person: "P1",
    plantName: "North plant",
  };
  return { starts, port, minted, input };
}

describe("ensureNotifyService (contracts §178.1 (k))", () => {
  it("a first sign-in mints a token and starts with it", async () => {
    const r = rig(status());
    const result = await ensureNotifyService(r.input);
    expect(result.kind).toBe("started");
    expect(r.starts).toEqual([
      { url: URL_A, plantName: "North plant", person: "P1", token: "lkup_new" },
    ]);
  });

  it("a token stored for this person on this server is used again, with no request", async () => {
    const r = rig(
      status({ hasToken: true, url: URL_A, person: "P1", state: "off", stopReason: "time_limit" }),
    );
    const result = await ensureNotifyService(r.input);
    expect(result.kind).toBe("resumed");
    expect(r.minted).not.toHaveBeenCalled();
    expect(r.starts).toEqual([{ url: URL_A, plantName: "North plant", person: "P1" }]);
  });

  it("another person's token, or another server's, is not used: a new one is minted", async () => {
    for (const before of [
      status({ hasToken: true, url: URL_A, person: "P2" }),
      status({ hasToken: true, url: "https://other.test:8434", person: "P1" }),
    ]) {
      const r = rig(before);
      expect((await ensureNotifyService(r.input)).kind).toBe("started");
      expect(r.minted).toHaveBeenCalledTimes(1);
    }
  });

  it("a token the server ended (the service dropped it) is minted again", async () => {
    const r = rig(
      status({
        state: "stopped",
        stopReason: "token_gone",
        hasToken: false,
        url: URL_A,
        person: "P1",
      }),
    );
    expect((await ensureNotifyService(r.input)).kind).toBe("started");
  });

  it("without the permission to notify nothing is asked of the server or the service", async () => {
    const r = rig(status());
    r.input.allowed.mockResolvedValue(false);
    expect((await ensureNotifyService(r.input)).kind).toBe("no_permission");
    expect(r.port.status).not.toHaveBeenCalled();
    expect(r.minted).not.toHaveBeenCalled();
  });

  it("a refusal or no network starts nothing", async () => {
    const refused = rig(status(), { kind: "refused", status: 404 });
    expect(await ensureNotifyService(refused.input)).toEqual({ kind: "refused", status: 404 });
    expect(refused.port.start).not.toHaveBeenCalled();
    const offline = rig(status(), { kind: "offline" });
    expect(await ensureNotifyService(offline.input)).toEqual({ kind: "offline" });
    expect(offline.port.start).not.toHaveBeenCalled();
  });

  it("a caller that moved on while the token was minted starts nothing", async () => {
    let live = true;
    const r = rig(status());
    r.minted.mockImplementation(async () => {
      live = false;
      return { kind: "ok", token: "lkup_late" } as MintResult;
    });
    expect(await ensureNotifyService({ ...r.input, current: () => live })).toEqual({
      kind: "cancelled",
    });
    expect(r.port.start).not.toHaveBeenCalled();
  });
});

describe("ensureNotifyService on the iPhone (contracts §180.3)", () => {
  const SSIDS = ["Plant-Floor", "Plant guest"];
  const ios = (over: Partial<NotifyServiceStatus> = {}) => status({ platform: "ios", ...over });

  /** The plugin of a build with the entitlement: it saves the configuration, and `waiting` away from the plant's Wi-Fi. */
  const entitled = (o: NotifyServiceStart) =>
    ios({
      state: "waiting",
      hasToken: o.token !== undefined,
      url: o.url,
      person: o.person,
      ssids: [...(o.ssids ?? [])],
    });
  /** The plugin of a build without it: nothing is stored. */
  const unentitled = () => ios({ state: "unavailable" });

  function rigIos(
    before: NotifyServiceStatus,
    started: (o: NotifyServiceStart) => NotifyServiceStatus = entitled,
  ) {
    const r = rig(before, { kind: "ok", token: "lkup_new" }, started);
    return { ...r, input: { ...r.input, ssids: SSIDS } };
  }

  it("a build that cannot run the extension mints nothing: the status says so before anything is asked", async () => {
    const r = rigIos(ios({ state: "unavailable" }));
    expect(await ensureNotifyService(r.input)).toEqual({ kind: "unavailable" });
    expect(r.minted).not.toHaveBeenCalled();
    expect(r.port.start).not.toHaveBeenCalled();
  });

  it("a build whose configuration cannot be saved is found out by a start with no token, and mints nothing", async () => {
    const r = rigIos(ios(), unentitled);
    expect(await ensureNotifyService(r.input)).toEqual({ kind: "unavailable" });
    expect(r.starts).toEqual([
      { url: URL_A, plantName: "North plant", person: "P1", ssids: SSIDS },
    ]);
    expect(r.minted).not.toHaveBeenCalled();
  });

  it("every return to the front of such a build mints nothing, however often", async () => {
    // The plugin remembers a failed save for the rest of the process: its status says `unavailable` from then on.
    let state = ios();
    const r = rigIos(state, () => {
      state = ios({ state: "unavailable" });
      return state;
    });
    r.port.status.mockImplementation(async () => state);
    for (let i = 0; i < 8; i += 1) {
      expect((await ensureNotifyService(r.input)).kind).toBe("unavailable");
    }
    expect(r.minted).not.toHaveBeenCalled();
    // one probe; the status alone says it afterwards
    expect(r.port.start).toHaveBeenCalledTimes(1);
  });

  it("a build that can: the configuration is saved first, then one token is minted and handed over", async () => {
    const r = rigIos(ios());
    const result = await ensureNotifyService(r.input);
    expect(result.kind).toBe("started");
    expect(r.starts).toEqual([
      { url: URL_A, plantName: "North plant", person: "P1", ssids: SSIDS },
      { url: URL_A, plantName: "North plant", person: "P1", ssids: SSIDS, token: "lkup_new" },
    ]);
    expect(r.minted).toHaveBeenCalledTimes(1);
  });

  it("with the token stored, the next return to the front refreshes the networks and mints nothing", async () => {
    const r = rigIos(ios({ state: "connected", hasToken: true, url: URL_A, person: "P1" }));
    const result = await ensureNotifyService(r.input);
    expect(result.kind).toBe("resumed");
    expect(r.minted).not.toHaveBeenCalled();
    expect(r.starts).toEqual([
      { url: URL_A, plantName: "North plant", person: "P1", ssids: SSIDS },
    ]);
  });

  it("waiting away from the plant's Wi-Fi counts as running: a token is not minted twice", async () => {
    const r = rigIos(ios({ state: "waiting", hasToken: true, url: URL_A, person: "P1" }));
    expect((await ensureNotifyService(r.input)).kind).toBe("resumed");
    expect(r.minted).not.toHaveBeenCalled();
  });

  it("a token the extension dropped (token_gone) is minted again after the configuration is checked", async () => {
    const r = rigIos(
      ios({ state: "waiting", stopReason: null, hasToken: false, url: URL_A, person: "P1" }),
    );
    expect((await ensureNotifyService(r.input)).kind).toBe("started");
    expect(r.minted).toHaveBeenCalledTimes(1);
    expect(r.starts).toHaveLength(2);
  });

  it("a plugin that turns unavailable between the probe and the token's start is not an error", async () => {
    let calls = 0;
    const r = rigIos(ios(), (o) => {
      calls += 1;
      return calls === 1 ? entitled(o) : unentitled();
    });
    expect(await ensureNotifyService(r.input)).toEqual({ kind: "unavailable" });
  });

  it("a stored token whose refresh finds the build unavailable says so", async () => {
    const r = rigIos(ios({ state: "off", hasToken: true, url: URL_A, person: "P1" }), unentitled);
    expect(await ensureNotifyService(r.input)).toEqual({ kind: "unavailable" });
    expect(r.minted).not.toHaveBeenCalled();
  });

  it("a refusal or no network after the probe starts no token's service", async () => {
    const refused = rig(ios(), { kind: "refused", status: 429 }, entitled);
    expect(await ensureNotifyService({ ...refused.input, ssids: SSIDS })).toEqual({
      kind: "refused",
      status: 429,
    });
    expect(refused.starts).toHaveLength(1);
    expect(refused.starts[0]).not.toHaveProperty("token");
  });

  it("a caller that moved on during the probe mints nothing", async () => {
    let live = true;
    const r = rigIos(ios(), (o) => {
      live = false;
      return entitled(o);
    });
    expect(await ensureNotifyService({ ...r.input, current: () => live })).toEqual({
      kind: "cancelled",
    });
    expect(r.minted).not.toHaveBeenCalled();
  });

  it("Android has no probe and passes no networks it was not given", async () => {
    const r = rig(status());
    expect((await ensureNotifyService(r.input)).kind).toBe("started");
    expect(r.starts).toEqual([
      { url: URL_A, plantName: "North plant", person: "P1", token: "lkup_new" },
    ]);
  });
});

describe("the one question about the battery (contracts §178.1 (l))", () => {
  afterEach(() => {
    globalThis.localStorage?.removeItem(BATTERY_ASKED_KEY);
  });

  it("only while the service runs, when the phone still limits the app, and once", () => {
    expect(shouldAskBattery(status({ state: "connected" }), false)).toBe(true);
    expect(shouldAskBattery(status({ state: "connecting" }), false)).toBe(true);
    expect(shouldAskBattery(status({ state: "reconnecting" }), false)).toBe(true);
    expect(shouldAskBattery(status({ state: "off" }), false)).toBe(false);
    expect(shouldAskBattery(status({ state: "stopped" }), false)).toBe(false);
    expect(shouldAskBattery(status({ state: "connected", batteryExempt: true }), false)).toBe(
      false,
    );
    expect(shouldAskBattery(status({ state: "connected" }), true)).toBe(false);
  });

  it("remembers the answer on this phone", () => {
    expect(batteryAsked()).toBe(false);
    markBatteryAsked();
    expect(batteryAsked()).toBe(true);
  });
});

describe("sign-out (contracts §178.1 (k), §180.4)", () => {
  const calls = () => (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;

  beforeEach(() => {
    setServerBase(URL_A);
    setSessionToken("session-secret");
    shell.ios = false;
    shell.android = false;
    shell.stop.mockReset();
    shell.stop.mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setServerBase(null);
    clearSessionToken();
  });

  it("on an Android phone the service ends and the phone token is revoked", async () => {
    shell.android = true;
    await releaseNotifyService();
    expect(shell.stop).toHaveBeenCalledTimes(1);
    expect(calls().map(([url, init]) => [init.method, url])).toEqual([
      ["DELETE", `${URL_A}${PHONE_TOKEN_PATH}`],
    ]);
  });

  it("on an iPhone the extension is stopped, the phone token revoked and the push registration taken back", async () => {
    shell.ios = true;
    await releaseNotifyService();
    expect(shell.stop).toHaveBeenCalledTimes(1);
    expect(calls().map(([url, init]) => [init.method, url])).toEqual([
      ["DELETE", `${URL_A}${PHONE_TOKEN_PATH}`],
      ["DELETE", `${URL_A}/api/session/push-device`],
    ]);
  });

  it("a plugin that fails to stop does not keep the server from being told", async () => {
    shell.ios = true;
    shell.stop.mockRejectedValue(new Error("gone"));
    await expect(releaseNotifyService()).resolves.toBeUndefined();
    expect(calls()).toHaveLength(2);
  });

  it("the sign-out waits for the slower request, not for both", async () => {
    vi.useFakeTimers();
    try {
      shell.ios = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: string, init: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        ),
      );
      const done = releaseNotifyService();
      await vi.advanceTimersByTimeAsync(2_100);
      await expect(done).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("in a browser nothing is sent", async () => {
    await releaseNotifyService();
    expect(shell.stop).not.toHaveBeenCalled();
    expect(calls()).toHaveLength(0);
  });
});
