// Pull to sync (contracts §187.2–§187.5): a pull from the top of Home and the lists on a touch
// screen below 900 px runs the Sync page's own «Sync now» and a row says how it goes. The sync
// context is a stand-in; the gesture's own steps are `shell/pull.test.ts`, the table of screens
// `shell/pull-routes.test.ts`, the real Chromium touch is `e2e/tests/pull-to-sync.spec.ts`.

import { I18nProvider } from "@lingui/react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { QUIET_RETRY_DELAYS_MS } from "../lib/quiet-retry.ts";
import { PullToSync } from "../shell/PullToSync.tsx";

const phone = vi.hoisted(() => ({ haptic: vi.fn() }));

vi.mock("@lkup/mobile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lkup/mobile")>();
  return { ...actual, haptic: phone.haptic };
});

const ctx = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock("../sync/context.tsx", () => ({ useSync: () => ctx.value }));

/** What `matchMedia` says: a phone-sized, touch screen unless a test changes it. */
const media = { narrow: true, coarse: true };

function installMatchMedia(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches:
        (query === "(max-width: 899px)" && media.narrow) ||
        (query === "(pointer: coarse)" && media.coarse),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
}

interface Deferred {
  promise: Promise<unknown>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<unknown>((res) => {
    resolve = () => res({ pushed: 0, pulled: true, bootstrapped: false, recovered: null });
  });
  return { promise, resolve };
}

/** The sync context: `syncNow` is a spy that, like the loop, sets `state.syncing` while it runs. */
function setCtx(
  over: Record<string, unknown> = {},
  round: () => Promise<unknown> = () => Promise.resolve({}),
) {
  const syncNow = vi.fn(() => {
    ctx.value = { ...ctx.value, state: { syncing: true } };
    return round().finally(() => {
      ctx.value = { ...ctx.value, state: { syncing: false } };
    });
  });
  ctx.value = {
    signedIn: true,
    locked: false,
    state: { syncing: false },
    syncNow,
    ...over,
  };
  return syncNow;
}

function Screen({ children }: { children?: ReactNode }) {
  const [n, setN] = useState(0);
  return (
    <>
      <PullToSync />
      <button type="button" onClick={() => setN(n + 1)}>
        poke {n}
      </button>
      {children}
    </>
  );
}

