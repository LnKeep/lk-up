// The Meters section of the asset page (contracts §38): for technicians and up, every meter of the
// asset with its latest reading (value with its unit, when, by; a counter's rate per day, phone
// test 0.13.0 finding 9), Add reading… (technician and up: the
// value, when — now by default —, a note, a reset for a counter), Add meter… (manager and up:
// name, unit, kind, note) and the meter's page. Every write is one op through `useSync().write`.

import { Trans, useLingui } from "@lingui/react/macro";
import { lkReadingDevice, METER_KINDS, type MeterKind, readsLikeTechnician } from "@lkup/schema";
import { Button, Field, Input, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import {
  checkMeterForm,
  checkReadingForm,
  emptyMeterForm,
  latestReadings,
  type MeterFormProblem,
  type MeterFormValues,
  type MeterReading,
  type MeterRow,
  mayAddReading,
  mayWriteMeters,
  meterCreatePayload,
  metersOf,
  parseMeterValue,
  type ReadingFormProblem,
  type ReadingFormValues,
  readingPayload,
  readingsOf,
  wouldDecrease,
} from "../lib/meters.ts";
import { fromLocalDateTime, toLocalDateTime } from "../lib/payload-form.ts";
import { standingOf } from "../lib/pm-meter.ts";
import { useAuthorNames } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive, useReplica, useRoleAt } from "../sync/replica.ts";
import { useMeterText } from "./MeterText.tsx";
import "./meters.css";
import { onlyWithModule } from "./ModuleOnly.tsx";

export function useMeterKindLabels(): Record<MeterKind, string> {
  const { t } = useLingui();
  return { counter: t`Counter`, gauge: t`Gauge` };
}

export function useMeterKindHints(): Record<MeterKind, string> {
  const { t } = useLingui();
  return {
    counter: t`Accumulates (run hours, cycles): a reading never goes down unless it is a reset.`,
    gauge: t`An instantaneous value (a temperature, a pressure): any reading goes.`,
  };
}

function useMeterProblemText(): (p: MeterFormProblem) => string {
  const { t } = useLingui();
  return (p) => {
    switch (p) {
      case "name_required":
        return t`Give the meter a name.`;
      case "unit_required":
        return t`Say the unit, e.g. h, cycles, °C.`;
      case "unit_too_long":
        return t`A unit is at most 20 characters.`;
    }
  };
}

function useReadingProblemText(): (p: ReadingFormProblem) => string {
  const { t } = useLingui();
  return (p) => {
    switch (p) {
      case "value_required":
        return t`Enter the reading as a number.`;
      case "read_at_invalid":
        return t`Enter when the reading was taken.`;
    }
  };
}

/**
 * Who took a reading and the note left to show (contracts §195): a LineKeeper device's reading (by
 * the system actor, its note naming the device) reads «LineKeeper device {name}», and that note is
 * not shown again; a person's name; «Server» for anything else the server wrote on its own; «Someone»
 * for a person this replica has no row for (contracts §124.2: never the id).
 */
export function useReadingAuthor(): (r: Pick<MeterReading, "by" | "note">) => {
  author: string | null;
  note: string | null;
} {
  const { t } = useLingui();
  const authors = useAuthorNames();
  return (r) => {
    const device = lkReadingDevice(r.by, r.note);
    if (device) {
      const name = device.name;
      return { author: t`LineKeeper device ${name}`, note: null };
    }
    return { author: r.by ? (authors.get(r.by) ?? t`Someone`) : null, note: r.note };
  };
}

/** One line: `1,204.5 h · 27 Sep 2026, 07:12 · Luis`. */
export function ReadingLine({ reading, unit }: { reading: MeterReading; unit: string }) {
  const { i18n } = useLingui();
  const authorOf = useReadingAuthor();
  const { author } = authorOf(reading);
  const text = useMeterText();
  return (
    <span className="meter__latest" data-testid="meter-latest">
      <span className="meter__value">{text.qty(reading.value, unit)}</span>
      <span className="ui-muted">
        {" · "}
        {formatDateTime(reading.read_at, i18n.locale)}
        {author ? ` · ${author}` : ""}
      </span>
    </span>
  );
}

