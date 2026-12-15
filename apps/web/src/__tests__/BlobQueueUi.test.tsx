// The blob queue on screen (contracts §23): "Photos waiting: N" on the `/sync` board, and the
// sign-out dialog that counts queued photos with the unsynced changes (Sync now uploads them,
// Keep for later keeps them sealed with the person's queue, Discard deletes them).

import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { type AttachResult, useAttach } from "../lib/blobs.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { SyncPage } from "../pages/SyncPage.tsx";
import { SignOutAction } from "../shell/SignOutAction.tsx";
import { UnsyncedBadge } from "../shell/UnsyncedBadge.tsx";
import { SyncError } from "../sync/transport.ts";
import { createRig, createWorkOrder, type Rig } from "./sync-rig.tsx";

/** Rendered multi-step flows: generous under a loaded machine (the defaults are 5 s / 1 s). */
const SLOW_MS = 20_000;
configure({ asyncUtilTimeout: 5_000 });

/** The top rail's badge and Sign out (the badge is a link of its own, phone test 0.13.0). */
function Rail() {
  return (
    <>
      <UnsyncedBadge />
      <SignOutAction />
    </>
  );
}

/** Renders `children` in the app with a button that attaches one photo to `wo`. */
function renderWithAttach(rig: Rig, wo: string, children: React.ReactNode, path = "/") {
  const done: AttachResult[] = [];
  function AttachButton() {
    const attach = useAttach();
    return (
      <button
        type="button"
        onClick={() =>
          void attach({
            entity: "work_order",
            entity_id: wo,
            kind: "photo",
            file: new Blob([new Uint8Array([1, 2, 3, done.length])], { type: "image/jpeg" }),
          }).then((r) => done.push(r))
        }
      >
        attach-photo
      </button>
    );
  }
  render(
    <rig.App path={path}>
      <AttachButton />
      {children}
    </rig.App>,
  );
  return {
    done,
    async attach(): Promise<AttachResult> {
      const before = done.length;
      fireEvent.click(await screen.findByRole("button", { name: "attach-photo" }));
      await waitFor(() => expect(done.length).toBe(before + 1));
      return done[before] as AttachResult;
    },
  };
}

/** Every upload fails with `503 busy` until `restore()`. */
function failUploads(rig: Rig): { restore(): void } {
  const original = rig.transport.putBlob.bind(rig.transport);
  rig.transport.putBlob = async () => {
    throw new SyncError(503, "busy");
  };
  return {
    restore() {
      rig.transport.putBlob = original;
    },
  };
}

