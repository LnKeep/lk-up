// Contracts §22: the public `/report` page — no session, the context from
// `GET /api/report/context`, a multipart `POST /api/report` with up to three photos, "Sent —
// REQ-n", the disabled switch, the rate limit, the Spanish wording. `fetch` is scripted.

import { I18nProvider } from "@lingui/react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { clearSessionToken, setSessionToken } from "../lib/session.ts";
import { ReportPage } from "../pages/ReportPage.tsx";

const ASSET = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SITE_A = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const SITE_B = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

interface Sent {
  url: string;
  form: FormData;
}

function script(opts: {
  context?: { status: number; body: unknown };
  post?: { status: number; body: unknown };
}): { sent: Sent[]; urls: string[] } {
  const sent: Sent[] = [];
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (url.startsWith("/api/report/context")) {
        const c = opts.context ?? {
          status: 200,
          body: { org_name: "Acme Foods", sites: [{ id: SITE_A, name: "Plant A" }] },
        };
        return json(c.status, c.body);
      }
      if (url === "/api/report" && init?.method === "POST") {
        sent.push({ url, form: init.body as FormData });
        const p = opts.post ?? { status: 201, body: { request_id: ASSET, number: "REQ-7" } };
        return json(p.status, p.body);
      }
      return json(404, { error: "not_found" });
    }),
  );
  return { sent, urls };
}

