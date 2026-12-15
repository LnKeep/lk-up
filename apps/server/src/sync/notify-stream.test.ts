// Contracts §174: the server's notification stream for phones. Part 1a, with the app's session —
// `GET /api/notify/stream` (frames, resume, the credential checked before each frame, limits),
// presence and `POST /api/notify/ack`; part 1b, with the phone token (an API token of scope `notify`,
// the last section of this file). Through `app.request` with the test server's short keep-alive
// (50 ms); the Bun socket is `scripts/sse-idle-under-bun.ts`.

import { NOTIFY_SCOPE, type Role, ulid } from "@lkup/schema";
import { ClientNode, type EditableState, generateKeyPair } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ADDRESS_ATTEMPTS, API_TOKEN_REQUESTS } from "./api-guard.ts";
import { api, rec, tokenFor } from "./api-testkit.ts";
import { PHONE_TOKEN_NAME, phoneTokensOf } from "./api-tokens.ts";
import { getNodeRow } from "./auth.ts";
import { PHONE_TOKEN_ISSUES } from "./notify-routes.ts";
import {
  ACKS_KEPT_PER_DEVICE,
  APP_STREAMS_PER_DEVICE,
  type CreatedNotification,
  NOTIFY_CONNECTS_PER_MINUTE,
  NotifyStreams,
  STREAMS_PER_PERSON,
  type StreamEnd,
  type StreamSink,
} from "./notify-stream.ts";
import { notificationLine, recordPath } from "./notify-texts.ts";
import { serverPolicies } from "./policies.ts";
import { pinSignIn, stationServers, stationWorld } from "./station-testkit.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
const open: Sse[] = [];
afterEach(async () => {
  for (const sse of open.splice(0)) await sse.cancel();
  for (const s of servers.splice(0)) s.destroy();
  for (const s of stationServers.splice(0)) s.destroy();
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID with the given time (the library's `ulid()` never goes back in time), as a sweep derives them. */
function ulidAt(ms: number, n = 0): string {
  let t = ms;
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD.charAt(t % 32) + time;
    t = Math.floor(t / 32);
  }
  return time + String(n).padStart(16, "0");
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ----- reading a stream the way a client does -----

interface Block {
  id?: string;
  event?: string;
  data?: string;
  retry?: string;
  comment?: string;
}

/** One open stream: the blocks received so far, read as `EventSource` or `curl -N` would. */
class Sse {
  readonly blocks: Block[] = [];
  readonly status: number;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private inflight: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | null = null;
  private buffer = "";
  private ended = false;
  /** When each block arrived (ms). */
  readonly at: number[] = [];

  constructor(readonly res: Response) {
    this.status = res.status;
    this.reader = (res.body as ReadableStream<Uint8Array>).getReader();
  }

  get done(): boolean {
    return this.ended;
  }

  /** The `notification` frames, parsed. */
  get frames(): Array<Record<string, unknown>> {
    return this.blocks
      .filter((b) => b.event === "notification")
      .map((b) => JSON.parse(b.data ?? "{}") as Record<string, unknown>);
  }

  get ids(): string[] {
    return this.blocks.filter((b) => b.event === "notification").map((b) => b.id ?? "");
  }

  get ready(): { backlog: number } | null {
    const b = this.blocks.find((x) => x.event === "ready");
    return b ? (JSON.parse(b.data ?? "{}") as { backlog: number }) : null;
  }

  get keepAlives(): number {
    return this.blocks.filter((b) => b.comment === "keep-alive").length;
  }

  private parse(): void {
    for (;;) {
      const end = this.buffer.indexOf("\n\n");
      if (end < 0) return;
      const raw = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      const block: Block = {};
      for (const line of raw.split("\n")) {
        if (line.startsWith(":")) block.comment = line.slice(1).trim();
        else if (line.startsWith("id: ")) block.id = line.slice(4);
        else if (line.startsWith("event: ")) block.event = line.slice(7);
        else if (line.startsWith("data: ")) block.data = line.slice(6);
        else if (line.startsWith("retry: ")) block.retry = line.slice(7);
      }
      this.blocks.push(block);
      this.at.push(Date.now());
    }
  }

  private async pump(deadline: number): Promise<boolean> {
    if (this.ended) return true;
    this.inflight ??= this.reader.read();
    const left = Math.max(1, deadline - Date.now());
    const got = await Promise.race([this.inflight, sleep(left).then(() => null)]);
    if (got === null) return false;
    this.inflight = null;
    if (got.done) this.ended = true;
    else {
      this.buffer += this.decoder.decode(got.value, { stream: true });
      this.parse();
    }
    return true;
  }

  private dump(): string {
    return JSON.stringify(this.blocks);
  }

  /** Reads until `pred` holds. */
  async until(pred: (sse: Sse) => boolean, ms = 3000): Promise<this> {
    const deadline = Date.now() + ms;
    while (!pred(this)) {
      if (this.ended) throw new Error(`the stream ended: ${this.dump()}`);
      if (!(await this.pump(deadline))) throw new Error(`timed out: ${this.dump()}`);
    }
    return this;
  }

  /** Reads until the server closes the stream. */
  async untilEnd(ms = 3000): Promise<this> {
    const deadline = Date.now() + ms;
    while (!this.ended) {
      if (!(await this.pump(deadline))) throw new Error(`still open: ${this.dump()}`);
    }
    return this;
  }

  /** Reads through the next keep-alive comment (the stream had its say before it). */
  async quiet(): Promise<this> {
    const seen = this.keepAlives;
    return this.until((s) => s.keepAlives > seen);
  }

  async cancel(): Promise<void> {
    this.ended = true;
    await this.reader.cancel().catch(() => undefined);
  }
}

function connect(
  s: TestServer,
  token: string,
  headers: Record<string, string> = {},
  query = "",
): Promise<Response> {
  return Promise.resolve(
    s.app.request(`/api/notify/stream${query}`, {
      headers: { Authorization: `Bearer ${token}`, ...headers },
    }),
  );
}

/** Opens a stream that must be a 200 and keeps it for the `afterEach` to cancel. */
async function stream(
  s: TestServer,
  who: TestClient,
  headers: Record<string, string> = {},
): Promise<Sse> {
  const res = await connect(s, who.token, headers);
  expect(res.status).toBe(200);
  const sse = new Sse(res);
  open.push(sse);
  return sse;
}

// ----- the plant -----

async function phone(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(s.clock.now()),
    keys,
    policies: serverPolicies().policies,
    clock: s.clock,
  });
  const res = await s.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone", label: "Phone" },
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

interface Plant {
  s: TestServer;
  site: string;
  admin: TestClient;
  manager: TestClient;
  tom: TestClient;
  ann: TestClient;
  /** Invites a person to the main site and pairs their phone. */
  join: (name: string, role: Role) => Promise<TestClient>;
}

async function plant(opts: Parameters<typeof createTestServer>[0] = {}): Promise<Plant> {
  const s = await createTestServer(opts);
  servers.push(s);
  const admin = await phone(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const join = async (name: string, role: Role) =>
    phone(s, (await inviteFor(admin, name, role, site)).code);
  const manager = await join("Mia Manager", "manager");
  const tom = await join("Tom Tech", "technician");
  const ann = await join("Ann Tech", "technician");
  for (const c of [admin, manager, tom, ann]) await c.sync();
  return { s, site, admin, manager, tom, ann, join };
}

/** A local write that is pushed, with the notifications it caused committed. */
async function write(
  s: TestServer,
  client: TestClient,
  input: Parameters<ClientNode["localWrite"]>[0],
): Promise<string> {
  s.clock.advance(1000);
  const op = await client.node.localWrite(input);
  const out = await client.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
  await s.runtime.notifier.idle();
  return op.entity_id;
}

const assign = (site: string, to: TestClient, title = "Pump leaking") => ({
  entity: "work_order",
  kind: "create" as const,
  payload: { site_id: site, title, status: "open", assignee_id: to.person_id },
});

function rowsOf(s: TestServer, personId: string): EditableState[] {
  const out: EditableState[] = [];
  for (const st of s.runtime.authority.store.scan("notification")) {
    if (st.cls === "editable" && st.fields.person_id === personId) out.push(st);
  }
  return out.sort((a, b) => a.entity_id.localeCompare(b.entity_id));
}

/** A notification row written straight to the log, as the server would: any time, any id. */
async function note(
  s: TestServer,
  personId: string,
  over: { at?: number; id?: string; read?: boolean; entity_id?: string; title?: string } = {},
): Promise<string> {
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
        entity_id: over.entity_id ?? ulid(at),
        params: { number: "WO-9", title: over.title ?? "Belt" },
        read_at: over.read ? at : null,
        created_at: at,
        updated_at: at,
      },
    },
  ]);
  expect(done.rejected).toEqual([]);
  return id;
}

