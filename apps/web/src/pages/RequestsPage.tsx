// `/requests` (plan 4.1, 4.2; contracts §22, §56). Operators see **My requests** — what they
// reported, with its status — and **Report a problem**; technicians see every request of their
// sites and may report too; managers and admins get the triage view: tabs New / Accepted / Merged
// / Rejected (New first) with number, title, asset, reporter, age and priority — the tabs are the
// status filter, so a tab is in the URL like every other filter. The filter bar (contracts §56):
// Views, Filter (priority, asset with its parts, location subtree, reporter, reported in a
// period; status outside triage), sort, count, Export CSV and Print. The replica already holds
// only what the person may read (the matrix), so the lists are plain filters over it.
// `?asset=<id>` narrows every list to one machine (the counters of the scan landing link here,
// contracts §39); a request on a place without a machine shows "Location: …" in the asset column.
// Remarks (contracts §165, I.1b, I.1c) are not requests: they have their own list, `?kind=remark`
// (with `&asset=` for one machine), reached by the **Remarks** tab of the triage view, the
// Requests | Remarks switch of a technician or the **My requests | Remarks** switch of an operator
// (and by the scan landing's «All remarks»). No remark is in a status tab, in My requests or in a count.
// Contracts §186: **Report a problem** («Report» on a phone) is the header's one button, and the
// tabs and the switch are chips (`ListChips role="tablist"`) in the filter bar, or alone where
// the page shows no bar.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  canWrite,
  REQUEST_STATUSES,
  type RequestStatus,
  roleAt,
  roleAtLeast,
  switchedOff,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { EmptyState, PageHeader } from "@lkup/ui";
import { useMemo } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { FloorOnlyTag } from "../components/FloorOnlyTag.tsx";
import { HeaderPrimary } from "../components/HeaderPrimary.tsx";
import { FilterBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import { type ListChip, ListChips, type ListChipsProps } from "../components/list/ListChips.tsx";
import { ShowMore } from "../components/list/ShowMore.tsx";
import type { ListDef } from "../components/list/types.ts";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { RemarkAnswerNote } from "../components/RemarkAnswer.tsx";
import {
  EMPTY_QUERY,
  filterValues,
  type ListQuery,
  nextSort,
  parseListQuery,
  serializeListQuery,
  withFilter,
} from "../lib/list-query.ts";
import { useListContext } from "../lib/lists/context.ts";
import {
  filterRequests,
  REQUEST_LIST_SPEC,
  type RequestListRow,
  requestListRow,
  sortRequests,
  useRequestListDef,
} from "../lib/lists/requests.tsx";
import {
  isPlainRequest,
  listRemarks,
  REMARK_LIST_SPEC,
  type RemarkRow,
  remarkAnswer,
  remarkRows,
  remarksListPath,
} from "../lib/remarks.ts";
import {
  formatAge,
  RequestStatusBadge,
  useReporterName,
  useRequestStatusLabels,
} from "../lib/requests.tsx";
import { usePersonNames, useWoLabels } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica, useRole } from "../sync/replica.ts";
import { type AdminColumn, AdminTable } from "./settings/shared.tsx";

