// Scan confirmation of presence on the device (contracts §89), through the phone app's scanner
// (`@lkup/mobile` stubbed: `scanQrText` hands back the label the test "points the camera" at). A
// work order asking for a scan turns Start into Scan to start — another asset's label confirms
// nothing and writes nothing; its own label writes the confirmation and the Start in one batch —
// and Done into Scan to close. The checklist of an open work order waits for the start scan. A
// manager confirms by hand with a reason; the card says «Done without scan» until then. The form
// offers the select to managers only.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { formatAssetQr } from "../lib/asset-qr.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderEditPage } from "../pages/WorkOrderFormPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const camera = vi.hoisted(() => ({ text: null as string | null, native: true }));
vi.mock("@lkup/mobile", async (original) => ({
  ...(await original<typeof import("@lkup/mobile")>()),
  canScan: () => camera.native,
  scanQrText: async () => camera.text,
}));

const { pushAccepted } = testkit;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/work-orders/:id/edit" element={<WorkOrderEditPage />} />
      </Routes>
    </rig.App>,
  );
}

async function seedAssets(rig: Rig): Promise<[string, string]> {
  const { system } = rig.stand;
  const ids = [system.newId(), system.newId()] as [string, string];
  await pushAccepted(
    rig.authority,
    system,
    await Promise.all(
      ids.map((id, i) =>
        system.op("asset", id, "create", { site_id: SITE_1, name: `Press ${i + 1}` }),
      ),
    ),
  );
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return ids;
}

function scans(rig: Rig, wo: string) {
  return [...rig.authority.store.scan("scan_confirmation")]
    .filter((s) => s.cls === "row" && s.fields.work_order_id === wo)
    .map((s) => [s.fields.moment, s.fields.asset_id, s.fields.manual ?? false]);
}

const bar = () => screen.getByRole("group", { name: "Status actions" });

