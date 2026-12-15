// What the manager observes (contracts §169): «Today on the floor» on the manager's Home — the
// day's remarks, quick fixes and free tasks, each a link, and the floor-only remarks as a number
// with no words — then «Repeated remarks», the machines with three remarks in 14 days, each a
// suggestion to make a work order; and the same suggestion as a note on the machine's page. Nothing
// here waits for the manager: no badge, no task, no approval.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { pmZone } from "@lkup/schema";
import { useMemo } from "react";
import { Link } from "react-router";
import { useDowntimeEvents, useNow } from "../lib/downtime-hooks.ts";
import {
  type FloorRemarkSite,
  repeatWorkOrderPath,
  useFloorRemarkFigures,
  useRemarkRepeats,
} from "../lib/floor-remarks.ts";
import { floorToday } from "../lib/floor-today.ts";
import { useFreeTasks } from "../lib/free-tasks-hooks.ts";
import { remarksListPath } from "../lib/remarks.ts";
import { mayCreateWorkOrderAt } from "../lib/work-orders.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";

/** How many repeated machines the Home lists before the rest. */
const REPEAT_ROWS = 5;

/** The floor-only remarks sent today at the person's lead sites, from the server; null while unknown. */
function floorOnlyToday(figures: readonly FloorRemarkSite[] | null): number | null {
  return figures === null ? null : figures.reduce((sum, site) => sum + site.today, 0);
}

export function FloorToday() {
  const { t } = useLingui();
  const now = useNow();
  const requests = useLive("request");
  const comments = useReplica("comment");
  const workOrders = useLive("work_order");
  const labor = useReplica("labor_entry");
  const inspections = useReplica("inspection");
  const assets = useLive("asset");
  const procedures = useLive("procedure");
  const shifts = useLive("shift");
  const stops = useDowntimeEvents();
  const sites = useLive("site");
  const free = useFreeTasks().tasks.length;
  const figures = useFloorRemarkFigures();
  const zones = useMemo(
    () => new Map(sites.map((s) => [s.entity_id, pmZone(fieldString(s, "timezone"))])),
    [sites],
  );
  const today = useMemo(
    () =>
      floorToday({
        requests,
        comments,
        workOrders,
        labor,
        inspections,
        assets,
        procedures,
        shifts,
        stops,
        now,
        zoneOf: (siteId) => zones.get(siteId) ?? pmZone(null),
      }),
    [
      requests,
      comments,
      workOrders,
      labor,
      inspections,
      assets,
      procedures,
      shifts,
      stops,
      now,
      zones,
    ],
  );
  const hidden = floorOnlyToday(figures);
  const { sent, seen, fixed } = today;
  const count = today.quickFixes;
  const minutes = today.quickFixMinutes;
  const done = today.checks;
  const no = today.checksNo;
  const asked = today.checksAsked;
  const onTime = today.checksOnTime;
  const missed = today.checksMissed;
  const washed = today.washdowns;
  const withNo = today.washdownsNo;
  return (
    <>
      <section className="home-sec" aria-labelledby="home-floor-title" data-testid="home-floor">
        <div className="home-sec__head">
          <h2 id="home-floor-title" className="home-sec__title">
            <Trans>Today on the floor</Trans>
          </h2>
        </div>
        <ul className="home-list">
          <li className="home-row">
            <Link to={remarksListPath()} className="home-row__link" data-testid="floor-remarks">
              <span className="home-row__line">
                <span className="home-row__title">{t`Remarks`}</span>
                <span className="home-row__end">{t`${sent} sent · ${seen} seen · ${fixed} fixed`}</span>
              </span>
            </Link>
          </li>
          <li className="home-row">
            <Link
              to="/work-orders?fix=quick&sort=-updated"
              className="home-row__link"
              data-testid="floor-quick-fixes"
            >
              <span className="home-row__line">
                <span className="home-row__title">{t`Quick fixes`}</span>
                <span className="home-row__end">{t`${count} · ${minutes} min`}</span>
              </span>
            </Link>
          </li>
          <li className="home-row" data-testid="floor-checks">
            {/* no link: there is no list of checks, only each machine's own story (contracts §170.5) */}
            <div className="home-row__body">
              <span className="home-row__line">
                <span className="home-row__title">{t`Checks`}</span>
                <span className="home-row__end" data-testid="floor-checks-figures">
                  {t`${done} done · ${no} No`}
                </span>
              </span>
            </div>
          </li>
          {/* Contracts §171.5: the checks asked by moment; no link (no list of misses), hidden at 0. */}
          {asked > 0 ? (
            <li className="home-row" data-testid="floor-checks-asked">
              <div className="home-row__body">
                <span className="home-row__line">
                  <span className="home-row__title">{t`Checks asked`}</span>
                  <span className="home-row__end" data-testid="floor-checks-asked-figures">
                    {t`${asked} · ${onTime} on time · ${missed} missed`}
                  </span>
                </span>
              </div>
            </li>
          ) : null}
          {/* Contracts §172.4: the washdowns of today; no link, hidden at 0. The Nos are remarks and count
              once, in Remarks above — this row counts washdowns. */}
          {washed > 0 || withNo > 0 ? (
            <li className="home-row" data-testid="floor-washdowns">
              <div className="home-row__body">
                <span className="home-row__line">
                  <span className="home-row__title">{t`Washdowns`}</span>
                  <span className="home-row__end" data-testid="floor-washdowns-figures">
                    {t`${washed} washed · ${withNo} with a No`}
                  </span>
                </span>
              </div>
            </li>
          ) : null}
          <li className="home-row">
            <Link to="/free" className="home-row__link" data-testid="floor-free">
              <span className="home-row__line">
                <span className="home-row__title">{t`Free tasks`}</span>
                <span className="home-row__end ui-mono">{free}</span>
              </span>
            </Link>
          </li>
        </ul>
        {hidden !== null && hidden > 0 ? (
          <p className="ui-muted home-sec__empty" data-testid="floor-only-line">
            <Plural
              value={hidden}
              one="# floor-only remark · text not shown"
              other="# floor-only remarks · text not shown"
            />
          </p>
        ) : null}
      </section>
      <RepeatedRemarks figures={figures} now={now} />
    </>
  );
}

