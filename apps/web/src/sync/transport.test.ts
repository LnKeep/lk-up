// @vitest-environment node
import {
  ClientNode,
  generateKeyPair,
  nodeProofMessage,
  PolicyRegistry,
  verifyBytes,
} from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_HEADER, clearSessionToken, setSessionToken } from "../lib/session.ts";
import { CLIENT_VERSION } from "../lib/version.ts";
import {
  fetchWithTimeout,
  HttpSyncTransport,
  isRequestTimeout,
  isSignInStep,
  isSyncError,
  REQUEST_TIMEOUT_MS,
  RequestTimeoutError,
  SLOW_REQUEST_TIMEOUT_MS,
  UNSYNCED_HEADER,
} from "./transport.ts";

interface Call {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function fetchCapturing(respond?: (call: Call) => Response): {
  calls: Call[];
  fetch: typeof fetch;
} {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : null,
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      ),
    };
    calls.push(call);
    return (
      respond?.(call) ??
      new Response(
        JSON.stringify({ accepted: [], rejected: [], epoch: "E", seq_high: 0, receipts: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    );
  });
  return { calls, fetch: fetchMock as unknown as typeof fetch };
}

describe("HttpSyncTransport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearSessionToken();
  });

  it("asks for access and polls with the request's own token, not the session's (§26)", async () => {
    const { calls, fetch } = fetchCapturing((call) =>
      call.url.endsWith("/api/pair/request")
        ? new Response(JSON.stringify({ request_id: "R/1", poll_token: "pt", expires_at: 9 }), {
            status: 202,
            headers: { "content-type": "application/json" },
          })
        : new Response(JSON.stringify({ status: "pending" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
    );
    vi.stubGlobal("fetch", fetch);
    setSessionToken("session-token");
    const transport = new HttpSyncTransport();
    const node = { node_id: "N", public_key: "P", kind: "phone" as const, label: "Pixel" };
    const ticket = await transport.requestAccess({ node, name: "Tom", note: "night" });
    expect(ticket).toEqual({ request_id: "R/1", poll_token: "pt", expires_at: 9 });
    expect(await transport.pollAccess(ticket)).toEqual({ status: "pending" });
    expect(calls[0]?.body).toEqual({ node, name: "Tom", note: "night" });
    expect(calls[1]?.url).toMatch(/\/api\/pair\/request\/R%2F1$/);
    expect(calls[1]?.headers.authorization).toBe("Bearer pt");
    expect(calls[1]?.headers[CLIENT_HEADER.toLowerCase()]).toBe(CLIENT_VERSION);
  });

  it("cancels a request with its own token: DELETE, 204; a closed one is a SyncError (§32)", async () => {
    let closed = false;
    const { calls, fetch } = fetchCapturing(() =>
      closed
        ? new Response(JSON.stringify({ error: "request_closed" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          })
        : new Response(null, { status: 204 }),
    );
    vi.stubGlobal("fetch", fetch);
    setSessionToken("session-token");
    const transport = new HttpSyncTransport();
    await transport.cancelAccess({ request_id: "R/1", poll_token: "pt" });
    expect(calls[0]).toMatchObject({ method: "DELETE", body: null });
    expect(calls[0]?.url).toMatch(/\/api\/pair\/request\/R%2F1$/);
    expect(calls[0]?.headers.authorization).toBe("Bearer pt");
    closed = true;
    const err = await transport
      .cancelAccess({ request_id: "R/1", poll_token: "pt" })
      .catch((e) => e);
    expect(isSyncError(err) && err.status === 409 && err.code === "request_closed").toBe(true);
  });

  it("push sends the node's epoch when it has one and omits the field when it has none", async () => {
    const { calls, fetch } = fetchCapturing();
    vi.stubGlobal("fetch", fetch);
    setSessionToken("t");
    const transport = new HttpSyncTransport();
    await transport.push("01ARZ3NDEKTSV4RRFFQ69G5FAW", []);
    await transport.push(null, []);
    expect(calls.map((c) => c.body)).toEqual([
      { epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAW", ops: [] },
      { ops: [] },
    ]);
    expect(calls.every((c) => c.url.endsWith("/sync/push"))).toBe(true);
  });

  it("sends X-Lkup-Client on every call and X-Lkup-Unsynced on push and pull only (§7, §10)", async () => {
    const { calls, fetch } = fetchCapturing();
    vi.stubGlobal("fetch", fetch);
    setSessionToken("t");
    let unsynced = 3;
    const transport = new HttpSyncTransport({ unsyncedCount: () => unsynced });
    await transport.push("E", []);
    unsynced = 0;
    await transport.pull(0, 0);
    await transport.bootstrap();
    await transport.session();
    await transport.pair({
      code: "X",
      node: { node_id: "N", public_key: "P", kind: "browser" },
    });
    expect(calls.map((c) => c.headers[CLIENT_HEADER.toLowerCase()])).toEqual([
      CLIENT_VERSION,
      CLIENT_VERSION,
      CLIENT_VERSION,
      CLIENT_VERSION,
      CLIENT_VERSION,
    ]);
    expect(calls.map((c) => c.headers[UNSYNCED_HEADER.toLowerCase()] ?? null)).toEqual([
      "3",
      "0",
      null,
      null,
      null,
    ]);
    // without a supplier the header is absent
    const plain = new HttpSyncTransport();
    await plain.push("E", []);
    expect(calls.at(-1)?.headers[UNSYNCED_HEADER.toLowerCase()]).toBeUndefined();
  });

  it("passes X-Server-Time with the local send and receive times (§8)", async () => {
    let t = 1_000;
    const { fetch } = fetchCapturing(() => {
      t += 40; // the request took 40 ms
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "x-server-time": "5000000" },
      });
    });
    vi.stubGlobal("fetch", fetch);
    const samples: number[][] = [];
    const transport = new HttpSyncTransport({
      now: () => t,
      onServerTime: (serverMs, sentAt, receivedAt) => samples.push([serverMs, sentAt, receivedAt]),
    });
    await transport.bootstrap();
    expect(samples).toEqual([[5_000_000, 1_000, 1_040]]);
    // a response without the header reports nothing
    vi.stubGlobal("fetch", fetchCapturing().fetch);
    await new HttpSyncTransport({ onServerTime: (ms) => samples.push([ms]) }).bootstrap();
    expect(samples).toHaveLength(1);
  });

  it("turns 426 into client_too_old with the server's minimum in the body (§7)", async () => {
    const { fetch } = fetchCapturing(
      () =>
        new Response(
          JSON.stringify({
            error: "client_too_old",
            min_client_version: "9.9.9",
            client_version: CLIENT_VERSION,
          }),
          { status: 426, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const transport = new HttpSyncTransport();
    const err = await transport.pull(0, 0).catch((e: unknown) => e);
    expect(isSyncError(err, "client_too_old")).toBe(true);
    if (!isSyncError(err)) throw err;
    expect(err.status).toBe(426);
    expect(err.body?.min_client_version).toBe("9.9.9");
    // and 403 node_forgotten keeps its code (§10)
    vi.stubGlobal(
      "fetch",
      fetchCapturing(
        () =>
          new Response(JSON.stringify({ error: "node_forgotten" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
      ).fetch,
    );
    await expect(transport.session()).rejects.toMatchObject({
      status: 403,
      code: "node_forgotten",
    });
  });
});

// Contracts §60.3: a phone off the plant's network sat in "Connecting…" for minutes — the
// WebView's fetch waits about a minute per attempt. Every request now has a timeout.
describe("the second step of a password sign-in (contracts §121.5)", () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("a sign-in answer with a step is a step, a session is not; the requests go to their routes", async () => {
    const answers: Record<string, unknown> = {
      "/api/sign-in": {
        step: "second_factor",
        factor_token: "t",
        expires_at: 1,
        methods: ["totp"],
        passkey_rp_ids: [],
      },
      "/api/sign-in/factor": {
        token: "s",
        person_id: "p",
        role: "manager",
        site_ids: [],
        node_id: "n",
      },
      "/api/sign-in/enroll": { secret: "S", otpauth_uri: "otpauth://x" },
      "/api/sign-in/enroll/confirm": { token: "s", recovery_codes: ["A"], clock_offset_s: 0 },
    };
    const { calls, fetch } = fetchCapturing((call) =>
      json(answers[new URL(call.url, "http://x").pathname]),
    );
    const transport = new HttpSyncTransport({ fetch });
    const node = { node_id: "n", public_key: "k", kind: "browser" as const };
    const step = await transport.signInWithPassword({
      login: "a",
      password: "b",
      node,
      second_factor: 1,
    });
    expect(isSignInStep(step)).toBe(true);
    const session = await transport.signInFactor({ factor_token: "t", code: "123456" });
    expect(isSignInStep(session)).toBe(false);
    await transport.signInEnroll({ factor_token: "t" });
    await transport.signInEnrollConfirm({ factor_token: "t", code: "123456" });
    expect(calls.map((c) => [c.method, new URL(c.url, "http://x").pathname])).toEqual([
      ["POST", "/api/sign-in"],
      ["POST", "/api/sign-in/factor"],
      ["POST", "/api/sign-in/enroll"],
      ["POST", "/api/sign-in/enroll/confirm"],
    ]);
    expect(calls[0]?.body).toMatchObject({ second_factor: 1 });
    expect(calls[1]?.body).toEqual({ factor_token: "t", code: "123456" });
  });

  it("a passkey sign-in: the options go to their own route with the page's host, the proof is sent as it is (contracts §121.10)", async () => {
    const options = {
      challenge: "Y2g",
      rp_id: "plant.lan",
      allow_credentials: [{ type: "public-key", id: "Y3JlZA", transports: ["internal"] }],
      user_verification: "preferred",
      timeout_ms: 120000,
    };
    const session = { token: "s", person_id: "p", role: "manager", site_ids: [], node_id: "n" };
    const { calls, fetch } = fetchCapturing((call) =>
      json(
        new URL(call.url, "http://x").pathname === "/api/sign-in/factor/passkey"
          ? options
          : session,
      ),
    );
    const transport = new HttpSyncTransport({ fetch });
    expect(await transport.signInPasskeyOptions({ factor_token: "t", rp_id: "plant.lan" })).toEqual(
      options,
    );
    const passkey = {
      id: "Y3JlZA",
      client_data_json: "Y2Q",
      authenticator_data: "YWQ",
      signature: "c2ln",
      user_handle: null,
    };
    expect(isSignInStep(await transport.signInFactor({ factor_token: "t", passkey }))).toBe(false);
    expect(calls.map((c) => [c.method, new URL(c.url, "http://x").pathname])).toEqual([
      ["POST", "/api/sign-in/factor/passkey"],
      ["POST", "/api/sign-in/factor"],
    ]);
    expect(calls[0]?.body).toEqual({ factor_token: "t", rp_id: "plant.lan" });
    expect(calls[1]?.body).toEqual({ factor_token: "t", passkey });
  });

  it("a passkey the server refuses is `passkey_failed` with the tries left; no passkey here is 409", async () => {
    const { fetch } = fetchCapturing((call) =>
      new URL(call.url, "http://x").pathname === "/api/sign-in/factor"
        ? json({ error: "passkey_failed", attempts_left: 2 }, 403)
        : json({ error: "no_passkey_here" }, 409),
    );
    const transport = new HttpSyncTransport({ fetch });
    const failed = await transport
      .signInFactor({
        factor_token: "t",
        passkey: {
          id: "a",
          client_data_json: "b",
          authenticator_data: "c",
          signature: "d",
          user_handle: null,
        },
      })
      .catch((e: unknown) => e);
    expect(isSyncError(failed, "passkey_failed")).toBe(true);
    expect((failed as { body: Record<string, unknown> }).body.attempts_left).toBe(2);
    const here = await transport
      .signInPasskeyOptions({ factor_token: "t", rp_id: "elsewhere.lan" })
      .catch((e: unknown) => e);
    expect(isSyncError(here, "no_passkey_here")).toBe(true);
    expect((here as { status: number }).status).toBe(409);
  });

  it("the server's reasons come through as codes with the body (attempts left, methods)", async () => {
    const { fetch } = fetchCapturing(() => json({ error: "wrong_code", attempts_left: 3 }, 403));
    const transport = new HttpSyncTransport({ fetch });
    const err = await transport
      .signInFactor({ factor_token: "t", code: "1" })
      .catch((e: unknown) => e);
    expect(isSyncError(err, "wrong_code")).toBe(true);
    expect((err as { body: Record<string, unknown> }).body.attempts_left).toBe(3);
  });
});

describe("request timeouts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A fetch that never answers (a server that accepts the connection and stays silent). */
  function silentFetch() {
    const signals: AbortSignal[] = [];
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>(() => {
          if (init?.signal) signals.push(init.signal);
        }),
    );
    return { fetch: fetch as unknown as typeof globalThis.fetch, signals, calls: fetch };
  }

  it("states the values: 10 s for a sync request, 60 s for the slow ones", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(10_000);
    expect(SLOW_REQUEST_TIMEOUT_MS).toBe(60_000);
  });

  it("a pull without an answer fails after 10 s as a network error, and the request is aborted", async () => {
    vi.useFakeTimers();
    const silent = silentFetch();
    const transport = new HttpSyncTransport({ fetch: silent.fetch });
    const caught = transport.pull(0, 0).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(silent.signals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const err = await caught;
    expect(err).toBeInstanceOf(RequestTimeoutError);
    expect(err).toBeInstanceOf(TypeError); // the network kind: quiet retries and back-offs apply
    expect(isRequestTimeout(err)).toBe(true);
    expect((err as Error).message).toBe("request timed out after 10 s");
    expect(silent.signals[0]?.aborted).toBe(true);
  });

  it("push, session and sign-in time out at 10 s; bootstrap, recover and a photo chunk at 60 s", async () => {
    vi.useFakeTimers();
    const silent = silentFetch();
    const transport = new HttpSyncTransport({ fetch: silent.fetch });
    const settled = new Map<string, number>();
    const start = Date.now();
    const track = (name: string, p: Promise<unknown>) =>
      p.catch((e: unknown) => {
        if (e instanceof RequestTimeoutError) settled.set(name, Date.now() - start);
      });
    const all = [
      track("push", transport.push("E", [])),
      track("session", transport.session()),
      track(
        "signIn",
        transport.signInWithPassword({ login: "a", password: "b", node: {} as never }),
      ),
      track("bootstrap", transport.bootstrap()),
      track("recover", transport.recover({} as never)),
      track("chunk", transport.putBlob("a".repeat(64), new Uint8Array([1]), "image/jpeg")),
    ];
    await vi.advanceTimersByTimeAsync(SLOW_REQUEST_TIMEOUT_MS);
    await Promise.all(all);
    expect(Object.fromEntries(settled)).toEqual({
      push: REQUEST_TIMEOUT_MS,
      session: REQUEST_TIMEOUT_MS,
      signIn: REQUEST_TIMEOUT_MS,
      bootstrap: SLOW_REQUEST_TIMEOUT_MS,
      recover: SLOW_REQUEST_TIMEOUT_MS,
      chunk: SLOW_REQUEST_TIMEOUT_MS,
    });
  });

  it("an answer in time clears the timer: the body is read without a limit", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Response("{}", { status: 200 });
    });
    const res = await fetchWithTimeout(fetch as unknown as typeof globalThis.fetch, "/x", {}, 50);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signals[0]?.aborted).toBe(false);
    expect(await res.json()).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a fetch that ignores the abort still ends at the timeout", async () => {
    vi.useFakeTimers();
    const deaf = vi.fn(() => new Promise<Response>(() => undefined));
    const caught = fetchWithTimeout(
      deaf as unknown as typeof globalThis.fetch,
      "/x",
      {},
      300,
    ).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(300);
    expect(await caught).toBeInstanceOf(RequestTimeoutError);
  });
});

