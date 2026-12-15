// The Account section of the person page (plan 5.5): password and PIN flags, set / reset / clear,
// the current-password rule for oneself, and the person's sessions with revoke.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PersonPage } from "../pages/settings/PersonPage.tsx";
import { addPerson, createAdminRig, type FakeCall } from "./admin-rig.tsx";

const T0 = Date.UTC(2026, 8, 26, 9, 0, 0);

interface Flags {
  has_password: boolean;
  has_pin: boolean;
}

function accountApi(
  people: Map<string, Flags>,
  sessions: Array<{ id: string; person_id: string; current: boolean }>,
) {
  const revoked: string[] = [];
  const handler = (call: FakeCall) => {
    if (call.method === "GET" && call.path === "/api/admin/people") {
      return {
        status: 200,
        body: {
          people: [...people].map(([person_id, f]) => ({
            person_id,
            name: "x",
            email: null,
            role: "technician",
            site_ids: [],
            created_at: 0,
            ...f,
            nodes: [],
          })),
        },
      };
    }
    if (call.method === "GET" && call.path === "/api/admin/nodes")
      return { status: 200, body: { nodes: [] } };
    if (call.method === "GET" && call.path.startsWith("/api/admin/sessions")) {
      const person = new URL(`http://x${call.path}`).searchParams.get("person_id");
      return {
        status: 200,
        body: {
          sessions: sessions
            .filter((s) => s.person_id === person && !revoked.includes(s.id))
            .map((s) => ({
              ...s,
              node_id: "n",
              kind: "browser",
              label: "Browser · macOS",
              created_at: T0,
              last_seen_at: T0,
              expires_at: T0 + 1e9,
            })),
        },
      };
    }
    if (call.method === "GET" && call.path.startsWith("/api/admin/invites"))
      return { status: 200, body: { invites: [] } };
    if (call.method === "DELETE" && call.path.startsWith("/api/admin/sessions/")) {
      revoked.push(call.path.split("/").pop() ?? "");
      return { status: 204 };
    }
    const pw = /^\/api\/admin\/people\/([^/]+)\/(password|pin)$/.exec(call.path);
    if (pw) {
      const flags = people.get(pw[1] ?? "");
      if (!flags) return { status: 404, body: { error: "person_not_found" } };
      if (call.method === "POST") {
        if (pw[2] === "password") flags.has_password = true;
        else flags.has_pin = true;
      } else {
        if (pw[2] === "password") flags.has_password = false;
        else flags.has_pin = false;
      }
      return { status: 204 };
    }
    if (call.method === "POST" && call.path === "/api/session/password") {
      const body = call.body as { current_password?: string };
      if (!body.current_password) return { status: 403, body: { error: "bad_credentials" } };
      return { status: 204 };
    }
    return undefined;
  };
  return { handler, revoked };
}

