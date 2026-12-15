// The requester's «Did it help?» on screen (contracts §107.6): the bell asks the reporter under the
// done notice — No with a note writes one answer and thanks them; the request page asks while open,
// then says what was answered (the reporter's words; «Requester's answer» for the site's manager,
// nothing for a technician) and names the follow-up; a follow-up request says where it comes from;
// the public page `/s/:token` — an ended link, the question, Yes, «answered already»; the
// Organization switch; and the contractor link dialog's insurance warning (contracts §101.8).

import { I18nProvider } from "@lingui/react";
import { woStatusWrites } from "@lkup/sync";
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { ContractorLinksApi, ContractorLinksApiContext } from "../lib/contractor-links.ts";
import { clearSessionToken } from "../lib/session.ts";
import { NotificationsPage } from "../pages/NotificationsPage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { SurveyPage } from "../pages/SurveyPage.tsx";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { type AdminRig, createAdminRig, fakeFetch, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const TOKEN = "s".repeat(43);

/** Ops of the stand's system admin (the server's stand-in), pushed and synced to the device. */
async function systemPush(
  rig: AdminRig,
  build: (sys: AdminRig["system"]) => Promise<Array<Awaited<ReturnType<AdminRig["system"]["op"]>>>>,
): Promise<void> {
  rig.clock.advance(1000);
  const res = await rig.authority.push(await build(rig.system), {
    node_id: rig.system.node_id,
  });
  expect(res.rejected).toEqual([]);
  await rig.loop.syncNow();
  await rig.loop.syncNow();
}

/** A request by `reporter`, accepted into a work order that is then done; and the done notice. */
async function doneRequest(
  rig: AdminRig,
  reporter: string,
  extra: Record<string, unknown> = {},
): Promise<{ req: string; wo: string }> {
  const sys = rig.system;
  const req = sys.newId();
  const wo = sys.newId();
  await systemPush(rig, async (s) => [
    await s.op("request", req, "create", {
      site_id: SITE_1,
      title: "Belt squeals",
      reporter_id: reporter,
      ...extra,
    }),
    await s.op("work_order", wo, "create", {
      site_id: SITE_1,
      title: "Belt squeals",
      status: "open",
      source_request_id: req,
    }),
    await s.op("request", req, "update", { status: "accepted", work_order_id: wo }),
  ]);
  for (const [from, to] of [
    ["open", "in_progress"],
    ["in_progress", "done"],
  ] as const) {
    await systemPush(rig, async (s) =>
      Promise.all(
        woStatusWrites({
          workOrderId: wo,
          from,
          to,
          personId: rig.system.actor.actor_id,
          now: rig.clock.now(),
        }).map((w) => s.op(w.entity, w.entity_id ?? s.newId(), w.kind, w.payload)),
      ),
    );
  }
  await systemPush(rig, async (s) => [
    await s.op("notification", s.newId(), "create", {
      person_id: reporter,
      kind: "wo_done",
      entity: "request",
      entity_id: req,
      params: { number: "WO-1", title: "Belt squeals", request_number: "REQ-1" },
      read_at: null,
    }),
  ]);
  return { req, wo };
}

function answers(rig: AdminRig) {
  return [...rig.authority.store.scan("request_feedback")].map((s) => s.fields);
}

