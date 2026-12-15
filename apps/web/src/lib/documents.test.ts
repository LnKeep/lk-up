// @vitest-environment node
// Documents from the replica (contracts §27): the current revision of a document, what is linked
// to a record (a work order and its asset), which files this device keeps pinned — only current
// revisions of pinned documents on records the person can read — the link / pin / unlink writes,
// and the prefetch plan and pass (one download at a time; failures do not stop the others).

import type { AppendRow, EditableState, EntityState, EntityStore } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type DocCacheEntry, memoryDocCache } from "./doc-cache.ts";
import { dropForgotten, planDrop, planPrefetch, runPrefetch } from "./doc-prefetch.ts";
import {
  currentRevisionOf,
  fileKind,
  findLink,
  indexDocuments,
  linkedDocuments,
  linkWrite,
  pinnedShas,
  pinWrite,
  revisionShas,
  unlinkWrite,
} from "./documents.tsx";

const SITE = "01J0000000000000000000SITE";
const sha = (n: number) => n.toString(16).padStart(64, "0");
const id = (prefix: string, n: number) => `${prefix}${String(n).padStart(26 - prefix.length, "0")}`;

function editable(
  entity: string,
  entityId: string,
  fields: Record<string, unknown>,
): EditableState {
  return { cls: "editable", entity, entity_id: entityId, fields, _clocks: {} };
}

function row(
  entity: string,
  entityId: string,
  fields: Record<string, unknown>,
  hlc = "0001",
  retracted_by: string | null = null,
): AppendRow {
  return {
    cls: "row",
    entity,
    entity_id: entityId,
    op_id: entityId,
    hlc,
    actor_id: "P",
    fields,
    retracted_by,
  };
}

/** Just what the pure functions read of an `EntityStore`: `scan` and `get`. */
function storeOf(states: EntityState[]): EntityStore {
  const byKey = new Map(states.map((s) => [`${s.entity}/${s.entity_id}`, s]));
  return {
    scan: (entity: string) => states.filter((s) => s.entity === entity),
    get: (entity: string, entityId: string) => byKey.get(`${entity}/${entityId}`),
  } as unknown as EntityStore;
}

const doc = (n: number, fields: Record<string, unknown> = {}) =>
  editable("document", id("D", n), {
    site_id: SITE,
    title: `Manual ${n}`,
    kind: "manual",
    access_class: "general",
    current_revision_id: null,
    ...fields,
  });

const revision = (n: number, docN: number, at: number, hlc = "0001", retracted = false) =>
  row(
    "document_revision",
    id("R", n),
    {
      document_id: id("D", docN),
      blob_sha: sha(n),
      file_name: `rev-${n}.pdf`,
      mime: "application/pdf",
      size: 100 * n,
      label: null,
      by: "P",
      at,
    },
    hlc,
    retracted ? "X" : null,
  );

const link = (
  n: number,
  docN: number,
  entity: string,
  entityId: string,
  extra: Record<string, unknown> = {},
) =>
  editable("document_link", id("L", n), {
    site_id: SITE,
    document_id: id("D", docN),
    entity,
    entity_id: entityId,
    pinned: false,
    ...extra,
  });

const asset = (n: number, extra: Record<string, unknown> = {}) =>
  editable("asset", id("A", n), { site_id: SITE, name: `Press ${n}`, ...extra });
const workOrder = (n: number, assetN: number | null) =>
  editable("work_order", id("W", n), {
    site_id: SITE,
    title: `Fix ${n}`,
    asset_id: assetN === null ? null : id("A", assetN),
  });

