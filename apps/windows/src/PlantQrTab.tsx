import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { formatConnectQr, type PlantQr, qrSvg } from "./plant-qr.ts";
import { ErrorText } from "./SetupSteps.tsx";
import type { SessionState } from "./session.ts";
import { setupErrorText } from "./setup-progress.ts";

// The Plant QR tab (contracts §129; the Mac's PlantQRView.swift): the permanent poster with the
// server's address, the CA fingerprint and the instance, and beside it what to do with it. The code
// grants nothing by itself: a phone that scans it connects, signing in still needs an invite. Printing
// shows the poster alone (the `@media print` rules of app.css).

/** How long "Copied" stays. */
const COPIED_MS = 1_500;

interface PlantQrTabProps {
  session: SessionState;
  onGoOverview: () => void;
}

export function PlantQrTab({ session, onGoOverview }: PlantQrTabProps) {
  const paired = session.phase === "paired";
  const [qr, setQr] = useState<PlantQr | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` asks again after a failure
  useEffect(() => {
    if (!paired) {
      setQr(null);
      return;
    }
    let live = true;
    setError(null);
    invoke<PlantQr>("plant_qr").then(
      (next) => {
        if (live) setQr(next);
      },
      (failure: unknown) => {
        if (live) setError(setupErrorText(String(failure)));
      },
    );
    return () => {
      live = false;
    };
  }, [paired, attempt]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copyText(text: string): Promise<void> {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
      setCopyError(t`Could not copy the QR text.`);
    }
  }

  if (!paired) {
    return (
      <div className="win-qrtab win-qrtab--empty">
        <p className="win-line__text">
          <Trans>The plant QR needs an administrator session.</Trans>
        </p>
        <Button variant="primary" onClick={onGoOverview}>
          <Trans>Open Overview</Trans>
        </Button>
      </div>
    );
  }

  if (qr === null) {
    return (
      <div className="win-qrtab win-qrtab--empty">
        {error === null ? (
          <p className="win-muted">
            <Trans>Asking the server for its address…</Trans>
          </p>
        ) : (
          <>
            <ErrorText text={error} />
            <Button onClick={() => setAttempt((n) => n + 1)}>
              <Trans>Try again</Trans>
            </Button>
          </>
        )}
      </div>
    );
  }

  const qrText = formatConnectQr(qr);
  return (
    <div className="win-qrtab">
      <Poster qr={qr} qrText={qrText} />
      <div className="win-qrtab__side win-noprint">
        <p className="win-qrtab__hint">
          <Trans>
            Post it where the phones are. Scanning it connects a phone; signing in still needs an
            invite.
          </Trans>
        </p>
        <Button variant="primary" onClick={() => window.print()}>
          <Trans>Print poster…</Trans>
        </Button>
        <Button onClick={() => void copyText(qrText)}>
          <Trans>Copy QR text</Trans>
        </Button>
        {copied && (
          <p className="win-muted" role="status">
            <Trans>Copied</Trans>
          </p>
        )}
        <ErrorText text={copyError} />
      </div>
    </div>
  );
}

/** The printable sheet: the QR, how to use it, the address, the fingerprint and the instance. */
function Poster({ qr, qrText }: { qr: PlantQr; qrText: string }) {
  const version = __LKUP_VERSION__;
  return (
    <article className="win-poster">
      <h2 className="win-poster__title">LineKeeper Up</h2>
      <p className="win-poster__subtitle">
        <Trans>Connect your phone to this plant's server</Trans>
      </p>
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: the SVG is generated locally from the QR text */}
      <div className="win-qr__image" dangerouslySetInnerHTML={{ __html: qrSvg(qrText) }} />
      <ol className="win-poster__steps">
        <li>
          <Trans>Install the LineKeeper Up app from the App Store or Google Play.</Trans>
        </li>
        <li>
          <Trans>Open it and scan this code, or type the address below.</Trans>
        </li>
        <li>
          <Trans>
            Check the fingerprint matches, then sign in with the invite from your admin.
          </Trans>
        </li>
      </ol>
      <dl className="win-poster__facts">
        <dt>
          <Trans>Address</Trans>
        </dt>
        <dd className="ui-mono">{qr.url}</dd>
        {qr.fingerprint && (
          <>
            <dt>
              <Trans>Fingerprint</Trans>
            </dt>
            <dd className="ui-mono win-poster__small">{qr.fingerprint}</dd>
          </>
        )}
        {qr.instance_id && (
          <>
            <dt>
              <Trans>Instance</Trans>
            </dt>
            <dd className="ui-mono win-poster__small">{qr.instance_id}</dd>
          </>
        )}
      </dl>
      <p className="win-poster__version">
        <Trans>LineKeeper Up {version}</Trans>
      </p>
    </article>
  );
}
