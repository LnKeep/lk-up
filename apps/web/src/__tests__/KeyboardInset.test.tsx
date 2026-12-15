// The on-screen keyboard (phone test 0.13.0, finding 6): a fake `visualViewport` shrinks like the
// iPhone's under its keyboard; the shell publishes `--keyboard-inset` / `--keyboard-room` /
// `data-keyboard` and scrolls a focused field's form actions above the keyboard and its accessory
// bar (∧ ∨ ✓), never pushing the field under the header.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCESSORY_PX,
  actionsFor,
  keyboardMetrics,
  resizedKeyboardMetrics,
  revealDelta,
  useKeyboardInset,
} from "../shell/keyboard.ts";

class FakeViewport extends EventTarget {
  width = 390;
  height = 768;
  offsetTop = 0;
  scale = 1;
}

const LAYOUT = 768;
const KEYBOARD = 336;

function rect(top: number, bottom: number): DOMRect {
  return {
    top,
    bottom,
    left: 0,
    right: 390,
    width: 390,
    height: bottom - top,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function Probe() {
  useKeyboardInset();
  return (
    <>
      <header className="ui-shell__top" data-testid="rail" />
      <form aria-label="Log time">
        <input aria-label="Hours" inputMode="numeric" />
        <input aria-label="Remember me" type="checkbox" />
        <div data-testid="actions">
          <button type="submit">Save time</button>
          <button type="button">Cancel</button>
        </div>
      </form>
    </>
  );
}

const root = () => document.documentElement;
const cssVar = (name: string) => root().style.getPropertyValue(name);

describe("useKeyboardInset", () => {
  let vv: FakeViewport;
  let scrollBy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vv = new FakeViewport();
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: LAYOUT });
    scrollBy = vi.fn();
    window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window, "visualViewport", { configurable: true, value: undefined });
  });

  /** The keyboard slides up (or down) under a focused field. */
  async function keyboard(height: number, offsetTop = 0): Promise<void> {
    vv.height = LAYOUT - height;
    vv.offsetTop = offsetTop;
    await act(async () => {
      vv.dispatchEvent(new Event("resize"));
      await vi.advanceTimersByTimeAsync(200);
    });
  }

  it("publishes the keyboard and brings Save above it and its bar", async () => {
    render(<Probe />);
    expect(cssVar("--keyboard-inset")).toBe("0px");
    expect(cssVar("--keyboard-room")).toBe("0px");
    expect(root().dataset.keyboard).toBeUndefined();

    vi.spyOn(screen.getByTestId("rail"), "getBoundingClientRect").mockReturnValue(rect(0, 56));
    const hours = screen.getByLabelText("Hours");
    vi.spyOn(hours, "getBoundingClientRect").mockReturnValue(rect(300, 350));
    vi.spyOn(screen.getByTestId("actions"), "getBoundingClientRect").mockReturnValue(
      rect(370, 420),
    );

    // focus without a keyboard yet (a desktop, or before it slides up): nothing moves
    await act(async () => {
      hours.focus();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(root().dataset.keyboard).toBeUndefined();
    expect(scrollBy).not.toHaveBeenCalled();

    await keyboard(KEYBOARD);
    expect(cssVar("--keyboard-inset")).toBe(`${KEYBOARD}px`);
    expect(cssVar("--keyboard-room")).toBe(`${KEYBOARD + ACCESSORY_PX}px`);
    expect(root().dataset.keyboard).toBe("open");
    // visible: 64 (header + margin) .. 768 − 336 − 56 = 376; the actions end at 420 → 44 down
    expect(scrollBy).toHaveBeenCalledTimes(1);
    expect(scrollBy).toHaveBeenCalledWith({ top: 44 });

    // once per focus: the keyboard settling again does not scroll the page under the thumb
    await keyboard(KEYBOARD);
    expect(scrollBy).toHaveBeenCalledTimes(1);

    // the visual viewport pans: fixed layers follow what is left of the keyboard over the page
    vv.offsetTop = 100;
    act(() => {
      vv.dispatchEvent(new Event("scroll"));
    });
    expect(cssVar("--keyboard-inset")).toBe(`${KEYBOARD - 100}px`);

    // the keyboard goes with the focus
    await act(async () => {
      hours.blur();
      fireEvent.focusOut(hours);
      await vi.advanceTimersByTimeAsync(200);
    });
    await keyboard(0);
    expect(cssVar("--keyboard-inset")).toBe("0px");
    expect(cssVar("--keyboard-room")).toBe("0px");
    expect(root().dataset.keyboard).toBeUndefined();
  });

  it("never scrolls the field under the header to show the actions", async () => {
    render(<Probe />);
    vi.spyOn(screen.getByTestId("rail"), "getBoundingClientRect").mockReturnValue(rect(0, 56));
    const hours = screen.getByLabelText("Hours");
    vi.spyOn(hours, "getBoundingClientRect").mockReturnValue(rect(80, 130));
    vi.spyOn(screen.getByTestId("actions"), "getBoundingClientRect").mockReturnValue(
      rect(600, 650),
    );
    await act(async () => {
      hours.focus();
    });
    await keyboard(KEYBOARD);
    // room above the field: 80 − 64 = 16 px, although the actions would need 274
    expect(scrollBy).toHaveBeenCalledWith({ top: 16 });
  });

  it("a pinch zoom, a toolbar or a checkbox is not a keyboard", () => {
    expect(keyboardMetrics(LAYOUT, { height: 432, offsetTop: 0 }, true)).toEqual({
      height: 336,
      inset: 336,
    });
    expect(keyboardMetrics(LAYOUT, { height: 432, offsetTop: 0, scale: 2 }, true).height).toBe(0);
    expect(keyboardMetrics(LAYOUT, { height: 700, offsetTop: 0 }, true).height).toBe(0);
    expect(keyboardMetrics(LAYOUT, { height: 432, offsetTop: 0 }, false).height).toBe(0);
    expect(keyboardMetrics(LAYOUT, null, true).height).toBe(0);
  });

  it("the actions are the submit button's row, or a marked element", () => {
    render(<Probe />);
    expect(actionsFor(screen.getByLabelText("Hours"))).toBe(screen.getByTestId("actions"));
    const marked = document.createElement("div");
    marked.dataset.formActions = "";
    screen.getByRole("form", { name: "Log time" }).append(marked);
    expect(actionsFor(screen.getByLabelText("Hours"))).toBe(marked);
    expect(actionsFor(document.body)).toBeNull();
    // scrolling up to a field above the visible part
    expect(revealDelta({ top: 20, bottom: 60 }, null, 64, 376)).toBe(-44);
  });
});

