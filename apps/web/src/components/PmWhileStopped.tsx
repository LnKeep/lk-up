// «While it is stopped» (contracts §163): on the asset page, under the «Down since» line of an open
// stop, the machine's planned maintenance that falls due in the next 14 days, each with **Do it
// now** — the work order the server's generator would make for that date, made ahead of its lead
// time (the generator's own derived id, so a second press, a second phone or the generator itself
// converges on one order). Technicians and up see it; operators and viewers never (nothing is even
// read for them); nothing listed, nothing shown. It reads the replica and the press queues like any
// other write, so it works offline.

import "./pm-window.css";
import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { canWrite, pmZone, roleAt, roleAtLeast } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button } from "@lkup/ui";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import type { AssetRow } from "../lib/asset-tree.ts";
import { useNow } from "../lib/downtime-hooks.ts";
import {
  PM_WINDOW_DAYS,
  PM_WINDOW_SHOWN,
  type PmWindowItem,
  type PmWindowSources,
  pmWindowItems,
  pmWindowOrderId,
} from "../lib/pm-window.ts";
import { estimateText } from "../lib/timer.ts";
import { schemaProblem } from "../lib/wo-form.ts";
import { assetLabel } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica, useStore } from "../sync/replica.ts";

/** Someone below a technician at the asset's site is shown nothing and nothing is read for them. */
export function PmWhileStopped({ asset }: { asset: AssetRow }) {
  const actor = useActor();
  const role = actor ? roleAt(actor, asset.site_id) : null;
  if (!roleAtLeast(role, "technician")) return null;
  return <PmWindowCard asset={asset} />;
}

interface Made {
  scheduleId: string;
  orderId: string;
  title: string;
}