export function RequestsPage() {
  const { t } = useLingui();
  const sync = useSync();
  const role = useRole();
  const { query, setQuery } = useListQuery(REQUEST_LIST_SPEC);
  const allRequests = useLive("request");
  const ctx = useListContext();
  const names = usePersonNames();
  const anonymous = t`Anonymous`;
  const someone = t`Someone`;
  const reporter = useMemo(
    () => (state: EditableState) => {
      const id = fieldString(state, "reporter_id");
      // Contracts §124.2: a reporter whose row this replica does not hold is «Someone», not an id.
      if (id) return names.get(id) ?? someone;
      return fieldString(state, "reporter_name") ?? anonymous;
    },
    [names, anonymous, someone],
  );
  const operator = role === "operator";
  const actor = useActor();
  // Contracts §118.6: the triage view is for a manager where a site lets them triage — a site where
  // they are a manager and their custom role has not taken `triage_requests` away.
  const triage = (actor?.site_ids ?? []).some(
    (s) =>
      actor &&
      roleAtLeast(roleAt(actor, s), "manager") &&
      !switchedOff(actor, "triage_requests", s),
  );
  const mayReport = (actor?.site_ids ?? []).some(
    (site_id) =>
      actor !== null &&
      canWrite(actor, "request", "create", { site_id, reporter_id: actor.person_id }).ok,
  );
  const personId = sync.personId;
  const { search } = useLocation();
  const navigate = useNavigate();

  const where = useWhereText(ctx.places.assetLabel, ctx.places.locationName);
  const rows = useMemo(
    () =>
      allRequests
        // Contracts §165.7: a remark is never a request of these lists — not in New or To triage,
        // not in My requests (its own list is the Remarks tab).
        .filter(isPlainRequest)
        // An operator's replica holds only what they reported (and the site's remarks, left out
        // above); the filter repeats the matrix.
        .filter((r) => !operator || r.fields.reporter_id === personId)
        .map((s) => requestListRow(s, { where, reporter })),
    [allRequests, operator, personId, where, reporter],
  );
  // The Remarks list: `?kind=remark`. The replica holds what this person may read, floor-only ones
  // only where the matrix lets them (never a manager's), so nothing is dropped here by role.
  const remarkView = filterValues(parseListQuery(search, REMARK_LIST_SPEC), "kind")[0] === "remark";
  // Who: the person's row where this device holds it, else the name the remark carries (§165.1) —
  // an operator reads no colleague's person row.
  const remarkReporter = useReporterName();
  const def = useRequestListDef({
    personId,
    people: names,
    assets: ctx.assetOptions,
    locations: ctx.locationOptions,
    triage,
    operator,
    zoneOf: ctx.zoneOf,
  });
  const assetFilter = filterValues(query, "asset");
  const oneAsset = assetFilter.length === 1 ? (assetFilter[0] ?? null) : null;
  const assetName = ctx.places.assetLabel(oneAsset);
  const rest = serializeListQuery(withFilter(query, "asset", []), REQUEST_LIST_SPEC);
  const withoutAsset = remarkView ? remarksListPath(null) : `/requests${rest ? `?${rest}` : ""}`;
  // The tabs keep the machine the page is narrowed to and drop the other filters.
  const openRemarks = () => navigate(remarksListPath(oneAsset), { replace: true });
  const openRequests = (status?: RequestStatus) => {
    const base = withFilter(EMPTY_QUERY, "asset", assetFilter);
    const next = serializeListQuery(
      status ? withFilter(base, "status", [status]) : base,
      REQUEST_LIST_SPEC,
    );
    navigate({ pathname: "/requests", search: next ? `?${next}` : "" }, { replace: true });
  };

  // Contracts §68.1: a viewer everywhere reports nothing in the app.
  const reportButton = mayReport ? (
    <HeaderPrimary
      to="/requests/new"
      label={t`Report a problem`}
      short={t`Report`}
      testId="report-problem"
    />
  ) : undefined;
  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  return (
    <>
      <PageHeader
        title={operator ? (remarkView ? t`Remarks` : t`My requests`) : t`Requests`}
        description={
          remarkView
            ? t`What operators told the mechanics.`
            : triage
              ? t`Problems reported from the floor, waiting for triage.`
              : operator
                ? t`Problems you reported and what became of them.`
                : t`Problems reported on your sites.`
        }
        actions={reportButton}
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
      {remarkView ? (
        <RemarksView
          rows={listRemarks(
            remarkRows(allRequests, { where, reporter: remarkReporter }),
            assetFilter.length > 0 ? ctx.places.assetSet(assetFilter) : null,
          )}
          tabs={triage ? "triage" : "switch"}
          mine={operator}
          onRequests={openRequests}
        />
      ) : triage ? (
        <TriageView
          rows={rows}
          query={query}
          setQuery={setQuery}
          def={def}
          hideAsset={oneAsset !== null}
          onRemarks={openRemarks}
        />
      ) : (
        <ReportedList
          rows={rows}
          query={query}
          setQuery={setQuery}
          def={def}
          mine={operator}
          hideAsset={oneAsset !== null}
          onRemarks={openRemarks}
        />
      )}
    </>
  );
}

