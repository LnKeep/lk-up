// Settings → Vendors → **Import prices** (plan 6.1 П3; contracts §101.5): `vendor-parts.csv` of
// Settings → Export, or a supplier's price list of one's own, read into offers (`vendor_part`) by
// `planVendorPartImport` — a preview with New / Update / Unchanged / Problem per row, then the writes
// in chunks through `writeMany` (`useImportRunner`), an unmarked preferred offer before the new one.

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
  autoMapVendorPartColumns,
  planVendorPartImport,
  VENDOR_PART_IMPORT_FIELDS,
  type VendorPartImportField,
  type VendorPartRowProblem,
} from "../../lib/vendor-part-import.ts";
import { mayWriteOffer, useVendorParts } from "../../lib/vendor-parts.ts";
import { useVendors } from "../../lib/vendors.ts";
import { useSync } from "../../sync/context.tsx";
import { useActor } from "../../sync/replica.ts";
import { AdminTable } from "./shared.tsx";

export function VendorPartImport({
  scopeName,
  onDone,
}: {
  scopeName: (siteId: string | null) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const vendors = useVendors();
  const offers = useVendorParts();
  const parts = usePartData().allParts;
  const sites = useAssetData().sites;
  const runner = useImportRunner();
  const [rows, setRows] = useState<string[][] | null>(null);
  const [mapping, setMapping] = useState<Array<VendorPartImportField | null>>([]);
  const fieldLabels: Record<VendorPartImportField, string> = {
    part_code: t`Part code`,
    part: t`Part`,
    vendor: t`Vendor`,
    site: t`Site`,
    vendor_part_no: t`Vendor's part number`,
    unit_price: t`Unit price`,
    lead_time_days: t`Lead time, days`,
    min_order_qty: t`Minimum order`,
    preferred: t`Preferred`,
    note: t`Note`,
  };
  const plan = useMemo(
    () =>
      rows
        ? planVendorPartImport(rows, mapping, {
            parts,
            vendors: vendors.all,
            offers,
            sites,
            mayWrite: (s) => mayWriteOffer(actor, s),
          })
        : [],
    [rows, mapping, parts, vendors.all, offers, sites, actor],
  );
  const counts = countActions(plan);
  const problemText = (p: VendorPartRowProblem): string => {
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
      case "vendor_missing":
        return t`The vendor is empty.`;
      case "vendor_not_found": {
        const value = p.value;
        return t`No vendor called “${value}” here. Add it first.`;
      }
      case "unknown_site": {
        const value = p.value;
        return t`No site called “${value}”.`;
      }
      case "out_of_scope":
        return t`This vendor or part does not belong to that site.`;
      case "not_allowed":
        return t`You may not change prices there.`;
      case "invalid": {
        const field = fieldLabels[p.field] ?? p.field;
        return t`${field} does not fit.`;
      }
      case "duplicate_offer": {
        const list = p.rows.join(", ");
        return t`The same offer is in rows ${list}.`;
      }
      case "two_preferred": {
        const list = p.rows.join(", ");
        return t`Rows ${list} each want to be the preferred offer of the part.`;
      }
    }
  };
  const rowsToWrite = plan.filter((p) => p.writes.length > 0).length;
  function start(): void {
    const node = sync.node;
    if (!node) return;
    const writes = plan.flatMap((p) =>
      p.writes.map((w) => ({
        entity: "vendor_part",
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
      aria-label={t`Import prices`}
      data-testid="vendor-part-import-panel"
    >
      <h2 className="settings__subtitle">
        <Trans>Import prices</Trans>
      </h2>
      <p className="ui-muted">
        <Trans>
          One row per part and vendor: the part by its code, the vendor by its name. A row for an
          offer that exists updates it (only the cells that are filled in); any other row adds one.
          Vendors are not created here.
        </Trans>
      </p>
      {rows === null ? (
        <CsvSource
          sheetHint={["vendor part", "price", "precio"]}
          placeholder="part_code,part,vendor,site,vendor_part_no,unit_price,lead_time_days,min_order_qty,preferred,note"
          onRows={(r) => {
            setRows(r);
            setMapping(autoMapVendorPartColumns(r[0] ?? []));
          }}
        />
      ) : (
        <>
          <ColumnMapping
            header={rows[0] ?? []}
            sample={rows[1]}
            mapping={mapping}
            fields={VENDOR_PART_IMPORT_FIELDS.map((f) => ({ value: f, label: fieldLabels[f] }))}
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
              { key: "vendor", header: t`Vendor`, render: (p) => p.vendor || "—" },
              { key: "scope", header: t`Scope`, render: (p) => scopeName(p.site_id) },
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
            <p role="status" data-testid="vendor-part-import-done">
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
            data-testid="vendor-part-import-run"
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
