import { beforeAll, describe, expect, it } from "vitest";
import {
  type CopyLine,
  copyLine,
  folderToSave,
  refusalText,
  type TargetReason,
  targetReason,
} from "./backup-folder.ts";
import { activateLocale } from "./i18n.ts";
import { stamp } from "./overview.ts";
import type { BackupsReadout } from "./setup-progress.ts";

// The folder of the automatic backup copies (contracts §134): what the field's text means, the
// sentence for each reason the server refuses a folder, and the "last copy" line.

const NOW = 1_791_300_000_000;

const COPIES: BackupsReadout = {
  last_snapshot_at: NOW - 3_600_000,
  next_snapshot_at: NOW + 3_600_000,
  target: "\\\\nas\\backups",
  last_copy_at: NOW - 60_000,
  last_copy_error: null,
};

beforeAll(async () => {
  await activateLocale("en");
});

describe("folderToSave", () => {
  it("takes the text without its edges", () => {
    expect(folderToSave("E:\\LineKeeper backups")).toBe("E:\\LineKeeper backups");
    expect(folderToSave("  E:\\LineKeeper backups \n")).toBe("E:\\LineKeeper backups");
  });

  it("keeps a UNC path as it was typed", () => {
    expect(folderToSave("\\\\nas\\backups")).toBe("\\\\nas\\backups");
    expect(folderToSave(" \\\\nas\\backups\\lkup ")).toBe("\\\\nas\\backups\\lkup");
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
    expect(refusalText("not_absolute", null)).toBe(
      "Type the full path, starting with a drive letter or \\\\server.",
    );
    expect(refusalText("inside_data_dir", null)).toBe(
      "Choose a folder outside the LineKeeper Up data folder.",
    );
    expect(refusalText("not_a_directory", null)).toBe("That path is a file, not a folder.");
    expect(refusalText("not_writable", null)).toBe("The server cannot write to this folder.");
  });

  it("explains a folder the service cannot see: a mapped drive is invisible to it", () => {
    const text = refusalText("not_found", null);
    expect(text).toContain("system account");
    expect(text).toContain("Z:");
    expect(text).toContain("\\\\server\\share");
  });

  it("adds the system's word to a folder that cannot be written", () => {
    expect(refusalText("not_writable", "EACCES")).toBe(
      "The server cannot write to this folder (EACCES).",
    );
    expect(refusalText("not_writable", "")).toBe("The server cannot write to this folder.");
  });

  it("a reason the window does not know is the general one", () => {
    expect(targetReason("something_new")).toBe("not_writable");
    expect(refusalText("something_new", null)).toBe("The server cannot write to this folder.");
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
