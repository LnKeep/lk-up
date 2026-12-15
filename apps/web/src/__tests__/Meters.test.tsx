// Meters on screen (contracts §38): a manager adds a meter on the asset page (one `meter`
// create) and a reading (one `meter_reading` append); the meter's page lists the readings newest
// first, draws the chart after two (contracts §54), and lets a manager retract one; a technician
// takes readings but adds no meters; an operator sees no Meters section at all.

import { SYSTEM_ACTOR_ID } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { toLocalDateTime } from "../lib/payload-form.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { MeterPage } from "../pages/MeterPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/meters/:id" element={<MeterPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A record created by the stand's system admin, pulled into the rig. */
async function seed(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "append" = "create",
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function meters(rig: Rig) {
  return [...rig.authority.store.scan("meter")];
}

function readings(rig: Rig, meterId: string) {
  return [...rig.authority.store.scan("meter_reading")].filter(
    (r) => r.fields.meter_id === meterId,
  );
}

describe("meters (contracts §38)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("a manager adds a meter and a reading on the asset page; the meter page lists, draws and retracts", async () => {
    const rig = await createRig(230, "manager");
    const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Filler", code: "A-0007" });
    renderAt(rig, `/assets/${asset}`);
    const section = await screen.findByRole("region", { name: "Meters" });
    expect(within(section).getByText("No meters on this asset yet.")).toBeTruthy();

    fireEvent.click(within(section).getByRole("button", { name: "Add meter…" }));
    const form = within(section).getByRole("form", { name: "Meter" });
    fireEvent.click(within(form).getByRole("button", { name: "Add meter" }));
    expect(await within(form).findByText("Give the meter a name.")).toBeTruthy();
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Run hours" } });
    fireEvent.change(within(form).getByLabelText("Unit"), { target: { value: "h" } });
    fireEvent.change(within(form).getByLabelText("Kind"), { target: { value: "counter" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add meter" }));
    await waitFor(() => expect(meters(rig)).toHaveLength(1));
    const meter = meters(rig)[0];
    expect(meter?.fields).toMatchObject({
      site_id: SITE_1,
      asset_id: asset,
      name: "Run hours",
      unit: "h",
      kind: "counter",
    });
    const row = await within(section).findByTestId("asset-meter");
    expect(within(row).getByTestId("meter-latest").textContent).toBe("No reading yet");

    // a reading: the value, now by default
    fireEvent.click(within(row).getByRole("button", { name: "Add reading…" }));
    const readingForm = within(row).getByRole("form", { name: "New reading" });
    fireEvent.change(within(readingForm).getByLabelText("Reading"), {
      target: { value: "1204.5" },
    });
    fireEvent.click(within(readingForm).getByRole("button", { name: "Save reading" }));
    await waitFor(() => expect(readings(rig, meter?.entity_id ?? "")).toHaveLength(1));
    expect(readings(rig, meter?.entity_id ?? "")[0]?.fields).toMatchObject({
      site_id: SITE_1,
      meter_id: meter?.entity_id,
      value: 1204.5,
    });
    await waitFor(() =>
      expect(within(row).getByTestId("meter-latest").textContent).toContain("1,204.5\u00a0h"),
    );

    // the meter's page: readings newest first, the chart after the second one, retract
    fireEvent.click(within(row).getByRole("link", { name: "Run hours" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Run hours" })).toBeTruthy();
    expect(screen.getByText("The trend appears after two readings.")).toBeTruthy();
    expect(screen.getAllByTestId("meter-reading")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Add reading…" }));
    const second = screen.getByRole("form", { name: "New reading" });
    fireEvent.change(within(second).getByLabelText("Reading"), { target: { value: "1190" } });
    // a counter going down: the form warns; the authority would refuse
    expect(
      within(second).getByText(
        "Lower than an earlier reading: a counter never goes down unless it was reset.",
      ),
    ).toBeTruthy();
    fireEvent.change(within(second).getByLabelText("Reading"), { target: { value: "1212" } });
    fireEvent.change(within(second).getByLabelText("Read at"), {
      target: { value: toLocalDateTime(Date.now() + 60_000) },
    });
    fireEvent.change(within(second).getByLabelText(/^Note/), { target: { value: "After the PM" } });
    fireEvent.click(within(second).getByRole("button", { name: "Save reading" }));
    await waitFor(() => expect(screen.getAllByTestId("meter-reading")).toHaveLength(2));
    expect(screen.getAllByTestId("meter-reading")[0]?.textContent).toContain("1,212\u00a0h");
    expect(screen.getAllByTestId("meter-reading")[0]?.textContent).toContain("After the PM");
    // the chart (contracts §54): time to scale, the counter's total, a minute apart end to end —
    // the x axis then reads the two ends with their times
    const chart = await screen.findByTestId("meter-chart");
    expect(chart.getAttribute("data-count")).toBe("2");
    expect(chart.querySelector("polyline")?.getAttribute("points")?.split(" ")).toHaveLength(2);
    expect(chart.querySelectorAll(".meter-chart__x text")).toHaveLength(2);
    expect(screen.getByTestId("meter-total").textContent).toBe("1,212\u00a0h");
    expect(screen.getByTestId("meter-latest-fact").textContent).toContain("1,212\u00a0h");

    fireEvent.click(
      within(screen.getAllByTestId("meter-reading")[0] as HTMLElement).getByRole("button", {
        name: "Retract",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getAllByTestId("meter-reading").filter((li) => li.getAttribute("data-retracted")),
      ).toHaveLength(1),
    );
    expect(screen.getAllByTestId("meter-reading")).toHaveLength(3); // the retract row too
    expect(screen.getByTestId("meter-latest-fact").textContent).toContain("1,212\u00a0h");
    await waitFor(() =>
      expect(
        [...rig.authority.store.scan("meter_reading")].find(
          (r) => r.cls === "row" && r.retracted_by !== null,
        )?.fields.value,
      ).toBe(1212),
    );

    // Edit: a patch of the changed fields only
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const edit = screen.getByRole("form", { name: "Meter" });
    fireEvent.change(within(edit).getByLabelText(/^Note/), { target: { value: "From the drive" } });
    fireEvent.click(within(edit).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(rig.authority.store.get("meter", meter?.entity_id ?? "")?.fields.note).toBe(
        "From the drive",
      ),
    );
    const update = rig.authority.log.find((e) => e.op.entity === "meter" && e.op.kind === "update");
    expect(
      Object.keys(update?.op.payload ?? {})
        .filter((k) => !k.startsWith("_"))
        .sort(),
    ).toEqual(["note", "updated_at"]);
  });

  it("a technician takes readings but adds no meters and retracts nothing; an operator sees no section", async () => {
    const tech = await createRig(231, "technician");
    const asset = await seed(tech, "asset", { site_id: SITE_1, name: "Filler" });
    const meter = await seed(tech, "meter", {
      site_id: SITE_1,
      asset_id: asset,
      name: "Cycles",
      unit: "cycles",
    });
    await seed(
      tech,
      "meter_reading",
      { site_id: SITE_1, meter_id: meter, value: 500, read_at: tech.clock.now() },
      "append",
    );
    renderAt(tech, `/assets/${asset}`);
    const section = await screen.findByRole("region", { name: "Meters" });
    expect(within(section).queryByRole("button", { name: "Add meter…" })).toBeNull();
    const row = within(section).getByTestId("asset-meter");
    expect(within(row).getByTestId("meter-latest").textContent).toContain("500\u00a0cycles");
    fireEvent.click(within(row).getByRole("button", { name: "Add reading…" }));
    const form = within(row).getByRole("form", { name: "New reading" });
    fireEvent.change(within(form).getByLabelText("Reading"), { target: { value: "540" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save reading" }));
    await waitFor(() => expect(readings(tech, meter)).toHaveLength(2));
    fireEvent.click(within(row).getByRole("link", { name: "Cycles" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Cycles" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retract" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();

    const operator = await createRig(232, "operator");
    const theirs = await seed(operator, "asset", { site_id: SITE_1, name: "Press" });
    renderAt(operator, `/assets/${theirs}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Press" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Meters" })).toBeNull();
  });

  it("a LineKeeper device's reading names the device, never the system actor's id; EN and ES (contracts §195)", async () => {
    const rig = await createRig(233, "manager");
    const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Press 4" });
    const meter = await seed(rig, "meter", {
      site_id: SITE_1,
      asset_id: asset,
      name: "Run hours (LineKeeper)",
      unit: "h",
      kind: "counter",
    });
    const t0 = rig.clock.now() - 3 * 3_600_000;
    const reading = (value: number, readAt: number, extra: Record<string, unknown>) =>
      seed(
        rig,
        "meter_reading",
        { site_id: SITE_1, meter_id: meter, value, read_at: readAt, ...extra },
        "append",
      );
    // by the server with no device's note (as before §195): «Server», never the id
    await reading(100, t0, { by: SYSTEM_ACTOR_ID });
    // someone this replica has no person row for: «Someone», never the id
    await reading(101, t0 + 3_600_000, { by: "01JZZZZZZZZZZZZZZZZZZZZZZZ" });
    await reading(102, t0 + 7_200_000, {
      by: SYSTEM_ACTOR_ID,
      note: "From LineKeeper device Hall Pi",
    });

    renderAt(rig, `/assets/${asset}`);
    const section = await screen.findByRole("region", { name: "Meters" });
    const latest = within(section).getByTestId("meter-latest").textContent ?? "";
    expect(latest).toContain("102\u00a0h");
    expect(latest).toContain("LineKeeper device Hall Pi");
    expect(latest).not.toContain(SYSTEM_ACTOR_ID);

    fireEvent.click(within(section).getByRole("link", { name: "Run hours (LineKeeper)" }));
    await screen.findByRole("heading", { level: 1, name: "Run hours (LineKeeper)" });
    const rows = screen.getAllByTestId("meter-reading").map((li) => li.textContent ?? "");
    expect(rows).toHaveLength(3);
    // the device's name is the author; the note that carried it is not shown twice
    expect(rows[0]).toContain("· LineKeeper device Hall Pi");
    expect(rows[0]).not.toContain("From LineKeeper device");
    expect(rows[1]).toContain("· Someone");
    expect(rows[2]).toContain("· Server");
    for (const row of rows) expect(row).not.toMatch(/[0-9A-Z]{26}/);
    cleanup();

    await activateLocale("es");
    renderAt(rig, `/meters/${meter}`);
    await screen.findByRole("heading", { level: 1, name: "Run hours (LineKeeper)" });
    const es = screen.getAllByTestId("meter-reading").map((li) => li.textContent ?? "");
    expect(es[0]).toContain("Dispositivo LineKeeper Hall Pi");
    expect(es[2]).toContain("· Servidor");
  });
});
