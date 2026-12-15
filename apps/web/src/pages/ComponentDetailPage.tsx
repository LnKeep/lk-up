// `/components/:id` (contracts §37): one long page for a component instance — serial, name,
// status badge; the facts (part, manufacturer, model, site, where it is now and since when, the
// note); its own history, the positions it has been in, newest first (when, installed or removed,
// the position, the work order, who); Edit for managers. Everything from the replica, offline too.
// Contracts §164: technicians and up send a unit that is not installed for repair and bring it back
// in stock; the History button reads the server's change log (§117).

import "./components.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { EmptyState, PageHeader } from "@lkup/ui";
import { useMemo } from "react";
import { Link, useParams } from "react-router";
import { ComponentRepair } from "../components/ComponentRepair.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { RecordHistoryButton } from "../components/RecordHistory.tsx";
import { useAssetData } from "../lib/assets.tsx";
import { type ComponentRow, componentHistory, mayEditComponent } from "../lib/components.ts";
import {
  ComponentStatusBadge,
  useComponentLabels,
  useComponents,
  useInstallations,
} from "../lib/components.tsx";
import { usePersonNames } from "../lib/work-orders.tsx";
import { assetChain } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { formatDateTime } from "./settings/shared.tsx";

export function ComponentDetailPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const components = useComponents();
  const component = components.find((c) => c.id === id && !c.deleted);
  if (!component) {
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Component`} />
        <EmptyState
          title={<Trans>Component not found</Trans>}
          description={
            <Trans>
              It may belong to another site, or it has not reached this device yet. Sync and try
              again.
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
  return <ComponentScreen component={component} />;
}

function ComponentScreen({ component }: { component: ComponentRow }) {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const data = useAssetData();
  const installations = useInstallations();
  const labels = useComponentLabels();
  const people = usePersonNames();
  const workOrders = useLive("work_order");
  const parts = useLive("part");
  const history = useMemo(
    () => componentHistory(installations, component.id),
    [installations, component.id],
  );
  const site = data.siteById.get(component.site_id);
  const position = component.position_id ? data.assetById.get(component.position_id) : undefined;
  // Contracts §182.2: Assets › where it stands (its position's chain, then the position).
  useCrumbs(position ? assetChain(position, data.assetById, data.locationById, t`Assets`) : null);
  const part = component.part_id ? parts.find((p) => p.entity_id === component.part_id) : undefined;
  const partLabel = part
    ? [fieldString(part, "code"), fieldString(part, "name")].filter(Boolean).join(" · ")
    : null;
  const woNumber = (id: string) => {
    const wo = workOrders.find((w) => w.entity_id === id);
    return (wo && fieldString(wo, "number")) ?? t`Work order`;
  };
  const mayEdit = mayEditComponent(actor, component);

  return (
    <div className="cmp-page" data-testid="component">
      <PageHeader
        title={component.name}
        label={
          <span className="ui-mono asset__code" data-testid="component-serial">
            {component.serial}
          </span>
        }
        actions={
          <>
            <ComponentStatusBadge status={component.status} testId="component-status" />
            {/* Contracts §164.4: the unit's history, from the server's change log. */}
            <RecordHistoryButton entity="component_instance" id={component.id} />
          </>
        }
      />

      <dl className="wo__facts asset__facts">
        <dt>{t`Serial number`}</dt>
        <dd className="ui-mono">{component.serial}</dd>
        <dt>{t`Status`}</dt>
        <dd>{labels.status[component.status]}</dd>
        <dt>{t`Where it is`}</dt>
        <dd data-testid="component-position">
          {position ? (
            <>
              <Link to={`/assets/${position.id}`}>
                {position.code ? `${position.code} · ${position.name}` : position.name}
              </Link>
              {component.installed_at !== null ? (
                <span className="ui-muted">
                  {" · "}
                  <Trans>since {formatDateTime(component.installed_at, i18n.locale)}</Trans>
                </span>
              ) : null}
            </>
          ) : component.status === "spare" ? (
            <span className="ui-muted">{t`In stock, not installed`}</span>
          ) : component.status === "at_repair" ? (
            <span className="ui-muted">{t`At repair, not installed`}</span>
          ) : (
            <span className="ui-muted">{t`Not installed`}</span>
          )}
        </dd>
        <dt>{t`Part`}</dt>
        <dd>{partLabel ?? (component.part_id ? component.part_id : "—")}</dd>
        <dt>{t`Manufacturer`}</dt>
        <dd>{component.manufacturer ?? "—"}</dd>
        <dt>{t`Model`}</dt>
        <dd>{component.model ?? "—"}</dd>
        <dt>{t`Site`}</dt>
        <dd>{site?.name ?? "—"}</dd>
        {component.note ? (
          <>
            <dt>{t`Note`}</dt>
            <dd className="cmp-note" data-testid="component-note">
              {component.note}
            </dd>
          </>
        ) : null}
      </dl>

      <ComponentRepair component={component} />

      <section className="wo__section cmp" aria-labelledby="component-history-title">
        <h2 id="component-history-title" className="wo__section-title">
          <Trans>History</Trans>
        </h2>
        {history.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>This component has not been installed anywhere yet.</Trans>
          </p>
        ) : (
          <ol className="cmp-list" data-testid="component-history">
            {history.map((r) => {
              const where = data.assetById.get(r.position_id);
              return (
                <li key={r.id} className="cmp-list__item" data-action={r.action}>
                  <span className="cmp-list__when">{formatDateTime(r.at, i18n.locale)}</span>
                  <span className="cmp-list__action">{labels.action[r.action]}</span>
                  <Link to={`/assets/${r.position_id}`} className="cmp-list__position">
                    {where
                      ? where.code
                        ? `${where.code} · ${where.name}`
                        : where.name
                      : t`Position`}
                  </Link>
                  {r.work_order_id ? (
                    <Link to={`/work-orders/${r.work_order_id}`} className="cmp-list__wo ui-mono">
                      {woNumber(r.work_order_id)}
                    </Link>
                  ) : null}
                  <span className="cmp-list__by ui-muted">{people.get(r.by) ?? ""}</span>
                  {r.note ? <span className="cmp-list__note">{r.note}</span> : null}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {mayEdit ? (
        <nav className="wo__actions asset__actions" aria-label={t`Component actions`}>
          <div className="wo__buttons">
            <Link to={`/components/${component.id}/edit`} className="ui-btn ui-btn--secondary">
              {t`Edit`}
            </Link>
          </div>
        </nav>
      ) : null}
    </div>
  );
}
