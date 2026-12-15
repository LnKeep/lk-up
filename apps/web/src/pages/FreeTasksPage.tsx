// `/free` (contracts §168): the mechanic's «общий зал» — every work order, request and remark that
// nobody has taken yet, in the order a mechanic should look (a stopped machine, then the priority,
// then the oldest), each with what a mechanic does with it: **Take it** on a work order (the assignee
// is the person, nothing else changes) and on a request (Accept's batch, a work order of their own),
// §166's **Seen**, **Fixed…** and **Make a work order** on a remark. The list is a reading of the
// replica, so it works offline and shrinks as soon as a colleague's Take reaches the device.

import "../components/remarks.css";
import "./free-tasks.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, EmptyState, NavIcon, type NavIconName, PageHeader } from "@lkup/ui";
import { useState } from "react";
import { Link } from "react-router";
import { FloorOnlyTag } from "../components/FloorOnlyTag.tsx";
import {
  FixedButton,
  MakeWorkOrderButton,
  RemarkAnswerNote,
  SeenButton,
} from "../components/RemarkAnswer.tsx";
import { RemarkFixedSheet } from "../components/RemarkFixedSheet.tsx";
import { type FreeTask, mayTakeRequest, mayTakeWorkOrder } from "../lib/free-tasks.ts";
import { useFreeTasks, useTake } from "../lib/free-tasks-hooks.ts";
import { remarkAnswer } from "../lib/remarks.ts";
import { formatAge, useReporterName } from "../lib/requests.tsx";
import { useTeams } from "../lib/teams.ts";
import { assetLabel, usePersonNames, useWoLabels } from "../lib/work-orders.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";

const ICON: Record<FreeTask["kind"], NavIconName> = {
  work_order: "work-orders",
  request: "requests",
  remark: "people",
};

export function FreeTasksPage() {
  const { t } = useLingui();
  const { mechanic, tasks } = useFreeTasks();
  if (!mechanic) {
    return (
      <>
        <PageHeader title={t`Free tasks`} />
        <EmptyState
          title={<Trans>Free tasks are for mechanics</Trans>}
          description={<Trans>Your work is on the Home screen.</Trans>}
          action={
            <Link to="/" className="ui-btn ui-btn--secondary">
              {t`Home`}
            </Link>
          }
        />
      </>
    );
  }
  return <FreeList tasks={tasks} />;
}

