// The one-line state of the sync for the More sheet, the avatar menu and Settings (contracts
// §182.6, §185.2): what a mechanic wants to know — is my work out of the phone — not the epoch.

import { t } from "@lingui/core/macro";
import type { SyncState } from "../sync/loop.ts";

/**
 * «3 waiting» while changes or photos wait for the server, else «up to date · 10:58» with the time
 * of the last good round, else «not synced yet». The words are the active language's; `locale`
 * formats the clock.
 */
export function syncWord(
  state: Pick<SyncState, "pending" | "blobs" | "lastSyncAt">,
  locale: string,
): string {
  const waiting = state.pending + state.blobs;
  if (waiting > 0) return t`${waiting} waiting`;
  if (state.lastSyncAt !== null) {
    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(
      state.lastSyncAt,
    );
    return t`up to date · ${time}`;
  }
  return t`not synced yet`;
}
