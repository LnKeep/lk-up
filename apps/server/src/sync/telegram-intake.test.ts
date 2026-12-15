// Contracts §159: what a linked chat writes to the bot, against the fake api.telegram.org of §25
// (`telegram-testkit.ts`; no test reaches the real one). This file is the end-to-end test of the
// task: the server cannot be pointed at a fake Telegram from outside. Each flow is run through
// `getUpdates` and read back from the authority, the audit and the change log; the refusals are
// the other half.

import { type Role, ulid } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import {
  COMMENT_MAX,
  cleanText,
  codeWords,
  isDoneWord,
  parseTap,
  plainValue,
  recordLinkOf,
  splitTitle,
  TITLE_MAX,
  tapData,
  withoutWords,
} from "./telegram-input.ts";
import type { FakeMessage } from "./telegram-testkit.ts";
import { assign, connect, phone, send, servers, stand, TOKEN } from "./telegram-testkit.ts";
import { inviteFor, type TestClient } from "./testkit.ts";

afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

type Stand = Awaited<ReturnType<typeof stand>>;

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);
const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\n");
const BASE = "https://192.168.1.10:8420";

interface Plant extends Stand {
  press: string;
  lathe: string;
  /** A machine of another site. */
  mill: string;
  siteB: string;
  pressCode: string;
  tomChat: number;
  miaChat: number;
}

const editable = (s: Stand["s"], entity: string) =>
  [...s.runtime.authority.store.scan(entity)].flatMap((st) => (st.cls === "editable" ? [st] : []));
const rows = (s: Stand["s"], entity: string) =>
  [...s.runtime.authority.store.scan(entity)].flatMap((st) => (st.cls === "row" ? [st] : []));

async function seed(s: Stand["s"], writes: Parameters<Stand["s"]["runtime"]["instanceOps"]>[0]) {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
}

/** A plant with the bot on, two machines in the main site, one in another, Tom and Mia linked. */
async function plant(): Promise<Plant> {
  const st = await stand();
  const { s, admin, tom, manager, site } = st;
  expect((await send(admin, "/api/admin/telegram", "POST", { token: TOKEN })).status).toBe(200);
  const now = s.clock.now();
  const org = editable(s, "org")[0]?.entity_id ?? "";
  const siteB = ulid(now);
  const machine = (id: string, siteId: string, code: string, name: string) => ({
    entity: "asset",
    entity_id: id,
    kind: "create" as const,
    payload: { site_id: siteId, name, code, kind: "machine", created_at: now, updated_at: now },
  });
  const press = ulid(now + 1);
  const lathe = ulid(now + 2);
  const mill = ulid(now + 3);
  await seed(s, [
    {
      entity: "site",
      entity_id: siteB,
      kind: "create",
      payload: {
        org_id: org,
        name: "Plant B",
        timezone: "UTC",
        locale: "en-US",
        currency: "USD",
        created_at: now,
        updated_at: now,
      },
    },
    machine(press, site, "A-0042", "Press 3"),
    machine(lathe, site, "A-0043", "Lathe 1"),
    machine(mill, siteB, "B-0001", "Mill B"),
  ]);
  await manager.sync();
  await tom.sync();
  const tomChat = 5550001;
  const miaChat = 5550002;
  await connect(st, tom, tomChat);
  await connect(st, manager, miaChat);
  st.tg.calls.length = 0;
  const pressCode = "A-0042";
  return { ...st, press, lathe, mill, siteB, pressCode, tomChat, miaChat };
}

/**
 * The user writes in `chat`; returns what the bot sent back to that chat for it. A second goes
 * out only after the second's wait, so the clock is moved first.
 */
async function hear(st: Stand, chat: number, msg: FakeMessage) {
  await st.timers.advance(1000);
  const before = st.tg.sent().length;
  st.tg.message(chat, msg);
  await st.s.runtime.telegram.pollOnce();
  await st.s.runtime.telegram.idle();
  return st.tg
    .sent()
    .slice(before)
    .filter((m) => m.chat_id === String(chat));
}

/** The text of the only reply. */
const only = (replies: Array<Record<string, unknown>>): string => {
  expect(replies).toHaveLength(1);
  return String(replies[0]?.text);
};

const events = async (admin: TestClient, what: string): Promise<AuditEvent[]> => {
  const res = (await (await admin.fetch("/api/admin/audit?limit=1000")).json()) as {
    events: AuditEvent[];
  };
  return res.events.filter((e) => e.what === what);
};

const lastRequest = (s: Stand["s"]) => editable(s, "request").at(-1);

