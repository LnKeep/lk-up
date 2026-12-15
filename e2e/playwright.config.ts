import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { useRunTmp } from "../tools/run-tmp.ts";
import { ER_INVITE, ER_PORT, ER_URL } from "./tests/electronic-records-env.ts";
import { FRESH_INVITE, FRESH_PORT, FRESH_URL } from "./tests/fresh-env.ts";
import {
  PILOT_INVITE,
  PILOT_PORT,
  PILOT_URL,
  RESTORE_INVITE,
  RESTORE_PORT,
} from "./tests/pilot/env.ts";
import { SF_INVITE, SF_PORT, SF_URL } from "./tests/second-factor-env.ts";
import { SMOKE_INVITE } from "./tests/smoke-env.ts";
import { SSO_INVITE, SSO_PORT, SSO_URL } from "./tests/sso-env.ts";
import { FIRST_INVITE, SYNC_PORT, SYNC_URL } from "./tests/sync/env.ts";

/**
 * Playwright projects (plan 5.9):
 *
 * - `smoke-setup` + `chromium`: the smoke tests in tests/*.spec.ts against the real server from
 *   apps/server, started with a fresh temporary data dir on https://127.0.0.1:8420 and serving
 *   the built web app from apps/web/dist. The shell needs a session (plan 5.8): the setup
 *   project pairs the seeded admin with `LKUP_FIRST_INVITE` and the tests sign in through the
 *   real `/sign-in` with a fresh invite each (tests/helpers.ts `signIn`).
 * - `sync-setup` + `sync`: the sync stand (tests/sync/, contracts §5). A second server of the
 *   same kind on https://127.0.0.1:8421 with `LKUP_FIRST_INVITE` fixed, so that scenarios 4/5/8
 *   (snapshot + in-process restore) never disturb the smoke tests. The stand runs serially in one
 *   worker: the scenarios share that server. Every scenario skips itself while the server has no
 *   `/api/pair` (track A not merged). See e2e/README.md.
 * - `load-50` (contracts §75.1): tests/sync/load-50.spec.ts, 50 emulated devices at once on the
 *   sync stand's server, after the `sync` project.
 * - `list-filters` (contracts §56): tests/list-filters.spec.ts on the pilot server's demo plant.
 * - `pilot-setup` + `pilot`: the eight pilot scenarios of phase 2a (tests/pilot/, contracts §34;
 *   plan 4.3 and 6) on a third server, https://127.0.0.1:8422 with `LKUP_DEMO=1` and a fixed
 *   first invite, two workers side by side; scenario 5 restores a database in process and has a
 *   fourth server of its own on the next port, so the others never see its restores.
 *
 * - `electronic-records` (contracts §108): tests/electronic-records.spec.ts on a server of its own
 *   (port 9330): electronic records mode is switched on for the whole organization there.
 * - `second-factor` (contracts §121): tests/second-factor.spec.ts on a server of its own (port 9336,
 *   `LKUP_EXTRA_SANS=localhost` for the passkey address of the second pass): the policy for two-step
 *   sign-in is the whole organization's, so it never runs on a shared server.
 * - `sso` (contracts §120): tests/sso.spec.ts on a server of its own (port 9450) against a fake IdP over
 *   TLS that the spec spawns (apps/server/scripts/fake-idp.ts, an ephemeral port): the provider and
 *   «required» are the whole plant's, so it never runs on a shared server.
 * - `notification-tails` (contracts §110): tests/notification-tails.spec.ts on the pilot server with
 *   a site of its own (its purchasing settings shared by no other spec).
 * - `webhooks` (contracts §116): tests/webhooks.spec.ts on the pilot server with a site of its own
 *   and a receiver on an ephemeral port (tests/webhook-sink.ts).
 * - `automations` (contracts §119): tests/automations.spec.ts on the pilot server with a site of its
 *   own — rules made through the form, a request and a stop that the rules answer, a wait watched.
 * - `custom-roles` (contracts §118): tests/custom-roles.spec.ts on the pilot server — a role made in
 *   Settings → Roles and given to people of its own, a tablet made a station.
 * - `fresh-plant` (contracts §95.1): tests/fresh-plant.spec.ts on a server of its own whose first
 *   run seeds a new organization as an installation does — the core only, every optional module
 *   off. Every other server starts with `LKUP_NEW_ORG_MODULES=all` (no `modules`: everything on),
 *   so the menus and pages the other specs read never change.
 *
 * `E2E_TARGET=preview`: `vite preview` on http://127.0.0.1:4173 for developing the web app alone;
 * tests that need `/api/*` skip themselves (see `serverOnly` in tests/helpers.ts) and the sync
 * stand skips entirely.
 *
 * Both modes need `bun run build:web` first. `LKUP_E2E_SYNC_URL=https://host:port` points the
 * stand at a server you started yourself (its first invite must be `LKUP_E2E_FIRST_INVITE`).
 *
 * Temp files: the run has a temp directory of its own (tools/run-tmp.ts: Chromium profiles,
 * the specs' own temp directories) and, in it, one `lkup-e2e-*` directory for the data of all its
 * servers. Both are removed when the run ends, passed or failed.
 */