async function removeMembership(s: TestServer, admin: TestClient, personId: string): Promise<void> {
  const row = [...s.runtime.authority.store.scan("membership")].find(
    (m) => m.cls === "editable" && m.fields.person_id === personId && !m.fields.deleted_at,
  )?.entity_id as string;
  s.clock.advance(1000);
  await admin.node.localWrite({
    entity: "membership",
    entity_id: row,
    kind: "delete",
    payload: {},
  });
  expect((await admin.sync()).push?.rejected).toEqual([]);
}

async function setLocale(s: TestServer, personId: string, locale: string): Promise<void> {
  const done = await s.runtime.instanceOps([
    {
      entity: "person",
      entity_id: personId,
      kind: "update",
      payload: { locale, updated_at: s.clock.now() },
    },
  ]);
  expect(done.rejected).toEqual([]);
}

function siteName(s: TestServer, site: string): string {
  const st = s.runtime.authority.store.get("site", site);
  return st?.cls === "editable" ? String(st.fields.name) : "";
}

// ----- tests -----

describe("GET /api/notify/stream: the frame (contracts §174.2–174.3)", () => {
  it("Tom's stream gets the frame of a work order assigned to him, Ann's and the actor's nothing", async () => {
    const { s, site, manager, tom, ann } = await plant();
    const [forTom, forAnn, forManager] = [
      await stream(s, tom),
      await stream(s, ann),
      await stream(s, manager),
    ];
    for (const sse of [forTom, forAnn, forManager]) await sse.until((x) => x.ready !== null);
    expect(forTom.blocks[0]).toEqual({ retry: "5000" });
    expect(forTom.res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(forTom.res.headers.get("cache-control")).toBe("no-store");
    expect(forTom.ready).toEqual({ backlog: 0 });

    const wo = await write(s, manager, assign(site, tom));
    await forTom.until((x) => x.frames.length === 1);
    const [row] = rowsOf(s, tom.person_id);
    const params = row?.fields.params as Record<string, string | number | null>;
    expect(forTom.ids).toEqual([row?.entity_id]);
    expect(forTom.frames[0]).toEqual({
      id: row?.entity_id,
      kind: "wo_assigned",
      title: siteName(s, site),
      text: notificationLine("en", "wo_assigned", params),
      link: recordPath("work_order", wo),
      created_at: row?.fields.created_at,
      site_id: site,
    });
    expect(forTom.frames[0]?.text).toContain("WO-1");
    // Nothing for the others: each saw its keep-alive, and no notification.
    await forAnn.quiet();
    await forManager.quiet();
    expect(forAnn.frames).toEqual([]);
    expect(forManager.frames).toEqual([]);
  });

  it("speaks the person's language; without one, the connect's Accept-Language; else English", async () => {
    const { s, site, manager, tom, ann } = await plant();
    await setLocale(s, tom.person_id, "es-MX");
    const spanish = await stream(s, tom, { "Accept-Language": "en-US" });
    const byHeader = await stream(s, ann, { "Accept-Language": "es-ES,es;q=0.9,en;q=0.8" });
    const plain = await stream(s, manager);
    for (const sse of [spanish, byHeader, plain]) await sse.until((x) => x.ready !== null);
    await write(s, manager, assign(site, tom));
    await write(s, manager, assign(site, ann));
    await write(s, tom, {
      entity: "work_order",
      kind: "create",
      payload: { site_id: site, title: "Valve", status: "open", assignee_id: manager.person_id },
    });
    await spanish.until((x) => x.frames.length === 1);
    await byHeader.until((x) => x.frames.length === 1);
    await plain.until((x) => x.frames.length === 1);
    const params = (c: TestClient) =>
      rowsOf(s, c.person_id)[0]?.fields.params as Record<string, string | number | null>;
    expect(spanish.frames[0]?.text).toBe(notificationLine("es", "wo_assigned", params(tom)));
    expect(byHeader.frames[0]?.text).toBe(notificationLine("es", "wo_assigned", params(ann)));
    expect(plain.frames[0]?.text).toBe(notificationLine("en", "wo_assigned", params(manager)));
    expect(spanish.frames[0]?.text).not.toBe(notificationLine("en", "wo_assigned", params(tom)));
  });

  it("the title is the site's name, else the organization's, else LineKeeper Up; an org-wide record has no site", async () => {
    const { s, site, tom } = await plant();
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    const at = s.clock.now();
    // a part's notice names the part's site; a pending device is the organization's
    const device = ulid(at);
    await s.runtime.instanceOps([
      {
        entity: "notification",
        entity_id: ulid(at),
        kind: "create",
        payload: {
          person_id: tom.person_id,
          kind: "device_pending",
          entity: "pair_request",
          entity_id: device,
          params: { name: "Tablet", device: "phone", ip: "10.0.0.5" },
          read_at: null,
          created_at: at,
          updated_at: at,
        },
      },
    ]);
    await sse.until((x) => x.frames.length === 1);
    const org = [...s.runtime.authority.store.scan("org")][0] as EditableState;
    expect(sse.frames[0]).toMatchObject({
      kind: "device_pending",
      title: String(org.fields.name),
      link: "/settings/devices",
      site_id: null,
    });
    // a site's own notice (the digest) is that site's: its name, its id, the dashboard
    await s.runtime.instanceOps([
      {
        entity: "notification",
        entity_id: ulid(at + 1),
        kind: "create",
        payload: {
          person_id: tom.person_id,
          kind: "daily_digest",
          entity: "site",
          entity_id: site,
          params: { site: siteName(s, site) },
          read_at: null,
          created_at: at + 1,
          updated_at: at + 1,
        },
      },
    ]);
    await sse.until((x) => x.frames.length === 2);
    expect(sse.frames[1]).toMatchObject({
      kind: "daily_digest",
      title: siteName(s, site),
      link: "/",
      site_id: site,
    });
    // never more than the in-app line
    expect(Object.keys(sse.frames[1] ?? {}).sort()).toEqual(
      ["created_at", "id", "kind", "link", "site_id", "text", "title"].sort(),
    );
  });

  it("takes the session as a bearer or as ?token= (EventSource), after the version gate; a phone-token bearer is not a session", async () => {
    const { s, tom } = await plant();
    const viaQuery = await s.app.request(`/api/notify/stream?token=${tom.token}`);
    expect(viaQuery.status).toBe(200);
    open.push(new Sse(viaQuery));

    expect((await s.app.request("/api/notify/stream")).status).toBe(401);
    expect((await connect(s, "nope")).status).toBe(401);
    const old = await s.app.request(`/api/notify/stream?token=${tom.token}&v=0.1.9`);
    expect(old.status).toBe(426);
    // a `lkup_…` bearer takes the token path (an unknown one: 401 invalid_token); `?token=lkup_…` is a
    // session lookup (the phone-token section below has the rest)
    const token = `lkup_${"a".repeat(43)}`;
    const asBearer = await connect(s, token);
    expect(asBearer.status).toBe(401);
    expect(await asBearer.json()).toEqual({ error: "invalid_token" });
    const asQuery = await s.app.request(`/api/notify/stream?token=${token}`);
    expect(asQuery.status).toBe(401);
    expect(await asQuery.json()).toEqual({ error: "unauthorized" });
    // the sync feed is as it was
    const sync = await s.app.request(`/sync/sse?token=${tom.token}`);
    expect(sync.status).toBe(200);
    await sync.body?.cancel();
  });

  it("the keep-alive comes after the period and not before", async () => {
    const { s, tom } = await plant();
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    const readyAt = sse.at[sse.blocks.findIndex((b) => b.event === "ready")] ?? 0;
    await sse.until((x) => x.keepAlives >= 2);
    const first = sse.at[sse.blocks.findIndex((b) => b.comment === "keep-alive")] ?? 0;
    expect(first - readyAt).toBeGreaterThanOrEqual(45);
    expect(first - readyAt).toBeLessThan(1000);
  });
});

describe("Last-Event-ID: the backlog (contracts §174.4)", () => {
  it("a known id: the later unread rows, oldest first, then ready; not a read one, not one 8 days old", async () => {
    const { s, tom, ann } = await plant();
    const t0 = s.clock.now();
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(await note(s, tom.person_id, { at: t0 + i * 1000 }));
    const read = await note(s, tom.person_id, { at: t0 + 5000, read: true });
    const old = await note(s, tom.person_id, { at: t0 - 8 * DAY, id: ulid(t0 + 6000) });
    const others = await note(s, ann.person_id, { at: t0 + 7000 });
    const after = await note(s, tom.person_id, { at: t0 + 8000 });

    const sse = await stream(s, tom, { "Last-Event-ID": ids[1] ?? "" });
    await sse.until((x) => x.ready !== null);
    expect(sse.ids).toEqual([ids[2], ids[3], after]);
    expect(sse.ids).not.toContain(read);
    expect(sse.ids).not.toContain(old);
    expect(sse.ids).not.toContain(others);
    expect(sse.ready).toEqual({ backlog: 3 });
    // the frames come before `ready`
    expect(sse.blocks.findIndex((b) => b.event === "ready")).toBe(1 + 3);
    // a cursor on a read row works, too: the rows after it
    const second = await stream(s, tom, { "Last-Event-ID": read });
    await second.until((x) => x.ready !== null);
    expect(second.ids).toEqual([after]);
  });

  it("at most the 50 newest, oldest first", async () => {
    const { s, tom } = await plant();
    const t0 = s.clock.now();
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) ids.push(await note(s, tom.person_id, { at: t0 + i * 1000 }));
    const sse = await stream(s, tom, { "Last-Event-ID": ids[0] ?? "" });
    await sse.until((x) => x.ready !== null);
    expect(sse.ids).toEqual(ids.slice(5));
    expect(sse.ready).toEqual({ backlog: 50 });
  });

  it("orders by (created_at, id): a derived id from before the cursor's time still comes after it", async () => {
    const { s, tom } = await plant();
    const t0 = s.clock.now();
    const first = await note(s, tom.person_id, { at: t0 });
    // a sweep's id carries the sweep's time (earlier), the row was created later
    const derived = await note(s, tom.person_id, { at: t0 + 10, id: ulidAt(t0 - 60_000) });
    expect(derived < first).toBe(true);
    const sse = await stream(s, tom, { "Last-Event-ID": first });
    await sse.until((x) => x.ready !== null);
    expect(sse.ids).toEqual([derived]);
  });

  it("an unknown id, and another person's id, give the newest unread rows — no oracle; no header gives none", async () => {
    const { s, tom, ann } = await plant();
    const t0 = s.clock.now();
    const mine = [];
    for (let i = 0; i < 3; i++) mine.push(await note(s, tom.person_id, { at: t0 + i * 1000 }));
    await note(s, tom.person_id, { at: t0 + 4000, read: true });
    const annsRow = await note(s, ann.person_id, { at: t0 + 5000 });

    const unknown = await stream(s, tom, { "Last-Event-ID": ulid(t0) });
    const foreign = await stream(s, tom, { "Last-Event-ID": annsRow });
    const garbage = await stream(s, tom, { "Last-Event-ID": "x".repeat(300) });
    const none = await stream(s, tom);
    for (const sse of [unknown, foreign, garbage, none]) await sse.until((x) => x.ready !== null);
    expect(unknown.ids).toEqual(mine);
    expect(foreign.ids).toEqual(mine);
    expect(garbage.ids).toEqual(mine);
    expect(none.ids).toEqual([]);
    expect(none.ready).toEqual({ backlog: 0 });
    // Ann's own row is no secret to her, and no frame of Tom's contains it
    expect(foreign.frames.map((f) => f.id)).not.toContain(annsRow);
  });

  it("a row created while the backlog is read is sent once", async () => {
    const { s, tom } = await plant();
    const t0 = s.clock.now();
    const a = await note(s, tom.person_id, { at: t0 });
    const b = await note(s, tom.person_id, { at: t0 + 1000 });
    const c = await note(s, tom.person_id, { at: t0 + 2000 });
    // After the stream subscribed, while it reads: the hand-off of `c` (its commit is in the store).
    const real = s.runtime.streamFrameSource.bind(s.runtime);
    let once = true;
    vi.spyOn(s.runtime, "streamFrameSource").mockImplementation(() => {
      const source = real();
      return {
        ...source,
        scan(entity) {
          if (once) {
            once = false;
            const row = source.get("notification", c);
            s.runtime.notifyStreams.publish({
              id: c,
              person_id: tom.person_id,
              kind: "wo_assigned",
              entity: "work_order",
              entity_id: String((row as EditableState).fields.entity_id),
              params: null,
              created_at: t0 + 2000,
            });
          }
          return source.scan(entity);
        },
      };
    });
    const sse = await stream(s, tom, { "Last-Event-ID": a });
    await sse.until((x) => x.ready !== null);
    await sse.quiet();
    expect(sse.ids).toEqual([b, c]);
  });
});

