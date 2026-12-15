// The work order's **Readings** block (contracts §54), placed by `WorkOrderDetailPage`: when the
// work order's asset has meters, one row per meter — the latest reading, the readings taken on
// this work order, and **Add reading** (technician and up), whose reading carries
// `work_order_id`. The meter a meter schedule follows comes first when the work order is that
// schedule's. Operators never receive meters (the matrix), so they never see the block.

import { Trans, useLingui } from "@lingui/react/macro";
import { readsLikeTechnician } from "@lkup/schema";
import { Button } from "@lkup/ui";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { mayAddReading, metersOf, readingsOf } from "../lib/meters.ts";
import { useActor, useLive, useRecord, useReplica, useRoleAt } from "../sync/replica.ts";
import { ReadingForm, ReadingLine } from "./MetersSection.tsx";
import { useMeterText } from "./MeterText.tsx";
import { onlyWithModule } from "./ModuleOnly.tsx";

function WoReadingsBody({
  workOrderId,
  assetId,
  sourcePmId,
}: {
  workOrderId: string;
  assetId: string | null;
  sourcePmId: string | null;
}) {
  const { t } = useLingui();
  const text = useMeterText();
  const wo = useRecord("work_order", workOrderId);
  // Contracts §68.2: by the role at the work order's site; a viewer reads, the matrix gates adding.
  const role = useRoleAt(typeof wo?.fields.site_id === "string" ? wo.fields.site_id : null);
  const actor = useActor();
  const meterStates = useLive("meter");
  const rows = useReplica("meter_reading");
  const schedule = useRecord("pm_schedule", sourcePmId ?? undefined);
  const [adding, setAdding] = useState<string | null>(null);
  const scheduleMeter =
    schedule?.fields.mode === "meter" && typeof schedule.fields.meter_id === "string"
      ? schedule.fields.meter_id
      : null;
  const meters = useMemo(() => {
    const list = assetId ? metersOf(meterStates, assetId) : [];
    return [...list].sort(
      (a, b) => Number(b.id === scheduleMeter) - Number(a.id === scheduleMeter),
    );
  }, [meterStates, assetId, scheduleMeter]);
  if (!readsLikeTechnician(role) || meters.length === 0) return null;

  return (
    <section className="wo__section wo-readings" aria-labelledby="wo-readings-title">
      <h2 id="wo-readings-title" className="wo__section-title">
        <Trans>Readings</Trans>
      </h2>
      <ul className="meters__list" data-testid="wo-readings">
        {meters.map((m) => {
          const readings = readingsOf(rows, m.id);
          const latest = readings.find((r) => !r.retracted);
          const taken = readings.filter((r) => !r.retracted && r.work_order_id === workOrderId);
          return (
            <li
              key={m.id}
              className="meters__item"
              data-testid="wo-reading-meter"
              data-meter={m.id}
            >
              <div className="meters__row">
                <Link to={`/meters/${m.id}`} className="meters__name">
                  {m.name}
                </Link>
                {m.id === scheduleMeter ? (
                  <span className="ui-muted meters__kind">
                    <Trans>this schedule's meter</Trans>
                  </span>
                ) : null}
                {latest ? (
                  <ReadingLine reading={latest} unit={m.unit} />
                ) : (
                  <span className="ui-muted">{t`No reading yet`}</span>
                )}
                {mayAddReading(actor, m) && adding !== m.id ? (
                  <Button size="sm" onClick={() => setAdding(m.id)}>
                    {t`Add reading`}
                  </Button>
                ) : null}
              </div>
              {taken.length > 0 ? (
                <p className="ui-muted wo-readings__taken" data-testid="wo-reading-taken">
                  <Trans>On this work order:</Trans>{" "}
                  {taken.map((r) => text.qty(r.value, m.unit)).join(", ")}
                </p>
              ) : null}
              {adding === m.id ? (
                <ReadingForm
                  meter={m}
                  readings={readings}
                  workOrderId={workOrderId}
                  onDone={() => setAdding(null)}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Contracts §95.1: only while the meters module is on. */
export const WoReadings = onlyWithModule("meters", WoReadingsBody);
