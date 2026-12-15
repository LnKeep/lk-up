// The fresh-plant server (contracts §95.1): the one e2e server whose first-run seed writes a new
// organization's modules as a real installation does — the core only. The other servers start
// with `LKUP_NEW_ORG_MODULES=all` (no `modules` key, everything on), so their specs see every
// screen. Constants only, shared by playwright.config.ts and fresh-plant.spec.ts.

import { RESTORE_PORT } from "./pilot/env.ts";

/** The port after the pilot restore server's unless `LKUP_E2E_FRESH_PORT` says otherwise. */
export const FRESH_PORT = Number(process.env.LKUP_E2E_FRESH_PORT ?? RESTORE_PORT + 1);
export const FRESH_URL = `https://127.0.0.1:${FRESH_PORT}`;

/** `LKUP_FIRST_INVITE` of the fresh-plant server; the spec signs the first admin in with it once. */
export const FRESH_INVITE = process.env.LKUP_E2E_FRESH_INVITE ?? "FRSH-ADMN";
