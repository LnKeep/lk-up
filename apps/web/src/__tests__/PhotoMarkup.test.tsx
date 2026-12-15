// Photo markup (contracts §83): the save is one `writeMany` holding two writes — the blob queue
// entry and the `attachment_link { kind: photo, source_sha }` — offline as online, accepted by
// the authority; the work order shows the marked-up copy with its chip beside the original, the
// viewer switches to the original, and Mark up is offered only to whoever may add a photo.

import { sha256Hex, testkit } from "@lkup/sync";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { attachMarkup, useAttach } from "../lib/blobs.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createRig, type Rig, seedWorkOrder } from "./sync-rig.tsx";

const SLOW_MS = 20_000;
configure({ asyncUtilTimeout: 5_000 });

function jpeg(n: number, seed: number): Blob {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return new Blob([bytes], { type: "image/jpeg" });
}

async function shaOf(b: Blob): Promise<string> {
  return sha256Hex(new Uint8Array(await b.arrayBuffer()));
}

/** A photo link written by the stand's admin and pulled into the rig. */
async function seedPhoto(
  rig: Rig,
  workOrderId: string,
  sha: string,
  source: string | null = null,
): Promise<void> {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("attachment_link", system.newId(), "append", {
      blob_sha: sha,
      entity: "work_order",
      entity_id: workOrderId,
      kind: "photo",
      ...(source ? { source_sha: source } : {}),
      by: system.actor.actor_id,
      at: rig.clock.now(),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

function renderPage(rig: Rig, id: string) {
  return render(
    <rig.App path={`/work-orders/${id}`}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

describe("photo markup (contracts §83)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it(
    "the save: one writeMany with the link naming the original and the bytes beside it, offline; the authority accepts it",
    async () => {
      const rig = await createRig(830, "technician");
      const wo = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      rig.flags.offline = true;
      const api: { sync?: SyncContextValue; attach?: ReturnType<typeof useAttach> } = {};
      function Probe() {
        api.sync = useSync();
        api.attach = useAttach();
        return null;
      }
      render(
        <rig.App>
          <Probe />
        </rig.App>,
      );
      await waitFor(() => expect(api.sync?.signedIn).toBe(true));
      const sync = api.sync as SyncContextValue;
      const original = await (api.attach as ReturnType<typeof useAttach>)({
        entity: "work_order",
        entity_id: wo,
        kind: "photo",
        file: jpeg(2000, 1),
      });

      const marked = jpeg(2500, 2);
      const calls: Array<{ writes: number; blobs: number }> = [];
      const writeMany: typeof sync.writeMany = (inputs, opts) => {
        calls.push({ writes: inputs.length, blobs: opts?.blobs?.length ?? 0 });
        return sync.writeMany(inputs, opts);
      };
      const res = await attachMarkup(writeMany, {
        entity: "work_order",
        entity_id: wo,
        source_sha: original.sha,
        file: marked,
      });
      expect(calls).toEqual([{ writes: 1, blobs: 1 }]);
      expect(res.sha).toBe(await shaOf(marked));
      expect(res.ops.map((o) => o.payload)).toEqual([
        expect.objectContaining({
          blob_sha: res.sha,
          entity: "work_order",
          entity_id: wo,
          kind: "photo",
          source_sha: original.sha,
        }),
      ]);
      // both photos wait on the device, the original untouched
      expect((await rig.db.pendingBlobs()).map((b) => b.sha).sort()).toEqual(
        [original.sha, res.sha].sort(),
      );
      // the copy of the original's own bytes is no copy
      await expect(
        attachMarkup(sync.writeMany, {
          entity: "work_order",
          entity_id: wo,
          source_sha: original.sha,
          file: jpeg(2000, 1),
        }),
      ).rejects.toThrow("own bytes");

      rig.flags.offline = false;
      await sync.syncNow();
      await sync.uploadBlobs();
      const links = [...rig.authority.store.scan("attachment_link")]
        .filter((s) => s.cls === "row" && s.fields.entity_id === wo)
        .map((s) => [s.fields.blob_sha, s.fields.source_sha ?? null]);
      expect(links).toEqual([
        [original.sha, null],
        [res.sha, original.sha],
      ]);
      expect(rig.transport.blobs.has(res.sha)).toBe(true);
      expect(rig.transport.blobs.has(original.sha)).toBe(true);
    },
    SLOW_MS,
  );

  it(
    "the work order shows the copy with its chip, the original after it; the viewer switches to the original; Mark up for the technician",
    async () => {
      const rig = await createRig(831, "technician");
      const wo = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const original = "a".repeat(64);
      const copy = "b".repeat(64);
      await seedPhoto(rig, wo, original);
      await seedPhoto(rig, wo, copy, original);
      renderPage(rig, wo);
      const timeline = await screen.findByTestId("wo-timeline");
      await waitFor(() => expect(within(timeline).getAllByRole("listitem")).toHaveLength(2));
      const [first, second] = within(timeline).getAllByRole("listitem") as [
        HTMLElement,
        HTMLElement,
      ];
      // the original's own entry: one photo, no chip
      expect(within(first).getByRole("img", { name: "Photo" })).toBeTruthy();
      expect(within(first).queryByTestId("photo-chip")).toBeNull();
      // the copy's entry: the copy first with «Marked up», then the original
      const imgs = within(second).getAllByRole("img") as HTMLImageElement[];
      expect(imgs.map((i) => i.alt)).toEqual(["Marked-up photo", "Original photo"]);
      expect(imgs[0]?.src).toContain(`/blobs/${copy}`);
      expect(imgs[1]?.src).toContain(`/blobs/${original}`);
      expect(within(second).getByTestId("photo-chip").textContent).toBe("Marked up");
      expect(within(second).getByText("Original")).toBeTruthy();

      fireEvent.click(imgs[0] as HTMLElement);
      const viewer = await screen.findByTestId("photo-viewer");
      expect(within(viewer).getByTestId("photo-viewer-img").dataset.sha).toBe(copy);
      expect(within(viewer).getByRole("button", { name: "Mark up" })).toBeTruthy();
      fireEvent.click(within(viewer).getByRole("button", { name: "Show original" }));
      expect(within(viewer).getByTestId("photo-viewer-img").dataset.sha).toBe(original);
      expect(within(viewer).getByRole("heading").textContent).toBe("Original photo");
      fireEvent.click(within(viewer).getByRole("button", { name: "Show marked up" }));
      expect(within(viewer).getByTestId("photo-viewer-img").dataset.sha).toBe(copy);

      // Mark up opens the editor; Cancel writes nothing and comes back to the viewer
      const before = (await rig.db.outbox()).length;
      fireEvent.click(within(viewer).getByRole("button", { name: "Mark up" }));
      const editor = await screen.findByTestId("photo-markup");
      expect(within(editor).getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(
        true,
      );
      expect(
        within(editor).getByRole("button", { name: "Arrow" }).getAttribute("aria-pressed"),
      ).toBe("true");
      fireEvent.click(within(editor).getByRole("button", { name: "Text" }));
      expect(within(editor).getByLabelText("Label text")).toBeTruthy();
      fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByTestId("photo-markup")).toBeNull());
      expect(await screen.findByTestId("photo-viewer")).toBeTruthy();
      expect((await rig.db.outbox()).length).toBe(before);
    },
    SLOW_MS,
  );

  it(
    "a viewer sees the photos and Show original, never Mark up",
    async () => {
      const rig = await createRig(832, "viewer");
      const wo = await seedWorkOrder(rig);
      const original = "c".repeat(64);
      await seedPhoto(rig, wo, original);
      await seedPhoto(rig, wo, "d".repeat(64), original);
      renderPage(rig, wo);
      const timeline = await screen.findByTestId("wo-timeline");
      await waitFor(() => expect(within(timeline).getAllByRole("img")).toHaveLength(3));
      fireEvent.click(
        within(timeline).getAllByRole("img", { name: "Marked-up photo" })[0] as HTMLElement,
      );
      const viewer = await screen.findByTestId("photo-viewer");
      expect(within(viewer).queryByRole("button", { name: "Mark up" })).toBeNull();
      expect(within(viewer).getByRole("button", { name: "Show original" })).toBeTruthy();
    },
    SLOW_MS,
  );
});
