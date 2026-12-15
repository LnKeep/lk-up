// `/pm/import` (contracts §38): pasted rows with English or Spanish headers → the mapping and a
// preview with the problems → the clean rows written as `pm_schedule` creates with typed
// checklist items; since §58.4 sections, conditions, signatures, meter schedules and procedures;
// a technician gets the managers-only note.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { endOfDayMs } from "../lib/wo-form.ts";
import { PmImportPage } from "../pages/PmImportPage.tsx";
import { type AdminRig, createAdminRig, SITE_1 } from "./admin-rig.tsx";

const SLOW = { timeout: 15_000 };
const ROUTES = <Route path="/pm/import" element={<PmImportPage />} />;

/** A record written by the rig's own node and confirmed by the authority. */
async function seed(
  rig: AdminRig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const op = await rig.node.localWrite({ entity, kind: "create", payload });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return op.entity_id;
}

function schedules(rig: AdminRig) {
  return [...rig.authority.store.scan("pm_schedule")];
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.10.0",
          schema_v: 1,
          instance_id: "01K00000000000000000000001",
          epoch: "e",
          fingerprint: "sha256:x",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("/pm/import (contracts §38)", { timeout: 60_000 }, () => {
  it("imports schedules from pasted CSV: the mapping, problems skipped, typed checklists written", async () => {
    const rig = await createAdminRig(320, { role: "manager", sites: [SITE_1] });
    const sealer = await seed(rig, "asset", { site_id: SITE_1, name: "Sealer 1", code: "A-0012" });
    render(<rig.App path="/pm/import" routes={ROUTES} />);
    const csv = [
      "título;activo;cada;unidad;modo;primera fecha;prioridad;días de aviso;lista",
      "Sealer heaters check;A-0012;1;semana;flotante;2026-10-05;alta;2;Heater temperature#°C:150:180|!@Sealing plate|Guards closed",
      "Compressor service;X-9;3;mes;fijo;2026-12-01;;;Air filter replaced",
      "Bad;A-0012;0;semana;fijo;05/10/2026;;;Temp#°C:180:150",
    ].join("\n");
    fireEvent.change(await screen.findByLabelText("Or paste the rows"), {
      target: { value: csv },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
    const mapping = await screen.findByTestId("csv-mapping");
    expect((within(mapping).getByLabelText("Field for lista") as HTMLSelectElement).value).toBe(
      "checklist",
    );
    expect(screen.getByTestId("import-ready").textContent).toBe("1 ready to import");
    expect(screen.getByTestId("import-problems").textContent).toBe("2 with problems (skipped)");
    const preview = screen.getByTestId("import-preview");
    expect(preview.textContent).toContain("No asset with the code X-9.");
    expect(preview.textContent).toContain('Every: "0" is not a whole number from 1 to 365.');
    expect(preview.textContent).toContain(
      'First due date: "05/10/2026" is not a date (YYYY-MM-DD).',
    );
    expect(preview.textContent).toContain("Checklist item 1: the minimum is above the maximum.");
    expect(preview.textContent).toContain("Heater temperature · Number · 150–180 °C");
    expect(preview.textContent).toContain("Sealing plate · Photo · required");

    fireEvent.click(screen.getByRole("button", { name: "Import 1 schedule" }));
    const summary = await screen.findByTestId("import-summary", {}, SLOW);
    await waitFor(
      () =>
        expect(within(summary).getByTestId("import-server").textContent).toBe(
          "The server has confirmed everything.",
        ),
      SLOW,
    );
    expect(schedules(rig)).toHaveLength(1);
    expect(schedules(rig)[0]?.fields).toMatchObject({
      site_id: SITE_1,
      asset_id: sealer,
      title: "Sealer heaters check",
      interval_count: 1,
      interval_unit: "week",
      mode: "floating",
      priority: "high",
      lead_days: 2,
      active: true,
      start_at: endOfDayMs("2026-10-05", "UTC"),
      checklist: {
        version: 1,
        items: [
          { id: "i1", label: "Heater temperature", kind: "number", unit: "°C", min: 150, max: 180 },
          { id: "i2", label: "Sealing plate", kind: "photo", required: true },
          { id: "i3", label: "Guards closed", kind: "pass_fail" },
        ],
      },
    });
  });

  it("contracts §58.4: sections, conditions and a signature, a meter schedule and a procedure by title import and the server takes them", async () => {
    const rig = await createAdminRig(322, { role: "manager", sites: [SITE_1] });
    const filler = await seed(rig, "asset", { site_id: SITE_1, name: "Filler", code: "A-0040" });
    const meter = await seed(rig, "meter", {
      site_id: SITE_1,
      asset_id: filler,
      name: "Run hours",
      unit: "h",
      kind: "counter",
    });
    const procedure = await seed(rig, "procedure", {
      site_id: null,
      title: "Guard check",
      checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
    });
    render(<rig.App path="/pm/import" routes={ROUTES} />);
    const csv = [
      "title,asset,meter,meter every,meter first due,meter lead,procedure,checklist,every,unit,first due",
      "Gearbox oil,A-0040,Run hours,500,12500,40,,#section Safety|Guard intact?|#if fail: !@Photo of the damage|!#sign Technician,,,",
      "Guards monthly,A-0040,,,,,Guard check,,1,month,2026-10-05",
    ].join("\n");
    fireEvent.change(await screen.findByLabelText("Or paste the rows"), {
      target: { value: csv },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
    await screen.findByTestId("csv-mapping");
    expect(screen.getByTestId("import-ready").textContent).toBe("2 ready to import");
    const preview = screen.getByTestId("import-preview");
    expect(preview.textContent).toContain("Every 500 h · Meter: Run hours");
    expect(preview.textContent).toContain("12500 h");
    expect(preview.textContent).toContain("Shown only when 2. Guard intact? is Fail");
    expect(preview.textContent).toContain("Technician · Signature · required");
    expect(screen.getByTestId("pm-import-procedure").textContent).toBe("Procedure: Guard check");

    fireEvent.click(screen.getByRole("button", { name: "Import 2 schedules" }));
    const summary = await screen.findByTestId("import-summary", {}, SLOW);
    await waitFor(
      () =>
        expect(within(summary).getByTestId("import-server").textContent).toBe(
          "The server has confirmed everything.",
        ),
      SLOW,
    );
    const byTitle = new Map(schedules(rig).map((s) => [s.fields.title, s.fields]));
    expect(byTitle.get("Gearbox oil")).toMatchObject({
      asset_id: filler,
      mode: "meter",
      meter_id: meter,
      meter_interval: 500,
      meter_due: 12500,
      meter_lead: 40,
      checklist: {
        version: 1,
        items: [
          { id: "i1", label: "Safety", kind: "section" },
          { id: "i2", label: "Guard intact?", kind: "pass_fail" },
          {
            id: "i3",
            label: "Photo of the damage",
            kind: "photo",
            required: true,
            show_if: { item: "i2", answer: "fail" },
          },
          { id: "i4", label: "Technician", kind: "signature", required: true },
        ],
      },
    });
    expect(byTitle.get("Guards monthly")).toMatchObject({ procedure_id: procedure, mode: "fixed" });
  });

  it("technicians get the managers-only note", async () => {
    const rig = await createAdminRig(321, { role: "technician", sites: [SITE_1] });
    render(<rig.App path="/pm/import" routes={ROUTES} />);
    expect(await screen.findByText(/Managers/)).toBeTruthy();
    expect(screen.queryByLabelText("Or paste the rows")).toBeNull();
  });
});
