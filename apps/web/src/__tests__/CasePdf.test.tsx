// The machine Case PDF on the card (contracts §155.5): **Case PDF** sits in the Reliability section of
// a machine's card (technicians and up; not on a sub-assembly's), the period select offers the
// card's own last 90 days, the last 12 months and a custom range of two dates, the button fetches the
// server's file for that period with the session header and saves it, a reversed or too long
// range waits and says why, a refusal says so in one line. The period helper and the path are pure.

import { CASE_PERIOD_MAX_DAYS } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { casePdfPath, casePeriodOf } from "../lib/case-pdf.ts";
import { assetWindow } from "../lib/reliability.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };
const DAY = 86_400_000;

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the period and the path (contracts §155.5)", () => {
  const NOW = Date.UTC(2026, 9, 21, 15, 30);

  it("Last 90 days is the card's own window", () => {
    expect(casePeriodOf("last90", NOW, "UTC", "", "")).toEqual({ period: assetWindow(NOW) });
  });

  it("Last 12 months runs from a year back to the start of tomorrow, on the device's calendar", () => {
    const got = casePeriodOf("last12", NOW, "UTC", "", "");
    if (!("period" in got)) throw new Error("no period");
    const { from, to } = got.period;
    const today = new Date(NOW);
    today.setHours(0, 0, 0, 0);
    expect(to).toBe(today.getTime() + DAY);
    const back = new Date(today);
    back.setMonth(back.getMonth() - 12);
    expect(from).toBe(back.getTime());
    expect((to - from) / DAY).toBeGreaterThanOrEqual(365);
    expect((to - from) / DAY).toBeLessThanOrEqual(367);
  });

  it("a custom range is two dates of the zone, the first day's start to the day after the last", () => {
    expect(casePeriodOf("custom", NOW, "UTC", "2026-01-10", "2026-01-12")).toEqual({
      period: { from: Date.UTC(2026, 0, 10), to: Date.UTC(2026, 0, 13) },
    });
    expect(casePeriodOf("custom", NOW, "UTC", "2026-01-10", "")).toEqual({
      problem: "incomplete",
    });
    expect(casePeriodOf("custom", NOW, "UTC", "2026-01-12", "2026-01-10")).toEqual({
      problem: "reversed",
    });
    // two years and a day is one too many
    expect(casePeriodOf("custom", NOW, "UTC", "2023-12-30", "2025-12-31")).toEqual({
      problem: "too_long",
    });
    const longest = casePeriodOf("custom", NOW, "UTC", "2023-12-31", "2025-12-31");
    expect("period" in longest).toBe(true);
    if ("period" in longest) {
      expect((longest.period.to - longest.period.from) / DAY).toBe(CASE_PERIOD_MAX_DAYS);
    }
  });

  it("builds the server's path in the interface's language", () => {
    expect(casePdfPath("01ARZ3NDEKTSV4RRFFQ69G5FAV", { from: 10, to: 20 }, "es-MX")).toBe(
      "/api/assets/01ARZ3NDEKTSV4RRFFQ69G5FAV/case.pdf?from=10&to=20&lang=es",
    );
  });
});

interface Seen {
  url: string;
  headers: Record<string, string>;
}

/** The server: the Case PDF route answers a small file, anything else is a 404. */
function serve(status = 200): Seen[] {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.includes("/case.pdf")) return new Response(null, { status: 404 });
    seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    if (status !== 200) {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("%PDF-1.7", {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="lkup-case-A-1-2026-07-23-2026-10-21.pdf"',
      },
    });
  });
  return seen;
}

function captureDownloads(): string[] {
  const saved: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
  URL.createObjectURL = vi.fn(() => "blob:pdf");
  URL.revokeObjectURL = vi.fn();
  return saved;
}

