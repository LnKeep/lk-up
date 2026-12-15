// What the screens say about a meter schedule (contracts §54): the schedule page's facts ("Next
// due at 12,500 h — forecast ≈ Oct 14 (in 16 days)", "Every 250 h · Meter: Run hours", the lead),
// the meter page's list of the schedules that follow it, and the `/pm` list's two cells. The
// numbers come from `lib/pm-meter.ts` over the replica's readings; every one carries its unit
// (phone test 0.13.0, finding 9: `MeterText.tsx`).

import { Trans, useLingui } from "@lingui/react/macro";
import { Link } from "react-router";
import { meterDueOf, schedulesOfMeter } from "../lib/pm-meter.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { fieldString, useLive } from "../sync/replica.ts";
import { useMeterText } from "./MeterText.tsx";
import { DueWithForecast, useMeterReadings } from "./PmTriggerFields.tsx";

/** The schedule page's facts of a meter schedule, as `<dt>` / `<dd>` pairs. */
export function MeterScheduleFacts({
  fields,
  zone,
}: {
  fields: Readonly<Record<string, unknown>>;
  zone: string;
}) {
  const { t } = useLingui();
  const text = useMeterText();
  const { meters, readingsOf } = useMeterReadings();
  const meterId = typeof fields.meter_id === "string" ? fields.meter_id : "";
  const meter = meters.find((m) => m.id === meterId);
  const due = meterDueOf(fields, meter ? readingsOf(meter.id) : []);
  const unit = meter?.unit ?? "";
  const valid =
    meter !== undefined && meter.kind === "counter" && meter.asset_id === fields.asset_id;
  return (
    <>
      <dt>{t`Next due`}</dt>
      <dd data-testid="pm-meter-next-due" data-value={due?.due ?? ""}>
        {due && due.due !== null ? (
          <Trans>
            at{" "}
            <DueWithForecast
              value={due.due}
              unit={unit}
              forecast={due.forecast}
              reached={due.reached}
              zone={zone}
            />
          </Trans>
        ) : (
          <span className="ui-muted">
            <Trans>set by the server after the meter's first reading</Trans>
          </span>
        )}
        {due && due.total !== null ? (
          <span className="ui-muted" data-testid="pm-meter-total">
            {" · "}
            <Trans>now {text.qty(due.total, unit)}</Trans>
          </span>
        ) : null}
        {valid ? null : (
          <p className="wo__warn" role="status" data-testid="pm-meter-invalid">
            <Trans>
              The meter is gone, is no longer a counter or is on another asset: no work order is
              generated until the schedule follows a counter of its asset.
            </Trans>
          </p>
        )}
      </dd>
      {due ? (
        <>
          <dt>{t`Repeats`}</dt>
          <dd>
            <Trans>Every {text.qty(due.interval, unit)}</Trans>
            {" · "}
            {meter ? (
              <Link to={`/meters/${meter.id}`}>
                <Trans>Meter: {meter.name}</Trans>
              </Link>
            ) : (
              <Trans>Meter</Trans>
            )}
          </dd>
          <dt>{t`Lead`}</dt>
          <dd>
            {due.lead > 0 ? (
              <Trans>{text.qty(due.lead, unit)} before it is due</Trans>
            ) : (
              <Trans>When it is due</Trans>
            )}
          </dd>
        </>
      ) : null}
    </>
  );
}

/** The meter page: each schedule that follows this meter, "Due at … — forecast …". */
export function MeterSchedules({
  meterId,
  unit,
  zone,
}: {
  meterId: string;
  unit: string;
  zone: string;
}) {
  const schedules = useLive("pm_schedule");
  const { readingsOf } = useMeterReadings();
  const mine = schedulesOfMeter(schedules, meterId);
  if (mine.length === 0) return null;
  return (
    <section className="wo__section" aria-labelledby="meter-pm-title">
      <h2 id="meter-pm-title" className="wo__section-title">
        <Trans>Preventive maintenance by this meter</Trans>
      </h2>
      <ul className="meter__schedules" data-testid="meter-schedules">
        {mine.map((s) => {
          const due = meterDueOf(s.fields, readingsOf(meterId));
          return (
            <li key={s.entity_id} data-testid="meter-schedule">
              <Link to={`/pm/${s.entity_id}`}>{fieldString(s, "title") ?? s.entity_id}</Link>
              {s.fields.active === false ? (
                <span className="ui-muted">
                  {" · "}
                  <Trans>paused</Trans>
                </span>
              ) : null}
              <span className="ui-muted"> · </span>
              {due && due.due !== null ? (
                <Trans>
                  Due at{" "}
                  <DueWithForecast
                    value={due.due}
                    unit={unit}
                    forecast={due.forecast}
                    reached={due.reached}
                    zone={zone}
                  />
                </Trans>
              ) : (
                <span className="ui-muted">
                  <Trans>due value set after the first reading</Trans>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The `/pm` list's Repeats and Next due cells of a meter schedule. */
export function PmListMeterRepeats({ fields }: { fields: Readonly<Record<string, unknown>> }) {
  const text = useMeterText();
  const { meters } = useMeterReadings();
  const meter = meters.find((m) => m.id === fields.meter_id);
  const interval = typeof fields.meter_interval === "number" ? fields.meter_interval : null;
  return (
    <>
      {interval === null ? null : <Trans>Every {text.qty(interval, meter?.unit ?? "")}</Trans>}
      <span className="ui-muted pm-list__mode">
        {" · "}
        <Trans>Meter</Trans>
      </span>
    </>
  );
}

export function PmListMeterDue({
  fields,
  zone,
}: {
  fields: Readonly<Record<string, unknown>>;
  zone: string;
}) {
  const text = useMeterText();
  const { meters, readingsOf } = useMeterReadings();
  const meter = meters.find((m) => m.id === fields.meter_id);
  const due = meterDueOf(fields, meter ? readingsOf(meter.id) : []);
  if (!due || due.due === null) return <>—</>;
  return (
    <span data-testid="pm-list-meter-due">
      {text.qty(due.due, meter?.unit ?? "")}
      {due.reached ? (
        <span className="ui-muted">
          {" · "}
          <Trans>reached</Trans>
        </span>
      ) : due.forecast !== null ? (
        <span className="ui-muted" data-forecast={dateInZone(due.forecast, zone)}>
          {" · "}
          <Trans>forecast {text.forecast(due.forecast, zone)}</Trans>
        </span>
      ) : null}
    </span>
  );
}
