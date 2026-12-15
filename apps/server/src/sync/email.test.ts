// Contracts §42: the email channel against an in-process fake SMTP server on `node:net` (nothing
// ever reaches a real mail server) — the administrator's settings (checked, kept in
// `server_secret`, the password never returned), the test message, delivery of the kinds a
// person switched on (off by default, never without an address), the queue's back-off on a
// failure and the drop after five tries with the error on the administrator's readout. Contracts
// §66.7: the logo inline (multipart/alternative with the same text) only while there is one.

import { createHash } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { Role } from "@lkup/schema";
import { ulid } from "@lkup/schema";
import { ClientNode, generateKeyPair } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import { insertBlobRow } from "./blobs.ts";
import {
  checkSmtpSettings,
  EMAIL_LOGO_MAX_BYTES,
  EMAIL_MAX_ATTEMPTS,
  emailBackoffMs,
  emailHtml,
  isEmailAddress,
  reasonOf,
} from "./email.ts";
import type { EmailAdminView, MyNotificationSettings } from "./notify-routes.ts";
import { siteClock } from "./notify-rules.ts";
import { emailTestMessage } from "./notify-texts.ts";
import { SYSTEM_ACTOR_ID, serverPolicies } from "./policies.ts";
import type { Schedule } from "./telegram.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

/** One message as the fake server received it: the envelope, the decoded headers and body. */
interface Received {
  from: string;
  to: string[];
  auth: { user: string; pass: string } | null;
  headers: Record<string, string>;
  text: string;
  /** The DATA block as received (CRLF line ends, dots unstuffed). */
  raw: string;
}

function decodeHeader(value: string): string {
  return value.replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_, enc: string, data: string) =>
    enc.toLowerCase() === "b"
      ? Buffer.from(data, "base64").toString("utf8")
      : decodeQp(data.replace(/_/g, " ")),
  );
}

function decodeQp(text: string): string {
  const bytes: number[] = [];
  const joined = text.replace(/=\r?\n/g, "");
  for (let i = 0; i < joined.length; i++) {
    const c = joined[i] as string;
    if (c === "=" && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(c.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The headers (unfolded, encoded words decoded) and the decoded text of a DATA block. */
function parseMessage(data: string): { headers: Record<string, string>; text: string } {
  const [head = "", ...rest] = data.split(/\r?\n\r?\n/);
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (m) headers[(m[1] ?? "").toLowerCase()] = decodeHeader(m[2] ?? "");
  }
  let body = rest.join("\n\n");
  const encoding = (headers["content-transfer-encoding"] ?? "").toLowerCase();
  if (encoding === "quoted-printable") body = decodeQp(body);
  else if (encoding === "base64") body = Buffer.from(body, "base64").toString("utf8");
  return { headers, text: body.replace(/\r\n/g, "\n") };
}

/** One leaf of a MIME message: its headers (lower-case names) and the decoded bytes. */
interface MimeLeaf {
  headers: Record<string, string>;
  bytes: Buffer;
  /** The content types of the multiparts it sits in, outermost first. */
  path: string[];
}

function headersOf(head: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r\n[ \t]+/g, " ").split("\r\n")) {
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (m) headers[(m[1] ?? "").toLowerCase()] = m[2] ?? "";
  }
  return headers;
}

/** The leaves of a raw MIME entity, multiparts walked depth-first. */
function mimeLeaves(raw: string, path: string[] = []): MimeLeaf[] {
  const cut = raw.indexOf("\r\n\r\n");
  const headers = headersOf(cut < 0 ? raw : raw.slice(0, cut));
  const body = cut < 0 ? "" : raw.slice(cut + 4);
  const type = headers["content-type"] ?? "text/plain";
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (type.toLowerCase().startsWith("multipart/") && boundary) {
    const kind = type.split(";")[0]?.trim().toLowerCase() ?? "";
    const segments = `\r\n${body}`.split(`\r\n--${boundary}`);
    return segments
      .slice(1)
      .filter((seg) => !seg.startsWith("--"))
      .flatMap((seg) => mimeLeaves(seg.replace(/^[ \t]*\r\n/, ""), [...path, kind]));
  }
  const encoding = (headers["content-transfer-encoding"] ?? "").toLowerCase();
  const bytes =
    encoding === "base64"
      ? Buffer.from(body.replace(/\s+/g, ""), "base64")
      : encoding === "quoted-printable"
        ? Buffer.from(decodeQp(body), "utf8")
        : Buffer.from(body, "utf8");
  return [{ headers, bytes, path }];
}

const leafOf = (leaves: MimeLeaf[], type: string): MimeLeaf | undefined =>
  leaves.find((l) => (l.headers["content-type"] ?? "").toLowerCase().startsWith(type));

/**
 * A fake SMTP server: greets, answers EHLO with AUTH PLAIN LOGIN, takes MAIL / RCPT / DATA and
 * records each message; `failNextData` makes the next N messages fail with a 451 after DATA.
 */
async function fakeSmtp() {
  const received: Received[] = [];
  let failNextData = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let auth: Received["auth"] = null;
    let from = "";
    let to: string[] = [];
    let buffer = "";
    let inData = false;
    let data = "";
    const reply = (line: string) => socket.write(`${line}\r\n`);
    reply("220 fake.smtp ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          // The CRLF before the final "." ends the message's last line: it belongs to the data.
          data = buffer.slice(0, end + 2).replace(/^\.\./gm, ".");
          buffer = buffer.slice(end + 5);
          inData = false;
          if (failNextData > 0) {
            failNextData -= 1;
            reply("451 4.3.0 try again later");
          } else {
            received.push({ from, to, auth, ...parseMessage(data), raw: data });
            reply("250 2.0.0 queued");
          }
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl < 0) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const verb = line.split(" ")[0]?.toUpperCase() ?? "";
        if (verb === "EHLO" || verb === "HELO") {
          reply("250-fake.smtp");
          reply("250-AUTH PLAIN LOGIN");
          reply("250 8BITMIME");
        } else if (verb === "AUTH") {
          const [, method = "", token = ""] = line.split(" ");
          if (method.toUpperCase() === "PLAIN" && token) {
            const [, user = "", pass = ""] = Buffer.from(token, "base64")
              .toString("utf8")
              .split("\0");
            auth = { user, pass };
            reply("235 2.7.0 ok");
          } else reply("504 5.5.4 only PLAIN here");
        } else if (verb === "MAIL") {
          from = /<([^>]*)>/.exec(line)?.[1] ?? "";
          to = [];
          reply("250 2.1.0 ok");
        } else if (verb === "RCPT") {
          to.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
          reply("250 2.1.5 ok");
        } else if (verb === "DATA") {
          inData = true;
          reply("354 go ahead");
        } else if (verb === "QUIT") {
          reply("221 2.0.0 bye");
          socket.end();
        } else if (verb === "RSET" || verb === "NOOP") {
          reply("250 2.0.0 ok");
        } else reply("500 5.5.1 what");
      }
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    received,
    failData(n: number) {
      failNextData = n;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Timers the test runs by hand: `advance` moves the server clock and fires what is due. */
function manualTimers(s: () => TestServer) {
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
      await s().runtime.email.idle();
    },
  };
}

