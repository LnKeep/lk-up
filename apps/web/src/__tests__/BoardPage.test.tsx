// Contracts §160.5: the wall board page. The token arrives in the address fragment and is kept and
// removed from the address; the page asks `/api/board/data` with it every poll; the three panels, their
// counts, «+N more» and the empty lines; the durations run while the data is current and stand still when
// it is not; a failed poll turns the top red; a 401 ends it all; a new build reloads; the dark theme and
// the site's language are the page's own and leave the device's alone; and nothing on the page can be
// touched. `fetch` is scripted; the poll, the stale limit, the tick and the clock are the page's props.
// Time here is the page's own: a test that needs time to pass moves the injected clock and waits for the
// page to read it (`afterTicks`), never for a stretch of real time, so a loaded machine changes how long
// a test takes and not what it sees.

import { I18nProvider } from "@lingui/react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { BOARD_STORAGE_KEY, type BoardData, readStoredBoard } from "../lib/board.ts";
import { BoardPage, type BoardPageProps } from "../pages/BoardPage.tsx";

const TOKEN = `lkboard_${"Ab3_-".repeat(8)}xyz`;
const MIN = 60_000;
const HOUR = 60 * MIN;
/**
 * The poll of a test that is not about polling: the page asks once, at the start, and not again. A
 * second answer would start the durations over from the clock of that moment, so a test that moves
 * the clock would race the next poll for the state it wants to see.
 */
const ONE_ANSWER = HOUR;
/** 08:07 in Los Angeles, 17:07 in Madrid. */
const SERVER_NOW = Date.UTC(2026, 9, 21, 15, 7);

function board(over: Partial<BoardData> = {}): BoardData {
  return {
    v: 1,
    build: "1.0.0",
    now: SERVER_NOW,
    site: { name: "Main site", timezone: "America/Los_Angeles", locale: "en" },
    down: {
      total: 2,
      more: 0,
      items: [
        {
          machine: { code: "A-0042", name: "Press 4" },
          reason: "breakdown",
          reason_label: null,
          since: SERVER_NOW - (3 * HOUR + 5 * MIN),
        },
        {
          machine: { code: "A-0043", name: "Filler" },
          reason: "other",
          reason_label: "Mould change",
          since: SERVER_NOW - 30 * MIN,
        },
      ],
    },
    orders: {
      total: 14,
      more: 2,
      items: [
        {
          number: "WO-7",
          title: "Replace belt",
          priority: "critical",
          status: "in_progress",
          machine: { code: "A-0042", name: "Press 4" },
        },
        { number: "WO-9", title: "Lubricate", priority: "low", status: "open", machine: null },
      ],
    },
    requests: {
      total: 1,
      more: 0,
      items: [
        {
          number: "REQ-3",
          title: "Noise at the filler",
          priority: "high",
          machine: { code: null, name: "Filler" },
        },
      ],
    },
    ...over,
  };
}

const EMPTY = { total: 0, items: [], more: 0 };

interface Script {
  /** What each call answers, in turn; the last one repeats. A function can throw (a dead network). */
  steps: Array<() => Response | Promise<Response>>;
  calls: Array<{ url: string; init: RequestInit | undefined }>;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (data: BoardData) => () => json(200, data);
const dead = () => {
  throw new TypeError("Failed to fetch");
};

function script(...steps: Script["steps"]): Script {
  const s: Script = { steps, calls: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      s.calls.push({ url: String(input), init });
      const step = s.steps[Math.min(s.calls.length - 1, s.steps.length - 1)];
      if (!step) throw new Error("no step");
      return step();
    }),
  );
  return s;
}

function show(props: BoardPageProps = {}) {
  return render(
    <I18nProvider i18n={i18n}>
      <BoardPage pollMs={ONE_ANSWER} tickMs={10} {...props} />
    </I18nProvider>,
  );
}

/** A clock for the page that counts how often the page reads it. */
function counted(read: () => number = Date.now) {
  const clock = {
    reads: 0,
    now: () => {
      clock.reads += 1;
      return read();
    },
  };
  return clock;
}

/**
 * Lets the page's time pass: waits until the page has read the clock `n` more times (it reads it at
 * every tick), so whatever the clock now says has reached its state, however slow the machine is.
 */
async function afterTicks(clock: { reads: number }, n: number): Promise<void> {
  const target = clock.reads + n;
  await waitFor(() => expect(clock.reads).toBeGreaterThanOrEqual(target));
}

function openAddress(hash = `#t=${TOKEN}`): void {
  window.history.replaceState(null, "", `/board${hash}`);
}