describe("PersonPage → Account and sessions", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("sets and resets a technician's password, sets and clears a PIN", async () => {
    const people = new Map<string, Flags>();
    const { handler } = accountApi(people, []);
    const rig = await createAdminRig(100, { api: handler });
    const tom = await addPerson(rig, "Tom Tech", "technician");
    people.set(tom, { has_password: false, has_pin: false });
    render(
      <rig.App
        path={`/settings/people/${tom}`}
        routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
      />,
    );
    const account = await screen.findByTestId("account");
    await waitFor(() => expect(within(account).getAllByText("Not set")).toHaveLength(2));

    fireEvent.click(within(account).getByRole("button", { name: "Set password" }));
    const dialog = await screen.findByRole("dialog", { name: "Set a password for Tom Tech" });
    fireEvent.change(within(dialog).getByLabelText(/^New password/), {
      target: { value: "tom password" },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Repeat the password/), {
      target: { value: "different" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("differ");
    fireEvent.change(within(dialog).getByLabelText(/^Repeat the password/), {
      target: { value: "tom password" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      rig.calls.find((c) => c.method === "POST" && c.path === `/api/admin/people/${tom}/password`),
    ).toMatchObject({ body: { new_password: "tom password" } });
    await waitFor(() =>
      expect(within(account).getByRole("button", { name: "Change password" })).toBeTruthy(),
    );

    fireEvent.click(within(account).getByRole("button", { name: "Reset" }));
    await waitFor(() =>
      expect(within(account).getByRole("button", { name: "Set password" })).toBeTruthy(),
    );
    expect(
      rig.calls.some(
        (c) => c.method === "DELETE" && c.path === `/api/admin/people/${tom}/password`,
      ),
    ).toBe(true);

    fireEvent.click(within(account).getByRole("button", { name: "Set PIN" }));
    const pin = await screen.findByRole("dialog", { name: "Set a PIN for Tom Tech" });
    fireEvent.change(within(pin).getByLabelText(/^PIN/), { target: { value: "12" } });
    fireEvent.change(within(pin).getByLabelText(/^Repeat the PIN/), { target: { value: "12" } });
    fireEvent.click(within(pin).getByRole("button", { name: "Save" }));
    expect((await within(pin).findByRole("alert")).textContent).toContain("4 to 6 digits");
    fireEvent.change(within(pin).getByLabelText(/^PIN/), { target: { value: "2468" } });
    fireEvent.change(within(pin).getByLabelText(/^Repeat the PIN/), { target: { value: "2468" } });
    fireEvent.click(within(pin).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(within(account).getByRole("button", { name: "Clear PIN" })).toBeTruthy(),
    );
    expect(
      rig.calls.find((c) => c.method === "POST" && c.path === `/api/admin/people/${tom}/pin`),
    ).toMatchObject({ body: { pin: "2468" } });
  });

  it("your own password asks for the current one; an admin gets no PIN; a session can be revoked", async () => {
    const people = new Map<string, Flags>();
    const sessions = [{ id: "s-other", person_id: "", current: false }];
    const { handler, revoked } = accountApi(people, sessions);
    const rig = await createAdminRig(101, { api: handler });
    const me = rig.person.actor_id;
    people.set(me, { has_password: true, has_pin: false });
    const own = sessions[0];
    if (own) own.person_id = me;
    render(
      <rig.App
        path={`/settings/people/${me}`}
        routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
      />,
    );
    const account = await screen.findByTestId("account");
    await waitFor(() => expect(within(account).getByText("Set")).toBeTruthy());
    expect(within(account).queryByRole("button", { name: "Reset" })).toBeNull();
    expect(within(account).queryByRole("button", { name: /PIN/ })).toBeNull();
    expect(within(account).getByText(/PINs are for operators and technicians/)).toBeTruthy();

    fireEvent.click(within(account).getByRole("button", { name: "Change password" }));
    const dialog = await screen.findByRole("dialog", { name: "Change your password" });
    fireEvent.change(within(dialog).getByLabelText(/^New password/), {
      target: { value: "second password" },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Repeat the password/), {
      target: { value: "second password" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("current password");
    fireEvent.change(within(dialog).getByLabelText(/^Current password/), {
      target: { value: "first password" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rig.calls.find((c) => c.path === "/api/session/password")).toMatchObject({
      body: { new_password: "second password", current_password: "first password" },
    });

    const table = screen.getByRole("table", { name: "Sessions of this person" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(1));
    fireEvent.click(within(table).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(revoked).toEqual(["s-other"]));
    await waitFor(() => expect(within(table).getByText("No live sessions.")).toBeTruthy());
  });
});

describe("PersonPage → Devices: an API token's node (contracts §115.1)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("is listed by its name as an «API token», with no Revoke (tokens are revoked on Settings → API)", async () => {
    let tom = "";
    const node = (id: string, kind: string, label: string) => ({
      node_id: id,
      person_id: tom,
      kind,
      label,
      created_at: T0,
      last_seen_at: T0,
      last_unsynced: null,
      revoked_at: null,
      forgotten_at: null,
    });
    const rig = await createAdminRig(102, {
      api: (call) => {
        if (call.method === "GET" && call.path === "/api/admin/nodes") {
          return {
            status: 200,
            body: {
              nodes: [
                node("01PHONE000000000000000000B", "phone", "Tom's phone"),
                node("01TOKEN0000000000000000001", "api_token", "ERP sync"),
              ],
            },
          };
        }
        if (call.method === "GET" && call.path.startsWith("/api/admin/sessions")) {
          return { status: 200, body: { sessions: [] } };
        }
        if (call.method === "GET" && call.path === "/api/admin/people") {
          return { status: 200, body: { people: [] } };
        }
        if (call.method === "GET" && call.path.startsWith("/api/admin/invites")) {
          return { status: 200, body: { invites: [] } };
        }
        return undefined;
      },
    });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(
      <rig.App
        path={`/settings/people/${tom}`}
        routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
      />,
    );
    const table = await screen.findByRole("table", { name: "Devices of this person" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(2));
    const rows = within(table).getAllByRole("row").slice(1);
    const phone = rows.find((r) => r.textContent?.includes("Tom's phone")) as HTMLElement;
    const token = rows.find((r) => r.textContent?.includes("ERP sync")) as HTMLElement;
    expect(within(phone).getByRole("button", { name: "Revoke" })).toBeTruthy();
    expect(token.textContent).toContain("API token");
    expect(token.textContent).toContain("Active");
    expect(within(token).queryByRole("button")).toBeNull();
  });
});
