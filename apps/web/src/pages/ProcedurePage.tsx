// `/procedures/new` and `/procedures/:id` (plan 6.1 П1; contracts §53). New = the procedure form →
// one `procedure` create through `useSync().write`, then its page. The page: the facts (site or
// "All sites", version, items, "Used by N PM schedules"), for managers the form again (a save
// writes only the changed fields; changed items are the checklist's next version, which the next
// work order copies — never an open one), for technicians the checklist read-only; Deactivate /
// Activate, and Delete… with the §46 rules (an active schedule on it: `delete_in_use`).
// Contracts §59.2: a procedure that PM schedules or open work orders use keeps its site (the form
// locks Site and offers Make a copy: `/procedures/new?copy=<id>`, the same checklist under
// "<title> (copy)"); moving one not in use asks first.

import "../components/procedures.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { Button, EmptyState, PageHeader, StatusBadge } from "@lkup/ui";
import { type ReactNode, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { DeleteAction } from "../components/DeleteAction.tsx";
import { DeletedRecord } from "../components/DeletedRecord.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { ProcedureForm } from "../components/ProcedureForm.tsx";
import { ChecklistPreview } from "../components/ProcedurePicker.tsx";
import { RecordHistoryButton } from "../components/RecordHistory.tsx";
import { checklistOf } from "../lib/pm.ts";
import {
  copyForm,
  createProcedurePayload,
  emptyProcedureForm,
  formFromProcedure,
  mayEditProcedure,
  mayWriteProcedures,
  type ProcedureFormValues,
  procedurePatchFor,
  procedureSchemaProblem,
  procedureVersion,
  schedulesUsing,
  useProcedureUse,
} from "../lib/procedures.ts";
import { useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRecord } from "../sync/replica.ts";

function Waiting({ children }: { children: ReactNode }) {
  return (
    <p className="shell-note ui-muted" aria-live="polite">
      {children}
    </p>
  );
}

// ----- /procedures/new -----

export function ProcedureNewPage() {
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
  if (!mayWriteProcedures(actor)) {
    return (
      <>
        <PageHeader title={t`New procedure`} />
        <EmptyState
          title={<Trans>Managers write procedures</Trans>}
          description={<Trans>Ask a manager to add the procedure to the library.</Trans>}
          action={
            <Link to="/procedures" className="ui-btn ui-btn--secondary">
              {t`Back to procedures`}
            </Link>
          }
        />
      </>
    );
  }
  return <NewProcedure />;
}

function NewProcedure() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const navigate = useNavigate();
  // Contracts §59.2: Make a copy opens this form with the procedure's checklist.
  const [params] = useSearchParams();
  const original = useRecord("procedure", params.get("copy") ?? undefined);
  const originalFields = original?.fields;
  const initial = useMemo(
    () =>
      originalFields
        ? copyForm(originalFields, (title) => t`${title} (copy)`)
        : emptyProcedureForm(),
    [originalFields, t],
  );

  async function submit(values: ProcedureFormValues): Promise<void> {
    const payload = createProcedurePayload(values, sync.personId ?? "");
    const problem = procedureSchemaProblem("create", payload);
    if (problem) throw new Error(problem);
    const op = await sync.write({ entity: "procedure", kind: "create", payload });
    navigate(`/procedures/${op.entity_id}`);
  }

  return (
    <div className="pm">
      <PageHeader title={t`New procedure`} label={t`Library`} />
      <ProcedureForm
        actor={actor}
        initial={initial}
        submitLabel={t`Create procedure`}
        cancelTo="/procedures"
        onSubmit={submit}
      />
    </div>
  );
}

// ----- /procedures/:id -----

