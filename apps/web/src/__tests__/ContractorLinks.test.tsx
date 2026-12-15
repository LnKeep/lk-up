// Contractor links on screen (contracts §99.7): the work order's Contractor link section for a
// manager at its site (the links from the server, Make a link with a vendor or a name and the URL
// shown once with Copy, Revoke; «Available online only» offline), nothing at all for a technician;
// the timeline names a contractor's comment «Acme Electric (contractor link)»; the People page
// leaves contractors out; the contractor's page `/c/:token` — the plain text of an ended link, the
// work order with Start, a refusal worded, nothing of the replica touched.

import { I18nProvider } from "@lingui/react";
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import {
  type ContractorLinkSummary,
  ContractorLinksApi,
  ContractorLinksApiContext,
  type ContractorView,
} from "../lib/contractor-links.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ContractorPage } from "../pages/ContractorPage.tsx";
import { PeoplePage } from "../pages/settings/PeoplePage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { type AdminRig, addPerson, createAdminRig, fakeFetch, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const T0 = Date.UTC(2026, 9, 2, 15, 0, 0);
const DAY = 86_400_000;
const TOKEN = "a".repeat(43);

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

async function workOrder(rig: AdminRig, extra: Record<string, unknown> = {}): Promise<string> {
  const id = rig.node.node.newId();
  await rig.node.localWrite({
    entity: "work_order",
    entity_id: id,
    kind: "create",
    payload: { site_id: SITE_1, title: "Replace the contactor", status: "open", ...extra },
  });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  return id;
}

function renderWo(rig: AdminRig, api: ContractorLinksApi, path: string, routes?: ReactNode) {
  render(
    <ContractorLinksApiContext.Provider value={api}>
      <rig.App
        path={path}
        routes={routes ?? <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />}
      />
    </ContractorLinksApiContext.Provider>,
  );
}

