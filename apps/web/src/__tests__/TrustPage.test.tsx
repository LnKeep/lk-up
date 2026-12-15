// `/trust` (plan 5.3, contracts §51): the fingerprint from /api/health, the three downloads and
// the per-OS steps — the Apple profile for iPhone and iPad, Firefox's own store, Linux with
// `trust anchor`, Android.
import { I18nProvider } from "@lingui/react";
import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { APPLE_PROFILE_PATH, CA_CRT_PATH, CA_PEM_PATH, TrustPage } from "../pages/TrustPage.tsx";

const FINGERPRINT = "sha256:WH1COn411+uPylOamJ1fPJVeckg8Px0vIwJUx7wHI18=";

describe("TrustPage (contracts §51)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/health")) {
          return new Response(
            JSON.stringify({
              version: "0.12.0",
              schema_v: 1,
              instance_id: "01M3DX0BBPV6TK71Z9D99Q0FPQ",
              epoch: "01M3DX0BG2NSFJ42HEH5F4FQZK",
              fingerprint: FINGERPRINT,
              mode: "authority",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 404 });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the fingerprint, the three downloads and the steps per device", async () => {
    render(
      <I18nProvider i18n={i18n}>
        <TrustPage />
      </I18nProvider>,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Trust this server" })).toBeTruthy();
    expect((await screen.findByTestId("fingerprint")).textContent).toBe(FINGERPRINT);

    const crt = screen.getByRole("link", { name: "Download CA certificate" });
    expect(crt.getAttribute("href")).toBe(CA_CRT_PATH);
    expect(crt.getAttribute("download")).toBe("lkup-ca.crt");
    const profile = screen.getByRole("link", { name: "Apple profile (iPhone, iPad, Mac)" });
    expect(profile.getAttribute("href")).toBe(APPLE_PROFILE_PATH);
    expect(profile.getAttribute("download")).toBe("lkup-ca.mobileconfig");
    const pem = screen.getByRole("link", { name: "Download as .pem" });
    expect(pem.getAttribute("href")).toBe(CA_PEM_PATH);
    expect(pem.getAttribute("download")).toBe("lkup-ca.pem");
    expect(CA_CRT_PATH).toBe("/api/trust/ca.crt");
    expect(CA_PEM_PATH).toBe("/api/trust/ca.pem");
    expect(APPLE_PROFILE_PATH).toBe("/api/trust/lkup-ca.mobileconfig");

    const folds = document.querySelectorAll("details.fold");
    expect([...folds].map((d) => d.querySelector("summary")?.textContent)).toEqual([
      "Windows",
      "macOS",
      "iPhone and iPad",
      "Android",
      "Linux",
      "Firefox",
    ]);

    const ios = screen.getByTestId("trust-ios");
    expect(within(ios).getByText(/Certificate Trust Settings/)).toBeTruthy();
    expect(within(ios).getByText(/Profile Downloaded/)).toBeTruthy();
    expect(within(ios).getByText(/pins the fingerprint from the plant QR/)).toBeTruthy();

    const firefox = screen.getByTestId("trust-firefox");
    expect(within(firefox).getByText("security.enterprise_roots.enabled")).toBeTruthy();
    expect(within(firefox).getByText(/Trust this CA to identify websites/)).toBeTruthy();

    const linux = folds[4] as HTMLElement;
    expect(within(linux).getByText(/trust anchor --store lkup-ca.pem/)).toBeTruthy();
    expect(within(linux).getByText(/update-ca-certificates/)).toBeTruthy();
    expect(within(linux).getByText(/update-ca-trust/)).toBeTruthy();

    const android = folds[3] as HTMLElement;
    expect(within(android).getByText(/Install a certificate/)).toBeTruthy();
    expect(screen.getByText(/Compare it with the fingerprint on the plant QR poster/)).toBeTruthy();
  });

  it("says when the server is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    render(
      <I18nProvider i18n={i18n}>
        <TrustPage />
      </I18nProvider>,
    );
    expect(await screen.findByText("Server unreachable")).toBeTruthy();
    expect(screen.queryByTestId("fingerprint")).toBeNull();
  });
});
