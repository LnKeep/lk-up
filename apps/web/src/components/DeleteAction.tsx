// Delete… on the work-order, request, asset, location, PM-schedule, procedure and meter pages
// (plan 4.4; contracts §46, §53, §58.3): manager and up (the matrix), a confirm dialog that names
// the record and what would block the delete — the replica's view through the same
// `deleteBlockers` the authority refuses with — then the existing `delete` op through the sync
// queue (offline too), the record's list (a meter's asset), and a toast "WO-12 deleted". The pages only place it; a refusal that still reaches the server (an
// offline race) lands in Needs attention with its reason (RetryForm).

import "./delete-action.css";
import { Trans, useLingui } from "@lingui/react/macro";
import type { DeleteBlocker } from "@lkup/sync";
import { Button, Dialog } from "@lkup/ui";
import { useState } from "react";
import { useNavigate } from "react-router";
import {
  type DeletableEntity,
  LIST_PATH,
  mayDelete,
  recordLabel,
  useDeleteBlockers,
} from "../lib/deletion.ts";
import { showToast } from "../lib/toast.ts";
import { useSync } from "../sync/context.tsx";
import { useActor, useRecord } from "../sync/replica.ts";

/** One line per blocker: what stands in the way, and how many of them. */
export function useBlockerText(): (entity: DeletableEntity, blocker: DeleteBlocker) => string {
  const { t } = useLingui();
  return (entity, { what, count }) => {
    switch (what) {
      case "location":
        return t`Locations inside: ${count}`;
      case "asset":
        return entity === "location"
          ? t`Assets placed here: ${count}`
          : t`Assets under it: ${count}`;
      case "component_instance":
        return t`Installed components: ${count}`;
      case "pm_schedule":
        // Contracts §53, §58.3: a procedure is kept by the active schedules that copy it, a
        // meter by the active schedules that follow it.
        return entity === "procedure" || entity === "meter"
          ? t`Active PM schedules using it: ${count}`
          : t`PM schedules on it: ${count}`;
      case "work_order":
        return entity === "request"
          ? t`Work orders created from it: ${count}`
          : t`Open work orders: ${count}`;
      case "request":
        return t`New requests: ${count}`;
      case "membership":
        // Contracts §118.1: a custom role is kept by the people who hold it (Settings → Roles).
        return t`People who hold it: ${count}`;
    }
  };
}

export function DeleteAction({
  entity,
  id,
  back,
}: {
  entity: DeletableEntity;
  id: string;
  /** Where the page goes after the delete; the entity's list by default. */
  back?: string;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const navigate = useNavigate();
  const record = useRecord(entity, id);
  const blockers = useDeleteBlockers(entity, id);
  const blockerText = useBlockerText();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!record || record.fields.deleted_at != null || !mayDelete(actor, entity, record)) return null;
  const label = recordLabel(entity, record);
  const blocked = blockers.length > 0;

  function close(): void {
    if (busy) return;
    setOpen(false);
    setError(null);
  }

  async function remove(): Promise<void> {
    if (busy || blocked) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({ entity, entity_id: id, kind: "delete", payload: {} });
      showToast(t`${label} deleted`);
      navigate(back ?? LIST_PATH[entity]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div className="delete-action" data-testid="delete-action">
      <Button variant="danger" size="sm" onClick={() => setOpen(true)}>
        {t`Delete…`}
      </Button>
      {open ? (
        <Dialog
          title={t`Delete ${label}?`}
          onClose={close}
          closeLabel={t`Close`}
          busy={busy}
          data-testid="delete-dialog"
          actions={
            blocked ? (
              <Button onClick={close}>
                <Trans>Close</Trans>
              </Button>
            ) : (
              <>
                <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                  <Trans>Delete</Trans>
                </Button>
                <Button disabled={busy} onClick={close}>
                  <Trans>Keep it</Trans>
                </Button>
              </>
            )
          }
        >
          {blocked ? (
            <>
              <p>
                <Trans>It cannot be deleted yet. Delete or move these first:</Trans>
              </p>
              <ul className="delete-dialog__blockers" data-testid="delete-blockers">
                {blockers.map((b) => (
                  <li key={`${b.code}/${b.what}`}>{blockerText(entity, b)}</li>
                ))}
              </ul>
            </>
          ) : (
            <p>
              <Trans>
                It disappears from the lists on every device. What was written about it stays in the
                history.
              </Trans>
            </p>
          )}
          {error ? (
            <p className="wo__error" role="alert">
              <Trans>The record could not be deleted: {error}</Trans>
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </div>
  );
}
