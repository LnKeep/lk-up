// The Reliability block (contracts §55, decision 6 — the owner, 2026-09-29): failures, MTBF, MTTR
// and availability from this device's replica — its figures have priority — and, online, the
// check against the server's figures for the same scope and period (`GET /api/reliability`):
// equal → a quiet "Checked with the server · 10:42"; different → "The server counts differently"
// with both sets side by side and the reasons the device knows (its changes not sent yet, an open
// stop the server counted to its now, stops whose times differ); offline → "Not checked with the
// server (offline)". Managers get **Time differences**: each stop whose time differs from what the
// server saw, with **Use server time** / **Keep device time** (online only; the server's op comes
// back through sync). The asset card (`AssetReliability`, last 90 days, technicians and up) and
// `/reports` place it; operators never ask the server.

import "./failure-codes.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  type ProblemCodeCount,
  REPEAT_CODE_DAYS,
  type ReliabilityFigures,
  type ReliabilityPeriod,
  readsLikeTechnician,
  roleAt,
  type StopTimeField,
  type UnspecifiedStops,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Board, Button, Cell } from "@lkup/ui";
import { useEffect, useMemo, useState } from "react";
import type { AssetRow } from "../lib/asset-tree.ts";
import { useOnline } from "../lib/doc-open.ts";
import type { DowntimeEvent } from "../lib/downtime.ts";
import { useDowntimeEvents, useNow } from "../lib/downtime-hooks.ts";
import { plannedDefIds, useDowntimeReasonDefs } from "../lib/downtime-reasons.ts";
import { useCodeLabel } from "../lib/failure-codes.tsx";
import {
  assetWindow,
  type Check,
  checkAgainst,
  deviceReliability,
  formatAvailability,
  formatHoursMs,
  type ReliabilityScope,
  type ServerReliability,
  type TimeConflict,
  useReliabilityApi,
} from "../lib/reliability.ts";
import { deviceRepeats, machineOfAsset } from "../lib/repeat.ts";
import { assetLabel } from "../lib/work-orders.tsx";
import { atLeast, formatDateTime } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive, useReplica, useRoleAt } from "../sync/replica.ts";
import { CasePdf } from "./CasePdf.tsx";

/**
 * The four figures on a board: failures, MTBF, MTTR, availability. With `unspecified` (the report's
 * stops without a reason, contracts §144) a muted line under the board says how many stops the
 * figures leave out for lack of a reason, and for how long.
 */
export function ReliabilityBoard({
  figures,
  unspecified,
  repeats,
}: {
  figures: ReliabilityFigures;
  unspecified?: UnspecifiedStops;
  /** Contracts §154.4: fixes of the period that came back within 90 days; absent = not shown. */
  repeats?: number;
}) {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  const hours = unspecified ? formatHoursMs(unspecified.downtime_ms, locale) : "";
  return (
    <>
      <Board
        columns="repeat(var(--reliability-columns), minmax(0, 1fr))"
        className="report__counters reliability__board"
        tone="wall"
        data-testid="reliability-figures"
      >
        <Cell
          label={t`Failures`}
          value={
            <span className="ui-mono" data-testid="reliability-failures">
              {figures.failures}
            </span>
          }
        />
        <Cell
          label={t`MTBF`}
          value={
            <span className="ui-mono" data-testid="reliability-mtbf">
              {figures.mtbf_ms === null ? t`no failures` : formatHoursMs(figures.mtbf_ms, locale)}
            </span>
          }
        />
        <Cell
          label={t`MTTR`}
          value={
            <span className="ui-mono" data-testid="reliability-mttr">
              {figures.mttr_ms === null ? "—" : formatHoursMs(figures.mttr_ms, locale)}
            </span>
          }
        />
        <Cell
          label={t`Availability`}
          value={
            <span className="ui-mono" data-testid="reliability-availability">
              {figures.availability === null
                ? "—"
                : formatAvailability(figures.availability, locale)}
            </span>
          }
        />
      </Board>
      {repeats !== undefined ? (
        <p className="ui-muted report__note" data-testid="reliability-repeats">
          <Trans>
            Repeats: <strong className="ui-mono">{repeats}</strong> — work orders fixed again with
            the same problem code on the same machine within {REPEAT_CODE_DAYS} days of the previous
            one.
          </Trans>
        </p>
      ) : null}
      {unspecified && unspecified.stops > 0 ? (
        <p className="ui-muted report__note" data-testid="reliability-unspecified">
          <Plural
            value={unspecified.stops}
            one={`# stop without a reason (${hours}) is not counted`}
            other={`# stops without a reason (${hours}) are not counted`}
          />
        </p>
      ) : null}
    </>
  );
}