/** The asset column: `A-0042 · Press 4`, or "Location: Hall 1" for a report on a place (§39). */
function useWhereText(
  assetLabel: (id: string | null) => string,
  locationName: (id: string | null) => string,
): (assetId: string | null, locationId: string | null) => string {
  const { t } = useLingui();
  return useMemo(
    () => (assetId, locationId) => {
      const asset = assetLabel(assetId);
      if (asset) return asset;
      const place = locationName(locationId);
      return place ? t`Location: ${place}` : "—";
    },
    [assetLabel, locationName, t],
  );
}

interface ListProps {
  rows: RequestListRow[];
  query: ListQuery;
  setQuery: (next: ListQuery) => void;
  def: ListDef<RequestListRow>;
  hideAsset: boolean;
}

function useFiltered(rows: readonly RequestListRow[], query: ListQuery, ignore: string[] = []) {
  const { personId } = useSync();
  const ctx = useListContext();
  const key = ignore.join(",");
  return useMemo(
    () =>
      filterRequests(
        rows,
        query,
        { personId, now: Date.now(), zoneOf: ctx.zoneOf, places: ctx.places },
        key ? key.split(",") : [],
      ),
    [rows, query, personId, ctx, key],
  );
}

function useColumns(triage: boolean): AdminColumn<RequestListRow>[] {
  const { t, i18n } = useLingui();
  const woLabels = useWoLabels();
  const now = Date.now();
  const columns: AdminColumn<RequestListRow>[] = [
    {
      key: "number",
      header: t`Number`,
      mono: true,
      render: (r) => r.number ?? "—",
    },
    {
      key: "title",
      header: t`Title`,
      render: (r) => (
        <Link to={`/requests/${r.id}`} className="wo-list__title">
          {r.title}
        </Link>
      ),
    },
  ];
  if (!triage) {
    columns.push({
      key: "status",
      header: t`Status`,
      phone: "meta",
      render: (r) => <RequestStatusBadge status={r.status} />,
    });
  }
  columns.push({ key: "asset", header: t`Asset`, phone: "meta", render: (r) => r.where });
  if (triage) {
    columns.push({
      key: "reporter",
      header: t`Reporter`,
      phone: "meta",
      render: (r) => r.reporterName,
    });
  }
  const age: AdminColumn<RequestListRow> = {
    key: "age",
    header: t`Reported`,
    phone: "meta",
    sortKey: "created",
    render: (r) => formatAge(r.created, now, i18n.locale),
  };
  const priority: AdminColumn<RequestListRow> = {
    key: "priority",
    header: t`Priority`,
    phone: "end",
    sortKey: "priority",
    render: (r) => (
      <span className="wo-priority" data-priority={r.priority}>
        {woLabels.priority[r.priority]}
      </span>
    ),
  };
  // The triage view keeps its order (… reporter, age, priority); the reported list shows the
  // priority before the age, as before.
  columns.push(...(triage ? [age, priority] : [priority, age]));
  return columns;
}

function sortProps(
  def: ListDef<RequestListRow>,
  query: ListQuery,
  setQuery: (next: ListQuery) => void,
) {
  return {
    key: query.sort?.key ?? null,
    dir: query.sort?.dir ?? ("asc" as const),
    onSort: (key: string) =>
      setQuery({
        ...query,
        sort: nextSort(query.sort, key, def.sorts.find((s) => s.key === key)?.defaultDir ?? "asc"),
      }),
  };
}

/**
 * Operator (their own) and technician (the site's): one list, the status on every row. Both have the
 * switch above it: Requests | Remarks, an operator's first tab is My requests.
 */
