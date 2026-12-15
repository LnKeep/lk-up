// The History sheet of a record (contracts §117.13–117.15): the button, every state of the sheet
// (offline, loading, missing, error, empty), lines in words — who, node, when, «synced …» — the
// root's create and edits, a status change, an answer, a comment, an hour, long values, a reason,
// «More», and the note that the history begins late. The route is stubbed with canned answers;
// what the server may show is the server's (history-routes tests).

import { testkit } from "@lkup/sync";
import { PageHeader } from "@lkup/ui";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecordHistoryButton, useRecordHistoryItem } from "../components/RecordHistory.tsx";
import { activateLocale } from "../i18n.ts";
import {
  type HistoryAnswer,
  HistoryApi,
  HistoryApiContext,
  type HistoryLine,
} from "../lib/history.ts";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

const T = Date.UTC(2026, 9, 3, 15, 0, 0);
const MIN = 60_000;

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  vi.restoreAllMocks();
});

let n = 0;
function line(over: Partial<HistoryLine> & Pick<HistoryLine, "entity" | "kind">): HistoryLine {
  n += 1;
  return {
    id: 1000 - n,
    at: T - n * MIN,
    received_at: T - n * MIN + 1000,
    actor_id: "someone-unknown",
    node: "phone",
    entity_id: "W",
    fields: [],
    reason: null,
    ...over,
  };
}

const f = (field: string, before: unknown, after: unknown) => ({ field, before, after });

function answer(over: Partial<HistoryAnswer> = {}): HistoryAnswer {
  return {
    entity: "work_order",
    id: "W",
    lines: [],
    next: null,
    complete: true,
    since: null,
    ...over,
  };
}

/** A route that answers from a queue; the calls it saw are in `calls`. */
function route(...replies: Array<HistoryAnswer | number | "network" | Promise<HistoryAnswer>>) {
  const calls: string[] = [];
  const queue = [...replies];
  const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next === "network") throw new TypeError("fetch failed");
    if (typeof next === "number") {
      return new Response(JSON.stringify({ error: next === 404 ? "not_found" : "boom" }), {
        status: next,
      });
    }
    return new Response(JSON.stringify(await next), { status: 200 });
  });
  return { api: new HistoryApi({ fetch: fetchFn as unknown as typeof fetch }), calls, fetchFn };
}

async function openSheet(rig: Rig, api: HistoryApi, id: string, entity = "work_order") {
  render(
    <rig.App>
      <HistoryApiContext.Provider value={api}>
        <RecordHistoryButton entity={entity} id={id} />
      </HistoryApiContext.Provider>
    </rig.App>,
  );
  fireEvent.click(await screen.findByTestId("record-history"));
  return screen.findByTestId("history-sheet");
}

const stateOf = () => screen.getByTestId("history-state").getAttribute("data-state");
const lines = () => screen.getAllByTestId("history-line");
const whatOf = (el: HTMLElement) => within(el).getByTestId("history-what").textContent ?? "";

