// «Reason for change» (contracts §108.10): electronic records mode asks why a done, closed or
// signed work order is changed. The sync layer opens this dialog when a write needs a reason the
// server would otherwise refuse (`reason_required`); the answer rides with the change as `_reason`
// (and as a reopen's own reason). Required, at most 200 characters; Cancel writes nothing.

import { Trans, useLingui } from "@lingui/react/macro";
import { CHANGE_REASON_MAX } from "@lkup/sync";
import { Button, Dialog, Field, Textarea } from "@lkup/ui";
import { useId, useState } from "react";

export function ChangeReasonDialog({ onDone }: { onDone: (reason: string | null) => void }) {
  const { t } = useLingui();
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const save = (): void => {
    const reason = text.trim();
    if (reason === "") {
      setError(t`Say why this record changes.`);
      return;
    }
    onDone(reason.slice(0, CHANGE_REASON_MAX));
  };
  return (
    <Dialog
      title={t`Reason for change`}
      onClose={() => onDone(null)}
      closeLabel={t`Cancel`}
      data-testid="change-reason-dialog"
      actions={
        <>
          <Button variant="primary" onClick={save} data-testid="change-reason-save">
            <Trans>Save with this reason</Trans>
          </Button>
          <Button onClick={() => onDone(null)} data-testid="change-reason-cancel">
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p className="ui-muted">
        <Trans>
          Electronic records mode is on: a change of a done, closed or signed work order is kept
          with who made it, when, and why.
        </Trans>
      </p>
      <Field label={t`Reason`} htmlFor={id} error={error ?? undefined}>
        <Textarea
          id={id}
          value={text}
          maxLength={CHANGE_REASON_MAX}
          rows={3}
          invalid={error !== null}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          data-testid="change-reason-input"
        />
      </Field>
    </Dialog>
  );
}
