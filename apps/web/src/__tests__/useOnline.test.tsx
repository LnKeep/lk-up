// `useOnline` (lib/doc-open.ts): the state follows `navigator.onLine` even when the event comes
// between the first render and the effect that listens. A gate of 04.10 lost exactly that event:
// Settings → API stayed on «Tokens need the server.» after the test went back online.
import { cleanup, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { useOnline } from "../lib/doc-open.ts";

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

/** Goes online in a layout effect: after the render, before the hook's own effect has subscribed. */
function Probe() {
  const online = useOnline();
  useLayoutEffect(() => {
    setOnline(true);
  }, []);
  return <span data-testid="state">{online ? "online" : "offline"}</span>;
}

describe("useOnline", () => {
  afterEach(() => {
    cleanup();
    setOnline(true);
  });

  it("an event before the hook listens is not lost", () => {
    setOnline(false);
    render(<Probe />);
    expect(screen.getByTestId("state").textContent).toBe("online");
  });

  it("follows the events after that", async () => {
    render(<Probe />);
    setOnline(false);
    expect((await screen.findByText("offline")).textContent).toBe("offline");
    setOnline(true);
    expect((await screen.findByText("online")).textContent).toBe("online");
  });
});
