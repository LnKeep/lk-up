// `/work-orders` (plan 4.1, 4.2, 5.8; contracts §19, §20, §56): the live list from the replica —
// number, title, status lamp, priority, asset, assignee, due — with a Mine / All switch (Mine
// comes first when the signed-in person has an assignment; an operator's replica only ever holds
// their own work orders anyway) and the filter bar of contracts §56: search, Views, Filter, sort,
// count, Export CSV and Print, every filter in the URL (`lib/lists/work-orders.tsx` holds the
// filters, sorts and columns). "New work order" for technician and up (the matrix refuses
// operators). `?asset=<id>` narrows the list to one machine and its parts (the counters of the
// scan landing link here, contracts §39). The first hundred rows render, then "Show 100 more".
// Paper, not board: on a phone every row is two lines (settings/shared.tsx, docs/DESIGN_NAV.md 4a).
// Contracts §62: a round shows "+4" beside its main asset, and the asset filter finds it by any of
// its assets. Contracts §66.3: **PDF (zip)** in the bar (technician and up) — the sheets of the
// rows the filter shows, the first 100, one PDF each (`WoPdf.tsx`).
// Contracts §79: **Select** in the bar (technician and up) — a box per row, the sticky bar «N
// selected · Change… · Clear» and the bulk edits of `BulkWoChange.tsx`.
// Contracts §186: **New work order** is the header's one button (Import CSV beside it from 900 px,
// a row of the bar's ⋯ below), and Mine | All, Overdue, Today, On hold and Done are chips in the bar.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { EmptyState, PageHeader, type PageMenuItem } from "@lkup/ui";
import { useCallback, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { WoSelectionBar } from "../components/BulkWoChange.tsx";
import { HeaderPrimary, narrowOnly } from "../components/HeaderPrimary.tsx";
import { filterChip } from "../components/list/chips.ts";
import { FilterBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import type { ListChip } from "../components/list/ListChips.tsx";
import { ListEmpty } from "../components/list/ListEmpty.tsx";
import { SelectToggle, selectColumn } from "../components/list/Selection.tsx";
import { ShowMore } from "../components/list/ShowMore.tsx";
import { WithoutScanChip } from "../components/ScanConfirm.tsx";
import { WoPdfZipButton } from "../components/WoPdf.tsx";
import { TimerChip, useMyRunningTimer } from "../components/WorkTimer.tsx";
import { useWaitingForApproval } from "../lib/approvals.ts";
import { useCategories } from "../lib/categories.tsx";
import { holdReasonText, useHoldReasonDefs } from "../lib/hold-reasons.ts";
import {
  EMPTY_QUERY,
  filterValues,
  isNarrowed,
  type ListQuery,
  nextSort,
  serializeListQuery,
  withFilter,
} from "../lib/list-query.ts";
import { useListContext } from "../lib/lists/context.ts";
import {
  filterWorkOrders,
  sortWorkOrders,
  useWorkOrderListDef,
  WO_LIST_SPEC,
  type WoListRow,
  woListRow,
} from "../lib/lists/work-orders.tsx";
import { roundsByWorkOrder } from "../lib/rounds.ts";
import { doneWithoutScan, scanFactsByWorkOrder } from "../lib/scan-confirm.ts";
import { filterKeyOf, useSelection } from "../lib/selection.ts";
import { teamsOf, useTeams } from "../lib/teams.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { useLinkLines } from "../lib/wo-links.ts";
import { useTemplates } from "../lib/wo-templates.ts";
import {
  mayCreateWorkOrder,
  usePersonNames,
  useWoLabels,
  WoStatusBadge,
} from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import {
  fieldString,
  useActor,
  useLive,
  useReadsSomewhere,
  useReplica,
  useRole,
} from "../sync/replica.ts";
import { AdminTable, atLeast } from "./settings/shared.tsx";

type Scope = "mine" | "all";

/** The chips' numbers show only where they warn. */
const warn = (n: number): number | undefined => (n > 0 ? n : undefined);

/** «WO-12 Gearbox noise»: a row's box and its name in the bulk dialog. */
function woLabel(r: WoListRow): string {
  return r.number ? `${r.number} ${r.title}` : r.title;
}

export function WorkOrdersPage() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const personId = sync.personId;
  const { query: urlQuery, setQuery } = useListQuery(WO_LIST_SPEC);
  const states = useLive("work_order");
  // Contracts §62: the rounds' other assets ("+4" beside the main one; the asset filter).
  const roundRows = useReplica("work_order_asset");
  const rounds = useMemo(() => roundsByWorkOrder(roundRows), [roundRows]);
  const ctx = useListContext();
  const names = usePersonNames();
  const labels = useWoLabels();
  const timer = useMyRunningTimer();
  const mayCreate = mayCreateWorkOrder(useActor());
  const role = useRole();
  const manager = atLeast(role, "manager");
  // Contracts §68: the sheets are a read (viewers too); the server skips a site where the person
  // is an operator.
  const mayPrintPdf = useReadsSomewhere() === true;
  const categories = useCategories().live("work_order");
  // Contracts §69.4: the Team column and filter (`team=mine` = the person's teams).
  const teamData = useTeams();
  // Contracts §77.4: the Template filter (templates the replica holds, deleted ones too).
  const templateData = useTemplates();
  const myTeams = useMemo(
    () => new Set(teamsOf(teamData.live, personId).map((team) => team.id)),
    [teamData, personId],
  );
  const scheduleStates = useLive("pm_schedule");
  const schedules = useMemo(
    () =>
      scheduleStates
        .map((s) => ({ id: s.entity_id, title: fieldString(s, "title") ?? "" }))
        .sort((a, b) => a.title.localeCompare(b.title)),
    [scheduleStates],
  );
  const [chosen, setChosen] = useState<Scope | null>(null);
  // Contracts §78.4, §78.5: who waits for a manager's approval, and the hold's words.
  const waiting = useWaitingForApproval(states);
  const holdDefs = useHoldReasonDefs();
  // Contracts §96.4: the scans the work orders have (the «Without scan» chip).
  const scanRows = useReplica("scan_confirmation");
  const scanFacts = useMemo(() => scanFactsByWorkOrder(scanRows), [scanRows]);
  // Contracts §97.3: the parents (a live child link) and the duplicates, for the Links filter.
  const linkLines = useLinkLines();
  const linked = useMemo(() => {
    const parents = new Set<string>();
    const duplicates = new Set<string>();
    for (const l of linkLines) {
      if (l.kind === "parent_of") parents.add(l.from);
      else if (l.kind === "duplicate_of") duplicates.add(l.from);
    }
    return { parents, duplicates };
  }, [linkLines]);

  const rows = useMemo(
    () =>
      states.map((s) =>
        woListRow(s, {
          assetLabel: ctx.places.assetLabel,
          personName: (id) => names.get(id) ?? id,
          roundAssets: (id) => rounds.get(id),
          teamName: (id) => teamData.byId.get(id)?.name ?? "",
          holdLabel: (s) =>
            holdReasonText(s.fields, holdDefs, labels.holdReason, (label) => t`${label} (removed)`),
          waitingApproval: (id) => waiting.has(id),
          withoutScan: (s) =>
            doneWithoutScan(
              {
                status: String(s.fields.status ?? "open"),
                require_scan: s.fields.require_scan,
                asset_id: typeof s.fields.asset_id === "string" ? s.fields.asset_id : null,
              },
              scanFacts.get(s.entity_id) ?? [],
            ),
          links: (id) => ({
            hasChildren: linked.parents.has(id),
            isDuplicate: linked.duplicates.has(id),
          }),
        }),
      ),
    [states, ctx.places, names, rounds, teamData, holdDefs, labels, t, waiting, scanFacts, linked],
  );
  const hasMine = useMemo(() => rows.some((r) => r.assigneeId === personId), [rows, personId]);
  // Mine / All is the assignee filter; with no assignee in the URL the page opens on Mine when
  // the person has an assignment, as before contracts §56.
  // Contracts §78.4: the home board's «Waiting for approval» opens everyone's, not Mine.
  // Contracts §97.3: so does the Links filter.
  const implicitMine =
    filterValues(urlQuery, "assignee").length === 0 &&
    filterValues(urlQuery, "approval").length === 0 &&
    filterValues(urlQuery, "links").length === 0 &&
    (chosen === "mine" || (chosen === null && hasMine));
  const query = useMemo(
    () => (implicitMine ? withFilter(urlQuery, "assignee", ["me"]) : urlQuery),
    [urlQuery, implicitMine],
  );
  const update = useCallback(
    (next: ListQuery) => {
      if (filterValues(next, "assignee").length === 0) setChosen("all");
      setQuery(next);
    },
    [setQuery],
  );
  const filterInputs = useMemo(
    () => ({
      personId,
      now: Date.now(),
      zoneOf: ctx.zoneOf,
      places: ctx.places,
      myTeams,
    }),
    [personId, ctx, myTeams],
  );
  const shown = useMemo(
    () => sortWorkOrders(filterWorkOrders(rows, query, filterInputs), query.sort),
    [rows, query, filterInputs],
  );
  // Contracts §186.3: Overdue's number is what a tap on it shows.
  const overdueCount = useMemo(
    () => filterWorkOrders(rows, withFilter(query, "due", ["overdue"]), filterInputs).length,
    [rows, query, filterInputs],
  );
  const def = useWorkOrderListDef({
    personId,
    people: names,
    assets: ctx.assetOptions,
    locations: ctx.locationOptions,
    categories,
    teams: teamData.live,
    templates: templateData.all,
    schedules,
    manager,
    zoneOf: ctx.zoneOf,
  });
  const paged = usePaged(shown, serializeListQuery(query, WO_LIST_SPEC));
  // Contracts §79.1: the selection, cleared by a filter change (not by a sort).
  const selection = useSelection(filterKeyOf(query, WO_LIST_SPEC));
  const byId = useMemo(() => new Map(states.map((s) => [s.entity_id, s])), [states]);

  const assignee = filterValues(query, "assignee");
  const mine = assignee.length === 1 && assignee[0] === "me";
  const assetFilter = filterValues(urlQuery, "asset");
  const oneAsset = assetFilter.length === 1 ? (assetFilter[0] ?? null) : null;
  const assetName = ctx.places.assetLabel(oneAsset);
  const rest = serializeListQuery(withFilter(urlQuery, "asset", []), WO_LIST_SPEC);
  const withoutAsset = `/work-orders${rest ? `?${rest}` : ""}`;
  const onlyKey = (key: string) =>
    Object.keys(query.filters).length === 1 && filterValues(query, key).length > 0 && !query.q;
  /** The list is narrowed by a filter, a search or a sort (the URL's or the page's own). */
  const narrowed = isNarrowed(query);
  // Contracts §186.1: New work order is the header's one button; the import of the old system's
  // history (§82, a manager's) is beside it from 900 px and a row of the bar's ⋯ below.
  const newButton = mayCreate ? (
    <HeaderPrimary to="/work-orders/new" label={t`New work order`} short={t`New`} />
  ) : undefined;
  const moreItems: PageMenuItem[] =
    mayCreate && manager
      ? [{ key: "import", label: t`Import CSV`, onSelect: () => navigate("/work-orders/import") }]
      : [];
  const importButton =
    moreItems.length > 0 ? (
      <Link to="/work-orders/import" className="ui-btn ui-btn--secondary">
        {t`Import CSV`}
      </Link>
    ) : undefined;
  // Contracts §186.3: the chips write the filters the Filter sheet writes. Mine and All are a pair
  // (a tap on the lit one stays); the others switch off on a second tap.
  const mineChip = filterChip(query, "assignee", ["me"]);
  const allChip = filterChip(query, "assignee", []);
  const overdueChip = filterChip(query, "due", ["overdue"]);
  const todayChip = filterChip(query, "due", ["today"]);
  const holdChip = filterChip(query, "status", ["on_hold"]);
  const doneChip = filterChip(query, "status", ["done"]);
  const scopeChips: ListChip[] = [
    {
      key: "mine",
      label: t`Mine`,
      active: mineChip.active,
      field: "assignee",
      onSelect: () => {
        setChosen("mine");
        update(withFilter(query, "assignee", ["me"]));
      },
    },
    {
      key: "all",
      label: t`All`,
      active: allChip.active,
      onSelect: () => update(allChip.next),
    },
    {
      key: "overdue",
      label: t`Overdue`,
      count: warn(overdueCount),
      active: overdueChip.active,
      field: "due",
      onSelect: () => update(overdueChip.next),
    },
    {
      key: "today",
      label: t`Today`,
      active: todayChip.active,
      field: "due",
      onSelect: () => update(todayChip.next),
    },
    {
      key: "on-hold",
      label: t`On hold`,
      active: holdChip.active,
      field: "status",
      onSelect: () => update(holdChip.next),
    },
    {
      key: "done",
      label: t`Done`,
      active: doneChip.active,
      field: "status",
      onSelect: () => update(doneChip.next),
    },
  ];
  const sortDir = (key: string) => def.sorts.find((s) => s.key === key)?.defaultDir ?? "asc";
  // One formatter per zone for the hundred rows on screen.
  const formats = new Map<string, Intl.DateTimeFormat>();
  const format = (zone: string) => {
    let f = formats.get(zone);
    if (!f) {
      f = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeZone: zone });
      formats.set(zone, f);
    }
    return f;
  };
  const date = (r: WoListRow) => {
    if (r.due === null) return null;
    const zone = ctx.zoneOf(r.siteId);
    return <span data-date={dateInZone(r.due, zone)}>{format(zone).format(r.due)}</span>;
  };

  return (
    <>
      <PageHeader
        title={t`Work orders`}
        description={t`Everything the technicians are working on, by status and priority.`}
        actions={newButton}
        wideActions={importButton}
        // No bar on an empty list: the rail's ⋯ carries the import below 900 px.
        menu={states.length === 0 ? narrowOnly(moreItems) : undefined}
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
      {states.length === 0 ? (
        <EmptyState
          title={<Trans>No work orders yet</Trans>}
          description={<Trans>Triage a request or create a work order to see it here.</Trans>}
        />
      ) : (
        <>
          <FilterBar
            def={def}
            query={query}
            onChange={update}
            rows={shown}
            rowKey={(r) => r.id}
            title={t`Work orders`}
            searchPlaceholder={t`Number, title or asset`}
            // The asset line is its own; Mine, Overdue, Today, On hold and Done are chips that stand
            // for their filter (contracts §186.3), so they raise no × chip.
            hideChips={oneAsset ? ["asset"] : []}
            chips={{ items: scopeChips, label: t`Which work orders`, testId: "wo-scope" }}
            moreExtra={moreItems}
            count={<Plural value={shown.length} one="# work order" other="# work orders" />}
            countTestId="wo-count"
            actions={
              <>
                {mayPrintPdf ? <WoPdfZipButton ids={shown.map((r) => r.id)} /> : null}
                {mayCreate ? <SelectToggle selection={selection} /> : null}
              </>
            }
          />
          <AdminTable
            caption={t`Work orders`}
            className="wo-list"
            // Contracts §138.4: the empty row says why and offers the way out.
            empty={
              <ListEmpty
                text={
                  mine && onlyKey("assignee")
                    ? t`Nothing assigned to you yet.`
                    : onlyKey("category")
                      ? t`No work order of this category.`
                      : onlyKey("team")
                        ? t`No work order of this team.`
                        : narrowed
                          ? t`No work order matches these filters.`
                          : t`No work orders to show.`
                }
                action={
                  mine && onlyKey("assignee")
                    ? {
                        label: t`Show all`,
                        onClick: () => update(withFilter(query, "assignee", [])),
                        testId: "empty-show-all",
                      }
                    : narrowed
                      ? {
                          label: t`Reset filters`,
                          onClick: () => update(EMPTY_QUERY),
                          testId: "empty-reset",
                        }
                      : undefined
                }
              />
            }
            rows={paged.shown}
            rowKey={(r) => r.id}
            lead={selectColumn(selection, (r: WoListRow) => r.id, woLabel, t`Select`)}
            sort={{
              key: query.sort?.key ?? null,
              dir: query.sort?.dir ?? "asc",
              onSort: (key) => update({ ...query, sort: nextSort(query.sort, key, sortDir(key)) }),
            }}
            columns={[
              {
                key: "number",
                header: t`Number`,
                mono: true,
                sortKey: "number",
                render: (r) => r.number ?? <span className="ui-muted">{t`pending`}</span>,
              },
              {
                key: "title",
                header: t`Title`,
                render: (r) => (
                  <>
                    <Link to={`/work-orders/${r.id}`} className="wo-list__title">
                      {r.title}
                    </Link>
                    {/* Contracts §64: the viewer's timer runs on it. */}
                    {timer?.work_order_id === r.id ? <TimerChip /> : null}
                  </>
                ),
              },
              {
                key: "status",
                header: t`Status`,
                phone: "meta",
                render: (r) => (
                  <>
                    <WoStatusBadge status={r.status} />
                    {r.withoutScan ? <WithoutScanChip /> : null}
                  </>
                ),
              },
              {
                // Contracts §78.5: the hold's words (a configurable reason's label).
                key: "hold",
                header: t`Hold reason`,
                phone: "hide",
                render: (r) =>
                  r.holdLabel ? (
                    <span data-testid="wo-list-hold">{r.holdLabel}</span>
                  ) : (
                    <span className="ui-muted">—</span>
                  ),
              },
              {
                key: "priority",
                header: t`Priority`,
                phone: "end",
                sortKey: "priority",
                render: (r) => (
                  <span className="wo-priority" data-priority={r.priority}>
                    {labels.priority[r.priority]}
                  </span>
                ),
              },
              {
                key: "asset",
                header: t`Asset`,
                phone: "hide",
                render: (r) =>
                  r.roundAssetIds ? (
                    <>
                      {r.assetLabel || <span className="ui-muted">—</span>}{" "}
                      <span
                        className="ui-mono ui-muted"
                        data-testid="wo-round-more"
                        title={t`${r.roundAssetIds.length} more assets in this round`}
                      >
                        +{r.roundAssetIds.length}
                      </span>
                    </>
                  ) : (
                    r.assetLabel || <span className="ui-muted">—</span>
                  ),
              },
              {
                key: "assignee",
                header: t`Assignee`,
                phone: "meta",
                render: (r) => r.assigneeName || <span className="ui-muted">{t`Unassigned`}</span>,
              },
              {
                // Contracts §69.4: the team beside the assignee.
                key: "team",
                header: t`Team`,
                phone: "hide",
                render: (r) =>
                  r.teamName ? (
                    <span data-testid="wo-list-team">{r.teamName}</span>
                  ) : (
                    <span className="ui-muted">—</span>
                  ),
              },
              {
                key: "due",
                header: t`Due`,
                phone: "meta",
                sortKey: "due",
                render: (r) => date(r) ?? <span className="ui-muted">—</span>,
              },
            ]}
          />
          <ShowMore paged={paged} />
          <WoSelectionBar selection={selection} shown={shown} states={byId} zoneOf={ctx.zoneOf} />
        </>
      )}
    </>
  );
}
