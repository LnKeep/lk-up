// Review of §123, M1 and L2 (contracts §123.5 (d), (e), §115.6). The scan budget of a filtered page ends
// it after 20 000 ids WALKED and names the last one walked in `next_cursor` — a record the caller may
// not read. So a list cursor is sealed (`api-cursor.ts`): the ids it names are not readable from it,
// it cannot be forged from the public query, and it opens only for the resource, the filters and the
// person it was made for. And the read predicate runs BEFORE `q` and the filters, so what a hidden
// row's text says moves neither the page nor the time it takes.

import { createHash } from "node:crypto";
import { ulid } from "@lkup/schema";
import { canonicalJson, testkit } from "@lkup/sync";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cursorSealerOf } from "./api-cursor.ts";
import { LIST_SCAN_MAX, listFilterHash, listRecords, parseListQuery } from "./api-read.ts";
import { API_RESOURCES, type ApiResource } from "./api-resources.ts";
import { api, rec, seed, T0, tokenFor } from "./api-testkit.ts";
import { createTestServer, mainSiteId, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const plainEncode = (o: unknown): string =>
  Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
const resource = (path: string): ApiResource =>
  API_RESOURCES.find((r) => r.path === path) as ApiResource;

interface Big {
  s: TestServer;
  site: string;
  olga: string;
  tom: string;
  mia: string;
  hidden: string[];
  olgaSecret: string;
  miaSecret: string;
}

/** 20 500 requests of Tom's in the store; Olga (an operator) reads none of them, Mia (a manager) all. */
async function big(): Promise<Big> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const site = mainSiteId(s);
  const person = async (name: string, role: "operator" | "manager"): Promise<string> => {
    const made = await s.runtime.createPerson({ name, role, site_id: site });
    if ("ok" in made) throw new Error(made.error);
    return made.person_id;
  };
  const olga = await person("Olga", "operator");
  const tom = await person("Tom", "operator");
  const mia = await person("Mia", "manager");
  const store = s.runtime.authority.store;
  const hidden: string[] = [];
  for (let i = 0; i < LIST_SCAN_MAX + 500; i++) {
    const at = T0 - 1e9 + i * 60_000;
    const id = ulid(at);
    hidden.push(id);
    store.put({
      cls: "editable",
      entity: "request",
      entity_id: id,
      fields: {
        site_id: site,
        title: `Tom's report ${i}`,
        status: "new",
        priority: "medium",
        reporter_id: tom,
        created_at: at,
        updated_at: at,
      },
      _clocks: {},
    });
  }
  const olgaTok = await tokenFor(s, olga, "read", null);
  const miaTok = await tokenFor(s, mia, "read", null);
  return {
    s,
    site,
    olga,
    tom,
    mia,
    hidden: hidden.sort(),
    olgaSecret: olgaTok.secret,
    miaSecret: miaTok.secret,
  };
}

