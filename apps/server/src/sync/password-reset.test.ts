// Contracts §65.1: password reset by email — the options, the identical answers of "Forgot
// password?" (no account enumeration), the link (30 minutes, once, only its hash stored), every
// session of the person revoked, the rate limits, the audit lines without the token.

import { ClientNode, generateKeyPair, ulid } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import type { Mailer, OutgoingEmail } from "./email.ts";
import {
  RESET_PER_EMAIL,
  RESET_PER_IP,
  RESET_TTL_MS,
  RESET_WINDOW_MS,
  resetTokenHash,
} from "./password-reset.ts";
import { serverPolicies } from "./policies.ts";
import {
  createTestServer,
  FIRST_INVITE,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

interface World {
  s: TestServer;
  admin: TestClient;
  sent: OutgoingEmail[];
  tech: string;
}

const SMTP = {
  host: "smtp.plant.example",
  port: 587,
  security: "starttls" as const,
  user: null,
  from_address: "cmms@plant.example",
  from_name: null,
};

async function world(opts: { smtp?: boolean } = {}): Promise<World> {
  const sent: OutgoingEmail[] = [];
  const mailer = (): Mailer => ({
    async send(message) {
      sent.push(message);
    },
    close() {},
  });
  const s = await createTestServer({
    emailMailer: mailer,
    publicUrl: "https://cmms.plant.example",
  });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  if (opts.smtp !== false) s.runtime.email.saveSettings(SMTP);
  const tech = await s.runtime.createPerson({
    name: "Ana Torres",
    role: "technician",
    email: "Ana@Plant.example",
  });
  if (!("person_id" in tech)) throw new Error("person");
  await s.runtime.setPassword(tech.person_id, "old password 1");
  return { s, admin, sent, tech: tech.person_id };
}

const post = (s: TestServer, path: string, body: unknown, ip?: string) =>
  s.app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(ip ? { "X-Test-Ip": ip } : {}) },
    body: JSON.stringify(body),
  });

const forgot = (s: TestServer, email: string) => post(s, "/api/sign-in/forgot", { email });

async function settle(w: World): Promise<void> {
  await w.s.runtime.email.idle();
}

function tokenOf(message: OutgoingEmail | undefined): string {
  const m = /\/sign-in\/reset\?token=([A-Za-z0-9_-]+)/.exec(message?.text ?? "");
  if (!m?.[1]) throw new Error("no link in the message");
  return m[1];
}

async function auditOf(w: World, what: string): Promise<AuditEvent[]> {
  const res = await w.admin.fetch("/api/admin/audit");
  return ((await res.json()) as { events: AuditEvent[] }).events.filter((e) => e.what === what);
}

describe("GET /api/sign-in/options", () => {
  it("says whether the link goes by email: on with SMTP, off without", async () => {
    const on = await world();
    const res = await on.s.app.request("/api/sign-in/options");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reset_by_email: true });
    const off = await world({ smtp: false });
    expect(await (await off.s.app.request("/api/sign-in/options")).json()).toEqual({
      reset_by_email: false,
    });
  });
});

describe("POST /api/sign-in/forgot", () => {
  it("answers 202 with the same empty body for a person, an unknown address, an operator and no SMTP", async () => {
    const w = await world();
    const op = await w.s.runtime.createPerson({
      name: "Olga",
      role: "operator",
      email: "olga@plant.example",
    });
    if (!("person_id" in op)) throw new Error("person");
    const answers: Array<[number, string]> = [];
    for (const email of ["ana@plant.example", "nobody@plant.example", "olga@plant.example"]) {
      const res = await forgot(w.s, email);
      answers.push([res.status, await res.text()]);
    }
    const off = await world({ smtp: false });
    const res = await forgot(off.s, "ana@plant.example");
    answers.push([res.status, await res.text()]);
    expect(answers).toEqual([
      [202, ""],
      [202, ""],
      [202, ""],
      [202, ""],
    ]);
    await settle(w);
    // only the technician got a message, in their mailbox, with a link to the reset page
    expect(w.sent.map((m) => m.to)).toEqual(["Ana@Plant.example"]);
    expect(w.sent[0]?.subject).toBe("Reset your LineKeeper Up password");
    expect(w.sent[0]?.text).toContain("Ana Torres, someone asked");
    expect(w.sent[0]?.text).toContain("https://cmms.plant.example/sign-in/reset?token=");
    expect(off.sent).toEqual([]);

    // the audit has every request with its reason, and never the token
    const lines = await auditOf(w, "password_reset_requested");
    expect(lines.map((e) => e.detail?.reason ?? "sent").sort()).toEqual([
      "role_not_eligible",
      "sent",
      "unknown_email",
    ]);
    const token = tokenOf(w.sent[0]);
    const all = JSON.stringify((await (await w.admin.fetch("/api/admin/audit")).json()) as unknown);
    expect(all).not.toContain(token);
    expect(w.s.logs.join("\n")).not.toContain(token);
    // the database keeps only the hash
    const rows = w.s.runtime.db.all<{ token_hash: string; person_id: string }>(
      "SELECT token_hash, person_id FROM password_reset",
    );
    expect(rows).toEqual([{ token_hash: await resetTokenHash(token), person_id: w.tech }]);
    const offLines = await auditOf(off, "password_reset_requested");
    expect(offLines.map((e) => e.detail?.reason)).toEqual(["email_off"]);
  });

  it("writes the message in the person's language", async () => {
    const w = await world();
    await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: w.tech,
        kind: "update",
        payload: { locale: "es-MX", updated_at: w.s.runtime.now() },
      },
    ]);
    await forgot(w.s, "ana@plant.example");
    await settle(w);
    expect(w.sent[0]?.subject).toBe("Restablezca su contraseña de LineKeeper Up");
  });

  it("allows three per hour per address and ten per hour per peer address, then 429 for any address", async () => {
    const w = await world();
    for (let i = 0; i < RESET_PER_EMAIL; i++) {
      expect((await forgot(w.s, "ana@plant.example")).status).toBe(202);
    }
    const limited = await forgot(w.s, "ANA@plant.example ");
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { error: string; retry_after_s: number };
    expect(body.error).toBe("too_many_attempts");
    expect(body.retry_after_s).toBeGreaterThan(0);
    // the same answer for an address nobody has, once it is asked for as often
    for (let i = 0; i < RESET_PER_EMAIL; i++) await forgot(w.s, "nobody@plant.example");
    expect((await forgot(w.s, "nobody@plant.example")).status).toBe(429);
    // the peer address (all of these share the unknown one): ten in the hour
    for (let i = 0; i < RESET_PER_IP - 2 * RESET_PER_EMAIL; i++) {
      expect((await forgot(w.s, `x${i}@plant.example`)).status).toBe(202);
    }
    expect((await forgot(w.s, "fresh@plant.example")).status).toBe(429);
    w.s.clock.advance(RESET_WINDOW_MS + 1);
    expect((await forgot(w.s, "ana@plant.example")).status).toBe(202);
    await settle(w);
  });

  it("refuses a body without an address", async () => {
    const w = await world();
    expect((await post(w.s, "/api/sign-in/forgot", {})).status).toBe(400);
    expect((await post(w.s, "/api/sign-in/forgot", { email: 3 })).status).toBe(400);
  });
});

