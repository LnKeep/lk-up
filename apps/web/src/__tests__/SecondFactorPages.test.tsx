// Contracts §121.12: Sign-in security (the person's own two-step sign-in), the Settings → Security
// block (the policy, the passkey address and the people table with Reset) and the person page's row —
// over a scripted server. The passkey parts of the same pages are in `PasskeyPages.test.tsx`; the
// passkey address of Settings → Security is here, beside the policy it shares a block with.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { OwnSecondFactor, SecondFactorPerson } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { MySecurityPage } from "../pages/settings/MySecurityPage.tsx";
import { PersonPage } from "../pages/settings/PersonPage.tsx";
import { SecurityPage } from "../pages/settings/SecurityPage.tsx";
import { addPerson, createAdminRig, type FakeCall, type FakeReply } from "./admin-rig.tsx";

const T0 = Date.UTC(2026, 9, 4, 9, 0, 0);
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const URI = `otpauth://totp/LineKeeper%20Up:ann%40plant.example?secret=${SECRET}&issuer=LineKeeper%20Up&algorithm=SHA1&digits=6&period=30`;
const CODES = Array.from({ length: 10 }, (_, i) => `AAAA-BBBB-CC${String(i).padStart(2, "0")}`);

function own(over: Partial<OwnSecondFactor> = {}): OwnSecondFactor {
  return {
    eligible: true,
    required: false,
    policy: "optional",
    state: "off",
    enrolled_at: null,
    recovery_codes_left: 0,
    passkeys: [],
    passkey_url: null,
    ...over,
  };
}

/** A scripted server for the own routes: `state` changes as the page changes it. */
function ownServer(initial: OwnSecondFactor) {
  const state = { own: { ...initial }, confirms: 0 };
  const handler = (call: FakeCall): FakeReply => {
    if (call.path === "/api/session/second-factor" && call.method === "GET") {
      return { status: 200, body: state.own };
    }
    const body = (call.body ?? {}) as Record<string, string>;
    if (call.path === "/api/session/second-factor/totp") {
      if (body.password !== "my password")
        return { status: 403, body: { error: "bad_credentials" } };
      if (state.own.state !== "off" && !body.code && !body.recovery_code) {
        return { status: 400, body: { error: "invalid" } };
      }
      if (body.code && body.code !== "111111") {
        return { status: 403, body: { error: "wrong_code" } };
      }
      return { status: 200, body: { secret: SECRET, otpauth_uri: URI } };
    }
    if (call.path === "/api/session/second-factor/totp/confirm") {
      if (body.code !== "222222") return { status: 403, body: { error: "wrong_code" } };
      state.confirms += 1;
      const first = state.own.state === "off";
      state.own = {
        ...state.own,
        state: "on",
        enrolled_at: T0,
        recovery_codes_left: first ? 10 : state.own.recovery_codes_left,
      };
      return { status: 200, body: { recovery_codes: first ? CODES : null, clock_offset_s: 0 } };
    }
    if (call.path === "/api/session/second-factor/recovery-codes") {
      state.own = { ...state.own, recovery_codes_left: 10 };
      return { status: 200, body: { recovery_codes: CODES } };
    }
    if (call.path === "/api/session/second-factor/remove") {
      if (body.code !== "111111" && !body.recovery_code) {
        return { status: 403, body: { error: "wrong_code", attempts_left: 4 } };
      }
      state.own = own({ policy: state.own.policy });
      return { status: 204 };
    }
    return undefined;
  };
  return { state, handler };
}

async function myPage(initial: OwnSecondFactor, seed: number) {
  const server = ownServer(initial);
  const rig = await createAdminRig(seed, { api: server.handler, role: "manager" });
  render(
    <rig.App
      path="/settings/my-security"
      routes={<Route path="/settings/my-security" element={<MySecurityPage />} />}
    />,
  );
  await screen.findByRole("heading", { level: 1, name: "Sign-in security" });
  return { rig, server };
}

const typeInto = (label: string | RegExp, value: string, scope: HTMLElement = document.body) =>
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } });

