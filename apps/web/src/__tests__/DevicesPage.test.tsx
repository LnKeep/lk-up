import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { AdminNode, AdminPairRequest } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SettingsPage } from "../pages/SettingsPage.tsx";
import { DevicesPage } from "../pages/settings/DevicesPage.tsx";
import { addPerson, createAdminRig, type FakeCall, SITE_2 } from "./admin-rig.tsx";

const T0 = Date.UTC(2026, 8, 25, 12, 0, 0);

describe("DevicesPage", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("lists nodes with person, last contact and unsynced ops; revokes and forgets after a confirm", async () => {
    let nodes: AdminNode[] = [];
    const api = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/nodes") {
        return { status: 200, body: { nodes } };
      }
      const m = /^\/api\/admin\/nodes\/([^/]+)\/(revoke|forget)$/.exec(call.path);
      if (call.method === "POST" && m) {
        const node = nodes.find((n) => n.node_id === m[1]);
        if (!node) return { status: 404, body: { error: "node_not_found" } };
        if (m[2] === "revoke") node.revoked_at = T0 + 1;
        else {
          node.revoked_at = T0 + 2;
          node.forgotten_at = T0 + 2;
        }
        return { status: 200, body: { node_id: node.node_id } };
      }
      return undefined;
    };
    const rig = await createAdminRig(50, { api });
    const tom = await addPerson(rig, "Tom Tech", "technician");
    nodes = [
      {
        node_id: "01SERVER00000000000000000A",
        person_id: null,
        kind: "server",
        label: "this server",
        created_at: T0 - 10_000,
        last_seen_at: null,
        last_unsynced: null,
        revoked_at: null,
        forgotten_at: null,
      },
      {
        node_id: rig.node.node_id,
        person_id: rig.person.actor_id,
        kind: "browser",
        label: "Browser · macOS",
        created_at: T0 - 5000,
        last_seen_at: T0,
        last_unsynced: 0,
        revoked_at: null,
        forgotten_at: null,
      },
      {
        node_id: "01PHONE000000000000000000B",
        person_id: tom,
        kind: "phone",
        label: "Tom's phone",
        created_at: T0 - 4000,
        last_seen_at: T0 - 3_600_000,
        last_unsynced: 3,
        revoked_at: null,
        forgotten_at: null,
      },
      {
        node_id: "01GONE0000000000000000000C",
        person_id: tom,
        kind: "station",
        label: null,
        created_at: T0 - 3000,
        last_seen_at: null,
        last_unsynced: null,
        revoked_at: T0 - 100,
        forgotten_at: T0 - 100,
      },
    ];
    render(
      <rig.App path="/settings/devices">
        <DevicesPage />
      </rig.App>,
    );
    const table = await screen.findByRole("table", { name: "Devices" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(4));
    const rows = within(table).getAllByRole("row").slice(1);
    const rowOf = (text: string) =>
      rows.find((r) => r.textContent?.includes(text)) as HTMLElement | undefined;

    const own = rowOf("Browser · macOS");
    expect(own?.textContent).toContain("This device");
    expect(own?.textContent).toContain("Active");
    // Contracts §90: this device offers only «Make this a station» — never Revoke or Forget.
    expect(
      within(own as HTMLElement)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Make this a station"]);

    const server = rowOf("this server");
    expect(server?.textContent).toContain("Server");
    expect(within(server as HTMLElement).queryByRole("button")).toBeNull();

    const phone = rowOf("Tom's phone") as HTMLElement;
    expect(phone.textContent).toContain("Tom Tech");
    expect(phone.textContent).toContain("Phone");
    expect(phone.textContent).toContain("3");
    expect(phone.textContent).toContain("Active");

    const gone = rowOf("Station") as HTMLElement;
    expect(gone.textContent).toContain("Forgotten");
    expect(within(gone).queryByRole("button")).toBeNull();

    // Revoke: dialog, cancel, then confirm
    fireEvent.click(within(phone).getByRole("button", { name: "Revoke" }));
    const revoke = await screen.findByRole("dialog", { name: "Revoke Tom's phone?" });
    fireEvent.click(within(revoke).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rig.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    fireEvent.click(within(phone).getByRole("button", { name: "Revoke" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "Revoke Tom's phone?" })).getByRole(
        "button",
        {
          name: "Revoke",
        },
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rig.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
      "/api/admin/nodes/01PHONE000000000000000000B/revoke",
    ]);
    await waitFor(() => expect(rowOf("Tom's phone")?.textContent).toContain("Revoked"));
    const revoked = rowOf("Tom's phone") as HTMLElement;
    expect(within(revoked).queryByRole("button", { name: "Revoke" })).toBeNull();

    // Forget: the dialog quotes the last contact and the unsynced ops that will be lost
    fireEvent.click(within(revoked).getByRole("button", { name: "Forget" }));
    const forget = await screen.findByRole("dialog", { name: "Forget Tom's phone?" });
    expect(forget.textContent).toContain("3 unsynced changes");
    expect(forget.textContent).toContain("Last contact:");
    expect(forget.textContent).toContain("erases its local data");
    fireEvent.click(within(forget).getByRole("button", { name: "Forget device" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rig.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
      "/api/admin/nodes/01PHONE000000000000000000B/revoke",
      "/api/admin/nodes/01PHONE000000000000000000B/forget",
    ]);
    await waitFor(() => expect(rowOf("Tom's phone")?.textContent).toContain("Forgotten"));
  });

  it("lists an API token's node by its name, kind «API token» and last use, without buttons (contracts §115.1)", async () => {
    let tom = "";
    const api = (call: FakeCall) =>
      call.method === "GET" && call.path === "/api/admin/nodes"
        ? {
            status: 200,
            body: {
              nodes: [
                {
                  node_id: "01TOKEN0000000000000000001",
                  person_id: tom,
                  kind: "api_token",
                  label: "ERP sync",
                  created_at: T0 - 5000,
                  last_seen_at: T0 - 60_000,
                  last_unsynced: null,
                  revoked_at: null,
                  forgotten_at: null,
                },
                {
                  node_id: "01TOKEN0000000000000000002",
                  person_id: tom,
                  kind: "api_token",
                  label: null,
                  created_at: T0 - 4000,
                  last_seen_at: null,
                  last_unsynced: null,
                  revoked_at: T0 - 100,
                  forgotten_at: null,
                },
              ],
            },
          }
        : undefined;
    const rig = await createAdminRig(53, { api });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(
      <rig.App path="/settings/devices">
        <DevicesPage />
      </rig.App>,
    );
    const table = await screen.findByRole("table", { name: "Devices" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(2));
    const rows = within(table).getAllByRole("row").slice(1);
    const named = rows.find((r) => r.textContent?.includes("ERP sync")) as HTMLElement;
    expect(named.textContent).toContain("Tom Tech");
    expect(named.textContent).toContain("API token");
    expect(named.textContent).toContain("Active");
    expect(within(named).queryByRole("button")).toBeNull();
    // the kind stands in for a missing name; a revoked one shows Revoked, still without buttons
    const unnamed = rows.find((r) => r !== named) as HTMLElement;
    expect(unnamed.textContent).toContain("API token");
    expect(unnamed.textContent).toContain("Revoked");
    expect(within(unnamed).queryByRole("button")).toBeNull();
  });

  it("shows the server's error and keeps the Refresh button", async () => {
    const rig = await createAdminRig(51, {
      api: () => ({ status: 404, body: { error: "not_found" } }),
    });
    render(
      <rig.App path="/settings/devices">
        <DevicesPage />
      </rig.App>,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("not_found");
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  });

  it("is admin-only", async () => {
    const rig = await createAdminRig(52, { role: "technician" });
    render(
      <rig.App path="/settings/devices">
        <DevicesPage />
      </rig.App>,
    );
    expect(await screen.findByText("Admins only")).toBeTruthy();
    expect(rig.calls).toEqual([]);
  });
});

describe("DevicesPage: pending devices (contracts §26)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  function request(over: Partial<AdminPairRequest>): AdminPairRequest {
    return {
      id: "01REQ00000000000000000000A",
      name: "Tom Tech",
      note: null,
      kind: "phone",
      label: "Pixel 9",
      ip: "192.168.1.50",
      created_at: Date.now() - 5 * 60_000,
      expires_at: Date.now() + 23 * 3_600_000,
      status: "pending",
      person_id: null,
      decided_at: null,
      ...over,
    };
  }

  /** The admin API of the rig: nodes empty, pair requests as scripted, decisions applied. */
  function pairApi(requests: AdminPairRequest[]) {
    return (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/nodes") {
        return { status: 200, body: { nodes: [] } };
      }
      if (call.method === "GET" && call.path === "/api/admin/pair-requests") {
        return { status: 200, body: { requests } };
      }
      const m = /^\/api\/admin\/pair-requests\/([^/]+)\/(approve|reject)$/.exec(call.path);
      const found = m ? requests.find((r) => r.id === m[1]) : undefined;
      if (call.method === "POST" && m && found) {
        if (found.status !== "pending") return { status: 409, body: { error: "request_closed" } };
        if (m[2] === "reject") {
          found.status = "rejected";
          return { status: 204 };
        }
        const body = call.body as { person_id?: string };
        found.status = "approved";
        found.person_id = body.person_id ?? "01NEWPERSON000000000000000";
        return { status: 200, body: { person_id: found.person_id } };
      }
      return undefined;
    };
  }

  it("lists who asked, from which device and address, and how long ago; decided ones are not listed", async () => {
    const requests = [
      request({ note: "night shift" }),
      request({
        id: "01REQ00000000000000000000B",
        name: "Old one",
        status: "claimed",
        decided_at: Date.now() - 1000,
      }),
    ];
    const rig = await createAdminRig(53, { api: pairApi(requests) });
    render(
      <rig.App path="/settings/devices">
        <DevicesPage />
      </rig.App>,
    );
    const table = await screen.findByRole("table", { name: "Pending devices" });
    // the "Loading…" placeholder is a row too: wait for the request itself
    await within(table).findByText("Tom Tech");
    expect(within(table).getAllByRole("row").slice(1)).toHaveLength(1);
    const row = within(table).getAllByRole("row")[1] as HTMLElement;
    expect(row.textContent).toContain("Tom Tech");
    expect(row.textContent).toContain("night shift");
    expect(row.textContent).toContain("Pixel 9");
    expect(row.textContent).toContain("192.168.1.50");
    expect(row.textContent).toContain("5 minutes ago");
    expect(table.textContent).not.toContain("Old one");
    // the paired devices are still listed below
    expect(screen.getByRole("table", { name: "Devices" })).toBeTruthy();
  });

  it("lists the recent decisions under the pending ones; a withdrawn request is 'Cancelled by the device'", async () => {
    const requests = [
      request({ name: "Waiting one" }),
      request({
        id: "01REQ00000000000000000000F",
        name: "Changed mind",
        status: "cancelled",
        decided_at: Date.now() - 2 * 60_000,
      }),
      request({
        id: "01REQ00000000000000000000G",
        name: "Old one",
        status: "claimed",
        person_id: "01PERSON000000000000000000",
        decided_at: Date.now() - 3_600_000,
      }),
      request({ id: "01REQ00000000000000000000H", name: "Nobody", status: "rejected" }),
    ];
    const rig = await createAdminRig(57, { api: pairApi(requests) });
    render(
      <rig.App path="/settings/devices">
        <DevicesPage />
      </rig.App>,
    );
    const pending = await screen.findByRole("table", { name: "Pending devices" });
    await within(pending).findByText("Waiting one");
    expect(pending.textContent).not.toContain("Changed mind");
    const decided = screen.getByRole("table", { name: "Recent decisions" });
    const rowOf = (text: string) =>
      within(decided)
        .getAllByRole("row")
        .find((r) => r.textContent?.includes(text)) as HTMLElement;
    expect(within(decided).getAllByRole("row").slice(1)).toHaveLength(3);
    expect(rowOf("Changed mind").textContent).toContain("Cancelled by the device");
    expect(rowOf("Changed mind").textContent).toContain("2 minutes ago");
    expect(rowOf("Old one").textContent).toContain("Approved and signed in");
    expect(rowOf("Nobody").textContent).toContain("Rejected");
    // nothing to decide there
    expect(within(decided).queryByRole("button")).toBeNull();
  });

  it("approves as a new person with the typed name, the chosen role and site", async () => {
    const requests = [request({})];
    const rig = await createAdminRig(54, { api: pairApi(requests) });
    render(
      <rig.App path="/settings/devices">
        <DevicesPage />
      </rig.App>,
    );
    const table = await screen.findByRole("table", { name: "Pending devices" });
    const approveButton = await within(table).findByRole("button", { name: "Approve" });
    fireEvent.click(approveButton);
    const dialog = await screen.findByRole("dialog", { name: "Approve Tom Tech?" });
    expect(dialog.textContent).toContain("Pixel 9 · 192.168.1.50");
    const who = within(dialog).getByLabelText("Sign in as") as HTMLSelectElement;
    expect(who.value).toBe("");
    expect(who.selectedOptions[0]?.textContent).toBe("A new person");
    expect((within(dialog).getByLabelText("Name") as HTMLInputElement).value).toBe("Tom Tech");
    expect((within(dialog).getByLabelText("Role") as HTMLSelectElement).value).toBe("technician");
    fireEvent.change(within(dialog).getByLabelText("Role"), { target: { value: "operator" } });
    await waitFor(() =>
      expect(within(dialog).getByLabelText("Site").querySelectorAll("option")).toHaveLength(2),
    );
    fireEvent.change(within(dialog).getByLabelText("Site"), { target: { value: SITE_2 } });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: " Tom T. " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const posts = rig.calls.filter((c) => c.method === "POST");
    expect(posts).toEqual([
      {
        method: "POST",
        path: `/api/admin/pair-requests/${requests[0]?.id}/approve`,
        body: { person: { name: "Tom T.", role: "operator", site_id: SITE_2 } },
      },
    ]);
    expect((await screen.findByRole("status")).textContent).toContain("Approved: Tom T.");
    await waitFor(() =>
      expect(within(table).getByText("No devices are waiting for approval.")).toBeTruthy(),
    );
  });

  it("preselects the person whose name the device sent; shows the server's refusal; rejects", async () => {
    const requests = [
      request({ name: "mia manager" }),
      request({ id: "01REQ00000000000000000000C", name: "Stranger", label: null }),
    ];
    const rig = await createAdminRig(55, { api: pairApi(requests) });
    const mia = await addPerson(rig, "Mia Manager", "manager");
    render(
      <rig.App path="/settings/devices">
        <DevicesPage />
      </rig.App>,
    );
    const table = await screen.findByRole("table", { name: "Pending devices" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(2));
    const rowOf = (text: string) =>
      within(table)
        .getAllByRole("row")
        .find((r) => r.textContent?.includes(text)) as HTMLElement;
    // no label: the kind stands in for it
    expect(rowOf("Stranger").textContent).toContain("Phone");

    fireEvent.click(within(rowOf("mia manager")).getByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog", { name: "Approve mia manager?" });
    const who = within(dialog).getByLabelText("Sign in as") as HTMLSelectElement;
    await waitFor(() => expect(who.value).toBe(mia));
    expect(who.selectedOptions[0]?.textContent).toBe("Mia Manager · Manager");
    expect(within(dialog).queryByLabelText("Name")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rig.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      { person_id: mia },
    ]);

    // someone else decided it meanwhile: the dialog shows the server's code
    const stranger = requests[1] as AdminPairRequest;
    fireEvent.click(within(rowOf("Stranger")).getByRole("button", { name: "Approve" }));
    const second = await screen.findByRole("dialog", { name: "Approve Stranger?" });
    stranger.status = "rejected";
    fireEvent.click(within(second).getByRole("button", { name: "Approve" }));
    expect((await within(second).findByRole("alert")).textContent).toContain("request_closed");
    fireEvent.click(within(second).getByRole("button", { name: "Cancel" }));
    stranger.status = "pending";

    fireEvent.click(within(rowOf("Stranger")).getByRole("button", { name: "Reject" }));
    await waitFor(() =>
      expect(within(table).getByText("No devices are waiting for approval.")).toBeTruthy(),
    );
    expect(rig.calls.filter((c) => c.method === "POST").map((c) => c.path)).toContain(
      `/api/admin/pair-requests/${stranger.id}/reject`,
    );
    expect(screen.getByRole("status").textContent).toBe("Request from Stranger rejected.");
  });

  it("the Settings hub shows how many devices are waiting on the Devices card", async () => {
    const requests = [
      request({}),
      request({ id: "01REQ00000000000000000000D" }),
      request({ id: "01REQ00000000000000000000E", status: "expired" }),
    ];
    const rig = await createAdminRig(56, { api: pairApi(requests) });
    render(
      <rig.App path="/settings">
        <SettingsPage />
      </rig.App>,
    );
    expect((await screen.findByTestId("pending-devices-count")).textContent).toBe("2 waiting");
    // the setup card names Devices too: the row is the one in the hub
    const row = within(screen.getByRole("navigation", { name: "Administration" })).getByRole(
      "link",
      { name: /^Devices/ },
    );
    expect(row.getAttribute("href")).toBe("/settings/devices");
    expect(row.textContent).toContain("2 waiting");
  });
});