const servers: TestServer[] = [];
const smtps: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const s of servers.splice(0)) s.destroy();
  for (const smtp of smtps.splice(0)) await smtp.close();
});

async function phone(s: TestServer, code: string): Promise<TestClient> {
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

const send = (client: TestClient, path: string, method: string, body?: unknown) =>
  client.fetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

async function stand() {
  const smtp = await fakeSmtp();
  smtps.push(smtp);
  let server: TestServer | undefined;
  const timers = manualTimers(() => {
    if (!server) throw new Error("no server");
    return server;
  });
  const s = await createTestServer({
    emailSchedule: timers.schedule,
    publicUrl: "https://192.168.1.10:8420/",
  });
  server = s;
  servers.push(s);
  const admin = await phone(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const manager = await phone(s, (await inviteFor(admin, "Mia Manager", "manager", site)).code);
  const tomInvite = await inviteFor(admin, "Tom Tech", "technician", site);
  // Tom has an address (the admin sets it); the manager has none.
  const patched = await send(admin, `/api/admin/people/${tomInvite.person_id}`, "PATCH", {
    email: "tom@plant.example",
  });
  expect(patched.status).toBe(204);
  const tom = await phone(s, tomInvite.code);
  const settings = {
    host: "127.0.0.1",
    port: smtp.port,
    security: "none",
    user: "lkup",
    password: "s3cret-pass",
    from_address: "cmms@plant.example",
    from_name: "LineKeeper Up",
  };
  return { s, smtp, timers, admin, manager, tom, site, settings };
}

async function assign(
  st: Awaited<ReturnType<typeof stand>>,
  to: string,
  title = "Pump leaking",
): Promise<string> {
  st.s.clock.advance(1000);
  const op = await st.manager.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: { site_id: st.site, title, status: "open", assignee_id: to },
  });
  await st.manager.sync();
  await st.s.runtime.notifier.idle();
  await st.s.runtime.email.idle();
  return op.entity_id;
}

const adminView = async (admin: TestClient): Promise<EmailAdminView> =>
  (await (await admin.fetch("/api/admin/email")).json()) as EmailAdminView;