describe("the credential holds before each frame and at each keep-alive (contracts §174.2–174.3, §127)", () => {
  it("a person without a membership: 403 no_membership at the connect; an open stream gets no frame and ends", async () => {
    const { s, admin, tom } = await plant();
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    await removeMembership(s, admin, tom.person_id);
    // Something was written for him anyway (a queued rule, a race): no frame, and the stream ends.
    const id = await note(s, tom.person_id);
    await sse.untilEnd();
    expect(sse.ids).not.toContain(id);
    expect(sse.frames).toEqual([]);
    const refused = await connect(s, tom.token);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "forbidden", reason: "no_membership" });
    expect(s.runtime.notifyStreams.isConnected(tom.person_id, tom.node.node_id)).toBe(false);
  });

  it("an idle open stream of a person who lost the membership ends at the next keep-alive tick", async () => {
    const { s, admin, tom } = await plant();
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    await removeMembership(s, admin, tom.person_id);
    await sse.untilEnd();
    expect(sse.frames).toEqual([]);
  });

  it("a revoked device, a forgotten device and a sign-out each end the stream", async () => {
    const { s, admin, manager, tom, ann } = await plant();
    const [a, b, c] = [await stream(s, tom), await stream(s, ann), await stream(s, manager)];
    for (const sse of [a, b, c]) await sse.until((x) => x.ready !== null);
    expect(
      (await admin.fetch(`/api/admin/nodes/${tom.node.node_id}/revoke`, { method: "POST" })).status,
    ).toBe(200);
    expect(
      (await admin.fetch(`/api/admin/nodes/${ann.node.node_id}/forget`, { method: "POST" })).status,
    ).toBe(200);
    expect((await manager.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
    await Promise.all([a.untilEnd(), b.untilEnd(), c.untilEnd()]);
    for (const [who, expected] of [
      [tom, 403],
      [ann, 403],
      [manager, 401],
    ] as const) {
      expect((await connect(s, who.token)).status).toBe(expected);
      expect(s.runtime.notifyStreams.isConnected(who.person_id, who.node.node_id)).toBe(false);
    }
  });

  it("a session that ran out ends the stream; the stream itself does not slide it", async () => {
    const { s, tom } = await plant();
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    // 31 days with the stream open and quiet: nothing touched the session on its keep-alives
    s.clock.advance(31 * DAY);
    await sse.untilEnd();
    expect((await connect(s, tom.token)).status).toBe(401);
  });

  it("a station's stream carries the signed-in person's rows and ends with the station session, no touch on its idle clock", async () => {
    const w = await stationWorld();
    const signedIn = await pinSignIn(w, w.ann, "1234");
    expect(signedIn.status).toBe(200);
    const token = signedIn.body.token as string;
    const res = await w.s.app.request("/api/notify/stream", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const sse = new Sse(res);
    open.push(sse);
    await sse.until((x) => x.ready !== null);
    const id = await note(w.s, w.ann);
    const bobs = await note(w.s, w.bob);
    await sse.until((x) => x.frames.length === 1);
    expect(sse.ids).toEqual([id]);
    expect(sse.ids).not.toContain(bobs);
    // eleven minutes with the stream open: idle (the stream is no touch)
    w.s.clock.advance(11 * 60_000);
    await sse.untilEnd();
  });
});

describe("limits, presence and the ack (contracts §174.5)", () => {
  it("isConnected is true while a stream is open and false after it closes; devicesOf and `streams` say who", async () => {
    const { s, tom, ann } = await plant();
    const rt = s.runtime.notifyStreams;
    expect(rt.isConnected(tom.person_id, tom.node.node_id)).toBe(false);
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    expect(rt.isConnected(tom.person_id, tom.node.node_id)).toBe(true);
    expect(rt.isConnected(tom.person_id, ann.node.node_id)).toBe(false);
    expect(rt.isConnected(ann.person_id, tom.node.node_id)).toBe(false);
    const [device] = rt.devicesOf(tom.person_id);
    expect(device).toMatchObject({ node_id: tom.node.node_id, via: "app", last_ack_at: null });
    expect(device?.since).toBe(s.clock.now());

    const mine = await tom.fetch("/api/session/notifications");
    expect(((await mine.json()) as { streams: unknown }).streams).toEqual([
      { node_id: tom.node.node_id, label: "Phone", via: "app", since: s.clock.now() },
    ]);
    // another person's list has no trace of Tom's device
    const anns = await ann.fetch("/api/session/notifications");
    expect(((await anns.json()) as { streams: unknown }).streams).toEqual([]);

    await sse.cancel();
    await vi.waitFor(() => expect(rt.isConnected(tom.person_id, tom.node.node_id)).toBe(false));
    const after = await tom.fetch("/api/session/notifications");
    expect(((await after.json()) as { streams: unknown }).streams).toEqual([]);
  });

  it("the ack records the caller's own ids only, answers 204 whatever it kept, and is gone with the stream", async () => {
    const { s, tom, ann } = await plant();
    const mineId = await note(s, tom.person_id);
    const annsId = await note(s, ann.person_id);
    const rt = s.runtime.notifyStreams;
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);

    const ack = (ids: unknown, extra = "") =>
      tom.fetch(`/api/notify/ack${extra}`, { method: "POST", body: JSON.stringify({ ids }) });
    expect(rt.acked(tom.person_id, tom.node.node_id, mineId)).toBe(false);
    expect((await ack([mineId, annsId, ulid()])).status).toBe(204);
    expect(rt.acked(tom.person_id, tom.node.node_id, mineId)).toBe(true);
    expect(rt.acked(tom.person_id, tom.node.node_id, annsId)).toBe(false);
    expect(rt.devicesOf(tom.person_id)[0]?.last_ack_at).toBe(s.clock.now());
    // it is not `read_at`
    expect(rowsOf(s, tom.person_id)[0]?.fields.read_at).toBeNull();

    expect((await ack([])).status).toBe(400);
    expect((await ack("x")).status).toBe(400);
    expect((await ack([1])).status).toBe(400);
    expect((await ack(Array.from({ length: 51 }, () => mineId))).status).toBe(400);
    expect((await ack(Array.from({ length: 50 }, () => mineId))).status).toBe(204);
    // header only, like the version gate says: no ?token= here
    const noHeader = await s.app.request(`/api/notify/ack?token=${tom.token}`, {
      method: "POST",
      body: JSON.stringify({ ids: [mineId] }),
    });
    expect(noHeader.status).toBe(401);
    const phoneBearer = await s.app.request("/api/notify/ack", {
      method: "POST",
      headers: { Authorization: `Bearer lkup_${"a".repeat(43)}` },
      body: JSON.stringify({ ids: [mineId] }),
    });
    expect(phoneBearer.status).toBe(401);

    await sse.cancel();
    await vi.waitFor(() => expect(rt.isConnected(tom.person_id, tom.node.node_id)).toBe(false));
    expect(rt.acked(tom.person_id, tom.node.node_id, mineId)).toBe(false);
    // an ack from a device with no stream open records nothing, and is not an error
    expect((await ack([mineId])).status).toBe(204);
    expect(rt.acked(tom.person_id, tom.node.node_id, mineId)).toBe(false);
  });

  it("a fifth app stream of one device closes the oldest; a person's streams are capped", async () => {
    const { s, tom } = await plant();
    const rt = s.runtime.notifyStreams;
    const streams: Sse[] = [];
    for (let i = 0; i < APP_STREAMS_PER_DEVICE; i++) {
      streams.push(await stream(s, tom));
      await streams[i]?.until((x) => x.ready !== null);
    }
    const fifth = await stream(s, tom);
    await fifth.until((x) => x.ready !== null);
    await streams[0]?.untilEnd();
    for (const live of [...streams.slice(1), fifth]) expect(live.done).toBe(false);
    expect(rt.isConnected(tom.person_id, tom.node.node_id)).toBe(true);
    // one frame reaches the four that are left
    await note(s, tom.person_id);
    for (const live of [...streams.slice(1), fifth]) await live.until((x) => x.frames.length === 1);
  });

  it("the 31st connect of a device in a minute is 429 rate_limited with Retry-After; a minute later it passes", async () => {
    const { s, tom, ann } = await plant();
    for (let i = 0; i < NOTIFY_CONNECTS_PER_MINUTE; i++) {
      const res = await connect(s, tom.token);
      expect(res.status).toBe(200);
      await res.body?.cancel();
    }
    const refused = await connect(s, tom.token);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "rate_limited" });
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    // another device is not limited by this one
    const other = await connect(s, ann.token);
    expect(other.status).toBe(200);
    await other.body?.cancel();
    s.clock.advance(61_000);
    const again = await connect(s, tom.token);
    expect(again.status).toBe(200);
    await again.body?.cancel();
  });

  it("a stalled reader (more than 200 frames unsent) ends the stream", async () => {
    const { s, tom } = await plant();
    const res = await connect(s, tom.token);
    expect(res.status).toBe(200);
    // never read: the writes back up behind the reader
    const t0 = s.clock.now();
    for (let batch = 0; batch < 3; batch++) {
      const rows = [];
      for (let i = 0; i < 90; i++) {
        const at = t0 + (batch * 90 + i) * 10;
        rows.push({
          entity: "notification",
          entity_id: ulid(at),
          kind: "create" as const,
          payload: {
            person_id: tom.person_id,
            kind: "wo_assigned",
            entity: "work_order",
            entity_id: ulid(at),
            params: { number: "WO-9", title: "Belt" },
            read_at: null,
            created_at: at,
            updated_at: at,
          },
        });
      }
      expect((await s.runtime.instanceOps(rows)).rejected).toEqual([]);
    }
    await vi.waitFor(() =>
      expect(s.runtime.notifyStreams.isConnected(tom.person_id, tom.node.node_id)).toBe(false),
    );
    await res.body?.cancel();
  });
});

