// What the machine's device pushed last (contracts §181): the answer as the page reads it, the one
// fetch (a refusal throws, the page then draws nothing) and the cabinet's «In stock?» lookup — a
// catalog number against the parts' manufacturer part numbers by §139.1's rule, then without the
// series letter, among the unmerged parts of the machine's site and the org-wide ones. §181.3:
// what the machine saw at its stops — the answer's `stops` as the page reads them, the ask (`?stops=`
// and `?work_order=`, only record ids) and the hook that asks again while a fresh stop may learn it.

import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchAssetDevice,
  fetchStopContexts,
  parseAssetDevice,
  parseStopContexts,
  partForCatalog,
  STOPS_ASKED_MAX,
  useStopContexts,
  withoutSeries,
} from "./lk-device-asset.ts";
import type { PartRow } from "./parts.tsx";

const SITE = "S1";
const OTHER_SITE = "S2";

function part(id: string, mpn: string | null, over: Partial<PartRow> = {}): PartRow {
  return {
    id,
    site_id: SITE,
    code: id,
    name: `Part ${id}`,
    description: null,
    manufacturer: null,
    manufacturer_part_no: mpn,
    unit: "pc",
    unit_cost: null,
    min_qty: null,
    max_qty: null,
    bin: null,
    category_id: null,
    photo_blob_sha: null,
    ...over,
  };
}

describe("withoutSeries", () => {
  it("drops a trailing slash and one or two letters, after trimming and upper-casing", () => {
    expect(withoutSeries("1734-IB8/C")).toBe("1734-IB8");
    expect(withoutSeries(" 1734-ib8/c ")).toBe("1734-IB8");
    expect(withoutSeries("1756-L71/AB")).toBe("1756-L71");
    expect(withoutSeries("1734-IB8")).toBe("1734-IB8");
    // not a series: three letters, a digit, a slash in the middle
    expect(withoutSeries("X/ABC")).toBe("X/ABC");
    expect(withoutSeries("X/1")).toBe("X/1");
    expect(withoutSeries("A/B-2")).toBe("A/B-2");
  });
});

describe("partForCatalog (contracts §181.1)", () => {
  it("matches the catalog number to a manufacturer part number as §139.1 does: trimmed, any case", () => {
    const parts = [part("P1", "1734-IB8"), part("P2", "1769-L33ER")];
    expect(partForCatalog(parts, "1734-IB8", SITE)?.part.id).toBe("P1");
    expect(partForCatalog(parts, "  1734-ib8 ", SITE)?.part.id).toBe("P1");
    expect(partForCatalog([part("P3", " 1734-ib8\t")], "1734-IB8", SITE)?.part.id).toBe("P3");
    expect(partForCatalog(parts, "1734-IB8", SITE)).toEqual({ part: parts[0], more: 0 });
  });

  it("matches without the series letter, on either side, when the whole number does not", () => {
    expect(partForCatalog([part("P1", "1734-IB8")], "1734-IB8/C", SITE)?.part.id).toBe("P1");
    expect(partForCatalog([part("P1", "1734-IB8/C")], "1734-IB8", SITE)?.part.id).toBe("P1");
    expect(partForCatalog([part("P1", "1734-IB8/A")], "1734-IB8/C", SITE)?.part.id).toBe("P1");
    // the exact number wins over a series sibling
    const both = [part("P1", "1734-IB8"), part("P2", "1734-IB8/C")];
    expect(partForCatalog(both, "1734-IB8/C", SITE)?.part.id).toBe("P2");
    // other numbers do not match by a prefix
    expect(partForCatalog([part("P1", "1734-IB8D")], "1734-IB8", SITE)).toBeNull();
    expect(partForCatalog([part("P1", "1734-IB8")], "1734-IB4", SITE)).toBeNull();
  });

  it("is the site's own parts and the org-wide ones, never another site's, never a merged one", () => {
    const parts = [
      part("P1", "1734-IB8", { site_id: OTHER_SITE }),
      part("P2", "1734-IB8", { merged_into_id: "P9" }),
    ];
    expect(partForCatalog(parts, "1734-IB8", SITE)).toBeNull();
    expect(
      partForCatalog([...parts, part("P3", "1734-IB8", { site_id: null })], "1734-IB8", SITE),
    ).toMatchObject({ part: { id: "P3" }, more: 0 });
    expect(partForCatalog(parts, "1734-IB8", OTHER_SITE)?.part.id).toBe("P1");
  });

  it("takes the first by the parts' order and counts the others", () => {
    const parts = [
      part("B", "1734-IB8", { code: "P-0010" }),
      part("A", "1734-ib8", { code: "P-0002" }),
      part("C", "1734-IB8", { code: null, name: "Zed" }),
    ];
    expect(partForCatalog(parts, "1734-IB8", SITE)).toMatchObject({ part: { id: "A" }, more: 2 });
  });

  it("is nothing for an empty or blank catalog, a part without a number and a lone series mark", () => {
    const parts = [part("P1", null), part("P2", ""), part("P3", "/C")];
    expect(partForCatalog(parts, "", SITE)).toBeNull();
    expect(partForCatalog(parts, "   ", SITE)).toBeNull();
    expect(partForCatalog(parts, "1734-IB8", SITE)).toBeNull();
    expect(partForCatalog(parts, "/C", SITE)?.part.id).toBe("P3");
    expect(partForCatalog([part("P1", "/C")], "/D", SITE)).toBeNull();
  });
});

