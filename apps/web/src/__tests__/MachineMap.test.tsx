// Contracts §181.2 on the machine's page: «Machine map» — a chip per mechanism the machine's
// LineKeeper device named, with a lamp and a word — and the sheet a tap opens, «Records that mention
// <name>»: the machine's open work orders and requests, sub-assets, documents and parts whose text
// says the name, with the line that tells it is a match by name. The map is the server's, read
// online by those who read like a technician; the page draws nothing offline, on a refusal, for an
// operator, when the machine has no device or the device has sent no map. A scripted `fetch` stands
// for the server's `GET /api/assets/:id/device`; the records are in the replica.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };
const MIN = 60_000;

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
  setReply({ status: 200, body: { device: null, readiness: null, map: null } });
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
  gearbox: string;
}

/** A machine of site 1 and a sub-assembly under it called «Gate 2 gearbox». */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const p = { machine: system.newId(), gearbox: system.newId() };
  await seed(rig, [
    system.op("asset", p.machine, "create", {
      site_id: SITE_1,
      name: "Packer 4",
      code: "A-0004",
      kind: "machine",
    }),
  ]);
  await seed(rig, [
    system.op("asset", p.gearbox, "create", {
      site_id: SITE_1,
      name: "Gate 2 gearbox",
      kind: "sub_assembly",
      parent_id: p.machine,
    }),
  ]);
  return p;
}

async function seedRequest(rig: Rig, fields: Json): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await seed(rig, [
    system.op("request", id, "create", {
      site_id: SITE_1,
      status: "new",
      reporter_id: null,
      description: null,
      ...fields,
    }),
  ]);
  return id;
}

async function seedDocument(rig: Rig, title: string, assetId: string): Promise<string> {
  const { system } = rig.stand;
  const doc = system.newId();
  await seed(rig, [
    system.op("document", doc, "create", {
      site_id: SITE_1,
      title,
      kind: "manual",
      access_class: "general",
    }),
  ]);
  await seed(rig, [
    system.op("document_link", system.newId(), "create", {
      site_id: SITE_1,
      document_id: doc,
      entity: "asset",
      entity_id: assetId,
    }),
  ]);
  return doc;
}

async function seedPart(rig: Rig, name: string, code: string, assetId: string): Promise<string> {
  const { system } = rig.stand;
  const part = system.newId();
  await seed(rig, [system.op("part", part, "create", { site_id: SITE_1, code, name, unit: "pc" })]);
  await seed(rig, [
    system.op("part_compatibility", system.newId(), "create", {
      site_id: SITE_1,
      part_id: part,
      asset_id: assetId,
      qty: 2,
    }),
  ]);
  return part;
}

const group = (name: string, state = "ok", over: Json = {}): Json => ({
  group: name,
  state,
  signals: 4,
  ...over,
});

const GROUPS: Json[] = [
  group("Gate 2", "finding", { signals: 7, finding_code: "no_motion" }),
  group("Infeed", "drift"),
  group("Capper"),
];

function mapBody(groups: Json[] = GROUPS, over: Json = {}, at = Date.now() - 5 * MIN): Json {
  return {
    device: { name: "Packer panel", software: "1.38.0", last_seen_at: Date.now() - MIN },
    readiness: null,
    map: { at, groups, more: 0, ...over },
  };
}

async function open(rig: Rig, machine: string) {
  render(<rig.App path={`/assets/${machine}`}>{ROUTES}</rig.App>);
  await screen.findByTestId("asset", {}, SLOW);
}

async function block() {
  return screen.findByTestId("machine-map", {}, SLOW);
}

const chips = (b: HTMLElement) => within(b).getAllByTestId("map-chip");
const chipOf = (b: HTMLElement, name: string) =>
  chips(b).find((c) => c.getAttribute("data-group") === name) as HTMLElement;

