// `/meters/:id` (contracts §38, §54): one meter — its facts (asset, unit, kind, note, the latest
// reading), for managers Edit (a patch of the changed fields), Add reading… for technicians and
// up; the board of a counter — Total across resets, Rate per day over the last 30 days, Next due
// of the schedules that follow it with its forecast — over the chart of the last 90 days (plain
// SVG, `MeterChart`: axes with the unit and the dates, the resets, the next due value and the
// forecast; phone test 0.13.0, finding 9); the PM schedules that follow the meter with "Due at …
// — forecast …", and the readings newest first, struck through when retracted; managers and up
// retract one (a retract row: the copy plus `retracts`). Every number carries its unit. Contracts §58.3: while an active meter
// schedule follows the meter, its kind stays Counter in the form and Delete… names the schedules.

import { Trans, useLingui } from "@lingui/react/macro";
import { pmZone } from "@lkup/schema";
import { Board, Button, Cell, EmptyState, PageHeader } from "@lkup/ui";
import type { CSSProperties } from "react";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import { DeleteAction } from "../components/DeleteAction.tsx";
import { DeletedRecord } from "../components/DeletedRecord.tsx";
import { MeterChart } from "../components/MeterChart.tsx";
import {
  MeterForm,
  ReadingForm,
  ReadingLine,
  useMeterKindLabels,
  useReadingAuthor,
} from "../components/MetersSection.tsx";
import { useMeterText } from "../components/MeterText.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { MeterSchedules } from "../components/PmMeterSummary.tsx";
import { useAssetData } from "../lib/assets.tsx";
import {
  latestReading,
  type MeterFormValues,
  type MeterReading,
  type MeterRow,
  mayAddReading,
  mayRetractReading,
  mayWriteMeters,
  meterFormOf,
  meterPatchFor,
  readingsOf,
  toMeter,
} from "../lib/meters.ts";
import { nearestMeterDue, schedulesOfMeter, standingOf } from "../lib/pm-meter.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { assetLabel } from "../lib/work-orders.tsx";
import { assetChain } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRecord, useReplica } from "../sync/replica.ts";
import { formatDateTime } from "./settings/shared.tsx";

