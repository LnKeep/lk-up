// `/parts` (plan 4.2, 4.4; contracts §35, §56), technician and up: the catalog from the replica
// with the stock of every part (Σ delta of the live movements, the pure module of @lkup/schema)
// and a lamp against its minimum (red below, amber at, green above; a negative stock in red), the
// filters All | Below minimum, and the filter bar of contracts §56 — the search over code, name,
// manufacturer part number and bin, Views, Filter (stock, category), sort by code, name or stock
// on hand, count, Export CSV and Print, all in the URL; the first hundred rows, then "Show 100
// more". For managers and up Add part, Import CSV and Print labels (the filtered list). Two-line
// rows on a phone (docs/DESIGN_NAV.md item 4a). Contracts §72: the quick filters Over maximum and
// Not moved for 180 days, an «Over max» badge by the stock, the Maximum, Reorder and Last
// movement columns. Contracts §76.5: org-wide parts on every site with an «All sites» chip; the
// Site filter (a site: its parts and the org-wide ones with that site's stock — Below minimum,
// Over maximum, Reorder and Not moved read it too; «All sites (shared)»: the org-wide ones only);
// without a site an org-wide part shows the person's sites summed. Contracts §100.6: when the
// chosen site has several storerooms a Storeroom select narrows the stock to one of them — the
// stock column, the lamps, Below minimum, Over maximum and Reorder then read that storeroom's
// stock against its own limits (no row = none there). Contracts §109: an Available column (what
// Reorder reads) and **Reorder everything below min…** — the Reorder column's quantities as one
// draft purchase order per vendor and site (`ReorderAllSheet`), for whoever may draft one.
// Contracts §186: **Add part** is the header's one button (the rest beside it from 900 px, rows of
// the bar's ⋯ below, with Reorder everything below min… and the Storeroom select moved into the
// Filter sheet); All | Below min | Over max | Not moved are chips.

import "./parts.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { isOverMax, pmZone, reorderQty, STALE_DAYS_DEFAULT, staleCutoff } from "@lkup/schema";
import {
  EmptyState,
  Field,
  Lamp,
  PageHeader,
  type PageMenuItem,
  Select,
  StatusBadge,
} from "@lkup/ui";
import { useCallback, useId, useMemo, useState } from "react";

