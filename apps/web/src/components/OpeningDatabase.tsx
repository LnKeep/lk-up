// «Opening the local database…» (contracts §125.3): the one splash the shell and every page show
// until the replica is open. When the open is slow it says what to do about it.

import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useEffect, useState } from "react";
import { useSync } from "../sync/context.tsx";

/** On screen this long without a word from the open, the way out is offered all the same. */
export const OPENING_LATE_MS = 8000;

/**
 * Plain, the paragraph pages always had. With `opening.slow` (the open said it is taking long:
 * the database is held by another tab or window, or a previous page is still letting go), or
 * after `lateMs` on screen, it names the likely cause and offers **Reload**.
 */
export function OpeningDatabase({
  className = "shell-note ui-muted",
  lateMs = OPENING_LATE_MS,
}: {
  className?: string;
  lateMs?: number;
}) {
  const { opening } = useSync();
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), lateMs);
    return () => clearTimeout(timer);
  }, [lateMs]);
  const stuck = opening.slow || late;
  return (
    <>
      <p className={className} aria-live="polite">
        {stuck ? (
          <Trans>
            Still opening the local database. If LineKeeper Up is open in another tab or window,
            close it — or reload this page.
          </Trans>
        ) : (
          <Trans>Opening the local database…</Trans>
        )}
      </p>
      {stuck ? (
        <div className="gate__actions opening__actions">
          <Button variant="primary" onClick={() => globalThis.location.reload()}>
            <Trans>Reload</Trans>
          </Button>
        </div>
      ) : null}
    </>
  );
}
