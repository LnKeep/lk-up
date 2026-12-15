// `/reports/dashboards/:id` (plan 6.1 П2; contracts §91.2), managers and up: a dashboard — a grid
// of saved reports (each with its own period, drawn as its chart or table) and the fixed blocks
// of `/reports` (for the dashboard's period: this week, month or quarter, and its site). Its owner
// edits it in place: add a saved report or a block, move a tile, make it wide, remove it, rename
// the dashboard, share it with the managers of its site, delete it. Everything runs on this
// device's replica, offline too; a phone shows the tiles one under another.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  DASHBOARD_BLOCKS,
  DASHBOARD_ITEMS_MAX,
  DASHBOARD_PERIODS,
  type DashboardBlock,
  type DashboardItem,
  type DashboardPeriod,
  PEOPLE_REPORT_BLOCKS,
} from "@lkup/schema";
import { Button, Dialog, EmptyState, Field, Input, PageHeader, Select } from "@lkup/ui";
import { useEffect, useId, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ReportView } from "../components/report-builder/ReportResultView.tsx";
import "../components/report-builder/report-builder.css";
import { useNow } from "../lib/downtime-hooks.ts";
import { useModuleEnabled } from "../lib/modules.ts";
import {
  cleanName,
  type DashboardRow,
  mayEditSaved,
  moveItem,
  updateDashboardWrite,
  useDashboards,
  useSavedReports,
} from "../lib/saved-reports.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { ReportBlocks } from "./ReportsPage.tsx";
import { RoleGate } from "./settings/shared.tsx";

export function ReportDashboardPage() {
  return (
    <RoleGate minimum="manager">
      <DashboardScreen />
    </RoleGate>
  );
}

/** The words of the fixed blocks, as `/reports` titles them. */
export function useBlockWords(): Record<DashboardBlock, string> {
  const { t } = useLingui();
  return useMemo(
    () => ({
      "work-orders": t`Work orders`,
      requests: t`Requests`,
      pm: t`PM on time`,
      downtime: t`Downtime by asset`,
      reliability: t`Reliability`,
      parts: t`Parts consumed`,
      "stale-stock": t`Stale stock`,
      labour: t`Labour hours by asset`,
      "labour-by-person": t`Labour by person and day`,
      cost: t`Total cost by asset`,
      "technician-load": t`Technician load`,
    }),
    [t],
  );
}

function isPeopleBlock(block: DashboardBlock): boolean {
  return (PEOPLE_REPORT_BLOCKS as readonly string[]).includes(block);
}

/** The tile of a per-person block while People reports is off (contracts §156.3). */
function PeopleReportsOff({ title }: { title: string }) {
  return (
    <div data-testid="dash-people-off">
      <h2 className="rb-tile__title">{title}</h2>
      <p className="ui-muted">
        <Trans>People reports is turned off for this organization.</Trans>{" "}
        <Link to="/settings/modules">
          <Trans>Turn it on in Settings</Trans>
        </Link>
      </p>
    </div>
  );
}

function DashboardScreen() {
  const { t } = useLingui();
  const { id } = useParams();
  const dashboards = useDashboards();
  const dash = dashboards.find((d) => d.id === id);
  if (!dash || dash.deleted) {
    return (
      <>
        <PageHeader title={t`Dashboard`} />
        <EmptyState
          title={
            dash ? <Trans>This dashboard was deleted</Trans> : <Trans>Dashboard not found</Trans>
          }
          description={<Trans>It is not on this device: deleted, or not shared with you.</Trans>}
          action={
            <Link to="/reports" className="ui-btn ui-btn--secondary">
              {t`Back to Reports`}
            </Link>
          }
        />
      </>
    );
  }
  return <Dashboard key={dash.id} dash={dash} />;
}