beforeEach(async () => {
  await activateLocale("en");
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  openAddress("");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The `Authorization` header of a recorded call. */
const authOf = (call: Script["calls"][number] | undefined): string | undefined =>
  (call?.init?.headers as Record<string, string> | undefined)?.Authorization;

/** Everything a person could touch. */
const TOUCHABLE =
  'a, button, input, select, textarea, summary, [tabindex], [role="button"], [role="link"], [contenteditable]';

describe("pairing (contracts §160.5)", () => {
  it("takes the token from the address fragment, removes it from the address, keeps it, and asks with it in a header", async () => {
    const s = script(ok(board()));
    openAddress();
    show();
    await screen.findByTestId("board-down");
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/board");
    expect(readStoredBoard()?.token).toBe(TOKEN);
    const first = s.calls[0];
    expect(first?.url).toBe("/api/board/data");
    expect(first?.url).not.toContain(TOKEN);
    expect(authOf(first)).toBe(`Bearer ${TOKEN}`);
    expect(first?.init?.credentials).toBe("omit");
    expect(first?.init?.cache).toBe("no-store");
    expect(first?.init?.referrerPolicy).toBe("no-referrer");
  });

  it("opens with the token kept before when the address has none (a screen that restarted)", async () => {
    localStorage.setItem(BOARD_STORAGE_KEY, JSON.stringify({ token: TOKEN, locale: null }));
    const s = script(ok(board()));
    show();
    await screen.findByTestId("board-down");
    expect(authOf(s.calls[0])).toBe(`Bearer ${TOKEN}`);
  });

  it("with no token anywhere says the screen is not set up and asks the server for nothing", async () => {
    const s = script(ok(board()));
    show();
    const wall = await screen.findByTestId("board");
    expect(wall.getAttribute("data-state")).toBe("unpaired");
    expect(wall.textContent).toContain("Not authorised");
    expect(wall.textContent).toContain("This screen is not set up.");
    expect(s.calls).toEqual([]);
    expect(wall.querySelectorAll(TOUCHABLE)).toHaveLength(0);
  });

  it("drops a fragment that holds no token and still uses the one kept", async () => {
    localStorage.setItem(BOARD_STORAGE_KEY, JSON.stringify({ token: TOKEN, locale: null }));
    script(ok(board()));
    openAddress("#t=lkboard_short");
    show();
    await screen.findByTestId("board-down");
    expect(window.location.hash).toBe("");
  });
});

describe("what the screen shows (contracts §160.4–160.5)", () => {
  it("shows the site, the three panels with their counts, the rows with words for priority, status and reason, and «+N more»", async () => {
    script(ok(board()));
    openAddress();
    show({ clock: () => 1_000 });
    const down = await screen.findByTestId("board-down");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Main site");
    expect(within(down).getByRole("heading").textContent).toBe("Down now2");
    const downRows = within(down).getAllByRole("listitem");
    expect(downRows[0]?.textContent).toContain("A-0042 Press 4");
    expect(downRows[0]?.textContent).toContain("Breakdown");
    expect(downRows[0]?.textContent).toContain("3 h 05 min");
    // a configurable reason shows its own name
    expect(downRows[1]?.textContent).toContain("Mould change");
    expect(downRows[1]?.textContent).toContain("30 min");
    expect(within(down).queryByTestId("board-more")).toBeNull();

    const orders = screen.getByTestId("board-orders");
    expect(within(orders).getByRole("heading").textContent).toBe("Open work orders14");
    const orderRows = within(orders).getAllByRole("listitem");
    expect(orderRows[0]?.textContent).toContain("Critical");
    expect(orderRows[0]?.textContent).toContain("WO-7 Replace belt");
    expect(orderRows[0]?.textContent).toContain("A-0042 Press 4 · In progress");
    expect(orderRows[1]?.textContent).toContain("Low");
    expect(orderRows[1]?.textContent).toContain("WO-9 Lubricate");
    expect(within(orders).getByTestId("board-more").textContent).toBe("+2 more");

    const requests = screen.getByTestId("board-requests");
    expect(within(requests).getByRole("heading").textContent).toBe("New requests1");
    const reqRow = within(requests).getAllByRole("listitem")[0];
    expect(reqRow?.textContent).toContain("High");
    expect(reqRow?.textContent).toContain("REQ-3 Noise at the filler");
    expect(reqRow?.textContent).toContain("Filler");

    // a quiet «Updated hh:mm» in the site's zone
    expect(screen.getByTestId("board-updated").textContent).toBe("Updated 08:07");
    expect(screen.getByTestId("board").getAttribute("data-state")).toBe("live");
    expect(screen.queryByTestId("board-lost")).toBeNull();
  });

  it("says so, in words, when a list is empty", async () => {
    script(ok(board({ down: EMPTY, orders: EMPTY, requests: EMPTY })));
    openAddress();
    show();
    await screen.findByText("Nothing is down.");
    expect(screen.getByText("No open work orders.")).toBeTruthy();
    expect(screen.getByText("No new requests.")).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Down now0",
      "Open work orders0",
      "New requests0",
    ]);
  });

  it("has nothing to touch: no link, button, field or focusable element", async () => {
    script(ok(board()));
    openAddress();
    show();
    const wall = await screen.findByTestId("board");
    await screen.findByTestId("board-down");
    expect(wall.querySelectorAll(TOUCHABLE)).toHaveLength(0);
    expect(wall.querySelectorAll("[onclick]")).toHaveLength(0);
  });

  it("runs the durations on the server's time plus the time since the answer, so a wrong device clock does not matter", async () => {
    let local = 1_000_000;
    script(ok(board()));
    openAddress();
    // one answer only (the default poll): the durations run on from it while the clock moves
    show({ clock: () => local, staleMs: 10 * HOUR });
    const down = await screen.findByTestId("board-down");
    expect(within(down).getAllByRole("listitem")[0]?.textContent).toContain("3 h 05 min");
    local += 10 * MIN;
    await waitFor(() =>
      expect(within(down).getAllByRole("listitem")[0]?.textContent).toContain("3 h 15 min"),
    );
  });
});

