// «My machines today» (contracts §172.4): the Home section of an operator who is a member of a Washdown
// crew — the machines with a washdown checklist and what is done to each today, so the crew sees at a
// glance what is left to wash and which Nos are still open. A row opens the machine (the scan's landing:
// the run starts at the tag, and **Washdown done** is the crew's first tile there). Everything is read
// from the replica (`lib/machines-today.ts`), so it works offline; nothing here is a task or a notice.

import { useLingui } from "@lingui/react/macro";
import { pmZone } from "@lkup/schema";
import { StatusBadge } from "@lkup/ui";
import { useMemo } from "react";
import { Link } from "react-router";
import { formatClock } from "../lib/board.ts";
import { useDowntimeEvents, useNow } from "../lib/downtime-hooks.ts";
import { type MachineToday, machinesToday } from "../lib/machines-today.ts";
import { useMyCrews } from "../lib/teams.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";

export function MachinesToday() {
  const { t, i18n } = useLingui();
  const crews = useMyCrews();
  const now = useNow();
  const assets = useLive("asset");
  const procedures = useLive("procedure");
  const shifts = useLive("shift");
  const requests = useLive("request");
  const sites = useLive("site");
  const comments = useReplica("comment");
  const inspections = useReplica("inspection");
  const stops = useDowntimeEvents();
  const names = usePersonNames();
  const zones = useMemo(
    () => new Map(sites.map((s) => [s.entity_id, pmZone(fieldString(s, "timezone"))])),
    [sites],
  );
  const today = useMemo(
    () =>
      machinesToday({
        crews,
        assets,
        procedures,
        shifts,
        stops,
        comments,
        inspections,
        requests,
        now,
        zoneOf: (siteId) => zones.get(siteId) ?? pmZone(null),
      }),
    [crews, assets, procedures, shifts, stops, comments, inspections, requests, now, zones],
  );
  if (crews.length === 0) return null;
  const { washed, total } = today;

  function stateText(row: MachineToday): string {
    const left = row.left;
    let text = t`Not washed`;
    if (row.washed) {
      const time = formatClock(row.washed.at, row.zone, i18n.locale);
      const who =
        (row.washed.by ? names.get(row.washed.by) : undefined) ?? row.washed.byName ?? t`someone`;
      text = t`Washed ${time} · ${who}`;
    }
    return left > 0 ? `${text} · ${t`${left} left`}` : text;
  }

  return (
    <section
      className="home-sec"
      aria-labelledby="machines-today-title"
      data-testid="machines-today"
    >
      <div className="home-sec__head">
        <h2 id="machines-today-title" className="home-sec__title">
          {t`My machines today`}
        </h2>
        {total > 0 ? (
          <span className="ui-mono home-sec__count" data-testid="machines-today-count">
            {t`${washed} of ${total} washed`}
          </span>
        ) : null}
      </div>
      {total === 0 ? (
        <p className="ui-muted home-sec__empty" data-testid="machines-today-empty">
          {t`No machine has a washdown checklist yet. Your manager picks one on the machine.`}
        </p>
      ) : (
        <ul className="home-list">
          {today.rows.map((row) => (
            <li
              key={row.assetId}
              className="home-row"
              data-testid="machine-today-row"
              data-asset-id={row.assetId}
              data-state={row.washed === null ? "not-washed" : row.left > 0 ? "left" : "washed"}
            >
              <Link to={`/assets/${row.assetId}?from=scan`} className="home-row__link">
                <span className="home-row__line">
                  <span className="home-row__title">{row.name}</span>
                  {row.checkDue ? (
                    <span className="home-row__end">
                      <StatusBadge tone="warn" data-testid="machine-today-check-due">
                        {t`Check due`}
                      </StatusBadge>
                    </span>
                  ) : null}
                </span>
                <span className="home-row__meta" data-testid="machine-today-state">
                  {stateText(row)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
