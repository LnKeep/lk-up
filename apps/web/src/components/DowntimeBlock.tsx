// The Downtime block of the asset page (plan 3.3 item 9, 4.2; contracts §29). While the asset is
// down: a red lamp "Down since 10:42 · 1 h 12 min" and **Machine running again** (ends every
// ongoing event the person may end: `ended_at = now`; when none of them has a reason yet and the
// person may set it, a **Reason** select beside the button, contracts §144). Otherwise **Machine
// stopped**: a sheet with the reason (the built-in ones, "Not specified" first, then the site's and
// the organization's own, contracts §86), a note, when it stopped (now, or set back) and an open
// request or work order of the asset to link → one `downtime_event` create through the sync queue,
// offline too. Below, the last five events with their durations; the rest are in the History
// section. A stop a LineKeeper On device recorded carries «From the device» (contracts §147), and
// from technician up every stop has its own **History** (who made and ended it). While a stop is
// open, technicians and up see «While it is stopped» under it (contracts §163, `PmWhileStopped`).
// A stop the machine's device saw something behind shows **What the machine saw** under it
// (contracts §181.3, `MachineSaw`), read online from the server by technicians and up.
// A manager or an admin whose stops on this machine are all typed by hand sees one quiet line about
// LineKeeper On under Last stops, with a link and Hide (contracts §192.1, `LkOnHint`).
// The asset's status is a separate record and is never touched here.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  canWrite,
  DEFAULT_DOWNTIME_REASON,
  DOWNTIME_NOTE_MAX,
  DOWNTIME_REASONS,
  type DowntimeReason,
  readsLikeTechnician,
  roleAt,
} from "@lkup/schema";
import { Button, Field, Input, Lamp, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import type { AssetRow } from "../lib/asset-tree.ts";
import {
  asksReason,
  checkDowntimeTimes,
  type DowntimeEvent,
  type DowntimeTimeProblem,
  durationMs,
  endPatches,
  eventsOf,
  formatDuration,
  ongoing,
} from "../lib/downtime.ts";
import {
  useDowntimeEvents,
  useDowntimeReasonLabels,
  useDowntimeReasonWords,
  useNow,
  useWriteDowntimePatches,
} from "../lib/downtime-hooks.ts";
import {
  DOWNTIME_DEF_PREFIX,
  downtimeReasonsInScope,
  reasonChoiceFields,
  useDowntimeReasonDefs,
} from "../lib/downtime-reasons.ts";
import {
  STOP_CONTEXT_GRACE_MS,
  STOP_CONTEXT_REFRESH_MS,
  type StopContext,
  useStopContexts,
} from "../lib/lk-device-asset.ts";
import { hideLkOnHint, LK_ON_URL, lkOnHintHidden, showsLkOnHint } from "../lib/lk-on-hint.ts";
import { fromLocalDateTime, toLocalDateTime } from "../lib/payload-form.ts";
import { isPlainRequest } from "../lib/remarks.ts";
import { requestStatusOf } from "../lib/requests.tsx";
import { isOpenWork, statusOf } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { DowntimeReasonSelect } from "./DowntimeReasonSelect.tsx";
import { MachineSaw } from "./MachineSaw.tsx";
import { PmWhileStopped } from "./PmWhileStopped.tsx";
import { RecordHistoryButton } from "./RecordHistory.tsx";

/** The block shows this many events; the History section has every one. */
const LAST = 5;

/** `10:42` today, `Sep 26, 10:42` on another day (the device's calendar). */
export function formatWhen(ms: number, now: number, locale: string): string {
  const sameDay = new Date(ms).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(
    locale,
    sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" },
  ).format(ms);
}

export function DowntimeBlock({ asset }: { asset: AssetRow }) {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const events = useDowntimeEvents();
  const now = useNow();
  const reasons = useDowntimeReasonLabels();
  const reasonWords = useDowntimeReasonWords();
  const writePatches = useWriteDowntimePatches();
  const [sheet, setSheet] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lkOnHidden, setLkOnHidden] = useState(lkOnHintHidden);

  const mine = useMemo(() => eventsOf(events, asset.id), [events, asset.id]);
  const down = useMemo(() => ongoing(events, asset.id), [events, asset.id]);
  const since = down.reduce((min, e) => Math.min(min, e.started_at), Number.POSITIVE_INFINITY);
  const endable = endPatches(down, actor, now);
  // Contracts §144: ending a stop nobody gave a reason asks why (technician and up).
  const askReason = asksReason(down, actor, now);
  const [endReason, setEndReason] = useState<string>(DEFAULT_DOWNTIME_REASON);
  const mayStop =
    actor !== null &&
    canWrite(actor, "downtime_event", "create", {
      site_id: asset.site_id,
      reported_by: actor.person_id,
    }).ok;
  const locale = i18n.locale;
  // Contracts §147.6: a stop's History is for those who read like a technician at the site.
  const showHistory = actor !== null && readsLikeTechnician(roleAt(actor, asset.site_id));
  // Contracts §181.3: what the machine saw behind the stops listed. A device stop that is still
  // down, or ended within the grace, may learn its finding a minute or two later: ask again.
  const shown = mine.slice(0, LAST);
  const waiting = shown.some(
    (e) =>
      e.source === "device" && (e.ended_at === null || now - e.ended_at <= STOP_CONTEXT_GRACE_MS),
  );
  const saw = useStopContexts(
    asset.id,
    { stops: shown.map((e) => e.id) },
    showHistory,
    waiting ? STOP_CONTEXT_REFRESH_MS : undefined,
  );

  async function runningAgain(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const choice = askReason ? reasonChoiceFields(endReason) : null;
      await writePatches(endPatches(down, actor, Date.now(), null, choice));
      setEndReason(DEFAULT_DOWNTIME_REASON);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const sinceText = Number.isFinite(since) ? formatWhen(since, now, locale) : "";
  const forText = Number.isFinite(since) ? formatDuration(Math.max(0, now - since)) : "";
  return (
    <section
      className="wo__section downtime"
      aria-labelledby="downtime-title"
      data-testid="downtime"
      data-down={down.length > 0 ? "true" : "false"}
    >
      <h2 id="downtime-title" className="wo__section-title">
        <Trans>Downtime</Trans>
      </h2>
      {down.length > 0 ? (
        <p className="downtime__state downtime__state--down" data-testid="downtime-lamp">
          <Lamp state="stop" label={t`Down`} />
          <span>
            <Trans>
              Down since {sinceText} · {forText}
            </Trans>
          </span>
          {down.length > 1 ? (
            <span className="ui-muted downtime__count">
              <Plural value={down.length} one="# stop recorded" other="# stops recorded" />
            </span>
          ) : null}
        </p>
      ) : (
        <p className="downtime__state ui-muted" data-testid="downtime-lamp">
          <Lamp state="run" lit={false} />
          <span>
            <Trans>No stop in progress.</Trans>
          </span>
        </p>
      )}

      {sheet ? (
        <StopSheet
          asset={asset}
          onDone={() => setSheet(false)}
          reasons={reasons}
          personId={actor?.person_id ?? null}
        />
      ) : (
        <div className="downtime__buttons">
          {down.length > 0 && endable.length > 0 && askReason ? (
            <DowntimeReasonSelect
              value={endReason}
              onChange={setEndReason}
              siteId={asset.site_id}
              disabled={busy}
            />
          ) : null}
          {down.length > 0 && endable.length > 0 ? (
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void runningAgain()}
              data-testid="downtime-running"
            >
              <Trans>Machine running again</Trans>
            </Button>
          ) : null}
          {down.length === 0 && mayStop ? (
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => setSheet(true)}
              data-testid="downtime-stop"
            >
              <Trans>Machine stopped</Trans>
            </Button>
          ) : null}
        </div>
      )}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}

      {/* Contracts §163: the planned maintenance this stop can use, right under «Down since». */}
      {down.length > 0 ? <PmWhileStopped asset={asset} /> : null}

      {mine.length > 0 ? (
        <>
          <h3 className="asset__subtitle">
            <Trans>Last stops</Trans>
          </h3>
          <ul className="downtime__list" data-testid="downtime-last">
            {shown.map((e) => (
              <DowntimeLine
                key={e.id}
                event={e}
                now={now}
                reasonWords={reasonWords}
                showHistory={showHistory}
                saw={saw[e.id]}
              />
            ))}
          </ul>
          {mine.length > LAST ? (
            <p className="ui-muted downtime__more">
              <Trans>Older stops are in the history below.</Trans>
            </p>
          ) : null}
        </>
      ) : null}
      {actor !== null &&
      showsLkOnHint({ role: roleAt(actor, asset.site_id), stops: mine, hidden: lkOnHidden }) ? (
        <LkOnHint
          onHide={() => {
            hideLkOnHint();
            setLkOnHidden(true);
          }}
        />
      ) : null}
    </section>
  );
}

