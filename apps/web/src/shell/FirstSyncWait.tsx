// The view `RequireSession` shows while `useFirstSyncPending()` (contracts §45 item 2): the
// device is signed in and the first bootstrap has not landed. The sync state beside the words —
// a round in progress, the last error — and, with no network, "Connect to the plant network".
// Sync now runs a round at once; the sync board stays reachable for the details.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Lamp } from "@lkup/ui";
import { useState } from "react";
import { Link } from "react-router";
import { useOnline } from "../lib/doc-open.ts";
import { useSync } from "../sync/context.tsx";

export function FirstSyncWait() {
  const { t } = useLingui();
  const sync = useSync();
  const online = useOnline();
  const [busy, setBusy] = useState(false);
  const { syncing, lastError } = sync.state;

  async function syncNow(): Promise<void> {
    setBusy(true);
    try {
      await sync.syncNow();
    } catch {
      // the loop's state carries the error
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="gate first-sync" aria-live="polite" data-testid="first-sync-wait">
      <h1 className="ui-headline">
        <Trans>Waiting for the first sync…</Trans>
      </h1>
      <p className="gate__lead">
        <Trans>
          This device is receiving the plant's data from the server for the first time. Lists and
          counters appear as soon as it lands.
        </Trans>
      </p>
      <p className="first-sync__state" data-testid="first-sync-state">
        <Lamp state={syncing || busy ? "run" : lastError ? "stop" : "warn"} />
        {syncing || busy ? (
          <Trans>Syncing…</Trans>
        ) : !online ? (
          <Trans>Connect to the plant network.</Trans>
        ) : lastError ? (
          <Trans>The last attempt failed: {lastError}</Trans>
        ) : (
          <Trans>Not synced yet.</Trans>
        )}
      </p>
      {!online && lastError ? (
        <p className="gate__note" data-testid="first-sync-error">
          <Trans>The last attempt failed: {lastError}</Trans>
        </p>
      ) : null}
      <div className="gate__actions">
        <Button variant="primary" onClick={() => void syncNow()} disabled={busy || syncing}>
          {t`Sync now`}
        </Button>
        <Link to="/sync" className="ui-btn ui-btn--secondary">
          {t`Sync board`}
        </Link>
      </div>
    </section>
  );
}
