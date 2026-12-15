// The error screen (contracts §45 item 1): a route that throws while rendering ends on
// `ErrorScreen` through the router's `errorElement`, with the route and the message; "Copy the
// report" writes the report to the clipboard and nowhere else; the class boundary catches what
// the router never sees; without a clipboard the report is shown for a manual copy.

import { I18nProvider } from "@lingui/react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { describeError, errorReport } from "../lib/error-report.ts";
import { CLIENT_VERSION } from "../lib/version.ts";
import { AppErrorBoundary, RouteErrorScreen } from "../shell/ErrorScreen.tsx";

function Boom(): never {
  throw new Error("kaboom");
}

function withClipboard(writeText: ((text: string) => Promise<void>) | null): () => void {
  const nav = globalThis.navigator;
  const before = Object.getOwnPropertyDescriptor(nav, "clipboard");
  Object.defineProperty(nav, "clipboard", {
    value: writeText ? { writeText } : undefined,
    configurable: true,
  });
  return () => {
    if (before) Object.defineProperty(nav, "clipboard", before);
    else Reflect.deleteProperty(nav, "clipboard");
  };
}

function renderThrowingRoute(path: string) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        errorElement: <RouteErrorScreen />,
        children: [{ path: "boom", element: <Boom /> }],
      },
    ],
    { initialEntries: [path] },
  );
  return render(
    <I18nProvider i18n={i18n}>
      <RouterProvider router={router} />
    </I18nProvider>,
  );
}

describe("ErrorScreen (contracts §45)", () => {
  let quiet: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    await activateLocale("en");
    // React reports the thrown error on the console; the tests want it thrown.
    quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    quiet.mockRestore();
  });

  it("a throwing route renders the screen with the route and the message; Copy the report writes the clipboard", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    const restore = withClipboard(writeText);
    try {
      renderThrowingRoute("/boom?x=1");
      const el = await screen.findByTestId("error-screen");
      expect(el.textContent).toContain("Something went wrong");
      expect(screen.getByTestId("error-route").textContent).toBe("/boom?x=1");
      expect(screen.getByTestId("error-message").textContent).toBe("Error: kaboom");

      fireEvent.click(screen.getByRole("button", { name: "Copy the report" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      const text = writeText.mock.calls[0]?.[0] ?? "";
      expect(text).toContain("LineKeeper Up error report");
      expect(text).toContain(`App version: ${CLIENT_VERSION}`);
      expect(text).toContain("Route: /boom?x=1");
      expect(text).toContain("Error: Error: kaboom");
      expect(text).toContain("Stack:");
      // outside any sync context: nothing to name
      expect(text).toContain("Instance: unknown");
      expect(text).toContain("Node: unknown");
      expect(text).toMatch(/^LineKeeper Up error report\nTime: \d{4}-\d{2}-\d{2}T/);
      expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
      // the report on screen is the same text
      expect(screen.getByTestId("error-report").textContent).toBe(text);
      expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("without a clipboard the screen says so and opens the report for a manual copy", async () => {
    const restore = withClipboard(null);
    try {
      renderThrowingRoute("/boom");
      await screen.findByTestId("error-screen");
      fireEvent.click(screen.getByRole("button", { name: "Copy the report" }));
      expect(await screen.findByRole("status")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("clipboard is not available");
      expect(
        (screen.getByTestId("error-report").closest("details") as HTMLDetailsElement).open,
      ).toBe(true);
      expect(screen.getByRole("button", { name: "Copy the report" })).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("the boundary around the provider catches a render error outside the router", async () => {
    render(
      <I18nProvider i18n={i18n}>
        <AppErrorBoundary>
          <Boom />
        </AppErrorBoundary>
      </I18nProvider>,
    );
    const el = await screen.findByTestId("error-screen");
    expect(el.textContent).toContain("Something went wrong");
    expect(screen.getByTestId("error-message").textContent).toBe("Error: kaboom");
    // jsdom's address: the route comes from the address bar here
    expect(screen.getByTestId("error-route").textContent).toBe(globalThis.location.pathname);
  });

  it("describes whatever was thrown, and the report lists one field per line", () => {
    expect(describeError(new TypeError("bad"))).toMatchObject({
      name: "TypeError",
      message: "bad",
    });
    expect(describeError("plain")).toEqual({ name: "Error", message: "plain", stack: "" });
    expect(describeError({ status: 404, statusText: "Not Found", data: "no such route" })).toEqual({
      name: "Response",
      message: "404 Not Found: no such route",
      stack: "",
    });
    const text = errorReport({
      error: "plain",
      route: "/x",
      instanceId: "01INSTANCE",
      nodeId: "01NODE",
      at: Date.UTC(2026, 8, 28, 12, 0, 0),
    });
    expect(text.split("\n")).toEqual([
      "LineKeeper Up error report",
      "Time: 2026-09-28T12:00:00.000Z",
      `App version: ${CLIENT_VERSION}`,
      "Route: /x",
      "Instance: 01INSTANCE",
      "Node: 01NODE",
      "Error: Error: plain",
      "",
    ]);
  });
});
