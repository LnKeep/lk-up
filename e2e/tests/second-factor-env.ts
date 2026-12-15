// The two-step sign-in server (contracts §121, e2e ports 9460–9464 for the run's other servers and
// this one of its own): the policy is the whole organization's, so it never runs under the shared
// servers. Constants only, shared by playwright.config.ts and second-factor.spec.ts.

/** Port 9336 unless `LKUP_E2E_SF_PORT` says otherwise. */
export const SF_PORT = Number(process.env.LKUP_E2E_SF_PORT ?? 9336);
/** An IP: passkeys cannot work here (121.1); TOTP does. */
export const SF_URL = `https://127.0.0.1:${SF_PORT}`;
/** The same server by a name its certificate carries (`LKUP_EXTRA_SANS`) — the passkey address of pass 2. */
export const SF_PASSKEY_URL = `https://localhost:${SF_PORT}`;

/** `LKUP_FIRST_INVITE` of the server; the spec signs the first admin in with it once. */
export const SF_INVITE = process.env.LKUP_E2E_SF_INVITE ?? "SFAC-ADMN";