describe("the notifier's silence and the restore (contracts §174.2, §33)", () => {
  it("a muted notifier (a bulk import of history) streams nothing", async () => {
    const { s, site, manager, tom } = await plant();
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    s.runtime.notifier.mute(true);
    await write(s, manager, assign(site, tom));
    await sse.quiet();
    expect(sse.frames).toEqual([]);
    s.runtime.notifier.mute(false);
    await write(s, manager, assign(site, tom, "Second"));
    await sse.until((x) => x.frames.length === 1);
    expect(rowsOf(s, tom.person_id)).toHaveLength(1);
  });

  it("a connect during a restore is 503; a restore ends the open streams", async () => {
    const { s, tom } = await plant();
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    s.runtime.restoring = true;
    const during = await connect(s, tom.token);
    expect(during.status).toBe(503);
    expect(await during.json()).toEqual({ error: "restoring" });
    const ack = await s.app.request("/api/notify/ack", {
      method: "POST",
      headers: { Authorization: `Bearer ${tom.token}` },
      body: JSON.stringify({ ids: ["x"] }),
    });
    expect(ack.status).toBe(503);
    s.runtime.restoring = false;

    const snap = s.runtime.snapshot();
    s.clock.advance(1000);
    const done = await s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in done).toBe(false);
    await sse.untilEnd();
    expect(s.runtime.notifyStreams.isConnected(tom.person_id, tom.node.node_id)).toBe(false);
    // the client reconnects (`Last-Event-ID` of a row the restore may not know: the newest unread)
    const back = await stream(s, tom, { "Last-Event-ID": ulid() });
    await back.until((x) => x.ready !== null);
  });

  it("the server closing ends the streams", async () => {
    const { s, tom } = await plant();
    const sse = await stream(s, tom);
    await sse.until((x) => x.ready !== null);
    s.runtime.notifyStreams.closeAll("shutdown");
    await sse.untilEnd();
  });
});

