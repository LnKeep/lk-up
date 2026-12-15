// The smoke project's session (plan 5.8): the server on 8420 gets a fixed first invite, the
// `smoke-setup` project pairs the seeded admin with it and every smoke test signs in through the
// real `/sign-in` with a fresh invite for that person. Constants only, shared with the config.

import { resolve } from "node:path";

/** `LKUP_FIRST_INVITE` of the smoke server: eight base32 characters, `XXXX-XXXX`. */
export const SMOKE_INVITE = process.env.LKUP_E2E_SMOKE_INVITE ?? "SMOK-ADMN";

/** The admin node paired by `smoke.setup.ts`; under the output dir, wiped at every run. */
export const SMOKE_ADMIN_FILE = resolve(import.meta.dirname, "../test-results/smoke/admin.json");
