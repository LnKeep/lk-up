// `/settings/downtime-reasons` (contracts §86.1, the §78.5 pattern), manager and up: why a machine
// stood still. The six built-in reasons are listed read-only on top; below, the organization's own
// — «Mould change», «Waiting for QA» — of one site or of the whole organization: add, rename, mark
// as planned or not, delete. «Planned» means the stop counts as planned downtime: availability and
// MTBF read it as the built-in «Planned stop» (§86.2). Every change is one `downtime_reason_def` op
// through the sync queue. A deleted reason stays in the replica, so a stop recorded with it keeps
// its label; the stop dialog stops offering it.

import { Trans, useLingui } from "@lingui/react/macro";
import { DOWNTIME_REASON_LABEL_MAX, DOWNTIME_REASONS } from "@lkup/schema";
import { Button, Dialog, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { useDowntimeEvents, useDowntimeReasonLabels } from "../../lib/downtime-hooks.ts";
import {
  type DowntimeLabelProblem,
  type DowntimeReasonDefRow,
  downtimeLabelProblem,
  downtimeReasonScopes,
  mayEditDowntimeReason,
  useDowntimeReasonDefs,
} from "../../lib/downtime-reasons.ts";
import { useSiteNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor, usePendingKeys } from "../../sync/replica.ts";
import { AdminTable, RoleGate, SyncStateBadge } from "./shared.tsx";

/** The scope select's value for the whole organization (a site id is a ULID, never this). */
const ORG = "org";

export function DowntimeReasonsPage() {
  return (
    <RoleGate minimum="manager">
      <DowntimeReasonsScreen />
    </RoleGate>
  );
}

/** Live stops recorded with each def: what the list counts. */
function useStopsFor(): Map<string, number> {
  const events = useDowntimeEvents();
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of events) {
      if (e.deleted || e.reason !== "other" || e.reason_def_id === null) continue;
      counts.set(e.reason_def_id, (counts.get(e.reason_def_id) ?? 0) + 1);
    }
    return counts;
  }, [events]);
}

function DowntimeReasonsScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const builtIn = useDowntimeReasonLabels();
  const defs = useDowntimeReasonDefs();
  const sites = useSiteNames();
  const pending = usePendingKeys();
  const stops = useStopsFor();
  const scopes = downtimeReasonScopes(actor);
  const ids = { label: useId(), scope: useId(), planned: useId(), rename: useId() };
  const [label, setLabel] = useState("");
  const [planned, setPlanned] = useState(false);
  const [scope, setScope] = useState<string | null>(
    scopes.includes(null) ? null : (scopes[0] ?? null),
  );
  const [addProblem, setAddProblem] = useState<DowntimeLabelProblem | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [renameProblem, setRenameProblem] = useState<DowntimeLabelProblem | null>(null);
  const [deleting, setDeleting] = useState<DowntimeReasonDefRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopeName = (siteId: string | null) =>
    siteId === null ? t`Whole organization` : (sites.get(siteId) ?? t`Another site`);
  const problemText: Record<DowntimeLabelProblem, string> = {
    empty: t`The reason cannot be empty.`,
    too_long: t`At most ${DOWNTIME_REASON_LABEL_MAX} characters.`,
    taken: t`There is already a reason with this name here.`,
  };
  const clean = (text: string) => text.trim().replace(/\s+/g, " ");

  async function run(action: () => Promise<void>): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const problem = downtimeLabelProblem(label, defs.all, scope, null);
    setAddProblem(problem);
    if (problem) return;
    const ok = await run(async () => {
      // `planned` always travels: the replica keeps what the op carried, not the column default.
      await sync.write({
        entity: "downtime_reason_def",
        kind: "create",
        payload: { label: clean(label), site_id: scope, planned },
      });
    });
    if (ok) {
      setLabel("");
      setPlanned(false);
    }
  }

  async function markPlanned(def: DowntimeReasonDefRow, next: boolean): Promise<void> {
    await run(async () => {
      await sync.write({
        entity: "downtime_reason_def",
        entity_id: def.id,
        kind: "update",
        payload: { planned: next },
      });
    });
  }

  async function rename(def: DowntimeReasonDefRow): Promise<void> {
    const next = clean(draft);
    if (next === def.label) {
      setEditing(null);
      return;
    }
    const problem = downtimeLabelProblem(next, defs.all, def.site_id, def.id);
    setRenameProblem(problem);
    if (problem) return;
    const ok = await run(async () => {
      await sync.write({
        entity: "downtime_reason_def",
        entity_id: def.id,
        kind: "update",
        payload: { label: next },
      });
    });
    if (ok) setEditing(null);
  }

  async function remove(def: DowntimeReasonDefRow): Promise<void> {
    const ok = await run(async () => {
      await sync.write({
        entity: "downtime_reason_def",
        entity_id: def.id,
        kind: "delete",
        payload: {},
      });
    });
    if (ok) setDeleting(null);
  }

  const deletingLabel = deleting?.label ?? "";
  const deletingStops = deleting ? (stops.get(deleting.id) ?? 0) : 0;
  return (
    <>
      <PageHeader
        title={t`Downtime reasons`}
        description={t`Why a machine stood still: the built-in reasons and your own.`}
      />
      <section className="wo__section" aria-labelledby="downtime-builtin-title">
        <h2 id="downtime-builtin-title" className="wo__section-title">
          <Trans>Built in</Trans>
        </h2>
        <ul className="hold-reasons__builtin" data-testid="downtime-reasons-builtin">
          {DOWNTIME_REASONS.map((reason) => (
            <li key={reason}>{builtIn[reason]}</li>
          ))}
        </ul>
        <p className="ui-muted">
          <Trans>
            Availability and MTBF count breakdowns only. A reason marked planned counts like
            «Planned stop».
          </Trans>
        </p>
      </section>
      <section
        className="wo__section categories"
        aria-labelledby="downtime-own-title"
        data-testid="downtime-reasons"
      >
        <h2 id="downtime-own-title" className="wo__section-title">
          <Trans>Your reasons</Trans>
        </h2>
        {scopes.length > 0 ? (
          <form
            className="categories__add"
            onSubmit={(e) => void add(e)}
            noValidate
            aria-label={t`New downtime reason`}
          >
            <Field
              label={t`New reason`}
              htmlFor={ids.label}
              error={addProblem ? problemText[addProblem] : undefined}
              className="categories__name"
            >
              <Input
                id={ids.label}
                value={label}
                maxLength={DOWNTIME_REASON_LABEL_MAX}
                invalid={addProblem !== null}
                disabled={busy}
                placeholder={t`e.g. Mould change`}
                data-testid="downtime-reason-label"
                onChange={(e) => {
                  setLabel(e.target.value);
                  setAddProblem(null);
                }}
              />
            </Field>
            <Field label={t`Where`} htmlFor={ids.scope}>
              <Select
                id={ids.scope}
                value={scope ?? ORG}
                disabled={busy}
                data-testid="downtime-reason-scope"
                onChange={(e) => {
                  setScope(e.target.value === ORG ? null : e.target.value);
                  setAddProblem(null);
                }}
              >
                {scopes.map((s) => (
                  <option key={s ?? ORG} value={s ?? ORG}>
                    {scopeName(s)}
                  </option>
                ))}
              </Select>
            </Field>
            <label className="settings__check" htmlFor={ids.planned}>
              <input
                id={ids.planned}
                type="checkbox"
                checked={planned}
                disabled={busy}
                data-testid="downtime-reason-planned"
                onChange={(e) => setPlanned(e.target.checked)}
              />
              <Trans>Planned downtime</Trans>
            </label>
            <Button
              type="submit"
              variant="primary"
              disabled={busy}
              data-testid="downtime-reason-add"
            >
              <Trans>Add</Trans>
            </Button>
          </form>
        ) : null}
        <AdminTable
          caption={t`Your reasons`}
          empty={t`No reasons of your own yet.`}
          rows={defs.live}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "label",
              header: t`Reason`,
              render: (r) =>
                editing === r.id ? (
                  <span className="categories__rename">
                    <label className="ui-visually-hidden" htmlFor={ids.rename}>
                      {t`New name`}
                    </label>
                    <Input
                      id={ids.rename}
                      value={draft}
                      maxLength={DOWNTIME_REASON_LABEL_MAX}
                      invalid={renameProblem !== null}
                      disabled={busy}
                      autoFocus
                      onChange={(e) => {
                        setDraft(e.target.value);
                        setRenameProblem(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void rename(r);
                        if (e.key === "Escape") setEditing(null);
                      }}
                    />
                    {renameProblem ? (
                      <span className="ui-field__error" role="alert">
                        {problemText[renameProblem]}
                      </span>
                    ) : null}
                  </span>
                ) : (
                  <span className="categories__label" data-testid="downtime-reason-row">
                    {r.label}
                    {pending.has(`downtime_reason_def/${r.id}`) ? <SyncStateBadge pending /> : null}
                  </span>
                ),
            },
            { key: "scope", header: t`Where`, render: (r) => scopeName(r.site_id) },
            {
              key: "planned",
              header: t`Planned`,
              render: (r) => (
                <label className="settings__check">
                  <input
                    type="checkbox"
                    checked={r.planned}
                    disabled={busy || !mayEditDowntimeReason(actor, r)}
                    aria-label={t`${r.label} is planned downtime`}
                    data-testid="downtime-reason-row-planned"
                    onChange={(e) => void markPlanned(r, e.target.checked)}
                  />
                  {r.planned ? t`Yes` : t`No`}
                </label>
              ),
            },
            {
              key: "stops",
              header: t`Stops`,
              phone: "end",
              align: "end",
              render: (r) => <span className="ui-mono">{stops.get(r.id) ?? 0}</span>,
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              render: (r) =>
                !mayEditDowntimeReason(actor, r) ? null : editing === r.id ? (
                  <span className="settings__badges">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onClick={() => void rename(r)}
                    >
                      <Trans>Save</Trans>
                    </Button>
                    <Button size="sm" disabled={busy} onClick={() => setEditing(null)}>
                      <Trans>Cancel</Trans>
                    </Button>
                  </span>
                ) : (
                  <span className="settings__badges">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        setEditing(r.id);
                        setDraft(r.label);
                        setRenameProblem(null);
                      }}
                    >
                      <Trans>Rename</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() => setDeleting(r)}
                    >
                      <Trans>Delete</Trans>
                    </Button>
                  </span>
                ),
            },
          ]}
        />
        {error ? (
          <p className="wo__error" role="alert">
            <Trans>The change could not be saved: {error}</Trans>
          </p>
        ) : null}
      </section>
      {deleting ? (
        <Dialog
          title={t`Delete “${deletingLabel}”?`}
          onClose={() => setDeleting(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="downtime-reason-delete"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove(deleting)}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              Stops recorded with it: {deletingStops}. They keep its name, marked as removed; the
              stop dialog no longer offers it.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
