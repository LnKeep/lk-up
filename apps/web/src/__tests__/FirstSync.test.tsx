// "Waiting for the first sync…" (contracts §45 item 2): a device that is signed in but has never
// received the plant's data sees the waiting view with the sync state instead of the page — and
// "Connect to the plant network" without a network; the page appears once the bootstrap lands.
// A device whose replica is there (the ordinary rig) goes straight to the page.

import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { RequireSession } from "../shell/Shell.tsx";
import { createRig } from "./sync-rig.tsx";

/** A bootstrap over the in-process authority signs, pushes and pulls: give it a few seconds. */
const SLOW = { timeout: 10_000 };

function withOnline(value: boolean): () => void {
  const nav = globalThis.navigator;
  const before = Object.getOwnPropertyDescriptor(nav, "onLine");
  Object.defineProperty(nav, "onLine", { value, configurable: true });
  return () => {
    if (before) Object.defineProperty(nav, "onLine", before);
    else Reflect.deleteProperty(nav, "onLine");
  };
}

describe("RequireSession: the first sync (contracts §45)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("shows the waiting view with the sync state before the first sync, then the page", async () => {
    const rig = await createRig(450, { bootstrap: false });
    rig.flags.offline = true;
    expect(rig.node.epoch).toBeNull();
    render(
      <rig.App path="/">
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    const wait = await screen.findByTestId("first-sync-wait", {}, SLOW);
    expect(wait.textContent).toContain("Waiting for the first sync…");
    expect(screen.queryByText("app content")).toBeNull();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sync board" }).getAttribute("href")).toBe("/sync");
    // the provider's own loop tried and failed: the state line names the failure
    await waitFor(
      () =>
        expect(screen.getByTestId("first-sync-state").textContent).toContain(
          "The last attempt failed:",
        ),
      SLOW,
    );

    // the network is back: the loop's next round bootstraps and the page appears
    rig.flags.offline = false;
    act(() => {
      globalThis.dispatchEvent(new Event("online"));
    });
    expect(await screen.findByText("app content", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("first-sync-wait")).toBeNull();
  });

  it("says to connect to the plant network when the device is offline", async () => {
    const restore = withOnline(false);
    try {
      const rig = await createRig(451, { bootstrap: false });
      rig.flags.offline = true;
      render(
        <rig.App path="/">
          <RequireSession>
            <p>app content</p>
          </RequireSession>
        </rig.App>,
      );
      await screen.findByTestId("first-sync-wait", {}, SLOW);
      await waitFor(
        () =>
          expect(screen.getByTestId("first-sync-state").textContent).toContain(
            "Connect to the plant network.",
          ),
        SLOW,
      );
      expect(screen.queryByText("app content")).toBeNull();
    } finally {
      restore();
    }
  });

  it("keeps the sync board reachable while waiting", async () => {
    const rig = await createRig(452, { bootstrap: false });
    rig.flags.offline = true;
    render(
      <rig.App path="/sync">
        <RequireSession>
          <p>sync board</p>
        </RequireSession>
      </rig.App>,
    );
    expect(await screen.findByText("sync board", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("first-sync-wait")).toBeNull();
  });

  it("goes straight to the page on a device whose replica is there, even offline", async () => {
    const rig = await createRig(453);
    expect(rig.node.epoch).not.toBeNull();
    rig.flags.offline = true;
    render(
      <rig.App path="/">
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    expect(await screen.findByText("app content", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("first-sync-wait")).toBeNull();
  });
});
