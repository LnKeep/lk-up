// `/pm/new` and `/pm/:id` (plan 3.3 items 6–7, 4.2; contracts §24; docs/DESIGN_NAV.md item 5).
// New = the schedule form → one `pm_schedule` create through `useSync().write`, then its page.
// The page is one long column: the facts (next due date, repeats, lead, asset, assignee, site),
// for managers the form again (every field, the checklist editor — add, reorder, remove items of
// the two kinds — the next due date to postpone, a live preview of the next five due dates; a
// save writes only the changed fields), for technicians the checklist and the preview read-only,
// then the work orders the server generated from it, and a sticky bar with Pause / Resume. The
// server's generator does the rest (it runs right after the op reaches it). A meter schedule
// (contracts §54) shows its due value with the forecast, the interval and the meter instead of the
// calendar facts (`PmMeterSummary.tsx`), and previews the next due values.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { canWrite, leadStart, pmPlanOf } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, EmptyState, PageHeader } from "@lkup/ui";
import { type ReactNode, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { DeleteAction } from "../components/DeleteAction.tsx";
import { DeletedRecord } from "../components/DeletedRecord.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { PmForm, Preview, usePickLists } from "../components/PmForm.tsx";
import { MeterScheduleFacts } from "../components/PmMeterSummary.tsx";
import { MeterPreview } from "../components/PmTriggerFields.tsx";
import { ProcedurePreview } from "../components/ProcedurePicker.tsx";
import { RecordHistoryButton } from "../components/RecordHistory.tsx";
import {
  checklistOf,
  createPmPayload,
  currentDueOf,
  emptyPmForm,
  formatLimits,
  formFromSchedule,
  lastDueOf,
  mayEditPm,
  mayPlanPm,
  type PmFormValues,
  pmActivePatch,
  pmPatchFor,
  pmSchemaProblem,
  previewDates,
} from "../lib/pm.ts";
import { Every, PmActiveBadge, usePmLabels } from "../lib/pm-labels.tsx";
import { dateInZone } from "../lib/wo-form.ts";
import {
  assetLabel,
  statusOf,
  usePersonNames,
  useSiteNames,
  useWoLabels,
  WoStatusBadge,
} from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRecord, useStore } from "../sync/replica.ts";

function Waiting({ children }: { children: ReactNode }) {
  return (
    <p className="shell-note ui-muted" aria-live="polite">
      {children}
    </p>
  );
}

function formatDate(ms: number, zone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: zone }).format(ms);
}

// ----- /pm/new -----

export function PmNewPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  if (actor === null && sync.state.lastSyncAt === null && !sync.state.lastError) {
    return (
      <Waiting>
        <Trans>Waiting for the first sync…</Trans>
      </Waiting>
    );
  }
  if (!mayPlanPm(actor)) {
    return (
      <>
        <PageHeader title={t`New schedule`} />
        <EmptyState
          title={<Trans>Managers plan preventive maintenance</Trans>}
          description={<Trans>Ask a manager to add the schedule.</Trans>}
          action={
            <Link to="/pm" className="ui-btn ui-btn--secondary">
              {t`Back to preventive maintenance`}
            </Link>
          }
        />
      </>
    );
  }
  return <NewSchedule siteIds={actor?.site_ids ?? []} />;
}

function NewSchedule({ siteIds }: { siteIds: readonly string[] }) {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const lists = usePickLists(siteIds);
  const initial = useMemo(() => emptyPmForm(), []);

  async function submit(values: PmFormValues): Promise<void> {
    const zone = lists.zones.get(values.site_id) ?? "UTC";
    const payload = createPmPayload(values, zone);
    const problem = pmSchemaProblem("create", payload);
    if (problem) throw new Error(problem);
    const op = await sync.write({ entity: "pm_schedule", kind: "create", payload });
    navigate(`/pm/${op.entity_id}`);
  }

  return (
    <div className="pm">
      <PageHeader title={t`New schedule`} label={t`PM`} />
      <PmForm
        lists={lists}
        initial={initial}
        submitLabel={t`Create schedule`}
        cancelTo="/pm"
        onSubmit={submit}
      />
    </div>
  );
}

// ----- /pm/:id -----

export function PmSchedulePage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const schedule = useRecord("pm_schedule", id);
  if (!schedule) {
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`PM schedule`} />
        <EmptyState
          title={<Trans>Schedule not found</Trans>}
          description={
            <Trans>
              Technicians and up see the schedules of their sites. It may also not have reached this
              device yet: sync and try again.
            </Trans>
          }
          action={
            <Link to="/pm" className="ui-btn ui-btn--secondary">
              {t`Back to preventive maintenance`}
            </Link>
          }
        />
      </>
    );
  }
  // Contracts §46: a deleted schedule opened by URL is never the form.
  if (schedule.fields.deleted_at != null) {
    return <DeletedRecord entity="pm_schedule" record={schedule} />;
  }
  return <ScheduleScreen schedule={schedule} />;
}

