// Contracts §65.1 in the app: "Forgot password?" on `/sign-in` (the email → the same words whatever
// the address; without the email channel, "Ask your administrator…"), and `/sign-in/reset` (the new
// password twice, the policy, a dead link, done). `fetch` is scripted.

import { I18nProvider } from "@lingui/react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { ForgotPassword, PasswordResetPage } from "../pages/PasswordResetPage.tsx";

interface Call {
  url: string;
  body: unknown;
}

function script(opts: { resetByEmail?: boolean; reset?: { status: number; body?: unknown } }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      const json = (status: number, body: unknown) =>
        new Response(body === undefined ? null : JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (url === "/api/sign-in/options")
        return json(200, { reset_by_email: opts.resetByEmail ?? true });
      if (url === "/api/sign-in/forgot") return new Response(null, { status: 202 });
      if (url === "/api/sign-in/reset") {
        const r = opts.reset ?? { status: 204 };
        return r.status === 204 ? new Response(null, { status: 204 }) : json(r.status, r.body);
      }
      return json(404, { error: "not_found" });
    }),
  );
  return calls;
}

function renderAt(path: string, onBack = () => {}) {
  return render(
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/forgot"
            element={<ForgotPassword initialEmail="ana@plant.example" onBack={onBack} />}
          />
          <Route path="/sign-in/reset" element={<PasswordResetPage />} />
          <Route path="/sign-in" element={<h1>Sign-in page</h1>} />
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe("password reset by email (contracts §65.1)", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Forgot password? sends the address and answers the same words for any address", async () => {
    const calls = script({});
    renderAt("/forgot");
    const email = (await screen.findByLabelText(/^Email/)) as HTMLInputElement;
    expect(email.value).toBe("ana@plant.example");
    fireEvent.change(email, { target: { value: "nobody@plant.example" } });
    fireEvent.click(screen.getByRole("button", { name: "Send link" }));
    expect((await screen.findByTestId("forgot-sent")).textContent).toBe(
      "If this address belongs to an account, we've sent a link. It works for 30 minutes.",
    );
    expect(calls.find((c) => c.url === "/api/sign-in/forgot")?.body).toEqual({
      email: "nobody@plant.example",
    });
  });

  it("without the email channel it says to ask the administrator", async () => {
    const calls = script({ resetByEmail: false });
    const back = vi.fn();
    renderAt("/forgot", back);
    expect((await screen.findByTestId("forgot-ask-admin")).textContent).toBe(
      "Ask your administrator to reset your password.",
    );
    expect(calls.some((c) => c.url === "/api/sign-in/forgot")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Back to sign-in" }));
    expect(back).toHaveBeenCalled();
  });

  it("/sign-in/reset: the policy, the two passwords, then «Password changed»", async () => {
    const calls = script({});
    renderAt("/sign-in/reset?token=T0KEN");
    fireEvent.change(screen.getByLabelText(/^New password$/), { target: { value: "short" } });
    fireEvent.change(screen.getByLabelText("New password again"), { target: { value: "short" } });
    fireEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect((await screen.findByRole("alert")).textContent).toBe("At least 8 characters.");
    fireEvent.change(screen.getByLabelText(/^New password$/), {
      target: { value: "new password 1" },
    });
    fireEvent.change(screen.getByLabelText("New password again"), {
      target: { value: "new password 2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The two passwords are not the same.",
    );
    fireEvent.change(screen.getByLabelText("New password again"), {
      target: { value: "new password 1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect((await screen.findByTestId("password-reset-done")).textContent).toContain(
      "Password changed. Sign in with it.",
    );
    expect(calls.find((c) => c.url === "/api/sign-in/reset")?.body).toEqual({
      token: "T0KEN",
      new_password: "new password 1",
    });
  });

  it("a used or expired link says so", async () => {
    script({ reset: { status: 400, body: { error: "reset_link_invalid" } } });
    renderAt("/sign-in/reset?token=OLD");
    fireEvent.change(screen.getByLabelText(/^New password$/), {
      target: { value: "new password 1" },
    });
    fireEvent.change(screen.getByLabelText("New password again"), {
      target: { value: "new password 1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set password" }));
    await waitFor(() => expect(screen.getByTestId("password-reset-dead")).toBeTruthy());
  });
});