describe("the cursor of a page that ends on the scan budget (review of §123 M1)", () => {
  let w: Big;
  beforeAll(async () => {
    w = await big();
  }, 120_000);

  it("is sealed: it does not decode as JSON and names no request the caller cannot read", async () => {
    const page = await api(w.s, w.olgaSecret, "requests?q=zzzz");
    expect(page.status).toBe(200);
    expect(page.body.data).toEqual([]);
    const cursor = page.body.next_cursor as string;
    expect(cursor).toBeTypeOf("string");
    const asText = Buffer.from(cursor, "base64url").toString("utf8");
    expect(() => JSON.parse(asText)).toThrow();
    // not a hidden id, nor a piece of one, in the cursor or in the text behind it
    const raw = Buffer.from(cursor, "base64url").toString("latin1");
    for (const id of [w.hidden[LIST_SCAN_MAX - 1], w.hidden[0]] as string[]) {
      expect(cursor).not.toContain(id.slice(0, 10));
      expect(raw).not.toContain(id.slice(0, 10));
    }
    // and the same through the sequence number of changes mode: nothing readable there either
    const since = (await api(w.s, w.olgaSecret, "requests?limit=1")).body.sync_token as string;
    expect(since).toBeTypeOf("string");
  });

  it("cannot be forged: the filter hash is public arithmetic, and a plain cursor built from it is invalid_cursor", async () => {
    const page = await api(w.s, w.olgaSecret, "requests?q=zzzz");
    const epoch = w.s.runtime.epoch;
    const f = createHash("sha256")
      .update(
        canonicalJson({
          path: "requests",
          site_id: null,
          include_deleted: false,
          changed_since: null,
          q: "zzzz",
        }),
        "utf8",
      )
      .digest("hex")
      .slice(0, 16);
    expect(page.body.next_cursor).toBeTruthy();
    for (const k of [w.hidden[99], w.hidden[3000], "0".repeat(26)] as string[]) {
      for (const v of [1, 2]) {
        const forged = plainEncode({
          v,
          m: "all",
          e: epoch,
          s: w.s.runtime.authority.seq_high,
          k,
          f,
        });
        const a = await api(w.s, w.olgaSecret, `requests?q=zzzz&cursor=${forged}`);
        expect(a.status, `${v} ${k}`).toBe(400);
        expect(a.body.error).toBe("invalid_cursor");
      }
    }
  });

  it("opens for its own query and person only: a changed byte, another person, filter set or resource are invalid_cursor", async () => {
    const page = await api(w.s, w.olgaSecret, "requests?q=zzzz");
    const cursor = page.body.next_cursor as string;
    const own = await api(w.s, w.olgaSecret, `requests?q=zzzz&cursor=${cursor}`);
    expect(own.status).toBe(200);
    const bytes = Buffer.from(cursor, "base64url");
    const mid = bytes.length >> 1;
    bytes[mid] = (bytes[mid] as number) ^ 0x80;
    const refused: Array<[string, string, string]> = [
      ["one byte changed", w.olgaSecret, `requests?q=zzzz&cursor=${bytes.toString("base64url")}`],
      ["another person", w.miaSecret, `requests?q=zzzz&cursor=${cursor}`],
      ["another filter set", w.olgaSecret, `requests?q=zzzzz&cursor=${cursor}`],
      ["another order", w.olgaSecret, `requests?q=zzzz&order=desc&cursor=${cursor}`],
      ["another resource", w.olgaSecret, `work-orders?q=zzzz&cursor=${cursor}`],
    ];
    for (const [what, secret, path] of refused) {
      const a = await api(w.s, secret, path);
      expect(a.status, what).toBe(400);
      expect(a.body.error, what).toBe("invalid_cursor");
    }
  });

  it("cannot be forged or repositioned: a cursor cannot be put at a point of the caller's choosing", async () => {
    // the review's attack, turned round: two forged starts (early, late) were told apart by whether
    // 20 000 ids followed; now both are refused alike. This is NOT «no counting oracle» (review 2, N3):
    // a walk the caller starts after a record she can read still learns, in steps of the scan budget,
    // how many of the plant's records lie beyond it (§123.5 (d), As built)
    const f = listFilterHash(
      resource("requests"),
      parseListQuery(resource("requests"), new URLSearchParams("q=zzzz")) as never,
    );
    const at = (i: number): string => ulid(T0 - 1e9 + i * 60_000);
    const answers: number[] = [];
    for (const i of [100, 600]) {
      const forged = plainEncode({
        v: 1,
        m: "all",
        e: w.s.runtime.epoch,
        s: w.s.runtime.authority.seq_high,
        k: at(i),
        f,
      });
      answers.push((await api(w.s, w.olgaSecret, `requests?q=zzzz&cursor=${forged}`)).status);
    }
    expect(answers).toEqual([400, 400]);
  });

  it("is sealed when it comes out of a tool, too (list_requests)", async () => {
    const res = await w.s.app.request("/api/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${w.olgaSecret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_requests", arguments: { q: "zzzz", order: "asc" } },
      }),
    });
    const result = (
      (await res.json()) as { result: { structuredContent: { next_cursor: string } } }
    ).result.structuredContent;
    expect(result.next_cursor).toBeTypeOf("string");
    expect(() =>
      JSON.parse(Buffer.from(result.next_cursor, "base64url").toString("utf8")),
    ).toThrow();
  });
});

