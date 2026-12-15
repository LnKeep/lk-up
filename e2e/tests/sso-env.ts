// The single sign-on server (contracts §120, e2e ports 9450–9454): «required» and the provider are the
// whole plant's, so the spec has a server of its own and never runs under the shared ones. The fake
// IdP is not here: it listens on an ephemeral port of its own (`apps/server/scripts/fake-idp.ts`).
// Constants only, shared by playwright.config.ts and sso.spec.ts.

/** Port 9450 unless `LKUP_E2E_SSO_PORT` says otherwise. */
export const SSO_PORT = Number(process.env.LKUP_E2E_SSO_PORT ?? 9450);
/** The address the browsers use, and the origin the provider's redirect URI is made of (it is a name of the certificate). */
export const SSO_URL = `https://127.0.0.1:${SSO_PORT}`;

/** `LKUP_FIRST_INVITE` of the server; the spec signs the first admin in with it once. */
export const SSO_INVITE = process.env.LKUP_E2E_SSO_INVITE ?? "SSOA-ADMN";