describe("parseAssetDevice", () => {
  const answer = {
    device: { name: "Press 4 panel", software: "1.37.0", last_seen_at: 1_000 },
    readiness: {
      at: 2_000,
      rows: [
        { key: "program", label: "PLC program", status: "saved", at: 1_500, detail: "kept" },
        { key: "drive", label: "Drive parameters", status: "unknown", detail: "" },
      ],
      cabinet: {
        counts: { controller: 1, io: 1, drive: 0, comm: 0, other: 0 },
        modules: [
          {
            name: "L1",
            catalog: "1769-L33ER",
            revision: "33.11",
            slot: "Slot 0",
            role: "controller",
          },
          { name: "In_0", catalog: "", role: "io" },
        ],
        more: 4,
      },
    },
    map: {
      at: 2_500,
      groups: [
        { group: "Gate 2", state: "finding", signals: 7, finding_code: "no_motion" },
        { group: "Infeed", state: "drift", signals: 0 },
        { group: "Capper", state: "ok", signals: 3 },
      ],
      more: 1,
    },
    drawing_parts: {
      at: 3_000,
      documents: [{ key: "d1", title: "Main panel", revision: "B", date: "2026-03-01" }],
      parts: [
        {
          catalog: "E5CC-QX3A5M-000",
          maker: "Omron",
          words: "Temperature controller",
          for: [{ ref: "TS1", kind: "temperature controller" }, { ref: "TS2" }],
          more_for: 1,
          sheets: [{ doc: "d1", sheet: 4 }],
          by: "person",
          checked: true,
          uncertain: false,
        },
      ],
      more: 2,
      without_number: 3,
      hidden: ["F-20"],
    },
  };

  it("reads what the server answers, as it is", () => {
    expect(parseAssetDevice(answer)).toEqual(answer);
    expect(parseAssetDevice({ device: null, readiness: null, map: null })).toEqual({
      device: null,
      readiness: null,
      map: null,
      drawing_parts: null,
    });
    expect(
      parseAssetDevice({
        ...answer,
        readiness: { at: 2_000, rows: answer.readiness.rows.slice(0, 1) },
      })?.readiness,
    ).toEqual({ at: 2_000, rows: [answer.readiness.rows[0]] });
    // a server that predates the map answers none
    expect(parseAssetDevice({ device: answer.device, readiness: null })).toEqual({
      device: answer.device,
      readiness: null,
      map: null,
      drawing_parts: null,
    });
  });

  it("reads the machine map: a group that is not one is left out, an empty map is a map, no map is none (contracts §181.2)", () => {
    const device = { name: "D" };
    const messy = parseAssetDevice({
      device,
      readiness: null,
      map: {
        at: 9,
        groups: [
          { group: "A", state: "fault", signals: 1 },
          { group: "", state: "ok", signals: 1 },
          { state: "ok", signals: 1 },
          "x",
          { group: "Gate 2", state: "finding", signals: -3, finding_code: "" },
          { group: "Capper", state: "drift", signals: 2, finding_code: "slow" },
        ],
        more: -2,
      },
    });
    expect(messy?.map).toEqual({
      at: 9,
      groups: [
        { group: "Gate 2", state: "finding", signals: 0 },
        { group: "Capper", state: "drift", signals: 2, finding_code: "slow" },
      ],
      more: 0,
    });
    // no mechanism named: still a map
    expect(
      parseAssetDevice({ device, readiness: null, map: { at: 1, groups: [], more: 0 } })?.map,
    ).toEqual({ at: 1, groups: [], more: 0 });
    // not a map: no time, no list, null; and none without a device
    for (const map of [null, "x", {}, { at: 1 }, { groups: [] }, { at: "1", groups: [] }]) {
      expect(
        parseAssetDevice({ device, readiness: null, map })?.map,
        JSON.stringify(map),
      ).toBeNull();
    }
    expect(
      parseAssetDevice({ device: null, readiness: null, map: { at: 1, groups: [], more: 0 } })?.map,
    ).toBeNull();
  });

  it("leaves out what is not a row or a module, and a snapshot without a row is none", () => {
    const messy = parseAssetDevice({
      device: { name: "D" },
      readiness: {
        at: 5,
        rows: [
          { key: "x", label: "X", status: "great" },
          7,
          { key: "ok", label: "Ok", status: "stale" },
        ],
        cabinet: { counts: {}, modules: ["m", { name: "M", role: "motor" }], more: -2 },
      },
    });
    expect(messy).toEqual({
      device: { name: "D", software: null, last_seen_at: null },
      readiness: {
        at: 5,
        rows: [{ key: "ok", label: "Ok", status: "stale", detail: "" }],
        cabinet: {
          counts: { controller: 0, io: 0, drive: 0, comm: 0, other: 0 },
          modules: [{ name: "M", catalog: "", role: "other" }],
          more: 0,
        },
      },
      map: null,
      drawing_parts: null,
    });
    expect(
      parseAssetDevice({ device: { name: "D" }, readiness: { at: 1, rows: [] } })?.readiness,
    ).toBeNull();
  });

  it("reads the drawing's parts: an item that is not one is left out, a drawing-less snapshot has no documents, no snapshot is none, an older server none (contracts §189.2)", () => {
    const device = { name: "D" };
    const messy = parseAssetDevice({
      device,
      readiness: null,
      drawing_parts: {
        at: 9,
        documents: [{ key: "d1", title: "T" }, { key: "", title: "x" }, 4],
        parts: [
          {
            catalog: "A-1",
            for: [{ ref: "X1" }, { ref: "" }, 3],
            sheets: [{ sheet: 2 }, { sheet: "x" }],
            by: "ai",
          },
          { catalog: "" },
          "x",
        ],
        hidden: ["A-1", 7],
      },
    })?.drawing_parts;
    expect(messy).toEqual({
      at: 9,
      documents: [{ key: "d1", title: "T" }],
      parts: [
        {
          catalog: "A-1",
          for: [{ ref: "X1" }],
          more_for: 0,
          sheets: [{ sheet: 2 }],
          by: "ai",
          checked: false,
          uncertain: false,
        },
      ],
      more: 0,
      without_number: 0,
      hidden: ["A-1"],
    });
    const none = { at: 1, documents: [], parts: [], more: 0, without_number: 0, hidden: [] };
    expect(
      parseAssetDevice({ device, readiness: null, drawing_parts: none })?.drawing_parts,
    ).toEqual(none);
    expect(
      parseAssetDevice({ device, readiness: null, drawing_parts: null })?.drawing_parts,
    ).toBeNull();
    expect(
      parseAssetDevice({ device, readiness: null, drawing_parts: { at: 1 } })?.drawing_parts,
    ).toBeNull();
    // no device: nothing of it is read
    expect(
      parseAssetDevice({ device: null, readiness: null, drawing_parts: none })?.drawing_parts,
    ).toBeNull();
  });

  it("is null for anything that is not the server's answer, and no readiness without a device", () => {
    for (const body of [null, "x", 3, [], {}, { error: "not_found" }]) {
      expect(parseAssetDevice(body)).toBeNull();
    }
    expect(
      parseAssetDevice({ device: null, readiness: answer.readiness, map: answer.map }),
    ).toEqual({ device: null, readiness: null, map: null, drawing_parts: null });
  });
});