describe("«Did it help?» in the app (contracts §107.6)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
  });

  it("the bell asks the reporter; No with a note writes one answer and thanks them", async () => {
    const rig = await createAdminRig(10701, {
      role: "operator",
      sites: [SITE_1],
      systemWrites: true,
    });
    const pair = await doneRequest(rig, rig.person.actor_id);
    render(<rig.App path="/notifications">{<NotificationsPage />}</rig.App>);
    const card = await screen.findByTestId("request-survey");
    expect(card.textContent).toContain("Did it help?");
    fireEvent.click(within(card).getByTestId("request-survey-no"));
    fireEvent.change(await screen.findByTestId("request-survey-note"), {
      target: { value: "  Still squeals at night  " },
    });
    fireEvent.click(screen.getByTestId("request-survey-send"));
    expect((await screen.findByTestId("request-survey-thanks")).textContent).toBe(
      "Thank you. Maintenance will look at it again.",
    );
    await rig.loop.syncNow();
    await waitFor(() =>
      expect(answers(rig)).toEqual([
        expect.objectContaining({
          request_id: pair.req,
          work_order_id: pair.wo,
          site_id: SITE_1,
          helped: false,
          note: "Still squeals at night",
          via: "app",
          by: rig.person.actor_id,
        }),
      ]),
    );
  });

  it("the request page asks while open, then says the answer; a manager reads it, a technician does not", async () => {
    const rig = await createAdminRig(10702, {
      role: "operator",
      sites: [SITE_1],
      systemWrites: true,
    });
    const pair = await doneRequest(rig, rig.person.actor_id);
    render(
      <rig.App
        path={`/requests/${pair.req}`}
        routes={<Route path="/requests/:id" element={<RequestDetailPage />} />}
      />,
    );
    fireEvent.click(await screen.findByTestId("request-survey-yes"));
    expect((await screen.findByTestId("request-survey-answer")).textContent).toBe(
      "You said it helped.",
    );
    cleanup();

    // the site's manager reads the answer (and a follow-up's origin); a technician sees nothing
    for (const [seed, role, expected] of [
      [10703, "manager", "Requester's answer: Did not help — Squeals again"],
      [10704, "technician", null],
    ] as const) {
      const other = await createAdminRig(seed, { role, sites: [SITE_1], systemWrites: true });
      const done = await doneRequest(other, other.system.actor.actor_id);
      await systemPush(other, async (s) => [
        await s.rawOp("request_feedback", s.newId(), "append", {
          request_id: done.req,
          work_order_id: done.wo,
          site_id: SITE_1,
          helped: false,
          note: "Squeals again",
          via: "app",
          by: s.actor.actor_id,
          at: other.clock.now(),
        }),
        await s.op("request", s.newId(), "create", {
          site_id: SITE_1,
          title: "Belt squeals",
          description: "Squeals again",
          source_work_order_id: done.wo,
        }),
      ]);
      render(
        <other.App
          path={`/requests/${done.req}`}
          routes={<Route path="/requests/:id" element={<RequestDetailPage />} />}
        />,
      );
      await screen.findByTestId("request");
      if (expected) {
        expect((await screen.findByTestId("request-survey-answer")).textContent).toBe(expected);
        expect(screen.getByTestId("request-survey-follow-up")).toBeTruthy();
      } else {
        expect(screen.queryByTestId("request-survey-answer")).toBeNull();
        expect(screen.queryByTestId("request-survey")).toBeNull();
      }
      cleanup();
    }
  });

  it("a follow-up request says which work order it comes from", async () => {
    const rig = await createAdminRig(10705, {
      role: "manager",
      sites: [SITE_1],
      systemWrites: true,
    });
    const done = await doneRequest(rig, rig.system.actor.actor_id);
    const followUp = rig.system.newId();
    await systemPush(rig, async (s) => [
      await s.op("request", followUp, "create", {
        site_id: SITE_1,
        title: "Belt squeals",
        source_work_order_id: done.wo,
      }),
    ]);
    render(
      <rig.App
        path={`/requests/${followUp}`}
        routes={<Route path="/requests/:id" element={<RequestDetailPage />} />}
      />,
    );
    const banner = await screen.findByTestId("request-follow-up-of");
    expect(banner.textContent).toContain("Follow-up of WO-1");
    expect(banner.textContent).toContain("the requester said it did not help.");
  });

  it("the Organization switch turns the survey off (and on again without a key)", async () => {
    const rig = await createAdminRig(10706, { systemWrites: true });
    render(
      <rig.App
        path="/settings/organization"
        routes={<Route path="/settings/organization" element={<OrganizationPage />} />}
      />,
    );
    const box = await screen.findByTestId("survey-switch");
    const check = within(box).getByRole("checkbox") as HTMLInputElement;
    expect(check.checked).toBe(true);
    fireEvent.click(check);
    await waitFor(() => expect(box.textContent).toContain("Requesters are not asked"));
    const settings = () =>
      ([...rig.authority.store.scan("org")][0]?.fields.settings ?? {}) as Record<string, unknown>;
    await waitFor(() => expect(settings().request_survey).toBe(false));
    fireEvent.click(within(screen.getByTestId("survey-switch")).getByRole("checkbox"));
    await waitFor(() =>
      expect(screen.getByTestId("survey-switch").textContent).toContain("«No» opens"),
    );
    await waitFor(() => expect("request_survey" in settings()).toBe(false));
  });
});