describe("documents from the replica", () => {
  it("the current revision is the one named, else the newest live one", () => {
    const states = [
      doc(1, { current_revision_id: id("R", 1) }),
      doc(2), // no pointer yet: the newest
      doc(3, { current_revision_id: id("R", 5) }), // names a retracted one: the newest live
      doc(4),
      revision(1, 1, 100),
      revision(2, 1, 200),
      revision(3, 2, 100, "0002"),
      revision(4, 2, 100, "0001"),
      revision(5, 3, 300, "0001", true),
      revision(6, 3, 200),
    ];
    const index = indexDocuments(storeOf(states));
    const current = (n: number) => {
      const d = index.byId.get(id("D", n));
      return d ? currentRevisionOf(d, index)?.id : "no document";
    };
    expect(current(1)).toBe(id("R", 1)); // LWW picked the older upload: it stays current
    expect(current(2)).toBe(id("R", 3)); // same millisecond: the later clock wins
    expect(current(3)).toBe(id("R", 6));
    expect(current(4)).toBeUndefined();
    expect(index.revisionsOf.get(id("D", 1))?.map((r) => r.id)).toEqual([id("R", 2), id("R", 1)]);
    expect(index.revisionsOf.get(id("D", 3))?.map((r) => r.id)).toEqual([id("R", 6)]);
  });

  it("deleted and restricted documents are not listed", () => {
    const index = indexDocuments(
      storeOf([doc(1), doc(2, { deleted_at: 5 }), doc(3, { access_class: "restricted" })]),
    );
    expect(index.documents.map((d) => d.id)).toEqual([id("D", 1)]);
  });

  it("a work order lists its own documents and its asset's, each once, pinned first", () => {
    const wo = id("W", 1);
    const a = id("A", 1);
    const states = [
      doc(1, { title: "Wiring" }),
      doc(2, { title: "Manual" }),
      doc(3, { title: "Aardvark" }),
      doc(4, { title: "Unrelated" }),
      link(1, 1, "work_order", wo),
      link(2, 2, "asset", a, { pinned: true }),
      link(3, 1, "asset", a),
      link(4, 3, "asset", a, { deleted_at: 9 }), // unlinked
      link(5, 4, "asset", id("A", 2)),
    ];
    const index = indexDocuments(storeOf(states));
    const items = linkedDocuments(index, [
      { entity: "work_order", id: wo },
      { entity: "asset", id: a },
    ]);
    expect(items.map((i) => [i.document.title, i.pinned, i.direct, i.links.length])).toEqual([
      ["Manual", true, false, 1],
      ["Wiring", false, true, 2],
    ]);
  });

  it("keeps pinned exactly the current revisions of pinned documents on readable records", () => {
    const states = [
      asset(1),
      asset(2, { deleted_at: 3 }),
      workOrder(1, 1),
      doc(1, { current_revision_id: id("R", 2) }),
      doc(2),
      doc(3, { deleted_at: 4 }),
      doc(4),
      doc(5),
      revision(1, 1, 100),
      revision(2, 1, 200),
      revision(3, 2, 100),
      revision(4, 3, 100),
      revision(5, 4, 100),
      revision(6, 5, 100),
      link(1, 1, "asset", id("A", 1), { pinned: true }),
      link(2, 2, "work_order", id("W", 1), { pinned: true }),
      link(3, 3, "asset", id("A", 1), { pinned: true }), // deleted document
      link(4, 4, "asset", id("A", 2), { pinned: true }), // deleted asset
      link(5, 5, "work_order", id("W", 9), { pinned: true }), // a work order not on this device
      link(6, 4, "location", id("O", 1), { pinned: true }), // a location not on this device
      link(7, 5, "asset", id("A", 1), { pinned: false }),
      link(8, 2, "asset", id("A", 1), { pinned: true, deleted_at: 7 }),
    ];
    expect([...pinnedShas(storeOf(states))].sort()).toEqual([sha(2), sha(3)]);
    expect(pinnedShas(null).size).toBe(0);
  });

  it("property: a pinned file is the current revision of a live document pinned on a live record", () => {
    const arbLink = fc.record({
      doc: fc.integer({ min: 1, max: 4 }),
      target: fc.integer({ min: 1, max: 4 }),
      pinned: fc.boolean(),
      deleted: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(arbLink, { maxLength: 12 }),
        fc.subarray([1, 2, 3, 4]),
        fc.subarray([1, 2, 3, 4]),
        (links, liveAssets, liveDocs) => {
          const states: EntityState[] = [
            ...liveAssets.map((n) => asset(n)),
            ...[1, 2, 3, 4].map((n) => doc(n, liveDocs.includes(n) ? {} : { deleted_at: 1 })),
            ...[1, 2, 3, 4].map((n) => revision(n, n, 100)),
            ...links.map((l, i) =>
              link(i + 1, l.doc, "asset", id("A", l.target), {
                pinned: l.pinned,
                ...(l.deleted ? { deleted_at: 1 } : {}),
              }),
            ),
          ];
          const expected = new Set(
            links
              .filter(
                (l) =>
                  l.pinned &&
                  !l.deleted &&
                  liveAssets.includes(l.target) &&
                  liveDocs.includes(l.doc),
              )
              .map((l) => sha(l.doc)),
          );
          const got = pinnedShas(storeOf(states));
          return got.size === expected.size && [...got].every((s) => expected.has(s));
        },
      ),
    );
  });

  it("link writes: a new link on the document's site, a revived one, a pin change, or nothing", () => {
    const a = id("A", 1);
    const states = [doc(1), doc(2), link(1, 2, "asset", a, { deleted_at: 5 })];
    const index = indexDocuments(storeOf(states));
    const d1 = index.byId.get(id("D", 1));
    const d2 = index.byId.get(id("D", 2));
    if (!d1 || !d2) throw new Error("fixture");
    expect(linkWrite(index, d1, { entity: "asset", id: a }, true)).toEqual({
      entity: "document_link",
      kind: "create",
      payload: {
        site_id: SITE,
        document_id: d1.id,
        entity: "asset",
        entity_id: a,
        pinned: true,
      },
    });
    // unlinked before: the same row comes back
    expect(linkWrite(index, d2, { entity: "asset", id: a }, false)).toEqual({
      entity: "document_link",
      entity_id: id("L", 1),
      kind: "update",
      payload: { deleted_at: null, deleted_by: null, pinned: false },
    });
    const live = indexDocuments(storeOf([doc(2), link(1, 2, "asset", a)]));
    const liveDoc = live.byId.get(id("D", 2));
    if (!liveDoc) throw new Error("fixture");
    expect(linkWrite(live, liveDoc, { entity: "asset", id: a }, false)).toBeNull();
    expect(linkWrite(live, liveDoc, { entity: "asset", id: a }, true)).toMatchObject({
      kind: "update",
      payload: { pinned: true },
    });
    const existing = findLink(live, liveDoc.id, { entity: "asset", id: a });
    if (!existing) throw new Error("fixture");
    expect(pinWrite(existing, true)).toEqual({
      entity: "document_link",
      entity_id: existing.id,
      kind: "update",
      payload: { pinned: true },
    });
    expect(unlinkWrite(existing)).toEqual({
      entity: "document_link",
      entity_id: existing.id,
      kind: "delete",
      payload: {},
    });
  });
});