describe("fetchAssetDevice", () => {
  const ok =
    (body: unknown, status = 200): typeof fetch =>
    async () =>
      new Response(JSON.stringify(body), { status });

  it("asks the machine's route without caching and returns the parsed answer", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const answer = await fetchAssetDevice("A/1", async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ device: null, readiness: null, map: null }));
    });
    expect(answer).toEqual({ device: null, readiness: null, map: null, drawing_parts: null });
    expect(seen[0]?.url).toMatch(/\/api\/assets\/A%2F1\/device$/);
    expect(seen[0]?.init?.cache).toBe("no-store");
  });

  it("throws on a refusal and on a body that is not an answer", async () => {
    await expect(fetchAssetDevice("A", ok({ error: "forbidden" }, 403))).rejects.toThrow("403");
    await expect(fetchAssetDevice("A", ok({ error: "not_found" }, 404))).rejects.toThrow("404");
    await expect(fetchAssetDevice("A", ok({ nope: 1 }))).rejects.toThrow();
  });
});

const S1 = "01K0000000000000000000000A";
const S2 = "01K0000000000000000000000B";
const WO = "01K0000000000000000000000C";

const stopContext = (over: Record<string, unknown> = {}) => ({
  kind: "finding_opened",
  at: 1_700_000_000_000,
  code: "no_motion",
  message: "Nothing moves.",
  upstream: "Cycle start",
  downstream: "Clamp closed",
  candidates: ["Limit switch", "", 7],
  check_first: "The limit switch",
  summary: "between A → B",
  device: "Press panel",
  ...over,
});