function renderAt(path: string, children?: ReactNode) {
  return render(
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="*" element={<Screen>{children}</Screen>} />
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
}

const point = (y: number, x = 100) => ({ clientX: x, clientY: y });
/** `at` defaults to the document; the touch targets are real elements when a test needs one. */
const touchStart = (y = 100, at: Element | Document = document) =>
  fireEvent.touchStart(at, { touches: [point(y)] });
const touchMove = (y: number, x = 100) => fireEvent.touchMove(document, { touches: [point(y, x)] });
const touchEnd = () => fireEvent.touchEnd(document, { touches: [] });

/** A pull of `dy` px from y = 100. */
async function pull(dy: number): Promise<void> {
  await act(async () => {
    touchStart();
    touchMove(100 + dy / 2);
    touchMove(100 + dy);
    touchEnd();
  });
}

const row = () => screen.getByTestId("pull-to-sync");
const phaseOrNone = () => screen.queryByTestId("pull-to-sync")?.dataset.phase ?? "none";
const phaseOf = () => row().dataset.phase;
const statusText = () => screen.getByRole("status").textContent;

function setScrollY(y: number): void {
  Object.defineProperty(window, "scrollY", { configurable: true, value: y });
}

beforeEach(async () => {
  await activateLocale("en");
  media.narrow = true;
  media.coarse = true;
  installMatchMedia();
  phone.haptic.mockClear();
  setCtx();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setScrollY(0);
  delete document.documentElement.dataset.keyboard;
  delete document.documentElement.dataset.pull;
});

describe("PullToSync: a pull that syncs (contracts §187.3, §187.4)", () => {
  it("a 100 px pull on Work orders syncs once: Syncing…, then Up to date, then the row goes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const round = deferred();
    const syncNow = setCtx({}, () => round.promise);
    renderAt("/work-orders");
    await pull(100);
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(phaseOf()).toBe("syncing");
    expect(statusText()).toBe("Syncing…");

    await act(async () => round.resolve());
    expect(phaseOf()).toBe("done");
    expect(statusText()).toBe("Up to date");
    expect(syncNow).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(phaseOf()).toBe("idle");
  });

  it("the words follow the finger: Pull to sync, then Release to sync past the line, and back", async () => {
    renderAt("/work-orders");
    await act(async () => {
      touchStart();
      touchMove(130);
    });
    expect(phaseOf()).toBe("pulling");
    expect(statusText()).toBe("Pull to sync");
    expect(row().style.getPropertyValue("--pull-offset")).toBe(`${(30 * 44) / 72}px`);
    await act(async () => touchMove(190));
    expect(phaseOf()).toBe("armed");
    expect(statusText()).toBe("Release to sync");
    await act(async () => touchMove(150));
    expect(statusText()).toBe("Pull to sync");
    // let go above the line: nothing runs, the row goes
    await act(async () => touchEnd());
    expect(phaseOf()).toBe("idle");
    expect((ctx.value.syncNow as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it("Work orders, Home and the other lists all pull", async () => {
    for (const path of ["/", "/requests", "/parts/counts", "/settings/people", "/notifications"]) {
      const syncNow = setCtx();
      const view = renderAt(path);
      await pull(100);
      expect(syncNow, path).toHaveBeenCalledTimes(1);
      view.unmount();
    }
  });

  it("the phone app feels one tap past the line, once for the crossing", async () => {
    renderAt("/work-orders");
    await act(async () => {
      touchStart();
      touchMove(130);
    });
    expect(phone.haptic).not.toHaveBeenCalled();
    await act(async () => touchMove(190));
    expect(phone.haptic).toHaveBeenCalledTimes(1);
    expect(phone.haptic).toHaveBeenCalledWith("tap");
    await act(async () => touchMove(200));
    expect(phone.haptic).toHaveBeenCalledTimes(1);
    await act(async () => touchEnd());
  });

  it("waits out the quiet retries as «Connecting…» and gives up with Could not sync and Details", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The loop does not run in this stand-in: the round fails before it starts, as it does with no route.
    const syncNow = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
    ctx.value = { ...ctx.value, syncNow };
    renderAt("/work-orders");
    await pull(100);
    expect(statusText()).toBe("Connecting…");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUIET_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
    });
    expect(syncNow.mock.calls.length).toBeGreaterThan(1);
    expect(phaseOf()).toBe("failed");
    expect(statusText()).toBe("Could not sync");
    expect(screen.getByRole("link", { name: "Details" }).getAttribute("href")).toBe("/sync");
    // it stays for 3 s, then goes
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_900);
    });
    expect(phaseOf()).toBe("failed");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(phaseOf()).toBe("idle");
  });

  it("a device that says it is offline hears Offline, without Details", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => false });
    try {
      // a refusal is not retried: the answer is at once
      const syncNow = vi.fn(() => Promise.reject(new Error("refused")));
      ctx.value = { ...ctx.value, syncNow };
      renderAt("/work-orders");
      await pull(100);
      expect(phaseOf()).toBe("failed");
      expect(statusText()).toBe("Offline");
      expect(screen.queryByRole("link", { name: "Details" })).toBeNull();
    } finally {
      Object.defineProperty(globalThis.navigator, "onLine", {
        configurable: true,
        get: () => true,
      });
    }
  });

  it("a sync that is refused says Could not sync with Details, with the device online", async () => {
    const syncNow = vi.fn(() => Promise.reject(new Error("refused")));
    ctx.value = { ...ctx.value, syncNow };
    renderAt("/work-orders");
    await pull(100);
    expect(statusText()).toBe("Could not sync");
    expect(screen.getByTestId("pull-to-sync-details")).toBeTruthy();
  });

  it("leaving the page drops the row and keeps the sync", async () => {
    const round = deferred();
    const syncNow = setCtx({}, () => round.promise);
    renderAt("/work-orders", <LinkTo path="/assets" />);
    await pull(100);
    expect(phaseOf()).toBe("syncing");
    await act(async () => {
      fireEvent.click(screen.getByRole("link", { name: "go /assets" }));
    });
    expect(phaseOf()).toBe("idle");
    // the sync still runs: its end changes nothing on the page, and no second pull starts meanwhile
    await pull(100);
    expect(syncNow).toHaveBeenCalledTimes(1);
    await act(async () => round.resolve());
    expect(phaseOf()).toBe("idle");
    await pull(100);
    expect(syncNow).toHaveBeenCalledTimes(2);
  });
});