async function person(st: Stand, name: string, role: Role, chat: number, locale = "en") {
  const invite = await inviteFor(st.admin, name, role, st.site);
  const client = await phone(st.s, invite.code);
  await connect(st, client, chat, locale);
  return client;
}

describe("a request from a code and text", () => {
  it("is the person's own request on the machine, answered with its number and link", async () => {
    const st = await plant();
    const { s, tom, admin } = st;
    const text = only(await hear(st, st.tomChat, { text: "A-0042 the belt is slipping badly" }));
    const request = lastRequest(s);
    expect(request?.fields).toMatchObject({
      site_id: st.site,
      asset_id: st.press,
      title: "the belt is slipping badly",
      priority: "medium",
      status: "new",
      reporter_id: tom.person_id,
    });
    expect(text).toBe(
      `Request ${request?.fields.number} created for A-0042 Press 3. ${BASE}/requests/${request?.entity_id}`,
    );
    // the change log says where it came from; the audit says who and how
    const line = s.runtime.db.get<{ node_kind: string; actor_id: string }>(
      "SELECT node_kind, actor_id FROM change_log WHERE entity = 'request' AND entity_id = $id",
      { id: request?.entity_id ?? "" },
    );
    expect(line).toEqual({ node_kind: "telegram", actor_id: tom.person_id });
    const audit = await events(admin, "telegram_intake");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      who: tom.person_id,
      node: s.runtime.signerNodeId,
      detail: {
        via: "telegram",
        action: "request",
        entity: "request",
        entity_id: request?.entity_id,
      },
    });
    expect(JSON.stringify(audit)).not.toContain(String(st.tomChat));
  });

  it("takes the title from the first line and the rest as the description; a lone code needs more", async () => {
    const st = await plant();
    only(
      await hear(st, st.tomChat, {
        text: "a-0042: knocks on every stroke\nstarted after the die change",
      }),
    );
    expect(lastRequest(st.s)?.fields).toMatchObject({
      asset_id: st.press,
      title: "knocks on every stroke",
      description: "started after the die change",
    });
    const before = editable(st.s, "request").length;
    expect(only(await hear(st, st.tomChat, { text: "A-0043" }))).toBe(
      "What is wrong with A-0043 Lathe 1? Send its code again with a few words or a photo.",
    );
    expect(editable(st.s, "request")).toHaveLength(before);
  });

  it("is answered in the person's language, in plain text, without echoing what they wrote", async () => {
    const st = await plant();
    const nina = await person(st, "Nina Tech", "technician", 5550003, "es");
    st.tg.calls.length = 0;
    const text = only(
      await hear(st, 5550003, {
        text: "A-0042 <b>la banda</b> [clic](http://evil.example) patina",
      }),
    );
    const request = lastRequest(st.s);
    expect(request?.fields.reporter_id).toBe(nina.person_id);
    expect(text).toBe(
      `Solicitud ${request?.fields.number} creada para A-0042 Press 3. ${BASE}/requests/${request?.entity_id}`,
    );
    expect(text).not.toContain("evil");
    expect(st.tg.sent().every((m) => !("parse_mode" in m))).toBe(true);
  });
});

