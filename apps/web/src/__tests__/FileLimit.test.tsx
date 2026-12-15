// Contracts §74 on screen: Settings → Organization → Largest file (an admin writes
// `settings.max_file_mb` and keeps the other keys; a manager only sees it); the queue refuses a
// file over the org's limit with the number before anything is written; a pin that does not fit
// this device's «Keep offline up to» is refused with nothing written; `/sync` and the Documents
// page say «Offline documents: <used> of <cap>»; «Typical: … — average of N similar (…)» on the
// new work order form and the card, written only when Use is pressed.

import { maxFileBytes } from "@lkup/schema";
import { type Op, testkit } from "@lkup/sync";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { BlobTooLargeError, useAttach } from "../lib/blobs.ts";
import {
  type DocCache,
  type DocCacheEntry,
  memoryDocCache,
  PIN_CAP_KEY,
  setDocCache,
} from "../lib/doc-cache.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DocumentDetailPage } from "../pages/DocumentDetailPage.tsx";
import { DocumentNewPage } from "../pages/DocumentNewPage.tsx";
import { DocumentsPage } from "../pages/DocumentsPage.tsx";
import { SyncPage } from "../pages/SyncPage.tsx";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW_MS = 30_000;
const SLOW = { timeout: 10_000 };
configure({ asyncUtilTimeout: 8_000 });
const MB = 1024 * 1024;

function orgOf(rig: { authority: Rig["authority"] }) {
  const org = [...rig.authority.store.scan("org")][0];
  if (!org) throw new Error("the stand has no org");
  return org;
}

