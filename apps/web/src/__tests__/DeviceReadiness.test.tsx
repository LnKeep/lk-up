// Contracts §181.1 on the machine's page: «Recovery readiness» — what the machine's LineKeeper
// device says it has saved, one row each with a lamp and a word — and the closed «Control cabinet»
// with its table and the read-only «In stock?» lookup. The snapshot is the server's, read online
// by those who read like a technician; the page draws nothing offline, on a refusal, for an
// operator or when the machine has no device. A scripted `fetch` stands for the server's
// `GET /api/assets/:id/device`; the parts and their stock are in the replica.

import { testkit } from "@lkup/sync";
import { render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1, SITE_2 } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const ROUTES = (
  <Routes>
    <Route path="/assets/:id" element={<AssetDetailPage />} />
  </Routes>
);

type Json = Record<string, unknown>;
type Reply = { status: number; body?: unknown } | "throw";

const server = vi.hoisted(() => ({ reply: null as unknown, calls: [] as string[] }));
const setReply = (reply: Reply) => {
  server.reply = reply;
};

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
}

beforeEach(async () => {
  await activateLocale("en");
  server.calls = [];
  setReply({ status: 200, body: { device: null, readiness: null } });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.10.0",
          schema_v: 1,
          instance_id: "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT",
          epoch: "e",
          fingerprint: "sha256:x",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (/\/api\/assets\/[^/]+\/device$/.test(url)) {
      server.calls.push(url);
      const reply = server.reply as Reply;
      if (reply === "throw") throw new TypeError("network down");
      return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(null, { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setOnLine(true);
  clearSessionToken();
});

async function seed(rig: Rig, ops: Array<Promise<Awaited<ReturnType<testkit.TestNode["op"]>>>>) {
  await testkit.pushAccepted(rig.authority, rig.stand.system, await Promise.all(ops));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

interface Plant {
  machine: string;
  room: string;
}

/** A machine of site 1 and a storeroom there. */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const p = { machine: system.newId(), room: system.newId() };
  await seed(rig, [
    system.op("storeroom", p.room, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("asset", p.machine, "create", { site_id: SITE_1, name: "Press 4", code: "A-0004" }),
  ]);
  return p;
}

/** A part with a manufacturer part number and `qty` on hand in the site's storeroom. */
async function addPart(
  rig: Rig,
  p: Plant,
  fields: { code: string; name: string; mpn: string | null; site?: string | null; qty?: number },
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const site = fields.site === undefined ? SITE_1 : fields.site;
  const ops = [
    system.op("part", id, "create", {
      site_id: site,
      code: fields.code,
      name: fields.name,
      unit: "pc",
      ...(fields.mpn === null ? {} : { manufacturer_part_no: fields.mpn }),
    }),
  ];
  await seed(rig, ops);
  if (fields.qty) {
    await seed(rig, [
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: id,
        storeroom_id: p.room,
        delta: fields.qty,
        reason: "receipt",
      }),
    ]);
  }
  return id;
}

const row = (key: string, status: string, over: Json = {}): Json => ({
  key,
  label: `Device ${key}`,
  status,
  detail: "",
  ...over,
});

function snapshot(over: Json = {}, at = Date.now() - 5 * MIN): Json {
  return {
    device: { name: "Press 4 panel", software: "1.37.0", last_seen_at: Date.now() - MIN },
    readiness: {
      at,
      rows: [
        row("program", "saved", { at: Date.now() - 2 * DAY, detail: "program.L5X, 1.2 MB" }),
        row("hmi", "stale", { at: Date.now() - 40 * DAY, detail: "the HMI changed since" }),
        row("drive", "missing"),
        row("identity", "unknown"),
        row("backup", "saved", { at: Date.now() - HOUR }),
        row("recording", "saved", { at: Date.now() - MIN }),
      ],
      ...over,
    },
  };
}

const cabinet = (modules: Json[], over: Json = {}): Json => ({
  counts: { controller: 1, io: 2, drive: 0, comm: 1, other: 0 },
  modules,
  more: 0,
  ...over,
});

const MODULES: Json[] = [
  { name: "L1", catalog: "1769-L33ER", revision: "33.011", slot: "Slot 0", role: "controller" },
  { name: "In_0", catalog: "1734-IB8", revision: "3.1", slot: "Slot 1", role: "io" },
  { name: "In_1", catalog: "1734-OB8/C", slot: "Slot 2", role: "io" },
  { name: "Ethernet", catalog: "", role: "comm" },
];

async function open(rig: Rig, machine: string) {
  render(<rig.App path={`/assets/${machine}`}>{ROUTES}</rig.App>);
  await screen.findByTestId("asset", {}, SLOW);
}

async function block() {
  return screen.findByTestId("device-readiness", {}, SLOW);
}

describe("Recovery readiness on the machine's page (contracts §181.1)", { timeout: 60_000 }, () => {
  it("shows a row per thing with a lamp and a word, LK Up's words for the known keys, the device's label for another, the date relative or «No date», the detail as written", async () => {
    const rig = await createRig(8101, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: snapshot({
        rows: [
          row("program", "saved", { at: Date.now() - 2 * DAY, detail: "program.L5X, 1.2 MB" }),
          row("hmi", "stale", { at: Date.now() - 40 * DAY, detail: "the HMI changed since" }),
          row("drive", "missing"),
          row("identity", "unknown"),
          row("backup", "saved", { at: Date.now() - HOUR }),
          row("recording", "saved", { at: Date.now() - MIN }),
          row("sensors", "saved", { label: "Sensor map", detail: "12 points" }),
          // a key that is also the name of something every object has: still only the device's label
          row("constructor", "unknown", { label: "Odd one" }),
        ],
      }),
    });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByRole("heading", { name: "Recovery readiness" })).toBeTruthy();
    expect(within(b).getByTestId("readiness-from").textContent).toBe(
      "From LineKeeper device Press 4 panel · 5 minutes ago",
    );
    const rows = within(b).getAllByTestId("readiness-row");
    expect(rows.map((r) => r.getAttribute("data-key"))).toEqual([
      "program",
      "hmi",
      "drive",
      "identity",
      "backup",
      "recording",
      "sensors",
      "constructor",
    ]);
    const text = (r: HTMLElement, id: string) => within(r).getByTestId(id).textContent;
    const [program, hmi, drive, identity, backup, recording, sensors] = rows as HTMLElement[];
    // the known keys speak LK Up's words, whatever label the device sent
    expect(program?.textContent).toContain("PLC program");
    expect(hmi?.textContent).toContain("HMI project");
    expect(drive?.textContent).toContain("Drive parameters");
    expect(identity?.textContent).toContain("Controller identity");
    expect(backup?.textContent).toContain("Device configuration backup");
    expect(recording?.textContent).toContain("Recordings");
    expect(rows.some((r) => r.textContent?.includes("Device program"))).toBe(false);
    // another key shows the device's own label
    expect(sensors?.textContent).toContain("Sensor map");
    expect(rows[7]?.textContent).toContain("Odd one");
    // a word and a lamp for each status: saved green, out of date amber, missing red, unknown hollow
    const lampOf = (r: HTMLElement | undefined) => r?.querySelector(".ui-lamp");
    expect(
      [program, hmi, drive, identity].map((r) => text(r as HTMLElement, "readiness-status")),
    ).toEqual(["Saved", "Out of date", "Missing", "Unknown"]);
    expect(lampOf(program)?.getAttribute("data-state")).toBe("run");
    expect(lampOf(program)?.getAttribute("data-lit")).toBe("true");
    expect(lampOf(hmi)?.getAttribute("data-state")).toBe("warn");
    expect(lampOf(hmi)?.getAttribute("data-lit")).toBe("true");
    expect(lampOf(drive)?.getAttribute("data-state")).toBe("stop");
    expect(lampOf(drive)?.getAttribute("data-lit")).toBe("true");
    expect(lampOf(identity)?.getAttribute("data-lit")).toBe("false");
    expect(identity?.getAttribute("data-status")).toBe("unknown");
    expect(
      within(identity as HTMLElement)
        .getByTestId("readiness-status")
        .getAttribute("title"),
    ).toBe("The device does not know");
    // when: relative, or «No date»
    expect(text(program as HTMLElement, "readiness-at")).toBe("2 days ago");
    expect(text(hmi as HTMLElement, "readiness-at")).toBe("40 days ago");
    expect(text(backup as HTMLElement, "readiness-at")).toBe("1 hour ago");
    expect(text(drive as HTMLElement, "readiness-at")).toBe("No date");
    // the detail as the device wrote it, and nothing for an empty one
    expect(text(program as HTMLElement, "readiness-detail")).toBe("program.L5X, 1.2 MB");
    expect(text(hmi as HTMLElement, "readiness-detail")).toBe("the HMI changed since");
    expect(within(drive as HTMLElement).queryByTestId("readiness-detail")).toBeNull();
    // fresh: no «last reported» line, and one request
    expect(within(b).queryByTestId("readiness-old")).toBeNull();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]).toMatch(new RegExp(`/api/assets/${p.machine}/device$`));
  });

  it("is a part of the Downtime row, after the Downtime block (contracts §183.1)", async () => {
    const rig = await createRig(8102, "manager");
    const p = await plant(rig);
    setReply({ status: 200, body: snapshot() });
    await open(rig, p.machine);
    const b = await block();
    const row = screen.getByTestId("asset-section-downtime");
    expect(row.contains(b)).toBe(true);
    const sections = [...row.querySelectorAll("section")];
    expect(sections.indexOf(screen.getByTestId("downtime"))).toBeGreaterThanOrEqual(0);
    expect(sections.indexOf(screen.getByTestId("downtime"))).toBeLessThan(
      sections.indexOf(b as HTMLElement),
    );
  });

  it("a snapshot older than a day adds «The device last reported …» from the device's last call", async () => {
    const rig = await createRig(8103, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: {
        ...snapshot({}, Date.now() - 3 * DAY),
        device: { name: "Press 4 panel", software: "1.37.0", last_seen_at: Date.now() - 2 * DAY },
      },
    });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByTestId("readiness-from").textContent).toBe(
      "From LineKeeper device Press 4 panel · 3 days ago",
    );
    expect(within(b).getByTestId("readiness-old").textContent).toBe(
      "The device last reported 2 days ago.",
    );
  });

  it("a snapshot of 23 hours has no such line", async () => {
    const rig = await createRig(8104, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: snapshot({}, Date.now() - 23 * HOUR) });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByTestId("readiness-from").textContent).toContain("23 hours ago");
    expect(within(b).queryByTestId("readiness-old")).toBeNull();
  });

  it("a device that has sent nothing yet says so, and no cabinet is drawn without one", async () => {
    const rig = await createRig(8105, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: {
        device: { name: "Press 4 panel", software: "1.30.0", last_seen_at: Date.now() },
        readiness: null,
      },
    });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByTestId("readiness-empty").textContent).toBe(
      "LineKeeper device Press 4 panel has not reported its recovery readiness yet.",
    );
    expect(within(b).queryByTestId("readiness-row")).toBeNull();
    expect(within(b).queryByTestId("cabinet")).toBeNull();
  });

  it("a snapshot without a cabinet shows the rows only", async () => {
    const rig = await createRig(8106, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: snapshot() });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getAllByTestId("readiness-row")).toHaveLength(6);
    expect(within(b).queryByTestId("cabinet")).toBeNull();
  });

  it("is read by a viewer and a manager too", async () => {
    for (const [seed, role] of [
      [8107, "viewer"],
      [8108, "manager"],
    ] as const) {
      const rig = await createRig(seed, role);
      const p = await plant(rig);
      setReply({ status: 200, body: snapshot() });
      await open(rig, p.machine);
      expect(await block()).toBeTruthy();
      expect(server.calls).toHaveLength(1);
      document.body.innerHTML = "";
      server.calls = [];
    }
  });
});