describe("the contractor link dialog warns about the vendor's insurance (contracts §101.8)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
  });

  it("missing, expired or none — a warning only, the link is still made", async () => {
    const rig = await createAdminRig(10707, {
      role: "manager",
      sites: [SITE_1],
      systemWrites: true,
    });
    const wo = rig.system.newId();
    const noDoc = rig.system.newId();
    const expired = rig.system.newId();
    const fine = rig.system.newId();
    await systemPush(rig, async (s) => [
      await s.op("work_order", wo, "create", { site_id: SITE_1, title: "Fix the panel" }),
      await s.op("vendor", noDoc, "create", { site_id: SITE_1, name: "Acme Electric" }),
      await s.op("vendor", expired, "create", { site_id: SITE_1, name: "Bolt Brothers" }),
      await s.op("vendor", fine, "create", { site_id: SITE_1, name: "Careful Co" }),
      await s.op("vendor_document", s.newId(), "create", {
        site_id: SITE_1,
        vendor_id: expired,
        kind: "insurance",
        title: "COI 2025",
        valid_until: "2025-01-31",
      }),
      await s.op("vendor_document", s.newId(), "create", {
        site_id: SITE_1,
        vendor_id: fine,
        kind: "insurance",
        title: "COI 2030",
        valid_until: "2099-12-31",
      }),
    ]);
    const fake = fakeFetch((c) => {
      if (c.method === "GET") return { status: 200, body: { links: [] } };
      if (c.method === "POST") {
        return {
          status: 201,
          body: {
            id: "L1",
            token: TOKEN,
            path: `/c/${TOKEN}`,
            url: null,
            expires_at: rig.clock.now() + 86_400_000,
            person_id: "P1",
          },
        };
      }
      return undefined;
    });
    render(
      <ContractorLinksApiContext.Provider value={new ContractorLinksApi({ fetch: fake.fetch })}>
        <rig.App
          path={`/work-orders/${wo}`}
          routes={<Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />}
        />
      </ContractorLinksApiContext.Provider>,
    );
    const section = await screen.findByTestId("contractor-links");
    fireEvent.click(await within(section).findByTestId("contractor-link-make"));
    const dialog = await screen.findByTestId("contractor-link-dialog");
    // no vendor chosen: no warning
    expect(within(dialog).queryByTestId("contractor-link-insurance")).toBeNull();
    const pick = (id: string) =>
      fireEvent.change(within(dialog).getByTestId("contractor-link-vendor"), {
        target: { value: id },
      });
    pick(noDoc);
    const missing = await within(dialog).findByTestId("contractor-link-insurance");
    expect(missing.dataset.state).toBe("missing");
    expect(missing.textContent).toBe(
      "This vendor has no certificate of insurance on file. You can still make the link.",
    );
    pick(expired);
    await waitFor(() =>
      expect(within(dialog).getByTestId("contractor-link-insurance").dataset.state).toBe("expired"),
    );
    expect(within(dialog).getByTestId("contractor-link-insurance").textContent).toContain(
      "This vendor's insurance expired on",
    );
    pick(fine);
    await waitFor(() =>
      expect(within(dialog).queryByTestId("contractor-link-insurance")).toBeNull(),
    );
    // a warning, never a block: the expired vendor still gets its link
    pick(expired);
    fireEvent.click(within(dialog).getByTestId("contractor-link-save"));
    expect(await screen.findByTestId("contractor-link-made")).toBeTruthy();
    expect(fake.calls.find((c) => c.method === "POST")?.body).toMatchObject({ vendor_id: expired });
  });
});

describe("the requester's page /s/:token (contracts §107.4)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function renderPage() {
    render(
      <I18nProvider i18n={i18n}>
        <MemoryRouter initialEntries={[`/s/${TOKEN}`]}>
          <Routes>
            <Route path="/s/:token" element={<SurveyPage />} />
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

  const VIEW = {
    org_name: "Demo Plant",
    request: { number: "REQ-12", title: "Belt squeals" },
    work_order: { number: "WO-34", done_at: Date.UTC(2026, 9, 2, 15, 0, 0) },
    answered: null,
    expires_at: Date.UTC(2026, 9, 16),
  };

  it("an ended link shows one plain sentence, asked without credentials", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => json(404, { error: "link_inactive" }));
    renderPage();
    expect((await screen.findByTestId("survey-inactive")).textContent).toBe(
      "This link is no longer active.",
    );
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/survey/${TOKEN}`);
    expect(init.credentials).toBe("omit");
  });

  it("asks, sends Yes and thanks; a second answer is «answered already»", async () => {
    const posts: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if ((init?.method ?? "GET") === "GET") return json(200, VIEW);
      posts.push(JSON.parse(String(init?.body)));
      return posts.length === 1
        ? json(200, { ok: true, follow_up: false })
        : json(409, { error: "already_answered" });
    });
    renderPage();
    const page = await screen.findByTestId("survey");
    expect(page.textContent).toContain("Demo Plant");
    expect(page.textContent).toContain("Request REQ-12");
    expect(screen.getByTestId("survey-title").textContent).toBe("Belt squeals");
    expect(page.textContent).toContain("The work order WO-34 was marked done on");
    fireEvent.click(screen.getByTestId("survey-yes"));
    expect((await screen.findByTestId("survey-thanks")).textContent).toBe(
      "Thank you for telling us.",
    );
    expect(posts).toEqual([{ helped: true }]);
    cleanup();
    renderPage();
    fireEvent.click(await screen.findByTestId("survey-no"));
    fireEvent.change(screen.getByTestId("survey-note"), { target: { value: "Still loud" } });
    fireEvent.click(screen.getByTestId("survey-send"));
    expect((await screen.findByTestId("survey-thanks")).textContent).toBe(
      "Thank you, you answered already.",
    );
    expect(posts[1]).toEqual({ helped: false, note: "Still loud" });
  });

  it("a reload after the answer shows the thanks only", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      json(200, { ...VIEW, answered: { helped: false, at: VIEW.work_order.done_at } }),
    );
    renderPage();
    expect((await screen.findByTestId("survey-thanks")).dataset.helped).toBe("false");
    expect(screen.queryByTestId("survey-yes")).toBeNull();
  });
});
