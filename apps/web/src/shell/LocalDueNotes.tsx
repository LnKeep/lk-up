// Planned due times as phone reminders (contracts §176), in the phone app only. After every
// successful sync round — a foreground pull, a background round (§139.5) — and once when the shell
// opens (so a launch with no network plans from the replica), the replica's work orders and PM
// dates of this person are turned into the moments the phone should ring at (`plannedNotices`),
// and the phone's pending reminders are made equal to them (`syncScheduledNotifications`): what
// is no longer planned is taken back, the rest is scheduled. They ring with no server and no
// network. Sign-out, another person and a station take them all back, so nobody rings for
// someone else.

import { useLingui } from "@lingui/react/macro";
import {
  cancelScheduledNotifications,
  canNotifyLocally,
  syncScheduledNotifications,
} from "@lkup/mobile";
import { useCallback, useEffect, useRef } from "react";
import { type DueFacts, type DueWords, dueSourceOf, plannedNotices } from "../lib/due-notices.ts";
import { readNotifySwitches } from "../lib/notify-alert.ts";
import { useSync } from "../sync/context.tsx";

/** What a background round waits for at most before the OS task is ended without the plan. */
export const BACKGROUND_PLAN_MS = 5_000;

/** The headline of a reminder in the person's language. */
function useDueWords(): DueWords {
  const { t } = useLingui();
  return useCallback(
    ({ what, when, number }: DueFacts) => {
      if (what === "pm") {
        return when === "day"
          ? t`Preventive maintenance is due today`
          : t`Preventive maintenance is due in 1 hour`;
      }
      if (number) {
        return when === "day" ? t`${number} is due today` : t`${number} is due in 1 hour`;
      }
      return when === "day" ? t`A work order is due today` : t`A work order is due in 1 hour`;
    },
    [t],
  );
}

/** Renders nothing; mounted by the shell while a person is signed in. */
export function LocalDueNotes() {
  const sync = useSync();
  const words = useDueWords();
  const { node, personId, signedIn, station, clockOffsetMs, onBackgroundRound } = sync;
  const lastSyncAt = sync.state.lastSyncAt;
  const active = canNotifyLocally() && signedIn && node !== null && personId !== null && !station;
  // The offset changes with a response, not with a person: read it, never re-plan for it.
  const offset = useRef(clockOffsetMs);
  offset.current = clockOffsetMs;

  const plan = useCallback(async (): Promise<void> => {
    if (!node || !personId) return;
    // Planned in server time (§8), rung on this device's clock (§176.1 (g)).
    const shift = offset.current;
    const notes = plannedNotices(dueSourceOf(node.view()), personId, Date.now() + shift, words).map(
      (n) => ({ ...n, at: n.at - shift }),
    );
    await syncScheduledNotifications(notes, { sound: readNotifySwitches().sound });
  }, [node, personId, words]);

  // On opening, after each round that went through the foreground loop, and with the language.
  // biome-ignore lint/correctness/useExhaustiveDependencies: lastSyncAt is the trigger, not an input
  useEffect(() => {
    if (!active) return;
    void plan();
  }, [active, plan, lastSyncAt]);

  // After a background round: the OS task is held for it (the provider awaits), but not for long.
  useEffect(() => {
    if (!active || !onBackgroundRound) return;
    return onBackgroundRound(async (ok) => {
      if (!ok) return;
      await Promise.race([
        plan(),
        new Promise<void>((done) => setTimeout(done, BACKGROUND_PLAN_MS)),
      ]);
    });
  }, [active, onBackgroundRound, plan]);

  // Sign-out, or a station: everything of ours is taken back (another person's plan replaces the
  // old one by itself — the diff cancels what the new plan does not hold).
  useEffect(() => {
    if (!active) return;
    return () => {
      void cancelScheduledNotifications();
    };
  }, [active]);

  return null;
}
