// `/purchase-orders` (plan 6.1 П3; contracts §103.9): the purchase orders of the person's sites
// with the filter bar of every list (§56, §70) — search over the number, the vendor and the note;
// site, status, vendor, «Drafted by the server», «Waiting for approval»; the sort; saved views;
// Export CSV, PDF, Excel and Print. Technicians and up read it (operators have no inventory);
// technicians and up start a draft: **New purchase order** (site, vendor) is one `purchase_order`
// create, then the PO's page takes the lines. Behind the Parts module (§45).

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input, PageHeader, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { HeaderPrimary } from "../components/HeaderPrimary.tsx";
import { FilterBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import { ShowMore } from "../components/list/ShowMore.tsx";
import { serializeListQuery } from "../lib/list-query.ts";
import {
  filterPurchaseOrders,
  PO_LIST_SPEC,
  type PoListRow,
  sortPurchaseOrders,
  usePoListDef,
  usePoStatusLabels,
} from "../lib/lists/purchase-orders.tsx";
import { formatCost, PartsGate, useCurrency } from "../lib/parts.tsx";
import { mayDraftPo, poCreateWrite, usePurchasing } from "../lib/purchasing.ts";
import { useVendors, vendorsInScope } from "../lib/vendors.ts";
import { useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, usePendingKeys } from "../sync/replica.ts";
import { AdminTable, SyncStateBadge } from "./settings/shared.tsx";
import "../components/purchasing.css";

export function PurchaseOrdersPage() {
  return (
    <PartsGate>
      <PurchaseOrdersScreen />
    </PartsGate>
  );
}

/** The tone of a status chip (the board's lamps: run / warn / stop, or neutral). */
export function poStatusTone(status: string): "run" | "warn" | "stop" | "neutral" {
  switch (status) {
    case "received":
      return "run";
    case "submitted":
    case "partly_received":
      return "warn";
    case "cancelled":
      return "stop";
    default:
      return "neutral";
  }
}

function PurchaseOrdersScreen() {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const data = usePurchasing();
  const vendors = useVendors();
  const siteNames = useSiteNames();
  const pending = usePendingKeys();
  const currency = useCurrency();
  const labels = usePoStatusLabels();
  const [creating, setCreating] = useState(false);
  const { query, setQuery } = useListQuery(PO_LIST_SPEC);
  const money = (v: number) => formatCost(v, i18n.locale, currency);
  const sites = useMemo(
    () =>
      [...siteNames.entries()]
        .filter(([id]) => actor?.site_ids.includes(id))
        .sort((a, b) => a[1].localeCompare(b[1])),
    [siteNames, actor],
  );
  const draftSites = sites.filter(([id]) => mayDraftPo(actor, id));
  const rows: PoListRow[] = useMemo(
    () =>
      data.all.map((po) => ({
        ...po,
        vendor: vendors.byId.get(po.vendor_id)?.name ?? "",
        site: siteNames.get(po.site_id) ?? "",
      })),
    [data.all, vendors.byId, siteNames],
  );
  const vendorChoices = useMemo(() => {
    const used = new Map<string, string>();
    for (const r of rows) used.set(r.vendor_id, r.vendor);
    return [...used.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [rows]);
  const shown = useMemo(
    () => sortPurchaseOrders(filterPurchaseOrders(rows, query), query.sort),
    [rows, query],
  );
  const paged = usePaged(shown, serializeListQuery(query, PO_LIST_SPEC));
  const def = usePoListDef({ sites, vendors: vendorChoices, money });

  return (
    <>
      <PageHeader
        title={t`Purchase orders`}
        label={t`Parts`}
        description={t`What the plant orders from its vendors: drafts, approvals, what was sent and what arrived.`}
        actions={
          draftSites.length > 0 && !creating ? (
            <HeaderPrimary
              onClick={() => setCreating(true)}
              label={t`New purchase order`}
              short={t`New`}
              testId="po-new"
            />
          ) : undefined
        }
      />
      <p className="ui-muted settings__note">
        <Link to="/parts">
          <Trans>Back to parts</Trans>
        </Link>
      </p>
      {creating ? (
        <NewPoForm
          sites={draftSites}
          vendorsOf={(site) => vendorsInScope(vendors.live, site)}
          onDone={() => setCreating(false)}
        />
      ) : null}
      <FilterBar
        def={def}
        query={query}
        onChange={setQuery}
        rows={shown}
        rowKey={(r) => r.id}
        title={t`Purchase orders`}
        searchPlaceholder={t`Number, vendor or note`}
        count={<Plural value={shown.length} one="# purchase order" other="# purchase orders" />}
        countTestId="po-count"
      />
      <AdminTable
        caption={t`Purchase orders`}
        className="wo-list"
        empty={
          data.all.length === 0
            ? t`No purchase orders yet.`
            : t`No purchase orders match these filters.`
        }
        rows={paged.shown}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "number",
            header: t`Number`,
            mono: true,
            render: (r) => (
              <span className="ui-mono" data-testid="po-row-number">
                {r.number ?? t`Number pending`}
              </span>
            ),
          },
          {
            key: "vendor",
            header: t`Vendor`,
            render: (r) => (
              <span className="categories__label">
                <Link
                  to={`/purchase-orders/${r.id}`}
                  className="wo-list__title"
                  data-testid="po-link"
                >
                  {r.vendor || t`Vendor`}
                </Link>
                {r.auto ? (
                  <StatusBadge data-testid="po-row-auto">{t`Drafted by the server`}</StatusBadge>
                ) : null}
                {pending.has(`purchase_order/${r.id}`) ? <SyncStateBadge pending /> : null}
              </span>
            ),
          },
          {
            key: "status",
            header: t`Status`,
            phone: "meta",
            render: (r) => (
              <StatusBadge tone={poStatusTone(r.status)} data-testid="po-row-status">
                {labels[r.status]}
              </StatusBadge>
            ),
          },
          { key: "site", header: t`Site`, render: (r) => r.site },
          {
            key: "lines",
            header: t`Lines`,
            align: "end",
            render: (r) => <span className="ui-mono">{r.lines.length}</span>,
          },
          {
            key: "total",
            header: t`Total`,
            align: "end",
            phone: "end",
            render: (r) => (
              <span className="ui-mono" data-testid="po-row-total">
                {money(r.totals.total)}
              </span>
            ),
          },
          {
            key: "expected",
            header: t`Expected`,
            render: (r) => r.expected_on ?? <span className="ui-muted">—</span>,
          },
        ]}
      />
      <ShowMore paged={paged} />
    </>
  );
}

