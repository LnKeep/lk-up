// `/settings/vendors` (plan 6.1 П2; contracts §84.1): who sold or services the plant's machines and
// supplies its parts. The list has the filter bar of every list (contracts §56, §70): search over
// the name, contact, phone and email; the site (a site shows its own and the org-wide vendors);
// sort, saved views, Export CSV, PDF, Excel and Print. Managers add, edit and import vendors — of
// one site (a manager there) or of the whole organization (a manager anywhere); technicians and
// viewers read; operators never receive vendors. Every change is one `vendor` op through the sync
// queue; an import runs in chunks through `writeMany` (`useImportRunner`). A deleted vendor stays in
// the replica, so the assets and parts that carry it keep its name.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, EmptyState, Field, PageHeader, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  ActionCountsLine,
  ColumnMapping,
  CsvSource,
  ImportFailed,
  ImportProgress,
  useImportRunner,
} from "../../components/CsvImport.tsx";
import { FilterBar } from "../../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../../components/list/hooks.ts";
import { ShowMore } from "../../components/list/ShowMore.tsx";
import { useAssetData } from "../../lib/assets.tsx";
import { countActions } from "../../lib/import-upsert.ts";
import { serializeListQuery } from "../../lib/list-query.ts";
import {
  filterVendors,
  sortVendors,
  useVendorListDef,
  VENDOR_LIST_SPEC,
  vendorDocStates,
  vendorListRows,
} from "../../lib/lists/vendors.tsx";
import { todayIn } from "../../lib/skills.ts";
import { useVendorDocuments } from "../../lib/vendor-docs.ts";
import {
  autoMapVendorColumns,
  planVendorImport,
  VENDOR_IMPORT_FIELDS,
  type VendorImportField,
  type VendorRowProblem,
} from "../../lib/vendor-import.ts";
import { useVendors, vendorScopes } from "../../lib/vendors.ts";
import { useSiteNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor, useLive, usePendingKeys, useReadsSomewhere } from "../../sync/replica.ts";
import { AdminTable, SyncStateBadge } from "./shared.tsx";
import { VendorForm } from "./VendorForm.tsx";
import { VendorPartImport } from "./VendorPartImport.tsx";

/** The scope select's value for the whole organization (a site id is a ULID, never this). */
export const ORG = "org";

export function VendorsPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const reads = useReadsSomewhere();
  if (actor === null) {
    return (
      <>
        <PageHeader title={t`Vendors`} />
        <p className="ui-muted settings__waiting" aria-live="polite">
          {sync.state.lastSyncAt === null ? (
            <Trans>Waiting for the first sync…</Trans>
          ) : (
            <Trans>You are not on any site yet.</Trans>
          )}
        </p>
      </>
    );
  }
  if (reads === false) {
    return (
      <>
        <PageHeader title={t`Vendors`} />
        <EmptyState
          title={<Trans>Technicians and up see the vendors</Trans>}
          description={<Trans>Ask a manager for a vendor's phone or email.</Trans>}
        />
      </>
    );
  }
  return <VendorsScreen />;
}

type Mode = { kind: "list" } | { kind: "new" } | { kind: "import" } | { kind: "prices" };

