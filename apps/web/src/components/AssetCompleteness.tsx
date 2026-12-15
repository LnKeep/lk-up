// The small meter on the asset page (contracts §45 item 7): "Card 70 % complete" over the ten
// checks of `lib/asset-completeness.ts`, and for managers and up — who fill the card — the
// checks still missing ("Add: photo, serial"). Reads the asset's document links and PM
// schedules from the replica; the page only places it.

import { Trans, useLingui } from "@lingui/react/macro";
import { useMemo } from "react";
import { assetCompleteness, type CompletenessCheck } from "../lib/asset-completeness.ts";
import type { AssetRow } from "../lib/asset-tree.ts";
import { atLeast } from "../pages/settings/shared.tsx";
import { useLive, useRoleAt } from "../sync/replica.ts";

function useCheckLabels(): Record<CompletenessCheck, string> {
  const { t } = useLingui();
  return {
    code: t`code`,
    location: t`location`,
    category: t`category`,
    manufacturer: t`manufacturer`,
    model: t`model`,
    serial: t`serial number`,
    criticality: t`criticality`,
    photo: t`photo`,
    document: t`a document`,
    pm: t`a PM schedule`,
  };
}

export function AssetCompleteness({ asset }: { asset: AssetRow }) {
  // Contracts §68.2: the hint is for whoever may fill the card in — a manager of its site.
  const role = useRoleAt(asset.site_id);
  const labels = useCheckLabels();
  const links = useLive("document_link");
  const schedules = useLive("pm_schedule");
  const result = useMemo(
    () =>
      assetCompleteness(asset, {
        documentLinks: links.filter(
          (l) => l.fields.entity === "asset" && l.fields.entity_id === asset.id,
        ).length,
        pmSchedules: schedules.filter((s) => s.fields.asset_id === asset.id).length,
      }),
    [asset, links, schedules],
  );
  const missing = result.missing.map((check) => labels[check]).join(", ");
  return (
    <div
      className="asset__completeness"
      data-testid="asset-completeness"
      data-percent={result.percent}
    >
      {/* Decorative: the line below carries the number. */}
      <div className="asset__completeness-bar" aria-hidden="true">
        <span className="asset__completeness-fill" style={{ width: `${result.percent}%` }} />
      </div>
      <p className="asset__completeness-text">
        <span className="ui-mono">{result.percent} %</span> <Trans>of the card is filled in</Trans>
        {result.missing.length > 0 && atLeast(role, "manager") ? (
          <span className="ui-muted asset__completeness-missing" data-testid="asset-missing">
            {" · "}
            <Trans>Add: {missing}</Trans>
          </span>
        ) : null}
      </p>
    </div>
  );
}
