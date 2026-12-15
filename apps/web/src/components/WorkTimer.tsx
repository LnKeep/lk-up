// The work order timer (contracts §64, decision 7): the actor's row in Time & cost — Start timer,
// the running «0:42 ⏱» that ticks on its own (a leaf with its own interval: nothing else
// re-renders and nothing is written while it runs), Stop — and the other people's running timers
// on the work order («Ann — running 1:10»), which a manager may stop (the entry is the timer
// owner's). Stop writes the run's labour entries (one per site day, minutes rounded up) and clears
// the timer in one `writeMany`; a run over 12 hours opens the check form instead, pre-filled per
// day. Starting while one's timer runs on another work order asks to stop that one first (one
// running timer per person). While a work order waits for a manager's approval (contracts §113.1)
// there is no Start, a line says why; a timer already running keeps its Stop (the request does not
// stop it), and the button is back once the manager approves or rejects. Also here: the hook the
// status actions use (Start starts the actor's timer, Hold and Done stop it — `statusTimerWrites`),
// the ⏱ chip of the lists and the sign-out note. Offline everything works; the elapsed time is from
// `started_at` on the server-corrected clock.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  formatDuration,
  isLongRun,
  type RunDay,
  readsLikeTechnician,
  type WoStatus,
} from "@lkup/schema";
import {
  type EditableState,
  type LocalWrite,
  type TimerRow,
  timerId,
  timerStartWrites,
  timerStopWrites,
} from "@lkup/sync";
import { Button, Input } from "@lkup/ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { useWoApproval } from "../lib/approvals.ts";
import {
  checkLongRun,
  elapsedText,
  estimateOf,
  type LongRunDay,
  laborMinutesByWo,
  longRunDays,
  mayRunTimer,
  mayStopTimer,
  runningTimerOf,
  runningTimers,
  statusTimerWrites,
  timerOn,
} from "../lib/timer.ts";
import { safeZone } from "../lib/wo-form.ts";
import { mayUpdateWorkOrder, usePersonNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useReplica, useRoleAt, useStore } from "../sync/replica.ts";
import { TypicalHint, useSimilarEstimate } from "./EstimateField.tsx";
import "./work-timer.css";

/** The server-corrected clock, the zone of a work order's site, a person's rate, a stop's writes. */
export function useTimerTools() {
  const sync = useSync();
  const store = useStore();
  const offset = sync.clockOffsetMs;
  return useMemo(() => {
    const now = () => Date.now() + offset;
    const zoneOfWo = (workOrderId: string): string => {
      const wo = store?.get("work_order", workOrderId);
      const siteId = wo?.fields.site_id;
      const site = typeof siteId === "string" ? store?.get("site", siteId) : undefined;
      const zone = site?.fields.timezone;
      return safeZone(typeof zone === "string" ? zone : null);
    };
    const rateOf = (personId: string): number | null => {
      const rate = store?.get("person", personId)?.fields.hourly_rate;
      return typeof rate === "number" && Number.isFinite(rate) ? rate : null;
    };
    const numberOf = (workOrderId: string): string | null => {
      const n = store?.get("work_order", workOrderId)?.fields.number;
      return typeof n === "string" ? n : null;
    };
    const stopWrites = (timer: TimerRow, days?: readonly RunDay[]): LocalWrite[] =>
      timerStopWrites({
        timer,
        stoppedAt: now(),
        timeZone: zoneOfWo(timer.work_order_id),
        rateAt: rateOf(timer.person_id),
        days,
      });
    return { now, offset, zoneOfWo, rateOf, numberOf, stopWrites };
  }, [store, offset]);
}

/** The signed-in person's running timer, wherever it runs, or null. */
export function useMyRunningTimer(): TimerRow | null {
  const { personId } = useSync();
  const rows = useReplica("work_timer");
  return useMemo(() => runningTimerOf(rows, personId), [rows, personId]);
}

/**
 * For the status actions (`WorkOrderDetailPage.act`): the timer writes that ride with a change to
 * `to` in the same `writeMany` (contracts §64.2).
 */
export function useStatusTimer(wo: EditableState): (to: WoStatus) => Promise<LocalWrite[]> {
  const actor = useActor();
  const rows = useReplica("work_timer");
  const tools = useTimerTools();
  return useCallback(
    async (to: WoStatus) => {
      if (!actor) return [];
      const mine = timerOn(rows, wo.entity_id, actor.person_id);
      return statusTimerWrites({
        to,
        actor,
        wo,
        mine,
        running: runningTimerOf(rows, actor.person_id),
        id: mine?.id ?? (await timerId(wo.entity_id, actor.person_id)),
        now: tools.now(),
        timeZone: tools.zoneOfWo(wo.entity_id),
        rateAt: tools.rateOf(actor.person_id),
      });
    },
    [actor, rows, wo, tools],
  );
}

