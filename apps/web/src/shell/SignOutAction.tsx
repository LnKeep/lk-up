import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { PersistentClientNode } from "@lkup/db-client";
import { Button } from "@lkup/ui";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useNavigate } from "react-router";
import { TimerSignOutNote, useMyRunningTimer } from "../components/WorkTimer.tsx";
import { useOnline } from "../lib/doc-open.ts";
import { deviceOffline, QuietRetryAborted, useQuietSync } from "../lib/quiet-retry.ts";
import { isNativeShell } from "../lib/server.ts";
import { useSync } from "../sync/context.tsx";

/** Op ids of the open Needs attention items: the ones already refused before the dialog opened. */
function refusedIds(node: PersistentClientNode | null): ReadonlySet<string> {
  return new Set((node?.attention() ?? []).map((i) => i.op.op_id));
}

/**
 * Contracts §137.5: whether Sign out asks even with nothing waiting — in the phone app, and on any
 * touch screen (a coarse pointer: a phone's or a tablet's browser). A desktop signs out at once.
 */
export function alwaysConfirm(): boolean {
  if (isNativeShell()) return true;
  const match = (globalThis as { matchMedia?: (q: string) => { matches: boolean } }).matchMedia;
  return typeof match === "function" && match.call(globalThis, "(pointer: coarse)").matches;
}

export interface SignOutFlow {
  /** Starts the sign-out: at once, or by opening the dialog. */
  request(): void;
  /** A sign-out is running: the buttons that start one are disabled. */
  busy: boolean;
  /** The dialog while it is open; nothing otherwise (and nothing signed out). */
  dialog: ReactNode;
}

/**
 * What Sign out needs, once for the whole shell (contracts §182.6): the rail's avatar menu and the
 * More sheet each have a Sign out row that calls `request()`, and the one `dialog` stands outside
 * both (a closed sheet is `hidden`, an open one covers the dialog). The dialog and the rules are
 * those of plan 5.10: a non-empty queue (the person's ops and their photos waiting for the upload,
 * contracts §32) is never dropped silently (plan 5.11): the dialog offers Sync now, Keep for later
 * (the queue stays on this device, sealed until this person returns) or Discard, which asks once
 * more. Photos still waiting for the upload (contracts §23) count with the unsynced changes: they
 * are kept or discarded with them, and Sync now waits for their upload too. A running timer asks
 * too (contracts §64). On a touch screen and in the phone app it always asks (contracts §137.5); an
 * idle desktop signs out at once.
 *
 * Sync now right after the network came back retries quietly for about 15 s ("Connecting…",
 * `useQuietSync`) before it says anything; Cancel stops the wait. When it gives up, a device that
 * says it is offline hears so; otherwise the server could not be reached.
 *
 * The sync loop keeps running under the dialog. When the queue (ops and photos) empties while it
 * is open, the question is moot and the dialog turns into a plain Sign out / Cancel confirmation; it does not
 * sign out by itself, since the person may be about to cancel. A drained queue is not always a
 * synced one: an op the server refused leaves the queue for Needs attention, so the dialog says
 * how many of them were refused while it was up and where they wait.
 *
 * `after` is where the page goes once signed out (default `/sign-in`).
 */