describe("the node's proof on the five calls that open a session (contracts §128.3)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearSessionToken();
  });

  it("instanceId() is the server's from /api/health, what the proof is made for", async () => {
    const { calls, fetch } = fetchCapturing(
      () =>
        new Response(
          JSON.stringify({ version: "0.18.2", instance_id: "01J0SERVER0000000000000000" }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const transport = new HttpSyncTransport({ fetch });
    expect(await transport.instanceId()).toBe("01J0SERVER0000000000000000");
    expect(calls.map((c) => new URL(c.url, "http://x").pathname)).toEqual(["/api/health"]);
  });

  it("each body carries the proof as given, and it verifies with the node's public key", async () => {
    const keys = await generateKeyPair();
    const node = new ClientNode({
      node_id: "01JABCDEFGHJKMNPQRSTVWXYZ0",
      keys,
      policies: new PolicyRegistry([], 1),
      clock: { now: () => 1_700_000_000_123 },
    });
    const proof = await node.nodeProof("01J0SERVER0000000000000000");
    const { calls, fetch } = fetchCapturing(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const transport = new HttpSyncTransport({ fetch });
    const body = { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "browser" as const };
    await transport.pair({ code: "AAAA-BBBB", node: body, node_proof: proof });
    await transport.signInWithPassword({
      login: "a",
      password: "b",
      node: body,
      second_factor: 1,
      node_proof: proof,
    });
    await transport.signInFactor({ factor_token: "t", code: "123456", node_proof: proof });
    await transport.signInEnrollConfirm({ factor_token: "t", code: "123456", node_proof: proof });
    await transport.ssoFinish({ flow_id: "f", ticket: "k", tab_secret: "s", node_proof: proof });
    expect(calls.map((c) => new URL(c.url, "http://x").pathname)).toEqual([
      "/api/pair",
      "/api/sign-in",
      "/api/sign-in/factor",
      "/api/sign-in/enroll/confirm",
      "/api/sso/finish",
    ]);
    for (const call of calls) {
      const sent = (call.body as { node_proof?: { at: number; sig: string } }).node_proof;
      expect(sent, call.url).toEqual(proof);
      expect(sent?.at).toBe(1_700_000_000_123);
      expect(
        await verifyBytes(
          keys.publicKey,
          nodeProofMessage("01J0SERVER0000000000000000", node.node_id, sent?.at ?? 0),
          sent?.sig ?? "",
        ),
        call.url,
      ).toBe(true);
    }
  });
});
