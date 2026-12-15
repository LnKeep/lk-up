// GL codes and budgets in the app (contracts §122), against the in-process authority on the real
// matrix: Settings → GL codes and budgets (add a code, a taken one refused, deactivate and activate,
// no Delete; the fiscal start by role; the budgets saved as ONE writeMany); the GL selects of
// Categories, of a purchase order line and of Add cost (shown only once an active code is in reach,
// the inherited option first); the soft notes of the purchase order page and of Add cost (never a
// block); the work order's «GL code»; Reports → Budget for a site (by code, by month, «Over by»), for
// all sites (a total per currency) and for a year that is past; the Export entry.

import { PersistentClientNode } from "@lkup/db-client";
import { fiscalYearOf } from "@lkup/schema";
import { type LocalWrite, testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { useReasonWords } from "../lib/attention-words.tsx";
import { parseReason } from "../lib/payload-form.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PurchaseOrderPage } from "../pages/PurchaseOrderPage.tsx";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { BudgetsPage } from "../pages/settings/BudgetsPage.tsx";
import { CategoriesPage } from "../pages/settings/CategoriesPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, SITE_2, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const BUDGET_PROBLEM =
  "Enter each amount as a number, 0 or more, with at most two decimals and no thousands separator (for example 10000.50).";
const BUDGET_PROBLEM_ES =
  "Escriba cada monto como un número, 0 o más, con hasta dos decimales y sin separador de miles (por ejemplo 10000,50).";
/** The fiscal year the pages call «this year» (they read the real clock; the sites are in UTC). */
const YEAR = fiscalYearOf(Date.now(), "UTC", 1);

const PAGES = (
  <>
    <Route path="/settings/budgets" element={<BudgetsPage />} />
    <Route path="/settings/categories" element={<CategoriesPage />} />
    <Route path="/purchase-orders/:id" element={<PurchaseOrderPage />} />
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
    <Route path="/reports" element={<ReportsPage />} />
  </>
);
/** The sync rig takes the routes as children, the admin rig as a prop. */
const ROUTES = <Routes>{PAGES}</Routes>;

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
});

/** The rigs this file drives: the sync rig (`stand.system`) and the admin rig (`system`). */
type SeedRig = {
  authority: Rig["authority"];
  clock: testkit.ManualClock;
  loop: Rig["loop"];
} & ({ stand: { system: testkit.TestNode } } | { system: testkit.TestNode });

/** A record written by the stand's system admin (as the server's instance would), pulled into the rig. */
async function seed(
  rig: SeedRig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "update" | "append" = "create",
  id?: string,
): Promise<string> {
  const system = "stand" in rig ? rig.stand.system : rig.system;
  const entityId = id ?? system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, entityId, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return entityId;
}

const live = (rig: { authority: Rig["authority"] }, entity: string) =>
  [...rig.authority.store.scan(entity)].filter(
    (r) => r.cls === "editable" && r.fields.deleted_at == null,
  );

async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  }, SLOW);
}