describe("nothing is drawn, and nothing is said (contracts §181.1)", { timeout: 60_000 }, () => {
  async function none(rig: Rig, machine: string) {
    await open(rig, machine);
    // let the request settle, then look
    await waitFor(() => expect(screen.getByTestId("asset")).toBeTruthy());
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByTestId("device-readiness")).toBeNull();
    expect(screen.queryByTestId("cabinet")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  }

  it("without a device", async () => {
    const rig = await createRig(8111, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: { device: null, readiness: null } });
    await none(rig, p.machine);
    expect(server.calls).toHaveLength(1);
  });

  it("offline: no request is made", async () => {
    setOnLine(false);
    const rig = await createRig(8112, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: snapshot() });
    await none(rig, p.machine);
    expect(server.calls).toHaveLength(0);
  });

  it("on a refusal: 403, 404, 426, 500 and a network error", async () => {
    for (const [seed, reply] of [
      [8113, { status: 403, body: { error: "forbidden" } }],
      [8114, { status: 404, body: { error: "not_found" } }],
      [8115, { status: 426, body: { error: "upgrade_required" } }],
      [8116, { status: 500 }],
      [8117, "throw"],
    ] as Array<[number, Reply]>) {
      const rig = await createRig(seed, "technician");
      const p = await plant(rig);
      setReply(reply);
      await none(rig, p.machine);
      expect(server.calls.length).toBeGreaterThan(0);
      document.body.innerHTML = "";
      server.calls = [];
    }
  });

  it("on an older server, whose route is the single-page app or a 404 with no body", async () => {
    const rig = await createRig(8118, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: "<!doctype html>" });
    await none(rig, p.machine);
  });

  it("for an operator, who asks nothing", async () => {
    const rig = await createRig(8119, "operator");
    const p = await plant(rig);
    setReply({ status: 200, body: snapshot() });
    await none(rig, p.machine);
    expect(server.calls).toHaveLength(0);
  });
});

