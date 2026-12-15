// The asset page's Value section (plan 6.1 П3; contracts §102.3): what the asset cost, when it was
// bought, how long it should last, its straight-line **Current value** today (in the site's zone)
// and the **Maintenance so far** — §40's totals of its work orders, any status, all time — with its
// share of the purchase cost. Technicians, viewers and up at the asset's site; operators see no
// money (as Time & cost, §40). Without the three facts: a line saying what to add (a manager gets
// the Edit link).

import { Trans, useLingui } from "@lingui/react/macro";
import { assetValue, readsLikeTechnician, roleAtLeast, switchedOff } from "@lkup/schema";
import { useMemo } from "react";
import { Link } from "react-router";
import type { AssetRow } from "../lib/asset-tree.ts";
import { maintenanceByAsset, maintenanceOf, shareOfCost } from "../lib/asset-value.ts";
import { useNow } from "../lib/downtime-hooks.ts";
import { formatCost } from "../lib/parts.tsx";
import { dateInZone } from "../lib/wo-form.ts";
import { fieldString, useActor, useLive, useReplica, useRoleAt } from "../sync/replica.ts";

export function AssetValueSection({ asset }: { asset: AssetRow }) {
  const role = useRoleAt(asset.site_id);
  const actor = useActor();
  if (!readsLikeTechnician(role)) return null;
  // Contracts §118.6: the purchase columns are the asset's own (`edit_assets`).
  const manager =
    roleAtLeast(role, "manager") && !(actor && switchedOff(actor, "edit_assets", asset.site_id));
  return <AssetValueBody asset={asset} manager={manager} />;
}

function AssetValueBody({ asset, manager }: { asset: AssetRow; manager: boolean }) {
  const { t, i18n } = useLingui();
  const sites = useLive("site");
  const orgs = useLive("org");
  const site = sites.find((s) => s.entity_id === asset.site_id);
  const currency = fieldString(site, "currency") ?? fieldString(orgs[0], "currency");
  const zone = fieldString(site, "timezone") ?? "UTC";
  const now = useNow(60_000);
  const today = dateInZone(now, zone);
  const money = (n: number) => formatCost(n, i18n.locale, currency);

  const workOrders = useLive("work_order");
  const labor = useReplica("labor_entry");
  const costs = useReplica("additional_cost");
  const movements = useReplica("inventory_movement");
  const spent = useMemo(() => {
    const own = workOrders.filter((w) => w.fields.asset_id === asset.id);
    return maintenanceOf(maintenanceByAsset(own, labor, movements, costs), asset.id);
  }, [workOrders, labor, costs, movements, asset.id]);
  const labour = money(spent.labor_cost);
  const parts = money(spent.parts_cost);
  const other = money(spent.other_cost);

  const value = assetValue(asset, today);
  const used = value?.months ?? 0;
  const life = asset.expected_life_months;
  const years = typeof life === "number" ? life / 12 : 0;
  const lifeText =
    typeof life === "number"
      ? Number.isInteger(years) && years >= 1
        ? t`${years} years (${life} months)`
        : t`${life} months`
      : null;
  const share =
    typeof asset.purchase_cost === "number" ? shareOfCost(spent.total, asset.purchase_cost) : null;
  const facts = asset.purchase_cost != null || asset.purchase_date != null || life != null;

  return (
    <section
      className="wo__section asset-value"
      aria-labelledby="asset-value-title"
      data-testid="asset-value"
    >
      <h2 id="asset-value-title" className="wo__section-title">
        <Trans>Value</Trans>
      </h2>
      {facts ? (
        <dl className="wo__facts asset__facts">
          {typeof asset.purchase_cost === "number" ? (
            <>
              <dt>{t`Purchase cost`}</dt>
              <dd className="ui-mono" data-testid="asset-value-cost">
                {money(asset.purchase_cost)}
              </dd>
            </>
          ) : null}
          {asset.purchase_date ? (
            <>
              <dt>{t`Purchased`}</dt>
              <dd className="ui-mono">{asset.purchase_date}</dd>
            </>
          ) : null}
          {lifeText ? (
            <>
              <dt>{t`Expected life`}</dt>
              <dd>{lifeText}</dd>
            </>
          ) : null}
          {value ? (
            <>
              <dt>{t`Current value`}</dt>
              <dd data-testid="asset-current-value">
                <strong className="ui-mono">{money(value.value)}</strong>
                {value.fully_used ? (
                  <span className="ui-muted asset-value__note"> {t`Fully used`}</span>
                ) : value.not_yet ? (
                  <span className="ui-muted asset-value__note"> {t`Not purchased yet`}</span>
                ) : (
                  <span className="ui-muted asset-value__note">
                    {" "}
                    {t`${used} of ${life} months used`}
                  </span>
                )}
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {value ? null : (
        <p className="ui-muted wo__desc" data-testid="asset-value-missing">
          <Trans>Add the purchase cost, date and expected life to see the current value.</Trans>{" "}
          {manager ? <Link to={`/assets/${asset.id}/edit`}>{t`Edit`}</Link> : null}
        </p>
      )}
      <dl className="wo__facts asset__facts">
        <dt>{t`Maintenance so far`}</dt>
        <dd data-testid="asset-maintenance">
          <strong className="ui-mono">{money(spent.total)}</strong>
          {spent.incomplete ? (
            <span className="ui-muted asset-value__note"> {t`incomplete`}</span>
          ) : null}
          {share !== null && spent.total > 0 ? (
            <span className="ui-muted asset-value__note"> {t`${share}% of the purchase cost`}</span>
          ) : null}
          <span className="ui-muted asset-value__breakdown">
            {t`Labour ${labour} · Parts ${parts} · Other ${other}`}
          </span>
        </dd>
      </dl>
    </section>
  );
}
