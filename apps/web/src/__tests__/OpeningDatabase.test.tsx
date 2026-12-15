// «Opening the local database…» (contracts §125.3): the one splash every page shows until the
// replica is open. Plain at first; with the way out («Still opening the local database…» and a
// Reload button) once the open says it is slow (`onWaiting` of `openClientDb`, through the sync
// provider) or after it has been on screen for a while without a word.

import { I18nProvider } from "@lingui/react";
import { type ClientDb, MemoryClientDb, type OpenClientDbOptions } from "@lkup/db-client";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { activateLocale, i18n } from "../i18n.ts";
import { SyncProvider, useSync } from "../sync/context.tsx";
import { MemoryKeyStore } from "../sync/keys.ts";

const open = vi.hoisted(() => ({
  opts: null as OpenClientDbOptions | null,
  finish: null as ((db: ClientDb) => void) | null,
}));

// The real open waits on the browser's Web Locks; the test is the one that decides when it ends.
vi.mock("@lkup/db-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lkup/db-client")>()),
  openClientDb: (opts: OpenClientDbOptions) =>
    new Promise<ClientDb>((resolve) => {
      open.opts = opts;
      open.finish = resolve;
    }),
}));

const SLOW_TEXT =
  "Still opening the local database. If LineKeeper Up is open in another tab or window, close it — or reload this page.";

/** What a page does: the splash while the replica is not open, then its content. */
function Page({ lateMs }: { lateMs?: number }) {
  const sync = useSync();
  return sync.ready ? (
    <p data-testid="content">opened</p>
  ) : (
    <>
      <OpeningDatabase lateMs={lateMs} />
      <p data-testid="opening">
        {sync.opening.slow ? "slow" : "quiet"} {sync.opening.attempts} {sync.opening.reason ?? "-"}
      </p>
    </>
  );
}

function App({ lateMs }: { lateMs?: number }) {
  return (
    <I18nProvider i18n={i18n}>
      <SyncProvider runtime={{ live: null, timerMs: 0, keyStore: new MemoryKeyStore() }}>
        <Page lateMs={lateMs} />
      </SyncProvider>
    </I18nProvider>
  );
}

describe("OpeningDatabase", () => {
  beforeEach(async () => {
    open.opts = null;
    open.finish = null;
    await activateLocale("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is the plain splash while the open has not said anything", async () => {
    render(<App />);
    await waitFor(() => expect(open.opts).not.toBeNull());
    const note = screen.getByText("Opening the local database…");
    expect(note.getAttribute("aria-live")).toBe("polite");
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(screen.getByTestId("opening").textContent).toBe("quiet 0 -");
  });

  it("offers the way out once the open reports that it is slow, and says when it opened", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    render(<App />);
    await waitFor(() => expect(open.opts?.onWaiting).toBeTypeOf("function"));

    act(() => open.opts?.onWaiting?.({ attempts: 0, sinceMs: 4000, reason: "slow" }));
    expect(screen.getByText(SLOW_TEXT)).toBeTruthy();
    expect(screen.queryByText("Opening the local database…")).toBeNull();
    expect(screen.getByTestId("opening").textContent).toBe("slow 0 slow");
    // every phase is in the console, for the trace of a failed run
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0]?.[0])).toContain("still opening the local database");
    expect(JSON.stringify(info.mock.calls[0])).toContain('"reason":"slow"');

    act(() => open.opts?.onWaiting?.({ attempts: 1, sinceMs: 5000, reason: "open_timeout" }));
    expect(screen.getByTestId("opening").textContent).toBe("slow 1 open_timeout");
    expect(info).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);

    // the holder let go: the database opens, the page replaces the splash, the line says how long
    await act(async () => open.finish?.(new MemoryClientDb()));
    expect(await screen.findByTestId("content")).toBeTruthy();
    expect(screen.queryByText(SLOW_TEXT)).toBeNull();
    expect(info.mock.calls.some((c) => String(c[0]).includes("opened after"))).toBe(true);
  });

  it("an open that is quick says nothing in the console", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    render(<App />);
    await waitFor(() => expect(open.finish).not.toBeNull());
    await act(async () => open.finish?.(new MemoryClientDb()));
    expect(await screen.findByTestId("content")).toBeTruthy();
    expect(info).not.toHaveBeenCalled();
  });

  it("offers it after a while even when the open has said nothing", async () => {
    render(<App lateMs={40} />);
    await waitFor(() => expect(open.opts).not.toBeNull());
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(await screen.findByRole("button", { name: "Reload" })).toBeTruthy();
    expect(screen.getByText(SLOW_TEXT)).toBeTruthy();
    expect(screen.getByTestId("opening").textContent).toBe("quiet 0 -");
  });

  it("speaks Spanish", async () => {
    await activateLocale("es");
    render(<App />);
    await waitFor(() => expect(open.opts).not.toBeNull());
    expect(screen.getByText("Abriendo la base de datos local…")).toBeTruthy();
    act(() => open.opts?.onWaiting?.({ attempts: 0, sinceMs: 4000, reason: "slow" }));
    expect(
      screen.getByText(
        "Todavía se está abriendo la base de datos local. Si LineKeeper Up está abierto en otra pestaña o ventana, ciérralo, o recarga esta página.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Recargar" })).toBeTruthy();
  });
});
