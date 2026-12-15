// The landing after a scan (contracts §39; owner 2026-09-27, docs/QR_SCENARIOS.md). A scan opens
// `/assets/:id?from=scan` and the asset page places this section at the top; the rest of the page
// follows unchanged. What comes first depends on the role (docs/DESIGN_NAV.md, home by role):
// - everyone: «Washdown left: …» (contracts §172.3) above the role's part, while the machine's newest
//   washdown run has a No whose remark is still new;
// - operator: Report a problem and Tell the mechanic (contracts §165: a few words, a photo or a
//   voice note to the technicians), Check the machine when the machine has an operator check
//   (contracts §170: «Last: 06:05 · Olga · 1 No» under it; contracts §171: «Check due: after washdown» above
//   it while a moment is unanswered) and Washdown done where the machine's check asks after a washdown or
//   the machine has a washdown checklist (§172.3: the tile opens the list; the first tile for a member of
//   a Washdown crew, §172.4), then the machine's remarks — the operators of a site read each
//   other's — what happened here (contracts §167: those remarks once answered, and the repairs
//   this device holds), and the open reports on the machine as a count with "I see it too" (online;
//   offline the neutral line) — never another person's request (plan 4.3 item 11);
// - technician and viewer: the machine's remarks first (contracts §165.7), then their own open and
//   in-progress work orders on this machine (Start for an
//   open one, the same transition as the action bar), other people's open work orders, New work
//   order, Quick fix (contracts §166.8: the repair nobody wrote down first, one sheet with 15
//   minutes already picked), Washdown done (§171.4), Machine running again while a downtime is ongoing (§29), the open
//   requests (§39), then What happened here (contracts §167: remarks and how they ended, stops,
//   fixes, requests);
// - manager and admin: the downtime lamp, counters (open work orders · open requests · PM due) that
//   link to the filtered lists, the newest three of each, Washdown done, the machine's remarks, What happened here
//   with its link to the History.
// Everything but the operator's count reads the replica, so it works offline.

import "./scan-landing.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { canWrite } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Board, Button, Cell, Lamp, NavIcon } from "@lkup/ui";
import { type ReactNode, useState } from "react";
import { Link, useLocation } from "react-router";
import type { AssetRow } from "../lib/asset-tree.ts";
import { useCheckDue, useWashdown } from "../lib/check-due.ts";
import { endPatches, formatDuration, ongoing } from "../lib/downtime.ts";
import { useDowntimeEvents, useNow, useWriteDowntimePatches } from "../lib/downtime-hooks.ts";
import { type CheckSavedState, inspectionNewPath, useMachineCheck } from "../lib/inspections.ts";
import { OPERATOR_FEED_KINDS } from "../lib/machine-feed.ts";
import { pmDueThisWeek } from "../lib/manager-board.ts";
import { metersOf } from "../lib/meters.ts";
import { useModuleEnabled } from "../lib/modules.ts";
import { openRequestsOf } from "../lib/open-reports.ts";
import { mayQuickFix } from "../lib/remarks.ts";
import { crewsCoverSite, useMyCrews } from "../lib/teams.ts";
import {
  compareWorkOrders,
  isOpenWork,
  mayCreateWorkOrderAt,
  mayUpdateWorkOrder,
  priorityOf,
  statusOf,
  usePersonNames,
  useWoLabels,
  WoStatusBadge,
} from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRoleAt } from "../sync/replica.ts";
import { CheckDueLine, WashdownNote, WashdownTile } from "./CheckDue.tsx";
import { formatWhen } from "./DowntimeBlock.tsx";
import { LastCheckLine } from "./LastCheck.tsx";
import { MachineFeed } from "./MachineFeed.tsx";
import { MachineRemarks } from "./MachineRemarks.tsx";
import { AlreadyReported, OpenReportsLine } from "./OpenReports.tsx";
import { QuickFixPanel } from "./QuickFix.tsx";
import { WashdownLeft } from "./WashdownLeft.tsx";

/** The manager's lists show this many rows; the counters link to the rest. */
const NEWEST = 3;