/** Contracts §192.1: the stops here are typed by hand; a LineKeeper On device would record them. */
function LkOnHint({ onHide }: { onHide: () => void }) {
  return (
    <p className="ui-muted downtime__lkon" data-testid="downtime-lkon-hint">
      <span>
        <Trans>
          These stops were typed by hand. A LineKeeper On device on the machine records them itself,
          with the alarm as the cause.
        </Trans>{" "}
        <a href={LK_ON_URL} target="_blank" rel="noreferrer" data-testid="downtime-lkon-link">
          <Trans>What LineKeeper On is</Trans>
        </a>
      </span>
      <Button size="sm" onClick={onHide} data-testid="downtime-lkon-hide">
        <Trans>Hide</Trans>
      </Button>
    </p>
  );
}

function DowntimeLine({
  event,
  now,
  reasonWords,
  showHistory,
  saw,
}: {
  event: DowntimeEvent;
  now: number;
  reasonWords: (e: DowntimeEvent) => string;
  showHistory: boolean;
  /** What the machine saw behind this stop (contracts §181.3), when the device said. */
  saw: StopContext | undefined;
}) {
  const { t, i18n } = useLingui();
  const requests = useLive("request");
  const workOrders = useLive("work_order");
  const request = event.request_id
    ? requests.find((r) => r.entity_id === event.request_id)
    : undefined;
  const wo = event.work_order_id
    ? workOrders.find((w) => w.entity_id === event.work_order_id)
    : undefined;
  const duration = formatDuration(durationMs(event, now));
  return (
    <li className="downtime__item" data-ongoing={event.ended_at === null ? "true" : "false"}>
      <span className="downtime__when">{formatWhen(event.started_at, now, i18n.locale)}</span>
      <span className="downtime__duration ui-mono">
        {event.ended_at === null ? t`${duration}, still down` : duration}
      </span>
      <span className="downtime__reason" data-testid="downtime-reason">
        {reasonWords(event)}
      </span>
      {event.source === "device" ? (
        <span className="downtime__source" data-testid="downtime-source">
          <Trans>From the device</Trans>
        </span>
      ) : null}
      {event.request_id ? (
        <Link to={`/requests/${event.request_id}`} className="downtime__link ui-mono">
          {(request && fieldString(request, "number")) ?? t`Request`}
        </Link>
      ) : null}
      {event.work_order_id ? (
        <Link to={`/work-orders/${event.work_order_id}`} className="downtime__link ui-mono">
          {(wo && fieldString(wo, "number")) ?? t`Work order`}
        </Link>
      ) : null}
      {showHistory ? (
        <RecordHistoryButton entity="downtime_event" id={event.id} testId="downtime-history" />
      ) : null}
      {event.note ? <span className="downtime__note">{event.note}</span> : null}
      {saw ? <MachineSaw context={saw} startedAt={event.started_at} /> : null}
    </li>
  );
}