function VendorsScreen() {
  const { t } = useLingui();
  const actor = useActor();
  const data = useVendors();
  const assets = useAssetData().assets;
  const parts = useLive("part");
  const siteNames = useSiteNames();
  const pending = usePendingKeys();
  const scopes = vendorScopes(actor);
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const { query, setQuery } = useListQuery(VENDOR_LIST_SPEC);
  const sites = useMemo(
    () => [...siteNames.entries()].sort((a, b) => a[1].localeCompare(b[1])),
    [siteNames],
  );
  const partRows = useMemo(
    () =>
      parts.map((p) => ({
        vendor_id: typeof p.fields.vendor_id === "string" ? p.fields.vendor_id : null,
      })),
    [parts],
  );
  // Contracts §110.6: the Documents filter reads the deciding documents on the device's date.
  const documents = useVendorDocuments();
  const today = todayIn(null);
  const docStates = useMemo(() => vendorDocStates(documents, today), [documents, today]);
  const all = useMemo(
    () => vendorListRows(data.all, assets, partRows, docStates),
    [data.all, assets, partRows, docStates],
  );
  const rows = useMemo(() => sortVendors(filterVendors(all, query), query.sort), [all, query]);
  const paged = usePaged(rows, serializeListQuery(query, VENDOR_LIST_SPEC));
  const def = useVendorListDef({ sites });
  const scopeName = (siteId: string | null) =>
    siteId === null ? t`Whole organization` : (siteNames.get(siteId) ?? t`Another site`);

  return (
    <>
      <PageHeader
        title={t`Vendors`}
        label={t`Reference data`}
        description={t`Who sold or services your machines and supplies your parts: contacts one tap away from an asset or a work order.`}
        actions={
          scopes.length > 0 && mode.kind === "list" ? (
            <span className="settings__badges">
              <Button
                variant="primary"
                data-testid="vendor-new"
                onClick={() => setMode({ kind: "new" })}
              >
                <Trans>New vendor</Trans>
              </Button>
              <Button data-testid="vendor-import" onClick={() => setMode({ kind: "import" })}>
                <Trans>Import</Trans>
              </Button>
              {/* Contracts §101.5: offers from vendor-parts.csv or a supplier's price list. */}
              <Button data-testid="vendor-part-import" onClick={() => setMode({ kind: "prices" })}>
                <Trans>Import prices</Trans>
              </Button>
            </span>
          ) : undefined
        }
      />
      {mode.kind === "new" ? (
        <VendorForm
          vendor={null}
          scopes={scopes}
          vendors={data.all}
          scopeName={scopeName}
          onDone={() => setMode({ kind: "list" })}
        />
      ) : null}
      {mode.kind === "prices" ? (
        <VendorPartImport scopeName={scopeName} onDone={() => setMode({ kind: "list" })} />
      ) : null}
      {mode.kind === "import" ? (
        <VendorImport
          scopes={scopes}
          scopeName={scopeName}
          onDone={() => setMode({ kind: "list" })}
        />
      ) : null}
      <FilterBar
        def={def}
        query={query}
        onChange={setQuery}
        rows={rows}
        rowKey={(r) => r.id}
        title={t`Vendors`}
        searchPlaceholder={t`Name, contact, phone or email`}
        count={<Plural value={rows.length} one="# vendor" other="# vendors" />}
        countTestId="vendor-count"
      />
      <AdminTable
        caption={t`Vendors`}
        className="wo-list"
        empty={
          data.live.length === 0
            ? scopes.length > 0
              ? t`No vendors yet. Add the companies that service your machines.`
              : t`No vendors you can see.`
            : t`No vendors match these filters.`
        }
        rows={paged.shown}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "name",
            header: t`Name`,
            render: (r) => (
              <span className="categories__label">
                <Link
                  to={`/settings/vendors/${r.id}`}
                  className="wo-list__title"
                  data-testid="vendor-link"
                >
                  {r.name}
                </Link>
                {pending.has(`vendor/${r.id}`) ? <SyncStateBadge pending /> : null}
              </span>
            ),
          },
          { key: "scope", header: t`Scope`, phone: "meta", render: (r) => scopeName(r.site_id) },
          {
            key: "contact",
            header: t`Contact`,
            render: (r) =>
              [r.contact, r.phone, r.email].filter(Boolean).join(" · ") || (
                <span className="ui-muted">—</span>
              ),
          },
          {
            key: "assets",
            header: t`Assets`,
            align: "end",
            phone: "end",
            render: (r) => <span className="ui-mono">{r.assets}</span>,
          },
          {
            key: "parts",
            header: t`Parts`,
            align: "end",
            render: (r) => <span className="ui-mono">{r.parts}</span>,
          },
        ]}
      />
      <ShowMore paged={paged} />
    </>
  );
}

