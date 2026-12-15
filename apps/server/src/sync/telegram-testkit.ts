// The stand of the Telegram tests (contracts §25, §159): a fake api.telegram.org served through the
// server's injected `fetch`, timers the test runs by hand, and a plant with an administrator, a
// manager and a technician paired from phones. Shared by `telegram.test.ts` and
// `telegram-intake.test.ts`; no test reaches the real Telegram.

import { type Role, ulid } from "@lkup/schema";
import { ClientNode, generateKeyPair } from "@lkup/sync";
import { expect } from "vitest";
import { serverPolicies } from "./policies.ts";
import type { FetchLike, Schedule, TelegramUpdate } from "./telegram.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

export const TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghij";
export const OTHER_TOKEN = "987654321:AAAnotherFakeTokenForTests_zyxwvu";
/** The fake bot's own user id (the first part of `TOKEN`). */
export const BOT_ID = 123456789;

export interface Call {
  method: string;
  body: Record<string, unknown>;
}

/** The bytes of a file the fake serves, by Telegram `file_id`. */
export interface FakeFile {
  bytes: Uint8Array;
  /** What `getFile` declares as `file_size` (default: the real length). */
  declared?: number;
}

export interface FakeMessage {
  text?: string;
  caption?: string;
  /** `file_id`s of a `photo` (sizes ascending); a `document` is given as such. */
  photo?: string[];
  document?: { file_id: string; mime_type?: string; file_name?: string };
  /** The message this one answers: the bot's own (default) or the user's. */
  replyTo?: { text: string; fromBot?: boolean };
  type?: "private" | "group" | "supergroup" | "channel";
  language_code?: string;
  /** Unix seconds; default: increasing from 1_800_000_000. */
  date?: number;
}

/**
 * A fake api.telegram.org: `getMe`, `getUpdates` from a list (never confirmed: asking again with
 * the same offset returns the same updates, as a redelivery would), `sendMessage` with scripted
 * failures, `getFile` and the file download, `answerCallbackQuery` (contracts §25, §159).
 */
export function fakeTelegram() {
  const calls: Call[] = [];
  const updates: TelegramUpdate[] = [];
  const files = new Map<string, FakeFile>();
  const sendFailures: Array<{ status: number; retry_after?: number } | "network"> = [];
  let down = false;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetch: FetchLike = async (url, init) => {
    const download = /^https:\/\/api\.telegram\.org\/file\/bot([^/]+)\/(.+)$/.exec(url);
    if (download) {
      if (down) throw new TypeError("fetch failed");
      calls.push({ method: "download", body: { path: download[2] } });
      if (download[1] !== TOKEN) return new Response("Unauthorized", { status: 401 });
      const file = files.get(String(download[2]).replace(/^photos\//, ""));
      return file
        ? new Response(file.bytes as BodyInit, { status: 200 })
        : new Response("Not Found", { status: 404 });
    }
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    if (!m) throw new Error(`unexpected url ${url}`);
    if (down) throw new TypeError("fetch failed");
    const [, token, method = ""] = m;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body });
    if (token !== TOKEN)
      return json(401, { ok: false, error_code: 401, description: "Unauthorized" });
    switch (method) {
      case "getMe":
        return json(200, {
          ok: true,
          result: { id: BOT_ID, is_bot: true, first_name: "Plant", username: "plant_bot" },
        });
      case "getUpdates": {
        const offset = Number(body.offset ?? 0);
        return json(200, { ok: true, result: updates.filter((u) => u.update_id >= offset) });
      }
      case "getFile": {
        const id = String(body.file_id);
        const file = files.get(id);
        if (!file) return json(400, { ok: false, error_code: 400, description: "bad file_id" });
        return json(200, {
          ok: true,
          result: {
            file_id: id,
            file_size: file.declared ?? file.bytes.length,
            file_path: `photos/${id}`,
          },
        });
      }
      case "answerCallbackQuery":
        return json(200, { ok: true, result: true });
      case "sendMessage": {
        const failure = sendFailures.shift();
        if (failure === "network") throw new TypeError("fetch failed");
        if (failure) {
          return json(failure.status, {
            ok: false,
            error_code: failure.status,
            description: "failure",
            parameters: failure.retry_after ? { retry_after: failure.retry_after } : undefined,
          });
        }
        return json(200, { ok: true, result: { message_id: calls.length } });
      }
      default:
        return json(404, { ok: false, error_code: 404, description: "Not Found" });
    }
  };
  let nextUpdate = 1;
  let nextDate = 1_800_000_000;
  const api = {
    fetch,
    calls,
    updates,
    sendFailures,
    setDown(v: boolean) {
      down = v;
    },
    /** A file Telegram will hand out under `file_id`. */
    file(fileId: string, bytes: Uint8Array, declared?: number) {
      files.set(fileId, declared === undefined ? { bytes } : { bytes, declared });
    },
    /** A message from the user in `chatId`; returns its `update_id`. */
    message(chatId: number, msg: FakeMessage): number {
      const id = nextUpdate++;
      const type = msg.type ?? "private";
      updates.push({
        update_id: id,
        message: {
          message_id: id + 1000,
          chat: { id: chatId, type },
          from: { id: chatId, first_name: "Tom", language_code: msg.language_code ?? "en" },
          date: msg.date ?? nextDate++,
          ...(msg.text === undefined ? {} : { text: msg.text }),
          ...(msg.caption === undefined ? {} : { caption: msg.caption }),
          ...(msg.photo
            ? {
                photo: msg.photo.map((file_id, i) => ({
                  file_id,
                  width: 100 * (i + 1),
                  height: 100 * (i + 1),
                })),
              }
            : {}),
          ...(msg.document ? { document: msg.document } : {}),
          ...(msg.replyTo
            ? {
                reply_to_message: {
                  message_id: id + 500,
                  chat: { id: chatId, type },
                  from:
                    msg.replyTo.fromBot === false
                      ? { id: chatId, first_name: "Tom" }
                      : { id: BOT_ID, is_bot: true, first_name: "Plant" },
                  text: msg.replyTo.text,
                },
              }
            : {}),
        },
      });
      return id;
    },
    /** The user taps an inline button under a bot message. */
    tap(chatId: number, data: string, type = "private"): number {
      const id = nextUpdate++;
      updates.push({
        update_id: id,
        callback_query: {
          id: `cb${id}`,
          from: { id: chatId, first_name: "Tom" },
          message: { message_id: id + 1000, chat: { id: chatId, type } },
          data,
        },
      });
      return id;
    },
    start(chatId: number, text: string, language_code = "en") {
      api.message(chatId, { text, language_code });
    },
    sent: () => calls.filter((c) => c.method === "sendMessage").map((c) => c.body),
  };
  return api;
}

