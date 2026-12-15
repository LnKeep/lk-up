// Contracts §189.3 on the machine's page: «On the drawing» in the Bill of materials — the part
// numbers the machine's LineKeeper device read from the drawing, one row each with its state
// (already on this machine / in the catalog / not in the catalog), and for a manager the buttons
// that write the person's own records. The snapshot is the server's, read online by those who read
// like a technician; the page draws nothing offline, on a refusal, from an older server, for an
// operator or without a drawing. A scripted `fetch` stands for `GET /api/assets/:id/device` and the
// hide route; the parts are in the replica.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };
const MIN = 60_000;

const ROUTES = (
  <Routes>
    <Route path="/assets/:id" element={<AssetDetailPage />} />
  </Routes>
);

type Json = Record<string, unknown>;
type Reply = { status: number; body?: unknown } | "throw";

const server = vi.hoisted(() => ({
  reply: null as unknown,
  calls: [] as string[],
  posts: [] as Json[],
  hidden: [] as string[],
  postStatus: 200,
}));

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
}

beforeEach(async () => {
  await activateLocale("en");
  server.calls = [];
  server.posts = [];
  server.hidden = [];
  server.postStatus = 200;
  server.reply = { status: 200, body: { device: null, readiness: null, map: null } };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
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
    if (/\/api\/assets\/[^/]+\/drawing-parts\/hidden$/.test(url)) {
      const body = JSON.parse(String(init?.body)) as Json;
      server.posts.push(body);
      if (server.postStatus !== 200) return new Response("{}", { status: server.postStatus });
      const key = String(body.catalog).trim().toUpperCase();
      server.hidden = body.hidden
        ? [...server.hidden.filter((k) => k !== key), key]
        : server.hidden.filter((k) => k !== key);
      return new Response(JSON.stringify({ hidden: server.hidden }), { status: 200 });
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

async function machine(rig: Rig): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await seed(rig, [
    system.op("asset", id, "create", {
      site_id: SITE_1,
      name: "Packer 4",
      code: "A-0004",
      kind: "machine",
    }),
  ]);
  return id;
}

/** A part of the site with a manufacturer number, optionally fitting the machine. */
async function seedPart(
  rig: Rig,
  code: string,
  number: string,
  fits: string | null,
): Promise<string> {
  const { system } = rig.stand;
  const part = system.newId();
  await seed(rig, [
    system.op("part", part, "create", {
      site_id: SITE_1,
      code,
      name: `Part ${code}`,
      unit: "pc",
      manufacturer_part_no: number,
    }),
  ]);
  if (fits) {
    await seed(rig, [
      system.op("part_compatibility", system.newId(), "create", {
        site_id: SITE_1,
        part_id: part,
        asset_id: fits,
      }),
    ]);
  }
  return part;
}

const item = (catalog: string, over: Json = {}): Json => ({
  catalog,
  for: [{ ref: "TS1", kind: "temperature controller" }],
  more_for: 0,
  sheets: [{ doc: "d1", sheet: 4 }],
  by: "person",
  checked: true,
  uncertain: false,
  ...over,
});

function body(parts: Json[], over: Json = {}): Json {
  return {
    device: { name: "Packer panel", software: "1.38.0", last_seen_at: Date.now() - MIN },
    readiness: null,
    map: null,
    drawing_parts: {
      at: Date.now() - 5 * MIN,
      documents: [{ key: "d1", title: "Main panel", revision: "B", date: "2026-03-01" }],
      parts,
      more: 0,
      without_number: 0,
      hidden: [],
      ...over,
    },
  };
}

const THREE = [
  item("ON-1", { words: "Contactor", maker: "ABB" }),
  item("CAT-2", { uncertain: true, checked: false }),
  item("NEW-3", { words: "Fuse holder" }),
];

async function open(rig: Rig, id: string) {
  render(<rig.App path={`/assets/${id}`}>{ROUTES}</rig.App>);
  await screen.findByTestId("asset", {}, SLOW);
}

const block = () => screen.findByTestId("drawing-parts", {}, SLOW);
const rowOf = (b: HTMLElement, catalog: string) =>
  within(b)
    .getAllByTestId("drawing-part")
    .find((r) => r.getAttribute("data-catalog") === catalog) as HTMLElement;

async function plant(seedNo: number, role: "manager" | "technician" | "operator" | "viewer") {
  const rig = await createRig(seedNo, role);
  const id = await machine(rig);
  await seedPart(rig, "P-0001", "ON-1", id);
  await seedPart(rig, "P-0002", "cat-2", null);
  return { rig, id };
}

describe("On the drawing (contracts §189.3)", { timeout: 60_000 }, () => {
  it("shows the head, a row per number with its state, its trust word and where it stands, and the foot", async () => {
    const { rig, id } = await plant(8301, "manager");
    server.reply = {
      status: 200,
      body: body(THREE, { more: 4, without_number: 2 }),
    };
    await open(rig, id);
    const b = await block();
    expect(within(b).getByRole("heading", { name: "On the drawing" })).toBeTruthy();
    expect(within(b).getByTestId("drawing-parts-from").textContent).toBe(
      "From the drawing “Main panel” rev B (2026-03-01), read by LineKeeper device Packer panel · 5 minutes ago",
    );
    const rows = within(b).getAllByTestId("drawing-part");
    expect(rows.map((r) => r.getAttribute("data-catalog"))).toEqual(["ON-1", "CAT-2", "NEW-3"]);
    expect(rows.map((r) => r.getAttribute("data-state"))).toEqual(["linked", "catalog", "new"]);
    const text = (r: HTMLElement, tid: string) => within(r).getByTestId(tid).textContent;
    expect(text(rowOf(b, "ON-1"), "drawing-part-state")).toBe("In this machine's parts: P-0001");
    expect(text(rowOf(b, "CAT-2"), "drawing-part-state")).toBe("In your catalog: P-0002");
    expect(text(rowOf(b, "NEW-3"), "drawing-part-state")).toBe("Not in your catalog");
    expect(text(rowOf(b, "ON-1"), "drawing-part-where")).toBe(
      "For TS1 (temperature controller) · sheet 4",
    );
    expect(text(rowOf(b, "ON-1"), "drawing-part-trust")).toBe("Checked");
    expect(text(rowOf(b, "CAT-2"), "drawing-part-trust")).toBe("Not checked · Read with doubt");
    expect(rowOf(b, "ON-1").textContent).toContain("ABB");
    expect(rowOf(b, "ON-1").textContent).toContain("Contactor");
    // no button on a number that is already on the machine
    expect(within(rowOf(b, "ON-1")).queryByTestId("drawing-part-link")).toBeNull();
    expect(within(rowOf(b, "ON-1")).queryByTestId("drawing-part-new")).toBeNull();
    expect(
      within(rowOf(b, "CAT-2")).getByRole("button", { name: /Add to this machine/ }),
    ).toBeTruthy();
    expect(
      within(rowOf(b, "NEW-3")).getByRole("button", { name: /Add as a new part/ }),
    ).toBeTruthy();
    expect(within(b).getByTestId("drawing-parts-more").textContent).toBe(
      "+4 more parts on the device",
    );
    expect(within(b).getByTestId("drawing-parts-nonumber").textContent).toBe(
      "2 parts on the drawing have no number and are not listed",
    );
    expect(within(b).getByTestId("drawing-parts-note").textContent).toContain(
      "it is not stock, and nobody has checked that this part is fitted.",
    );
    expect(server.calls).toHaveLength(1);
  });

  it("Add to this machine writes one compatibility row and the row turns into In this machine's parts", async () => {
    const { rig, id } = await plant(8302, "manager");
    server.reply = { status: 200, body: body(THREE) };
    await open(rig, id);
    const b = await block();
    fireEvent.click(within(rowOf(b, "CAT-2")).getByTestId("drawing-part-link"));
    await waitFor(
      () =>
        expect(within(rowOf(b, "CAT-2")).getByTestId("drawing-part-state").textContent).toBe(
          "In this machine's parts: P-0002",
        ),
      SLOW,
    );
    expect(rowOf(b, "CAT-2").getAttribute("data-state")).toBe("linked");
    expect(within(rowOf(b, "CAT-2")).queryByTestId("drawing-part-link")).toBeNull();
  });

  it("Add as a new part makes a part and its row; the row says In this machine's parts, and the part has no stock", async () => {
    const { rig, id } = await plant(8303, "manager");
    server.reply = { status: 200, body: body(THREE) };
    await open(rig, id);
    const b = await block();
    fireEvent.click(within(rowOf(b, "NEW-3")).getByTestId("drawing-part-new"));
    await waitFor(() => expect(rowOf(b, "NEW-3").getAttribute("data-state")).toBe("linked"), SLOW);
    const find = () =>
      [...rig.authority.store.scan("part")].find((p) => p.fields.manufacturer_part_no === "NEW-3");
    await waitFor(() => expect(find()).toBeTruthy(), SLOW);
    expect(find()?.fields.name).toBe("Fuse holder");
    expect(String(find()?.fields.description)).toBe(
      "On the drawing “Main panel” rev B, sheet 4, for TS1. Added from LineKeeper device Packer panel on " +
        `${new Date().toISOString().slice(0, 10)}.`,
    );
    expect([...rig.authority.store.scan("inventory_movement")]).toHaveLength(0);
  });

  it("Add all asks first (links and new parts, no stock) and then writes everything in one push", async () => {
    const { rig, id } = await plant(8304, "manager");
    server.reply = { status: 200, body: body([...THREE, item("NEW-4")]) };
    await open(rig, id);
    const b = await block();
    const all = within(b).getByTestId("drawing-parts-all");
    expect(all.textContent).toBe("Add all (3)");
    fireEvent.click(all);
    const sheet = within(b).getByTestId("drawing-parts-all-sheet");
    expect(sheet.textContent).toContain(
      "1 link to a part you have, 2 new parts. No stock is added.",
    );
    // nothing is written before the person agrees
    expect(await rig.appPending()).toHaveLength(0);
    fireEvent.click(within(sheet).getByTestId("drawing-parts-all-go"));
    await waitFor(() => {
      expect(rows(b)).toEqual(["linked", "linked", "linked", "linked"]);
    }, SLOW);
    expect(within(b).queryByTestId("drawing-parts-all")).toBeNull();
    expect([...rig.authority.store.scan("inventory_movement")]).toHaveLength(0);

    function rows(el: HTMLElement) {
      return within(el)
        .getAllByTestId("drawing-part")
        .map((r) => r.getAttribute("data-state"));
    }
  });

  it("Hide folds a number into Hidden: N, and Show again brings it back", async () => {
    const { rig, id } = await plant(8305, "manager");
    server.reply = { status: 200, body: body(THREE) };
    await open(rig, id);
    const b = await block();
    fireEvent.click(within(rowOf(b, "NEW-3")).getByTestId("drawing-part-hide"));
    await waitFor(() => expect(within(b).getAllByTestId("drawing-part")).toHaveLength(2), SLOW);
    expect(server.posts).toEqual([{ catalog: "NEW-3", hidden: true }]);
    const folded = within(b).getByTestId("drawing-parts-hidden");
    expect(folded.querySelector("summary")?.textContent).toBe("Hidden: 1");
    // a hidden number is not counted by Add all
    expect(within(b).getByTestId("drawing-parts-all").textContent).toBe("Add all (1)");
    fireEvent.click(within(folded).getByTestId("drawing-part-show"));
    await waitFor(() => expect(within(b).getAllByTestId("drawing-part")).toHaveLength(3), SLOW);
    expect(server.posts[1]).toEqual({ catalog: "NEW-3", hidden: false });
    expect(within(b).queryByTestId("drawing-parts-hidden")).toBeNull();
  });

  it("starts with the numbers the server says are hidden", async () => {
    const { rig, id } = await plant(8306, "manager");
    server.reply = { status: 200, body: body(THREE, { hidden: ["NEW-3"] }) };
    await open(rig, id);
    const b = await block();
    expect(within(b).getAllByTestId("drawing-part")).toHaveLength(2);
    expect(
      within(b).getByTestId("drawing-parts-hidden").querySelector("summary")?.textContent,
    ).toBe("Hidden: 1");
  });

  it("says so when a hide is refused, and keeps the row", async () => {
    const { rig, id } = await plant(8307, "manager");
    server.reply = { status: 200, body: body(THREE) };
    server.postStatus = 403;
    await open(rig, id);
    const b = await block();
    fireEvent.click(within(rowOf(b, "NEW-3")).getByTestId("drawing-part-hide"));
    const alert = await within(b).findByRole("alert", {}, SLOW);
    expect(alert.textContent).toBe("Could not hide this number.");
    expect(within(b).getAllByTestId("drawing-part")).toHaveLength(3);
  });

  it("a drawing with no part numbers shows the head and says so; a number past the first document names its doc", async () => {
    const { rig, id } = await plant(8308, "manager");
    server.reply = { status: 200, body: body([]) };
    await open(rig, id);
    const b = await block();
    expect(within(b).getByTestId("drawing-parts-empty").textContent).toBe(
      "No part numbers on this drawing.",
    );
    expect(within(b).queryByTestId("drawing-part")).toBeNull();
    expect(within(b).queryByTestId("drawing-parts-all")).toBeNull();
  });

  it("with two documents the sheet names its document and the head lists both", async () => {
    const { rig, id } = await plant(8309, "manager");
    server.reply = {
      status: 200,
      body: body([item("CAT-2", { sheets: [{ doc: "e", sheet: 7 }] })], {
        documents: [
          { key: "d1", title: "Main panel", revision: "B" },
          { key: "e", title: "Drive cabinet" },
        ],
      }),
    };
    await open(rig, id);
    const b = await block();
    expect(within(b).getByTestId("drawing-parts-from").textContent).toContain(
      "“Main panel” rev B · “Drive cabinet”",
    );
    expect(within(rowOf(b, "CAT-2")).getByTestId("drawing-part-where").textContent).toBe(
      "For TS1 (temperature controller) · sheet 7 (e)",
    );
  });
});

describe("by role (contracts §189.3)", { timeout: 60_000 }, () => {
  for (const [seedNo, role] of [
    [8311, "technician"],
    [8312, "viewer"],
  ] as const) {
    it(`a ${role} reads the block and gets no button`, async () => {
      const { rig, id } = await plant(seedNo, role);
      server.reply = { status: 200, body: body(THREE) };
      await open(rig, id);
      const b = await block();
      expect(within(b).getAllByTestId("drawing-part")).toHaveLength(3);
      expect(within(b).queryByRole("button")).toBeNull();
    });
  }

  it("an operator has no block and asks nothing", async () => {
    const { rig, id } = await plant(8313, "operator");
    server.reply = { status: 200, body: body(THREE) };
    await open(rig, id);
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByTestId("drawing-parts")).toBeNull();
    expect(server.calls).toHaveLength(0);
  });
});

describe("nothing is drawn, and nothing is said (contracts §189.3)", { timeout: 60_000 }, () => {
  async function none(seedNo: number, reply: Reply, online = true) {
    setOnLine(online);
    const { rig, id } = await plant(seedNo, "manager");
    server.reply = reply;
    await open(rig, id);
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByTestId("drawing-parts")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    document.body.innerHTML = "";
  }

  it("without a snapshot, with a drawing-less one and from a server that predates it", async () => {
    await none(8321, { status: 200, body: { device: null, readiness: null, map: null } });
    server.calls = [];
    await none(8322, {
      status: 200,
      body: { ...body([]), drawing_parts: null },
    });
    await none(8323, {
      status: 200,
      body: {
        device: { name: "Packer panel", software: "1.37.0", last_seen_at: Date.now() },
        readiness: null,
        map: null,
      },
    });
    await none(8324, {
      status: 200,
      body: body([], { documents: [] }),
    });
  });

  it("offline, and on a refusal", async () => {
    await none(8325, { status: 200, body: body(THREE) }, false);
    expect(server.calls).toHaveLength(0);
    for (const [n, reply] of [
      [8326, { status: 403, body: {} }],
      [8327, { status: 404, body: {} }],
      [8328, { status: 500 }],
      [8329, "throw"],
    ] as Array<[number, Reply]>) {
      await none(n, reply);
    }
  });
});

describe("in Spanish (contracts §189.3)", { timeout: 60_000 }, () => {
  it("the words speak the reader's language; the device's own words and the printed numbers stay", async () => {
    await activateLocale("es");
    const { rig, id } = await plant(8331, "manager");
    server.reply = { status: 200, body: body(THREE, { more: 4, without_number: 1 }) };
    await open(rig, id);
    const b = await block();
    expect(within(b).getByRole("heading", { name: "En el plano" })).toBeTruthy();
    expect(within(b).getByTestId("drawing-parts-from").textContent).toBe(
      "Del plano “Main panel” rev. B (2026-03-01), leído por el dispositivo LineKeeper Packer panel · hace 5 minutos",
    );
    const text = (c: string, tid: string) => within(rowOf(b, c)).getByTestId(tid).textContent;
    expect(text("ON-1", "drawing-part-state")).toBe("En las piezas de esta máquina: P-0001");
    expect(text("CAT-2", "drawing-part-state")).toBe("En su catálogo: P-0002");
    expect(text("NEW-3", "drawing-part-state")).toBe("No está en su catálogo");
    expect(text("CAT-2", "drawing-part-trust")).toBe("Sin comprobar · Leído con dudas");
    expect(text("ON-1", "drawing-part-where")).toBe("Para TS1 (temperature controller) · hoja 4");
    expect(within(b).getByTestId("drawing-parts-more").textContent).toBe(
      "+4 piezas más en el dispositivo",
    );
    expect(within(b).getByTestId("drawing-parts-nonumber").textContent).toBe(
      "1 pieza del plano no tiene número y no aparece en la lista",
    );
    expect(
      within(rowOf(b, "NEW-3")).getByRole("button", { name: /Añadir como pieza nueva/ }),
    ).toBeTruthy();
    expect(
      within(rowOf(b, "CAT-2")).getByRole("button", { name: /Añadir a esta máquina/ }),
    ).toBeTruthy();
    expect(within(rowOf(b, "NEW-3")).getByTestId("drawing-part-hide").textContent).toBe("Ocultar");
    expect(within(b).getByTestId("drawing-parts-all").textContent).toBe("Añadir todos (2)");
  });
});