export function ScanLanding({ asset }: { asset: AssetRow }) {
  const { t } = useLingui();
  // Contracts §68.2: the landing of the person's role at the machine's site (a viewer gets the
  // technician's, without write actions). Before the first bootstrap the role is unknown: the
  // page below still has everything.
  const role = useRoleAt(asset.site_id);
  if (role === null) return null;
  return (
    <section
      className="scan-landing"
      aria-labelledby="scan-landing-title"
      data-testid="scan-landing"
      data-role={role}
    >
      <h2 id="scan-landing-title" className="scan-landing__title ui-label">
        {t`Scanned`}
      </h2>
      <CheckSavedNote />
      {/* Contracts §172.3: what the last washdown left open, on every role's landing. */}
      <WashdownLeft assetId={asset.id} />
      {role === "operator" ? (
        <OperatorLanding asset={asset} />
      ) : role === "technician" || role === "viewer" ? (
        <TechnicianLanding asset={asset} />
      ) : (
        <ManagerLanding asset={asset} />
      )}
    </section>
  );
}

// ----- the check (contracts §170) -----

/**
 * «Check saved · 1 No» / «Check saved · all Yes»: the one-screen answer sends the person back to the
 * machine with the count of No in the router state; the line is shown once, on this visit.
 */
function CheckSavedNote() {
  const { t } = useLingui();
  const state = useLocation().state as CheckSavedState | null;
  const saved = state?.checkSaved;
  if (!saved) return null;
  const no = saved.no;
  return (
    <p className="remark-sent" role="status" data-testid="check-saved">
      {no === 0 ? t`Check saved · all Yes` : t`Check saved · ${no} No`}
    </p>
  );
}

// ----- operator -----

function OperatorLanding({ asset }: { asset: AssetRow }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  // Contracts §170.4: the third tile, where the machine has an operator check this person may run.
  const machineCheck = useMachineCheck(asset);
  const mayCheck = machineCheck.procedure !== null && machineCheck.mayRun;
  // Contracts §171.4: the fourth tile, where the machine's check asks after a washdown; and the line
  // «Check due: …» on the check's tile while a moment of it is unanswered.
  const { due, asksWashdown } = useCheckDue(asset);
  const washdown = useWashdown(asset, asksWashdown);
  // Contracts §172.4: a member of a Washdown crew that covers this machine's site has Washdown done as
  // the first tile (the crew comes to wash); anyone else's order is as it was.
  const crewFirst = crewsCoverSite(useMyCrews(), asset.site_id);
  // Contracts §165.6: the second tile, where the matrix lets this person send a remark.
  const mayRemark =
    actor !== null &&
    canWrite(actor, "request", "create", {
      site_id: asset.site_id,
      kind: "remark",
      floor_only: false,
      reporter_id: sync.personId,
    }).ok;
  return (
    <>
      <nav
        className="home-actions scan-landing__actions"
        data-count={1 + (mayRemark ? 1 : 0) + (mayCheck ? 1 : 0) + (washdown.may ? 1 : 0)}
        aria-label={t`Quick actions`}
        data-testid="landing-actions"
      >
        {crewFirst && washdown.may ? <WashdownTile washdown={washdown} assetId={asset.id} /> : null}
        <Link
          to={`/requests/new?asset=${asset.id}`}
          className="home-tile home-tile--go"
          data-testid="landing-report"
        >
          <NavIcon name="report" />
          <span className="home-tile__label">{t`Report a problem`}</span>
        </Link>
        {mayRemark ? (
          <Link
            to={`/remarks/new?asset=${asset.id}`}
            className="home-tile home-tile--paper"
            data-testid="landing-remark"
          >
            <NavIcon name="people" />
            <span className="home-tile__label">{t`Tell the mechanic`}</span>
          </Link>
        ) : null}
        {mayCheck ? (
          <Link
            to={inspectionNewPath(asset.id)}
            className="home-tile home-tile--paper"
            data-testid="landing-check"
            data-due={due !== null}
          >
            <NavIcon name="procedures" />
            <span className="home-tile__label">{t`Check the machine`}</span>
            {due ? (
              <CheckDueLine
                due={due}
                className="home-tile__sub home-tile__due"
                testId="landing-check-due"
              />
            ) : null}
            {machineCheck.last ? (
              <LastCheckLine
                last={machineCheck.last}
                className="home-tile__sub"
                testId="landing-check-last"
              />
            ) : null}
          </Link>
        ) : null}
        {!crewFirst && washdown.may ? (
          <WashdownTile washdown={washdown} assetId={asset.id} />
        ) : null}
      </nav>
      <WashdownNote washdown={washdown} />
      <MachineRemarks assetId={asset.id} />
      {/* Contracts §167.4: the remarks once answered and the repairs, not stops or requests. */}
      <MachineFeed asset={asset} kinds={OPERATOR_FEED_KINDS} />
      <OpenReportsLine assetId={asset.id} />
    </>
  );
}

