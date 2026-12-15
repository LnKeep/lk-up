// Home by role (docs/DESIGN_NAV.md item 1, the owner's decision of 2026-09-26: "A, by role").
// On top the two or three things the role opens the app for, as big tiles; below, the person's
// own list; the board's counters only for the manager and the administrator.
// - Operator: Report a problem, Scan a machine; my requests and what became of them (and the
//   work orders assigned to them, when there are any). A member of a Washdown crew (contracts §172.4)
//   has Scan first and «My machines today» above My requests.
// - Technician: Scan, My work, Free (contracts §168: what nobody has taken yet), New work order;
//   assigned to me (contracts §19); My teams — open work orders of the person's teams with no
//   assignee (contracts §69.4); recent events.
// - Manager, admin: counters (open, overdue, on hold, new requests, down now, downtime of the last
//   seven days), "Done this week" and the Export link; «Today on the floor» (contracts §169: the
//   day's remarks, quick fixes and free tasks, and the repeated remarks); machines down (with Running again), requests
//   to triage, overdue work, PM due this week, unassigned work (contracts §30); the administrator
//   also sees the first steps until the desktop app's setup is finished (plan 5.5); «Who is on
//   now» once the sites have shifts (contracts §88.2). Board for status, paper for work (item 4):
//   only the counters are dark. Contracts §78.4: «Waiting for approval: N» under the counters, a
//   link to the filtered list, while approvals are on or any work order waits.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { approvalOverOf, onShiftAt } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Board, Button, Cell, Lamp, NavIcon, type NavIconName, PageHeader } from "@lkup/ui";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { formatWhen } from "../components/DowntimeBlock.tsx";
import { FloorToday } from "../components/FloorToday.tsx";
import { MachinesToday } from "../components/MachinesToday.tsx";
import { ModuleOnly } from "../components/ModuleOnly.tsx";
import { SetupContinueNote } from "../components/SetupContinueNote.tsx";
import { TimerChip, useMyRunningTimer } from "../components/WorkTimer.tsx";
import { useAdminApi } from "../lib/admin.ts";
import { useWaitingForApproval } from "../lib/approvals.ts";
import { useOrgSettings } from "../lib/custom-fields.tsx";
import { endPatches, formatDuration } from "../lib/downtime.ts";
import { useDowntimeEvents, useNow, useWriteDowntimePatches } from "../lib/downtime-hooks.ts";
import { useFreeTasks } from "../lib/free-tasks-hooks.ts";
import {
  doneThisWeek,
  downtimeLastWeekMs,
  type MachineDown,
  machinesDown,
  pmDueThisWeek,
  unassignedWork,
} from "../lib/manager-board.ts";
import { notificationHref, useNotifications, useNotificationText } from "../lib/notifications.tsx";
import { isPlainRequest } from "../lib/remarks.ts";
import {
  compareRequests,
  formatAge,
  RequestStatusBadge,
  reportedAt,
  requestStatusOf,
} from "../lib/requests.tsx";
import { useShifts } from "../lib/shifts.ts";
import { teamsOf, useMyCrews, useTeams } from "../lib/teams.ts";
import { dateInZone } from "../lib/wo-form.ts";
import {
  createdAt,
  isOpenWork,
  mayCreateWorkOrder,
  priorityOf,
  statusOf,
  usePersonNames,
  useWoLabels,
  WoStatusBadge,
} from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica, useRole } from "../sync/replica.ts";

const DEFAULT_ORG_NAME = "LineKeeper Up";

/** How many rows a home list shows before "All". */
const HOME_ROWS = 5;

interface Checks {
  password: boolean;
  plant: boolean;
  people: boolean;
  phone: boolean;
  backup: boolean;
}

export function DashboardPage() {
  const role = useRole();
  if (role === "operator") return <OperatorHome />;
  if (role === "technician") return <TechnicianHome />;
  if (role === "viewer") return <ViewerHome />;
  return <ManagerHome />;
}