describe("the SMTP settings guard", () => {
  it("checks every field, trims, keeps or clears the password", () => {
    const good = {
      host: " mail.plant.example ",
      port: "587",
      security: "starttls",
      user: " lkup ",
      password: "pw",
      from_address: "cmms@plant.example",
      from_name: "  ",
    };
    expect(checkSmtpSettings(good)).toEqual({
      ok: true,
      settings: {
        host: "mail.plant.example",
        port: 587,
        security: "starttls",
        user: "lkup",
        password: "pw",
        from_address: "cmms@plant.example",
        from_name: null,
      },
    });
    // without a password key the stored one stays; null or "" clears it
    const { password: _pw, ...keep } = good;
    const kept = checkSmtpSettings(keep);
    expect(kept.ok && "password" in kept.settings).toBe(false);
    const cleared = checkSmtpSettings({ ...good, password: "" });
    expect(cleared.ok && cleared.settings.password).toBeNull();
    // IPv4 and IPv6 hosts, a numeric port
    expect(checkSmtpSettings({ ...good, host: "10.0.0.5", port: 25 }).ok).toBe(true);
    expect(checkSmtpSettings({ ...good, host: "fd00::25" }).ok).toBe(true);
    const bad = (patch: Record<string, unknown>) => {
      const res = checkSmtpSettings({ ...good, ...patch });
      return res.ok ? "ok" : res.field;
    };
    expect(bad({ host: "" })).toBe("host");
    expect(bad({ host: "mail plant" })).toBe("host");
    expect(bad({ host: "https://mail.plant.example" })).toBe("host");
    expect(bad({ port: 0 })).toBe("port");
    expect(bad({ port: 70_000 })).toBe("port");
    expect(bad({ port: "25a" })).toBe("port");
    expect(bad({ security: "ssl" })).toBe("security");
    expect(bad({ user: "x".repeat(201) })).toBe("user");
    expect(bad({ password: "x".repeat(501) })).toBe("password");
    expect(bad({ from_address: "cmms" })).toBe("from_address");
    expect(bad({ from_address: "Plant <cmms@plant.example>" })).toBe("from_address");
    expect(bad({ from_name: "x".repeat(101) })).toBe("from_name");
    expect(checkSmtpSettings(null)).toEqual({ ok: false, field: "body" });
    expect(checkSmtpSettings([])).toEqual({ ok: false, field: "body" });
    expect(isEmailAddress("tom@plant.example")).toBe(true);
    expect(isEmailAddress("tom@plant")).toBe(false);
    expect(isEmailAddress("")).toBe(false);
  });

  it("backs off 30 s doubling to an hour, and the reason never carries the password", () => {
    expect([1, 2, 3, 4, 5, 8, 20].map(emailBackoffMs)).toEqual([
      30_000, 60_000, 120_000, 240_000, 480_000, 3_600_000, 3_600_000,
    ]);
    expect(EMAIL_MAX_ATTEMPTS).toBe(5);
    const err = Object.assign(new Error("Invalid login: 535 bad pw s3cret-pass"), {
      code: "EAUTH",
      responseCode: 535,
    });
    expect(reasonOf(err, "s3cret-pass")).toBe("EAUTH 535: Invalid login: 535 bad pw <password>");
    expect(reasonOf(new Error("boom"))).toBe("failed: boom");
  });
});

describe("the SMTP settings (Settings → Notifications)", () => {
  it("are checked, kept in server_secret, never return the password, and are audited; admins only", async () => {
    const { s, admin, manager, settings } = await stand();
    expect(s.runtime.email.stateLine()).toBe("off");
    expect((await adminView(admin)).state).toBe("off");
    expect((await send(manager, "/api/admin/email", "PUT", settings)).status).toBe(403);
    expect((await send(manager, "/api/admin/email", "GET")).status).toBe(403);

    const bad = await send(admin, "/api/admin/email", "PUT", { ...settings, port: 0 });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid", detail: "port" });

    const ok = await send(admin, "/api/admin/email", "PUT", settings);
    expect(ok.status).toBe(200);
    const view = (await ok.json()) as EmailAdminView;
    expect(view).toMatchObject({
      state: "ok",
      reason: null,
      host: "127.0.0.1",
      port: settings.port,
      security: "none",
      user: "lkup",
      has_password: true,
      from_address: "cmms@plant.example",
      from_name: "LineKeeper Up",
      last_sent_at: null,
      last_error: null,
      queued: 0,
      dropped: 0,
    });
    expect(JSON.stringify(view)).not.toContain("s3cret");
    expect(s.runtime.email.stateLine()).toBe("ok");
    const rows = s.runtime.db.all<{ name: string; value: string }>(
      "SELECT name, value FROM server_secret WHERE name LIKE 'smtp.%' ORDER BY name",
    );
    expect(rows.map((r) => r.name)).toEqual([
      "smtp.from_address",
      "smtp.from_name",
      "smtp.host",
      "smtp.password",
      "smtp.port",
      "smtp.security",
      "smtp.user",
    ]);

    // a PUT without the password keeps it; an empty one clears it
    const { password: _pw, ...withoutPassword } = settings;
    const kept = (await (
      await send(admin, "/api/admin/email", "PUT", { ...withoutPassword, from_name: "" })
    ).json()) as EmailAdminView;
    expect(kept.has_password).toBe(true);
    expect(kept.from_name).toBeNull();
    const cleared = (await (
      await send(admin, "/api/admin/email", "PUT", { ...settings, password: "" })
    ).json()) as EmailAdminView;
    expect(cleared.has_password).toBe(false);

    const audit = (await (await admin.fetch("/api/admin/audit")).json()) as {
      events: AuditEvent[];
    };
    const set = audit.events.filter((e) => e.what === "email_settings_set");
    expect(set.length).toBe(3);
    expect(set[0]?.detail).toMatchObject({ host: "127.0.0.1", user: "lkup", security: "none" });
    expect(JSON.stringify(audit.events)).not.toContain("s3cret");

    // a restart reads the settings back; DELETE switches the channel off
    const again = await s.reopen();
    servers.push(again);
    expect(again.runtime.email.stateLine()).toBe("ok");
    expect(again.runtime.email.settings()?.host).toBe("127.0.0.1");
    const adminAgain = clientFor(again, admin.node, admin);
    expect((await send(adminAgain, "/api/admin/email", "DELETE")).status).toBe(204);
    expect(again.runtime.email.stateLine()).toBe("off");
    expect(again.runtime.db.get("SELECT * FROM server_secret WHERE name LIKE 'smtp.%'")).toBe(
      undefined,
    );
    const later = (await (await adminAgain.fetch("/api/admin/audit")).json()) as {
      events: AuditEvent[];
    };
    expect(later.events.some((e) => e.what === "email_settings_cleared")).toBe(true);
  });

  it("sends the test message to the administrator's own address, or says what is missing", async () => {
    const { s, smtp, admin, settings } = await stand();
    // off: nothing to test with
    expect((await send(admin, "/api/admin/email/test", "POST")).status).toBe(409);
    await send(admin, "/api/admin/email", "PUT", settings);
    // the seeded admin has no address yet
    const noAddress = await send(admin, "/api/admin/email/test", "POST");
    expect(noAddress.status).toBe(400);
    expect(await noAddress.json()).toEqual({ error: "no_address" });
    await send(admin, `/api/admin/people/${admin.person_id}`, "PATCH", {
      email: "admin@plant.example",
    });

    const sent = await send(admin, "/api/admin/email/test", "POST");
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ sent_to: "admin@plant.example", state: "ok" });
    expect(smtp.received).toHaveLength(1);
    const [m] = smtp.received;
    expect(m?.auth).toEqual({ user: "lkup", pass: "s3cret-pass" });
    expect(m?.from).toBe("cmms@plant.example");
    expect(m?.to).toEqual(["admin@plant.example"]);
    expect(m?.headers.from).toBe("LineKeeper Up <cmms@plant.example>");
    expect(m?.headers.subject).toBe("LineKeeper Up test message");
    expect(m?.text).toContain("Email from your LineKeeper Up server works.");
    expect(m?.text).toContain("\nhttps://192.168.1.10:8420\n");
    expect(m?.text).toContain("Sent by LineKeeper Up.");
    const view = await adminView(admin);
    expect(view.last_sent_at).toBe(s.clock.now());
    expect(view.last_error).toBeNull();
    const audit = (await (await admin.fetch("/api/admin/audit")).json()) as {
      events: AuditEvent[];
    };
    expect(audit.events.find((e) => e.what === "email_test_sent")?.detail).toEqual({
      to: "admin@plant.example",
    });

    // the mail server is gone: the route says so and the readout keeps the error
    await smtp.close();
    smtps.splice(smtps.indexOf(smtp), 1);
    const failed = await send(admin, "/api/admin/email/test", "POST");
    expect(failed.status).toBe(502);
    const body = (await failed.json()) as { error: string; reason: string };
    expect(body.error).toBe("smtp_failed");
    expect(body.reason).toMatch(/ECONNECTION|ECONNREFUSED|ESOCKET/);
    expect(body.reason).not.toContain("s3cret");
    const after = await adminView(admin);
    expect(after.state).toBe("error");
    expect(after.reason).toBe(body.reason);
    expect(s.runtime.email.stateLine()).toBe(`error: ${body.reason}`);
  }, 30_000);
});