describe("Machine map on the machine's page (contracts §181.2)", { timeout: 60_000 }, () => {
  it("shows a chip per mechanism in the device's order, each with a lamp and a word; Nothing flagged is neutral, never green", async () => {
    const rig = await createRig(8201, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: mapBody(GROUPS, { more: 3 }) });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByRole("heading", { name: "Machine map" })).toBeTruthy();
    expect(within(b).getByTestId("map-from").textContent).toBe(
      "From LineKeeper device Packer panel · 5 minutes ago",
    );
    const all = chips(b);
    expect(all.map((c) => c.getAttribute("data-group"))).toEqual(["Gate 2", "Infeed", "Capper"]);
    expect(all.map((c) => c.getAttribute("data-state"))).toEqual(["finding", "drift", "ok"]);
    expect(all.map((c) => within(c).getByTestId("map-chip-word").textContent)).toEqual([
      "Finding",
      "Slower than before",
      "Nothing flagged",
    ]);
    const lamp = (c: HTMLElement) => c.querySelector(".ui-lamp");
    expect(lamp(all[0] as HTMLElement)?.getAttribute("data-state")).toBe("stop");
    expect(lamp(all[0] as HTMLElement)?.getAttribute("data-lit")).toBe("true");
    expect(lamp(all[1] as HTMLElement)?.getAttribute("data-state")).toBe("warn");
    expect(lamp(all[1] as HTMLElement)?.getAttribute("data-lit")).toBe("true");
    // nothing flagged: a hollow lamp, not a lit green one
    expect(lamp(all[2] as HTMLElement)?.getAttribute("data-lit")).toBe("false");
    expect(within(b).getByTestId("map-more").textContent).toBe("+3 more on the device");
    expect(within(b).getByTestId("map-note").textContent).toContain("not the same as healthy");
    expect(within(b).queryByTestId("map-sheet")).toBeNull();
    expect(server.calls).toHaveLength(1);
  });

  it("without a group that is Nothing flagged there is no such note, and no «more» line when none is left out", async () => {
    const rig = await createRig(8202, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: mapBody([group("Gate 2", "finding")]) });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).queryByTestId("map-note")).toBeNull();
    expect(within(b).queryByTestId("map-more")).toBeNull();
  });

  it("a device with no named mechanism says so and draws no chip", async () => {
    const rig = await createRig(8203, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: mapBody([]) });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByTestId("map-empty").textContent).toBe(
      "The device has no named mechanisms yet.",
    );
    expect(within(b).queryByTestId("map-chip")).toBeNull();
  });

  it("is placed after the Downtime block", async () => {
    const rig = await createRig(8204, "manager");
    const p = await plant(rig);
    setReply({ status: 200, body: mapBody() });
    await open(rig, p.machine);
    const b = await block();
    const page = screen.getByTestId("asset");
    const sections = [...page.querySelectorAll("section")];
    const titles = sections.map((s) => s.querySelector("h2")?.textContent ?? "");
    const at = sections.indexOf(b as HTMLElement);
    expect(titles.indexOf("Downtime")).toBeGreaterThanOrEqual(0);
    expect(titles.indexOf("Downtime")).toBeLessThan(at);
  });

  it("the readiness block and the map share one request", async () => {
    const rig = await createRig(8205, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: {
        ...mapBody(),
        readiness: {
          at: Date.now() - MIN,
          rows: [{ key: "program", label: "PLC program", status: "saved", detail: "" }],
        },
      },
    });
    await open(rig, p.machine);
    await block();
    expect(await screen.findByTestId("device-readiness", {}, SLOW)).toBeTruthy();
    expect(server.calls).toHaveLength(1);
  });

  it("is read by a viewer and a manager too", async () => {
    for (const [seedNo, role] of [
      [8206, "viewer"],
      [8207, "manager"],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const p = await plant(rig);
      setReply({ status: 200, body: mapBody() });
      await open(rig, p.machine);
      expect(await block()).toBeTruthy();
      document.body.innerHTML = "";
      server.calls = [];
    }
  });
});

