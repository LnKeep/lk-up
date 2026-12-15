// Contracts §73.2 and §73.4: the generators of the changelog and the feature status. The JSON the
// app bundles (and docs/FEATURE_STATUS.md) must match their sources on disk, and the generators
// refuse what would make the pages lie: a release without a date or items, versions out of
// order, a feature «planned» without a release or «available» without a released version.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHANGELOG_FILE,
  CHANGELOG_JSON,
  parseChangelog,
  releasedVersions,
  renderChangelog,
} from "../../../../tools/changelog.ts";
import {
  buildFeatureStatus,
  MD_FILE,
  renderMarkdown,
  renderWeb,
  SOURCE_FILE,
  WEB_FILE,
} from "../../../../tools/feature-status.ts";

const changelog = (body: string) => `# Changelog\n\nIntro text.\n\n${body}`;

describe("the changelog (contracts §73.2)", () => {
  it("apps/web/src/generated/changelog.json is up to date with CHANGELOG.md", () => {
    // Stale? Run: bun tools/changelog.ts
    expect(readFileSync(CHANGELOG_JSON, "utf8")).toBe(
      renderChangelog(readFileSync(CHANGELOG_FILE, "utf8")),
    );
    const versions = releasedVersions();
    // Between releases the newest released section is the VERSION file's (bumped in the release commit).
    expect(versions[0]).toBe(readFileSync(join(dirname(CHANGELOG_FILE), "VERSION"), "utf8").trim());
    expect(versions[versions.length - 1]).toBe("0.1.0");
    expect(versions).toContain("0.13.3");
  });

  it("reads versions newest first, Unreleased on top, items with their continuation lines", () => {
    expect(
      parseChangelog(
        changelog(
          "## Unreleased\n\n- New thing\n  on two lines.\n\n## 0.2.0 — 2026-09-25\n\n- Sync.\n- Trust.\n\n## 0.1.0 - 2026-09-24\n\n- First.\n",
        ),
      ),
    ).toEqual({
      versions: [
        { version: "Unreleased", date: null, items: ["New thing on two lines."] },
        { version: "0.2.0", date: "2026-09-25", items: ["Sync.", "Trust."] },
        { version: "0.1.0", date: "2026-09-24", items: ["First."] },
      ],
    });
    // 0.10.0 is newer than 0.9.0 (numbers, not text)
    expect(
      parseChangelog(changelog("## 0.10.0 — 2026-09-27\n\n- A.\n\n## 0.9.0 — 2026-09-27\n\n- B.\n"))
        .versions,
    ).toHaveLength(2);
  });

  it("refuses what would show half a release", () => {
    const refuse = (body: string, why: RegExp) =>
      expect(() => parseChangelog(changelog(body))).toThrow(why);
    refuse("## 0.2.0 — 2026-09-25\n\n## 0.1.0 — 2026-09-24\n\n- A.\n", /0\.2\.0 has no items/);
    refuse("## 0.2.0\n\n- A.\n", /needs its release date/);
    refuse("## 0.2.0 — 2026-02-30\n\n- A.\n", /needs its release date/);
    refuse("## next — 2026-09-25\n\n- A.\n", /not a version/);
    refuse("## 0.1.0 — 2026-09-24\n\n- A.\n\n## 0.2.0 — 2026-09-25\n\n- B.\n", /newest first/);
    refuse("## 0.1.0 — 2026-09-24\n\n- A.\n\n## 0.1.0 — 2026-09-24\n\n- B.\n", /twice/);
    refuse("## 0.1.0 — 2026-09-24\n\n- A.\n\n## Unreleased\n\n- B.\n", /first section/);
    refuse("## Unreleased — 2026-09-24\n\n- A.\n", /has no date/);
    refuse("- Loose.\n\n## 0.1.0 — 2026-09-24\n\n- A.\n", /outside a version/);
    refuse("## 0.1.0 — 2026-09-24\n\nSome prose.\n", /expected "## version"/);
    refuse("## Unreleased\n\n- A.\n", /no released version/);
    expect(() => parseChangelog("## 0.1.0 — 2026-09-24\n\n- A.\n")).toThrow(/title line/);
  });
});

describe("the feature status (contracts §73.4)", () => {
  const released = ["0.14.0", "0.13.0"];
  const source = (features: unknown[]) => ({
    promise: "Core is free forever; no feature moves to a paid plan.",
    areas: [{ area: "Work orders", features }],
  });

  it("docs/FEATURE_STATUS.md and the app's JSON are up to date with docs/feature-status.json", () => {
    // Stale? Run: bun tools/feature-status.ts
    const status = buildFeatureStatus(
      JSON.parse(readFileSync(SOURCE_FILE, "utf8")),
      releasedVersions(),
    );
    expect(readFileSync(MD_FILE, "utf8")).toBe(renderMarkdown(status));
    expect(readFileSync(WEB_FILE, "utf8")).toBe(renderWeb(status));
    expect(status.promise).toBe("Core is free forever; no feature moves to a paid plan.");
    expect(status.areas.length).toBeGreaterThan(5);
  });

  it("words each status, and the Markdown has one table per area", () => {
    const status = buildFeatureStatus(
      source([
        { feature: "Timer", status: "available", since: "0.14.0" },
        { feature: "Approvals | steps", status: "planned", release: "0.16" },
        { feature: "Custom statuses", status: "not_planned", note: "hold reasons instead" },
      ]),
      released,
    );
    expect(status.areas[0]?.features.map((f) => f.label)).toEqual([
      "Available (since 0.14.0)",
      "Planned (release 0.16)",
      "Not planned",
    ]);
    const md = renderMarkdown(status);
    expect(md).toContain("**Core is free forever; no feature moves to a paid plan.**");
    expect(md).toContain("## Work orders\n\n| Feature | Status |\n|---|---|\n");
    expect(md).toContain("| Approvals \\| steps | Planned (release 0.16) |");
    expect(md).toContain("| Custom statuses | Not planned — hold reasons instead |");
  });

  it("refuses a promise without a release, a feature without a version, and the rest", () => {
    const refuse = (features: unknown[], why: RegExp) =>
      expect(() => buildFeatureStatus(source(features), released)).toThrow(why);
    refuse([{ feature: "Soon", status: "planned" }], /planned without a release number/);
    refuse([{ feature: "Soon", status: "planned", release: "soon" }], /without a release number/);
    refuse([{ feature: "Timer", status: "available" }], /available without a version/);
    refuse(
      [{ feature: "Timer", status: "available", since: "0.15.0" }],
      /CHANGELOG\.md never released/,
    );
    refuse([{ feature: "X", status: "coming_soon" }], /status must be/);
    refuse(
      [
        { feature: "X", status: "not_planned" },
        { feature: "X", status: "not_planned" },
      ],
      /appears twice/,
    );
    refuse([{ feature: "X", status: "not_planned", release: "0.16" }], /neither since nor release/);
    refuse([{ feature: "X", status: "not_planned", eta: "Q4" }], /unknown key eta/);
    refuse([], /has no features/);
    expect(() => buildFeatureStatus({ promise: "", areas: [] }, released)).toThrow(/promise/);
  });
});
