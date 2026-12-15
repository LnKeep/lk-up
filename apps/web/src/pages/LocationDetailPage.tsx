// `/locations/:id` (plan 4.2; contracts §21): the child locations, the
// assets placed here (their own location or their machine's), and for managers Edit, Add a
// location inside and Add an asset here; Print labels for the assets here. Report a problem here
// for everyone (a request on the place, contracts §39); opened by a scan of a line or area label
// (`?from=scan`) the page starts with the landing (`LocationLanding`, its own file). Contracts
// §102.6: the floor plan with its pins (`FloorPlan.tsx`) after the assets here.

import "./assets.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { canWrite, roleAt, switchedOff } from "@lkup/schema";
import { EmptyState, PageHeader } from "@lkup/ui";
import { Link, useParams, useSearchParams } from "react-router";
import { CommentsSection } from "../components/CommentsSection.tsx";
import { DeleteAction } from "../components/DeleteAction.tsx";
import { DeletedRecord } from "../components/DeletedRecord.tsx";
import { DocumentsSection } from "../components/DocumentsSection.tsx";
import { FloorPlanSection } from "../components/FloorPlan.tsx";
import { LocationLanding } from "../components/LocationLanding.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import {
  type AssetRow,
  compareAssets,
  compareLocations,
  effectiveLocation,
  locationPath,
} from "../lib/asset-tree.ts";
import { useAssetData } from "../lib/assets.tsx";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useRecord } from "../sync/replica.ts";
import { AssetLine } from "./AssetsPage.tsx";
import { atLeast } from "./settings/shared.tsx";

export function LocationDetailPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const actor = useActor();
  const data = useAssetData();
  const location = data.locationById.get(id);
  // The live tree has no soft-deleted locations; the state still knows one (contracts §46).
  const state = useRecord("location", id);
  const [params] = useSearchParams();
  const fromScan = params.get("from") === "scan";
  // Contracts §182.2: Assets › the places above this one (the page itself is the title).
  useCrumbs(
    location
      ? [
          { label: t`Assets`, to: "/assets" },
          ...locationPath(location.id, data.locationById)
            .slice(0, -1)
            .map((p) => ({ label: p.name, to: `/locations/${p.id}` })),
        ]
      : null,
  );
  if (!location) {
    if (state?.fields.deleted_at != null) {
      return <DeletedRecord entity="location" record={state} />;
    }
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Location`} />
        <EmptyState
          title={<Trans>Location not found</Trans>}
          description={
            <Trans>It may belong to another site, or it has not reached this device yet.</Trans>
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
  // Contracts §68.2: by the role at the location's site; a viewer reports nothing (§68.1).
  // Contracts §118.6: …unless the person's custom role took `edit_assets` away.
  const manager =
    atLeast(actor ? roleAt(actor, location.site_id) : null, "manager") &&
    !(actor && switchedOff(actor, "edit_assets", location.site_id));
  const mayReport =
    actor !== null &&
    canWrite(actor, "request", "create", {
      site_id: location.site_id,
      reporter_id: actor.person_id,
    }).ok;
  const site = data.siteById.get(location.site_id);
  const children = data.locations
    .filter((l) => l.parent_id === location.id && l.id !== location.id)
    .sort(compareLocations);
  const here: AssetRow[] = data.assets
    .filter((a) => effectiveLocation(a, data.assetById) === location.id)
    .sort(compareAssets);
  const name = location.name;

  return (
    <div className="asset" data-testid="location">
      <PageHeader
        title={name}
        label={location.code ? <span className="ui-mono">{location.code}</span> : undefined}
        description={site?.name}
      />

      {fromScan ? <LocationLanding location={location} here={here} /> : null}

      <section className="wo__section" aria-labelledby="loc-children-title">
        <h2 id="loc-children-title" className="wo__section-title">
          <Trans>Locations inside</Trans>
        </h2>
        {children.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>None.</Trans>
          </p>
        ) : (
          <ul className="asset__children" data-testid="location-children">
            {children.map((c) => (
              <li key={c.id}>
                <Link to={`/locations/${c.id}`}>{c.name}</Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="wo__section" aria-labelledby="loc-assets-title">
        <h2 id="loc-assets-title" className="wo__section-title">
          <Trans>Assets here</Trans>
        </h2>
        {here.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>No assets here yet.</Trans>
          </p>
        ) : (
          <ul className="atree atree--flat" data-testid="location-assets">
            {here.map((a) => (
              <li key={a.id}>
                <AssetLine asset={a} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Contracts §102.6, §102.7: the floor plan with the assets' lamps. */}
      <FloorPlanSection
        location={location}
        assets={data.assets}
        assetById={data.assetById}
        locationById={data.locationById}
      />

      <DocumentsSection entity="location" entityId={location.id} siteId={location.site_id} />

      <DeleteAction entity="location" id={location.id} />
      <CommentsSection entity="location" entityId={location.id} siteId={location.site_id} />

      <nav
        className="wo__actions asset__actions"
        aria-label={t`Location actions`}
        data-testid="location-actions"
      >
        <div className="wo__buttons">
          {mayReport ? (
            <Link
              to={`/requests/new?location=${location.id}`}
              className={manager ? "ui-btn ui-btn--secondary" : "ui-btn ui-btn--primary"}
            >
              {t`Report a problem here`}
            </Link>
          ) : null}
          {manager ? (
            <>
              <Link to={`/assets/new?location=${location.id}`} className="ui-btn ui-btn--primary">
                {t`Add asset here`}
              </Link>
              <Link
                to={`/locations/new?parent=${location.id}`}
                className="ui-btn ui-btn--secondary"
              >
                {t`Add location inside`}
              </Link>
              <Link to={`/locations/${location.id}/edit`} className="ui-btn ui-btn--secondary">
                {t`Edit`}
              </Link>
            </>
          ) : null}
          {here.length > 0 ? (
            <Link
              to={`/assets/labels?ids=${here.map((a) => a.id).join(",")}`}
              className="ui-btn ui-btn--secondary"
            >
              {t`Print labels`}
            </Link>
          ) : null}
        </div>
      </nav>
    </div>
  );
}