function LinkTo({ path }: { path: string }) {
  return <Link to={path}>go {path}</Link>;
}

describe("PullToSync: when a touch is not a pull (contracts §187.2)", () => {
  async function expectNoSync(path: string, prepare?: () => void): Promise<void> {
    const syncNow = setCtx();
    prepare?.();
    renderAt(path);
    await pull(100);
    expect(syncNow).not.toHaveBeenCalled();
    expect(["idle", "none"]).toContain(phaseOrNone());
  }

  it("a pull that stops above the line does nothing", async () => {
    const syncNow = setCtx();
    renderAt("/work-orders");
    await pull(50);
    expect(syncNow).not.toHaveBeenCalled();
    expect(phaseOf()).toBe("idle");
  });

  it("a page scrolled down only scrolls back up", async () => {
    await expectNoSync("/work-orders", () => setScrollY(300));
  });

  it("a record page has no pull", async () => {
    await expectNoSync("/work-orders/X1");
  });

  it("a form has no pull", async () => {
    await expectNoSync("/work-orders/new");
  });

  it("no pull below a dialog, the More sheet or a menu that is rendered", async () => {
    for (const layer of [
      <div key="d" role="dialog" aria-modal="true" />,
      <div key="m" role="alertdialog" aria-modal="true" />,
      <div key="p" role="menu" />,
    ]) {
      const syncNow = setCtx();
      vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({
        length: 1,
      } as unknown as DOMRectList);
      const view = renderAt("/work-orders", layer);
      await pull(100);
      expect(syncNow).not.toHaveBeenCalled();
      view.unmount();
      vi.restoreAllMocks();
    }
  });

  it("a layer that is closed (no boxes) does not stop the pull", async () => {
    const syncNow = setCtx();
    renderAt("/work-orders", <div role="dialog" aria-modal="true" hidden />);
    await pull(100);
    expect(syncNow).toHaveBeenCalledTimes(1);
  });

  it("no pull with the keyboard up", async () => {
    await expectNoSync("/work-orders", () => {
      document.documentElement.dataset.keyboard = "open";
    });
  });

  it("no pull while a round runs", async () => {
    const syncNow = setCtx({ state: { syncing: true } });
    renderAt("/work-orders");
    await pull(100);
    expect(syncNow).not.toHaveBeenCalled();
  });

  it("no second pull while the first one's sync is busy", async () => {
    const round = deferred();
    const syncNow = setCtx({}, () => round.promise);
    renderAt("/work-orders");
    await pull(100);
    expect(syncNow).toHaveBeenCalledTimes(1);
    // the loop's flag is back (the stand-in clears it only when its round ends); the pull still waits
    ctx.value = { ...ctx.value, state: { syncing: false } };
    await pull(100);
    expect(syncNow).toHaveBeenCalledTimes(1);
    await act(async () => round.resolve());
  });

  it("a first move sideways lets the touch go, so the chips row scrolls untouched", async () => {
    const syncNow = setCtx();
    renderAt("/work-orders");
    await act(async () => {
      touchStart();
      touchMove(105, 160);
      touchMove(200, 160);
      touchMove(260, 160);
      touchEnd();
    });
    expect(syncNow).not.toHaveBeenCalled();
    expect(phaseOf()).toBe("idle");
  });

  it("a first move upward lets the touch go", async () => {
    const syncNow = setCtx();
    renderAt("/work-orders");
    await act(async () => {
      touchStart(300);
      touchMove(250);
      touchMove(400);
      touchEnd();
    });
    expect(syncNow).not.toHaveBeenCalled();
  });

  it("no pull without a coarse pointer (a laptop with a touch pad)", async () => {
    media.coarse = false;
    installMatchMedia();
    await expectNoSync("/work-orders");
  });

  it("no pull from 900 px", async () => {
    media.narrow = false;
    installMatchMedia();
    await expectNoSync("/work-orders");
  });

  it("no pull signed out or on a locked device", async () => {
    await expectNoSync("/work-orders", () => setCtx({ signedIn: false }));
    await expectNoSync("/work-orders", () => setCtx({ locked: true }));
  });

  it("a touch that starts in a field, or where the page says so, is not a pull", async () => {
    const syncNow = setCtx();
    renderAt(
      "/work-orders",
      <>
        <input aria-label="note" />
        <textarea aria-label="long note" />
        <select aria-label="pick" />
        <div contentEditable suppressContentEditableWarning>
          rich
        </div>
        <div data-no-pull>
          <span>pad</span>
        </div>
      </>,
    );
    const targets = [
      screen.getByLabelText("note"),
      screen.getByLabelText("long note"),
      screen.getByLabelText("pick"),
      screen.getByText("rich"),
      screen.getByText("pad"),
    ];
    for (const target of targets) {
      await act(async () => {
        touchStart(100, target);
        touchMove(150);
        touchMove(200);
        touchEnd();
      });
    }
    expect(syncNow).not.toHaveBeenCalled();
    // …while the same touch on plain text does pull
    await act(async () => {
      touchStart(100, screen.getByRole("button", { name: /poke/ }));
      touchMove(150);
      touchMove(200);
      touchEnd();
    });
    expect(syncNow).toHaveBeenCalledTimes(1);
  });

  it("a second finger, touchcancel and a scroll end the pull", async () => {
    const syncNow = setCtx();
    renderAt("/work-orders");
    // second finger
    await act(async () => {
      touchStart();
      touchMove(200);
    });
    expect(phaseOf()).toBe("armed");
    await act(async () => {
      fireEvent.touchStart(document, { touches: [point(200), point(220, 200)] });
    });
    expect(phaseOf()).toBe("idle");
    await act(async () => touchEnd());
    // touchcancel
    await act(async () => {
      touchStart();
      touchMove(200);
      fireEvent.touchCancel(document, { touches: [] });
    });
    expect(phaseOf()).toBe("idle");
    await act(async () => touchEnd());
    // a scroll
    await act(async () => {
      touchStart();
      touchMove(200);
    });
    expect(phaseOf()).toBe("armed");
    await act(async () => {
      setScrollY(40);
      fireEvent.scroll(window);
    });
    expect(phaseOf()).toBe("idle");
    await act(async () => touchEnd());
    expect(syncNow).not.toHaveBeenCalled();
  });

  it("the listeners are passive and never stop the page from scrolling", async () => {
    const add = vi.spyOn(document, "addEventListener");
    renderAt("/work-orders");
    const touchCalls = add.mock.calls.filter(([type]) => String(type).startsWith("touch"));
    expect(touchCalls.map(([type]) => type).sort()).toEqual([
      "touchcancel",
      "touchend",
      "touchmove",
      "touchstart",
    ]);
    for (const [, , options] of touchCalls) expect(options).toEqual({ passive: true });
    const move = new Event("touchmove", { cancelable: true });
    Object.defineProperty(move, "touches", { value: [point(180)] });
    await act(async () => {
      touchStart();
      document.dispatchEvent(move);
    });
    expect(move.defaultPrevented).toBe(false);
  });
});