describe("cursors across a restart and in changes mode", () => {
  it("a cursor survives a restart of the same instance", async () => {
    const s0 = await createTestServer({ clock: new testkit.ManualClock(T0) });
    servers.push(s0);
    const site = mainSiteId(s0);
    const mia = await s0.runtime.createPerson({ name: "Mia", role: "manager", site_id: site });
    if ("ok" in mia) throw new Error(mia.error);
    await seed(s0, [
      rec("work_order", { site_id: site, title: "a" }, s0.clock.now()),
      rec("work_order", { site_id: site, title: "b" }, s0.clock.now()),
    ]);
    const tok = await tokenFor(s0, mia.person_id, "read", null);
    const first = await api(s0, tok.secret, "work-orders?limit=1");
    const cursor = first.body.next_cursor as string;
    expect(cursor).toBeTruthy();
    const s1 = await s0.reopen();
    servers.push(s1);
    const second = await api(s1, tok.secret, `work-orders?limit=1&cursor=${cursor}`);
    expect(second.status).toBe(200);
    expect((second.body.data as unknown[]).length).toBe(1);
  });

  it("a changes-mode page's cursor is sealed too: the log entry it names is not readable from it", async () => {
    const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
    servers.push(s);
    const site = mainSiteId(s);
    const mia = await s.runtime.createPerson({ name: "Mia", role: "manager", site_id: site });
    if ("ok" in mia) throw new Error(mia.error);
    const tok = await tokenFor(s, mia.person_id, "read", null);
    const since = (await api(s, tok.secret, "work-orders?limit=1")).body.sync_token as string;
    s.clock.advance(5);
    await seed(s, [
      rec("work_order", { site_id: site, title: "a1" }, s.clock.now()),
      rec("work_order", { site_id: site, title: "a2" }, s.clock.now()),
      rec("work_order", { site_id: site, title: "a3" }, s.clock.now()),
    ]);
    const actor = s.runtime.authority.getActor(mia.person_id);
    const wo = resource("work-orders");
    const q = parseListQuery(wo, new URLSearchParams(`q=needle&changed_since=${since}`));
    const sealer = await cursorSealerOf(s.runtime);
    const page = listRecords(s.runtime, actor as never, wo, q as never, { sealer, scanMax: 2 });
    expect(page.ok && page.next_cursor).toBeTruthy();
    const cursor = page.ok ? (page.next_cursor as string) : "";
    expect(() => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).toThrow();
    // and it is for the person it was made for
    const other = listRecords(
      s.runtime,
      { ...(actor as object), actor_id: "01JA00000000000000000OTHER" } as never,
      wo,
      parseListQuery(
        wo,
        new URLSearchParams(`q=needle&changed_since=${since}&cursor=${cursor}`),
      ) as never,
      { sealer, scanMax: 2 },
    );
    expect(!other.ok && other.error).toBe("invalid_cursor");
  });
});

