// "Attach procedure" / "Replace procedure" on a work order (contracts §53; the work order page only
// places it): while the checklist is unanswered and the work order is not done or closed — the
// authority's `checklist_locked` — whoever may change the work order's checklist (technicians and
// up; never an operator, `OPERATOR_WO_FIELDS`) picks an active procedure of the site or an
// org-wide one; one `work_order` update carries its copy (`checklist_snapshot` with
// `procedure_id`, `procedure_title`, `version`) and `procedure_id`. Hidden once locked.
// With a checklist it closes the checklist section (Replace procedure under the items); without
// one it is a section of its own under the Checklist heading (Attach procedure).

import "./procedures.css";
import { Trans, useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { Button, Select } from "@lkup/ui";
import { useId, useState } from "react";
import { checklistEditable, procedureCopy, procedureOptions } from "../lib/procedures.ts";
import { mayUpdateWorkOrder, statusOf } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import type { ChecklistState } from "./WoChecklist.tsx";

export function ProcedureAttach({
  wo,
  checklist,
}: {
  wo: EditableState;
  checklist: ChecklistState;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const procedures = useLive("procedure");
  const selectId = useId();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const siteId = fieldString(wo, "site_id") ?? "";
  const options = procedureOptions(procedures, siteId).filter(
    (o) => o.id !== checklist.procedureId,
  );
  const hasChecklist = checklist.entries.length > 0;
  const editable = checklistEditable(statusOf(wo), checklist.answered);
  const allowed = mayUpdateWorkOrder(actor, wo.fields, {
    checklist_snapshot: {},
    procedure_id: null,
  });
  if (!editable || !allowed || options.length === 0) return null;

  async function attach(): Promise<void> {
    const procedure = procedures.find((p) => p.entity_id === choice);
    const copy = procedure ? procedureCopy(procedure) : null;
    if (!procedure || !copy || busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "update",
        payload: { checklist_snapshot: copy, procedure_id: procedure.entity_id },
      });
      setOpen(false);
      setChoice("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const body = (
    <>
      {open ? (
        <>
          <label className="ui-field__label" htmlFor={selectId}>
            {hasChecklist ? t`Replace the checklist with a procedure` : t`Attach a procedure`}
          </label>
          <div className="procedure-attach__row">
            <Select
              id={selectId}
              value={choice}
              disabled={busy}
              onChange={(e) => setChoice(e.target.value)}
            >
              <option value="">{t`Choose a procedure`}</option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.orgWide
                    ? t`${o.title} v${o.version} · all sites`
                    : t`${o.title} v${o.version}`}
                </option>
              ))}
            </Select>
            <Button
              variant="primary"
              disabled={busy || choice === ""}
              onClick={() => void attach()}
            >
              {hasChecklist ? <Trans>Replace</Trans> : <Trans>Attach</Trans>}
            </Button>
            <Button disabled={busy} onClick={() => setOpen(false)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
          {hasChecklist ? (
            <p className="ui-muted wo__desc">
              <Trans>The checklist has no answers yet, so it can still be replaced.</Trans>
            </p>
          ) : null}
        </>
      ) : (
        <div className="procedure-attach__row">
          <Button onClick={() => setOpen(true)} data-testid="procedure-attach-open">
            {hasChecklist ? <Trans>Replace procedure</Trans> : <Trans>Attach procedure</Trans>}
          </Button>
        </div>
      )}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The procedure could not be attached: {error}</Trans>
        </p>
      ) : null}
    </>
  );
  if (hasChecklist) {
    return (
      <div
        className="procedure-attach procedure-attach--in-checklist"
        data-testid="procedure-attach"
      >
        {body}
      </div>
    );
  }
  return (
    <section
      className="wo__section procedure-attach"
      aria-labelledby={`${selectId}-title`}
      data-testid="procedure-attach"
    >
      <h2 id={`${selectId}-title`} className="wo__section-title">
        <Trans>Checklist</Trans>
      </h2>
      {body}
    </section>
  );
}