describe("delivery (Settings → My notifications)", () => {
  it("mails the kinds a person switched on — off by default, never without an address", async () => {
    const st = await stand();
    const { s, smtp, admin, manager, tom } = st;
    // the channel is off: the page says so, nothing goes out
    let mine = (await (
      await tom.fetch("/api/session/notifications")
    ).json()) as MyNotificationSettings;
    expect(mine.email).toEqual({ state: "off", address: "tom@plant.example" });
    expect(Object.values(mine.email_prefs).every((v) => v === false)).toBe(true);
    await assign(st, tom.person_id, "Before the channel");
    expect(smtp.received).toHaveLength(0);

    await send(admin, "/api/admin/email", "PUT", st.settings);
    mine = (await (await tom.fetch("/api/session/notifications")).json()) as MyNotificationSettings;
    expect(mine.email.state).toBe("ok");
    // still off for every kind: nothing yet
    await assign(st, tom.person_id, "Before the switch");
    expect(smtp.received).toHaveLength(0);

    const put = await send(tom, "/api/session/notifications/prefs", "PUT", {
      channel: "email",
      prefs: { wo_assigned: true },
    });
    expect(put.status).toBe(200);
    const after = (await put.json()) as MyNotificationSettings;
    expect(after.email_prefs.wo_assigned).toBe(true);
    // the Telegram switches are untouched by an email PUT
    expect(after.prefs.wo_assigned).toBe(true);
    expect(
      (
        await send(tom, "/api/session/notifications/prefs", "PUT", {
          channel: "sms",
          prefs: { wo_assigned: true },
        })
      ).status,
    ).toBe(400);
    expect(
      s.runtime.db.all("SELECT * FROM notify_pref WHERE channel = 'email' AND person_id = $id", {
        id: tom.person_id,
      }),
    ).toHaveLength(1);

    const wo = await assign(st, tom.person_id, "Belt torn");
    expect(smtp.received).toHaveLength(1);
    const [m] = smtp.received;
    expect(m?.to).toEqual(["tom@plant.example"]);
    expect(m?.headers.subject).toMatch(/^WO-\d+ assigned to you: Belt torn$/);
    expect(m?.text).toContain(`\nhttps://192.168.1.10:8420/work-orders/${wo}\n`);
    expect(m?.text).toContain("Sent by LineKeeper Up.");
    expect((await adminView(admin)).last_sent_at).toBe(s.clock.now());

    // the manager has no address: switching the kind on mails nothing, and the page says why
    await send(manager, "/api/session/notifications/prefs", "PUT", {
      channel: "email",
      prefs: { wo_assigned: true },
    });
    mine = (await (
      await manager.fetch("/api/session/notifications")
    ).json()) as MyNotificationSettings;
    expect(mine.email.address).toBeNull();
    await assign(st, manager.person_id, "For Mia");
    expect(smtp.received).toHaveLength(1);
  }, 30_000);

  it("retries with back-off (30 s doubling) and drops after five tries, the error on the readout", async () => {
    const st = await stand();
    const { s, smtp, timers, admin, tom } = st;
    await send(admin, "/api/admin/email", "PUT", st.settings);
    await send(tom, "/api/session/notifications/prefs", "PUT", {
      channel: "email",
      prefs: { wo_assigned: true },
    });

    // one temporary failure: the message waits 30 s, then goes out
    smtp.failData(1);
    await assign(st, tom.person_id, "Retried once");
    expect(smtp.received).toHaveLength(0);
    expect(s.runtime.email.queued()).toBe(1);
    expect(timers.delays()).toEqual([30_000]);
    let view = await adminView(admin);
    expect(view.state).toBe("error");
    expect(view.reason).toMatch(/451/);
    expect(view.queued).toBe(1);
    await timers.advance(29_000);
    expect(smtp.received).toHaveLength(0);
    await timers.advance(1_000);
    expect(smtp.received).toHaveLength(1);
    expect(smtp.received[0]?.headers.subject).toMatch(/Retried once$/);
    expect(s.runtime.email.queued()).toBe(0);
    view = await adminView(admin);
    expect(view.state).toBe("ok");
    expect(view.last_sent_at).toBe(s.clock.now());

    // five failures in a row: 30, 60, 120, 240 s between the tries, then dropped
    smtp.failData(EMAIL_MAX_ATTEMPTS);
    await assign(st, tom.person_id, "Dropped");
    for (const wait of [30_000, 60_000, 120_000, 240_000]) {
      expect(s.runtime.email.queued()).toBe(1);
      expect(timers.delays()).toEqual([wait]);
      await timers.advance(wait);
    }
    expect(s.runtime.email.queued()).toBe(0);
    expect(timers.delays()).toEqual([]);
    expect(smtp.received).toHaveLength(1);
    view = await adminView(admin);
    expect(view.state).toBe("error");
    expect(view.dropped).toBe(1);
    expect(view.last_error).toMatch(/451/);
    expect(s.logs.some((l) => /email: message to tom@plant.example dropped after 5/.test(l))).toBe(
      true,
    );

    // the next message goes through at once; the readout is ok again
    await assign(st, tom.person_id, "Back to normal");
    expect(smtp.received).toHaveLength(2);
    expect((await adminView(admin)).state).toBe("ok");
  }, 60_000);

  it("review2 N4: a message still retrying when the recipient loses their last site is dropped at the retry, not sent (contracts §127.1)", async () => {
    const st = await stand();
    const { s, smtp, timers, admin, tom } = st;
    await send(admin, "/api/admin/email", "PUT", st.settings);
    await send(tom, "/api/session/notifications/prefs", "PUT", {
      channel: "email",
      prefs: { wo_assigned: true },
    });
    // the first attempt fails: the message waits 30 s
    smtp.failData(1);
    await assign(st, tom.person_id, "Retry me");
    expect(smtp.received).toHaveLength(0);
    expect(s.runtime.email.queued()).toBe(1);
    expect(timers.delays()).toEqual([30_000]);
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
    // the retry finds nobody to tell: dropped with the queue's usual bookkeeping, nothing sent
    await timers.advance(30_000);
    await s.runtime.email.idle();
    expect(smtp.received).toHaveLength(0);
    expect(s.runtime.email.queued()).toBe(0);
    expect(timers.delays()).toEqual([]);
    expect((await adminView(admin)).dropped).toBe(1);
    expect(s.logs.some((l) => /email: message to tom@plant.example dropped/.test(l))).toBe(true);
    // a message that is not a notice (the reset link is account mail) is not held back by it
    expect(s.runtime.email.queueMessage({ to: "tom@plant.example", subject: "x", text: "y" })).toBe(
      true,
    );
    await s.runtime.email.idle();
    expect(smtp.received).toHaveLength(1);
  }, 60_000);
});

