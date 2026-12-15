// `/assets` (plan 4.2, 5.8; contracts §21, §56): two trees from the replica — by location (site
// → nested locations → the assets placed there) and by asset (machine → sub-assembly → position)
// — and the filter bar of contracts §56 (search, Views, Filter by status, category and location
// subtree, sort by code, name or status, count, Export CSV, Print; all in the URL): the trees stay
// the default view, and any filter, search or sort flattens them to a list of the first hundred
// with "Show 100 more". Scan with a code field for everyone, and for managers and up Add asset,
// Add location, Import CSV and Print labels (the filtered assets). In the Locations view managers
// tick locations and print their line and area labels (`/locations/labels?ids=`, contracts §39).
// Contracts §79.3: **Select** in the bar (managers) puts a box on each asset of the trees or the
// list; «Create PM for N assets…» fills one schedule form for all of them (`BulkPmCreate.tsx`).
// Contracts §85.2: «New assets from template…» (managers, once a template exists).
// Contracts §186: **Add asset** is the header's one button; the other buttons are beside it from
// 900 px and rows of the bar's ⋯ below; Locations | Assets | Components are chips; the Scan row
// is not drawn below 900 px (the tab bar's Scan opens the same component).

import "./assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { AssetStatus } from "@lkup/schema";
import { Button, EmptyState, Lamp, PageHeader, type PageMenuItem } from "@lkup/ui";
import { type ReactNode, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { AssetScan } from "../components/AssetScan.tsx";
import { BulkPmCreate } from "../components/BulkPmCreate.tsx";
import { ComponentsView } from "../components/ComponentsView.tsx";
import { HeaderPrimary, narrowOnly } from "../components/HeaderPrimary.tsx";
import { FilterBar, useCompactBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import { type ListChip, ListChips } from "../components/list/ListChips.tsx";
import {
  ScopedRowBox,
  SelectionBar,
  SelectionScope,
  SelectToggle,
} from "../components/list/Selection.tsx";
import { ShowMore } from "../components/list/ShowMore.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { useAssetTemplates } from "../lib/asset-templates.ts";
import {
  type AssetNode,
  type AssetRow,
  buildAssetTree,
  buildLocationTree,
  countAssets,
  formatPath,
  type LocationNode,
  locationPath,
} from "../lib/asset-tree.ts";
import {
  assetStatusTone,
  useAssetLabels,
  useInstanceId,
  useWritableSites,
} from "../lib/assets.tsx";
import { useCategories } from "../lib/categories.tsx";
import { isNarrowed, serializeListQuery } from "../lib/list-query.ts";
import {
  ASSET_LIST_SPEC,
  filterAssets,
  sortAssets,
  useAssetListDef,
} from "../lib/lists/assets.tsx";
import { useListContext } from "../lib/lists/context.ts";
import { useModuleEnabled } from "../lib/modules.ts";
import { mayPlanPm } from "../lib/pm.ts";
import { filterKeyOf, selectedShown, useSelection } from "../lib/selection.ts";
import { useSync } from "../sync/context.tsx";
import { useActor, useReadsSomewhere, useRole } from "../sync/replica.ts";
import { atLeast } from "./settings/shared.tsx";

// The third view (contracts §37) lists the serial-numbered components; technicians and up only.
type View = "locations" | "assets" | "components";

export function AssetsPage() {
  const { t } = useLingui();
  const sync = useSync();
  const role = useRole();
  const ctx = useListContext();
  const data = ctx.data;
  const instanceId = useInstanceId();
  const navigate = useNavigate();
  const compact = useCompactBar();
  const [view, setView] = useState<View>("locations");
  const { query, setQuery } = useListQuery(ASSET_LIST_SPEC);
  const categories = useCategories().live("asset");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // Locations ticked for their labels (contracts §39); managers and up only.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const manager = atLeast(role, "manager");
  // Contracts §68: the components view is a read — technicians and up and viewers somewhere.
  const technician = useReadsSomewhere() === true;
  const def = useAssetListDef({
    locations: ctx.locationOptions,
    categories,
    locationById: data.locationById,
  });

  // Any filter, search or sort flattens the trees to a list (contracts §21, §56).
  const filtering = isNarrowed(query);
  const found = useMemo(
    () => (filtering ? sortAssets(filterAssets(data.assets, query, ctx.places), query.sort) : []),
    [filtering, data.assets, query, ctx.places],
  );
  const paged = usePaged(found, serializeListQuery(query, ASSET_LIST_SPEC));
  // Export CSV and Print take what the page shows: the filtered list, or every asset by code.
  const listed = useMemo(
    () => (filtering ? found : sortAssets(data.assets, null)),
    [filtering, found, data.assets],
  );
  const byLocation = useMemo(
    () => buildLocationTree(data.sites, data.locations, data.assets),
    [data.sites, data.locations, data.assets],
  );
  const byAsset = useMemo(() => buildAssetTree(data.sites, data.assets), [data.sites, data.assets]);
  const pathOf = (a: AssetRow) => formatPath(locationPath(a.location_id, data.locationById));
  // Contracts §79.3: the selection for bulk PM (managers), cleared by a filter change.
  const actor = useActor();
  const mayBulkPm = mayPlanPm(actor);
  const selection = useSelection(filterKeyOf(query, ASSET_LIST_SPEC));
  const pickedAssets = selectedShown(selection.ids, listed, (a) => a.id);
  const [bulkPm, setBulkPm] = useState(false);
  // Contracts §85.2: New assets from template… once there is a template to start from.
  const assetTemplates = useAssetTemplates();
  // Contracts §95.1: New assets from template… only while Asset templates are on.
  const templatesOn = useModuleEnabled("asset_templates");

  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const pick = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const labelsHref =
    filtering && found.length > 0
      ? `/assets/labels?ids=${found.map((a) => a.id).join(",")}`
      : "/assets/labels";
  const empty = data.assets.length === 0 && data.locations.length === 0;

  // Contracts §118.6: Add and Import are the matrix's `edit_assets`; a custom role that took it away
  // keeps the labels (a read) and loses the writes.
  // …asked as «is there a site where I may», not the union over all of them (review L5).
  const mayEditAssets = useWritableSites().length > 0;
  const showTemplates = mayEditAssets && assetTemplates.live.length > 0 && templatesOn;
  const showLabels = data.assets.length > 0;
  // Contracts §186.1: Add asset is the header's one button. The rest are `wideActions` from 900 px
  // and, below, rows of the bar's ⋯ (of the header's menu where the page shows no bar).
  const addButton =
    manager && mayEditAssets ? (
      <HeaderPrimary to="/assets/new" label={t`Add asset`} short={t`Add`} />
    ) : undefined;
  const moreItems: PageMenuItem[] = manager
    ? [
        ...(mayEditAssets
          ? [
              {
                key: "add-location",
                label: t`Add location`,
                onSelect: () => navigate("/locations/new"),
              },
              { key: "import", label: t`Import CSV`, onSelect: () => navigate("/assets/import") },
            ]
          : []),
        ...(showTemplates
          ? [
              {
                key: "from-template",
                label: t`New assets from template…`,
                testId: "assets-from-template-link",
                onSelect: () => navigate("/assets/from-template"),
              },
            ]
          : []),
        ...(showLabels
          ? [{ key: "labels", label: t`Print labels`, onSelect: () => navigate(labelsHref) }]
          : []),
      ]
    : [];
  const wideActions =
    moreItems.length > 0 ? (
      <nav className="asset-actions" aria-label={t`Asset actions`}>
        {mayEditAssets ? (
          <>
            <Link to="/locations/new" className="ui-btn ui-btn--secondary">
              {t`Add location`}
            </Link>
            <Link to="/assets/import" className="ui-btn ui-btn--secondary">
              {t`Import CSV`}
            </Link>
          </>
        ) : null}
        {showTemplates ? (
          <Link
            to="/assets/from-template"
            className="ui-btn ui-btn--secondary"
            data-testid="assets-from-template-link"
          >
            {t`New assets from template…`}
          </Link>
        ) : null}
        {showLabels ? (
          <Link to={labelsHref} className="ui-btn ui-btn--secondary">
            {t`Print labels`}
          </Link>
        ) : null}
      </nav>
    ) : undefined;
  // Contracts §186.3: the trees' switch is chips (the page's own state, not the URL's).
  const viewChips: ListChip[] = [
    {
      key: "locations",
      label: t`Locations`,
      active: view === "locations",
      onSelect: () => setView("locations"),
    },
    {
      key: "assets",
      label: t`Assets`,
      active: view === "assets",
      onSelect: () => setView("assets"),
    },
    ...(technician
      ? [
          {
            key: "components",
            label: t`Components`,
            active: view === "components",
            onSelect: () => setView("components"),
          },
        ]
      : []),
  ];
  const chips = { items: viewChips, label: t`Tree`, testId: "asset-view" };
  const barShown = !empty && view !== "components";

  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  if (bulkPm && pickedAssets.length > 0) {
    return (
      <BulkPmCreate
        assets={pickedAssets.map((a) => ({
          id: a.id,
          siteId: a.site_id,
          label: a.code ? `${a.code} · ${a.name}` : a.name,
        }))}
        onClose={() => setBulkPm(false)}
      />
    );
  }

  return (
    <>
      <PageHeader
        title={t`Assets`}
        description={t`Machines, lines and locations with their QR codes, status and history.`}
        actions={addButton}
        wideActions={wideActions}
        // No bar to carry the ⋯ rows (an empty plant, the Components view): the rail's ⋯ does.
        menu={barShown ? undefined : narrowOnly(moreItems)}
      />
      {compact ? null : (
        <AssetScan assets={data.assets} locations={data.locations} instanceId={instanceId} />
      )}
      {empty ? (
        <EmptyState
          title={<Trans>No assets yet</Trans>}
          description={
            manager ? (
              <Trans>Import a CSV or add the first machine to start the asset tree.</Trans>
            ) : (
              <Trans>A manager adds the machines and their locations; they appear here.</Trans>
            )
          }
        />
      ) : (
        <>
          {view === "components" ? (
            <ListChips {...chips} />
          ) : (
            <FilterBar
              def={def}
              query={query}
              onChange={setQuery}
              rows={listed}
              rowKey={(a) => a.id}
              title={t`Assets`}
              searchPlaceholder={t`Name, code, serial or model`}
              count={<Plural value={listed.length} one="# asset" other="# assets" />}
              countTestId="asset-count"
              actions={mayBulkPm ? <SelectToggle selection={selection} /> : undefined}
              chips={chips}
              moreExtra={moreItems}
            />
          )}
          <SelectionScope selection={selection}>
            {view === "components" && technician ? (
              <ComponentsView />
            ) : filtering ? (
              <section aria-label={t`Search results`}>
                {found.length === 0 ? (
                  <p className="ui-muted">
                    <Trans>No asset matches the search.</Trans>
                  </p>
                ) : (
                  <ul className="atree atree--flat" data-testid="asset-results">
                    {paged.shown.map((a) => (
                      <li key={a.id}>
                        <AssetLine asset={a} path={pathOf(a)} />
                      </li>
                    ))}
                  </ul>
                )}
                <ShowMore paged={paged} />
              </section>
            ) : view === "locations" ? (
              <div data-testid="asset-tree-locations">
                {manager && picked.size > 0 ? (
                  <p className="asset-picked" data-testid="location-selection">
                    <span>
                      <Plural
                        value={picked.size}
                        one="# location selected"
                        other="# locations selected"
                      />
                    </span>
                    <Link
                      to={`/locations/labels?ids=${[...picked].join(",")}`}
                      className="ui-btn ui-btn--primary ui-btn--sm"
                      data-testid="location-labels-link"
                    >
                      {t`Print labels`}
                    </Link>
                    <Button size="sm" onClick={() => setPicked(new Set())}>
                      <Trans>Clear</Trans>
                    </Button>
                  </p>
                ) : null}
                {byLocation.map((s) => (
                  <section key={s.site.id} className="atree-site" aria-label={s.site.name}>
                    <h2 className="atree-site__title">{s.site.name}</h2>
                    {s.locations.length === 0 && s.unplaced.length === 0 ? (
                      <p className="ui-muted">
                        <Trans>Nothing on this site yet.</Trans>
                      </p>
                    ) : (
                      <ul className="atree">
                        {s.locations.map((node) => (
                          <LocationBranch
                            key={node.location.id}
                            node={node}
                            collapsed={collapsed}
                            toggle={toggle}
                            picked={manager ? picked : undefined}
                            onPick={manager ? pick : undefined}
                          />
                        ))}
                        {s.unplaced.length > 0 ? (
                          <li className="atree__group">
                            <div className="atree__row atree__row--location">
                              <span className="atree__toggle-spacer" aria-hidden="true" />
                              <span className="atree__loc-name ui-muted">
                                <Trans>No location</Trans>
                              </span>
                            </div>
                            <ul className="atree">
                              {s.unplaced.map((node) => (
                                <AssetBranch
                                  key={node.asset.id}
                                  node={node}
                                  collapsed={collapsed}
                                  toggle={toggle}
                                />
                              ))}
                            </ul>
                          </li>
                        ) : null}
                      </ul>
                    )}
                  </section>
                ))}
              </div>
            ) : (
              <div data-testid="asset-tree-assets">
                {byAsset.length === 0 ? (
                  <p className="ui-muted">
                    <Trans>No assets yet: only locations.</Trans>
                  </p>
                ) : null}
                {byAsset.map((s) => (
                  <section key={s.site.id} className="atree-site" aria-label={s.site.name}>
                    <h2 className="atree-site__title">{s.site.name}</h2>
                    <ul className="atree">
                      {s.roots.map((node) => (
                        <AssetBranch
                          key={node.asset.id}
                          node={node}
                          collapsed={collapsed}
                          toggle={toggle}
                          pathOf={pathOf}
                        />
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            )}
          </SelectionScope>
          {view !== "components" ? (
            <SelectionBar
              selection={selection}
              selected={pickedAssets.length}
              shownIds={listed.map((a) => a.id)}
            >
              <Button
                size="sm"
                variant="primary"
                disabled={pickedAssets.length === 0}
                onClick={() => setBulkPm(true)}
                data-testid="bulk-pm-create"
              >
                <Plural
                  value={pickedAssets.length}
                  one="Create PM for # asset…"
                  other="Create PM for # assets…"
                />
              </Button>
            </SelectionBar>
          ) : null}
        </>
      )}
    </>
  );
}

function Toggle({ open, onClick, label }: { open: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      className="atree__toggle"
      aria-expanded={open}
      aria-label={label}
      onClick={onClick}
    >
      <span aria-hidden="true">{open ? "▾" : "▸"}</span>
    </button>
  );
}

function LocationBranch({
  node,
  collapsed,
  toggle,
  picked,
  onPick,
}: {
  node: LocationNode;
  collapsed: ReadonlySet<string>;
  toggle: (key: string) => void;
  /** With `onPick`: the row gets a box to tick the location for its label (contracts §39). */
  picked?: ReadonlySet<string>;
  onPick?: (id: string) => void;
}) {
  const { t } = useLingui();
  const key = `l:${node.location.id}`;
  const open = !collapsed.has(key);
  const hasChildren = node.children.length > 0 || node.assets.length > 0;
  const count = countAssets(node);
  const name = node.location.name;
  return (
    <li className="atree__group" data-location={node.location.id}>
      <div className="atree__row atree__row--location">
        {onPick ? (
          <input
            type="checkbox"
            className="atree__pick"
            checked={picked?.has(node.location.id) ?? false}
            onChange={() => onPick(node.location.id)}
            aria-label={t`Select ${name} for a label`}
          />
        ) : null}
        {hasChildren ? (
          <Toggle
            open={open}
            onClick={() => toggle(key)}
            label={open ? t`Collapse ${name}` : t`Expand ${name}`}
          />
        ) : (
          <span className="atree__toggle-spacer" aria-hidden="true" />
        )}
        <Link to={`/locations/${node.location.id}`} className="atree__loc-name">
          {name}
        </Link>
        {node.location.code ? (
          <span className="atree__code ui-mono">{node.location.code}</span>
        ) : null}
        <span className="atree__count ui-muted">
          <Plural value={count} one="# asset" other="# assets" />
        </span>
      </div>
      {open && hasChildren ? (
        <ul className="atree">
          {node.children.map((child) => (
            <LocationBranch
              key={child.location.id}
              node={child}
              collapsed={collapsed}
              toggle={toggle}
              picked={picked}
              onPick={onPick}
            />
          ))}
          {node.assets.map((a) => (
            <AssetBranch key={a.asset.id} node={a} collapsed={collapsed} toggle={toggle} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function AssetBranch({
  node,
  collapsed,
  toggle,
  pathOf,
}: {
  node: AssetNode;
  collapsed: ReadonlySet<string>;
  toggle: (key: string) => void;
  pathOf?: (a: AssetRow) => string;
}) {
  const { t } = useLingui();
  const key = `a:${node.asset.id}`;
  const open = !collapsed.has(key);
  const name = node.asset.name;
  return (
    <li className="atree__item">
      <AssetLine
        asset={node.asset}
        path={pathOf?.(node.asset)}
        toggle={
          node.children.length > 0 ? (
            <Toggle
              open={open}
              onClick={() => toggle(key)}
              label={open ? t`Collapse ${name}` : t`Expand ${name}`}
            />
          ) : undefined
        }
      />
      {open && node.children.length > 0 ? (
        <ul className="atree">
          {node.children.map((child) => (
            <AssetBranch
              key={child.asset.id}
              node={child}
              collapsed={collapsed}
              toggle={toggle}
              pathOf={pathOf}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** One asset: status lamp, code, name (the link), location path. */
export function AssetLine({
  asset,
  path,
  toggle,
}: {
  asset: AssetRow;
  path?: string;
  toggle?: ReactNode;
}) {
  const labels = useAssetLabels();
  const tone = assetStatusTone(asset.status);
  const statusText = labels.status[asset.status as AssetStatus] ?? asset.status;
  return (
    <div className="atree__row" data-asset={asset.id}>
      <ScopedRowBox id={asset.id} label={asset.code ? `${asset.code} ${asset.name}` : asset.name} />
      {toggle ?? <span className="atree__toggle-spacer" aria-hidden="true" />}
      <Lamp
        state={tone === "neutral" ? "run" : tone}
        lit={tone !== "neutral"}
        label={statusText}
        className="atree__lamp"
      />
      <span className="atree__code ui-mono">{asset.code ?? "—"}</span>
      <Link to={`/assets/${asset.id}`} className="atree__name">
        {asset.name}
      </Link>
      {path ? <span className="atree__path ui-muted">{path}</span> : null}
    </div>
  );
}
