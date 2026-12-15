// The landing after scanning a line or area label (contracts §39): `/locations/:id?from=scan`
// places this at the top of the location page — the machines here with their lamps (down when a
// stop is ongoing, else the asset's status), **Report a problem here** (a request with
// `location_id` and no asset, for when the machine is unknown), and for technicians and up the
// place's open work orders and requests. Everything reads the replica: operators read locations,
// so this works offline for everyone.

import "./scan-landing.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { readsLikeTechnician } from "@lkup/schema";
import { Lamp, NavIcon } from "@lkup/ui";
import { Link } from "react-router";
import type { AssetRow, LocationRow } from "../lib/asset-tree.ts";
import { assetStatusTone, useAssetLabels } from "../lib/assets.tsx";
import { ongoing } from "../lib/downtime.ts";
import { useDowntimeEvents } from "../lib/downtime-hooks.ts";
import { openRequestsAt } from "../lib/open-reports.ts";
import {
  compareWorkOrders,
  isOpenWork,
  priorityOf,
  statusOf,
  usePersonNames,
  useWoLabels,
  WoStatusBadge,
} from "../lib/work-orders.tsx";
import { fieldString, useLive, useRoleAt } from "../sync/replica.ts";
import { AlreadyReported } from "./OpenReports.tsx";

export function LocationLanding({ location, here }: { location: LocationRow; here: AssetRow[] }) {
  const { t } = useLingui();
  const role = useRoleAt(location.site_id);
  const labels = useAssetLabels();
  const events = useDowntimeEvents();
  const workOrders = useLive("work_order");
  const requests = useLive("request");
  const names = usePersonNames();
  const woLabels = useWoLabels();
  const ids = new Set(here.map((a) => a.id));
  // Contracts §68: what is open here is read by technicians and up and viewers of the site.
  const technician = readsLikeTechnician(role);
  const open = workOrders
    .filter((wo) => {
      const assetId = fieldString(wo, "asset_id");
      return assetId !== null && ids.has(assetId) && isOpenWork(statusOf(wo));
    })
    .sort(compareWorkOrders);
  const openRequests = openRequestsAt(requests, location.id, ids);
  return (
    <section
      className="scan-landing"
      aria-labelledby="location-landing-title"
      data-testid="scan-landing"
      data-role={role ?? "unknown"}
    >
      <h2 id="location-landing-title" className="scan-landing__title ui-label">
        {t`Scanned`}
      </h2>
      <nav
        className="home-actions scan-landing__actions"
        data-count={1}
        aria-label={t`Quick actions`}
        data-testid="landing-actions"
      >
        <Link
          to={`/requests/new?location=${location.id}`}
          className="home-tile home-tile--go"
          data-testid="landing-report-here"
        >
          <NavIcon name="report" />
          <span className="home-tile__label">{t`Report a problem here`}</span>
        </Link>
      </nav>
      <section
        className="home-sec scan-landing__sec"
        aria-labelledby="landing-machines-title"
        data-testid="landing-machines"
      >
        <div className="home-sec__head">
          <h3 id="landing-machines-title" className="home-sec__title">
            <Trans>Machines here</Trans>
          </h3>
          <span className="ui-mono home-sec__count">{here.length}</span>
        </div>
        {here.length === 0 ? (
          <p className="ui-muted home-sec__empty">
            <Trans>No machine is placed here yet.</Trans>
          </p>
        ) : (
          <ul className="home-list">
            {here.map((a) => {
              const down = ongoing(events, a.id).length > 0;
              const tone = down ? "stop" : assetStatusTone(a.status);
              const word = down
                ? labels.status.down
                : (labels.status[a.status as keyof typeof labels.status] ?? a.status);
              return (
                <li key={a.id} className="home-row" data-testid="landing-machine" data-down={down}>
                  <Link to={`/assets/${a.id}?from=scan`} className="home-row__link">
                    <span className="home-row__line">
                      {a.code ? <span className="ui-mono home-row__number">{a.code}</span> : null}
                      <span className="home-row__title">{a.name}</span>
                    </span>
                    <span className="home-row__meta">
                      <Lamp
                        state={tone === "neutral" ? "run" : tone}
                        lit={tone !== "neutral"}
                        label={word}
                      />
                      <span>{word}</span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {technician && open.length > 0 ? (
        <section
          className="home-sec scan-landing__sec"
          aria-labelledby="landing-open-wo-title"
          data-testid="landing-open-wo"
        >
          <div className="home-sec__head">
            <h3 id="landing-open-wo-title" className="home-sec__title">
              <Trans>Open work orders here</Trans>
            </h3>
            <span className="ui-mono home-sec__count">{open.length}</span>
          </div>
          <ul className="home-list">
            {open.map((wo) => {
              const assignee = fieldString(wo, "assignee_id");
              const priority = priorityOf(wo);
              const number = fieldString(wo, "number");
              return (
                <li key={wo.entity_id} className="home-row" data-testid="landing-wo">
                  <Link to={`/work-orders/${wo.entity_id}`} className="home-row__link">
                    <span className="home-row__line">
                      {number ? <span className="ui-mono home-row__number">{number}</span> : null}
                      <span className="home-row__title">{fieldString(wo, "title") ?? ""}</span>
                      <span className="wo-priority home-row__end" data-priority={priority}>
                        {woLabels.priority[priority]}
                      </span>
                    </span>
                    <span className="home-row__meta">
                      <WoStatusBadge status={statusOf(wo)} />
                      <span>{assignee ? (names.get(assignee) ?? assignee) : t`Unassigned`}</span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {technician ? (
        <AlreadyReported
          requests={openRequests}
          title={t`Open requests here`}
          testId="landing-open-requests"
        />
      ) : null}
    </section>
  );
}