describe("the sheet: records that mention a mechanism (contracts §181.2)", {
  timeout: 60_000,
}, () => {
  it("a tap lists the machine's open work orders and requests, sub-assets, documents and parts whose text says the name, and says it is a match by name", async () => {
    const rig = await createRig(8211, "technician");
    const p = await plant(rig);
    const byTitle = await seedWorkOrder(rig, {
      title: "Gate 2 sensor loose",
      asset_id: p.machine,
    });
    const byDescription = await seedWorkOrder(rig, {
      title: "Weekly check",
      description: "Re-tighten the bracket of GATE  2.",
      asset_id: p.machine,
    });
    const underneath = await seedWorkOrder(rig, {
      title: "Gate 2 belt",
      asset_id: p.gearbox,
      status: "in_progress",
    });
    const done = await seedWorkOrder(rig, {
      title: "Gate 2 old repair",
      asset_id: p.machine,
      status: "done",
    });
    const other = await seedWorkOrder(rig, { title: "Gate 3 sensor", asset_id: p.machine });
    const request = await seedRequest(rig, {
      title: "Gate 2 keeps jamming",
      asset_id: p.machine,
    });
    const rejected = await seedRequest(rig, {
      title: "Gate 2 rejected one",
      asset_id: p.machine,
    });
    await seed(rig, [
      rig.stand.system.op("request", rejected, "update", {
        status: "rejected",
        reject_reason: "duplicate",
      }),
    ]);
    const doc = await seedDocument(rig, "Gate 2 wiring diagram", p.machine);
    const elsewhere = await seedDocument(rig, "Gate 3 wiring diagram", p.machine);
    const part = await seedPart(rig, "Gate 2 proximity sensor", "P-0042", p.machine);
    const otherPart = await seedPart(rig, "Gate 3 proximity sensor", "P-0043", p.machine);

    setReply({ status: 200, body: mapBody() });
    await open(rig, p.machine);
    const b = await block();
    fireEvent.click(chipOf(b, "Gate 2"));
    const sheet = await within(b).findByTestId("map-sheet", {}, SLOW);
    expect(
      within(sheet).getByRole("heading", { name: "Records that mention Gate 2" }),
    ).toBeTruthy();
    expect(within(sheet).getByTestId("map-sheet-code").textContent).toBe("Finding code: no_motion");
    expect(within(sheet).getByTestId("map-sheet-match").textContent).toBe(
      "Matched by name: records that mention “Gate 2”. Records that call it something else are not listed.",
    );
    const hrefs = (testId: string) =>
      within(within(sheet).getByTestId(testId))
        .getAllByRole("link")
        .map((a) => a.getAttribute("href"));
    expect((hrefs("map-list-work-orders") as string[]).sort()).toEqual(
      [
        `/work-orders/${byTitle}`,
        `/work-orders/${byDescription}`,
        `/work-orders/${underneath}`,
      ].sort(),
    );
    expect(sheet.innerHTML).not.toContain(done);
    expect(sheet.innerHTML).not.toContain(other);
    expect(hrefs("map-list-requests")).toEqual([`/requests/${request}`]);
    expect(sheet.innerHTML).not.toContain(rejected);
    expect(hrefs("map-list-documents")).toEqual([`/documents/${doc}`]);
    expect(sheet.innerHTML).not.toContain(elsewhere);
    expect(hrefs("map-list-parts")).toEqual([`/parts/${part}`]);
    expect(sheet.innerHTML).not.toContain(otherPart);
    expect(hrefs("map-list-assets")).toEqual([`/assets/${p.gearbox}`]);
    // the rows say which record: its title, and a work order or request its status
    const orders = within(within(sheet).getByTestId("map-list-work-orders"));
    expect(orders.getByText("Gate 2 sensor loose")).toBeTruthy();
    expect(orders.getAllByText("Open").length).toBeGreaterThan(0);
    expect(
      within(within(sheet).getByTestId("map-list-requests")).getByText("Gate 2 keeps jamming"),
    ).toBeTruthy();
    expect(within(sheet).queryByTestId("map-sheet-none")).toBeNull();
    // the chip says it is open
    expect(chipOf(b, "Gate 2").getAttribute("aria-expanded")).toBe("true");
  });

  it("a second tap on the chip, or Close, closes the sheet; another chip opens its own", async () => {
    const rig = await createRig(8212, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: mapBody() });
    await open(rig, p.machine);
    const b = await block();
    fireEvent.click(chipOf(b, "Infeed"));
    expect((await within(b).findByTestId("map-sheet", {}, SLOW)).getAttribute("data-group")).toBe(
      "Infeed",
    );
    // a mechanism that is not in finding has no code line
    expect(within(b).queryByTestId("map-sheet-code")).toBeNull();
    fireEvent.click(chipOf(b, "Capper"));
    await waitFor(() =>
      expect(within(b).getByTestId("map-sheet").getAttribute("data-group")).toBe("Capper"),
    );
    expect(within(b).getAllByTestId("map-sheet")).toHaveLength(1);
    fireEvent.click(chipOf(b, "Capper"));
    expect(within(b).queryByTestId("map-sheet")).toBeNull();
    fireEvent.click(chipOf(b, "Gate 2"));
    fireEvent.click(await within(b).findByTestId("map-sheet-close"));
    expect(within(b).queryByTestId("map-sheet")).toBeNull();
    expect(chipOf(b, "Gate 2").getAttribute("aria-expanded")).toBe("false");
  });

  it("when nothing mentions the name it says so and points to the machine's Documents and Parts", async () => {
    const rig = await createRig(8213, "technician");
    const p = await plant(rig);
    await seedWorkOrder(rig, { title: "Gate 3 sensor", asset_id: p.machine });
    setReply({ status: 200, body: mapBody() });
    await open(rig, p.machine);
    const b = await block();
    fireEvent.click(chipOf(b, "Capper"));
    const none = await within(b).findByTestId("map-sheet-none", {}, SLOW);
    expect(within(none).getByText("No record mentions “Capper”.")).toBeTruthy();
    const look = within(none).getByTestId("map-sheet-look");
    expect(look.textContent).toBe("Look through the machine's Documents and Parts.");
    expect(within(look).getByRole("link", { name: "Documents" }).getAttribute("href")).toBe(
      "#asset-documents",
    );
    expect(within(look).getByRole("link", { name: "Parts" }).getAttribute("href")).toBe(
      "#asset-parts",
    );
    // and the targets are on the page
    expect(document.getElementById("asset-documents")).toBeTruthy();
    expect(document.getElementById("asset-parts")).toBeTruthy();
    expect(within(b).queryByTestId("map-list-work-orders")).toBeNull();
  });

  it("with the Parts module off the parts are not listed and only Documents is offered", async () => {
    const rig = await createRig(8214, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    await seedPart(rig, "Capper chuck", "P-0050", p.machine);
    const org = [...rig.authority.store.scan("org")][0];
    await seed(rig, [
      rig.stand.system.op("org", org?.entity_id ?? "", "update", {
        settings: { modules: { parts: false } },
      }),
    ]);
    setReply({ status: 200, body: mapBody() });
    await open(rig, p.machine);
    const b = await block();
    fireEvent.click(chipOf(b, "Capper"));
    const none = await within(b).findByTestId("map-sheet-none", {}, SLOW);
    expect(within(none).getByTestId("map-sheet-look").textContent).toBe(
      "Look through the machine's Documents.",
    );
    expect(within(none).queryByRole("link", { name: "Parts" })).toBeNull();
  });

  it("a name of two characters matches nothing, whatever the records say", async () => {
    const rig = await createRig(8215, "technician");
    const p = await plant(rig);
    await seedWorkOrder(rig, { title: "G2 sensor loose", asset_id: p.machine });
    setReply({ status: 200, body: mapBody([group("G2", "finding")]) });
    await open(rig, p.machine);
    const b = await block();
    fireEvent.click(chipOf(b, "G2"));
    const sheet = await within(b).findByTestId("map-sheet", {}, SLOW);
    expect(within(sheet).getByTestId("map-sheet-none")).toBeTruthy();
    expect(within(sheet).queryByTestId("map-list-work-orders")).toBeNull();
  });

  it("a list is cut at ten with «N more»", async () => {
    const rig = await createRig(8216, "technician");
    const p = await plant(rig);
    for (let i = 1; i <= 12; i++) {
      await seedWorkOrder(rig, { title: `Gate 2 job ${i}`, asset_id: p.machine });
    }
    setReply({ status: 200, body: mapBody() });
    await open(rig, p.machine);
    const b = await block();
    fireEvent.click(chipOf(b, "Gate 2"));
    const list = await within(b).findByTestId("map-list-work-orders", {}, SLOW);
    expect(within(list).getAllByTestId("map-item")).toHaveLength(10);
    expect(within(list).getByTestId("map-list-more").textContent).toBe("2 more");
  });
});