import { Link, useNavigate } from "react-router";
import { HeaderPrimary, narrowOnly } from "../components/HeaderPrimary.tsx";
import { filterChip } from "../components/list/chips.ts";
import { FilterBar, useCompactBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import type { ListChip } from "../components/list/ListChips.tsx";
import { ShowMore } from "../components/list/ShowMore.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { ReorderAllSheet } from "../components/ReorderAllSheet.tsx";
import { ReorderFrom } from "../components/VendorOffers.tsx";
import { useWritableSites } from "../lib/assets.tsx";
import { useCategories } from "../lib/categories.tsx";
import { isNarrowed, nextSort, serializeListQuery } from "../lib/list-query.ts";
import {
  filterParts,
  PART_LIST_SPEC,
  type PartFilterInputs,
  sortParts,
  staleValue,
  stockSiteOf,
  usePartListDef,
} from "../lib/lists/parts.tsx";
import {
  formatQty,
  formatUnitPrice,
  isOrgWide,
  levelOf,
  OrgWideChip,
  type PartData,
  type PartRow,
  PartsGate,
  stockLamp,
  useCurrency,
  usePartData,
} from "../lib/parts.tsx";
import { mayDraftPo } from "../lib/purchasing.ts";
import { useReservationData } from "../lib/reservations.ts";
import { roomLabel } from "../lib/storerooms.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive, useRole } from "../sync/replica.ts";
import { AdminTable, type AdminTableSort, atLeast } from "./settings/shared.tsx";

export function PartsPage() {
  return (
    <PartsGate>
      <PartsScreen />
    </PartsGate>
  );
}

function PartsScreen() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const compact = useCompactBar();
  const role = useRole();
  const data = usePartData();
  const currency = useCurrency();
  const categories = useCategories().live("part");
  const { query, setQuery } = useListQuery(PART_LIST_SPEC);
  const manager = atLeast(role, "manager");
  const actor = useActor();
  // Contracts §118.6: Add and Import are `edit_parts`, asked as «is there a site where I may».
  const mayEditParts = useWritableSites("edit_parts").length > 0;
  const siteStates = useLive("site");
  const zones = useMemo(
    () => new Map(siteStates.map((s) => [s.entity_id, pmZone(s.fields.timezone)])),
    [siteStates],
  );
  // Contracts §76.5: the person's sites for the Site filter; an org-wide part's dates are read in
  // the chosen site's zone, else the first site's.
  const sites = useMemo(
    () =>
      siteStates
        .filter((s) => actor?.site_ids.includes(s.entity_id))
        .map((s) => [s.entity_id, String(s.fields.name ?? "")] as const)
        .sort((a, b) => a[1].localeCompare(b[1])),
    [siteStates, actor],
  );
  const stockSite = stockSiteOf(query);
  // Contracts §109.3: the sites Reorder everything drafts for — the Site filter's, else every site
  // of the person's where they may draft a purchase order.
  const [reorderingAll, setReorderingAll] = useState(false);
  const reorderSites = useMemo(
    () => (stockSite ? [stockSite] : sites.map(([id]) => id)).filter((s) => mayDraftPo(actor, s)),
    [stockSite, sites, actor],
  );
  const siteNameOf = useCallback((id: string) => sites.find(([s]) => s === id)?.[1] ?? "", [sites]);
  // Contracts §100.6: one storeroom of the chosen site (kept on this screen, not in the URL).
  const roomSelectId = useId();
  const [chosenRoom, setChosenRoom] = useState("");
  const siteRooms = stockSite ? data.roomsOfSite(stockSite) : [];
  const room = siteRooms.length > 1 ? siteRooms.find((r) => r.id === chosenRoom) : undefined;
  const roomId = room?.id ?? null;
  const zoneOf = useCallback(
    (siteId: string | null) => zones.get(siteId ?? stockSite ?? sites[0]?.[0] ?? "") ?? "UTC",
    [zones, stockSite, sites],
  );
  const stockOf = useCallback(
    (id: string) => (roomId ? data.stockIn(id, roomId) : data.stockAt(id, stockSite)),
    [data, stockSite, roomId],
  );
  const lastMovementOf = useCallback(
    (id: string) => data.lastMovementAt(id, stockSite),
    [data, stockSite],
  );
  // Contracts §105.9: Reorder reads available — on-hand minus what open work orders hold — of the
  // same scope as the stock column.
  const reserved = useReservationData(data);
  const availableOf = useCallback(
    (id: string) =>
      roomId ? reserved.availableIn(id, roomId) : reserved.availableAt(id, stockSite),
    [reserved, stockSite, roomId],
  );
  const dateOf = useCallback(
    (ms: number, siteId: string | null) => dateInZone(ms, zoneOf(siteId)),
    [zoneOf],
  );
  const def = usePartListDef({
    categories,
    stockOf,
    availableOf,
    locale: i18n.locale,
    currency,
    lastMovementOf,
    dateOf,
    sites,
  });

  // Contracts §94.1: at a chosen site an org-wide part reads that site's minimum and maximum —
  // the lamps, Below minimum, Over maximum, the columns and Reorder.
  const parts = useMemo(() => {
    if (stockSite === null) return data.parts;
    // Contracts §100.5: in one storeroom a part is held against that storeroom's own row.
    if (roomId) {
      return data.parts.map((p) => {
        const row = data.roomLimitsOf(p.id, roomId);
        return { ...p, min_qty: row?.min_qty ?? null, max_qty: row?.max_qty ?? null };
      });
    }
    return data.parts.map((p) => data.partAtSite(p, stockSite));
  }, [data, stockSite, roomId]);
  const below = useMemo(
    () => new Set(parts.filter((p) => levelOf(p, { stockOf }) === "stop").map((p) => p.id)),
    [parts, stockOf],
  );
  const over = useMemo(
    () => parts.filter((p) => isOverMax(stockOf(p.id), p.max_qty)).length,
    [parts, stockOf],
  );
  const atSite = useMemo(
    () => ({ ...data, stockOf, lastMovementOf, availableOf }),
    [data, stockOf, lastMovementOf, availableOf],
  );
  const shown = useMemo(() => {
    const now = Date.now();
    const cutoffs = new Map<string, number>();
    const inputs: PartFilterInputs = {
      below,
      stockOf,
      lastMovementOf,
      staleCutoff: (siteId, days) => {
        const key = `${siteId}|${days}`;
        let cutoff = cutoffs.get(key);
        if (cutoff === undefined) {
          cutoff = staleCutoff(now, days, zoneOf(siteId));
          cutoffs.set(key, cutoff);
        }
        return cutoff;
      },
    };
    return sortParts(filterParts(parts, query, inputs), query.sort, stockOf);
  }, [parts, query, below, stockOf, lastMovementOf, zoneOf]);
  const paged = usePaged(shown, serializeListQuery(query, PART_LIST_SPEC));
  const filtering = isNarrowed(query);
  const labelsHref =
    filtering && shown.length > 0
      ? `/parts/labels?ids=${shown.map((p) => p.id).join(",")}`
      : "/parts/labels";
  const sort: AdminTableSort = {
    key: query.sort?.key ?? null,
    dir: query.sort?.dir ?? "asc",
    onSort: (key) =>
      setQuery({
        ...query,
        sort: nextSort(query.sort, key, def.sorts.find((s) => s.key === key)?.defaultDir ?? "asc"),
      }),
  };

  // Contracts §186.1: Add part is the header's one button. The rest are `wideActions` from 900 px
  // and, below, rows of the bar's ⋯ (of the header's menu where the page shows no bar). The
  // purchase orders (§103.11) and the counts (§104.7) are for everyone who reads the storeroom.
  const addButton =
    manager && mayEditParts ? (
      <HeaderPrimary to="/parts/new" label={t`Add part`} short={t`Add`} />
    ) : undefined;
  const showLabels = manager && data.parts.length > 0;
  const moreItems: PageMenuItem[] = [
    ...(manager && mayEditParts
      ? [{ key: "import", label: t`Import CSV`, onSelect: () => navigate("/parts/import") }]
      : []),
    ...(showLabels
      ? [{ key: "labels", label: t`Print labels`, onSelect: () => navigate(labelsHref) }]
      : []),
    {
      key: "pos",
      label: t`Purchase orders`,
      testId: "parts-pos",
      onSelect: () => navigate("/purchase-orders"),
    },
    {
      key: "counts",
      label: t`Counts`,
      testId: "parts-counts",
      onSelect: () => navigate("/parts/counts"),
    },
  ];
  const wideActions = (
    <nav className="parts-actions" aria-label={t`Part actions`}>
      {manager ? (
        <>
          {/* Contracts §118.6: Add and Import are `edit_parts`; the labels are a read. */}
          {mayEditParts ? (
            <Link to="/parts/import" className="ui-btn ui-btn--secondary">
              {t`Import CSV`}
            </Link>
          ) : null}
          {showLabels ? (
            <Link to={labelsHref} className="ui-btn ui-btn--secondary">
              {t`Print labels`}
            </Link>
          ) : null}
        </>
      ) : null}
      <Link to="/purchase-orders" className="ui-btn ui-btn--secondary" data-testid="parts-pos">
        {t`Purchase orders`}
      </Link>
      <Link to="/parts/counts" className="ui-btn ui-btn--secondary" data-testid="parts-counts">
        {t`Counts`}
      </Link>
    </nav>
  );
  // Contracts §109.3, §186.4: Reorder everything below min… is a row of the ⋯ below 900 px, a
  // button of the toolbar from 900.
  const reorderAvailable = reorderSites.length > 0 && !reorderingAll;
  const barItems: PageMenuItem[] = [
    ...moreItems,
    ...(reorderAvailable
      ? [
          {
            key: "reorder-all",
            label: t`Reorder everything below min…`,
            testId: "parts-reorder-all",
            onSelect: () => setReorderingAll(true),
          },
        ]
      : []),
  ];
  // Contracts §186.3: the stock filters are chips (the one field `stock`), shorter words than the
  // Filter sheet's.
  const stockChip = (value: readonly string[]) => filterChip(query, "stock", value);
  const noStock = stockChip([]);
  const belowChip = stockChip(["below"]);
  const overChip = stockChip(["over"]);
  const staleChip = stockChip([staleValue(STALE_DAYS_DEFAULT)]);
  const stockChips: ListChip[] = [
    {
      key: "all",
      label: t`All`,
      active: noStock.active,
      field: "stock",
      onSelect: () => setQuery(noStock.next),
    },
    {
      key: "below",
      label: t`Below min`,
      count: below.size > 0 ? below.size : undefined,
      active: belowChip.active,
      field: "stock",
      testId: "parts-below",
      onSelect: () => setQuery(belowChip.next),
    },
    {
      key: "over",
      label: t`Over max`,
      count: over > 0 ? over : undefined,
      active: overChip.active,
      field: "stock",
      testId: "parts-over",
      onSelect: () => setQuery(overChip.next),
    },
    {
      key: "stale",
      label: t`Not moved`,
      active: staleChip.active,
      field: "stock",
      testId: "parts-stale",
      onSelect: () => setQuery(staleChip.next),
    },
  ];
  // Contracts §100.6: the Storeroom select of a site with several storerooms.
  const storeroom =
    siteRooms.length > 1 ? (
      <Field label={t`Storeroom`} htmlFor={roomSelectId} className="parts-toolbar__room">
        <Select
          id={roomSelectId}
          value={roomId ?? ""}
          onChange={(e) => setChosenRoom(e.target.value)}
          data-testid="parts-room"
        >
          <option value="">{t`All storerooms of the site`}</option>
          {siteRooms.map((r) => (
            <option key={r.id} value={r.id}>
              {roomLabel(r)}
            </option>
          ))}
        </Select>
      </Field>
    ) : null;

  if (!sync.ready) {
    return <OpeningDatabase />;
  }

  return (
    <>
      <PageHeader
        title={t`Parts`}
        description={t`Spare parts with their stock, bins, minimums and the machines they fit.`}
        actions={addButton}
        wideActions={wideActions}
        // No bar on an empty storeroom: the rail's ⋯ carries the rows below 900 px.
        menu={data.parts.length === 0 ? narrowOnly(moreItems) : undefined}
      />
      {data.parts.length === 0 ? (
        <EmptyState
          title={<Trans>No parts yet</Trans>}
          description={
            manager ? (
              <Trans>Import a CSV or add the first part to start the storeroom.</Trans>
            ) : (
              <Trans>A manager adds the parts of the storeroom; they appear here.</Trans>
            )
          }
        />
      ) : (
        <>
          {/* Contracts §186.4: from 900 px the Storeroom select and Reorder stay in a toolbar;
              below, the Filter sheet and the ⋯ sheet carry them. */}
          {compact || (!storeroom && !reorderAvailable) ? null : (
            <div className="parts-toolbar">
              {storeroom}
              {reorderAvailable ? (
                <button
                  type="button"
                  className="ui-btn ui-btn--secondary parts-toolbar__reorder"
                  onClick={() => setReorderingAll(true)}
                  data-testid="parts-reorder-all"
                >
                  <Trans>Reorder everything below min…</Trans>
                </button>
              ) : null}
            </div>
          )}
          {reorderingAll ? (
            <ReorderAllSheet
              sites={reorderSites}
              siteName={siteNameOf}
              data={data}
              onDone={() => setReorderingAll(false)}
            />
          ) : null}
          <FilterBar
            def={def}
            query={query}
            onChange={setQuery}
            rows={shown}
            rowKey={(p) => p.id}
            title={t`Parts`}
            searchPlaceholder={t`Code, name, part number or bin`}
            count={<Plural value={shown.length} one="# part" other="# parts" />}
            countTestId="parts-count"
            chips={{ items: stockChips, label: t`Filter`, testId: "parts-filter" }}
            moreExtra={barItems}
            panelExtra={storeroom}
          />
          <PartsTable
            parts={paged.shown}
            data={atSite}
            locale={i18n.locale}
            currency={currency}
            sort={sort}
            dateOf={dateOf}
            siteId={stockSite}
          />
          <ShowMore paged={paged} />
        </>
      )}
    </>
  );
}

