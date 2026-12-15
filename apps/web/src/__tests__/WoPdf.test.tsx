// Contracts §66 on the screens: the work order page's **PDF** and the list's **PDF (zip)** fetch the
// server's file with the session header (never `?token=`) and save it; Settings → Organization
// sets the logo (PNG or JPEG ≤ 1 MB, its hash in `org.settings.logo_sha` with the bytes queued
// beside the update; Remove drops the key) and prints the problem report poster of a site.

import { I18nProvider } from "@lingui/react";
import { WO_PDF_DEFAULTS } from "@lkup/schema";
import { PageMenu } from "@lkup/ui";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWoPdfItems, WoPdfButton, WoPdfZipButton } from "../components/WoPdf.tsx";
import { activateLocale, i18n } from "../i18n.ts";
import { sha256Hex } from "../lib/probe.ts";
import { clearSessionToken, setSessionToken } from "../lib/session.ts";
import {
  fetchServerFile,
  PDF_ZIP_MAX,
  pdfLang,
  posterPath,
  WO_PDF_OPTIONS_KEY,
  workOrderPdfPath,
} from "../lib/wo-pdf.ts";
import { logoProblem } from "../pages/settings/LogoSetting.tsx";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { createAdminRig, SITE_1 } from "./admin-rig.tsx";

const WO = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** The server's PDF routes: a small file named by `Content-Disposition`, or a refusal. */
function servePdfs(status = 200): Seen[] {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    seen.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (status !== 200) {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    const zip = url.includes("pdf.zip");
    const name = zip
      ? "lkup-work-orders-2026-10-01.zip"
      : url.includes("poster")
        ? "lkup-report-poster-2026-10-01.pdf"
        : "WO-12.pdf";
    return new Response(zip ? "PK" : "%PDF-1.7", {
      headers: {
        "content-type": zip ? "application/zip" : "application/pdf",
        "content-disposition": `attachment; filename="${name}"`,
      },
    });
  });
  return seen;
}

/** What `<a download>` clicks saved: the file names. */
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

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the PDF paths and fetch (contracts §66)", () => {
  it("builds the paths, asks in the interface's language, sends the session header", async () => {
    expect(pdfLang("es")).toBe("es");
    expect(pdfLang("es-MX")).toBe("es");
    expect(pdfLang("en")).toBe("en");
    expect(pdfLang("pseudo-LOCALE")).toBe("en");
    expect(workOrderPdfPath(WO, "es")).toBe(`/api/work-orders/${WO}/pdf?lang=es`);
    expect(posterPath(SITE_1, null)).toBe(`/api/report/poster.pdf?site=${SITE_1}`);
    expect(posterPath(SITE_1, WO)).toBe(`/api/report/poster.pdf?site=${SITE_1}&location=${WO}`);
    setSessionToken("tok-1");
    const seen = servePdfs();
    const file = await fetchServerFile(workOrderPdfPath(WO, "en"), "fallback.pdf");
    expect(file.name).toBe("WO-12.pdf");
    expect(seen[0]?.headers.Authorization).toBe("Bearer tok-1");
    expect(seen[0]?.url).not.toContain("token=");
    vi.restoreAllMocks();
    servePdfs(403);
    await expect(fetchServerFile(workOrderPdfPath(WO, "en"), "x.pdf")).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
  });
});

/** The page's ⋯ menu around what `useWoPdfItems` hands the page. */
function PdfMenuItems() {
  const { items, element } = useWoPdfItems({ workOrderId: WO, number: "WO-12" });
  return (
    <>
      <PageMenu items={items} label="More actions" />
      {element}
    </>
  );
}

function PdfMenu() {
  return (
    <I18nProvider i18n={i18n}>
      <PdfMenuItems />
    </I18nProvider>
  );
}

/** Opens the ⋯ menu and chooses a row: the menu closes first, then the item runs. */
function choose(testId: string): void {
  fireEvent.click(screen.getByTestId("page-menu"));
  fireEvent.click(within(screen.getByTestId("page-menu-sheet")).getByTestId(testId));
}