describe("Sign-in security (contracts §121.12)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.restoreAllMocks();
  });

  it("off: Set up asks the password, shows the QR and the key, confirms with a code and shows the ten codes once", async () => {
    const { rig, server } = await myPage(own({ required: true }), 110);
    expect((await screen.findByTestId("my-security-state")).getAttribute("data-state")).toBe("off");
    expect(screen.getByText("Your organization requires it for your role.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("my-security-setup"));
    const dialog = await screen.findByRole("dialog");
    // set-up asks the password only
    expect(within(dialog).queryByTestId("my-security-proof")).toBeNull();
    typeInto("Your password", "wrong", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That is not your password.",
    );
    typeInto("Your password", "my password", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await screen.findByTestId("sf-qr")).toBeTruthy();
    expect(screen.getByTestId("sf-secret").textContent).toBe(
      "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP",
    );
    expect(screen.getByTestId("sf-otpauth").getAttribute("href")).toBe(URI);

    typeInto("Code", "000000");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    expect((await screen.findByRole("alert")).textContent).toContain("That code is not right");
    typeInto("Code", "222222");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    expect(await screen.findByTestId("sf-codes")).toBeTruthy();
    expect(screen.getAllByTestId("sf-code-item")).toHaveLength(10);
    const done = screen.getByRole("button", { name: "Done" }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("sf-codes-saved"));
    fireEvent.click(done);
    await waitFor(() => expect(screen.queryByTestId("sf-codes")).toBeNull());
    expect(screen.getByTestId("my-security-state").getAttribute("data-state")).toBe("on");
    expect(screen.getByTestId("my-security-codes-left").textContent).toContain(
      "Recovery codes left: 10",
    );
    expect(server.state.confirms).toBe(1);
    // the codes and the key are not kept anywhere in the page's storage
    expect(
      JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
    ).not.toContain(SECRET);
    expect(JSON.stringify(rig.calls.filter((c) => c.method === "GET"))).not.toContain(SECRET);
  });

  it("on: since, the codes left (a warning at two or fewer), replace, new codes and turn off", async () => {
    await myPage(own({ state: "on", enrolled_at: T0, recovery_codes_left: 2 }), 111);
    expect((await screen.findByTestId("my-security-state")).getAttribute("data-state")).toBe("on");
    expect(screen.getByText(/On since/)).toBeTruthy();
    const left = screen.getByTestId("my-security-codes-left");
    expect(left.textContent).toContain("Recovery codes left: 2");
    expect(left.textContent).toContain("Make new ones before they run out.");
    expect(screen.getByTestId("my-security-replace")).toBeTruthy();
    expect(screen.getByTestId("my-security-codes")).toBeTruthy();
    expect(screen.getByTestId("my-security-off")).toBeTruthy();
  });

  it("no warning with plenty of codes left", async () => {
    await myPage(own({ state: "on", enrolled_at: T0, recovery_codes_left: 9 }), 112);
    const left = await screen.findByTestId("my-security-codes-left");
    expect(left.textContent).not.toContain("before they run out");
  });

  it("turn off asks the password and a code; a recovery code is the other way; the state goes off", async () => {
    const { rig } = await myPage(
      own({ state: "on", enrolled_at: T0, recovery_codes_left: 9 }),
      113,
    );
    fireEvent.click(await screen.findByTestId("my-security-off"));
    const dialog = await screen.findByRole("dialog");
    typeInto("Your password", "my password", dialog);
    typeInto("Code from your authenticator", "000000", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That code is not right, or it was just used. Wait for the next code. (4 tries left)",
    );
    // the other way: a recovery code
    fireEvent.click(within(dialog).getByRole("button", { name: "Use a recovery code instead" }));
    typeInto("Recovery code", "AAAA-BBBB-CC03", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      rig.calls.find(
        (c) => c.path.endsWith("/remove") && (c.body as Record<string, string>).recovery_code,
      )?.body,
    ).toEqual({
      password: "my password",
      recovery_code: "AAAA-BBBB-CC03",
    });
    await waitFor(() =>
      expect(screen.getByTestId("my-security-state").getAttribute("data-state")).toBe("off"),
    );
  });

  it("required by the organization: no Turn off, and it says so", async () => {
    await myPage(
      own({ state: "on", required: true, enrolled_at: T0, recovery_codes_left: 5 }),
      114,
    );
    expect((await screen.findByTestId("my-security-required")).textContent).toBe(
      "Required by your organization",
    );
    expect(screen.queryByTestId("my-security-off")).toBeNull();
  });

  it("replace asks a current code first, then the QR; the old codes stay", async () => {
    const { rig, server } = await myPage(
      own({ state: "on", enrolled_at: T0, recovery_codes_left: 7 }),
      115,
    );
    fireEvent.click(await screen.findByTestId("my-security-replace"));
    const dialog = await screen.findByRole("dialog");
    typeInto("Your password", "my password", dialog);
    typeInto("Code from your authenticator", "111111", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await screen.findByTestId("sf-qr")).toBeTruthy();
    expect(rig.calls.find((c) => c.path.endsWith("/totp"))?.body).toEqual({
      password: "my password",
      code: "111111",
    });
    typeInto("Code", "222222");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    await waitFor(() => expect(screen.queryByTestId("sf-qr")).toBeNull());
    // no codes screen: a replace keeps the old ones
    expect(screen.queryByTestId("sf-codes")).toBeNull();
    expect(server.state.own.recovery_codes_left).toBe(7);
  });

  it("after a replace the page says the recovery codes are unchanged and offers new ones; a first set-up, new codes or turning off do not", async () => {
    await myPage(own({ state: "on", enrolled_at: T0, recovery_codes_left: 7 }), 155);
    fireEvent.click(await screen.findByTestId("my-security-replace"));
    const dialog = await screen.findByRole("dialog");
    typeInto("Your password", "my password", dialog);
    typeInto("Code from your authenticator", "111111", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    await screen.findByTestId("sf-qr");
    typeInto("Code", "222222");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    const note = await screen.findByTestId("my-security-codes-unchanged");
    expect(note.textContent).toContain(
      "Your recovery codes are unchanged. Make new ones if the old phone held them.",
    );
    // the button makes new ones: it opens the same proof dialog
    fireEvent.click(within(note).getByRole("button", { name: "Make new recovery codes" }));
    const again = await screen.findByRole("dialog");
    expect(within(again).getByText("The old recovery codes stop working.")).toBeTruthy();
  });

  it("a first set-up shows its ten codes and no «unchanged» note", async () => {
    await myPage(own(), 156);
    fireEvent.click(await screen.findByTestId("my-security-setup"));
    const dialog = await screen.findByRole("dialog");
    typeInto("Your password", "my password", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    await screen.findByTestId("sf-qr");
    typeInto("Code", "222222");
    fireEvent.click(screen.getByTestId("sf-confirm"));
    await screen.findByTestId("sf-codes");
    expect(screen.queryByTestId("my-security-codes-unchanged")).toBeNull();
  });

  it("new recovery codes show once and are not kept", async () => {
    await myPage(own({ state: "on", enrolled_at: T0, recovery_codes_left: 1 }), 116);
    fireEvent.click(await screen.findByTestId("my-security-codes"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("The old recovery codes stop working.")).toBeTruthy();
    typeInto("Your password", "my password", dialog);
    typeInto("Code from your authenticator", "111111", dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await screen.findByTestId("sf-codes")).toBeTruthy();
    expect(screen.getAllByTestId("sf-code-item").map((li) => li.textContent)).toEqual(CODES);
  });

  it("locked: a banner, and the changes are still there", async () => {
    await myPage(own({ state: "locked", enrolled_at: T0, recovery_codes_left: 4 }), 117);
    expect((await screen.findByTestId("my-security-locked")).textContent).toContain("blocked");
    expect(screen.getByTestId("my-security-state").getAttribute("data-state")).toBe("locked");
    expect(screen.getByTestId("my-security-codes")).toBeTruthy();
  });

  it("unreadable: a banner says to set it up again; Replace asks the password and a recovery code, with no way back to a code from the app", async () => {
    const { rig } = await myPage(
      own({ state: "unreadable", enrolled_at: T0, recovery_codes_left: 4 }),
      140,
    );
    expect((await screen.findByTestId("my-security-unreadable")).textContent).toContain(
      "Your authenticator has to be set up again.",
    );
    expect(screen.getByTestId("my-security-state").getAttribute("data-state")).toBe("unreadable");
    fireEvent.click(screen.getByTestId("my-security-replace"));
    const dialog = await screen.findByRole("dialog");
    typeInto("Your password", "my password", dialog);
    typeInto("Recovery code", "AAAA-BBBB-CCCC", dialog);
    expect(within(dialog).queryByText("Use a code from the app")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await screen.findByTestId("sf-qr")).toBeTruthy();
    expect(rig.calls.find((c) => c.path.endsWith("/totp"))?.body).toEqual({
      password: "my password",
      recovery_code: "AAAA-BBBB-CCCC",
    });
  });

  it("a person who signs in by invite has nothing to protect", async () => {
    await myPage(own({ eligible: false }), 118);
    expect(
      await screen.findByText(
        "You sign in with invites, not a password: there is nothing to protect here.",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("my-security-setup")).toBeNull();
  });

  it("offline it says the server is needed and offers no change", async () => {
    vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(false);
    await myPage(own(), 119);
    expect(await screen.findByText("Two-step sign-in needs the server.")).toBeTruthy();
    expect((screen.getByTestId("my-security-setup") as HTMLButtonElement).disabled).toBe(true);
  });
});

// ----- Settings → Security ------------------------------------------------------------------------

function people(over: Partial<SecondFactorPerson>[]): SecondFactorPerson[] {
  return over.map((p, i) => ({
    person_id: `P${i}`,
    name: `Person ${i}`,
    email: null,
    role: "technician",
    has_password: true,
    state: "off",
    enrolled_at: null,
    enrolled_via: null,
    enrolled_ip: null,
    recovery_codes_left: 0,
    passkeys: 0,
    required: false,
    ...p,
  }));
}

/** The acting administrator, as the reset dialog sees them (`GET /api/session/second-factor`). */
const ADMIN_PASSWORD = "admin pw";

function adminServer(
  initialPolicy: string,
  rows: SecondFactorPerson[],
  adminOwn: Partial<OwnSecondFactor> = {},
) {
  const state = {
    policy: initialPolicy,
    rows,
    resets: [] as string[],
    /** The address passkeys work at (contracts §121.8) and the names the certificate offers. */
    passkeyRpId: null as string | null,
    choices: [] as string[],
    /** The bodies the PATCH route received. */
    patches: [] as Array<Record<string, unknown>>,
    /** The bodies the reset route received. */
    bodies: [] as Array<Record<string, unknown>>,
    enrolFirst: false,
  };
  const policyAudit: unknown[] = [];
  const overview = () => ({
    policy: state.policy,
    passkey_rp_id: state.passkeyRpId,
    passkey_choices: state.choices,
    port: 8434,
    people: state.rows,
  });
  const handler = (call: FakeCall): FakeReply => {
    if (call.path === "/api/session/second-factor" && call.method === "GET") {
      return { status: 200, body: own({ state: "off", ...adminOwn }) };
    }
    if (call.path === "/api/admin/second-factor" && call.method === "GET") {
      return { status: 200, body: overview() };
    }
    if (call.path === "/api/admin/second-factor" && call.method === "PATCH") {
      const sent = (call.body ?? {}) as { policy?: string; passkey_rp_id?: string | null };
      state.patches.push(sent);
      if (state.enrolFirst) return { status: 409, body: { error: "enrol_first" } };
      if (sent.passkey_rp_id !== undefined) {
        if (sent.passkey_rp_id !== null && !state.choices.includes(sent.passkey_rp_id)) {
          return { status: 400, body: { error: "invalid", reason: "passkey_address_invalid" } };
        }
        state.passkeyRpId = sent.passkey_rp_id;
      }
      if (sent.policy !== undefined) {
        state.policy = sent.policy;
        policyAudit.push(call.body);
      }
      return { status: 200, body: overview() };
    }
    const reset = /^\/api\/admin\/people\/([^/]+)\/second-factor\/reset$/.exec(call.path);
    if (reset && call.method === "POST") {
      const sent = (call.body ?? {}) as Record<string, unknown>;
      const mustProve = adminOwn.eligible !== false;
      if (mustProve && sent.password !== ADMIN_PASSWORD) {
        return { status: 403, body: { error: "bad_credentials" } };
      }
      if (mustProve && adminOwn.state === "on" && sent.code !== "111111" && !sent.recovery_code) {
        return { status: 403, body: { error: "wrong_code" } };
      }
      state.bodies.push(sent);
      state.resets.push(reset[1] ?? "");
      state.rows = state.rows.map((r) =>
        r.person_id === reset[1] ? { ...r, state: "off", recovery_codes_left: 0 } : r,
      );
      return { status: 204 };
    }
    if (call.path === "/api/admin/policy") {
      return {
        status: 200,
        body: {
          min_password_length: 8,
          max_password_length: 200,
          pin_digits: [4, 6],
          session_ttl_s: 86400,
          invite_ttl_s: 86400,
          invite_max_ttl_s: 86400,
          sign_in_attempts: 5,
          sign_in_window_s: 300,
          offline_limit_s: 3600,
          audit_limit: 200,
        },
      };
    }
    if (call.path.startsWith("/api/admin/audit")) return { status: 200, body: { events: [] } };
    return undefined;
  };
  return { state, handler, policyAudit };
}

describe("Settings → Security: two-step sign-in (contracts §121.12)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  async function securityPage(server: ReturnType<typeof adminServer>, seed: number) {
    const rig = await createAdminRig(seed, { api: server.handler });
    render(
      <rig.App
        path="/settings/security"
        routes={<Route path="/settings/security" element={<SecurityPage />} />}
      />,
    );
    await screen.findByTestId("sf-admin");
    return rig;
  }

  it("shows the policy with its hint, the four choices, and the people with their state", async () => {
    const server = adminServer(
      "managers",
      people([
        {
          name: "Ann Admin",
          role: "admin",
          state: "on",
          enrolled_at: T0,
          recovery_codes_left: 8,
          required: true,
        },
        { name: "Tom Tech", state: "off" },
        {
          name: "Mia Manager",
          role: "manager",
          state: "locked",
          enrolled_at: T0,
          recovery_codes_left: 0,
          required: true,
        },
      ]),
    );
    await securityPage(server, 120);
    const select = (await screen.findByTestId("sf-policy")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("managers"));
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Optional for everyone",
      "Administrators",
      "Managers and administrators",
      "Everyone who signs in with a password",
    ]);
    expect(screen.getByText("Recommended: administrators.")).toBeTruthy();
    const rows = await screen.findAllByTestId("sf-person-row");
    expect(rows.map((r) => [r.textContent, r.getAttribute("data-state")])).toEqual([
      ["Ann Admin", "on"],
      ["Tom Tech", "off"],
      ["Mia Manager", "locked"],
    ]);
    // passkeys are off until an administrator names an address: the field says Off, the table has no counts
    const address = screen.getByTestId("sf-passkey-address") as HTMLSelectElement;
    expect(address.value).toBe("");
    expect([...address.options].map((o) => o.textContent)).toEqual(["Off"]);
    expect(screen.getAllByTestId("sf-person-passkeys").map((c) => c.textContent)).toEqual([
      "—",
      "—",
      "—",
    ]);
  });

  it("Passkey address: Off and the names of the certificate as https://<name>:<port>, with the hint; a choice sends only the address", async () => {
    const server = adminServer("optional", people([{ name: "Ann Admin", role: "admin" }]));
    server.state.choices = ["plant.lan", "lk.tailnet.ts.net"];
    await securityPage(server, 160);
    const select = (await screen.findByTestId("sf-passkey-address")) as HTMLSelectElement;
    await waitFor(() => expect(select.options).toHaveLength(3));
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ["", "Off"],
      ["plant.lan", "https://plant.lan:8434"],
      ["lk.tailnet.ts.net", "https://lk.tailnet.ts.net:8434"],
    ]);
    expect(select.value).toBe("");
    expect(
      screen.getByText(
        "Passkeys need a name, not an IP address, and a browser that trusts this server's certificate. Add names under Settings → Server → Addresses.",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: "plant.lan" } });
    await waitFor(() => expect(server.state.patches).toEqual([{ passkey_rp_id: "plant.lan" }]));
    await waitFor(() => expect(select.value).toBe("plant.lan"));
    expect(server.state.passkeyRpId).toBe("plant.lan");
    expect(screen.queryByTestId("sf-passkey-stale")).toBeNull();
    // Off sends null
    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() =>
      expect(server.state.patches).toEqual([
        { passkey_rp_id: "plant.lan" },
        { passkey_rp_id: null },
      ]),
    );
    await waitFor(() => expect(select.value).toBe(""));
    // a policy choice does not touch the address
    fireEvent.change(screen.getByTestId("sf-policy"), { target: { value: "admins" } });
    await waitFor(() => expect(server.state.patches.at(-1)).toEqual({ policy: "admins" }));
  });

  it("Passkey address: a stored name the certificate lost is shown as selected, with a note; Off and another name are still there", async () => {
    const server = adminServer("optional", people([{ name: "Ann Admin", role: "admin" }]));
    server.state.passkeyRpId = "old.lan";
    server.state.choices = ["plant.lan"];
    await securityPage(server, 161);
    const select = (await screen.findByTestId("sf-passkey-address")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("old.lan"));
    expect([...select.options].map((o) => o.value)).toEqual(["", "old.lan", "plant.lan"]);
    expect(select.selectedOptions[0]?.textContent).toContain("https://old.lan:8434");
    expect((await screen.findByTestId("sf-passkey-stale")).textContent).toContain(
      "The certificate no longer has the name old.lan",
    );
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: "plant.lan" } });
    await waitFor(() => expect(select.value).toBe("plant.lan"));
    expect(screen.queryByTestId("sf-passkey-stale")).toBeNull();
    expect(server.state.patches).toEqual([{ passkey_rp_id: "plant.lan" }]);
  });

  it("the people table counts passkeys: the number, or a dash for none", async () => {
    const server = adminServer(
      "optional",
      people([
        { name: "Ann Admin", role: "admin", state: "on", enrolled_at: T0, passkeys: 2 },
        { name: "Tom Tech", state: "on", enrolled_at: T0, passkeys: 0 },
      ]),
    );
    await securityPage(server, 162);
    expect(screen.getByRole("columnheader", { name: "Passkeys" })).toBeTruthy();
    await waitFor(() =>
      expect(screen.getAllByTestId("sf-person-passkeys").map((c) => c.textContent)).toEqual([
        "2",
        "—",
      ]),
    );
  });

  it("an unreadable authenticator reads «Needs a reset» in the table and keeps its Reset", async () => {
    const server = adminServer(
      "optional",
      people([
        {
          person_id: "P1",
          name: "Una Unreadable",
          state: "unreadable",
          enrolled_at: T0,
          recovery_codes_left: 0,
        },
      ]),
    );
    await securityPage(server, 141);
    const row = await screen.findByTestId("sf-person-row");
    expect(row.getAttribute("data-state")).toBe("unreadable");
    expect(screen.getByText("Needs a reset")).toBeTruthy();
    expect(screen.getAllByTestId("sf-reset")).toHaveLength(1);
  });

  it("choosing a policy sends it; enrol_first says to set up for yourself first", async () => {
    const server = adminServer("optional", people([{ name: "Ann Admin", role: "admin" }]));
    await securityPage(server, 121);
    const select = (await screen.findByTestId("sf-policy")) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: "admins" } });
    await waitFor(() => expect(server.state.policy).toBe("admins"));
    server.state.enrolFirst = true;
    fireEvent.change(select, { target: { value: "everyone" } });
    expect(
      await screen.findByText("Set up two-step sign-in for yourself first (Sign-in security)."),
    ).toBeTruthy();
    expect(server.state.policy).toBe("admins");
  });

  it("Reset asks first and says what happens; it resets the person and the row goes off", async () => {
    const server = adminServer(
      "optional",
      people([
        { person_id: "P1", name: "Tom Tech", state: "on", enrolled_at: T0, recovery_codes_left: 3 },
        { person_id: "P2", name: "Off Person", state: "off" },
      ]),
    );
    await securityPage(server, 122);
    const buttons = await screen.findAllByTestId("sf-reset");
    // only the person with a factor has a Reset
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0] as HTMLElement);
    const dialog = await screen.findByTestId("sf-reset-confirm");
    expect(dialog.textContent).toContain("Reset two-step sign-in for Tom Tech?");
    expect(dialog.textContent).toContain(
      "Their authenticator, recovery codes and passkeys stop working",
    );
    expect(dialog.textContent).toContain(
      "If their password may be known to someone else, set a new one too.",
    );
    typeInto("Your password", ADMIN_PASSWORD, dialog);
    fireEvent.click(within(dialog).getByTestId("sf-reset-do"));
    await waitFor(() => expect(server.state.resets).toEqual(["P1"]));
    await waitFor(() => expect(screen.queryByTestId("sf-reset-confirm")).toBeNull());
    await waitFor(() =>
      expect(
        screen.getAllByTestId("sf-person-row").map((r) => r.getAttribute("data-state")),
      ).toEqual(["off", "off"]),
    );
    expect(screen.queryAllByTestId("sf-reset")).toHaveLength(0);
  });

  it("the reset asks the administrator's own password first: Reset waits for it, a wrong one is said inside the dialog, and «Sign this person out on every device» is ticked", async () => {
    const server = adminServer(
      "optional",
      people([{ person_id: "P1", name: "Tom Tech", state: "on", enrolled_at: T0 }]),
    );
    await securityPage(server, 150);
    fireEvent.click(await screen.findByTestId("sf-reset"));
    const dialog = await screen.findByTestId("sf-reset-confirm");
    const box = (await within(dialog).findByLabelText(
      "Sign this person out on every device",
    )) as HTMLInputElement;
    expect(box.checked).toBe(true);
    const go = within(dialog).getByTestId("sf-reset-do") as HTMLButtonElement;
    // no password yet, no Reset
    await waitFor(() => expect(within(dialog).getByLabelText("Your password")).toBeTruthy());
    expect(go.disabled).toBe(true);
    // an administrator without a factor sends no code
    expect(within(dialog).queryByLabelText("Code from your authenticator")).toBeNull();
    typeInto("Your password", "wrong", dialog);
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That is not your password.",
    );
    expect(server.state.resets).toEqual([]);
    typeInto("Your password", ADMIN_PASSWORD, dialog);
    fireEvent.click(go);
    await waitFor(() => expect(server.state.resets).toEqual(["P1"]));
    expect(server.state.bodies).toEqual([{ password: ADMIN_PASSWORD, sign_out: true }]);
  });

  it("clearing the box keeps the person signed in: sign_out is false", async () => {
    const server = adminServer(
      "optional",
      people([{ person_id: "P1", name: "Tom Tech", state: "on", enrolled_at: T0 }]),
    );
    await securityPage(server, 151);
    fireEvent.click(await screen.findByTestId("sf-reset"));
    const dialog = await screen.findByTestId("sf-reset-confirm");
    fireEvent.click(await within(dialog).findByLabelText("Sign this person out on every device"));
    typeInto("Your password", ADMIN_PASSWORD, dialog);
    fireEvent.click(within(dialog).getByTestId("sf-reset-do"));
    await waitFor(() =>
      expect(server.state.bodies).toEqual([{ password: ADMIN_PASSWORD, sign_out: false }]),
    );
  });

  it("an administrator who has a factor sends a code as well, or a recovery code", async () => {
    const server = adminServer(
      "optional",
      people([{ person_id: "P1", name: "Tom Tech", state: "on", enrolled_at: T0 }]),
      { state: "on", enrolled_at: T0, recovery_codes_left: 5 },
    );
    await securityPage(server, 152);
    fireEvent.click(await screen.findByTestId("sf-reset"));
    const dialog = await screen.findByTestId("sf-reset-confirm");
    await within(dialog).findByLabelText("Code from your authenticator");
    typeInto("Your password", ADMIN_PASSWORD, dialog);
    const go = within(dialog).getByTestId("sf-reset-do") as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    typeInto("Code from your authenticator", "000000", dialog);
    fireEvent.click(go);
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "That code is not right",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Use a recovery code instead" }));
    typeInto("Recovery code", "AAAA-BBBB-CCCC", dialog);
    fireEvent.click(go);
    await waitFor(() => expect(server.state.resets).toEqual(["P1"]));
    expect(server.state.bodies).toEqual([
      { password: ADMIN_PASSWORD, recovery_code: "AAAA-BBBB-CCCC", sign_out: true },
    ]);
  });

  it("an administrator who signs in by invite (no password) is asked for nothing", async () => {
    const server = adminServer(
      "optional",
      people([{ person_id: "P1", name: "Tom Tech", state: "on", enrolled_at: T0 }]),
      { eligible: false },
    );
    await securityPage(server, 153);
    fireEvent.click(await screen.findByTestId("sf-reset"));
    const dialog = await screen.findByTestId("sf-reset-confirm");
    await within(dialog).findByLabelText("Sign this person out on every device");
    expect(within(dialog).queryByLabelText("Your password")).toBeNull();
    fireEvent.click(within(dialog).getByTestId("sf-reset-do"));
    await waitFor(() => expect(server.state.bodies).toEqual([{ sign_out: true }]));
  });

  it("a factor set up at the password step is shown with the address; the others are not", async () => {
    const server = adminServer(
      "optional",
      people([
        {
          person_id: "P1",
          name: "Sam SignIn",
          state: "on",
          enrolled_at: T0,
          enrolled_via: "sign_in",
          enrolled_ip: "203.0.113.5",
        },
        {
          person_id: "P2",
          name: "Ada Account",
          state: "on",
          enrolled_at: T0,
          enrolled_via: "account",
          enrolled_ip: "198.51.100.9",
        },
        { person_id: "P3", name: "Off Person", state: "off" },
      ]),
    );
    await securityPage(server, 154);
    const lines = await screen.findAllByTestId("sf-setup-at-sign-in");
    expect(lines.map((l) => l.textContent)).toEqual([
      "Two-step sign-in set up at sign-in, from 203.0.113.5",
    ]);
  });

  it("cancelling the dialog resets nothing", async () => {
    const server = adminServer(
      "optional",
      people([{ person_id: "P1", name: "Tom Tech", state: "on", enrolled_at: T0 }]),
    );
    await securityPage(server, 123);
    fireEvent.click(await screen.findByTestId("sf-reset"));
    const dialog = await screen.findByTestId("sf-reset-confirm");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Cancel" })[0] as HTMLElement);
    await waitFor(() => expect(screen.queryByTestId("sf-reset-confirm")).toBeNull());
    expect(server.state.resets).toEqual([]);
  });

  it("the audit log names the new kinds in words", async () => {
    const server = adminServer("optional", []);
    const base = server.handler;
    const events = [
      "second_factor_asked",
      "second_factor_enrolled",
      "second_factor_removed",
      "second_factor_reset",
      "second_factor_failed",
      "second_factor_locked",
      "recovery_code_used",
      "recovery_codes_made",
      "passkey_added",
      "passkey_removed",
      "passkey_refused",
      "second_factor_policy_set",
      "second_factor_failed_notice",
    ].map((what, i) => ({
      id: String(i),
      at: T0 - i,
      who: null,
      what,
      node: null,
      ip: null,
      detail: null,
    }));
    const rig = await createAdminRig(124, {
      api: (call) =>
        call.path.startsWith("/api/admin/audit") ? { status: 200, body: { events } } : base(call),
    });
    render(
      <rig.App
        path="/settings/security"
        routes={<Route path="/settings/security" element={<SecurityPage />} />}
      />,
    );
    const table = await screen.findByRole("table", { name: "Audit log" });
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(14));
    const text = table.textContent ?? "";
    for (const label of [
      "Two-step sign-in asked",
      "Two-step sign-in set up",
      "Two-step sign-in turned off",
      "Two-step sign-in reset",
      "Two-step code refused",
      "Two-step codes blocked",
      "Recovery code used",
      "New recovery codes",
      "Passkey added",
      "Passkey removed",
      "Passkey refused",
      "Two-step policy changed",
      "Two-step warning mailed",
    ]) {
      expect(text, label).toContain(label);
    }
  });
});