export function useSignOutFlow(after = "/sign-in"): SignOutFlow {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refusedBefore, setRefusedBefore] = useState<ReadonlySet<string>>(() => new Set());
  const titleId = useId();
  const online = useOnline();
  const quiet = useQuietSync(sync.syncNow);
  const pending = sync.state.pending;
  const photos = sync.state.blobs;
  const settled = open && pending === 0 && photos === 0;
  // Contracts §64: a running timer keeps running on the server; the dialog says so and offers Stop.
  const timer = useMyRunningTimer();
  const timerOnly = settled && timer !== null;
  // Contracts §137.5: opened with nothing waiting — the plain confirmation of a touch screen.
  const [plain, setPlain] = useState(false);

  // The choices and their errors are about a queue that is gone; if it fills again, start over.
  useEffect(() => {
    if (!settled) return;
    setConfirmDiscard(false);
    setError(null);
  }, [settled]);

  if (!sync.signedIn) return { request: () => undefined, busy: false, dialog: null };

  const queued = () => (sync.node?.pendingOps().length ?? 0) + (sync.node?.pendingBlobCount() ?? 0);

  /** Ops refused since the dialog opened (they left the queue for Needs attention). */
  function refusedSinceOpen(): number {
    return (sync.node?.attention() ?? []).filter((i) => !refusedBefore.has(i.op.op_id)).length;
  }

  // "keep" is also the mode of the plain confirmation: should an op land in the queue between the
  // render and the click, it is sealed for this person's return, never dropped.
  async function finish(mode: "keep" | "discard"): Promise<void> {
    setBusy(true);
    try {
      await sync.signOut(mode);
      setOpen(false);
      setConfirmDiscard(false);
      navigate(after, { replace: true });
    } finally {
      setBusy(false);
    }
  }

  async function onClick(): Promise<void> {
    const nothingWaits = queued() === 0 && timer === null;
    // Contracts §137.5: on a touch screen and in the phone app a plain confirmation always shows —
    // a mis-tap on the door icon would cost the person their session (and an invite to get back).
    if (nothingWaits && !alwaysConfirm()) {
      await finish("keep");
      return;
    }
    setPlain(nothingWaits);
    setError(null);
    setConfirmDiscard(false);
    setRefusedBefore(refusedIds(sync.node));
    setOpen(true);
  }

  function close(): void {
    quiet.cancel();
    setOpen(false);
  }

  async function syncThenOut(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await quiet.run();
    } catch (e) {
      if (!(e instanceof QuietRetryAborted)) {
        setError(
          deviceOffline()
            ? t`This device is offline. Keep the changes for later, or try again when it is back on the network.`
            : t`The server could not be reached. Keep the changes for later or try again.`,
        );
      }
      setBusy(false);
      return;
    }
    await sync.uploadBlobs();
    if ((sync.node?.pendingOps().length ?? 0) > 0) {
      setError(t`Some changes were refused by the server. Review them on the Sync page first.`);
      setBusy(false);
    } else if ((sync.node?.pendingBlobCount() ?? 0) > 0) {
      setError(t`Some photos could not be uploaded. Keep them for later or try again.`);
      setBusy(false);
    } else if (refusedSinceOpen() > 0) {
      // The queue is empty but not everything went through: the dialog now says what was refused.
      setBusy(false);
    } else {
      await finish("keep");
    }
  }

  const refused = settled ? refusedSinceOpen() : 0;
  const connecting = quiet.connecting;
  // The quiet retries may be stopped (Cancel); the steps after a round (photos, sign-out) may not.
  const locked = busy && !connecting;

  const dialog = open ? (
    <div className="dlg-root">
      <button
        type="button"
        className="dlg-backdrop"
        aria-label={t`Cancel`}
        tabIndex={-1}
        onClick={() => (locked ? undefined : close())}
      />
      <div className="dlg on-board" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} className="dlg__title">
          {!settled ? (
            pending > 0 ? (
              <Plural
                value={pending}
                one="You have # unsynced change"
                other="You have # unsynced changes"
              />
            ) : (
              <Plural
                value={photos}
                one="You have # photo waiting to upload"
                other="You have # photos waiting to upload"
              />
            )
          ) : refused > 0 ? (
            <Trans>Nothing left to send</Trans>
          ) : timerOnly ? (
            <Trans>Your timer is running</Trans>
          ) : (
            <Trans>All changes are synced</Trans>
          )}
        </h2>
        <TimerSignOutNote />
        {!settled && pending > 0 && photos > 0 ? (
          <p className="dlg__text" data-testid="signout-photos">
            <Trans>Photos waiting: {photos}</Trans>
          </p>
        ) : null}
        {settled ? (
          <>
            <p className="dlg__text">
              {refused > 0 ? (
                <Plural
                  value={refused}
                  one="The server refused # change. It waits on the Sync page until you fix or discard it."
                  other="The server refused # changes. They wait on the Sync page until you fix or discard them."
                />
              ) : timerOnly ? (
                <Trans>Nothing else is waiting to be sent.</Trans>
              ) : plain ? (
                <Trans>
                  Sign out of this device? You will need an invite code or your password to sign in
                  again.
                </Trans>
              ) : (
                <Trans>
                  Your changes reached the server while this dialog was open. Nothing is left to
                  send.
                </Trans>
              )}
            </p>
            <div className="dlg__actions">
              <Button
                variant={refused > 0 ? "secondary" : "primary"}
                onClick={() => void finish("keep")}
                disabled={busy}
              >
                <Trans>Sign out</Trans>
              </Button>
              <Button onClick={close} disabled={locked}>
                <Trans>Cancel</Trans>
              </Button>
            </div>
          </>
        ) : confirmDiscard ? (
          <>
            <p className="dlg__text">
              {pending > 0 ? (
                <Plural
                  value={pending}
                  one="Discard # change? It was never sent to the server and cannot be recovered."
                  other="Discard # changes? They were never sent to the server and cannot be recovered."
                />
              ) : (
                <Plural
                  value={photos}
                  one="Discard # photo? It was never uploaded and cannot be recovered."
                  other="Discard # photos? They were never uploaded and cannot be recovered."
                />
              )}
            </p>
            <div className="dlg__actions">
              <Button variant="danger" onClick={() => void finish("discard")} disabled={busy}>
                {pending > 0 ? (
                  <Plural value={pending} one="Discard # change" other="Discard # changes" />
                ) : (
                  <Plural value={photos} one="Discard # photo" other="Discard # photos" />
                )}
              </Button>
              <Button onClick={() => setConfirmDiscard(false)} disabled={busy}>
                <Trans>Back</Trans>
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="dlg__text" data-testid="signout-choices">
              {/* One thing waiting reads "it", more read "them" (contracts §61.2). */}
              <Plural
                value={pending + photos}
                one="Send it now, keep it on this device until you sign in again, or discard it."
                other="Send them now, keep them on this device until you sign in again, or discard them."
              />
            </p>
            {connecting ? (
              <p className="dlg__status" role="status" data-testid="signout-connecting">
                {online ? (
                  <Trans>Connecting to the server…</Trans>
                ) : (
                  <Trans>This device is offline. Waiting for the network…</Trans>
                )}
              </p>
            ) : error ? (
              <p className="dlg__error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="dlg__actions">
              <Button
                variant="primary"
                onClick={() => void syncThenOut()}
                disabled={busy}
                aria-busy={connecting || undefined}
              >
                {connecting ? <Trans>Connecting…</Trans> : <Trans>Sync now</Trans>}
              </Button>
              <Button onClick={() => void finish("keep")} disabled={busy}>
                <Trans>Keep for later</Trans>
              </Button>
              <Button variant="danger" onClick={() => setConfirmDiscard(true)} disabled={busy}>
                <Trans>Discard</Trans>
              </Button>
              <Button onClick={close} disabled={locked}>
                <Trans>Cancel</Trans>
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  ) : null;

  return { request: () => void onClick(), busy, dialog };
}

/**
 * A Sign out button with its dialog: the sign-in page's notice (contracts §136.3, «Sign out» beside
 * «Keep working»). The shell's own Sign out rows use `useSignOutFlow` once for the frame.
 * `as="button"` is the only variant left (the rail's went with the avatar menu, contracts §182.6).
 */
export function SignOutAction({ after = "/sign-in" }: { as?: "button"; after?: string } = {}) {
  const flow = useSignOutFlow(after);
  return (
    <>
      <Button variant="primary" onClick={flow.request} disabled={flow.busy}>
        <Trans>Sign out</Trans>
      </Button>
      {flow.dialog}
    </>
  );
}