function renderCard(rig: Rig, id: string) {
  return render(
    <rig.App path={`/assets/${id}`}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await testkit.pushAccepted(rig.authority, system, [
    await system.op(entity, id, "create", payload),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

describe("Case PDF on the machine card (contracts §155.5)", { timeout: 90_000 }, () => {
  it("downloads the sheet for the chosen period with the session header; a sub-assembly's card has no button", async () => {
    const rig = await createRig(5801, "technician");
    const machine = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      code: "A-1",
      kind: "machine",
    });
    const gearbox = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Gearbox",
      code: "A-2",
      kind: "sub_assembly",
      parent_id: machine,
    });
    const seen = serve();
    const saved = captureDownloads();
    renderCard(rig, machine);
    const block = await screen.findByTestId("case-pdf-block", {}, SLOW);
    const select = within(block).getByTestId("case-pdf-period") as HTMLSelectElement;
    expect(select.value).toBe("last90");
    expect(within(block).queryByTestId("case-pdf-from")).toBeNull();

    // the default: the card's own window, in the interface's language
    fireEvent.click(within(block).getByTestId("case-pdf"));
    await waitFor(() => expect(saved).toEqual(["lkup-case-A-1-2026-07-23-2026-10-21.pdf"]));
    expect(seen).toHaveLength(1);
    const first = new URL(seen[0]?.url ?? "", "http://x");
    expect(first.pathname).toBe(`/api/assets/${machine}/case.pdf`);
    const window = assetWindow(Date.now());
    expect(Math.abs(Number(first.searchParams.get("from")) - window.from)).toBeLessThan(DAY);
    expect(Math.abs(Number(first.searchParams.get("to")) - window.to)).toBeLessThan(DAY);
    expect(first.searchParams.get("lang")).toBe("en");
    expect(seen[0]?.headers.Authorization).toMatch(/^Bearer tok-/);
    expect(seen[0]?.url).not.toContain("token=");
    expect(screen.queryByTestId("case-pdf-note")).toBeNull();

    // twelve months
    fireEvent.change(select, { target: { value: "last12" } });
    fireEvent.click(within(block).getByTestId("case-pdf"));
    await waitFor(() => expect(seen).toHaveLength(2));
    const year = new URL(seen[1]?.url ?? "", "http://x");
    const span =
      (Number(year.searchParams.get("to")) - Number(year.searchParams.get("from"))) / DAY;
    expect(span).toBeGreaterThanOrEqual(365);

    // a sub-assembly has no sheet of its own
    cleanup();
    renderCard(rig, gearbox);
    await screen.findByTestId("asset-reliability", {}, SLOW);
    expect(screen.queryByTestId("case-pdf")).toBeNull();
  });

  it("a custom range sends its two dates; a reversed one waits and says why", async () => {
    const rig = await createRig(5802, "technician");
    const machine = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      code: "A-1",
      kind: "machine",
    });
    const seen = serve();
    captureDownloads();
    renderCard(rig, machine);
    const block = await screen.findByTestId("case-pdf-block", {}, SLOW);
    fireEvent.change(within(block).getByTestId("case-pdf-period"), { target: { value: "custom" } });
    const button = within(block).getByTestId("case-pdf") as HTMLButtonElement;
    // no dates yet: nothing to send, and nothing said
    expect(button.disabled).toBe(true);
    fireEvent.change(within(block).getByTestId("case-pdf-from"), {
      target: { value: "2026-01-12" },
    });
    fireEvent.change(within(block).getByTestId("case-pdf-to"), { target: { value: "2026-01-10" } });
    expect(button.disabled).toBe(true);
    expect(within(block).getByText("The end date is before the start date.")).toBeTruthy();

    fireEvent.change(within(block).getByTestId("case-pdf-from"), {
      target: { value: "2026-01-10" },
    });
    fireEvent.change(within(block).getByTestId("case-pdf-to"), { target: { value: "2026-01-12" } });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(seen).toHaveLength(1));
    const q = new URL(seen[0]?.url ?? "", "http://x").searchParams;
    expect((Number(q.get("to")) - Number(q.get("from"))) / DAY).toBe(3);

    // longer than two years
    fireEvent.change(within(block).getByTestId("case-pdf-from"), {
      target: { value: "2020-01-01" },
    });
    expect(button.disabled).toBe(true);
    expect(within(block).getByText("The period is longer than two years.")).toBeTruthy();
  });

  it("says so when the server does not give the file", async () => {
    const rig = await createRig(5803, "technician");
    const machine = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      code: "A-1",
      kind: "machine",
    });
    serve(403);
    captureDownloads();
    renderCard(rig, machine);
    const block = await screen.findByTestId("case-pdf-block", {}, SLOW);
    fireEvent.click(within(block).getByTestId("case-pdf"));
    expect((await screen.findByTestId("case-pdf-note")).textContent).toContain(
      "not yours to print",
    );
  });
});
