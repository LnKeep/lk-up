// Background sync glue (plan 5.10, phase 1 contracts §13). The OS hands the app background time
// through the `LkUpBackground` plugin (`@lkup/mobile`); this module runs one sync round inside
// that budget, answers with `complete({ ok })` so the native side can end the OS task, and keeps
// the periodic request scheduled. Pure functions over the plugin interface: no React, no globals
// beyond the plugin and `setTimeout`. `SyncProvider` starts it after sign-in and stops it on
// sign-out; on the web the plugin is a no-op stub and nothing ever fires.

import { type BackgroundSyncEvent, LkUpBackground } from "@lkup/mobile";

/** What the glue needs from the plugin; `LkUpBackground` satisfies it, tests pass a fake. */
export interface BackgroundSyncPlugin {
  schedule(): Promise<void>;
  cancel(): Promise<void>;
  complete(options: { ok: boolean }): Promise<void>;
  setPending(options: { count: number }): Promise<void>;
  getPending(): Promise<{ event: BackgroundSyncEvent | null }>;
  addListener(
    eventName: "backgroundSync",
    listener: (event: BackgroundSyncEvent) => void,
  ): Promise<{ remove(): Promise<void> }>;
}

export interface BackgroundSyncOptions {
  /** One sync round (`SyncLoop.syncNow`); a rejection counts as `ok: false`. */
  syncNow: () => Promise<unknown>;
  /** The outbox size (`SyncLoop.state.pending`), reported to the plugin as `setPending`. */
  pendingCount: () => number;
  /**
   * Notifies when `pendingCount()` may have changed (`SyncLoop.subscribe`); the count is reported
   * only when it differs from the last report. Without it only the initial count is reported.
   */
  subscribe?: (listener: () => void) => () => void;
  /** Budget assumed when the event carries none (default 25 000 ms, an iOS app refresh). */
  budgetMs?: number;
  /** Default: the `LkUpBackground` plugin from `@lkup/mobile` (a no-op on the web). */
  plugin?: BackgroundSyncPlugin;
  /**
   * Contracts §139.5: runs after each round, before `complete`, with whether the round went
   * through — the place to post what the round brought in. Its own failure is swallowed.
   */
  afterRound?: (ok: boolean) => void | Promise<void>;
}

/**
 * Contracts §176: tells every listener a round ended and resolves when all of them have settled,
 * so the OS task is not ended (`complete`) before the work a listener started — scheduling
 * reminders — is done. A listener that throws or rejects holds up none of the others.
 */
export async function notifyRoundListeners(
  listeners: Iterable<(ok: boolean) => void | Promise<void>>,
  ok: boolean,
): Promise<void> {
  await Promise.allSettled(
    [...listeners].map(async (listener) => {
      await listener(ok);
    }),
  );
}

/** What an iOS app refresh task is worth when the event does not say. */
export const DEFAULT_BUDGET_MS = 25_000;
/** Kept back from `budget_ms` so `complete` reaches the native side before the OS gives up. */
export const BUDGET_RESERVE_MS = 3_000;
/** A round always gets at least this long, however small the budget. */
const MIN_ROUND_MS = 1_000;

/**
 * Subscribes to `backgroundSync`, consumes the event the OS may already have delivered
 * (`getPending`), schedules the periodic request and reports the outbox size. Every event runs
 * one round with a `budget_ms - 3000` timeout, then `complete({ ok })` and `schedule()` again.
 * An event that arrives while a round is running is the same OS grant and is ignored. Returns
 * `stop()`: removes the listener, cancels the periodic request; a round in flight still completes
 * (the OS task must end) but nothing is re-scheduled after that.
 */
export function startBackgroundSync(opts: BackgroundSyncOptions): () => void {
  const plugin = opts.plugin ?? LkUpBackground;
  const fallbackBudget = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  let stopped = false;
  let running = false;
  let lastReported: number | null = null;
  let listener: { remove(): Promise<void> } | null = null;

  const report = (): void => {
    if (stopped) return;
    const count = opts.pendingCount();
    if (count === lastReported) return;
    lastReported = count;
    plugin.setPending({ count }).catch(() => undefined);
  };

  const roundWithin = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, ms);
      let round: Promise<unknown>;
      try {
        round = Promise.resolve(opts.syncNow());
      } catch (e) {
        round = Promise.reject(e);
      }
      round
        .then(
          () => true,
          () => false,
        )
        .then((ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        });
    });

  const run = async (event: BackgroundSyncEvent): Promise<void> => {
    if (stopped || running) return;
    running = true;
    const budget =
      Number.isFinite(event.budget_ms) && event.budget_ms > 0 ? event.budget_ms : fallbackBudget;
    const ok = await roundWithin(Math.max(MIN_ROUND_MS, budget - BUDGET_RESERVE_MS));
    running = false;
    if (opts.afterRound) {
      try {
        await opts.afterRound(ok);
      } catch {
        // What is posted after a round never holds the OS task.
      }
    }
    await plugin.complete({ ok }).catch(() => undefined);
    report();
    if (!stopped) await plugin.schedule().catch(() => undefined);
  };

  plugin
    .addListener("backgroundSync", (event) => {
      void run(event);
    })
    .then(
      (handle) => {
        if (stopped) handle.remove().catch(() => undefined);
        else listener = handle;
      },
      () => undefined,
    );
  plugin.getPending().then(
    ({ event }) => {
      if (event) void run(event);
    },
    () => undefined,
  );
  plugin.schedule().catch(() => undefined);
  const unsubscribe = opts.subscribe?.(report) ?? null;
  report();

  return () => {
    if (stopped) return;
    stopped = true;
    unsubscribe?.();
    listener?.remove().catch(() => undefined);
    listener = null;
    plugin.cancel().catch(() => undefined);
  };
}