describe("PDF and PDF options… as menu items (contracts §184.1)", { timeout: 20_000 }, () => {
  afterEach(() => {
    localStorage.removeItem(WO_PDF_OPTIONS_KEY);
  });

  it("two items; PDF downloads the sheet; a refusal comes back as the note under the header", async () => {
    setSessionToken("tok-6");
    const seen = servePdfs();
    const saved = captureDownloads();
    const view = render(<PdfMenu />);
    fireEvent.click(screen.getByTestId("page-menu"));
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent)).toEqual([
      "PDF",
      "PDF options…",
    ]);
    fireEvent.click(screen.getByTestId("wo-pdf"));
    await waitFor(() => expect(saved).toEqual(["WO-12.pdf"]));
    expect(seen[0]?.url).toBe(`/api/work-orders/${WO}/pdf?lang=en`);
    expect(screen.queryByTestId("wo-pdf-note")).toBeNull();
    view.unmount();

    vi.restoreAllMocks();
    servePdfs(403);
    captureDownloads();
    render(<PdfMenu />);
    choose("wo-pdf");
    expect((await screen.findByTestId("wo-pdf-note")).textContent).toContain("not yours to print");
  });

  it("PDF options… opens the dialog as the hook's element; the next PDF carries the options", async () => {
    setSessionToken("tok-7");
    const seen = servePdfs();
    captureDownloads();
    render(<PdfMenu />);
    choose("wo-pdf-options");
    const dialog = await screen.findByTestId("wo-pdf-options-dialog");
    fireEvent.click(within(dialog).getByTestId("wo-pdf-option-cost"));
    fireEvent.click(within(dialog).getByTestId("wo-pdf-options-save"));
    await waitFor(() => expect(screen.queryByTestId("wo-pdf-options-dialog")).toBeNull());
    choose("wo-pdf");
    await waitFor(() => expect(seen.length).toBe(1));
    expect(seen[0]?.url).toBe(`/api/work-orders/${WO}/pdf?lang=en&cost=0`);
  });
});

describe("PDF and PDF (zip) buttons (contracts §66.2–66.3)", { timeout: 20_000 }, () => {
  it("PDF downloads the sheet; a refusal says so", async () => {
    setSessionToken("tok-2");
    const seen = servePdfs();
    const saved = captureDownloads();
    const view = render(
      <I18nProvider i18n={i18n}>
        <WoPdfButton workOrderId={WO} number="WO-12" />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId("wo-pdf"));
    await waitFor(() => expect(saved).toEqual(["WO-12.pdf"]));
    expect(seen[0]?.url).toBe(`/api/work-orders/${WO}/pdf?lang=en`);
    expect(screen.queryByTestId("wo-pdf-note")).toBeNull();
    view.unmount();

    vi.restoreAllMocks();
    servePdfs(403);
    captureDownloads();
    render(
      <I18nProvider i18n={i18n}>
        <WoPdfButton workOrderId={WO} number="WO-12" />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId("wo-pdf"));
    expect((await screen.findByTestId("wo-pdf-note")).textContent).toContain("not yours to print");
  });

  it("PDF (zip) posts the first 100 ids of the list and saves the zip", async () => {
    setSessionToken("tok-3");
    const seen = servePdfs();
    const saved = captureDownloads();
    const ids = Array.from(
      { length: 120 },
      (_, i) => `${WO.slice(0, 23)}${String(i).padStart(3, "0")}`,
    );
    render(
      <I18nProvider i18n={i18n}>
        <WoPdfZipButton ids={ids} />
      </I18nProvider>,
    );
    const button = screen.getByTestId("wo-pdf-zip");
    expect(button.getAttribute("title")).toContain("The first 100 work orders");
    fireEvent.click(button);
    await waitFor(() => expect(saved).toEqual(["lkup-work-orders-2026-10-01.zip"]));
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toBe("/api/work-orders/pdf.zip?lang=en");
    expect(seen[0]?.headers["Content-Type"]).toBe("application/json");
    expect((seen[0]?.body as { ids: string[] } | undefined)?.ids).toEqual(
      ids.slice(0, PDF_ZIP_MAX),
    );
  });

  it("an empty list has no PDF (zip)", () => {
    render(
      <I18nProvider i18n={i18n}>
        <WoPdfZipButton ids={[]} />
      </I18nProvider>,
    );
    expect(screen.queryByTestId("wo-pdf-zip")).toBeNull();
  });
});

const ROUTES = <Route path="/settings/organization" element={<OrganizationPage />} />;

function png(bytes: number): File {
  const data = new Uint8Array(bytes).fill(9);
  data.set([0x89, 0x50, 0x4e, 0x47]);
  return new File([data], "logo.png", { type: "image/png" });
}

