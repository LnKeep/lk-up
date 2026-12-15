// Documents kept on this device for offline use (plan 5.10 "pinned and recently opened",
// contracts §27): the current revision of every pinned document, and the files opened while
// online. Over the Cache Storage API (`caches.open("lkup-docs-v1")`, one response per blob under
// `https://lkup.invalid/blob/<sha>`, the reason and the times in its headers), with an in-memory
// fallback where `caches` is missing (jsdom, an insecure origin) or refuses to open. Not sealed:
// general documents are replica data, not the person's queue. "Recent" entries are bounded
// (least recently used first out); pinned ones are not counted there but by the device's «Keep
// offline up to» (contracts §74.2: a pin over it is refused, nothing pinned is evicted). Wiped
// with the replica.

export type DocCacheReason = "pinned" | "recent";

export interface DocCacheEntry {
  sha: string;
  size: number;
  reason: DocCacheReason;
  /** When the file was last opened (or cached, if never opened), unix ms. */
  used_at: number;
}

export interface DocCache {
  /** The cached file, or null. Does not count as a use (see `touch`). */
  get(sha: string): Promise<Blob | null>;
  /**
   * Stores (or re-labels) a file. An existing entry keeps its `used_at`; a new one is used now.
   * A `recent` entry may push the least recently used recent ones out.
   */
  put(sha: string, blob: Blob, reason: DocCacheReason): Promise<void>;
  /** Marks a cached file as used now (the LRU order of the recent ones). */
  touch(sha: string): Promise<void>;
  entries(): Promise<DocCacheEntry[]>;
  remove(sha: string): Promise<void>;
  clear(): Promise<void>;
}

export const DOC_CACHE_NAME = "lkup-docs-v1";
/** At most this many recent entries… */
export const RECENT_MAX_ENTRIES = 20;
/** …and this many bytes of them (pinned entries do not count). */
export const RECENT_MAX_BYTES = 300 * 1024 * 1024;

export interface RecentLimits {
  maxEntries: number;
  maxBytes: number;
}

export const RECENT_LIMITS: RecentLimits = {
  maxEntries: RECENT_MAX_ENTRIES,
  maxBytes: RECENT_MAX_BYTES,
};

/** The Cache Storage key of a blob: a URL no request ever goes to. */
export function docCacheKey(sha: string): string {
  return `https://lkup.invalid/blob/${sha}`;
}

const KEY_PREFIX = "https://lkup.invalid/blob/";
const H_REASON = "x-lkup-reason";
const H_SIZE = "x-lkup-size";
const H_USED = "x-lkup-used-at";
const H_CACHED = "x-lkup-cached-at";

/**
 * The recent entries to drop so that at most `maxEntries` of them, of at most `maxBytes`
 * together, stay: the most recently used are kept. Pinned entries are never dropped here.
 */
export function recentOverflow(
  entries: readonly DocCacheEntry[],
  limits: RecentLimits = RECENT_LIMITS,
): string[] {
  const recent = entries
    .filter((e) => e.reason === "recent")
    .sort((a, b) => b.used_at - a.used_at || (a.sha < b.sha ? -1 : 1));
  const drop: string[] = [];
  let count = 0;
  let bytes = 0;
  for (const e of recent) {
    if (count + 1 <= limits.maxEntries && bytes + e.size <= limits.maxBytes) {
      count += 1;
      bytes += e.size;
    } else drop.push(e.sha);
  }
  return drop;
}

/** "N pinned, M recent (X bytes)" for the `/sync` board. */
export function docCacheSummary(entries: readonly DocCacheEntry[]): {
  pinned: number;
  recent: number;
  bytes: number;
} {
  let pinned = 0;
  let recent = 0;
  let bytes = 0;
  for (const e of entries) {
    if (e.reason === "pinned") pinned += 1;
    else recent += 1;
    bytes += e.size;
  }
  return { pinned, recent, bytes };
}

// ----- contracts §74.2: the room for pinned documents on this device -----

/**
 * «Keep offline up to» (contracts §74.2): the choices, in bytes (decimal, as the screens print
 * sizes), `null` = No limit. Stored on the device, not synced: a phone and a PC differ.
 */
export const PIN_CAPS: readonly (number | null)[] = [
  250_000_000,
  500_000_000,
  1_000_000_000,
  2_000_000_000,
  null,
];
/** What a device starts with: 500 MB. */
export const PIN_CAP_DEFAULT = 500_000_000;
/** The device's key for the choice: `"none"` = No limit, else bytes. */
export const PIN_CAP_KEY = "lkup.pin_cap";