describe("the work order's Contractor link section (contracts §99.7)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setOnline(true);
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    setOnline(true);
  });

  it("a manager lists the links, makes one (shown once, Copy) and revokes one", async () => {
    const rig = await createAdminRig(9901, { role: "manager", sites: [SITE_1] });
    const wo = await workOrder(rig);
    let links: ContractorLinkSummary[] = [
      {
        id: "L1",
        name: "Bob's Wiring",
        vendor_id: null,
        created_by: rig.person.actor_id,
        created_at: T0,
        expires_at: T0 + 7 * DAY,
        revoked_at: null,
        last_used_at: null,
        live: true,
      },
    ];
    const fake = fakeFetch((c) => {
      if (c.method === "GET" && c.path === `/api/work-orders/${wo}/contractor-links`) {
        return { status: 200, body: { links } };
      }
      if (c.method === "POST" && c.path === `/api/work-orders/${wo}/contractor-links`) {
        return {
          status: 201,
          body: {
            id: "L2",
            token: TOKEN,
            path: `/c/${TOKEN}`,
            url: `https://plant.example:8434/c/${TOKEN}`,
            expires_at: T0 + 3 * DAY,
            person_id: "P2",
          },
        };
      }
      if (c.method === "DELETE" && c.path === "/api/contractor-links/L1") {
        links = links.map((l) => ({ ...l, live: false, revoked_at: T0 }));
        return { status: 204 };
      }
      return undefined;
    });
    renderWo(rig, new ContractorLinksApi({ fetch: fake.fetch }), `/work-orders/${wo}`);
    const section = await screen.findByTestId("contractor-links");
    expect(within(section).getByRole("heading").textContent).toBe("Contractor link");
    const row = await within(section).findByTestId("contractor-link-row");
    expect(row.textContent).toContain("Bob's Wiring");
    expect(row.textContent).toContain("Not opened yet");

    // Make a link: a name, three days → the URL once, with Copy
    fireEvent.click(within(section).getByTestId("contractor-link-make"));
    const dialog = await screen.findByTestId("contractor-link-dialog");
    fireEvent.click(within(dialog).getByTestId("contractor-link-save"));
    expect(await within(dialog).findByText("Choose a vendor or type a name.")).toBeTruthy();
    fireEvent.change(within(dialog).getByTestId("contractor-link-name"), {
      target: { value: "Acme Electric" },
    });
    fireEvent.change(within(dialog).getByTestId("contractor-link-days"), {
      target: { value: "3" },
    });
    fireEvent.click(within(dialog).getByTestId("contractor-link-save"));
    const made = await screen.findByTestId("contractor-link-made");
    expect((within(made).getByTestId("contractor-link-url") as HTMLInputElement).value).toBe(
      `https://plant.example:8434/c/${TOKEN}`,
    );
    expect(made.textContent).toContain("Shown once.");
    const post = fake.calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ name: "Acme Electric", expires_days: 3 });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    fireEvent.click(within(made).getByTestId("contractor-link-copy"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(`https://plant.example:8434/c/${TOKEN}`),
    );
    fireEvent.click(within(made).getByTestId("contractor-link-done"));
    await waitFor(() => expect(screen.queryByTestId("contractor-link-made")).toBeNull());

    // Revoke
    fireEvent.click(await within(section).findByTestId("contractor-link-revoke"));
    await waitFor(() =>
      expect(within(section).getByTestId("contractor-link-row").textContent).toContain("Revoked"),
    );
    expect(fake.calls.some((c) => c.method === "DELETE")).toBe(true);
    // nothing of the links is in the replica or the queue
    expect(rig.node.node.pendingOps()).toEqual([]);

    // offline: online only
    setOnline(false);
    expect((await within(section).findByTestId("contractor-links-offline")).textContent).toContain(
      "Available online only.",
    );
  });

  it("a technician sees no section and the server is asked nothing", async () => {
    const rig = await createAdminRig(9902, { role: "technician", sites: [SITE_1] });
    const wo = await workOrder(rig, { assignee_id: rig.person.actor_id });
    const fake = fakeFetch(() => ({ status: 403, body: { error: "forbidden" } }));
    renderWo(rig, new ContractorLinksApi({ fetch: fake.fetch }), `/work-orders/${wo}`);
    expect(await screen.findByRole("heading", { level: 1 })).toBeTruthy();
    expect(screen.queryByTestId("contractor-links")).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  it("the timeline names a contractor's comment; the People page leaves contractors out", async () => {
    const rig = await createAdminRig(9903, { systemWrites: true });
    const wo = await workOrder(rig);
    await addPerson(rig, "Tom Tech", "technician", SITE_1);
    const contractor = rig.system.newId();
    const { system } = rig;
    const res = await rig.authority.push(
      [
        await system.op("person", contractor, "create", {
          name: "Acme Electric",
          kind: "contractor",
          contractor_site_id: SITE_1,
        }),
        await system.rawOp("comment", system.newId(), "append", {
          entity: "work_order",
          entity_id: wo,
          body: "On site now",
          by: contractor,
          at: rig.clock.now(),
        }),
      ],
      { node_id: system.node_id },
    );
    expect(res.rejected).toEqual([]);
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    const fake = fakeFetch(() => ({ status: 200, body: { links: [] } }));
    renderWo(rig, new ContractorLinksApi({ fetch: fake.fetch }), `/work-orders/${wo}`);
    const timeline = await screen.findByTestId("wo-timeline");
    await waitFor(() => expect(timeline.textContent).toContain("Acme Electric (contractor link)"));
    cleanup();
    renderWo(
      rig,
      new ContractorLinksApi({ fetch: fake.fetch }),
      "/settings/people",
      <Route path="/settings/people" element={<PeoplePage />} />,
    );
    expect(await screen.findByText("Tom Tech")).toBeTruthy();
    expect(screen.queryByText("Acme Electric")).toBeNull();
  });
});

