// The machine page's folding rows (contracts §183.1): a head button with a count below 900 px, no
// head from 900 px, the body mounted while closed, what a person opened remembered for the next
// machine, and a row that opens by itself for an address or a request. jsdom has no `matchMedia`:
// the narrow screen is a stub that answers every max-width query below the stated width.

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardSection } from "../components/CardSection.tsx";

/** A screen `width` px wide: `(max-width: N px)` matches when N >= width. */
function screenOf(width: number | null): void {
  const g = globalThis as { matchMedia?: unknown };
  if (width === null) {
    g.matchMedia = undefined;
    return;
  }
  g.matchMedia = (query: string) => ({
    matches: Number(/max-width:\s*(\d+)px/.exec(query)?.[1] ?? 0) >= width,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
}

function rows(
  props: { openWhen?: boolean; defaultOpen?: boolean; at?: string } = {},
  key = "meters",
) {
  return (
    <MemoryRouter initialEntries={[props.at ?? "/assets/1"]}>
      <CardSection
        sectionKey={key}
        title="Meters"
        count="2"
        defaultOpen={props.defaultOpen ?? false}
        openWhen={props.openWhen}
      >
        <section className="wo__section">
          <h2 id="asset-meters-title" className="wo__section-title">
            Meters
          </h2>
          <input aria-label="Reading" />
        </section>
      </CardSection>
    </MemoryRouter>
  );
}

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  screenOf(null);
  sessionStorage.clear();
});

describe("CardSection on a wide screen (contracts §183.1)", () => {
  it("renders no head and shows the body", () => {
    screenOf(1280);
    render(rows());
    expect(screen.getByTestId("asset-section-meters")).toBeTruthy();
    expect(screen.queryByTestId("asset-section-meters-head")).toBeNull();
    expect(screen.getByLabelText("Reading").closest("[hidden]")).toBeNull();
  });

  it("is the wide layout without matchMedia too", () => {
    screenOf(null);
    render(rows());
    expect(screen.queryByTestId("asset-section-meters-head")).toBeNull();
  });
});

describe("CardSection on a phone (contracts §183.1)", () => {
  beforeEach(() => screenOf(390));

  it("is a 56 px head with the title, the count and aria-expanded; a closed body stays mounted", () => {
    render(rows());
    const head = screen.getByTestId("asset-section-meters-head");
    expect(head.textContent).toBe("Meters2›");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    const body = document.getElementById(head.getAttribute("aria-controls") ?? "");
    expect(body?.hasAttribute("hidden")).toBe(true);
    // mounted: a form in it keeps its text across a fold
    const input = screen.getByLabelText("Reading", { selector: "input" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "12.5" } });
    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(body?.hasAttribute("hidden")).toBe(false);
    fireEvent.click(head);
    expect(body?.hasAttribute("hidden")).toBe(true);
    expect(
      (screen.getByLabelText("Reading", { selector: "input" }) as HTMLInputElement).value,
    ).toBe("12.5");
  });

  it("starts open when the role's page says so, and opens when that turns true", () => {
    const view = render(rows({ defaultOpen: true }));
    expect(screen.getByTestId("asset-section-meters-head").getAttribute("aria-expanded")).toBe(
      "true",
    );
    view.unmount();
    const later = render(rows({ defaultOpen: false }));
    expect(screen.getByTestId("asset-section-meters-head").getAttribute("aria-expanded")).toBe(
      "false",
    );
    later.rerender(rows({ defaultOpen: true }));
    expect(screen.getByTestId("asset-section-meters-head").getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  it("remembers a row the person opened for the next machine, and forgets one they closed", () => {
    const first = render(rows());
    fireEvent.click(screen.getByTestId("asset-section-meters-head"));
    expect(JSON.parse(sessionStorage.getItem("lkup.asset-rows") ?? "[]")).toEqual(["meters"]);
    first.unmount();
    const second = render(rows());
    expect(screen.getByTestId("asset-section-meters-head").getAttribute("aria-expanded")).toBe(
      "true",
    );
    fireEvent.click(screen.getByTestId("asset-section-meters-head"));
    expect(JSON.parse(sessionStorage.getItem("lkup.asset-rows") ?? "[]")).toEqual([]);
    second.unmount();
    render(rows());
    expect(screen.getByTestId("asset-section-meters-head").getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  it("still folds when the storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    render(rows());
    const head = screen.getByTestId("asset-section-meters-head");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
  });

  it("opens by itself when the address names an element inside it", () => {
    render(rows({ at: "/assets/1?from=scan#asset-meters-title" }));
    expect(screen.getByTestId("asset-section-meters-head").getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  it("stays closed for an address that names something else", () => {
    render(rows({ at: "/assets/1#asset-history-title" }));
    expect(screen.getByTestId("asset-section-meters-head").getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  it("opens on the page's request (?reading=first) without remembering it", () => {
    render(rows({ openWhen: true }));
    expect(screen.getByTestId("asset-section-meters-head").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(sessionStorage.getItem("lkup.asset-rows")).toBeNull();
  });
});