describe("parseStopContexts (contracts §181.3)", () => {
  it("reads each stop's context by its id; a part that is not a string is dropped, an optional one left out", () => {
    const out = parseStopContexts({
      device: null,
      stops: {
        [S1]: stopContext(),
        [S2]: stopContext({
          kind: "run_state",
          upstream: "",
          downstream: undefined,
          check_first: null,
          summary: 4,
          candidates: "x",
        }),
      },
    });
    expect(out[S1]).toEqual({
      kind: "finding_opened",
      at: 1_700_000_000_000,
      code: "no_motion",
      message: "Nothing moves.",
      upstream: "Cycle start",
      downstream: "Clamp closed",
      candidates: ["Limit switch"],
      check_first: "The limit switch",
      summary: "between A → B",
      device: "Press panel",
    });
    expect(out[S2]).toEqual({
      kind: "run_state",
      at: 1_700_000_000_000,
      code: "no_motion",
      message: "Nothing moves.",
      candidates: [],
      device: "Press panel",
    });
  });

  it("leaves out a context that is not one, and is empty for an answer with no stops (an older server) or no answer", () => {
    const out = parseStopContexts({
      stops: {
        [S1]: stopContext({ kind: "something_else" }),
        [S2]: stopContext({ message: "" }),
        c: stopContext({ at: "now" }),
        d: stopContext({ device: undefined }),
        e: "text",
        f: null,
        g: stopContext(),
      },
    });
    expect(Object.keys(out)).toEqual(["g"]);
    for (const body of [null, "x", 3, [], {}, { stops: null }, { stops: [] }, { stops: "x" }]) {
      expect(parseStopContexts(body)).toEqual({});
    }
  });
});

