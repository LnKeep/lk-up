// Opening a document revision (contracts §27): the copy kept on this device when there is one
// (pinned or recent), else the bytes still queued here for the upload, else — online — a download
// kept as "recent", else "not on this device". Plus the hooks the screens use to show which
// documents are available offline.

import { useCallback, useEffect, useState } from "react";
import { useOptionalSync } from "../sync/context.tsx";
import {
  type DocCacheEntry,
  docCache,
  type PinRoom,
  pinRoom,
  readPinCap,
  savePinCap,
  subscribeDocCache,
} from "./doc-cache.ts";
import { type FetchBlob, fetchDocumentBlob } from "./doc-prefetch.ts";
import { blobViewUrl } from "./probe.ts";
import { getSessionToken } from "./session.ts";

/** `navigator.onLine`, following the `online` / `offline` events. */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() => globalThis.navigator?.onLine !== false);
  useEffect(() => {
    const update = () => setOnline(globalThis.navigator?.onLine !== false);
    globalThis.addEventListener?.("online", update);
    globalThis.addEventListener?.("offline", update);
    // An event between the first render and this effect had no listener yet: read the state again.
    update();
    return () => {
      globalThis.removeEventListener?.("online", update);
      globalThis.removeEventListener?.("offline", update);
    };
  }, []);
  return online;
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/** True while the page is visible (`document.visibilityState`). */
export function useVisible(): boolean {
  const [visible, setVisible] = useState(pageVisible);
  useEffect(() => {
    const update = () => setVisible(pageVisible());
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

export interface DocCacheView {
  entries: DocCacheEntry[];
  bySha: Map<string, DocCacheEntry>;
  /** Read the cache again (after a pass the screen asked for). */
  reload(): void;
}

/** The entries of the document cache, read again after every change. */
export function useDocCacheEntries(): DocCacheView {
  const [entries, setEntries] = useState<DocCacheEntry[]>([]);
  const [generation, setGeneration] = useState(0);
  const reload = useCallback(() => setGeneration((g) => g + 1), []);
  useEffect(() => subscribeDocCache(reload), [reload]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `generation` asks for a fresh read
  useEffect(() => {
    let live = true;
    docCache()
      .entries()
      .then((list) => {
        if (live) setEntries(list);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [generation]);
  return { entries, bySha: new Map(entries.map((e) => [e.sha, e])), reload };
}

/**
 * This device's «Keep offline up to» (contracts §74.2), in bytes (null = No limit), and the
 * setter that keeps it on the device; every screen showing it follows a change.
 */
export function usePinCap(): [number | null, (cap: number | null) => void] {
  const [cap, setCap] = useState<number | null>(readPinCap);
  useEffect(() => subscribeDocCache(() => setCap(readPinCap())), []);
  const save = useCallback((next: number | null) => {
    savePinCap(next);
    setCap(next);
  }, []);
  return [cap, save];
}

/**
 * Contracts §74.2: whether this device has room to pin a file — read from the cache as it is now
 * and the device's cap at the moment of asking (a pin is refused, nothing is evicted).
 */
export async function checkPinRoom(file: { sha: string | null; size: number }): Promise<PinRoom> {
  let entries: DocCacheEntry[] = [];
  try {
    entries = await docCache().entries();
  } catch {
    // An unreadable cache holds nothing pinned.
  }
  return pinRoom(entries, file, readPinCap());
}

/** Whether a file can be opened without the network: in the cache or queued on this device. */
export function useOfflineAvailability(): (sha: string | null | undefined) => boolean {
  const { bySha } = useDocCacheEntries();
  const node = useOptionalSync()?.node ?? null;
  return (sha) => Boolean(sha && (bySha.has(sha) || node?.pendingBlob(sha)));
}

export type DocFileSource = "cache" | "device" | "download" | "server";

export type DocFile =
  | { state: "loading" }
  | { state: "ready"; url: string; source: DocFileSource }
  /** Not on this device and no connection (or no session). */
  | { state: "missing" };

/**
 * A URL for a revision's file, looked up when the component mounts (never for every row of a
 * list): a local object URL for a cached, queued or just downloaded copy (revoked on unmount);
 * the server URL with `?token=` when online but the download itself failed; `missing` offline.
 * A missing file is looked up again when the device comes back online.
 */
export function useDocumentFile(
  revision: { blob_sha: string; mime: string } | null,
  fetchBlob: FetchBlob = fetchDocumentBlob,
): DocFile {
  const sync = useOptionalSync();
  const node = sync?.node ?? null;
  const online = useOnline();
  const sha = revision?.blob_sha ?? null;
  const mime = revision?.mime ?? "application/octet-stream";
  const [file, setFile] = useState<DocFile>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (file.state === "missing" && online) setAttempt((a) => a + 1);
  }, [online, file.state]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` retries a missing file
  useEffect(() => {
    if (!sha) {
      setFile({ state: "missing" });
      return;
    }
    let live = true;
    let url: string | null = null;
    setFile({ state: "loading" });
    const show = (blob: Blob, source: DocFileSource) => {
      if (!live) return;
      if (typeof URL.createObjectURL !== "function") {
        setFile({ state: "missing" });
        return;
      }
      url = URL.createObjectURL(blob.type ? blob : new Blob([blob], { type: mime }));
      setFile({ state: "ready", url, source });
    };
    (async () => {
      const cache = docCache();
      const cached = await cache.get(sha).catch(() => null);
      if (cached) {
        void cache.touch(sha).catch(() => undefined);
        show(cached, "cache");
        return;
      }
      const queued = node?.pendingBlob(sha);
      if (node && queued) {
        const bytes = await node.pendingBlobBytes(queued.actor_id, sha).catch(() => null);
        if (bytes) {
          show(new Blob([bytes as BlobPart], { type: queued.mime || mime }), "device");
          return;
        }
      }
      const token = getSessionToken();
      if (!token || globalThis.navigator?.onLine === false) {
        if (live) setFile({ state: "missing" });
        return;
      }
      try {
        const blob = await fetchBlob(sha);
        await cache.put(sha, blob, "recent").catch(() => undefined);
        show(blob, "download");
      } catch {
        // The server may still answer an <iframe> or a link (a proxy that strips headers).
        if (live) setFile({ state: "ready", url: blobViewUrl(sha, token), source: "server" });
      }
    })();
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [sha, mime, node, fetchBlob, attempt]);

  return file;
}
