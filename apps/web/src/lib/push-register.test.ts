// The iPhone's registration with the push relay, from the app's side (contracts §180.4): what is sent
// to `POST /api/session/push-device`, when (once per token and session, again when either changes,
// never on a build that cannot register), the `DELETE` at sign-out and where a tap on a push goes.
// The plugin and the server are stand-ins.

import type { PushRegistration } from "@lkup/mobile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deletePushDevice,
  forgetPushRegistration,
  INSTANCE_WAIT_MS,
  type PostResult,
  PUSH_DEVICE_PATH,
  postPushDevice,
  pushTapTarget,
  type RegisterInput,
  registerPushDevice,
  releasePushDevice,
} from "./push-register.ts";
import { setServerBase } from "./server.ts";
import { clearSessionToken, setSessionToken } from "./session.ts";

const phone = vi.hoisted(() => ({ ios: true }));
vi.mock("@lkup/mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lkup/mobile")>()),
  hasPushRegistration: () => phone.ios,
}));

const URL_A = "https://plant.test:8434";
const TOKEN_1 = "a1".repeat(32);
const TOKEN_2 = "b2".repeat(32);

const reg = (token: string, environment: PushRegistration["environment"] = "sandbox") => ({
  token,
  environment,
});

/** A phone whose plugin hands out [regs] one after the other (the last one repeats). */
function rig(regs: Array<PushRegistration | null>, session: () => string | null = () => "s1") {
  let n = 0;
  const post = vi.fn(async (_r: PushRegistration): Promise<PostResult> => ({ kind: "ok" }));
  const register = vi.fn(async () => regs[Math.min(n++, regs.length - 1)] ?? null);
  const allowed = vi.fn(async () => true);
  const input: RegisterInput = { allowed, register, post, session };
  return { input, post, register, allowed };
}

beforeEach(() => {
  phone.ios = true;
  forgetPushRegistration();
  setServerBase(URL_A);
  setSessionToken("session-secret");
});
afterEach(() => {
  setServerBase(null);
  clearSessionToken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the registration request (contracts §179.2)", () => {
  it("sends the platform, the token and the environment with the session as bearer", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    await expect(
      postPushDevice(reg(TOKEN_1, "sandbox"), fetchFn as unknown as typeof fetch),
    ).resolves.toEqual({ kind: "ok" });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${URL_A}${PUSH_DEVICE_PATH}`);
    expect(init.method).toBe("POST");
    expect(init.cache).toBe("no-store");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer session-secret");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({
      platform: "ios",
      token: TOKEN_1,
      environment: "sandbox",
    });
  });

  it("an older server, a station, no membership, too many, a bad body: refused with the status", async () => {
    for (const code of [404, 403, 409, 429, 400, 401, 503]) {
      const fetchFn = vi.fn(async () => new Response("{}", { status: code }));
      await expect(
        postPushDevice(reg(TOKEN_1), fetchFn as unknown as typeof fetch),
      ).resolves.toEqual({
        kind: "refused",
        status: code,
      });
    }
  });

  it("a dead network is offline", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(postPushDevice(reg(TOKEN_1), down as unknown as typeof fetch)).resolves.toEqual({
      kind: "offline",
    });
  });
});

describe("registering the phone", () => {
  it("posts the token once; the same token again in this launch makes no request", async () => {
    const { input, post, register } = rig([reg(TOKEN_1)]);
    await expect(registerPushDevice(input)).resolves.toEqual({
      kind: "registered",
      token: TOKEN_1,
    });
    await expect(registerPushDevice(input)).resolves.toEqual({ kind: "unchanged" });
    await expect(registerPushDevice(input)).resolves.toEqual({ kind: "unchanged" });
    expect(register).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(reg(TOKEN_1));
  });

  it("posts again when the token changes", async () => {
    const { input, post } = rig([reg(TOKEN_1), reg(TOKEN_2), reg(TOKEN_2)]);
    await registerPushDevice(input);
    await expect(registerPushDevice(input)).resolves.toEqual({
      kind: "registered",
      token: TOKEN_2,
    });
    await expect(registerPushDevice(input)).resolves.toEqual({ kind: "unchanged" });
    expect(post.mock.calls.map((c) => c[0])).toEqual([reg(TOKEN_1), reg(TOKEN_2)]);
  });

  it("posts again for the same token on the other APNs (a sandbox build replaced by a production one)", async () => {
    const { input, post } = rig([reg(TOKEN_1, "sandbox"), reg(TOKEN_1, "production")]);
    await registerPushDevice(input);
    await registerPushDevice(input);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("posts again under a new session, which the server's registration does not survive", async () => {
    let session: string | null = "s1";
    const { input, post } = rig([reg(TOKEN_1)], () => session);
    await registerPushDevice(input);
    session = "s2";
    await expect(registerPushDevice(input)).resolves.toMatchObject({ kind: "registered" });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("posts again after sign-out took the registration back", async () => {
    const { input, post } = rig([reg(TOKEN_1)]);
    await registerPushDevice(input);
    forgetPushRegistration();
    await registerPushDevice(input);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("a build that cannot register posts nothing, and a later token still posts", async () => {
    const { input, post } = rig([null, null, reg(TOKEN_1)]);
    await expect(registerPushDevice(input)).resolves.toEqual({ kind: "unavailable" });
    await expect(registerPushDevice(input)).resolves.toEqual({ kind: "unavailable" });
    expect(post).not.toHaveBeenCalled();
    await expect(registerPushDevice(input)).resolves.toMatchObject({ kind: "registered" });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("without the permission to notify the plugin is not even asked", async () => {
    const { input, post, register, allowed } = rig([reg(TOKEN_1)]);
    allowed.mockResolvedValue(false);
    await expect(registerPushDevice(input)).resolves.toEqual({ kind: "no_permission" });
    expect(register).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("an older server, a station, no membership, too many, no network: nothing is remembered, nothing shown", async () => {
    const { input, post } = rig([reg(TOKEN_1)]);
    for (const refused of [404, 409, 429, 403]) {
      post.mockResolvedValueOnce({ kind: "refused", status: refused });
      await expect(registerPushDevice(input)).resolves.toEqual({
        kind: "refused",
        status: refused,
      });
    }
    post.mockResolvedValueOnce({ kind: "offline" });
    await expect(registerPushDevice(input)).resolves.toEqual({ kind: "offline" });
    // the next launch (or sign-in) tries again, and this time it is accepted
    await expect(registerPushDevice(input)).resolves.toMatchObject({ kind: "registered" });
    expect(post).toHaveBeenCalledTimes(6);
  });

  it("posts nothing once the caller moved on", async () => {
    const a = rig([reg(TOKEN_1)]);
    await expect(registerPushDevice({ ...a.input, current: () => false })).resolves.toEqual({
      kind: "cancelled",
    });
    expect(a.register).not.toHaveBeenCalled();

    const b = rig([reg(TOKEN_1)]);
    let live = true;
    b.register.mockImplementation(async () => {
      live = false;
      return reg(TOKEN_1);
    });
    await expect(registerPushDevice({ ...b.input, current: () => live })).resolves.toEqual({
      kind: "cancelled",
    });
    expect(b.post).not.toHaveBeenCalled();

    // a post that finished after the caller left is not remembered as sent
    const c = rig([reg(TOKEN_1)]);
    let alive = true;
    c.post.mockImplementation(async () => {
      alive = false;
      return { kind: "ok" };
    });
    await expect(registerPushDevice({ ...c.input, current: () => alive })).resolves.toEqual({
      kind: "cancelled",
    });
    const d = rig([reg(TOKEN_1)]);
    await expect(registerPushDevice(d.input)).resolves.toMatchObject({ kind: "registered" });
  });
});

describe("sign-out (contracts §180.4)", () => {
  it("takes the registration back with DELETE and the session, and posts again after the next sign-in", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchFn);
    const { input, post } = rig([reg(TOKEN_1)]);
    await registerPushDevice(input);
    await releasePushDevice();
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${URL_A}${PUSH_DEVICE_PATH}`);
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer session-secret");
    await registerPushDevice(input);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("sends nothing off the iPhone", async () => {
    phone.ios = false;
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchFn);
    await releasePushDevice();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("never throws when the server is not there, and gives up on one that does not answer", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(deletePushDevice(down as unknown as typeof fetch)).resolves.toBeUndefined();
    vi.useFakeTimers();
    const hang = vi.fn(() => new Promise<Response>(() => undefined));
    const done = deletePushDevice(hang as unknown as typeof fetch, 500);
    await vi.advanceTimersByTimeAsync(600);
    await expect(done).resolves.toBeUndefined();
  });

  it("waits no longer than two seconds for the server by default", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => undefined)),
    );
    let finished = false;
    const done = releasePushDevice().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(1_900);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    await done;
    expect(finished).toBe(true);
  });
});