function view(extra: Partial<ContractorView> = {}): ContractorView {
  return {
    org_name: "Demo Plant",
    link: { name: "Acme Electric", expires_at: T0 + 7 * DAY },
    work_order: {
      number: "WO-12",
      title: "Replace the contactor",
      status: "open",
      priority: "high",
      due_at: null,
      description: "Line 2 panel trips.",
      asset: { name: "Panel 3", code: "A-0003", location: "Plant / Hall A" },
      site_name: "Plant A",
      require_scan: false,
      round: false,
    },
    checklist: {
      items: [
        {
          id: "i1",
          label: "Breaker off",
          kind: "pass_fail",
          required: true,
          unit: null,
          min: null,
          max: null,
          visible: true,
          answer: null,
        },
      ],
    },
    photos: [],
    documents: [],
    comments: [],
    can: { start: true, done: false, comment: true, photo: true, answer: true },
    ...extra,
  };
}

function renderPage() {
  render(
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={[`/c/${TOKEN}`]}>
        <Routes>
          <Route path="/c/:token" element={<ContractorPage />} />
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("the contractor's page /c/:token (contracts §99.5)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("an ended link shows one plain sentence and nothing else", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => json(404, { error: "link_inactive" }));
    renderPage();
    const box = await screen.findByTestId("contractor-inactive");
    expect(box.textContent).toContain("This link is no longer active.");
    expect(screen.queryByTestId("contractor")).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/contractor/${TOKEN}`);
    expect(init.credentials).toBe("omit");
  });

  it("shows the work order, starts it and words a refusal", async () => {
    let current = view();
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      });
      if (method === "GET") return json(200, current);
      if (url.endsWith("/start")) {
        current = view({
          work_order: { ...current.work_order, status: "in_progress" },
          can: { start: false, done: true, comment: true, photo: true, answer: true },
        });
        return json(200, { ok: true });
      }
      if (url.endsWith("/done")) {
        return json(409, { error: "refused", reason: "checklist_incomplete: i1" });
      }
      return json(404, { error: "link_inactive" });
    });
    renderPage();
    const page = await screen.findByTestId("contractor");
    expect(screen.getByTestId("contractor-title").textContent).toBe("Replace the contactor");
    expect(page.textContent).toContain("Work order WO-12");
    expect(page.textContent).toContain("A-0003 · Panel 3");
    expect(page.textContent).toContain("Plant / Hall A");
    expect(page.textContent).toContain("Breaker off *");
    fireEvent.click(screen.getByTestId("contractor-start"));
    await screen.findByTestId("contractor-done");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/start"))).toBe(true);
    fireEvent.click(screen.getByTestId("contractor-done"));
    fireEvent.change(screen.getByTestId("contractor-cause"), { target: { value: "Worn" } });
    fireEvent.click(screen.getByTestId("contractor-done-confirm"));
    expect((await screen.findByTestId("contractor-message")).textContent).toBe(
      "Answer the required checklist items first.",
    );
    expect(calls.find((c) => c.url.endsWith("/done"))?.body).toEqual({ cause: "Worn" });
  });

  it("answers Pass and sends a note", async () => {
    let current = view();
    const posts: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "GET") return json(200, current);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      posts.push({ url, body });
      if (url.endsWith("/answers")) {
        const items = current.checklist?.items ?? [];
        current = view({
          checklist: { items: items.map((i) => ({ ...i, answer: { pass: true } })) },
        });
      }
      if (url.endsWith("/comments")) {
        current = { ...current, comments: [{ body: (body as { body: string }).body, at: T0 }] };
      }
      return json(200, { ok: true });
    });
    renderPage();
    await screen.findByTestId("contractor");
    fireEvent.click(screen.getByTestId("contractor-pass"));
    await waitFor(() =>
      expect(screen.getByTestId("contractor-item-answer").textContent).toBe("Pass"),
    );
    fireEvent.change(screen.getByTestId("contractor-comment"), {
      target: { value: "Parts on order" },
    });
    fireEvent.click(screen.getByTestId("contractor-comment-send"));
    expect((await screen.findByTestId("contractor-comment-list")).textContent).toContain(
      "Parts on order",
    );
    expect(posts.map((p) => p.body)).toEqual([
      { item_id: "i1", pass: true },
      { body: "Parts on order" },
    ]);
  });
});
