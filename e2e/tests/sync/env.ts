// Where the sync stand lives (plan 5.9, contracts §5). Shared by playwright.config.ts and the
// helpers so the port is written once.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The smoke project uses 8420; the sync stand gets its own server so restores never disturb it.
 * `LKUP_E2E_SYNC_PORT` moves it when several checkouts run e2e at once (with `LKUP_E2E_PORT`).
 */
export const SYNC_PORT = Number(process.env.LKUP_E2E_SYNC_PORT ?? 8421);

/** Point the stand at an already running server instead of the one the config starts. */
export const SYNC_URL = process.env.LKUP_E2E_SYNC_URL ?? `https://127.0.0.1:${SYNC_PORT}`;

/** What the stand declares in `X-Lkup-Client` (contracts §7): the repo's own version. */
export const CLIENT_VERSION = readFileSync(
  resolve(import.meta.dirname, "../../../VERSION"),
  "utf8",
).trim();

/** `LKUP_FIRST_INVITE` given to the stand's server; the setup project pairs the admin with it. */
export const FIRST_INVITE = process.env.LKUP_E2E_FIRST_INVITE ?? "E2EA-ADMN";

/**
 * The admin node paired by the setup project, shared with every scenario file. Lives under
 * Playwright's output dir, which is wiped at the start of every run, so a token from a previous
 * server can never leak into the next run.
 */
export const ADMIN_FILE = resolve(import.meta.dirname, "../../test-results/sync-stand/admin.json");