/** "BRD · Breakdown 4, No code 2": the top problem codes as a short list. */
export function ProblemCodeList({
  top,
  limit,
}: {
  top: readonly ProblemCodeCount[];
  limit: number;
}) {
  const { t } = useLingui();
  const label = useCodeLabel();
  if (top.length === 0) return null;
  return (
    <ul className="reliability__codes" data-testid="reliability-codes">
      {top.slice(0, limit).map((c) => (
        <li key={c.code_id ?? "none"}>
          <span>{c.code_id === null ? t`No code` : label(c.code_id)}</span>{" "}
          <span className="ui-mono">{c.count}</span>
        </li>
      ))}
    </ul>
  );
}

type Server =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; body: ServerReliability };

/**
 * The check against the server for one scope and period, and the managers' Time differences.
 * Fetched while online, again after every sync round and after a choice.
 */
export function ReliabilityCheck({
  scope,
  period,
  device,
  events,
}: {
  scope: ReliabilityScope;
  period: ReliabilityPeriod;
  device: ReliabilityFigures;
  events: readonly DowntimeEvent[];
}) {
  const { i18n } = useLingui();
  const sync = useSync();
  const api = useReliabilityApi();
  const online = useOnline();
  // Contracts §68.2: the time differences are the manager's of the scope's site (all sites: the
  // highest role; the server still decides each stop by its site's role).
  const actor = useActor();
  const manager = atLeast(
    actor && scope.siteId ? roleAt(actor, scope.siteId) : (actor?.role ?? null),
    "manager",
  );
  const [server, setServer] = useState<Server>({ kind: "idle" });
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastSync = sync.state.lastSyncAt;
  const pending = sync.pendingCount();
  const { siteId, assetId } = scope;
  const { from, to } = period;

  // biome-ignore lint/correctness/useExhaustiveDependencies: a sync round or a choice asks again.
  useEffect(() => {
    if (!online) return;
    let live = true;
    setServer((s) => (s.kind === "ready" ? s : { kind: "loading" }));
    api
      .figures({ siteId, assetId }, { from, to })
      .then((body) => {
        if (live) setServer({ kind: "ready", body });
      })
      .catch(() => {
        if (live) setServer({ kind: "error" });
      });
    return () => {
      live = false;
    };
  }, [api, online, siteId, assetId, from, to, lastSync, refresh]);

  const check: Check | null = useMemo(
    () => (server.kind === "ready" ? checkAgainst(device, server.body, pending, events) : null),
    [server, device, pending, events],
  );

  async function choose(c: TimeConflict, use: "device" | "server"): Promise<void> {
    if (busy) return;
    setBusy(`${c.event_id}|${c.field}`);
    setError(null);
    try {
      await api.resolve(c.event_id, c.field, use);
      if (use === "server") await sync.syncNow().catch(() => undefined);
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const locale = i18n.locale;
  const when = (ms: number) => formatDateTime(ms, locale);
  if (!online) {
    return (
      <p
        className="ui-muted reliability__check"
        data-testid="reliability-check"
        data-state="offline"
      >
        <Trans>Not checked with the server (offline)</Trans>
      </p>
    );
  }
  if (server.kind === "idle" || server.kind === "loading") {
    return (
      <p
        className="ui-muted reliability__check"
        data-testid="reliability-check"
        data-state="loading"
      >
        <Trans>Checking with the server…</Trans>
      </p>
    );
  }
  if (server.kind === "error" || check === null) {
    return (
      <p className="ui-muted reliability__check" data-testid="reliability-check" data-state="error">
        <Trans>Could not check with the server.</Trans>
      </p>
    );
  }
  const body = server.body;
  const at = when(check.at);
  return (
    <>
      {check.kind === "equal" ? (
        <p
          className="ui-muted reliability__check"
          data-testid="reliability-check"
          data-state="equal"
        >
          <Trans>Checked with the server · {at}</Trans>
        </p>
      ) : (
        <div className="reliability__check" data-testid="reliability-check" data-state="different">
          <p className="wo__warn" role="status">
            <Trans>The server counts differently</Trans>
          </p>
          <SideBySide device={device} server={body.figures} />
          <ul className="reliability__reasons" data-testid="reliability-reasons">
            {check.reasons.pending > 0 ? (
              <li data-reason="pending">
                <Plural
                  value={check.reasons.pending}
                  one="# change on this device is not sent yet"
                  other="# changes on this device are not sent yet"
                />
              </li>
            ) : null}
            {check.reasons.open_to !== null ? (
              <li data-reason="open">
                <Trans>The server counted an open stop to {at}</Trans>
              </li>
            ) : null}
            {check.reasons.conflicts > 0 ? (
              <li data-reason="times">
                <Plural
                  value={check.reasons.conflicts}
                  one="# stop has different times"
                  other="# stops have different times"
                />
              </li>
            ) : null}
          </ul>
        </div>
      )}
      {manager && body.time_conflicts.length > 0 ? (
        <TimeDifferences
          conflicts={body.time_conflicts}
          busy={busy}
          onChoose={(c, use) => void choose(c, use)}
        />
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </>
  );
}

function SideBySide({
  device,
  server,
}: {
  device: ReliabilityFigures;
  server: ReliabilityFigures;
}) {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  const hours = (ms: number | null, none: string) =>
    ms === null ? none : formatHoursMs(ms, locale);
  const rows: Array<[string, (f: ReliabilityFigures) => string]> = [
    [t`Failures`, (f) => String(f.failures)],
    [t`Ended`, (f) => String(f.ended)],
    [t`Downtime`, (f) => formatHoursMs(f.downtime_ms, locale)],
    [t`MTBF`, (f) => hours(f.mtbf_ms, t`no failures`)],
    [t`MTTR`, (f) => hours(f.mttr_ms, "—")],
    [
      t`Availability`,
      (f) => (f.availability === null ? "—" : formatAvailability(f.availability, locale)),
    ],
  ];
  return (
    <div className="ui-table-scroll">
      <table className="ui-table reliability__compare" data-testid="reliability-compare">
        <caption className="ui-visually-hidden">{t`This device and the server`}</caption>
        <thead>
          <tr>
            <th scope="col">{t`Figure`}</th>
            <th scope="col">{t`This device`}</th>
            <th scope="col">{t`Server`}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td className="ui-mono">{value(device)}</td>
              <td className="ui-mono">{value(server)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TimeDifferences({
  conflicts,
  busy,
  onChoose,
}: {
  conflicts: readonly TimeConflict[];
  busy: string | null;
  onChoose: (c: TimeConflict, use: "device" | "server") => void;
}) {
  const { t, i18n } = useLingui();
  const assets = useLive("asset");
  const names = useMemo(() => new Map(assets.map((a) => [a.entity_id, assetLabel(a)])), [assets]);
  const fieldLabel: Record<StopTimeField, string> = {
    started_at: t`Stopped at`,
    ended_at: t`Running again at`,
  };
  const when = (ms: number) => formatDateTime(ms, i18n.locale);
  return (
    <section className="reliability__times" data-testid="time-differences">
      <h3 className="wo__section-title">
        <Trans>Time differences</Trans>
      </h3>
      <p className="ui-muted settings__note">
        <Trans>
          The time on the device counts. Where the server saw the stop at another time, you may take
          the server's.
        </Trans>
      </p>
      <ul className="reliability__time-list">
        {conflicts.map((c) => {
          const key = `${c.event_id}|${c.field}`;
          const device = when(c.device_at);
          const server = when(c.server_at);
          return (
            <li
              key={key}
              data-testid="time-difference"
              data-event={c.event_id}
              data-field={c.field}
            >
              <span className="reliability__time-what">
                {names.get(c.asset_id) ?? c.asset_id} · {fieldLabel[c.field]}
              </span>
              <span className="reliability__time-values">
                <Trans>
                  Device {device} · server {server}
                </Trans>
              </span>
              <span className="settings__badges">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy !== null}
                  onClick={() => onChoose(c, "server")}
                >
                  <Trans>Use server time</Trans>
                </Button>
                <Button size="sm" disabled={busy !== null} onClick={() => onChoose(c, "device")}>
                  <Trans>Keep device time</Trans>
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The asset card's **Reliability (last 90 days)** (contracts §55): the four figures, the top
 * problem codes, the check against the server and, on a machine, **Case PDF** (contracts §155.5).
 * Technicians and up; operators see nothing.
 */
export function AssetReliability({ asset }: { asset: AssetRow }) {
  // Contracts §68: a read — technicians and up and viewers at the asset's site.
  const role = useRoleAt(asset.site_id);
  if (!readsLikeTechnician(role)) return null;
  return <AssetReliabilityBlock asset={asset} />;
}

function AssetReliabilityBlock({ asset }: { asset: AssetRow }) {
  const events = useDowntimeEvents();
  // Contracts §86.2: a stop with a reason of our own marked planned reads as the built-in planned.
  const reasonDefs = useDowntimeReasonDefs();
  const plannedDefs = useMemo(() => plannedDefIds(reasonDefs), [reasonDefs]);
  const workOrders = useLive("work_order");
  // The tree, deleted assets too: a machine's card counts its parts' stops (the owner, 2026-09-29).
  const assetStates = useReplica("asset");
  const assets = useMemo(
    () => assetStates.filter((a): a is EditableState => a.cls === "editable"),
    [assetStates],
  );
  const now = useNow(60_000);
  const period = useMemo(() => assetWindow(now), [now]);
  const scope = useMemo(
    () => ({ siteId: asset.site_id, assetId: asset.id }),
    [asset.site_id, asset.id],
  );
  const report = useMemo(
    () => deviceReliability(events, workOrders, assets, scope, period, now, plannedDefs),
    [events, workOrders, assets, scope, period, now, plannedDefs],
  );
  const mine = useMemo(() => events.filter((e) => e.asset_id === asset.id), [events, asset.id]);
  // Contracts §154.4: the same scope as the figures, the window the block shows.
  const repeats = useMemo(
    () => deviceRepeats(workOrders, assets, asset.id, period, now),
    [workOrders, assets, asset.id, period, now],
  );
  return (
    <section
      className="wo__section reliability"
      aria-labelledby="asset-reliability-title"
      data-testid="asset-reliability"
    >
      <h2 id="asset-reliability-title" className="wo__section-title">
        <Trans>Reliability (last 90 days)</Trans>
      </h2>
      <ReliabilityBoard
        figures={report.figures}
        unspecified={report.unspecified}
        repeats={repeats}
      />
      <ProblemCodeList top={report.top_problem_codes} limit={3} />
      <ReliabilityCheck scope={scope} period={period} device={report.figures} events={mine} />
      {/* Contracts §155.5: the one-page sheet of a machine (not of a part of one). */}
      {machineOfAsset(asset.id, assets) === asset.id ? (
        <CasePdf assetId={asset.id} siteId={asset.site_id} name={asset.code ?? asset.name} />
      ) : null}
    </section>
  );
}
