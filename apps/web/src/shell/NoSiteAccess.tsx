import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { clearDocCache } from "../lib/doc-cache.ts";
import { useSync } from "../sync/context.tsx";
import { SignOutAction } from "./SignOutAction.tsx";

/**
 * "No access to any site" (contracts §127.3): the person's last membership was removed, so the
 * server has told this device to forget everything but their own person row. Nothing of the plant
 * is shown (the matrix reads nothing for them, §127.1) and nothing can be written (§118.3); the
 * loop keeps running, so a membership given back brings everything back by itself after the next
 * sync. Changes the server refused meanwhile wait in Needs attention. Sign out is the usual
 * dialog (Keep / Discard as ever). The document cache is cleared once on entering the state.
 */
export function NoSiteAccess() {
  const { t } = useLingui();
  const sync = useSync();
  const [busy, setBusy] = useState(false);
  const refused = sync.node?.attention().length ?? 0;

  useEffect(() => {
    void clearDocCache();
  }, []);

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
    <section className="gate no-site" data-testid="no-site-access">
      <h1 className="ui-headline">
        <Trans>No access to any site</Trans>
      </h1>
      <p className="gate__lead">
        <Trans>
          You are no longer a member of any site of this plant, so there is nothing to show. Ask an
          administrator to add you to a site — this screen goes away by itself after the next sync.
        </Trans>
      </p>
      {refused > 0 ? (
        <p className="gate__note" data-testid="no-site-refused">
          <Plural
            value={refused}
            one="# change made on this device was refused: see Sync."
            other="# changes made on this device were refused: see Sync."
          />{" "}
          <Link to="/sync">{t`Sync`}</Link>
        </p>
      ) : null}
      <div className="gate__actions">
        <SignOutAction />
        <Button variant="secondary" onClick={() => void syncNow()} disabled={busy}>
          {t`Sync`}
        </Button>
      </div>
    </section>
  );
}
