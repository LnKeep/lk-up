/**
 * The feature status page (contracts §73.4; parity C 7–8 "honest promises"). The source is
 * `docs/feature-status.json` (EN, kept by hand by the integrator); this script writes
 * `docs/FEATURE_STATUS.md` and `apps/web/src/generated/feature-status.json`, the data of the app's
 * Feature status page (`/features`, no sign-in; Settings → About → Feature status).
 *
 *   bun tools/feature-status.ts            # write both files when they changed
 *   bun tools/feature-status.ts --check    # exit 1 if either is stale or the source is wrong
 *
 * Each feature is `available` with `since` (a released version of CHANGELOG.md — a feature that
 * landed after the last release is `planned` for the next one until the release moves it),
 * `planned` with `release` (`0.15` or `0.15.0`: no «coming soon» without a release) or
 * `not_planned` (with an optional `note` saying why). The script refuses anything else, an empty
 * area, a feature twice in an area and an `available` version the changelog never released.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, releasedVersions, writeOrCheck } from "./changelog.ts";

export const SOURCE_FILE = join(ROOT, "docs", "feature-status.json");
export const MD_FILE = join(ROOT, "docs", "FEATURE_STATUS.md");
export const WEB_FILE = join(ROOT, "apps", "web", "src", "generated", "feature-status.json");

export type FeatureState = "available" | "planned" | "not_planned";

export interface FeatureEntry {
  feature: string;
  status: FeatureState;
  /** `available`: the version it shipped in. */
  since?: string;
  /** `planned`: the release it is planned for. */
  release?: string;
  /** Why it is not planned, or a short qualifier. */
  note?: string;
}

export interface FeatureSource {
  promise: string;
  areas: { area: string; features: FeatureEntry[] }[];
}

/** One row as the page shows it: the status already worded (EN, like the rest of the page). */
export interface FeatureRow {
  feature: string;
  status: FeatureState;
  label: string;
  note: string | null;
}

export interface FeatureStatus {
  promise: string;
  areas: { area: string; features: FeatureRow[] }[];
}

const VERSION = /^\d+\.\d+\.\d+$/;
const RELEASE = /^\d+\.\d+(?:\.\d+)?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${where}: expected a non-empty string`);
  }
  return value.trim();
}

/** Checks the source and words each status; `released` = the versions CHANGELOG.md released. */
export function buildFeatureStatus(source: unknown, released: readonly string[]): FeatureStatus {
  if (!isRecord(source) || !Array.isArray(source.areas)) {
    throw new Error("feature-status.json: expected { promise, areas: [...] }");
  }
  const promise = text(source.promise, "feature-status.json: promise");
  const seenAreas = new Set<string>();
  const areas = source.areas.map((raw, i) => {
    const at = `feature-status.json: areas[${i}]`;
    if (!isRecord(raw) || !Array.isArray(raw.features)) {
      throw new Error(`${at}: expected { area, features: [...] }`);
    }
    const area = text(raw.area, `${at}.area`);
    if (seenAreas.has(area)) throw new Error(`${at}: the area "${area}" appears twice`);
    seenAreas.add(area);
    if (raw.features.length === 0) throw new Error(`${at}: "${area}" has no features`);
    const seen = new Set<string>();
    const features = raw.features.map((f, j): FeatureRow => {
      const where = `${area} / features[${j}]`;
      if (!isRecord(f)) throw new Error(`${where}: expected an object`);
      const feature = text(f.feature, `${where}.feature`);
      if (seen.has(feature)) throw new Error(`${where}: "${feature}" appears twice`);
      seen.add(feature);
      const note = f.note === undefined ? null : text(f.note, `${where}.note`);
      const known = new Set(["feature", "status", "since", "release", "note"]);
      const extra = Object.keys(f).filter((k) => !known.has(k));
      if (extra.length > 0) throw new Error(`${where}: unknown key ${extra.join(", ")}`);
      switch (f.status) {
        case "available": {
          const since = typeof f.since === "string" ? f.since : "";
          if (!VERSION.test(since)) {
            throw new Error(
              `${where}: "${feature}" is available without a version (since: "0.x.y")`,
            );
          }
          if (!released.includes(since)) {
            throw new Error(
              `${where}: "${feature}" says available since ${since}, which CHANGELOG.md never released`,
            );
          }
          if (f.release !== undefined) throw new Error(`${where}: available takes no release`);
          return { feature, status: "available", label: `Available (since ${since})`, note };
        }
        case "planned": {
          const release = typeof f.release === "string" ? f.release : "";
          if (!RELEASE.test(release)) {
            throw new Error(
              `${where}: "${feature}" is planned without a release number (release: "0.x")`,
            );
          }
          if (f.since !== undefined) throw new Error(`${where}: planned takes no since`);
          return { feature, status: "planned", label: `Planned (release ${release})`, note };
        }
        case "not_planned":
          if (f.since !== undefined || f.release !== undefined) {
            throw new Error(`${where}: not planned takes neither since nor release`);
          }
          return { feature, status: "not_planned", label: "Not planned", note };
        default:
          throw new Error(
            `${where}: status must be available, planned or not_planned, not ${JSON.stringify(f.status)}`,
          );
      }
    });
    return { area, features };
  });
  if (areas.length === 0) throw new Error("feature-status.json: no areas");
  return { promise, areas };
}

/** `|` and line breaks would break a Markdown table cell. */
function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

export function renderMarkdown(status: FeatureStatus): string {
  const out = [
    "# Feature status",
    "",
    "<!-- Generated by tools/feature-status.ts from docs/feature-status.json. Do not edit by hand. -->",
    "",
    "What LineKeeper Up does today and what is planned, by area. A planned feature always names its",
    "release; there is no «coming soon» without one.",
    "",
    `**${status.promise}**`,
  ];
  for (const { area, features } of status.areas) {
    out.push("", `## ${area}`, "", "| Feature | Status |", "|---|---|");
    for (const f of features) {
      const label = f.note ? `${f.label} — ${f.note}` : f.label;
      out.push(`| ${cell(f.feature)} | ${cell(label)} |`);
    }
  }
  return `${out.join("\n")}\n`;
}

export function renderWeb(status: FeatureStatus): string {
  return `${JSON.stringify(status, null, 2)}\n`;
}

function main(): void {
  const check = process.argv.includes("--check");
  try {
    const status = buildFeatureStatus(
      JSON.parse(readFileSync(SOURCE_FILE, "utf8")),
      releasedVersions(),
    );
    const fix = "bun tools/feature-status.ts";
    const md = writeOrCheck(MD_FILE, renderMarkdown(status), check, fix);
    const web = writeOrCheck(WEB_FILE, renderWeb(status), check, fix);
    process.exit(md || web);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