/** Bytes of the pinned entries kept on this device (what «Offline documents: X of Y» counts). */
export function pinnedBytes(entries: readonly DocCacheEntry[]): number {
  let bytes = 0;
  for (const e of entries) if (e.reason === "pinned") bytes += e.size;
  return bytes;
}

/** Whether the pinned files may grow by `size` bytes: never over the cap; no cap = always. */
export function pinFits(used: number, size: number, cap: number | null): boolean {
  return cap === null || used + Math.max(0, size) <= cap;
}

export type PinRoom = { ok: true } | { ok: false; used: number; cap: number };

/**
 * May this device pin a file (`sha`, `size` bytes)? Already pinned here = yes (it takes no new
 * room); else only if the pinned total stays within the cap (contracts §74.2: a pin over the cap
 * is refused, pinned entries are never evicted silently).
 */
export function pinRoom(
  entries: readonly DocCacheEntry[],
  file: { sha: string | null; size: number },
  cap: number | null,
): PinRoom {
  if (cap === null) return { ok: true };
  if (file.sha && entries.some((e) => e.sha === file.sha && e.reason === "pinned")) {
    return { ok: true };
  }
  const used = pinnedBytes(entries);
  return pinFits(used, file.size, cap) ? { ok: true } : { ok: false, used, cap };
}

/** The stored choice: one of `PIN_CAPS`, the default when absent or unknown. */
export function parsePinCap(raw: string | null | undefined): number | null {
  if (raw === "none") return null;
  const n = Number(raw);
  return raw != null && PIN_CAPS.includes(n) ? n : PIN_CAP_DEFAULT;
}

function capStorage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/** This device's «Keep offline up to», in bytes; null = No limit. */
export function readPinCap(): number | null {
  try {
    return parsePinCap(capStorage()?.getItem(PIN_CAP_KEY));
  } catch {
    return PIN_CAP_DEFAULT;
  }
}

/** Keeps the choice on this device (the default removes the key) and tells the screens. */
export function savePinCap(cap: number | null): void {
  try {
    const store = capStorage();
    if (cap === PIN_CAP_DEFAULT) store?.removeItem(PIN_CAP_KEY);
    else store?.setItem(PIN_CAP_KEY, cap === null ? "none" : String(cap));
  } catch {
    // Not kept (private mode): the choice holds until the page reloads.
  }
  changed();
}

// ----- change notifications (the /sync line and the "Available offline" marks follow them) -----

const listeners = new Set<() => void>();

/** Called after every put, remove and clear of any cache made here. */
export function subscribeDocCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function changed(): void {
  for (const listener of [...listeners]) listener();
}

// ----- the two backends -----

export interface DocCacheOptions {
  /** Unix ms; tests pass a manual clock. */
  now?: () => number;
  limits?: RecentLimits;
}

interface MemoryItem {
  blob: Blob;
  entry: DocCacheEntry;
}

/** The cache kept in memory for this page's life: jsdom, insecure origins, a refused open. */
export function memoryDocCache(options: DocCacheOptions = {}): DocCache {
  const now = options.now ?? (() => Date.now());
  const limits = options.limits ?? RECENT_LIMITS;
  const items = new Map<string, MemoryItem>();
  const evict = () => {
    for (const sha of recentOverflow(
      [...items.values()].map((i) => i.entry),
      limits,
    )) {
      items.delete(sha);
    }
  };
  return {
    async get(sha) {
      return items.get(sha)?.blob ?? null;
    },
    async put(sha, blob, reason) {
      const used_at = items.get(sha)?.entry.used_at ?? now();
      items.set(sha, { blob, entry: { sha, size: blob.size, reason, used_at } });
      if (reason === "recent") evict();
      changed();
    },
    async touch(sha) {
      const item = items.get(sha);
      if (item) item.entry = { ...item.entry, used_at: now() };
    },
    async entries() {
      return [...items.values()].map((i) => ({ ...i.entry }));
    },
    async remove(sha) {
      if (items.delete(sha)) changed();
    },
    async clear() {
      items.clear();
      changed();
    },
  };
}

function entryOf(sha: string, res: Response): DocCacheEntry {
  const reason = res.headers.get(H_REASON) === "pinned" ? "pinned" : "recent";
  const size = Number(res.headers.get(H_SIZE));
  const used = Number(res.headers.get(H_USED));
  return {
    sha,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    reason,
    used_at: Number.isFinite(used) ? used : 0,
  };
}

