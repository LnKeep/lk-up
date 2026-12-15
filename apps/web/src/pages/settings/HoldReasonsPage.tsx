// `/settings/hold-reasons` (contracts §78.5), manager and up: the reasons a work order may be held
// for. The five built-in ones are listed read-only on top; below, the organization's own —
// «Waiting for the crane», «QA hold» — of one site or of the whole organization: add, rename,
// delete. Every change is one `hold_reason_def` op through the sync queue. A deleted reason stays in
// the replica, so a work order held for it keeps its label; the Hold sheet stops offering it.

import { Trans, useLingui } from "@lingui/react/macro";
import { HOLD_REASON_LABEL_MAX, HOLD_REASONS } from "@lkup/schema";
import { Button, Dialog, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  type HoldLabelProblem,
  type HoldReasonDefRow,
  holdLabelProblem,
  holdReasonScopes,
  mayEditHoldReason,
  useHoldReasonDefs,
} from "../../lib/hold-reasons.ts";
import { useSiteNames, useWoLabels } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor, useLive, usePendingKeys } from "../../sync/replica.ts";
import { AdminTable, RoleGate, SyncStateBadge } from "./shared.tsx";

/** The scope select's value for the whole organization (a site id is a ULID, never this). */
const ORG = "org";

export function HoldReasonsPage() {
  return (
    <RoleGate minimum="manager">
      <HoldReasonsScreen />
    </RoleGate>
  );
}

/** Work orders held for each def now: what the list counts. */
function useHeldFor(): Map<string, number> {
  const orders = useLive("work_order");
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const wo of orders) {
      const def = wo.fields.hold_reason_def_id;
      if (typeof def === "string" && wo.fields.status === "on_hold") {
        counts.set(def, (counts.get(def) ?? 0) + 1);
      }
    }
    return counts;
  }, [orders]);
}

function HoldReasonsScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const labels = useWoLabels();
  const defs = useHoldReasonDefs();
  const sites = useSiteNames();
  const pending = usePendingKeys();
  const held = useHeldFor();
  const scopes = holdReasonScopes(actor);
  const ids = { label: useId(), scope: useId(), rename: useId() };
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<string | null>(
    scopes.includes(null) ? null : (scopes[0] ?? null),
  );
  const [addProblem, setAddProblem] = useState<HoldLabelProblem | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [renameProblem, setRenameProblem] = useState<HoldLabelProblem | null>(null);
  const [deleting, setDeleting] = useState<HoldReasonDefRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopeName = (siteId: string | null) =>
    siteId === null ? t`Whole organization` : (sites.get(siteId) ?? t`Another site`);
  const problemText: Record<HoldLabelProblem, string> = {
    empty: t`The reason cannot be empty.`,
    too_long: t`At most ${HOLD_REASON_LABEL_MAX} characters.`,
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
    const problem = holdLabelProblem(label, defs.all, scope, null);
    setAddProblem(problem);
    if (problem) return;
    const ok = await run(async () => {
      await sync.write({
        entity: "hold_reason_def",
        kind: "create",
        payload: { label: clean(label), site_id: scope },
      });
    });
    if (ok) setLabel("");
  }

  async function rename(def: HoldReasonDefRow): Promise<void> {
    const next = clean(draft);
    if (next === def.label) {
      setEditing(null);
      return;
    }
    const problem = holdLabelProblem(next, defs.all, def.site_id, def.id);
    setRenameProblem(problem);
    if (problem) return;
    const ok = await run(async () => {
      await sync.write({
        entity: "hold_reason_def",
        entity_id: def.id,
        kind: "update",
        payload: { label: next },
      });
    });
    if (ok) setEditing(null);
  }

  async function remove(def: HoldReasonDefRow): Promise<void> {
    const ok = await run(async () => {
      await sync.write({
        entity: "hold_reason_def",
        entity_id: def.id,
        kind: "delete",
        payload: {},
      });
    });
    if (ok) setDeleting(null);
  }

  const deletingLabel = deleting?.label ?? "";
  const deletingHeld = deleting ? (held.get(deleting.id) ?? 0) : 0;
  return (
    <>
      <PageHeader
        title={t`Hold reasons`}
        description={t`Why a work order waits: the built-in reasons and your own.`}
      />
      <section className="wo__section" aria-labelledby="hold-builtin-title">
        <h2 id="hold-builtin-title" className="wo__section-title">
          <Trans>Built in</Trans>
        </h2>
        <ul className="hold-reasons__builtin" data-testid="hold-reasons-builtin">
          {HOLD_REASONS.map((reason) => (
            <li key={reason}>{labels.holdReason[reason]}</li>
          ))}
        </ul>
      </section>
      <section
        className="wo__section categories"
        aria-labelledby="hold-own-title"
        data-testid="hold-reasons"
      >
        <h2 id="hold-own-title" className="wo__section-title">
          <Trans>Your reasons</Trans>
        </h2>
        {scopes.length > 0 ? (
          <form
            className="categories__add"
            onSubmit={(e) => void add(e)}
            noValidate
            aria-label={t`New hold reason`}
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
                maxLength={HOLD_REASON_LABEL_MAX}
                invalid={addProblem !== null}
                disabled={busy}
                placeholder={t`e.g. Waiting for the crane`}
                data-testid="hold-reason-label"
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
                data-testid="hold-reason-scope"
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
            <Button type="submit" variant="primary" disabled={busy} data-testid="hold-reason-add">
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
                      maxLength={HOLD_REASON_LABEL_MAX}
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
                  <span className="categories__label" data-testid="hold-reason-row">
                    {r.label}
                    {pending.has(`hold_reason_def/${r.id}`) ? <SyncStateBadge pending /> : null}
                  </span>
                ),
            },
            { key: "scope", header: t`Where`, render: (r) => scopeName(r.site_id) },
            {
              key: "held",
              header: t`Held now`,
              phone: "end",
              align: "end",
              render: (r) => <span className="ui-mono">{held.get(r.id) ?? 0}</span>,
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              render: (r) =>
                !mayEditHoldReason(actor, r) ? null : editing === r.id ? (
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
          data-testid="hold-reason-delete"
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
              Work orders held for it now: {deletingHeld}. They keep its name, marked as removed;
              the Hold sheet no longer offers it.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
