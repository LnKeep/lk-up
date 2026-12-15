// Contracts §25: Telegram against a fake api.telegram.org (an injected `fetch`; no test ever
// reaches the real one) — the admin's token (getMe, stored, never returned), the per-person link
// by `/start <code>` over getUpdates, sendMessage for the kinds a person left on, one message per
// second per chat, back-off on failures, and the state readout.

import { ulid } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import type { MyNotificationSettings } from "./notify-routes.ts";
import { isPrivateChatId } from "./telegram.ts";
import {
  assign,
  connect,
  OTHER_TOKEN,
  phone,
  send,
  servers,
  stand,
  TOKEN,
} from "./telegram-testkit.ts";
import { createTestServer, FIRST_INVITE } from "./testkit.ts";

afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

describe("the bot token (Settings → Notifications)", () => {
  it("is checked with getMe, kept, never returned, and audited; admins only", async () => {
    const { s, tg, admin, manager } = await stand();
    expect(s.runtime.telegram.stateLine()).toBe("off");
    const get = async () =>
      (await (await admin.fetch("/api/admin/telegram")).json()) as Record<string, unknown>;
    expect(await get()).toEqual({ state: "off", reason: null, bot_username: null, linked: 0 });

    expect((await send(manager, "/api/admin/telegram", "POST", { token: TOKEN })).status).toBe(403);
    expect((await send(admin, "/api/admin/telegram", "POST", { token: "nope" })).status).toBe(400);
    const rejected = await send(admin, "/api/admin/telegram", "POST", { token: OTHER_TOKEN });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "telegram_token_rejected" });
    tg.setDown(true);
    const unreachable = await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    expect(unreachable.status).toBe(502);
    expect(await unreachable.json()).toEqual({ error: "telegram_unreachable" });
    tg.setDown(false);
    expect(s.runtime.telegram.stateLine()).toBe("off");

    const ok = await send(admin, "/api/admin/telegram", "POST", { token: ` ${TOKEN} ` });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body).toEqual({ state: "ok", reason: null, bot_username: "plant_bot", linked: 0 });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(s.runtime.telegram.stateLine()).toBe("ok");
    expect(
      s.runtime.db.get<{ value: string }>(
        "SELECT value FROM server_secret WHERE name = 'telegram_bot_token'",
      )?.value,
    ).toBe(TOKEN);

    const audit = (await (await admin.fetch("/api/admin/audit")).json()) as {
      events: AuditEvent[];
    };
    const set = audit.events.find((e) => e.what === "telegram_token_set");
    expect(set?.detail).toEqual({ bot_username: "plant_bot" });
    expect(JSON.stringify(audit.events)).not.toContain(TOKEN);

    // a restart reads it back; getUpdates failing shows as the state
    const again = await s.reopen();
    servers.push(again);
    await again.runtime.telegram.start();
    expect(again.runtime.telegram.stateLine()).toBe("ok");
    tg.setDown(true);
    await expect(again.runtime.telegram.pollOnce()).rejects.toThrow();
    expect(again.runtime.telegram.stateLine()).toBe("error: unreachable");
    tg.setDown(false);
    await again.runtime.telegram.pollOnce();
    expect(again.runtime.telegram.stateLine()).toBe("ok");
  });

  it("DELETE switches it off", async () => {
    const { s, admin } = await stand();
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    expect((await send(admin, "/api/admin/telegram", "DELETE")).status).toBe(204);
    expect(s.runtime.telegram.stateLine()).toBe("off");
    expect(s.runtime.db.get("SELECT * FROM server_secret")).toBeUndefined();
  });
});