async function seed(rig: Rig, ops: (system: testkit.TestNode) => Promise<Op[]>): Promise<void> {
  await pushAccepted(rig.authority, rig.stand.system, await ops(rig.stand.system));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** The system admin writes `org.settings` (the setting an admin saved on another device). */
async function setSettings(rig: Rig, settings: Record<string, unknown>): Promise<void> {
  await seed(rig, async (s) => [await s.op("org", orgOf(rig).entity_id, "update", { settings })]);
}

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/documents" element={<DocumentsPage />} />
        <Route path="/documents/new" element={<DocumentNewPage />} />
        <Route path="/documents/:id" element={<DocumentDetailPage />} />
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/sync" element={<SyncPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A cache whose pinned files already take `pinned` bytes (no real bytes held). */
function fullCache(pinned: number): DocCache {
  const inner = memoryDocCache();
  const extra: DocCacheEntry = { sha: "f".repeat(64), size: pinned, reason: "pinned", used_at: 1 };
  return { ...inner, entries: async () => [extra, ...(await inner.entries())] };
}

beforeEach(async () => {
  await activateLocale("en");
  setDocCache(memoryDocCache());
  localStorage.removeItem(PIN_CAP_KEY);
});
afterEach(() => {
  clearSessionToken();
  setDocCache(null);
  localStorage.removeItem(PIN_CAP_KEY);
});

describe("the file limit (contracts §74.1)", () => {
  it(
    "Settings → Organization: the admin sets Largest file, the other keys stay; the default drops the key",
    async () => {
      const rig = await createAdminRig(741);
      const org = orgOf(rig);
      await rig.node.localWrite({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: { anonymous_reports: false } },
      });
      await rig.loop.syncNow();
      rig.clock.advance(1000);
      render(
        <rig.App
          path="/settings/organization"
          routes={<Route path="/settings/organization" element={<OrganizationPage />} />}
        />,
      );
      const form = await screen.findByTestId("file-limit-setting", {}, SLOW);
      expect(form.textContent).toContain(
        "Photos are reduced on the phone before upload; this limits documents and other files.",
      );
      const input = within(form).getByLabelText("Largest file") as HTMLInputElement;
      expect(input.value).toBe("25");
      fireEvent.change(input, { target: { value: "500" } });
      fireEvent.click(within(form).getByTestId("file-limit-save"));
      expect(
        await within(form).findByText("Enter a whole number of MB from 1 to 200."),
      ).toBeTruthy();
      fireEvent.change(input, { target: { value: "100" } });
      fireEvent.click(within(form).getByTestId("file-limit-save"));
      window.dispatchEvent(new Event("online"));
      await waitFor(
        () =>
          expect(rig.authority.store.get("org", org.entity_id)?.fields.settings).toEqual({
            anonymous_reports: false,
            max_file_mb: 100,
          }),
        SLOW,
      );
      await waitFor(() => expect(input.value).toBe("100"));
      fireEvent.change(input, { target: { value: "25" } });
      fireEvent.click(within(form).getByTestId("file-limit-save"));
      window.dispatchEvent(new Event("online"));
      await waitFor(
        () =>
          expect(rig.authority.store.get("org", org.entity_id)?.fields.settings).toEqual({
            anonymous_reports: false,
          }),
        SLOW,
      );
    },
    SLOW_MS,
  );

  it(
    "a manager sees the limit but cannot change it",
    async () => {
      const rig = await createAdminRig(742, { role: "manager" });
      render(
        <rig.App
          path="/settings/organization"
          routes={<Route path="/settings/organization" element={<OrganizationPage />} />}
        />,
      );
      const form = await screen.findByTestId("file-limit-setting", {}, SLOW);
      expect((within(form).getByLabelText("Largest file") as HTMLInputElement).disabled).toBe(true);
      expect(within(form).queryByTestId("file-limit-save")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "an org limit of 1 MB: a 2 MB file is refused with the number before anything is queued; 0.5 MB is queued",
    async () => {
      const rig = await createRig(743, "technician");
      await setSettings(rig, { max_file_mb: 1 });
      const wo = await seedWorkOrder(rig);
      const api: {
        current: { sync: SyncContextValue; attach: ReturnType<typeof useAttach> } | null;
      } = { current: null };
      function Probe() {
        api.current = { sync: useSync(), attach: useAttach() };
        return null;
      }
      render(
        <rig.App>
          <Probe />
        </rig.App>,
      );
      await waitFor(() => expect(api.current?.sync.signedIn).toBe(true));
      const big = new Blob([new Uint8Array(2 * MB)], { type: "application/pdf" });
      const refused = await api.current
        ?.attach({
          entity: "work_order",
          entity_id: wo,
          kind: "document",
          file: big,
        })
        .catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(BlobTooLargeError);
      expect((refused as BlobTooLargeError).maxMb).toBe(1);
      expect((refused as BlobTooLargeError).maxBytes).toBe(maxFileBytes({ max_file_mb: 1 }));
      expect(await rig.appPending()).toEqual([]);
      expect(await rig.db.pendingBlobs()).toEqual([]);
      const small = new Blob([new Uint8Array(MB / 2)], { type: "application/pdf" });
      await api.current?.attach({
        entity: "work_order",
        entity_id: wo,
        kind: "document",
        file: small,
      });
      expect(await rig.db.pendingBlobs()).toHaveLength(1);
    },
    SLOW_MS,
  );

  it(
    "Add document says the org's limit and refuses a bigger file with it, nothing written",
    async () => {
      const rig = await createRig(744, "technician");
      await setSettings(rig, { max_file_mb: 1 });
      renderAt(rig, "/documents/new");
      const form = await screen.findByRole("form", { name: "Document" }, SLOW);
      expect(form.textContent).toContain("Up to 1 MB. PDFs open in the app; other files download.");
      fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Big manual" } });
      const file = new File([new Uint8Array(2 * MB)], "big.pdf", { type: "application/pdf" });
      fireEvent.change(within(form).getByTestId("doc-file"), { target: { files: [file] } });
      fireEvent.click(within(form).getByRole("button", { name: "Add document" }));
      expect(await within(form).findByText("The file is larger than 1 MB.")).toBeTruthy();
      expect(await rig.db.outbox()).toEqual([]);
    },
    SLOW_MS,
  );
});

describe("the pin cap (contracts §74.2)", () => {
  async function seedLinkedDocument(rig: Rig, size: number) {
    const s = rig.stand.system;
    const asset = s.newId();
    const doc = s.newId();
    const revision = s.newId();
    const link = s.newId();
    await seed(rig, async () => [
      await s.op("asset", asset, "create", { site_id: SITE_1, name: "Press 7", code: "A-0007" }),
      await s.op("document", doc, "create", {
        site_id: SITE_1,
        title: "Press manual",
        kind: "manual",
      }),
      await s.op("document_revision", revision, "append", {
        document_id: doc,
        blob_sha: "a".repeat(64),
        file_name: "press.pdf",
        mime: "application/pdf",
        size,
        label: "Rev A",
      }),
      await s.op("document", doc, "update", { current_revision_id: revision }),
      await s.op("document_link", link, "create", {
        site_id: SITE_1,
        document_id: doc,
        entity: "asset",
        entity_id: asset,
        pinned: false,
      }),
    ]);
    return { doc, link };
  }

  it(
    "a pin over the device's cap is refused with the numbers and nothing is written; a raised cap lets it through",
    async () => {
      const rig = await createRig(745, "technician");
      const { doc, link } = await seedLinkedDocument(rig, 20_000_000);
      setDocCache(fullCache(490_000_000));
      renderAt(rig, `/documents/${doc}`);
      const pin = await screen.findByRole("button", { name: "Pin" }, SLOW);
      fireEvent.click(pin);
      expect(
        await screen.findByText(
          "Not enough room for offline documents: 490 MB of 500 MB. Unpin something or raise the limit.",
        ),
      ).toBeTruthy();
      expect(await rig.db.outbox()).toEqual([]);

      localStorage.setItem(PIN_CAP_KEY, "1000000000");
      fireEvent.click(screen.getByRole("button", { name: "Pin" }));
      window.dispatchEvent(new Event("online"));
      await waitFor(
        () => expect(rig.authority.store.get("document_link", link)?.fields.pinned).toBe(true),
        SLOW,
      );
    },
    SLOW_MS,
  );

  it(
    "/sync and the Documents page say Offline documents: used of cap; Keep offline up to is kept on the device",
    async () => {
      const rig = await createRig(746, "technician");
      await seedLinkedDocument(rig, 1000);
      setDocCache(fullCache(120_000_000));
      const view = renderAt(rig, "/sync");
      const line = await screen.findByTestId("doc-cache-line", {}, SLOW);
      await waitFor(() =>
        expect(line.textContent).toContain("Offline documents: 120 MB of 500 MB"),
      );
      view.unmount();

      renderAt(rig, "/documents");
      const box = await screen.findByTestId("offline-room", {}, SLOW);
      await waitFor(() => expect(box.textContent).toContain("Offline documents: 120 MB of 500 MB"));
      const select = within(box).getByLabelText("Keep offline up to") as HTMLSelectElement;
      expect([...select.options].map((o) => o.textContent)).toEqual([
        "250 MB",
        "500 MB",
        "1 GB",
        "2 GB",
        "No limit",
      ]);
      fireEvent.change(select, { target: { value: "none" } });
      expect(localStorage.getItem(PIN_CAP_KEY)).toBe("none");
      await waitFor(() =>
        expect(box.textContent).toContain("Offline documents: 120 MB of no limit"),
      );
      fireEvent.change(select, { target: { value: "2000000000" } });
      await waitFor(() => expect(box.textContent).toContain("Offline documents: 120 MB of 2 GB"));
      expect(await rig.db.outbox()).toEqual([]);
    },
    SLOW_MS,
  );
});

describe("Typical: the estimate from similar work orders (contracts §74.3)", () => {
  /** An asset with three done corrective work orders that took 1:00, 1:30 and 2:00. */
  async function seedHistory(rig: Rig): Promise<string> {
    const s = rig.stand.system;
    const asset = s.newId();
    const person = s.newId();
    await seed(rig, async () => [
      await s.op("asset", asset, "create", { site_id: SITE_1, name: "Press 7", code: "A-0007" }),
      await s.op("person", person, "create", { name: "Tom Tech" }),
      await s.op("membership", s.newId(), "create", {
        person_id: person,
        site_id: SITE_1,
        role: "technician",
      }),
    ]);
    for (const minutes of [60, 90, 120]) {
      const wo = await seedWorkOrder(rig, { asset_id: asset, type: "corrective", status: "done" });
      await seed(rig, async () => [
        await s.op("labor_entry", s.newId(), "append", {
          site_id: SITE_1,
          work_order_id: wo,
          person_id: person,
          minutes,
          rate_at: null,
          worked_on: rig.clock.now(),
        }),
      ]);
    }
    return asset;
  }

  it(
    "the new work order form offers Typical; Use fills the field, nothing is written",
    async () => {
      const rig = await createRig(747, "technician");
      const asset = await seedHistory(rig);
      renderAt(rig, `/work-orders/new?asset=${asset}`);
      const hint = await screen.findByTestId("estimate-typical", {}, SLOW);
      expect(hint.textContent).toContain(
        "Typical: 1:30 — average of 3 similar (same asset and type)",
      );
      fireEvent.click(within(hint).getByTestId("estimate-typical-use"));
      await waitFor(() =>
        expect((screen.getByTestId("estimate-input") as HTMLInputElement).value).toBe("1:30"),
      );
      expect(screen.queryByTestId("estimate-typical")).toBeNull();
      expect(await rig.db.outbox()).toEqual([]);
    },
    SLOW_MS,
  );

  it(
    "the card of an open work order without an estimate offers Typical; Use writes the estimate",
    async () => {
      const rig = await createRig(748, "technician");
      const asset = await seedHistory(rig);
      const wo = await seedWorkOrder(rig, { asset_id: asset, type: "corrective", title: "Jam" });
      const other = await seedWorkOrder(rig, { asset_id: asset, type: "preventive", title: "PM" });
      const view = renderAt(rig, `/work-orders/${other}`);
      expect(await screen.findByText("PM", {}, SLOW)).toBeTruthy();
      // another type: no tier has three (category unknown), so nothing is offered
      expect(screen.queryByTestId("estimate-typical")).toBeNull();
      view.unmount();

      renderAt(rig, `/work-orders/${wo}`);
      const hint = await screen.findByTestId("estimate-typical", {}, SLOW);
      expect(hint.textContent).toContain(
        "Typical: 1:30 — average of 3 similar (same asset and type)",
      );
      expect(await rig.db.outbox()).toEqual([]);
      fireEvent.click(within(hint).getByTestId("estimate-typical-use"));
      window.dispatchEvent(new Event("online"));
      await waitFor(
        () => expect(rig.authority.store.get("work_order", wo)?.fields.estimate_min).toBe(90),
        SLOW,
      );
      await waitFor(() => expect(screen.getByTestId("wo-estimate").textContent).toContain("1:30"));
    },
    SLOW_MS,
  );
});