describe("nothing is drawn, and nothing is said (contracts §181.2)", { timeout: 60_000 }, () => {
  async function none(rig: Rig, machine: string) {
    await open(rig, machine);
    await waitFor(() => expect(screen.getByTestId("asset")).toBeTruthy());
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByTestId("machine-map")).toBeNull();
    expect(screen.queryByTestId("map-chip")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  }

  it("without a device, and with a device that has sent no map", async () => {
    const rig = await createRig(8221, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: { device: null, readiness: null, map: null } });
    await none(rig, p.machine);
    expect(server.calls).toHaveLength(1);
    document.body.innerHTML = "";
    const rig2 = await createRig(8222, "technician");
    const p2 = await plant(rig2);
    setReply({
      status: 200,
      body: {
        device: { name: "Packer panel", software: "1.37.0", last_seen_at: Date.now() },
        readiness: null,
        map: null,
      },
    });
    await none(rig2, p2.machine);
  });

  it("from a server that predates the map (the answer has no such key)", async () => {
    const rig = await createRig(8223, "technician");
    const p = await plant(rig);
    setReply({
      status: 200,
      body: {
        device: { name: "Packer panel", software: "1.37.0", last_seen_at: Date.now() },
        readiness: null,
      },
    });
    await none(rig, p.machine);
  });

  it("offline: no request is made", async () => {
    setOnLine(false);
    const rig = await createRig(8224, "technician");
    const p = await plant(rig);
    setReply({ status: 200, body: mapBody() });
    await none(rig, p.machine);
    expect(server.calls).toHaveLength(0);
  });

  it("on a refusal: 403, 404, 426, 500 and a network error", async () => {
    for (const [seedNo, reply] of [
      [8225, { status: 403, body: { error: "forbidden" } }],
      [8226, { status: 404, body: { error: "not_found" } }],
      [8227, { status: 426, body: { error: "upgrade_required" } }],
      [8228, { status: 500 }],
      [8229, "throw"],
    ] as Array<[number, Reply]>) {
      const rig = await createRig(seedNo, "technician");
      const p = await plant(rig);
      setReply(reply);
      await none(rig, p.machine);
      expect(server.calls.length).toBeGreaterThan(0);
      document.body.innerHTML = "";
      server.calls = [];
    }
  });

  it("for an operator, who asks nothing", async () => {
    const rig = await createRig(8230, "operator");
    const p = await plant(rig);
    setReply({ status: 200, body: mapBody() });
    await none(rig, p.machine);
    expect(server.calls).toHaveLength(0);
  });
});