/** The elapsed `h:mm` of a running timer; ticks by itself, re-rendering only when the text moves. */
export function Elapsed({ since, offset }: { since: number; offset: number }) {
  const [text, setText] = useState(() => elapsedText(since, Date.now() + offset));
  useEffect(() => {
    const tick = () => setText(elapsedText(since, Date.now() + offset));
    tick();
    const handle = setInterval(tick, 1000);
    return () => clearInterval(handle);
  }, [since, offset]);
  return (
    <span className="ui-mono wo-timer__elapsed" data-testid="timer-elapsed">
      {text}
    </span>
  );
}

/** The ⏱ of a work order where the viewer's timer runs (the lists, My work). */
export function TimerChip() {
  const { t } = useLingui();
  return (
    <span className="wo-timer__chip" title={t`Your timer is running`} data-testid="timer-chip">
      ⏱
    </span>
  );
}

export function WorkTimer({ wo }: { wo: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const rows = useReplica("work_timer");
  const names = usePersonNames();
  const tools = useTimerTools();
  const { waiting } = useWoApproval(wo);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [check, setCheck] = useState<{ timer: TimerRow; days: LongRunDay[] } | null>(null);
  const id = wo.entity_id;
  const me = actor?.person_id ?? null;
  const mine = timerOn(rows, id, me);
  const running = runningTimerOf(rows, me);
  const others = runningTimers(rows).filter((x) => x.work_order_id === id && x.person_id !== me);
  // Nothing is worked on a closed work order: no Start there (a run left going is still shown
  // with its Stop). A done one keeps it — time may still be added until a manager closes it.
  const runs = mayRunTimer(actor, wo) && wo.fields.status !== "closed";
  const mineRunning = mine?.started_at != null ? mine : null;
  if (!runs && mineRunning === null && others.length === 0) return null;
  const elsewhere = running !== null && running.work_order_id !== id ? running : null;
  // Contracts §124.2: a colleague whose row an operator does not read is «Someone», not an id.
  const name = (personId: string) => names.get(personId) ?? t`Someone`;

  async function write(build: () => Promise<LocalWrite[]> | LocalWrite[]): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const writes = await build();
      if (writes.length > 0) await sync.writeMany(writes);
      setSwitching(false);
      setCheck(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function startWrites(stopFirst: TimerRow | null): Promise<LocalWrite[]> {
    if (!me) return [];
    return [
      ...(stopFirst ? tools.stopWrites(stopFirst) : []),
      ...timerStartWrites({
        id: mine?.id ?? (await timerId(id, me)),
        existing: mine,
        siteId: String(wo.fields.site_id ?? ""),
        workOrderId: id,
        personId: me,
        now: tools.now(),
      }),
    ];
  }

  function start(): void {
    if (waiting) return;
    if (elsewhere) {
      setSwitching(true);
      return;
    }
    void write(() => startWrites(null));
  }

  /** Stop a timer: at once, or through the check form when it ran over 12 hours. */
  function stop(timer: TimerRow): void {
    if (timer.started_at === null) return;
    const now = tools.now();
    if (isLongRun(timer.started_at, now)) {
      setCheck({
        timer,
        days: longRunDays(timer.started_at, now, tools.zoneOfWo(timer.work_order_id)),
      });
      return;
    }
    void write(() => tools.stopWrites(timer));
  }

  const elsewhereLong =
    elsewhere?.started_at != null && isLongRun(elsewhere.started_at, tools.now());
  const elsewhereNumber = elsewhere ? (tools.numberOf(elsewhere.work_order_id) ?? "—") : "";

  return (
    <div className="wo-timer" data-testid="wo-timer">
      {mineRunning ? (
        <div className="wo-timer__row" data-testid="timer-running">
          <span className="wo-timer__label">
            <Trans>Your timer</Trans>
          </span>
          <span className="wo-timer__run">
            <Elapsed since={mineRunning.started_at ?? 0} offset={tools.offset} />{" "}
            <span aria-hidden="true">⏱</span>
          </span>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => stop(mineRunning)}
            data-testid="timer-stop"
          >
            {t`Stop`}
          </Button>
        </div>
      ) : runs ? (
        <div className="wo-timer__row">
          {waiting ? (
            <span className="wo-timer__label" data-testid="timer-waits">
              <Trans>Waits for approval</Trans>
            </span>
          ) : (
            <Button size="sm" disabled={busy} onClick={start} data-testid="timer-start">
              {t`Start timer`}
            </Button>
          )}
        </div>
      ) : null}

      {switching && elsewhere && !waiting ? (
        <div className="wo-timer__ask" role="alertdialog" data-testid="timer-switch">
          {elsewhereLong ? (
            <p className="wo-timer__text">
              <Trans>
                Your timer on {elsewhereNumber} has run over 12 hours. Open that work order and
                check the time before you start another.
              </Trans>{" "}
              <Link to={`/work-orders/${elsewhere.work_order_id}`}>{elsewhereNumber}</Link>
            </p>
          ) : (
            <p className="wo-timer__text">
              <Trans>Your timer is running on {elsewhereNumber}. Stop it and start here?</Trans>
            </p>
          )}
          <div className="wo-timer__actions">
            {elsewhereLong ? null : (
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void write(() => startWrites(elsewhere))}
                data-testid="timer-switch-confirm"
              >
                {t`Stop it and start here`}
              </Button>
            )}
            <Button size="sm" disabled={busy} onClick={() => setSwitching(false)}>
              {t`Cancel`}
            </Button>
          </div>
        </div>
      ) : null}

      {check ? (
        <LongRunForm
          days={check.days}
          zone={tools.zoneOfWo(check.timer.work_order_id)}
          busy={busy}
          onSave={(days) => void write(() => tools.stopWrites(check.timer, days))}
          onCancel={() => setCheck(null)}
        />
      ) : null}

      {others.length > 0 ? (
        <ul className="wo-timer__others" aria-label={t`Running timers`}>
          {others.map((x) => (
            <li key={x.id} className="wo-timer__row" data-testid="timer-other">
              <span className="wo-timer__label">
                <Trans>{name(x.person_id)} — running</Trans>
              </span>
              <Elapsed since={x.started_at ?? 0} offset={tools.offset} />
              {mayStopTimer(actor, wo, x) ? (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => stop(x)}
                  data-testid="timer-other-stop"
                >
                  {t`Stop`}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The timer could not be saved: {error}</Trans>
        </p>
      ) : null}
    </div>
  );
}

/**
 * A run over 12 hours: the minutes per site day as computed, each editable (hours and minutes —
 * the phone's number pad has no colon), saved as the labour entries of the stop; Cancel leaves
 * the timer running.
 */
function LongRunForm({
  days: initial,
  zone,
  busy,
  onSave,
  onCancel,
}: {
  days: LongRunDay[];
  zone: string;
  busy: boolean;
  onSave: (days: RunDay[]) => void;
  onCancel: () => void;
}) {
  const { t, i18n } = useLingui();
  const titleId = useId();
  const [days, setDays] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const total = initial.reduce((n, d) => n + d.minutes, 0);
  const day = (ms: number) =>
    new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeZone: zone }).format(ms);
  function set(index: number, key: "hours" | "mins", value: string): void {
    setDays((all) =>
      all.map((d, i) => (i === index ? { ...d, [key]: value.replace(/\D/g, "").slice(0, 4) } : d)),
    );
    setProblem(null);
  }
  function save(): void {
    const checked = checkLongRun(days);
    if ("problem" in checked) {
      setProblem(
        checked.problem === "nothing"
          ? t`Enter the time worked: at least one minute.`
          : t`Each day: whole hours and minutes 0–59, at most 24 hours.`,
      );
      return;
    }
    onSave(checked.days);
  }
  const totalText = formatDuration(total);
  return (
    <section className="wo-timer__check" aria-labelledby={titleId} data-testid="timer-check">
      <p id={titleId} className="wo-timer__text">
        <Trans>The timer ran {totalText}, over 12 hours. Check the time before it is saved.</Trans>
      </p>
      <ul className="wo-timer__days">
        {days.map((d, i) => (
          <li key={d.seq} className="wo-timer__day" data-testid="timer-check-day">
            <span className="wo-timer__day-name">{day(d.worked_on)}</span>
            <Input
              className="ui-mono wo-timer__num"
              inputMode="numeric"
              pattern="[0-9]*"
              aria-label={t`Hours`}
              value={d.hours}
              disabled={busy}
              onChange={(e) => set(i, "hours", e.target.value)}
            />
            <span className="wo-timer__unit">
              {t({ message: "h", context: "the unit after the hours field of the timer check" })}
            </span>
            <Input
              className="ui-mono wo-timer__num"
              inputMode="numeric"
              pattern="[0-9]*"
              aria-label={t`Minutes`}
              value={d.mins}
              disabled={busy}
              onChange={(e) => set(i, "mins", e.target.value)}
            />
            <span className="wo-timer__unit">
              {t({
                message: "min",
                context: "the unit after the minutes field of the timer check",
              })}
            </span>
          </li>
        ))}
      </ul>
      {problem ? (
        <p className="ui-field__error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="wo-timer__actions">
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={save}
          data-testid="timer-check-save"
        >
          {t`Save time and stop`}
        </Button>
        <Button size="sm" disabled={busy} onClick={onCancel}>
          {t`Keep running`}
        </Button>
      </div>
    </section>
  );
}

/**
 * Sign out with a running timer (contracts §64.3): the timer keeps running on the server; the note
 * says where and offers Stop (a run over 12 hours is checked on its work order instead). Shown in
 * the sign-out dialog; renders nothing without a running timer.
 */
export function TimerSignOutNote({ onStopped }: { onStopped?: () => void }) {
  const sync = useSync();
  const running = useMyRunningTimer();
  const tools = useTimerTools();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!running || running.started_at === null) return null;
  const number = tools.numberOf(running.work_order_id) ?? "—";
  const long = isLongRun(running.started_at, tools.now());
  async function stopNow(timer: TimerRow): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(tools.stopWrites(timer));
      onStopped?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="wo-timer__signout" data-testid="signout-timer">
      <p className="dlg__text">
        <Trans>
          Your timer on {number} keeps running on the server after you sign out (
          <Elapsed since={running.started_at} offset={tools.offset} /> so far).
        </Trans>{" "}
        {long ? (
          <Trans>It has run over 12 hours: open the work order to check the time.</Trans>
        ) : null}
      </p>
      {long ? null : (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void stopNow(running)}
          data-testid="signout-timer-stop"
        >
          <Trans>Stop the timer</Trans>
        </Button>
      )}
      {error ? (
        <p className="dlg__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The facts' «Estimate 1:30 · Logged 2:15» (contracts §64.4): the work order's estimate and, for
 * technicians and up (operators see no labour), the live labour logged on it — in the warn text
 * when it is over the estimate. Without an estimate, on an open work order the person may edit,
 * contracts §74.3: «Typical: 1:20 — average of 7 similar (same procedure)» with **Use**, which
 * writes the estimate (nothing is written otherwise); else nothing.
 */
export function WoEstimateFact({ wo }: { wo: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const role = useRoleAt(typeof wo.fields.site_id === "string" ? wo.fields.site_id : null);
  const laborRows = useReplica("labor_entry");
  const id = wo.entity_id;
  const logged = useMemo(() => laborMinutesByWo(laborRows).get(id) ?? 0, [laborRows, id]);
  const estimate = estimateOf(wo.fields);
  const finished = wo.fields.status === "done" || wo.fields.status === "closed";
  const mayEstimate =
    estimate === null && !finished && mayUpdateWorkOrder(actor, wo.fields, { estimate_min: 60 });
  const text = (key: string) =>
    typeof wo.fields[key] === "string" ? (wo.fields[key] as string) : null;
  const typical = useSimilarEstimate(
    mayEstimate
      ? {
          id,
          source_pm_id: text("source_pm_id"),
          procedure_id: text("procedure_id"),
          asset_id: text("asset_id"),
          type: text("type"),
        }
      : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (estimate === null) {
    if (!typical) return null;
    const use = async () => {
      setBusy(true);
      setError(null);
      try {
        await sync.write({
          entity: "work_order",
          entity_id: id,
          kind: "update",
          payload: { estimate_min: typical.minutes },
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    };
    return (
      <>
        <dt>{t`Estimate`}</dt>
        <dd data-testid="wo-estimate">
          <TypicalHint typical={typical} onUse={() => void use()} disabled={busy} />
          {error ? (
            <span className="ui-field__error" role="alert">
              {error}
            </span>
          ) : null}
        </dd>
      </>
    );
  }
  // Contracts §68: labour is read by technicians and up and viewers of the work order's site.
  const showLogged = readsLikeTechnician(role);
  return (
    <>
      <dt>{t`Estimate`}</dt>
      <dd data-testid="wo-estimate">
        <span className="ui-mono">{formatDuration(estimate)}</span>
        {showLogged ? (
          <>
            {" · "}
            <span className={logged > estimate ? "wo-estimate__over" : undefined}>
              {t`Logged`} <span className="ui-mono">{formatDuration(logged)}</span>
            </span>
          </>
        ) : null}
      </dd>
    </>
  );
}
