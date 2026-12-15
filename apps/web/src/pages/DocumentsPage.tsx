// `/documents` (plan 4.2; contracts §27): the documents of the person's sites from the replica —
// title, kind, the current revision (its label, else the day it was uploaded) and how many records
// it is linked to — with the filter bar of every list (contracts §70.1, §56): search (title,
// description, file name), site, kind, file type, pinned, updated, sort, saved views, Export CSV,
// PDF, Excel and Print. Technicians and up get Add document; everyone reads (operators too, plan
// 4.1). Below, for technicians and up, the Restricted section (contracts §50): online only, never
// in the replica. Contracts §74.2: the offline box — «Offline documents: X of Y» and «Keep
// offline up to», this device's room for pinned documents.
// Contracts §186.1: **Add document** («Add» on a phone) is the header's one button.

import "./documents.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { pmZone } from "@lkup/schema";
import { EmptyState, PageHeader } from "@lkup/ui";
import { useCallback, useMemo } from "react";
import { Link } from "react-router";
import { HeaderPrimary } from "../components/HeaderPrimary.tsx";
import { FilterBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import { ShowMore } from "../components/list/ShowMore.tsx";
import { OfflineRoomBox } from "../components/OfflineRoom.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { RestrictedDocumentsSection } from "../components/RestrictedDocumentsSection.tsx";
import { mayAddDocuments, useDocumentIndex, useDocumentKindLabels } from "../lib/documents.tsx";
import { serializeListQuery } from "../lib/list-query.ts";
import {
  DOCUMENT_LIST_SPEC,
  documentListRows,
  filterDocuments,
  sortDocuments,
  useDocumentListDef,
} from "../lib/lists/documents.tsx";
import { useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive } from "../sync/replica.ts";
import { AdminTable } from "./settings/shared.tsx";

export function DocumentsPage() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const index = useDocumentIndex();
  const kinds = useDocumentKindLabels();
  const siteNames = useSiteNames();
  const siteStates = useLive("site");
  const { query, setQuery } = useListQuery(DOCUMENT_LIST_SPEC);
  const mayAdd = mayAddDocuments(actor);
  const zones = useMemo(
    () => new Map(siteStates.map((s) => [s.entity_id, pmZone(s.fields.timezone)])),
    [siteStates],
  );
  const zoneOf = useCallback((siteId: string) => zones.get(siteId) ?? "UTC", [zones]);
  const sites = useMemo(
    () => [...siteNames.entries()].sort((a, b) => a[1].localeCompare(b[1])),
    [siteNames],
  );
  const def = useDocumentListDef({ sites, zoneOf });
  const all = useMemo(() => documentListRows(index, i18n.locale), [index, i18n.locale]);
  const rows = useMemo(
    () => sortDocuments(filterDocuments(all, query, { now: Date.now(), zoneOf }), query.sort),
    [all, query, zoneOf],
  );
  const paged = usePaged(rows, serializeListQuery(query, DOCUMENT_LIST_SPEC));

  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  const addButton = mayAdd ? (
    <Link to="/documents/new" className="ui-btn ui-btn--primary">
      {t`Add document`}
    </Link>
  ) : undefined;
  const header = (
    <PageHeader
      title={t`Documents`}
      description={t`Manuals, drawings and procedures of your sites, with their revisions.`}
      actions={
        mayAdd ? (
          <HeaderPrimary to="/documents/new" label={t`Add document`} short={t`Add`} />
        ) : undefined
      }
    />
  );
  if (index.documents.length === 0) {
    return (
      <>
        {header}
        <EmptyState
          title={<Trans>No documents yet</Trans>}
          description={
            mayAdd ? (
              <Trans>Upload a manual or a drawing and link it to a machine.</Trans>
            ) : (
              <Trans>Technicians and managers upload manuals and drawings; they appear here.</Trans>
            )
          }
          action={addButton}
        />
        <OfflineRoomBox />
        <RestrictedDocumentsSection />
      </>
    );
  }
  return (
    <>
      {header}
      <FilterBar
        def={def}
        query={query}
        onChange={setQuery}
        rows={rows}
        rowKey={(r) => r.id}
        title={t`Documents`}
        searchPlaceholder={t`Title, description or file name`}
        count={<Plural value={rows.length} one="# document" other="# documents" />}
        countTestId="docs-count"
      />
      <AdminTable
        caption={t`Documents`}
        className="wo-list docs-table"
        empty={t`No document matches the search.`}
        rows={paged.shown}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "title",
            header: t`Title`,
            render: (r) => (
              <Link to={`/documents/${r.id}`} className="wo-list__title">
                {r.title}
              </Link>
            ),
          },
          {
            key: "kind",
            header: t`Kind`,
            phone: "end",
            render: (r) => kinds[r.kind],
          },
          {
            key: "revision",
            header: t`Current revision`,
            phone: "meta",
            render: (r) =>
              r.revision ? r.revision : <span className="ui-muted">{t`No file yet`}</span>,
          },
          {
            key: "links",
            header: t`Linked to`,
            phone: "labeled",
            render: (r) => <Plural value={r.links} _0="nothing" one="# record" other="# records" />,
          },
        ]}
      />
      <ShowMore paged={paged} />
      {/* Contracts §74.2: the room for pinned documents on this device. */}
      <OfflineRoomBox />
      <RestrictedDocumentsSection />
    </>
  );
}
