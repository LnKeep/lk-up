import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { journalReadout, plantQrUrl, ServerPage } from "../pages/settings/ServerPage.tsx";
import { createAdminRig, type FakeCall } from "./admin-rig.tsx";

const T0 = Date.UTC(2026, 8, 26, 9, 0, 0);

/** `GET /api/admin/server` without the backups (contracts §31 adds `platform` and `backups`). */
const SERVER = {
  version: "0.9.0",
  instance_id: "01M3DX0BBPV6TK71Z9D99Q0FPQ",
  epoch: "01M3DX0BG2NSFJ42HEH5F4FQZK",
  fingerprint: "sha256:WH1COn411+uPylOamJ1fPJVeckg8Px0vIwJUx7wHI18=",
  mode: "authority",
  host: "0.0.0.0",
  port: 8420,
  addresses: ["https://192.168.1.20:8420/"],
  san: [],
  data_dir: "C:\\ProgramData\\LineKeeper Up",
  snapshot_dir: "C:\\ProgramData\\LineKeeper Up\\backups\\snapshots",
  journal: { exported_seq: 6, exported_at: T0, seq_high: 6, lag_ops: 0, log_floor_seq: 0 },
  seq_high: 6,
  retention_days: 180,
  min_client_version: "0.2.0",
  offline_limit_s: 259_200,
};