describe("Settings → GL codes and budgets (contracts §122.9)", { timeout: 90_000 }, () => {
  it("an administrator adds a code for all sites, a taken one is refused, a code is deactivated and activated, never deleted", async () => {
    const rig = await createAdminRig(12201, { role: "admin", sites: [SITE_1] });
    render(<rig.App path="/settings/budgets" routes={PAGES} />);
    const codes = await screen.findByTestId("gl-codes", {}, SLOW);
    fireEvent.click(within(codes).getByTestId("gl-code-add"));
    const form = await screen.findByTestId("gl-code-form");
    fireEvent.change(within(form).getByTestId("gl-code-code"), { target: { value: " 6100 " } });
    fireEvent.change(within(form).getByTestId("gl-code-name"), {
      target: { value: "Maintenance and repairs" },
    });
    // the scopes: all sites first (an administrator's), then the sites the person manages
    const scope = within(form).getByTestId("gl-code-scope") as HTMLSelectElement;
    expect(scope.options[0]?.text).toBe("All sites");
    expect(scope.options).toHaveLength(2);
    expect(scope.value).toBe("org");
    fireEvent.click(within(form).getByTestId("gl-code-save"));
    await serverHas(() => live(rig, "gl_code").length === 1);
    expect(live(rig, "gl_code")[0]?.fields).toMatchObject({
      site_id: null,
      code: "6100",
      name: "Maintenance and repairs",
      active: true,
    });
    const row = await screen.findByTestId("gl-code-row", {}, SLOW);
    expect(row.dataset.code).toBe("6100");

    // the same code again — any spacing or case — is refused before it is sent
    fireEvent.click(within(codes).getByTestId("gl-code-add"));
    const again = await screen.findByTestId("gl-code-form");
    fireEvent.change(within(again).getByTestId("gl-code-code"), { target: { value: "6100" } });
    fireEvent.change(within(again).getByTestId("gl-code-name"), { target: { value: "Again" } });
    fireEvent.click(within(again).getByTestId("gl-code-save"));
    expect(await within(again).findByText("There is already a GL code like this.")).toBeTruthy();
    expect(live(rig, "gl_code")).toHaveLength(1);
    fireEvent.click(within(again).getByRole("button", { name: "Cancel" }));

    // deactivate: the row stays, marked; activate again; there is no Delete
    fireEvent.click(await screen.findByTestId("gl-code-active"));
    await serverHas(() => live(rig, "gl_code")[0]?.fields.active === false);
    expect(await screen.findByText("Inactive", {}, SLOW)).toBeTruthy();
    fireEvent.click(screen.getByTestId("gl-code-active"));
    await serverHas(() => live(rig, "gl_code")[0]?.fields.active === true);
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
    expect(live(rig, "gl_code")).toHaveLength(1);
  });

  it("review M4: a manager adds and edits their site's codes only; the organization's codes are shown without Edit or Deactivate", async () => {
    const rig = await createAdminRig(12205, {
      role: "manager",
      sites: [SITE_1],
      systemWrites: true,
    });
    await seed(rig, "gl_code", { site_id: null, code: "6100", name: "Maintenance" });
    const own = await seed(rig, "gl_code", { site_id: SITE_1, code: "6200", name: "Spare parts" });
    render(<rig.App path="/settings/budgets" routes={PAGES} />);
    const codes = await screen.findByTestId("gl-codes", {}, SLOW);
    await waitFor(() => expect(within(codes).getAllByTestId("gl-code-row")).toHaveLength(2), SLOW);
    // only the site's code can be changed: one Deactivate button, on 6200
    const rows = within(codes).getAllByTestId("gl-code-row");
    expect(rows.map((r) => r.dataset.code).sort()).toEqual(["6100", "6200"]);
    expect(within(codes).getAllByTestId("gl-code-active")).toHaveLength(1);
    expect(within(codes).getAllByRole("button", { name: "Edit" })).toHaveLength(1);
    expect(
      within(rows.find((r) => r.dataset.code === "6100")?.closest("tr") as HTMLElement).queryByRole(
        "button",
      ),
    ).toBeNull();
    expect(within(codes).getByText(/Codes for all sites are kept by administrators/)).toBeTruthy();
    // adding: no «All sites», only the site the person manages
    fireEvent.click(within(codes).getByTestId("gl-code-add"));
    const form = await screen.findByTestId("gl-code-form");
    const scope = within(form).getByTestId("gl-code-scope") as HTMLSelectElement;
    expect([...scope.options].map((o) => o.text)).not.toContain("All sites");
    expect(scope.options).toHaveLength(1);
    fireEvent.change(within(form).getByTestId("gl-code-code"), { target: { value: "6400" } });
    fireEvent.change(within(form).getByTestId("gl-code-name"), { target: { value: "Tools" } });
    fireEvent.click(within(form).getByTestId("gl-code-save"));
    await serverHas(() => live(rig, "gl_code").length === 3);
    expect(live(rig, "gl_code").find((c) => c.fields.code === "6400")?.fields.site_id).toBe(SITE_1);
    // and their own code can be deactivated
    const ownRow = (await screen.findAllByTestId("gl-code-row")).find(
      (r) => r.dataset.code === "6200",
    );
    fireEvent.click(within(ownRow?.closest("tr") as HTMLElement).getByTestId("gl-code-active"));
    await serverHas(
      () => live(rig, "gl_code").find((c) => c.entity_id === own)?.fields.active === false,
    );
  });

  it("the fiscal year starts where an administrator says: a manager reads it, an administrator picks the month; January removes the key", async () => {
    const manager = await createAdminRig(12202, { role: "manager", sites: [SITE_1] });
    const { unmount } = render(<manager.App path="/settings/budgets" routes={PAGES} />);
    const sentence = await screen.findByTestId("fiscal-start", {}, SLOW);
    expect(sentence.tagName).toBe("P");
    expect(sentence.textContent).toBe(
      "The fiscal year starts in January. An administrator can change it.",
    );
    unmount();

    const admin = await createAdminRig(12203, { role: "admin", sites: [SITE_1] });
    render(<admin.App path="/settings/budgets" routes={PAGES} />);
    const select = (await screen.findByTestId("fiscal-start", {}, SLOW)) as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect(select.value).toBe("1");
    fireEvent.change(select, { target: { value: "4" } });
    const settings = () =>
      (live(admin, "org")[0]?.fields.settings ?? {}) as Record<string, unknown>;
    await serverHas(() => settings().fiscal_year_start_month === 4);
    fireEvent.change(select, { target: { value: "1" } });
    await serverHas(() => !("fiscal_year_start_month" in settings()));
  });

  it("Save writes the budgets as ONE writeMany: a create per new amount, an update per changed one, a delete per cleared one; it is never disabled", async () => {
    const rig = await createAdminRig(12204, {
      role: "manager",
      sites: [SITE_1],
      systemWrites: true,
    });
    const org = await seed(rig, "gl_code", { site_id: null, code: "6100", name: "Maintenance" });
    const own = await seed(rig, "gl_code", { site_id: SITE_1, code: "6200", name: "Spare parts" });
    await seed(rig, "gl_code", { site_id: null, code: "6900", name: "Old", active: false });
    await seed(rig, "gl_code", { site_id: SITE_2, code: "6300", name: "Elsewhere" });
    render(<rig.App path="/settings/budgets" routes={PAGES} />);
    const budgets = await screen.findByTestId("budgets", {}, SLOW);
    // the codes in reach that are active (or have a row): 6100 and 6200 — not the inactive one, not site 2's
    await waitFor(() => expect(within(budgets).getAllByTestId("budget-gl")).toHaveLength(2), SLOW);
    const gl = (id: string) =>
      within(budgets)
        .getAllByTestId("budget-gl")
        .find((i) => i.dataset.gl === id) as HTMLInputElement;
    const save = within(budgets).getByTestId("budget-save") as HTMLButtonElement;
    expect(save.disabled).toBe(false);

    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.change(within(budgets).getByTestId("budget-total"), { target: { value: "1000" } });
    fireEvent.change(gl(own), { target: { value: "100,5" } });
    fireEvent.click(save);
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    const first = (many.mock.calls[0]?.[0] ?? []) as LocalWrite[];
    expect(first.map((w) => [w.entity, w.kind])).toEqual([
      ["budget", "create"],
      ["budget", "create"],
    ]);
    await serverHas(() => live(rig, "budget").length === 2);
    const rows = live(rig, "budget").map((b) => [
      b.fields.site_id,
      b.fields.year,
      b.fields.gl_code_id ?? null,
      b.fields.amount,
    ]);
    expect(rows).toContainEqual([SITE_1, YEAR, null, 1000]);
    expect(rows).toContainEqual([SITE_1, YEAR, own, 100.5]);

    // change the total, clear the code's: an update and a delete in one write
    many.mockClear();
    await waitFor(
      () =>
        expect((within(budgets).getByTestId("budget-total") as HTMLInputElement).value).toBe(
          "1000",
        ),
      SLOW,
    );
    fireEvent.change(within(budgets).getByTestId("budget-total"), { target: { value: "1500" } });
    fireEvent.change(gl(own), { target: { value: "" } });
    fireEvent.change(gl(org), { target: { value: "" } });
    fireEvent.click(save);
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    expect(
      ((many.mock.calls[0]?.[0] ?? []) as LocalWrite[]).map((w) => [w.entity, w.kind]).sort(),
    ).toEqual([
      ["budget", "delete"],
      ["budget", "update"],
    ]);
    await serverHas(() => live(rig, "budget").length === 1);
    expect(live(rig, "budget")[0]?.fields).toMatchObject({ gl_code_id: null, amount: 1500 });

    // nothing typed that is a number: said, nothing written
    many.mockClear();
    fireEvent.change(within(budgets).getByTestId("budget-total"), { target: { value: "lots" } });
    fireEvent.click(save);
    expect((await within(budgets).findByTestId("budget-problem")).textContent).toBe(BUDGET_PROBLEM);
    expect(many).not.toHaveBeenCalled();
  });

  // Review M2: «10,000» used to save 10.00 (the first comma became a decimal point); a budget is never guessed.
  it.each([
    ["en", "10,000"],
    ["en", "250,000"],
    ["en", "1.000"],
    ["en", "1,000.50"],
    ["en", "1.2.3"],
    ["es", "1.000"],
    ["es", "250.000"],
    ["es", "10.000,50"],
  ] as const)(
    "a budget amount typed with a thousands separator or too many decimals is refused, never guessed: %s «%s»",
    async (locale, typed) => {
      await activateLocale(locale);
      const rig = await createAdminRig(locale === "en" ? 12206 : 12207, {
        role: "manager",
        sites: [SITE_1],
        systemWrites: true,
      });
      render(<rig.App path="/settings/budgets" routes={PAGES} />);
      const budgets = await screen.findByTestId("budgets", {}, SLOW);
      const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
      fireEvent.change(within(budgets).getByTestId("budget-total"), { target: { value: typed } });
      fireEvent.click(within(budgets).getByTestId("budget-save"));
      const problem = await within(budgets).findByTestId("budget-problem");
      expect(problem.textContent).toBe(locale === "en" ? BUDGET_PROBLEM : BUDGET_PROBLEM_ES);
      expect(many).not.toHaveBeenCalled();
      expect(live(rig, "budget")).toHaveLength(0);
    },
  );

  it.each([
    ["en", "10000", 10000],
    ["en", "10 000", 10000],
    ["en", "1250.5", 1250.5],
    ["en", "99,5", 99.5],
    ["es", "10000,50", 10000.5],
    ["es", "0", 0],
  ] as const)("a plain amount is saved as typed: %s «%s»", async (locale, typed, saved) => {
    await activateLocale(locale);
    const rig = await createAdminRig(locale === "en" ? 12208 : 12209, {
      role: "manager",
      sites: [SITE_1],
      systemWrites: true,
    });
    render(<rig.App path="/settings/budgets" routes={PAGES} />);
    const budgets = await screen.findByTestId("budgets", {}, SLOW);
    fireEvent.change(within(budgets).getByTestId("budget-total"), { target: { value: typed } });
    fireEvent.click(within(budgets).getByTestId("budget-save"));
    await serverHas(() => live(rig, "budget").length === 1);
    expect(live(rig, "budget")[0]?.fields.amount).toBe(saved);
  });
});

