import { Trans } from "@lingui/react/macro";
import { Lamp } from "@lkup/ui";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useOnline } from "../lib/doc-open.ts";
import { fetchHealth, type Health, shortInstanceId } from "../lib/health.ts";
import { REQUEST_TIMEOUT_MS } from "../sync/transport.ts";

type State = { kind: "loading" } | { kind: "ok"; health: Health } | { kind: "down" };

/** What the readout and the brand's lamp show: the poll's state, or the device being offline. */
export interface ServerHealth {
  shown: "loading" | "ok" | "down" | "offline";
  state: State;
  online: boolean;
}

const POLL_MS = 30_000;
/**
 * A failed poll is tried again after these waits before the footer says "Server unreachable": the
 * first request after the network comes back often fails (phone test 0.13.0, finding 7).
 */
export const HEALTH_RETRY_MS: readonly number[] = [2_000, 4_000];

/**
 * The server's health, polled every 30 s: one poll for the footer readout and the brand's lamp
 * (the owner's iPhone on 0.14.0: the brand's lamp was always green while the footer said
 * "Checking server…"). A poll that hangs (an address that no longer answers — no reset, no
 * reply) is given up after `REQUEST_TIMEOUT_MS` and counts as a failure, so "Checking server…"
 * never stays for good.
 */
export function useServerHealth(): ServerHealth {
  const [state, setState] = useState<State>({ kind: "loading" });
  const online = useOnline();

  useEffect(() => {
    let cancelled = false;
    let controller: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;

    async function poll(): Promise<void> {
      if (retry !== null) clearTimeout(retry);
      retry = null;
      controller?.abort();
      const mine = new AbortController();
      controller = mine;
      let timedOut = false;
      const deadline = setTimeout(() => {
        timedOut = true;
        mine.abort();
      }, REQUEST_TIMEOUT_MS);
      try {
        const health = await fetchHealth(mine.signal);
        failures = 0;
        if (!cancelled) setState({ kind: "ok", health });
      } catch {
        // Replaced by a newer poll, or unmounted: that one decides. A timeout is a failure.
        if (cancelled || (mine.signal.aborted && !timedOut)) return;
        const wait = HEALTH_RETRY_MS[failures];
        failures += 1;
        if (wait !== undefined) {
          retry = setTimeout(() => void poll(), wait);
          return;
        }
        setState({ kind: "down" });
      } finally {
        clearTimeout(deadline);
      }
    }

    // The network is back: check now, and say "Checking server…" rather than the old failure.
    const onOnline = () => {
      failures = 0;
      setState((s) => (s.kind === "down" ? { kind: "loading" } : s));
      void poll();
    };

    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    globalThis.addEventListener?.("online", onOnline);
    return () => {
      cancelled = true;
      controller?.abort();
      clearInterval(timer);
      if (retry !== null) clearTimeout(retry);
      globalThis.removeEventListener?.("online", onOnline);
    };
  }, []);

  return { shown: online ? state.kind : "offline", state, online };
}

/** The lamp of a health state: run when the server answers, warn offline, stop when it does not. */
export function healthLamp(shown: ServerHealth["shown"]): {
  state: "run" | "warn" | "stop";
  lit: boolean;
} {
  return {
    state: shown === "ok" ? "run" : shown === "offline" ? "warn" : "stop",
    lit: shown !== "loading",
  };
}

/**
 * Footer readout: version, mode and instance id from `/api/health`, with a run/stop lamp. A device
 * that says it is offline reads "This device is offline" (the server is not to blame); when the
 * network returns the readout checks again, quietly, before it shows a failure. The version links
 * to What's new and is handed to `onVersion` (the update banner, contracts §73.3).
 */
export function HealthWidget({ onVersion }: { onVersion?: (version: string) => void } = {}) {
  return <HealthReadout health={useServerHealth()} onVersion={onVersion} />;
}

/** The footer readout of a health state polled elsewhere (the shell polls once for both lamps). */
export function HealthReadout({
  health,
  onVersion,
}: {
  health: ServerHealth;
  onVersion?: (version: string) => void;
}) {
  const { shown, state, online } = health;
  const lamp = healthLamp(shown);
  const version = state.kind === "ok" ? state.health.version : null;

  useEffect(() => {
    if (version !== null) onVersion?.(version);
  }, [version, onVersion]);

  return (
    <div className="health" data-status={shown} aria-live="polite">
      <Lamp state={lamp.state} lit={lamp.lit} />
      {!online ? (
        <span className="health__text health__text--down">
          <Trans>This device is offline</Trans>
        </span>
      ) : state.kind === "ok" ? (
        <span className="health__text">
          <Link to="/whats-new" className="ui-mono health__version" data-testid="health-version">
            v{state.health.version}
          </Link>
          <span className="health__sep" aria-hidden="true">
            ·
          </span>
          <span>{state.health.mode}</span>
          <span className="health__sep" aria-hidden="true">
            ·
          </span>
          <span className="ui-mono" title={state.health.instance_id}>
            {shortInstanceId(state.health.instance_id)}
          </span>
        </span>
      ) : state.kind === "down" ? (
        <span className="health__text health__text--down">
          <Trans>Server unreachable</Trans>
        </span>
      ) : (
        <span className="health__text">
          <Trans>Checking server…</Trans>
        </span>
      )}
    </div>
  );
}
