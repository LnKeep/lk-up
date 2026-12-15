// Contracts §128.1, property: whatever happened after a snapshot — sign-ins, sign-outs, ended
// sessions, revoked and forgotten devices, a password reset — a restore (journal on) leaves every
// token live exactly if it was live before, every device with the revoked / forgotten flags it had,
// and the password of the live database. fast-check, a few runs because every run is a real server;
// a fixed example is pinned so the coverage does not depend on the dice.

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { revokeSessionsOf, sessionTokenHash } from "./auth.ts";
import { newDevice } from "./second-factor-testkit.ts";
import { createTestServer, FIRST_INVITE, pairClient, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const RUNS = 25;
const DEVICES = 4;
const EMAIL = "tom@plant.example";
const FIRST_PASSWORD = "tom password 1";

type Step =
  | { k: "signin"; d: number }
  | { k: "signout"; t: number }
  | { k: "end"; t: number }
  | { k: "revoke"; d: number }
  | { k: "forget"; d: number }
  | { k: "reset" };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ k: fc.constant("signin" as const), d: fc.nat(DEVICES - 1) }),
  fc.record({ k: fc.constant("signout" as const), t: fc.nat(11) }),
  fc.record({ k: fc.constant("end" as const), t: fc.nat(11) }),
  fc.record({ k: fc.constant("revoke" as const), d: fc.nat(DEVICES - 1) }),
  fc.record({ k: fc.constant("forget" as const), d: fc.nat(DEVICES - 1) }),
  fc.constant({ k: "reset" as const }),
);

const get = (s: TestServer, token: string, path: string): Promise<Response> | Response =>
  s.app.request(path, { headers: { Authorization: `Bearer ${token}` } });

async function run(steps: Step[]): Promise<void> {
  const s = await createTestServer();
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const made = await s.runtime.createPerson({
    name: "Tom Technician",
    role: "technician",
    email: EMAIL,
  });
  if (!("person_id" in made)) throw new Error("person");
  const tom = made.person_id;
  await s.runtime.setPassword(tom, FIRST_PASSWORD);
  let password = FIRST_PASSWORD;
  const devices = await Promise.all(Array.from({ length: DEVICES }, () => newDevice()));
  const tokens: string[] = [];

  const signIn = async (d: number, pw = password): Promise<Response> =>
    s.app.request("/api/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: EMAIL, password: pw, node: devices[d] }),
    });
  const signInKeep = async (d: number): Promise<void> => {
    const res = await signIn(d);
    if (res.status === 200) tokens.push(((await res.json()) as { token: string }).token);
  };

  // before the snapshot: Tom is signed in on the first two devices
  await signInKeep(0);
  await signInKeep(1);
  const snap = s.runtime.snapshot();

  for (const step of steps) {
    s.clock.advance(1000);
    const token =
      tokens.length > 0
        ? tokens[step.k === "signout" || step.k === "end" ? step.t % tokens.length : 0]
        : undefined;
    switch (step.k) {
      case "signin":
        await signInKeep(step.d);
        break;
      case "signout":
        if (token) {
          await s.app.request("/api/session", {
            method: "DELETE",
            headers: { Authorization: `Bearer ${token}` },
          });
        }
        break;
      case "end": {
        if (!token) break;
        const row = s.runtime.db.get<{ id: string }>(
          "SELECT id FROM session WHERE token_hash = $h",
          {
            h: await sessionTokenHash(token),
          },
        );
        if (row) await admin.fetch(`/api/admin/sessions/${row.id}`, { method: "DELETE" });
        break;
      }
      case "revoke":
        await admin.fetch(`/api/admin/nodes/${devices[step.d]?.node_id}/revoke`, {
          method: "POST",
        });
        break;
      case "forget":
        await admin.fetch(`/api/admin/nodes/${devices[step.d]?.node_id}/forget`, {
          method: "POST",
        });
        break;
      case "reset":
        // what «Forgot password?» does at the end: a new password and every session of the person ended
        password = `a password of step ${tokens.length} ${s.clock.now()}`;
        await s.runtime.setPassword(tom, password);
        revokeSessionsOf(s.runtime.db, tom, s.clock.now());
        break;
    }
  }

  const flags = (): Array<[boolean, boolean] | null> =>
    devices.map((d) => {
      const row = s.runtime.db.get<{ revoked_at: number | null; forgotten_at: number | null }>(
        "SELECT revoked_at, forgotten_at FROM node WHERE id = $id",
        { id: d.node_id },
      );
      return row ? [row.revoked_at !== null, row.forgotten_at !== null] : null;
    });
  const statuses = async (): Promise<number[]> =>
    Promise.all(
      [...tokens, admin.token].map(async (t) => (await get(s, t, "/api/session")).status),
    );

  s.runtime.journal.exportNow();
  const statusBefore = await statuses();
  const flagsBefore = flags();

  const res = await s.runtime.restore({ file: snap.file.split("/").pop() ?? "", journal: true });
  if ("ok" in res) throw new Error(`restore: ${res.error}`);

  // every token is live iff it was live before (and ends the same way), every device keeps its flags
  expect(await statuses()).toEqual(statusBefore);
  expect(flags()).toEqual(flagsBefore);
  // the password of the live database signs in; the snapshot's does not, once it was changed
  const fresh = await newDevice();
  const ok = await s.app.request("/api/sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: EMAIL, password, node: fresh }),
  });
  expect(ok.status).toBe(200);
  if (password !== FIRST_PASSWORD) {
    const old = await s.app.request("/api/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: EMAIL, password: FIRST_PASSWORD, node: await newDevice() }),
    });
    expect(old.status).toBe(403);
  }
}

describe("property: a restore keeps the live access facts (contracts §128.1)", () => {
  it("any sequence of sign-ins, sign-outs, ended sessions, revoked and forgotten devices and a password reset after a snapshot survives a restore", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { maxLength: 12 }), async (steps) => {
        await run(steps);
        for (const s of servers.splice(0)) s.destroy();
      }),
      {
        numRuns: RUNS,
        examples: [
          [
            [
              { k: "signin", d: 2 },
              { k: "revoke", d: 0 },
              { k: "signout", t: 1 },
              { k: "forget", d: 1 },
              { k: "signin", d: 3 },
              { k: "reset" },
              { k: "signin", d: 2 },
              { k: "end", t: 0 },
            ],
          ],
        ],
      },
    );
    // 25 runs of a server with a restore each: 11 to 25 s on the Windows PC under Node and Bun, alone
    // (the default 20 s timeout cut it, and the test after it then failed on the files the late run
    // still touched). The property is unchanged; only the time it is allowed.
  }, 90_000);

  it("pinned: a device revoked and a session ended after the snapshot, the rest untouched", async () => {
    await run([
      { k: "signin", d: 2 },
      { k: "revoke", d: 0 },
      { k: "end", t: 2 },
    ]);
  });
});
