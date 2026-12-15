// `/procedures` (plan 6.1 П1; contracts §53): the procedure library from the replica — the
// procedures of the person's sites and the org-wide ones ("All sites") — with the filter bar of
// every list (contracts §70.1, §56): search over the titles, site (a site shows its own and the
// org-wide ones; «Whole organization» only those), signature, updated, Active / Inactive / All,
// sort, saved views, Export CSV, PDF, Excel and Print; each row says its site, its version, how
// many items it checks and how many PM schedules use it. Managers and up get **New procedure**
// (the matrix); technicians read; operators never receive procedures (they see only the copy on
// their work order), so they get a note instead.
// Contracts §186.1: **New procedure** («New» on a phone) is the header's one button.

import "../components/procedures.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { pmZone } from "@lkup/schema";
import { EmptyState, PageHeader, StatusBadge } from "@lkup/ui";
import { useCallback, useMemo } from "react";
import { Link } from "react-router";
import { HeaderPrimary } from "../components/HeaderPrimary.tsx";
import { FilterBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import { ShowMore } from "../components/list/ShowMore.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { serializeListQuery } from "../lib/list-query.ts";
import {
  filterProcedures,
  PROCEDURE_LIST_SPEC,
  procedureListRows,
  sortProcedures,
  useProcedureListDef,
} from "../lib/lists/procedures.tsx";
import { mayWriteProcedures } from "../lib/procedures.ts";
import { useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive, useReadsSomewhere, useReplica } from "../sync/replica.ts";
import { AdminTable } from "./settings/shared.tsx";

export function ProceduresPage() {
  const { t } = useLingui();
  const sync = useSync();
  const reads = useReadsSomewhere();
  const actor = useActor();
  const procedures = useReplica("procedure");
  const schedules = useLive("pm_schedule");
  const siteNames = useSiteNames();
  const siteStates = useLive("site");
  const { query, setQuery } = useListQuery(PROCEDURE_LIST_SPEC);
  const mayCreate = mayWriteProcedures(actor);
  const sites = useMemo(
    () => [...siteNames.entries()].sort((a, b) => a[1].localeCompare(b[1])),
    [siteNames],
  );
  const zones = useMemo(
    () => new Map(siteStates.map((s) => [s.entity_id, pmZone(s.fields.timezone)])),
    [siteStates],
  );
  // An org-wide procedure is read on the calendar of the person's first site.
  const zoneOf = useCallback(
    (siteId: string | null) => zones.get(siteId ?? sites[0]?.[0] ?? "") ?? "UTC",
    [zones, sites],
  );
  const def = useProcedureListDef({ sites, zoneOf });
  const all = useMemo(() => procedureListRows(procedures, schedules), [procedures, schedules]);
  const rows = useMemo(
    () => sortProcedures(filterProcedures(all, query, { now: Date.now(), zoneOf }), query.sort),
    [all, query, zoneOf],
  );
  const paged = usePaged(rows, serializeListQuery(query, PROCEDURE_LIST_SPEC));

  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  const newButton = mayCreate ? (
    <HeaderPrimary to="/procedures/new" label={t`New procedure`} short={t`New`} />
  ) : undefined;
  const header = (
    <PageHeader
      title={t`Procedures`}
      label={t`Library`}
      description={t`Checklists to reuse: attach one to a work order or a PM schedule. Sections, signatures and items that show only on Fail or Pass.`}
      actions={newButton}
    />
  );
  // Contracts §68: by the sites where the person reads (an operator everywhere: the empty state).
  if (reads === false) {
    return (
      <>
        {header}
        <EmptyState
          title={<Trans>Technicians and up use the procedure library</Trans>}
          description={
            <Trans>A procedure attached to your work order shows on it, as its checklist.</Trans>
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
  const siteLabel = (id: string | null) => (id === null ? t`All sites` : (siteNames.get(id) ?? id));
  return (
    <>
      {header}
      <FilterBar
        def={def}
        query={query}
        onChange={setQuery}
        rows={rows}
        rowKey={(r) => r.id}
        title={t`Procedures`}
        searchPlaceholder={t`Title`}
        count={<Plural value={rows.length} one="# procedure" other="# procedures" />}
        countTestId="procedure-count"
      />
      <AdminTable
        caption={t`Procedures`}
        className="wo-list procedure-list"
        empty={
          procedures.length === 0 ? t`No procedures yet.` : t`No procedures match these filters.`
        }
        rows={paged.shown}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "title",
            header: t`Title`,
            render: (r) => (
              <Link to={`/procedures/${r.id}`} className="wo-list__title">
                {r.title}
              </Link>
            ),
          },
          { key: "site", header: t`Site`, phone: "meta", render: (r) => siteLabel(r.site) },
          {
            key: "items",
            header: t`Items`,
            align: "end",
            render: (r) => `${r.items} · v${r.version}`,
          },
          {
            key: "schedules",
            header: t`PM schedules`,
            phone: "meta",
            align: "end",
            render: (r) => String(r.schedules),
          },
          {
            key: "active",
            header: t`Status`,
            phone: "end",
            render: (r) => (
              <StatusBadge tone={r.active ? "run" : "neutral"}>
                {r.active ? t`Active` : t`Inactive`}
              </StatusBadge>
            ),
          },
        ]}
      />
      <ShowMore paged={paged} />
    </>
  );
}
