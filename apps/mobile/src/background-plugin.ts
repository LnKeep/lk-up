import { Capacitor, type PluginListenerHandle, registerPlugin, WebPlugin } from "@capacitor/core";

/**
 * `LkUpBackground` — the Capacitor plugin between the OS background-execution APIs and the web
 * app's sync loop (plan 5.10, phase 1 contracts §13). Native code: `ios/App/App/LkUpBackgroundPlugin.swift`
 * (BGTaskScheduler, identifier `net.linekeeper.up.sync`) and
 * `android/app/src/main/java/net/linekeeper/up/LkUpBackgroundPlugin.java` + `SyncWorker.java`
 * (WorkManager, unique periodic work `lkup-sync`). Best effort on both platforms: the OS decides
 * when, and only a live WebView can sync (no headless WebView in phase 1, see README).
 *
 * Event `backgroundSync` `{ reason, budget_ms }` — the OS gave the app background time. It is kept
 * on the native side until the web app calls `complete`, and `getPending()` returns it, because the
 * app may have been launched into the background for it and the web listener attaches late.
 * The web glue (`apps/web/src/sync/background.ts`) runs one sync round within `budget_ms - 3000`
 * and answers with `complete({ ok })`; the native side then ends the OS task and re-schedules.
 */

export type BackgroundSyncReason = "refresh" | "processing";

export interface BackgroundSyncEvent {
  /** `refresh` = iOS app refresh (~30 s); `processing` = Android WorkManager (minutes). */
  reason: BackgroundSyncReason;
  /** How long the OS allows this run, in milliseconds. */
  budget_ms: number;
}

export interface LkUpBackgroundPlugin {
  /** Registers or refreshes the periodic request (iOS: +15 min; Android: 15-min periodic work). */
  schedule(): Promise<void>;
  /** Cancels the periodic request; a background run in flight is not interrupted. */
  cancel(): Promise<void>;
  /** The web app finished its round (`ok`) or gave up; ends the OS task and re-schedules. */
  complete(options: { ok: boolean }): Promise<void>;
  /** The outbox size, reported after every change; drives the resign-active hold on iOS. */
  setPending(options: { count: number }): Promise<void>;
  /** The last event nobody completed yet, or null. */
  getPending(): Promise<{ event: BackgroundSyncEvent | null }>;
  addListener(
    eventName: "backgroundSync",
    listener: (event: BackgroundSyncEvent) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}

/** A browser tab has no background execution: everything is a no-op and nothing is ever pending. */
class LkUpBackgroundWeb extends WebPlugin implements LkUpBackgroundPlugin {
  async schedule(): Promise<void> {}

  async cancel(): Promise<void> {}

  async complete(_options: { ok: boolean }): Promise<void> {}

  async setPending(_options: { count: number }): Promise<void> {}

  async getPending(): Promise<{ event: BackgroundSyncEvent | null }> {
    return { event: null };
  }
}

export const LkUpBackground = registerPlugin<LkUpBackgroundPlugin>("LkUpBackground", {
  web: () => new LkUpBackgroundWeb(),
});

/** True inside the iOS/Android shells, where the OS can wake the app for a sync. */
export function hasNativeBackground(): boolean {
  return Capacitor.isNativePlatform();
}

/** Subscribes to `backgroundSync`; returns the unsubscribe function. A no-op on the web. */
export function onBackgroundSync(listener: (event: BackgroundSyncEvent) => void): () => void {
  if (!hasNativeBackground()) return () => {};
  let handle: PluginListenerHandle | undefined;
  let removed = false;
  void LkUpBackground.addListener("backgroundSync", listener).then((h) => {
    if (removed) void h.remove();
    else handle = h;
  });
  return () => {
    removed = true;
    void handle?.remove();
  };
}

/** The background event nobody completed yet (the OS may have fired before the listener existed). */
export async function getPendingBackgroundEvent(): Promise<BackgroundSyncEvent | null> {
  if (!hasNativeBackground()) return null;
  const { event } = await LkUpBackground.getPending();
  return event ?? null;
}

/** Ends the OS task of the current background run; `ok` is what the OS learns about it. */
export async function completeBackgroundSync(ok: boolean): Promise<void> {
  if (!hasNativeBackground()) return;
  await LkUpBackground.complete({ ok });
}

/** Registers or refreshes the periodic background request. */
export async function scheduleBackgroundSync(): Promise<void> {
  if (!hasNativeBackground()) return;
  await LkUpBackground.schedule();
}

/** Cancels the periodic background request (sign-out). */
export async function cancelBackgroundSync(): Promise<void> {
  if (!hasNativeBackground()) return;
  await LkUpBackground.cancel();
}

/** Reports the outbox size. Throws on anything that is not a non-negative integer. */
export async function setPendingCount(count: number): Promise<void> {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError(`Pending count must be a non-negative integer, got ${String(count)}`);
  }
  if (!hasNativeBackground()) return;
  await LkUpBackground.setPending({ count });
}