describe("the GL selects (contracts §122.10)", { timeout: 90_000 }, () => {
  it("review M4: a manager sees a category's GL code read-only, with no select; asset categories show nothing", async () => {
    const rig = await createAdminRig(12212, {
      role: "manager",
      sites: [SITE_1],
      systemWrites: true,
    });
    const code = await seed(rig, "gl_code", { site_id: null, code: "6100", name: "Maintenance" });
    await seed(rig, "category", { name: "Mechanical", applies_to: "work_order", gl_code_id: code });
    await seed(rig, "category", { name: "Electrical", applies_to: "work_order" });
    render(<rig.App path="/settings/categories" routes={PAGES} />);
    const list = await screen.findByTestId("categories-work_order", {}, SLOW);
    const text = await waitFor(() => {
      window.dispatchEvent(new Event("online"));
      return within(list).getAllByTestId("category-gl-text");
    }, SLOW);
    expect(text.map((t) => t.textContent).sort()).toEqual(["6100 · Maintenance", "—"]);
    expect(screen.queryByTestId("category-gl")).toBeNull();
    expect(within(list).queryAllByRole("combobox", { name: /GL code of/ })).toHaveLength(0);
  });

  it("a category's select shows once an active org-wide code exists and writes the code (an administrator's); asset categories have none", async () => {
    const rig = await createAdminRig(12211, {
      role: "admin",
      sites: [SITE_1],
      systemWrites: true,
    });
    const woCategory = await seed(rig, "category", {
      name: "Mechanical",
      applies_to: "work_order",
    });
    await seed(rig, "category", { name: "Packaging", applies_to: "asset" });
    // the site's own code is not offered to a category (a category is the organization's)
    await seed(rig, "gl_code", { site_id: SITE_1, code: "6200", name: "Site only" });
    render(<rig.App path="/settings/categories" routes={PAGES} />);
    await screen.findByTestId("categories-work_order", {}, SLOW);
    expect(screen.queryByTestId("category-gl")).toBeNull();
    const code = await seed(rig, "gl_code", { site_id: null, code: "6100", name: "Maintenance" });
    // the page's node pulls the new code when the connection comes back
    const select = await waitFor(() => {
      window.dispatchEvent(new Event("online"));
      return screen.getByTestId("category-gl") as HTMLSelectElement;
    }, SLOW);
    expect([...select.options].map((o) => o.text)).toEqual(["No GL code", "6100 · Maintenance"]);
    expect(within(screen.getByTestId("categories-asset")).queryByTestId("category-gl")).toBeNull();
    fireEvent.change(select, { target: { value: code } });
    await serverHas(
      () =>
        live(rig, "category").find((c) => c.entity_id === woCategory)?.fields.gl_code_id === code,
    );
    fireEvent.change(select, { target: { value: "" } });
    await serverHas(
      () =>
        live(rig, "category").find((c) => c.entity_id === woCategory)?.fields.gl_code_id === null,
    );
  });
});

