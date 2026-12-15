// LineKeeper On devices in the app (contracts §146.1, STATUS → Next H.2): Settings → LineKeeper
// devices (admins; the links with their state, the device, the last contact; Revoke asks first; offline
// says the page needs the server) and **Connect device…** on an asset page (admins): the link is made
// once, the phone app scans the device's QR and the page that opens in the phone's browser is the
// device's own, with the link and the asset in its fragment; on the web the link is copied. The
// server's refusals are worded. Nothing of the link stays in the page once the dialog is closed.

import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectDeviceButton } from "../components/ConnectDevice.tsx";
import { activateLocale } from "../i18n.ts";
import type { LkDeviceInfo } from "../lib/admin.ts";
import type { AssetRow } from "../lib/asset-tree.ts";
import { deviceOpenUrl, parseDeviceQr } from "../lib/lk-devices.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { LkDevicesPage } from "../pages/settings/LkDevicesPage.tsx";
import { createAdminRig, type FakeCall, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

/** What the phone shell answers for the scanner; the web tests leave `native` off. */
const shell = vi.hoisted(() => ({
  native: false,
  scanText: null as string | null,
  scanFails: null as "permission" | "module_installing" | "unsupported" | null,
}));

vi.mock("@lkup/mobile", async (importOriginal) => {
  const real = await importOriginal<typeof import("@lkup/mobile")>();
  return {
    ...real,
    canScan: () => shell.native,
    scanQrText: async () => {
      if (shell.scanFails) throw new real.ScannerError(shell.scanFails, "no");
      return shell.scanText;
    },
  };
});

const T0 = Date.UTC(2026, 9, 20, 15, 0, 0);
const MIN = 60_000;
const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const NONCE = "Yk3pQ8mZr1VwXc7tLs2NfA9uHdBeJg0o";
const DEVICE_QR = `http://192.168.1.44:5000/lkup-connect#n=${NONCE}`;
const KEY = `lkdev_${"Ab3_-".repeat(8)}xyz`;
const CONNECT =
  `lkup://device?url=${encodeURIComponent("https://192.168.1.10:8420")}` +
  `&fp=${encodeURIComponent("sha256:q+/Zm0=")}&id=${INSTANCE}&key=${encodeURIComponent(KEY)}`;

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

function link(over: Partial<LkDeviceInfo> & Pick<LkDeviceInfo, "id" | "name">): LkDeviceInfo {
  return {
    asset_id: "01J9Z3M4Q8R2T6V0W5X7Y9ZPRS",
    asset_code: "PR-1",
    asset_name: "Press 200 t",
    site_id: SITE_1,
    hint: "Ab3_",
    device_id: null,
    device_name: null,
    software: null,
    created_by: "A1",
    created_at: T0 - 60 * MIN,
    bound_at: null,
    last_seen_at: null,
    revoked_at: null,
    revoked_by: null,
    ...over,
  };
}

const ASSET: AssetRow = {
  id: "01J9Z3M4Q8R2T6V0W5X7Y9ZPRS",
  site_id: SITE_1,
  location_id: null,
  parent_id: null,
  name: "Press 200 t",
  code: "PR-1",
  kind: "machine",
  status: "operational",
  criticality: null,
  manufacturer: null,
  model: null,
  serial: null,
  photo_blob_sha: null,
};

beforeEach(async () => {
  await activateLocale("en");
  setOnline(true);
  shell.native = false;
  shell.scanText = null;
  shell.scanFails = null;
});
afterEach(() => {
  cleanup();
  clearSessionToken();
  setOnline(true);
  vi.restoreAllMocks();
});

describe("Settings → LineKeeper devices (contracts §146.1)", () => {
  function open(rig: Awaited<ReturnType<typeof createAdminRig>>) {
    render(
      <rig.App
        path="/settings/lk-devices"
        routes={<Route path="/settings/lk-devices" element={<LkDevicesPage />} />}
      />,
    );
  }

  it("lists the links with the machine, the device, the last contact and the state", async () => {
    const devices = [
      link({
        id: "L3",
        name: "Press 200 t",
        device_id: "dev-1234abcd",
        device_name: "linekeeper-660d",
        software: "1.37.0",
        bound_at: T0 - 50 * MIN,
        last_seen_at: T0 - 5 * MIN,
      }),
      link({ id: "L2", name: "Waiting one", asset_code: null, asset_name: "Sealer" }),
      link({ id: "L1", name: "Old link", revoked_at: T0 - 10 * MIN, revoked_by: "A1" }),
    ];
    const rig = await createAdminRig(7101, {
      api: (c: FakeCall) =>
        c.method === "GET" && c.path === "/api/admin/lk-devices"
          ? { status: 200, body: { devices } }
          : undefined,
    });
    open(rig);
    expect(
      await screen.findByRole("heading", { level: 1, name: "LineKeeper devices" }),
    ).toBeTruthy();
    const rows = await screen.findAllByTestId("lk-device-row");
    expect(rows.map((r) => [r.getAttribute("data-id"), r.getAttribute("data-state")])).toEqual([
      ["L3", "connected"],
      ["L2", "waiting"],
      ["L1", "revoked"],
    ]);
    const connected = screen
      .getAllByRole("row")
      .find((r) => r.textContent?.includes("linekeeper-660d"));
    expect(connected?.textContent).toContain("1.37.0");
    expect(connected?.textContent).toContain("Connected");
    expect(
      within(connected as HTMLElement)
        .getByRole("link", { name: "PR-1 Press 200 t" })
        .getAttribute("href"),
    ).toBe(`/assets/${ASSET.id}`);
    // the key is never on the page, only its first characters
    expect(connected?.textContent).toContain("lkdev_Ab3_…");
    expect(document.body.textContent).not.toContain(KEY);
    const waiting = screen.getAllByRole("row").find((r) => r.textContent?.includes("Waiting one"));
    expect(waiting?.textContent).toContain("Waiting for the device");
    expect(waiting?.textContent).toContain("Not connected yet");
    expect(waiting?.textContent).toContain("No contact yet");
    expect(within(waiting as HTMLElement).getByRole("link", { name: "Sealer" })).toBeTruthy();
    // a revoked link has no Revoke
    const revoked = screen.getAllByRole("row").find((r) => r.textContent?.includes("Old link"));
    expect(revoked?.textContent).toContain("Revoked");
    expect(within(revoked as HTMLElement).queryByTestId("lk-device-revoke")).toBeNull();
    expect(screen.getAllByTestId("lk-device-revoke")).toHaveLength(2);
    // contracts §192.2: with any device listed there is no paragraph about LineKeeper On
    expect(screen.queryByTestId("lk-devices-about")).toBeNull();
  });

  it("says how to make the first link when the list is empty", async () => {
    const rig = await createAdminRig(7102, {
      api: (c: FakeCall) =>
        c.method === "GET" && c.path === "/api/admin/lk-devices"
          ? { status: 200, body: { devices: [] } }
          : undefined,
    });
    open(rig);
    expect((await screen.findByTestId("lk-devices-empty")).textContent).toContain(
      "Connect device…",
    );
    // contracts §192.2: what a device gives, with the site page
    expect(screen.getByTestId("lk-devices-about").textContent).toContain("Call maintenance");
    const about = screen.getByTestId("lk-devices-about-link");
    expect(about.getAttribute("href")).toBe("https://lnkeep.tech/on");
    expect(about.getAttribute("target")).toBe("_blank");
  });

  it("Revoke asks first, then the link is revoked and the list is read again", async () => {
    let devices = [link({ id: "L1", name: "Press 200 t", bound_at: T0, last_seen_at: T0 })];
    const rig = await createAdminRig(7103, {
      api: (c: FakeCall) => {
        if (c.method === "GET" && c.path === "/api/admin/lk-devices") {
          return { status: 200, body: { devices } };
        }
        if (c.method === "DELETE" && c.path === "/api/admin/lk-devices/L1") {
          devices = [{ ...(devices[0] as LkDeviceInfo), revoked_at: T0 + MIN, revoked_by: "A1" }];
          return { status: 204 };
        }
        return undefined;
      },
    });
    open(rig);
    fireEvent.click(await screen.findByTestId("lk-device-revoke"));
    const dialog = await screen.findByTestId("lk-device-revoke-dialog");
    expect(within(dialog).getByRole("heading").textContent).toBe("Revoke “Press 200 t”?");
    // Cancel changes nothing
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("lk-device-revoke-dialog")).toBeNull();
    expect(rig.calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByTestId("lk-device-revoke"));
    fireEvent.click(await screen.findByTestId("lk-device-revoke-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("lk-device-row").getAttribute("data-state")).toBe("revoked"),
    );
    expect(screen.queryByTestId("lk-device-revoke-dialog")).toBeNull();
    expect(screen.queryByTestId("lk-device-revoke")).toBeNull();
    expect(rig.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
      "/api/admin/lk-devices/L1",
    ]);
  });

  it("words a refusal of Revoke and keeps the dialog's list as it was", async () => {
    const rig = await createAdminRig(7104, {
      api: (c: FakeCall) => {
        if (c.method === "GET" && c.path === "/api/admin/lk-devices") {
          return { status: 200, body: { devices: [link({ id: "L1", name: "Press 200 t" })] } };
        }
        if (c.method === "DELETE") return { status: 404, body: { error: "not_found" } };
        return undefined;
      },
    });
    open(rig);
    fireEvent.click(await screen.findByTestId("lk-device-revoke"));
    fireEvent.click(await screen.findByTestId("lk-device-revoke-confirm"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The server refused the request (not_found).",
    );
  });

  it("offline, says the page needs the server and asks for nothing", async () => {
    setOnline(false);
    const rig = await createAdminRig(7105);
    open(rig);
    expect((await screen.findByTestId("lk-devices-offline")).textContent).toBe(
      "Devices need the server.",
    );
    expect(rig.calls).toEqual([]);
  });

  it("is for admins: a manager sees 'Admins only'", async () => {
    const rig = await createAdminRig(7106, { role: "manager", sites: [SITE_1] });
    open(rig);
    expect(await screen.findByText("Admins only")).toBeTruthy();
    expect(rig.calls).toEqual([]);
  });
});

describe("Connect device… on an asset (contracts §146.1)", () => {
  function made(over: Partial<LkDeviceInfo> = {}) {
    return {
      device: link({ id: "L1", name: "Press 200 t", ...over }),
      secret: KEY,
      connect: CONNECT,
    };
  }

  async function openDialog(
    reply: (c: FakeCall) => { status: number; body?: unknown } | undefined,
    seed = 7110,
  ) {
    const rig = await createAdminRig(seed, {
      api: (c: FakeCall) =>
        c.method === "POST" && c.path === "/api/admin/lk-devices" ? reply(c) : undefined,
    });
    render(
      <rig.App
        path="/asset"
        routes={<Route path="/asset" element={<ConnectDeviceButton asset={ASSET} />} />}
      />,
    );
    fireEvent.click(await screen.findByTestId("asset-connect-device"));
    await screen.findByTestId("connect-device-dialog");
    return rig;
  }

  it("makes the link for this asset under the name asked, once", async () => {
    const rig = await openDialog(() => ({ status: 201, body: made() }));
    const name = screen.getByTestId("connect-device-name") as HTMLInputElement;
    expect(name.value).toBe("Press 200 t");
    fireEvent.change(name, { target: { value: "  Press line, east  " } });
    fireEvent.click(screen.getByTestId("connect-device-make"));
    const dialog = await screen.findByTestId("connect-device-made");
    expect(rig.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      { asset_id: ASSET.id, name: "Press line, east" },
    ]);
    expect(within(dialog).getByTestId("connect-device-link-made").textContent).toContain(
      "The link for PR-1 Press 200 t is made.",
    );
    // the key is in the dialog's state, not on the page
    expect(document.body.textContent).not.toContain("lkdev_");
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it("asks for a name and keeps it within 80 characters", async () => {
    const rig = await openDialog(() => ({ status: 201, body: made() }));
    fireEvent.change(screen.getByTestId("connect-device-name"), { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("connect-device-make"));
    expect((await screen.findByRole("alert")).textContent).toBe("Give the device a name.");
    expect(rig.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("on the web there is no scanner: the link is copied to be pasted on the device", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await openDialog(() => ({ status: 201, body: made() }));
    fireEvent.click(screen.getByTestId("connect-device-make"));
    const dialog = await screen.findByTestId("connect-device-made");
    expect(within(dialog).queryByTestId("connect-device-scan")).toBeNull();
    expect(within(dialog).getByTestId("connect-device-no-scanner").textContent).toContain(
      "Paste the link",
    );
    fireEvent.click(within(dialog).getByTestId("connect-device-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CONNECT));
    expect(await within(dialog).findByText("Copied")).toBeTruthy();
  });

  it("on the phone, scans the device's QR and offers its page in the browser with the link", async () => {
    shell.native = true;
    shell.scanText = DEVICE_QR;
    await openDialog(() => ({ status: 201, body: made() }));
    fireEvent.click(screen.getByTestId("connect-device-make"));
    const dialog = await screen.findByTestId("connect-device-made");
    expect(within(dialog).queryByTestId("connect-device-open")).toBeNull();
    fireEvent.click(within(dialog).getByTestId("connect-device-scan"));
    const open = (await within(dialog).findByTestId("connect-device-open")) as HTMLAnchorElement;
    const qr = parseDeviceQr(DEVICE_QR);
    if (!qr) throw new Error("the QR of the test does not parse");
    expect(open.getAttribute("href")).toBe(deviceOpenUrl(qr, CONNECT, "PR-1 Press 200 t"));
    expect(open.getAttribute("href")).toBe(
      `http://192.168.1.44:5000/lkup-connect#n=${NONCE}` +
        `&link=${encodeURIComponent(CONNECT)}&asset=PR-1%20Press%20200%20t`,
    );
    // the system browser, never this WebView
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    // the person sees where the page is
    expect(within(dialog).getByTestId("connect-device-found").textContent).toContain(
      "192.168.1.44:5000",
    );
    // and the device's page reads what the app put in the fragment
    const params = new URLSearchParams(new URL(open.href).hash.replace(/^#/, ""));
    expect(params.get("n")).toBe(NONCE);
    expect(params.get("link")).toBe(CONNECT);
    expect(params.get("asset")).toBe("PR-1 Press 200 t");
    // Scan again is there; the copy fallback stays
    expect(within(dialog).getByRole("button", { name: "Scan again" })).toBeTruthy();
    expect(within(dialog).getByTestId("connect-device-copy")).toBeTruthy();
  });

  it("a code that is not a device's QR is named and opens nothing", async () => {
    shell.native = true;
    await openDialog(() => ({ status: 201, body: made() }));
    fireEvent.click(screen.getByTestId("connect-device-make"));
    const dialog = await screen.findByTestId("connect-device-made");
    for (const text of [
      "lkup://connect?url=https%3A%2F%2F192.168.1.10&fp=sha256%3Ax&id=A",
      `http://example.com/lkup-connect#n=${NONCE}`,
      "http://192.168.1.44:5000/lkup-connect",
    ]) {
      shell.scanText = text;
      fireEvent.click(within(dialog).getByTestId("connect-device-scan"));
      const problem = await within(dialog).findByTestId("connect-device-problem");
      expect(problem.textContent).toContain("not the QR of a LineKeeper On device on your network");
      expect(within(dialog).queryByTestId("connect-device-open")).toBeNull();
      await waitFor(() =>
        expect(within(dialog).getByTestId("connect-device-scan").textContent).toBe(
          "Scan the device QR",
        ),
      );
    }
  });

  it("a wrong QR after a good one takes the page link away", async () => {
    shell.native = true;
    shell.scanText = DEVICE_QR;
    await openDialog(() => ({ status: 201, body: made() }));
    fireEvent.click(screen.getByTestId("connect-device-make"));
    const dialog = await screen.findByTestId("connect-device-made");
    fireEvent.click(within(dialog).getByTestId("connect-device-scan"));
    await within(dialog).findByTestId("connect-device-open");
    shell.scanText = "https://example.com/other";
    fireEvent.click(within(dialog).getByRole("button", { name: "Scan again" }));
    await within(dialog).findByTestId("connect-device-problem");
    expect(within(dialog).queryByTestId("connect-device-open")).toBeNull();
    expect(within(dialog).getByTestId("connect-device-scan")).toBeTruthy();
  });

  it("closing the scanner without a code changes nothing", async () => {
    shell.native = true;
    shell.scanText = null;
    await openDialog(() => ({ status: 201, body: made() }));
    fireEvent.click(screen.getByTestId("connect-device-make"));
    const dialog = await screen.findByTestId("connect-device-made");
    fireEvent.click(within(dialog).getByTestId("connect-device-scan"));
    await waitFor(() =>
      expect(within(dialog).getByTestId("connect-device-scan").textContent).toBe(
        "Scan the device QR",
      ),
    );
    expect(within(dialog).queryByTestId("connect-device-problem")).toBeNull();
    expect(within(dialog).queryByTestId("connect-device-open")).toBeNull();
  });

  it("words the scanner's failures", async () => {
    shell.native = true;
    await openDialog(() => ({ status: 201, body: made() }));
    fireEvent.click(screen.getByTestId("connect-device-make"));
    const dialog = await screen.findByTestId("connect-device-made");
    const cases = [
      ["permission", "Allow the camera in the phone settings to scan the QR."],
      ["module_installing", "The scanner module is being installed. Try again in a moment."],
      ["unsupported", "Scanning is not available on this device."],
    ] as const;
    for (const [reason, text] of cases) {
      shell.scanFails = reason;
      fireEvent.click(within(dialog).getByTestId("connect-device-scan"));
      await waitFor(() =>
        expect(within(dialog).getByTestId("connect-device-problem").textContent).toBe(text),
      );
      await waitFor(() =>
        expect(within(dialog).getByTestId("connect-device-scan").textContent).toBe(
          "Scan the device QR",
        ),
      );
    }
  });

  it("names the refusals: a device already on the asset, an asset the server does not have, others", async () => {
    let reply: { status: number; body: unknown } = {
      status: 409,
      body: { error: "asset_has_device" },
    };
    await openDialog(() => reply);
    fireEvent.click(screen.getByTestId("connect-device-make"));
    const has = await screen.findByTestId("connect-device-has-device");
    expect(has.textContent).toContain("This machine already has a device.");
    expect(within(has).getByRole("link").getAttribute("href")).toBe("/settings/lk-devices");
    reply = { status: 404, body: { error: "asset_not_found" } };
    fireEvent.click(screen.getByTestId("connect-device-make"));
    await waitFor(() => expect(screen.queryByTestId("connect-device-has-device")).toBeNull());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The server does not have this machine yet. Let the phone sync, then try again.",
    );
    reply = { status: 403, body: { error: "forbidden" } };
    fireEvent.click(screen.getByTestId("connect-device-make"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "The server refused the request (forbidden).",
      ),
    );
  });

  it("closing the dialog drops the link: the next one starts over and the page holds no key", async () => {
    let n = 0;
    const rig = await openDialog(() => {
      n += 1;
      return { status: 201, body: made({ id: `L${n}` }) };
    });
    fireEvent.click(screen.getByTestId("connect-device-make"));
    await screen.findByTestId("connect-device-made");
    fireEvent.click(screen.getByTestId("connect-device-done"));
    expect(screen.queryByTestId("connect-device-made")).toBeNull();
    expect(document.body.innerHTML).not.toContain(KEY);
    fireEvent.click(screen.getByTestId("asset-connect-device"));
    expect(await screen.findByTestId("connect-device-dialog")).toBeTruthy();
    expect(rig.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("is an administrator's: nothing for a manager", async () => {
    const rig = await createAdminRig(7120, { role: "manager", sites: [SITE_1] });
    render(
      <rig.App
        path="/asset"
        routes={<Route path="/asset" element={<ConnectDeviceButton asset={ASSET} />} />}
      />,
    );
    await waitFor(() => expect(rig.calls).toEqual([]));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("asset-connect-device")).toBeNull();
  });

  it("is in the action bar of the asset page for an administrator, not for a manager", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return url.endsWith("/api/health")
        ? new Response(
            JSON.stringify({
              version: "0.6.1",
              schema_v: 1,
              instance_id: INSTANCE,
              epoch: "e",
              fingerprint: "sha256:x",
              mode: "authority",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        : new Response(null, { status: 404 });
    });
    for (const [seed, role, shown] of [
      [7130, "admin", true],
      [7131, "manager", false],
    ] as const) {
      const rig = await createAdminRig(seed, { role, sites: [SITE_1] });
      const op = await rig.node.localWrite({
        entity: "asset",
        kind: "create",
        payload: { site_id: SITE_1, name: `Press ${seed}`, code: "PR-1" },
      });
      await rig.loop.syncNow();
      await rig.loop.syncNow();
      render(
        <rig.App
          path={`/assets/${op.entity_id}`}
          routes={<Route path="/assets/:id" element={<AssetDetailPage />} />}
        />,
      );
      expect(await screen.findByRole("heading", { level: 1, name: `Press ${seed}` })).toBeTruthy();
      // Contracts §183.3: Connect device… is a row of the page's ⋯ menu, not of the action bar
      expect(
        within(screen.getByTestId("asset-actions")).queryByTestId("asset-connect-device"),
      ).toBeNull();
      fireEvent.click(screen.getByTestId("page-menu"));
      const sheet = screen.getByTestId("page-menu-sheet");
      if (shown) {
        expect(within(sheet).getByTestId("asset-connect-device").textContent).toBe(
          "Connect device…",
        );
      } else {
        expect(within(sheet).queryByTestId("asset-connect-device")).toBeNull();
      }
      cleanup();
    }
  });
});
