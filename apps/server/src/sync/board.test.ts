// Contracts §160: the wall board. An admin makes a board for one site (the secret is in the pairing
// address of the `201` and nowhere else); the screen polls `GET /api/board/data` with it. The tests:
// the admin routes, the gate (one `401` for every refusal, the two limits, the audit), the separation
// both ways (the board secret opens this route and nothing else; no other secret opens it — a
// station's session included), the site scope, what is selected and in which order, the caps and
// «+N more», the text cuts, and the minimisation of the answer (an allow-list of keys, and none of
// what the records hold beyond it), and a restore.

import { createHash } from "node:crypto";
import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { rec, seed, tokenFor } from "./api-testkit.ts";
import {
  BOARD_DOWN_MAX,
  BOARD_ORDERS_MAX,
  BOARD_REQUESTS_MAX,
  BOARD_SECRET_RE,
  BOARD_TITLE_MAX,
  type BoardData,
  type BoardRow,
  type BoardSummary,
  boardSecretHash,
} from "./board-devices.ts";
import {
  BOARD_ADDRESS_ATTEMPTS,
  BOARD_ADDRESS_WINDOW_MS,
  BOARD_REQUESTS,
  BOARD_WINDOW_MS,
} from "./board-routes.ts";
import { pinSignIn, stationServers, stationWorld } from "./station-testkit.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const T0 = Date.UTC(2026, 9, 21, 15, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
  for (const s of stationServers.splice(0)) s.destroy();
});

type Json = Record<string, unknown>;

interface World {
  s: TestServer;
  site: string;
  siteB: string;
  admin: TestClient;
  manager: TestClient;
  tech: TestClient;
  /** Site A: a press with a code, a filler with a code, a lathe without one. */
  press: string;
  filler: string;
  lathe: string;
  /** Site B's machine. */
  bPress: string;
}

async function asset(
  s: TestServer,
  siteId: string,
  name: string,
  code: string | null,
): Promise<string> {
  const a = rec("asset", { site_id: siteId, name, ...(code ? { code } : {}) }, s.clock.now());
  await seed(s, [a]);
  return a.entity_id;
}

async function world(opts: { publicUrl?: string } = {}): Promise<World> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0), ...opts });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const siteB = rec(
    "site",
    {
      org_id: org,
      name: "Plant B",
      timezone: "Atlantis/Nowhere",
      locale: "es-MX",
      currency: "MXN",
    },
    s.clock.now(),
  );
  await seed(s, [siteB]);
  const m = await inviteFor(admin, "Mia Manager", "manager", site);
  const t = await inviteFor(admin, "Tom Tech", "technician", site);
  const manager = await pairClient(s, m.code, "browser", "mia");
  const tech = await pairClient(s, t.code, "phone", "tom");
  const press = await asset(s, site, "Press 4", "A-0042");
  const filler = await asset(s, site, "Filler", "A-0043");
  const lathe = await asset(s, site, "Lathe", null);
  const bPress = await asset(s, siteB.entity_id, "B Press", "B-0001");
  s.clock.advance(1000);
  return { s, site, siteB: siteB.entity_id, admin, manager, tech, press, filler, lathe, bPress };
}

// ----- calls ------------------------------------------------------------------------------------

interface Made {
  board: BoardSummary;
  url: string;
  secret: string;
}

