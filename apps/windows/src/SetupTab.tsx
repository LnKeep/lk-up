import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Button, Lamp } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HealthState } from "./health.ts";
import type { ServiceState } from "./os-trust.ts";
import { type StepContext, StepPane, stepLead, stepShortTitle, stepTitle } from "./SetupSteps.tsx";
import type { SessionState } from "./session.ts";
import {
  evaluate,
  firstTaskTitle,
  SETUP_STEPS,
  type SetupBundle,
  type SetupReport,
  type SetupStep,
  setupErrorText,
  setupFacts,
  stepAfter,
  stepBefore,
  stepNumber,
} from "./setup-progress.ts";

// The Setup tab (contracts §129, W3): the eight steps on the left with their lamps, the current
// step's form on the right. The state of every step is derived from the server on every refresh
// (`setup_facts`, then `setup-progress.ts`), never from a flag this window remembers, so a
// half-done setup resumes at the first open step after a restart. The tab stays mounted while the
// window shows another view, so the tray's "Set up your plant · N of 8" keeps up with the server.

/** How often the server is asked: fast while the tab is on screen, slow in the background. */
export function pollDelay(onScreen: boolean, finished: boolean): number {
  if (onScreen) return 2_000;
  return finished ? 60_000 : 15_000;
}

interface SetupTabProps {
  health: HealthState;
  session: SessionState;
  /** The state of the Windows service `lkup`. */
  service: ServiceState;
  /** The tab is the one the window shows. */
  active: boolean;
  /** Bumped when the tray's setup line asked for the first open step. */
  resumeSignal: number;
  /** The progress changed: the Overview's card follows it, as the tray's line does. */
  onProgress: (report: SetupReport) => void;
  onGoOverview: () => void;
  openWebApp: () => void;
  showQr: () => void;
}