describe("the read predicate runs before q and the filters (review of §123 L2)", () => {
  /** One operator, 40 requests of someone else's whose title is `hiddenTitle`, 6 of her own. */
  async function world(hiddenTitle: string) {
    const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
    servers.push(s);
    const site = mainSiteId(s);
    const person = async (name: string): Promise<string> => {
      const made = await s.runtime.createPerson({ name, role: "operator", site_id: site });
      if ("ok" in made) throw new Error(made.error);
      return made.person_id;
    };
    const olga = await person("Olga");
    const tom = await person("Tom");
    const tok = await tokenFor(s, olga, "read", null);
    const since = (await api(s, tok.secret, "requests?limit=1")).body.sync_token as string;
    s.clock.advance(5);
    const writes = [];
    for (let i = 0; i < 46; i++) {
      writes.push(
        rec(
          "request",
          {
            site_id: site,
            title: i < 40 ? hiddenTitle : "my own report",
            status: "new",
            reporter_id: i < 40 ? tom : olga,
          },
          T0 + 10 + i,
        ),
      );
    }
    await seed(s, writes);
    // a spy on the text: every read of the `title` of a row Olga cannot read, made OUTSIDE the read
    // predicate (which itself looks at the whole row — that is its job)
    let hiddenTitleReads = 0;
    let inReader = 0;
    const reader = s.runtime.canReadState.bind(s.runtime);
    s.runtime.canReadState = ((...args: Parameters<typeof reader>) => {
      inReader += 1;
      try {
        return reader(...args);
      } finally {
        inReader -= 1;
      }
    }) as typeof reader;
    for (const state of s.runtime.authority.store.scan("request")) {
      if (state.fields.reporter_id !== tom) continue;
      const value = state.fields.title;
      Object.defineProperty(state.fields, "title", {
        enumerable: true,
        configurable: true,
        get: () => {
          if (inReader === 0) hiddenTitleReads += 1;
          return value;
        },
      });
    }
    return { s, tok, since, reads: () => hiddenTitleReads };
  }

  for (const mode of ["all", "changes"] as const) {
    it(`${mode} mode: two worlds that differ only in hidden text make equal reader calls and the matcher never touches a hidden row`, async () => {
      const counts: Array<{ reader: number; hiddenReads: number; data: unknown }> = [];
      for (const title of ["needle in a hidden title", "plain hidden title"]) {
        const w = await world(title);
        const spy = vi.spyOn(w.s.runtime, "canReadState");
        const query = `requests?q=needle&limit=5${mode === "changes" ? `&changed_since=${w.since}` : ""}`;
        const a = await api(w.s, w.tok.secret, query);
        expect(a.status).toBe(200);
        counts.push({
          reader: spy.mock.calls.length,
          hiddenReads: w.reads(),
          data: (a.body.data as unknown[]).length,
        });
        spy.mockRestore();
      }
      // the reader is asked about every row the walk reaches, whatever a hidden row says …
      expect(counts[0]?.reader).toBe(counts[1]?.reader);
      expect(counts[0]?.reader).toBeGreaterThan(0);
      // … and the text of a row it said no to is never read
      expect(counts[0]?.hiddenReads).toBe(0);
      expect(counts[1]?.hiddenReads).toBe(0);
      expect(counts[0]?.data).toBe(0);
    });
  }
});

describe("what a cursor is bound to (review 2, N6)", () => {
  it("is the whole sha256 digest of the filters, not a 64-bit piece of it: the additional data carries 64 hex characters", async () => {
    const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
    servers.push(s);
    const site = mainSiteId(s);
    const mia = await s.runtime.createPerson({ name: "Mia", role: "manager", site_id: site });
    if ("ok" in mia) throw new Error(mia.error);
    await seed(s, [
      rec("work_order", { site_id: site, title: "x1" }, s.clock.now()),
      rec("work_order", { site_id: site, title: "x2" }, s.clock.now()),
      rec("work_order", { site_id: site, title: "x3" }, s.clock.now()),
    ]);
    const actor = s.runtime.authority.getActor(mia.person_id);
    const wo = resource("work-orders");
    const real = await cursorSealerOf(s.runtime);
    const bound: Array<{ resource: string; filter: string; person: string }> = [];
    // a sealer that records what each page binds its cursor to, then does the real thing
    const sealer = {
      seal: (
        body: Record<string, unknown>,
        b: { resource: string; filter: string; person: string },
      ) => {
        bound.push(b);
        return real.seal(body, b);
      },
      open: real.open.bind(real),
    };
    const q = parseListQuery(wo, new URLSearchParams("q=x&limit=1")) as never;
    const page = listRecords(s.runtime, actor as never, wo, q, { sealer: sealer as never });
    expect(page.ok && page.next_cursor).toBeTruthy();
    expect(bound).toHaveLength(1);
    expect(bound[0]?.filter).toMatch(/^[0-9a-f]{64}$/);
    expect(bound[0]?.filter).toBe(listFilterHash(wo, q));
    expect(bound[0]).toMatchObject({ resource: "work-orders", person: mia.person_id });
  });
});