/** The machines with three remarks in 14 days, each a link to the work order the manager may make. */
function RepeatedRemarks({
  figures,
  now,
}: {
  figures: readonly FloorRemarkSite[] | null;
  now: number;
}) {
  const { t } = useLingui();
  const actor = useActor();
  const repeats = useRemarkRepeats(figures, now);
  const requests = useLive("request");
  const assets = useLive("asset");
  const byId = new Map(assets.map((a) => [a.entity_id, a]));
  const shown = repeats.filter((r) => {
    const asset = byId.get(r.machine_id);
    return asset !== undefined && mayCreateWorkOrderAt(actor, fieldString(asset, "site_id"));
  });
  if (shown.length === 0) return null;
  return (
    <section
      className="home-sec"
      aria-labelledby="home-repeats-title"
      data-testid="home-remark-repeats"
    >
      <div className="home-sec__head">
        <h2 id="home-repeats-title" className="home-sec__title">
          <Trans>Repeated remarks</Trans>
        </h2>
        <span className="ui-mono home-sec__count">{shown.length}</span>
      </div>
      <ul className="home-list">
        {shown.slice(0, REPEAT_ROWS).map((r) => {
          const asset = byId.get(r.machine_id);
          const count = r.count;
          return (
            <li key={r.machine_id} className="home-row" data-testid="remark-repeat-row">
              <Link
                to={repeatWorkOrderPath(r, requests, actor, asset !== undefined)}
                className="home-row__link"
                data-count={count}
              >
                <span className="home-row__line">
                  <span className="home-row__title">
                    {fieldString(asset, "name") ?? r.machine_id}
                  </span>
                  <span className="home-row__end home-row__cta">{t`Make a work order`}</span>
                </span>
                <span className="home-row__meta">
                  <Plural value={count} one="# remark in 14 days" other="# remarks in 14 days" />
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The machine page's note (contracts §169.4): «3 remarks in 14 days — make a work order», for a
 * technician, manager or administrator who may make one at the machine's site; nothing otherwise.
 */
export function RemarkRepeatNote({ assetId, siteId }: { assetId: string; siteId: string }) {
  const now = useNow();
  const actor = useActor();
  const figures = useFloorRemarkFigures();
  const repeat = useRemarkRepeats(figures, now).find((r) => r.machine_id === assetId);
  const requests = useLive("request");
  if (!repeat || !mayCreateWorkOrderAt(actor, siteId)) return null;
  const count = repeat.count;
  return (
    <p className="asset__repeat" data-testid="asset-remark-repeat" data-count={count}>
      <Link to={repeatWorkOrderPath(repeat, requests, actor, true)}>
        <Plural
          value={count}
          one="# remark in 14 days — make a work order"
          other="# remarks in 14 days — make a work order"
        />
      </Link>
    </p>
  );
}
