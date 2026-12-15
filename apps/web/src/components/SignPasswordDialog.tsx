// Signing in electronic records mode (contracts §108.4–108.5; 21 CFR 11.200): after the drawing,
// the signer types their password; the server checks it and answers a proof that rides with the
// signature answer. The dialog says who signs and what the signature means («Sign as Tom Tech:
// Reviewed by»). It needs the server: offline it says so and keeps the drawing.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { EsignError, requestSignatureProof } from "../lib/electronic-records.ts";
import { useEsignErrorWords } from "../lib/esign-words.tsx";

export function SignPasswordDialog({
  workOrderId,
  itemId,
  assetId,
  signer,
  meaning,
  onProof,
  onCancel,
  request = requestSignatureProof,
}: {
  workOrderId: string;
  itemId: string;
  /** A round's asset (contracts §62); null = the main asset. */
  assetId: string | null;
  signer: string;
  /** The meaning in words: «Performed by», «Reviewed by» … */
  meaning: string;
  /** Called with the proof's id; resolves once the signature is written. */
  onProof: (proofId: string) => Promise<void>;
  onCancel: () => void;
  /** Tests stub the route. */
  request?: typeof requestSignatureProof;
}) {
  const { t } = useLingui();
  const words = useEsignErrorWords();
  const id = useId();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault();
    if (password === "") {
      setError(t`Type your password to sign.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const proof = await request({
        work_order_id: workOrderId,
        item_id: itemId,
        asset_id: assetId,
        password,
      });
      setPassword("");
      await onProof(proof.proof_id);
    } catch (e) {
      setError(
        e instanceof EsignError ? words(e.code) : e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t`Sign with your password`}
      onClose={onCancel}
      closeLabel={t`Cancel`}
      busy={busy}
      data-testid="sign-password-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void submit()}
            data-testid="sign-password-confirm"
          >
            {busy ? <Trans>Signing…</Trans> : <Trans>Sign</Trans>}
          </Button>
          <Button disabled={busy} onClick={onCancel} data-testid="sign-password-cancel">
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p data-testid="sign-password-who">
        <Trans>
          Sign as {signer}: {meaning}
        </Trans>
      </p>
      <p className="ui-muted">
        <Trans>
          Electronic records mode is on: your password confirms that you sign this, now, with this
          meaning.
        </Trans>
      </p>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <Field label={t`Password`} htmlFor={id} error={error ?? undefined}>
          <Input
            id={id}
            type="password"
            autoComplete="current-password"
            value={password}
            disabled={busy}
            invalid={error !== null}
            onChange={(e) => {
              setPassword(e.target.value);
              setError(null);
            }}
            data-testid="sign-password-input"
          />
        </Field>
      </form>
    </Dialog>
  );
}