/**
 * The stock of a part with its lamp: red below the minimum, amber at it, negative in red; an
 * «Over max» badge above the maximum (contracts §72.1).
 */
export function StockCell({
  part: row,
  data,
  locale,
  large = false,
  showMin = false,
}: {
  part: PartRow;
  /**
   * `at`: the part as it stands where the stock is read (contracts §94.1: an org-wide part with the
   * site's own minimum and maximum, `PartData.partAtSite`).
   */
  data: Pick<PartData, "stockOf"> & { at?: (part: PartRow) => PartRow };
  locale: string;
  large?: boolean;
  showMin?: boolean;
}) {
  const { t } = useLingui();
  const part = data.at ? data.at(row) : row;
  const qty = data.stockOf(part.id);
  const level = levelOf(part, data);
  const lamp = stockLamp(level);
  const label =
    level === "stop" ? t`Below minimum` : level === "warn" ? t`At the minimum` : t`In stock`;
  return (
    <span
      className={large ? "stock stock--large" : "stock"}
      data-testid="part-stock"
      data-level={level}
      data-negative={qty < 0 ? "true" : "false"}
    >
      <Lamp state={lamp.state} lit={lamp.lit} label={label} />
      <span className="stock__qty ui-mono">{formatQty(qty, part.unit, locale)}</span>
      {showMin && part.min_qty !== null ? (
        <span className="stock__min ui-muted">
          <Trans>min {formatQty(part.min_qty, part.unit, locale)}</Trans>
        </span>
      ) : null}
      {showMin && part.max_qty !== null ? (
        <span className="stock__min ui-muted">
          <Trans>max {formatQty(part.max_qty, part.unit, locale)}</Trans>
        </span>
      ) : null}
      {isOverMax(qty, part.max_qty) ? (
        <StatusBadge tone="warn" data-testid="part-over-max">
          <Trans>Over max</Trans>
        </StatusBadge>
      ) : null}
    </span>
  );
}

