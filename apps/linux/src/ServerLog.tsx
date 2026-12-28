import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import { type LogReport, type LogText, logOutcomeText } from "./os-trust.ts";
import { ErrorText, useAction } from "./SetupSteps.tsx";

// The service's log on the Settings tab (contracts §197; the Mac's "Logs"): the last lines of the
// journal for the unit, read as this account with no prompt, or through pkexec with one when the
// account may not read the system journal. Nothing is read until asked; the box shows what came back.

export function ServerLog() {
  const [report, setReport] = useState<LogReport | null>(null);
  const [elevating, setElevating] = useState(false);
  const { busy, error, run } = useAction();

  async function read(elevated: boolean): Promise<void> {
    setElevating(elevated);
    await run(async () => {
      setReport(await invoke<LogReport>("service_log", { elevated }));
    });
  }

  const words: LogText | null = report === null ? null : logOutcomeText(report);
  return (
    <>
      <p className="win-muted">
        <Trans>
          The service writes to the system journal; this is its last 200 lines. In a terminal: sudo
          journalctl -u lkup -f
        </Trans>
      </p>
      <div className="win-actions">
        <Button variant="secondary" onClick={() => void read(false)} disabled={busy}>
          {busy && !elevating ? (
            <Trans>Reading…</Trans>
          ) : report === null ? (
            <Trans>Show the log</Trans>
          ) : (
            <Trans>Refresh</Trans>
          )}
        </Button>
        {(words?.offerElevated || (busy && elevating)) && (
          <Button variant="secondary" onClick={() => void read(true)} disabled={busy}>
            {busy && elevating ? (
              <Trans>Waiting for the system prompt…</Trans>
            ) : (
              <Trans>Read with the system prompt</Trans>
            )}
          </Button>
        )}
      </div>
      {words !== null && (
        <p
          className="win-outcome"
          data-tone={words.tone}
          role={words.tone === "error" ? "alert" : "status"}
        >
          {words.text}
        </p>
      )}
      {report !== null && report.outcome === "read" && (
        <pre className="win-log ui-mono">{report.text}</pre>
      )}
      <ErrorText text={error} />
    </>
  );
}
