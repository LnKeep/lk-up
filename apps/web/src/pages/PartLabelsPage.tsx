// `/parts/labels?ids=<id,id,…>` (plan 4.3 item 1 for parts, 5.8; contracts §35): part labels to
// print — the QR, the code large in mono, the bin large on the right, the name (two lines at
// most), the site small. The two paper formats of the asset labels (§21): Letter 3 × 10 (Avery
// 5160) and 50 × 25 mm (one per page). Without `ids` every live part is printed. Print / Save as
// PDF calls `window.print()`; the print CSS of assets.css hides the shell.

import "./assets.css";
import "./parts.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, EmptyState, PageHeader } from "@lkup/ui";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { PartQrImage } from "../components/PartQr.tsx";
import { useAssetData, useInstanceId } from "../lib/assets.tsx";
import { type PartData, type PartRow, PartsGate, usePartData } from "../lib/parts.tsx";
import { useSync } from "../sync/context.tsx";
import { codeLength, type LabelFormat, sheetsOf } from "./AssetLabelsPage.tsx";

function pickParts(data: PartData, ids: string | null): { parts: PartRow[]; missing: number } {
  if (ids === null || ids.trim() === "") return { parts: data.parts, missing: 0 };
  const wanted = [
    ...new Set(
      ids
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const parts = wanted
    .map((id) => data.partById.get(id))
    .filter((p): p is PartRow => p !== undefined);
  return { parts, missing: wanted.length - parts.length };
}

export function PartLabelsPage() {
  return (
    <PartsGate>
      <PartLabelsScreen />
    </PartsGate>
  );
}

function PartLabelsScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const [params] = useSearchParams();
  const data = usePartData();
  const assets = useAssetData();
  const instanceId = useInstanceId();
  const [format, setFormat] = useState<LabelFormat>("letter");
  const { parts, missing } = useMemo(() => pickParts(data, params.get("ids")), [data, params]);
  const sheets = sheetsOf(parts, format);

  if (!sync.ready) {
    return <OpeningDatabase />;
  }

  const count = parts.length;
  const pages = sheets.length;
  return (
    <div className="lbl-print">
      <div className="lbl-screen-only">
        <PageHeader
          title={t`Print part labels`}
          description={t`QR labels for the bins: the code, the bin and the name, so a phone opens the part in one scan.`}
        />
        {count === 0 ? (
          <EmptyState
            title={<Trans>No labels to print</Trans>}
            description={<Trans>Add parts first, or pick them from the parts list.</Trans>}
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
                  one="# of the chosen parts is not on this device and is left out."
                  other="# of the chosen parts are not on this device and are left out."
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
                {sheet.map((p) => (
                  <PartLabel
                    key={p.id}
                    part={p}
                    // an org-wide part's label names no site (contracts §76: every site's bin)
                    site={p.site_id ? (assets.siteById.get(p.site_id)?.name ?? "") : ""}
                    instanceId={instanceId}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function PartLabel({
  part,
  site,
  instanceId,
}: {
  part: PartRow;
  site: string;
  instanceId: string;
}) {
  const { t } = useLingui();
  return (
    <div className="ui-print-label lbl lbl--part" data-testid="label" data-part={part.id}>
      <PartQrImage id={part.id} instanceId={instanceId} className="lbl__qr" />
      <div className="lbl__text">
        <span className="ui-print-label__code lbl__code" data-len={codeLength(part.code)}>
          {part.code ?? "—"}
        </span>
        <span className="lbl__name">{part.name}</span>
        <span className="lbl__where">{site}</span>
      </div>
      {part.bin ? (
        <span
          className="lbl__bin"
          data-len={part.bin.length > 6 ? "l" : "s"}
          data-testid="label-bin"
        >
          <span className="lbl__bin-label">{t`Bin`}</span>
          {part.bin}
        </span>
      ) : null}
    </div>
  );
}