/** The form of a new meter (manager and up), or an edit of one: patches come from the caller. */
export function MeterForm({
  initial,
  kindLocked = false,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
  error,
}: {
  initial: MeterFormValues;
  /** Contracts §58.3: an active meter schedule follows it, so it stays a counter. */
  kindLocked?: boolean;
  submitLabel: string;
  busy: boolean;
  onSubmit: (values: MeterFormValues) => void;
  onCancel: () => void;
  error: string | null;
}) {
  const { t } = useLingui();
  const kinds = useMeterKindLabels();
  const hints = useMeterKindHints();
  const problemText = useMeterProblemText();
  const ids = { name: useId(), unit: useId(), kind: useId(), note: useId() };
  const [values, setValues] = useState<MeterFormValues>(initial);
  const [problem, setProblem] = useState<MeterFormProblem | null>(null);
  function set<K extends keyof MeterFormValues>(key: K, value: MeterFormValues[K]): void {
    setValues((v) => ({ ...v, [key]: value }));
    setProblem(null);
  }
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const found = checkMeterForm(values);
    setProblem(found);
    if (!found) onSubmit(values);
  }
  return (
    <form
      className="settings__form meter-form"
      onSubmit={submit}
      noValidate
      aria-label={t`Meter`}
      data-testid="meter-form"
    >
      <Field
        label={t`Name`}
        htmlFor={ids.name}
        error={problem === "name_required" ? problemText(problem) : undefined}
      >
        <Input
          id={ids.name}
          value={values.name}
          maxLength={200}
          placeholder={t`e.g. Run hours`}
          onChange={(e) => set("name", e.target.value)}
          disabled={busy}
          autoComplete="off"
        />
      </Field>
      <Field
        label={t`Unit`}
        htmlFor={ids.unit}
        error={
          problem === "unit_required" || problem === "unit_too_long"
            ? problemText(problem)
            : undefined
        }
      >
        <Input
          id={ids.unit}
          value={values.unit}
          maxLength={20}
          placeholder={t`h, cycles, km, °C, bar`}
          onChange={(e) => set("unit", e.target.value)}
          disabled={busy}
          autoComplete="off"
        />
      </Field>
      <Field
        label={t`Kind`}
        htmlFor={ids.kind}
        hint={
          kindLocked
            ? t`Active PM schedules follow this meter, so it stays a counter. Pause them to change it.`
            : hints[values.kind]
        }
      >
        <Select
          id={ids.kind}
          value={values.kind}
          onChange={(e) => set("kind", e.target.value as MeterKind)}
          disabled={busy || kindLocked}
        >
          {METER_KINDS.map((k) => (
            <option key={k} value={k}>
              {kinds[k]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Textarea
          id={ids.note}
          rows={2}
          value={values.note}
          onChange={(e) => set("note", e.target.value)}
          disabled={busy}
        />
      </Field>
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {submitLabel}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}

/**
 * Add reading… (technician and up): value, when (now by default), note, reset for a counter. From
 * a work order's Readings block the reading carries `work_order_id` (contracts §54).
 */
export function ReadingForm({
  meter,
  readings,
  onDone,
  workOrderId = null,
}: {
  meter: MeterRow;
  readings: readonly MeterReading[];
  onDone: () => void;
  workOrderId?: string | null;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const problemText = useReadingProblemText();
  const ids = { value: useId(), at: useId(), note: useId(), reset: useId() };
  const [values, setValues] = useState<ReadingFormValues>({
    value: "",
    read_at: toLocalDateTime(Date.now()),
    note: "",
    reset: false,
  });
  const [problem, setProblem] = useState<ReadingFormProblem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const readAt = fromLocalDateTime(values.read_at);
  const typed = parseMeterValue(values.value);
  const decreasing =
    typed !== null &&
    readAt !== null &&
    wouldDecrease(meter, readings, typed, readAt, values.reset);

  function set<K extends keyof ReadingFormValues>(key: K, value: ReadingFormValues[K]): void {
    setValues((v) => ({ ...v, [key]: value }));
    setProblem(null);
    setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const found = checkReadingForm(values, readAt);
    setProblem(found);
    if (found || readAt === null || busy) return;
    setBusy(true);
    try {
      await sync.write({
        entity: "meter_reading",
        kind: "append",
        payload: readingPayload(values, meter, readAt, workOrderId),
      });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form meter-form meter-reading-form"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`New reading`}
      data-testid="reading-form"
    >
      <Field
        label={t`Reading`}
        htmlFor={ids.value}
        error={problem === "value_required" ? problemText(problem) : undefined}
        hint={
          decreasing
            ? t`Lower than an earlier reading: a counter never goes down unless it was reset.`
            : undefined
        }
      >
        <div className="meter-form__value">
          <Input
            id={ids.value}
            type="number"
            inputMode="decimal"
            step="any"
            value={values.value}
            invalid={problem === "value_required" || decreasing}
            onChange={(e) => set("value", e.target.value)}
            disabled={busy}
          />
          <span className="meter__unit">{meter.unit}</span>
        </div>
      </Field>
      <Field
        label={t`Read at`}
        htmlFor={ids.at}
        error={problem === "read_at_invalid" ? problemText(problem) : undefined}
      >
        <Input
          id={ids.at}
          type="datetime-local"
          value={values.read_at}
          max={toLocalDateTime(Date.now())}
          invalid={problem === "read_at_invalid"}
          onChange={(e) => set("read_at", e.target.value)}
          disabled={busy}
        />
      </Field>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Input
          id={ids.note}
          value={values.note}
          maxLength={2000}
          onChange={(e) => set("note", e.target.value)}
          disabled={busy}
        />
      </Field>
      {meter.kind === "counter" ? (
        <label className="settings__check">
          <input
            id={ids.reset}
            type="checkbox"
            checked={values.reset}
            disabled={busy}
            onChange={(e) => set("reset", e.target.checked)}
          />
          <Trans>The counter was reset (the reading may be lower than the last one)</Trans>
        </label>
      ) : null}
      {error ? (
        <p className="ui-field__error" role="alert">
          <Trans>The reading could not be saved: {error}</Trans>
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {t`Save reading`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}

function MetersSectionBody({ assetId, siteId }: { assetId: string; siteId: string }) {
  const { t } = useLingui();
  const sync = useSync();
  const role = useRoleAt(siteId);
  const actor = useActor();
  const kinds = useMeterKindLabels();
  const text = useMeterText();
  const meterStates = useLive("meter");
  const readingRows = useReplica("meter_reading");
  const meters = useMemo(() => metersOf(meterStates, assetId), [meterStates, assetId]);
  const latest = useMemo(() => latestReadings(readingRows), [readingRows]);
  const [adding, setAdding] = useState(false);
  const [reading, setReading] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Contracts §139.3: `?reading=first` (the landing's Add reading tile) opens the first meter's
  // form and brings the section into view, once.
  const [params] = useSearchParams();
  const wantsReading = params.get("reading") === "first";
  const opened = useRef(false);
  const first = meters[0];
  const firstId = first && mayAddReading(actor, first) ? first.id : null;
  useEffect(() => {
    if (!wantsReading || opened.current || firstId === null) return;
    opened.current = true;
    setReading(firstId);
    // jsdom has no scrollIntoView; a browser does.
    document.getElementById("asset-meters-title")?.scrollIntoView?.({ block: "start" });
  }, [wantsReading, firstId]);
  // Operators never receive meters (the matrix): the section stays out of their page; a viewer
  // reads it (contracts §68), the buttons ask the matrix.
  if (!readsLikeTechnician(role)) return null;
  const manager = mayWriteMeters(actor, siteId);

  async function createMeter(values: MeterFormValues): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "meter",
        kind: "create",
        payload: meterCreatePayload(values, siteId, assetId),
      });
      setAdding(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="wo__section meters" aria-labelledby="asset-meters-title">
      <h2 id="asset-meters-title" className="wo__section-title">
        <Trans>Meters</Trans>
      </h2>
      {meters.length === 0 ? (
        <p className="ui-muted wo__desc">
          <Trans>No meters on this asset yet.</Trans>
        </p>
      ) : (
        <ul className="meters__list" data-testid="asset-meters">
          {meters.map((m) => {
            const last = latest.get(m.id);
            const rate =
              m.kind === "counter" ? standingOf(readingsOf(readingRows, m.id)).rate : null;
            return (
              <li key={m.id} className="meters__item" data-testid="asset-meter">
                <div className="meters__row">
                  <Link to={`/meters/${m.id}`} className="meters__name">
                    {m.name}
                  </Link>
                  <span className="ui-muted meters__kind">{kinds[m.kind]}</span>
                  {last ? (
                    <ReadingLine reading={last} unit={m.unit} />
                  ) : (
                    <span className="ui-muted" data-testid="meter-latest">
                      {t`No reading yet`}
                    </span>
                  )}
                  {rate !== null ? (
                    <span className="meters__rate" data-testid="asset-meter-rate">
                      {text.rate(rate, m.unit)}
                    </span>
                  ) : null}
                  {mayAddReading(actor, m) && reading !== m.id ? (
                    <Button size="sm" onClick={() => setReading(m.id)}>
                      {t`Add reading…`}
                    </Button>
                  ) : null}
                </div>
                {reading === m.id ? (
                  <ReadingForm
                    meter={m}
                    readings={readingsOf(readingRows, m.id)}
                    onDone={() => setReading(null)}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {manager ? (
        adding ? (
          <MeterForm
            initial={emptyMeterForm()}
            submitLabel={t`Add meter`}
            busy={busy}
            onSubmit={(v) => void createMeter(v)}
            onCancel={() => setAdding(false)}
            error={error}
          />
        ) : (
          <div className="meters__actions">
            <Button size="sm" onClick={() => setAdding(true)}>
              {t`Add meter…`}
            </Button>
          </div>
        )
      ) : null}
    </section>
  );
}

/** Contracts §95.1: only while the meters module is on. */
export const MetersSection = onlyWithModule("meters", MetersSectionBody);