describe("a connection that is lost (contracts §160.5)", () => {
  it("turns the top red with the time of the last good data, stands the durations still, and clears on the next good answer", async () => {
    let local = 1_000_000;
    const clock = counted(() => local);
    const net = { up: true };
    script(() => (net.up ? json(200, board()) : dead()));
    openAddress();
    show({ clock: clock.now, pollMs: 15, staleMs: 10 * HOUR });
    const down = await screen.findByTestId("board-down");
    expect(within(down).getAllByRole("listitem")[0]?.textContent).toContain("3 h 05 min");
    expect(screen.queryByTestId("board-lost")).toBeNull();
    // the network goes
    net.up = false;
    const lost = await screen.findByTestId("board-lost");
    expect(lost.getAttribute("role")).toBe("alert");
    expect(lost.textContent).toBe("No connection — data from 08:07");
    expect(screen.getByTestId("board").getAttribute("data-state")).toBe("stale");
    // time passes on the device: the numbers on the wall do not move
    local += 20 * MIN;
    await afterTicks(clock, 5);
    expect(screen.getByTestId("board-lost").textContent).toBe("No connection — data from 08:07");
    expect(within(down).getAllByRole("listitem")[0]?.textContent).toContain("3 h 05 min");
    // the connection comes back: current again, and the durations are those of the new answer
    net.up = true;
    await waitFor(() => expect(screen.queryByTestId("board-lost")).toBeNull());
    expect(screen.getByTestId("board").getAttribute("data-state")).toBe("live");
  });

  it("is not current either when no answer comes at all: a request that hangs turns the top red once the limit has passed", async () => {
    let local = 1_000_000;
    script(ok(board()), () => new Promise<Response>(() => undefined));
    openAddress();
    show({ clock: () => local, pollMs: 20, staleMs: 90_000 });
    await screen.findByTestId("board-down");
    expect(screen.queryByTestId("board-lost")).toBeNull();
    local += 91_000;
    const lost = await screen.findByTestId("board-lost");
    expect(lost.textContent).toBe("No connection — data from 08:07");
  });

  it("with no answer yet, says only «No connection»", async () => {
    script(dead);
    openAddress();
    show();
    expect((await screen.findByTestId("board-lost")).textContent).toBe("No connection");
    expect(screen.queryByTestId("board-down")).toBeNull();
  });

  it("treats an answer that is not this version's data as a failed poll", async () => {
    script(() => json(200, { hello: "world" }));
    openAddress();
    show();
    expect((await screen.findByTestId("board-lost")).textContent).toBe("No connection");
  });

  it("treats a server error and a rate limit as a lost connection, not as a revoked board", async () => {
    for (const status of [500, 503, 429]) {
      cleanup();
      const s = script(() => json(status, { error: "x" }));
      openAddress();
      show();
      expect((await screen.findByTestId("board-lost")).textContent, String(status)).toBe(
        "No connection",
      );
      // the token stays: this is not a refusal of it
      expect(readStoredBoard()?.token).toBe(TOKEN);
      expect(s.calls.length).toBeGreaterThan(0);
    }
  });
});

