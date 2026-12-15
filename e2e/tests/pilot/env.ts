// Where the pilot scenarios run (contracts §34, plan 4.3 and 6): constants only, shared by
// playwright.config.ts and the scenario files so every port and invite is written once.

import { resolve } from "node:path";

/**
 * The pilot server: a fresh data directory, `LKUP_DEMO=1` (the demo plant of contracts §33 once
 * track S has merged; no scenario relies on its names) and a fixed first invite. `8422` beside the
 * smoke server (8420) and the sync stand (8421); `LKUP_E2E_PILOT_PORT` moves it when several
 * checkouts run e2e at once (tools/ci-local.sh picks a free one).
 */
export const PILOT_PORT = Number(process.env.LKUP_E2E_PILOT_PORT ?? 8422);
export const PILOT_URL = `https://127.0.0.1:${PILOT_PORT}`;

/** `LKUP_FIRST_INVITE` of the pilot server (eight base32 characters, `XXXX-XXXX`). */
export const PILOT_INVITE = process.env.LKUP_E2E_PILOT_INVITE ?? "PILT-ADMN";

/**
 * Scenario 5 restores the database in process, which rolls back whatever the other scenarios wrote
 * meanwhile; it gets a server of its own so the eight can run side by side — without the demo
 * plant, whose background notifications would interleave with the operations it counts. The port
 * after the pilot server's unless `LKUP_E2E_PILOT_RESTORE_PORT` says otherwise.
 */
export const RESTORE_PORT = Number(process.env.LKUP_E2E_PILOT_RESTORE_PORT ?? PILOT_PORT + 1);
export const RESTORE_URL = `https://127.0.0.1:${RESTORE_PORT}`;
export const RESTORE_INVITE = process.env.LKUP_E2E_PILOT_RESTORE_INVITE ?? "RSTR-ADMN";

/** The first admins paired by `setup.ts`, under Playwright's output dir (wiped every run). */
export const PILOT_ADMIN_FILE = resolve(import.meta.dirname, "../../test-results/pilot/admin.json");
export const RESTORE_ADMIN_FILE = resolve(
  import.meta.dirname,
  "../../test-results/pilot/restore-admin.json",
);