function PmWindowCard({ asset }: { asset: AssetRow }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const store = useStore();
  const assets = useReplica("asset");
  const schedules = useLive("pm_schedule");
  const workOrders = useReplica("work_order");
  const sites = useLive("site");
  const now = useNow();
  const days = PM_WINDOW_DAYS;
  const [made, setMade] = useState<Made[]>([]);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  // The press is locked at once, before React shows the busy state.
  const pressed = useRef(new Set<string>());

  const zones = useMemo(() => {
    const out = new Map<string, string>();
    for (const s of sites) out.set(s.entity_id, pmZone(fieldString(s, "timezone")));
    return out;
  }, [sites]);
  const source = useMemo(
    (): Omit<PmWindowSources, "now"> => ({
      assetId: asset.id,
      assets: assets.filter((a): a is EditableState => a.cls === "editable"),
      schedules,
      workOrders,
      zoneOf: (siteId) => zones.get(siteId) ?? pmZone(null),
      rows: { get: (entity, id) => store?.get(entity, id) },
    }),
    [asset.id, assets, schedules, workOrders, zones, store],
  );
  const items = useMemo(() => pmWindowItems({ ...source, now }), [source, now]);
  const shown = items.slice(0, PM_WINDOW_SHOWN);
  const more = items.length - shown.length;

  const names = useMemo(
    () => new Map(assets.map((a) => [a.entity_id, assetLabel(a)] as const)),
    [assets],
  );
  const mayDo = (item: PmWindowItem): boolean =>
    actor !== null &&
    item.create !== null &&
    canWrite(actor, "work_order", "create", item.create).ok;

  async function doItNow(item: PmWindowItem): Promise<void> {
    if (pressed.current.has(item.scheduleId)) return;
    pressed.current.add(item.scheduleId);
    setBusy(new Set(pressed.current));
    setError(null);
    try {
      // The payload is made again now: dated today as of this press, not as of the last tick.
      const fresh = pmWindowItems({ ...source, now: Date.now() }).find(
        (i) => i.scheduleId === item.scheduleId,
      );
      // Gone meanwhile (someone made it, the schedule changed): nothing to write.
      if (!fresh?.create) return;
      const problem = schemaProblem("create", fresh.create);
      if (problem) throw new Error(problem);
      const orderId = await pmWindowOrderId(fresh.scheduleId, fresh.due);
      await sync.write({
        entity: "work_order",
        entity_id: orderId,
        kind: "create",
        payload: fresh.create,
      });
      setMade((m) => [...m, { scheduleId: fresh.scheduleId, orderId, title: fresh.title }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      pressed.current.delete(item.scheduleId);
      setBusy(new Set(pressed.current));
    }
  }

  function whenText(item: PmWindowItem, date: string): string {
    if (item.daysAway < 0) {
      const late = -item.daysAway;
      return t`Due ${date} · ${plural(late, { one: "overdue by # day", other: "overdue by # days" })}`;
    }
    if (item.daysAway === 0) return t`Due ${date} · today`;
    return t`Due ${date} · ${plural(item.daysAway, { one: "in # day", other: "in # days" })}`;
  }

  if (items.length === 0 && made.length === 0) return null;

  return (
    <section
      id="pm-window"
      className="pm-window"
      aria-labelledby="pm-window-title"
      data-testid="pm-window"
      data-count={items.length}
    >
      <h3 id="pm-window-title" className="asset__subtitle pm-window__title">
        <Trans>While it is stopped</Trans>
      </h3>
      {items.length > 0 ? (
        <p className="ui-muted pm-window__lead">
          <Trans>
            Planned maintenance due in the next {days} days. The machine is down anyway, so it can
            be done now.
          </Trans>
        </p>
      ) : null}
      {made.length > 0 ? (
        <ul className="pm-window__made" data-testid="pm-window-made">
          {made.map((m) => (
            <li key={m.scheduleId}>
              <Trans>Work order made for {m.title}.</Trans>{" "}
              <Link to={`/work-orders/${m.orderId}`} data-testid="pm-window-made-link">
                <Trans>Open work order</Trans>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {shown.length > 0 ? (
        <ul className="pm-window__list" data-testid="pm-window-list">
          {shown.map((item) => {
            const date = new Intl.DateTimeFormat(i18n.locale, {
              dateStyle: "medium",
              timeZone: item.zone,
            }).format(item.due);
            const sub = item.assetId && item.assetId !== asset.id ? names.get(item.assetId) : null;
            const estimate = estimateText(item.estimateMin);
            return (
              <li
                key={item.scheduleId}
                className="pm-window__item"
                data-testid="pm-window-item"
                data-schedule={item.scheduleId}
                data-days={item.daysAway}
              >
                <div className="pm-window__main">
                  <Link to={`/pm/${item.scheduleId}`} className="pm-window__name">
                    {item.title}
                  </Link>
                  <span className="pm-window__when" data-testid="pm-window-when">
                    {whenText(item, date)}
                  </span>
                  {sub ? (
                    <span className="ui-muted pm-window__on">
                      <Trans>On {sub}</Trans>
                    </span>
                  ) : null}
                  {estimate !== "" ? (
                    <span className="ui-muted pm-window__estimate">
                      <Trans>About {estimate} h</Trans>
                    </span>
                  ) : null}
                </div>
                {mayDo(item) ? (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy.has(item.scheduleId)}
                    onClick={() => void doItNow(item)}
                    data-testid="pm-window-do"
                    aria-label={t`Do it now: ${item.title}`}
                  >
                    <Trans>Do it now</Trans>
                  </Button>
                ) : (
                  <Link
                    to={`/pm/${item.scheduleId}`}
                    className="ui-btn ui-btn--secondary ui-btn--sm"
                    data-testid="pm-window-open"
                  >
                    <Trans>Open schedule</Trans>
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {more > 0 ? (
        <p className="pm-window__more" data-testid="pm-window-more">
          <Link to={`/pm?asset=${asset.id}`}>
            <Trans>+{more} more</Trans>
          </Link>
        </p>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The work order could not be made: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}