describe("a photo", () => {
  it("is downloaded, checked by its bytes, filed as the person's blob and linked to the request", async () => {
    const st = await plant();
    const { s, tom } = st;
    st.tg.file("p-small", PNG.slice(0, 12));
    st.tg.file("p-big", PNG);
    const text = only(
      await hear(st, st.tomChat, {
        caption: "A-0042 oil on the floor",
        photo: ["p-small", "p-big"],
      }),
    );
    const request = lastRequest(s);
    expect(text).toContain(`Request ${request?.fields.number} created for A-0042 Press 3.`);
    // the biggest size was asked for, and only that one
    expect(st.tg.calls.filter((c) => c.method === "getFile").map((c) => c.body.file_id)).toEqual([
      "p-big",
    ]);
    const link = rows(s, "attachment_link").at(-1);
    expect(link?.fields).toMatchObject({
      entity: "request",
      entity_id: request?.entity_id,
      kind: "photo",
    });
    const sha = String(link?.fields.blob_sha);
    expect(s.runtime.blobs.has(sha)).toBe(true);
    expect(
      s.runtime.db.get("SELECT mime, created_by, size FROM blobs WHERE sha256 = $sha", { sha }),
    ).toEqual({ mime: "image/png", created_by: tom.person_id, size: PNG.length });
    // and the person can open it like any photo of theirs
    const opened = await tom.fetch(`/blobs/${sha}`);
    expect(opened.status).toBe(200);
    expect(new Uint8Array(await opened.arrayBuffer())).toEqual(PNG);
  });

  it("alone is enough for a request (the title says where it came from); a document that is an image counts", async () => {
    const st = await plant();
    st.tg.file("p1", PNG);
    st.tg.file("d1", PNG);
    await hear(st, st.tomChat, { caption: "A-0042", photo: ["p1"] });
    expect(lastRequest(st.s)?.fields.title).toBe("Problem reported from Telegram");
    await hear(st, st.tomChat, { caption: "A-0043 cracked", document: { file_id: "d1" } });
    expect(lastRequest(st.s)?.fields).toMatchObject({ asset_id: st.lathe, title: "cracked" });
    expect(rows(st.s, "attachment_link")).toHaveLength(2);
  });

  it("is refused whole when it is too big, not an image, or cannot be fetched: no request, no blob", async () => {
    const st = await plant();
    const { s } = st;
    const requests = editable(s, "request").length;
    const blobs = () => s.runtime.db.all("SELECT sha256 FROM blobs").length;
    const before = blobs();

    st.tg.file("huge", PNG, 30 * 1024 * 1024);
    expect(only(await hear(st, st.tomChat, { caption: "A-0042 x", photo: ["huge"] }))).toBe(
      "That file is larger than 20 MB. Send a smaller photo.",
    );
    // a file that lies about its size is stopped while it is read
    const lie = new Uint8Array(21 * 1024 * 1024);
    lie.set(PNG);
    st.tg.file("lie", lie, 100);
    expect(only(await hear(st, st.tomChat, { caption: "A-0042 x", photo: ["lie"] }))).toContain(
      "larger than 20 MB",
    );
    // a PDF sent as a photo (or labelled as an image) is not one: the bytes decide
    st.tg.file("pdf", PDF);
    expect(
      only(
        await hear(st, st.tomChat, {
          caption: "A-0042 x",
          document: { file_id: "pdf", mime_type: "image/jpeg", file_name: "photo.jpg" },
        }),
      ),
    ).toBe("I can attach photos only (JPEG, PNG, WebP, HEIC).");
    // Telegram has no such file
    expect(only(await hear(st, st.tomChat, { caption: "A-0042 x", photo: ["nope"] }))).toBe(
      "I could not get the photo from Telegram. Try again.",
    );

    expect(editable(s, "request")).toHaveLength(requests);
    expect(blobs()).toBe(before);
    expect(rows(s, "attachment_link")).toHaveLength(0);
    const refused = await events(st.admin, "telegram_intake_refused");
    expect(refused.map((e) => e.detail?.reason)).toEqual([
      "photo_failed",
      "wrong_type",
      "too_large",
      "too_large",
    ]);
  });
});