describe("an access that has ended (contracts §160.5)", () => {
  it("shows «Not authorised», drops the token and stops asking when the server says 401", async () => {
    const s = script(ok(board()), () => json(401, { error: "unauthorized" }));
    const clock = counted();
    openAddress();
    show({ clock: clock.now, pollMs: 20 });
    await screen.findByTestId("board-down");
    await waitFor(() =>
      expect(screen.getByTestId("board").getAttribute("data-state")).toBe("unauthorized"),
    );
    const wall = screen.getByTestId("board");
    expect(wall.textContent).toContain("Not authorised");
    expect(wall.textContent).toContain("This screen's access has ended.");
    expect(readStoredBoard()).toBeNull();
    expect(screen.queryByTestId("board-down")).toBeNull();
    expect(wall.querySelectorAll(TOUCHABLE)).toHaveLength(0);
    const asked = s.calls.length;
    // a few polls' worth of the page's own time (6 ticks of 10 ms against a poll of 20 ms)
    await afterTicks(clock, 6);
    expect(s.calls.length).toBe(asked);
  });

  it("is unauthorised from the first answer for a board that never worked", async () => {
    script(() => json(401, { error: "unauthorized" }));
    openAddress();
    show();
    await waitFor(() =>
      expect(screen.getByTestId("board").getAttribute("data-state")).toBe("unauthorized"),
    );
    expect(readStoredBoard()).toBeNull();
  });
});

describe("a new server version (contracts §160.5)", () => {
  it("reloads the page once when the build changes, and not when it stays", async () => {
    const reload = vi.fn();
    script(ok(board()), ok(board()), ok(board({ build: "1.1.0" })));
    const clock = counted();
    openAddress();
    show({ clock: clock.now, reload, pollMs: 20 });
    await screen.findByTestId("board-down");
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    // a few polls' worth of the page's own time: the page does not ask again after it reloads
    await afterTicks(clock, 6);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("the page's own theme and language (contracts §160.5)", () => {
  it("is dark whatever the device's setting is, and gives the device's setting back when it leaves", async () => {
    localStorage.setItem("lkup.theme", "light");
    document.documentElement.dataset.theme = "contrast";
    script(ok(board()));
    openAddress();
    const view = show();
    await screen.findByTestId("board-down");
    expect(document.documentElement.dataset.theme).toBe("dark");
    view.unmount();
    // «light» is the default: the attribute is gone
    expect(document.documentElement.dataset.theme).toBeUndefined();
    localStorage.setItem("lkup.theme", "contrast");
    const again = show();
    await screen.findByTestId("board");
    expect(document.documentElement.dataset.theme).toBe("dark");
    again.unmount();
    expect(document.documentElement.dataset.theme).toBe("contrast");
  });

  it("speaks the site's language without changing the device's own choice, and remembers it for the next start", async () => {
    localStorage.setItem("lkup.locale", "en");
    script(ok(board({ site: { name: "Planta A", timezone: "Europe/Madrid", locale: "es" } })));
    openAddress();
    show();
    await screen.findByTestId("board-down");
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 2, name: /^Paradas/ })).toBeTruthy(),
    );
    expect(screen.getByTestId("board-updated").textContent).toBe("Actualizado 17:07");
    expect(screen.getAllByText("Avería").length).toBeGreaterThan(0);
    // the device's language setting is as it was
    expect(localStorage.getItem("lkup.locale")).toBe("en");
    expect(readStoredBoard()).toEqual({ token: TOKEN, locale: "es" });
  });
});

describe("the screen stays awake where the browser allows it", () => {
  it("asks for a screen wake lock and lets it go when the page leaves", async () => {
    const release = vi.fn(async () => undefined);
    const request = vi.fn(async () => ({ release }));
    Object.defineProperty(window.navigator, "wakeLock", { configurable: true, value: { request } });
    try {
      script(ok(board()));
      openAddress();
      const view = show();
      await screen.findByTestId("board-down");
      await waitFor(() => expect(request).toHaveBeenCalledWith("screen"));
      await act(async () => view.unmount());
      expect(release).toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window.navigator, "wakeLock");
    }
  });

  it("goes on without one", async () => {
    Reflect.deleteProperty(window.navigator, "wakeLock");
    script(ok(board()));
    openAddress();
    show();
    expect(await screen.findByTestId("board-down")).toBeTruthy();
  });
});