function responseFor(blob: Blob, reason: DocCacheReason, usedAt: number, cachedAt: number) {
  return new Response(blob, {
    status: 200,
    headers: {
      "content-type": blob.type || "application/octet-stream",
      [H_REASON]: reason,
      [H_SIZE]: String(blob.size),
      [H_USED]: String(usedAt),
      [H_CACHED]: String(cachedAt),
    },
  });
}

/** The cache over the Cache Storage API. `storage` defaults to `globalThis.caches`. */
export function cacheStorageDocCache(
  storage: CacheStorage,
  options: DocCacheOptions = {},
): DocCache {
  const now = options.now ?? (() => Date.now());
  const limits = options.limits ?? RECENT_LIMITS;
  let opened: Promise<Cache> | null = null;
  const open = () => {
    opened ??= storage.open(DOC_CACHE_NAME);
    return opened;
  };
  const entries = async (): Promise<DocCacheEntry[]> => {
    const cache = await open();
    const out: DocCacheEntry[] = [];
    for (const request of await cache.keys()) {
      if (!request.url.startsWith(KEY_PREFIX)) continue;
      const res = await cache.match(request);
      if (res) out.push(entryOf(request.url.slice(KEY_PREFIX.length), res));
    }
    return out;
  };
  return {
    async get(sha) {
      const res = await (await open()).match(docCacheKey(sha));
      return res ? res.blob() : null;
    },
    async put(sha, blob, reason) {
      const cache = await open();
      const key = docCacheKey(sha);
      const existing = await cache.match(key);
      const at = now();
      const usedAt = existing ? entryOf(sha, existing).used_at : at;
      const cachedAt = Number(existing?.headers.get(H_CACHED)) || at;
      await cache.put(key, responseFor(blob, reason, usedAt, cachedAt));
      if (reason === "recent") {
        for (const drop of recentOverflow(await entries(), limits)) {
          await cache.delete(docCacheKey(drop));
        }
      }
      changed();
    },
    async touch(sha) {
      const cache = await open();
      const key = docCacheKey(sha);
      const res = await cache.match(key);
      if (!res) return;
      const entry = entryOf(sha, res);
      const cachedAt = Number(res.headers.get(H_CACHED)) || entry.used_at;
      await cache.put(key, responseFor(await res.blob(), entry.reason, now(), cachedAt));
    },
    entries,
    async remove(sha) {
      if (await (await open()).delete(docCacheKey(sha))) changed();
    },
    async clear() {
      opened = null;
      await storage.delete(DOC_CACHE_NAME);
      changed();
    },
  };
}

/**
 * Cache Storage when this page may use it, else memory. A Cache Storage that refuses to open (a
 * private window) means memory for the rest of the page's life; a refused write (the quota) is
 * the caller's error, the entries already there stay.
 */
function createDocCache(): DocCache {
  const storage = (globalThis as { caches?: CacheStorage }).caches;
  if (!storage || typeof storage.open !== "function") return memoryDocCache();
  let chosen: Promise<DocCache> | null = null;
  const choose = () => {
    chosen ??= storage.open(DOC_CACHE_NAME).then(
      () => cacheStorageDocCache(storage),
      () => memoryDocCache(),
    );
    return chosen;
  };
  return {
    get: async (sha) => (await choose()).get(sha),
    put: async (sha, blob, reason) => (await choose()).put(sha, blob, reason),
    touch: async (sha) => (await choose()).touch(sha),
    entries: async () => (await choose()).entries(),
    remove: async (sha) => (await choose()).remove(sha),
    clear: async () => (await choose()).clear(),
  };
}

let instance: DocCache | null = null;

/** This page's document cache. */
export function docCache(): DocCache {
  instance ??= createDocCache();
  return instance;
}

/** Tests put a memory cache (or a fake Cache Storage) here; `null` goes back to the default. */
export function setDocCache(cache: DocCache | null): void {
  instance = cache;
  changed();
}

/**
 * Drops every document kept on this device: with the replica on sign-out, forget device and
 * `node_forgotten` (contracts §27). Never throws.
 */
export async function clearDocCache(): Promise<void> {
  try {
    await docCache().clear();
  } catch {
    // An unreadable cache is as good as gone; the next session starts from an empty one.
  }
}
