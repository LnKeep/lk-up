import { invoke } from "@tauri-apps/api/core";
import { createContext, useCallback, useEffect, useRef, useState } from "react";
import { justBootedForMs } from "./os-trust.ts";

// What the Overview and Settings tabs read from the shell now and then (contracts §129): whether
// the system store trusts the server (`os_trust_state`) and the server's own readout (`server_info`). Nothing
// is remembered beyond the last answer; a failed ask leaves nothing to show.

/** How often the shell is asked while a tab that shows the answer is on screen. */
export const LIVE_POLL_MS = 10_000;

/**
 * The answer of a no-argument command, asked when `active` (a tab that shows it is on screen) and
 * `ready` (the shell can answer at all) turn true, and every 10 s after while the window is visible.
 * It goes back to null when `ready` ends or an ask fails. `set` puts in an answer the caller already has.
 */
export function useLive<T>(
  command: string,
  ready: boolean,
  active: boolean,
): { value: T | null; refresh: () => Promise<void>; set: (value: T | null) => void } {
  const [value, setValue] = useState<T | null>(null);
  const requestId = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const id = ++requestId.current;
    try {
      const next = await invoke<T | null>(command);
      if (id === requestId.current) setValue(next);
    } catch {
      if (id === requestId.current) setValue(null);
    }
  }, [command]);

  const set = useCallback((next: T | null): void => {
    requestId.current++;
    setValue(next);
  }, []);

  useEffect(() => {
    if (ready) return;
    requestId.current++;
    setValue(null);
  }, [ready]);

  useEffect(() => {
    if (!(ready && active)) return;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, LIVE_POLL_MS);
    const onVisible = (): void => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ready, active, refresh]);

  return { value, refresh, set };
}

/** The computer started less than three minutes ago (`useJustBooted` in App); false until it is known. */
export const JustBootedContext = createContext(false);

/**
 * Whether the computer started a moment ago (contracts §134, §199): the uptime is asked of the shell
 * once, at start-up, and the answer holds for what is left of the first three minutes, then turns
 * false by itself (uptime now = uptime at launch + time since launch). An ask that fails counts as "no".
 */
export function useJustBooted(): boolean {
  const [booted, setBooted] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    void invoke<number>("uptime_seconds")
      .then((uptimeAtLaunch) => {
        const left = justBootedForMs(uptimeAtLaunch);
        if (!live || left === 0) return;
        setBooted(true);
        timer = window.setTimeout(() => setBooted(false), left);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, []);
  return booted;
}

/** The clock in unix ms, ticking every `intervalMs`: for words that count seconds ("12 s ago"). */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
