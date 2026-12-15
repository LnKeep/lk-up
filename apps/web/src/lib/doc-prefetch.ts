// Pinned documents on this device (contracts §27, plan 5.10): which files to fetch, keep pinned or
// let go, and one pass that does it — one download at a time with the bearer token. The
// `DocPrefetcher` component runs passes while the person is signed in, online and the page is
// visible; `/sync` asks for one now with `requestDocPrefetch()`.

import { type DocCache, type DocCacheEntry, pinFits, pinnedBytes } from "./doc-cache.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

export interface PrefetchPlan {
  /** Pinned files this device does not have yet. */
  download: string[];
  /** Files kept as recent that are pinned now. */
  promote: string[];
  /** Files kept as pinned that no longer are (unpinned, or not the current revision any more). */
  demote: string[];
}

/** What a pass must do to make the pinned entries of the cache equal `wanted`. */
export function planPrefetch(
  wanted: ReadonlySet<string>,
  entries: readonly DocCacheEntry[],
): PrefetchPlan {
  const have = new Map(entries.map((e) => [e.sha, e]));
  const download: string[] = [];
  const promote: string[] = [];
  for (const sha of [...wanted].sort()) {
    const entry = have.get(sha);
    if (!entry) download.push(sha);
    else if (entry.reason !== "pinned") promote.push(sha);
  }
  const demote = entries
    .filter((e) => e.reason === "pinned" && !wanted.has(e.sha))
    .map((e) => e.sha)
    .sort();
  return { download, promote, demote };
}

/**
 * Kept files that no revision in the replica names any more (contracts §50: a document moved to
 * restricted is forgotten by every device, and "Restricted removes this document from every
 * phone"; also a document of a site the person left). Sorted.
 */
export function planDrop(known: ReadonlySet<string>, entries: readonly DocCacheEntry[]): string[] {
  return entries
    .filter((e) => !known.has(e.sha))
    .map((e) => e.sha)
    .sort();
}

/** Removes the kept files `planDrop` names; returns how many left the device. */
export async function dropForgotten(cache: DocCache, known: ReadonlySet<string>): Promise<number> {
  const drop = planDrop(known, await cache.entries());
  for (const sha of drop) await cache.remove(sha);
  return drop.length;
}

export type FetchBlob = (sha: string) => Promise<Blob>;

export interface PrefetchResult {
  downloaded: string[];
  /** Downloads that failed (offline, not on the server yet, refused); tried again next pass. */
  failed: string[];
  /**
   * Pinned files left off this device because they would take the pinned total over the
   * device's «Keep offline up to» (contracts §74.2); nothing pinned is evicted to make room.
   */
  noRoom: string[];
  promoted: number;
  demoted: number;
}

/**
 * One pass: demote, promote, then download the missing pinned files one at a time. A failed
 * download does not stop the others; `shouldStop` (signed out, went offline) ends the pass
 * between files. With a `cap` (contracts §74.2, bytes; null or absent = no limit) a promotion or
 * download that would take the pinned total over it is skipped (`noRoom`; `sizeOf` — the
 * revision's size from the replica — saves the download, else the downloaded size decides); what
 * is pinned already stays, even over a lowered cap.
 */
export async function runPrefetch(opts: {
  cache: DocCache;
  wanted: ReadonlySet<string>;
  fetchBlob: FetchBlob;
  shouldStop?: () => boolean;
  cap?: number | null;
  sizeOf?: (sha: string) => number | undefined;
}): Promise<PrefetchResult> {
  const { cache, wanted, fetchBlob } = opts;
  const stop = opts.shouldStop ?? (() => false);
  const cap = opts.cap ?? null;
  const entries = await cache.entries();
  const plan = planPrefetch(wanted, entries);
  const result: PrefetchResult = {
    downloaded: [],
    failed: [],
    noRoom: [],
    promoted: 0,
    demoted: 0,
  };
  const sizes = new Map(entries.map((e) => [e.sha, e.size]));
  const demoted = new Set(plan.demote);
  let used = pinnedBytes(entries.filter((e) => !demoted.has(e.sha)));
  for (const sha of plan.demote) {
    const blob = await cache.get(sha);
    if (blob) {
      await cache.put(sha, blob, "recent");
      result.demoted += 1;
    }
  }
  for (const sha of plan.promote) {
    const size = sizes.get(sha) ?? 0;
    if (!pinFits(used, size, cap)) {
      result.noRoom.push(sha);
      continue;
    }
    const blob = await cache.get(sha);
    if (blob) {
      await cache.put(sha, blob, "pinned");
      used += blob.size;
      result.promoted += 1;
    }
  }
  for (const sha of plan.download) {
    if (stop()) break;
    const known = opts.sizeOf?.(sha);
    if (known !== undefined && !pinFits(used, known, cap)) {
      result.noRoom.push(sha);
      continue;
    }
    try {
      const blob = await fetchBlob(sha);
      if (!pinFits(used, blob.size, cap)) {
        result.noRoom.push(sha);
        continue;
      }
      await cache.put(sha, blob, "pinned");
      used += blob.size;
      result.downloaded.push(sha);
    } catch {
      result.failed.push(sha);
    }
  }
  return result;
}

/** A blob's bytes from the server (`GET /blobs/:sha` with the bearer token). */
export async function fetchDocumentBlob(sha: string): Promise<Blob> {
  const res = await fetch(apiUrl(`/blobs/${sha}`), { headers: authHeaders(), cache: "no-store" });
  if (!res.ok) throw new Error(`GET /blobs/${sha}: ${res.status}`);
  return res.blob();
}

// ----- "Refresh" on /sync -----

const requests = new Set<() => void>();

/** The prefetcher listens here; returns the unsubscribe. */
export function onDocPrefetchRequest(listener: () => void): () => void {
  requests.add(listener);
  return () => {
    requests.delete(listener);
  };
}

/** Asks the mounted prefetcher for a pass now (the back-off of failed files is cleared). */
export function requestDocPrefetch(): void {
  for (const listener of [...requests]) listener();
}
