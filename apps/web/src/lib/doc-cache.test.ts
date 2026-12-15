// @vitest-environment node
// The document cache (contracts §27): recent entries are bounded by count and bytes (least
// recently used out first, pinned never counted), an entry keeps its use time when it is only
// re-labelled, and both backends — memory and Cache Storage (here a fake over Node's Request /
// Response) — behave the same.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cacheStorageDocCache,
  type DocCache,
  type DocCacheEntry,
  docCacheKey,
  docCacheSummary,
  memoryDocCache,
  PIN_CAP_DEFAULT,
  PIN_CAP_KEY,
  PIN_CAPS,
  parsePinCap,
  pinFits,
  pinnedBytes,
  pinRoom,
  RECENT_MAX_BYTES,
  RECENT_MAX_ENTRIES,
  readPinCap,
  recentOverflow,
  savePinCap,
  subscribeDocCache,
} from "./doc-cache.ts";
import { runPrefetch } from "./doc-prefetch.ts";

/** A Cache Storage over maps: enough of `CacheStorage` / `Cache` for the cache module. */
function fakeCacheStorage(): CacheStorage & { stores: Map<string, Map<string, Response>> } {
  const stores = new Map<string, Map<string, Response>>();
  const cacheOf = (map: Map<string, Response>): Cache =>
    ({
      async match(request: RequestInfo | URL) {
        const url = typeof request === "string" ? request : (request as Request).url;
        return map.get(url)?.clone();
      },
      async put(request: RequestInfo | URL, response: Response) {
        const url = typeof request === "string" ? request : (request as Request).url;
        // a real cache stores the body: read it once here
        const body = await response.blob();
        map.set(url, new Response(body, { status: response.status, headers: response.headers }));
      },
      async delete(request: RequestInfo | URL) {
        const url = typeof request === "string" ? request : (request as Request).url;
        return map.delete(url);
      },
      async keys() {
        return [...map.keys()].map((url) => new Request(url));
      },
    }) as unknown as Cache;
  return {
    stores,
    async open(name: string) {
      let map = stores.get(name);
      if (!map) {
        map = new Map();
        stores.set(name, map);
      }
      return cacheOf(map);
    },
    async delete(name: string) {
      return stores.delete(name);
    },
    async has(name: string) {
      return stores.has(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async match() {
      return undefined;
    },
  } as unknown as CacheStorage & { stores: Map<string, Map<string, Response>> };
}

function file(size: number, fill = 1, type = "application/pdf"): Blob {
  return new Blob([new Uint8Array(size).fill(fill)], { type });
}

const sha = (n: number) => n.toString(16).padStart(64, "0");

function manualClock(start = 1_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("recentOverflow", () => {
  const e = (n: number, reason: DocCacheEntry["reason"], size: number, used_at: number) => ({
    sha: sha(n),
    reason,
    size,
    used_at,
  });

  it("keeps the most recently used within the count and the bytes; pinned never count", () => {
    const entries = [
      e(1, "recent", 10, 100),
      e(2, "recent", 10, 300),
      e(3, "pinned", 1_000, 50),
      e(4, "recent", 10, 200),
    ];
    expect(recentOverflow(entries, { maxEntries: 2, maxBytes: 1_000 })).toEqual([sha(1)]);
    expect(recentOverflow(entries, { maxEntries: 5, maxBytes: 20 })).toEqual([sha(1)]);
    expect(recentOverflow(entries, { maxEntries: 5, maxBytes: 15 })).toEqual([sha(4), sha(1)]);
    expect(recentOverflow(entries, { maxEntries: 0, maxBytes: 1_000 })).toEqual([
      sha(2),
      sha(4),
      sha(1),
    ]);
  });

  it("the defaults are 20 entries and 300 MB", () => {
    expect(RECENT_MAX_ENTRIES).toBe(20);
    expect(RECENT_MAX_BYTES).toBe(300 * 1024 * 1024);
  });

  it("property: what stays fits the limits, only recent files go, each one because a newer set is full", () => {
    const arbEntry = fc.record({
      sha: fc.stringMatching(/^[0-9a-f]{64}$/),
      reason: fc.constantFrom<DocCacheEntry["reason"]>("pinned", "recent"),
      size: fc.integer({ min: 0, max: 100 }),
      used_at: fc.integer({ min: 0, max: 1_000 }),
    });
    const newer = (a: DocCacheEntry, b: DocCacheEntry) =>
      a.used_at > b.used_at || (a.used_at === b.used_at && a.sha < b.sha);
    fc.assert(
      fc.property(
        fc.uniqueArray(arbEntry, { selector: (x) => x.sha, maxLength: 30 }),
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 0, max: 400 }),
        (entries, maxEntries, maxBytes) => {
          const drop = new Set(recentOverflow(entries, { maxEntries, maxBytes }));
          const kept = entries.filter((x) => x.reason === "recent" && !drop.has(x.sha));
          const bytes = (list: DocCacheEntry[]) => list.reduce((sum, x) => sum + x.size, 0);
          return (
            kept.length <= maxEntries &&
            bytes(kept) <= maxBytes &&
            entries.every((x) => !drop.has(x.sha) || x.reason === "recent") &&
            entries
              .filter((x) => drop.has(x.sha))
              .every((x) => {
                const before = kept.filter((k) => newer(k, x));
                return before.length + 1 > maxEntries || bytes(before) + x.size > maxBytes;
              })
          );
        },
      ),
    );
  });
});

describe.each([
  [
    "memory",
    (now: () => number) => memoryDocCache({ now, limits: { maxEntries: 3, maxBytes: 100 } }),
  ],
  [
    "Cache Storage",
    (now: () => number) =>
      cacheStorageDocCache(fakeCacheStorage(), { now, limits: { maxEntries: 3, maxBytes: 100 } }),
  ],
] as const)("the %s cache", (_name, make: (now: () => number) => DocCache) => {
  it("stores, reads, re-labels and removes files", async () => {
    const clock = manualClock();
    const cache = make(clock.now);
    expect(await cache.get(sha(1))).toBeNull();
    await cache.put(sha(1), file(10, 7), "pinned");
    const got = await cache.get(sha(1));
    expect(got?.size).toBe(10);
    expect(got?.type).toBe("application/pdf");
    expect(new Uint8Array((await got?.arrayBuffer()) ?? new ArrayBuffer(0))[0]).toBe(7);
    expect(await cache.entries()).toEqual([
      { sha: sha(1), size: 10, reason: "pinned", used_at: 1_000 },
    ]);
    // re-labelled later: the use time stays; touch moves it
    clock.advance(500);
    await cache.put(sha(1), file(10, 7), "recent");
    expect((await cache.entries())[0]).toMatchObject({ reason: "recent", used_at: 1_000 });
    await cache.touch(sha(1));
    expect((await cache.entries())[0]?.used_at).toBe(1_500);
    await cache.touch(sha(9)); // absent: nothing happens
    await cache.remove(sha(1));
    expect(await cache.entries()).toEqual([]);
    expect(await cache.get(sha(1))).toBeNull();
  });

  it("bounds the recent files (least recently used out), never the pinned ones", async () => {
    const clock = manualClock();
    const cache = make(clock.now);
    for (let n = 1; n <= 5; n++) {
      await cache.put(sha(100 + n), file(40), "pinned");
      clock.advance(10);
    }
    for (let n = 1; n <= 3; n++) {
      await cache.put(sha(n), file(20), "recent");
      clock.advance(10);
    }
    await cache.touch(sha(1)); // now the newest
    clock.advance(10);
    await cache.put(sha(4), file(20), "recent"); // the fourth recent: sha(2) goes
    const recent = (await cache.entries())
      .filter((x) => x.reason === "recent")
      .map((x) => x.sha)
      .sort();
    expect(recent).toEqual([sha(1), sha(3), sha(4)]);
    // the bytes too: 70 + 20 (sha 4) fit in 100, the older ones do not
    clock.advance(10);
    await cache.put(sha(5), file(70), "recent");
    const after = await cache.entries();
    expect(
      after
        .filter((x) => x.reason === "recent")
        .map((x) => x.sha)
        .sort(),
    ).toEqual([sha(4), sha(5)]);
    expect(after.filter((x) => x.reason === "pinned")).toHaveLength(5);
    expect(docCacheSummary(after)).toEqual({ pinned: 5, recent: 2, bytes: 5 * 40 + 20 + 70 });
  });

  it("clear drops everything and tells the listeners", async () => {
    const cache = make(manualClock().now);
    let changes = 0;
    const stop = subscribeDocCache(() => {
      changes += 1;
    });
    await cache.put(sha(1), file(5), "pinned");
    await cache.put(sha(2), file(5), "recent");
    await cache.clear();
    stop();
    expect(changes).toBe(3);
    expect(await cache.entries()).toEqual([]);
    // usable again afterwards
    await cache.put(sha(3), file(5), "recent");
    expect((await cache.entries()).map((x) => x.sha)).toEqual([sha(3)]);
  });
});

describe("Cache Storage layout", () => {
  it("one response per blob under lkup.invalid, reason and times in its headers", async () => {
    const storage = fakeCacheStorage();
    const cache = cacheStorageDocCache(storage, { now: () => 42 });
    await cache.put(sha(1), file(3), "pinned");
    const stored = storage.stores.get("lkup-docs-v1")?.get(docCacheKey(sha(1)));
    expect(docCacheKey(sha(1))).toBe(`https://lkup.invalid/blob/${sha(1)}`);
    expect(stored?.headers.get("x-lkup-reason")).toBe("pinned");
    expect(stored?.headers.get("x-lkup-size")).toBe("3");
    expect(stored?.headers.get("x-lkup-used-at")).toBe("42");
    expect(stored?.headers.get("content-type")).toBe("application/pdf");
    await cache.clear();
    expect(storage.stores.has("lkup-docs-v1")).toBe(false);
  });
});

// ----- contracts §74.2: the room for pinned documents -----

describe("the pin cap (contracts §74.2)", () => {
  const pinned = (n: number, size: number): DocCacheEntry => ({
    sha: sha(n),
    size,
    reason: "pinned",
    used_at: n,
  });
  const recent = (n: number, size: number): DocCacheEntry => ({
    sha: sha(n),
    size,
    reason: "recent",
    used_at: n,
  });

  it("counts the pinned bytes only", () => {
    expect(pinnedBytes([])).toBe(0);
    expect(pinnedBytes([pinned(1, 100), recent(2, 1000), pinned(3, 50)])).toBe(150);
  });

  it("a pin fits while the pinned total stays within the cap; no cap = always", () => {
    expect(pinFits(400, 100, 500)).toBe(true);
    expect(pinFits(400, 101, 500)).toBe(false);
    expect(pinFits(10_000_000_000, 1, null)).toBe(true);
    const entries = [pinned(1, 300), recent(2, 150)];
    expect(pinRoom(entries, { sha: sha(9), size: 200 }, 500)).toEqual({ ok: true });
    expect(pinRoom(entries, { sha: sha(9), size: 201 }, 500)).toEqual({
      ok: false,
      used: 300,
      cap: 500,
    });
    // a recent file being pinned takes room too; one already pinned takes none
    expect(pinRoom(entries, { sha: sha(2), size: 250 }, 500).ok).toBe(false);
    expect(pinRoom(entries, { sha: sha(1), size: 300 }, 100)).toEqual({ ok: true });
    expect(pinRoom(entries, { sha: null, size: 10_000 }, null)).toEqual({ ok: true });
  });

  it("over a lowered cap: nothing is dropped, every new pin is refused (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1000 }), { maxLength: 10 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 1, max: 1000 }),
        (sizes, cap, size) => {
          const entries = sizes.map((n, i) => pinned(i, n));
          const room = pinRoom(entries, { sha: sha(999), size }, cap);
          const used = pinnedBytes(entries);
          return room.ok === used + size <= cap && (room.ok || room.used === used);
        },
      ),
    );
  });

  it("reads and keeps the choice on the device: 500 MB by default, unknown values ignored", () => {
    expect(PIN_CAPS).toEqual([250_000_000, 500_000_000, 1_000_000_000, 2_000_000_000, null]);
    expect(parsePinCap(null)).toBe(PIN_CAP_DEFAULT);
    expect(parsePinCap("1000000000")).toBe(1_000_000_000);
    expect(parsePinCap("none")).toBeNull();
    expect(parsePinCap("12345")).toBe(PIN_CAP_DEFAULT);
    expect(parsePinCap("")).toBe(PIN_CAP_DEFAULT);
    const store = new Map<string, string>();
    const fake = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    const g = globalThis as { localStorage?: unknown };
    const before = g.localStorage;
    g.localStorage = fake;
    let heard = 0;
    const off = subscribeDocCache(() => {
      heard += 1;
    });
    try {
      expect(readPinCap()).toBe(500_000_000);
      savePinCap(250_000_000);
      expect(store.get(PIN_CAP_KEY)).toBe("250000000");
      expect(readPinCap()).toBe(250_000_000);
      savePinCap(null);
      expect(store.get(PIN_CAP_KEY)).toBe("none");
      expect(readPinCap()).toBeNull();
      savePinCap(PIN_CAP_DEFAULT);
      expect(store.has(PIN_CAP_KEY)).toBe(false);
      expect(heard).toBe(3);
    } finally {
      off();
      g.localStorage = before;
    }
  });

  it("the prefetch keeps within the cap and never evicts what is pinned", async () => {
    const cache = memoryDocCache();
    await cache.put(sha(1), file(300), "pinned");
    await cache.put(sha(2), file(150), "recent");
    const asked: string[] = [];
    const fetchBlob = async (s: string) => {
      asked.push(s);
      return file(s === sha(3) ? 100 : 400);
    };
    const wanted = new Set([sha(1), sha(2), sha(3), sha(4)]);
    const sizes = new Map([
      [sha(3), 100],
      [sha(4), 400],
    ]);
    const result = await runPrefetch({
      cache,
      wanted,
      fetchBlob,
      cap: 600,
      sizeOf: (s) => sizes.get(s),
    });
    // 300 pinned + 150 promoted = 450; file 3 (100) fits, file 4 (400) does not: not downloaded
    expect(result).toMatchObject({ promoted: 1, downloaded: [sha(3)], noRoom: [sha(4)] });
    expect(asked).toEqual([sha(3)]);
    expect(pinnedBytes(await cache.entries())).toBe(550);
    // a lowered cap: what is pinned stays, nothing new comes
    const again = await runPrefetch({ cache, wanted, fetchBlob, cap: 100 });
    expect(again.noRoom).toEqual([sha(4)]);
    expect(pinnedBytes(await cache.entries())).toBe(550);
    // no size known beforehand: the download decides, and is not kept
    const unknown = await runPrefetch({ cache, wanted, fetchBlob, cap: 700 });
    expect(unknown.noRoom).toEqual([sha(4)]);
    expect(await cache.get(sha(4))).toBeNull();
    // no limit: everything comes
    const all = await runPrefetch({ cache, wanted, fetchBlob, cap: null });
    expect(all.downloaded).toEqual([sha(4)]);
    expect(pinnedBytes(await cache.entries())).toBe(950);
  });
});
