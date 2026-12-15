// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSessionToken, setSessionToken } from "../lib/session.ts";
import { CLIENT_VERSION } from "../lib/version.ts";
import { browserLive, liveQuery } from "./live.ts";
import type { LiveHandlers } from "./loop.ts";

const handlers: LiveHandlers = {
  onUp: () => undefined,
  onFrame: () => undefined,
  onDown: () => undefined,
  hello: () => ({ type: "hello", since: 0, cursor: 0 }),
};

describe("browserLive (tails §7)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearSessionToken();
  });

  it("appends &v=<app version> to the WebSocket and EventSource URLs", () => {
    const urls: string[] = [];
    class FakeSocket {
      constructor(url: string) {
        urls.push(url);
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("EventSource", FakeSocket);
    setSessionToken("tok en");
    expect(liveQuery("tok en")).toBe(`token=tok%20en&v=${encodeURIComponent(CLIENT_VERSION)}`);
    browserLive("ws", handlers)?.close();
    browserLive("sse", handlers)?.close();
    expect(urls).toEqual([
      `ws://localhost/sync/ws?token=tok%20en&v=${CLIENT_VERSION}`,
      `/sync/sse?token=tok%20en&v=${CLIENT_VERSION}`,
    ]);
    clearSessionToken();
    expect(browserLive("ws", handlers)).toBeNull();
  });
});