useRunTmp();

const preview = process.env.E2E_TARGET === "preview";
/** `LKUP_E2E_PORT` moves the smoke server when 8420 is taken (another checkout's dev server). */
const PORT = Number(process.env.LKUP_E2E_PORT ?? 8420);
const PREVIEW_PORT = 4173;
const webDist = resolve(import.meta.dirname, "../apps/web/dist");
const baseURL = preview ? `http://127.0.0.1:${PREVIEW_PORT}` : `https://127.0.0.1:${PORT}`;
const externalSyncServer = process.env.LKUP_E2E_SYNC_URL !== undefined;

if (!existsSync(join(webDist, "index.html"))) {
  throw new Error(`Web build not found at ${webDist}. Run \`bun run build:web\` first.`);
}

/**
 * The data directories of this run's servers, `<dataRoot>/<port>`. Every worker loads this file
 * again: only the runner makes the directory (and removes it on exit, after Playwright has stopped
 * the servers); the workers find it in the environment. Until 2026-10-04 each load made six
 * directories and nothing removed them: 4,300 `lkup-e2e-*` in two days.
 */
const dataRoot = (() => {
  const inherited = process.env.LKUP_E2E_DATA_ROOT;
  if (inherited !== undefined) return inherited;
  const dir = mkdtempSync(join(tmpdir(), "lkup-e2e-"));
  process.env.LKUP_E2E_DATA_ROOT = dir;
  process.on("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // What is left goes with the run's temp directory, or with the gate's sweep a day later.
    }
  });
  return dir;
})();