/** "Hi, Olga" from the person's name; "Home" while the name is not known yet. */
function useGreeting(): string {
  const { t } = useLingui();
  const sync = useSync();
  const people = useLive("person");
  const me = people.find((p) => p.entity_id === sync.personId);
  const first = (fieldString(me, "name") ?? "").trim().split(/\s+/)[0] ?? "";
  return first === "" ? t`Home` : t`Hi, ${first}`;
}

function OperatorHome() {
  const { t } = useLingui();
  // Contracts §172.4: a member of a Washdown crew scans first (the crew starts every run at a tag) and
  // sees «My machines today» above My requests; another operator's Home is as it was.
  const crew = useMyCrews().length > 0;
  const report: HomeAction = {
    to: "/requests/new",
    icon: "report",
    label: t`Report a problem`,
    tone: "go",
  };
  const scan: HomeAction = { to: "/scan", icon: "scan", label: t`Scan a machine`, tone: "board" };
  return (
    <>
      <PageHeader title={useGreeting()} label={t`Operator`} />
      <HomeActions actions={crew ? [scan, report] : [report, scan]} />
      {crew ? <MachinesToday /> : null}
      <MyRequests />
      <AssignedToMe hideWhenEmpty />
      <MyTeamsWork hideWhenEmpty />
    </>
  );
}

function TechnicianHome() {
  const { t } = useLingui();
  const mine = useMyOpenWork();
  const mayCreate = mayCreateWorkOrder(useActor());
  const count = mine.length;
  // Contracts §168.5: what nobody has taken yet.
  const free = useFreeTasks().tasks.length;
  return (
    <>
      <PageHeader title={useGreeting()} label={t`Technician`} />
      <HomeActions
        actions={[
          { to: "/scan", icon: "scan", label: t`Scan`, tone: "go" },
          { to: "/work-orders", icon: "work-orders", label: t`My work · ${count}`, tone: "board" },
          { to: "/free", icon: "requests", label: t`Free · ${free}`, tone: "board" },
          ...(mayCreate
            ? [
                {
                  to: "/work-orders/new",
                  icon: "work-orders" as const,
                  label: t`New work order`,
                  tone: "paper" as const,
                },
              ]
            : []),
        ]}
      />
      <AssignedToMe />
      <MyTeamsWork hideWhenEmpty />
      <Recent />
    </>
  );
}

/**
 * Contracts §68.1: a viewer sees the plant at a glance (the manager's board, read-only — it has
 * no actions) and changes nothing.
 */
function ViewerHome() {
  const { t } = useLingui();
  return (
    <>
      <PageHeader
        title={useGreeting()}
        label={t({ message: "Viewer", context: "role" })}
        description={t`Open work, overdue maintenance and today's requests at a glance.`}
      />
      <ManagerBoard />
      <Recent />
    </>
  );
}

function ManagerHome() {
  const { t } = useLingui();
  const role = useRole();
  const org = useLive("org")[0];
  const setupDone = org ? org.fields.setup_completed_at != null : true;
  return (
    <>
      <PageHeader
        title={t`Dashboard`}
        label={role === "admin" ? t`Admin` : role === "manager" ? t`Manager` : undefined}
        description={t`Open work, overdue maintenance and today's requests at a glance.`}
      />
      {role === "admin" && org && !setupDone ? (
        <SetupChecklist orgName={fieldString(org, "name") ?? ""} />
      ) : null}
      <ManagerBoard floor={<FloorToday />} />
      {/* Contracts §95.1: only while the Shifts module is on. */}
      <ModuleOnly module="shifts">
        <WhoIsOnNow />
      </ModuleOnly>
    </>
  );
}

/**
 * Contracts §88.2: «Who is on now» on the manager's home — the people whose shift covers this
 * moment in its site's zone (a night shift since yesterday too), soonest end first, with the
 * shift and when it ends on that site's clock. Shown only once the manager's sites have shifts.
 */
