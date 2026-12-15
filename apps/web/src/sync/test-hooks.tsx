// Browser test hooks for the Playwright stand (plan 5.9): `window.__lkup` exposes the sync
// context of the signed-in person — the same `write` / `retry` / `discard` / `syncNow` the
// screens call, plus the node's read-only views — so a test can queue a change where phase 1
// has no form yet (a work order editor arrives in 2a), and `attach` a photo through the same
// `lib/blobs.ts` the screens use (the blob queue, contracts §23). Installed only when
// `localStorage["lkup.test_hooks"] === "1"`, which the test sets before the app loads; nothing
// here goes beyond what the signed-in person can already do, and the server validates every op.

import type { PersistentClientNode } from "@lkup/db-client";
import { useEffect } from "react";
import { type AttachInput, type AttachResult, attach } from "../lib/blobs.ts";
import { type StorageInfo, type SyncContextValue, useSync } from "./context.tsx";
import type { SyncState } from "./loop.ts";

/** `attach` input that survives `page.evaluate`: the file as a byte array and its type. */
export interface HookAttachInput extends Omit<AttachInput, "file"> {
  bytes: number[];
  mime: string;
}

export const TEST_HOOKS_KEY = "lkup.test_hooks";

export interface LkUpTestHooks {
  ready: boolean;
  signedIn: boolean;
  personId: string | null;
  state: SyncState;
  /** The database behind the node: backend and why a fallback was taken (§34 diagnostics). */
  storage: StorageInfo | null;
  node: PersistentClientNode | null;
  write: SyncContextValue["write"];
  retry: SyncContextValue["retry"];
  discard: SyncContextValue["discard"];
  syncNow: SyncContextValue["syncNow"];
  signOut: SyncContextValue["signOut"];
  uploadBlobs: SyncContextValue["uploadBlobs"];
  attach(input: HookAttachInput): Promise<AttachResult>;
  /** `entity/id` of every record the replica holds (contracts §127: a person without a site holds one). */
  replicaKeys(): string[];
}

declare global {
  interface Window {
    __lkup?: LkUpTestHooks;
  }
}

export function testHooksEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(TEST_HOOKS_KEY) === "1";
  } catch {
    return false;
  }
}

/** Renders nothing; keeps `window.__lkup` in step with the sync context while enabled. */
export function TestHooks() {
  const sync = useSync();
  useEffect(() => {
    if (!testHooksEnabled()) return;
    window.__lkup = {
      ready: sync.ready,
      signedIn: sync.signedIn,
      personId: sync.personId,
      state: sync.state,
      storage: sync.storage,
      node: sync.node,
      write: sync.write,
      retry: sync.retry,
      discard: sync.discard,
      syncNow: sync.syncNow,
      signOut: sync.signOut,
      uploadBlobs: sync.uploadBlobs,
      replicaKeys: () =>
        sync.node ? sync.node.node.replica.states().map((s) => `${s.entity}/${s.entity_id}`) : [],
      attach: ({ bytes, mime, ...rest }) =>
        attach(sync.write, { ...rest, file: new Blob([new Uint8Array(bytes)], { type: mime }) }),
    };
    return () => {
      delete window.__lkup;
    };
  }, [sync]);
  return null;
}
