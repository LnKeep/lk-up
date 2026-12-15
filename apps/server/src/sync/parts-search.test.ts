// The server's parts search (contracts §72.5): the in-memory FTS5 index with the trigram tokenizer
// over a store, kept by `onAccepted` and rebuilt; the shared corpus of 40 queries (typos, codes with
// and without dashes, manufacturer numbers) each with its part in the top 3 — the same corpus the
// device's fuzzy search passes; the exact code first; short queries by prefix; the readable sites;
// and the route: technicians, viewers and managers of the site, operators 403, another site 404.

import type { Actor } from "@lkup/schema";
import type { AcceptedOp, EntityState } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import {
  CORPUS_PARTS,
  CORPUS_QUERIES,
} from "../../../../packages/schema/test/fixtures/parts-search-corpus.ts";
import { compactText, ftsQuery, type PartHit, PartsSearch } from "./parts-search.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestServer,
} from "./testkit.ts";

const SITE_A = "01J9SITEA00000000000000000";
const SITE_B = "01J9SITEB00000000000000000";

function partState(id: string, fields: Record<string, unknown>): EntityState {
  return { cls: "editable", entity: "part", entity_id: id, fields, _clocks: {} } as EntityState;
}

function storeOf(parts: Map<string, EntityState>) {
  return {
    get: (_entity: string, id: string) => parts.get(id),
    scan: (entity: string) => (entity === "part" ? parts.values() : [][Symbol.iterator]()),
  };
}

const manager: Actor = { person_id: "p", role: "manager", site_ids: [SITE_A, SITE_B] };

async function corpusIndex(): Promise<{ search: PartsSearch; parts: Map<string, EntityState> }> {
  const parts = new Map<string, EntityState>();
  CORPUS_PARTS.forEach((p, i) => {
    const id = `part-${String(i).padStart(2, "0")}`;
    parts.set(id, partState(id, { ...p, site_id: SITE_A, unit: "pc" }));
  });
  const search = new PartsSearch({ state: () => storeOf(parts) });
  await search.open();
  search.rebuild();
  return { search, parts };
}

const codes = (hits: PartHit[]) => hits.map((h) => h.code);