describe("the Control cabinet (contracts §181.1)", { timeout: 60_000 }, () => {
  it("is closed, with the controller, the counts and the table of modules; the revision is the program's and says so", async () => {
    const rig = await createRig(8121, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: snapshot({
        cabinet: cabinet(MODULES, {
          counts: { controller: 1, io: 13, drive: 0, comm: 1, other: 0 },
          more: 5,
        }),
      }),
    });
    await open(rig, p.machine);
    const b = await block();
    const details = within(b).getByTestId("cabinet") as HTMLDetailsElement;
    expect(details.tagName).toBe("DETAILS");
    expect(details.open).toBe(false);
    expect(within(details).getByText("Control cabinet", { selector: "summary" })).toBeTruthy();
    expect(within(details).getByTestId("cabinet-summary").textContent).toBe(
      "Controller 1769-L33ER rev 33.011 · 13 I/O · 1 communication module",
    );
    const table = within(details).getByTestId("cabinet-table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Name", "Catalog", "Rev", "Slot", "Role", "In stock?"]);
    const rows = within(table).getAllByTestId("cabinet-row");
    expect(
      rows.map((r) => [...r.querySelectorAll("td")].slice(0, 5).map((td) => td.textContent)),
    ).toEqual([
      ["L1", "1769-L33ER", "33.011", "Slot 0", "Controller"],
      ["In_0", "1734-IB8", "3.1", "Slot 1", "I/O"],
      ["In_1", "1734-OB8/C", "—", "Slot 2", "I/O"],
      ["Ethernet", "—", "—", "—", "Communication"],
    ]);
    expect(within(details).getByTestId("cabinet-more").textContent).toBe(
      "+5 more modules on the device",
    );
    expect(within(details).getByTestId("cabinet-note").textContent).toBe(
      "Rev is what the program expects, read from the program file, not from the modules.",
    );
  });

  it("words one of a kind and leaves out a count of 0; without a controller module it names none", async () => {
    const rig = await createRig(8122, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: snapshot({
        cabinet: cabinet([{ name: "VFD1", catalog: "25B-D4P0", role: "drive" }], {
          counts: { controller: 0, io: 0, drive: 1, comm: 0, other: 3 },
          more: 1,
        }),
      }),
    });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByTestId("cabinet-summary").textContent).toBe("1 drive · 3 other modules");
    expect(within(b).getByTestId("cabinet-more").textContent).toBe("+1 more module on the device");
  });

  it("a controller without a revision, and two controllers", async () => {
    const rig = await createRig(8123, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: snapshot({
        cabinet: cabinet([{ name: "L1", catalog: "1769-L33ER", role: "controller" }], {
          counts: { controller: 1, io: 0, drive: 0, comm: 0, other: 0 },
        }),
      }),
    });
    await open(rig, p.machine);
    expect(within(await block()).getByTestId("cabinet-summary").textContent).toBe(
      "Controller 1769-L33ER",
    );
    document.body.innerHTML = "";
    setReply({
      status: 200,
      body: snapshot({
        cabinet: cabinet([{ name: "L1", catalog: "1769-L33ER", role: "controller" }], {
          counts: { controller: 2, io: 0, drive: 0, comm: 0, other: 0 },
        }),
      }),
    });
    await open(rig, p.machine);
    expect(within(await block()).getByTestId("cabinet-summary").textContent).toBe("2 controllers");
  });

  it("a cabinet with no module listed says so", async () => {
    const rig = await createRig(8124, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: snapshot({
        cabinet: cabinet([], { counts: { controller: 0, io: 0, drive: 0, comm: 0, other: 0 } }),
      }),
    });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByTestId("cabinet-none").textContent).toBe("No modules listed.");
    expect(within(b).queryByTestId("cabinet-table")).toBeNull();
  });
});

