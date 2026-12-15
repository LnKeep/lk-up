// `/tools` (plan 6.1 П3; contracts §106.5): every tool of the person's sites — in the crib, out to
// whom since when and due back when, overdue in red, out twice —, with the filter bar of every
// list (contracts §56, §70): search, State, Holder, Site, sorts, saved views, the built-in views
// «Out now» and «Overdue», CSV, PDF, Excel and Print. A row opens the tool's asset page, where it
// is checked out and in. Managers add a tool: an asset of their site and its loan period. Reads
// the replica, so it works offline; the Tools module (§95) closes it.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { roleAt, TOOL_LOAN_HOURS_MAX } from "@lkup/schema";
import "../components/tools.css";
import { Button, EmptyState, Field, Input, PageHeader, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { formatWhen } from "../components/DowntimeBlock.tsx";
import { HeaderPrimary } from "../components/HeaderPrimary.tsx";
import { FilterBar } from "../components/list/FilterBar.tsx";
import { useListQuery, usePaged } from "../components/list/hooks.ts";
import { ShowMore } from "../components/list/ShowMore.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { locationPath } from "../lib/asset-tree.ts";
import { useAssetData } from "../lib/assets.tsx";
import { useNow } from "../lib/downtime-hooks.ts";
import { serializeListQuery } from "../lib/list-query.ts";
import {
  filterTools,
  sortTools,
  TOOL_LIST_SPEC,
  type ToolListRow,
  toolListRow,
  useToolListDef,
  useToolStateWords,
} from "../lib/lists/tools.tsx";
import { nextPmDue, useToolStates, useTools } from "../lib/tools.ts";
import { usePersonNames, useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { AdminTable, atLeast } from "./settings/shared.tsx";

export function ToolsPage() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const now = useNow();
  const data = useAssetData();
  const { tools } = useTools();
  const states = useToolStates(now);
  const names = usePersonNames();
  const siteNames = useSiteNames();
  const schedules = useLive("pm_schedule");
  const workOrders = useLive("work_order");
  const words = useToolStateWords();
  const { query, setQuery } = useListQuery(TOOL_LIST_SPEC);
  const [adding, setAdding] = useState(false);
  const managerSites = useMemo(
    () =>
      actor ? actor.site_ids.filter((s) => atLeast(roleAt(actor, s), "manager")) : ([] as string[]),
    [actor],
  );

  const all = useMemo(() => {
    const woNumbers = new Map(
      workOrders.map((w) => [
        w.entity_id,
        fieldString(w, "number") ?? fieldString(w, "title") ?? "",
      ]),
    );
    const rows: ToolListRow[] = [];
    for (const tool of tools) {
      const asset = data.assetById.get(tool.asset_id);
      if (!asset) continue;
      rows.push(
        toolListRow({
          asset: {
            id: asset.id,
            site_id: asset.site_id,
            code: asset.code ?? null,
            name: asset.name,
            serial: asset.serial ?? null,
          },
          crib: locationPath(asset.location_id, data.locationById)
            .map((p) => p.name)
            .join(" / "),
          state: states.get(asset.id),
          nameOf: (id) => names.get(id) ?? "",
          woNumberOf: (id) => woNumbers.get(id),
          nextPm: nextPmDue(schedules, asset.id)?.at ?? null,
        }),
      );
    }
    return rows;
  }, [tools, data, states, names, schedules, workOrders]);

  const rows = useMemo(
    () => sortTools(filterTools(all, query, sync.personId), query.sort),
    [all, query, sync.personId],
  );
  const paged = usePaged(rows, serializeListQuery(query, TOOL_LIST_SPEC));
  const sites = useMemo(
    () => [...siteNames.entries()].sort((a, b) => a[1].localeCompare(b[1])),
    [siteNames],
  );
  const holders = useMemo(() => {
    const ids = new Set(all.flatMap((r) => r.holders));
    return [...ids]
      .map((id) => [id, names.get(id) ?? id] as const)
      .sort((a, b) => a[1].localeCompare(b[1]));
  }, [all, names]);
  const when = (ms: number) => formatWhen(ms, now, i18n.locale);
  const def = useToolListDef({ sites, holders, when });

  if (!sync.ready) {
    return <OpeningDatabase />;
  }

  return (
    <>
      <PageHeader
        title={t`Tools`}
        essential
        description={t`Hand tools lent out from the crib: who has which, since when, and what is overdue. Scan a tool's label to check it out or in.`}
        actions={
          managerSites.length > 0 && !adding ? (
            <HeaderPrimary
              onClick={() => setAdding(true)}
              label={t`Add tool`}
              short={t`Add`}
              testId="tool-add"
            />
          ) : undefined
        }
      />
      {adding ? <AddTool sites={managerSites} onDone={() => setAdding(false)} /> : null}
      <FilterBar
        def={def}
        query={query}
        onChange={setQuery}
        rows={rows}
        rowKey={(r) => r.id}
        title={t`Tools`}
        searchPlaceholder={t`Code, name, serial or holder`}
        count={<Plural value={rows.length} one="# tool" other="# tools" />}
        countTestId="tool-count"
      />
      {all.length === 0 ? (
        <EmptyState
          title={<Trans>No tools yet</Trans>}
          description={
            managerSites.length > 0 ? (
              <Trans>Add a tool: pick an asset of your site and how long a loan lasts.</Trans>
            ) : (
              <Trans>A manager makes an asset a tool; it then shows here.</Trans>
            )
          }
        />
      ) : (
        <AdminTable
          caption={t`Tools`}
          className="wo-list"
          empty={t`No tools match these filters.`}
          rows={paged.shown}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "code",
              header: t`Code`,
              mono: true,
              render: (r) => <span className="ui-mono">{r.code ?? "—"}</span>,
            },
            {
              key: "name",
              header: t`Name`,
              render: (r) => (
                <Link to={`/assets/${r.id}`} className="wo-list__title" data-testid="tool-link">
                  {r.name}
                </Link>
              ),
            },
            {
              key: "state",
              header: t`State`,
              phone: "end",
              render: (r) => (
                <span data-testid="tool-row-state">
                  <StatusBadge
                    tone={
                      r.overdue || r.kind === "twice" ? "stop" : r.kind === "out" ? "warn" : "run"
                    }
                  >
                    {r.overdue
                      ? words.overdue
                      : r.kind === "in"
                        ? words.in
                        : r.kind === "twice"
                          ? words.twice
                          : words.out}
                  </StatusBadge>
                </span>
              ),
            },
            {
              key: "holder",
              header: t`Holder`,
              phone: "meta",
              render: (r) =>
                r.holderNames ? (
                  <span data-testid="tool-row-holder">{r.holderNames}</span>
                ) : (
                  <span className="ui-muted">—</span>
                ),
            },
            {
              key: "since",
              header: t`Out since`,
              render: (r) => (r.since !== null ? when(r.since) : "—"),
            },
            {
              key: "due",
              header: t`Due back`,
              render: (r) =>
                r.due !== null ? (
                  <span className={r.overdue ? "tool__overdue" : undefined}>{when(r.due)}</span>
                ) : (
                  "—"
                ),
            },
            { key: "crib", header: t`Crib`, render: (r) => r.crib || "—" },
            {
              key: "next_pm",
              header: t`Next PM due`,
              render: (r) => (r.nextPm !== null ? when(r.nextPm) : "—"),
            },
          ]}
        />
      )}
      <ShowMore paged={paged} />
    </>
  );
}

