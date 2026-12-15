// Contracts §70 on the rendered lists: **PDF** and **Excel** send every filtered row (not only
// the hundred on screen), the column labels, the title and the filters in words to the server's
// table routes with the session header, and save the file it returns; the PDF takes the printed
// cells, Excel the CSV's (numbers plain, the unit column too, numeric columns marked); in the
// phone app **Print** is that PDF in the share sheet; a list over 5 000 rows is refused before
// anything is sent, a refusal or a failure is one line under the bar. The Documents and
// Procedures lists got the bar: their filters from the URL, a view saved on them.

import { type EditableState, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { tableBody } from "../lib/list-export.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DocumentsPage } from "../pages/DocumentsPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { ProceduresPage } from "../pages/ProceduresPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const DAY = 86_400_000;

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: {
    list: string;
    title: string;
    filters: string;
    columns: Array<{ label: string; align?: string; numeric?: boolean; format?: string }>;
    rows: string[][];
  };
}

/** The table routes: a small file named by `Content-Disposition`, or a refusal. */
function serveTables(status = 200, error = "too_large"): Seen[] {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.includes("/api/print/")) return new Response(null, { status: 404 });
    seen.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    });
    if (status !== 200) {
      return new Response(JSON.stringify({ error }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    const xlsx = url.includes(".xlsx");
    const name = `lkup-list-2026-10-01.${xlsx ? "xlsx" : "pdf"}`;
    return new Response(xlsx ? "PK" : "%PDF-1.7", {
      headers: { "content-disposition": `attachment; filename="${name}"` },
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
  URL.createObjectURL = vi.fn(() => "blob:list");
  URL.revokeObjectURL = vi.fn();
  return saved;
}

function Url() {
  const location = useLocation();
  return <output data-testid="url">{`${location.pathname}${location.search}`}</output>;
}

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders" element={<WorkOrdersPage />} />
        <Route path="/parts" element={<PartsPage />} />
        <Route path="/documents" element={<DocumentsPage />} />
        <Route path="/procedures" element={<ProceduresPage />} />
      </Routes>
      <Url />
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

/** `n` work orders straight into the device's database. */
async function injectWorkOrders(rig: Rig, n: number, now: number): Promise<void> {
  const states: EditableState[] = [];
  for (let i = 0; i < n; i += 1) {
    states.push({
      cls: "editable",
      entity: "work_order",
      entity_id: `01K0000000000000000${String(i).padStart(7, "0")}`,
      fields: {
        number: `WO-${i + 1}`,
        title: `Generated job ${i + 1}`,
        status: i % 5 === 4 ? "done" : "open",
        priority: ["low", "medium", "high", "critical"][i % 4],
        type: "corrective",
        site_id: SITE_1,
        due_at: now + (i % 30) * DAY,
        created_at: now - i * 60_000,
        updated_at: now - i * 60_000,
      },
      _clocks: {},
    });
  }
  await rig.db.write(states.map((state) => ({ t: "state" as const, state })));
  rig.flags.offline = true;
}

function tableRows(name: string): HTMLElement[] {
  return within(screen.getByRole("table", { name })).getAllByRole("row").slice(1);
}

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

describe("PDF and Excel of a list (contracts §70.2–70.3)", { timeout: 60_000 }, () => {
  it("send every filtered row, the labels, the title and the filters; save the file", async () => {
    const rig = await createRig(7001, "manager");
    await injectWorkOrders(rig, 250, Date.now());
    const seen = serveTables();
    const saved = captureDownloads();
    renderAt(rig, "/work-orders?status=open");
    await waitFor(() => expect(tableRows("Work orders")).toHaveLength(100), SLOW);
    expect(screen.getByTestId("wo-count").textContent).toBe("200 work orders");

    fireEvent.click(screen.getByTestId("list-pdf"));
    await waitFor(() => expect(saved).toEqual(["lkup-list-2026-10-01.pdf"]));
    const pdf = seen[0];
    expect(pdf?.url).toBe("/api/print/table.pdf?lang=en");
    expect(pdf?.method).toBe("POST");
    expect(pdf?.headers.Authorization).toMatch(/^Bearer /);
    expect(pdf?.body.list).toBe("work_orders");
    expect(pdf?.body.title).toBe("Work orders");
    expect(pdf?.body.filters).toContain("Status: Open");
    expect(pdf?.body.columns.map((c) => c.label)).toEqual([
      "Number",
      "Title",
      "Status",
      "Priority",
      "Type",
      "Asset",
      "Assignee",
      "Team",
      "Due",
      "Created",
      // contracts §78.5: the hold reason's words, last
      "Hold reason",
    ]);
    // every filtered row, not the hundred rendered
    expect(pdf?.body.rows).toHaveLength(200);
    expect(pdf?.body.rows.every((r) => r[2] === "Open")).toBe(true);

    fireEvent.click(screen.getByTestId("list-xlsx"));
    await waitFor(() => expect(saved).toHaveLength(2));
    expect(saved[1]).toBe("lkup-list-2026-10-01.xlsx");
    expect(seen[1]?.url).toBe("/api/print/table.xlsx");
    expect(seen[1]?.body.rows).toHaveLength(200);
    expect(seen[1]?.body.rows.map((r) => r[0])).toEqual(pdf?.body.rows.map((r) => r[0]));
  });

  it("parts: the PDF prints the screen's cells, Excel the CSV's numbers and the unit column", async () => {
    const rig = await createRig(7002, "manager");
    await seedBySystem(rig, "part", {
      site_id: SITE_1,
      name: "Seal kit",
      code: "P-0001",
      unit: "pcs",
      unit_cost: 0.035,
      min_qty: 1200,
    });
    const seen = serveTables();
    captureDownloads();
    renderAt(rig, "/parts");
    await screen.findByText("Seal kit", {}, SLOW);
    fireEvent.click(screen.getByTestId("list-pdf"));
    await waitFor(() => expect(seen).toHaveLength(1));
    const pdf = seen[0]?.body;
    expect(pdf?.columns.map((c) => c.label)).toEqual([
      "Code",
      "Name",
      "Bin",
      "Stock",
      "Minimum",
      "Maximum",
      "Reorder",
      "Unit cost",
      "Last movement",
      // contracts §109.5: the last column
      "Available",
    ]);
    expect(pdf?.columns[3]).toEqual({ label: "Stock", align: "end", numeric: true });
    expect(pdf?.rows[0]?.[4]).toBe("1,200 pcs");
    // contracts §72: no maximum, the reorder back to the minimum, never moved
    expect(pdf?.rows[0]?.[5]).toBe("");
    expect(pdf?.rows[0]?.[6]).toBe("1,200 pcs");
    expect(pdf?.rows[0]?.[7]).toMatch(/0\.035/);
    expect(pdf?.rows[0]?.[8]).toBe("never");
    expect(pdf?.rows[0]?.[9]).toBe("0 pcs");

    fireEvent.click(screen.getByTestId("list-xlsx"));
    await waitFor(() => expect(seen).toHaveLength(2));
    const xlsx = seen[1]?.body;
    expect(xlsx?.columns.map((c) => c.label)).toEqual([
      "Code",
      "Name",
      "Bin",
      "Stock",
      "Minimum",
      "Maximum",
      "Reorder",
      "Unit",
      "Unit cost",
      "Last movement",
      "Available",
    ]);
    expect(xlsx?.columns[8]).toEqual({
      label: "Unit cost",
      align: "end",
      numeric: true,
      format: "price",
    });
    expect(xlsx?.rows[0]).toEqual([
      "P-0001",
      "Seal kit",
      "",
      "0",
      "1200",
      "",
      "1200",
      "pcs",
      "0.035",
      "",
      "0",
    ]);
  });

  it("in the phone app Print is the server's PDF in the share sheet", async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const shared: string[] = [];
    Object.assign(navigator, {
      canShare: (data?: { files?: File[] }) => (data?.files?.length ?? 0) > 0,
      share: async (data?: { files?: File[] }) => {
        shared.push(data?.files?.[0]?.name ?? "");
      },
    });
    try {
      const rig = await createRig(7003, "technician");
      await injectWorkOrders(rig, 12, Date.now());
      const seen = serveTables();
      const print = vi.fn();
      window.print = print;
      renderAt(rig, "/work-orders?status=open");
      await waitFor(() => expect(tableRows("Work orders")).toHaveLength(10), SLOW);
      fireEvent.click(screen.getByTestId("print-list"));
      await waitFor(() => expect(shared).toEqual(["lkup-list-2026-10-01.pdf"]));
      expect(seen[0]?.url).toBe("/api/print/table.pdf?lang=en");
      expect(seen[0]?.body.rows).toHaveLength(10);
      expect(print).not.toHaveBeenCalled();
      expect(screen.queryByTestId("list-print")).toBeNull();
    } finally {
      const nav = navigator as { canShare?: unknown; share?: unknown };
      delete nav.canShare;
      delete nav.share;
    }
  });

  it("over 5 000 rows nothing is sent; a refusal and a failure are one line", async () => {
    const rig = await createRig(7004, "manager");
    await injectWorkOrders(rig, 5001, Date.now());
    let seen = serveTables();
    const first = renderAt(rig, "/work-orders");
    await waitFor(
      () => expect(screen.getByTestId("wo-count").textContent).toBe("5,001 work orders"),
      SLOW,
    );
    fireEvent.click(screen.getByTestId("list-pdf"));
    expect(
      (await within(screen.getByTestId("filter-bar")).findByRole("status")).textContent,
    ).toMatch(/^One file holds at most 5,?000 rows\. Narrow the filters first\.$/);
    expect(seen).toHaveLength(0);
    first.unmount();

    // the server's own refusal says the same; any other failure asks to check the connection
    vi.restoreAllMocks();
    seen = serveTables(400, "too_large");
    renderAt(rig, "/work-orders?status=open");
    await waitFor(
      () => expect(screen.getByTestId("wo-count").textContent).toBe("4,001 work orders"),
      SLOW,
    );
    fireEvent.click(screen.getByTestId("list-xlsx"));
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body.rows).toHaveLength(4001);
    await waitFor(() =>
      expect(within(screen.getByTestId("filter-bar")).getByRole("status").textContent).toMatch(
        /^One file holds at most/,
      ),
    );
    vi.restoreAllMocks();
    serveTables(500, "boom");
    fireEvent.click(screen.getByTestId("list-pdf"));
    await waitFor(() =>
      expect(within(screen.getByTestId("filter-bar")).getByRole("status").textContent).toBe(
        "The file could not be made. Check the connection to the server and try again.",
      ),
    );
  });

  it("tableBody keeps the server's limits: 16 columns, 500-character cells", () => {
    const columns = Array.from({ length: 20 }, (_, i) => ({
      key: `c${i}`,
      header: `C${i}`,
      text: (r: string) => r,
    }));
    const body = tableBody("pdf", "assets", "Assets", "", columns, ["x".repeat(600)]);
    expect(body.columns).toHaveLength(16);
    expect(body.rows[0]?.[0]).toHaveLength(500);
    expect(body.rows[0]?.[0]?.endsWith("…")).toBe(true);
  });
});

describe("Documents and Procedures get the filter bar (contracts §70.1)", {
  timeout: 60_000,
}, () => {
  it("documents: kind, file type and pinned from the URL; sort by title; a saved view", async () => {
    const rig = await createRig(7005, "technician");
    const { system } = rig.stand;
    const manual = system.newId();
    const revision = system.newId();
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 4" });
    await pushAccepted(rig.authority, system, [
      await system.op("document", manual, "create", {
        site_id: SITE_1,
        title: "Press manual",
        kind: "manual",
      }),
      await system.op("document_revision", revision, "append", {
        document_id: manual,
        blob_sha: "a".repeat(64),
        file_name: "press.pdf",
        mime: "application/pdf",
        size: 10,
        label: "Rev B",
      }),
      await system.op("document", manual, "update", { current_revision_id: revision }),
      await system.op("document_link", system.newId(), "create", {
        site_id: SITE_1,
        document_id: manual,
        entity: "asset",
        entity_id: asset,
        pinned: true,
      }),
      await system.op("document", system.newId(), "create", {
        site_id: SITE_1,
        title: "Oven drawing",
        kind: "drawing",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();

    renderAt(rig, "/documents?pinned=yes");
    await waitFor(() => expect(tableRows("Documents")).toHaveLength(1), SLOW);
    expect(tableRows("Documents")[0]?.textContent).toContain("Press manual");
    expect(screen.getByTestId("docs-count").textContent).toBe("1 document");

    fireEvent.click(screen.getByTestId("clear-filters"));
    await waitFor(() => expect(tableRows("Documents")).toHaveLength(2));
    fireEvent.click(screen.getByTestId("filter-button"));
    const panel = screen.getByRole("dialog", { name: "Filters" });
    fireEvent.click(within(panel).getByRole("checkbox", { name: "No file yet" }));
    expect(screen.getByTestId("url").textContent).toBe("/documents?file=none");
    await waitFor(() => expect(tableRows("Documents")).toHaveLength(1));
    expect(tableRows("Documents")[0]?.textContent).toContain("Oven drawing");
    fireEvent.click(within(panel).getByRole("checkbox", { name: "No file yet" }));
    fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "-title" } });
    await waitFor(() =>
      expect(tableRows("Documents").map((r) => r.textContent?.slice(0, 12))).toEqual([
        "Press manual",
        "Oven drawing",
      ]),
    );

    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(screen.getByRole("button", { name: "Save view…" }));
    const dialog = screen.getByTestId("view-dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Z to A" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const views = [...rig.authority.store.scan("saved_view")];
      expect(views.map((s) => [s.fields.list, s.fields.name, s.fields.query])).toEqual([
        ["documents", "Z to A", "sort=-title"],
      ]);
    }, SLOW);
  });

  it("procedures: Active by default, Inactive and All, the whole organization, a signature", async () => {
    const rig = await createRig(7006, "manager");
    const sign = {
      version: 1,
      items: [
        { id: "g", label: "Guard intact?", kind: "pass_fail" },
        { id: "sig", label: "Technician", kind: "signature", required: true },
      ],
    };
    const plain = { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] };
    await seedBySystem(rig, "procedure", { site_id: null, title: "Guard check", checklist: sign });
    await seedBySystem(rig, "procedure", { site_id: SITE_1, title: "Oil level", checklist: plain });
    await seedBySystem(rig, "procedure", {
      site_id: SITE_1,
      title: "Old belt check",
      checklist: plain,
      active: false,
    });
    renderAt(rig, "/procedures");
    await waitFor(() => expect(tableRows("Procedures")).toHaveLength(2), SLOW);
    expect(screen.getByTestId("procedure-count").textContent).toBe("2 procedures");

    const titles = () => tableRows("Procedures").map((r) => r.textContent ?? "");
    fireEvent.click(screen.getByTestId("filter-button"));
    const panel = screen.getByRole("dialog", { name: "Filters" });
    fireEvent.change(within(panel).getByLabelText("Show"), { target: { value: "all" } });
    await waitFor(() => expect(tableRows("Procedures")).toHaveLength(3));
    fireEvent.change(within(panel).getByLabelText("Show"), { target: { value: "inactive" } });
    await waitFor(() => expect(titles()).toHaveLength(1));
    expect(titles()[0]).toContain("Old belt check");
    fireEvent.change(within(panel).getByLabelText("Show"), { target: { value: "" } });
    fireEvent.change(within(panel).getByLabelText("Site"), { target: { value: "org" } });
    expect(screen.getByTestId("url").textContent).toBe("/procedures?site=org");
    await waitFor(() => expect(titles()).toHaveLength(1));
    expect(titles()[0]).toContain("Guard check");
    fireEvent.change(within(panel).getByLabelText("Site"), { target: { value: SITE_1 } });
    await waitFor(() => expect(titles()).toHaveLength(2));
    fireEvent.change(within(panel).getByLabelText("Signature"), { target: { value: "no" } });
    await waitFor(() => expect(titles()).toHaveLength(1));
    expect(titles()[0]).toContain("Oil level");
  });
});
