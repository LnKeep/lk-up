// The PM schedule's trigger (contracts §54), placed by `PmForm`: **Trigger** Calendar / Meter;
// Meter shows the counter meters, "Every N <unit>", "First due at" (prefilled with the current
// total + N until typed in; "Next due at" on an existing meter schedule, the postpone) and "Open
// the work order N <unit> early". `MeterPreview` lists the next five due values with their
// forecast dates, marked as forecasts. `PmForm` hides its calendar fields while Meter is chosen.
// Phone test 0.13.0, finding 8: the meter and the asset go in either order — with no asset the
// pick lists the counters of every asset the manager may schedule ("A-0007 · Filler — Run hours
// (h)") and picking one sets the asset; a new asset the chosen meter is not on drops it with a
// note. The unit stands by Every, First due and the lead, and in the trigger's hint ("Due every
// 250 h of Run hours"). "New meter…" (managers and up) makes a counter in a dialog and picks it.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input, Select } from "@lkup/ui";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import {
  type MeterReading,
  type MeterRow,
  mayWriteMeters,
  readingsOf,
  toMeter,
} from "../lib/meters.ts";
import {
  counterMetersOf,
  formatAmount,
  meterChoices,
  meterDueOf,
  meterForAsset,
  type PmTrigger,
  type PmTriggerValues,
  parseAmount,
  standingOf,
  type TriggerErrors,
  type TriggerProblem,
} from "../lib/pm-meter.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { useActor, useLive, useReplica } from "../sync/replica.ts";
import { useMeterText } from "./MeterText.tsx";
import { type MeterAssetOption, NewMeterDialog } from "./NewMeterDialog.tsx";
import "./meters.css";

/** The live meters on this device and the readings of each, by meter id. */
export function useMeterReadings(): {
  meters: MeterRow[];
  readingsOf: (meterId: string) => MeterReading[];
} {
  const meterStates = useLive("meter");
  const rows = useReplica("meter_reading");
  return useMemo(() => {
    const meters = meterStates.map(toMeter).filter((m): m is MeterRow => m !== null);
    const cache = new Map<string, MeterReading[]>();
    return {
      meters,
      readingsOf: (meterId: string) => {
        let list = cache.get(meterId);
        if (!list) {
          list = readingsOf(rows, meterId);
          cache.set(meterId, list);
        }
        return list;
      },
    };
  }, [meterStates, rows]);
}

function useTriggerProblemText(): (problem: TriggerProblem) => string {
  const { t } = useLingui();
  const text: Record<TriggerProblem, string> = {
    asset_needed: t`A meter schedule needs its meter's asset: choose the meter again.`,
    meter_required: t`Choose the counter meter the schedule follows.`,
    meter_interval_invalid: t`Enter an interval above zero.`,
    meter_due_invalid: t`Enter a number, or leave it empty.`,
    meter_lead_invalid: t`Enter zero or more.`,
  };
  return (problem) => text[problem];
}

/** Why the Meter pick changed by itself: its meter is not on the asset now chosen. */
interface Dropped {
  name: string;
  /** The new asset's only counter, picked in its place. */
  instead: string | null;
  noAsset: boolean;
}

