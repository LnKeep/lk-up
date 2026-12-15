// Contracts §121.12: the sign-in page's second step — the code, a recovery code, the lost-phone path
// into a new set-up, the first set-up a policy requires, and the screen of the ten recovery codes.
// The secret and the codes live in component state only: not in storage, not in the address.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import type { InProcessSecondFactor } from "../sync/in-process.ts";
import { createSignInRig, RIG_LOGIN, RIG_PASSWORD } from "./signin-rig.tsx";

const CODES = Array.from({ length: 10 }, (_, i) => `AAAA-BBBB-CC${String(i).padStart(2, "0")}`);
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const URI = `otpauth://totp/LineKeeper%20Up:ann%40plant.example?secret=${SECRET}&issuer=LineKeeper%20Up&algorithm=SHA1&digits=6&period=30`;

function factor(over: Partial<InProcessSecondFactor> = {}): InProcessSecondFactor {
  return {
    step: "second_factor",
    code: "123456",
    recoveryCodes: ["RRRR-RRRR-RRRR"],
    setup: {
      secret: SECRET,
      otpauth_uri: URI,
      code: "654321",
      recovery_codes: CODES,
    },
    ...over,
  };
}

/** The password form filled and sent; waits (generously, the suite runs in parallel) for the step. */
async function passwordStep(
  rig: Awaited<ReturnType<typeof createSignInRig>>,
  opts: { expectStep?: boolean } = {},
) {
  render(<rig.App />);
  const login = await screen.findByLabelText("Email or name");
  await waitFor(() => expect(login.hasAttribute("disabled")).toBe(false));
  fireEvent.change(login, { target: { value: RIG_LOGIN } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: RIG_PASSWORD } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  if (opts.expectStep !== false) await screen.findByTestId("sf-step", {}, { timeout: 5000 });
}

const typeInto = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("the second step of a password sign-in (contracts §121.12)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    localStorage.clear();
  });
  afterEach(() => {
    clearSessionToken();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("asks for the code after the password; nothing is signed in until it is right", async () => {
    const rig = await createSignInRig(70, { secondFactor: factor() });
    await passwordStep(rig);
    expect(await screen.findByRole("heading", { name: "Two-step sign-in" })).toBeTruthy();
    expect(screen.getByText("Enter the 6-digit code from your authenticator app.")).toBeTruthy();
    expect(screen.getByTestId("sf-step").getAttribute("data-phase")).toBe("code");
    expect(getSessionToken()).toBeNull();
    const code = screen.getByTestId("sf-code") as HTMLInputElement;
    expect(code.getAttribute("inputmode")).toBe("numeric");
    expect(code.getAttribute("autocomplete")).toBe("one-time-code");
    // the password form is gone
    expect(screen.queryByLabelText("Password")).toBeNull();

    typeInto("Code", "000000");
    fireEvent.click(screen.getByTestId("sf-verify"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That code is not right, or it was just used. Wait for the next code. (4 tries left)",
    );
    expect(getSessionToken()).toBeNull();

    typeInto("Code", "123 456");
    fireEvent.click(screen.getByTestId("sf-verify"));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
  });

  it("an unreadable authenticator: no code box, a note that it has to be set up again, the recovery code is the way in", async () => {
    const rig = await createSignInRig(143, { secondFactor: factor({ unreadable: true }) });
    await passwordStep(rig);
    const step = await screen.findByTestId("sf-step");
    expect(step.getAttribute("data-phase")).toBe("recovery");
    expect((await screen.findByTestId("sf-unreadable")).textContent).toContain(
      "Your authenticator has to be set up again.",
    );
    expect(screen.queryByTestId("sf-blocked")).toBeNull();
    expect(screen.queryByTestId("sf-code")).toBeNull();
    typeInto("Recovery code", "RRRR-RRRR-RRRR");
    fireEvent.click(screen.getByTestId("sf-recovery-sign-in"));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
  });

  it("five wrong answers end the half session: back to the password with the reason", async () => {
    const rig = await createSignInRig(71, { secondFactor: factor() });
    await passwordStep(rig);
    await screen.findByTestId("sf-step");
    for (let i = 0; i < 5; i++) {
      typeInto("Code", "000000");
      fireEvent.click(screen.getByTestId("sf-verify"));
      await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    }
    typeInto("Code", "123456");
    fireEvent.click(screen.getByTestId("sf-verify"));
    await waitFor(() => expect(screen.queryByTestId("sf-step")).toBeNull());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The sign-in took too long. Enter your password again.",
    );
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(getSessionToken()).toBeNull();
  });

  it("Back returns to the password form", async () => {
    const rig = await createSignInRig(72, { secondFactor: factor() });
    await passwordStep(rig);
    fireEvent.click(await screen.findByTestId("sf-back"));
    expect(await screen.findByLabelText("Password")).toBeTruthy();
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByText(/Lost your phone and your recovery codes/)).toBeNull();
  });

  it("a recovery code signs in; the line about a lost phone and the administrator is there", async () => {
    const rig = await createSignInRig(73, { secondFactor: factor() });
    await passwordStep(rig);
    expect(
      await screen.findByText(
        "Lost your phone and your recovery codes? Ask an administrator to reset your two-step sign-in.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("sf-use-recovery"));
    expect(screen.getByTestId("sf-step").getAttribute("data-phase")).toBe("recovery");
    typeInto("Recovery code", "nope");
    fireEvent.click(screen.getByTestId("sf-recovery-sign-in"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That recovery code is not right, or it was already used. (4 tries left)",
    );
    typeInto("Recovery code", "rrrr rrrr rrrr");
    fireEvent.click(screen.getByTestId("sf-recovery-sign-in"));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
  });

  it("locked codes: only the recovery code is offered", async () => {
    const rig = await createSignInRig(74, { secondFactor: factor({ locked: true }) });
    await passwordStep(rig);
    await screen.findByTestId("sf-step");
    expect(screen.getByTestId("sf-step").getAttribute("data-phase")).toBe("recovery");
    expect(screen.queryByTestId("sf-code")).toBeNull();
    expect(screen.queryByText("Use a code from the app")).toBeNull();
    expect(screen.getByTestId("sf-blocked").textContent).toBe(
      "Codes from the app are blocked after too many wrong tries. Use a recovery code, or ask an administrator.",
    );
  });

  it("the lost phone: a recovery code and «set up a new phone» lead to a set-up, then the codes, then the session", async () => {
    const rig = await createSignInRig(75, { secondFactor: factor() });
    await passwordStep(rig);
    fireEvent.click(await screen.findByTestId("sf-use-recovery"));
    typeInto("Recovery code", "RRRR-RRRR-RRRR");
    fireEvent.click(screen.getByTestId("sf-recovery-replace"));
    // the set-up: heading, the QR, the key in groups of four, the link for this device
    expect(await screen.findByRole("heading", { name: "Set up two-step sign-in" })).toBeTruthy();
    expect(screen.getByText("Set up the authenticator app on your new phone.")).toBeTruthy();
    expect(await screen.findByTestId("sf-qr", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByTestId("sf-qr").querySelector("svg")).not.toBeNull();
    expect(screen.getByTestId("sf-secret").textContent).toBe(
      "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP",
    );
    expect(screen.getByTestId("sf-otpauth").getAttribute("href")).toBe(URI);
    expect(getSessionToken()).toBeNull();

    typeInto("Code", "111111");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    expect((await screen.findByRole("alert")).textContent).toContain("That code is not right");
    typeInto("Code", "654321");
    fireEvent.click(screen.getByTestId("sf-confirm"));

    // the codes screen: ten codes; Continue waits for «I saved them»; the session is applied only then
    expect(await screen.findByTestId("sf-codes")).toBeTruthy();
    expect(screen.getAllByTestId("sf-code-item").map((li) => li.textContent)).toEqual(CODES);
    expect(getSessionToken()).toBeNull();
    const next = screen.getByTestId("sf-codes-continue") as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("sf-codes-saved"));
    expect(next.disabled).toBe(false);
    expect(getSessionToken()).toBeNull();
    fireEvent.click(next);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
  });

  it("a policy-required first set-up says why, and a clock far off is warned about", async () => {
    const rig = await createSignInRig(76, {
      secondFactor: factor({
        step: "enroll",
        setup: {
          secret: SECRET,
          otpauth_uri: URI,
          code: "654321",
          recovery_codes: CODES,
          clock_offset_s: 150,
        },
      }),
    });
    await passwordStep(rig);
    expect(await screen.findByRole("heading", { name: "Set up two-step sign-in" })).toBeTruthy();
    expect(
      screen.getByText("Your organization requires a second step for your role."),
    ).toBeTruthy();
    typeInto("Code", "654321");
    fireEvent.click(await screen.findByTestId("sf-confirm"));
    expect(await screen.findByTestId("sf-codes")).toBeTruthy();
    expect(screen.getByTestId("sf-clock-warning").textContent).toContain("about 3 minutes");
  });

  it("no warning for a clock a few seconds off", async () => {
    const rig = await createSignInRig(77, {
      secondFactor: factor({
        step: "enroll",
        setup: {
          secret: SECRET,
          otpauth_uri: URI,
          code: "654321",
          recovery_codes: CODES,
          clock_offset_s: 30,
        },
      }),
    });
    await passwordStep(rig);
    await screen.findByTestId("sf-qr", {}, { timeout: 5000 });
    typeInto("Code", "654321");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    await screen.findByTestId("sf-codes");
    expect(screen.queryByTestId("sf-clock-warning")).toBeNull();
  });

  it("Copy puts the key and the codes on the clipboard; Download makes lkup-recovery-codes.txt in the page", async () => {
    const written: string[] = [];
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    });
    const urls: Blob[] = [];
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: (b: Blob) => {
        urls.push(b);
        return "blob:codes";
      },
      revokeObjectURL: () => undefined,
    });
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download);
    });
    const rig = await createSignInRig(78, { secondFactor: factor({ step: "enroll" }) });
    await passwordStep(rig);
    fireEvent.click(await screen.findByTestId("sf-secret-copy"));
    await waitFor(() => expect(written).toEqual([SECRET]));
    typeInto("Code", "654321");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    await screen.findByTestId("sf-codes");
    fireEvent.click(screen.getByTestId("sf-codes-copy"));
    await waitFor(() => expect(written.at(-1)).toBe(CODES.join("\n")));
    fireEvent.click(screen.getByTestId("sf-codes-download"));
    expect(downloads).toEqual(["lkup-recovery-codes.txt"]);
    const text = await urls[0]?.text();
    for (const c of CODES) expect(text).toContain(c);
  });

  it("the key, the codes and the handle are in no storage and not in the address", async () => {
    const rig = await createSignInRig(79, { secondFactor: factor({ step: "enroll" }) });
    await passwordStep(rig);
    await screen.findByTestId("sf-qr", {}, { timeout: 5000 });
    typeInto("Code", "654321");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    await screen.findByTestId("sf-codes");
    const everything = JSON.stringify([
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      globalThis.location.href,
      globalThis.document.cookie,
    ]);
    for (const secret of [SECRET, ...CODES, "half-session"]) {
      expect(everything).not.toContain(secret);
    }
    // and the indexed database of the device holds no session or code before Continue
    expect(getSessionToken()).toBeNull();
    expect(within(screen.getByTestId("sf-codes")).getAllByTestId("sf-code-item")).toHaveLength(10);
  });

  it("a half session found already used is the password again; the set-up is closed if a factor appeared meanwhile", async () => {
    const rig = await createSignInRig(80, {
      secondFactor: factor({ step: "enroll", setup: undefined }),
    });
    await passwordStep(rig);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Two-step sign-in was set up meanwhile. Enter your password again.",
    );
    expect(screen.getByLabelText("Password")).toBeTruthy();
  });
});
