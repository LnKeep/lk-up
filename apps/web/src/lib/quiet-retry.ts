// A sync someone asked for ("Sync now" on /sync and in the Sign out dialog) right after the network
// came back (phone test 0.13.0, finding 7): the first round often fails at once — the radio is up,
// the route to the server is not yet — and a moment later the app syncs by itself. So the asked-for
// round is retried quietly with a short back-off (about 15 s in all) while the screen says
// "Connecting…"; a return of the network (`online`) cuts the wait short. Only failures of the
// network kind are retried: a refusal by the server (401, 403, 426, a refused node) is final and
// shows at once. The screen decides the words from `navigator.onLine`: a device that says it is
// offline hears so, not that the server could not be reached.
//
// The 15 s are a window, not a sum of waits (contracts §60.3): no attempt starts after it, so a
// server that never answers (each attempt ends at the transport's 10 s timeout) gives up after
// two attempts, about 21 s, instead of five attempts and a minute — the line then says why.

import { useCallback, useEffect, useRef, useState } from "react";
import type { SyncOutcome } from "../sync/loop.ts";
import { isSyncError, REQUEST_TIMEOUT_MS } from "../sync/transport.ts";

/** The waits between the attempts: 1 + 2 + 4 + 8 = 15 s before the error shows. */
export const QUIET_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000];

/** The window of the quiet retries: no attempt starts later than this after the press. */
export const QUIET_RETRY_WINDOW_MS = QUIET_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);

/**
 * The longest a press of Sync now stays busy before the line says why: the window plus one
 * attempt that started at its very end and waited out the request timeout.
 */
export const QUIET_RETRY_LONGEST_MS = QUIET_RETRY_WINDOW_MS + REQUEST_TIMEOUT_MS;

/**
 * A failure that another attempt in a moment may not have: the network (`fetch` rejects with a
 * `TypeError` — no route, DNS, TLS, a dropped connection) or a gateway between the phone and a
 * server that is starting up.
 */
export function isTransientSyncError(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  return isSyncError(e) && [408, 502, 503, 504].includes(e.status);
}

/** The error `withQuietRetry` rejects with when its signal aborts (the person cancelled). */
export class QuietRetryAborted extends Error {
  constructor() {
    super("aborted");
    this.name = "QuietRetryAborted";
  }
}

export interface QuietRetryOptions {
  delays?: readonly number[];
  /** No attempt starts after this many ms from the first; the sum of `delays` by default. */
  windowMs?: number;
  signal?: AbortSignal;
  /** Called before each wait with the failure that caused it (tests, diagnostics). */
  onRetry?: (error: unknown, attempt: number) => void;
}

/** Waits `ms`, or less when the browser says the network is back; rejects when `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      globalThis.removeEventListener?.("online", onOnline);
      signal?.removeEventListener("abort", onAbort);
    };
    const onOnline = () => {
      done();
      resolve();
    };
    const onAbort = () => {
      done();
      reject(new QuietRetryAborted());
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    globalThis.addEventListener?.("online", onOnline);
    signal?.addEventListener("abort", onAbort);
  });
}

/**
 * Runs `attempt`; on a network-kind failure waits the next delay (or until `online`) and runs it
 * again, until the delays run out or the window is over — then rejects with the last failure. A
 * wait never reaches past the window's end. Any other failure rejects at once. An aborted
 * `signal` rejects with `QuietRetryAborted`.
 */
export async function withQuietRetry<T>(
  attempt: () => Promise<T>,
  opts: QuietRetryOptions = {},
): Promise<T> {
  const delays = opts.delays ?? QUIET_RETRY_DELAYS_MS;
  const windowEnd = Date.now() + (opts.windowMs ?? delays.reduce((a, b) => a + b, 0));
  for (let i = 0; ; i += 1) {
    if (opts.signal?.aborted) throw new QuietRetryAborted();
    try {
      return await attempt();
    } catch (e) {
      if (opts.signal?.aborted) throw new QuietRetryAborted();
      const delay = delays[i];
      const left = windowEnd - Date.now();
      if (delay === undefined || left <= 0 || !isTransientSyncError(e)) throw e;
      opts.onRetry?.(e, i + 1);
      await pause(Math.min(delay, left), opts.signal);
    }
  }
}

/** True when the browser says this device has no network (`navigator.onLine === false`). */
export function deviceOffline(): boolean {
  return globalThis.navigator?.onLine === false;
}

/**
 * "Sync now" with quiet retries: `run()` resolves with the round's outcome or rejects with the
 * last failure (`QuietRetryAborted` after `cancel()` or an unmount); `connecting` is true from the
 * press until then. `failure` keeps the last failure of a press (null while one runs, after a
 * success and after a cancel), for the line that says why.
 */
export function useQuietSync(syncNow: () => Promise<SyncOutcome>): {
  run: () => Promise<SyncOutcome>;
  cancel: () => void;
  connecting: boolean;
  failure: unknown;
} {
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  const run = useCallback(async () => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setConnecting(true);
    setFailure(null);
    try {
      return await withQuietRetry(syncNow, { signal: controller.signal });
    } catch (e) {
      if (current.current === controller && !(e instanceof QuietRetryAborted)) setFailure(e);
      throw e;
    } finally {
      if (current.current === controller) {
        current.current = null;
        setConnecting(false);
      }
    }
  }, [syncNow]);
  const cancel = useCallback(() => current.current?.abort(), []);
  return { run, cancel, connecting, failure };
}