/** Add tool (managers): an asset of their site that is not a tool yet, and its loan period. */
function AddTool({ sites, onDone }: { sites: readonly string[]; onDone: () => void }) {
  const { t } = useLingui();
  const sync = useSync();
  const data = useAssetData();
  const { byAsset } = useTools();
  const siteNames = useSiteNames();
  const ids = { site: useId(), asset: useId(), hours: useId() };
  const [site, setSite] = useState(sites[0] ?? "");
  const [asset, setAsset] = useState("");
  const [hours, setHours] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const candidates = useMemo(
    () =>
      data.assets
        .filter((a) => a.site_id === site && !byAsset.has(a.id))
        .sort((a, b) =>
          (a.code ?? a.name).localeCompare(b.code ?? b.name, undefined, { numeric: true }),
        ),
    [data.assets, site, byAsset],
  );

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (asset === "") {
      setProblem(t`Choose an asset.`);
      return;
    }
    const text = hours.trim();
    const loan = text === "" ? null : Number(text);
    if (loan !== null && (!Number.isInteger(loan) || loan < 1 || loan > TOOL_LOAN_HOURS_MAX)) {
      setProblem(t`Whole hours from 1 to 8760, or empty for none.`);
      return;
    }
    setBusy(true);
    try {
      await sync.write({
        entity: "tool",
        kind: "create",
        payload: { site_id: site, asset_id: asset, ...(loan !== null ? { loan_hours: loan } : {}) },
      });
      onDone();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="tool__sheet"
      onSubmit={onSubmit}
      noValidate
      aria-label={t`Add tool`}
      data-testid="tool-add-form"
    >
      {sites.length > 1 ? (
        <Field label={t`Site`} htmlFor={ids.site}>
          <Select
            id={ids.site}
            value={site}
            onChange={(e) => {
              setSite(e.target.value);
              setAsset("");
            }}
          >
            {sites.map((s) => (
              <option key={s} value={s}>
                {siteNames.get(s) ?? s}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <Field
        label={t`Asset`}
        htmlFor={ids.asset}
        hint={t`Add the tool as an asset first (Assets → Add asset); its location is the crib.`}
      >
        <Select
          id={ids.asset}
          value={asset}
          disabled={busy}
          onChange={(e) => {
            setAsset(e.target.value);
            setProblem(null);
          }}
          data-testid="tool-add-asset"
        >
          <option value="">{t`Choose an asset`}</option>
          {candidates.map((a) => (
            <option key={a.id} value={a.id}>
              {a.code ? `${a.code} · ${a.name}` : a.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t`Loan period, hours`}
        htmlFor={ids.hours}
        optional={t`optional`}
        hint={t`Fills in Due back on each checkout.`}
      >
        <Input
          id={ids.hours}
          inputMode="numeric"
          value={hours}
          disabled={busy}
          onChange={(e) => {
            setHours(e.target.value);
            setProblem(null);
          }}
          data-testid="tool-add-hours"
        />
      </Field>
      {problem ? (
        <p className="tool__error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="tool__buttons">
        <Button type="submit" variant="primary" disabled={busy} data-testid="tool-add-save">
          <Trans>Add tool</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}
