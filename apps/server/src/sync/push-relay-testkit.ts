// The stand of the push relay tests (contracts §179): a fake push relay served through the server's
// injected `fetch`, timers the test runs by hand on the server's clock, and a plant with an
// administrator, a manager and two technicians paired from phones. No test reaches a real relay.

import { type Role, ulid } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { expect } from "vitest";
import { createdOf } from "./notify-stream.ts";
import type { FetchLike, Schedule } from "./telegram.ts";
import { phone } from "./telegram-testkit.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

export const RELAY_URL = "https://relay.example.test";
/** `lkrelay_<kid>.<sig>`: a kid of 16 of `[a-z2-7]`, a signature of 43 characters. */
export const RELAY_KEY = `lkrelay_abcdefghijklmnop.${"A".repeat(43)}`;
export const OTHER_KEY = `lkrelay_qrstuvwxyz234567.${"B".repeat(43)}`;
export const KEY_ID = "abcdefghijklmnop";
/** An APNs token (hex), another, and an FCM one. */
export const IOS_TOKEN = "ab".repeat(32);
export const IOS_TOKEN_2 = "cd".repeat(32);
export const ANDROID_TOKEN = `fcm:${"x".repeat(40)}`;

export interface RelayCall {
  method: string;
  path: string;
  /** The bearer the call carried. */
  key: string | null;
  body: Record<string, unknown> | null;
}

/** What the fake relay answers to a push: a status with a body, a lost connection, or silence. */
export type Reply =
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | "network"
  | "hang"
  | "hold";

/**
 * A fake push relay: `GET /health` answers anyone; `GET /v1/check` accepts the keys in `accepted`;
 * `POST /v1/push` answers the scripted `replies` in order, then `{ result: "ok" }`. A "hang" never
 * answers but gives up when the request is aborted (the client's own 10 s); a "hold" waits for
 * `release(reply)`.
 */
export function fakeRelay() {
  const calls: RelayCall[] = [];
  const replies: Reply[] = [];
  const accepted = new Set<string>([RELAY_KEY]);
  let down = false;
  let active = 0;
  let mostActive = 0;
  const held: Array<(res: Response) => void> = [];
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const auth = new Headers(init?.headers).get("authorization");
    const key = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ method: init?.method ?? "GET", path: u.pathname, key, body });
    if (down) throw new TypeError("fetch failed");
    // `GET /health` needs no key (apps/cloud's relay answers it to anyone)
    if (u.pathname === "/health") return json(200, { ok: true, platforms: ["ios", "android"] });
    if (key === null || !accepted.has(key)) return json(401, { error: "unauthorized" });
    if (u.pathname === "/v1/check") {
      return json(200, { kid: KEY_ID, platforms: ["ios", "android"] });
    }
    if (u.pathname !== "/v1/push") return json(404, { error: "not_found" });
    const reply = replies.shift();
    if (reply === "network") throw new TypeError("fetch failed");
    if (reply === "hang") {
      active += 1;
      mostActive = Math.max(mostActive, active);
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          active -= 1;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }
    if (reply === "hold") return new Promise<Response>((resolve) => held.push(resolve));
    if (reply) return json(reply.status, reply.body ?? {}, reply.headers);
    return json(200, { result: "ok" });
  };
  return {
    fetch,
    calls,
    replies,
    accepted,
    setDown(v: boolean) {
      down = v;
    },
    /** Answers the oldest request that was held (`"hold"`). */
    release(reply: { status: number; body?: unknown }) {
      const resolve = held.shift();
      if (!resolve) throw new Error("no held request");
      resolve(json(reply.status, reply.body ?? {}));
    },
    /** Requests held open ("hang") now, and the most at one moment. */
    active: () => active,
    mostActive: () => mostActive,
    /** The bodies of the pushes that reached the relay. */
    pushes: () => calls.filter((c) => c.path === "/v1/push").map((c) => c.body ?? {}),
  };
}

/** Lets the fake relay's answers and the client's bookkeeping run (they are all in memory). */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * Timers the test runs by hand on the server's clock: `advance` moves the clock to each due timer in
 * turn (what a timer sets, in the same span, fires too) and lets the client settle after each.
 */
export function relayTimers(s: () => TestServer) {
  let tasks: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const schedule: Schedule = (fn, ms) => {
    const task = { at: s().clock.now() + ms, fn, live: true };
    tasks.push(task);
    return () => {
      task.live = false;
    };
  };
  const next = (until: number) =>
    tasks
      .filter((t) => t.live && t.at <= until)
      .sort((a, b) => a.at - b.at)
      .at(0);
  return {
    schedule,
    /** The waits still pending, in ms from now. */
    delays: () => tasks.filter((t) => t.live).map((t) => t.at - s().clock.now()),
    async advance(ms: number) {
      const until = s().clock.now() + ms;
      for (let due = next(until); due; due = next(until)) {
        tasks = tasks.filter((t) => t !== due);
        if (due.at > s().clock.now()) s().clock.set(due.at);
        due.fn();
        // Not `idle()`: a request that hangs only ends when a later timer aborts it.
        await settle();
      }
      s().clock.set(until);
      await settle();
    },
  };
}

export const servers: TestServer[] = [];

