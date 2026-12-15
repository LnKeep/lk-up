#!/usr/bin/env bun
/**
 * The LineKeeper Up template workbooks (contracts §141, §142): built from apps/web/src/lib/import-templates.ts
 * and written to apps/web/public/templates/, where the web serves them — lk-up-templates.xlsx (the templates
 * with their example rows) and lk-up-templates-example.xlsx (the same sheets filled from
 * tools/excel-example-data/*.csv, a small test plant exported from a server by tools/excel-example-data/export.py).
 *
 *   bun tools/excel-templates.ts            # write (or report them unchanged)
 *   bun tools/excel-templates.ts --check    # exit 1 if a committed workbook is stale
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv } from "../apps/web/src/lib/csv.ts";
import {
  buildTemplateWorkbook,
  EXAMPLE_WORKBOOK_NAME,
  TEMPLATE_WORKBOOK_NAME,
} from "../apps/web/src/lib/excel-templates.ts";
import type { TemplateKey } from "../apps/web/src/lib/import-templates.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = resolve(ROOT, "apps/web/public/templates");
const DATA_DIR = resolve(ROOT, "tools/excel-example-data");
const DATA_FILES: Record<TemplateKey, string> = {
  assets: "assets.csv",
  parts: "parts.csv",
  people: "people.csv",
  pm: "pm.csv",
  work_orders: "work-orders.csv",
  downtime: "downtime.csv",
};

/** The example's rows per sheet: the committed CSV files without their header line. */
export function exampleData(): Partial<Record<TemplateKey, string[][]>> {
  const data: Partial<Record<TemplateKey, string[][]>> = {};
  for (const [key, file] of Object.entries(DATA_FILES) as [TemplateKey, string][]) {
    const path = resolve(DATA_DIR, file);
    if (!existsSync(path)) continue;
    data[key] = parseCsv(readFileSync(path, "utf8"))
      .rows.slice(1)
      .filter((r) => r.some((c) => c.trim() !== ""));
  }
  return data;
}

/** The Read-me line of the example: what it is and that nothing in it is real. */
export function exampleIntro(data: Partial<Record<TemplateKey, string[][]>>): string {
  const n = (k: TemplateKey) => data[k]?.length ?? 0;
  return (
    `A filled example: a small test plant of LineKeeper Up — ${n("assets")} machines and parts of machines, ` +
    `${n("parts")} spare parts, ${n("people")} people, ${n("pm")} PM schedules, ${n("work_orders")} work orders, ` +
    `${n("downtime")} stops. ` +
    "Nothing in it is a real company. Replace the rows with your plant, or import it as it is to see LineKeeper Up with data."
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Writes (or with `check`, compares) one workbook; returns the exit code. */
function writeOrCheck(file: string, bytes: Uint8Array, check: boolean): number {
  const current = existsSync(file) ? new Uint8Array(readFileSync(file)) : null;
  const same = current !== null && sameBytes(current, bytes);
  if (check) {
    if (same) {
      console.log(`${file} is up to date`);
      return 0;
    }
    console.error(`${file} is stale: run bun tools/excel-templates.ts`);
    return 1;
  }
  if (same) {
    console.log(`${file} unchanged`);
    return 0;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  console.log(`wrote ${file} (${bytes.length} bytes)`);
  return 0;
}

function main(): void {
  const check = process.argv.includes("--check");
  let code = writeOrCheck(resolve(OUT_DIR, TEMPLATE_WORKBOOK_NAME), buildTemplateWorkbook(), check);
  const data = exampleData();
  if (Object.keys(data).length) {
    const example = buildTemplateWorkbook({
      data,
      intro: exampleIntro(data),
      title: "LineKeeper Up — maintenance templates, a filled example",
    });
    code = Math.max(code, writeOrCheck(resolve(OUT_DIR, EXAMPLE_WORKBOOK_NAME), example, check));
  }
  process.exit(code);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