describe("blob queue on screen", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it(
    "/sync shows Photos waiting: N, the upload error, and Sync now retries at once",
    async () => {
      const rig = await createRig(50);
      const wo = await createWorkOrder(rig);
      rig.flags.offline = true;
      const ui = renderWithAttach(rig, wo, <SyncPage />, "/sync");
      const board = await screen.findByTestId("sync-status");
      expect(within(board).getByText("Photos waiting")).toBeTruthy();
      expect(screen.getByTestId("photos-waiting").textContent).toBe("0");
      expect(board.textContent).toContain("Nothing to upload");

      await ui.attach();
      await waitFor(() => expect(screen.getByTestId("photos-waiting").textContent).toBe("1"));
      expect(board.textContent).toContain("1 photo to upload");

      // online, but the server refuses the bytes: the op goes, the photo waits with its error
      rig.flags.offline = false;
      const failing = failUploads(rig);
      fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
      await waitFor(() => expect(board.textContent).toContain("busy"));
      expect(screen.getByTestId("photos-waiting").textContent).toBe("1");
      expect(rig.transport.blobs.size).toBe(0);

      // Sync now does not wait out the back-off
      failing.restore();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Sync now" }).hasAttribute("disabled")).toBe(
          false,
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
      await waitFor(() => expect(screen.getByTestId("photos-waiting").textContent).toBe("0"));
      expect(rig.transport.blobs.size).toBe(1);
      expect(board.textContent).toContain("Nothing to upload");
    },
    SLOW_MS,
  );

  it(
    "sign-out: photos count with the changes; Discard deletes them with the queue",
    async () => {
      const rig = await createRig(51);
      const wo = await createWorkOrder(rig);
      rig.flags.offline = true;
      const ui = renderWithAttach(rig, wo, <Rail />);
      await ui.attach();
      // contracts §32: the badge counts the change and its photo, and says which is which
      const badge = await screen.findByTestId("unsynced-badge");
      await waitFor(() => expect(badge.textContent).toBe("2 unsynced"));
      expect(badge.getAttribute("title")).toBe("1 change, 1 photo");
      expect(badge.getAttribute("aria-label")).toBe("1 change, 1 photo waiting to sync");
      fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
      const dialog = await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
      expect(within(dialog).getByTestId("signout-photos").textContent).toBe("Photos waiting: 1");
      fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
      // the confirmation still names the photo that goes with the change
      expect(within(dialog).getByTestId("signout-photos").textContent).toBe("Photos waiting: 1");
      fireEvent.click(within(dialog).getByRole("button", { name: "Discard 1 change" }));
      expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
      expect(await rig.db.pendingBlobs()).toEqual([]);
      expect((await rig.db.outbox()).filter((r) => r.status === "pending")).toEqual([]);
    },
    SLOW_MS,
  );

  it(
    "sign-out with only photos waiting: the dialog still opens; Keep for later seals them",
    async () => {
      const rig = await createRig(52);
      const wo = await createWorkOrder(rig);
      const failing = failUploads(rig);
      const ui = renderWithAttach(rig, wo, <Rail />);
      const { sha } = await ui.attach();
      // the op is confirmed, the bytes are refused: nothing unsynced but the photo
      await waitFor(async () =>
        expect((await rig.db.outbox()).filter((r) => r.status === "pending")).toEqual([]),
      );
      await waitFor(async () => expect((await rig.db.pendingBlobs())[0]?.attempts).toBe(1));
      // the photo alone still shows on the badge (contracts §32)
      const badge = await screen.findByTestId("unsynced-badge");
      await waitFor(() => expect(badge.textContent).toBe("1 unsynced"));
      expect(badge.getAttribute("title")).toBe("1 photo");
      expect(badge.getAttribute("aria-label")).toBe("1 photo waiting to sync");
      fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
      const dialog = await screen.findByRole("dialog", {
        name: "You have 1 photo waiting to upload",
      });
      expect(within(dialog).queryByTestId("signout-photos")).toBeNull();
      // Sync now: the upload fails again, so the dialog stays with a reason
      fireEvent.click(within(dialog).getByRole("button", { name: "Sync now" }));
      expect((await within(dialog).findByRole("alert")).textContent).toContain(
        "Some photos could not be uploaded",
      );
      fireEvent.click(within(dialog).getByRole("button", { name: "Keep for later" }));
      expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
      expect((await rig.db.pendingBlobs()).map((b) => [b.actor_id, b.sha])).toEqual([
        [rig.person.actor_id, sha],
      ]);
      expect(await rig.db.meta(`sealed:${rig.person.actor_id}`)).toBe("1");
      failing.restore();
    },
    SLOW_MS,
  );

  it(
    "sign-out: Sync now uploads the waiting photos before it signs out",
    async () => {
      const rig = await createRig(53);
      const wo = await createWorkOrder(rig);
      rig.flags.offline = true;
      const ui = renderWithAttach(rig, wo, <Rail />);
      const { sha } = await ui.attach();
      fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
      const dialog = await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
      rig.flags.offline = false;
      fireEvent.click(within(dialog).getByRole("button", { name: "Sync now" }));
      expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
      expect(getSessionToken()).toBeNull();
      expect(rig.transport.blobs.has(sha)).toBe(true);
      expect(await rig.db.pendingBlobs()).toEqual([]);
    },
    SLOW_MS,
  );
});
