// The pinned-documents prefetcher (contracts §27, plan 5.10), mounted by the shell: while the
// person is signed in, online and the page is visible — and the replica has been synced at least
// once this run, so an empty replica never looks like "nothing is pinned" — it keeps the current
// revision of every pinned document on this device (`runPrefetch`, one download at a time) and
// lets the rest go to "recent". A pass runs when the pinned set changes, when the device comes
// back, on `requestDocPrefetch()` (Refresh on /sync), and a minute after a pass with failures.
// Each pass between sync rounds first drops the kept files no revision in the replica names any
// more (contracts §50: a document moved to restricted leaves every phone). Contracts §74.2: the
// pinned files stay within this device's «Keep offline up to» — what does not fit is not fetched
// (nothing pinned is evicted); a raised cap starts a pass.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { docCache } from "../lib/doc-cache.ts";
import { useOnline, usePinCap, useVisible } from "../lib/doc-open.ts";
import {
  dropForgotten,
  type FetchBlob,
  fetchDocumentBlob,
  onDocPrefetchRequest,
  runPrefetch,
} from "../lib/doc-prefetch.ts";
import { pinnedShas, revisionShas, revisionSizes } from "../lib/documents.tsx";
import { useSync } from "../sync/context.tsx";
import { useStore } from "../sync/replica.ts";

/** A pass with failed downloads tries again after this long. */
const RETRY_MS = 60_000;

export function DocPrefetcher({
  fetchBlob = fetchDocumentBlob,
  retryMs = RETRY_MS,
}: {
  fetchBlob?: FetchBlob;
  retryMs?: number;
}) {
  const sync = useSync();
  const store = useStore();
  const online = useOnline();
  const visible = useVisible();
  const wanted = useMemo(() => pinnedShas(store), [store]);
  const known = useMemo(() => revisionShas(store), [store]);
  const sizes = useMemo(() => revisionSizes(store), [store]);
  const [cap] = usePinCap();
  const key = [...wanted].sort().join(",");
  const knownKey = useMemo(() => [...known].sort().join(","), [known]);
  const synced = sync.state.lastSyncAt !== null;
  const active = sync.signedIn && online && visible && synced;

  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;
  const knownRef = useRef(known);
  knownRef.current = known;
  const sizesRef = useRef(sizes);
  sizesRef.current = sizes;
  const capRef = useRef(cap);
  capRef.current = cap;
  // Mid-round the replica may be empty for a moment (an epoch change clears it before the
  // bootstrap): nothing is dropped then.
  const syncingRef = useRef(sync.state.syncing);
  syncingRef.current = sync.state.syncing;
  const activeRef = useRef(active);
  activeRef.current = active;
  const running = useRef(false);
  const again = useRef(false);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [tick, setTick] = useState(0);

  const pass = useCallback(async () => {
    if (running.current) {
      again.current = true;
      return;
    }
    running.current = true;
    try {
      do {
        again.current = false;
        if (!activeRef.current) break;
        if (!syncingRef.current) await dropForgotten(docCache(), knownRef.current);
        const result = await runPrefetch({
          cache: docCache(),
          wanted: wantedRef.current,
          fetchBlob,
          shouldStop: () => !activeRef.current,
          cap: capRef.current,
          sizeOf: (sha) => sizesRef.current.get(sha),
        });
        if (result.failed.length > 0 && retry.current === null) {
          retry.current = setTimeout(() => {
            retry.current = null;
            setTick((t) => t + 1);
          }, retryMs);
        }
      } while (again.current);
    } catch {
      // The cache refused (quota, a private window): nothing to keep pinned this pass.
    } finally {
      running.current = false;
    }
  }, [fetchBlob, retryMs]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed pinned set (`key`), a changed set of revisions (`knownKey`), a changed cap or a request (`tick`) starts a pass
  useEffect(() => {
    if (active) void pass();
  }, [active, key, knownKey, cap, tick, pass]);

  useEffect(
    () =>
      onDocPrefetchRequest(() => {
        if (retry.current !== null) {
          clearTimeout(retry.current);
          retry.current = null;
        }
        setTick((t) => t + 1);
      }),
    [],
  );

  useEffect(
    () => () => {
      if (retry.current !== null) clearTimeout(retry.current);
    },
    [],
  );

  return null;
}
