import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { QUIET_RETRY_DELAYS_MS } from "../lib/quiet-retry.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { SignOutAction } from "../shell/SignOutAction.tsx";
import { UnsyncedBadge } from "../shell/UnsyncedBadge.tsx";
import { createRejected, createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

/** The whole quiet back-off of a Sync now someone asked for (about 15 s). */
const QUIET_MS = QUIET_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);

/** The top rail's two controls, and the Sync page the badge leads to. */
function renderRail(rig: Rig) {
  return render(
    <rig.App>
      <Routes>
        <Route path="/sync" element={<h1>Sync page</h1>} />
        <Route
          path="*"
          element={
            <>
              <UnsyncedBadge />
              <SignOutAction />
            </>
          }
        />
      </Routes>
    </rig.App>,
  );
}

/** What `navigator.onLine` says; jsdom says true. */
function setDeviceOnline(online: boolean): void {
  Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => online });
}

async function writeOffline(rig: Awaited<ReturnType<typeof createRig>>): Promise<void> {
  await rig.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: { title: "offline", status: "open", site_id: SITE_1 },
  });
}

/** A status change the server refuses once it is pushed (open -> closed skips the machine). */
async function writeRefusedOffline(rig: Awaited<ReturnType<typeof createRig>>): Promise<void> {
  const wo = await seedWorkOrder(rig);
  await rig.node.localWrite({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { status: "closed" },
  });
}

/** Waits that span a sync round get more than the 1 s default: a loaded CI box signs slowly. */
const ROUND = { timeout: 10_000 };

/** The browser is back online: the provider's own sync loop runs a round under the dialog. */
async function comeOnline(rig: Awaited<ReturnType<typeof createRig>>): Promise<void> {
  rig.flags.offline = false;
  await act(async () => {
    globalThis.dispatchEvent(new Event("online"));
  });
}

function buttonNames(dialog: HTMLElement): string[] {
  return within(dialog)
    .getAllByRole("button")
    .map((b) => b.textContent ?? "");
}