describe("a reply to a notification", () => {
  it("to a work order is a comment on it (with a photo, the photo goes on the order); done finishes it", async () => {
    const st = await plant();
    const { s, tg, tom } = st;
    const wo = await assign(st, tom.person_id, "Pump leaking");
    const notice = String(tg.sent().at(-1)?.text);
    expect(notice).toBe(`WO-1 assigned to you: Pump leaking ${BASE}/work-orders/${wo}`);

    expect(
      only(
        await hear(st, st.tomChat, {
          text: "Seal is worn, ordered a new one",
          replyTo: { text: notice },
        }),
      ),
    ).toBe(`Comment added to WO-1. ${BASE}/work-orders/${wo}`);
    expect(rows(s, "comment").at(-1)?.fields).toMatchObject({
      entity: "work_order",
      entity_id: wo,
      body: "Seal is worn, ordered a new one",
      by: tom.person_id,
    });
    const line = s.runtime.db.get<{ node_kind: string }>(
      "SELECT node_kind FROM change_log WHERE entity = 'comment'",
    );
    expect(line?.node_kind).toBe("telegram");

    st.tg.file("seal", PNG);
    await hear(st, st.tomChat, { photo: ["seal"], replyTo: { text: notice } });
    expect(tg.sent().at(-1)?.text).toBe(`Photo added to WO-1. ${BASE}/work-orders/${wo}`);
    expect(rows(s, "attachment_link").at(-1)?.fields).toMatchObject({
      entity: "work_order",
      entity_id: wo,
      kind: "photo",
    });

    // "done" on an order that was not started: started, then done, both in its history
    expect(only(await hear(st, st.tomChat, { text: "✅", replyTo: { text: notice } }))).toBe(
      `WO-1 is marked as done. ${BASE}/work-orders/${wo}`,
    );
    const done = s.runtime.authority.store.get("work_order", wo);
    expect(done?.cls === "editable" && done.fields).toMatchObject({
      status: "done",
      closed_by: tom.person_id,
    });
    expect(
      rows(s, "wo_status_transition")
        .filter((t) => t.fields.work_order_id === wo)
        .map((t) => [t.fields.from_status, t.fields.to_status]),
    ).toEqual([
      ["open", "in_progress"],
      ["in_progress", "done"],
    ]);
    // a second one says it is done already and changes nothing
    expect(only(await hear(st, st.tomChat, { text: "done", replyTo: { text: notice } }))).toBe(
      "WO-1 is already done.",
    );
    expect(rows(s, "wo_status_transition")).toHaveLength(2);
    const audit = await events(st.admin, "telegram_intake");
    // newest first
    expect(audit.map((e) => e.detail?.action)).toEqual(["done", "photo", "comment"]);
  });

  it("with the words of Spanish, and for a work order already started, is one step", async () => {
    const st = await plant();
    const nina = await person(st, "Nina Tech", "technician", 5550003, "es");
    st.tg.calls.length = 0;
    const wo = await assign(st, nina.person_id, "Banda rota");
    // started in the app first
    await nina.node.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "in_progress" },
    });
    await nina.sync();
    const notice = String(st.tg.sent().at(-1)?.text);
    expect(notice).toContain(`/work-orders/${wo}`);
    expect(only(await hear(st, 5550003, { text: "¡Listo!", replyTo: { text: notice } }))).toBe(
      `WO-1 quedó terminada. ${BASE}/work-orders/${wo}`,
    );
    expect(rows(st.s, "wo_status_transition").map((t) => t.fields.to_status)).toEqual(["done"]);
  });

  it("to a machine is a request on it; to a request is a comment on it", async () => {
    const st = await plant();
    const { s, tom } = st;
    const notice = `Warranty of Press 3 ends soon ${BASE}/assets/${st.press}`;
    const text = only(
      await hear(st, st.tomChat, { text: "Squeaks when it starts", replyTo: { text: notice } }),
    );
    const request = lastRequest(s);
    expect(request?.fields).toMatchObject({
      asset_id: st.press,
      title: "Squeaks when it starts",
      reporter_id: tom.person_id,
    });
    expect(text).toContain("created for A-0042 Press 3.");
    expect(only(await hear(st, st.tomChat, { text: "It is louder now", replyTo: { text } }))).toBe(
      `Comment added to ${request?.fields.number}. ${BASE}/requests/${request?.entity_id}`,
    );
    expect(rows(s, "comment").at(-1)?.fields).toMatchObject({
      entity: "request",
      entity_id: request?.entity_id,
      body: "It is louder now",
    });
  });

  it("counts only when the bot wrote the message it answers, and only for a record the person can read", async () => {
    const st = await plant();
    const { s, tom, manager } = st;
    const wo = await assign(st, manager.person_id, "Mia's order");
    const link = `${BASE}/work-orders/${wo}`;
    // Tom quoting his own message with a link in it proves nothing: it is an ordinary message
    expect(
      only(await hear(st, st.tomChat, { text: "done", replyTo: { text: link, fromBot: false } })),
    ).toBe('To finish a work order, reply "done" to its message.');
    expect(
      only(await hear(st, st.tomChat, { text: "hello", replyTo: { text: link, fromBot: false } })),
    ).toBe("Which machine is this about? Send its code, for example A-0042.");
    expect(rows(s, "comment")).toHaveLength(0);
    // the bot's own notice: a technician reads every order of the site and may comment on it …
    expect(
      only(await hear(st, st.tomChat, { text: "I can take it", replyTo: { text: link } })),
    ).toBe(`Comment added to WO-1. ${link}`);
    expect(rows(s, "comment")).toHaveLength(1);
    // … an operator reads only what is assigned to her, so for her the order is not there
    const olga = await person(st, "Olga Operator", "operator", 5550004);
    expect(only(await hear(st, 5550004, { text: "hello", replyTo: { text: link } }))).toBe(
      "I cannot find that record any more.",
    );
    expect(rows(s, "comment")).toHaveLength(1);
    expect(olga.person_id).not.toBe(tom.person_id);
  });
});