describe("POST /api/sign-in/reset", () => {
  it("sets the password once, revokes every session of the person and audits it", async () => {
    const w = await world();
    // the technician is signed in on two devices
    const sessions: string[] = [];
    for (let i = 0; i < 2; i++) {
      const node = new ClientNode({
        node_id: ulid(Date.now(), Math.random),
        keys: await generateKeyPair(),
        policies: serverPolicies().policies,
      });
      const res = await post(w.s, "/api/sign-in", {
        login: "ana@plant.example",
        password: "old password 1",
        node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind: "browser" },
      });
      expect(res.status).toBe(200);
      sessions.push(((await res.json()) as { token: string }).token);
    }
    await forgot(w.s, "ana@plant.example");
    await settle(w);
    const token = tokenOf(w.sent[0]);

    // the policy first: the link is not spent by a short password
    const short = await post(w.s, "/api/sign-in/reset", { token, new_password: "short" });
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: "password_too_short", min_length: 8 });

    const ok = await post(w.s, "/api/sign-in/reset", { token, new_password: "new password 2" });
    expect(ok.status).toBe(204);
    expect(await w.s.runtime.verifyPersonPassword(w.tech, "new password 2")).toBe(true);
    expect(await w.s.runtime.verifyPersonPassword(w.tech, "old password 1")).toBe(false);
    for (const t of sessions) {
      const res = await w.s.app.request("/api/session", {
        headers: { Authorization: `Bearer ${t}` },
      });
      expect(res.status).toBe(401);
    }
    // the admin's own session is untouched
    expect((await w.admin.fetch("/api/session")).status).toBe(200);

    // once
    const again = await post(w.s, "/api/sign-in/reset", { token, new_password: "new password 3" });
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: "reset_link_invalid" });

    const [line] = await auditOf(w, "password_reset");
    expect(line?.who).toBe(w.tech);
    expect(line?.detail).toEqual({ target: w.tech, sessions_revoked: 2 });
    expect(JSON.stringify(line)).not.toContain(token);
  });

  it("refuses an expired link, a made-up one and an earlier link once a newer one was used", async () => {
    const w = await world();
    await forgot(w.s, "ana@plant.example");
    await forgot(w.s, "ana@plant.example");
    await settle(w);
    const first = tokenOf(w.sent[0]);
    const second = tokenOf(w.sent[1]);
    expect(first).not.toBe(second);
    for (const token of ["nope", "A".repeat(43), 42]) {
      const res = await post(w.s, "/api/sign-in/reset", { token, new_password: "new password 2" });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "reset_link_invalid" });
    }
    expect(
      (await post(w.s, "/api/sign-in/reset", { token: second, new_password: "new password 2" }))
        .status,
    ).toBe(204);
    // using one link ends the other open ones of the person
    expect(
      (await post(w.s, "/api/sign-in/reset", { token: first, new_password: "new password 3" }))
        .status,
    ).toBe(400);

    await forgot(w.s, "ana@plant.example");
    await settle(w);
    const late = tokenOf(w.sent[2]);
    w.s.clock.advance(RESET_TTL_MS + 1);
    const expired = await post(w.s, "/api/sign-in/reset", {
      token: late,
      new_password: "new password 4",
    });
    expect(expired.status).toBe(400);
    expect(await expired.json()).toEqual({ error: "reset_link_invalid" });
    expect(await w.s.runtime.verifyPersonPassword(w.tech, "new password 2")).toBe(true);
  });
});