function serverOn(port: number, extraEnv: Record<string, string> = {}) {
  const dataDir = join(dataRoot, String(port));
  mkdirSync(dataDir, { recursive: true });
  return {
    command: "bun run --cwd ../apps/server start",
    url: `https://127.0.0.1:${port}/api/health`,
    ignoreHTTPSErrors: true,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      ...process.env,
      LKUP_DATA_DIR: dataDir,
      LKUP_PORT: String(port),
      LKUP_WEB_DIR: webDist,
      // Contracts §95.1: every module on (no `modules` key), as on a plant made before §95; the
      // fresh-plant server overrides it with `core`.
      LKUP_NEW_ORG_MODULES: "all",
      ...extraEnv,
    },
  };
}

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  timeout: 30_000,
  use: {
    baseURL,
    ignoreHTTPSErrors: true,
    locale: "en-US",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "smoke-setup",
      testMatch: "**/smoke.setup.ts",
    },
    {
      name: "chromium",
      testIgnore: [
        "**/sync/**",
        "**/pilot/**",
        "**/assets-import.spec.ts",
        "**/custom-fields.spec.ts",
        "**/modules.spec.ts",
        "**/failure-codes.spec.ts",
        "**/request-fields.spec.ts",
        "**/list-filters.spec.ts",
        "**/import-upsert.spec.ts",
        "**/org-parts.spec.ts",
        "**/storerooms.spec.ts",
        "**/approvals.spec.ts",
        "**/wo-import.spec.ts",
        "**/mail-templates.spec.ts",
        "**/fresh-plant.spec.ts",
        "**/report-schedules.spec.ts",
        "**/electronic-records.spec.ts",
        "**/request-survey.spec.ts",
        "**/notification-tails.spec.ts",
        "**/webhooks.spec.ts",
        "**/custom-roles.spec.ts",
        "**/automations.spec.ts",
        "**/second-factor.spec.ts",
        "**/sso.spec.ts",
        "**/documents-theme.spec.ts",
        "**/case-pdf.spec.ts",
        "**/navigation.spec.ts",
      ],
      dependencies: ["smoke-setup"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §21: the 150-row import is a burst of ~280 ops on the smoke server; it runs
      // after the smoke tests so their pushes never queue behind it.
      name: "assets-import",
      testMatch: "**/assets-import.spec.ts",
      dependencies: ["chromium"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §41: the spec requires a field on the whole smoke org, which would hold every
      // other spec's Done while it runs; it goes after them all.
      name: "custom-fields",
      testMatch: "**/custom-fields.spec.ts",
      dependencies: ["assets-import"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §45: the spec turns the Parts module off for the whole smoke org, which would
      // hide every other spec's Parts while it runs; it goes last.
      name: "modules",
      testMatch: "**/modules.spec.ts",
      dependencies: ["custom-fields"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §135.5: the spec changes the whole smoke org's document theme (every PDF), so it
      // runs after the specs that print, and puts the theme back at the end.
      name: "documents-theme",
      testMatch: "**/documents-theme.spec.ts",
      dependencies: ["modules"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §155: the spec sets the whole smoke org's cost of a downtime hour (a key of
      // `org.settings`, written whole like the theme), so it runs after the document theme's spec
      // and clears the cost at the end.
      name: "case-pdf",
      testMatch: "**/case-pdf.spec.ts",
      dependencies: ["documents-theme"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §55: the spec makes Problem code required for the whole smoke org, which would
      // hold every other spec's Done while it runs; it goes after them all and lifts it at the end.
      name: "failure-codes",
      testMatch: "**/failure-codes.spec.ts",
      dependencies: ["modules"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §65.2: the spec makes a request field required for the whole smoke org, which
      // would hold every other spec's report while it runs; it goes after them all and deletes it.
      name: "request-fields",
      testMatch: "**/request-fields.spec.ts",
      dependencies: ["failure-codes"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §78: the spec sets an approval threshold for the whole smoke org, which would
      // hold every other spec's start over it while it runs; it goes after them all and lifts it.
      name: "approvals",
      testMatch: "**/approvals.spec.ts",
      dependencies: ["request-fields"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §92: the spec points the smoke server's email channel at its own fake SMTP
      // server, which password-reset.spec.ts (in `chromium`) turns on and off too; it runs after
      // that project, beside the org-wide chain (a mail template disturbs no other spec).
      name: "mail-templates",
      testMatch: "**/mail-templates.spec.ts",
      dependencies: ["chromium"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §95.1: a new plant starts with the core only; its own server (`core` modules).
      name: "fresh-plant",
      testMatch: "**/fresh-plant.spec.ts",
      use: { ...devices["Desktop Chrome"], baseURL: FRESH_URL },
    },
    {
      // Contracts §108: electronic records mode on a server of its own (the mode is the whole
      // organization's; the smoke specs reopen and edit done work orders without a reason).
      name: "electronic-records",
      testMatch: "**/electronic-records.spec.ts",
      timeout: 150_000,
      use: { ...devices["Desktop Chrome"], baseURL: ER_URL },
    },
    {
      // Contracts §121: two-step sign-in on a server of its own (the policy is the whole
      // organization's; a smoke spec signs in with a password and must never meet a second step).
      // Serial: the flows hand the authenticators and the recovery codes on to each other.
      name: "second-factor",
      testMatch: "**/second-factor.spec.ts",
      fullyParallel: false,
      workers: 1,
      timeout: 240_000,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: SF_URL,
        // Contracts §121.16: Chromium refuses WebAuthn on a page whose certificate it does not
        // trust (the e2e server's own CA); the passkey flow runs with that check off.
        launchOptions: { args: ["--disable-features=DisableWebAuthnWithBrokenCerts"] },
      },
    },
    {
      // Contracts §120: single sign-on against a fake IdP over TLS, on a server of its own (the
      // provider and «required» are the whole plant's; a smoke spec signs in with a password and must
      // never meet «required»). Serial: the scenarios hand the links and the provider on.
      name: "sso",
      testMatch: "**/sso.spec.ts",
      fullyParallel: false,
      workers: 1,
      timeout: 120_000,
      use: { ...devices["Desktop Chrome"], baseURL: SSO_URL },
    },
    {
      // Contracts §91.3: the spec points the smoke server's email channel at its own fake SMTP
      // server too, so it runs after `mail-templates` (never beside it).
      name: "report-schedules",
      testMatch: "**/report-schedules.spec.ts",
      dependencies: ["mail-templates"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Contracts §107: the spec points the smoke server's email channel at its own fake SMTP
      // server too (the requester's survey link), so it runs after `report-schedules`.
      name: "request-survey",
      testMatch: "**/request-survey.spec.ts",
      dependencies: ["report-schedules"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "sync-setup",
      testMatch: "**/sync/setup.ts",
      use: { baseURL: SYNC_URL },
    },
    {
      name: "sync",
      testMatch: "**/sync/*.spec.ts",
      testIgnore: "**/sync/load-50.spec.ts",
      dependencies: ["sync-setup"],
      fullyParallel: false,
      workers: 1,
      timeout: 90_000,
      use: { ...devices["Desktop Chrome"], baseURL: SYNC_URL },
    },
    {
      // Contracts §75.1: 50 devices at once on the sync stand's server, after the sync scenarios:
      // they share that server, the load would slow their waits and their records would land in
      // the load's replicas. ~30 s on this Mac (under the 90 s of §75.1), so it runs in every e2e
      // run; `--project=load-50` runs it with its dependencies (sync-setup and the sync scenarios).
      name: "load-50",
      testMatch: "**/sync/load-50.spec.ts",
      dependencies: ["sync"],
      fullyParallel: false,
      workers: 1,
      timeout: 180_000,
      use: { baseURL: SYNC_URL },
    },
    {
      name: "pilot-setup",
      testMatch: "**/pilot/setup.ts",
      use: { baseURL: PILOT_URL },
    },
    {
      // Contracts §56: the list filters on the demo plant, so on the pilot server (it carries the
      // demo plant); the spec brings its own people and tagged records like the pilot scenarios.
      name: "list-filters",
      testMatch: "**/list-filters.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 150_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §182: Back finds a long, filtered list where it was, «‹ Parent» in the phone's rail
      // and the desktop's crumbs; on the demo plant (the pilot server), whose hundreds of work orders
      // make the list long. The run brings its own place and machine, tagged.
      name: "navigation",
      testMatch: "**/navigation.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 150_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §71: the upsert import on the demo plant (the pilot server); the run brings its
      // own tagged assets and custom field, so the demo's records around them never change counts.
      name: "import-upsert",
      testMatch: "**/import-upsert.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 150_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §82: the work order import on the demo plant (the pilot server); the run brings
      // its own tagged machine and people and dates its 200 rows of history in 2023, where the
      // demo plant has no work orders, so the reports count the run's alone.
      name: "wo-import",
      testMatch: "**/wo-import.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 300_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §76: org-wide parts across two sites; the spec adds a site, so it runs on the
      // demo plant (the pilot server) with its own tagged people and records, never on the smoke
      // server whose specs assume one site.
      name: "org-parts",
      testMatch: "**/org-parts.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 150_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §100: several storerooms; the spec adds a site of its own with a second
      // storeroom, so it runs on the demo plant (the pilot server) like `org-parts`, never on the
      // smoke server, whose specs assume one storeroom per site.
      name: "storerooms",
      testMatch: "**/storerooms.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 150_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §110: the notification tails; the spec adds a site of its own whose purchasing
      // settings (threshold, auto-PO) no other spec shares, so it runs on the demo plant (the pilot
      // server) like `storerooms`, never on the smoke server.
      name: "notification-tails",
      testMatch: "**/notification-tails.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 240_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §116: outgoing webhooks; the spec adds a site of its own (the webhooks of the run
      // watch that site only) and a receiver of its own on an ephemeral port, so it runs on the
      // demo plant (the pilot server) like `notification-tails`, never on the smoke server.
      name: "webhooks",
      testMatch: "**/webhooks.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 300_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §118: custom roles. The spec makes a role and gives it to people of its own, and
      // makes a tablet a station of the site; the pilot server (the demo plant), like `storerooms`,
      // never the smoke server. Serial: the station test changes the server's device list.
      name: "custom-roles",
      testMatch: "**/custom-roles.spec.ts",
      dependencies: ["pilot-setup"],
      fullyParallel: false,
      workers: 1,
      timeout: 240_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §119: automations. The spec adds a site of its own (its rules are site rules, so
      // no event of another spec reaches them) and makes rules, a stop and requests there; the
      // pilot server (the demo plant), like `webhooks`, never the smoke server.
      name: "automations",
      testMatch: "**/automations.spec.ts",
      dependencies: ["pilot-setup"],
      timeout: 300_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
    {
      // Contracts §34: each scenario builds its own people and data, so two run at once; the
      // browser steps wait on real sync rounds, hence the longer default timeout.
      name: "pilot",
      testMatch: "**/pilot/p*.spec.ts",
      dependencies: ["pilot-setup"],
      fullyParallel: true,
      workers: 2,
      timeout: 120_000,
      use: { ...devices["Desktop Chrome"], baseURL: PILOT_URL },
    },
  ],
  webServer: preview
    ? {
        command: `bun run --cwd ../apps/web preview --host 127.0.0.1 --port ${PREVIEW_PORT} --strictPort`,
        url: `http://127.0.0.1:${PREVIEW_PORT}/`,
        reuseExistingServer: false,
        timeout: 60_000,
      }
    : [
        serverOn(PORT, { LKUP_FIRST_INVITE: SMOKE_INVITE }),
        ...(externalSyncServer ? [] : [serverOn(SYNC_PORT, { LKUP_FIRST_INVITE: FIRST_INVITE })]),
        // Contracts §33/§34: the pilot server carries the demo plant; every scenario still brings
        // its own data. Scenario 5's server has none: the demo's overdue sweep (30 s after start)
        // and PM runs commit notifications on their own clock, between the numbered operations
        // whose loss and return the scenario counts.
        serverOn(PILOT_PORT, { LKUP_FIRST_INVITE: PILOT_INVITE, LKUP_DEMO: "1" }),
        serverOn(RESTORE_PORT, { LKUP_FIRST_INVITE: RESTORE_INVITE }),
        serverOn(FRESH_PORT, { LKUP_FIRST_INVITE: FRESH_INVITE, LKUP_NEW_ORG_MODULES: "core" }),
        serverOn(ER_PORT, { LKUP_FIRST_INVITE: ER_INVITE }),
        // Contracts §121.16: the second factor's own server; `localhost` is a name of its certificate.
        serverOn(SF_PORT, { LKUP_FIRST_INVITE: SF_INVITE, LKUP_EXTRA_SANS: "localhost" }),
        // Contracts §120: the single sign-on server; its provider is the spec's fake IdP.
        serverOn(SSO_PORT, { LKUP_FIRST_INVITE: SSO_INVITE }),
      ],
});