describe("NotifyStreams: the registry (contracts §174.5)", () => {
  function fake(): StreamSink & { got: CreatedNotification[]; ended: StreamEnd[] } {
    const got: CreatedNotification[] = [];
    const ended: StreamEnd[] = [];
    return { got, ended, push: (n) => got.push(n), end: (why) => ended.push(why) };
  }
  const note1 = (person: string, id = "n1"): CreatedNotification => ({
    id,
    person_id: person,
    kind: "wo_assigned",
    entity: "work_order",
    entity_id: "w1",
    params: null,
    created_at: 1,
  });

  it("a second service stream of a device closes the first; the app streams beside it stay", () => {
    let now = 1000;
    const streams = new NotifyStreams({ now: () => now });
    const [app, first, second] = [fake(), fake(), fake()];
    streams.open({ person_id: "p", node_id: "d", via: "app", sink: app });
    const h = streams.open({ person_id: "p", node_id: "d", via: "service", sink: first });
    expect(streams.devicesOf("p")).toEqual([
      { node_id: "d", via: "service", since: 1000, last_ack_at: null },
    ]);
    now = 2000;
    streams.open({ person_id: "p", node_id: "d", via: "service", sink: second });
    expect(first.ended).toEqual(["replaced"]);
    expect(second.ended).toEqual([]);
    expect(app.ended).toEqual([]);
    // the closed one is out of the registry: closing its handle later changes nothing
    h.close();
    streams.publish(note1("p"));
    expect([app.got.length, first.got.length, second.got.length]).toEqual([1, 0, 1]);
    expect(streams.devicesOf("p")[0]?.via).toBe("service");
  });

  it("a fifth app stream closes the oldest; the 11th stream of a person closes their oldest", () => {
    const streams = new NotifyStreams({ now: () => 1 });
    const sinks = Array.from({ length: 5 }, fake);
    for (const sink of sinks) streams.open({ person_id: "p", node_id: "d1", via: "app", sink });
    expect(sinks.map((x) => x.ended)).toEqual([["replaced"], [], [], [], []]);
    // 4 on d1 now; add 6 on d2 → 10; one more on d3 → the oldest of all goes
    const more = Array.from({ length: 6 }, fake);
    for (const sink of more) streams.open({ person_id: "p", node_id: "d2", via: "app", sink }); // 5 → 1 replaced
    expect(more.map((x) => x.ended)[0]).toEqual(["replaced"]);
    const last = fake();
    streams.open({ person_id: "p", node_id: "d3", via: "app", sink: last });
    // 4 (d1) + 4 (d2) + 1 (d3) = 9, below the cap
    expect(last.ended).toEqual([]);
    const extra = Array.from({ length: 3 }, fake);
    for (const sink of extra) streams.open({ person_id: "p", node_id: "d3", via: "app", sink });
    // d3 now has 4 (one replaced); 4 + 4 + 4 = 12 > 10: the two oldest overall go (d1's)
    const alive = [...sinks, ...more, last, ...extra].filter((x) => x.ended.length === 0).length;
    expect(alive).toBe(STREAMS_PER_PERSON);
    expect(sinks[1]?.ended).toEqual(["limit"]);
    expect(sinks[2]?.ended).toEqual(["limit"]);
    // another person is not counted
    const other = fake();
    streams.open({ person_id: "q", node_id: "d1", via: "app", sink: other });
    expect(other.ended).toEqual([]);
  });

  it("publishes to the person's streams only, in order; closeAll ends them all", () => {
    const streams = new NotifyStreams({ now: () => 1 });
    const [mine, theirs] = [fake(), fake()];
    streams.open({ person_id: "p", node_id: "d", via: "app", sink: mine });
    streams.open({ person_id: "q", node_id: "e", via: "app", sink: theirs });
    streams.publish(note1("p", "a"));
    streams.publish(note1("p", "b"));
    expect(mine.got.map((n) => n.id)).toEqual(["a", "b"]);
    expect(theirs.got).toEqual([]);
    streams.closeAll("shutdown");
    expect(mine.ended).toEqual(["shutdown"]);
    expect(theirs.ended).toEqual(["shutdown"]);
    expect(streams.isConnected("p", "d")).toBe(false);
  });

  it("keeps the last 200 acknowledged ids per device", () => {
    const streams = new NotifyStreams({ now: () => 7 });
    const handle = streams.open({ person_id: "p", node_id: "d", via: "app", sink: fake() });
    const ids = Array.from({ length: ACKS_KEPT_PER_DEVICE + 5 }, (_, i) => `id${i}`);
    streams.ack("p", "d", ids);
    expect(streams.acked("p", "d", "id0")).toBe(false);
    expect(streams.acked("p", "d", "id4")).toBe(false);
    expect(streams.acked("p", "d", "id5")).toBe(true);
    expect(streams.acked("p", "d", `id${ACKS_KEPT_PER_DEVICE + 4}`)).toBe(true);
    expect(streams.devicesOf("p")[0]?.last_ack_at).toBe(7);
    handle.close();
    expect(streams.acked("p", "d", "id5")).toBe(false);
    expect(streams.devicesOf("p")).toEqual([]);
  });

  it("a connect budget per device: 30 a minute, counted per device", () => {
    let now = 0;
    const streams = new NotifyStreams({ now: () => now });
    for (let i = 0; i < NOTIFY_CONNECTS_PER_MINUTE; i++) {
      expect(streams.admit("d").allowed).toBe(true);
    }
    expect(streams.admit("d")).toMatchObject({ allowed: false });
    expect(streams.admit("e").allowed).toBe(true);
    now = 60_001;
    expect(streams.admit("d").allowed).toBe(true);
  });
});

// ----- part 1b: the phone token (contracts §174.1 (b)–(d)) -----

const PHONE_TOKEN_PATH = "/api/session/notifications/phone-token";
const TOKEN_FORMAT = /^lkup_[A-Za-z0-9_-]{43}$/;

/** The app mints its device's phone token (shown once). */
async function mint(who: TestClient): Promise<string> {
  const res = await who.fetch(PHONE_TOKEN_PATH, { method: "POST" });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string };
  expect(body.token).toMatch(TOKEN_FORMAT);
  return body.token;
}

/**
 * A second live session of the person on the same device (what a re-sign-in without a sign-out
 * leaves: a node is re-bound by its key and every sign-in route opens a session), as a client.
 */
async function secondSession(s: TestServer, who: TestClient): Promise<TestClient> {
  s.clock.advance(1000);
  const node = getNodeRow(s.runtime.db, who.node.node_id);
  if (!node) throw new Error("no node");
  const again = await s.runtime.openSession(
    { node_id: node.id, public_key: node.public_key, kind: "phone", label: "Phone" },
    node,
    who.person_id,
  );
  if (!("token" in again)) throw new Error("no session");
  return clientFor(s, who.node, again);
}

/** Opens a stream with a phone token that must be a 200 and keeps it for the `afterEach` to cancel. */
async function serviceStream(
  s: TestServer,
  token: string,
  headers: Record<string, string> = {},
): Promise<Sse> {
  const res = await connect(s, token, headers);
  expect(res.status).toBe(200);
  const sse = new Sse(res);
  open.push(sse);
  return sse;
}

function ackWith(s: TestServer, token: string, ids: string[]): Promise<Response> {
  return Promise.resolve(
    s.app.request("/api/notify/ack", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ids }),
    }),
  );
}

function auditDetails(s: TestServer, what: string): Array<Record<string, unknown>> {
  return s.runtime
    .listAudit(1000)
    .filter((e) => e.what === what)
    .map((e) => e.detail as Record<string, unknown>)
    .reverse();
}

/** What the audit says of a refused or gone token, oldest first. */
const refusedReasons = (s: TestServer): unknown[] =>
  auditDetails(s, "api_token_refused").map((d) => d.reason);

/** The page's ops (Settings → People → Remove person): the person's memberships, then the person. */
async function removePerson(s: TestServer, admin: TestClient, personId: string): Promise<void> {
  const store = s.runtime.authority.store;
  s.clock.advance(1000);
  for (const m of store.scan("membership")) {
    if (m.cls === "editable" && m.fields.person_id === personId && !m.fields.deleted_at) {
      await admin.node.localWrite({
        entity: "membership",
        entity_id: m.entity_id,
        kind: "delete",
        payload: {},
      });
    }
  }
  await admin.node.localWrite({
    entity: "person",
    entity_id: personId,
    kind: "delete",
    payload: {},
  });
  expect((await admin.sync()).push?.rejected ?? []).toEqual([]);
}

