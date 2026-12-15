// The Approval section of a work order (contracts §78.4), between the facts and the description,
// while the organization has a threshold (`approval_over`) and the work order needs approval, waits
// for one or has a decision: «Needs approval: expected $X over $Y», «Waiting for approval»,
// «Approved up to $X» or «Rejected: <note>». A manager or an admin at the work order's site gets
// **Approve** (the amount written is the expected cost now) and **Reject…** (a note is required).
// Operators read the state without amounts (they never see costs, contracts §40). Ask for approval
// itself is the action bar's (it replaces Start, `WorkOrderDetailPage.tsx`).

import { Trans, useLingui } from "@lingui/react/macro";
import { APPROVAL_NOTE_MAX, readsLikeTechnician, roleAt, switchedOff } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Textarea } from "@lkup/ui";
import { useId, useState } from "react";
import { decisionWrite, type WoApproval } from "../lib/approvals.ts";
import { formatMoney } from "../lib/labor.ts";
import { useCurrency } from "../lib/parts.tsx";
import { isOpenWork, statusOf } from "../lib/work-orders.tsx";
import { atLeast } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useStore } from "../sync/replica.ts";

export function WoApprovalSection({ wo, approval }: { wo: EditableState; approval: WoApproval }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const store = useStore();
  const currency = useCurrency() ?? "USD";
  const noteId = useId();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { threshold, cost, needed, waiting, latest } = approval;
  if (threshold === null) return null;
  const decided = latest !== null && latest.decision !== "requested";
  if (!needed && !waiting && !decided) return null;

  const roleHere = actor ? roleAt(actor, fieldString(wo, "site_id")) : null;
  const seesMoney = readsLikeTechnician(roleHere);
  const money = (amount: number) => formatMoney(amount, currency, i18n.locale);
  const expected = money(cost);
  const over = money(threshold);
  const status = statusOf(wo);
  // Contracts §118.6: …and the person's custom role may have taken the decision away.
  const siteHere = fieldString(wo, "site_id");
  const mayDecide =
    atLeast(roleHere, "manager") &&
    !(actor && switchedOff(actor, "approve_work_orders", siteHere)) &&
    isOpenWork(status) &&
    (needed || waiting);
  const latestRow = latest ? store?.get("approval", latest.id) : undefined;
  const rejectedNote = fieldString(latestRow, "note") ?? "";
  const approvedAmount = latest?.amount ?? 0;
  const approvedText = money(approvedAmount);

  // After a rejection the work order needs approval again, but the card first says why it was
  // refused; a new request («Waiting…») takes over from it, and so does an approval.
  let line: string;
  if (waiting) {
    line = seesMoney ? t`Waiting for approval: expected ${expected}` : t`Waiting for approval`;
  } else if (latest?.decision === "rejected") {
    line = t`Rejected: ${rejectedNote}`;
  } else if (needed) {
    line = seesMoney ? t`Needs approval: expected ${expected} over ${over}` : t`Needs approval`;
  } else {
    line = seesMoney ? t`Approved up to ${approvedText}` : t`Approved`;
  }

  async function write(decision: "approved" | "rejected"): Promise<void> {
    if (busy) return;
    if (decision === "rejected" && note.trim() === "") {
      setProblem(t`Say why it is rejected.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write(decisionWrite({ wo, decision, cost, note }));
      setRejecting(false);
      setNote("");
      setProblem(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="wo__section wo-approval"
      aria-labelledby="wo-approval-title"
      data-testid="wo-approval"
    >
      <h2 id="wo-approval-title" className="wo__section-title">
        <Trans>Approval</Trans>
      </h2>
      <p className="wo__desc" data-testid="wo-approval-state">
        {line}
      </p>
      {mayDecide ? (
        rejecting ? (
          <div className="wo-approval__reject">
            <Field label={t`Why is it rejected?`} htmlFor={noteId} error={problem ?? undefined}>
              <Textarea
                id={noteId}
                rows={2}
                maxLength={APPROVAL_NOTE_MAX}
                value={note}
                disabled={busy}
                invalid={problem !== null}
                data-testid="wo-reject-note"
                onChange={(e) => {
                  setNote(e.target.value);
                  setProblem(null);
                }}
              />
            </Field>
            <div className="wo__buttons">
              <Button
                variant="danger"
                disabled={busy}
                data-testid="wo-reject-confirm"
                onClick={() => void write("rejected")}
              >
                <Trans>Reject</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setRejecting(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </div>
          </div>
        ) : (
          <div className="wo__buttons">
            <Button
              variant="primary"
              disabled={busy}
              data-testid="wo-approve"
              onClick={() => void write("approved")}
            >
              <Trans>Approve</Trans>
            </Button>
            <Button disabled={busy} data-testid="wo-reject" onClick={() => setRejecting(true)}>
              <Trans>Reject…</Trans>
            </Button>
          </div>
        )
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}
