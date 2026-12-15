// The history of a record on the client (contracts §117.14–117.15): which rows a line shows and
// which say only that something changed, the late-sync rule, and the client of the route.

import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncError } from "../sync/transport.ts";
import {
  componentTransitionOf,
  HISTORY_ENTITIES,
  HISTORY_LATE_MS,
  HISTORY_TEXT_MAX,
  HistoryApi,
  type HistoryLine,
  historyFieldRows,
  isLongValue,
  syncedLate,
} from "./history.ts";
import { clearSessionToken, setSessionToken } from "./session.ts";

const ROOT = { entity: "work_order", id: "01WORKORDER000000000000000" };

function line(over: Partial<HistoryLine> & Pick<HistoryLine, "entity" | "kind">): HistoryLine {
  return {
    id: 1,
    at: 1_700_000_000_000,
    received_at: 1_700_000_001_000,
    actor_id: "P1",
    node: "phone",
    entity_id: ROOT.id,
    fields: [],
    reason: null,
    ...over,
  };
}

const f = (field: string, before: unknown, after: unknown) => ({ field, before, after });
const names = (rows: ReturnType<typeof historyFieldRows>) => rows.map((r) => r.field);

describe("historyFieldRows (contracts §117.15)", () => {
  it("drops the plumbing: stamps, the retract pointer, the pair that names the root, a value equal to the root's id", () => {
    const comment = line({
      entity: "comment",
      kind: "append",
      entity_id: "C1",
      fields: [
        f("by", null, "P1"),
        f("at", null, 1),
        f("created_at", null, 1),
        f("updated_at", null, 2),
        f("retracts", null, "C0"),
        f("_extra", null, {}),
        f("entity", null, "work_order"),
        f("entity_id", null, ROOT.id),
        f("body", null, "Seal is worn"),
      ],
    });
    expect(historyFieldRows(comment, ROOT)).toEqual([
      // A comment's body is a long-text field; the component prints it in the heading instead.
      { field: "body", before: null, after: "Seal is worn", changed: true },
    ]);
    const hour = line({
      entity: "labor_entry",
      kind: "append",
      entity_id: "L1",
      fields: [
        f("work_order_id", null, ROOT.id),
        f("person_id", null, "P2"),
        f("minutes", null, 90),
        f("rate_at", null, 40),
      ],
    });
    expect(names(historyFieldRows(hour, ROOT))).toEqual(["person_id", "minutes", "rate_at"]);
  });

  it("shows site_id only on an update", () => {
    const fields = [f("site_id", "S1", "S2"), f("priority", "low", "high")];
    expect(
      names(historyFieldRows(line({ entity: "asset", kind: "update", fields }), ROOT)),
    ).toEqual(["site_id", "priority"]);
    for (const kind of ["create", "append", "retract", "delete", "restore"] as const) {
      expect(names(historyFieldRows(line({ entity: "asset", kind, fields }), ROOT)), kind).toEqual([
        "priority",
      ]);
    }
  });

  it("leaves a work order's own status, hold and close fields to its transition line — and only its own", () => {
    const fields = [
      f("status", "open", "in_progress"),
      f("hold_reason", null, "other"),
      f("hold_reason_def_id", null, "H1"),
      f("closed_at", null, 5),
      f("closed_by", null, "P1"),
      f("priority", "low", "high"),
    ];
    expect(
      names(historyFieldRows(line({ entity: "work_order", kind: "update", fields }), ROOT)),
    ).toEqual(["priority"]);
    // Another work order's update (a linked one on this page) keeps them; so does a request.
    expect(
      names(
        historyFieldRows(
          line({ entity: "work_order", kind: "update", entity_id: "OTHER", fields }),
          ROOT,
        ),
      ),
    ).toHaveLength(6);
    expect(
      names(
        historyFieldRows(line({ entity: "request", kind: "update", fields }), {
          entity: "request",
          id: ROOT.id,
        }),
      ),
    ).toHaveLength(6);
  });

  it("says only «changed» for a long value, a textarea or JSON field, and a text over 60 characters", () => {
    const long = "x".repeat(HISTORY_TEXT_MAX + 1);
    const edge = "x".repeat(HISTORY_TEXT_MAX);
    const rows = historyFieldRows(
      line({
        entity: "work_order",
        kind: "update",
        fields: [
          f("title", edge, "Pump seal"),
          f("title", "Pump seal", long),
          f("description", "a", "b"),
          f("checklist_snapshot", { a: 1 }, { a: 2 }),
          f("cause", { $long: 300 }, { $long: 301 }),
          f("priority", "low", "high"),
          f("estimate_min", 30, 45),
        ],
      }),
      ROOT,
    );
    const flags = rows.map((r) => [r.field, r.changed]);
    expect(flags).toEqual([
      ["title", false], // 60 characters on one side, a short title on the other: shown
      ["title", true], // 61 characters: a wall of text
      ["description", true], // LongText: a textarea
      ["checklist_snapshot", true], // an object: JSON
      ["cause", true], // a length marker on both sides
      ["priority", false],
      ["estimate_min", false],
    ]);
    // Exactly 60 characters on both sides is still shown.
    const sixty = historyFieldRows(
      line({ entity: "work_order", kind: "update", fields: [f("title", edge, edge)] }),
      ROOT,
    );
    expect(sixty[0]?.changed).toBe(false);
  });

  it("knows a length marker", () => {
    expect(isLongValue({ $long: 300 })).toBe(true);
    for (const v of [null, 300, "300", [], { long: 3 }, { $long: "3" }])
      expect(isLongValue(v)).toBe(false);
  });
});