describe("In stock? (contracts §181.1)", { timeout: 60_000 }, () => {
  async function cabinetRows(rig: Rig, machine: string) {
    await open(rig, machine);
    const b = await block();
    return within(within(b).getByTestId("cabinet-table")).getAllByTestId("cabinet-row");
  }
  const cellOf = (r: HTMLElement) => within(r).getByTestId("cabinet-stock");

  it("finds the part whose manufacturer part number is the catalog number, with its code and the stock at the machine's site; the same number without the series letter; none says so", async () => {
    const rig = await createRig(8131, "technician");
    const p = await plant(rig);
    const exact = await addPart(rig, p, {
      code: "P-0001",
      name: "Input card",
      mpn: "1734-ib8",
      qty: 3,
    });
    const bare = await addPart(rig, p, {
      code: "P-0002",
      name: "Output card",
      mpn: "1734-OB8",
      qty: 1,
    });
    await addPart(rig, p, { code: "P-0003", name: "Something else", mpn: "9999-X", qty: 9 });
    setReply({ status: 200, body: snapshot({ cabinet: cabinet(MODULES) }) });
    const [controller, input, output, ethernet] = (await cabinetRows(rig, p.machine)) as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    // exact, any case: its code is a link to the part and the stock here
    const hit = within(cellOf(input)).getByTestId("cabinet-part");
    expect(hit.getAttribute("data-part")).toBe(exact);
    expect(within(hit).getByRole("link", { name: "P-0001" }).getAttribute("href")).toBe(
      `/parts/${exact}`,
    );
    expect(within(hit).getByTestId("part-stock").textContent).toContain("3 pc");
    // 1734-OB8/C ↔ 1734-OB8: the series letter is dropped on the catalog's side
    const second = within(cellOf(output)).getByTestId("cabinet-part");
    expect(second.getAttribute("data-part")).toBe(bare);
    expect(within(second).getByTestId("part-stock").textContent).toContain("1 pc");
    // a catalog no part carries, and a module without one
    expect(within(cellOf(controller)).getByTestId("cabinet-no-part").textContent).toBe(
      "No part with this number",
    );
    expect(within(cellOf(ethernet)).getByTestId("cabinet-no-catalog").textContent).toBe(
      "No catalog number",
    );
  });

  it("the series letter on the part's side matches too", async () => {
    const rig = await createRig(8132, "technician");
    const p = await plant(rig);
    const part = await addPart(rig, p, {
      code: "P-0001",
      name: "Input card",
      mpn: "1734-IB8/C",
      qty: 2,
    });
    setReply({ status: 200, body: snapshot({ cabinet: cabinet(MODULES) }) });
    const rows = await cabinetRows(rig, p.machine);
    expect(
      within(cellOf(rows[1] as HTMLElement))
        .getByTestId("cabinet-part")
        .getAttribute("data-part"),
    ).toBe(part);
  });

  it("an org-wide part counts, with the stock of this site; a part of another site and a merged one do not", async () => {
    const rig = await createRig(8133, {
      role: "technician",
      siteRoles: { [SITE_1]: "technician", [SITE_2]: "technician" },
      systemWrites: true,
    });
    const p = await plant(rig);
    const orgWide = await addPart(rig, p, {
      code: "P-0010",
      name: "Org-wide input card",
      mpn: "1734-IB8",
      site: null,
      qty: 4,
    });
    await addPart(rig, p, {
      code: "P-0011",
      name: "Other site's card",
      mpn: "1734-OB8",
      site: SITE_2,
    });
    // a duplicate merged away: its number no longer finds anything
    const merged = await addPart(rig, p, {
      code: "P-0012",
      name: "Old duplicate",
      mpn: "1769-L33ER",
    });
    await seed(rig, [
      rig.stand.system.op("part", merged, "update", { merged_into_id: orgWide }),
      rig.stand.system.op("part", merged, "delete", { deleted_at: rig.clock.now() }),
    ]);
    setReply({ status: 200, body: snapshot({ cabinet: cabinet(MODULES) }) });
    const [controller, input, output] = (await cabinetRows(rig, p.machine)) as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    const hit = within(cellOf(input)).getByTestId("cabinet-part");
    expect(hit.getAttribute("data-part")).toBe(orgWide);
    expect(within(hit).getByTestId("part-stock").textContent).toContain("4 pc");
    expect(within(cellOf(output)).getByTestId("cabinet-no-part")).toBeTruthy();
    expect(within(cellOf(controller)).getByTestId("cabinet-no-part")).toBeTruthy();
  });

  it("several parts with the number: the first by code, and how many more", async () => {
    const rig = await createRig(8134, "technician");
    const p = await plant(rig);
    const first = await addPart(rig, p, {
      code: "P-0002",
      name: "Card B",
      mpn: "1734-IB8",
      qty: 1,
    });
    await addPart(rig, p, { code: "P-0007", name: "Card C", mpn: "1734-IB8" });
    await addPart(rig, p, { code: "P-0009", name: "Card D", mpn: "1734-ib8" });
    setReply({ status: 200, body: snapshot({ cabinet: cabinet(MODULES) }) });
    const rows = await cabinetRows(rig, p.machine);
    const cell = cellOf(rows[1] as HTMLElement);
    expect(within(cell).getByTestId("cabinet-part").getAttribute("data-part")).toBe(first);
    expect(within(cell).getByTestId("cabinet-part-more").textContent).toBe("+2");
  });

  it("reads the stock lamp: below the minimum is red", async () => {
    const rig = await createRig(8135, "technician");
    const p = await plant(rig);
    const { system } = rig.stand;
    const id = system.newId();
    await seed(rig, [
      system.op("part", id, "create", {
        site_id: SITE_1,
        code: "P-0001",
        name: "Input card",
        unit: "pc",
        manufacturer_part_no: "1734-IB8",
        min_qty: 5,
      }),
    ]);
    await seed(rig, [
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: id,
        storeroom_id: p.room,
        delta: 2,
        reason: "receipt",
      }),
    ]);
    setReply({ status: 200, body: snapshot({ cabinet: cabinet(MODULES) }) });
    const rows = await cabinetRows(rig, p.machine);
    expect(
      within(cellOf(rows[1] as HTMLElement))
        .getByTestId("part-stock")
        .getAttribute("data-level"),
    ).toBe("stop");
  });

  it("with the Parts module off the column is not there", async () => {
    const rig = await createRig(8136, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const org = [...rig.authority.store.scan("org")][0];
    await seed(rig, [
      rig.stand.system.op("org", org?.entity_id ?? "", "update", {
        settings: { modules: { parts: false } },
      }),
    ]);
    setReply({ status: 200, body: snapshot({ cabinet: cabinet(MODULES) }) });
    await open(rig, p.machine);
    const b = await block();
    const table = within(b).getByTestId("cabinet-table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Name", "Catalog", "Rev", "Slot", "Role"]);
    expect(within(b).queryByTestId("cabinet-stock")).toBeNull();
  });
});