async function post(
  c: TestClient,
  body: unknown,
): Promise<{ status: number; body: Json; res: Response }> {
  const res = await c.fetch("/api/admin/boards", { method: "POST", body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : {}, res };
}

/** A board through the admin route; fails the test when it is refused. */
async function board(w: World, siteId = w.site, name = "Hall A wall"): Promise<Made> {
  const r = await post(w.admin, { site_id: siteId, name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const body = r.body as unknown as { board: BoardSummary; url: string };
  const secret = /#t=(.+)$/.exec(body.url)?.[1] ?? "";
  return { board: body.board, url: body.url, secret };
}

interface Polled {
  status: number;
  body: Json;
  headers: Headers;
}

async function poll(w: World, secret: string | null, headers: Json = {}): Promise<Polled> {
  const res = await w.s.app.request("/api/board/data", {
    headers: {
      ...(secret === null ? {} : { Authorization: `Bearer ${secret}` }),
      ...(headers as Record<string, string>),
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Json) : {},
    headers: res.headers,
  };
}

const data = async (w: World, secret: string): Promise<BoardData> => {
  const p = await poll(w, secret);
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  return p.body as unknown as BoardData;
};

const rowOf = (w: World, id: string): BoardRow =>
  w.s.runtime.db.get<BoardRow>("SELECT * FROM board_device WHERE id = $id", { id }) as BoardRow;

const audits = (w: World, what: string) =>
  w.s.runtime.listAudit(1000).filter((e) => e.what === what);

// ----- seeding a plant --------------------------------------------------------------------------

async function stop(
  w: World,
  assetId: string,
  agoMs: number,
  extra: Record<string, unknown> = {},
  siteId = w.site,
): Promise<string> {
  const at = T0 - agoMs;
  const r = rec(
    "downtime_event",
    { site_id: siteId, asset_id: assetId, started_at: at, reason: "breakdown", ...extra },
    at,
  );
  await seed(w.s, [r]);
  return r.entity_id;
}

/** A work order created `open` (the engine's rule) and moved along the allowed path to `status`. */
async function order(
  w: World,
  fields: Record<string, unknown>,
  siteId = w.site,
): Promise<{ id: string }> {
  const { status, ...rest } = fields;
  const r = rec(
    "work_order",
    { site_id: siteId, title: "Fix", priority: "medium", ...rest },
    w.s.clock.now(),
  );
  await seed(w.s, [r]);
  const step = async (payload: Record<string, unknown>) => {
    w.s.clock.advance(5);
    await seed(w.s, [rec("work_order", payload, w.s.clock.now(), "update", r.entity_id)]);
  };
  if (
    status === "in_progress" ||
    status === "on_hold" ||
    status === "done" ||
    status === "closed"
  ) {
    await step({ status: "in_progress" });
  }
  if (status === "on_hold") await step({ status: "on_hold", hold_reason: "waiting_parts" });
  if (status === "done" || status === "closed") {
    await step({ status: "done", closed_at: w.s.clock.now() });
  }
  if (status === "closed") await step({ status: "closed" });
  return { id: r.entity_id };
}

/** A request created `new` (a missing status reads as `new`) and triaged to `status` when one is asked for. */
async function request(
  w: World,
  fields: Record<string, unknown>,
  siteId = w.site,
): Promise<{ id: string }> {
  const { status, ...rest } = fields;
  const r = rec(
    "request",
    { site_id: siteId, title: "Noise", priority: "medium", ...rest },
    w.s.clock.now(),
  );
  await seed(w.s, [r]);
  const triage = async (payload: Record<string, unknown>) => {
    w.s.clock.advance(5);
    await seed(w.s, [rec("request", payload, w.s.clock.now(), "update", r.entity_id)]);
  };
  if (status === "accepted") {
    const wo = await order(w, { title: "From request" }, siteId);
    await triage({ status: "accepted", work_order_id: wo.id });
  } else if (status === "merged") {
    const into = await request(w, { title: "Merged into" }, siteId);
    await triage({ status: "merged", merged_into_id: into.id });
  } else if (status === "rejected") {
    await triage({ status: "rejected", reject_reason: "Not a fault" });
  }
  return { id: r.entity_id };
}

// ----- the admin routes -------------------------------------------------------------------------

describe("the admin routes (contracts §160.2)", () => {
  it("are for admins only: a manager, a technician and a caller with no session are refused", async () => {
    const w = await world();
    const made = await board(w);
    for (const who of [w.manager, w.tech]) {
      expect((await who.fetch("/api/admin/boards")).status).toBe(403);
      expect((await post(who, { site_id: w.site, name: "x" })).status).toBe(403);
      expect(
        (await who.fetch(`/api/admin/boards/${made.board.id}`, { method: "DELETE" })).status,
      ).toBe(403);
    }
    expect((await w.s.app.request("/api/admin/boards")).status).toBe(401);
    expect(rowOf(w, made.board.id).revoked_at).toBeNull();
  });

  it("make a board for a live site: the address holds the secret once, the table its hash and hint, the list neither", async () => {
    const w = await world();
    const r = await post(w.admin, { site_id: w.site, name: "  Hall A wall  " });
    expect(r.status).toBe(201);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    const { board: b, url } = r.body as unknown as { board: BoardSummary; url: string };
    const match = /^http:\/\/localhost\/board#t=(lkboard_[A-Za-z0-9_-]{43})$/.exec(url);
    expect(match, url).not.toBeNull();
    const secret = match?.[1] ?? "";
    expect(BOARD_SECRET_RE.test(secret)).toBe(true);
    expect(b).toMatchObject({
      name: "Hall A wall",
      site_id: w.site,
      hint: secret.slice(8, 12),
      created_by: w.admin.person_id,
      last_seen_at: null,
      revoked_at: null,
    });
    // The row holds the hash of the secret in its own domain, never the secret.
    const row = rowOf(w, b.id);
    expect(row.token_hash).toBe(
      createHash("sha256").update(`lk-board:${secret}`, "utf8").digest("hex"),
    );
    expect(row.token_hash).toBe(boardSecretHash(secret));
    expect(JSON.stringify(row)).not.toContain(secret);
    const list = await w.admin.fetch("/api/admin/boards");
    expect(list.headers.get("cache-control")).toBe("no-store");
    const text = await list.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain(row.token_hash);
    expect(text).not.toContain("token_hash");
    expect((JSON.parse(text) as { boards: BoardSummary[] }).boards[0]?.site_name).toBe("Main site");
    // The audit names the board, never the secret.
    const created = audits(w, "board_created");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      who: w.admin.person_id,
      detail: { board_id: b.id, site_id: w.site, name: "Hall A wall", hint: b.hint },
    });
    expect(JSON.stringify(created[0])).not.toContain(secret);
  });

  it("use the plant's public address when it has one", async () => {
    const w = await world({ publicUrl: "https://plant.example:8420/" });
    const made = await board(w);
    expect(made.url.startsWith("https://plant.example:8420/board#t=lkboard_")).toBe(true);
  });

  it("refuse a bad body (400 invalid) and a site that is not live (404 site_not_found)", async () => {
    const w = await world();
    for (const body of [
      {},
      { site_id: w.site },
      { name: "x" },
      { site_id: w.site, name: "   " },
      { site_id: w.site, name: "x".repeat(81) },
      { site_id: 7, name: "x" },
    ]) {
      const r = await post(w.admin, body);
      expect([r.status, r.body.error], JSON.stringify(body)).toEqual([400, "invalid"]);
    }
    expect(await post(w.admin, { site_id: ulid(1), name: "x" })).toMatchObject({
      status: 404,
      body: { error: "site_not_found" },
    });
    expect((await post(w.admin, { site_id: w.site, name: "x".repeat(80) })).status).toBe(201);
    expect(w.s.runtime.db.all("SELECT id FROM board_device")).toHaveLength(1);
  });

  it("revoke: 204, also again without a second audit row; an unknown board is 404; the list shows who and when, newest first", async () => {
    const w = await world();
    const a = await board(w, w.site, "First");
    w.s.clock.advance(1000);
    const b = await board(w, w.siteB, "Second");
    expect(
      (await w.admin.fetch(`/api/admin/boards/${a.board.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    w.s.clock.advance(1000);
    expect(
      (await w.admin.fetch(`/api/admin/boards/${a.board.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect((await w.admin.fetch(`/api/admin/boards/${ulid(5)}`, { method: "DELETE" })).status).toBe(
      404,
    );
    expect(audits(w, "board_revoked")).toHaveLength(1);
    expect(audits(w, "board_revoked")[0]).toMatchObject({
      who: w.admin.person_id,
      detail: { board_id: a.board.id, site_id: w.site },
    });
    const list = (await (await w.admin.fetch("/api/admin/boards")).json()) as {
      boards: BoardSummary[];
    };
    expect(list.boards.map((x) => x.name)).toEqual(["Second", "First"]);
    expect(list.boards[0]).toMatchObject({
      id: b.board.id,
      site_name: "Plant B",
      revoked_at: null,
    });
    expect(list.boards[1]).toMatchObject({ revoked_by: w.admin.person_id });
    expect(list.boards[1]?.revoked_at).not.toBeNull();
  });
});

// ----- the gate ---------------------------------------------------------------------------------

describe("the gate of the data route (contracts §160.3)", () => {
  it("answers one 401 for no header, a malformed secret, an unknown one, a revoked one and a site that is gone", async () => {
    const w = await world();
    const live = await board(w);
    const revoked = await board(w, w.site, "Old");
    await w.admin.fetch(`/api/admin/boards/${revoked.board.id}`, { method: "DELETE" });
    const gone = await board(w, w.siteB, "B wall");
    await seed(w.s, [
      rec("site", { deleted_at: w.s.clock.now() }, w.s.clock.now(), "delete", w.siteB),
    ]);
    const unknown = `lkboard_${"A".repeat(43)}`;
    const refused = [
      await poll(w, null),
      await poll(w, "nope"),
      await poll(w, live.secret.replace("lkboard_", "lkdev_")),
      await poll(w, `${live.secret}x`),
      await poll(w, unknown),
      await poll(w, revoked.secret),
      await poll(w, gone.secret),
    ];
    for (const p of refused) {
      expect([p.status, p.body]).toEqual([401, { error: "unauthorized" }]);
      expect(p.headers.get("cache-control")).toBe("no-store");
    }
    // A header that is not a Bearer at all, and the secret in the query string.
    const basic = await w.s.app.request("/api/board/data", {
      headers: { Authorization: `Basic ${live.secret}` },
    });
    expect(basic.status).toBe(401);
    const query = await w.s.app.request(`/api/board/data?token=${live.secret}`);
    expect(query.status).toBe(401);
    // The one live board still opens.
    expect((await poll(w, live.secret)).status).toBe(200);
  });

  it("sends no store, no referrer and no sniffing headers, on the answer and on the refusal", async () => {
    const w = await world();
    const made = await board(w);
    for (const p of [await poll(w, made.secret), await poll(w, `lkboard_${"B".repeat(43)}`)]) {
      expect(p.headers.get("cache-control")).toBe("no-store");
      expect(p.headers.get("referrer-policy")).toBe("no-referrer");
      expect(p.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("touches last_seen_at at most a minute apart, and does not audit a poll", async () => {
    const w = await world();
    const made = await board(w);
    expect(rowOf(w, made.board.id).last_seen_at).toBeNull();
    await poll(w, made.secret);
    const first = rowOf(w, made.board.id).last_seen_at;
    expect(first).toBe(w.s.clock.now());
    w.s.clock.advance(10_000);
    await poll(w, made.secret);
    expect(rowOf(w, made.board.id).last_seen_at).toBe(first);
    w.s.clock.advance(61_000);
    await poll(w, made.secret);
    expect(rowOf(w, made.board.id).last_seen_at).toBe(w.s.clock.now());
    expect(audits(w, "board_refused")).toEqual([]);
  });

  it("limits a board to 30 requests a minute (429 + Retry-After), and lets it on the next minute", async () => {
    const w = await world();
    const made = await board(w);
    for (let i = 0; i < BOARD_REQUESTS; i += 1) {
      expect((await poll(w, made.secret)).status, `request ${i}`).toBe(200);
    }
    const over = await poll(w, made.secret);
    expect([over.status, over.body]).toEqual([429, { error: "rate_limited" }]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    w.s.clock.advance(BOARD_WINDOW_MS + 1000);
    expect((await poll(w, made.secret)).status).toBe(200);
  });

  it("limits refused tries to 20 per address per 10 minutes (429), audits the first refusal of a window with its reason and never the secret, and still opens for a good secret", async () => {
    const w = await world();
    const made = await board(w);
    const revoked = await board(w, w.site, "Old");
    await w.admin.fetch(`/api/admin/boards/${revoked.board.id}`, { method: "DELETE" });
    const bad = `lkboard_${"C".repeat(43)}`;
    expect((await poll(w, revoked.secret)).status).toBe(401);
    for (let i = 1; i < BOARD_ADDRESS_ATTEMPTS; i += 1) {
      expect((await poll(w, bad)).status, `try ${i}`).toBe(401);
    }
    const over = await poll(w, bad);
    expect([over.status, over.body]).toEqual([429, { error: "rate_limited" }]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    // The limit is on refused tries: a board that is right still gets its answer.
    expect((await poll(w, made.secret)).status).toBe(200);
    // One audit row for the window: the first refusal (a revoked board), its reason, the board — no secret.
    const refusals = audits(w, "board_refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.detail).toEqual({ reason: "revoked", board_id: revoked.board.id });
    expect(JSON.stringify(refusals)).not.toContain(revoked.secret);
    w.s.clock.advance(BOARD_ADDRESS_WINDOW_MS + 1000);
    expect((await poll(w, bad)).status).toBe(401);
    expect(audits(w, "board_refused")).toHaveLength(2);
    expect(audits(w, "board_refused")[0]?.detail).toEqual({ reason: "unknown" });
  });
});

// ----- the separation, both ways ----------------------------------------------------------------

describe("the board secret opens this route and nothing else, and nothing else opens it (contracts §160.3)", () => {
  it("a board secret is refused by the session, REST, MCP, sync, admin, device and calendar routes", async () => {
    const w = await world();
    const { secret } = await board(w);
    const auth = { Authorization: `Bearer ${secret}` };
    const call = async (method: string, path: string): Promise<number> =>
      (
        await w.s.app.request(path, {
          method,
          headers: { ...auth, "Content-Type": "application/json" },
          body: method === "GET" ? undefined : "{}",
        })
      ).status;
    for (const [method, path] of [
      ["GET", "/api/session"],
      ["GET", "/api/v1/me"],
      ["GET", "/api/v1/assets"],
      ["POST", "/api/mcp"],
      ["GET", "/sync/pull"],
      ["GET", "/sync/bootstrap"],
      ["POST", "/sync/push"],
      ["GET", "/api/admin/boards"],
      ["GET", "/api/admin/nodes"],
      ["POST", "/api/lk/v1/hello"],
      ["POST", "/api/lk/v1/events"],
      ["POST", "/api/session/calendar-link"],
    ] as const) {
      expect([401, 403], `${method} ${path}`).toContain(await call(method, path));
    }
    // The secret in a calendar address is just an unknown calendar token: the same 404 as any.
    expect((await w.s.app.request(`/api/calendar/${secret}.ics`)).status).toBe(404);
    // A board is not a node: the admin's list of devices does not hold it.
    const nodes = await (await w.admin.fetch("/api/admin/nodes")).text();
    expect(nodes).not.toContain("lkboard");
  });

  it("a person's session token, a REST token, a calendar token and a device-link secret do not open the board data", async () => {
    const w = await world();
    const made = await board(w);
    const lkdev = await w.admin.fetch("/api/admin/lk-devices", {
      method: "POST",
      body: JSON.stringify({ asset_id: w.press, name: "Press panel" }),
    });
    expect(lkdev.status).toBe(201);
    const { secret: deviceSecret } = (await lkdev.json()) as { secret: string };
    const tokens = [
      w.admin.token,
      w.tech.token,
      (await tokenFor(w.s, w.admin.person_id, "read")).secret,
      (await tokenFor(w.s, w.admin.person_id, "write")).secret,
      (await tokenFor(w.s, w.tech.person_id, "calendar")).secret,
      deviceSecret,
    ];
    for (const token of tokens) {
      const p = await poll(w, token);
      expect([p.status, p.body], token.slice(0, 8)).toEqual([401, { error: "unauthorized" }]);
    }
    expect((await poll(w, made.secret)).status).toBe(200);
  });

  it("a station's PIN-session token does not open it either, and a board secret does not open the station", async () => {
    const w = await stationWorld();
    const made = await w.admin.fetch("/api/admin/boards", {
      method: "POST",
      body: JSON.stringify({ site_id: w.site, name: "Line 1 wall" }),
    });
    expect(made.status).toBe(201);
    const url = ((await made.json()) as { url: string }).url;
    const secret = /#t=(.+)$/.exec(url)?.[1] ?? "";
    const signedIn = await pinSignIn(w, w.ann, "1234");
    expect(signedIn.status).toBe(200);
    const stationToken = String(signedIn.body.token);
    const ask = (token: string, path: string) =>
      w.s.app.request(path, { headers: { Authorization: `Bearer ${token}` } });
    expect((await ask(stationToken, "/api/board/data")).status).toBe(401);
    expect((await ask(secret, "/api/board/data")).status).toBe(200);
    expect((await ask(secret, "/sync/pull")).status).toBe(401);
    expect((await ask(stationToken, "/sync/pull")).status).toBe(200);
  });
});

// ----- what the answer holds --------------------------------------------------------------------

/** Every key of every object of a parsed answer, as `path.key`, sorted and without list positions. */
function keyPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((v) => keyPaths(v, prefix)))];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => [
    `${prefix}${k}`,
    ...keyPaths(v, `${prefix}${k}.`),
  ]);
}

describe("what the board shows (contracts §160.4)", () => {
  it("shows the machines of its site that are down: one row per machine from its earliest stop, longest first; ended, removed and other sites' stops are absent", async () => {
    const w = await world();
    const def = rec(
      "downtime_reason_def",
      { label: "Mould change", planned: false },
      w.s.clock.now(),
    );
    await seed(w.s, [def]);
    // Press: two phones offline -> one row from the earlier stop (a breakdown).
    await stop(w, w.press, 3 * HOUR, { reason: "breakdown" });
    await stop(w, w.press, HOUR, { reason: "planned" });
    await stop(w, w.filler, 30 * MIN, { reason: "other", reason_def_id: def.entity_id });
    await stop(w, w.lathe, 10 * MIN, { reason: "unspecified" });
    // absent: an ended stop, a removed one, another site's
    await stop(w, w.lathe, 5 * HOUR, { ended_at: w.s.clock.now() - 4 * HOUR });
    const removed = await stop(w, w.filler, 9 * HOUR);
    await seed(w.s, [
      rec("downtime_event", { deleted_at: w.s.clock.now() }, w.s.clock.now(), "delete", removed),
    ]);
    await stop(w, w.bPress, 8 * HOUR, {}, w.siteB);
    const { secret } = await board(w);
    const now = w.s.clock.now();
    const out = await data(w, secret);
    expect(out.down.total).toBe(3);
    expect(out.down.more).toBe(0);
    expect(out.down.items).toEqual([
      {
        machine: { code: "A-0042", name: "Press 4" },
        reason: "breakdown",
        reason_label: null,
        since: T0 - 3 * HOUR,
      },
      {
        machine: { code: "A-0043", name: "Filler" },
        reason: "other",
        reason_label: "Mould change",
        since: T0 - 30 * MIN,
      },
      {
        machine: { code: expect.stringMatching(/^A-\d+$/), name: "Lathe" },
        reason: "unspecified",
        reason_label: null,
        since: T0 - 10 * MIN,
      },
    ]);
    expect(out.now).toBe(now);
    expect(out.v).toBe(1);
    expect(out.build).toBe("0.1.0-test");
  });

  it("shows open work orders (open, in progress, on hold), critical first, then the longest waiting; done, closed, removed and other sites' are absent", async () => {
    const w = await world();
    const at = (n: number) => w.s.clock.advance(n * MIN);
    const mk = async (title: string, priority: string, extra: Record<string, unknown> = {}) => {
      at(1);
      return order(w, { title, priority, asset_id: w.press, ...extra });
    };
    await mk("Medium A", "medium");
    await mk("Low A", "low");
    await mk("Critical A", "critical");
    await mk("High A", "high", { status: "in_progress" });
    await mk("Critical B", "critical", { status: "on_hold" });
    await mk("Medium B", "medium");
    await mk("Done one", "critical", { status: "done" });
    await mk("Closed one", "critical", { status: "closed" });
    const gone = await mk("Removed", "critical");
    await seed(w.s, [
      rec("work_order", { deleted_at: w.s.clock.now() }, w.s.clock.now(), "delete", gone.id),
    ]);
    await order(w, { title: "At B" }, w.siteB);
    const { secret } = await board(w);
    const out = await data(w, secret);
    expect(out.orders.items.map((o) => o.title)).toEqual([
      "Critical A",
      "Critical B",
      "High A",
      "Medium A",
      "Medium B",
      "Low A",
    ]);
    expect(out.orders.total).toBe(6);
    expect(out.orders.items[1]).toMatchObject({
      priority: "critical",
      status: "on_hold",
      machine: { code: "A-0042", name: "Press 4" },
    });
    expect(out.orders.items[2]?.status).toBe("in_progress");
    expect(out.orders.items[0]?.number).toMatch(/^WO-\d+$/);
  });

  it("shows new requests only, by priority then the longest waiting; accepted, merged, rejected, removed and other sites' are absent", async () => {
    const w = await world();
    const mk = async (title: string, extra: Record<string, unknown> = {}) => {
      w.s.clock.advance(MIN);
      return request(w, { title, ...extra });
    };
    await mk("Old medium");
    await mk("Newer high", { priority: "high" });
    await mk("Newest medium", { asset_id: w.lathe });
    await mk("Accepted", { status: "accepted" });
    await mk("Merged", { status: "merged" });
    await mk("Rejected", { status: "rejected" });
    const gone = await mk("Removed");
    await seed(w.s, [
      rec("request", { deleted_at: w.s.clock.now() }, w.s.clock.now(), "delete", gone.id),
    ]);
    await request(w, { title: "At B" }, w.siteB);
    const { secret } = await board(w);
    const out = await data(w, secret);
    expect(out.requests.items.map((r) => r.title)).toEqual([
      "Newer high",
      "Old medium",
      "Newest medium",
      // the request another was merged into is itself still new
      "Merged into",
    ]);
    expect(out.requests.items[2]?.machine).toEqual({
      code: expect.stringMatching(/^A-\d+$/),
      name: "Lathe",
    });
    expect(out.requests.items[0]?.machine).toBeNull();
    expect(out.requests.items[0]?.number).toMatch(/^REQ-\d+$/);
    expect(out.requests.total).toBe(4);
  });

  it("caps the lists at 12 machines, 12 orders and 8 requests and says how many more there are", async () => {
    const w = await world();
    const machines: string[] = [];
    for (let i = 0; i < 15; i += 1) machines.push(await asset(w.s, w.site, `M${i}`, `C-${i}`));
    for (const [i, m] of machines.entries()) await stop(w, m, (i + 1) * MIN);
    for (let i = 0; i < 14; i += 1) await order(w, { title: `Order ${i}` });
    for (let i = 0; i < 11; i += 1) await request(w, { title: `Request ${i}` });
    const { secret } = await board(w);
    const out = await data(w, secret);
    expect(out.down.items).toHaveLength(BOARD_DOWN_MAX);
    expect([out.down.total, out.down.more]).toEqual([15, 3]);
    // the longest down are the ones that stay
    expect(out.down.items[0]?.machine.code).toBe("C-14");
    expect(out.orders.items).toHaveLength(BOARD_ORDERS_MAX);
    expect([out.orders.total, out.orders.more]).toEqual([14, 2]);
    expect(out.requests.items).toHaveLength(BOARD_REQUESTS_MAX);
    expect([out.requests.total, out.requests.more]).toEqual([11, 3]);
    // exactly at the cap: nothing more
    const w2 = await world();
    for (let i = 0; i < BOARD_REQUESTS_MAX; i += 1) await request(w2, { title: `R${i}` });
    const exact = await data(w2, (await board(w2)).secret);
    expect([exact.requests.items.length, exact.requests.total, exact.requests.more]).toEqual([
      8, 8, 0,
    ]);
  });

  it("cuts long text with an ellipsis, makes line breaks and control characters spaces, and keeps an astral character whole", async () => {
    const w = await world();
    const long = await asset(w.s, w.site, `Grinder ${"G".repeat(100)}`, `CODE-${"9".repeat(40)}`);
    await stop(w, long, MIN);
    await order(w, { title: `Line one\nline\ttwo\u0007${"x".repeat(150)}` });
    await request(w, { title: `${"😀".repeat(60)}` });
    const { secret } = await board(w);
    const out = await data(w, secret);
    const m = out.down.items[0]?.machine;
    expect(m?.name.length).toBe(60);
    expect(m?.name.endsWith("…")).toBe(true);
    expect(m?.code?.length).toBe(24);
    expect(m?.code?.endsWith("…")).toBe(true);
    const title = out.orders.items[0]?.title ?? "";
    expect(title.length).toBeLessThanOrEqual(BOARD_TITLE_MAX);
    expect(title.endsWith("…")).toBe(true);
    expect(title.startsWith("Line one line two xxx")).toBe(true);
    expect(/\p{Cc}/u.test(title)).toBe(false);
    const emoji = out.requests.items[0]?.title ?? "";
    expect(emoji.length).toBeLessThanOrEqual(BOARD_TITLE_MAX);
    expect([...emoji].every((ch) => ch === "😀" || ch === "…")).toBe(true);
  });

  it("names the site's own language and zone: Spanish for es-MX, UTC for a zone nobody knows, English otherwise", async () => {
    const w = await world();
    const a = await data(w, (await board(w, w.site)).secret);
    expect(a.site).toEqual({
      name: "Main site",
      timezone: "America/Los_Angeles",
      locale: "en",
    });
    const b = await data(w, (await board(w, w.siteB)).secret);
    expect(b.site).toEqual({ name: "Plant B", timezone: "UTC", locale: "es" });
    // a board shows its own site only
    await stop(w, w.bPress, HOUR, {}, w.siteB);
    expect((await data(w, (await board(w, w.siteB)).secret)).down.total).toBe(1);
    expect((await data(w, (await board(w, w.site)).secret)).down.total).toBe(0);
  });

  it("keeps the answer to an allow-list: no description, cause, action, person, contact, cost or record id, however the records are filled in", async () => {
    const w = await world();
    const def = rec(
      "downtime_reason_def",
      { label: "Mould change", planned: false },
      w.s.clock.now(),
    );
    await seed(w.s, [def]);
    await stop(w, w.press, HOUR, {
      reason: "other",
      reason_def_id: def.entity_id,
      note: "SECRET-NOTE call Bob 555-0101",
      reported_by: w.tech.person_id,
    });
    await order(w, {
      title: "Replace belt",
      asset_id: w.press,
      description: "SECRET-DESCRIPTION",
      cause: "SECRET-CAUSE",
      action: "SECRET-ACTION",
      assignee_id: w.tech.person_id,
      helper_ids: [w.manager.person_id],
      due_at: w.s.clock.now() + HOUR,
    });
    await request(w, {
      title: "Noise at the press",
      asset_id: w.press,
      description: "SECRET-REQUEST-TEXT",
      reporter_id: w.tech.person_id,
      reporter_name: "SECRET-NAME Zed",
      reporter_contact: "zed@example.com 555-0102",
    });
    const { secret, board: b } = await board(w);
    const p = await poll(w, secret);
    expect(p.status).toBe(200);
    const text = JSON.stringify(p.body);
    for (const marker of [
      "SECRET",
      "Tom Tech",
      "Mia Manager",
      "Bob",
      "Zed",
      "555-",
      "zed@",
      "example.com",
      w.tech.person_id,
      w.manager.person_id,
      w.site,
      w.press,
      b.id,
      secret,
    ]) {
      expect(text, marker).not.toContain(marker);
    }
    // no record id of any kind
    expect(text).not.toMatch(/[0-9A-HJKMNP-TV-Z]{26}/);
    expect(keyPaths(p.body).sort()).toEqual(
      [
        "build",
        "down",
        "down.items",
        "down.items.machine",
        "down.items.machine.code",
        "down.items.machine.name",
        "down.items.reason",
        "down.items.reason_label",
        "down.items.since",
        "down.more",
        "down.total",
        "now",
        "orders",
        "orders.items",
        "orders.items.machine",
        "orders.items.machine.code",
        "orders.items.machine.name",
        "orders.items.number",
        "orders.items.priority",
        "orders.items.status",
        "orders.items.title",
        "orders.more",
        "orders.total",
        "requests",
        "requests.items",
        "requests.items.machine",
        "requests.items.machine.code",
        "requests.items.machine.name",
        "requests.items.number",
        "requests.items.priority",
        "requests.items.title",
        "requests.more",
        "requests.total",
        "site",
        "site.locale",
        "site.name",
        "site.timezone",
        "v",
      ].sort(),
    );
  });

  it("is a live view: a stop that ends and a work order that is done leave the next answer", async () => {
    const w = await world();
    const id = await stop(w, w.press, HOUR);
    const o = await order(w, { title: "Fix press", asset_id: w.press });
    const { secret } = await board(w);
    let out = await data(w, secret);
    expect([out.down.total, out.orders.total]).toEqual([1, 1]);
    w.s.clock.advance(MIN);
    await seed(w.s, [
      rec("downtime_event", { ended_at: w.s.clock.now() }, w.s.clock.now(), "update", id),
      rec("work_order", { status: "in_progress" }, w.s.clock.now(), "update", o.id),
    ]);
    w.s.clock.advance(5);
    await seed(w.s, [
      rec(
        "work_order",
        { status: "done", closed_at: w.s.clock.now() },
        w.s.clock.now(),
        "update",
        o.id,
      ),
    ]);
    out = await data(w, secret);
    expect([out.down.total, out.orders.total]).toEqual([0, 0]);
    expect(out.down.items).toEqual([]);
  });
});

// ----- a restore --------------------------------------------------------------------------------

describe("a restore keeps revocations (contracts §160.3)", () => {
  it("a board revoked after the snapshot stays revoked; one made after it is gone and its screen gets 401", async () => {
    const w = await world();
    const kept = await board(w, w.site, "Kept");
    const also = await board(w, w.site, "Also");
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    const late = await board(w, w.site, "Late");
    expect(
      (await w.admin.fetch(`/api/admin/boards/${kept.board.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    w.s.clock.advance(1000);
    const res = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in res).toBe(false);
    const row = rowOf(w, kept.board.id);
    expect(row.revoked_at).not.toBeNull();
    expect(row.revoked_by).toBe(w.admin.person_id);
    expect((await poll(w, kept.secret)).status).toBe(401);
    expect(rowOf(w, also.board.id).revoked_at).toBeNull();
    expect((await poll(w, also.secret)).status).toBe(200);
    expect(
      w.s.runtime.db.all("SELECT id FROM board_device WHERE id = $id", { id: late.board.id }),
    ).toEqual([]);
    expect((await poll(w, late.secret)).status).toBe(401);
  });
});
