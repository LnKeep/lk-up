import { beforeAll, describe, expect, it } from "vitest";
import {
  type CopyLine,
  copyLine,
  FOLDER_EXAMPLE,
  folderToSave,
  MAKE_FOLDER_COMMAND,
  refusalText,
  SERVICE_ACCOUNT,
  type TargetReason,
  targetReason,
} from "./backup-folder.ts";
import { activateLocale } from "./i18n.ts";
import { stamp } from "./overview.ts";
import type { BackupsReadout } from "./setup-progress.ts";

// The folder of the automatic backup copies (contracts §134, §199): what the field's text means, the
// sentence for each reason the server refuses a folder, and the "last copy" line.

const NOW = 1_791_300_000_000;

const COPIES: BackupsReadout = {
  last_snapshot_at: NOW - 3_600_000,
  next_snapshot_at: NOW + 3_600_000,
  target: "/mnt/nas/backups",
  last_copy_at: NOW - 60_000,
  last_copy_error: null,
};

beforeAll(async () => {
  await activateLocale("en");
});

describe("folderToSave", () => {
  it("takes the text without its edges", () => {
    expect(folderToSave(FOLDER_EXAMPLE)).toBe("/srv/lkup-backups");
    expect(folderToSave("  /srv/lkup-backups \n")).toBe("/srv/lkup-backups");
  });

  it("keeps a path with spaces as it was typed", () => {
    expect(folderToSave(" /mnt/nas/LineKeeper backups ")).toBe("/mnt/nas/LineKeeper backups");
  });

  it("an empty or blank field has nothing to save", () => {
    expect(folderToSave("")).toBeNull();
    expect(folderToSave("   ")).toBeNull();
    expect(folderToSave("\t\n")).toBeNull();
  });
});

describe("refusalText", () => {
  it("has its own sentence for each of the server's reasons", () => {
    const reasons: TargetReason[] = [
      "not_absolute",
      "inside_data_dir",
      "not_found",
      "not_a_directory",
      "not_writable",
    ];
    const sentences = reasons.map((reason) => refusalText(reason, null));
    expect(new Set(sentences).size).toBe(reasons.length);
    expect(refusalText("not_absolute", null)).toBe("Type the full path, starting with /.");
    expect(refusalText("inside_data_dir", null)).toBe(
      "Choose a folder outside the LineKeeper Up data folder.",
    );
    expect(refusalText("not_a_directory", null)).toBe("That path is a file, not a folder.");
  });

  it("explains a folder the service cannot see: it runs as the lkup account, not as the person", () => {
    expect(refusalText("not_found", null)).toBe(
      `The server cannot see this folder. It runs as the account ${SERVICE_ACCOUNT}, which cannot open a folder inside your home. Make a folder that account owns: ${MAKE_FOLDER_COMMAND}`,
    );
    expect(refusalText("not_found", null)).toContain("sudo install -d -o lkup -g lkup");
  });

  it("names the account and the command for a folder that cannot be written", () => {
    expect(refusalText("not_writable", null)).toBe(
      `The server runs as the account ${SERVICE_ACCOUNT} and cannot write to this folder. Make a folder that account owns: ${MAKE_FOLDER_COMMAND}`,
    );
    expect(refusalText("not_writable", "")).toBe(refusalText("not_writable", null));
  });

  it("adds the system's word to a folder that cannot be written", () => {
    expect(refusalText("not_writable", "EACCES")).toBe(
      `The server runs as the account ${SERVICE_ACCOUNT} and cannot write to this folder (EACCES). Make a folder that account owns: ${MAKE_FOLDER_COMMAND}`,
    );
  });

  it("a reason the window does not know is the general one", () => {
    expect(targetReason("something_new")).toBe("not_writable");
    expect(refusalText("something_new", null)).toBe(refusalText("not_writable", null));
    expect(targetReason("not_found")).toBe("not_found");
  });
});

describe("copyLine", () => {
  it("says nothing without a folder, or without the server's readout", () => {
    expect(copyLine(null)).toBeNull();
    expect(copyLine({ ...COPIES, target: null })).toBeNull();
  });

  it("names the time of the last copy", () => {
    const expected: CopyLine = {
      tone: "run",
      text: `Last copy: ${stamp(NOW - 60_000)}`,
      detail: null,
    };
    expect(copyLine(COPIES)).toEqual(expected);
  });

  it("a folder just chosen has no copy yet", () => {
    expect(copyLine({ ...COPIES, last_copy_at: null })).toEqual({
      tone: "warn",
      text: "No copy yet",
      detail: null,
    });
  });

  it("the error of the last attempt comes first, the last good copy under it", () => {
    expect(copyLine({ ...COPIES, last_copy_error: "disk full" })).toEqual({
      tone: "stop",
      text: "The last copy failed: disk full",
      detail: `Last copy: ${stamp(NOW - 60_000)}`,
    });
    expect(copyLine({ ...COPIES, last_copy_at: null, last_copy_error: "disk full" })).toEqual({
      tone: "stop",
      text: "The last copy failed: disk full",
      detail: null,
    });
  });

  it("an empty error text is no error", () => {
    expect(copyLine({ ...COPIES, last_copy_error: "" })?.tone).toBe("run");
  });
});