describe("SignOutAction", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    vi.useRealTimers();
    setDeviceOnline(true);
    clearSessionToken();
  });

  it("signs out at once when the outbox is empty", async () => {
    const rig = await createRig(20);
    renderRail(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
    expect(getSessionToken()).toBeNull();
    expect(await rig.db.meta("active_actor")).toBeNull();
  });

  it("with unsynced changes: the badge is a link beside a plain Sign out, whose dialog asks", async () => {
    const rig = await createRig(21);
    await writeOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    const badge = await screen.findByTestId("unsynced-badge");
    expect(badge.tagName).toBe("A");
    expect(badge.getAttribute("href")).toBe("/sync");
    expect(badge.getAttribute("aria-label")).toBe("1 change waiting to sync");
    expect(badge.getAttribute("title")).toBe("1 change");
    expect(badge.textContent).toBe("1 unsynced");
    // Sign out is its own button, without the badge inside (phone test 0.13.0, finding 7)
    const signOut = screen.getByRole("button", { name: "Sign out" });
    expect(signOut.contains(badge)).toBe(false);
    expect(within(signOut).queryByTestId("unsynced-badge")).toBeNull();
    // a tap on the badge opens the Sync page, not the sign-out dialog
    fireEvent.click(screen.getByRole("link", { name: "1 change waiting to sync" }));
    expect(await screen.findByRole("heading", { name: "Sync page" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("one waiting change reads «Send it now…», more read «Send them now…» (contracts §61.2)", async () => {
    const choices = async (rig: Rig, changes: number) => {
      for (let i = 0; i < changes; i += 1) await writeOffline(rig);
      rig.flags.offline = true;
      const view = renderRail(rig);
      expect((await screen.findByTestId("unsynced-badge")).textContent).toBe(`${changes} unsynced`);
      fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
      const dialog = await screen.findByRole("dialog", { name: /You have \d+ unsynced change/ });
      const text = within(dialog).getByTestId("signout-choices").textContent;
      view.unmount();
      return text;
    };
    expect(await choices(await createRig(37), 1)).toBe(
      "Send it now, keep it on this device until you sign in again, or discard it.",
    );
    expect(await choices(await createRig(38), 2)).toBe(
      "Send them now, keep them on this device until you sign in again, or discard them.",
    );
  });

  it("Sync now fails quietly while offline, says so after the back-off, then succeeds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const rig = await createRig(29);
    const logBefore = rig.authority.log.length;
    await writeOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    expect((await screen.findByTestId("unsynced-badge")).textContent).toBe("1 unsynced");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    const dialog = await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
    for (const name of ["Sync now", "Keep for later", "Discard", "Cancel"]) {
      expect(within(dialog).getByRole("button", { name })).toBeTruthy();
    }
    fireEvent.click(within(dialog).getByRole("button", { name: "Sync now" }));
    // the first failure says nothing: "Connecting…" while the quiet retries run
    expect(await within(dialog).findByRole("button", { name: "Connecting…" })).toBeTruthy();
    expect(within(dialog).getByRole("status").textContent).toBe("Connecting to the server…");
    await act(() => vi.advanceTimersByTimeAsync(QUIET_MS - 1_000));
    expect(within(dialog).queryByRole("alert")).toBeNull();
    // Cancel stays live while it waits; the rest waits with it
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(within(dialog).getByRole("button", { name: "Keep for later" })).toHaveProperty(
      "disabled",
      true,
    );
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "The server could not be reached",
    );
    expect(within(dialog).getByRole("button", { name: "Sync now" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(screen.queryByRole("heading", { name: "Sign-in page" })).toBeNull();
    rig.flags.offline = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Sync now" }));
    expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
    expect(rig.authority.log).toHaveLength(logBefore + 1);
    expect((await rig.db.outbox()).map((r) => r.status)).toEqual(["confirmed"]);
  });

  it("Sync now right after the network returns: no error, it connects and signs out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const rig = await createRig(30);
    await writeOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    const dialog = await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
    // Airplane mode just went off: the first attempt still fails (the owner's phone, 0.13.0)
    fireEvent.click(within(dialog).getByRole("button", { name: "Sync now" }));
    expect(await within(dialog).findByRole("button", { name: "Connecting…" })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(within(dialog).queryByRole("alert")).toBeNull();
    // ...a moment later the route is up; the retry does not wait out its back-off
    rig.flags.offline = false;
    await act(() => vi.advanceTimersByTimeAsync(QUIET_RETRY_DELAYS_MS[0] ?? 0));
    expect(await screen.findByRole("heading", { name: "Sign-in page" }, ROUND)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(getSessionToken()).toBeNull();
    expect((await rig.db.outbox()).map((r) => r.status)).toEqual(["confirmed"]);
  });

  it("a device that says it is offline hears so, not that the server could not be reached", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const rig = await createRig(31);
    await writeOffline(rig);
    rig.flags.offline = true;
    setDeviceOnline(false);
    renderRail(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    const dialog = await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sync now" }));
    expect((await within(dialog).findByRole("status")).textContent).toBe(
      "This device is offline. Waiting for the network…",
    );
    await act(() => vi.advanceTimersByTimeAsync(QUIET_MS));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("This device is offline.");
    expect(alert.textContent).not.toContain("server");
  });

  it("Cancel while connecting stops the retries and stays signed in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const rig = await createRig(32);
    await writeOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    const dialog = await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sync now" }));
    await within(dialog).findByRole("button", { name: "Connecting…" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    rig.flags.offline = false;
    await act(() => vi.advanceTimersByTimeAsync(QUIET_MS));
    expect(screen.queryByRole("heading", { name: "Sign-in page" })).toBeNull();
    expect(getSessionToken()).not.toBeNull();
    expect(screen.getByRole("button", { name: "Sign out" })).toHaveProperty("disabled", false);
  });

  it("Keep for later seals the queue; Discard needs a second confirmation", async () => {
    const rig = await createRig(22);
    await writeOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(within(dialog).getByText(/Discard 1 change\?/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
    expect(within(dialog).queryByText(/Discard 1 change\?/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep for later" }));
    expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
    expect((await rig.db.outbox()).map((r) => r.status)).toEqual(["pending"]);
    expect(await rig.db.meta(`sealed:${rig.person.actor_id}`)).toBe("1");

    // a second run: discard for real
    const rig2 = await createRig(23);
    await writeOffline(rig2);
    rig2.flags.offline = true;
    renderRail(rig2);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard 1 change" }));
    await waitFor(() => expect(getSessionToken()).toBeNull());
    expect(await rig2.db.outbox()).toEqual([]);
  });

  it("the loop drains the queue under the dialog: a plain Sign out / Cancel confirmation", async () => {
    const rig = await createRig(24);
    // refused before the dialog opened: not what this dialog is about
    await createRejected(rig, await seedWorkOrder(rig), "closed");
    expect(rig.node.attention()).toHaveLength(1);
    const logBefore = rig.authority.log.length;
    await writeOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    let dialog = await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(within(dialog).getByText(/Discard 1 change\?/)).toBeTruthy();

    await comeOnline(rig);
    dialog = await screen.findByRole("dialog", { name: "All changes are synced" }, ROUND);
    expect(rig.authority.log).toHaveLength(logBefore + 1);
    expect(within(dialog).getByText(/reached the server/)).toBeTruthy();
    expect(buttonNames(dialog)).toEqual(["Sign out", "Cancel"]);
    expect(screen.queryByTestId("unsynced-badge")).toBeNull();
    expect(screen.queryByText(/unsynced change/)).toBeNull();
    expect(screen.queryByText(/Discard/)).toBeNull();

    // Cancel stays signed in; the dialog does not sign out by itself
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Sign-in page" })).toBeNull();
    expect(getSessionToken()).not.toBeNull();
  });

  it("the plain confirmation signs out and keeps nothing behind", async () => {
    const rig = await createRig(25);
    await writeOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
    await comeOnline(rig);
    const dialog = await screen.findByRole("dialog", { name: "All changes are synced" }, ROUND);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
    expect(getSessionToken()).toBeNull();
    expect((await rig.db.outbox()).map((r) => r.status)).toEqual(["confirmed"]);
  });

  it("a drained queue with a refused change says so instead of 'synced'", async () => {
    const rig = await createRig(26);
    await writeRefusedOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByRole("dialog", { name: "You have 1 unsynced change" });
    await comeOnline(rig);
    const dialog = await screen.findByRole("dialog", { name: "Nothing left to send" }, ROUND);
    expect(
      within(dialog).getByText(/The server refused 1 change\. It waits on the Sync page/),
    ).toBeTruthy();
    expect(buttonNames(dialog)).toEqual(["Sign out", "Cancel"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
    expect((await rig.db.attention()).map((r) => r.item.status)).toEqual(["open"]);
  });

  it("Sync now with a refused change does not sign out: the dialog says what was refused", async () => {
    const rig = await createRig(27);
    await writeRefusedOffline(rig);
    await writeOffline(rig);
    rig.flags.offline = true;
    renderRail(rig);
    const badge = await screen.findByTestId("unsynced-badge");
    expect(badge.getAttribute("aria-label")).toBe("2 changes waiting to sync");
    expect(badge.getAttribute("title")).toBe("2 changes");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    const dialog = await screen.findByRole("dialog", { name: "You have 2 unsynced changes" });
    rig.flags.offline = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Sync now" }));
    expect(await screen.findByRole("dialog", { name: "Nothing left to send" }, ROUND)).toBeTruthy();
    expect(screen.getByText(/The server refused 1 change\./)).toBeTruthy();
    await waitFor(
      () =>
        expect(within(dialog).getByRole("button", { name: "Sign out" })).toHaveProperty(
          "disabled",
          false,
        ),
      ROUND,
    );
    expect(screen.queryByRole("heading", { name: "Sign-in page" })).toBeNull();
    expect(getSessionToken()).not.toBeNull();
  });

  it("the badge, its name and title in Spanish (contracts §32)", async () => {
    await activateLocale("es");
    try {
      const rig = await createRig(28);
      await writeOffline(rig);
      await writeOffline(rig);
      rig.flags.offline = true;
      renderRail(rig);
      const badge = await screen.findByTestId("unsynced-badge");
      expect(badge.textContent).toBe("2 sin sincronizar");
      expect(badge.getAttribute("aria-label")).toBe("2 cambios por sincronizar");
      expect(badge.getAttribute("title")).toBe("2 cambios");
      expect(screen.getByRole("button", { name: "Cerrar sesión" })).toBeTruthy();
    } finally {
      await activateLocale("en");
    }
  });
});