function WhoIsOnNow() {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const shifts = useShifts();
  const names = usePersonNames();
  const now = useNow();
  const sites = actor?.site_ids ?? [];
  if (!shifts.live.some((s) => sites.includes(s.site_id))) return null;
  const on = onShiftAt(shifts.roster, now, dateInZone, sites);
  const until = (ms: number, zone: string) =>
    new Intl.DateTimeFormat(i18n.locale, {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: zone,
    }).format(ms);
  return (
    <HomeSection
      id="home-on-shift-title"
      testId="home-on-shift"
      title={<Trans>Who is on now</Trans>}
      count={on.length}
      allTo="/settings/shifts"
      allLabel={t`Shifts`}
      empty={<Trans>Nobody's shift covers this moment.</Trans>}
    >
      {on.length === 0
        ? null
        : on.map((o) => {
            const end = until(o.span.end, shifts.roster.zoneOf(o.shift.site_id));
            return (
              <HomeRow
                key={`${o.person_id}|${o.shift.id}`}
                to={`/settings/people/${o.person_id}`}
                number={null}
                title={names.get(o.person_id) ?? t`Unknown person`}
                end={<span data-testid="on-shift-until">{t`until ${end}`}</span>}
                status={<span className="ui-muted">{o.shift.name}</span>}
              />
            );
          })}
    </HomeSection>
  );
}

interface HomeAction {
  to: string;
  icon: NavIconName;
  label: string;
  /** `go`: the lit green pushbutton; `board`: a dark board object; `paper`: white on the wall. */
  tone: "go" | "board" | "paper";
}

/** The role's big tiles: one tap to what the role opens the app for. */
function HomeActions({ actions }: { actions: readonly HomeAction[] }) {
  const { t } = useLingui();
  return (
    <nav
      className="home-actions"
      data-count={actions.length}
      aria-label={t`Quick actions`}
      data-testid="home-actions"
    >
      {actions.map((a) => (
        <Link
          key={a.to}
          to={a.to}
          className={
            a.tone === "board"
              ? "home-tile home-tile--board on-board"
              : `home-tile home-tile--${a.tone}`
          }
        >
          <NavIcon name={a.icon} />
          <span className="home-tile__label">{a.label}</span>
        </Link>
      ))}
    </nav>
  );
}

/** A home list: a heading with a count and an "All" link, then two-line rows. */
function HomeSection({
  id,
  title,
  count,
  allTo,
  allLabel,
  empty,
  testId,
  children,
}: {
  id: string;
  title: ReactNode;
  count?: number;
  allTo?: string;
  allLabel?: string;
  empty?: ReactNode;
  testId: string;
  children?: ReactNode;
}) {
  return (
    <section className="home-sec" aria-labelledby={id} data-testid={testId}>
      <div className="home-sec__head">
        <h2 id={id} className="home-sec__title">
          {title}
        </h2>
        {count !== undefined ? <span className="ui-mono home-sec__count">{count}</span> : null}
        {allTo ? (
          <Link to={allTo} className="home-sec__all">
            {allLabel}
          </Link>
        ) : null}
      </div>
      {children ? (
        <ul className="home-list">{children}</ul>
      ) : (
        <p className="ui-muted home-sec__empty">{empty}</p>
      )}
    </section>
  );
}

/** One row: number and title, the right-hand word; the status and a short note below. */
function HomeRow({
  to,
  number,
  title,
  end,
  status,
  meta,
}: {
  to: string;
  number: string | null;
  title: string;
  end?: ReactNode;
  status: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <li className="home-row">
      <Link to={to} className="home-row__link">
        <span className="home-row__line">
          {number ? <span className="ui-mono home-row__number">{number}</span> : null}
          <span className="home-row__title">{title}</span>
          {end ? <span className="home-row__end">{end}</span> : null}
        </span>
        <span className="home-row__meta">
          {status}
          {meta ? <span>{meta}</span> : null}
        </span>
      </Link>
    </li>
  );
}

function PriorityWord({ item }: { item: EditableState }) {
  const labels = useWoLabels();
  const priority = priorityOf(item);
  return (
    <span className="wo-priority" data-priority={priority}>
      {labels.priority[priority]}
    </span>
  );
}

/** The open work orders assigned to the signed-in person, newest first (contracts §19). */
function useMyOpenWork(): EditableState[] {
  const sync = useSync();
  const workOrders = useLive("work_order");
  return workOrders
    .filter((wo) => wo.fields.assignee_id === sync.personId && isOpenWork(statusOf(wo)))
    .sort((a, b) => createdAt(b) - createdAt(a));
}

function AssignedToMe({ hideWhenEmpty = false }: { hideWhenEmpty?: boolean }) {
  const { t } = useLingui();
  const mine = useMyOpenWork();
  const timer = useMyRunningTimer();
  if (hideWhenEmpty && mine.length === 0) return null;
  return (
    <HomeSection
      id="wo-mine-title"
      testId="assigned-to-me"
      title={<Trans>Assigned to me</Trans>}
      count={mine.length}
      allTo="/work-orders"
      allLabel={t`All work orders`}
      empty={<Trans>Nothing assigned to you yet.</Trans>}
    >
      {mine.length === 0
        ? null
        : mine.map((wo) => (
            <HomeRow
              key={wo.entity_id}
              to={`/work-orders/${wo.entity_id}`}
              number={fieldString(wo, "number")}
              title={fieldString(wo, "title") ?? ""}
              end={
                <>
                  <PriorityWord item={wo} />
                  {/* Contracts §64: the viewer's timer runs on it. */}
                  {timer?.work_order_id === wo.entity_id ? <TimerChip /> : null}
                </>
              }
              status={<WoStatusBadge status={statusOf(wo)} />}
            />
          ))}
    </HomeSection>
  );
}

/**
 * Contracts §69.4: the open work orders of the person's live teams that nobody is assigned to,
 * newest first — what the team may pick up, below the person's own.
 */
function useMyTeamsOpenWork(): EditableState[] {
  const sync = useSync();
  const teams = useTeams();
  const workOrders = useLive("work_order");
  const mine = new Set(teamsOf(teams.live, sync.personId).map((team) => team.id));
  if (mine.size === 0) return [];
  return workOrders
    .filter((wo) => {
      const team = fieldString(wo, "team_id");
      return (
        team !== null &&
        mine.has(team) &&
        fieldString(wo, "assignee_id") === null &&
        isOpenWork(statusOf(wo))
      );
    })
    .sort((a, b) => createdAt(b) - createdAt(a));
}

function MyTeamsWork({ hideWhenEmpty = false }: { hideWhenEmpty?: boolean }) {
  const { t } = useLingui();
  const work = useMyTeamsOpenWork();
  const teams = useTeams();
  if (hideWhenEmpty && work.length === 0) return null;
  return (
    <HomeSection
      id="wo-my-teams-title"
      testId="my-teams"
      title={<Trans>My teams</Trans>}
      count={work.length}
      allTo="/work-orders?status=open,in_progress,on_hold&assignee=unassigned&team=mine"
      allLabel={t`All team work`}
      empty={<Trans>Nothing waiting for your teams.</Trans>}
    >
      {work.length === 0
        ? null
        : work.slice(0, HOME_ROWS).map((wo) => {
            const team = teams.byId.get(fieldString(wo, "team_id") ?? "");
            return (
              <HomeRow
                key={wo.entity_id}
                to={`/work-orders/${wo.entity_id}`}
                number={fieldString(wo, "number")}
                title={fieldString(wo, "title") ?? ""}
                end={<PriorityWord item={wo} />}
                status={<WoStatusBadge status={statusOf(wo)} />}
                meta={team?.name}
              />
            );
          })}
    </HomeSection>
  );
}

/** The operator's own requests, newest first, with what became of them. */
function MyRequests() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const requests = useLive("request");
  const assets = new Map(useLive("asset").map((a) => [a.entity_id, a]));
  const now = Date.now();
  const mine = requests
    // Contracts §165.7: My requests are requests; a remark has its own place.
    .filter((r) => isPlainRequest(r) && r.fields.reporter_id === sync.personId)
    .sort((a, b) => reportedAt(b) - reportedAt(a));
  const shown = mine.slice(0, HOME_ROWS);
  return (
    <HomeSection
      id="my-requests-title"
      testId="my-requests"
      title={<Trans>My requests</Trans>}
      count={mine.length}
      allTo="/requests"
      allLabel={t`All`}
      empty={<Trans>Nothing reported yet. Something wrong with a machine? Report it above.</Trans>}
    >
      {shown.length === 0
        ? null
        : shown.map((r) => (
            <HomeRow
              key={r.entity_id}
              to={`/requests/${r.entity_id}`}
              number={fieldString(r, "number")}
              title={fieldString(r, "title") ?? ""}
              end={fieldString(assets.get(fieldString(r, "asset_id") ?? ""), "name") ?? undefined}
              status={<RequestStatusBadge status={requestStatusOf(r)} />}
              meta={formatAge(reportedAt(r), now, i18n.locale)}
            />
          ))}
    </HomeSection>
  );
}