// ----- the person page ------------------------------------------------------------------------------

describe("PersonPage → Account: two-step sign-in (contracts §121.12)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  function personApi(
    state: { value: "off" | "on" | "locked" | "unreadable"; resets: string[] },
    tomId: () => string,
  ) {
    return (call: FakeCall): FakeReply => {
      if (call.method === "GET" && call.path === "/api/admin/people") {
        return {
          status: 200,
          body: {
            people: [
              {
                person_id: tomId(),
                name: "Tom Tech",
                email: null,
                role: "technician",
                site_ids: [],
                created_at: 0,
                has_password: true,
                has_pin: false,
                second_factor: state.value,
                nodes: [],
              },
            ],
          },
        };
      }
      if (call.method === "GET" && call.path === "/api/admin/nodes")
        return { status: 200, body: { nodes: [] } };
      if (call.method === "GET" && call.path.startsWith("/api/admin/sessions"))
        return { status: 200, body: { sessions: [] } };
      if (call.method === "GET" && call.path.startsWith("/api/admin/invites"))
        return { status: 200, body: { invites: [] } };
      if (call.method === "GET" && call.path === "/api/session/second-factor") {
        return { status: 200, body: own({ state: "off" }) };
      }
      if (call.method === "POST" && call.path.endsWith("/second-factor/reset")) {
        if ((call.body as { password?: string } | undefined)?.password !== ADMIN_PASSWORD) {
          return { status: 403, body: { error: "bad_credentials" } };
        }
        state.resets.push(call.path);
        state.value = "off";
        return { status: 204 };
      }
      return undefined;
    };
  }

  it("says On, Off or Locked and lets an administrator reset someone else's", async () => {
    const state = { value: "locked" as "off" | "on" | "locked", resets: [] as string[] };
    let tom = "";
    const rig = await createAdminRig(130, { api: personApi(state, () => tom) });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(
      <rig.App
        path={`/settings/people/${tom}`}
        routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
      />,
    );
    const row = await screen.findByTestId("person-second-factor");
    await waitFor(() => expect(within(row).getByText("Locked")).toBeTruthy());
    fireEvent.click(within(row).getByTestId("person-second-factor-reset"));
    const dialog = await screen.findByTestId("sf-reset-confirm");
    expect(dialog.textContent).toContain("Reset two-step sign-in for Tom Tech?");
    typeInto("Your password", ADMIN_PASSWORD, dialog);
    fireEvent.click(within(dialog).getByTestId("sf-reset-do"));
    await waitFor(() =>
      expect(state.resets).toEqual([`/api/admin/people/${tom}/second-factor/reset`]),
    );
    await waitFor(() => expect(within(row).getByText("Off")).toBeTruthy());
    expect(within(row).queryByTestId("person-second-factor-reset")).toBeNull();
  });

  it("an unreadable authenticator reads «Needs a reset» on the person page", async () => {
    const state = {
      value: "unreadable" as "off" | "on" | "locked" | "unreadable",
      resets: [] as string[],
    };
    let tom = "";
    const rig = await createAdminRig(142, { api: personApi(state, () => tom) });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(
      <rig.App
        path={`/settings/people/${tom}`}
        routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
      />,
    );
    const row = await screen.findByTestId("person-second-factor");
    await waitFor(() => expect(within(row).getByText("Needs a reset")).toBeTruthy());
    expect(within(row).getByTestId("person-second-factor-reset")).toBeTruthy();
  });

  it("no Reset on one's own page", async () => {
    const state = { value: "on" as "off" | "on" | "locked", resets: [] as string[] };
    let me = "";
    const rig = await createAdminRig(131, { api: personApi(state, () => me) });
    me = rig.person.actor_id;
    render(
      <rig.App
        path={`/settings/people/${me}`}
        routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
      />,
    );
    const row = await screen.findByTestId("person-second-factor");
    await waitFor(() => expect(within(row).getByText("On")).toBeTruthy());
    expect(within(row).queryByTestId("person-second-factor-reset")).toBeNull();
  });
});