describe("PDF options (contracts §135.6)", { timeout: 20_000 }, () => {
  afterEach(() => {
    localStorage.removeItem(WO_PDF_OPTIONS_KEY);
  });

  it("the dialog saves to this device and the next PDF carries only what differs; the zip too", async () => {
    setSessionToken("tok-5");
    const seen = servePdfs();
    captureDownloads();
    render(
      <I18nProvider i18n={i18n}>
        <WoPdfButton workOrderId={WO} number="WO-12" />
        <WoPdfZipButton ids={[WO]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getAllByTestId("wo-pdf-options")[0] as HTMLElement);
    const dialog = await screen.findByTestId("wo-pdf-options-dialog");
    expect((within(dialog).getByTestId("wo-pdf-option-cost") as HTMLInputElement).checked).toBe(
      true,
    );
    expect((within(dialog).getByTestId("wo-pdf-options-reset") as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(within(dialog).getByTestId("wo-pdf-option-cost"));
    fireEvent.click(within(dialog).getByTestId("wo-pdf-option-comments"));
    fireEvent.change(within(dialog).getByTestId("wo-pdf-option-photos"), {
      target: { value: "none" },
    });
    fireEvent.click(within(dialog).getByTestId("wo-pdf-options-save"));
    await waitFor(() => expect(screen.queryByTestId("wo-pdf-options-dialog")).toBeNull());
    expect(JSON.parse(localStorage.getItem(WO_PDF_OPTIONS_KEY) ?? "null")).toEqual({
      ...WO_PDF_DEFAULTS,
      cost: false,
      comments: true,
      photos: "none",
    });

    fireEvent.click(screen.getByTestId("wo-pdf"));
    await waitFor(() => expect(seen.length).toBe(1));
    expect(seen[0]?.url).toBe(`/api/work-orders/${WO}/pdf?lang=en&cost=0&comments=1&photos=none`);

    // the zip button read the same device options at mount; its dialog shows them
    fireEvent.click(screen.getAllByTestId("wo-pdf-options")[1] as HTMLElement);
    const again = await screen.findByTestId("wo-pdf-options-dialog");
    expect((within(again).getByTestId("wo-pdf-option-cost") as HTMLInputElement).checked).toBe(
      false,
    );
    fireEvent.click(within(again).getByTestId("wo-pdf-options-reset"));
    fireEvent.click(within(again).getByTestId("wo-pdf-options-save"));
    await waitFor(() => expect(screen.queryByTestId("wo-pdf-options-dialog")).toBeNull());
    expect(localStorage.getItem(WO_PDF_OPTIONS_KEY)).toBeNull();
    fireEvent.click(screen.getByTestId("wo-pdf-zip"));
    await waitFor(() => expect(seen.length).toBe(2));
    expect(seen[1]?.url).toBe("/api/work-orders/pdf.zip?lang=en");
  });
});

describe("Settings → Organization: the logo and the poster (contracts §66.1, §66.4)", {
  timeout: 30_000,
}, () => {
  it("a logo is a PNG or JPEG of at most 1 MB", () => {
    expect(logoProblem({ type: "image/png", size: 1024 * 1024 })).toBeNull();
    expect(logoProblem({ type: "image/jpeg", size: 10 })).toBeNull();
    expect(logoProblem({ type: "image/png", size: 1024 * 1024 + 1 })).toBe("size");
    expect(logoProblem({ type: "image/svg+xml", size: 10 })).toBe("type");
    expect(logoProblem({ type: "image/gif", size: 10 })).toBe("type");
  });

  it("an admin sets the logo (the other settings kept), refuses a large one, removes it", async () => {
    const rig = await createAdminRig(660);
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const box = await screen.findByTestId("org-logo");
    expect(within(box).getByTestId("org-logo-none")).toBeTruthy();
    const settings = () =>
      [...rig.authority.store.scan("org")][0]?.fields.settings as Record<string, unknown> | null;
    // a setting already there rides along
    fireEvent.click(screen.getByLabelText("Accept problem reports without sign-in"));
    await waitFor(() => expect(settings()).toEqual({ anonymous_reports: false }));
    rig.clock.advance(1000);

    const input = within(box).getByTestId("org-logo-file");
    fireEvent.change(input, { target: { files: [png(1024 * 1024 + 1)] } });
    expect((await within(box).findByRole("alert")).textContent).toContain("larger than 1 MB");
    const svg = new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" });
    fireEvent.change(input, { target: { files: [svg] } });
    expect((await within(box).findByRole("alert")).textContent).toContain("PNG or JPEG");
    expect(settings()).toEqual({ anonymous_reports: false });

    const file = png(2048);
    const sha = await sha256Hex(new Uint8Array(await file.arrayBuffer()));
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(settings()).toEqual({ anonymous_reports: false, logo_sha: sha }));
    rig.clock.advance(1000);
    fireEvent.click(await within(box).findByTestId("org-logo-remove"));
    await waitFor(() => expect(settings()).toEqual({ anonymous_reports: false }));
  });

  it("a manager sees no logo picker and prints the poster of their site", async () => {
    const rig = await createAdminRig(661, { role: "manager", sites: [SITE_1] });
    const seen = servePdfs();
    const saved = captureDownloads();
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const box = await screen.findByTestId("org-logo");
    expect(within(box).queryByTestId("org-logo-file")).toBeNull();
    const poster = screen.getByTestId("report-poster");
    // one site: no site question; the location is optional
    expect(within(poster).queryByLabelText("Site")).toBeNull();
    fireEvent.click(within(poster).getByTestId("report-poster-print"));
    await waitFor(() => expect(saved).toEqual(["lkup-report-poster-2026-10-01.pdf"]));
    const call = seen.find((s) => s.url.includes("/api/report/poster.pdf"));
    expect(call?.url).toBe(`/api/report/poster.pdf?site=${SITE_1}`);
    expect(call?.headers.Authorization).toMatch(/^Bearer /);
  });
});