function FreeList({ tasks }: { tasks: readonly FreeTask[] }) {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const labels = useWoLabels();
  const reporter = useReporterName();
  const names = usePersonNames();
  const comments = useReplica("comment");
  const assets = new Map(useLive("asset").map((a) => [a.entity_id, a]));
  const teams = useTeams();
  const take = useTake();
  const error = take.error;
  // The remark whose Fixed… sheet is open, and where the last Take went.
  const [fixing, setFixing] = useState<string | null>(null);
  const [taken, setTaken] = useState<string | null>(null);
  const [fixedWo, setFixedWo] = useState<string | null>(null);
  const now = Date.now();
  const sheetFor = fixing === null ? undefined : tasks.find((x) => x.id === fixing);
  const kindWord: Record<FreeTask["kind"], string> = {
    work_order: t`Work order`,
    request: t`Request`,
    remark: t`Remark`,
  };

  return (
    <>
      <PageHeader
        title={t`Free tasks`}
        description={t`Work nobody has taken yet. Take what you have time for.`}
      />
      {taken ? (
        <p className="remark-sent" role="status" data-testid="free-taken">
          <Link to={`/work-orders/${taken}`}>{t`Taken — open the work order`}</Link>
        </p>
      ) : null}
      {fixedWo ? (
        <p className="remark-sent" role="status" data-testid="free-fixed-saved">
          <Link to={`/work-orders/${fixedWo}`}>{t`Fixed — work order saved`}</Link>
        </p>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert" data-testid="free-error">
          {t`The change could not be saved: ${error}`}
        </p>
      ) : null}
      {tasks.length === 0 ? (
        <EmptyState
          title={<Trans>Nothing is waiting for anyone. Well done.</Trans>}
          description={<Trans>New work orders, requests and remarks show up here.</Trans>}
        />
      ) : (
        <ul className="home-list free-list" data-testid="free-list">
          {tasks.map((task) => {
            const state = task.state;
            const title = fieldString(state, "title") ?? "";
            const number = fieldString(state, "number");
            const machine = task.assetId ? assetLabel(assets.get(task.assetId)) : "";
            const team = task.teamId ? (teams.byId.get(task.teamId)?.name ?? null) : null;
            const href =
              task.kind === "work_order" ? `/work-orders/${task.id}` : `/requests/${task.id}`;
            const age = formatAge(task.created, now, i18n.locale);
            const answer =
              task.kind === "remark"
                ? remarkAnswer(task.id, fieldString(state, "status") ?? "new", comments, names)
                : null;
            const mayTake =
              task.kind === "work_order"
                ? mayTakeWorkOrder(actor, state)
                : task.kind === "request"
                  ? mayTakeRequest(actor, state)
                  : false;
            return (
              <li
                key={task.key}
                className="home-row"
                data-testid="free-row"
                data-kind={task.kind}
                data-stopped={task.stopped || undefined}
              >
                <div className="home-row__body">
                  <span className="home-row__line remark-row__line">
                    <NavIcon name={ICON[task.kind]} />
                    {number ? <span className="ui-mono home-row__number">{number}</span> : null}
                    <Link to={href} className="home-row__title home-row__name">
                      {title}
                    </Link>
                    {task.kind === "remark" && state.fields.floor_only ? <FloorOnlyTag /> : null}
                    {task.stopped ? (
                      <span className="free-tag--stop" data-testid="free-stopped">
                        {t`Stopped`}
                      </span>
                    ) : null}
                    <span className="remark-row__actions">
                      {task.kind !== "remark" && mayTake ? (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={take.busy !== null}
                          data-testid="free-take"
                          onClick={() => {
                            setTaken(null);
                            if (task.kind === "work_order") {
                              void take.takeWorkOrder(task.id).then((ok) => {
                                if (ok) setTaken(task.id);
                              });
                            } else {
                              void take.takeRequest(state).then((workOrderId) => {
                                if (workOrderId) setTaken(workOrderId);
                              });
                            }
                          }}
                        >
                          {t`Take it`}
                        </Button>
                      ) : null}
                      {task.kind === "remark" ? (
                        <>
                          <SeenButton remark={state} size="sm" testId="free-remark-seen" />
                          <FixedButton
                            remark={state}
                            size="sm"
                            testId="free-remark-fixed"
                            onOpen={() => {
                              setFixedWo(null);
                              setFixing(task.id);
                            }}
                          />
                          <MakeWorkOrderButton
                            remark={state}
                            size="sm"
                            testId="free-remark-make-wo"
                          />
                        </>
                      ) : null}
                    </span>
                  </span>
                  <span className="home-row__meta">
                    <span className="free-row__kind">{kindWord[task.kind]}</span>
                    {task.kind !== "work_order" ? <span>{reporter(state)}</span> : null}
                    {machine ? <span>{machine}</span> : null}
                    <span className="wo-priority" data-priority={task.priority}>
                      {labels.priority[task.priority]}
                    </span>
                    <span>{age}</span>
                    {team ? <span data-testid="free-team">{team}</span> : null}
                    {answer ? (
                      <RemarkAnswerNote answer={answer} testId="free-remark-answer" />
                    ) : null}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {sheetFor ? (
        <RemarkFixedSheet
          key={sheetFor.id}
          remark={sheetFor.state}
          onCancel={() => setFixing(null)}
          onSaved={(done) => {
            setFixing(null);
            setFixedWo(done.workOrderId);
          }}
        />
      ) : null}
    </>
  );
}
