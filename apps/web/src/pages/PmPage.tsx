// `/pm` (plan 3.3 items 6–7, 4.2; contracts §24, §56): the preventive maintenance schedules of
// the person's sites from the replica — title, asset, every N units, fixed or floating, the next
// due date (site time), assignee, active or paused — active ones first, soonest due first, with
// the filter bar of contracts §56 (Views, Filter by active, asset with its parts, assignee, next
// due, mode; sort by due or title; count, Export CSV, Print; all in the URL). Managers and up get
// **New schedule** (the matrix); technicians read; operators never receive schedules, so they get
// a note instead of an empty list. `?asset=<id>` narrows the list to one machine (the scan
// landing's counter links here, contracts §39).
// A meter schedule (contracts §54) shows "Every 250 h · Meter" and its due value with the forecast
// (`PmMeterSummary.tsx`); its CSV and print rows read the same, with the meter's unit (§58.6).
// Contracts §98.2: a schedule another one absorbs reads «absorbed by Monthly service» under Repeats.
// Contracts §79.3: **Select** in the bar (managers) and bulk Change… of the assignee, the team,
// active / paused and the interval (`BulkPmChange.tsx`).
// Contracts §186.1: **New schedule** («New» on a phone) is the header's one button; Import CSV is
// beside it from 900 px and a row of the bar's ⋯ below.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { pmPlanOf, pmZone } from "@lkup/schema";
import { EmptyState, PageHeader, type PageMenuItem } from "@lkup/ui";
import { useMemo } from "react";
import { Link, useNavigate } from "react-router";
import { PmSelectionBar } from "../components/BulkPmChange.tsx";
import { HeaderPrimary, narrowOnly } from "../components/HeaderPrimary.tsx";
import { FilterBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import { SelectToggle, selectColumn } from "../components/list/Selection.tsx";
import { ShowMore } from "../components/list/ShowMore.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { PmListMeterDue, PmListMeterRepeats } from "../components/PmMeterSummary.tsx";
import { useMeterReadings } from "../components/PmTriggerFields.tsx";
import { filterValues, nextSort, serializeListQuery, withFilter } from "../lib/list-query.ts";
import { useListContext } from "../lib/lists/context.ts";
import {
  filterSchedules,
  PM_LIST_SPEC,
  type PmListRow,
  sortSchedules,
  usePmListDef,
} from "../lib/lists/pm.tsx";
import { currentDueOf, lastDueOf, mayPlanPm } from "../lib/pm.ts";
import { absorbedByIndex } from "../lib/pm-groups.ts";
import { Every, PmActiveBadge, usePmLabels } from "../lib/pm-labels.tsx";
import { meterDueOf } from "../lib/pm-meter.ts";
import { filterKeyOf, useSelection } from "../lib/selection.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReadsSomewhere, useStore } from "../sync/replica.ts";
import { AdminTable } from "./settings/shared.tsx";

export function PmPage() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const reads = useReadsSomewhere();
  const actor = useActor();
  const store = useStore();
  const { query, setQuery } = useListQuery(PM_LIST_SPEC);
  const schedules = useLive("pm_schedule");
  const sites = useLive("site");
  const ctx = useListContext();
  const names = usePersonNames();
  const labels = usePmLabels();
  const mayCreate = mayPlanPm(actor);
  const def = usePmListDef({ personId: sync.personId, people: names, assets: ctx.assetOptions });
  const { meters, readingsOf } = useMeterReadings();

  const rows = useMemo(() => {
    const zones = new Map(sites.map((s) => [s.entity_id, pmZone(s.fields.timezone)]));
    // Contracts §98.2: «absorbed by Monthly» on the schedules another one absorbs.
    const absorbedBy = absorbedByIndex(schedules);
    const out: PmListRow[] = [];
    for (const s of schedules) {
      const plan = pmPlanOf(s.fields);
      const meter = s.fields.mode === "meter" ? s.fields : null;
      if (!plan && !meter) continue;
      const siteId = fieldString(s, "site_id") ?? "";
      const zone = zones.get(siteId) ?? "UTC";
      const assetId = fieldString(s, "asset_id");
      const assigneeId = fieldString(s, "assignee_id");
      // Contracts §58.6: the meter's unit and the due value, for the CSV and the print view
      const meterRow = meter ? meters.find((m) => m.id === meter.meter_id) : undefined;
      out.push({
        id: s.entity_id,
        title: fieldString(s, "title") ?? "",
        siteId,
        assetId,
        asset: assetId ? ctx.places.assetLabel(assetId) || assetId : null,
        count: plan?.interval_count ?? 1,
        unit: plan?.interval_unit ?? "year",
        mode: meter ? "meter" : (plan?.mode ?? "fixed"),
        meter,
        due: currentDueOf(s.fields, lastDueOf(store?.lookup ?? null, s.fields), zone),
        zone,
        assigneeId,
        assignee: assigneeId ? (names.get(assigneeId) ?? assigneeId) : null,
        active: plan?.active ?? s.fields.active !== false,
        ...(absorbedBy.has(s.entity_id) ? { absorbedBy: absorbedBy.get(s.entity_id) } : {}),
        ...(meter
          ? {
              meterUnit: meterRow?.unit ?? "",
              meterDue: meterDueOf(meter, meterRow ? readingsOf(meterRow.id) : [])?.due ?? null,
            }
          : {}),
      });
    }
    return out;
  }, [schedules, sites, ctx.places, names, store, meters, readingsOf]);
  const shown = useMemo(
    () =>
      sortSchedules(
        filterSchedules(rows, query, {
          personId: sync.personId,
          now: Date.now(),
          places: ctx.places,
        }),
        query.sort,
      ),
    [rows, query, sync.personId, ctx.places],
  );
  const paged = usePaged(shown, serializeListQuery(query, PM_LIST_SPEC));
  // Contracts §79.1: the selection, cleared by a filter change (not by a sort).
  const selection = useSelection(filterKeyOf(query, PM_LIST_SPEC));
  const byId = useMemo(() => new Map(schedules.map((s) => [s.entity_id, s])), [schedules]);
  const assetFilter = filterValues(query, "asset");
  const oneAsset = assetFilter.length === 1 ? (assetFilter[0] ?? null) : null;
  const assetName = ctx.places.assetLabel(oneAsset);
  const rest = serializeListQuery(withFilter(query, "asset", []), PM_LIST_SPEC);
  const withoutAsset = `/pm${rest ? `?${rest}` : ""}`;

  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  // The empty list's own way out keeps both buttons.
  const newButton = mayCreate ? (
    <>
      <Link to="/pm/import" className="ui-btn ui-btn--secondary">
        {t`Import CSV`}
      </Link>
      <Link to="/pm/new" className="ui-btn ui-btn--primary">
        {t`New schedule`}
      </Link>
    </>
  ) : undefined;
  const moreItems: PageMenuItem[] = mayCreate
    ? [{ key: "import", label: t`Import CSV`, onSelect: () => navigate("/pm/import") }]
    : [];
  // `noBar`: the page shows no filter bar, so the rail's ⋯ carries the rows below 900 px.
  const headerOf = (noBar: boolean) => (
    <>
      <PageHeader
        title={t`Preventive maintenance`}
        label={t`PM`}
        description={t`Fixed and floating schedules with checklists: pass/fail, text, readings with limits, photos.`}
        actions={
          mayCreate ? (
            <HeaderPrimary to="/pm/new" label={t`New schedule`} short={t`New`} />
          ) : undefined
        }
        wideActions={
          mayCreate ? (
            <Link to="/pm/import" className="ui-btn ui-btn--secondary">
              {t`Import CSV`}
            </Link>
          ) : undefined
        }
        menu={noBar ? narrowOnly(moreItems) : undefined}
      />
      {oneAsset ? (
        <p className="wo-list__filter" data-testid="asset-filter">
          <Trans>
            On <strong>{assetName || t`a machine not on this device`}</strong>
          </Trans>
          {" · "}
          <Link to={withoutAsset}>
            <Trans>Show all</Trans>
          </Link>
        </p>
      ) : null}
    </>
  );
  // Contracts §68: by the sites where the person reads (an operator everywhere: the empty state).
  if (reads === false) {
    return (
      <>
        {headerOf(true)}
        <EmptyState
          title={<Trans>Managers plan preventive maintenance</Trans>}
          description={
            <Trans>Checks planned for you show up under Work orders, with their checklist.</Trans>
          }
          action={
            <Link to="/work-orders" className="ui-btn ui-btn--secondary">
              {t`Work orders`}
            </Link>
          }
        />
      </>
    );
  }
  if (rows.length === 0 && Object.keys(query.filters).length === 0) {
    return (
      <>
        {headerOf(true)}
        <EmptyState
          title={<Trans>No schedules yet</Trans>}
          description={<Trans>Create a schedule for an asset to plan its first check.</Trans>}
          action={newButton}
        />
      </>
    );
  }
  const dateFormat = (ms: number, zone: string) =>
    new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeZone: zone }).format(ms);
  return (
    <>
      {headerOf(false)}
      <FilterBar
        def={def}
        query={query}
        onChange={setQuery}
        rows={shown}
        rowKey={(r) => r.id}
        title={t`PM schedules`}
        hideChips={oneAsset ? ["asset"] : []}
        count={<Plural value={shown.length} one="# schedule" other="# schedules" />}
        countTestId="pm-count"
        actions={mayCreate ? <SelectToggle selection={selection} /> : undefined}
        moreExtra={moreItems}
      />
      <AdminTable
        caption={t`PM schedules`}
        className="wo-list pm-list"
        empty={t`No schedules to show.`}
        rows={paged.shown}
        rowKey={(r) => r.id}
        lead={selectColumn(
          selection,
          (r: PmListRow) => r.id,
          (r) => r.title,
          t`Select`,
        )}
        sort={{
          key: query.sort?.key ?? null,
          dir: query.sort?.dir ?? "asc",
          onSort: (key) =>
            setQuery({
              ...query,
              sort: nextSort(
                query.sort,
                key,
                def.sorts.find((s) => s.key === key)?.defaultDir ?? "asc",
              ),
            }),
        }}
        columns={[
          {
            key: "title",
            header: t`Title`,
            sortKey: "title",
            render: (r) => (
              <Link to={`/pm/${r.id}`} className="wo-list__title">
                {r.title}
              </Link>
            ),
          },
          {
            key: "asset",
            header: t`Asset`,
            phone: "meta",
            render: (r) => r.asset ?? <span className="ui-muted">{t`No asset`}</span>,
          },
          {
            key: "every",
            header: t`Repeats`,
            render: (r) =>
              r.meter ? (
                <PmListMeterRepeats fields={r.meter} />
              ) : (
                <>
                  <Every count={r.count} unit={r.unit} />
                  <span className="ui-muted pm-list__mode">
                    {" · "}
                    {labels.mode[r.mode as "fixed" | "floating"]}
                  </span>
                  {r.absorbedBy ? <AbsorbedBy titles={r.absorbedBy} /> : null}
                </>
              ),
          },
          {
            key: "due",
            header: t`Next due`,
            sortKey: "due",
            render: (r) =>
              r.meter ? (
                <PmListMeterDue fields={r.meter} zone={r.zone} />
              ) : r.due === null ? (
                "—"
              ) : (
                <span data-date={dateInZone(r.due, r.zone)}>{dateFormat(r.due, r.zone)}</span>
              ),
          },
          {
            key: "assignee",
            header: t`Assignee`,
            phone: "meta",
            render: (r) => r.assignee ?? <span className="ui-muted">{t`Unassigned`}</span>,
          },
          {
            key: "active",
            header: t`Status`,
            phone: "end",
            render: (r) => <PmActiveBadge active={r.active} />,
          },
        ]}
      />
      <ShowMore paged={paged} />
      <PmSelectionBar selection={selection} shown={shown} states={byId} />
    </>
  );
}

/** «absorbed by Monthly service» (contracts §98.2): the schedules whose work order takes its dates. */
function AbsorbedBy({ titles }: { titles: readonly string[] }) {
  const names = titles.join(", ");
  return (
    <span className="ui-muted pm-list__absorbed" data-testid="pm-absorbed-by">
      <Trans>absorbed by {names}</Trans>
    </span>
  );
}
