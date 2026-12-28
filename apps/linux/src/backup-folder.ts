import { t } from "@lingui/core/macro";
import { stamp } from "./overview.ts";
import type { BackupsReadout } from "./setup-progress.ts";

// The folder of the automatic backup copies, chosen in the Assistant (contracts §134, §199; the server's
// side is `PUT /api/admin/backup/target`, §31). The shell asks the server through `set_backup_target`
// and hands back either the new `backups` status or the server's reason for refusing the folder;
// this module holds the pure parts: what the field's text means, the sentence for every reason, and
// the "last copy" line. The panes in SetupSteps.tsx only draw them.

/** The reasons the server gives for refusing a folder (`400 path_not_writable { reason }`). */
export type TargetReason =
  | "not_absolute"
  | "inside_data_dir"
  | "not_found"
  | "not_a_directory"
  | "not_writable";

/** What `set_backup_target` answers (src-tauri `TargetOutcome`). */
export type TargetOutcome =
  | { status: "saved"; backups: BackupsReadout }
  | { status: "refused"; reason: string; detail: string | null };

/**
 * The folder to send for the text in the field: the text without its edges, as typed; null when
 * there is nothing to save (the field is empty or blank).
 */
export function folderToSave(text: string): string | null {
  const folder = text.trim();
  return folder === "" ? null : folder;
}

/** The reason as one of the five the window has a sentence for; anything else is the general one. */
export function targetReason(reason: string): TargetReason {
  switch (reason) {
    case "not_absolute":
    case "inside_data_dir":
    case "not_found":
    case "not_a_directory":
      return reason;
    default:
      return "not_writable";
  }
}

// The example folder, the account the server runs as and the command that makes a folder it can use,
// shown in the sentences as they are (not translated). They are placeholders in the messages so that
// a catalog never carries them (contracts §199: the service runs as `lkup`, not as root, so a folder
// inside a home is usually closed to it).
export const FOLDER_EXAMPLE = "/srv/lkup-backups";
export const SERVICE_ACCOUNT = "lkup";
export const MAKE_FOLDER_COMMAND = "sudo install -d -o lkup -g lkup /srv/lkup-backups";

/** What the server's refusal of a folder comes to, in a sentence the person can act on. */
export function refusalText(reason: string, detail: string | null): string {
  const account = SERVICE_ACCOUNT;
  const command = MAKE_FOLDER_COMMAND;
  switch (targetReason(reason)) {
    case "not_absolute":
      return t`Type the full path, starting with /.`;
    case "inside_data_dir":
      return t`Choose a folder outside the LineKeeper Up data folder.`;
    case "not_found":
      return t`The server cannot see this folder. It runs as the account ${account}, which cannot open a folder inside your home. Make a folder that account owns: ${command}`;
    case "not_a_directory":
      return t`That path is a file, not a folder.`;
    case "not_writable":
      return detail === null || detail === ""
        ? t`The server runs as the account ${account} and cannot write to this folder. Make a folder that account owns: ${command}`
        : t`The server runs as the account ${account} and cannot write to this folder (${detail}). Make a folder that account owns: ${command}`;
  }
}

export interface CopyLine {
  tone: "run" | "warn" | "stop";
  text: string;
  /** The last good copy, shown under a failure; else null. */
  detail: string | null;
}

/**
 * How the automatic copies stand: the last copy's time, the error of the last attempt (with the
 * last good copy under it), or "no copy yet" for a folder just chosen. Null when no folder is set.
 */
export function copyLine(backups: BackupsReadout | null): CopyLine | null {
  if (backups === null || backups.target === null) return null;
  const at = backups.last_copy_at;
  const when = at === null ? "" : stamp(at);
  const error = backups.last_copy_error;
  if (error !== null && error !== "") {
    return {
      tone: "stop",
      text: t`The last copy failed: ${error}`,
      detail: at === null ? null : t`Last copy: ${when}`,
    };
  }
  if (at === null) return { tone: "warn", text: t`No copy yet`, detail: null };
  return { tone: "run", text: t`Last copy: ${when}`, detail: null };
}