describe("in Spanish (contracts §181.1)", { timeout: 60_000 }, () => {
  it("the block, the statuses, the known rows, the cabinet and the lookup speak the reader's language; the device's own words stay", async () => {
    await activateLocale("es");
    const rig = await createRig(8141, "technician");
    const p = await plant(rig);
    await addPart(rig, p, { code: "P-0001", name: "Tarjeta", mpn: "1734-IB8", qty: 3 });
    setReply({
      status: 200,
      body: snapshot({
        rows: [
          row("program", "saved", { at: Date.now() - 2 * DAY, detail: "program.L5X, 1.2 MB" }),
          row("hmi", "stale"),
          row("drive", "missing"),
          row("identity", "unknown"),
          row("sensors", "saved", { label: "Sensor map" }),
        ],
        cabinet: cabinet(MODULES, { more: 2 }),
      }),
    });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByRole("heading").textContent).toBe("Preparación para la recuperación");
    expect(within(b).getByTestId("readiness-from").textContent).toBe(
      "Desde el dispositivo LineKeeper Press 4 panel · hace 5 minutos",
    );
    const rows = within(b).getAllByTestId("readiness-row");
    expect(rows.map((r) => within(r).getByTestId("readiness-status").textContent)).toEqual([
      "Guardado",
      "Desactualizado",
      "Falta",
      "Desconocido",
      "Guardado",
    ]);
    expect(rows[0]?.textContent).toContain("Programa del PLC");
    expect(rows[0]?.textContent).toContain("anteayer");
    expect(rows[0]?.textContent).toContain("program.L5X, 1.2 MB");
    expect(rows[1]?.textContent).toContain("Proyecto de la HMI");
    expect(rows[2]?.textContent).toContain("Sin fecha");
    expect(rows[4]?.textContent).toContain("Sensor map");
    expect(within(b).getByText("Gabinete de control", { selector: "summary" })).toBeTruthy();
    expect(within(b).getByTestId("cabinet-summary").textContent).toBe(
      "Controlador 1769-L33ER rev 33.011 · 2 E/S · 1 módulo de comunicación",
    );
    expect(
      within(within(b).getByTestId("cabinet-table"))
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Nombre", "Catálogo", "Rev", "Ranura", "Rol", "¿En existencia?"]);
    const cells = within(b).getAllByTestId("cabinet-stock");
    expect(within(cells[0] as HTMLElement).getByTestId("cabinet-no-part").textContent).toBe(
      "Ningún repuesto con este número",
    );
    expect(within(cells[1] as HTMLElement).getByTestId("cabinet-part").textContent).toContain(
      "P-0001",
    );
    expect(within(cells[3] as HTMLElement).getByTestId("cabinet-no-catalog").textContent).toBe(
      "Sin número de catálogo",
    );
    expect(within(b).getByTestId("cabinet-more").textContent).toBe(
      "+2 módulos más en el dispositivo",
    );
    expect(within(b).getByTestId("cabinet-note").textContent).toBe(
      "Rev es lo que el programa espera, leído del archivo del programa, no de los módulos.",
    );
  });
});