// Contracts §136.1: the Android WebView is resized under its keyboard — the layout viewport
// shrinks with the visual one — so the shell reads the keyboard as the page's shrink against its
// height at rest, hides the tab bar and scrolls the field out from under the rail (the owner's
// phone run of 2026-10-13: the first line of Action taken sat under «LK Up»).
describe("useKeyboardInset on Android (contracts §136.1)", () => {
  let vv: FakeViewport;
  let scrollBy: ReturnType<typeof vi.fn>;

  function layout(height: number, width = 390): void {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    vv.height = height;
    vv.width = width;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vv = new FakeViewport();
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    layout(LAYOUT);
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => "android",
    };
    scrollBy = vi.fn();
    window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { Capacitor?: unknown }).Capacitor = undefined;
    Object.defineProperty(window, "visualViewport", { configurable: true, value: undefined });
  });

  /** The system resizes the page: the window and the visual viewport shrink together. */
  async function resize(height: number, width = 390): Promise<void> {
    layout(height, width);
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("resize"));
      await vi.advanceTimersByTimeAsync(200);
    });
  }

  it("reads the page's shrink as the keyboard, hides the tab bar and frees the field from the rail", async () => {
    render(<Probe />);
    vi.spyOn(screen.getByTestId("rail"), "getBoundingClientRect").mockReturnValue(rect(0, 56));
    const hours = screen.getByLabelText("Hours");
    // Chromium's own focus scroll left the first line under the 56 px rail
    vi.spyOn(hours, "getBoundingClientRect").mockReturnValue(rect(40, 90));
    vi.spyOn(screen.getByTestId("actions"), "getBoundingClientRect").mockReturnValue(
      rect(300, 350),
    );
    await act(async () => {
      hours.focus();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(root().dataset.keyboard).toBeUndefined();

    await resize(LAYOUT - KEYBOARD);
    expect(root().dataset.keyboard).toBe("open");
    // fixed layers and the page already end above the keyboard
    expect(cssVar("--keyboard-inset")).toBe("0px");
    expect(cssVar("--keyboard-room")).toBe("0px");
    // visible: 64 (rail + margin) .. 432 (no accessory bar); the field's top at 40 → 24 up
    expect(scrollBy).toHaveBeenCalledTimes(1);
    expect(scrollBy).toHaveBeenCalledWith({ top: -24 });

    // the keyboard goes: the page grows back, nothing is open
    await act(async () => {
      hours.blur();
      fireEvent.focusOut(hours);
      await vi.advanceTimersByTimeAsync(200);
    });
    await resize(LAYOUT);
    expect(root().dataset.keyboard).toBeUndefined();
  });

  it("a rotation while editing is not a keyboard: the height at rest is taken afresh", async () => {
    render(<Probe />);
    const hours = screen.getByLabelText("Hours");
    await act(async () => {
      hours.focus();
      await vi.advanceTimersByTimeAsync(200);
    });
    await resize(360, 800);
    expect(root().dataset.keyboard).toBeUndefined();
    expect(scrollBy).not.toHaveBeenCalled();
    // then the keyboard comes up in landscape: measured against the landscape height
    await resize(360 - 200, 800);
    expect(root().dataset.keyboard).toBe("open");
  });

  it("the resized keyboard's metrics", () => {
    expect(resizedKeyboardMetrics(LAYOUT, LAYOUT - KEYBOARD, true)).toEqual({
      height: KEYBOARD,
      inset: 0,
    });
    expect(resizedKeyboardMetrics(LAYOUT, LAYOUT - 60, true).height).toBe(0);
    expect(resizedKeyboardMetrics(LAYOUT, LAYOUT - KEYBOARD, false).height).toBe(0);
  });
});