/** A manager's plant for the purchase order and the work order: codes, a mapped category, a part, a PO. */
async function plant(rig: Rig) {
  const org = await seed(rig, "gl_code", { site_id: null, code: "6100", name: "Maintenance" });
  const spare = await seed(rig, "gl_code", { site_id: null, code: "6200", name: "Spare parts" });
  const contractors = await seed(rig, "gl_code", {
    site_id: SITE_1,
    code: "6300",
    name: "Contractors",
  });
  const woCategory = await seed(rig, "category", {
    name: "Mechanical",
    applies_to: "work_order",
    gl_code_id: org,
  });
  const partCategory = await seed(rig, "category", {
    name: "Bearings",
    applies_to: "part",
    gl_code_id: spare,
  });
  const room = await seed(rig, "storeroom", { site_id: SITE_1, name: "Storeroom", code: "MAIN" });
  const vendor = await seed(rig, "vendor", { site_id: SITE_1, name: "Valley Supply" });
  const bearing = await seed(rig, "part", {
    site_id: SITE_1,
    name: "Bearing 6204",
    code: "P-0002",
    unit: "pc",
    unit_cost: 5,
    category_id: partCategory,
  });
  const seal = await seed(rig, "part", {
    site_id: SITE_1,
    name: "Seal 40x62",
    code: "P-0003",
    unit: "pc",
    unit_cost: 5,
    category_id: partCategory,
  });
  const po = await seed(rig, "purchase_order", {
    site_id: SITE_1,
    vendor_id: vendor,
    status: "draft",
  });
  return { org, spare, contractors, woCategory, partCategory, room, vendor, bearing, seal, po };
}

