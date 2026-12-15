import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Board, Button, Cell, PageHeader, StatusBadge } from "@lkup/ui";
import { AttentionList } from "../components/AttentionList.tsx";
import { DocCacheLine } from "../components/DocCacheLine.tsx";
import { useOnline } from "../lib/doc-open.ts";
import { isTransientSyncError, useQuietSync } from "../lib/quiet-retry.ts";
import { isNativeShell, serverAddress } from "../lib/server.ts";
import { CLOCK_OFF_THRESHOLD_MS } from "../sync/clock.ts";
import { useSync } from "../sync/context.tsx";

function shortId(id: string | null): string {
  return id ? id.slice(-6) : "—";
}

function formatTime(ms: number | null, locale: string): string {
  if (ms === null) return "—";
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(ms);
}

/**
 * `/sync` (plan 5.2, 5.10): the status board and Needs attention (`AttentionList`: cards in
 * people's words, contracts §60.3). The board counts the photos still waiting on this device for
 * the upload (contracts §23); a line counts the documents kept here (contracts §27).
 *
 * Sync now retries quietly for about 15 s after a network failure (phone test 0.13.0): the button
 * and the Last sync cell say "Connecting…" meanwhile, not the error of the first attempt. A device
 * that says it is offline shows "Offline" there instead of the failure's code. When the retries
 * give up, a line says why (contracts §60.3): the device is offline, or the server at its address
 * did not answer. Every request has a timeout (`REQUEST_TIMEOUT_MS`, 10 s), so the line comes at
 * most about 25 s after the press (`QUIET_RETRY_LONGEST_MS`).
 */
export function SyncPage() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const st = sync.state;
  const online = useOnline();
  const quiet = useQuietSync(sync.syncNow);
  const connecting = quiet.connecting && !st.syncing;
  // Why the last press of Sync now gave up (the network kind; a refusal shows its code).
  const gaveUp = !quiet.connecting && quiet.failure !== null && isTransientSyncError(quiet.failure);
  const address = serverAddress();

  const liveLabel: Record<typeof st.live, string> = {
    ws: t`WebSocket`,
    sse: t`Server events`,
    polling: t`Polling`,
    off: t`Off`,
  };

  const clockOff = Math.abs(sync.clockOffsetMs) > CLOCK_OFF_THRESHOLD_MS;
  const clockOffMinutes = Math.round(Math.abs(sync.clockOffsetMs) / 60_000);
  const unreadable = sync.storage?.unreadable ?? 0;

  return (
    <>
      <PageHeader
        title={t`Sync`}
        description={t`What this device has sent, what is waiting, and what the server refused.`}
        actions={
          <Button
            variant="primary"
            disabled={!sync.signedIn || st.syncing || quiet.connecting}
            aria-busy={quiet.connecting || undefined}
            onClick={() => void quiet.run().catch(() => undefined)}
          >
            {st.syncing ? (
              <Trans>Syncing…</Trans>
            ) : connecting ? (
              <Trans>Connecting…</Trans>
            ) : (
              <Trans>Sync now</Trans>
            )}
          </Button>
        }
      />

      <Board
        className="sync-board"
        data-testid="sync-status"
        columns="repeat(auto-fit, minmax(160px, 1fr))"
      >
        <Cell
          label={t`Last sync`}
          value={<span className="ui-mono">{formatTime(st.lastSyncAt, i18n.locale)}</span>}
          note={
            quiet.connecting ? (
              <StatusBadge tone="neutral">{t`Connecting…`}</StatusBadge>
            ) : st.lastError && !online ? (
              <StatusBadge tone="warn">{t`Offline`}</StatusBadge>
            ) : st.lastError ? (
              <StatusBadge tone="stop">{st.lastError}</StatusBadge>
            ) : st.lastSyncAt ? (
              <StatusBadge tone="run">{t`Up to date`}</StatusBadge>
            ) : (
              <StatusBadge tone="neutral">{t`Never`}</StatusBadge>
            )
          }
        />
        <Cell
          label={t`Pending`}
          value={<span className="ui-mono">{st.pending}</span>}
          note={
            <Plural
              value={st.pending}
              _0="Nothing waiting"
              one="# change to send"
              other="# changes to send"
            />
          }
        />
        <Cell
          label={t`Photos waiting`}
          value={
            <span className="ui-mono" data-testid="photos-waiting">
              {st.blobs}
            </span>
          }
          note={
            st.blobs > 0 && st.blobError ? (
              <StatusBadge tone="warn">{st.blobError}</StatusBadge>
            ) : (
              <Plural
                value={st.blobs}
                _0="Nothing to upload"
                one="# photo to upload"
                other="# photos to upload"
              />
            )
          }
        />
        <Cell
          label={t`Live channel`}
          value={liveLabel[st.live]}
          note={
            <StatusBadge
              tone={st.live === "off" ? "neutral" : st.live === "polling" ? "warn" : "run"}
            >
              {st.live.toUpperCase()}
            </StatusBadge>
          }
        />
        <Cell
          label={t`Epoch`}
          value={<span className="ui-mono">{shortId(st.epoch)}</span>}
          note={t`Server log identity`}
        />
        <Cell
          label={t`Local replica`}
          value={sync.storage?.persistent ? t`Persistent` : t`Not persistent`}
          note={
            sync.storage ? (
              <StatusBadge tone={sync.storage.persistent ? "run" : "warn"}>
                {sync.storage.backend}
              </StatusBadge>
            ) : null
          }
        />
      </Board>

      {gaveUp ? (
        <p className="sync-note sync-why" data-testid="sync-why" role="status">
          <StatusBadge tone={online ? "stop" : "warn"}>
            {online ? t`No answer` : t`Offline`}
          </StatusBadge>{" "}
          {!online ? (
            <Trans>This device is offline</Trans>
          ) : isNativeShell() ? (
            <Trans>
              Can't reach the server at {address}. Is this phone on the plant's network?
            </Trans>
          ) : (
            <Trans>
              Can't reach the server at {address}. Is this device on the plant's network?
            </Trans>
          )}
        </p>
      ) : null}
      {clockOff ? (
        <p className="sync-note" data-testid="clock-note">
          <StatusBadge tone="warn">{t`Clock`}</StatusBadge>{" "}
          <Trans>
            Device clock is {clockOffMinutes} min off. Timestamps are corrected from the server;
            fixing the device clock is still a good idea.
          </Trans>
        </p>
      ) : null}
      {unreadable > 0 ? (
        <p className="sync-note" data-testid="unreadable-note">
          <StatusBadge tone="warn">{t`Locked`}</StatusBadge>{" "}
          <Plural
            value={unreadable}
            one="# queued change on this device belongs to another key and could not be read. It is kept, not deleted."
            other="# queued changes on this device belong to another key and could not be read. They are kept, not deleted."
          />
        </p>
      ) : null}

      <DocCacheLine />

      <AttentionList />
    </>
  );
}