function Dashboard({ dash: saved }: { dash: DashboardRow }) {
  // The owner's change shows at once; the row from the replica takes over when it arrives.
  const [pending, setPending] = useState<Partial<DashboardRow>>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new row from the replica clears it
  useEffect(() => setPending({}), [saved]);
  const dash: DashboardRow = { ...saved, ...pending };
  const { t } = useLingui();
  const navigate = useNavigate();
  const sync = useSync();
  const actor = useActor();
  const names = usePersonNames();
  const reports = useSavedReports();
  const blockWords = useBlockWords();
  // Contracts §156.3: with People reports off the two per-person blocks are not offered, and a
  // tile that already shows one says so (the dashboard row is untouched).
  const peopleOn = useModuleEnabled("people_reports");
  const offered = DASHBOARD_BLOCKS.filter((b) => peopleOn || !isPeopleBlock(b));
  const allSites = useLive("site");
  const sites = useMemo(
    () => allSites.filter((s) => actor?.site_ids.includes(s.entity_id)),
    [allSites, actor],
  );
  const now = useNow(60_000);
  const owner = dash.person_id === sync.personId;
  const editable = owner && mayEditSaved(actor, "dashboard", dash);
  const [editing, setEditing] = useState(false);
  // a reader may look at another period without changing the owner's dashboard
  const [periodOverride, setPeriodOverride] = useState<DashboardPeriod | null>(null);
  const period = editable ? dash.period : (periodOverride ?? dash.period);
  const [adding, setAdding] = useState("");
  const [name, setName] = useState(dash.name);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const ids = { period: useId(), add: useId(), name: useId(), site: useId() };
  const siteNameOf = (site: string | null) =>
    site
      ? (fieldString(
          allSites.find((s) => s.entity_id === site),
          "name",
        ) ?? "")
      : null;
  const periodWords: Record<DashboardPeriod, string> = {
    week: t`This week`,
    month: t`This month`,
    quarter: t`This quarter`,
  };

  async function write(patch: Parameters<typeof updateDashboardWrite>[1]): Promise<void> {
    setBusy(true);
    setProblem(null);
    setPending((p) => ({ ...p, ...(patch as Partial<DashboardRow>) }));
    try {
      await sync.write(updateDashboardWrite(dash.id, patch));
    } catch {
      setPending({});
      setProblem(t`The dashboard could not be saved.`);
    } finally {
      setBusy(false);
    }
  }

  const setItems = (items: DashboardItem[]) => void write({ items });

  function add(): void {
    if (!adding) return;
    const item: DashboardItem = adding.startsWith("report:")
      ? { kind: "report", report_id: adding.slice("report:".length) }
      : { kind: "block", block: adding.slice("block:".length) as DashboardBlock };
    setAdding("");
    setItems([...dash.items, item]);
  }

  async function remove(): Promise<void> {
    setBusy(true);
    try {
      await sync.write({ entity: "dashboard", entity_id: dash.id, kind: "delete", payload: {} });
      navigate("/reports");
    } catch {
      setProblem(t`The dashboard could not be deleted.`);
      setDeleting(false);
    } finally {
      setBusy(false);
    }
  }

  const liveReports = reports.filter((r) => !r.deleted);
  const ownerName = owner ? null : (names.get(dash.person_id) ?? t`Unknown person`);
  const full = dash.items.length >= DASHBOARD_ITEMS_MAX;
  const periodWord = periodWords[period];
  return (
    <>
      <PageHeader
        title={dash.name}
        description={t`Saved reports and the Reports blocks on one page. The blocks show ${periodWord}; each report keeps its own period.`}
      />
      <p className="settings__note">
        <Link to="/reports">{t`Back to Reports`}</Link>
        {ownerName ? (
          <>
            {" · "}
            <span data-testid="dash-shared-by">{t`Shared by ${ownerName}`}</span>
          </>
        ) : null}
      </p>
      <div className="settings__toolbar reports__toolbar" data-testid="dash-toolbar">
        <Field label={t`Blocks show`} htmlFor={ids.period}>
          <Select
            id={ids.period}
            value={period}
            data-testid="dash-period"
            onChange={(e) => {
              const next = e.target.value as DashboardPeriod;
              if (editable) void write({ period: next });
              else setPeriodOverride(next);
            }}
          >
            {DASHBOARD_PERIODS.map((p) => (
              <option key={p} value={p}>
                {periodWords[p]}
              </option>
            ))}
          </Select>
        </Field>
        {editable ? (
          <Button onClick={() => setEditing((e) => !e)} data-testid="dash-edit">
            {editing ? <Trans>Done editing</Trans> : <Trans>Edit</Trans>}
          </Button>
        ) : null}
      </div>
      {problem ? (
        <p className="settings__note export__error" role="alert">
          {problem}
        </p>
      ) : null}

      {editing && editable ? (
        <div className="rb-save" data-testid="dash-editor">
          <Field label={t`Add a tile`} htmlFor={ids.add}>
            <Select
              id={ids.add}
              value={adding}
              data-testid="dash-add-choice"
              disabled={full}
              onChange={(e) => setAdding(e.target.value)}
            >
              <option value="">{t`Choose a report or a block`}</option>
              {liveReports.length > 0 ? (
                <optgroup label={t`Saved reports`}>
                  {liveReports.map((r) => (
                    <option key={r.id} value={`report:${r.id}`}>
                      {r.name}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              <optgroup label={t`Blocks`}>
                {offered.map((b) => (
                  <option key={b} value={`block:${b}`}>
                    {blockWords[b]}
                  </option>
                ))}
              </optgroup>
            </Select>
          </Field>
          <div className="rb-save__actions">
            <Button
              variant="primary"
              disabled={busy || !adding || full}
              onClick={add}
              data-testid="dash-add"
            >
              <Trans>Add</Trans>
            </Button>
          </div>
          <Field label={t`Name`} htmlFor={ids.name}>
            <Input
              id={ids.name}
              value={name}
              data-testid="dash-rename"
              onChange={(e) => setName(e.target.value)}
              onBlur={() => {
                const clean = cleanName(name);
                if (clean !== "" && clean !== dash.name) void write({ name: clean });
                else setName(dash.name);
              }}
            />
          </Field>
          {sites.length > 1 ? (
            <Field label={t`Site`} htmlFor={ids.site}>
              <Select
                id={ids.site}
                value={dash.site_id ?? ""}
                data-testid="dash-site"
                onChange={(e) => void write({ site_id: e.target.value || null })}
              >
                <option value="">{t`All my sites`}</option>
                {sites.map((s) => (
                  <option key={s.entity_id} value={s.entity_id}>
                    {fieldString(s, "name")}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          <label className="rb-check">
            <input
              type="checkbox"
              checked={dash.shared}
              disabled={busy}
              data-testid="dash-shared"
              onChange={(e) => void write({ shared: e.target.checked })}
            />
            {dash.site_id ? (
              <Trans>Share with the managers of {siteNameOf(dash.site_id)}</Trans>
            ) : (
              <Trans>Share with every manager</Trans>
            )}
          </label>
        </div>
      ) : null}
      {editing && editable ? (
        <div className="rb-editor__foot">
          {full ? (
            <p className="ui-muted rb-note">
              <Trans>A dashboard holds at most {DASHBOARD_ITEMS_MAX} tiles.</Trans>
            </p>
          ) : null}
          <Button
            size="sm"
            variant="danger"
            onClick={() => setDeleting(true)}
            data-testid="dash-delete"
          >
            <Trans>Delete dashboard…</Trans>
          </Button>
        </div>
      ) : null}

      {dash.items.length === 0 ? (
        <EmptyState
          title={<Trans>Nothing on this dashboard yet</Trans>}
          description={
            editable ? (
              <Trans>Edit it to add saved reports and the Reports blocks.</Trans>
            ) : (
              <Trans>Its owner has not added anything yet.</Trans>
            )
          }
        />
      ) : (
        <div className="rb-dashboard" data-testid="dash-grid">
          {dash.items.map((item, index) => {
            const report =
              item.kind === "report" ? reports.find((r) => r.id === item.report_id) : undefined;
            const key = `${index}:${item.kind === "report" ? item.report_id : item.block}`;
            const tools =
              editing && editable ? (
                <span className="rb-tile__tools">
                  <Button
                    size="sm"
                    disabled={busy || index === 0}
                    aria-label={t`Move up`}
                    onClick={() => setItems(moveItem(dash.items, index, -1))}
                    data-testid="dash-up"
                  >
                    ↑
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy || index === dash.items.length - 1}
                    aria-label={t`Move down`}
                    onClick={() => setItems(moveItem(dash.items, index, 1))}
                    data-testid="dash-down"
                  >
                    ↓
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      setItems(
                        dash.items.map((it, i) =>
                          i === index ? { ...it, wide: it.wide ? undefined : true } : it,
                        ),
                      )
                    }
                    data-testid="dash-wide"
                  >
                    {item.wide ? <Trans>Narrow</Trans> : <Trans>Wide</Trans>}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => setItems(dash.items.filter((_, i) => i !== index))}
                    data-testid="dash-remove"
                  >
                    <Trans>Remove</Trans>
                  </Button>
                </span>
              ) : null;
            return (
              <section
                key={key}
                className="rb-tile"
                data-wide={item.wide === true}
                data-testid="dash-tile"
                data-kind={item.kind}
              >
                {item.kind === "block" ? (
                  <>
                    {tools ? <div className="rb-tile__head">{tools}</div> : null}
                    {!peopleOn && isPeopleBlock(item.block) ? (
                      <PeopleReportsOff title={blockWords[item.block]} />
                    ) : (
                      <ReportBlocks
                        blocks={new Set([item.block])}
                        site={dash.site_id}
                        kind={period}
                      />
                    )}
                  </>
                ) : report && !report.deleted ? (
                  <>
                    <div className="rb-tile__head">
                      <h2 className="rb-tile__title">
                        <Link to={`/reports/saved/${report.id}`}>{report.name}</Link>
                      </h2>
                      {tools}
                    </div>
                    <ReportView
                      spec={report.spec}
                      site={report.site_id}
                      siteName={siteNameOf(report.site_id)}
                      name={report.name}
                      now={now}
                      compact
                    />
                  </>
                ) : (
                  <>
                    <div className="rb-tile__head">
                      <h2 className="rb-tile__title">
                        <Trans>Report not available</Trans>
                      </h2>
                      {tools}
                    </div>
                    <p className="ui-muted rb-note" data-testid="dash-missing">
                      <Trans>This report was deleted, or it is not shared with you.</Trans>
                    </p>
                  </>
                )}
              </section>
            );
          })}
        </div>
      )}
      {deleting ? (
        <Dialog
          title={<Trans>Delete this dashboard?</Trans>}
          closeLabel={t`Close`}
          busy={busy}
          onClose={() => setDeleting(false)}
          data-testid="dash-delete-dialog"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>The saved reports on it stay; only the dashboard goes.</Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