describe("where a tap on a push goes (contracts §180.4)", () => {
  it("to its link when the push names no server, or this one", async () => {
    const own = vi.fn(async () => "I1");
    await expect(pushTapTarget("/work-orders/W1", undefined, own)).resolves.toBe("/work-orders/W1");
    expect(own).not.toHaveBeenCalled();
    await expect(pushTapTarget("/work-orders/W1", "I1", own)).resolves.toBe("/work-orders/W1");
  });

  it("to Home when it came from another server", async () => {
    await expect(pushTapTarget("/work-orders/W1", "I2", async () => "I1")).resolves.toBe("/");
  });

  it("asks the server's health for its instance id, and does not wait longer than a few seconds", async () => {
    const health = (instance: string) =>
      new Response(JSON.stringify({ version: "0.0.0", instance_id: instance }), { status: 200 });
    const fetchFn = vi.fn(async (_url: string) => health("I1"));
    vi.stubGlobal("fetch", fetchFn);
    await expect(pushTapTarget("/work-orders/W1", "I2")).resolves.toBe("/");
    expect(fetchFn.mock.calls[0]?.[0]).toBe(`${URL_A}/api/health`);
    await expect(pushTapTarget("/work-orders/W1", "I1")).resolves.toBe("/work-orders/W1");

    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("x", "AbortError")),
            );
          }),
      ),
    );
    const target = pushTapTarget("/work-orders/W1", "I2");
    await vi.advanceTimersByTimeAsync(INSTANCE_WAIT_MS + 100);
    await expect(target).resolves.toBe("/work-orders/W1");
  });

  it("to its link when this server cannot be asked (away from the plant)", async () => {
    await expect(
      pushTapTarget("/work-orders/W1", "I2", async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).resolves.toBe("/work-orders/W1");
    await expect(pushTapTarget("/work-orders/W1", "I2", async () => null)).resolves.toBe(
      "/work-orders/W1",
    );
  });
});