function PartsTable({
  parts,
  data,
  locale,
  currency,
  sort,
  dateOf,
  siteId = null,
}: {
  parts: readonly PartRow[];
  data: Pick<PartData, "stockOf"> & {
    lastMovementOf: (id: string) => number | null;
    /** Contracts §105.9: what Reorder reads (on-hand without it). */
    availableOf?: (id: string) => number;
  };
  locale: string;
  currency: string | null;
  sort: AdminTableSort;
  dateOf: (ms: number, siteId: string | null) => string;
  /** Contracts §101.4: the site the list is at (its preferred offers), null for all sites. */
  siteId?: string | null;
}) {
  const { t } = useLingui();
  return (
    <AdminTable<PartRow>
      caption={t`Parts`}
      className="parts-table"
      rows={parts}
      rowKey={(p) => p.id}
      empty={<Trans>No part matches the search.</Trans>}
      sort={sort}
      columns={[
        {
          key: "code",
          header: t`Code`,
          mono: true,
          sortKey: "code",
          render: (p) => p.code ?? <span className="ui-muted">{t`Numbering…`}</span>,
        },
        {
          key: "name",
          header: t`Name`,
          sortKey: "name",
          render: (p) => (
            <>
              <Link to={`/parts/${p.id}`} data-part={p.id}>
                {p.name}
              </Link>
              {isOrgWide(p) ? (
                <>
                  {" "}
                  <OrgWideChip />
                </>
              ) : null}
            </>
          ),
        },
        {
          key: "bin",
          header: t`Bin`,
          mono: true,
          render: (p) => <span className="part-row__bin">{p.bin ?? "—"}</span>,
        },
        {
          key: "stock",
          header: t`Stock`,
          phone: "end",
          align: "end",
          sortKey: "stock",
          render: (p) => <StockCell part={p} data={data} locale={locale} />,
        },
        {
          // Contracts §109.5: on hand − what open work orders hold, the figure Reorder reads.
          key: "available",
          header: t`Available`,
          mono: true,
          align: "end",
          render: (p) => {
            const qty = (data.availableOf ?? data.stockOf)(p.id);
            return (
              <span
                className={qty < 0 ? "part-row__available wo__warn" : "part-row__available"}
                data-testid="part-row-available"
                data-negative={qty < 0 ? "true" : "false"}
              >
                {formatQty(qty, p.unit, locale)}
              </span>
            );
          },
        },
        {
          key: "min",
          header: t`Minimum`,
          mono: true,
          align: "end",
          render: (p) => (p.min_qty === null ? "—" : formatQty(p.min_qty, p.unit, locale)),
        },
        {
          key: "max",
          header: t`Maximum`,
          mono: true,
          align: "end",
          render: (p) => (p.max_qty === null ? "—" : formatQty(p.max_qty, p.unit, locale)),
        },
        {
          key: "reorder",
          header: t`Reorder`,
          mono: true,
          align: "end",
          render: (p) => {
            const qty = reorderQty((data.availableOf ?? data.stockOf)(p.id), p);
            // Contracts §84.3, §101.4: whom to order from, under the quantity — the preferred
            // offer's vendor, price and lead time, else the part's vendor.
            return qty === null ? (
              "—"
            ) : (
              <>
                <span data-testid="part-row-reorder">{formatQty(qty, p.unit, locale)}</span>
                <ReorderFrom part={p} siteId={siteId} variant="row" testId="part-row-vendor" />
              </>
            );
          },
        },
        {
          key: "cost",
          header: t`Unit cost`,
          mono: true,
          align: "end",
          render: (p) =>
            p.unit_cost === null ? "—" : formatUnitPrice(p.unit_cost, locale, currency),
        },
        {
          key: "last_movement",
          header: t`Last movement`,
          mono: true,
          render: (p) => {
            const at = data.lastMovementOf(p.id);
            return at === null ? (
              <span className="ui-muted">{t`never`}</span>
            ) : (
              dateOf(at, p.site_id)
            );
          },
        },
      ]}
    />
  );
}