function ScheduleScreen({ schedule }: { schedule: EditableState }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const store = useStore();
  const labels = usePmLabels();
  const people = usePersonNames();
  const sites = useSiteNames();
  const id = schedule.entity_id;
  const fields = schedule.fields;
  const siteId = fieldString(schedule, "site_id") ?? "";
  const siteIds = useMemo(
    () => (actor ? [...new Set([...actor.site_ids, siteId])] : [siteId]),
    [actor, siteId],
  );
  const lists = usePickLists(siteIds);
  const zone = lists.zones.get(siteId) ?? "UTC";
  const plan = pmPlanOf(fields);
  const lastDue = lastDueOf(store?.lookup ?? null, fields);
  const due = currentDueOf(fields, lastDue, zone);
  const lead = plan?.lead_days ?? 0;
  const opens =
    due !== null && plan?.active
      ? formatDate(leadStart(due, plan.lead_days, zone), zone, i18n.locale)
      : null;
  const title = fieldString(schedule, "title") ?? "";
  const assetId = fieldString(schedule, "asset_id");
  const assetRecord = useRecord("asset", assetId ?? undefined);
  const assigneeId = fieldString(schedule, "assignee_id");
  const editable = mayEditPm(actor, fields);
  const active = plan?.active ?? fields.active !== false;
  const checklist = checklistOf(fields.checklist);
  const version = checklist?.version ?? 0;
  const initial = useMemo(() => formFromSchedule(fields, lastDue, zone), [fields, lastDue, zone]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function save(values: PmFormValues, before: PmFormValues): Promise<void> {
    const valuesZone = lists.zones.get(values.site_id) ?? zone;
    const patch = pmPatchFor(before, values, valuesZone, version);
    if (Object.keys(patch).length === 0) return;
    if (!actor || !canWrite(actor, "pm_schedule", "update", fields, patch).ok) {
      throw new Error("not_allowed");
    }
    const problem = pmSchemaProblem("update", patch);
    if (problem) throw new Error(problem);
    await sync.write({ entity: "pm_schedule", entity_id: id, kind: "update", payload: patch });
    setSaved(true);
  }

  async function setActive(next: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const payload = pmActivePatch(fields, next);
      if (Object.keys(payload).length > 0) {
        await sync.write({ entity: "pm_schedule", entity_id: id, kind: "update", payload });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="wo pm" data-testid="pm-schedule">
      <PageHeader
        title={title}
        label={t`PM schedule`}
        actions={
          <>
            <PmActiveBadge active={active} testId="pm-active" />
            {/* Contracts §117: the record's history, from the server's change log. */}
            <RecordHistoryButton entity="pm_schedule" id={id} />
          </>
        }
      />
      <dl className="wo__facts">
        {fields.mode === "meter" ? (
          <MeterScheduleFacts fields={fields} zone={zone} />
        ) : (
          <>
            <dt>{t`Next due`}</dt>
            <dd data-testid="pm-next-due" data-date={due === null ? "" : dateInZone(due, zone)}>
              {due === null ? "—" : formatDate(due, zone, i18n.locale)}
              {opens !== null ? (
                <span className="ui-muted">
                  {" · "}
                  <Trans>the work order appears on {opens}</Trans>
                </span>
              ) : null}
            </dd>
          </>
        )}
        {plan ? (
          <>
            <dt>{t`Repeats`}</dt>
            <dd>
              <Every count={plan.interval_count} unit={plan.interval_unit} />
              {" · "}
              {labels.mode[plan.mode]}
            </dd>
            <dt>{t`Lead`}</dt>
            <dd>
              <Plural
                value={lead}
                _0="On the due day"
                one="# day before it is due"
                other="# days before it is due"
              />
            </dd>
          </>
        ) : null}
        <dt>{t`Asset`}</dt>
        <dd>
          {assetId ? (
            <Link to={`/assets/${assetId}`}>{assetRecord ? assetLabel(assetRecord) : assetId}</Link>
          ) : (
            <span className="ui-muted">{t`No asset`}</span>
          )}
        </dd>
        <dt>{t`Assignee`}</dt>
        <dd>
          {assigneeId ? (
            (people.get(assigneeId) ?? assigneeId)
          ) : (
            <span className="ui-muted">{t`Unassigned`}</span>
          )}
        </dd>
        <dt>{t`Site`}</dt>
        <dd>{sites.get(siteId) ?? siteId}</dd>
      </dl>

      {editable ? (
        <section className="wo__section" aria-labelledby="pm-edit-title">
          <h2 id="pm-edit-title" className="wo__section-title">
            <Trans>Schedule</Trans>
          </h2>
          <PmForm
            lists={lists}
            initial={initial}
            existing={{ id, fields, lastDue, version }}
            submitLabel={t`Save changes`}
            onSubmit={save}
            onEdit={() => setSaved(false)}
            status={
              saved ? (
                <span className="ui-muted" role="status">
                  <Trans>Saved.</Trans>
                </span>
              ) : null
            }
          />
        </section>
      ) : (
        <>
          <section className="wo__section" aria-labelledby="pm-checklist-title">
            <h2 id="pm-checklist-title" className="wo__section-title">
              <Trans>Checklist</Trans>
            </h2>
            {/* Contracts §53: a schedule on a procedure shows the procedure it copies. */}
            {fieldString(schedule, "procedure_id") ? (
              <ProcedurePreview procedureId={fieldString(schedule, "procedure_id") ?? ""} />
            ) : checklist && checklist.items.length > 0 ? (
              <ol className="pm-readonly-checklist" data-testid="pm-checklist">
                {checklist.items.map((item) => (
                  <li key={item.id}>
                    {item.label}{" "}
                    <span className="ui-muted">
                      · {labels.kind[item.kind]}
                      {item.kind === "number" && formatLimits(item) !== ""
                        ? ` · ${formatLimits(item)}`
                        : ""}
                      {item.required ? ` · ${t`required`}` : ""}
                      {item.kind === "pass_fail" && item.fail_creates_wo
                        ? ` · ${t`work order on fail`}`
                        : ""}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="ui-muted wo__desc">
                <Trans>No checklist.</Trans>
              </p>
            )}
          </section>
          <section className="wo__section" aria-labelledby="pm-preview-title">
            <h2 id="pm-preview-title" className="wo__section-title">
              <Trans>Next due dates</Trans>
            </h2>
            {fields.mode === "meter" ? (
              <MeterPreview fields={fields} zone={zone} />
            ) : (
              <Preview dates={previewDates(fields, lastDue, zone)} zone={zone} />
            )}
          </section>
        </>
      )}

      <GeneratedWorkOrders scheduleId={id} zone={zone} />

      <DeleteAction entity="pm_schedule" id={id} />

      {editable ? (
        <fieldset className="wo__actions" data-testid="pm-actions" aria-label={t`Schedule actions`}>
          <div className="wo__buttons">
            {active ? (
              <Button disabled={busy} onClick={() => void setActive(false)}>
                <Trans>Pause</Trans>
              </Button>
            ) : (
              <Button variant="primary" disabled={busy} onClick={() => void setActive(true)}>
                <Trans>Resume</Trans>
              </Button>
            )}
          </div>
          {error ? (
            <p className="wo__error" role="alert">
              <Trans>The change could not be saved: {error}</Trans>
            </p>
          ) : null}
        </fieldset>
      ) : null}
    </div>
  );
}

/** The work orders the server generated from this schedule, the newest due date first. */
function GeneratedWorkOrders({ scheduleId, zone }: { scheduleId: string; zone: string }) {
  const { t, i18n } = useLingui();
  const workOrders = useLive("work_order");
  const woLabels = useWoLabels();
  const generated = workOrders
    .filter((w) => w.fields.source_pm_id === scheduleId)
    .sort((a, b) => Number(b.fields.due_at ?? 0) - Number(a.fields.due_at ?? 0));
  return (
    <section className="wo__section" aria-labelledby="pm-history-title">
      <h2 id="pm-history-title" className="wo__section-title">
        <Trans>Generated work orders</Trans>
      </h2>
      {generated.length === 0 ? (
        <p className="ui-muted wo__desc">
          <Trans>None yet. The server creates each work order when its lead time begins.</Trans>
        </p>
      ) : (
        <ol className="wo__history pm-history" data-testid="pm-history">
          {generated.map((w) => {
            const due = w.fields.due_at;
            const dueDate = typeof due === "number" ? formatDate(due, zone, i18n.locale) : "";
            const status = statusOf(w);
            return (
              <li key={w.entity_id} className="wo__event pm-history__item">
                <span className="pm-history__row">
                  <Link to={`/work-orders/${w.entity_id}`} className="ui-mono wo-list__title">
                    {fieldString(w, "number") ?? t`Number pending`}
                  </Link>
                  <WoStatusBadge status={status} />
                </span>
                {typeof due === "number" ? (
                  <span className="wo__event-meta ui-muted" data-date={dateInZone(due, zone)}>
                    <Trans>Due {dueDate}</Trans>
                    {status === "done" || status === "closed"
                      ? ` · ${woLabels.status[status]}`
                      : ""}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