describe("in Spanish (contracts §181.2)", { timeout: 60_000 }, () => {
  it("the block, the words, the sheet and its line speak the reader's language; the device's own words stay", async () => {
    await activateLocale("es");
    const rig = await createRig(8231, "technician");
    const p = await plant(rig);
    await seedWorkOrder(rig, { title: "Gate 2 sensor loose", asset_id: p.machine });
    setReply({ status: 200, body: mapBody(GROUPS, { more: 2 }) });
    await open(rig, p.machine);
    const b = await block();
    expect(within(b).getByRole("heading", { name: "Mapa de la máquina" })).toBeTruthy();
    expect(within(b).getByTestId("map-from").textContent).toBe(
      "Desde el dispositivo LineKeeper Packer panel · hace 5 minutos",
    );
    expect(chips(b).map((c) => within(c).getByTestId("map-chip-word").textContent)).toEqual([
      "Hallazgo",
      "Más lento que antes",
      "Nada señalado",
    ]);
    // the mechanism's name is the mechanic's own word
    expect(chips(b).map((c) => c.getAttribute("data-group"))).toEqual([
      "Gate 2",
      "Infeed",
      "Capper",
    ]);
    expect(within(b).getByTestId("map-more").textContent).toBe("+2 más en el dispositivo");
    fireEvent.click(chipOf(b, "Gate 2"));
    const sheet = await within(b).findByTestId("map-sheet", {}, SLOW);
    expect(
      within(sheet).getByRole("heading", { name: "Registros que mencionan Gate 2" }),
    ).toBeTruthy();
    expect(within(sheet).getByTestId("map-sheet-code").textContent).toBe(
      "Código del hallazgo: no_motion",
    );
    expect(within(sheet).getByTestId("map-sheet-match").textContent).toBe(
      "Coincidencia por nombre: registros que mencionan “Gate 2”. No se listan los registros que lo llaman de otra manera.",
    );
    expect(within(sheet).getByTestId("map-list-work-orders")).toBeTruthy();
    expect(within(sheet).getByText("Órdenes de trabajo abiertas")).toBeTruthy();
  });
});