/** A 1×1 PNG, the smallest logo (contracts §66.7, §92). */
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

async function storeBlob(s: TestServer, bytes: Uint8Array, mime: string): Promise<string> {
  const sha = createHash("sha256").update(bytes).digest("hex");
  s.runtime.blobs.writeChunk(sha, 0, bytes);
  expect((await s.runtime.blobs.complete(sha, bytes.byteLength)).ok).toBe(true);
  insertBlobRow(s.runtime.db, {
    sha256: sha,
    size: bytes.byteLength,
    mime,
    created_at: s.clock.now(),
    created_by: SYSTEM_ACTOR_ID,
  });
  return sha;
}

describe("the logo in emails (contracts §66.7)", () => {
  async function setLogo(s: TestServer, sha: string | null): Promise<string> {
    const org = [...s.runtime.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    s.clock.advance(1000);
    const res = await s.runtime.instanceOps([
      {
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: sha ? { logo_sha: sha } : {}, updated_at: s.runtime.now() },
      },
    ]);
    expect(res.rejected).toEqual([]);
    return String(org.fields.name);
  }

  async function withTest(st: Awaited<ReturnType<typeof stand>>) {
    await send(st.admin, "/api/admin/email", "PUT", st.settings);
    await send(st.admin, `/api/admin/people/${st.admin.person_id}`, "PATCH", {
      email: "admin@plant.example",
    });
  }

  const testText = emailTestMessage("en", "https://192.168.1.10:8420").text;

  it("without a logo a message is the text alone, one part, byte for byte as before", async () => {
    const st = await stand();
    await withTest(st);
    expect((await send(st.admin, "/api/admin/email/test", "POST")).status).toBe(200);
    const [m] = st.smtp.received;
    expect(m?.headers["content-type"]).toMatch(/^text\/plain; charset=utf-8$/);
    expect(m?.raw).not.toMatch(/multipart|text\/html|Content-ID/i);
    expect(m?.text).toBe(testText);
    expect(mimeLeaves(m?.raw ?? "")).toHaveLength(1);
  }, 30_000);

  it("with a logo: multipart/alternative — the same text, then the HTML with the inline logo", async () => {
    const st = await stand();
    await withTest(st);
    const orgName = await setLogo(st.s, await storeBlob(st.s, PNG, "image/png"));
    expect((await send(st.admin, "/api/admin/email/test", "POST")).status).toBe(200);
    const [m] = st.smtp.received;
    expect(m?.headers["content-type"]).toMatch(/^multipart\/alternative;/);
    const leaves = mimeLeaves(m?.raw ?? "");
    expect(leaves.map((l) => l.headers["content-type"]?.split(";")[0])).toEqual([
      "text/plain",
      "text/html",
      "image/png",
    ]);
    // the text part first, unchanged
    const text = leafOf(leaves, "text/plain");
    expect(text?.path).toEqual(["multipart/alternative"]);
    expect(text?.bytes.toString("utf8").replace(/\r\n/g, "\n")).toBe(testText);
    // the HTML in multipart/related, naming the logo and linking the URL line
    const html = leafOf(leaves, "text/html");
    expect(html?.path).toEqual(["multipart/alternative", "multipart/related"]);
    const markup = html?.bytes.toString("utf8") ?? "";
    expect(markup).toContain('<img src="cid:org-logo@lkup"');
    expect(markup).toContain(`alt="${orgName}"`);
    expect(markup).toContain('height="48"');
    expect(markup).toContain(
      '<a href="https://192.168.1.10:8420" style="color: #0b57d0">https://192.168.1.10:8420</a>',
    );
    expect(markup).toContain("<p>Email from your LineKeeper Up server works.");
    expect(markup).not.toMatch(/https?:\/\/(?!192\.168\.1\.10)/);
    // the image: that Content-ID, inline, logo.png, the stored bytes
    const image = leafOf(leaves, "image/png");
    expect(image?.path).toEqual(["multipart/alternative", "multipart/related"]);
    expect(image?.headers["content-id"]).toBe("<org-logo@lkup>");
    expect(image?.headers["content-disposition"]).toMatch(/^inline; filename=logo\.png$/);
    expect(new Uint8Array(image?.bytes ?? [])).toEqual(PNG);
  }, 30_000);

  it("a notification escapes the record's title and links its address; a reset mail carries the logo", async () => {
    const st = await stand();
    const { s, smtp, admin, tom } = st;
    await send(admin, "/api/admin/email", "PUT", st.settings);
    await send(tom, "/api/session/notifications/prefs", "PUT", {
      channel: "email",
      prefs: { wo_assigned: true },
    });
    await setLogo(s, await storeBlob(s, PNG, "image/jpeg"));
    const wo = await assign(st, tom.person_id, '<b>Pump</b> & "valve"');
    expect(smtp.received).toHaveLength(1);
    const leaves = mimeLeaves(smtp.received[0]?.raw ?? "");
    const text = leafOf(leaves, "text/plain")?.bytes.toString("utf8") ?? "";
    expect(text).toContain('<b>Pump</b> & "valve"');
    const markup = leafOf(leaves, "text/html")?.bytes.toString("utf8") ?? "";
    expect(markup).toContain("&lt;b&gt;Pump&lt;/b&gt; &amp; &quot;valve&quot;");
    expect(markup).not.toContain("<b>");
    const url = `https://192.168.1.10:8420/work-orders/${wo}`;
    expect(markup).toContain(`<a href="${url}" style="color: #0b57d0">${url}</a>`);
    const jpeg = leafOf(leaves, "image/jpeg");
    expect(jpeg?.headers["content-disposition"]).toMatch(/filename=logo\.jpg$/);

    // contracts §65.1: the password reset message
    const forgot = await s.app.request("/api/sign-in/forgot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "tom@plant.example" }),
    });
    expect(forgot.status).toBe(202);
    await s.runtime.email.idle();
    expect(smtp.received).toHaveLength(2);
    const reset = mimeLeaves(smtp.received[1]?.raw ?? "");
    expect(smtp.received[1]?.headers["content-type"]).toMatch(/^multipart\/alternative;/);
    const resetText = leafOf(reset, "text/plain")?.bytes.toString("utf8") ?? "";
    expect(resetText).toMatch(/\/sign-in\/reset\?token=/);
    const resetHtml = leafOf(reset, "text/html")?.bytes.toString("utf8") ?? "";
    expect(resetHtml).toContain('<img src="cid:org-logo@lkup"');
    expect(resetHtml).toMatch(/<a href="https:\/\/192\.168\.1\.10:8420\/sign-in\/reset\?token=/);
    expect(leafOf(reset, "image/jpeg")?.headers["content-id"]).toBe("<org-logo@lkup>");
  }, 30_000);

  it("the daily digest (contracts §73.1): off by default; switched on, the counts one per line, the dashboard link and the logo", async () => {
    const st = await stand();
    const { s, smtp, admin, tom } = st;
    await withTest(st);
    await setLogo(s, await storeBlob(s, PNG, "image/png"));
    await assign(st, tom.person_id, "Belt torn");
    await s.runtime.notifier.idle();
    const at7 = (from: number) => {
      let t = Math.ceil(from / 60_000) * 60_000;
      while (siteClock(t, "America/Los_Angeles").minutes !== 7 * 60 + 10) t += 60_000;
      return t;
    };
    const before = smtp.received.length;
    s.clock.set(at7(s.clock.now() + 3_600_000));
    expect(await s.runtime.notifier.runDigest()).toBe(2);
    await s.runtime.notifier.idle();
    await s.runtime.email.idle();
    expect(smtp.received).toHaveLength(before);

    await send(admin, "/api/session/notifications/prefs", "PUT", {
      channel: "email",
      prefs: { daily_digest: true },
    });
    s.clock.set(at7(s.clock.now() + 3_600_000));
    expect(await s.runtime.notifier.runDigest()).toBe(2);
    await s.runtime.notifier.idle();
    await s.runtime.email.idle();
    expect(smtp.received).toHaveLength(before + 1);
    const m = smtp.received[before];
    expect(m?.to).toEqual(["admin@plant.example"]);
    expect(m?.headers.subject).toMatch(/^Daily digest for .+: 0 overdue, 0 due today, 1 open$/);
    const leaves = mimeLeaves(m?.raw ?? "");
    const text = leafOf(leaves, "text/plain")?.bytes.toString("utf8").replace(/\r\n/g, "\n") ?? "";
    expect(text).toContain(
      "\n\nOpen work orders: 1\nOverdue: 0\nDue today: 0\nDone yesterday: 0\nNew requests since yesterday 7:00: 0\nParts below minimum: 0\nPM work orders generated yesterday: 0\nWarranties ending within 30 days: 0\nVendor documents expiring within 30 days: 0\nTools overdue: 0\nRemarks sent since yesterday 7:00: 0\nRemarks seen: 0\nRemarks fixed: 0\nQuick fixes: 0\nQuick fix time: 0 min\nFloor-only remarks since yesterday 7:00: 0 (text not shown)\nChecks since yesterday 7:00: 0\nNo answers in the checks: 0\n\nOpen the dashboard:\nhttps://192.168.1.10:8420/\n",
    );
    const markup = leafOf(leaves, "text/html")?.bytes.toString("utf8") ?? "";
    expect(markup).toContain('<img src="cid:org-logo@lkup"');
    expect(markup).toContain(
      'Open the dashboard:<br><a href="https://192.168.1.10:8420/" style="color: #0b57d0">',
    );
  }, 30_000);

  it("goes text only when the logo's blob is missing, too large or not an image, or once removed", async () => {
    const st = await stand();
    await withTest(st);
    const textOnly = async () => {
      const before = st.smtp.received.length;
      expect((await send(st.admin, "/api/admin/email/test", "POST")).status).toBe(200);
      const m = st.smtp.received[before];
      expect(m?.headers["content-type"]).toMatch(/^text\/plain/);
      expect(m?.text).toBe(testText);
    };
    await setLogo(st.s, "b".repeat(64));
    await textOnly();
    const big = new Uint8Array(EMAIL_LOGO_MAX_BYTES + 1).fill(1);
    await setLogo(st.s, await storeBlob(st.s, big, "image/png"));
    await textOnly();
    await setLogo(st.s, await storeBlob(st.s, new TextEncoder().encode("<svg/>"), "image/svg+xml"));
    await textOnly();
    await setLogo(st.s, await storeBlob(st.s, PNG, "image/png"));
    expect((await send(st.admin, "/api/admin/email/test", "POST")).status).toBe(200);
    expect(st.smtp.received.at(-1)?.headers["content-type"]).toMatch(/^multipart\/alternative/);
    await setLogo(st.s, null);
    await textOnly();
  }, 30_000);

  it("builds the HTML from the text lines only", () => {
    expect(emailHtml("Line <1> & 'two'\nnext\n\nhttps://a.example/x?y=1&z=2\n\nbye\n", "A&B")).toBe(
      [
        "<!DOCTYPE html>",
        '<html><head><meta charset="utf-8"></head>',
        "<body style=\"font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1f1f1f\">",
        '<p><img src="cid:org-logo@lkup" alt="A&amp;B" height="48"></p>',
        "<p>Line &lt;1&gt; &amp; &#39;two&#39;<br>next</p>",
        '<p><a href="https://a.example/x?y=1&amp;z=2" style="color: #0b57d0">https://a.example/x?y=1&amp;z=2</a></p>',
        "<p>bye</p>",
        "</body></html>",
        "",
      ].join("\n"),
    );
  });
});