describe("fetchStopContexts (contracts §181.3)", () => {
  const seen: string[] = [];
  const reply =
    (body: unknown, status = 200): typeof fetch =>
    async (url) => {
      seen.push(String(url));
      return new Response(JSON.stringify(body), { status });
    };

  it("asks the machine's route for the stops and the work order, only record ids, and returns the parsed contexts", async () => {
    seen.length = 0;
    const out = await fetchStopContexts(
      "A/1",
      { stops: [S1, "not-an-id", S2.toLowerCase(), S2], workOrder: WO },
      reply({ stops: { [S1]: stopContext() } }),
    );
    expect(Object.keys(out)).toEqual([S1]);
    const url = new URL(seen[0] ?? "", "http://localhost");
    expect(url.pathname).toBe("/api/assets/A%2F1/device");
    expect(url.searchParams.get("stops")).toBe(`${S1},${S2}`);
    expect(url.searchParams.get("work_order")).toBe(WO);
  });

  it("asks for at most 50 stops; with nothing to ask there is no request", async () => {
    seen.length = 0;
    const ids = Array.from(
      { length: 60 },
      (_, i) => `01K00000000000000000000${String(i).padStart(3, "0")}`,
    );
    await fetchStopContexts("A", { stops: ids }, reply({ stops: {} }));
    expect(
      new URL(seen[0] ?? "", "http://localhost").searchParams.get("stops")?.split(","),
    ).toHaveLength(STOPS_ASKED_MAX);
    seen.length = 0;
    expect(await fetchStopContexts("A", { stops: ["nope"], workOrder: "x" }, reply({}))).toEqual(
      {},
    );
    expect(await fetchStopContexts("A", {}, reply({}))).toEqual({});
    expect(seen).toEqual([]);
  });

  it("throws on a refusal", async () => {
    await expect(
      fetchStopContexts("A", { stops: [S1] }, reply({ error: "forbidden" }, 403)),
    ).rejects.toThrow("403");
  });
});

describe("useStopContexts (contracts §181.3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const scripted = () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      calls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response(
        JSON.stringify({ stops: calls.length < 2 ? {} : { [S1]: stopContext() } }),
        { status: 200 },
      );
    });
    return calls;
  };

  it("asks once and answers by stop id; empty while it is read and for an ask of nothing", async () => {
    const calls = scripted();
    const { result } = renderHook(() => useStopContexts("A", { stops: [S1] }));
    expect(result.current).toEqual({});
    await waitFor(() => expect(calls).toHaveLength(1));
    const again = renderHook(() => useStopContexts("B", { stops: [] }));
    expect(again.result.current).toEqual({});
    expect(calls).toHaveLength(1);
  });

  it("asks again at the interval it is given, and learns a finding that opened since", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = scripted();
    const { result } = renderHook(() => useStopContexts("A", { stops: [S1] }, true, 60_000));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(result.current).toEqual({});
    await vi.advanceTimersByTimeAsync(60_000);
    await waitFor(() => expect(calls).toHaveLength(2));
    await waitFor(() => expect(result.current[S1]?.message).toBe("Nothing moves."));
  });

  it("does not ask when it is not enabled", async () => {
    const calls = scripted();
    const { result } = renderHook(() => useStopContexts("A", { stops: [S1] }, false, 1000));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(0);
    expect(result.current).toEqual({});
  });
});