describe("PullToSync: overscroll (contracts §187.5)", () => {
  const pullAttr = () => document.documentElement.dataset.pull;

  it("<html data-pull> is on where the pull is, and off where it is not", () => {
    const view = renderAt("/work-orders");
    expect(pullAttr()).toBe("on");
    view.unmount();
    expect(pullAttr()).toBeUndefined();

    renderAt("/work-orders/X1");
    expect(pullAttr()).toBeUndefined();
  });

  it("it is off on a desktop, without a coarse pointer and signed out", () => {
    media.narrow = false;
    installMatchMedia();
    const wide = renderAt("/work-orders");
    expect(pullAttr()).toBeUndefined();
    wide.unmount();

    media.narrow = true;
    media.coarse = false;
    installMatchMedia();
    const mouse = renderAt("/work-orders");
    expect(pullAttr()).toBeUndefined();
    mouse.unmount();

    media.coarse = true;
    installMatchMedia();
    setCtx({ signedIn: false });
    renderAt("/work-orders");
    expect(pullAttr()).toBeUndefined();
  });

  it("the row is not rendered where the pull is off", () => {
    media.narrow = false;
    installMatchMedia();
    renderAt("/work-orders");
    expect(screen.queryByTestId("pull-to-sync")).toBeNull();
  });
});
