// Contracts §192.1: the line about LineKeeper On under Last stops of the machine page, against the
// in-process authority: a manager whose stops are all typed by hand sees it with the site link and
// Hide; a technician does not; a stop the device recorded takes it away; Hide keeps it away on
// this screen, on other machines too.

import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { LK_ON_HINT_KEY } from "../lib/lk-on-hint.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const HOUR = 3_600_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** A machine with one ended stop typed by hand (and, when asked, an older one from the device). */
async function machine(rig: Rig, name: string, withDevice = false): Promise<string> {
  const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name });
  await seedBySystem(rig, "downtime_event", {
    site_id: SITE_1,
    asset_id: asset,
    started_at: Date.now() - 3 * HOUR,
    ended_at: Date.now() - 2 * HOUR,
    reason: "breakdown",
  });
  if (withDevice) {
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - 30 * HOUR,
      ended_at: Date.now() - 29 * HOUR,
      source: "device",
    });
  }
  return asset;
}

async function lastStops() {
  const block = await screen.findByTestId("downtime", {}, SLOW);
  await within(block).findByTestId("downtime-last", {}, SLOW);
  return block;
}

beforeEach(async () => {
  await activateLocale("en");
  globalThis.localStorage.removeItem(LK_ON_HINT_KEY);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
  globalThis.localStorage.removeItem(LK_ON_HINT_KEY);
});

describe("the line about LineKeeper On under Last stops (contracts §192.1)", {
  timeout: 30_000,
}, () => {
  it("a manager sees it with the site link; Hide takes it away on every machine of this screen", async () => {
    const rig = await createRig(19201, { role: "manager", systemWrites: true });
    const first = await machine(rig, "Press 1");
    const second = await machine(rig, "Press 2");
    renderAt(rig, `/assets/${first}`);
    const block = await lastStops();
    const hint = await within(block).findByTestId("downtime-lkon-hint", {}, SLOW);
    expect(hint.textContent).toContain("typed by hand");
    const link = within(hint).getByTestId("downtime-lkon-link");
    expect(link.getAttribute("href")).toBe("https://lnkeep.tech/on");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.textContent).toBe("What LineKeeper On is");

    fireEvent.click(within(hint).getByTestId("downtime-lkon-hide"));
    await waitFor(() => expect(within(block).queryByTestId("downtime-lkon-hint")).toBeNull());
    expect(globalThis.localStorage.getItem(LK_ON_HINT_KEY)).toBe("1");
    cleanup();

    renderAt(rig, `/assets/${second}`);
    const other = await lastStops();
    expect(within(other).queryByTestId("downtime-lkon-hint")).toBeNull();
  });

  it("a technician does not see it", async () => {
    const rig = await createRig(19202, { role: "technician", systemWrites: true });
    const asset = await machine(rig, "Press 3");
    renderAt(rig, `/assets/${asset}`);
    const block = await lastStops();
    expect(within(block).queryByTestId("downtime-lkon-hint")).toBeNull();
  });

  it("a machine with any stop from the device has no line", async () => {
    const rig = await createRig(19203, { role: "manager", systemWrites: true });
    const asset = await machine(rig, "Press 4", true);
    renderAt(rig, `/assets/${asset}`);
    const block = await lastStops();
    await waitFor(
      () => expect(within(block).getAllByTestId("downtime-source")).toHaveLength(1),
      SLOW,
    );
    expect(within(block).queryByTestId("downtime-lkon-hint")).toBeNull();
  });

  it("in Spanish", async () => {
    await activateLocale("es");
    const rig = await createRig(19204, { role: "manager", systemWrites: true });
    const asset = await machine(rig, "Press 5");
    renderAt(rig, `/assets/${asset}`);
    const block = await lastStops();
    const hint = await within(block).findByTestId("downtime-lkon-hint", {}, SLOW);
    expect(hint.textContent).toContain("Estas paradas se escribieron a mano.");
    expect(within(hint).getByTestId("downtime-lkon-link").textContent).toBe("Qué es LineKeeper On");
    expect(within(hint).getByTestId("downtime-lkon-hide").textContent).toBe("Ocultar");
  });
});