describe("done", () => {
  it("is for the assignee only, and the matrix still decides", async () => {
    const st = await plant();
    const { s, tom, manager } = st;
    const wo = await assign(st, tom.person_id, "Pump leaking");
    const notice = `WO-1 assigned to you: Pump leaking ${BASE}/work-orders/${wo}`;
    // Mia can read the order and is a manager, but it is not hers
    expect(only(await hear(st, st.miaChat, { text: "done", replyTo: { text: notice } }))).toBe(
      "WO-1 is not assigned to you, so I cannot mark it as done.",
    );
    expect(s.runtime.authority.store.get("work_order", wo)).toMatchObject({
      fields: { status: "open" },
    });
    // an operator assigned to it: allowed exactly as far as the matrix lets an operator move it
    const olga = await person(st, "Olga Operator", "operator", 5550004);
    st.tg.calls.length = 0;
    const own = await assign(st, olga.person_id, "Sweep the aisle");
    const olgaNotice = `WO-2 assigned to you: Sweep the aisle ${BASE}/work-orders/${own}`;
    // the same two steps from her own phone decide whether the bot may
    const allowed = await olga.node.localWrite({
      entity: "work_order",
      entity_id: own,
      kind: "update",
      payload: { status: "in_progress" },
    });
    expect(allowed.kind).toBe("update");
    await olga.sync();
    expect(only(await hear(st, 5550004, { text: "done", replyTo: { text: olgaNotice } }))).toBe(
      `WO-2 is marked as done. ${BASE}/work-orders/${own}`,
    );
    // and she cannot comment on or finish the order that is Tom's: she cannot even read it
    expect(only(await hear(st, 5550004, { text: "done", replyTo: { text: notice } }))).toBe(
      "I cannot find that record any more.",
    );
    expect(manager.person_id).toBeDefined();
    const refused = await events(st.admin, "telegram_intake_refused");
    // newest first
    expect(refused.map((e) => e.detail?.reason)).toEqual(["record_gone", "not_assigned"]);
  });
});

