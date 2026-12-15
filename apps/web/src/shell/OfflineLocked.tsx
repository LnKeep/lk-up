import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useState } from "react";
import { useSync } from "../sync/context.tsx";

/**
 * "Sign in online to continue" (tails §9): the device has had no contact with the server for
 * longer than its offline limit. Nothing is shown and nothing can be written, but the queue is
 * kept and the loop keeps trying; the first successful contact unlocks. "Check connection" asks
 * `GET /api/session` now — a `401` means the session is gone and the gate shows `/sign-in`.
 */
export function OfflineLocked() {
  const { t } = useLingui();
  const sync = useSync();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const hours = Math.round(sync.offlineLimitS / 3600);
  const pending = sync.pendingCount();

  async function check(): Promise<void> {
    setBusy(true);
    setFailed(false);
    try {
      await sync.checkConnection();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="gate" data-testid="offline-locked">
      <h1 className="ui-headline">
        <Trans>Sign in online to continue</Trans>
      </h1>
      <p className="gate__lead">
        <Plural
          value={hours}
          one="This device has been away from the server for more than # hour, the limit set by your administrator."
          other="This device has been away from the server for more than # hours, the limit set by your administrator."
        />
      </p>
      <p>
        <Trans>
          Connect to the plant network and check the connection. Nothing is lost: your unsent
          changes stay on this device and go out as soon as the server answers.
        </Trans>
      </p>
      {pending > 0 ? (
        <p className="gate__note" data-testid="locked-pending">
          <Plural
            value={pending}
            one="# change waiting to be sent"
            other="# changes waiting to be sent"
          />
        </p>
      ) : null}
      {failed ? (
        <p className="gate__note gate__note--stop" role="alert">
          <Trans>
            The server could not be reached. Try again when you are back on the plant network.
          </Trans>
        </p>
      ) : null}
      <div className="gate__actions">
        <Button variant="primary" onClick={() => void check()} disabled={busy}>
          {busy ? <Trans>Checking…</Trans> : <Trans>Check connection</Trans>}
        </Button>
        <Button onClick={() => void sync.syncNow().catch(() => undefined)} disabled={busy}>
          {t`Sync now`}
        </Button>
      </div>
    </section>
  );
}