export function MeterPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const state = useRecord("meter", id);
  const meter = state ? toMeter(state) : null;
  if (state && state.fields.deleted_at != null)
    return <DeletedRecord entity="meter" record={state} />;
  if (!meter) {
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Meter`} />
        <EmptyState
          title={<Trans>Meter not found</Trans>}
          description={
            <Trans>
              Technicians and up see the meters of their sites. It may also not have reached this
              device yet: sync and try again.
            </Trans>
          }
          action={
            <Link to="/assets" className="ui-btn ui-btn--secondary">
              {t`Back to assets`}
            </Link>
          }
        />
      </>
    );
  }
  return <MeterScreen meter={meter} />;
}

function MeterScreen({ meter }: { meter: MeterRow }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const kinds = useMeterKindLabels();
  const authorOf = useReadingAuthor();
  const asset = useRecord("asset", meter.asset_id);
  // Contracts §182.2: Assets › the machine's places › the machine (the meter is the title).
  const assets = useAssetData();
  const machine = assets.assetById.get(meter.asset_id);
  useCrumbs(machine ? assetChain(machine, assets.assetById, assets.locationById, t`Assets`) : null);
  const rows = useReplica("meter_reading");
  const readings = useMemo(() => readingsOf(rows, meter.id), [rows, meter.id]);
  const latest = latestReading(readings);
  const liveCount = readings.filter((r) => !r.retracted).length;
  const text = useMeterText();
  const standing = useMemo(() => standingOf(readings), [readings]);
  const site = useRecord("site", meter.site_id);
  const zone = pmZone(site?.fields.timezone);
  const counter = meter.kind === "counter";
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const manager = mayWriteMeters(actor, meter.site_id);
  const mayRetract = mayRetractReading(actor, meter);
  // Contracts §58.3: an active meter schedule keeps the meter a counter (`meter_in_use`).
  const schedules = useLive("pm_schedule");
  const followed = useMemo(
    () => schedulesOfMeter(schedules, meter.id).some((s) => s.fields.active !== false),
    [schedules, meter.id],
  );
  // The board's Next due and the chart's threshold: the nearest of the active schedules.
  const next = useMemo(
    () => (counter ? nearestMeterDue(schedules, meter.id, readings) : null),
    [counter, schedules, meter.id, readings],
  );

  async function save(values: MeterFormValues): Promise<void> {
    const patch = meterPatchFor(meterFormOf(meter), values);
    if (Object.keys(patch).length === 0) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({ entity: "meter", entity_id: meter.id, kind: "update", payload: patch });
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function retract(r: MeterReading): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        site_id: meter.site_id,
        meter_id: meter.id,
        value: r.value,
        read_at: r.read_at,
        reset: r.reset,
        retracts: r.id,
      };
      if (r.note) payload.note = r.note;
      if (r.work_order_id) payload.work_order_id = r.work_order_id;
      await sync.write({ entity: "meter_reading", kind: "retract", payload });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="wo meter" data-testid="meter">
      <PageHeader
        title={meter.name}
        label={t`Meter`}
        actions={
          manager && !editing ? (
            <Button size="sm" onClick={() => setEditing(true)}>
              {t`Edit`}
            </Button>
          ) : undefined
        }
      />
      {editing ? (
        <MeterForm
          initial={meterFormOf(meter)}
          kindLocked={followed && meter.kind === "counter"}
          submitLabel={t`Save changes`}
          busy={busy}
          onSubmit={(v) => void save(v)}
          onCancel={() => setEditing(false)}
          error={error}
        />
      ) : (
        <dl className="wo__facts">
          <dt>{t`Asset`}</dt>
          <dd>
            <Link to={`/assets/${meter.asset_id}`}>
              {asset ? assetLabel(asset) : meter.asset_id}
            </Link>
          </dd>
          <dt>{t`Unit`}</dt>
          <dd>{meter.unit}</dd>
          <dt>{t`Kind`}</dt>
          <dd>{kinds[meter.kind]}</dd>
          {meter.note ? (
            <>
              <dt>{t`Note`}</dt>
              <dd className="wo__fact-text">{meter.note}</dd>
            </>
          ) : null}
          <dt>{t`Latest reading`}</dt>
          <dd data-testid="meter-latest-fact">
            {latest ? (
              <ReadingLine reading={latest} unit={meter.unit} />
            ) : (
              <span className="ui-muted">{t`No reading yet`}</span>
            )}
          </dd>
        </dl>
      )}

      <section className="wo__section" aria-labelledby="meter-trend-title">
        <h2 id="meter-trend-title" className="wo__section-title">
          {counter ? <Trans>Total, last 90 days</Trans> : <Trans>Readings, last 90 days</Trans>}
        </h2>
        <Board
          className="meter-board"
          style={{ "--meter-figures": next ? 3 : 2 } as CSSProperties}
          data-testid="meter-board"
        >
          {counter ? (
            <>
              <Cell
                label={t`Total`}
                value={
                  <span data-testid="meter-total">
                    {standing.total === null ? "—" : text.qty(standing.total, meter.unit)}
                  </span>
                }
                note={standing.total === null ? t`No reading yet` : t`across resets`}
              />
              <Cell
                label={t`Rate`}
                value={
                  <span data-testid="meter-rate">
                    {standing.rate === null ? "—" : text.rate(standing.rate, meter.unit)}
                  </span>
                }
                note={
                  standing.rate === null
                    ? t`Not enough readings yet: two, a day or more apart, in the last 30 days.`
                    : t`over the last 30 days`
                }
              />
              {next && next.due !== null ? (
                <Cell
                  className={
                    next.reached
                      ? "meter-board__wide meter-board__figure--reached"
                      : "meter-board__wide meter-board__figure--due"
                  }
                  label={t`Next due`}
                  value={
                    <span data-testid="meter-next-due" data-value={next.due}>
                      {text.qty(next.due, meter.unit)}
                    </span>
                  }
                  note={
                    <>
                      {next.reached ? (
                        <Trans>reached: the work order is due</Trans>
                      ) : next.forecast === null ? (
                        <Trans>no forecast yet: not enough readings</Trans>
                      ) : (
                        <span data-forecast={dateInZone(next.forecast, zone)}>
                          {text.forecast(next.forecast, zone)}
                        </span>
                      )}
                      {" · "}
                      <Link to={`/pm/${next.schedule.entity_id}`}>
                        {fieldString(next.schedule, "title") ?? t`PM schedule`}
                      </Link>
                    </>
                  }
                />
              ) : null}
            </>
          ) : null}
          <div className="ui-cell meter-board__chart">
            {liveCount < 2 ? (
              <p className="meter-board__empty">
                <Trans>The trend appears after two readings.</Trans>
              </p>
            ) : (
              <MeterChart
                readings={readings}
                kind={meter.kind}
                unit={meter.unit}
                zone={zone}
                due={next?.due ?? null}
                forecast={next?.forecast ?? null}
              />
            )}
          </div>
        </Board>
      </section>

      <MeterSchedules meterId={meter.id} unit={meter.unit} zone={zone} />

      <section className="wo__section" aria-labelledby="meter-readings-title">
        <h2 id="meter-readings-title" className="wo__section-title">
          <Trans>Readings</Trans>
        </h2>
        {mayAddReading(actor, meter) ? (
          adding ? (
            <ReadingForm meter={meter} readings={readings} onDone={() => setAdding(false)} />
          ) : (
            <div className="meters__actions">
              <Button size="sm" variant="primary" onClick={() => setAdding(true)}>
                {t`Add reading…`}
              </Button>
            </div>
          )
        ) : null}
        {readings.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>No readings yet.</Trans>
          </p>
        ) : (
          <ol className="wo__history meter__readings" data-testid="meter-readings">
            {readings.map((r) => {
              const { author, note } = authorOf(r);
              return (
                <li
                  key={r.id}
                  className="wo__event meter__reading"
                  data-testid="meter-reading"
                  data-retracted={r.retracted || undefined}
                >
                  <span className={r.retracted ? "meter__struck" : undefined}>
                    <span className="meter__value">{text.qty(r.value, meter.unit)}</span>
                    {r.reset ? <span className="ui-muted"> · {t`reset`}</span> : null}
                    {note ? <span className="ui-muted"> · {note}</span> : null}
                    {r.work_order_id ? (
                      <>
                        {" · "}
                        <Link to={`/work-orders/${r.work_order_id}`}>{t`Work order`}</Link>
                      </>
                    ) : null}
                  </span>
                  <span className="wo__event-meta ui-muted">
                    {formatDateTime(r.read_at, i18n.locale)}
                    {author ? ` · ${author}` : ""}
                    {r.retracted ? ` · ${t`retracted`}` : ""}
                  </span>
                  {mayRetract && !r.retracted ? (
                    <Button size="sm" disabled={busy} onClick={() => void retract(r)}>
                      {t`Retract`}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
        {error && !editing ? (
          <p className="wo__error" role="alert">
            <Trans>The change could not be saved: {error}</Trans>
          </p>
        ) : null}
      </section>
      <DeleteAction entity="meter" id={meter.id} back={`/assets/${meter.asset_id}`} />
    </div>
  );
}