describe("the parts index (contracts §72.5)", () => {
  it("has FTS5 with the trigram tokenizer in this SQLite", async () => {
    const { search } = await corpusIndex();
    expect(search.engine).toBe("fts5");
    expect(search.size()).toBe(25);
    search.close();
  });

  it("the shared corpus: every query puts its part in the top 3", async () => {
    const { search } = await corpusIndex();
    const misses: string[] = [];
    for (const [query, code] of CORPUS_QUERIES) {
      const top = codes(search.search(manager, query, { limit: 3 }));
      if (!top.includes(code)) misses.push(`${query} → ${code}: ${top.join(", ")}`);
    }
    expect(misses).toEqual([]);
    expect(CORPUS_QUERIES).toHaveLength(40);
    search.close();
  });

  it("the exact code or manufacturer number first, short queries by prefix, the trigram query", async () => {
    const { search } = await corpusIndex();
    const exact = search.search(manager, "6204-2rsh", { limit: 5 });
    expect(exact[0]).toMatchObject({ code: "P-0001", match: "code" });
    expect(search.search(manager, "P-0023", { limit: 5 })[0]).toMatchObject({
      code: "P-0023",
      match: "code",
    });
    // two characters: a prefix of the code or of a word of the name
    expect(codes(search.search(manager, "Ai", { limit: 5 }))).toEqual(["P-0006"]);
    expect(codes(search.search(manager, "p-", { limit: 3 }))).toEqual([
      "P-0001",
      "P-0002",
      "P-0003",
    ]);
    // a LIKE wildcard is a plain character
    expect(search.search(manager, "%", { limit: 5 })).toEqual([]);
    expect(ftsQuery("Bé-a")).toBe('"bea"');
    // punctuation never reaches the query: only letters and digits make trigrams
    expect(ftsQuery('a"bc')).toBe('"abc"');
    expect(ftsQuery("6204 2rs")).toBe('"620" OR "204" OR "2rs" OR "042" OR "42r"');
    expect(ftsQuery("ab")).toBeNull();
    expect(compactText("6204-2RS")).toBe("62042rs");
    search.close();
  });

  it("filters by the actor's readable sites and an asked site; operators read nothing", async () => {
    const parts = new Map<string, EntityState>([
      ["a", partState("a", { site_id: SITE_A, name: "Ball bearing", code: "P-1" })],
      ["b", partState("b", { site_id: SITE_B, name: "Ball bearing", code: "P-2" })],
    ]);
    const search = new PartsSearch({ state: () => storeOf(parts) });
    await search.open();
    search.rebuild();
    const ids = (actor: Actor, site?: string) =>
      search
        .search(actor, "bearing", { limit: 10, site })
        .map((h) => h.id)
        .sort();
    expect(ids(manager)).toEqual(["a", "b"]);
    expect(ids(manager, SITE_B)).toEqual(["b"]);
    expect(ids({ person_id: "t", role: "technician", site_ids: [SITE_A] })).toEqual(["a"]);
    expect(ids({ person_id: "v", role: "viewer", site_ids: [SITE_B] })).toEqual(["b"]);
    // contracts §68: per-site roles — an operator on B reads nothing there
    expect(
      ids({
        person_id: "m",
        role: "manager",
        site_ids: [SITE_A, SITE_B],
        site_roles: { [SITE_A]: "manager", [SITE_B]: "operator" },
      }),
    ).toEqual(["a"]);
    expect(ids({ person_id: "o", role: "operator", site_ids: [SITE_A, SITE_B] })).toEqual([]);
    search.close();
  });

  it("contracts §76: an org-wide part is found from every site; an asked site keeps it; operators never", async () => {
    const parts = new Map<string, EntityState>([
      ["a", partState("a", { site_id: SITE_A, name: "Ball bearing", code: "P-1" })],
      ["o", partState("o", { site_id: null, name: "Ball bearing shared", code: "P-9" })],
    ]);
    const search = new PartsSearch({ state: () => storeOf(parts) });
    await search.open();
    search.rebuild();
    const hits = (actor: Actor, site?: string) =>
      search.search(actor, "bearing", { limit: 10, site }).map((h) => [h.id, h.site_id]);
    expect(hits(manager).sort()).toEqual([
      ["a", SITE_A],
      ["o", null],
    ]);
    expect(hits(manager, SITE_B)).toEqual([["o", null]]);
    expect(hits({ person_id: "t", role: "technician", site_ids: [SITE_B] })).toEqual([["o", null]]);
    expect(hits({ person_id: "v", role: "viewer", site_ids: [SITE_B] })).toEqual([["o", null]]);
    expect(hits({ person_id: "o", role: "operator", site_ids: [SITE_A, SITE_B] })).toEqual([]);
    search.close();
  });

  it("keeps up with accepted part ops and is rebuilt from the store", async () => {
    const parts = new Map<string, EntityState>();
    const search = new PartsSearch({ state: () => storeOf(parts) });
    await search.open();
    search.rebuild();
    const accepted = (id: string): AcceptedOp =>
      ({ entity: "part", entity_id: id, kind: "update", result: { status: "accepted" } }) as never;
    parts.set("a", partState("a", { site_id: SITE_A, name: "Conveyor roller", code: "P-1" }));
    search.onAccepted(accepted("a"));
    expect(codes(search.search(manager, "conveyer", { limit: 3 }))).toEqual(["P-1"]);
    // renamed
    parts.set("a", partState("a", { site_id: SITE_A, name: "Drive belt", code: "P-1" }));
    search.onAccepted(accepted("a"));
    expect(search.search(manager, "conveyer", { limit: 3 })).toEqual([]);
    expect(codes(search.search(manager, "drive belt", { limit: 3 }))).toEqual(["P-1"]);
    // deleted
    parts.set(
      "a",
      partState("a", { site_id: SITE_A, name: "Drive belt", code: "P-1", deleted_at: 1 }),
    );
    search.onAccepted(accepted("a"));
    expect(search.size()).toBe(0);
    // another entity's op is not the index's; a rebuild reads the store as it is
    parts.set("b", partState("b", { site_id: SITE_A, name: "Seal", code: "P-2" }));
    search.onAccepted({ ...accepted("b"), entity: "asset" } as AcceptedOp);
    expect(search.size()).toBe(0);
    search.rebuild();
    expect(search.size()).toBe(1);
    search.close();
  });
});