describe("POST | DELETE /api/session/notifications/phone-token: the mint (contracts §174.1 (c))", () => {
  it("201 { token } once, no-store; a row of scope notify bound to the device, no expiry; audited; only the hash is kept", async () => {
    const { s, admin, manager, tom } = await plant();
    const res = await tom.fetch(PHONE_TOKEN_PATH, { method: "POST" });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["token"]);
    const secret = body.token as string;
    expect(secret).toMatch(TOKEN_FORMAT);

    const [row] = phoneTokensOf(s.runtime.db, tom.person_id, tom.node.node_id);
    // the token is bound to the session that minted it (the only one Tom has on this node)
    const toms = s.runtime.listSessions(tom.person_id);
    expect(toms).toHaveLength(1);
    expect(row).toMatchObject({
      name: PHONE_TOKEN_NAME,
      person_id: tom.person_id,
      scope: NOTIFY_SCOPE,
      device_node_id: tom.node.node_id,
      session_id: toms[0]?.id,
      expires_at: null,
      revoked_at: null,
      assistant_writes: 0,
      created_by: tom.person_id,
    });
    expect(row?.token_hash).not.toContain(secret);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(auditDetails(s, "api_token_created")).toContainEqual({
      token_id: row?.node_id,
      person_id: tom.person_id,
      scope: "notify",
      assistant_writes: false,
      expires_at: null,
      hint: row?.hint,
      device_node_id: tom.node.node_id,
    });
    // the secret is in no audit row
    expect(JSON.stringify(s.runtime.listAudit(1000))).not.toContain(secret);
    // any role may have one
    expect(await mint(admin)).toMatch(TOKEN_FORMAT);
    expect(await mint(manager)).toMatch(TOKEN_FORMAT);
  });

  it("is the person's own: not in the admin's list, the admin's DELETE is 404, and the 50 places are untouched", async () => {
    const { s, admin, tom } = await plant();
    const secret = await mint(tom);
    const id = phoneTokensOf(s.runtime.db, tom.person_id, tom.node.node_id)[0]?.node_id ?? "";
    const listed = (await (await admin.fetch("/api/admin/api-tokens")).json()) as {
      tokens: Array<{ id: string }>;
    };
    expect(listed.tokens.map((t) => t.id)).not.toContain(id);
    const del = await admin.fetch(`/api/admin/api-tokens/${id}`, { method: "DELETE" });
    expect(del.status).toBe(404);
    expect(await del.json()).toEqual({ error: "token_not_found" });
    // still works
    const sse = await serviceStream(s, secret);
    await sse.until((x) => x.ready !== null);
    // 50 integrations fill the places; a phone token neither counts nor is refused by them
    for (let i = 0; i < 50; i += 1) await tokenFor(s, tom.person_id, "read");
    expect(s.runtime.apiTokens.activeCount()).toBe(50);
    expect(await mint(tom)).toMatch(TOKEN_FORMAT);
    expect(s.runtime.apiTokens.activeCount()).toBe(50);
    // and the admin cannot choose the scope
    const asked = await admin.fetch("/api/admin/api-tokens", {
      method: "POST",
      body: JSON.stringify({ name: "n", person_id: tom.person_id, scope: "notify" }),
    });
    expect(asked.status).toBe(400);
  });

  it("one per device: a second mint revokes the first (410), and the old row says so in the audit; another device keeps its own", async () => {
    const { s, tom, ann } = await plant();
    const first = await mint(tom);
    const annsToken = await mint(ann);
    s.clock.advance(1000);
    const second = await mint(tom);
    expect(second).not.toBe(first);
    const old = await connect(s, first);
    expect(old.status).toBe(410);
    expect(await old.json()).toEqual({ error: "token_gone" });
    expect((await ackWith(s, first, ["x"])).status).toBe(410);
    const rows = phoneTokensOf(s.runtime.db, tom.person_id, tom.node.node_id);
    expect(rows.map((r) => r.revoked_at !== null)).toEqual([false, true]);
    expect(auditDetails(s, "api_token_revoked")).toContainEqual({
      token_id: rows[1]?.node_id,
      person_id: tom.person_id,
      scope: "notify",
      via: "reissue",
    });
    expect(refusedReasons(s)).toContain("revoked");
    await (await serviceStream(s, second)).until((x) => x.ready !== null);
    await (await serviceStream(s, annsToken)).until((x) => x.ready !== null);
  });

  it("DELETE revokes this device's token (204, audited once); the next use is 410; nothing to revoke is 204 too", async () => {
    const { s, tom, ann } = await plant();
    const secret = await mint(tom);
    const annsToken = await mint(ann);
    const sse = await serviceStream(s, secret);
    await sse.until((x) => x.ready !== null);
    const gone = await tom.fetch(PHONE_TOKEN_PATH, { method: "DELETE" });
    expect(gone.status).toBe(204);
    expect(gone.headers.get("cache-control")).toBe("no-store");
    await sse.untilEnd();
    expect((await connect(s, secret)).status).toBe(410);
    const revoked = auditDetails(s, "api_token_revoked");
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({ person_id: tom.person_id, scope: "notify" });
    expect((await tom.fetch(PHONE_TOKEN_PATH, { method: "DELETE" })).status).toBe(204);
    expect(auditDetails(s, "api_token_revoked")).toHaveLength(1);
    // Ann's is Ann's device's: Tom's DELETE did not touch it
    await (await serviceStream(s, annsToken)).until((x) => x.ready !== null);
  });

  it("a station's PIN session is 403 forbidden, a person without a membership 409 person_not_eligible, a session is needed (401)", async () => {
    const w = await stationWorld();
    const signedIn = await pinSignIn(w, w.ann, "1234");
    expect(signedIn.status).toBe(200);
    const asStation = await w.s.app.request(PHONE_TOKEN_PATH, {
      method: "POST",
      headers: { Authorization: `Bearer ${signedIn.body.token as string}` },
    });
    expect(asStation.status).toBe(403);
    expect(await asStation.json()).toEqual({ error: "forbidden" });
    expect(phoneTokensOf(w.s.runtime.db, w.ann, signedIn.body.node_id as string)).toEqual([]);

    const { s, admin, tom } = await plant();
    expect((await s.app.request(PHONE_TOKEN_PATH, { method: "POST" })).status).toBe(401);
    expect(
      (
        await s.app.request(PHONE_TOKEN_PATH, {
          method: "POST",
          headers: { Authorization: "Bearer x" },
        })
      ).status,
    ).toBe(401);
    await removeMembership(s, admin, tom.person_id);
    const none = await tom.fetch(PHONE_TOKEN_PATH, { method: "POST" });
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: "person_not_eligible" });
  });

  it("5 mints per person in 10 minutes; the sixth is 429 rate_limited with Retry-After, and later it passes", async () => {
    const { s, tom, ann } = await plant();
    for (let i = 0; i < PHONE_TOKEN_ISSUES; i += 1) await mint(tom);
    const sixth = await tom.fetch(PHONE_TOKEN_PATH, { method: "POST" });
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await sixth.json()).toEqual({ error: "rate_limited" });
    // the refused one made no token; another person has a budget of their own
    expect(phoneTokensOf(s.runtime.db, tom.person_id, tom.node.node_id)).toHaveLength(5);
    await mint(ann);
    s.clock.advance(10 * 60_000 + 1000);
    await mint(tom);
  });
});