// ----- technician -----

/** Within the person's own work: what they can start first, then what is in hand, then holds. */
const MINE_ORDER: Record<string, number> = { open: 0, in_progress: 1, on_hold: 2 };

/** The open work orders on the machine: the person's own (`open` first, for Start), then others'. */
function useOpenWorkOn(assetId: string): { mine: EditableState[]; others: EditableState[] } {
  const sync = useSync();
  const workOrders = useLive("work_order");
  const open = workOrders
    .filter((wo) => wo.fields.asset_id === assetId && isOpenWork(statusOf(wo)))
    .sort(compareWorkOrders);
  return {
    mine: open
      .filter((wo) => wo.fields.assignee_id === sync.personId)
      .sort(
        (a, b) =>
          (MINE_ORDER[statusOf(a)] ?? 9) - (MINE_ORDER[statusOf(b)] ?? 9) ||
          compareWorkOrders(a, b),
      ),
    others: open.filter((wo) => wo.fields.assignee_id !== sync.personId),
  };
}

function TechnicianLanding({ asset }: { asset: AssetRow }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const names = usePersonNames();
  const { mine, others } = useOpenWorkOn(asset.id);
  const events = useDowntimeEvents();
  const now = useNow();
  const writePatches = useWriteDowntimePatches();
  const down = ongoing(events, asset.id);
  const endable = endPatches(down, actor, now);
  const mayCreate = mayCreateWorkOrderAt(actor, asset.site_id);
  // Contracts §166.8: the Quick fix tile, for whoever the matrix lets record a finished work order of their own.
  const mayQuick = mayQuickFix(actor, asset.site_id, asset.id);
  const [quickFixing, setQuickFixing] = useState(false);
  // Contracts §171.4: Washdown done, where the machine's check asks after a washdown.
  const washdown = useWashdown(asset, useCheckDue(asset).asksWashdown);
  // Contracts §139.3: a reading from the landing when the machine has meters (the module on).
  const meterStates = useLive("meter");
  const metersOn = useModuleEnabled("meters");
  const hasMeters = metersOn && metersOf(meterStates, asset.id).length > 0;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** Start: the same two ops as the work order's action bar, one unit (contracts §19, §20, §60.2). */
  async function start(wo: EditableState): Promise<void> {
    if (busy) return;
    setBusy(wo.entity_id);
    setError(null);
    try {
      await sync.writeMany([
        {
          entity: "work_order",
          entity_id: wo.entity_id,
          kind: "update",
          payload: { status: "in_progress" },
        },
        {
          entity: "wo_status_transition",
          kind: "append",
          payload: {
            work_order_id: wo.entity_id,
            from_status: statusOf(wo),
            to_status: "in_progress",
            reason: null,
          },
        },
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function runningAgain(): Promise<void> {
    if (busy) return;
    setBusy("downtime");
    setError(null);
    try {
      await writePatches(endPatches(down, actor, Date.now()));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {/* Contracts §165.7: what operators noticed comes before the technician's own work. */}
      <MachineRemarks assetId={asset.id} />
      <Rows
        id="landing-mine"
        title={<Trans>My work on this machine</Trans>}
        count={mine.length}
        empty={<Trans>Nothing of yours is open on this machine.</Trans>}
      >
        {mine.map((wo) => (
          <WoRow
            key={wo.entity_id}
            wo={wo}
            action={
              statusOf(wo) === "open" &&
              mayUpdateWorkOrder(
                actor,
                { id: wo.entity_id, ...wo.fields },
                { status: "in_progress" },
              ) ? (
                <Button
                  size="sm"
                  variant="primary"
                  className="home-row__end"
                  disabled={busy !== null}
                  onClick={() => void start(wo)}
                  data-testid="landing-start"
                >
                  <Trans>Start</Trans>
                </Button>
              ) : (
                <Link
                  to={`/work-orders/${wo.entity_id}`}
                  className="ui-btn ui-btn--secondary ui-btn--sm home-row__end"
                >
                  {t`Open`}
                </Link>
              )
            }
          />
        ))}
      </Rows>
      {others.length > 0 ? (
        <Rows
          id="landing-others"
          title={<Trans>Other open work on this machine</Trans>}
          count={others.length}
        >
          {others.map((wo) => {
            const assignee = fieldString(wo, "assignee_id");
            return (
              <WoRow
                key={wo.entity_id}
                wo={wo}
                meta={assignee ? (names.get(assignee) ?? assignee) : t`Unassigned`}
              />
            );
          })}
        </Rows>
      ) : null}
      <nav
        className="home-actions scan-landing__actions"
        data-count={Math.max(
          1,
          (mayCreate ? 1 : 0) +
            (mayQuick ? 1 : 0) +
            (washdown.may ? 1 : 0) +
            (endable.length > 0 ? 1 : 0) +
            (hasMeters ? 1 : 0),
        )}
        aria-label={t`Quick actions`}
        data-testid="landing-actions"
      >
        {mayCreate ? (
          <Link
            to={`/work-orders/new?asset=${asset.id}`}
            className="home-tile home-tile--go"
            data-testid="landing-new-wo"
          >
            <NavIcon name="work-orders" />
            <span className="home-tile__label">{t`New work order`}</span>
          </Link>
        ) : null}
        {mayQuick ? (
          <button
            type="button"
            className="home-tile home-tile--paper"
            aria-expanded={quickFixing}
            onClick={() => setQuickFixing(true)}
            data-testid="landing-quick-fix"
          >
            <NavIcon name="tools" />
            <span className="home-tile__label">{t`Quick fix`}</span>
          </button>
        ) : null}
        {hasMeters ? (
          <Link
            to={{
              pathname: `/assets/${asset.id}`,
              search: "?from=scan&reading=first",
              hash: "#asset-meters-title",
            }}
            className="home-tile home-tile--paper"
            data-testid="landing-add-reading"
          >
            <NavIcon name="assets" />
            <span className="home-tile__label">{t`Add reading`}</span>
          </Link>
        ) : null}
        {washdown.may ? <WashdownTile washdown={washdown} assetId={asset.id} /> : null}
        {endable.length > 0 ? (
          <button
            type="button"
            className="home-tile home-tile--board on-board"
            disabled={busy !== null}
            onClick={() => void runningAgain()}
            data-testid="landing-running"
          >
            <Lamp state="stop" />
            <span className="home-tile__label">{t`Machine running again`}</span>
          </button>
        ) : null}
      </nav>
      <WashdownNote washdown={washdown} />
      {mayQuick ? (
        <QuickFixPanel
          asset={{ id: asset.id, site_id: asset.site_id }}
          open={quickFixing}
          onClose={() => setQuickFixing(false)}
          testId="landing-quick-fix-saved"
        />
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
      <AlreadyReported assetId={asset.id} />
      <MachineFeed asset={asset} showEmpty />
    </>
  );
}

// ----- manager and admin -----

function ManagerLanding({ asset }: { asset: AssetRow }) {
  const { t, i18n } = useLingui();
  const workOrders = useLive("work_order");
  const requests = useLive("request");
  const events = useDowntimeEvents();
  const names = usePersonNames();
  const now = useNow();
  const open = workOrders
    .filter((wo) => wo.fields.asset_id === asset.id && isOpenWork(statusOf(wo)))
    .sort(compareWorkOrders);
  const openRequests = openRequestsOf(requests, asset.id);
  const pmDue = pmDueThisWeek(workOrders, now).filter((wo) => wo.fields.asset_id === asset.id);
  const down = ongoing(events, asset.id);
  const since = down.reduce((min, e) => Math.min(min, e.started_at), Number.POSITIVE_INFINITY);
  // The same sentence as the Downtime block (one msgid, one translation).
  const sinceText = Number.isFinite(since) ? formatWhen(since, now, i18n.locale) : "";
  const forText = Number.isFinite(since) ? formatDuration(Math.max(0, now - since)) : "";
  // Contracts §171.4: Washdown done, where the machine's check asks after a washdown.
  const washdown = useWashdown(asset, useCheckDue(asset).asksWashdown);
  const counter = (n: number) => <span className="ui-mono">{n}</span>;
  return (
    <>
      <p className="scan-landing__lamp" data-testid="landing-lamp" data-down={down.length > 0}>
        {down.length > 0 ? (
          <>
            <Lamp state="stop" label={t`Down`} />
            <span>
              <Trans>
                Down since {sinceText} · {forText}
              </Trans>
            </span>
          </>
        ) : (
          <>
            <Lamp state="run" label={t`Running`} />
            <span>
              <Trans>Running</Trans>
            </span>
          </>
        )}
      </p>
      <Board columns={3} className="scan-landing__counters" data-testid="landing-counters">
        <Cell
          label={t`Open work orders`}
          value={
            <Link to={`/work-orders?asset=${asset.id}`} className="scan-landing__counter">
              {counter(open.length)}
            </Link>
          }
        />
        <Cell
          label={t`Open requests`}
          value={
            <Link to={`/requests?asset=${asset.id}`} className="scan-landing__counter">
              {counter(openRequests.length)}
            </Link>
          }
        />
        <Cell
          label={t`PM due`}
          value={
            <Link to={`/pm?asset=${asset.id}`} className="scan-landing__counter">
              {counter(pmDue.length)}
            </Link>
          }
        />
      </Board>
      {washdown.may ? (
        <nav
          className="home-actions scan-landing__actions"
          data-count={1}
          aria-label={t`Quick actions`}
          data-testid="landing-actions"
        >
          <WashdownTile washdown={washdown} assetId={asset.id} />
        </nav>
      ) : null}
      <WashdownNote washdown={washdown} />
      <MachineRemarks assetId={asset.id} />
      <Rows
        id="landing-open-wo"
        title={<Trans>Open work orders</Trans>}
        count={open.length}
        allTo={open.length > NEWEST ? `/work-orders?asset=${asset.id}` : undefined}
        empty={<Trans>No open work order on this machine.</Trans>}
      >
        {open.slice(0, NEWEST).map((wo) => {
          const assignee = fieldString(wo, "assignee_id");
          return (
            <WoRow
              key={wo.entity_id}
              wo={wo}
              meta={assignee ? (names.get(assignee) ?? assignee) : t`Unassigned`}
            />
          );
        })}
      </Rows>
      <AlreadyReported
        assetId={asset.id}
        requests={openRequests}
        limit={NEWEST}
        allTo={`/requests?asset=${asset.id}`}
        title={t`Open requests`}
        testId="landing-open-requests"
      />
      {pmDue.length > 0 ? (
        <Rows
          id="landing-pm"
          title={<Trans>PM due</Trans>}
          count={pmDue.length}
          allTo={pmDue.length > NEWEST ? `/pm?asset=${asset.id}` : undefined}
        >
          {pmDue.slice(0, NEWEST).map((wo) => {
            const due = Number(wo.fields.due_at);
            const dueDate = new Intl.DateTimeFormat(i18n.locale, {
              weekday: "short",
              month: "short",
              day: "numeric",
            }).format(due);
            return <WoRow key={wo.entity_id} wo={wo} meta={t`Due ${dueDate}`} />;
          })}
        </Rows>
      ) : null}
      <MachineFeed asset={asset} showEmpty />
    </>
  );
}

// ----- rows -----

/** A list of two-line rows with a heading, a count and an optional "All" link (as on the home). */
function Rows({
  id,
  title,
  count,
  allTo,
  empty,
  children,
}: {
  id: string;
  title: ReactNode;
  count: number;
  allTo?: string;
  empty?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <section
      className="home-sec scan-landing__sec"
      aria-labelledby={`${id}-title`}
      data-testid={id}
    >
      <div className="home-sec__head">
        <h3 id={`${id}-title`} className="home-sec__title">
          {title}
        </h3>
        <span className="ui-mono home-sec__count">{count}</span>
        {allTo ? (
          <Link to={allTo} className="home-sec__all">
            {t`All`}
          </Link>
        ) : null}
      </div>
      {count > 0 ? (
        <ul className="home-list">{children}</ul>
      ) : empty ? (
        <p className="ui-muted home-sec__empty">{empty}</p>
      ) : null}
    </section>
  );
}

/** One work order: number, title, the priority word; the status and a note below; an action at the end. */
function WoRow({ wo, meta, action }: { wo: EditableState; meta?: ReactNode; action?: ReactNode }) {
  const labels = useWoLabels();
  const priority = priorityOf(wo);
  const number = fieldString(wo, "number");
  return (
    <li className="home-row" data-testid="landing-wo" data-wo={wo.entity_id}>
      <div className="home-row__body">
        <span className="home-row__line">
          {number ? <span className="ui-mono home-row__number">{number}</span> : null}
          <Link to={`/work-orders/${wo.entity_id}`} className="home-row__title home-row__name">
            {fieldString(wo, "title") ?? ""}
          </Link>
          {action ?? (
            <span className="wo-priority home-row__end" data-priority={priority}>
              {labels.priority[priority]}
            </span>
          )}
        </span>
        <span className="home-row__meta">
          <WoStatusBadge status={statusOf(wo)} />
          {meta ? <span>{meta}</span> : null}
        </span>
      </div>
    </li>
  );
}