describe("GET /api/parts/search (contracts §72.5)", () => {
  const servers: TestServer[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.destroy();
  });

  it("technicians, viewers and managers of the site; operators 403; another site 404; new parts found at once", async () => {
    const s = await createTestServer();
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    s.clock.advance(1000);
    const now = s.clock.now();
    const res = await s.runtime.instanceOps(
      CORPUS_PARTS.slice(0, 5).map((p, i) => ({
        entity: "part",
        entity_id: `01J9PART${String(i).padStart(18, "0")}`,
        kind: "create" as const,
        payload: { ...p, site_id: site, unit: "pc", created_at: now, updated_at: now },
      })),
    );
    expect(res.rejected).toEqual([]);
    const tech = await pairClient(s, (await inviteFor(admin, "Tess", "technician", site)).code);
    const viewer = await pairClient(s, (await inviteFor(admin, "Vic", "viewer", site)).code);
    const operator = await pairClient(s, (await inviteFor(admin, "Olga", "operator", site)).code);
    const get = async (client: typeof tech, qs: string) => {
      const r = await client.fetch(`/api/parts/search?${qs}`);
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    let r = await get(tech, "q=berring");
    expect(r.status).toBe(200);
    expect(r.body.engine).toBe("fts5");
    expect((r.body.results as PartHit[]).map((h) => h.code).slice(0, 2)).toContain("P-0001");
    r = await get(viewer, `q=${encodeURIComponent("6204 2rs")}&site=${site}&limit=1`);
    expect(r.status).toBe(200);
    expect(r.body.results).toEqual([
      expect.objectContaining({ code: "P-0001", name: "Ball bearing 6204-2RS", match: "text" }),
    ]);
    r = await get(admin, "q=P-0003");
    expect((r.body.results as PartHit[])[0]).toMatchObject({ code: "P-0003", match: "code" });
    expect((await get(operator, "q=belt")).status).toBe(403);
    expect((await get(tech, "q=belt&site=01J9NOSITE0000000000000000")).status).toBe(404);
    expect((await get(tech, "q=")).status).toBe(400);
    expect((await get(tech, "q=belt&limit=0")).status).toBe(400);
    const anonymous = await s.app.request("/api/parts/search?q=belt");
    expect(anonymous.status).toBe(401);
    // a part created through sync is found at once (onAccepted)
    const op = await tech.node.localWrite({
      entity: "part",
      kind: "create",
      payload: { site_id: site, name: "Thermocouple type K" },
    });
    // a technician may not create parts: the manager's catalog
    const out = await tech.sync();
    expect(out.push?.rejected.map((x) => x.op_id)).toEqual([op.op_id]);
    const created = await s.runtime.instanceOps([
      {
        entity: "part",
        entity_id: "01J9PARTNEW000000000000000",
        kind: "create",
        payload: { site_id: site, name: "Thermocouple type K", created_at: now, updated_at: now },
      },
    ]);
    expect(created.rejected).toEqual([]);
    r = await get(tech, "q=thermocuple");
    expect((r.body.results as PartHit[])[0]?.name).toBe("Thermocouple type K");
    // a restart builds the index from the authority (as a restore and a recovery do)
    const again = await s.reopen();
    servers.push(again);
    expect(again.runtime.partsSearch.size()).toBe(6);
    expect(
      again.runtime.partsSearch
        .search({ person_id: "x", role: "admin", site_ids: [site] }, "berring", { limit: 3 })
        .map((h) => h.code),
    ).toContain("P-0001");
    again.runtime.resyncActors();
    expect(again.runtime.partsSearch.size()).toBe(6);
  });
});