describe("a person's Telegram (Settings → My notifications)", () => {
  it("links by /start <code>, answers in the app's language, and receives what is switched on", async () => {
    const st = await stand();
    const { tg, admin, tom } = st;
    // no bot yet: no code
    expect((await send(tom, "/api/session/notifications/telegram", "POST", {})).status).toBe(409);
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });

    const before = (await (
      await tom.fetch("/api/session/notifications")
    ).json()) as MyNotificationSettings;
    expect(before.telegram).toEqual({
      state: "ok",
      bot_username: "plant_bot",
      linked: false,
      linked_at: null,
      needs_reconnect: false,
    });
    expect(before.prefs).toMatchObject({
      wo_assigned: true,
      request_new: true,
      wo_overdue: true,
      wo_comment: false,
      pm_generated: false,
      // Contracts §110.7: a tool overdue weighs like a work order overdue; PO notices stay off.
      tool_overdue: true,
      po_approval_requested: false,
      po_drafted: false,
      // Contracts §114.1: the decision of a PO is on the bell only.
      po_approved: false,
      po_rejected: false,
      // Contracts §116.11: a paused webhook reaches the bell only, until someone switches it on.
      webhook_paused: false,
      // Contracts §119.22: a rule named the person, so Telegram is on by default; its pause is for the bell.
      automation_notice: true,
      automation_paused: false,
    });

    await connect(st, tom, 5550001, "es");
    expect(tg.sent()).toEqual([
      expect.objectContaining({
        chat_id: "5550001",
        text: "Vinculado a LineKeeper Up como Tom Tech.",
      }),
    ]);
    const after = (await (
      await tom.fetch("/api/session/notifications")
    ).json()) as MyNotificationSettings;
    expect(after.telegram.linked).toBe(true);

    // a work order for Tom: one line in Spanish with the number, the title and the link
    const wo = await assign(st, tom.person_id);
    expect(tg.sent().at(-1)).toEqual({
      chat_id: "5550001",
      text: `Se le asignó WO-1: Pump leaking https://192.168.1.10:8420/work-orders/${wo}`,
      link_preview_options: { is_disabled: true },
    });

    // switched off: nothing more; switched on again: yes
    const put = await send(tom, "/api/session/notifications/prefs", "PUT", {
      prefs: { wo_assigned: false, wo_comment: true },
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as MyNotificationSettings).prefs).toMatchObject({
      wo_assigned: false,
      wo_comment: true,
    });
    const count = tg.sent().length;
    await st.timers.advance(2000);
    await assign(st, tom.person_id, "Second");
    expect(tg.sent()).toHaveLength(count);
    expect(
      (await send(tom, "/api/session/notifications/prefs", "PUT", { prefs: { nope: true } }))
        .status,
    ).toBe(400);

    // unlinked: nothing
    expect((await send(tom, "/api/session/notifications/telegram", "DELETE")).status).toBe(204);
    await send(tom, "/api/session/notifications/prefs", "PUT", { prefs: { wo_assigned: true } });
    await assign(st, tom.person_id, "Third");
    expect(tg.sent()).toHaveLength(count);
    const audit = (await (await admin.fetch("/api/admin/audit")).json()) as {
      events: AuditEvent[];
    };
    expect(audit.events.map((e) => e.what)).toEqual(
      expect.arrayContaining(["telegram_linked", "telegram_unlinked"]),
    );
  });

  it("a person who lost their last site is sent nothing, queued or not (contracts §127.1, review M1)", async () => {
    const st = await stand();
    const { s, tg, admin, tom } = st;
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    await connect(st, tom, 5550002);
    const linked = tg.sent().length;
    // the control: with a site the assignment reaches the chat
    await assign(st, tom.person_id, "First");
    expect(tg.sent()).toHaveLength(linked + 1);
    const notice = {
      id: ulid(s.clock.now()),
      person_id: tom.person_id,
      kind: "wo_assigned" as const,
      entity: "work_order",
      entity_id: ulid(s.clock.now()),
      params: { number: "WO-9", title: "Valve" },
    };
    expect(s.runtime.telegram.deliver(notice)).toBe(true);
    await st.timers.advance(2000);
    await s.runtime.telegram.idle();
    const sent = tg.sent().length;
    expect(sent).toBe(linked + 2);

    // the admin takes Tom off his only site (he stays a person with a linked chat)
    const row = [...s.runtime.authority.store.scan("membership")].find(
      (m) => m.cls === "editable" && m.fields.person_id === tom.person_id && !m.fields.deleted_at,
    )?.entity_id as string;
    s.clock.advance(1000);
    await admin.node.localWrite({
      entity: "membership",
      entity_id: row,
      kind: "delete",
      payload: {},
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await st.timers.advance(2000);
    // a new assignment writes no notice at all (the rules draft for nobody without a site) …
    await assign(st, tom.person_id, "Second");
    await s.runtime.telegram.idle();
    expect(tg.sent()).toHaveLength(sent);
    expect(
      [...s.runtime.authority.store.scan("notification")].filter(
        (n) =>
          n.cls === "editable" &&
          n.fields.person_id === tom.person_id &&
          n.fields.params &&
          JSON.stringify(n.fields.params).includes("Second"),
      ),
    ).toEqual([]);
    // … and a notice handed over by any other path is not sent either (the send-time re-check)
    expect(s.runtime.telegram.deliver(notice)).toBe(false);
    await s.runtime.telegram.idle();
    expect(tg.sent()).toHaveLength(sent);
  });

  it("an expired or unknown code links nothing and says how to get a new one", async () => {
    const st = await stand();
    const { s, tg, admin, tom } = st;
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    const res = await send(tom, "/api/session/notifications/telegram", "POST", { locale: "en" });
    const { code } = (await res.json()) as { code: string };
    s.clock.advance(16 * 60 * 1000);
    tg.start(777, `/start ${code}`);
    tg.start(778, "/start WRONGCODE", "es");
    tg.start(779, "hello");
    expect(await s.runtime.telegram.pollOnce()).toBe(3);
    await s.runtime.telegram.idle();
    expect(s.runtime.telegram.linkOf(tom.person_id)).toBeNull();
    expect(tg.sent().map((m) => [m.chat_id, String(m.text).slice(0, 20)])).toEqual([
      ["777", "This link has expire"],
      ["778", "Este enlace venció o"],
      // contracts §159.1: a private chat that is not linked gets one line (it used to get none)
      ["779", "This chat is not lin"],
    ]);
    // the offset confirms what was read: the next round gets nothing again
    expect(await s.runtime.telegram.pollOnce()).toBe(0);
  });
});