/** Timers the test runs by hand: `advance` moves the server clock and fires what is due. */
export function manualTimers(s: () => TestServer) {
  let tasks: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const schedule: Schedule = (fn, ms) => {
    const task = { at: s().clock.now() + ms, fn, live: true };
    tasks.push(task);
    return () => {
      task.live = false;
    };
  };
  return {
    schedule,
    delays: () => tasks.filter((t) => t.live).map((t) => t.at - s().clock.now()),
    async advance(ms: number) {
      s().clock.advance(ms);
      const due = tasks.filter((t) => t.live && t.at <= s().clock.now());
      tasks = tasks.filter((t) => !due.includes(t));
      for (const t of due) t.fn();
      await s().runtime.telegram.idle();
    },
  };
}

/** The servers a test made; each test file destroys them in its own `afterEach`. */
export const servers: TestServer[] = [];

export async function phone(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(),
    keys,
    policies: serverPolicies().policies,
    clock: s.clock,
  });
  const res = await s.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone" },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: Role;
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(s, node, body);
}

export async function stand() {
  const tg = fakeTelegram();
  let server: TestServer | undefined;
  const timers = manualTimers(() => {
    if (!server) throw new Error("no server");
    return server;
  });
  const s = await createTestServer({
    telegramFetch: tg.fetch,
    telegramSchedule: timers.schedule,
    publicUrl: "https://192.168.1.10:8420/",
  });
  server = s;
  servers.push(s);
  const admin = await phone(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const manager = await phone(s, (await inviteFor(admin, "Mia Manager", "manager", site)).code);
  const tom = await phone(s, (await inviteFor(admin, "Tom Tech", "technician", site)).code);
  return { s, tg, timers, admin, manager, tom, site };
}

export const send = (client: TestClient, path: string, method: string, body?: unknown) =>
  client.fetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

export async function connect(
  st: Awaited<ReturnType<typeof stand>>,
  client: TestClient,
  chatId: number,
  locale = "en",
) {
  const res = await send(client, "/api/session/notifications/telegram", "POST", { locale });
  expect(res.status).toBe(201);
  const { code, url } = (await res.json()) as { code: string; url: string };
  expect(url).toBe(`https://t.me/plant_bot?start=${code}`);
  st.tg.start(chatId, `/start ${code}`, locale);
  await st.s.runtime.telegram.pollOnce();
  await st.s.runtime.telegram.idle();
}

export async function assign(
  st: Awaited<ReturnType<typeof stand>>,
  to: string,
  ...titles: string[]
): Promise<string> {
  st.s.clock.advance(1000);
  let id = "";
  for (const title of titles.length > 0 ? titles : ["Pump leaking"]) {
    const op = await st.manager.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { site_id: st.site, title, status: "open", assignee_id: to },
    });
    id = op.entity_id;
  }
  await st.manager.sync();
  await st.s.runtime.notifier.idle();
  await st.s.runtime.telegram.idle();
  return id;
}
