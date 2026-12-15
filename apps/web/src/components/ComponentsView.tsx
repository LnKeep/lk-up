// The third view of `/assets` (contracts §37): every component instance of the person's sites
// from the replica — serial · name · status badge · position (link) — with a search by serial or
// name, a status filter and, for technicians and up, Add component. Two-line rows on a phone
// (docs/DESIGN_NAV.md item 4a): serial + name, then the status and the position.

import "../pages/components.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { COMPONENT_STATUSES, type ComponentStatus } from "@lkup/schema";
import { EmptyState, Field, Input, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { useAssetData } from "../lib/assets.tsx";
import { type ComponentRow, mayAddComponents, searchComponents } from "../lib/components.ts";
import { ComponentStatusBadge, useComponentLabels, useComponents } from "../lib/components.tsx";
import { AdminTable } from "../pages/settings/shared.tsx";
import { useActor } from "../sync/replica.ts";

export function ComponentsView() {
  const { t } = useLingui();
  const actor = useActor();
  const components = useComponents();
  const data = useAssetData();
  const labels = useComponentLabels();
  const searchId = useId();
  const statusId = useId();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<ComponentStatus | "">("");
  const mayAdd = mayAddComponents(actor);

  const rows = useMemo(
    () => searchComponents(components, query).filter((c) => status === "" || c.status === status),
    [components, query, status],
  );
  const total = components.filter((c) => !c.deleted).length;

  const addButton = mayAdd ? (
    <Link to="/components/new" className="ui-btn ui-btn--primary" data-testid="cmp-add">
      {t`Add component`}
    </Link>
  ) : null;

  if (total === 0) {
    return (
      <EmptyState
        title={<Trans>No components yet</Trans>}
        description={
          mayAdd ? (
            <Trans>
              Add a serial-numbered part — a motor, a pump head, a heater cartridge — and install it
              in a position of a machine.
            </Trans>
          ) : (
            <Trans>
              Technicians and managers record the serial-numbered parts; they appear here.
            </Trans>
          )
        }
        action={addButton ?? undefined}
      />
    );
  }

  const positionOf = (c: ComponentRow) =>
    c.position_id ? data.assetById.get(c.position_id) : undefined;

  return (
    <div data-testid="components-view">
      <div className="cmp-toolbar">
        <Field label={t`Search`} htmlFor={searchId} className="cmp-toolbar__search">
          <Input
            id={searchId}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t`Serial or name`}
          />
        </Field>
        <Field label={t`Status`} htmlFor={statusId}>
          <Select
            id={statusId}
            value={status}
            onChange={(e) => setStatus(e.target.value as ComponentStatus | "")}
          >
            <option value="">{t`Any status`}</option>
            {COMPONENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {labels.status[s]}
              </option>
            ))}
          </Select>
        </Field>
        {addButton ? <div className="cmp-toolbar__actions">{addButton}</div> : null}
      </div>
      <p className="asset-count ui-muted" aria-live="polite">
        <Plural value={rows.length} one="# component" other="# components" />
      </p>
      <AdminTable
        caption={t`Components`}
        className="wo-list cmp-table"
        empty={t`No component matches the search.`}
        rows={rows}
        rowKey={(c) => c.id}
        columns={[
          {
            key: "serial",
            header: t`Serial`,
            mono: true,
            phone: "lead",
            render: (c) => c.serial,
          },
          {
            key: "name",
            header: t`Name`,
            phone: "title",
            render: (c) => (
              <Link to={`/components/${c.id}`} className="wo-list__title">
                {c.name}
              </Link>
            ),
          },
          {
            key: "status",
            header: t`Status`,
            phone: "meta",
            render: (c) => <ComponentStatusBadge status={c.status} />,
          },
          {
            key: "position",
            header: t`Position`,
            phone: "meta",
            render: (c) => {
              const position = positionOf(c);
              if (!position) return <span className="ui-muted">—</span>;
              return (
                <Link to={`/assets/${position.id}`}>
                  {position.code ? `${position.code} · ${position.name}` : position.name}
                </Link>
              );
            },
          },
        ]}
      />
    </div>
  );
}
