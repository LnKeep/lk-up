import { I18nProvider } from "@lingui/react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ProbePage } from "../pages/ProbePage.tsx";

function renderProbe() {
  return render(
    <I18nProvider i18n={i18n}>
      <MemoryRouter>
        <ProbePage />
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe("ProbePage", () => {
  beforeEach(async () => {
    await activateLocale("en");
    clearSessionToken();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("runs the health row and skips the session rows when nobody is signed in", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("/api/health");
      return new Response(
        JSON.stringify({
          version: "0.1.0",
          schema_v: 1,
          instance_id: "01J9INSTANCE",
          epoch: "01J9EPOCH",
          fingerprint: "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    renderProbe();
    expect(screen.getByTestId("probe-health").getAttribute("data-state")).toBe("pending");
    fireEvent.click(screen.getByRole("button", { name: "Run the check" }));

    await waitFor(() => {
      expect(screen.getByTestId("probe-health").getAttribute("data-state")).toBe("pass");
    });
    expect(screen.getByTestId("probe-health").textContent).toContain(
      "v0.1.0 authority 01J9INSTANCE",
    );
    for (const id of ["upload", "pdf", "ws"]) {
      expect(screen.getByTestId(`probe-${id}`).getAttribute("data-state")).toBe("skip");
    }
    expect(screen.getByTestId("probe-sse").getAttribute("data-state")).toBe("pending");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const report = (screen.getByLabelText("Report") as HTMLTextAreaElement).value;
    expect(report).toContain("[PASS] API fetch (GET /api/health)");
    expect(report).toContain("[SKIP] Chunked upload (9 MB to /blobs) — Sign in first");
    expect(report).toContain("session: no");
  });

  it("marks the health row failed when the server is down", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    renderProbe();
    fireEvent.click(screen.getByRole("button", { name: "Run the check" }));
    await waitFor(() => {
      expect(screen.getByTestId("probe-health").getAttribute("data-state")).toBe("fail");
    });
    expect(screen.getByTestId("probe-health").textContent).toContain("Failed to fetch");
    expect(screen.getByTestId("probe-upload").getAttribute("data-state")).toBe("pending");
  });
});