describe("the purchase order page (contracts §122.10, §122.12)", { timeout: 90_000 }, () => {
  it("a line's select starts with the part's code; the lines show the resolved code; the note says what is left and never blocks Submit", async () => {
    const rig = await createRig(12221, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    // this year's budget: the site 1 000.00, the code 6200 100.00
    await seed(rig, "budget", { site_id: SITE_1, year: YEAR, gl_code_id: null, amount: 1000 });
    await seed(rig, "budget", { site_id: SITE_1, year: YEAR, gl_code_id: p.spare, amount: 100 });
    render(<rig.App path={`/purchase-orders/${p.po}`}>{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("po-add-line", {}, SLOW));
    const form = await screen.findByTestId("po-line-form");
    const gl = within(form).getByTestId("po-line-gl") as HTMLSelectElement;
    // the inherited option first; the org-wide codes and the site's own, not a deactivated one
    expect([...gl.options].map((o) => o.text)).toEqual([
      "From the part — 6200 · Spare parts",
      "6100 · Maintenance",
      "6200 · Spare parts",
      "6300 · Contractors",
    ]);
    fireEvent.change(within(form).getByTestId("po-line-part-select"), {
      target: { value: p.bearing },
    });
    fireEvent.change(within(form).getByTestId("po-line-price"), { target: { value: "5" } });
    fireEvent.change(within(form).getByTestId("po-line-qty-input"), { target: { value: "10" } });
    fireEvent.click(within(form).getByTestId("po-line-save"));
    await serverHas(() => live(rig, "purchase_order_line").length === 1);
    // inherits: nothing written for the code
    expect(live(rig, "purchase_order_line")[0]?.fields.gl_code_id ?? null).toBeNull();
    expect((await screen.findByTestId("po-line-gl-code")).textContent).toBe(
      "GL code: 6200 · Spare parts",
    );
    // 10 × 5.00 = 50.00 fits: left 1 000.00 of 1 000.00 and 100.00 for 6200
    const note = await screen.findByTestId("po-budget", {}, SLOW);
    expect(note.dataset.over).toBe("no");
    expect(note.textContent).toContain("Budget left this year: $1,000.00 of $1,000.00");
    expect(within(note).getByTestId("po-budget-code").textContent).toBe(
      "6200 Spare parts: $100.00 left",
    );

    // a second line, 30 seals at 5.00 = 150.00, takes 6200 past its 100.00 — said, never refused
    fireEvent.click(await screen.findByTestId("po-add-line", {}, SLOW));
    const form2 = await screen.findByTestId("po-line-form");
    fireEvent.change(within(form2).getByTestId("po-line-part-select"), {
      target: { value: p.seal },
    });
    fireEvent.change(within(form2).getByTestId("po-line-price"), { target: { value: "5" } });
    fireEvent.change(within(form2).getByTestId("po-line-qty-input"), { target: { value: "30" } });
    fireEvent.click(within(form2).getByTestId("po-line-save"));
    await serverHas(() => live(rig, "purchase_order_line").length === 2);
    await waitFor(() => expect(screen.getByTestId("po-budget").dataset.over).toBe("yes"), SLOW);
    expect(screen.getByTestId("po-budget-over").textContent).toBe(
      "This order is $100.00 over what is left of the budget.",
    );
    // Submit (Approve for a manager) is still there and not disabled
    const go = (screen.queryByTestId("po-submit") ??
      (await screen.findByTestId("po-approve"))) as HTMLButtonElement;
    expect(go.disabled).toBe(false);

    // a line's own code is a draft's override: written, and shown instead of the part's
    const line = live(rig, "purchase_order_line").find((l) => l.fields.part_id === p.seal);
    fireEvent.click((await screen.findAllByTestId("po-line-edit"))[1] as HTMLElement);
    const edit = await screen.findByTestId("po-line-gl");
    fireEvent.change(edit, { target: { value: p.contractors } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await serverHas(
      () =>
        live(rig, "purchase_order_line").find((l) => l.entity_id === line?.entity_id)?.fields
          .gl_code_id === p.contractors,
    );
  });
});

describe("the purchase order line's GL pick (review L5)", { timeout: 90_000 }, () => {
  async function draftWithLine(seedNo: number) {
    const rig = await createRig(seedNo, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const line = await seed(rig, "purchase_order_line", {
      site_id: SITE_1,
      purchase_order_id: p.po,
      part_id: p.bearing,
      storeroom_id: p.room,
      qty: 10,
      unit_price: 5,
    });
    render(<rig.App path={`/purchase-orders/${p.po}`}>{ROUTES}</rig.App>);
    await screen.findByTestId("po-line", {}, SLOW);
    return { rig, p, line };
  }
  const lineRow = (rig: Rig, id: string) =>
    live(rig, "purchase_order_line").find((l) => l.entity_id === id)?.fields;

  it("Edit opens on the line's own code each time: a cancelled pick is gone", async () => {
    const { p } = await draftWithLine(12261);
    fireEvent.click(await screen.findByTestId("po-line-edit"));
    const first = (await screen.findByTestId("po-line-gl")) as HTMLSelectElement;
    expect(first.value).toBe("");
    fireEvent.change(first, { target: { value: p.contractors } });
    expect((screen.getByTestId("po-line-gl") as HTMLSelectElement).value).toBe(p.contractors);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByTestId("po-line-edit"));
    expect(((await screen.findByTestId("po-line-gl")) as HTMLSelectElement).value).toBe("");
  });

  it("a Save that does not touch the pick does not send gl_code_id — another person's newer override survives", async () => {
    const { rig, p, line } = await draftWithLine(12262);
    fireEvent.click(await screen.findByTestId("po-line-edit"));
    await screen.findByTestId("po-line-gl");
    // while the form is open someone else gives the line its own code
    await seed(rig, "purchase_order_line", { gl_code_id: p.contractors }, "update", line);
    await waitFor(() => {
      window.dispatchEvent(new Event("online"));
      expect(screen.getByTestId("po-line-gl-code").textContent).toContain("6300");
    }, SLOW);
    const writes = vi.spyOn(PersistentClientNode.prototype, "localWrite");
    fireEvent.change(screen.getByTestId("po-line-edit-qty"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await serverHas(() => lineRow(rig, line)?.qty === 12);
    const sent = writes.mock.calls.map((c) => c[0]).find((w) => w.entity === "purchase_order_line");
    expect(sent?.payload).toEqual({ qty: 12, unit_price: 5 });
    expect(lineRow(rig, line)?.gl_code_id).toBe(p.contractors);
  });

  it("a Save that changes the pick sends it, and clearing it sends null", async () => {
    const { rig, p, line } = await draftWithLine(12263);
    const writes = vi.spyOn(PersistentClientNode.prototype, "localWrite");
    fireEvent.click(await screen.findByTestId("po-line-edit"));
    fireEvent.change(await screen.findByTestId("po-line-gl"), { target: { value: p.contractors } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await serverHas(() => lineRow(rig, line)?.gl_code_id === p.contractors);
    const sent = writes.mock.calls.map((c) => c[0]).find((w) => w.entity === "purchase_order_line");
    expect(sent?.payload).toMatchObject({ gl_code_id: p.contractors });
    // and back to the part's own code
    fireEvent.click(await screen.findByTestId("po-line-edit"));
    const again = (await screen.findByTestId("po-line-gl")) as HTMLSelectElement;
    expect(again.value).toBe(p.contractors);
    fireEvent.change(again, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await serverHas(() => (lineRow(rig, line)?.gl_code_id ?? null) === null);
  });
});

describe("Time & cost (contracts §122.10, §122.12)", { timeout: 90_000 }, () => {
  it("the work order shows its category's code; Add cost's select starts with it, a note says what is left, an override is written", async () => {
    const rig = await createRig(12231, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    await seed(rig, "budget", { site_id: SITE_1, year: YEAR, gl_code_id: null, amount: 1000 });
    await seed(rig, "budget", {
      site_id: SITE_1,
      year: YEAR,
      gl_code_id: p.contractors,
      amount: 300,
    });
    const wo = await seedWorkOrder(rig, { title: "Pump", category_id: p.woCategory });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByRole("region", { name: "Time & cost" }, SLOW);
    expect((await within(section).findByTestId("wo-gl")).textContent).toBe(
      "GL code: 6100 · Maintenance",
    );
    fireEvent.click(within(section).getByRole("button", { name: "Add cost…" }));
    const form = within(section).getByRole("form", { name: "Add cost" });
    const select = within(form).getByTestId("cost-gl") as HTMLSelectElement;
    expect(select.options[0]?.text).toBe("From the work order — 6100 · Maintenance");
    expect(within(form).queryByTestId("cost-budget-note")).toBeNull();
    fireEvent.change(within(form).getByLabelText("What for"), { target: { value: "Crane hire" } });
    // no amount yet: no note; 200.00 against the site's 1 000.00 (6100 has no row of its own)
    fireEvent.change(within(form).getByLabelText("Amount"), { target: { value: "200" } });
    const note = await within(form).findByTestId("cost-budget-note");
    expect(note.dataset.over).toBe("no");
    expect(note.textContent).toBe("$1,000.00 left of this year's budget for the site");
    // another code with a row of its own: judged against it
    fireEvent.change(select, { target: { value: p.contractors } });
    expect((await within(form).findByTestId("cost-budget-note")).textContent).toBe(
      "$300.00 left of this year's budget for 6300 · Contractors",
    );
    // 400.00 is above the 300.00 of the code: said — and Save still works
    fireEvent.change(within(form).getByLabelText("Amount"), { target: { value: "400" } });
    await waitFor(() =>
      expect(within(form).getByTestId("cost-budget-note").dataset.over).toBe("yes"),
    );
    expect(within(form).getByTestId("cost-budget-note").textContent).toContain(
      "This cost is above what is left of the budget.",
    );
    const save = within(form).getByRole("button", { name: "Save cost" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await serverHas(() =>
      [...rig.authority.store.scan("additional_cost")].some(
        (c) => c.cls === "row" && c.fields.gl_code_id === p.contractors && c.fields.amount === 400,
      ),
    );
    expect((await within(section).findByTestId("wo-cost-gl")).textContent).toContain(
      "6300 · Contractors",
    );
  });
});

describe("Reports → Budget (contracts §122.11)", { timeout: 120_000 }, () => {
  /** Spend on the main site: labour 80.00 on 6100 and a 300.00 crane on 6300 against a 100.00 budget. */
  async function reportPlant(rig: Rig) {
    const p = await plant(rig);
    await seed(rig, "budget", { site_id: SITE_1, year: YEAR, gl_code_id: null, amount: 1000 });
    await seed(rig, "budget", {
      site_id: SITE_1,
      year: YEAR,
      gl_code_id: p.contractors,
      amount: 100,
    });
    const wo = await seedWorkOrder(rig, { title: "Pump", category_id: p.woCategory });
    const at = Date.UTC(YEAR, 0, 15, 12);
    await seed(
      rig,
      "labor_entry",
      {
        site_id: SITE_1,
        work_order_id: wo,
        person_id: rig.person.actor_id,
        minutes: 120,
        rate_at: 40,
        worked_on: at,
        at,
      },
      "append",
    );
    await seed(
      rig,
      "additional_cost",
      {
        site_id: SITE_1,
        work_order_id: wo,
        amount: 300,
        label: "Crane",
        gl_code_id: p.contractors,
        at: at + 1,
      },
      "append",
    );
    return { ...p, wo };
  }

  it("a site: by code with «Over by», by month with a cumulative total, a year select, the notes; the files in plain numbers", async () => {
    const rig = await createRig(12241, { role: "manager", systemWrites: true });
    await reportPlant(rig);
    const saved: Array<{ name: string; blob: Blob }> = [];
    const blobs = new Map<string, Blob>();
    URL.createObjectURL = vi.fn((blob: Blob) => {
      const href = `blob:budget-${blobs.size}`;
      blobs.set(href, blob);
      return href;
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      const blob = blobs.get(this.href);
      if (blob) saved.push({ name: this.download, blob });
    });
    render(<rig.App path="/reports">{ROUTES}</rig.App>);
    const block = await screen.findByTestId("report-budget", {}, SLOW);
    const byGl = await within(block).findByTestId("budget-by-gl", {}, SLOW);
    await waitFor(() => expect(within(byGl).getAllByRole("row").length).toBeGreaterThan(3), SLOW);
    const rows = within(byGl)
      .getAllByRole("row")
      .slice(1)
      .map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
    // 6100: labour 2 h × 40.00 = 80.00; 6300: 300.00 of 100.00 → over; the site's total 1 000.00 − 380.00
    const byCode = (code: string) => rows.find((r) => r[0] === code);
    expect(byCode("6100")?.slice(1, 4)).toEqual(["Maintenance", "", "$80.00"]);
    expect(byCode("6300")?.slice(2, 6)).toEqual(["$100.00", "$300.00", "$0.00", "Over by $200.00"]);
    expect(rows.at(-1)).toEqual(["Site total", "", "$1,000.00", "$380.00", "$0.00", "$620.00"]);
    expect(within(byGl).getAllByTestId("budget-over")).toHaveLength(1);
    // by month: twelve months and a total; the cumulative runs
    const byMonth = within(block).getByTestId("budget-by-month");
    const months = within(byMonth).getAllByRole("row").slice(1);
    expect(months).toHaveLength(13);
    expect([...(months[0]?.querySelectorAll("td") ?? [])].map((c) => c.textContent)).toEqual([
      `${YEAR}-01`,
      "$80.00",
      "$300.00",
      "$0.00",
      "$380.00",
      "$380.00",
    ]);
    // nothing was used here: no line about parts used and never received
    expect(within(block).queryByTestId("budget-unreceived")).toBeNull();
    // the notes: parts count when received; the completeness counts the lines
    expect(within(block).getAllByTestId("budget-notes")[0]?.textContent).toBe(
      "Parts count when they are received, with or without a purchase order, not when they are used. The opening stock of an import is not counted. This differs on purpose from Spend by month, which counts only receipts against purchase orders.",
    );
    // the CSV: plain numbers, the site and the year in the name
    fireEvent.click(
      within(within(block).getByTestId("report-budget-by-gl")).getByRole("button", {
        name: "Export as CSV",
      }),
    );
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.name).toMatch(new RegExp(`^lkup-budget-by-gl-[a-z0-9-]+-${YEAR}\\.csv$`));
    const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      await saved[0]?.blob.arrayBuffer(),
    );
    expect(csv.split("\r\n")[0]).toBe("﻿GL code,Name,Budget,Spent,Committed,Remaining");
    expect(csv).toContain("6300,Contractors,100.00,300.00,0.00,-200.00");
    expect(csv).toContain("Site total,,1000.00,380.00,0.00,620.00");
    // another year: no spend, the committed column says it is not counted
    fireEvent.change(within(block).getByTestId("budget-year-select"), {
      target: { value: String(YEAR - 1) },
    });
    const past = await within(block).findByTestId("budget-by-gl");
    await waitFor(() =>
      expect(within(past).getAllByRole("row").at(-1)?.textContent).toContain("—"),
    );
  });

  // Review M3 of §122: parts count when received, so a plant that only consumes read zero parts spend
  // and nothing said how much was missing; the block says it, per site and year.
  it("a site: the value of parts used that were never received here is said; another year has none", async () => {
    const rig = await createRig(12244, { role: "manager", systemWrites: true });
    const p = await reportPlant(rig);
    // 4 bearings used at 5.00, 1 of them received (5.00): 15.00 missing; the seals used and received in full
    const at = Date.UTC(YEAR, 0, 20, 12);
    const move = (part: string, delta: number, reason: string, extra = {}) =>
      seed(
        rig,
        "inventory_movement",
        {
          site_id: SITE_1,
          part_id: part,
          storeroom_id: p.room,
          delta,
          reason,
          unit_cost_at: 5,
          at,
          ...extra,
        },
        "append",
      );
    await move(p.bearing, -4, "consumption", { work_order_id: p.wo });
    await move(p.bearing, 1, "receipt");
    await move(p.seal, -2, "consumption", { work_order_id: p.wo });
    await move(p.seal, 2, "receipt");
    render(<rig.App path="/reports">{ROUTES}</rig.App>);
    const block = await screen.findByTestId("report-budget", {}, SLOW);
    const line = await within(block).findByTestId("budget-unreceived", {}, SLOW);
    expect(line.textContent).toBe(
      "Parts used that were never received here: $15.00 — not counted in the budget",
    );
    expect(within(block).getAllByTestId("budget-unreceived")).toHaveLength(1);
    // the budget itself counts the 15.00 received, not the 20.00 + 10.00 used
    const byGl = within(block).getByTestId("budget-by-gl");
    expect(within(byGl).getAllByRole("row").at(-1)?.textContent).toContain("$395.00");
    // another year: nothing used there, no line
    fireEvent.change(within(block).getByTestId("budget-year-select"), {
      target: { value: String(YEAR - 1) },
    });
    await waitFor(() => expect(within(block).queryByTestId("budget-unreceived")).toBeNull());
  });

  it("all sites: a line for each site that used parts it never received, in its own currency", async () => {
    const rig = await createRig(12245, {
      role: "manager",
      systemWrites: true,
      siteRoles: { [SITE_1]: "manager", [SITE_2]: "manager" },
    });
    const p = await plant(rig);
    await seed(rig, "site", { currency: "EUR" }, "update", SITE_2);
    await seed(rig, "budget", { site_id: SITE_1, year: YEAR, gl_code_id: null, amount: 1000 });
    await seed(rig, "budget", { site_id: SITE_2, year: YEAR, gl_code_id: null, amount: 500 });
    const wo = await seedWorkOrder(rig, { title: "Pump" });
    await seed(
      rig,
      "inventory_movement",
      {
        site_id: SITE_1,
        part_id: p.bearing,
        storeroom_id: p.room,
        delta: -3,
        reason: "consumption",
        work_order_id: wo,
        unit_cost_at: 5,
        at: Date.UTC(YEAR, 0, 20, 12),
      },
      "append",
    );
    render(<rig.App path="/reports">{ROUTES}</rig.App>);
    const block = await screen.findByTestId("report-budget", {}, SLOW);
    await within(block).findByTestId("budget-by-site", {}, SLOW);
    const lines = await within(block).findAllByTestId("budget-unreceived", {}, SLOW);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.textContent).toMatch(
      /^.+ · Parts used that were never received here: \$15\.00 — not counted in the budget$/,
    );
  });

  it("all sites: a site without a budget is in no total, and a note under the table names what it spent", async () => {
    const rig = await createRig(12246, {
      role: "manager",
      systemWrites: true,
      siteRoles: { [SITE_1]: "manager", [SITE_2]: "manager" },
    });
    await seed(rig, "budget", { site_id: SITE_1, year: YEAR, gl_code_id: null, amount: 1000 });
    const wo1 = await seedWorkOrder(rig, { title: "Pump" });
    const wo2 = await seedWorkOrder(rig, { title: "Press", site_id: SITE_2 });
    const at = Date.UTC(YEAR, 0, 15, 12);
    const cost = (site: string, wo: string, amount: number) =>
      seed(
        rig,
        "additional_cost",
        { site_id: site, work_order_id: wo, amount, label: "Crane", at },
        "append",
      );
    await cost(SITE_1, wo1, 100);
    await cost(SITE_2, wo2, 5000);
    render(<rig.App path="/reports">{ROUTES}</rig.App>);
    const table = await screen.findByTestId("budget-by-site", {}, SLOW);
    await waitFor(
      () => expect(within(table).getAllByRole("row").length).toBeGreaterThanOrEqual(4),
      SLOW,
    );
    const rows = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
    // the total row is the budgeted site: Budget 1 000.00, Spent 100.00, Remaining 900.00
    expect(rows.find((r) => r[0] === "Total (USD)")?.slice(2)).toEqual([
      "$1,000.00",
      "$100.00",
      "$0.00",
      "$900.00",
    ]);
    const note = await screen.findByTestId("budget-unbudgeted", {}, SLOW);
    expect(note.textContent).toMatch(
      /^Spent at sites without a budget, not in the totals: .+ \$5,000\.00$/,
    );
  });

  it("all sites: a line per site in its own currency and a total per currency, never across them", async () => {
    const rig = await createRig(12242, {
      role: "manager",
      systemWrites: true,
      siteRoles: { [SITE_1]: "manager", [SITE_2]: "manager" },
    });
    await seed(rig, "site", { currency: "EUR" }, "update", SITE_2);
    await seed(rig, "budget", { site_id: SITE_1, year: YEAR, gl_code_id: null, amount: 1000 });
    await seed(rig, "budget", { site_id: SITE_2, year: YEAR, gl_code_id: null, amount: 500 });
    render(<rig.App path="/reports">{ROUTES}</rig.App>);
    const table = await screen.findByTestId("budget-by-site", {}, SLOW);
    await waitFor(
      () => expect(within(table).getAllByRole("row").length).toBeGreaterThanOrEqual(5),
      SLOW,
    );
    const rows = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
    expect(rows.map((r) => r[0])).toEqual(expect.arrayContaining(["Total (EUR)", "Total (USD)"]));
    const total = (c: string) => rows.find((r) => r[0] === `Total (${c})`);
    expect(total("USD")?.[2]).toBe("$1,000.00");
    expect(total("EUR")?.[2]).toMatch(/500\.00/);
    // two totals, never one across the currencies
    expect(rows.filter((r) => r[0]?.startsWith("Total ("))).toHaveLength(2);
  });

  it("a person who is not shown costs at a site sees no budget block there", async () => {
    const rig = await createRig(12243, { role: "viewer", systemWrites: true });
    render(<rig.App path="/reports">{ROUTES}</rig.App>);
    await screen.findByTestId("reports-filters", {}, { timeout: 3000 }).catch(() => null);
    expect(screen.queryByTestId("report-budget")).toBeNull();
  });
});

describe("the words of a refusal (contracts §122.8, §122.14)", () => {
  async function wordsIn(locale: "en" | "es") {
    await activateLocale(locale);
    const rig = await createRig(locale === "en" ? 12251 : 12252);
    const out: { words?: ReturnType<typeof useReasonWords> } = {};
    function Probe() {
      out.words = useReasonWords();
      return null;
    }
    render(
      <rig.App>
        <Probe />
      </rig.App>,
    );
    cleanup();
    return out.words as ReturnType<typeof useReasonWords>;
  }

  it("each of the five has a sentence in English and in Spanish; a code of another site is the section's", async () => {
    const cases = [
      ["gl_code_taken", "gl_code"],
      ["gl_code_scope_fixed", "gl_code"],
      ["gl_code_out_of_scope", "category"],
      ["budget_duplicate", "budget"],
      ["budget_key_fixed", "budget"],
    ] as const;
    // The words are read while their locale is active: `t` follows the global locale at call time.
    const read = async (locale: "en" | "es") => {
      const words = await wordsIn(locale);
      return cases.map(([code, entity]) => words(entity, parseReason(code)));
    };
    const en = await read("en");
    const es = await read("es");
    cases.forEach(([code], i) => {
      expect(en[i], code).not.toBe("");
      expect(es[i], code).not.toBe(en[i]);
    });
    expect(en[2]).toBe("This GL code belongs to another site.");
    expect(es[2]).toBe("Este código contable es de otro sitio.");
  });
});