describe("scan confirmation (contracts §89)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    camera.text = null;
    camera.native = true;
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
  });

  it("Scan to start: another asset's label writes nothing; its own label confirms and starts in one batch; Done becomes Scan to close", async () => {
    const rig = await createRig(8901, "technician");
    const [press, other] = await seedAssets(rig);
    const wo = await seedWorkOrder(rig, { asset_id: press, require_scan: "both" });
    renderAt(rig, `/work-orders/${wo}`);
    const start = await within(await screen.findByTestId("wo-actions")).findByTestId(
      "wo-scan-start",
    );
    expect(start.textContent).toBe("Scan to start");
    expect(within(bar()).queryByRole("button", { name: "Start" })).toBeNull();
    expect(screen.getByTestId("wo-scan-fact").textContent).toContain("Scan to start");

    camera.text = formatAssetQr(other, "inst");
    fireEvent.click(start);
    expect((await screen.findByTestId("wo-scan-start-error")).textContent).toBe(
      "This is the label of another asset. Scan the label of A-0001 · Press 1.",
    );
    camera.text = "A-0001";
    fireEvent.click(start);
    await waitFor(() =>
      expect(screen.getByTestId("wo-scan-start-error").textContent).toBe(
        "That is not a LineKeeper Up asset label.",
      ),
    );
    expect(await rig.db.outbox()).toEqual([]);

    camera.text = formatAssetQr(press, "inst");
    fireEvent.click(start);
    await waitFor(() => expect(scans(rig, wo)).toEqual([["start", press, false]]));
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("In progress"));
    // one batch: the confirmation, the update and its transition went together
    const ops = (await rig.db.outbox()).map((r) => r.op.entity);
    expect(ops).toEqual(["scan_confirmation", "work_order", "wo_status_transition"]);
    await waitFor(() =>
      expect(screen.getByTestId("wo-scan-fact").textContent).toContain("Scanned at start"),
    );

    const close = within(bar()).getByTestId("wo-scan-close");
    expect(close.textContent).toBe("Scan to close");
    fireEvent.click(close);
    await waitFor(() => expect(screen.getByTestId("wo-done")).toBeTruthy());
    await waitFor(() =>
      expect(scans(rig, wo)).toEqual([
        ["start", press, false],
        ["close", press, false],
      ]),
    );
    fireEvent.click(within(bar()).getByRole("button", { name: "Confirm done" }));
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("Done"));
    expect(screen.getByTestId("wo-scan-fact").textContent).toContain("Scanned at close");
    // a technician never confirms by hand
    expect(screen.queryByTestId("scan-by-hand-start")).toBeNull();
  });

  it("in a browser whose camera cannot be opened the scan dialog says to allow it and scan again — no code field to type into", async () => {
    camera.native = false;
    vi.stubGlobal(
      "BarcodeDetector",
      class {
        detect = async () => [];
      },
    );
    vi.stubGlobal("navigator", {
      ...globalThis.navigator,
      mediaDevices: {
        getUserMedia: async () => {
          throw new DOMException("denied", "NotAllowedError");
        },
      },
    });
    const rig = await createRig(8905, "technician");
    const [press] = await seedAssets(rig);
    const wo = await seedWorkOrder(rig, { asset_id: press, require_scan: "both" });
    renderAt(rig, `/work-orders/${wo}`);
    fireEvent.click(
      await within(await screen.findByTestId("wo-actions")).findByTestId("wo-scan-start"),
    );
    const dialog = await screen.findByTestId("asset-scan-camera");
    const message = await within(dialog).findByRole("alert");
    expect(message.textContent).toBe(
      "The camera could not be opened. Allow it for this site, then scan again.",
    );
    expect(within(dialog).queryByRole("textbox")).toBeNull();
  });

  it("the checklist of an open work order waits for the start scan; the scan frees it", async () => {
    const rig = await createRig(8902, "technician");
    const [press] = await seedAssets(rig);
    const wo = await seedWorkOrder(rig, {
      asset_id: press,
      require_scan: "start",
      checklist_snapshot: {
        version: 1,
        items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }],
      },
    });
    renderAt(rig, `/work-orders/${wo}`);
    const gate = await screen.findByTestId("wo-scan-gate");
    expect(gate.textContent).toContain("Scan the label of A-0001 · Press 1 to start answering.");
    const checklist = screen.getByTestId("wo-checklist");
    const pass = () => within(checklist).getByRole("button", { name: "Pass" });
    expect(pass().hasAttribute("disabled")).toBe(true);
    camera.text = formatAssetQr(press, "inst");
    fireEvent.click(within(gate).getByTestId("wo-scan-gate-button"));
    await waitFor(() => expect(scans(rig, wo)).toEqual([["start", press, false]]));
    await waitFor(() => expect(screen.queryByTestId("wo-scan-gate")).toBeNull());
    expect(pass().hasAttribute("disabled")).toBe(false);
    // the scan alone does not start it: the first answer does (contracts §60.1)
    expect(screen.getByTestId("wo-status").textContent).toBe("Open");
    expect(within(bar()).getByRole("button", { name: "Start" })).toBeTruthy();
  });

  it("done without scan: the card says so; a manager confirms by hand with a reason", async () => {
    const rig = await createRig(8903, "manager");
    const [press] = await seedAssets(rig);
    const wo = await seedWorkOrder(rig, { asset_id: press, require_scan: "close", status: "done" });
    renderAt(rig, `/work-orders/${wo}`);
    const fact = await screen.findByTestId("wo-scan-fact");
    const moment = within(fact).getByTestId("wo-scan-moment");
    expect(moment.getAttribute("data-state")).toBe("missing");
    expect(moment.textContent).toContain("Done without scan");
    fireEvent.click(within(fact).getByTestId("scan-by-hand-close"));
    fireEvent.click(within(fact).getByRole("button", { name: "Confirm" }));
    expect(within(fact).getByRole("alert").textContent).toBe(
      "Say why it is confirmed without a scan.",
    );
    expect(await rig.db.outbox()).toEqual([]);
    fireEvent.change(within(fact).getByTestId("scan-by-hand-reason"), {
      target: { value: "Label torn off" },
    });
    fireEvent.click(within(fact).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(scans(rig, wo)).toEqual([["close", press, true]]));
    await waitFor(() =>
      expect(within(fact).getByTestId("wo-scan-moment").getAttribute("data-state")).toBe("manual"),
    );
    expect(within(fact).getByTestId("wo-scan-moment").textContent).toContain(
      "Close confirmed by hand · Label torn off",
    );
  });

  it("the work order form offers Scan at the machine to a manager, never to a technician", async () => {
    const manager = await createRig(8904, "manager");
    const [press] = await seedAssets(manager);
    const wo = await seedWorkOrder(manager, { asset_id: press });
    const view = renderAt(manager, `/work-orders/${wo}/edit`);
    const select = (await screen.findByTestId("require-scan")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Not required",
      "Before Start",
      "Before Done",
      "Before Start and Done",
    ]);
    view.unmount();
    clearSessionToken();
    const tech = await createRig(8905, "technician");
    const [p2] = await seedAssets(tech);
    const wo2 = await seedWorkOrder(tech, { asset_id: p2, require_scan: "start" });
    renderAt(tech, `/work-orders/${wo2}/edit`);
    await screen.findByLabelText("Title");
    expect(screen.queryByTestId("require-scan")).toBeNull();
  });
});