/** The person's latest notifications: what happened around their work (contracts §25). */
function Recent() {
  const { t } = useLingui();
  const text = useNotificationText();
  const latest = useNotifications().slice(0, 3);
  if (latest.length === 0) return null;
  return (
    <section className="home-sec" aria-labelledby="home-recent-title" data-testid="home-recent">
      <div className="home-sec__head">
        <h2 id="home-recent-title" className="home-sec__title">
          <Trans>Recent</Trans>
        </h2>
        <Link to="/notifications" className="home-sec__all">
          {t`All`}
        </Link>
      </div>
      <ul className="home-recent">
        {latest.map((n) => (
          <li key={n.entity_id}>
            <Link to={notificationHref(n)}>{text(n)}</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

const HOUR = 3_600_000;

/** `3.5 h` (one decimal under ten hours), `42 h`: the board's downtime of the week. */
function formatHours(ms: number, locale: string): string {
  const hours = ms / HOUR;
  const digits = hours < 10 ? 1 : 0;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(hours)} h`;
}

/**
 * Manager and admin: the counters (with the machines down and the week's downtime), what was done
 * this week, then the machines down, the requests to triage, the overdue work, the PM due this
 * week and the work nobody has (contracts §30).
 */
function ManagerBoard({ floor = null }: { floor?: ReactNode }) {
  const { t, i18n } = useLingui();
  const workOrders = useLive("work_order");
  const requests = useLive("request");
  const events = useDowntimeEvents();
  const names = usePersonNames();
  const assets = new Map(useLive("asset").map((a) => [a.entity_id, a]));
  const now = useNow();
  const open = workOrders.filter((wo) => isOpenWork(statusOf(wo)));
  const onHold = open.filter((wo) => statusOf(wo) === "on_hold");
  const overdue = open
    .filter((wo) => typeof wo.fields.due_at === "number" && wo.fields.due_at < now)
    .sort((a, b) => Number(a.fields.due_at) - Number(b.fields.due_at));
  // Contracts §165.7: a remark is never in New requests or To triage.
  const toTriage = requests
    .filter((r) => isPlainRequest(r) && requestStatusOf(r) === "new")
    .sort(compareRequests);
  const down = machinesDown(events);
  const downtimeWeek = downtimeLastWeekMs(events, now);
  const pmDue = pmDueThisWeek(workOrders, now);
  const unassigned = unassignedWork(workOrders);
  const doneWeek = doneThisWeek(workOrders, now);
  // Contracts §78.4: the work orders waiting for a manager's approval.
  const waitingApproval = useWaitingForApproval(workOrders).size;
  const approvalsOn = approvalOverOf(useOrgSettings()) !== null;
  const assetName = (wo: EditableState) =>
    fieldString(assets.get(fieldString(wo, "asset_id") ?? ""), "name");
  return (
    <>
      <Board
        // Six counters in even rows (app.css sets the count by width): never five and a lone one.
        columns="repeat(var(--home-counter-columns), minmax(0, 1fr))"
        className="home-counters"
        data-testid="home-counters"
      >
        <Cell
          label={t({ message: "Open", context: "counter of work orders" })}
          value={<span className="ui-mono">{open.length}</span>}
        />
        <Cell
          label={t({ message: "Overdue", context: "counter of work orders" })}
          value={
            <span className="ui-mono" data-tone={overdue.length > 0 ? "stop" : undefined}>
              {overdue.length}
            </span>
          }
        />
        <Cell
          label={t`On hold`}
          value={
            <span className="ui-mono" data-tone={onHold.length > 0 ? "warn" : undefined}>
              {onHold.length}
            </span>
          }
        />
        <Cell
          label={t`New requests`}
          value={
            <span className="ui-mono" data-tone={toTriage.length > 0 ? "warn" : undefined}>
              {toTriage.length}
            </span>
          }
        />
        <Cell
          label={t({ message: "Down now", context: "counter of machines" })}
          data-testid="counter-down"
          value={
            <span className="ui-mono" data-tone={down.length > 0 ? "stop" : undefined}>
              {down.length}
            </span>
          }
        />
        <Cell
          label={t`Downtime · 7 days`}
          data-testid="counter-downtime"
          value={<span className="ui-mono">{formatHours(downtimeWeek, i18n.locale)}</span>}
        />
      </Board>
      <p className="home-board-foot" data-testid="home-done-week">
        <span>
          <Trans>
            Done this week: <span className="ui-mono">{doneWeek}</span>
          </Trans>
        </span>
        <Link to="/settings/export" className="home-sec__all" data-testid="home-export">
          {t`Export`}
        </Link>
      </p>
      {approvalsOn || waitingApproval > 0 ? (
        <p className="home-board-foot" data-testid="home-approvals">
          <span>
            <Trans>
              Waiting for approval: <span className="ui-mono">{waitingApproval}</span>
            </Trans>
          </span>
          <Link to="/work-orders?approval=waiting" className="home-sec__all">
            {t`Review`}
          </Link>
        </p>
      ) : null}
      {/* Contracts §169.1: the day's remarks, quick fixes and free tasks; the manager's board only. */}
      {floor}
      <MachinesDown down={down} now={now} />
      <HomeSection
        id="home-triage-title"
        testId="home-triage"
        title={<Trans>To triage</Trans>}
        count={toTriage.length}
        allTo="/requests"
        allLabel={t`All requests`}
        empty={<Trans>No new requests.</Trans>}
      >
        {toTriage.length === 0
          ? null
          : toTriage
              .slice(0, HOME_ROWS)
              .map((r) => (
                <HomeRow
                  key={r.entity_id}
                  to={`/requests/${r.entity_id}`}
                  number={fieldString(r, "number")}
                  title={fieldString(r, "title") ?? ""}
                  end={<span className="home-row__cta">{t`Triage`}</span>}
                  status={<RequestStatusBadge status="new" />}
                  meta={[
                    fieldString(assets.get(fieldString(r, "asset_id") ?? ""), "name"),
                    formatAge(reportedAt(r), now, i18n.locale),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                />
              ))}
      </HomeSection>
      <HomeSection
        id="home-overdue-title"
        testId="home-overdue"
        title={t({ message: "Overdue", context: "counter of work orders" })}
        count={overdue.length}
        allTo="/work-orders"
        allLabel={t`All work orders`}
        empty={<Trans>Nothing overdue.</Trans>}
      >
        {overdue.length === 0
          ? null
          : overdue.slice(0, HOME_ROWS).map((wo) => {
              const assignee = fieldString(wo, "assignee_id");
              const days = Math.floor((now - Number(wo.fields.due_at)) / 86_400_000);
              return (
                <HomeRow
                  key={wo.entity_id}
                  to={`/work-orders/${wo.entity_id}`}
                  number={fieldString(wo, "number")}
                  title={fieldString(wo, "title") ?? ""}
                  end={<PriorityWord item={wo} />}
                  status={<Lamp state="stop" label={t`Overdue`} />}
                  meta={
                    <>
                      <Plural value={days} _0="Late" one="# day late" other="# days late" />
                      {assignee ? ` · ${names.get(assignee) ?? assignee}` : ""}
                    </>
                  }
                />
              );
            })}
      </HomeSection>
      {/* Contracts §95.1: PM due only while the PM module is on. */}
      <ModuleOnly module="pm">
        <HomeSection
          id="home-pm-title"
          testId="home-pm-due"
          title={<Trans>PM due this week</Trans>}
          count={pmDue.length}
          allTo="/pm"
          allLabel={t`All PM`}
          empty={<Trans>No preventive work due this week.</Trans>}
        >
          {pmDue.length === 0
            ? null
            : pmDue.slice(0, HOME_ROWS).map((wo) => {
                const due = Number(wo.fields.due_at);
                const assignee = fieldString(wo, "assignee_id");
                const dueDate = new Intl.DateTimeFormat(i18n.locale, {
                  weekday: "short",
                  month: "short",
                  day: "numeric",
                }).format(due);
                return (
                  <HomeRow
                    key={wo.entity_id}
                    to={`/work-orders/${wo.entity_id}`}
                    number={fieldString(wo, "number")}
                    title={fieldString(wo, "title") ?? ""}
                    end={<PriorityWord item={wo} />}
                    status={
                      due < now ? (
                        <Lamp state="stop" label={t`Overdue`} />
                      ) : (
                        <WoStatusBadge status={statusOf(wo)} />
                      )
                    }
                    meta={[
                      t`Due ${dueDate}`,
                      assetName(wo),
                      assignee ? (names.get(assignee) ?? assignee) : t`Unassigned`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  />
                );
              })}
        </HomeSection>
      </ModuleOnly>
      <HomeSection
        id="home-unassigned-title"
        testId="home-unassigned"
        title={<Trans>Unassigned</Trans>}
        count={unassigned.length}
        allTo="/work-orders"
        allLabel={t`All work orders`}
        empty={<Trans>Every open work order has someone on it.</Trans>}
      >
        {unassigned.length === 0
          ? null
          : unassigned
              .slice(0, HOME_ROWS)
              .map((wo) => (
                <HomeRow
                  key={wo.entity_id}
                  to={`/work-orders/${wo.entity_id}`}
                  number={fieldString(wo, "number")}
                  title={fieldString(wo, "title") ?? ""}
                  end={<PriorityWord item={wo} />}
                  status={<WoStatusBadge status={statusOf(wo)} />}
                  meta={[assetName(wo), formatAge(createdAt(wo), now, i18n.locale)]
                    .filter(Boolean)
                    .join(" · ")}
                />
              ))}
      </HomeSection>
    </>
  );
}

/**
 * The machines down now (contracts §30): the asset, since when and for how long, the request and
 * work order its stop names, and **Running again** (ends every ongoing stop of the asset the
 * person may end, like the asset page's "Machine running again").
 */
function MachinesDown({ down, now }: { down: readonly MachineDown[]; now: number }) {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const writePatches = useWriteDowntimePatches();
  // Removed records keep their names: an asset deleted while it was down still reads as itself.
  const assets = new Map(useReplica("asset").map((a) => [a.entity_id, a]));
  const requests = new Map(useReplica("request").map((r) => [r.entity_id, r]));
  const workOrders = new Map(useReplica("work_order").map((w) => [w.entity_id, w]));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function runningAgain(machine: MachineDown): Promise<void> {
    if (busy) return;
    setBusy(machine.asset_id);
    setError(null);
    try {
      await writePatches(endPatches(machine.events, actor, Date.now()));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <HomeSection
      id="home-down-title"
      testId="home-machines-down"
      title={<Trans>Machines down</Trans>}
      count={down.length}
      allTo="/assets"
      allLabel={t`All assets`}
      empty={<Trans>Every machine is running.</Trans>}
    >
      {down.length === 0 && !error ? null : (
        <>
          {down.map((m) => {
            const asset = assets.get(m.asset_id);
            const code = fieldString(asset, "code");
            const name = fieldString(asset, "name") ?? m.asset_id;
            const request = m.request_id ? requests.get(m.request_id) : undefined;
            const workOrder = m.work_order_id ? workOrders.get(m.work_order_id) : undefined;
            const endable = endPatches(m.events, actor, now).length > 0;
            const sinceText = formatWhen(m.since, now, i18n.locale);
            const forText = formatDuration(Math.max(0, now - m.since));
            return (
              <li key={m.asset_id} className="home-row" data-testid="machine-down">
                <div className="home-row__body">
                  <span className="home-row__line">
                    {code ? <span className="ui-mono home-row__number">{code}</span> : null}
                    <Link to={`/assets/${m.asset_id}`} className="home-row__title home-row__name">
                      {name}
                    </Link>
                    {endable ? (
                      <Button
                        size="sm"
                        className="home-row__end"
                        disabled={busy !== null}
                        onClick={() => void runningAgain(m)}
                        data-testid="machine-running"
                      >
                        <Trans>Running again</Trans>
                      </Button>
                    ) : null}
                  </span>
                  <span className="home-row__meta">
                    <Lamp state="stop" label={t`Down`} />
                    <span>
                      <Trans>
                        Down since {sinceText} · {forText}
                      </Trans>
                    </span>
                    {request ? (
                      <Link to={`/requests/${request.entity_id}`} className="home-row__ref">
                        {fieldString(request, "number") ?? t`Request`}
                      </Link>
                    ) : null}
                    {workOrder ? (
                      <Link to={`/work-orders/${workOrder.entity_id}`} className="home-row__ref">
                        {fieldString(workOrder, "number") ?? t`Work order`}
                      </Link>
                    ) : null}
                  </span>
                </div>
              </li>
            );
          })}
          {error ? (
            <li className="home-row">
              <p className="home-row__body home-row__error" role="alert">
                {error}
              </p>
            </li>
          ) : null}
        </>
      )}
    </HomeSection>
  );
}

/** The first steps (plan 5.5 wizard), each with a lamp; the checks come from the replica and the admin API. */
function SetupChecklist({ orgName }: { orgName: string }) {
  const { t } = useLingui();
  const api = useAdminApi();
  const sync = useSync();
  const people = useLive("person");
  const [server, setServer] = useState<{
    password: boolean;
    phone: boolean;
    backup: boolean;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.listPeople(), api.listSnapshots()])
      .then(([list, snaps]) => {
        if (cancelled) return;
        const me = list.find((p) => p.person_id === sync.personId);
        setServer({
          password: me?.has_password ?? false,
          phone: list.some((p) => p.nodes.some((n) => n.kind === "phone" && n.revoked_at === null)),
          backup: snaps.snapshots.length > 0,
        });
      })
      .catch(() => {
        if (!cancelled) setServer({ password: false, phone: false, backup: false });
      });
    return () => {
      cancelled = true;
    };
  }, [api, sync.personId]);

  const checks: Checks = {
    password: server?.password ?? false,
    plant: orgName.trim() !== "" && orgName !== DEFAULT_ORG_NAME,
    people: people.length > 1,
    phone: server?.phone ?? false,
    backup: server?.backup ?? false,
  };
  const items: Array<{ key: keyof Checks; label: string }> = [
    { key: "password", label: t`Set your password` },
    { key: "plant", label: t`Name the plant` },
    { key: "people", label: t`Add people and invite them` },
    { key: "phone", label: t`Connect a phone` },
    { key: "backup", label: t`Make the first backup` },
  ];
  const done = items.filter((i) => checks[i.key]).length;

  return (
    <section
      className="checklist on-board"
      aria-labelledby="checklist-title"
      data-testid="setup-checklist"
    >
      <div className="checklist__head">
        <h2 id="checklist-title" className="checklist__title">
          <Trans>First steps</Trans>
        </h2>
        <span className="ui-mono checklist__count">
          {done}/{items.length}
        </span>
      </div>
      <ul className="checklist__items">
        {items.map((i) => (
          <li key={i.key} className="checklist__item" data-done={checks[i.key] ? "1" : "0"}>
            <Lamp
              state={checks[i.key] ? "run" : "warn"}
              lit={server !== null || i.key === "plant" || i.key === "people"}
            />
            <span>{i.label}</span>
          </li>
        ))}
      </ul>
      <p className="ui-muted checklist__note">
        {/* Contracts §45: the macOS app has the assistant; elsewhere the setup is finished here. */}
        <SetupContinueNote />
      </p>
    </section>
  );
}