function ReportedList({
  rows,
  query,
  setQuery,
  def,
  mine,
  hideAsset,
  onRemarks,
}: ListProps & { mine: boolean; onRemarks: () => void }) {
  const { t } = useLingui();
  const filtered = useFiltered(rows, query);
  const shown = useMemo(() => sortRequests(filtered, query.sort), [filtered, query.sort]);
  const paged = usePaged(shown, serializeListQuery(query, REQUEST_LIST_SPEC));
  const columns = useColumns(false);
  const kinds = useKindChips(mine, false, () => undefined, onRemarks);
  if (rows.length === 0 && Object.keys(query.filters).length === 0) {
    return (
      <>
        <ListChips {...kinds} />
        <EmptyState
          title={
            mine ? (
              <Trans>You have not reported anything yet</Trans>
            ) : (
              <Trans>No requests yet</Trans>
            )
          }
          description={
            <Trans>
              Something wrong with a machine? Report it here or from the QR code on the machine.
            </Trans>
          }
        />
      </>
    );
  }
  return (
    <>
      <FilterBar
        def={def}
        query={query}
        onChange={setQuery}
        rows={shown}
        rowKey={(r) => r.id}
        title={mine ? t`My requests` : t`Requests`}
        chips={kinds}
        hideChips={hideAsset ? ["asset"] : []}
        count={<Plural value={shown.length} one="# request" other="# requests" />}
        countTestId="request-count"
      />
      <AdminTable
        caption={mine ? t`My requests` : t`Requests`}
        className="wo-list"
        empty={t`No requests to show.`}
        rows={paged.shown}
        rowKey={(r) => r.id}
        sort={sortProps(def, query, setQuery)}
        columns={columns}
      />
      <ShowMore paged={paged} />
    </>
  );
}

/**
 * Manager and admin: New / Accepted / Merged / Rejected, New first; the tab is `?status=`. The
 * Remarks tab after them opens the remarks list (`?kind=remark`), which no status tab counts.
 */
function TriageView({
  rows,
  query,
  setQuery,
  def,
  hideAsset,
  onRemarks,
}: ListProps & { onRemarks: () => void }) {
  const { t } = useLingui();
  const statuses = filterValues(query, "status");
  // No status in the URL: the New tab, as the triage view always opened.
  const effective = useMemo(
    () => (statuses.length === 0 ? withFilter(query, "status", ["new"]) : query),
    [query, statuses.length],
  );
  const tab: RequestStatus | null =
    statuses.length === 0 ? "new" : statuses.length === 1 ? (statuses[0] as RequestStatus) : null;
  const others = useFiltered(rows, effective, ["status"]);
  const byStatus = useMemo(() => {
    const counts = new Map<RequestStatus, number>(REQUEST_STATUSES.map((s) => [s, 0]));
    for (const r of others) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
    return counts;
  }, [others]);
  const filtered = useFiltered(rows, effective);
  const shown = useMemo(() => sortRequests(filtered, query.sort), [filtered, query.sort]);
  const paged = usePaged(shown, serializeListQuery(effective, REQUEST_LIST_SPEC));
  const columns = useColumns(true);
  const tabs = useTriageChips(
    tab,
    byStatus,
    (status) => setQuery(withFilter(query, "status", [status])),
    onRemarks,
  );
  const empty: Record<RequestStatus, string> = {
    new: t`Nothing waiting for triage.`,
    accepted: t`No accepted requests yet.`,
    merged: t`No merged requests.`,
    rejected: t`No rejected requests.`,
  };
  return (
    <>
      <FilterBar
        def={def}
        query={effective}
        onChange={setQuery}
        rows={shown}
        rowKey={(r) => r.id}
        title={t`Requests`}
        chips={tabs}
        hideChips={hideAsset ? ["asset", "status"] : ["status"]}
        count={<Plural value={shown.length} one="# request" other="# requests" />}
        countTestId="request-count"
      />
      <div id="req-tabpanel" role="tabpanel" aria-labelledby={`req-tab-${tab ?? "new"}`}>
        <AdminTable
          caption={t`Requests`}
          className="wo-list"
          empty={tab ? empty[tab] : t`No requests to show.`}
          rows={paged.shown}
          rowKey={(r) => r.id}
          sort={sortProps(def, query, setQuery)}
          columns={columns}
        />
        <ShowMore paged={paged} />
      </div>
    </>
  );
}

/**
 * The triage view's tabs (contracts §186.3): the four statuses with their counts, then Remarks (no
 * count: it is no status). Chips of a `tablist`, the ids and the panel they switch as before.
 */
function useTriageChips(
  tab: RequestStatus | "remark" | null,
  /** Null on the Remarks list, which does not compute the request counts. */
  counts: ReadonlyMap<RequestStatus, number> | null,
  onStatus: (status: RequestStatus) => void,
  onRemarks: () => void,
): ListChipsProps {
  const { t } = useLingui();
  const labels = useRequestStatusLabels();
  const items: ListChip[] = REQUEST_STATUSES.map((status) => ({
    key: status,
    id: `req-tab-${status}`,
    label: labels[status],
    count: counts ? (counts.get(status) ?? 0) : undefined,
    active: tab === status,
    onSelect: () => onStatus(status),
  }));
  items.push({
    key: "remark",
    id: "req-tab-remark",
    label: t`Remarks`,
    active: tab === "remark",
    testId: "remarks-tab",
    onSelect: onRemarks,
  });
  return { items, label: t`Request status`, role: "tablist", controls: "req-tabpanel" };
}