describe("a link is made from a private chat only (contracts §162)", () => {
  const PRIVATE_ONLY_EN =
    "Open a private chat with me to connect. Notifications are personal, so I cannot link a group.";
  const PRIVATE_ONLY_ES =
    "Abra un chat privado conmigo para conectar. Las notificaciones son personales, por lo que no puedo vincular un grupo.";
  const stopped = (st: Awaited<ReturnType<typeof stand>>) =>
    st.s.runtime.listAudit(1000).filter((e) => e.what === "telegram_group_link_stopped");

  it("only a positive whole number is a private chat's id", () => {
    for (const id of ["1", "42", "5550001", "7123456789"]) expect(isPrivateChatId(id)).toBe(true);
    for (const id of ["-100500", "-1001234567890", "0", "01", "", "abc", "12.5", "1e3", " 5"]) {
      expect(isPrivateChatId(id)).toBe(false);
    }
  });

  it("a group, a supergroup and a channel get one line and link nothing; the code still links from a private chat", async () => {
    const st = await stand();
    const { s, tg, timers, admin, tom } = st;
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    const res = await send(tom, "/api/session/notifications/telegram", "POST", { locale: "es" });
    const { code } = (await res.json()) as { code: string };

    // the sender writes in English; the line is in the person's language because the code is live
    tg.message(-100500, { type: "group", text: `/start ${code}`, language_code: "en" });
    tg.message(-1001234567890, { type: "supergroup", text: `/start@plant_bot ${code}` });
    tg.message(-1009998887776, { type: "channel", text: `/start ${code}` });
    // a plain /start in a group is ignored as before (§159.1)
    tg.message(-100500, { type: "group", text: "/start" });
    expect(await s.runtime.telegram.pollOnce()).toBe(4);
    await s.runtime.telegram.idle();
    expect(tg.sent().map((m) => [m.chat_id, m.text])).toEqual([
      ["-100500", PRIVATE_ONLY_ES],
      ["-1001234567890", PRIVATE_ONLY_ES],
      ["-1009998887776", PRIVATE_ONLY_ES],
    ]);
    expect(s.runtime.telegram.linkOf(tom.person_id)).toBeNull();
    expect(s.runtime.telegram.linkedCount()).toBe(0);
    expect(s.runtime.listAudit(1000).map((e) => e.what)).not.toContain("telegram_linked");

    // a crowd typing it again is answered once a minute, not every time
    tg.message(-100500, { type: "group", text: `/start ${code}` });
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    expect(tg.sent()).toHaveLength(3);
    await timers.advance(61_000);
    tg.message(-100500, { type: "group", text: `/start ${code}` });
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    expect(tg.sent()).toHaveLength(4);

    // the code was not used up: the private chat links with it
    tg.start(5550001, `/start ${code}`, "es");
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    expect(s.runtime.telegram.linkOf(tom.person_id)?.chat_id).toBe("5550001");
    expect(tg.sent().at(-1)).toMatchObject({
      chat_id: "5550001",
      text: "Vinculado a LineKeeper Up como Tom Tech.",
    });
    const mine = (await (
      await tom.fetch("/api/session/notifications")
    ).json()) as MyNotificationSettings;
    expect(mine.telegram).toMatchObject({ linked: true, needs_reconnect: false });
  });

  it("a code that is unknown or expired, written in a group, gets the line in the sender's language", async () => {
    const st = await stand();
    const { s, tg, admin } = st;
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    tg.message(-100, { type: "group", text: "/start WRONGCODE", language_code: "es" });
    tg.message(-200, { type: "supergroup", text: "/start WRONGCODE" });
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    expect(tg.sent().map((m) => [m.chat_id, m.text])).toEqual([
      ["-100", PRIVATE_ONLY_ES],
      ["-200", PRIVATE_ONLY_EN],
    ]);
    // a private chat keeps §25's line
    tg.start(777, "/start WRONGCODE");
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    expect(String(tg.sent().at(-1)?.text)).toContain("This link has expired");
  });

  it("a link that names a group is not sent to, shows as needs reconnect, is audited once, and a private link beside it is unaffected", async () => {
    const st = await stand();
    const { s, tg, timers, admin, tom } = st;
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    await connect(st, admin, 5550002);
    // Tom's link as §25 used to make it: the chat of a group
    s.runtime.db.run(
      "INSERT INTO telegram_link (person_id, chat_id, linked_at, locale) VALUES ($p, '-100500', 1000, 'en')",
      { p: tom.person_id },
    );
    await s.runtime.telegram.start();

    const view = async (c: typeof tom) =>
      ((await (await c.fetch("/api/session/notifications")).json()) as MyNotificationSettings)
        .telegram;
    expect(await view(tom)).toEqual({
      state: "ok",
      bot_username: "plant_bot",
      linked: false,
      linked_at: null,
      needs_reconnect: true,
    });
    expect(await view(admin)).toMatchObject({ linked: true, needs_reconnect: false });
    // the administrator's count is of people who can be reached
    const readout = (await (await admin.fetch("/api/admin/telegram")).json()) as { linked: number };
    expect(readout.linked).toBe(1);
    expect(s.runtime.telegram.needsReconnect(tom.person_id)).toBe(true);
    expect(s.runtime.telegram.needsReconnect(admin.person_id)).toBe(false);

    // one audit row, with the link's time and no chat id; a second start() adds none
    const rows = stopped(st);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      who: tom.person_id,
      detail: { person_id: tom.person_id, linked_at: 1000 },
    });
    expect(JSON.stringify(rows)).not.toContain("100500");
    await s.runtime.telegram.start();
    expect(stopped(st)).toHaveLength(1);

    // Tom's notifications go nowhere (the switches are on), the administrator's arrive
    await timers.advance(2000);
    const before = tg.sent().length;
    await assign(st, tom.person_id, "For the group");
    await assign(st, admin.person_id, "For Alice");
    const after = tg.sent().slice(before);
    expect(after.map((m) => m.chat_id)).toEqual(["5550002"]);
    expect(String(after[0]?.text)).toContain("For Alice");
    expect(tg.sent().some((m) => m.chat_id === "-100500")).toBe(false);
    const notice = {
      id: ulid(s.clock.now()),
      person_id: tom.person_id,
      kind: "wo_assigned" as const,
      entity: "work_order",
      entity_id: ulid(s.clock.now()),
      params: { number: "WO-9", title: "Valve" },
    };
    expect(s.runtime.telegram.deliver(notice)).toBe(false);
    expect(s.runtime.telegram.queued()).toBe(0);

    // reconnecting from a private chat replaces the group, clears the state, and the notices flow
    await timers.advance(2000);
    await connect(st, tom, 5550001);
    expect(await view(tom)).toMatchObject({ linked: true, needs_reconnect: false });
    expect(s.runtime.telegram.linkOf(tom.person_id)?.chat_id).toBe("5550001");
    expect(s.runtime.telegram.linkedCount()).toBe(2);
    await timers.advance(2000);
    await assign(st, tom.person_id, "Back in the chat");
    expect(tg.sent().at(-1)).toMatchObject({ chat_id: "5550001" });
    expect(String(tg.sent().at(-1)?.text)).toContain("Back in the chat");
    expect(tg.sent().some((m) => m.chat_id === "-100500")).toBe(false);
    // the stop stays in the log, and a start() now finds nothing to add
    await s.runtime.telegram.start();
    expect(stopped(st)).toHaveLength(1);
  });
});