/** The site and the vendor of a new draft; one create, then the PO's page. */
function NewPoForm({
  sites,
  vendorsOf,
  onDone,
}: {
  sites: ReadonlyArray<readonly [string, string]>;
  vendorsOf: (site: string) => ReadonlyArray<{ id: string; name: string }>;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const ids = { site: useId(), vendor: useId(), expected: useId() };
  const [site, setSite] = useState(sites[0]?.[0] ?? "");
  const choices = vendorsOf(site);
  const [vendor, setVendor] = useState("");
  const vendorId = choices.some((v) => v.id === vendor) ? vendor : (choices[0]?.id ?? "");
  const [expected, setExpected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !site || !vendorId) return;
    setBusy(true);
    setError(null);
    try {
      const write = poCreateWrite({ site_id: site, vendor_id: vendorId, expected_on: expected });
      await sync.write(write);
      navigate(`/purchase-orders/${write.entity_id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form po__new"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`New purchase order`}
      data-testid="po-new-form"
    >
      <div className="part__fields">
        {sites.length > 1 ? (
          <Field label={t`Site`} htmlFor={ids.site}>
            <Select
              id={ids.site}
              value={site}
              disabled={busy}
              onChange={(e) => setSite(e.target.value)}
              data-testid="po-new-site"
            >
              {sites.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field label={t`Vendor`} htmlFor={ids.vendor}>
          <Select
            id={ids.vendor}
            value={vendorId}
            disabled={busy || choices.length === 0}
            onChange={(e) => setVendor(e.target.value)}
            data-testid="po-new-vendor"
          >
            {choices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Expected`} htmlFor={ids.expected} optional={t`optional`}>
          <Input
            id={ids.expected}
            type="date"
            value={expected}
            disabled={busy}
            onChange={(e) => setExpected(e.target.value)}
          />
        </Field>
      </div>
      {choices.length === 0 ? (
        <p className="ui-muted part__note" data-testid="po-new-no-vendor">
          <Trans>No vendor for this site yet. A manager adds vendors in Settings → Vendors.</Trans>
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button
          type="submit"
          variant="primary"
          disabled={busy || !vendorId}
          data-testid="po-new-save"
        >
          <Trans>Start the draft</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </form>
  );
}
