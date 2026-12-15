// Browser side of the sync stand: a context per person on the stand's server, signed in through
// the real `/sign-in` page with the app's test hooks enabled (`window.__lkup`, see
// apps/web/src/sync/test-hooks.tsx), and typed wrappers around `page.evaluate` for the hook —
// phase 1 has no work order form, so the browser scenarios queue their changes through it.

import type { AttentionItem, EntityState, LocalWrite, Op } from "@lkup/sync";
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  expect,
  type Page,
} from "@playwright/test";
import { signInWith } from "../helpers.ts";
import { SYNC_URL } from "./env.ts";

/** The subset of `LkUpTestHooks` (apps/web) the scenarios use. */
interface Hooks {
  ready: boolean;
  signedIn: boolean;
  personId: string | null;
  state: {
    pending: number;
    lastSyncAt: number | null;
    lastError: string | null;
    /** The last push answer (§34): how many were refused before the log, and why. */
    lastPush: { sent: number; accepted: number; unlogged: Record<string, number> } | null;
  };
  /** The database behind the node: `memory` after an OPFS failure (§34). */
  storage: { backend: string; persistent: boolean; fallbackReason: string | null } | null;
  node: {
    activeActor: string | null;
    pendingOps(): Op[];
    attention(): AttentionItem[];
    get(entity: string, entityId: string): EntityState | undefined;
    sealedOutboxes(): Array<{ actor_id: string; pending: number }>;
  } | null;
  write(input: LocalWrite): Promise<Op>;
  syncNow(): Promise<unknown>;
  replicaKeys(): string[];
}

type HookWindow = Window & { __lkup?: Hooks };

export interface BrowserPerson {
  context: BrowserContext;
  page: Page;
}

export interface OpenBrowserOptions {
  /** The server the profile belongs to; the stand's by default (the pilot has its own). */
  baseURL?: string;
  /** More context options, e.g. a phone's viewport. */
  context?: BrowserContextOptions;
}

/** A fresh browser profile (own OPFS, own node key) on the stand's server, hooks enabled. */
export async function openBrowser(
  browser: Browser,
  opts: OpenBrowserOptions = {},
): Promise<BrowserPerson> {
  const context = await browser.newContext({
    ...opts.context,
    baseURL: opts.baseURL ?? SYNC_URL,
    ignoreHTTPSErrors: true,
  });
  await context.addInitScript(() => {
    localStorage.setItem("lkup.test_hooks", "1");
  });
  const page = await context.newPage();
  return { context, page };
}

/** `openBrowser` + sign-in with `invite`. */
export async function openBrowserAs(
  browser: Browser,
  invite: string,
  opts: OpenBrowserOptions = {},
): Promise<BrowserPerson> {
  const person = await openBrowser(browser, opts);
  await signInWith(person.page, invite);
  return person;
}

/** The hook of the page, typed; every call is one `page.evaluate` of a self-contained function. */
export function hooks(page: Page) {
  const missing = "window.__lkup is not installed (lkup.test_hooks unset?)";
  return {
    write: (input: LocalWrite) =>
      page.evaluate(
        ({ input, missing }) => {
          const hook = (window as HookWindow).__lkup;
          if (!hook) throw new Error(missing);
          return hook.write(input);
        },
        { input, missing },
      ),
    syncNow: () =>
      page.evaluate(async (missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        await hook.syncNow();
      }, missing),
    /** `entity/id` of every record in the replica. */
    replicaKeys: () =>
      page.evaluate((missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        return hook.replicaKeys();
      }, missing),
    personId: () =>
      page.evaluate((missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        return hook.personId;
      }, missing),
    activeActor: () =>
      page.evaluate((missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        return hook.node?.activeActor ?? null;
      }, missing),
    pending: () =>
      page.evaluate((missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        return hook.node?.pendingOps() ?? [];
      }, missing),
    attention: () =>
      page.evaluate((missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        return hook.node?.attention() ?? [];
      }, missing),
    sealed: () =>
      page.evaluate((missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        return hook.node?.sealedOutboxes() ?? [];
      }, missing),
    get: (entity: string, entityId: string) =>
      page.evaluate(
        ({ entity, entityId, missing }) => {
          const hook = (window as HookWindow).__lkup;
          if (!hook) throw new Error(missing);
          return hook.node?.get(entity, entityId) ?? null;
        },
        { entity, entityId, missing },
      ),
    state: () =>
      page.evaluate((missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        return hook.state;
      }, missing),
    storage: () =>
      page.evaluate((missing) => {
        const hook = (window as HookWindow).__lkup;
        if (!hook) throw new Error(missing);
        return hook.storage;
      }, missing),
  };
}

/** Waits until the page's replica shows the record (the loop bootstrapped or pulled it). */
export async function waitForRecord(page: Page, entity: string, entityId: string): Promise<void> {
  await expect
    .poll(async () => (await hooks(page).get(entity, entityId)) !== null, {
      timeout: 15_000,
      message: `${entity}/${entityId} never reached the browser's replica`,
    })
    .toBe(true);
}

/** Waits until the page's outbox is empty (the server confirmed everything). */
export async function waitForConfirmed(page: Page): Promise<void> {
  const h = hooks(page);
  await expect
    .poll(async () => (await h.pending()).length, {
      timeout: 15_000,
      message: `the browser's outbox never emptied: ${await diagnostics(page)}`,
    })
    .toBe(0);
}

/**
 * State (with the last push answer, §34), storage backend, outbox and Needs attention of the
 * page, for failure messages.
 */
export async function diagnostics(page: Page): Promise<string> {
  const h = hooks(page);
  return JSON.stringify({
    state: await h.state(),
    storage: await h.storage(),
    pending: (await h.pending()).map((o) => `${o.entity}/${o.entity_id} ${o.kind}`),
    attention: (await h.attention()).map((i) => i.reason),
  });
}

/** In-app navigation (no document reload, so it works offline). */
export async function goToSyncPage(page: Page): Promise<void> {
  await page
    .getByRole("navigation", { name: "More options" })
    .getByRole("link", { name: "Sync", exact: true })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sync");
}

export const unsyncedBadge = (page: Page) => page.getByTestId("unsynced-badge");
/** Needs attention on `/sync`: the section with its cards (contracts §60.3) or its empty line. */
export const attentionSection = (page: Page) =>
  page.getByRole("region", { name: "Needs attention" });
/** The cards of Needs attention, one per refused change. */
export const attentionCards = (page: Page) => attentionSection(page).getByTestId("attention-card");

/**
 * What a scan does on a phone (contracts §186.4): the code into the field of the Scan page — the
 * tab bar's Scan — and Open. Below 900 px `/assets` no longer draws the field. Where the browser has a
 * barcode detector the camera dialog opens by itself; it is closed first.
 */
export async function scanByCode(page: Page, code: string): Promise<void> {
  await page.goto("/scan");
  const detector = await page.evaluate(
    () => "BarcodeDetector" in window && typeof navigator.mediaDevices?.getUserMedia === "function",
  );
  if (detector) {
    const camera = page.getByTestId("asset-scan-camera");
    await expect(camera).toBeVisible();
    await camera.getByRole("button", { name: "Cancel" }).click();
  }
  await page.getByLabel("Asset code").fill(code);
  await page.getByRole("button", { name: "Open", exact: true }).click();
}