describe("ServerPage (plan 5.3, 5.5)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("shows version, instance, addresses, fingerprint and the snapshot list; backs up and restores", async () => {
    let snapshots = [
      {
        name: "2026-09-25T20-00-00.000Z.db",
        file: "/d/2026-09-25T20-00-00.000Z.db",
        size: 45_056,
        created_at: T0 - 3_600_000,
      },
    ];
    const restores: unknown[] = [];
    const api = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/server") {
        return {
          status: 200,
          body: {
            version: "0.3.0",
            instance_id: "01M3DX0BBPV6TK71Z9D99Q0FPQ",
            epoch: "01M3DX0BG2NSFJ42HEH5F4FQZK",
            fingerprint: "sha256:WH1COn411+uPylOamJ1fPJVeckg8Px0vIwJUx7wHI18=",
            mode: "authority",
            host: "0.0.0.0",
            port: 8434,
            addresses: ["https://192.168.1.20:8434/", "https://127.0.0.1:8434/"],
            san: [],
            data_dir: "/Users/plant/Library/Application Support/lkup",
            snapshot_dir: "/d",
            journal: {
              exported_seq: 6,
              exported_at: T0,
              seq_high: 6,
              lag_ops: 0,
              log_floor_seq: 0,
            },
            seq_high: 6,
            retention_days: 180,
            min_client_version: "0.2.0",
            offline_limit_s: 259_200,
          },
        };
      }
      if (call.method === "GET" && call.path === "/api/admin/snapshots") {
        return { status: 200, body: { dir: "/d", snapshots } };
      }
      if (call.method === "POST" && call.path === "/api/admin/snapshot") {
        snapshots = [
          {
            name: "2026-09-26T09-00-00.000Z.db",
            file: "/d/2026-09-26T09-00-00.000Z.db",
            size: 61_440,
            created_at: T0,
          },
          ...snapshots,
        ];
        return {
          status: 201,
          body: { file: "/d/2026-09-26T09-00-00.000Z.db", seq_high: 6, epoch: "e" },
        };
      }
      if (call.method === "POST" && call.path === "/api/admin/restore") {
        restores.push(call.body);
        return {
          status: 200,
          body: { epoch: "e2", restored_from_epoch: "e", restored_seq: 5, replayed: 1 },
        };
      }
      return undefined;
    };
    const rig = await createAdminRig(80, { api });
    render(
      <rig.App
        path="/settings/server"
        routes={<Route path="/settings/server" element={<ServerPage />} />}
      />,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Server" })).toBeTruthy();
    await waitFor(() => expect(screen.getByText("0.3.0")).toBeTruthy());
    expect(screen.getByText("01M3DX0BBPV6TK71Z9D99Q0FPQ")).toBeTruthy();
    expect(screen.getByTestId("server-fingerprint").textContent).toBe(
      "sha256:WH1COn411+uPylOamJ1fPJVeckg8Px0vIwJUx7wHI18=",
    );
    expect(screen.getByRole("link", { name: "https://192.168.1.20:8434/" })).toBeTruthy();
    expect(screen.getByText("/Users/plant/Library/Application Support/lkup")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download CA certificate" }).getAttribute("href")).toBe(
      "/api/trust/ca.crt",
    );
    expect(screen.getByRole("link", { name: "Check for updates" }).getAttribute("href")).toBe(
      "https://lnkeep.tech/up#download",
    );

    const table = screen.getByRole("table", { name: "Snapshots" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(1));
    expect(within(table).getByText("2026-09-25T20-00-00.000Z.db")).toBeTruthy();
    expect(within(table).getByText("45 kB")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Backup now" }));
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(2));
    expect(screen.getByRole("status").textContent).toContain("2026-09-26T09-00-00.000Z.db");

    // restore: a dialog with the journal option, then the call
    const row = within(table).getByText("2026-09-25T20-00-00.000Z.db").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Restore…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Restore 2026-09-25T20-00-00.000Z.db?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(restores).toEqual([{ file: "2026-09-25T20-00-00.000Z.db", journal: true }]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("status").textContent).toContain("1 journal entries replayed");
  });

  it("backups (contracts §31): nightly snapshot, the copy folder, the recovery keys", async () => {
    let backups = {
      last_snapshot_at: T0 - 7 * 3_600_000,
      next_snapshot_at: T0 + 17 * 3_600_000,
      last_snapshot_error: null as string | null,
      target: null as string | null,
      last_copy_at: null as number | null,
      last_copy_error: null as string | null,
      keys_saved_at: null as number | null,
    };
    const puts: unknown[] = [];
    const keyRequests: unknown[] = [];
    const api = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/server") {
        return { status: 200, body: { ...SERVER, platform: "win32", backups } };
      }
      if (call.method === "GET" && call.path === "/api/admin/snapshots") {
        return { status: 200, body: { dir: "/d", snapshots: [] } };
      }
      if (call.method === "PUT" && call.path === "/api/admin/backup/target") {
        puts.push(call.body);
        const path = (call.body as { path: string | null }).path;
        if (path === "Z:\\backups") {
          return {
            status: 400,
            body: { error: "path_not_writable", reason: "not_found" },
          };
        }
        backups = { ...backups, target: path, last_copy_at: path ? T0 : null };
        return { status: 200, body: backups };
      }
      if (call.method === "POST" && call.path === "/api/admin/backup/keys") {
        keyRequests.push(call.body);
        backups = { ...backups, keys_saved_at: T0 };
        return { status: 200, body: "LKUPKEYS1" };
      }
      return undefined;
    };
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return "blob:keys";
    });
    const originalUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = vi.fn();
    const clicks: HTMLAnchorElement[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicks.push(this);
    });
    try {
      const rig = await createAdminRig(81, { api });
      render(
        <rig.App
          path="/settings/server"
          routes={<Route path="/settings/server" element={<ServerPage />} />}
        />,
      );
      const nightly = await screen.findByTestId("nightly-snapshot");
      expect(within(nightly).getByText("Next nightly snapshot")).toBeTruthy();
      expect(screen.getByTestId("keys-never-saved").textContent).toBe(
        "Recovery keys have never been saved",
      );

      // The copy folder: a refused path explains itself, then a good one.
      const copies = screen.getByTestId("backup-copies");
      expect(within(copies).getByTestId("backup-target").textContent).toBe("Not set");
      fireEvent.click(within(copies).getByRole("button", { name: "Choose a folder…" }));
      const dialog = await screen.findByRole("dialog", { name: "Folder for backup copies" });
      expect(within(dialog).getByText(/a drive letter mapped in your own account/)).toBeTruthy();
      const field = within(dialog).getByLabelText("Folder on the server");
      fireEvent.change(field, { target: { value: "Z:\\backups" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      expect((await within(dialog).findByRole("alert")).textContent).toBe(
        "The server cannot find that folder. Is the disk connected?",
      );
      fireEvent.change(field, { target: { value: " \\\\nas\\lkup " } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(puts).toEqual([{ path: "Z:\\backups" }, { path: "\\\\nas\\lkup" }]);
      await waitFor(() =>
        expect(within(copies).getByTestId("backup-target").textContent).toBe("\\\\nas\\lkup"),
      );
      expect(within(copies).getByText("Last copy")).toBeTruthy();
      fireEvent.click(within(copies).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(puts).toHaveLength(3));
      expect(puts[2]).toEqual({ path: null });

      // The recovery keys: both fields, 12 characters or more, then the download.
      fireEvent.click(screen.getByRole("button", { name: "Save recovery keys…" }));
      const keys = await screen.findByRole("dialog", { name: "Save recovery keys" });
      expect(within(keys).getByText(/Store this file away from this PC/)).toBeTruthy();
      const pass = within(keys).getByLabelText("Passphrase");
      const again = within(keys).getByLabelText("Repeat the passphrase");
      fireEvent.change(pass, { target: { value: "too short" } });
      fireEvent.change(again, { target: { value: "too short" } });
      fireEvent.click(within(keys).getByRole("button", { name: "Save the file" }));
      expect((await within(keys).findByRole("alert")).textContent).toBe(
        "The passphrase needs at least 12 characters.",
      );
      fireEvent.change(pass, { target: { value: "a long enough passphrase" } });
      fireEvent.click(within(keys).getByRole("button", { name: "Save the file" }));
      expect((await within(keys).findByRole("alert")).textContent).toBe(
        "The two passphrases differ.",
      );
      expect(keyRequests).toEqual([]);
      fireEvent.change(again, { target: { value: "a long enough passphrase" } });
      fireEvent.click(within(keys).getByRole("button", { name: "Save the file" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(keyRequests).toEqual([{ passphrase: "a long enough passphrase" }]);
      expect(clicks).toHaveLength(1);
      expect(clicks[0]?.download).toBe("lkup-keys-01M3DX0BBPV6TK71Z9D99Q0FPQ.lkupkeys");
      expect(clicks[0]?.getAttribute("href")).toBe("blob:keys");
      expect(created[0]?.type).toBe("application/octet-stream");
      expect(screen.getByRole("status").textContent).toContain(
        "Recovery keys saved as lkup-keys-01M3DX0BBPV6TK71Z9D99Q0FPQ.lkupkeys.",
      );
      await waitFor(() => expect(screen.queryByTestId("keys-never-saved")).toBeNull());
      expect(screen.getByTestId("keys-saved").textContent).toMatch(/^Recovery keys saved /);
    } finally {
      click.mockRestore();
      URL.createObjectURL = originalUrl.create;
      URL.revokeObjectURL = originalUrl.revoke;
    }
  });

  it("on a Mac the app keeps the copies: no folder field; failures of the server's tasks show", async () => {
    const api = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/server") {
        return {
          status: 200,
          body: {
            ...SERVER,
            platform: "darwin",
            backups: {
              last_snapshot_at: null,
              next_snapshot_at: T0,
              last_snapshot_error: "disk I/O error",
              target: null,
              last_copy_at: null,
              last_copy_error: null,
              keys_saved_at: T0 - 86_400_000,
            },
          },
        };
      }
      if (call.method === "GET" && call.path === "/api/admin/snapshots") {
        return { status: 200, body: { dir: "/d", snapshots: [] } };
      }
      return undefined;
    };
    const rig = await createAdminRig(82, { api });
    render(
      <rig.App
        path="/settings/server"
        routes={<Route path="/settings/server" element={<ServerPage />} />}
      />,
    );
    const copies = await screen.findByTestId("backup-copies");
    expect(
      within(copies).getByText(/On a Mac the LineKeeper Up app keeps the copies/),
    ).toBeTruthy();
    expect(within(copies).queryByRole("button")).toBeNull();
    expect(within(copies).queryByTestId("backup-target")).toBeNull();
    const nightly = screen.getByTestId("nightly-snapshot");
    expect(within(nightly).getByText("none yet")).toBeTruthy();
    expect(within(nightly).getByRole("alert").textContent).toBe(
      "The last nightly snapshot failed: disk I/O error",
    );
    expect(screen.queryByTestId("keys-never-saved")).toBeNull();
    expect(screen.getByTestId("keys-saved")).toBeTruthy();
  });

  it("after a restore (plan 4.3 item 7): what came back and the known gaps; nothing without one", async () => {
    let recovery: unknown = {
      restored_from_epoch: "01M3DX0BG2NSFJ42HEH5F4FQZJ",
      restored_seq: 40,
      returned: 7,
      highest_returned: 49,
      known_gaps: {
        count: 3,
        ranges: [
          { epoch_id: "01M3DX0BG2NSFJ42HEH5F4FQZJ", from_seq: 44, to_seq: 45 },
          { epoch_id: "01M3DX0BG2NSFJ42HEH5F4FQZJ", from_seq: 47, to_seq: 47 },
        ],
      },
    };
    const api = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/server") {
        return { status: 200, body: { ...SERVER, recovery } };
      }
      if (call.method === "GET" && call.path === "/api/admin/snapshots") {
        return { status: 200, body: { dir: "/d", snapshots: [] } };
      }
      return undefined;
    };
    const rig = await createAdminRig(83, { api });
    render(
      <rig.App
        path="/settings/server"
        routes={<Route path="/settings/server" element={<ServerPage />} />}
      />,
    );
    const report = await screen.findByTestId("recovery-report");
    expect(within(report).getByText(/ends at operation #40/)).toBeTruthy();
    expect(screen.getByTestId("recovery-returned").textContent).toBe("7 operations (up to #49)");
    expect(screen.getByTestId("recovery-gaps").textContent).toBe(
      "3 operations that no returning device holds yet",
    );
    expect(screen.getAllByTestId("recovery-gap").map((d) => d.textContent)).toEqual([
      "#44–#45",
      "#47",
    ]);

    // Everything came back: no gaps left.
    recovery = { ...(recovery as object), returned: 10, known_gaps: { count: 0, ranges: [] } };
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(screen.getByTestId("recovery-gaps").textContent).toBe("None so far"),
    );
    expect(screen.queryAllByTestId("recovery-gap")).toEqual([]);

    // A server that was never restored shows no such section.
    recovery = null;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.queryByTestId("recovery-report")).toBeNull());
  });

  it("addresses (contracts §51): the list, add and remove, save through PATCH, the refusals, the readout", async () => {
    const SAN_BASE = [
      { type: "dns", value: "plant-pc" },
      { type: "ip", value: "127.0.0.1" },
      { type: "ip", value: "192.168.1.20" },
      { type: "dns", value: "host.docker.internal" },
    ];
    let extraSans = ["cmms.tail1234.ts.net"];
    let pending = false;
    const readout = () => ({
      ...SERVER,
      extra_sans: extraSans,
      extra_sans_env: ["host.docker.internal", "bad host"],
      extra_sans_invalid: ["bad host"],
      extra_sans_max: 20,
      san: [...SAN_BASE, ...extraSans.map((value) => ({ type: "dns", value }))],
      certificate_not_after: T0 + 300 * 86_400_000,
      certificate_pending: pending,
    });
    const patches: unknown[] = [];
    const api = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/server") {
        return { status: 200, body: readout() };
      }
      if (call.method === "GET" && call.path === "/api/admin/snapshots") {
        return { status: 200, body: { dir: "/d", snapshots: [] } };
      }
      if (call.method === "PATCH" && call.path === "/api/admin/server") {
        patches.push(call.body);
        const list = (call.body as { extra_sans: string[] }).extra_sans;
        const invalid = list.filter((v) => v.includes(" ") || v.includes("://"));
        if (invalid.length > 0) {
          return { status: 400, body: { error: "invalid_address", invalid } };
        }
        extraSans = list;
        pending = true;
        const body = readout();
        pending = false;
        return { status: 200, body };
      }
      return undefined;
    };
    const rig = await createAdminRig(84, { api });
    render(
      <rig.App
        path="/settings/server"
        routes={<Route path="/settings/server" element={<ServerPage />} />}
      />,
    );
    const block = await screen.findByTestId("server-addresses");
    expect(within(block).getByText("cmms.tail1234.ts.net")).toBeTruthy();
    expect(screen.getByTestId("addresses-env").textContent).toBe("host.docker.internal, bad host");
    expect(screen.getByTestId("addresses-refused").textContent).toContain("bad host");
    expect(screen.getByTestId("certificate-san").textContent).toBe(
      "plant-pc, 127.0.0.1, 192.168.1.20, host.docker.internal, cmms.tail1234.ts.net",
    );
    expect(screen.getByTestId("certificate-not-after").textContent).not.toBe("—");
    expect(
      screen.getByRole("link", { name: "Health page (no sign-in)" }).getAttribute("href"),
    ).toBe("/health");
    expect(within(block).queryByRole("button", { name: "Save addresses" })).toBeNull();

    // A refused entry: the server's list of what was wrong, nothing saved.
    const field = within(block).getByLabelText("Name or address");
    fireEvent.change(field, { target: { value: "https://nope.lan" } });
    fireEvent.click(within(block).getByRole("button", { name: "Add" }));
    fireEvent.click(within(block).getByRole("button", { name: "Save addresses" }));
    expect((await screen.findByTestId("addresses-error")).textContent).toContain(
      "Not a host name or an IP address: https://nope.lan",
    );
    expect(patches).toEqual([{ extra_sans: ["cmms.tail1234.ts.net", "https://nope.lan"] }]);
    fireEvent.click(within(block).getByRole("button", { name: "Remove https://nope.lan" }));

    // Add a good one and remove the old one, then save: one PATCH with the new list.
    fireEvent.change(field, { target: { value: " 10.0.0.7 " } });
    fireEvent.click(within(block).getByRole("button", { name: "Add" }));
    expect((field as HTMLInputElement).value).toBe("");
    fireEvent.change(field, { target: { value: "10.0.0.7" } });
    fireEvent.click(within(block).getByRole("button", { name: "Add" }));
    expect(screen.getByTestId("addresses-error").textContent).toBe(
      "10.0.0.7 is already in the list.",
    );
    fireEvent.click(within(block).getByRole("button", { name: "Remove cmms.tail1234.ts.net" }));
    fireEvent.click(within(block).getByRole("button", { name: "Save addresses" }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ extra_sans: ["10.0.0.7"] });
    // The answer carries the pending flag; the readout follows the server.
    expect(await screen.findByTestId("addresses-pending")).toBeTruthy();
    await waitFor(() =>
      expect(within(block).queryByRole("button", { name: "Save addresses" })).toBeNull(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.queryByTestId("addresses-pending")).toBeNull());
    expect(screen.getByTestId("certificate-san").textContent).toBe(
      "plant-pc, 127.0.0.1, 192.168.1.20, host.docker.internal, 10.0.0.7",
    );
    expect(within(block).getByText("10.0.0.7")).toBeTruthy();
    expect(within(block).queryByText("cmms.tail1234.ts.net")).toBeNull();

    // Cancel drops an unsaved draft.
    fireEvent.click(within(block).getByRole("button", { name: "Remove 10.0.0.7" }));
    expect(screen.getByTestId("addresses-empty")).toBeTruthy();
    fireEvent.click(within(block).getByRole("button", { name: "Cancel" }));
    expect(within(block).getByText("10.0.0.7")).toBeTruthy();
    expect(patches).toHaveLength(2);
  });

  it("a server before contracts §51 shows no Addresses block", async () => {
    const api = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/server") {
        return { status: 200, body: SERVER };
      }
      if (call.method === "GET" && call.path === "/api/admin/snapshots") {
        return { status: 200, body: { dir: "/d", snapshots: [] } };
      }
      return undefined;
    };
    const rig = await createAdminRig(85, { api });
    render(
      <rig.App
        path="/settings/server"
        routes={<Route path="/settings/server" element={<ServerPage />} />}
      />,
    );
    await screen.findByText("0.9.0");
    expect(screen.queryByTestId("server-addresses")).toBeNull();
  });

  it("journalReadout: seq, age and lag from the health fields", () => {
    expect(
      journalReadout(
        { journal_exported_seq: 6, journal_exported_at: T0 - 12_000, seq_high: 8 },
        T0,
      ),
    ).toEqual({ seq: 6, ageS: 12, lag: 2 });
    expect(
      journalReadout({ journal_exported_seq: 0, journal_exported_at: null, seq_high: 0 }, T0),
    ).toEqual({ seq: 0, ageS: null, lag: 0 });
  });
});

describe("plantQrUrl (contracts §32)", () => {
  const base = {
    ...SERVER,
    addresses: ["https://100.101.1.2:8420/", "https://192.168.1.20:8420/"],
  };

  it("prefers the address chosen for links, then the automatic one, then the first", () => {
    expect(
      plantQrUrl({ ...base, link_url: "https://cmms.plant.lan:8420", link_url_automatic: null }),
    ).toBe("https://cmms.plant.lan:8420/");
    expect(
      plantQrUrl({ ...base, link_url: null, link_url_automatic: "https://192.168.1.20:8420" }),
    ).toBe("https://192.168.1.20:8420/");
    expect(plantQrUrl({ ...base, link_url: null, link_url_automatic: null })).toBe(
      "https://100.101.1.2:8420/",
    );
    expect(plantQrUrl(null)).toBeNull();
  });
});