/** The "Machine stopped" sheet: reason, note, when, and what to link. */
function StopSheet({
  asset,
  reasons,
  personId,
  onDone,
}: {
  asset: AssetRow;
  reasons: Record<DowntimeReason, string>;
  personId: string | null;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const requests = useLive("request");
  const workOrders = useLive("work_order");
  const defs = useDowntimeReasonDefs();
  const ownReasons = downtimeReasonsInScope(defs.live, asset.site_id);
  const ids = { reason: useId(), note: useId(), started: useId(), link: useId() };
  // A built-in code, or `def:<id>` of a configurable reason (contracts §86.2).
  const [reason, setReason] = useState<string>(DEFAULT_DOWNTIME_REASON);
  const [note, setNote] = useState("");
  const [started, setStarted] = useState(() => toLocalDateTime(Date.now()));
  const [link, setLink] = useState("");
  const [problem, setProblem] = useState<DowntimeTimeProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Contracts §165.4: a remark is never a stop's request.
  const openRequests = requests.filter(
    (r) => r.fields.asset_id === asset.id && requestStatusOf(r) === "new" && isPlainRequest(r),
  );
  const openOrders = workOrders.filter(
    (w) => w.fields.asset_id === asset.id && isOpenWork(statusOf(w)),
  );

  const problemText: Record<DowntimeTimeProblem, string> = {
    invalid: t`Enter the date and time it stopped.`,
    future: t`It cannot have stopped in the future.`,
    end_before_start: t`It cannot end before it started.`,
  };

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const startedAt = fromLocalDateTime(started);
    const found = checkDowntimeTimes(startedAt, null, Date.now());
    setProblem(found);
    if (found || startedAt === null) return;
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        site_id: asset.site_id,
        asset_id: asset.id,
        started_at: startedAt,
        reported_by: personId,
      };
      // Contracts §86.1: a reason of our own is `other` with its def.
      const chosen = reasonChoiceFields(reason);
      payload.reason = chosen.reason;
      if (chosen.reason_def_id !== null) payload.reason_def_id = chosen.reason_def_id;
      if (note.trim() !== "") payload.note = note.trim();
      if (link.startsWith("request:")) payload.request_id = link.slice("request:".length);
      if (link.startsWith("work_order:")) payload.work_order_id = link.slice("work_order:".length);
      await sync.write({ entity: "downtime_event", kind: "create", payload });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="downtime__sheet"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      aria-label={t`Machine stopped`}
      data-testid="downtime-sheet"
    >
      <p className="wo__sheet-title">
        <Trans>The machine stopped</Trans>
      </p>
      <div className="downtime__fields">
        <Field label={t`Reason`} htmlFor={ids.reason}>
          <Select
            id={ids.reason}
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
            data-testid="downtime-reason-select"
          >
            {DOWNTIME_REASONS.map((r) => (
              <option key={r} value={r}>
                {reasons[r]}
              </option>
            ))}
            {ownReasons.length > 0 ? (
              <optgroup label={t`Your reasons`}>
                {ownReasons.map((def) => (
                  <option key={def.id} value={`${DOWNTIME_DEF_PREFIX}${def.id}`}>
                    {def.label}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </Select>
        </Field>
        <Field
          label={t`Stopped at`}
          htmlFor={ids.started}
          error={problem ? problemText[problem] : undefined}
          hint={t`Now, or set it back to when it really stopped.`}
        >
          <Input
            id={ids.started}
            type="datetime-local"
            value={started}
            max={toLocalDateTime(Date.now())}
            invalid={problem !== null}
            disabled={busy}
            onChange={(e) => {
              setStarted(e.target.value);
              setProblem(null);
            }}
          />
        </Field>
        {openRequests.length > 0 || openOrders.length > 0 ? (
          <Field label={t`Link to`} htmlFor={ids.link} optional={t`optional`}>
            <Select
              id={ids.link}
              value={link}
              disabled={busy}
              onChange={(e) => setLink(e.target.value)}
            >
              <option value="">{t`Nothing`}</option>
              {openRequests.map((r) => (
                <option key={r.entity_id} value={`request:${r.entity_id}`}>
                  {[fieldString(r, "number"), fieldString(r, "title")].filter(Boolean).join(" · ")}
                </option>
              ))}
              {openOrders.map((w) => (
                <option key={w.entity_id} value={`work_order:${w.entity_id}`}>
                  {[fieldString(w, "number"), fieldString(w, "title")].filter(Boolean).join(" · ")}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`} className="downtime__wide">
          <Textarea
            id={ids.note}
            rows={2}
            value={note}
            maxLength={DOWNTIME_NOTE_MAX}
            disabled={busy}
            placeholder={t`What happened`}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </div>
      <div className="wo__buttons">
        <Button type="submit" variant="danger" disabled={busy}>
          <Trans>Record the stop</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The stop could not be saved: {error}</Trans>
        </p>
      ) : null}
    </form>
  );
}
