// The footer's server readout (phone test 0.13.0, finding 7): a failed poll right after the
// network returns is tried again quietly before "Server unreachable" shows, a device that says it
// is offline reads so, and the network coming back checks at once ("Checking server…").

import { I18nProvider } from "@lingui/react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import {
  HEALTH_RETRY_MS,
  HealthWidget,
  healthLamp,
  type ServerHealth,
} from "../shell/HealthWidget.tsx";
import { Brand } from "../shell/Shell.tsx";

const HEALTH = {
  version: "0.13.1",
  schema_v: 1,
  instance_id: "01JABCDEFGHJKMNPQRSTVWXYZ",
  epoch: "e1",
  fingerprint: "sha256:x",
  mode: "authority",
};

let up = true;
/** An address that no longer answers: the request neither fails nor returns until aborted. */
let hang = false;
const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
  if (hang) {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
    });
  }
  if (!up) throw new TypeError("Load failed");
  return new Response(JSON.stringify(HEALTH), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
});

function setDeviceOnline(online: boolean): void {
  Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => online });
}

const readout = () => screen.getByTestId("health-readout");
const onVersion = vi.fn();

function renderWidget() {
  return render(
    <I18nProvider i18n={i18n}>
      {/* Contracts §73.3: the version links to What's new. */}
      <MemoryRouter>
        <div data-testid="health-readout">
          <HealthWidget onVersion={onVersion} />
        </div>
      </MemoryRouter>
    </I18nProvider>,
  );
}

async function advance(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

describe("HealthWidget", () => {
  beforeEach(async () => {
    await activateLocale("en");
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockClear();
    up = true;
    hang = false;
    setDeviceOnline(true);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setDeviceOnline(true);
  });

  it("a failure is retried quietly before the footer says the server is unreachable", async () => {
    up = false;
    renderWidget();
    await advance(0);
    expect(readout().textContent).toBe("Checking server…");
    await advance((HEALTH_RETRY_MS[0] ?? 0) + (HEALTH_RETRY_MS[1] ?? 0) - 1);
    expect(readout().textContent).not.toContain("Server unreachable");
    await advance(1);
    expect(readout().textContent).toBe("Server unreachable");
    expect(fetchMock).toHaveBeenCalledTimes(HEALTH_RETRY_MS.length + 1);
  });

  it("offline says so; back online it checks at once without showing the old failure", async () => {
    onVersion.mockClear();
    renderWidget();
    await advance(0);
    expect(readout().textContent).toContain("v0.13.1");
    expect(readout().querySelector(".health")?.getAttribute("data-status")).toBe("ok");
    // contracts §73.3: the version opens What's new and reaches the update banner
    expect(screen.getByTestId("health-version").getAttribute("href")).toBe("/whats-new");
    expect(onVersion).toHaveBeenCalledWith("0.13.1");

    // airplane mode: the device says it is offline, the polls fail meanwhile
    up = false;
    setDeviceOnline(false);
    await act(async () => {
      globalThis.dispatchEvent(new Event("offline"));
    });
    expect(readout().textContent).toBe("This device is offline");
    expect(readout().querySelector(".health")?.getAttribute("data-status")).toBe("offline");
    await advance(60_000);
    expect(readout().textContent).toBe("This device is offline");

    // airplane mode off: the first request still fails, the next one gets through
    setDeviceOnline(true);
    await act(async () => {
      globalThis.dispatchEvent(new Event("online"));
    });
    expect(readout().textContent).toBe("Checking server…");
    await advance(100);
    up = true;
    expect(readout().textContent).toBe("Checking server…");
    await advance(HEALTH_RETRY_MS[0] ?? 0);
    expect(readout().textContent).toContain("v0.13.1");
  });
  it("a poll that hangs is given up after the request timeout: «Server unreachable», not «Checking server…» for good", async () => {
    hang = true;
    renderWidget();
    await advance(0);
    expect(readout().textContent).toBe("Checking server…");
    // the retries and the 30 s poll each wait out the request timeout: well within a minute
    await advance(60_000);
    expect(readout().textContent).toBe("Server unreachable");
    expect(readout().querySelector(".health")?.getAttribute("data-status")).toBe("down");
  });

  it("the brand's lamp is the server's: green only while it answers (the owner's iPhone on 0.14.0)", () => {
    expect(healthLamp("ok")).toEqual({ state: "run", lit: true });
    expect(healthLamp("loading")).toEqual({ state: "stop", lit: false });
    expect(healthLamp("down")).toEqual({ state: "stop", lit: true });
    expect(healthLamp("offline")).toEqual({ state: "warn", lit: true });
    const at = (shown: ServerHealth["shown"]) => {
      const health: ServerHealth = {
        shown,
        state: { kind: "loading" },
        online: shown !== "offline",
      };
      const view = render(
        <I18nProvider i18n={i18n}>
          <MemoryRouter>
            <Brand health={health} />
          </MemoryRouter>
        </I18nProvider>,
      );
      const lamp = view.getByTestId("brand-lamp");
      const seen = [lamp.getAttribute("data-state"), lamp.getAttribute("data-lit")];
      view.unmount();
      return seen;
    };
    expect(at("ok")).toEqual(["run", "true"]);
    expect(at("loading")).toEqual(["stop", "false"]);
    expect(at("down")).toEqual(["stop", "true"]);
    expect(at("offline")).toEqual(["warn", "true"]);
  });
});