describe("the button and the sheet", () => {
  it("is a small History button; it opens the sheet, Close closes it", async () => {
    const rig = await createRig(1);
    const wo = await seedWorkOrder(rig);
    const { api } = route(answer({ id: wo }));
    const sheet = await openSheet(rig, api, wo);
    expect(screen.getByTestId("record-history").textContent).toBe("History");
    expect(within(sheet).getByRole("heading", { name: "History" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("history-close"));
    expect(screen.queryByTestId("history-sheet")).toBeNull();
  });

  it("says «History needs the server» offline and asks nothing", async () => {
    const rig = await createRig(2);
    const wo = await seedWorkOrder(rig);
    vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(false);
    const { api, fetchFn } = route(answer({ id: wo }));
    await openSheet(rig, api, wo);
    expect(stateOf()).toBe("offline");
    expect(screen.getByTestId("history-state").textContent).toBe(
      "History needs the server. Connect and try again.",
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("shows loading while the server answers, then the lines", async () => {
    const rig = await createRig(3);
    const wo = await seedWorkOrder(rig);
    let release: (a: HistoryAnswer) => void = () => undefined;
    const pending = new Promise<HistoryAnswer>((resolve) => {
      release = resolve;
    });
    const { api } = route(pending);
    await openSheet(rig, api, wo);
    expect(stateOf()).toBe("loading");
    expect(screen.getByTestId("history-state").textContent).toBe("Loading history…");
    release(
      answer({ id: wo, lines: [line({ entity: "work_order", kind: "delete", entity_id: wo })] }),
    );
    await screen.findByTestId("history-lines");
    expect(screen.queryByTestId("history-state")).toBeNull();
  });

  it("says the server has no history for this record yet on a 404", async () => {
    const rig = await createRig(4);
    const wo = await seedWorkOrder(rig);
    const missing = route(404);
    await openSheet(rig, missing.api, wo);
    await waitFor(() => expect(stateOf()).toBe("missing"));
    expect(screen.getByTestId("history-state").textContent).toBe(
      "The server has no history for this record yet. Sync and try again.",
    );
  });

  it("an error offers Try again, and the next answer replaces it", async () => {
    const rig = await createRig(5);
    const wo = await seedWorkOrder(rig);
    const { api, calls } = route(500, "network", answer({ id: wo }));
    await openSheet(rig, api, wo);
    await waitFor(() => expect(stateOf()).toBe("error"));
    expect(screen.getByTestId("history-state").textContent).toContain(
      "Could not load the history.",
    );
    fireEvent.click(screen.getByTestId("history-retry"));
    await waitFor(() => expect(calls.length).toBe(2));
    await waitFor(() => expect(stateOf()).toBe("error"));
    fireEvent.click(screen.getByTestId("history-retry"));
    await waitFor(() => expect(stateOf()).toBe("empty"));
    expect(screen.getByTestId("history-state").textContent).toBe("No changes recorded yet.");
  });
});

/** A page that keeps History in its header's «⋯» menu (contracts §182.7). */
function MenuPage({ id, testId }: { id: string; testId?: string }) {
  const history = useRecordHistoryItem("work_order", id, testId);
  return (
    <>
      <PageHeader title="WO-1" menu={history.items} />
      {history.element}
    </>
  );
}

describe("History as a row of the page's menu (contracts §182.7)", () => {
  it("`useRecordHistoryItem` gives the row (`record-history`) and the sheet it opens", async () => {
    const rig = await createRig(6);
    const wo = await seedWorkOrder(rig);
    const { api } = route(answer({ id: wo }));
    render(
      <rig.App>
        <HistoryApiContext.Provider value={api}>
          <MenuPage id={wo} />
        </HistoryApiContext.Provider>
      </rig.App>,
    );
    expect(screen.queryByTestId("history-sheet")).toBeNull();
    fireEvent.click(await screen.findByTestId("page-menu"));
    const row = screen.getByTestId("record-history");
    expect(row.textContent).toBe("History");
    fireEvent.click(row);
    expect(screen.queryByRole("menu")).toBeNull();
    const sheet = await screen.findByTestId("history-sheet");
    expect(within(sheet).getByRole("heading", { name: "History" })).toBeTruthy();
    await waitFor(() => expect(stateOf()).toBe("empty"));
    fireEvent.click(screen.getByTestId("history-close"));
    expect(screen.queryByTestId("history-sheet")).toBeNull();
  });

  it("the row keeps a test id of the page's choosing", async () => {
    const rig = await createRig(7);
    const wo = await seedWorkOrder(rig);
    const { api } = route(answer({ id: wo }));
    render(
      <rig.App>
        <HistoryApiContext.Provider value={api}>
          <MenuPage id={wo} testId="downtime-history" />
        </HistoryApiContext.Provider>
      </rig.App>,
    );
    fireEvent.click(await screen.findByTestId("page-menu"));
    expect(screen.getByTestId("downtime-history").textContent).toBe("History");
    expect(screen.queryByTestId("record-history")).toBeNull();
  });
});

describe("a line in words (contracts §117.15)", () => {
  it("the create, the edits, a status change, an answer, a comment and an hour — newest first", async () => {
    const rig = await createRig(6);
    const wo = await seedWorkOrder(rig, {
      checklist_snapshot: {
        version: 1,
        items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }],
      },
    });
    const me = rig.person.actor_id;
    const reply = answer({
      id: wo,
      lines: [
        line({
          entity: "work_order",
          kind: "update",
          entity_id: wo,
          actor_id: me,
          fields: [f("priority", "medium", "high"), f("status", "open", "in_progress")],
        }),
        line({
          entity: "comment",
          kind: "append",
          entity_id: "C1",
          node: "browser",
          fields: [
            f("entity", null, "work_order"),
            f("entity_id", null, wo),
            f("body", null, "Seal is worn"),
          ],
        }),
        line({
          entity: "checklist_result",
          kind: "append",
          entity_id: "R1",
          fields: [f("work_order_id", null, wo), f("item_id", null, "g"), f("pass", null, false)],
        }),
        line({
          entity: "wo_status_transition",
          kind: "append",
          entity_id: "T1",
          fields: [
            f("work_order_id", null, wo),
            f("from_status", null, "open"),
            f("to_status", null, "in_progress"),
          ],
        }),
        line({
          entity: "wo_status_transition",
          kind: "append",
          entity_id: "T2",
          fields: [
            f("work_order_id", null, wo),
            f("from_status", null, "in_progress"),
            f("to_status", null, "on_hold"),
            f("reason", null, "waiting_parts"),
          ],
        }),
        line({
          entity: "labor_entry",
          kind: "append",
          entity_id: "L1",
          fields: [
            f("work_order_id", null, wo),
            f("minutes", null, 90),
            f("rate_at", null, 40),
            f("worked_on", null, T),
          ],
        }),
        line({
          entity: "work_order",
          kind: "create",
          entity_id: wo,
          actor_id: me,
          node: "server",
          fields: [
            f("site_id", null, "S1"),
            f("title", null, "pump"),
            f("priority", null, "medium"),
            f("description", null, { $long: 400 }),
          ],
        }),
      ],
    });
    await openSheet(rig, route(reply).api, wo);
    await screen.findByTestId("history-lines");
    const all = lines();
    expect(all).toHaveLength(7);

    // The edit: priority as words; the status fields are left to the status line.
    expect(whatOf(all[0] as HTMLElement)).toBe("Priority: Medium → High");
    expect(within(all[0] as HTMLElement).getAllByTestId("history-field")).toHaveLength(1);
    expect(
      within(all[0] as HTMLElement)
        .getByTestId("history-field")
        .getAttribute("data-field"),
    ).toBe("priority");
    // Who: the name from the replica, the node word, the time.
    const who = within(all[0] as HTMLElement).getByTestId("history-who").textContent ?? "";
    expect(who).toContain(`manager ${me.slice(-6)}`);
    expect(who).toContain("Phone");
    expect(who).toContain(formatDateTime(reply.lines[0]?.at, "en"));
    expect(who).not.toContain("synced");

    // A comment by someone the replica does not know: «Someone», the browser, the body.
    expect(whatOf(all[1] as HTMLElement)).toBe("Comment added: Seal is worn");
    expect(within(all[1] as HTMLElement).queryAllByTestId("history-field")).toHaveLength(0);
    const commenter = within(all[1] as HTMLElement).getByTestId("history-who").textContent ?? "";
    expect(commenter).toContain("Someone");
    expect(commenter).toContain("Browser");

    // The answer, named from the work order's checklist.
    expect(whatOf(all[2] as HTMLElement)).toBe("Answer: Guard intact? Fail");
    // The transitions, a hold with its reason in words.
    expect(whatOf(all[3] as HTMLElement)).toBe("Status: Open → In progress");
    expect(whatOf(all[4] as HTMLElement)).toMatch(/^Status: In progress → On hold — Waiting/);
    // An hour: «Time entry added» with its rate for those the server let see it.
    const hour = all[5] as HTMLElement;
    expect(
      within(hour).getByTestId("history-what").querySelector(".history__head")?.textContent,
    ).toBe("Time entry added");
    const hourRows = within(hour)
      .getAllByTestId("history-field")
      .map((r) => r.textContent);
    expect(hourRows).toContain("Minutes: 90");
    expect(hourRows).toContain("Hourly rate at the time: 40");
    // the day is a date, never the number of milliseconds it is stored as
    expect(hourRows.find((r) => r?.startsWith("Day worked: "))).toMatch(
      /^Day worked: [A-Z][a-z]{2} \d{1,2}, \d{4}$/,
    );

    // The root's create: «Created» and what it began with; site_id is not a row; the long text
    // is the label alone (nothing "changed" on a create); no node word for the server.
    const created = all[6] as HTMLElement;
    expect(
      within(created).getByTestId("history-what").querySelector(".history__head")?.textContent,
    ).toBe("Created");
    const createdRows = within(created).getAllByTestId("history-field");
    expect(createdRows.map((r) => r.getAttribute("data-field"))).toEqual([
      "title",
      "priority",
      "description",
    ]);
    expect(createdRows.map((r) => r.textContent)).toEqual([
      "Title: pump",
      "Priority: Medium",
      "Description",
    ]);
    const maker = within(created).getByTestId("history-who").textContent ?? "";
    expect(maker).not.toContain("Server ·");
    expect(maker).not.toContain("server");
  });

  it("says «synced …» for a change that reached the server more than ten minutes after it was made", async () => {
    const rig = await createRig(7);
    const wo = await seedWorkOrder(rig);
    const late = line({
      entity: "work_order",
      kind: "update",
      entity_id: wo,
      at: T,
      received_at: T + 3 * 60 * MIN,
      fields: [f("priority", "high", "low")],
    });
    const prompt = line({
      entity: "work_order",
      kind: "update",
      entity_id: wo,
      at: T,
      received_at: T + 9 * MIN,
      fields: [f("priority", "low", "high")],
    });
    await openSheet(rig, route(answer({ id: wo, lines: [late, prompt] })).api, wo);
    await screen.findByTestId("history-lines");
    const [a, b] = lines();
    const syncedAt = formatDateTime(T + 3 * 60 * MIN, "en");
    expect(within(a as HTMLElement).getByTestId("history-who").textContent).toContain(
      `synced ${syncedAt}`,
    );
    expect(within(b as HTMLElement).getByTestId("history-who").textContent).not.toContain("synced");
  });

  it("shows a long or unnamed value as «… changed», on an update; a reason; delete and restore", async () => {
    const rig = await createRig(8);
    const wo = await seedWorkOrder(rig);
    const reply = answer({
      id: wo,
      lines: [
        line({
          entity: "work_order",
          kind: "restore",
          entity_id: wo,
          fields: [f("title", "a", "b")],
        }),
        line({ entity: "work_order", kind: "delete", entity_id: wo }),
        line({
          entity: "work_order",
          kind: "update",
          entity_id: wo,
          reason: "Customer asked for it",
          fields: [
            f("description", { $long: 300 }, { $long: 302 }),
            f("cause", "short", "x".repeat(80)),
            // A person the replica does not hold cannot be named: the label alone, «changed».
            f("assignee_id", "01UNKNOWNPERSON00000000000", "01OTHERUNKNOWN000000000000"),
          ],
        }),
      ],
    });
    await openSheet(rig, route(reply).api, wo);
    await screen.findByTestId("history-lines");
    const [restored, deleted, edited] = lines() as [HTMLElement, HTMLElement, HTMLElement];
    expect(
      within(restored).getByTestId("history-what").querySelector(".history__head")?.textContent,
    ).toBe("Restored");
    expect(within(restored).getByTestId("history-field").textContent).toBe("Title: a → b");
    expect(whatOf(deleted)).toBe("Deleted");
    expect(within(deleted).queryAllByTestId("history-field")).toHaveLength(0);
    expect(
      within(edited)
        .getAllByTestId("history-field")
        .map((r) => r.textContent),
    ).toEqual(["Description changed", "Cause changed", "Assignee changed"]);
    expect(within(edited).getByTestId("history-reason").textContent).toBe(
      "Reason: Customer asked for it",
    );
  });

  it("names the rows that hang under the record: a retracted hour, a reservation, a link", async () => {
    const rig = await createRig(9);
    const wo = await seedWorkOrder(rig);
    const reply = answer({
      id: wo,
      lines: [
        line({
          entity: "wo_link",
          kind: "append",
          entity_id: "K1",
          fields: [
            f("from_id", null, wo),
            f("to_id", null, "01UNKNOWNWORKORDER00000000"),
            f("kind", null, "related"),
          ],
        }),
        line({
          entity: "part_reservation",
          kind: "create",
          entity_id: "V1",
          fields: [f("work_order_id", null, wo), f("qty", null, 2)],
        }),
        line({
          entity: "labor_entry",
          kind: "retract",
          entity_id: "L2",
          fields: [f("retracts", null, "L1"), f("minutes", 90, 45)],
        }),
        line({ entity: "part_reservation", kind: "delete", entity_id: "V1" }),
      ],
    });
    await openSheet(rig, route(reply).api, wo);
    await screen.findByTestId("history-lines");
    const heads = lines().map(
      (l) => l.querySelector(".history__head")?.textContent ?? "(no heading)",
    );
    expect(heads).toEqual([
      "Link added",
      "Reservation added",
      "Time entry retracted",
      "Reservation deleted",
    ]);
    // The retract shows what the correction changed, without its pointer.
    const retract = lines()[2] as HTMLElement;
    expect(
      within(retract)
        .getAllByTestId("history-field")
        .map((r) => r.textContent),
    ).toEqual(["Minutes: 90 → 45"]);
    // The link shows its other end only (this page is the first); the replica cannot name it.
    expect(
      within(lines()[0] as HTMLElement)
        .getAllByTestId("history-field")
        .map((r) => r.textContent),
    ).toEqual(["To work order", "Kind: related"]);
  });
  it("names a custom field's value by its definition, from the replica", async () => {
    const rig = await createRig(14);
    const { system } = rig.stand;
    const asset = system.newId();
    const def = system.newId();
    const value = system.newId();
    const t = rig.clock.now();
    await testkit.pushAccepted(rig.authority, system, [
      await system.op("asset", asset, "create", { site_id: SITE_1, name: "Press 1" }),
      await system.op("custom_field_def", def, "create", {
        entity: "asset",
        key: "voltage",
        label: "Voltage",
        kind: "select",
        options: ["120 V", "480 V"],
      }),
      await system.op("custom_field_value", value, "create", {
        site_id: SITE_1,
        entity: "asset",
        entity_id: asset,
        def_id: def,
        value: "120 V",
        created_at: t,
        updated_at: t,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const reply = answer({
      entity: "asset",
      id: asset,
      lines: [
        line({
          entity: "custom_field_value",
          kind: "update",
          entity_id: value,
          fields: [f("value", "120 V", "480 V")],
        }),
      ],
    });
    await openSheet(rig, route(reply).api, asset, "asset");
    await screen.findByTestId("history-lines");
    const only = lines()[0] as HTMLElement;
    expect(only.querySelector(".history__head")?.textContent).toBe("Custom field value changed");
    expect(within(only).getByTestId("history-field").textContent).toBe("Voltage: 120 V → 480 V");
  });
});

describe("the rule behind a line (contracts §119.16)", () => {
  const SYSTEM = "00000000000000000000000000";
  const ruleLines = (wo: string) => [
    line({
      entity: "work_order",
      kind: "update",
      entity_id: wo,
      actor_id: SYSTEM,
      node: "server",
      fields: [f("priority", "low", "high")],
      rule: { id: "01K00000000000000000000RK1", name: "Escalate" },
    }),
    line({
      entity: "work_order",
      kind: "update",
      entity_id: wo,
      actor_id: SYSTEM,
      node: "server",
      fields: [f("team_id", null, "T")],
      rule: { id: "01K00000000000000000000RK1", name: null },
    }),
    line({
      entity: "work_order",
      kind: "update",
      entity_id: wo,
      actor_id: SYSTEM,
      node: "server",
      fields: [f("due_at", null, 5)],
      rule: null,
    }),
  ];

  it("reads «Server · rule {name}», «Server · a rule» without the name, and plain «Server» for the server's own", async () => {
    const rig = await createRig(30);
    const wo = await seedWorkOrder(rig);
    await openSheet(rig, route(answer({ id: wo, lines: ruleLines(wo) })).api, wo);
    await screen.findByTestId("history-lines");
    const [named, hidden, plain] = lines() as HTMLElement[] as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(within(named).getByTestId("history-rule").textContent).toBe("Server · rule Escalate");
    expect(within(named).getByTestId("history-who").textContent).toMatch(/^Server · rule Escalate/);
    expect(within(hidden).getByTestId("history-rule").textContent).toBe("Server · a rule");
    expect(within(hidden).getByTestId("history-who").textContent).not.toContain("Escalate");
    expect(within(plain).queryByTestId("history-rule")).toBeNull();
    expect(within(plain).getByTestId("history-who").textContent).toMatch(/^Server/);
    expect(within(plain).getByTestId("history-who").textContent).not.toContain("rule");
  });

  it("in Spanish", async () => {
    await activateLocale("es");
    const rig = await createRig(31);
    const wo = await seedWorkOrder(rig);
    await openSheet(rig, route(answer({ id: wo, lines: ruleLines(wo) })).api, wo);
    await screen.findByTestId("history-lines");
    const [named, hidden] = lines() as HTMLElement[] as [HTMLElement, HTMLElement];
    expect(within(named).getByTestId("history-rule").textContent).toBe("Servidor · regla Escalate");
    expect(within(hidden).getByTestId("history-rule").textContent).toBe("Servidor · una regla");
  });

  it("a server that predates rules sends no rule: the line reads as before", async () => {
    const rig = await createRig(32);
    const wo = await seedWorkOrder(rig);
    const old = line({
      entity: "work_order",
      kind: "update",
      entity_id: wo,
      actor_id: SYSTEM,
      node: "server",
      fields: [f("priority", "low", "high")],
    });
    await openSheet(rig, route(answer({ id: wo, lines: [old] })).api, wo);
    await screen.findByTestId("history-lines");
    expect(within(lines()[0] as HTMLElement).queryByTestId("history-rule")).toBeNull();
  });
});

describe("the device behind a line (contracts §147.6)", () => {
  const SYSTEM = "00000000000000000000000000";
  const LINK = "01K00000000000000000000DV1";
  const stopLines = (stop: string) => [
    // newest first: the person's note, the device's end, the device's create (its name hidden from this reader)
    line({
      entity: "downtime_event",
      kind: "update",
      entity_id: stop,
      actor_id: "someone-unknown",
      node: "phone",
      fields: [f("note", null, "Belt off")],
      device: null,
    }),
    line({
      entity: "downtime_event",
      kind: "update",
      entity_id: stop,
      actor_id: SYSTEM,
      node: "server",
      fields: [f("ended_at", null, T)],
      device: { id: LINK, name: "linekeeper-660d" },
    }),
    line({
      entity: "downtime_event",
      kind: "create",
      entity_id: stop,
      actor_id: SYSTEM,
      node: "server",
      fields: [f("started_at", null, T - 30 * MIN), f("source", null, "device")],
      device: { id: LINK, name: null },
    }),
  ];

  it("reads «Server · LineKeeper device {name}», «Server · a LineKeeper device» without the name; a person's line is a person's", async () => {
    const rig = await createRig(40);
    const stop = "01K00000000000000000000ST1";
    await openSheet(
      rig,
      route(answer({ entity: "downtime_event", id: stop, lines: stopLines(stop) })).api,
      stop,
      "downtime_event",
    );
    await screen.findByTestId("history-lines");
    const [person, named, hidden] = lines() as HTMLElement[] as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(within(named).getByTestId("history-device").textContent).toBe(
      "Server · LineKeeper device linekeeper-660d",
    );
    expect(within(hidden).getByTestId("history-device").textContent).toBe(
      "Server · a LineKeeper device",
    );
    expect(within(hidden).getByTestId("history-who").textContent).not.toContain("linekeeper");
    expect(within(person).queryByTestId("history-device")).toBeNull();
    expect(within(person).getByTestId("history-who").textContent).not.toContain("Server");
    // the create line says who made it and what it carries, the mark in words
    expect(within(hidden).getByTestId("history-what").textContent).toContain("Created");
    const rows = within(hidden)
      .getAllByTestId("history-field")
      .map((el) => el.textContent);
    expect(rows).toContain("Source: LineKeeper device");
  });

  it("in Spanish", async () => {
    await activateLocale("es");
    const rig = await createRig(41);
    const stop = "01K00000000000000000000ST2";
    await openSheet(
      rig,
      route(answer({ entity: "downtime_event", id: stop, lines: stopLines(stop) })).api,
      stop,
      "downtime_event",
    );
    await screen.findByTestId("history-lines");
    const [, named, hidden] = lines() as HTMLElement[] as [HTMLElement, HTMLElement, HTMLElement];
    expect(within(named).getByTestId("history-device").textContent).toBe(
      "Servidor · dispositivo LineKeeper linekeeper-660d",
    );
    expect(within(hidden).getByTestId("history-device").textContent).toBe(
      "Servidor · un dispositivo LineKeeper",
    );
  });

  it("a server that predates the device sends none: the line reads as before", async () => {
    const rig = await createRig(42);
    const stop = "01K00000000000000000000ST3";
    const old = line({
      entity: "downtime_event",
      kind: "update",
      entity_id: stop,
      actor_id: SYSTEM,
      node: "server",
      fields: [f("ended_at", null, T)],
    });
    await openSheet(
      rig,
      route(answer({ entity: "downtime_event", id: stop, lines: [old] })).api,
      stop,
      "downtime_event",
    );
    await screen.findByTestId("history-lines");
    expect(within(lines()[0] as HTMLElement).queryByTestId("history-device")).toBeNull();
  });
});

describe("in Spanish (contracts §117.16)", () => {
  it("the button, the offline note and the words of a line", async () => {
    await activateLocale("es");
    const rig = await createRig(15);
    const wo = await seedWorkOrder(rig);
    const reply = answer({
      id: wo,
      lines: [
        line({
          entity: "wo_status_transition",
          kind: "append",
          entity_id: "T1",
          fields: [
            f("work_order_id", null, wo),
            f("from_status", null, "open"),
            f("to_status", null, "in_progress"),
          ],
        }),
        line({
          entity: "part_reservation",
          kind: "create",
          entity_id: "V1",
          fields: [f("work_order_id", null, wo), f("qty", null, 2)],
        }),
        line({
          entity: "work_order",
          kind: "update",
          entity_id: wo,
          received_at: T + 60 * MIN,
          at: T,
          reason: "Lo pidió el cliente",
          fields: [f("description", { $long: 300 }, { $long: 301 })],
        }),
        line({
          entity: "work_order",
          kind: "create",
          entity_id: wo,
          fields: [f("title", null, "pump")],
        }),
      ],
    });
    await openSheet(rig, route(reply).api, wo);
    await screen.findByTestId("history-lines");
    expect(screen.getByTestId("record-history").textContent).toBe("Historial");
    const [status, reservation, edit, created] = lines() as HTMLElement[] as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(whatOf(status)).toMatch(/^Estado: Abierta? → En curso/);
    expect(reservation.querySelector(".history__head")?.textContent).toBe("Se agregó: Reserva");
    expect(within(edit).getByTestId("history-field").textContent).toMatch(/cambió$/);
    expect(within(edit).getByTestId("history-who").textContent).toContain("sincronizado");
    expect(within(edit).getByTestId("history-reason").textContent).toBe(
      "Motivo: Lo pidió el cliente",
    );
    expect(created.querySelector(".history__head")?.textContent).toBe("Creado");
    // No entry for the server in the who line when it is the server; «Alguien» for an unknown one.
    expect(within(created).getByTestId("history-who").textContent).toContain("Alguien");
  });

  it("offline and the missing note", async () => {
    await activateLocale("es");
    const rig = await createRig(16);
    const wo = await seedWorkOrder(rig);
    vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(false);
    await openSheet(rig, route(answer({ id: wo })).api, wo);
    expect(screen.getByTestId("history-state").textContent).toBe(
      "El historial necesita el servidor. Conéctese e inténtelo de nuevo.",
    );
  });
});

describe("More and where the history begins (contracts §117.14)", () => {
  it("More asks for the next page with the cursor and appends it; at the end there is no More", async () => {
    const rig = await createRig(10);
    const wo = await seedWorkOrder(rig);
    const first = answer({
      id: wo,
      next: 7,
      lines: [
        line({
          entity: "work_order",
          kind: "update",
          entity_id: wo,
          id: 9,
          fields: [f("priority", "a", "b")],
        }),
        line({
          entity: "work_order",
          kind: "update",
          entity_id: wo,
          id: 7,
          fields: [f("title", "c", "d")],
        }),
      ],
    });
    const second = answer({
      id: wo,
      next: null,
      lines: [
        line({
          entity: "work_order",
          kind: "create",
          entity_id: wo,
          id: 3,
          fields: [f("title", null, "pump")],
        }),
      ],
    });
    const { api, calls } = route(first, second);
    await openSheet(rig, api, wo);
    await screen.findByTestId("history-lines");
    expect(lines()).toHaveLength(2);
    expect(screen.queryByTestId("history-begins")).toBeNull();
    fireEvent.click(screen.getByTestId("history-more"));
    await waitFor(() => expect(lines()).toHaveLength(3));
    expect(calls[1]).toMatch(/\?before=7$/);
    expect(screen.queryByTestId("history-more")).toBeNull();
    expect(whatOf(lines()[2] as HTMLElement)).toContain("Created");
    // Complete history: no note about where it begins.
    expect(screen.queryByTestId("history-begins")).toBeNull();
  });

  it("a history without the record's create says when it begins", async () => {
    const rig = await createRig(11);
    const wo = await seedWorkOrder(rig);
    const edit = line({
      entity: "work_order",
      kind: "update",
      entity_id: wo,
      fields: [f("priority", "a", "b")],
    });
    const since = Date.UTC(2026, 3, 1, 9, 30);
    await openSheet(rig, route(answer({ id: wo, lines: [edit], complete: false, since })).api, wo);
    await screen.findByTestId("history-lines");
    expect(screen.getByTestId("history-begins").textContent).toBe(
      `Earlier changes are not in the history (it begins ${formatDateTime(since, "en")}).`,
    );
  });

  it("without a date it says only that earlier changes are not there", async () => {
    const rig = await createRig(13);
    const wo = await seedWorkOrder(rig);
    const edit = line({
      entity: "work_order",
      kind: "update",
      entity_id: wo,
      fields: [f("priority", "a", "b")],
    });
    await openSheet(
      rig,
      route(answer({ id: wo, lines: [edit], complete: false, since: null })).api,
      wo,
    );
    await screen.findByTestId("history-lines");
    expect(screen.getByTestId("history-begins").textContent).toBe(
      "Earlier changes are not in the history.",
    );
  });

  it("a failed More keeps the lines and says so; the button asks again", async () => {
    const rig = await createRig(12);
    const wo = await seedWorkOrder(rig);
    const first = answer({
      id: wo,
      next: 5,
      lines: [
        line({
          entity: "work_order",
          kind: "update",
          entity_id: wo,
          id: 6,
          fields: [f("priority", "a", "b")],
        }),
      ],
    });
    const rest = answer({
      id: wo,
      lines: [
        line({
          entity: "work_order",
          kind: "update",
          entity_id: wo,
          id: 4,
          fields: [f("title", "c", "d")],
        }),
      ],
    });
    const { api } = route(first, 500, rest);
    await openSheet(rig, api, wo);
    await screen.findByTestId("history-lines");
    fireEvent.click(screen.getByTestId("history-more"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not load"));
    expect(lines()).toHaveLength(1);
    fireEvent.click(screen.getByTestId("history-more"));
    await waitFor(() => expect(lines()).toHaveLength(2));
  });
});

describe("a hold of the plant's own reason (contracts §112.4, §117; track TLS4, §126.4)", () => {
  /** A def written by the stand's admin and synced into the rig's replica. */
  async function writeDef(
    rig: Rig,
    id: string,
    kind: "create" | "delete",
    payload: Record<string, unknown>,
  ) {
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("hold_reason_def", id, kind, payload),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
  }

  const hold = (wo: string, reasonDef: string | null, id: string) =>
    line({
      entity: "wo_status_transition",
      kind: "append",
      entity_id: id,
      fields: [
        f("work_order_id", null, wo),
        f("from_status", null, "in_progress"),
        f("to_status", null, "on_hold"),
        f("reason", null, "other"),
        ...(reasonDef === null ? [] : [f("reason_def_id", null, reasonDef)]),
      ],
    });

  it("reads like the Timeline: the def's label, «(removed)» for a deleted one, «Other» for an old row", async () => {
    const rig = await createRig(13);
    const { system } = rig.stand;
    const crane = system.newId();
    const tank = system.newId();
    await writeDef(rig, crane, "create", { site_id: SITE_1, label: "Crane" });
    await writeDef(rig, tank, "create", { site_id: SITE_1, label: "Tank" });
    await writeDef(rig, tank, "delete", { deleted_at: Date.now() });
    const wo = await seedWorkOrder(rig);
    const reply = answer({
      id: wo,
      lines: [
        hold(wo, crane, "T3"), // newest first, as the server answers
        hold(wo, tank, "T2"),
        hold(wo, null, "T1"), // a row of before migration 0056: no reason_def_id
        line({
          entity: "wo_status_transition",
          kind: "append",
          entity_id: "T0",
          fields: [
            f("work_order_id", null, wo),
            f("from_status", null, "in_progress"),
            f("to_status", null, "on_hold"),
            f("reason", null, "waiting_parts"),
          ],
        }),
      ],
    });
    await openSheet(rig, route(reply).api, wo);
    await screen.findByTestId("history-lines");
    const all = lines();
    expect(all.map((el) => whatOf(el))).toEqual([
      "Status: In progress → On hold — Crane",
      "Status: In progress → On hold — Tank (removed)",
      "Status: In progress → On hold — Other",
      "Status: In progress → On hold — Waiting for parts",
    ]);
  });

  it("a def this device does not hold, and a reopen's own words, read as before", async () => {
    const rig = await createRig(14);
    const wo = await seedWorkOrder(rig);
    const reply = answer({
      id: wo,
      lines: [
        hold(wo, "01JUNKNOWNDEFNOTONTHISDEVICE", "T2"),
        line({
          entity: "wo_status_transition",
          kind: "append",
          entity_id: "T1",
          fields: [
            f("work_order_id", null, wo),
            f("from_status", null, "done"),
            f("to_status", null, "in_progress"),
            f("reason", null, "Bearing failed again"),
          ],
        }),
      ],
    });
    await openSheet(rig, route(reply).api, wo);
    await screen.findByTestId("history-lines");
    expect(lines().map((el) => whatOf(el))).toEqual([
      "Status: In progress → On hold — Other",
      "Status: Done → In progress — Bearing failed again",
    ]);
  });
});