/** Import vendors from a CSV (the export's `vendors.csv` or a spreadsheet of one's own). */
function VendorImport({
  scopes,
  scopeName,
  onDone,
}: {
  scopes: ReadonlyArray<string | null>;
  scopeName: (siteId: string | null) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const data = useVendors();
  const sites = useAssetData().sites;
  const runner = useImportRunner();
  const scopeId = useId();
  const [rows, setRows] = useState<string[][] | null>(null);
  const [mapping, setMapping] = useState<Array<VendorImportField | null>>([]);
  const firstScope = scopes.includes(null) ? null : (scopes[0] ?? null);
  const [scope, setScope] = useState<string | null>(firstScope);
  const fieldLabels: Record<VendorImportField, string> = {
    name: t`Name`,
    site: t`Site`,
    contact: t`Contact`,
    phone: t`Phone`,
    email: t`Email`,
    website: t`Website`,
    note: t`Note`,
  };
  const plan = useMemo(
    () =>
      rows
        ? planVendorImport(rows, mapping, {
            vendors: data.all,
            sites,
            defaultScope: scope,
            scopes,
          })
        : [],
    [rows, mapping, data.all, sites, scope, scopes],
  );
  const counts = countActions(plan);
  const problemText = (p: VendorRowProblem): string => {
    switch (p.kind) {
      case "name_missing":
        return t`The name is empty.`;
      case "unknown_site": {
        const value = p.value;
        return t`No site called “${value}”.`;
      }
      case "not_allowed": {
        const where = p.scope;
        return t`You may not add vendors to “${where}”.`;
      }
      case "invalid": {
        const field = fieldLabels[p.field as VendorImportField] ?? p.field;
        return t`${field} does not fit.`;
      }
      case "duplicate_name": {
        const list = p.rows.join(", ");
        return t`The same name is in rows ${list}.`;
      }
    }
  };
  const toWrite = plan.filter((p) => p.write !== null).length;
  function start(): void {
    const node = sync.node;
    if (!node) return;
    const writes = plan.flatMap((p) =>
      p.write
        ? [
            {
              entity: "vendor",
              entity_id: p.write.entity_id ?? node.node.newId(),
              kind: p.write.kind,
              payload: p.write.payload,
            },
          ]
        : [],
    );
    void runner.run(writes);
  }
  const state = runner.state;
  return (
    <section
      className="settings__panel"
      aria-label={t`Import vendors`}
      data-testid="vendor-import-panel"
    >
      <h2 className="settings__subtitle">
        <Trans>Import vendors</Trans>
      </h2>
      <p className="ui-muted">
        <Trans>
          A row whose name is already a vendor of its scope updates that vendor (only the cells that
          are filled in); any other row adds a vendor.
        </Trans>
      </p>
      {rows === null ? (
        <CsvSource
          sheetHint={["vendor", "proveedor", "supplier"]}
          placeholder="name,site,contact,phone,email,website,note"
          onRows={(r) => {
            setRows(r);
            setMapping(autoMapVendorColumns(r[0] ?? []));
          }}
        />
      ) : (
        <>
          <ColumnMapping
            header={rows[0] ?? []}
            sample={rows[1]}
            mapping={mapping}
            fields={VENDOR_IMPORT_FIELDS.map((f) => ({ value: f, label: fieldLabels[f] }))}
            onChange={setMapping}
          />
          {scopes.length > 1 ? (
            <Field label={t`Rows without a site go to`} htmlFor={scopeId}>
              <Select
                id={scopeId}
                value={scope ?? ORG}
                onChange={(e) => setScope(e.target.value === ORG ? null : e.target.value)}
              >
                {scopes.map((s) => (
                  <option key={s ?? ORG} value={s ?? ORG}>
                    {scopeName(s)}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          <ActionCountsLine counts={counts} />
          <AdminTable
            caption={t`Preview`}
            empty={t`No rows.`}
            rows={plan}
            rowKey={(p) => String(p.row)}
            columns={[
              { key: "row", header: t`Row`, mono: true, render: (p) => p.row },
              { key: "name", header: t`Name`, render: (p) => p.name || "—" },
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
            <p role="status" data-testid="vendor-import-done">
              <Plural value={state.total} one="# vendor written." other="# vendors written." />
            </p>
          ) : null}
        </>
      )}
      <div className="settings__form-actions">
        {rows !== null && state.phase !== "written" ? (
          <Button
            variant="primary"
            disabled={toWrite === 0 || state.phase === "writing" || state.phase === "checking"}
            data-testid="vendor-import-run"
            onClick={start}
          >
            <Plural value={toWrite} one="Import # vendor" other="Import # vendors" />
          </Button>
        ) : null}
        <Button onClick={onDone}>{state.phase === "written" ? t`Done` : t`Cancel`}</Button>
      </div>
    </section>
  );
}
