// `/locations/labels?ids=<id,id,…>` (contracts §39, §21): line and area labels to print — the QR
// `https://qr.linekeeper.net/l/<id>?s=<instance>`, the location's code large (or its name when it
// has none), the path and the site small. The same two paper formats as the asset labels (Letter
// 3 × 10 Avery 5160, 50 × 25 mm thermal) and the same print CSS (assets.css). Manager and up, as
// the Locations view of `/assets` that leads here; without `ids` every live location is printed.

import "./assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, EmptyState, PageHeader } from "@lkup/ui";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { LocationQrImage } from "../components/LocationQr.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { compareLocations, formatPath, type LocationRow, locationPath } from "../lib/asset-tree.ts";
import { type AssetData, ManagerGate, useAssetData, useInstanceId } from "../lib/assets.tsx";
import { useSync } from "../sync/context.tsx";
import { codeLength, type LabelFormat, sheetsOf } from "./AssetLabelsPage.tsx";

function pickLocations(
  data: AssetData,
  ids: string | null,
): { locations: LocationRow[]; missing: number } {
  if (ids === null || ids.trim() === "") {
    const order = new Map(data.sites.map((s, i) => [s.id, i]));
    const locations = [...data.locations].sort(
      (a, b) => (order.get(a.site_id) ?? 0) - (order.get(b.site_id) ?? 0) || compareLocations(a, b),
    );
    return { locations, missing: 0 };
  }
  const wanted = [
    ...new Set(
      ids
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const locations = wanted
    .map((id) => data.locationById.get(id))
    .filter((l): l is LocationRow => l !== undefined);
  return { locations, missing: wanted.length - locations.length };
}

export function LocationLabelsPage() {
  return (
    <ManagerGate>
      <LocationLabels />
    </ManagerGate>
  );
}

function LocationLabels() {
  const { t } = useLingui();
  const sync = useSync();
  const [params] = useSearchParams();
  const data = useAssetData();
  const instanceId = useInstanceId();
  const [format, setFormat] = useState<LabelFormat>("letter");
  const { locations, missing } = useMemo(
    () => pickLocations(data, params.get("ids")),
    [data, params],
  );
  const sheets = sheetsOf(locations, format);

  if (!sync.ready) {
    return <OpeningDatabase />;
  }

  const count = locations.length;
  const pages = sheets.length;
  return (
    <div className="lbl-print" data-testid="location-labels">
      <div className="lbl-screen-only">
        <PageHeader
          title={t`Print location labels`}
          description={t`QR labels for lines and areas: a scan opens the place with its machines, and a problem can be reported there when the machine is unknown.`}
        />
        {count === 0 ? (
          <EmptyState
            title={<Trans>No labels to print</Trans>}
            description={<Trans>Add locations first, or pick them in the Locations view.</Trans>}
          />
        ) : (
          <div className="lbl-controls">
            <fieldset className="wo-list__modes" data-testid="label-format">
              <legend className="ui-visually-hidden">{t`Label format`}</legend>
              <button
                type="button"
                className="wo-list__mode"
                aria-pressed={format === "letter"}
                onClick={() => setFormat("letter")}
              >
                <Trans>Letter 3 × 10 (Avery 5160)</Trans>
              </button>
              <button
                type="button"
                className="wo-list__mode"
                aria-pressed={format === "50x25"}
                onClick={() => setFormat("50x25")}
              >
                <Trans>50 × 25 mm (thermal)</Trans>
              </button>
            </fieldset>
            <p className="lbl-summary" data-testid="label-summary">
              <Plural value={count} one="# label" other="# labels" />
              {" · "}
              {format === "letter" ? (
                <Plural value={pages} one="# Letter sheet" other="# Letter sheets" />
              ) : (
                <Trans>one per page</Trans>
              )}
              {". "}
              <span className="ui-muted">
                <Trans>Print at 100% (actual size), without headers and footers.</Trans>
              </span>
            </p>
            {missing > 0 ? (
              <p className="ui-muted">
                <Plural
                  value={missing}
                  one="# of the chosen locations is not on this device and is left out."
                  other="# of the chosen locations are not on this device and are left out."
                />
              </p>
            ) : null}
            {instanceId ? (
              <Button variant="primary" onClick={() => window.print()}>
                <Trans>Print / Save as PDF</Trans>
              </Button>
            ) : (
              <p className="ui-muted" aria-live="polite">
                <Trans>
                  The QR codes need this server's identity. Connect to the server once, then come
                  back.
                </Trans>
              </p>
            )}
          </div>
        )}
      </div>
      {count > 0 && instanceId ? (
        <div className="lbl-preview" data-format={format}>
          {sheets.map((sheet) => (
            <div
              key={sheet[0]?.id}
              className={`lbl-sheet lbl-sheet--${format}`}
              data-testid="label-sheet"
            >
              <div
                className={`ui-print-labels ${format === "letter" ? "ui-print-labels--avery-5160" : "ui-print-labels--50x25"}`}
              >
                {sheet.map((l) => (
                  <Label key={l.id} location={l} data={data} instanceId={instanceId} />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Label({
  location,
  data,
  instanceId,
}: {
  location: LocationRow;
  data: AssetData;
  instanceId: string;
}) {
  const site = data.siteById.get(location.site_id)?.name ?? "";
  const above = formatPath(locationPath(location.id, data.locationById).slice(0, -1));
  // The code large, or the name when there is none; the name below when the code is shown.
  const headline = location.code ?? location.name;
  return (
    <div className="ui-print-label lbl" data-testid="label" data-location={location.id}>
      <LocationQrImage id={location.id} instanceId={instanceId} className="lbl__qr" />
      <div className="lbl__text">
        <span
          className={`ui-print-label__code lbl__code ${location.code ? "" : "lbl__code--name"}`}
          data-len={codeLength(headline)}
        >
          {headline}
        </span>
        {location.code ? <span className="lbl__name">{location.name}</span> : null}
        <span className="lbl__where">{[site, above].filter(Boolean).join(" · ")}</span>
      </div>
    </div>
  );
}