describe("syncedLate", () => {
  it("is true only when the server heard of the change more than ten minutes after it was made", () => {
    const at = 1_700_000_000_000;
    expect(syncedLate({ at, received_at: at })).toBe(false);
    expect(syncedLate({ at, received_at: at + HISTORY_LATE_MS })).toBe(false);
    expect(syncedLate({ at, received_at: at + HISTORY_LATE_MS + 1 })).toBe(true);
    // A phone whose clock runs ahead: received before it was made.
    expect(syncedLate({ at: at + 5000, received_at: at })).toBe(false);
  });
});

describe("the ten records", () => {
  it("are the ones the route serves", () => {
    expect([...HISTORY_ENTITIES]).toEqual([
      "work_order",
      "request",
      "asset",
      "part",
      "pm_schedule",
      "procedure",
      "vendor",
      "purchase_order",
      // contracts §147.6
      "downtime_event",
      // contracts §164.4
      "component_instance",
    ]);
  });
});

describe("componentTransitionOf (contracts §164.4)", () => {
  const unit = (kind: HistoryLine["kind"], fields: HistoryLine["fields"]) =>
    line({ entity: "component_instance", kind, fields });

  it("a status that became at_repair is a unit sent out", () => {
    expect(componentTransitionOf(unit("update", [f("status", "removed", "at_repair")]))).toBe(
      "sent_for_repair",
    );
    expect(componentTransitionOf(unit("update", [f("status", "spare", "at_repair")]))).toBe(
      "sent_for_repair",
    );
  });

  it("a status that became spare from removed or at_repair is a unit back in stock", () => {
    expect(componentTransitionOf(unit("update", [f("status", "at_repair", "spare")]))).toBe(
      "back_in_stock",
    );
    expect(componentTransitionOf(unit("update", [f("status", "removed", "spare")]))).toBe(
      "back_in_stock",
    );
  });

  it("everything else is an ordinary change: an install, a remove, an edit, a create, another record", () => {
    expect(componentTransitionOf(unit("update", [f("status", "spare", "installed")]))).toBeNull();
    expect(componentTransitionOf(unit("update", [f("status", "installed", "removed")]))).toBeNull();
    expect(componentTransitionOf(unit("update", [f("status", "installed", "spare")]))).toBeNull();
    expect(componentTransitionOf(unit("update", [f("note", null, "x")]))).toBeNull();
    expect(componentTransitionOf(unit("create", [f("status", null, "spare")]))).toBeNull();
    expect(
      componentTransitionOf(
        line({ entity: "asset", kind: "update", fields: [f("status", "removed", "at_repair")] }),
      ),
    ).toBeNull();
  });
});

describe("HistoryApi", () => {
  afterEach(() => {
    clearSessionToken();
    vi.restoreAllMocks();
  });

  function reply(status: number, body: unknown) {
    return vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(body === undefined ? null : JSON.stringify(body), { status }),
    );
  }

  it("asks for a page with the session and the cursor, and returns the answer", async () => {
    setSessionToken("tok");
    const answer = {
      entity: "work_order",
      id: ROOT.id,
      lines: [],
      next: null,
      complete: true,
      since: null,
    };
    const fetchFn = reply(200, answer);
    const api = new HistoryApi({ fetch: fetchFn as unknown as typeof fetch });
    expect(await api.page("work_order", ROOT.id)).toEqual(answer);
    expect(await api.page("work_order", ROOT.id, { before: 42, limit: 20 })).toEqual(answer);
    const [first, second] = fetchFn.mock.calls;
    expect(String(first?.[0])).toMatch(new RegExp(`/api/history/work_order/${ROOT.id}$`));
    expect(String(second?.[0])).toMatch(/\?limit=20&before=42$/);
    const headers = first?.[1]?.headers as Record<string, string>;
    expect(headers.authorization ?? headers.Authorization).toBe("Bearer tok");
    expect(first?.[1]?.cache).toBe("no-store");
  });

  it("fails with a SyncError that carries the status and the server's code", async () => {
    const api = (status: number, body?: unknown) =>
      new HistoryApi({ fetch: reply(status, body) as unknown as typeof fetch });
    await expect(
      api(404, { error: "not_found" }).page("work_order", ROOT.id),
    ).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
    await expect(
      api(503, { error: "restoring" }).page("work_order", ROOT.id),
    ).rejects.toBeInstanceOf(SyncError);
    // No JSON body: the code is the status.
    await expect(api(500).page("work_order", ROOT.id)).rejects.toMatchObject({
      status: 500,
      code: "http_500",
    });
  });

  it("lets a lost network reject as it is", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const api = new HistoryApi({ fetch: down as unknown as typeof fetch });
    await expect(api.page("work_order", ROOT.id)).rejects.toBeInstanceOf(TypeError);
  });
});
