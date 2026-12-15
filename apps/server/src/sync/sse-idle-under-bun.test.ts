// Contracts §132: an idle SSE stream survives Bun's socket. This file runs on Node like the rest of the
// gate, where no socket is opened (`app.request` calls the handler directly) and Bun.serve's idle
// timeout does not exist; the script starts the real app under `bun` on a real socket; this runs it.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SERVER_IDLE_TIMEOUT_S, SSE_KEEP_ALIVE_MS } from "../timeouts.ts";

const SERVER_ROOT = resolve(__dirname, "..", "..");

describe("the idle timeout of Bun.serve and the SSE keep-alive (contracts §132)", () => {
  it("the idle timeout is longer than two keep-alive periods and within Bun's limit, and serve.ts uses it", () => {
    expect(SERVER_IDLE_TIMEOUT_S * 1000).toBeGreaterThanOrEqual(2 * SSE_KEEP_ALIVE_MS);
    expect(SERVER_IDLE_TIMEOUT_S).toBeLessThanOrEqual(255);
    // The wiring is one line in code that only runs under Bun: read it as text.
    const serve = readFileSync(resolve(__dirname, "..", "serve.ts"), "utf8");
    expect(serve).toContain("idleTimeout: SERVER_IDLE_TIMEOUT_S");
    const routes = readFileSync(resolve(__dirname, "routes.ts"), "utf8");
    expect(routes).toContain("opts.sseKeepAliveMs ?? SSE_KEEP_ALIVE_MS");
    // Contracts §174: the notification stream keeps the same period.
    const notifyRoutes = readFileSync(resolve(__dirname, "notify-stream-routes.ts"), "utf8");
    expect(notifyRoutes).toContain("opts.sseKeepAliveMs ?? SSE_KEEP_ALIVE_MS");
  });

  it("an SSE stream quiet for 12 s, the sync feed and the notification stream, keeps its connection and gets its keep-alive comment (a real Bun.serve)", () => {
    const run = spawnSync("bun", ["scripts/sse-idle-under-bun.ts"], {
      cwd: SERVER_ROOT,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(`${run.stdout}\n${run.stderr}`).toContain("OK: sse idle under bun");
    expect(run.status).toBe(0);
  }, 150_000);
});