export interface Stand {
  s: TestServer;
  relay: ReturnType<typeof fakeRelay>;
  timers: ReturnType<typeof relayTimers>;
  site: string;
  admin: TestClient;
  manager: TestClient;
  tom: TestClient;
  ann: TestClient;
  join: (name: string, role: Role) => Promise<TestClient>;
}

export async function stand(opts: Parameters<typeof createTestServer>[0] = {}): Promise<Stand> {
  const relay = fakeRelay();
  let server: TestServer | undefined;
  const timers = relayTimers(() => {
    if (!server) throw new Error("no server");
    return server;
  });
  const s = await createTestServer({
    relayFetch: relay.fetch,
    relaySchedule: timers.schedule,
    ...opts,
  });
  server = s;
  servers.push(s);
  const admin = await phone(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const join = async (name: string, role: Role) =>
    phone(s, (await inviteFor(admin, name, role, site)).code);
  const manager = await join("Mia Manager", "manager");
  const tom = await join("Tom Tech", "technician");
  const ann = await join("Ann Tech", "technician");
  for (const c of [admin, manager, tom, ann]) await c.sync();
  return { s, relay, timers, site, admin, manager, tom, ann, join };
}

export const send = (client: TestClient, path: string, method: string, body?: unknown) =>
  client.fetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

/** The administrator connects the relay; the check passes against the fake. */
export async function setRelay(st: Stand, key = RELAY_KEY, url = RELAY_URL): Promise<void> {
  const res = await send(st.admin, "/api/admin/push-relay", "POST", { url, key });
  expect(res.status).toBe(200);
}

/** A technician's phone registers its APNs token. */
export async function register(
  client: TestClient,
  token = IOS_TOKEN,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const res = await send(client, "/api/session/push-device", "POST", {
    platform: "ios",
    token,
    ...extra,
  });
  expect(res.status).toBe(204);
}

export function pushRowOf(s: TestServer, client: TestClient) {
  return s.runtime.db.get<Record<string, unknown>>(
    "SELECT * FROM push_device WHERE device_node_id = $n",
    { n: client.node.node_id },
  );
}

/**
 * A device with a stream open: the real registry with a sink that only counts. `frames` are the
 * notification ids the stream was handed.
 */
export function openStream(s: TestServer, client: TestClient) {
  const frames: string[] = [];
  const handle = s.runtime.notifyStreams.open({
    person_id: client.person_id,
    node_id: client.node.node_id,
    via: "app",
    sink: {
      push: (n) => {
        frames.push(n.id);
      },
      end: () => {},
    },
  });
  return { frames, close: () => handle.close() };
}

/**
 * A notification row written straight to the log, as the server would, with the id and the time of
 * the test's choosing. The notifier hands it over like any (the streams, then the relay), unless it
 * is muted; the call waits for the relay's requests to settle unless `wait: false` (a request that
 * hangs never settles on its own).
 */
export async function note(
  s: TestServer,
  personId: string,
  over: { id?: string; at?: number; read?: boolean; title?: string; wait?: boolean } = {},
) {
  const at = over.at ?? s.clock.now();
  const id = over.id ?? ulid(at);
  const done = await s.runtime.instanceOps([
    {
      entity: "notification",
      entity_id: id,
      kind: "create",
      payload: {
        person_id: personId,
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: ulid(at),
        params: { number: "WO-9", title: over.title ?? "Belt" },
        read_at: over.read ? at : null,
        created_at: at,
        updated_at: at,
      },
    },
  ]);
  expect(done.rejected).toEqual([]);
  const row = createdOf(s.runtime.authority.store.get("notification", id));
  if (!row) throw new Error("no row");
  if (over.wait !== false) await s.runtime.pushRelay.idle();
  return row;
}

/** The manager assigns a work order: the notifier's own hand-off. */
export async function assign(st: Stand, to: TestClient, title = "Pump leaking"): Promise<string> {
  st.s.clock.advance(1000);
  const op = await st.manager.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: { site_id: st.site, title, status: "open", assignee_id: to.person_id },
  });
  const out = await st.manager.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
  await st.s.runtime.notifier.idle();
  await st.s.runtime.pushRelay.idle();
  return op.entity_id;
}

/** The recipient marks a notification read, as the app does (a synced update). */
export async function markRead(st: Stand, client: TestClient, id: string): Promise<void> {
  await client.sync();
  st.s.clock.advance(1000);
  await client.node.localWrite({
    entity: "notification",
    entity_id: id,
    kind: "update",
    payload: { read_at: st.s.clock.now() },
  });
  expect((await client.sync()).push?.accepted).toHaveLength(1);
}

/** A second phone of the same person (an invite for the existing person). */
export async function secondPhone(st: Stand, client: TestClient): Promise<TestClient> {
  const res = await send(st.admin, "/api/admin/invites", "POST", { person_id: client.person_id });
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  return phone(st.s, code);
}

export function readAt(s: TestServer, id: string): number | null {
  const st = s.runtime.authority.store.get("notification", id) as EditableState | undefined;
  return (st?.fields.read_at as number | null | undefined) ?? null;
}

export function auditOf(s: TestServer, what: string): Array<Record<string, unknown>> {
  return s.runtime
    .listAudit(1000)
    .filter((e) => e.what === what)
    .map((e) => e.detail as Record<string, unknown>);
}
