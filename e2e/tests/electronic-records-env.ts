// The electronic records server (contracts §108, e2e ports 9330–9333): the mode switches on for a
// whole organization, so it never runs under the smoke server's other specs. Constants only,
// shared by playwright.config.ts and electronic-records.spec.ts.

/** Port 9330 unless `LKUP_E2E_ER_PORT` says otherwise. */
export const ER_PORT = Number(process.env.LKUP_E2E_ER_PORT ?? 9330);
export const ER_URL = `https://127.0.0.1:${ER_PORT}`;

/** `LKUP_FIRST_INVITE` of the server; the spec signs the first admin in with it once. */
export const ER_INVITE = process.env.LKUP_E2E_ER_INVITE ?? "ELRC-ADMN";