export function PmTriggerFields({
  values,
  assetId,
  assets,
  existing,
  prefill,
  busy,
  errors,
  onChange,
  bulk = false,
}: {
  values: PmTriggerValues;
  assetId: string;
  /** The assets a schedule may follow: the form's pick, narrowed to a site chosen by hand. */
  assets: readonly MeterAssetOption[];
  /** An existing schedule: the due value is "Next due at" (moving it postpones). */
  existing: boolean;
  /** Fill "First due at" with the total + N until the person types in it. */
  prefill: boolean;
  busy: boolean;
  errors: TriggerErrors;
  /**
   * The fields that change, merged into the form's current trigger (two changes in one render
   * never undo each other); `asset`: picking a meter of another asset (or a new meter) sets the
   * schedule's asset too.
   */
  onChange: (patch: Partial<PmTriggerValues>, asset?: string) => void;
  /**
   * Bulk PM (contracts §79.3): the meter picked is a model — each asset follows its own counter of
   * that name and unit; no New meter… here.
   */
  bulk?: boolean;
}) {
  const { t } = useLingui();
  const text = useMeterText();
  const actor = useActor();
  const problemText = useTriggerProblemText();
  const ids = { trigger: useId(), meter: useId(), every: useId(), due: useId(), lead: useId() };
  const { meters, readingsOf: readingsFor } = useMeterReadings();
  const labels = useMemo(() => new Map(assets.map((a) => [a.id, a.label])), [assets]);
  const own = useMemo(() => counterMetersOf(meters, assetId), [meters, assetId]);
  const every = useMemo(() => meterChoices(meters, labels), [meters, labels]);
  const choices = assetId === "" ? every : own.map((meter) => ({ meter, asset: "" }));
  const chosen = meters.find((m) => m.id === values.meter_id);
  const meter = chosen && chosen.asset_id === assetId ? chosen : undefined;
  const unit = meter?.unit ?? "";
  const total = meter ? standingOf(readingsFor(meter.id)).total : null;
  const interval = parseAmount(values.meter_interval);
  const defaultDue = total !== null && interval !== null && interval > 0 ? total + interval : null;
  const dueTouched = useRef(false);
  const meterMode = values.trigger === "meter";
  const ownIds = own.map((m) => m.id).join(",");
  const creatable = useMemo(
    () => assets.filter((a) => a.site !== null && mayWriteMeters(actor, a.site)),
    [assets, actor],
  );
  const mayCreate =
    !bulk && creatable.length > 0 && (assetId === "" || creatable.some((a) => a.id === assetId));
  const [creating, setCreating] = useState(false);
  const [dropped, setDropped] = useState<Dropped | null>(null);

  // The asset changed: a meter of another asset goes (with a note); the only counter comes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: react to the asset and its meters only
  useEffect(() => {
    if (!meterMode) return;
    const next = meterForAsset(meters, values.meter_id, assetId);
    if (!next) return;
    if (next.dropped) {
      setDropped({
        name: next.dropped.name,
        instead: meters.find((m) => m.id === next.meter_id)?.name ?? null,
        noAsset: assetId === "",
      });
    }
    onChange({ meter_id: next.meter_id });
  }, [meterMode, assetId, ownIds, chosen?.asset_id]);

  // "First due at" follows the current total + N while it has not been typed in — another meter
  // (or one without a reading yet: empty, the server's default) moves it along.
  // biome-ignore lint/correctness/useExhaustiveDependencies: react to the default only
  useEffect(() => {
    if (!meterMode || !prefill || dueTouched.current) return;
    const typed = defaultDue === null ? "" : formatAmount(defaultDue);
    if (typed !== values.meter_due) onChange({ meter_due: typed });
  }, [meterMode, prefill, defaultDue, values.meter_id]);

  function set<K extends keyof PmTriggerValues>(key: K, value: PmTriggerValues[K]): void {
    if (key === "trigger") setDropped(null);
    onChange({ [key]: value });
  }

  function pick(meterId: string): void {
    setDropped(null);
    const m = meters.find((x) => x.id === meterId);
    onChange({ meter_id: meterId }, m && m.asset_id !== assetId ? m.asset_id : undefined);
  }

  const suffix = unit ? <span className="meter__unit">{unit}</span> : null;
  const listed = choices.some((c) => c.meter.id === values.meter_id);
  const triggerHint = !meterMode
    ? t`Due on dates of the calendar.`
    : meter && interval !== null && interval > 0
      ? t`Due every ${text.qty(interval, unit)} of ${meter.name}.`
      : meter
        ? t`Due each time ${meter.name} adds the interval below, in ${unit}.`
        : t`Due when a counter meter reaches a value, e.g. every 250 run hours. The interval is in the meter's unit.`;
  let meterHint: ReactNode;
  if (dropped) {
    meterHint = (
      <span role="status" data-testid="pm-meter-dropped">
        {dropped.noAsset
          ? t`No asset is chosen, so the meter ${dropped.name} was cleared.`
          : dropped.instead
            ? t`${dropped.name} is a meter of another asset: this asset's counter ${dropped.instead} is chosen instead.`
            : t`${dropped.name} is a meter of another asset, so it was cleared.`}
      </span>
    );
  } else if (bulk && choices.length > 0) {
    meterHint = t`Each asset follows its own counter meter of this name and unit.`;
  } else if (meter) {
    meterHint = total !== null ? t`Now at ${text.qty(total, unit)}.` : t`No reading yet.`;
  } else if (choices.length === 0) {
    meterHint =
      assetId === "" ? (
        mayCreate ? (
          t`No counter meters yet: add one with New meter…`
        ) : (
          t`No counter meters yet: add one on an asset's page.`
        )
      ) : mayCreate ? (
        t`This asset has no counter meter yet: add one with New meter…`
      ) : (
        <Trans>
          This asset has no counter meter yet.{" "}
          <Link to={`/assets/${assetId}`}>Add one on the asset page.</Link>
        </Trans>
      );
  } else if (assetId === "") {
    meterHint = t`Picking a meter also sets the asset.`;
  }

  return (
    <div className="pm-trigger wo-form__wide" data-testid="pm-trigger" data-mode={values.trigger}>
      <Field
        label={t`Trigger`}
        htmlFor={ids.trigger}
        hint={triggerHint}
        className="pm-trigger__kind"
      >
        <Select
          id={ids.trigger}
          value={values.trigger}
          onChange={(e) => set("trigger", e.target.value as PmTrigger)}
          disabled={busy}
        >
          <option value="calendar">{t`Calendar`}</option>
          <option value="meter">{t`Meter`}</option>
        </Select>
      </Field>
      {meterMode ? (
        <>
          <Field
            label={t`Meter`}
            htmlFor={ids.meter}
            error={errors.meter_id ? problemText(errors.meter_id) : undefined}
            hint={meterHint}
            className="pm-trigger__meter"
          >
            <div className="pm-trigger__pick">
              <Select
                id={ids.meter}
                value={values.meter_id}
                invalid={errors.meter_id !== undefined}
                onChange={(e) => pick(e.target.value)}
                disabled={busy || (choices.length === 0 && values.meter_id === "")}
              >
                <option value="">
                  {choices.length === 0 ? t`No counter meter yet` : t`Choose a counter`}
                </option>
                {values.meter_id !== "" && !listed ? (
                  <option value={values.meter_id}>
                    {chosen ? `${chosen.name} (${chosen.unit})` : t`A meter not on this device`}
                  </option>
                ) : null}
                {choices.map((c) => (
                  <option key={c.meter.id} value={c.meter.id}>
                    {c.asset === ""
                      ? `${c.meter.name} (${c.meter.unit})`
                      : `${c.asset} — ${c.meter.name} (${c.meter.unit})`}
                  </option>
                ))}
              </Select>
              {mayCreate ? (
                <Button disabled={busy} onClick={() => setCreating(true)}>
                  {t`New meter…`}
                </Button>
              ) : null}
            </div>
          </Field>
          <Field
            label={t`Every`}
            htmlFor={ids.every}
            error={errors.meter_interval ? problemText(errors.meter_interval) : undefined}
            hint={meter ? undefined : t`In the unit of the meter chosen above.`}
          >
            <div className="meter-form__value">
              <Input
                id={ids.every}
                type="number"
                inputMode="decimal"
                step="any"
                min={0}
                value={values.meter_interval}
                invalid={errors.meter_interval !== undefined}
                onChange={(e) => set("meter_interval", e.target.value)}
                disabled={busy}
              />
              {suffix}
            </div>
          </Field>
          <Field
            label={existing && !prefill ? t`Next due at` : t`First due at`}
            htmlFor={ids.due}
            optional={existing && !prefill ? undefined : t`optional`}
            error={errors.meter_due ? problemText(errors.meter_due) : undefined}
            hint={
              existing && !prefill
                ? t`Move it to postpone the next work order.`
                : t`Empty: the total when the server first sees the schedule, plus the interval.`
            }
          >
            <div className="meter-form__value">
              <Input
                id={ids.due}
                type="number"
                inputMode="decimal"
                step="any"
                value={values.meter_due}
                invalid={errors.meter_due !== undefined}
                onChange={(e) => {
                  dueTouched.current = true;
                  set("meter_due", e.target.value);
                }}
                disabled={busy}
              />
              {suffix}
            </div>
          </Field>
          <Field
            label={t`Lead`}
            htmlFor={ids.lead}
            error={errors.meter_lead ? problemText(errors.meter_lead) : undefined}
            hint={t`The work order opens when the meter is this much below the due value.`}
          >
            <div className="meter-form__value">
              <Input
                id={ids.lead}
                type="number"
                inputMode="decimal"
                step="any"
                min={0}
                value={values.meter_lead}
                invalid={errors.meter_lead !== undefined}
                onChange={(e) => set("meter_lead", e.target.value)}
                disabled={busy}
              />
              {suffix}
            </div>
          </Field>
          {creating ? (
            <NewMeterDialog
              assets={creatable}
              assetId={assetId}
              onClose={() => setCreating(false)}
              onCreated={(meterId, asset) => {
                setCreating(false);
                setDropped(null);
                onChange({ meter_id: meterId }, asset !== assetId ? asset : undefined);
              }}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * "12,500 h — forecast ≈ Oct 14 (in 16 days)": one due value with its unit and its forecast,
 * marked as such (`data-forecast` = the day in the site's zone).
 */
export function DueWithForecast({
  value,
  unit,
  forecast,
  reached,
  zone,
}: {
  value: number;
  unit: string;
  forecast: number | null;
  reached: boolean;
  zone: string;
}) {
  const text = useMeterText();
  const when = forecast === null ? "" : text.forecast(forecast, zone);
  return (
    <>
      <span className="pm-meter__value">{text.qty(value, unit)}</span>
      <span className="ui-muted">
        {" — "}
        {reached ? (
          <Trans>reached</Trans>
        ) : forecast === null ? (
          <Trans>no forecast yet: not enough readings</Trans>
        ) : (
          <span className="pm-meter__forecast" data-forecast={dateInZone(forecast, zone)}>
            <Trans>forecast {when}</Trans>
          </span>
        )}
      </span>
    </>
  );
}

/**
 * The next five due values of a meter schedule (the record's fields with the form's changes on
 * top), each with its forecast date.
 */
export function MeterPreview({
  fields,
  zone,
}: {
  fields: Readonly<Record<string, unknown>>;
  zone: string;
}) {
  const { meters, readingsOf: readingsFor } = useMeterReadings();
  const meterId = typeof fields.meter_id === "string" ? fields.meter_id : "";
  const meter = meters.find((m) => m.id === meterId);
  const due = meterDueOf(fields, meter ? readingsFor(meter.id) : []);
  if (!due || due.upcoming.length === 0) {
    return (
      <p className="ui-muted wo__desc" data-testid="pm-meter-preview-empty">
        <Trans>Choose the meter and the interval to see the next due values.</Trans>
      </p>
    );
  }
  return (
    <ol className="pm-preview pm-meter-preview" data-testid="pm-meter-preview">
      {due.upcoming.map((u) => (
        <li key={u.value} data-value={u.value}>
          <DueWithForecast
            value={u.value}
            unit={meter?.unit ?? ""}
            forecast={u.forecast}
            reached={due.total !== null && due.total >= u.value}
            zone={zone}
          />
        </li>
      ))}
    </ol>
  );
}