function renderAt(path: string) {
  return render(
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/report" element={<ReportPage />} />
          <Route path="/requests/new" element={<h1>In-app form</h1>} />
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe("/report (contracts §22)", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clearSessionToken();
  });

  it("the poster's QR (contracts §66.4): ?l= names the place and sends it; ?s= picks the site", async () => {
    const LOCATION = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
    const sites = [
      { id: SITE_A, name: "Plant A" },
      { id: SITE_B, name: "Plant B" },
    ];
    const { sent, urls } = script({
      context: {
        status: 200,
        body: {
          org_name: "Acme Foods",
          sites,
          location: { id: LOCATION, name: "Plant B / Dock", site_id: SITE_B },
        },
      },
    });
    const view = renderAt(`/report?s=${SITE_B}&l=${LOCATION}`);
    const form = await screen.findByRole("form", { name: "Report a problem" });
    expect(urls[0]).toBe(`/api/report/context?l=${LOCATION}`);
    expect(screen.getByTestId("report-location").textContent).toContain("Plant B / Dock");
    // the location decides the site: no site question
    expect(within(form).queryByLabelText("Site")).toBeNull();
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Dock door stuck" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await screen.findByTestId("report-sent");
    const body = sent[0]?.form as FormData;
    expect(body.get("location_id")).toBe(LOCATION);
    expect(body.get("site_id")).toBeNull();
    view.unmount();

    // a poster of a whole site: the site question comes with that site chosen
    script({ context: { status: 200, body: { org_name: "Acme Foods", sites } } });
    renderAt(`/report?s=${SITE_B}`);
    const again = await screen.findByRole("form", { name: "Report a problem" });
    expect((within(again).getByLabelText("Site") as HTMLSelectElement).value).toBe(SITE_B);
  });

  it("contracts §66.6: shows the org's logo when the context names one, nothing otherwise", async () => {
    const logo = "/api/report/logo?v=0123456789ab";
    script({
      context: {
        status: 200,
        body: { org_name: "Acme Foods", sites: [{ id: SITE_A, name: "Plant A" }], logo },
      },
    });
    const view = renderAt("/report");
    const img = (await screen.findByTestId("report-logo")) as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(logo);
    expect(img.getAttribute("alt")).toBe("");
    expect(img.getAttribute("height")).toBe("48");
    // above the heading, the org name still in the text
    const heading = screen.getByRole("heading", { name: "Report a problem" });
    expect(img.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/Tell maintenance at Acme Foods/)).toBeTruthy();
    // a failed load hides it
    fireEvent.error(img);
    expect(screen.queryByTestId("report-logo")).toBeNull();
    view.unmount();

    script({});
    renderAt("/report");
    await screen.findByRole("form", { name: "Report a problem" });
    expect(screen.queryByTestId("report-logo")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
  });

  it("sends title, details, critical, the QR asset, a photo, name and contact → Sent — REQ-7", async () => {
    const { sent, urls } = script({
      context: {
        status: 200,
        body: {
          org_name: "Acme Foods",
          sites: [
            { id: SITE_A, name: "Plant A" },
            { id: SITE_B, name: "Plant B" },
          ],
          asset: { id: ASSET, code: "A-0042", name: "Press 4", site_id: SITE_A },
        },
      },
    });
    renderAt(`/report?a=${ASSET}`);
    const form = await screen.findByRole("form", { name: "Report a problem" });
    expect(urls[0]).toBe(`/api/report/context?a=${ASSET}`);
    expect(screen.getByTestId("report-asset").textContent).toContain("A-0042");
    expect(screen.getByText(/Tell maintenance at Acme Foods/)).toBeTruthy();
    // the asset decides the site: no site question
    expect(within(form).queryByLabelText("Site")).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("Say what is wrong.");
    expect(sent).toHaveLength(0);

    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Conveyor stopped" },
    });
    fireEvent.change(within(form).getByLabelText(/^Details/), { target: { value: "Belt off." } });
    fireEvent.click(within(form).getByLabelText("Is the machine stopped?"));
    const photo = new File([new Uint8Array(100)], "belt.jpg", { type: "image/jpeg" });
    fireEvent.change(within(form).getByLabelText(/^Photo/), { target: { files: [photo] } });
    const svg = new File(["<svg/>"], "x.svg", { type: "image/svg+xml" });
    fireEvent.change(within(form).getByLabelText(/^Photo/), { target: { files: [svg] } });
    expect(within(form).getByText("Only photos can be attached.")).toBeTruthy();
    expect(within(screen.getByTestId("report-photos")).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.change(within(form).getByLabelText(/^Your name/), { target: { value: "Rosa" } });
    fireEvent.change(within(form).getByLabelText(/^Phone or email/), {
      target: { value: "555-0100" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));

    expect((await screen.findByTestId("report-sent")).textContent).toContain("Sent — REQ-7");
    expect(sent).toHaveLength(1);
    const body = sent[0]?.form as FormData;
    expect(body.get("title")).toBe("Conveyor stopped");
    expect(body.get("description")).toBe("Belt off.");
    expect(body.get("priority")).toBe("critical");
    // the server records the stop as a downtime of the asset (contracts §29)
    expect(body.get("stopped")).toBe("true");
    expect(body.get("asset_id")).toBe(ASSET);
    expect(body.get("site_id")).toBeNull();
    expect(body.get("name")).toBe("Rosa");
    expect(body.get("contact")).toBe("555-0100");
    expect(body.getAll("photo")).toHaveLength(1);
    expect((body.get("photo") as File).type).toBe("image/jpeg");

    // another report starts a clean form
    fireEvent.click(screen.getByRole("button", { name: "Report another problem" }));
    const again = await screen.findByRole("form", { name: "Report a problem" });
    expect((within(again).getByLabelText("What is wrong?") as HTMLInputElement).value).toBe("");
  });

  it("asks for the site when there are several and no asset; medium unless stopped", async () => {
    const { sent } = script({
      context: {
        status: 200,
        body: {
          org_name: "Acme Foods",
          sites: [
            { id: SITE_A, name: "Plant A" },
            { id: SITE_B, name: "Plant B" },
          ],
        },
      },
    });
    renderAt("/report");
    const form = await screen.findByRole("form", { name: "Report a problem" });
    fireEvent.change(within(form).getByLabelText("What is wrong?"), { target: { value: "Leak" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("Choose the site.");
    fireEvent.change(within(form).getByLabelText("Site"), { target: { value: SITE_B } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await screen.findByTestId("report-sent");
    expect(sent[0]?.form.get("site_id")).toBe(SITE_B);
    expect(sent[0]?.form.get("priority")).toBe("medium");
    expect(sent[0]?.form.get("stopped")).toBeNull();
    expect(sent[0]?.form.get("asset_id")).toBeNull();
  });

  it("contracts §65: the kind of problem and the shown fields; a required one waits; the values go as JSON", async () => {
    const MECH = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
    const { sent } = script({
      context: {
        status: 200,
        body: {
          org_name: "Acme Foods",
          sites: [{ id: SITE_A, name: "Plant A" }],
          fields: [
            {
              key: "shift",
              label: "Shift",
              kind: "select",
              options: ["Day", "Night"],
              required: false,
            },
            { key: "line_speed", label: "Line speed", kind: "number", options: [], required: true },
          ],
          categories: [{ id: MECH, name: "Mechanical" }],
        },
      },
    });
    renderAt("/report");
    const form = await screen.findByRole("form", { name: "Report a problem" });
    fireEvent.change(within(form).getByLabelText("What is wrong?"), { target: { value: "Leak" } });
    fireEvent.change(within(form).getByLabelText(/^What kind of problem\?/), {
      target: { value: MECH },
    });
    fireEvent.change(within(form).getByLabelText(/^Shift/), { target: { value: "Night" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(() => expect(within(form).getByText("Required.")).toBeTruthy());
    expect(sent).toHaveLength(0);
    fireEvent.change(within(form).getByLabelText("Line speed"), { target: { value: "12" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await screen.findByTestId("report-sent");
    expect(sent[0]?.form.get("category_id")).toBe(MECH);
    expect(JSON.parse(String(sent[0]?.form.get("custom")))).toEqual({
      shift: "Night",
      line_speed: 12,
    });
  });

  it("contracts §65: the server's field_required marks the field", async () => {
    script({
      context: {
        status: 200,
        body: {
          org_name: "Acme Foods",
          sites: [{ id: SITE_A, name: "Plant A" }],
          fields: [{ key: "shift", label: "Shift", kind: "text", options: [], required: false }],
        },
      },
      post: { status: 400, body: { error: "field_required", field: "shift" } },
    });
    renderAt("/report");
    const form = await screen.findByRole("form", { name: "Report a problem" });
    expect(within(form).queryByLabelText(/^What kind of problem/)).toBeNull();
    fireEvent.change(within(form).getByLabelText("What is wrong?"), { target: { value: "Leak" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(() => expect(within(form).getByText("Required.")).toBeTruthy());
    expect(within(form).getByText("Fill in the required fields.")).toBeTruthy();
  });

  it("says so when reports are turned off (403 reports_disabled), and shows no form", async () => {
    script({ context: { status: 403, body: { error: "reports_disabled" } } });
    renderAt("/report");
    expect((await screen.findByTestId("report-disabled")).textContent).toContain(
      "Reports without sign-in are turned off here.",
    );
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("explains the rate limit with the minutes to wait", async () => {
    script({ post: { status: 429, body: { error: "too_many_reports", retry_after_s: 540 } } });
    renderAt("/report");
    const form = await screen.findByRole("form", { name: "Report a problem" });
    fireEvent.change(within(form).getByLabelText("What is wrong?"), { target: { value: "Leak" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Too many reports from this device. Try again in 9 min.",
    );
  });

  it("a signed-in person is pointed to the in-app form, asset included", async () => {
    setSessionToken("token");
    script({});
    renderAt(`/report?a=${ASSET}`);
    const link = await screen.findByRole("link", { name: "Report it in the app" });
    expect(link.getAttribute("href")).toBe(`/requests/new?asset=${ASSET}`);
  });

  it("speaks Spanish", async () => {
    await activateLocale("es");
    const { sent } = script({});
    renderAt("/report");
    const form = await screen.findByRole("form", { name: "Reportar un problema" });
    expect(within(form).getByText("¿La máquina está parada?")).toBeTruthy();
    fireEvent.change(within(form).getByLabelText("¿Qué falla?"), {
      target: { value: "Fuga de aceite" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Enviar reporte" }));
    await waitFor(() =>
      expect(screen.getByTestId("report-sent").textContent).toContain("Enviado — REQ-7"),
    );
    expect(sent[0]?.form.get("title")).toBe("Fuga de aceite");
  });
});
