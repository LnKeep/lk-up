// "Waiting for the first sync" (contracts §45 item 2): a device that is signed in but has never
// received the plant's data shows the waiting view instead of empty lists. The replica's epoch is
// set by the first bootstrap or pull and kept in the client database, so the answer survives a
// restart: a device with data that starts offline is not "waiting" — its replica is there.
//
// An epoch change (a restore on the server, contracts §31) also empties the replica for a moment
// while the node bootstraps again; that is not a first sync. A node that has held an epoch once in
// this app's life never shows the waiting view again, so an open page (the Server page with its
// "Restored from …" note) is not unmounted under the person's hands.

import { useSync } from "./context.tsx";

/** Nodes that have held an epoch since the app started. */
const synced = new WeakSet<object>();

/**
 * True while the runtime is up (`ready`, no `error`), a person is signed in and this device has
 * never completed a sync (no epoch in the replica, and none seen by this node since the app
 * started). False again after the first bootstrap, and not true again after an epoch change.
 */
export function useFirstSyncPending(): boolean {
  const sync = useSync();
  const node = sync.node;
  if (node && node.epoch !== null) synced.add(node);
  if (!(sync.ready && sync.error === null && sync.signedIn && node)) return false;
  return node.epoch === null && !synced.has(node);
}
