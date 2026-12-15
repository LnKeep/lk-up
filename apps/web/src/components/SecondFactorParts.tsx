// The pieces the two-step sign-in shows on the sign-in page and on Sign-in security (contracts
// §121.12): the set-up block (QR, the secret in groups of four, the link for an app on this
// device, the first code) and the screen of the ten recovery codes. The secret and the codes live
// in component state only — never `localStorage`, never the URL — and the QR is drawn here.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { qrSvg } from "../lib/qr.ts";
import { CLOCK_WARNING_S, groupSecret, recoveryCodesText } from "../lib/second-factor.ts";

/** Copies text to the clipboard where the browser lets us; true when it did. */
async function copyText(text: string): Promise<boolean> {
  try {
    await globalThis.navigator?.clipboard?.writeText(text);
    return globalThis.navigator?.clipboard !== undefined;
  } catch {
    return false;
  }
}

/** Hands a text file to the browser's download (made in the page; nothing goes to the server). */
function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = globalThis.document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  // Give the browser a moment to start the download before the URL goes.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The server's clock differs from the authenticator's by a minute or more (contracts §121.3). */
export function ClockWarning({ offsetS }: { offsetS: number }) {
  if (Math.abs(offsetS) < CLOCK_WARNING_S) return null;
  const minutes = Math.max(1, Math.round(Math.abs(offsetS) / 60));
  return (
    <p className="ui-field__error" role="status" data-testid="sf-clock-warning">
      <Trans>
        The server's clock differs from your authenticator by about {minutes} minutes. Codes work,
        but ask an administrator to set the clock of the server PC.
      </Trans>
    </p>
  );
}

interface AuthenticatorSetupProps {
  secret: string;
  otpauthUri: string;
  /** The line above the QR (why the person sets this up). */
  lead?: string;
  code: string;
  onCode: (code: string) => void;
  onConfirm: () => void;
  busy: boolean;
  error: string | null;
}

/**
 * The set-up block (contracts §121.12): the QR of the `otpauth://` link, the secret in groups of
 * four with **Copy**, the link «Add to an authenticator app on this device» (one tap on a phone),
 * and the field for the first code with **Confirm**.
 */
export function AuthenticatorSetup({
  secret,
  otpauthUri,
  lead,
  code,
  onCode,
  onConfirm,
  busy,
  error,
}: AuthenticatorSetupProps) {
  const { t } = useLingui();
  const codeId = useId();
  const svg = useMemo(() => qrSvg(otpauthUri, { margin: 1 }), [otpauthUri]);
  const [copied, setCopied] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!busy && code.trim() !== "") onConfirm();
  }

  return (
    <div className="sf-enroll" data-testid="sf-enroll">
      {lead ? <p>{lead}</p> : null}
      <p>
        <Trans>Scan this code with an authenticator app, or type the key into it.</Trans>
      </p>
      <div
        className="sf-qr"
        role="img"
        aria-label={t`QR code for your authenticator app`}
        data-testid="sf-qr"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: the SVG comes from qrcode-generator over the server's own otpauth link
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <p className="sf-secret-row">
        <code className="ui-mono sf-secret" data-testid="sf-secret">
          {groupSecret(secret)}
        </code>
        <Button
          size="sm"
          type="button"
          data-testid="sf-secret-copy"
          onClick={() => void copyText(secret).then(setCopied)}
        >
          {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
        </Button>
      </p>
      <p>
        <a className="signin__link" href={otpauthUri} data-testid="sf-otpauth">
          <Trans>Add to an authenticator app on this device</Trans>
        </a>
      </p>
      <form className="settings__form" onSubmit={submit} noValidate>
        <Field
          label={t`Code`}
          htmlFor={codeId}
          hint={t`The 6-digit code the app shows now.`}
          error={error}
        >
          <Input
            id={codeId}
            name="code"
            className="ui-mono"
            data-testid="sf-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={code}
            onChange={(e) => onCode(e.target.value)}
            invalid={error !== null}
            disabled={busy}
          />
        </Field>
        <Button
          type="submit"
          variant="primary"
          block
          data-testid="sf-confirm"
          disabled={busy || code.trim() === ""}
        >
          {busy ? <Trans>Checking…</Trans> : <Trans>Confirm</Trans>}
        </Button>
      </form>
    </div>
  );
}

interface RecoveryCodesProps {
  codes: readonly string[];
  /** The button that leaves the screen, enabled once the person says the codes are saved. */
  continueLabel: string;
  onContinue: () => void;
  busy?: boolean;
}

/**
 * The ten recovery codes, shown once (contracts §121.12): **Copy**, **Download** (made in the page)
 * and «I saved them somewhere safe», which enables **Continue**.
 */
export function RecoveryCodes({
  codes,
  continueLabel,
  onContinue,
  busy = false,
}: RecoveryCodesProps) {
  const { t } = useLingui();
  const savedId = useId();
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = recoveryCodesText(
    codes,
    t`LineKeeper Up recovery codes. Each one works once, in place of an authenticator code.`,
  );

  return (
    <div className="sf-codes" data-testid="sf-codes">
      <p>
        <Trans>
          Keep these 10 recovery codes somewhere safe. Each works once, in place of a code from the
          app, if you lose your phone. They are shown only now.
        </Trans>
      </p>
      <ol className="sf-codes__list ui-mono">
        {codes.map((c) => (
          <li key={c} data-testid="sf-code-item">
            {c}
          </li>
        ))}
      </ol>
      <p className="settings__row-actions">
        <Button
          size="sm"
          type="button"
          data-testid="sf-codes-copy"
          onClick={() => void copyText(codes.join("\n")).then(setCopied)}
        >
          {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
        </Button>
        <Button
          size="sm"
          type="button"
          data-testid="sf-codes-download"
          onClick={() => downloadText("lkup-recovery-codes.txt", text)}
        >
          <Trans>Download</Trans>
        </Button>
      </p>
      <p>
        <label htmlFor={savedId}>
          <input
            id={savedId}
            type="checkbox"
            data-testid="sf-codes-saved"
            checked={saved}
            onChange={(e) => setSaved(e.target.checked)}
          />{" "}
          <Trans>I saved them somewhere safe</Trans>
        </label>
      </p>
      <Button
        variant="primary"
        block
        data-testid="sf-codes-continue"
        disabled={!saved || busy}
        onClick={onContinue}
      >
        {continueLabel}
      </Button>
    </div>
  );
}
