// Settings → Storerooms → **Import limits** (plan 6.1 П3; contracts §109.6): `part-storeroom-limits.csv`
// of Settings → Export, or a sheet of one's own, read into the parts' own limits in a storeroom
// (`part_storeroom_limits`) by `planRoomLimitsImport` — a preview with New / Update / Unchanged /
// Problem per row, then the writes in chunks through `writeMany` (`useImportRunner`).

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useMemo, useState } from "react";
import {
  ActionCountsLine,
  ColumnMapping,
  CsvSource,
  ImportFailed,
  ImportProgress,
  useImportRunner,
} from "../../components/CsvImport.tsx";
import { useAssetData } from "../../lib/assets.tsx";
import { countActions } from "../../lib/import-upsert.ts";
import { usePartData } from "../../lib/parts.tsx";
import {
  autoMapRoomLimitsColumns,
  planRoomLimitsImport,
  ROOM_LIMITS_IMPORT_FIELDS,
  ROOM_LIMITS_PLACEHOLDER,
  type RoomLimitsImportField,
  type RoomLimitsRowProblem,
} from "../../lib/room-limits-import.ts";
import { mayKeepStorerooms } from "../../lib/storerooms.ts";
import { useSync } from "../../sync/context.tsx";
import { useActor } from "../../sync/replica.ts";
import { AdminTable } from "./shared.tsx";

export function RoomLimitsImport({
  siteName,
  onDone,
}: {
  siteName: (siteId: string | null) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const data = usePartData();
  const sites = useAssetData().sites;
  const runner = useImportRunner();
  const [rows, setRows] = useState<string[][] | null>(null);
  const [mapping, setMapping] = useState<Array<RoomLimitsImportField | null>>([]);
  const fieldLabels: Record<RoomLimitsImportField, string> = {
    part_code: t`Part code`,
    part: t`Part`,
    site: t`Site`,
    storeroom: t`Storeroom`,
    min_qty: t`Minimum`,
    max_qty: t`Maximum`,
  };
  const plan = useMemo(
    () =>
      rows
        ? planRoomLimitsImport(rows, mapping, {
            parts: data.allParts,
            storerooms: data.allStorerooms,
            limits: data.roomLimits,
            sites,
            mayWrite: (s) => mayKeepStorerooms(actor, s),
          })
        : [],
    [rows, mapping, data, sites, actor],
  );
  const counts = countActions(plan);
  const problemText = (p: RoomLimitsRowProblem): string => {
    switch (p.kind) {
      case "part_missing":
        return t`The part code is empty.`;
      case "part_not_found": {
        const value = p.value;
        return t`No part with the code “${value}”.`;
      }
      case "part_ambiguous": {
        const value = p.value;
        return t`Several sites have a part “${value}”: name the site.`;
      }
      case "unknown_site": {
        const value = p.value;
        return t`No site called “${value}”.`;
      }
      case "site_missing":
        return t`The part is shared by all sites: name the site of the storeroom.`;
      case "out_of_scope":
        return t`This part does not belong to that site.`;
      case "storeroom_missing":
        return t`The storeroom is empty.`;
      case "storeroom_not_found": {
        const value = p.value;
        return t`No storeroom “${value}” at that site.`;
      }
      case "not_allowed":
        return t`You may not change limits there.`;
      case "invalid": {
        const field = fieldLabels[p.field];
        return t`${field} does not fit.`;
      }
      case "not_whole": {
        const field = fieldLabels[p.field];
        const unit = p.unit;
        return t`${field} must be a whole number of ${unit}.`;
      }
      case "max_below_min":
        return t`The maximum is below the minimum.`;
      case "no_limits":
        return t`Neither a minimum nor a maximum.`;
      case "duplicate_row": {
        const list = p.rows.join(", ");
        return t`The same part and storeroom are in rows ${list}.`;
      }
    }
  };
  const rowsToWrite = plan.filter((p) => p.writes.length > 0).length;
  function start(): void {
    const node = sync.node;
    if (!node) return;
    const writes = plan.flatMap((p) =>
      p.writes.map((w) => ({
        entity: "part_storeroom_limits",
        entity_id: w.entity_id ?? node.node.newId(),
        kind: w.kind,
        payload: w.payload,
      })),
    );
    void runner.run(writes);
  }
  const state = runner.state;
  return (
    <section
      className="settings__panel"
      aria-label={t`Import limits`}
      data-testid="room-limits-import-panel"
    >
      <h2 className="settings__subtitle">
        <Trans>Import limits</Trans>
      </h2>
      <p className="ui-muted">
        <Trans>
          One row per part and storeroom: the part by its code, the storeroom by its code or name. A
          row for limits that exist updates them (only the cells that are filled in); any other row
          adds them. An empty cell keeps what is stored.
        </Trans>
      </p>
      {rows === null ? (
        <CsvSource
          sheetHint={["limit", "límite", "storeroom", "almacén", "min"]}
          placeholder={ROOM_LIMITS_PLACEHOLDER}
          onRows={(r) => {
            setRows(r);
            setMapping(autoMapRoomLimitsColumns(r[0] ?? []));
          }}
        />
      ) : (
        <>
          <ColumnMapping
            header={rows[0] ?? []}
            sample={rows[1]}
            mapping={mapping}
            fields={ROOM_LIMITS_IMPORT_FIELDS.map((f) => ({ value: f, label: fieldLabels[f] }))}
            onChange={setMapping}
          />
          <ActionCountsLine counts={counts} />
          <AdminTable
            caption={t`Preview`}
            empty={t`No rows.`}
            rows={plan}
            rowKey={(p) => String(p.row)}
            columns={[
              { key: "row", header: t`Row`, mono: true, render: (p) => p.row },
              { key: "part", header: t`Part`, mono: true, render: (p) => p.part_code || "—" },
              { key: "site", header: t`Site`, render: (p) => siteName(p.site_id) },
              { key: "room", header: t`Storeroom`, render: (p) => p.storeroom || "—" },
              {
                key: "action",
                header: t`Action`,
                render: (p) =>
                  p.action === "problem"
                    ? p.problems.map(problemText).join(" ")
                    : p.action === "new"
                      ? t`New`
                      : p.action === "update"
                        ? t`Update`
                        : t`Unchanged`,
              },
            ]}
          />
          {state.phase === "writing" ? (
            <ImportProgress done={state.done} total={state.total} />
          ) : null}
          {state.phase === "failed" ? (
            <ImportFailed done={state.done} total={state.total} error={state.error} />
          ) : null}
          {state.phase === "offline" ? (
            <p className="asset__error" role="alert">
              <Trans>The server cannot be reached: an import needs a connection.</Trans>
            </p>
          ) : null}
          {state.phase === "written" ? (
            <p role="status" data-testid="room-limits-import-done">
              <Plural value={state.total} one="# change written." other="# changes written." />
            </p>
          ) : null}
        </>
      )}
      <div className="settings__form-actions">
        {rows !== null && state.phase !== "written" ? (
          <Button
            variant="primary"
            disabled={rowsToWrite === 0 || state.phase === "writing" || state.phase === "checking"}
            data-testid="room-limits-import-run"
            onClick={start}
          >
            <Plural value={rowsToWrite} one="Import # row" other="Import # rows" />
          </Button>
        ) : null}
        <Button onClick={onDone}>{state.phase === "written" ? t`Done` : t`Cancel`}</Button>
      </div>
    </section>
  );
}
