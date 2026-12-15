/**
 * The changelog (contracts §73.2): `CHANGELOG.md` at the repository root is the one source — EN,
 * one section per released version, newest first, and an **Unreleased** section on top that the
 * integrator fills as tracks land. This script turns it into `apps/web/src/generated/changelog.json`,
 * the data of the app's What's new page (Settings → About → What's new; the footer's version).
 *
 *   bun tools/changelog.ts            # write the JSON when it changed
 *   bun tools/changelog.ts --check    # exit 1 if the committed JSON is stale or the file is wrong
 *
 * The format it reads, and nothing else:
 *
 *   # Changelog                       one title line
 *   Free text …                       an introduction (not copied)
 *   ## Unreleased                     optional, and only first
 *   ## 0.14.0 — 2026-10-01            a released version: SemVer, an em dash (or a hyphen), the date
 *   - One change in plain words.      items; a longer one goes on over lines indented by two spaces
 *
 * It refuses a section without items, a version twice, versions out of order (newest first), a
 * released version without a date, a bullet outside a section and any other line inside one, so
 * the page never shows half a release.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CHANGELOG_FILE = join(ROOT, "CHANGELOG.md");
export const CHANGELOG_JSON = join(ROOT, "apps", "web", "src", "generated", "changelog.json");

export const UNRELEASED = "Unreleased";

export interface ChangelogVersion {
  /** `0.14.0`, or `Unreleased`. */
  version: string;
  /** `YYYY-MM-DD` of the release; null for Unreleased. */
  date: string | null;
  items: string[];
}

export interface Changelog {
  versions: ChangelogVersion[];
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const HEADING = /^## (.+?)(?:\s+[—-]\s+(\d{4}-\d{2}-\d{2}))?\s*$/;

function semverParts(version: string): [number, number, number] | null {
  const m = SEMVER.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative when `a` is older than `b`. */
export function compareVersions(a: string, b: string): number {
  const pa = semverParts(a) ?? [0, 0, 0];
  const pb = semverParts(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function validDate(date: string): boolean {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1));
  return t.toISOString().slice(0, 10) === date;
}

/** Reads CHANGELOG.md; throws with the line number on anything outside the format. */
export function parseChangelog(text: string): Changelog {
  const versions: ChangelogVersion[] = [];
  let current: ChangelogVersion | null = null;
  let titled = false;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const close = (): void => {
    if (current && current.items.length === 0) {
      throw new Error(`CHANGELOG.md: the section ${current.version} has no items`);
    }
  };
  for (const [index, raw] of lines.entries()) {
    const where = `CHANGELOG.md:${index + 1}`;
    const line = raw.replace(/\s+$/, "");
    if (line.startsWith("## ")) {
      close();
      const m = HEADING.exec(line);
      const version = m?.[1]?.trim() ?? "";
      const date = m?.[2] ?? null;
      if (version === UNRELEASED) {
        if (date !== null) throw new Error(`${where}: ${UNRELEASED} has no date`);
        if (versions.length > 0)
          throw new Error(`${where}: ${UNRELEASED} must be the first section`);
      } else {
        if (!semverParts(version))
          throw new Error(`${where}: "${version}" is not a version like 0.14.0`);
        if (date === null || !validDate(date)) {
          throw new Error(
            `${where}: ${version} needs its release date (## ${version} — YYYY-MM-DD)`,
          );
        }
      }
      if (versions.some((v) => v.version === version)) {
        throw new Error(`${where}: ${version} appears twice`);
      }
      const previous = versions[versions.length - 1];
      if (
        previous &&
        previous.version !== UNRELEASED &&
        compareVersions(version, previous.version) >= 0
      ) {
        throw new Error(`${where}: ${version} must come after ${previous.version} (newest first)`);
      }
      current = { version, date: version === UNRELEASED ? null : date, items: [] };
      versions.push(current);
      continue;
    }
    if (line.startsWith("# ")) {
      if (titled || current) throw new Error(`${where}: only one title line, at the top`);
      titled = true;
      continue;
    }
    if (current === null) {
      if (line.startsWith("- ")) throw new Error(`${where}: an item outside a version section`);
      continue; // the introduction
    }
    if (line === "") continue;
    if (line.startsWith("- ")) {
      const item = line.slice(2).trim();
      if (item === "") throw new Error(`${where}: an empty item`);
      current.items.push(item);
      continue;
    }
    if (line.startsWith("  ") && current.items.length > 0) {
      const last = current.items.length - 1;
      current.items[last] = `${current.items[last]} ${line.trim()}`;
      continue;
    }
    throw new Error(`${where}: expected "## version", "- item" or an indented continuation`);
  }
  close();
  if (!titled) throw new Error("CHANGELOG.md: the title line (# Changelog) is missing");
  if (versions.every((v) => v.version === UNRELEASED)) {
    throw new Error("CHANGELOG.md: no released version");
  }
  return { versions };
}

/** The JSON the app reads, from the text of CHANGELOG.md. */
export function renderChangelog(text: string): string {
  return `${JSON.stringify(parseChangelog(text), null, 2)}\n`;
}

/** The released versions of the changelog on disk (for the feature status check). */
export function releasedVersions(text = readFileSync(CHANGELOG_FILE, "utf8")): string[] {
  return parseChangelog(text)
    .versions.filter((v) => v.version !== UNRELEASED)
    .map((v) => v.version);
}

/** Writes (or with `check`, compares) one generated file; returns the process exit code. */
export function writeOrCheck(file: string, output: string, check: boolean, fix: string): number {
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (check) {
    if (current !== output) {
      console.error(`${file} is stale; run: ${fix}`);
      return 1;
    }
    console.log(`${file} is up to date`);
  } else if (current !== output) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, output);
    console.log(`wrote ${file}`);
  } else {
    console.log(`${file} unchanged`);
  }
  return 0;
}

function main(): void {
  const check = process.argv.includes("--check");
  try {
    const output = renderChangelog(readFileSync(CHANGELOG_FILE, "utf8"));
    process.exit(writeOrCheck(CHANGELOG_JSON, output, check, "bun tools/changelog.ts"));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