/**
 * A technician's (or a viewer's) Requests | Remarks switch: the same tabs, two of them. An
 * operator's reads My requests | Remarks (contracts §165.7).
 */
function useKindChips(
  /** The operator's switch: the first tab is My requests. */
  mine: boolean,
  remarks: boolean,
  onRequests: () => void,
  onRemarks: () => void,
): ListChipsProps {
  const { t } = useLingui();
  return {
    items: [
      {
        key: "requests",
        id: "req-tab-requests",
        label: mine ? t`My requests` : t`Requests`,
        active: !remarks,
        onSelect: onRequests,
      },
      {
        key: "remark",
        id: "req-tab-remark",
        label: t`Remarks`,
        active: remarks,
        testId: "remarks-tab",
        onSelect: onRemarks,
      },
    ],
    label: t`Requests or remarks`,
    role: "tablist",
    controls: "req-tabpanel",
  };
}

/**
 * `?kind=remark` (contracts §165.7): the site's remarks, newest first, of every status — number,
 * what was noticed (with the «Floor only» tag), status, machine, who and how long ago. A row
 * opens the remark's page. `tabs` says which strip sits above: the triage tabs or the switch (an
 * operator's reads My requests | Remarks, `mine`).
 */
function RemarksView({
  rows,
  tabs,
  mine,
  onRequests,
}: {
  rows: readonly RemarkRow[];
  tabs: "triage" | "switch";
  mine: boolean;
  onRequests: (status?: RequestStatus) => void;
}) {
  const { t, i18n } = useLingui();
  const { search } = useLocation();
  const triageTabs = useTriageChips("remark", null, onRequests, () => undefined);
  const kindTabs = useKindChips(
    mine,
    true,
    () => onRequests(),
    () => undefined,
  );
  // The first hundred and a hundred more per «Show more», like the other lists; back to the first
  // hundred when the machine changes.
  const paged = usePaged(rows, search);
  const comments = useReplica("comment");
  const names = usePersonNames();
  const now = Date.now();
  const columns: AdminColumn<RemarkRow>[] = [
    { key: "number", header: t`Number`, mono: true, render: (r) => r.number ?? "—" },
    {
      key: "title",
      header: t`Title`,
      render: (r) => (
        <>
          <Link to={`/requests/${r.id}`} className="wo-list__title">
            {r.title}
          </Link>
          {r.floorOnly ? (
            <>
              {" "}
              <FloorOnlyTag />
            </>
          ) : null}
        </>
      ),
    },
    {
      key: "status",
      header: t`Status`,
      phone: "meta",
      render: (r) => {
        // Contracts §166.6: «Seen by Tom · 14:05» beside the status of a new remark.
        const answer = remarkAnswer(r.id, r.status, comments, names);
        return (
          <>
            <RequestStatusBadge status={r.status} />
            {answer ? (
              <>
                {" "}
                <RemarkAnswerNote answer={answer} testId="remark-row-answer" />
              </>
            ) : null}
          </>
        );
      },
    },
    { key: "asset", header: t`Asset`, phone: "meta", render: (r) => r.where },
    { key: "reporter", header: t`Reporter`, phone: "meta", render: (r) => r.reporterName },
    {
      key: "age",
      header: t`Reported`,
      phone: "end",
      render: (r) => formatAge(r.created, now, i18n.locale),
    },
  ];
  return (
    <>
      <ListChips {...(tabs === "triage" ? triageTabs : kindTabs)} />
      <div id="req-tabpanel" role="tabpanel" aria-labelledby="req-tab-remark">
        <AdminTable
          caption={t`Remarks`}
          className="wo-list"
          empty={t`No remarks to show.`}
          rows={paged.shown}
          rowKey={(r) => r.id}
          columns={columns}
        />
        <ShowMore paged={paged} />
      </div>
    </>
  );
}