export function ProcedureDetailPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const procedure = useRecord("procedure", id);
  if (!procedure) {
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Procedure`} />
        <EmptyState
          title={<Trans>Procedure not found</Trans>}
          description={
            <Trans>
              Technicians and up see the procedures of their sites and the ones for all sites. It
              may also not have reached this device yet: sync and try again.
            </Trans>
          }
          action={
            <Link to="/procedures" className="ui-btn ui-btn--secondary">
              {t`Back to procedures`}
            </Link>
          }
        />
      </>
    );
  }
  if (procedure.fields.deleted_at != null) {
    return <DeletedRecord entity="procedure" record={procedure} />;
  }
  return <ProcedureScreen procedure={procedure} />;
}

function ProcedureScreen({ procedure }: { procedure: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const siteNames = useSiteNames();
  const schedules = useLive("pm_schedule");
  const id = procedure.entity_id;
  const fields = procedure.fields;
  const title = fieldString(procedure, "title") ?? "";
  const description = fieldString(procedure, "description");
  const siteId = fieldString(procedure, "site_id");
  const active = fields.active !== false;
  const version = procedureVersion(fields);
  const checklist = checklistOf(fields.checklist);
  const items = checklist?.items ?? [];
  const used = schedulesUsing(schedules, id);
  const inUse = useProcedureUse(id);
  const editable = mayEditProcedure(actor, fields);
  const initial = useMemo(() => formFromProcedure(fields), [fields]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function save(values: ProcedureFormValues, before: ProcedureFormValues): Promise<void> {
    const patch = procedurePatchFor(before, values, version);
    if (Object.keys(patch).length === 0) return;
    if (!mayEditProcedure(actor, { ...fields, ...patch })) throw new Error("not_allowed");
    const problem = procedureSchemaProblem("update", patch);
    if (problem) throw new Error(problem);
    await sync.write({ entity: "procedure", entity_id: id, kind: "update", payload: patch });
    setSaved(true);
  }

  async function setActive(next: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "procedure",
        entity_id: id,
        kind: "update",
        payload: { active: next },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="wo pm" data-testid="procedure-page">
      <PageHeader
        title={title}
        label={t`Procedure`}
        actions={
          <>
            <StatusBadge
              tone={active ? "run" : "neutral"}
              data-testid="procedure-active"
              data-active={active}
            >
              {active ? t`Active` : t`Inactive`}
            </StatusBadge>
            {/* Contracts §117: the record's history, from the server's change log. */}
            <RecordHistoryButton entity="procedure" id={id} />
          </>
        }
      />
      <dl className="wo__facts">
        <dt>{t`Site`}</dt>
        <dd>{siteId === null ? t`All sites` : (siteNames.get(siteId) ?? siteId)}</dd>
        <dt>{t`Version`}</dt>
        <dd data-testid="procedure-version">{t`v${version}`}</dd>
        <dt>{t`Used by`}</dt>
        <dd data-testid="procedure-used">
          <Plural value={used} _0="No PM schedule" one="# PM schedule" other="# PM schedules" />
        </dd>
      </dl>

      {editable ? (
        <section className="wo__section" aria-labelledby="procedure-edit-title">
          <h2 id="procedure-edit-title" className="wo__section-title">
            <Trans>Procedure</Trans>
          </h2>
          <p className="ui-muted wo__desc">
            <Trans>
              A change of the items is the next version: the next work order copies it, open work
              orders keep their copy.
            </Trans>
          </p>
          <ProcedureForm
            actor={actor}
            initial={initial}
            submitLabel={t`Save changes`}
            onSubmit={save}
            onEdit={() => setSaved(false)}
            inUse={inUse}
            copyTo={`/procedures/new?copy=${id}`}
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
          {description ? (
            <section className="wo__section" aria-labelledby="procedure-desc-title">
              <h2 id="procedure-desc-title" className="wo__section-title">
                <Trans>Description</Trans>
              </h2>
              <p className="wo__desc">{description}</p>
            </section>
          ) : null}
          <section className="wo__section" aria-labelledby="procedure-checklist-title">
            <h2 id="procedure-checklist-title" className="wo__section-title">
              <Trans>Checklist</Trans>
            </h2>
            <ChecklistPreview items={items} />
          </section>
        </>
      )}

      <DeleteAction entity="procedure" id={id} />

      {editable ? (
        <fieldset
          className="wo__actions"
          data-testid="procedure-actions"
          aria-label={t`Procedure actions`}
        >
          <div className="wo__buttons">
            {active ? (
              <Button disabled={busy} onClick={() => void setActive(false)}>
                <Trans>Deactivate</Trans>
              </Button>
            ) : (
              <Button variant="primary" disabled={busy} onClick={() => void setActive(true)}>
                <Trans>Activate</Trans>
              </Button>
            )}
          </div>
          {!active ? (
            <p className="ui-muted wo__desc">
              <Trans>
                Inactive: new work orders cannot take it, and its schedules fall back to their own
                checklist.
              </Trans>
            </p>
          ) : null}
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
