// `/assets/labels?ids=<id,id,…>` (plan 4.3 item 1, 5.8; contracts §21): asset labels to print —
// the QR, the code large in mono, the name (two lines at most), site and location small. Two
// formats: Letter sheets of 3 × 10 (Avery 5160, 2⅝″ × 1″) and 50 × 25 mm (one label per page,
// thermal printers). Without `ids` every live asset is printed; 150 assets make one document.
// Print / Save as PDF calls `window.print()`; the print CSS (assets.css) hides the shell.

import "./assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, EmptyState, PageHeader } from "@lkup/ui";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { AssetQrImage } from "../components/AssetQr.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { type AssetRow, compareAssets, formatPath, locationPath } from "../lib/asset-tree.ts";
import { type AssetData, useAssetData, useInstanceId } from "../lib/assets.tsx";
import { useSync } from "../sync/context.tsx";

export type LabelFormat = "letter" | "50x25";

/** Labels per Letter sheet (Avery 5160: 3 columns × 10 rows). */
export const LABELS_PER_SHEET = 30;

/** Splits labels into printed pages: 30 per Letter sheet, one per page for 50 × 25 mm. */
export function sheetsOf<T>(items: readonly T[], format: LabelFormat): T[][] {
  const size = format === "letter" ? LABELS_PER_SHEET : 1;
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function pickAssets(data: AssetData, ids: string | null): { assets: AssetRow[]; missing: number } {
  if (ids === null || ids.trim() === "") {
    const order = new Map(data.sites.map((s, i) => [s.id, i]));
    const assets = [...data.assets].sort(
      (a, b) => (order.get(a.site_id) ?? 0) - (order.get(b.site_id) ?? 0) || compareAssets(a, b),
    );
    return { assets, missing: 0 };
  }
  const wanted = [
    ...new Set(
      ids
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const assets = wanted
    .map((id) => data.assetById.get(id))
    .filter((a): a is AssetRow => a !== undefined);
  return { assets, missing: wanted.length - assets.length };
}

export function AssetLabelsPage() {
  const { t } = useLingui();
  const sync = useSync();
  const [params] = useSearchParams();
  const data = useAssetData();
  const instanceId = useInstanceId();
  const [format, setFormat] = useState<LabelFormat>("letter");
  const { assets, missing } = useMemo(() => pickAssets(data, params.get("ids")), [data, params]);
  const sheets = sheetsOf(assets, format);

  if (!sync.ready) {
    return <OpeningDatabase />;
  }

  const count = assets.length;
  const pages = sheets.length;
  return (
    <div className="lbl-print">
      <div className="lbl-screen-only">
        <PageHeader
          title={t`Print labels`}
          description={t`QR labels for the assets: stick one on each machine so a phone opens it in one scan.`}
        />
        {count === 0 ? (
          <EmptyState
            title={<Trans>No labels to print</Trans>}
            description={<Trans>Add assets first, or pick them from the asset list.</Trans>}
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
                  one="# of the chosen assets is not on this device and is left out."
                  other="# of the chosen assets are not on this device and are left out."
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
                {sheet.map((a) => (
                  <Label key={a.id} asset={a} data={data} instanceId={instanceId} />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Size bucket of a code on a label: short codes print large, long ones smaller (never cut). */
export function codeLength(code: string | null): "s" | "m" | "l" | "xl" {
  const n = code?.length ?? 1;
  return n <= 8 ? "s" : n <= 12 ? "m" : n <= 16 ? "l" : "xl";
}

function Label({
  asset,
  data,
  instanceId,
}: {
  asset: AssetRow;
  data: AssetData;
  instanceId: string;
}) {
  const site = data.siteById.get(asset.site_id)?.name ?? "";
  const where = formatPath(locationPath(asset.location_id, data.locationById));
  return (
    <div className="ui-print-label lbl" data-testid="label" data-asset={asset.id}>
      <AssetQrImage id={asset.id} instanceId={instanceId} className="lbl__qr" />
      <div className="lbl__text">
        <span className="ui-print-label__code lbl__code" data-len={codeLength(asset.code)}>
          {asset.code ?? "—"}
        </span>
        <span className="lbl__name">{asset.name}</span>
        <span className="lbl__where">{[site, where].filter(Boolean).join(" · ")}</span>
      </div>
    </div>
  );
}