describe("mail templates (contracts §92)", () => {
  /** Replaces the org's settings through the authority, as an administrator's save would. */
  async function setSettings(s: TestServer, settings: Record<string, unknown> | null) {
    const org = [...s.runtime.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    s.clock.advance(1000);
    return s.runtime.instanceOps([
      {
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings, updated_at: s.runtime.now() },
      },
    ]);
  }

  const TEMPLATE = {
    subject: "Job {number} for you: {title}",
    intro: "Hello from the maintenance office.\n{title} is yours today.",
  };

  it("a kind's template replaces the subject and puts the intro over the generated body; without one the mail is byte for byte the default", async () => {
    const st = await stand();
    const { s, smtp, admin, tom } = st;
    await send(admin, "/api/admin/email", "PUT", st.settings);
    await send(tom, "/api/session/notifications/prefs", "PUT", {
      channel: "email",
      prefs: { wo_assigned: true, wo_done: true },
    });
    // the default, before any template
    await assign(st, tom.person_id, "Belt torn");
    const plain = smtp.received[0];
    expect(plain?.headers.subject).toMatch(/^WO-\d+ assigned to you: Belt torn$/);
    const number = /^(WO-\d+)/.exec(plain?.headers.subject ?? "")?.[1];

    // English template for wo_assigned, a Spanish one that Tom (English) never gets
    expect(
      (
        await setSettings(s, {
          mail_templates: {
            wo_assigned: { en: TEMPLATE, es: { subject: "Trabajo {number}" } },
          },
        })
      ).rejected,
    ).toEqual([]);
    const wo = await assign(st, tom.person_id, "Gearbox noise");
    const m = smtp.received[1];
    const next = `WO-${Number(number?.slice(3)) + 1}`;
    expect(m?.headers.subject).toBe(`Job ${next} for you: Gearbox noise`);
    expect(m?.text).toBe(
      [
        "Hello from the maintenance office.",
        "Gearbox noise is yours today.",
        "",
        `${next} assigned to you: Gearbox noise`,
        "",
        `https://192.168.1.10:8420/work-orders/${wo}`,
        "",
        "Sent by LineKeeper Up. Choose what reaches you under Settings → My notifications.",
        "",
      ].join("\n"),
    );
    expect(m?.headers["content-type"]).toMatch(/^text\/plain; charset=utf-8$/);

    // with a logo the HTML alternative carries the intro as its first paragraph
    await setSettings(s, {
      logo_sha: await storeBlob(s, PNG, "image/png"),
      mail_templates: { wo_assigned: { en: TEMPLATE } },
    });
    await assign(st, tom.person_id, "Chain slack");
    const leaves = mimeLeaves(smtp.received[2]?.raw ?? "");
    const markup = (leafOf(leaves, "text/html")?.bytes.toString("utf8") ?? "").replace(
      /\r\n/g,
      "\n",
    );
    expect(markup).toContain(
      "<p>Hello from the maintenance office.<br>Chain slack is yours today.</p>\n<p>WO-",
    );

    // back to the default: the message is exactly what it was without a template
    await setSettings(s, null);
    await assign(st, tom.person_id, "Belt torn");
    const again = smtp.received[3];
    const bare = (text = "") => text.replace(/\/work-orders\/\w+/, "").replace(/WO-\d+/g, "WO");
    expect(bare(again?.text)).toBe(bare(plain?.text));
    expect(again?.headers.subject?.replace(/WO-\d+/, "")).toBe(
      plain?.headers.subject?.replace(/WO-\d+/, ""),
    );
    expect(again?.raw).not.toMatch(/multipart/);
  }, 30_000);

  it("the authority refuses a template with a placeholder the kind does not have", async () => {
    const st = await stand();
    const res = await setSettings(st.s, {
      // `wo_overdue` has no `{by}` (`wo_done` gained one for contractors, contracts §110.5)
      mail_templates: { wo_overdue: { en: { subject: "{by} finished {number}" } } },
    });
    expect(res.rejected).toHaveLength(1);
    expect(JSON.stringify(res.rejected)).toContain(
      "unknown placeholder {by}; use {number}, {title}",
    );
  }, 30_000);

  it("the preview (admins only): the sample message under the template, or the refusal with the kind's placeholders", async () => {
    const st = await stand();
    const { admin, manager } = st;
    const preview = (who: TestClient, body: unknown) =>
      send(who, "/api/admin/mail-templates/preview", "POST", body);

    const def = await preview(admin, { kind: "wo_assigned", locale: "en" });
    expect(def.status).toBe(200);
    const body = (await def.json()) as { subject: string; text: string; placeholders: string[] };
    expect(body.subject).toBe("WO-1042 assigned to you: Replace the conveyor belt");
    expect(body.text).toContain("\nhttps://192.168.1.10:8420/work-orders/");
    expect(body.placeholders).toEqual(["number", "title", "by"]);

    const es = await preview(admin, {
      kind: "wo_done",
      locale: "es",
      subject: "Hecho: {number}",
      intro: "Hola.",
    });
    const esBody = (await es.json()) as { subject: string; text: string };
    expect(esBody.subject).toBe("Hecho: WO-1042");
    expect(esBody.text.startsWith("Hola.\n\nWO-1042")).toBe(true);

    const bad = await preview(admin, { kind: "wo_overdue", locale: "en", intro: "By {by}, {who}" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      error: "unknown_placeholder",
      detail: "intro",
      unknown: ["by", "who"],
      placeholders: ["number", "title"],
    });
    const brace = await preview(admin, { kind: "wo_done", locale: "en", subject: "50% {off" });
    expect(((await brace.json()) as { error: string }).error).toBe("brace");
    for (const [field, value] of [
      ["kind", { kind: "nope", locale: "en" }],
      ["locale", { kind: "wo_done", locale: "fr" }],
      ["subject", { kind: "wo_done", locale: "en", subject: "a\nb" }],
      ["intro", { kind: "wo_done", locale: "en", intro: "x".repeat(2001) }],
    ] as const) {
      const r = await preview(admin, value);
      expect(r.status, field).toBe(400);
      expect(await r.json(), field).toEqual({ error: "invalid", detail: field });
    }
    expect((await preview(manager, { kind: "wo_done", locale: "en" })).status).toBe(403);
  }, 30_000);
});
