// The work order page's section tabs (contracts §184.2): the runs the page hands over become
// tabs with their counts, a tap scrolls to the first wrapper of the run (Overview to the top of
// the page), the active tab follows an IntersectionObserver over the wrappers — and without one
// (jsdom) the first tab stays active.

import { I18nProvider } from "@lingui/react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WoTab, WoTabs } from "../components/WoTabs.tsx";
import { activateLocale, i18n } from "../i18n.ts";

const ALL: WoTab[] = [
  { key: "overview" },
  { key: "checklist", count: 4 },
  { key: "parts" },
  { key: "time" },
  { key: "timeline", count: 3 },
];

/** The page's shape: the row, then one wrapper per run — two for Overview, as in two columns. */
function Page({ tabs = ALL }: { tabs?: readonly WoTab[] }) {
  return (
    <I18nProvider i18n={i18n}>
      <div className="wo">
        <WoTabs tabs={tabs} />
        <div data-wo-group="overview" data-testid="run-overview-left" />
        <div data-wo-group="checklist" data-testid="run-checklist" />
        <div data-wo-group="parts" data-testid="run-parts" />
        <div data-wo-group="time" data-testid="run-time" />
        <div data-wo-group="timeline" data-testid="run-timeline" />
        <div data-wo-group="overview" data-testid="run-overview-right" />
      </div>
    </I18nProvider>
  );
}

const current = () =>
  screen
    .getAllByRole("button")
    .filter((b) => b.getAttribute("aria-current") === "true")
    .map((b) => b.getAttribute("data-testid"));

/** A stand-in IntersectionObserver that remembers what it watches and lets the test report entries. */
class FakeObserver {
  static all: FakeObserver[] = [];
  watched: Element[] = [];
  disconnected = false;
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit | undefined,
  ) {
    FakeObserver.all.push(this);
  }
  observe(el: Element): void {
    this.watched.push(el);
  }
  unobserve(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  disconnect(): void {
    this.disconnected = true;
  }
  report(...changes: Array<[testId: string, isIntersecting: boolean]>): void {
    const entries = changes.map(
      ([testId, isIntersecting]) =>
        ({
          target: screen.getByTestId(testId),
          isIntersecting,
        }) as unknown as IntersectionObserverEntry,
    );
    act(() => this.callback(entries, this as unknown as IntersectionObserver));
  }
}

describe("WoTabs (contracts §184.2)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    FakeObserver.all = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    // jsdom has no scrollIntoView: the tests that need it put a spy there.
    (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = undefined;
    // drops the own property a test put over jsdom's getter
    Reflect.deleteProperty(document.documentElement, "scrollHeight");
  });

  it("one tab per run with its count; the first is current without an observer", () => {
    render(<Page />);
    expect(screen.getByRole("navigation", { name: "Sections" })).toBe(
      screen.getByTestId("wo-tabs"),
    );
    expect(
      screen.getAllByRole("button").map((b) => [b.getAttribute("data-testid"), b.textContent]),
    ).toEqual([
      ["wo-tab-overview", "Overview"],
      ["wo-tab-checklist", "Checklist · 4"],
      ["wo-tab-parts", "Parts"],
      ["wo-tab-time", "Time"],
      ["wo-tab-timeline", "Timeline · 3"],
    ]);
    expect(current()).toEqual(["wo-tab-overview"]);
  });

  it("only the tabs the page hands over", () => {
    render(<Page tabs={[{ key: "overview" }, { key: "timeline", count: 0 }]} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Overview",
      "Timeline · 0",
    ]);
  });

  it("a tap scrolls the first wrapper of the run to the top, smoothly", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<Page />);
    fireEvent.click(screen.getByTestId("wo-tab-time"));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
    expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByTestId("run-time"));
    expect(current()).toEqual(["wo-tab-time"]);
  });

  it("Overview goes to the top of the page, not to its wrapper; reduced motion does not glide", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    render(<Page />);
    fireEvent.click(screen.getByTestId("wo-tab-parts"));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "auto" });
    fireEvent.click(screen.getByTestId("wo-tab-overview"));
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "auto" });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(current()).toEqual(["wo-tab-overview"]);
  });

  it("the observer watches every wrapper of a tab; the topmost one in the zone is current", () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    render(<Page />);
    expect(FakeObserver.all).toHaveLength(1);
    const observer = FakeObserver.all[0] as FakeObserver;
    expect(observer.watched.map((el) => el.getAttribute("data-wo-group"))).toEqual([
      "overview",
      "checklist",
      "parts",
      "time",
      "timeline",
      "overview",
    ]);
    // below the rail and the row at the top, 60 % off the bottom
    expect(observer.options?.rootMargin).toMatch(/0px -60% 0px$/);

    observer.report(["run-overview-left", true]);
    expect(current()).toEqual(["wo-tab-overview"]);
    // the checklist enters while the end of Overview is still in the zone: the topmost stays
    observer.report(["run-checklist", true]);
    expect(current()).toEqual(["wo-tab-overview"]);
    // Overview leaves at the top: the checklist is the topmost now
    observer.report(["run-overview-left", false]);
    expect(current()).toEqual(["wo-tab-checklist"]);
    observer.report(["run-parts", true], ["run-checklist", false]);
    expect(current()).toEqual(["wo-tab-parts"]);
    // nothing in the zone: the tab stays
    observer.report(["run-parts", false]);
    expect(current()).toEqual(["wo-tab-parts"]);
  });

  it("at the very end of the page the last tab is current, also when no run crossed the zone", () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    // a frame that runs at once (and has no id to hold on to)
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
      frame(0);
      return 0;
    });
    render(<Page />);
    const observer = FakeObserver.all[0] as FakeObserver;
    observer.report(["run-time", true]);
    expect(current()).toEqual(["wo-tab-time"]);
    // the page is 3 000 px tall and scrolled to its bottom: a scroll event, no crossing
    Object.defineProperty(document.documentElement, "scrollHeight", {
      configurable: true,
      value: 3000,
    });
    vi.stubGlobal("scrollY", 3000 - window.innerHeight);
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(current()).toEqual(["wo-tab-timeline"]);
    // away from the end the run in the zone is current again
    vi.stubGlobal("scrollY", 100);
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(current()).toEqual(["wo-tab-time"]);
  });

  it("the observer is dropped when the tabs change, and a new one watches the new runs", () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    const view = render(<Page />);
    const first = FakeObserver.all[0] as FakeObserver;
    view.rerender(<Page tabs={[{ key: "overview" }, { key: "timeline", count: 1 }]} />);
    expect(first.disconnected).toBe(true);
    const second = FakeObserver.all[1] as FakeObserver;
    expect(second.watched.map((el) => el.getAttribute("data-wo-group"))).toEqual([
      "overview",
      "timeline",
      "overview",
    ]);
  });
});