describe("sending", () => {
  it("one message per second per chat; failures back off, a final refusal drops the message", async () => {
    const st = await stand();
    const { tg, timers, admin, tom } = st;
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    await connect(st, tom, 42);
    await timers.advance(1000);
    const base = tg.sent().length;

    // two at once: the second waits a second
    await assign(st, tom.person_id, "One", "Two");
    expect(tg.sent()).toHaveLength(base + 1);
    expect(timers.delays()).toEqual([1000]);
    await timers.advance(1000);
    expect(tg.sent()).toHaveLength(base + 2);
    expect(String(tg.sent().at(-1)?.text)).toContain("Two");

    // a 500, then no network: 2 s, then 4 s of back-off, then it goes through
    await timers.advance(1000);
    tg.sendFailures.push({ status: 500 }, "network");
    await assign(st, tom.person_id, "Three");
    expect(timers.delays()).toEqual([2000]);
    await timers.advance(2000);
    expect(timers.delays()).toEqual([4000]);
    await timers.advance(4000);
    expect(String(tg.sent().at(-1)?.text)).toContain("Three");
    expect(tg.sent().filter((m) => String(m.text).includes("Three"))).toHaveLength(3);

    // 429 says how long to wait
    await timers.advance(1000);
    tg.sendFailures.push({ status: 429, retry_after: 7 });
    await assign(st, tom.person_id, "Four");
    expect(timers.delays()).toEqual([7000]);
    await timers.advance(7000);
    expect(st.s.runtime.telegram.queued()).toBe(0);

    // 403 (the person blocked the bot) is final: dropped, the queue moves on
    await timers.advance(1000);
    tg.sendFailures.push({ status: 403 });
    await assign(st, tom.person_id, "Five");
    expect(st.s.runtime.telegram.queued()).toBe(0);
    expect(timers.delays()).toEqual([]);
    expect(tg.sent().filter((m) => String(m.text).includes("Five"))).toHaveLength(1);
  });

  it("review2 N4: a message still retrying when the recipient loses their last site is dropped at the retry, not sent (contracts §127.1)", async () => {
    const st = await stand();
    const { s, tg, timers, admin, tom } = st;
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    await connect(st, tom, 42);
    await timers.advance(1000);
    const base = tg.sent().length;
    // the first attempt fails (a 500): the message waits 2 s
    tg.sendFailures.push({ status: 500 });
    await assign(st, tom.person_id, "Retry me");
    // (`sent()` lists the attempts, the failed one included)
    const attempted = tg.sent().length;
    expect(attempted).toBe(base + 1);
    expect(s.runtime.telegram.queued()).toBe(1);
    expect(timers.delays()).toEqual([2000]);
    // meanwhile the administrator takes Tom off his only site
    const row = [...s.runtime.authority.store.scan("membership")].find(
      (m) => m.cls === "editable" && m.fields.person_id === tom.person_id && !m.fields.deleted_at,
    )?.entity_id as string;
    await admin.node.localWrite({
      entity: "membership",
      entity_id: row,
      kind: "delete",
      payload: {},
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    // the retry finds nobody to tell: dropped, nothing sent, the queue is empty and idle
    await timers.advance(2000);
    expect(tg.sent()).toHaveLength(attempted);
    expect(s.runtime.telegram.queued()).toBe(0);
    expect(timers.delays()).toEqual([]);
    expect(s.logs.some((l) => /telegram: message dropped/.test(l))).toBe(true);
  });

  it("the default fetch of a test server never reaches the network", async () => {
    const s = await createTestServer();
    servers.push(s);
    const admin = await phone(s, FIRST_INVITE);
    const res = await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    expect(res.status).toBe(502);
  });
});

describe("the address in the links (contracts §32)", () => {
  it("the org's address for links wins at once, without a restart; clearing it goes back", async () => {
    const st = await stand();
    const { s, tg, admin, tom } = st;
    await send(admin, "/api/admin/telegram", "POST", { token: TOKEN });
    await connect(st, tom, 5550009);
    expect(s.runtime.linkUrl()).toBe("https://192.168.1.10:8420");
    const first = await assign(st, tom.person_id, "Belt");
    expect(tg.sent().at(-1)?.text).toBe(
      `WO-1 assigned to you: Belt https://192.168.1.10:8420/work-orders/${first}`,
    );

    const org = [...s.runtime.authority.store.editable.values()].find((e) => e.entity === "org");
    const setLink = async (settings: Record<string, unknown>) => {
      s.clock.advance(1000);
      await admin.node.localWrite({
        entity: "org",
        entity_id: org?.entity_id ?? "",
        kind: "update",
        payload: { settings },
      });
      const res = await admin.sync();
      expect(res.push?.rejected ?? []).toEqual([]);
    };
    await setLink({ link_url: "https://cmms.plant.example:8434", anonymous_reports: false });
    expect(s.runtime.linkUrl()).toBe("https://cmms.plant.example:8434");
    const second = await assign(st, tom.person_id, "Chain");
    expect(tg.sent().at(-1)?.text).toBe(
      `WO-2 assigned to you: Chain https://cmms.plant.example:8434/work-orders/${second}`,
    );
    await setLink({ anonymous_reports: false });
    expect(s.runtime.linkUrl()).toBe("https://192.168.1.10:8420");
  });
});