export function SetupTab({
  health,
  session,
  service,
  active,
  resumeSignal,
  onProgress,
  onGoOverview,
  openWebApp,
  showQr,
}: SetupTabProps) {
  const [bundle, setBundle] = useState<SetupBundle | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [current, setCurrent] = useState<SetupStep>("server");
  const requestId = useRef(0);
  const green = health.lamp === "green";

  const refresh = useCallback(async (): Promise<void> => {
    if (!green) return;
    const id = ++requestId.current;
    try {
      const next = await invoke<SetupBundle>("setup_facts");
      if (id !== requestId.current) return;
      setBundle(next);
      setLoadError(null);
    } catch (failure) {
      if (id !== requestId.current) return;
      setLoadError(setupErrorText(String(failure)));
    }
  }, [green]);

  const facts = useMemo(
    () =>
      setupFacts({
        serverRunning: green,
        // The shell asks Windows' certificate store (schannel); a silent server leaves step 2 "unknown".
        trustedInBrowsers: green ? (bundle?.trusted_in_os ?? null) : null,
        session: bundle?.session ?? null,
        people: bundle?.people ?? null,
        plant: bundle?.plant ?? null,
        workOrders: bundle?.work_orders ?? null,
        backups: bundle?.server?.backups ?? null,
        setupTaskId: bundle?.setup_task_id ?? null,
        firstTaskTitle: firstTaskTitle(),
      }),
    [green, bundle],
  );
  const progress = useMemo(() => evaluate(facts), [facts]);
  const finished = progress.states.backup === "done";

  // Ask the server now and then: at once when the lamp or the session changes.
  const delay = useRef(pollDelay(false, false));
  delay.current = pollDelay(active && document.visibilityState === "visible", finished);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `session.phase` restarts the poll when the pairing changes
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const tick = async (): Promise<void> => {
      await refresh();
      if (live) timer = window.setTimeout(() => void tick(), delay.current);
    };
    void tick();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [refresh, session.phase]);

  // The tray's line and the Overview's card follow the progress; they say nothing until a paired answer has come.
  const paired = bundle?.paired === true;
  const { doneCount, total, firstIncomplete } = progress;
  useEffect(() => {
    if (!paired) return;
    void invoke("setup_progress", { done: doneCount, total, finished }).catch(() => undefined);
    onProgress({ done: doneCount, total, finished, firstIncomplete });
  }, [paired, doneCount, total, finished, firstIncomplete, onProgress]);

  // Resume where the setup stopped: once after the first paired answer, and when the tray asks.
  const resumeAt = progress.firstIncomplete ?? "backup";
  const resumed = useRef(false);
  const lastSignal = useRef(0);
  useEffect(() => {
    if (resumeSignal !== lastSignal.current) {
      lastSignal.current = resumeSignal;
      resumed.current = true;
      setCurrent(resumeAt);
    } else if (paired && !resumed.current) {
      resumed.current = true;
      setCurrent(resumeAt);
    }
  }, [paired, resumeSignal, resumeAt]);

  const go = useCallback((step: SetupStep) => setCurrent(step), []);
  const next = useCallback(() => {
    const after = stepAfter(current);
    if (after !== null) setCurrent(after);
  }, [current]);
  const back = useCallback(() => {
    const before = stepBefore(current);
    if (before !== null) setCurrent(before);
  }, [current]);

  const currentNumber = stepNumber(current);
  const needsSession = current !== "server" && current !== "certificate";
  let body: ReactNode;
  if (needsSession && session.phase !== "paired") {
    body = (
      <div className="win-card">
        <p className="win-line__text">
          <Trans>Pair this PC with the server first.</Trans>
        </p>
        <p className="win-muted">
          <Trans>
            The setup changes the plant through an administrator session. Enter the administrator's
            invite code on the Overview tab to pair this PC.
          </Trans>
        </p>
        <Button variant="primary" onClick={onGoOverview}>
          <Trans>Open Overview</Trans>
        </Button>
      </div>
    );
  } else if (needsSession && (bundle === null || !bundle.paired)) {
    body = (
      <p className="win-muted">
        {green ? (
          <Trans>Reading the plant from the server…</Trans>
        ) : (
          <Trans>Waiting for the server…</Trans>
        )}
      </p>
    );
  } else {
    const ctx: StepContext | null =
      bundle === null
        ? null
        : { bundle, facts, progress, health, service, refresh, go, next, back, openWebApp, showQr };
    body =
      ctx === null ? (
        <p className="win-muted">
          <Trans>Waiting for the server…</Trans>
        </p>
      ) : (
        <StepPane key={current} step={current} ctx={ctx} />
      );
  }

  return (
    <div className="win-setup">
      <nav className="win-steps" aria-label={t`Setup steps`}>
        <ol className="win-steps__list">
          {SETUP_STEPS.map((step) => {
            const state = progress.states[step];
            const number = stepNumber(step);
            const title = stepShortTitle(step);
            const label =
              state === "done"
                ? t`Step ${number}: ${title}, done`
                : state === "unknown"
                  ? t`Step ${number}: ${title}, not checked yet`
                  : t`Step ${number}: ${title}, to do`;
            return (
              <li key={step}>
                <button
                  type="button"
                  className="win-steps__item"
                  aria-current={step === current ? "step" : undefined}
                  aria-label={label}
                  onClick={() => go(step)}
                >
                  <Lamp state={state === "done" ? "run" : "warn"} lit={state === "done"} />
                  <span className="win-steps__number ui-mono">{stepNumber(step)}</span>
                  <span className="win-steps__title">{title}</span>
                </button>
              </li>
            );
          })}
        </ol>
        <p className="win-steps__progress">
          <Trans>
            {doneCount} of {total} steps done
          </Trans>
        </p>
      </nav>
      <section className="win-pane">
        <header className="win-pane__head">
          <p className="win-muted">
            <Trans>
              Step {currentNumber} of {total}
            </Trans>
          </p>
          <h2 className="win-pane__title">{stepTitle(current)}</h2>
          <p className="win-pane__lead">{stepLead(current)}</p>
        </header>
        <div className="win-pane__body">{body}</div>
        {loadError !== null && (
          <p className="win-error" role="alert">
            {loadError}
          </p>
        )}
      </section>
    </div>
  );
}
