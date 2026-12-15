// `/features` (contracts §73.4; parity C 7–8 "honest promises"): what LineKeeper Up does today and
// what is planned, one table per area, from `docs/feature-status.json` (generated into the bundle;
// `docs/FEATURE_STATUS.md` is the same list). Every planned feature names its release. Content in
// English only (the owner's rule); the page's own words through lingui. No sign-in needed.

import { Trans, useLingui } from "@lingui/react/macro";
import { DataTable, NavIcon, PageHeader, StatusBadge, type StatusTone } from "@lkup/ui";
import { Link } from "react-router";
import { FEATURE_STATUS, type FeatureRow } from "../lib/whats-new.ts";

const TONE: Record<FeatureRow["status"], StatusTone> = {
  available: "run",
  planned: "warn",
  not_planned: "neutral",
};

export function FeatureStatusPage() {
  const { t } = useLingui();
  return (
    <>
      <PageHeader
        title={t`Feature status`}
        description={t`What LineKeeper Up does today and what is planned, by area. A planned feature always names its release.`}
      />
      <p className="feature-status__promise" lang="en" data-testid="feature-promise">
        {FEATURE_STATUS.promise}
      </p>
      {FEATURE_STATUS.areas.map(({ area, features }) => (
        <section key={area} className="feature-status__area" aria-label={area}>
          <h2 className="feature-status__title" lang="en">
            {area}
          </h2>
          <DataTable<FeatureRow>
            caption={area}
            rowKey={(f) => f.feature}
            rows={features}
            columns={[
              {
                key: "feature",
                header: t`Feature`,
                render: (f) => <span lang="en">{f.feature}</span>,
              },
              {
                key: "status",
                header: t`Status`,
                render: (f) => (
                  <span lang="en" data-status={f.status}>
                    <StatusBadge tone={TONE[f.status]}>{f.label}</StatusBadge>
                    {f.note ? (
                      <span className="ui-muted feature-status__note">{f.note}</span>
                    ) : null}
                  </span>
                ),
              },
            ]}
          />
        </section>
      ))}
      <nav className="settings-links" aria-label={t`More about LineKeeper Up`}>
        <Link to="/whats-new">
          <NavIcon name="documents" />
          <span>
            <Trans>What's new</Trans>
          </span>
        </Link>
      </nav>
    </>
  );
}
