import { t } from "@lingui/core/macro";
import { stamp } from "./overview.ts";
import type { BackupsReadout } from "./setup-progress.ts";

// The folder of the automatic backup copies, chosen in the Assistant (contracts §134; the server's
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
 * The folder to send for the text in the field: the text without its edges, a UNC path
 * (`\\server\share`) as typed; null when there is nothing to save (the field is empty or blank).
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

// How a network folder is written, shown in the sentences as they are (not translated). They are
// placeholders in the messages so that no backslash has to survive a template literal and a catalog.
export const UNC_START = "\\\\server";
export const UNC_FORM = "\\\\server\\share";
export const DRIVE_EXAMPLE = "E:\\LineKeeper backups";
const MAPPED_DRIVE = "Z:";

/** What the server's refusal of a folder comes to, in a sentence the person can act on. */
export function refusalText(reason: string, detail: string | null): string {
  const uncStart = UNC_START;
  const uncForm = UNC_FORM;
  const mapped = MAPPED_DRIVE;
  switch (targetReason(reason)) {
    case "not_absolute":
      return t`Type the full path, starting with a drive letter or ${uncStart}.`;
    case "inside_data_dir":
      return t`Choose a folder outside the LineKeeper Up data folder.`;
    case "not_found":
      return t`The server cannot see this folder. It runs as the system account, so a mapped drive letter such as ${mapped} is invisible to it: use the ${uncForm} path instead.`;
    case "not_a_directory":
      return t`That path is a file, not a folder.`;
    case "not_writable":
      return detail === null || detail === ""
        ? t`The server cannot write to this folder.`
        : t`The server cannot write to this folder (${detail}).`;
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
