// The audit trail of a work order as items of the page's ⋯ menu (contracts §108.7, §184.1): two
// items, the PDF and the CSV the server makes, one at a time; a failure comes back as the note the
// page renders under its header.

import { I18nProvider } from "@lingui/react";
import { PageMenu } from "@lkup/ui";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWoAuditTrailItems } from "../components/WoAuditTrail.tsx";
import { activateLocale, i18n } from "../i18n.ts";
import { clearSessionToken, setSessionToken } from "../lib/session.ts";

const WO = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/** The page's ⋯ menu around what `useWoAuditTrailItems` hands the page. */
function AuditMenuItems() {
  const { items, element } = useWoAuditTrailItems({ workOrderId: WO, number: "WO-12" });
  return (
    <>
      <PageMenu items={items} label="More actions" />
      {element}
    </>
  );
}

function AuditMenu() {
  return (
    <I18nProvider i18n={i18n}>
      <AuditMenuItems />
    </I18nProvider>
  );
}

/** Opens the ⋯ menu and chooses a row: the menu closes first, then the item runs. */
function choose(testId: string): void {
  fireEvent.click(screen.getByTestId("page-menu"));
  fireEvent.click(within(screen.getByTestId("page-menu-sheet")).getByTestId(testId));
}

/** What `<a download>` clicks saved: the file names. */
function captureDownloads(): string[] {
  const saved: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
  URL.createObjectURL = vi.fn(() => "blob:audit");
  URL.revokeObjectURL = vi.fn();
  return saved;
}

function serveAudit(status = 200): string[] {
  const urls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    urls.push(String(input));
    if (status !== 200) return new Response("{}", { status });
    return new Response("a,b", { headers: { "content-type": "text/csv" } });
  });
  return urls;
}

describe("Audit trail menu items (contracts §108.7, §184.1)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setSessionToken("tok-audit");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearSessionToken();
  });

  it("two items; each downloads its format under the work order's number", async () => {
    const urls = serveAudit();
    const saved = captureDownloads();
    render(<AuditMenu />);
    fireEvent.click(screen.getByTestId("page-menu"));
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent)).toEqual([
      "Audit trail",
      "Audit trail as CSV",
    ]);
    fireEvent.click(screen.getByTestId("wo-audit-pdf"));
    await waitFor(() => expect(saved).toEqual(["lkup-audit-WO-12.pdf"]));
    choose("wo-audit-csv");
    await waitFor(() => expect(saved).toEqual(["lkup-audit-WO-12.pdf", "lkup-audit-WO-12.csv"]));
    expect(urls).toEqual([
      `/api/admin/audit/work-orders/${WO}.pdf?lang=en`,
      `/api/admin/audit/work-orders/${WO}.csv?lang=en`,
    ]);
    expect(screen.queryByTestId("wo-audit-note")).toBeNull();
  });

  it("a refusal comes back as the note", async () => {
    serveAudit(403);
    captureDownloads();
    render(<AuditMenu />);
    choose("wo-audit-csv");
    expect((await screen.findByTestId("wo-audit-note")).textContent).toContain(
      "The audit trail could not be made.",
    );
  });
});