describe("prefetch", () => {
  const entry = (n: number, reason: DocCacheEntry["reason"]): DocCacheEntry => ({
    sha: sha(n),
    size: 1,
    reason,
    used_at: 0,
  });

  it("plans downloads of missing pinned files, promotions and demotions", () => {
    const plan = planPrefetch(new Set([sha(1), sha(2), sha(3)]), [
      entry(2, "recent"),
      entry(3, "pinned"),
      entry(4, "pinned"),
      entry(5, "recent"),
    ]);
    expect(plan).toEqual({ download: [sha(1)], promote: [sha(2)], demote: [sha(4)] });
  });

  it("downloads one at a time, keeps going after a failure, and ends up with exactly the pinned set", async () => {
    const cache = memoryDocCache();
    await cache.put(sha(9), new Blob(["old"]), "pinned");
    await cache.put(sha(2), new Blob(["two"]), "recent");
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    const fetchBlob = async (s: string) => {
      asked.push(s);
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      if (s === sha(3)) throw new Error("404");
      return new Blob([s.slice(-1)], { type: "application/pdf" });
    };
    const wanted = new Set([sha(1), sha(2), sha(3), sha(4)]);
    const result = await runPrefetch({ cache, wanted, fetchBlob });
    expect(most).toBe(1);
    expect(asked).toEqual([sha(1), sha(3), sha(4)]);
    expect(result).toEqual({
      downloaded: [sha(1), sha(4)],
      failed: [sha(3)],
      noRoom: [],
      promoted: 1,
      demoted: 1,
    });
    const reasons = Object.fromEntries((await cache.entries()).map((e) => [e.sha, e.reason]));
    expect(reasons).toEqual({
      [sha(1)]: "pinned",
      [sha(2)]: "pinned",
      [sha(4)]: "pinned",
      [sha(9)]: "recent",
    });
    // a second pass only retries the failed one
    asked.length = 0;
    await runPrefetch({ cache, wanted, fetchBlob });
    expect(asked).toEqual([sha(3)]);
  });

  it("drops the kept files no revision names any more (a document moved to restricted, contracts §50)", async () => {
    expect(
      planDrop(new Set([sha(1), sha(3)]), [
        entry(3, "pinned"),
        entry(2, "recent"),
        entry(4, "pinned"),
      ]),
    ).toEqual([sha(2), sha(4)]);
    const cache = memoryDocCache();
    await cache.put(sha(1), new Blob(["one"]), "pinned");
    await cache.put(sha(2), new Blob(["two"]), "recent");
    // the replica names revision 1 (and a retracted one with file 5); file 2's document is gone
    const store = storeOf([
      row("document_revision", id("R", 1), { document_id: id("D", 1), blob_sha: sha(1) }),
      row(
        "document_revision",
        id("R", 5),
        { document_id: id("D", 1), blob_sha: sha(5) },
        "0002",
        id("R", 6),
      ),
    ]);
    expect([...revisionShas(store)].sort()).toEqual([sha(1), sha(5)]);
    expect(await dropForgotten(cache, revisionShas(store))).toBe(1);
    expect((await cache.entries()).map((e) => e.sha)).toEqual([sha(1)]);
    expect(await cache.get(sha(2))).toBeNull();
  });

  it("stops between files when asked (signed out, offline)", async () => {
    const cache = memoryDocCache();
    let calls = 0;
    const result = await runPrefetch({
      cache,
      wanted: new Set([sha(1), sha(2), sha(3)]),
      fetchBlob: async () => {
        calls += 1;
        return new Blob(["x"]);
      },
      shouldStop: () => calls >= 1,
    });
    expect(result.downloaded).toEqual([sha(1)]);
  });
});

describe("fileKind (contracts §61.1)", () => {
  it("a PDF, an image, plain text, or a file the phone app does not show", () => {
    expect(fileKind("application/pdf", "a.pdf")).toBe("pdf");
    expect(fileKind("", "manual.PDF")).toBe("pdf");
    expect(fileKind("image/png", "panel.png")).toBe("image");
    expect(fileKind("image/jpeg; charset=binary", "x")).toBe("image");
    expect(fileKind("text/plain;charset=utf-8", "notes.txt")).toBe("text");
    expect(fileKind("text/csv", "torques.csv")).toBe("text");
    expect(fileKind("application/octet-stream", "photo.JPG")).toBe("image");
    expect(fileKind("", "log.txt")).toBe("text");
    expect(
      fileKind(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "steps.docx",
      ),
    ).toBe("other");
    expect(fileKind("application/acad", "wiring.dwg")).toBe("other");
    expect(fileKind("application/zip", "backup.zip")).toBe("other");
    expect(fileKind("text/html", "page.html")).toBe("other");
    expect(fileKind("application/octet-stream", "blob.bin")).toBe("other");
  });
});