describe("GET /api/notify/stream with a phone token (contracts §174.1 (b), §174.2)", () => {
  it("sends the frames of the person as the session's stream does; the device is present as a service; the ack and the resume work", async () => {
    const { s, site, manager, tom, ann } = await plant();
    const secret = await mint(tom);
    const sse = await serviceStream(s, secret);
    const other = await stream(s, ann);
    await sse.until((x) => x.ready !== null);
    await other.until((x) => x.ready !== null);
    expect(sse.res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(sse.res.headers.get("cache-control")).toBe("no-store");
    expect(sse.ready).toEqual({ backlog: 0 });

    const rt = s.runtime.notifyStreams;
    expect(rt.isConnected(tom.person_id, tom.node.node_id)).toBe(true);
    expect(rt.devicesOf(tom.person_id)[0]).toMatchObject({
      node_id: tom.node.node_id,
      via: "service",
    });
    const mine = await tom.fetch("/api/session/notifications");
    expect(((await mine.json()) as { streams: unknown }).streams).toEqual([
      { node_id: tom.node.node_id, label: "Phone", via: "service", since: s.clock.now() },
    ]);

    const first = await write(s, manager, assign(site, tom, "Pump leaking"));
    await sse.until((x) => x.frames.length === 1);
    const [row] = rowsOf(s, tom.person_id);
    expect(sse.ids).toEqual([row?.entity_id]);
    expect(sse.frames[0]).toMatchObject({
      id: row?.entity_id,
      kind: "wo_assigned",
      link: recordPath("work_order", first),
      site_id: site,
    });
    await other.quiet();
    expect(other.frames).toEqual([]);

    // the ack: the device is the token's, the ids the person's own
    expect(rt.acked(tom.person_id, tom.node.node_id, row?.entity_id ?? "")).toBe(false);
    const annsId = await note(s, ann.person_id);
    expect((await ackWith(s, secret, [row?.entity_id ?? "", annsId])).status).toBe(204);
    expect(rt.acked(tom.person_id, tom.node.node_id, row?.entity_id ?? "")).toBe(true);
    expect(rt.acked(tom.person_id, tom.node.node_id, annsId)).toBe(false);
    expect((await ackWith(s, secret, [])).status).toBe(400);

    // resume: a reconnect with the last id gets the later frame before `ready`
    await write(s, manager, assign(site, tom, "Belt slipping"));
    await sse.until((x) => x.frames.length === 2);
    await sse.cancel();
    await vi.waitFor(() => expect(rt.isConnected(tom.person_id, tom.node.node_id)).toBe(false));
    await write(s, manager, assign(site, tom, "Valve stuck"));
    const back = await serviceStream(s, secret, { "Last-Event-ID": sse.ids[0] ?? "" });
    await back.until((x) => x.ready !== null);
    expect(back.ids).toEqual([sse.ids[1], rowsOf(s, tom.person_id)[2]?.entity_id]);
    expect(back.ready).toEqual({ backlog: 2 });
    // a use is recorded on the token, at most once a minute
    expect(
      phoneTokensOf(s.runtime.db, tom.person_id, tom.node.node_id)[0]?.last_used_at,
    ).not.toBeNull();
  });

  it("takes the header only: ?token=lkup_… is a session lookup and fails 401 (no audit row); no header, malformed and unknown are 401 invalid_token", async () => {
    const { s, tom } = await plant();
    const secret = await mint(tom);
    const viaQuery = await s.app.request(`/api/notify/stream?token=${secret}`);
    expect(viaQuery.status).toBe(401);
    expect(await viaQuery.json()).toEqual({ error: "unauthorized" });
    const ackQuery = await s.app.request(`/api/notify/ack?token=${secret}`, {
      method: "POST",
      body: JSON.stringify({ ids: ["x"] }),
    });
    expect(ackQuery.status).toBe(401);
    expect(auditDetails(s, "api_token_refused")).toEqual([]);

    expect((await s.app.request("/api/notify/stream")).status).toBe(401);
    for (const bad of ["lkup_short", `lkup_${"!".repeat(43)}`, `lkup_${"a".repeat(43)}`]) {
      const res = await connect(s, bad);
      expect(res.status, bad).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid_token" });
    }
    // refusals are audited with their reason; the secret is not in them
    expect(refusedReasons(s)).toEqual(["unknown", "unknown", "unknown"]);
    expect(JSON.stringify(s.runtime.listAudit(1000))).not.toContain(secret);
    // the version gate stays ahead of the credential
    expect(
      (
        await s.app.request("/api/notify/stream?v=0.1.9", {
          headers: { Authorization: `Bearer ${secret}` },
        })
      ).status,
    ).toBe(426);
  });

  it("a HEAD answers the headers and opens no stream: the device is not present, the connect budget untouched", async () => {
    const { s, tom } = await plant();
    const secret = await mint(tom);
    for (const auth of [secret, tom.token]) {
      const res = await s.app.request("/api/notify/stream", {
        method: "HEAD",
        headers: { Authorization: `Bearer ${auth}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      expect(res.headers.get("cache-control")).toBe("no-store");
      await sleep(120);
      expect(s.runtime.notifyStreams.isConnected(tom.person_id, tom.node.node_id)).toBe(false);
    }
    // a refused credential is refused on HEAD too
    const bad = await s.app.request("/api/notify/stream", {
      method: "HEAD",
      headers: { Authorization: `Bearer lkup_${"c".repeat(43)}` },
    });
    expect(bad.status).toBe(401);
    for (let i = 0; i < NOTIFY_CONNECTS_PER_MINUTE; i++) {
      const sse = await serviceStream(s, secret);
      await sse.cancel();
    }
  });

  it("the 21st refused token from an address in ten minutes is 429 too_many_attempts; a good token is not refused by it", async () => {
    const { s, tom } = await plant();
    const secret = await mint(tom);
    const junk = `lkup_${"b".repeat(43)}`;
    for (let i = 0; i < API_ADDRESS_ATTEMPTS; i += 1) {
      expect((await connect(s, junk)).status).toBe(401);
    }
    const blocked = await connect(s, junk);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await blocked.json()) as { error: string }).error).toBe("too_many_attempts");
    // a valid token never counts against the address
    await (await serviceStream(s, secret)).until((x) => x.ready !== null);
    s.clock.advance(10 * 60_000 + 1000);
    expect((await connect(s, junk)).status).toBe(401);
  });

  it("a token of another scope is 401 invalid_token on the stream and the ack — read, write and calendar — never 410, and audited as wrong_scope", async () => {
    const { s, tom } = await plant();
    const read = await tokenFor(s, tom.person_id, "read");
    const write = await tokenFor(s, tom.person_id, "write");
    const calendar = await tokenFor(s, tom.person_id, "calendar", null);
    for (const t of [read, write, calendar]) {
      const res = await connect(s, t.secret);
      expect(res.status, t.secret).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid_token" });
      expect((await ackWith(s, t.secret, ["x"])).status).toBe(401);
    }
    expect(refusedReasons(s)).toEqual(Array(6).fill("wrong_scope"));
    // revoked or not, a REST token is a wrong key here, not a gone phone token
    s.runtime.apiTokens.revoke(read.id, tom.person_id);
    expect((await connect(s, read.secret)).status).toBe(401);
    // a session token is no phone token either way round
    expect((await connect(s, tom.token)).status).toBe(200);
  });

  it("the token has the API's budget: 600 requests a minute (a connect and an ack one each); the next is 429 rate_limited", async () => {
    const { s, tom } = await plant();
    const secret = await mint(tom);
    const sse = await serviceStream(s, secret);
    await sse.until((x) => x.ready !== null);
    for (let i = 1; i < API_TOKEN_REQUESTS; i += 1) {
      expect((await ackWith(s, secret, ["x"])).status).toBe(204);
    }
    const over = await ackWith(s, secret, ["x"]);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await over.json()) as { error: string }).error).toBe("rate_limited");
    expect((await connect(s, secret)).status).toBe(429);
    expect(auditDetails(s, "api_rate_limited")).toHaveLength(1);
    s.clock.advance(61_000);
    expect((await ackWith(s, secret, ["x"])).status).toBe(204);
  });

  it("a second service stream of the device replaces the older; the device's app stream stays", async () => {
    const { s, site, manager, tom } = await plant();
    const secret = await mint(tom);
    const app = await stream(s, tom);
    const a = await serviceStream(s, secret);
    await app.until((x) => x.ready !== null);
    await a.until((x) => x.ready !== null);
    const b = await serviceStream(s, secret);
    await a.untilEnd();
    await b.until((x) => x.ready !== null);
    expect(app.done).toBe(false);
    expect(s.runtime.notifyStreams.isConnected(tom.person_id, tom.node.node_id)).toBe(true);
    await write(s, manager, assign(site, tom));
    await app.until((x) => x.frames.length === 1);
    await b.until((x) => x.frames.length === 1);
    expect(a.frames).toEqual([]);
    expect(s.runtime.notifyStreams.devicesOf(tom.person_id)).toHaveLength(1);
    expect(s.runtime.notifyStreams.devicesOf(tom.person_id)[0]?.via).toBe("service");
  });
});

describe("the token lives as long as its device is signed in as its person (contracts §174.1 (c), §127)", () => {
  /** A phone token with an open stream; `kill` ends the credential; the stream ends and the token is gone. */
  async function dies(
    who: (p: Plant) => TestClient,
    kill: (p: Plant, c: TestClient) => Promise<void>,
    reason: string,
  ): Promise<void> {
    const p = await plant();
    const c = who(p);
    const secret = await mint(c);
    const sse = await serviceStream(p.s, secret);
    await sse.until((x) => x.ready !== null);
    expect((await ackWith(p.s, secret, ["x"])).status).toBe(204);
    await kill(p, c);
    await sse.untilEnd();
    expect(sse.frames).toEqual([]);
    const refused = await connect(p.s, secret);
    expect(refused.status).toBe(410);
    expect(await refused.json()).toEqual({ error: "token_gone" });
    expect((await ackWith(p.s, secret, ["x"])).status).toBe(410);
    // the reason is in the audit row only
    expect(refusedReasons(p.s)).toEqual([reason, reason]);
    expect(p.s.runtime.notifyStreams.isConnected(c.person_id, c.node.node_id)).toBe(false);
  }

  it("a sign-out", () =>
    dies(
      (p) => p.tom,
      async (_p, c) => {
        expect((await c.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
      },
      "device_gone",
    ));

  it("Revoke device", () =>
    dies(
      (p) => p.tom,
      async (p, c) => {
        const res = await p.admin.fetch(`/api/admin/nodes/${c.node.node_id}/revoke`, {
          method: "POST",
        });
        expect(res.status).toBe(200);
      },
      "device_gone",
    ));

  it("Forget device", () =>
    dies(
      (p) => p.ann,
      async (p, c) => {
        const res = await p.admin.fetch(`/api/admin/nodes/${c.node.node_id}/forget`, {
          method: "POST",
        });
        expect(res.status).toBe(200);
      },
      "device_gone",
    ));

  it("the administrator's session revoke", () =>
    dies(
      (p) => p.manager,
      async (p, c) => {
        const mine = p.s.runtime.listSessions(c.person_id);
        expect(mine).toHaveLength(1);
        const res = await p.admin.fetch(`/api/admin/sessions/${mine[0]?.id}`, { method: "DELETE" });
        expect(res.status).toBe(204);
      },
      "device_gone",
    ));

  it("the removal of the person (their tokens are revoked with them)", async () => {
    const p = await plant();
    const gone = await p.join("Rob Removed", "technician");
    const secret = await mint(gone);
    const sse = await serviceStream(p.s, secret);
    await sse.until((x) => x.ready !== null);
    await removePerson(p.s, p.admin, gone.person_id);
    await sse.untilEnd();
    const refused = await connect(p.s, secret);
    expect(refused.status).toBe(410);
    expect(refusedReasons(p.s)).toEqual(["revoked"]);
    expect(auditDetails(p.s, "api_token_revoked")).toContainEqual(
      expect.objectContaining({ person_id: gone.person_id, via: "person_removed" }),
    );
  });

  it("the loss of the last membership (410 like the others: the person is inactive; the session path says 403 no_membership)", async () => {
    const p = await plant();
    const secret = await mint(p.tom);
    const sse = await serviceStream(p.s, secret);
    await sse.until((x) => x.ready !== null);
    await removeMembership(p.s, p.admin, p.tom.person_id);
    // something was written for him anyway: no frame, and the stream ends
    const id = await note(p.s, p.tom.person_id);
    await sse.untilEnd();
    expect(sse.ids).not.toContain(id);
    expect(sse.frames).toEqual([]);
    expect((await connect(p.s, secret)).status).toBe(410);
    expect(refusedReasons(p.s)).toEqual(["person_inactive"]);
    expect((await connect(p.s, p.tom.token)).status).toBe(403);
  });

  it("a phone left unopened past its session's 30 days gets 410; the app opened in time keeps it alive; the stream itself slides nothing", async () => {
    const { s, ann, tom } = await plant();
    const tomsToken = await mint(tom);
    const annsToken = await mint(ann);
    // day 20: Ann opens the app (the session slides to day 50); Tom's phone only reads the stream
    s.clock.advance(20 * DAY);
    expect((await ann.fetch("/api/session")).status).toBe(200);
    const sse = await serviceStream(s, tomsToken);
    await sse.until((x) => x.ready !== null);
    // day 31: Tom's session ran out (the stream slid nothing): the stream ends, the token is 410
    s.clock.advance(11 * DAY);
    await sse.untilEnd();
    expect((await connect(s, tomsToken)).status).toBe(410);
    expect(refusedReasons(s)).toEqual(["device_gone"]);
    // Ann's token still works at day 31 and at day 45
    s.clock.advance(14 * DAY);
    await (await serviceStream(s, annsToken)).until((x) => x.ready !== null);
  });

  it("a device that became a station: its token is gone with its sessions", async () => {
    const { s, admin, site, tom } = await plant();
    const secret = await mint(tom);
    const made = await admin.fetch(`/api/admin/nodes/${tom.node.node_id}/station`, {
      method: "POST",
      body: JSON.stringify({ site_id: site }),
    });
    expect(made.status).toBe(200);
    expect((await connect(s, secret)).status).toBe(410);
  });

  it("a stop is for good: the same person signing in again on the same phone does not revive the token (a new session has a new id); a new mint works", async () => {
    const { s, tom } = await plant();
    const secret = await mint(tom);
    // a sign-out that did not reach DELETE …/phone-token (offline), or the admin's session revoke
    expect((await tom.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
    expect((await connect(s, secret)).status).toBe(410);
    // the phone signs in again with its own key: the same node, a new session (what every sign-in route opens)
    const again = await secondSession(s, tom);
    expect((await connect(s, secret)).status).toBe(410);
    // the app mints again with its new session
    const fresh = await mint(again);
    await (await serviceStream(s, fresh)).until((x) => x.ready !== null);
    expect((await connect(s, secret)).status).toBe(410);
  });

  it("the token is the minting session's, not the node's: revoking it is 410 while another live session of the person sits on the same node, both older than the token", async () => {
    const { s, tom } = await plant();
    // a re-sign-in without a sign-out: two live sessions of Tom on his phone, then the app mints with the first
    const other = await secondSession(s, tom);
    s.clock.advance(1000);
    const secret = await mint(tom);
    const sse = await serviceStream(s, secret);
    await sse.until((x) => x.ready !== null);
    expect(s.runtime.listSessions(tom.person_id)).toHaveLength(2);
    expect((await tom.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
    // the other session is live and on the same node, and was opened before the token — it keeps nothing alive
    expect((await other.fetch("/api/session")).status).toBe(200);
    await sse.untilEnd();
    const refused = await connect(s, secret);
    expect(refused.status).toBe(410);
    expect(await refused.json()).toEqual({ error: "token_gone" });
    expect(refusedReasons(s)).toEqual(["device_gone"]);
  });

  it("and the other way round: ending a session that did not mint the token leaves it alive", async () => {
    const { s, tom } = await plant();
    const other = await secondSession(s, tom);
    s.clock.advance(1000);
    const secret = await mint(other);
    const row = phoneTokensOf(s.runtime.db, tom.person_id, tom.node.node_id)[0];
    const sessions = s.runtime.listSessions(tom.person_id);
    expect(sessions).toHaveLength(2);
    expect(sessions.map((x) => x.id)).toContain(row?.session_id);
    expect((await tom.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
    await (await serviceStream(s, secret)).until((x) => x.ready !== null);
    expect((await ackWith(s, secret, ["x"])).status).toBe(204);
    expect((await other.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
    expect((await connect(s, secret)).status).toBe(410);
  });

  it("the minting session's own expiry: 410 at day 31 while another session of the person on the node, opened earlier and kept in use, is live", async () => {
    const { s, tom } = await plant();
    const other = await secondSession(s, tom);
    s.clock.advance(1000);
    const secret = await mint(tom);
    // day 20: the phone's app keeps the other session alive (it slides to day 50); Tom's minting session is not used
    s.clock.advance(20 * DAY);
    expect((await other.fetch("/api/session")).status).toBe(200);
    await (await serviceStream(s, secret)).until((x) => x.ready !== null);
    // day 31: the minting session ran out; the other one is live
    s.clock.advance(11 * DAY);
    expect((await other.fetch("/api/session")).status).toBe(200);
    expect(s.runtime.listSessions(tom.person_id)).toHaveLength(1);
    expect((await connect(s, secret)).status).toBe(410);
    expect(refusedReasons(s)).toEqual(["device_gone"]);
  });

  it("a notify row without its session cannot work: 410", async () => {
    const { s, tom } = await plant();
    const secret = await mint(tom);
    const row = phoneTokensOf(s.runtime.db, tom.person_id, tom.node.node_id)[0];
    if (!row) throw new Error("no phone token");
    s.runtime.db.run("UPDATE api_token SET session_id = NULL WHERE node_id = $id", {
      id: row.node_id,
    });
    expect((await connect(s, secret)).status).toBe(410);
    expect(refusedReasons(s)).toEqual(["device_gone"]);
  });
});

describe("a token of one scope is no key to another (contracts §174.1 (d), §158.2, §115)", () => {
  it("a notify token is refused on /api/v1, on MCP, on the calendar feed and on the session routes, and its node signs nothing", async () => {
    const { s, site, tom } = await plant();
    const secret = await mint(tom);
    const id = phoneTokensOf(s.runtime.db, tom.person_id, tom.node.node_id)[0]?.node_id ?? "";
    for (const path of ["/api/v1/me", "/api/v1/work-orders", "/api/v1/assets"]) {
      const res = await api(s, secret, path);
      expect(res.status, path).toBe(401);
      expect(res.body.error).toBe("invalid_token");
    }
    const write = await api(s, secret, "/api/v1/work-orders", {
      method: "POST",
      body: { site_id: site, title: "Sneaky" },
      headers: { "Idempotency-Key": ulid() },
    });
    expect(write.status).toBe(401);
    const mcp = await s.app.request("/api/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(401);
    const feed = await s.app.request(`/api/calendar/${secret}.ics`);
    expect(feed.status).toBe(404);
    for (const path of ["/api/admin/api-tokens", "/sync/bootstrap", "/api/session/notifications"]) {
      expect((await api(s, secret, path)).status, path).toBe(401);
    }
    // /api/v1 three reads and a write, MCP and the feed; the session routes know no API token at all
    expect(refusedReasons(s)).toEqual(Array(6).fill("wrong_scope"));
    // it signs nothing, whatever its person may do
    const op = await s.runtime.tokenOps(id, [
      rec("location", { site_id: site, name: "Nope" }, s.clock.now()),
    ]);
    expect(op.rejected.map((r) => r.reason)).toEqual(["read_only_token"]);
    // and it still reads its stream
    await (await serviceStream(s, secret)).until((x) => x.ready !== null);
  });

  it("a read, write or calendar token still works where it did; the stream's token does not change them", async () => {
    const { s, tom } = await plant();
    const read = await tokenFor(s, tom.person_id, "read");
    const write = await tokenFor(s, tom.person_id, "write");
    await mint(tom);
    expect((await api(s, read.secret, "me")).status).toBe(200);
    expect((await api(s, write.secret, "me")).status).toBe(200);
    const made = await tom.fetch("/api/session/calendar-link", { method: "POST" });
    expect(made.status).toBe(201);
    const url = ((await made.json()) as { url: string }).url;
    expect((await s.app.request(new URL(url).pathname)).status).toBe(200);
  });
});
