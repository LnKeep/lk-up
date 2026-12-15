// The shell gate (RequireSession): "Update required" (tails §7) and the 72 h offline lock (§9),
// rendered over the sync rig: an in-process authority, a memory database, the test's manual clock.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { CLIENT_VERSION } from "../lib/version.ts";
import { RequireSession } from "../shell/Shell.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createRig, SITE_1 } from "./sync-rig.tsx";

const HOUR = 60 * 60 * 1000;

/** Hands the current sync context to the test. */
function Capture({ into }: { into: { value: SyncContextValue | null } }) {
  const sync = useSync();
  useEffect(() => {
    into.value = sync;
  });
  return null;
}

describe("RequireSession", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("shows Update required instead of the content when the server answers 426", async () => {
    const rig = await createRig(40);
    rig.flags.minClientVersion = "99.0.0";
    render(
      <rig.App path="/">
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    const screenEl = await screen.findByTestId("update-required");
    expect(screenEl.textContent).toContain("Update required");
    expect(screenEl.textContent).toContain("99.0.0");
    expect(screenEl.textContent).toContain(CLIENT_VERSION);
    expect(screen.getByRole("button", { name: "Reload the page" })).toBeTruthy();
    expect(screen.queryByText("app content")).toBeNull();
  });

  it("keeps the device screens reachable while an update is required", async () => {
    const rig = await createRig(41);
    rig.flags.minClientVersion = "99.0.0";
    render(
      <rig.App path="/connect">
        <RequireSession>
          <p>connect screen</p>
        </RequireSession>
      </rig.App>,
    );
    await waitFor(() => expect(rig.transport.calls).toBeGreaterThan(0));
    expect(await screen.findByText("connect screen")).toBeTruthy();
    expect(screen.queryByTestId("update-required")).toBeNull();
  });

  it("locks after the offline limit, refuses writes, keeps the queue and unlocks on contact", async () => {
    const rig = await createRig(42, { offlineLimitS: 72 * 3600 });
    // one change queued while the plant network is away
    rig.flags.offline = true;
    const queued = await rig.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "queued offline", status: "open", site_id: SITE_1 },
    });
    rig.clock.advance(73 * HOUR);
    const ctx: { value: SyncContextValue | null } = { value: null };
    render(
      <rig.App path="/">
        <Capture into={ctx} />
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    const locked = await screen.findByTestId("offline-locked");
    expect(locked.textContent).toContain("Sign in online to continue");
    expect(locked.textContent).toContain("72 hours");
    expect(screen.getByTestId("locked-pending").textContent).toBe("1 change waiting to be sent");
    expect(screen.queryByText("app content")).toBeNull();
    await waitFor(() => expect(ctx.value?.locked).toBe(true));

    // writes and retries are refused; the queue is untouched
    await expect(
      ctx.value?.write({
        entity: "work_order",
        kind: "create",
        payload: { title: "no", status: "open", site_id: SITE_1 },
      }),
    ).rejects.toThrow("offline_locked");
    await expect(ctx.value?.retry(queued.op_id, {})).rejects.toThrow("offline_locked");
    expect((await rig.db.outbox()).map((r) => [r.op_id, r.status])).toEqual([
      [queued.op_id, "pending"],
    ]);
    expect(ctx.value?.pendingCount()).toBe(1);

    // still offline: Check connection fails and says so
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByTestId("offline-locked")).toBeTruthy();
    expect(getSessionToken()).not.toBeNull();

    // the network is back: the session call unlocks and the queue goes out
    rig.flags.offline = false;
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(await screen.findByText("app content")).toBeTruthy();
    expect(screen.queryByTestId("offline-locked")).toBeNull();
    expect(ctx.value?.locked).toBe(false);
    expect(Number(await rig.db.meta("last_contact_at"))).toBe(rig.clock.now());
    await ctx.value?.syncNow();
    await ctx.value?.syncNow();
    await waitFor(() => expect(ctx.value?.pendingCount()).toBe(0));
    expect(rig.authority.store.get("work_order", queued.entity_id)?.fields.title).toBe(
      "queued offline",
    );
  });

  it("a 401 on Check connection ends the session and shows sign-in", async () => {
    const rig = await createRig(43, { offlineLimitS: 3600 });
    rig.flags.offline = true;
    rig.clock.advance(2 * HOUR);
    render(
      <rig.App path="/">
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    await screen.findByTestId("offline-locked");
    rig.flags.offline = false;
    await rig.transport.signOut(); // the server forgot the session meanwhile
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(await screen.findByText("Sign-in page")).toBeTruthy();
    expect(getSessionToken()).toBeNull();
  });
});