describe("which machine?", () => {
  it("asks with the person's last machines, makes the request on the one tapped, and ignores a second tap", async () => {
    const st = await plant();
    const { s, tom } = st;
    // Tom's history: a request on the press, then an order on the lathe
    await hear(st, st.tomChat, { text: "A-0042 first" });
    await assign(st, tom.person_id, "Lathe job");
    const wo = editable(s, "work_order").at(-1);
    await st.manager.node.localWrite({
      entity: "work_order",
      entity_id: wo?.entity_id ?? "",
      kind: "update",
      payload: { asset_id: st.lathe },
    });
    await st.manager.sync();
    const before = editable(s, "request").length;

    await st.timers.advance(1000);
    st.tg.message(st.tomChat, { text: "The lights flicker" });
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    const ask = st.tg.sent().at(-1) as {
      text: string;
      reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    };
    expect(ask.text).toBe(
      "Which machine is this about? Tap one below, or send its code, for example A-0042.",
    );
    const buttons = ask.reply_markup.inline_keyboard.flat();
    expect(buttons.map((b) => b.text)).toEqual(["A-0043 Lathe 1", "A-0042 Press 3"]);
    expect(buttons.every((b) => new TextEncoder().encode(b.callback_data).length <= 64)).toBe(true);
    expect(editable(s, "request")).toHaveLength(before);

    // a tap from another chat, or with a wrong key, creates nothing
    const lathe = buttons[0]?.callback_data ?? "";
    expect(parseTap(lathe)?.assetId).toBe(st.lathe);
    await st.timers.advance(1000);
    st.tg.tap(st.miaChat, lathe);
    st.tg.tap(st.tomChat, tapData("zzzzzz", st.lathe));
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    expect(editable(s, "request")).toHaveLength(before);
    expect(st.tg.calls.filter((c) => c.method === "answerCallbackQuery")).toHaveLength(2);

    await st.timers.advance(1000);
    st.tg.tap(st.tomChat, lathe);
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    const request = lastRequest(s);
    expect(request?.fields).toMatchObject({
      asset_id: st.lathe,
      title: "The lights flicker",
      reporter_id: tom.person_id,
    });
    expect(editable(s, "request")).toHaveLength(before + 1);
    const sentBefore = st.tg.sent().length;
    st.tg.tap(st.tomChat, lathe);
    await s.runtime.telegram.pollOnce();
    await s.runtime.telegram.idle();
    await st.timers.advance(1000);
    expect(editable(s, "request")).toHaveLength(before + 1);
    expect(st.tg.sent()).toHaveLength(sentBefore);
  });

  it("asks for a code when the person has no machines yet, and a bare code answers it (photo kept)", async () => {
    const st = await plant();
    st.tg.file("ph", PNG);
    expect(
      only(await hear(st, st.miaChat, { caption: "Smoke from the motor", photo: ["ph"] })),
    ).toBe("Which machine is this about? Send its code, for example A-0042.");
    expect(st.tg.sent().at(-1)).not.toHaveProperty("reply_markup");
    expect(st.tg.calls.some((c) => c.method === "getFile")).toBe(false);
    const text = only(await hear(st, st.miaChat, { text: "a-0043" }));
    expect(lastRequest(st.s)?.fields).toMatchObject({
      asset_id: st.lathe,
      title: "Smoke from the motor",
    });
    expect(text).toContain("created for A-0043 Lathe 1.");
    expect(rows(st.s, "attachment_link")).toHaveLength(1);
  });

  it("offers every readable machine that has the code, one button each", async () => {
    const st = await plant();
    const now = st.s.clock.now();
    // the same code in the other site, and a technician who works at both
    const pressB = ulid(now + 9);
    await seed(st.s, [
      {
        entity: "asset",
        entity_id: pressB,
        kind: "create",
        payload: {
          site_id: st.siteB,
          name: "Press B",
          code: "A-0042",
          kind: "machine",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    const nina = await person(st, "Nina Tech", "technician", 5550003);
    await seed(st.s, [
      {
        entity: "membership",
        entity_id: ulid(now + 10),
        kind: "create",
        payload: {
          person_id: nina.person_id,
          site_id: st.siteB,
          role: "technician",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    // Tom sees one site only: the code is his press, no question
    expect(only(await hear(st, st.tomChat, { text: "A-0042 jammed" }))).toContain(
      "created for A-0042 Press 3",
    );
    // Nina sees both
    await hear(st, 5550003, { text: "A-0042 jammed" });
    const ask = st.tg.sent().at(-1) as {
      reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    };
    const buttons = ask.reply_markup.inline_keyboard.flat();
    expect(buttons.map((b) => b.text).sort()).toEqual(["A-0042 Press 3", "A-0042 Press B"]);
    const b = buttons.find((x) => x.text === "A-0042 Press B");
    await st.timers.advance(1000);
    st.tg.tap(5550003, b?.callback_data ?? "");
    await st.s.runtime.telegram.pollOnce();
    await st.s.runtime.telegram.idle();
    expect(lastRequest(st.s)?.fields).toMatchObject({
      asset_id: pressB,
      site_id: st.siteB,
      title: "jammed",
      reporter_id: nina.person_id,
    });
  });
});

describe("what is refused", () => {
  it("a chat that is not linked, one line a minute, nothing written", async () => {
    const st = await plant();
    const requests = editable(st.s, "request").length;
    expect(only(await hear(st, 777, { text: "A-0042 broken", language_code: "es" }))).toBe(
      "Este chat no está vinculado a una cuenta de LineKeeper Up. En LineKeeper Up abra Configuración → Mis notificaciones → Conectar Telegram.",
    );
    expect(await hear(st, 777, { text: "A-0042 broken" })).toEqual([]);
    expect(await hear(st, 777, { text: "/help" })).toEqual([]);
    await st.timers.advance(60_000);
    expect(only(await hear(st, 777, { text: "hello" }))).toContain("This chat is not linked");
    expect(editable(st.s, "request")).toHaveLength(requests);
  });

  it("a group chat is ignored whoever wrote and however it is linked", async () => {
    const st = await plant();
    const requests = editable(st.s, "request").length;
    // a group link from before §162 (/start used to bind any chat) still gets nothing from the intake
    st.s.runtime.db.run(
      "INSERT INTO telegram_link (person_id, chat_id, linked_at, locale) VALUES ($p, '-100500', 1, 'en') ON CONFLICT(person_id) DO UPDATE SET chat_id = '-100500'",
      { p: st.manager.person_id },
    );
    expect(await hear(st, -100500, { type: "group", text: "A-0042 broken" })).toEqual([]);
    expect(await hear(st, -100500, { type: "supergroup", text: "/help" })).toEqual([]);
    expect(await hear(st, st.tomChat, { type: "group", text: "A-0042 broken" })).toEqual([]);
    expect(editable(st.s, "request")).toHaveLength(requests);
  });

  it("a chat linked to two people cannot tell who writes", async () => {
    const st = await plant();
    const requests = editable(st.s, "request").length;
    st.s.runtime.db.run(
      "INSERT INTO telegram_link (person_id, chat_id, linked_at, locale) VALUES ($p, $c, 1, 'en') ON CONFLICT(person_id) DO UPDATE SET chat_id = $c",
      { p: st.manager.person_id, c: String(st.tomChat) },
    );
    expect(only(await hear(st, st.tomChat, { text: "A-0042 broken" }))).toContain(
      "linked to more than one LineKeeper Up account",
    );
    expect(editable(st.s, "request")).toHaveLength(requests);
    // and the signer may not act for either through the chat any more than before: no write happened
    expect(await events(st.admin, "telegram_intake")).toEqual([]);
  });

  it("a viewer writes nothing; an operator reports as themselves", async () => {
    const st = await plant();
    const requests = editable(st.s, "request").length;
    const vera = await person(st, "Vera Viewer", "viewer", 5550005);
    st.tg.calls.length = 0;
    st.tg.file("vp", PNG);
    expect(only(await hear(st, 5550005, { caption: "A-0042 broken", photo: ["vp"] }))).toBe(
      "Your role in LineKeeper Up does not allow this.",
    );
    // refused before a byte was fetched
    expect(st.tg.calls.some((c) => c.method === "getFile" || c.method === "download")).toBe(false);
    expect(editable(st.s, "request")).toHaveLength(requests);
    const refused = await events(st.admin, "telegram_intake_refused");
    expect(refused.map((e) => [e.who, e.detail?.reason])).toEqual([
      [vera.person_id, "not_allowed"],
    ]);

    const olga = await person(st, "Olga Operator", "operator", 5550004);
    expect(only(await hear(st, 5550004, { text: "A-0042 jammed" }))).toContain(
      "created for A-0042",
    );
    expect(lastRequest(st.s)?.fields.reporter_id).toBe(olga.person_id);
  });

  it("a person with no membership any more is told so, and the signer cannot act for them", async () => {
    const st = await plant();
    const { s, tom } = st;
    const requests = editable(s, "request").length;
    const membership = editable(s, "membership").find((m) => m.fields.person_id === tom.person_id);
    await seed(s, [
      {
        entity: "membership",
        entity_id: membership?.entity_id ?? "",
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    expect(only(await hear(st, st.tomChat, { text: "A-0042 broken" }))).toBe(
      "Your LineKeeper Up account has no access any more. Ask an administrator.",
    );
    expect(editable(s, "request")).toHaveLength(requests);
    // the hook: only a person with a link, only on the signer node, never the system actor
    const signer = s.runtime.signerNodeId ?? "";
    const intake = s.runtime.telegramIntake;
    expect(intake.actorFor(signer, tom.person_id)).toBe("telegram_inactive");
    expect(intake.actorFor(signer, st.manager.person_id)).toMatchObject({
      actor_id: st.manager.person_id,
    });
    expect(intake.actorFor(signer, st.admin.person_id)).toBeUndefined();
    expect(intake.actorFor(signer, "system")).toBeUndefined();
    expect(intake.actorFor(s.runtime.nodeId, st.manager.person_id)).toBeUndefined();
    // a signer-signed write for a person who linked no chat is refused by the authority
    const stranger = await s.runtime.signerOps(st.admin.person_id, [
      {
        entity: "comment",
        entity_id: ulid(s.clock.now()),
        kind: "append",
        payload: { entity: "asset", entity_id: st.press, body: "no chat" },
      },
    ]);
    expect(stranger.rejected).toHaveLength(1);
    expect(rows(s, "comment")).toHaveLength(0);
  });

  it("a machine of another site, an unknown code or none at all is not a request", async () => {
    const st = await plant();
    const requests = editable(st.s, "request").length;
    expect(only(await hear(st, st.tomChat, { text: "B-0001 broken" }))).toBe(
      "I cannot find a machine with the code B-0001 that you can see.",
    );
    expect(only(await hear(st, st.tomChat, { text: "see A-0099, it smokes" }))).toBe(
      "I cannot find a machine with the code A-0099 that you can see.",
    );
    expect(editable(st.s, "request")).toHaveLength(requests);
    const refused = await events(st.admin, "telegram_intake_refused");
    expect(refused.map((e) => e.detail?.reason)).toEqual(["no_machine", "no_machine"]);
    // a sticker or a voice message is not text and not a photo
    expect(only(await hear(st, st.tomChat, {}))).toBe("I can read text and photos only.");
  });

  it("talks too much: 20 a minute, then one warning and silence", async () => {
    const st = await plant();
    const spoken = [] as number[];
    for (let i = 0; i < 23; i++) {
      st.s.clock.advance(1000);
      const before = st.tg.sent().length;
      st.tg.message(st.tomChat, { text: `hello ${i}` });
      await st.s.runtime.telegram.pollOnce();
      await st.timers.advance(0);
      spoken.push(st.tg.sent().length - before);
    }
    const slow = st.tg.sent().filter((m) => String(m.text).startsWith("Too many messages"));
    expect(slow).toHaveLength(1);
    expect(spoken.slice(20).reduce((a, b) => a + b, 0)).toBe(1);
  });
});

describe("the same update twice", () => {
  it("makes one request, also after a restart or a new token reset the offset", async () => {
    const st = await plant();
    const { s, tg } = st;
    st.tg.file("p", PNG);
    await hear(st, st.tomChat, { caption: "A-0042 once", photo: ["p"] });
    const sent = tg.sent().length;
    expect(editable(s, "request")).toHaveLength(1);

    // the token is set again: the offset is 0 and Telegram gives every update back
    await s.runtime.telegram.setToken(TOKEN);
    expect(await s.runtime.telegram.pollOnce()).toBeGreaterThan(0);
    await s.runtime.telegram.idle();
    expect(editable(s, "request")).toHaveLength(1);
    expect(rows(s, "attachment_link")).toHaveLength(1);

    // and a restart: a new process, the authority read back from its log
    const again = await s.reopen();
    servers.push(again);
    await again.runtime.telegram.start();
    expect(await again.runtime.telegram.pollOnce()).toBeGreaterThan(0);
    await again.runtime.telegram.idle();
    expect(editable(again, "request")).toHaveLength(1);
    expect(rows(again, "attachment_link")).toHaveLength(1);
    // nothing was said a second time about the request
    expect(
      tg
        .sent()
        .slice(sent)
        .filter((m) => String(m.text).includes("created for")),
    ).toEqual([]);
  });
});

describe("help", () => {
  it("is sent for /help and a bare /start, in the person's language", async () => {
    const st = await plant();
    const nina = await person(st, "Nina Tech", "technician", 5550003, "es");
    expect(nina.person_id).toBeDefined();
    expect(only(await hear(st, st.tomChat, { text: "/help" }))).toContain(
      "Write to me in this chat and I will pass it on to LineKeeper Up in your name.",
    );
    expect(only(await hear(st, st.tomChat, { text: "/start" }))).toContain(
      "A-0042 belt is slipping",
    );
    expect(only(await hear(st, 5550003, { text: "/help@plant_bot" }))).toContain(
      "Escríbame en este chat",
    );
    expect(editable(st.s, "request")).toHaveLength(0);
  });
});

describe("reading what a person types", () => {
  it("cleans control and invisible characters and the line ends", () => {
    expect(cleanText("  bel‮t\u0000 sl​ip\r\n\r\n\r\n\r\nnext\u0007 line  \t\n")).toBe(
      "belt slip\n\nnext line",
    );
    expect(cleanText("a\u0085b\u007Fc")).toBe("abc");
    expect(cleanText(undefined)).toBe("");
    expect(plainValue("Press\n 3\u0000 ".repeat(30), 20)).toHaveLength(20);
  });

  it("knows the words of done and nothing else", () => {
    for (const w of [
      "done",
      "Done.",
      "DONE!",
      "✅",
      "✅️",
      "✔️",
      "listo",
      "¡Listo!",
      "terminada",
      "hecho",
    ]) {
      expect(isDoneWord(w), w).toBe(true);
    }
    for (const w of ["not done", "done with the seal", "", "dona", "ok"]) {
      expect(isDoneWord(w), w).toBe(false);
    }
  });

  it("finds the record in a notification and takes the last link", () => {
    const a = ulid(1);
    const b = ulid(2);
    expect(recordLinkOf(`Assigned WO-1: x ${BASE}/work-orders/${a}`)).toEqual({
      entity: "work_order",
      id: a,
    });
    expect(recordLinkOf(`${BASE}/requests/${a} then ${BASE}/assets/${b}`)).toEqual({
      entity: "asset",
      id: b,
    });
    expect(recordLinkOf(`${BASE}/work-orders/${a}x`)).toBeNull();
    expect(recordLinkOf(`${BASE}/parts/${a}`)).toBeNull();
    expect(recordLinkOf("no link")).toBeNull();
  });

  it("reads codes as words, titles within the caps, and a button's data", () => {
    expect(codeWords("Press A-0042, (b-7). #X-1 a")).toEqual([
      "Press",
      "A-0042",
      "b-7",
      "X-1",
      "a",
    ]);
    expect(withoutWords("A-0042: belt is slipping", new Set(["A-0042"]))).toBe("belt is slipping");
    expect(withoutWords("belt is slipping a-0042.", new Set(["a-0042"]))).toBe("belt is slipping");
    const long = "x".repeat(TITLE_MAX + 30);
    const split = splitTitle(long);
    expect(split.title).toHaveLength(TITLE_MAX);
    expect(split.description).toBe(long);
    expect(splitTitle("one\ntwo\nthree")).toEqual({ title: "one", description: "two\nthree" });
    expect(splitTitle("only")).toEqual({ title: "only", description: null });
    expect(parseTap(tapData("abc123", ulid(5)))?.key).toBe("abc123");
    expect(parseTap("m:abc123:not-an-id")).toBeNull();
    expect(parseTap(undefined)).toBeNull();
    expect(COMMENT_MAX).toBe(2000);
  });
});
