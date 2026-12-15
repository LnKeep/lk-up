// `/search?q=` (contracts §42): the replica searched on the device — an asset by its serial, a
// work order by its number, a part by its bin — grouped, the match highlighted, the keyboard
// moving through the rows and Enter opening one, "Show all" past twenty per group; the header
// field of the shell leads here.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SearchPage } from "../pages/SearchPage.tsx";
import { HeaderSearch } from "../shell/HeaderSearch.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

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

function Where() {
  const { pathname } = useLocation();
  return <h1>Opened {pathname}</h1>;
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("Search (contracts §42)", { timeout: 40_000 }, () => {
  it("finds an asset by serial and a work order by number, highlights, groups, and opens with the keyboard", async () => {
    const rig = await createRig(770, "technician");
    const filler = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Filler 3",
      code: "A-0003",
      serial: "SN-77-X",
      manufacturer: "Krones",
    });
    await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Capper", code: "A-0004" });
    const wo = await seedWorkOrder(rig, {
      title: "Filler belt torn",
      asset_id: filler,
      description: "Left side",
    });
    const woNumber = String(rig.authority.store.get("work_order", wo)?.fields.number);
    await seedBySystem(rig, "part", {
      site_id: SITE_1,
      name: "Drive belt",
      code: "P-0001",
      bin: "B-07",
    });

    render(
      <rig.App path="/search?q=fil">
        <Routes>
          <Route path="/search" element={<SearchPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </rig.App>,
    );
    // "fil" is a prefix of Filler: the asset and the work order, grouped
    const assets = await screen.findByTestId("search-assets", {}, SLOW);
    const hrefs = (group: HTMLElement) =>
      within(group)
        .getAllByRole("link")
        .map((a) => a.getAttribute("href"));
    expect(hrefs(assets)).toEqual([`/assets/${filler}`]);
    expect(assets.textContent).toContain("A-0003Filler 3Krones · SN-77-X");
    const workOrders = screen.getByTestId("search-work_orders");
    expect(hrefs(workOrders)).toEqual([`/work-orders/${wo}`]);
    expect(workOrders.textContent).toContain("Filler belt torn");
    expect(screen.queryByTestId("search-parts")).toBeNull();
    // the match is highlighted: the whole matched token
    const marks = within(assets).getAllByText("Filler", { selector: "mark" });
    expect(marks.length).toBeGreaterThan(0);

    // by serial: a code, exactly, any case
    const input = screen.getByTestId("search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "sn-77-x" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() => expect(screen.queryByTestId("search-work_orders")).toBeNull());
    expect(within(screen.getByTestId("search-assets")).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByTestId("search-assets").textContent).toContain("Krones · SN-77-X");

    // by work-order number; a partial number finds nothing
    fireEvent.change(input, { target: { value: woNumber } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() => expect(screen.queryByTestId("search-assets")).toBeNull());
    expect(screen.getByTestId("search-work_orders")).toBeTruthy();
    // another number: exact, so WO-6 never finds WO-1 (and "WO" alone would, by prefix)
    const other = woNumber.replace(/\d+$/, (n) => String(Number(n) + 5));
    fireEvent.change(input, { target: { value: other } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() => expect(screen.queryByTestId("search-work_orders")).toBeNull());
    expect(screen.getByText(`Nothing found for “${other}”`)).toBeTruthy();

    // a part by its bin
    fireEvent.change(input, { target: { value: "b-07" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    const parts = await screen.findByTestId("search-parts");
    expect(parts.textContent).toContain("Drive belt");
    expect(within(parts).getAllByText("B-07", { selector: "mark" }).length).toBeGreaterThan(0);

    // the keyboard: down moves to the first row, Enter opens it
    fireEvent.change(input, { target: { value: "fil" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await screen.findByTestId("search-assets");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const first = screen.getByTestId("search-assets").querySelector("li");
    expect(first?.getAttribute("data-active")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(first?.id);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(first?.getAttribute("data-active")).toBeNull();
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("heading", { name: `Opened /assets/${filler}` })).toBeTruthy();
  });

  it("shows twenty per group with Show all, and says when nothing matches", async () => {
    const rig = await createRig(771, "manager");
    for (let i = 1; i <= 23; i++) {
      await seedBySystem(rig, "location", { site_id: SITE_1, name: `Hall ${i}`, code: `H-${i}` });
    }
    render(
      <rig.App path="/search?q=hall">
        <Routes>
          <Route path="/search" element={<SearchPage />} />
        </Routes>
      </rig.App>,
    );
    const locations = await screen.findByTestId("search-locations", {}, SLOW);
    await waitFor(() => expect(within(locations).getAllByRole("listitem")).toHaveLength(20));
    expect(locations.textContent).toContain("23");
    fireEvent.click(within(locations).getByTestId("search-locations-all"));
    await waitFor(() =>
      expect(within(screen.getByTestId("search-locations")).getAllByRole("listitem")).toHaveLength(
        23,
      ),
    );
    expect(screen.getByRole("link", { name: "← All results" })).toBeTruthy();

    const input = screen.getByTestId("search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz-nothing" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(await screen.findByText("Nothing found for “zzz-nothing”")).toBeTruthy();
  });

  it("contracts §72: a part with a typo on the device; the server's parts while the replica has none", async () => {
    const rig = await createRig(773, { role: "technician", systemWrites: true });
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/parts/search")) return new Response(null, { status: 404 });
      asked.push(url);
      return new Response(
        JSON.stringify({
          engine: "fts5",
          results: [
            {
              id: "01J9SERVERPART000000000000",
              site_id: SITE_1,
              code: "P-0900",
              name: "Ball bearing 6204-2RS",
              manufacturer: "SKF",
              manufacturer_part_no: "6204-2RSH",
              bin: "A-01",
              unit: "pc",
              match: "text",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    render(
      <rig.App path="/search?q=berring">
        <Routes>
          <Route path="/search" element={<SearchPage />} />
        </Routes>
      </rig.App>,
    );
    // no part on the device yet: the server's answer fills the Parts group
    const fromServer = await screen.findByTestId("search-parts", {}, SLOW);
    expect(fromServer.textContent).toContain("P-0900");
    expect(asked[0]).toContain("q=berring");
    // once the replica holds parts, the device answers alone (offline too) — the typo included
    await seedBySystem(rig, "part", {
      site_id: SITE_1,
      name: "Ball bearing 6205-2RS",
      code: "P-0001",
    });
    await waitFor(() => {
      // wake the provider's own sync loop: the part reaches its replica
      window.dispatchEvent(new Event("online"));
      const parts = screen.getByTestId("search-parts");
      expect(parts.textContent).toContain("P-0001");
      expect(parts.textContent).not.toContain("P-0900");
    }, SLOW);
    expect(within(screen.getByTestId("search-parts")).getByText("bearing").tagName).toBe("MARK");
  });

  it("the header field opens /search with the query", async () => {
    const rig = await createRig(772, "operator");
    render(
      <rig.App path="/">
        <Routes>
          <Route
            path="/"
            element={
              <>
                <HeaderSearch />
                <h1>Home</h1>
              </>
            }
          />
          <Route path="/search" element={<SearchPage />} />
        </Routes>
      </rig.App>,
    );
    const field = await screen.findByTestId("header-search", {}, SLOW);
    fireEvent.change(field, { target: { value: "A-0042" } });
    fireEvent.submit(field.closest("form") as HTMLFormElement);
    expect(await screen.findByRole("heading", { level: 1, name: "Search" })).toBeTruthy();
    expect((screen.getByTestId("search-input") as HTMLInputElement).value).toBe("A-0042");
  });
});
