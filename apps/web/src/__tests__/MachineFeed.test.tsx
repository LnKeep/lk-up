// The machine's feed (contracts §167) in the app: «What happened here» on the scan landing by role —
// the technician's and the viewer's after the buttons, the manager's in place of the bare History
// link, the operator's with remarks and fixes only — the rows (a remark and how it ended, a stop with
// the reason and «From the device» and the alarm line, a quick fix with its minutes, a request) and
// where each taps; a floor-only remark absent from a manager's and viewer's device while its quick fix
// is listed under its own title; an open remark said once (just above, with its buttons); and the
// Remarks chip of the machine page's History. The in-process authority is the real matrix.

import { quickFixIds, quickFixWrites, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/requests/:id" element={<h1>Request page</h1>} />
        <Route path="/work-orders/:id" element={<h1>Work order page</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const press = (rig: Rig) => seed(rig, "asset", { site_id: SITE_1, name: "Press 4", code: "P-4" });

let writerNo = 0;
/** A remark written by another operator ("Olga", a node of her own), so every role may read it. */
async function olgasRemark(
  rig: Rig,
  assetId: string,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const olga = await testkit.createTestNode({
    seed: 92_000 + writerNo++,
    actor: testkit.actor(`olga${writerNo}`, "operator", [SITE_1]),
    clock: rig.clock,
  });
  await testkit.enrol(rig.stand, olga);
  const id = olga.newId();
  await pushAccepted(rig.authority, olga, [
    await olga.op("request", id, "create", {
      site_id: SITE_1,
      asset_id: assetId,
      kind: "remark",
      floor_only: false,
      title,
      status: "new",
      reporter_id: olga.actor.actor_id,
      reporter_name: "Olga",
      ...extra,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** The mechanic's quick fix on `remark` (the batch the sheet writes) by the stand's system admin. */
async function quickFixBy(
  rig: Rig,
  assetId: string,
  remark: { id: string; floorOnly: boolean; title?: string },
): Promise<string> {
  const { system } = rig.stand;
  const now = rig.clock.now();
  const writes = quickFixWrites({
    ids: await quickFixIds(system.newId(), now),
    siteId: SITE_1,
    assetId,
    personId: system.actor.actor_id,
    byName: "Rosa",
    now,
    workedOn: now - (now % 86_400_000),
    rateAt: null,
    minutes: 30,
    text: "belt tightened",
    takeSha: null,
    remark: remark.floorOnly
      ? { id: remark.id, floorOnly: true }
      : { id: remark.id, floorOnly: false, title: remark.title ?? "", description: null },
    words: {
      quickFix: "Quick fix",
      quickFixOn: "Quick fix on Press 4",
      voiceNote: "Voice note",
      fixed: "Fixed",
    },
    stops: [],
  });
  const ops = [];
  for (const w of writes) {
    ops.push(await system.op(w.entity, w.entity_id ?? system.newId(), w.kind, w.payload));
  }
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return writes[0]?.entity_id as string;
}

/** A «Seen» appended by the stand's system admin on a remark. */
async function seenBy(rig: Rig, remarkId: string): Promise<void> {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [
    await system.op("comment", system.newId(), "append", {
      entity: "request",
      entity_id: remarkId,
      body: "Seen",
      kind: "seen",
      by_name: "Rosa",
      by: system.actor.actor_id,
      at: rig.clock.now(),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** A stop a LineKeeper device recorded (only the server's own ops may name the source). */
const deviceStop = (rig: Rig, assetId: string) =>
  seed(rig, "downtime_event", {
    site_id: SITE_1,
    asset_id: assetId,
    started_at: rig.clock.now(),
    reported_by: null,
    source: "device",
    note: "Alarm E12: overload\nAlarm E40: fan",
  });

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

const feedOf = async () => screen.findByTestId("landing-feed", {}, SLOW);
const rowsIn = (feed: HTMLElement) => within(feed).getAllByTestId("feed-row");

describe("the technician's landing", { timeout: SLOW_MS }, () => {
  it("What happened here after the buttons: a stop from the device, a quick fix, the remark it answered and a request, each tapping to its record", async () => {
    const rig = await createRig(1900, { role: "technician", systemWrites: true });
    const machine = await press(rig);
    await seed(rig, "request", {
      site_id: SITE_1,
      asset_id: machine,
      title: "Belt noise",
      status: "new",
      reporter_name: "Pat",
    });
    const fixedRemark = await olgasRemark(rig, machine, "Belt squeaks");
    const woId = await quickFixBy(rig, machine, {
      id: fixedRemark,
      floorOnly: false,
      title: "Belt squeaks",
    });
    const stop = await deviceStop(rig, machine);
    // a remark still open: said once, above, with its buttons — not in the story
    await olgasRemark(rig, machine, "Chain noise");
    renderAt(rig, `/assets/${machine}?from=scan`);
    const feed = await feedOf();
    expect(within(feed).getByRole("heading").textContent).toBe("What happened here");

    // it comes after the buttons and the list of the machine's own work
    const landing = screen.getByTestId("scan-landing");
    const after = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after(within(landing).getByTestId("landing-remarks"), feed)).toBe(true);
    expect(after(within(landing).getByTestId("landing-mine"), feed)).toBe(true);
    expect(after(within(landing).getByTestId("landing-actions"), feed)).toBe(true);

    const rows = rowsIn(feed);
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual([
      "stop",
      "fix",
      "remark",
      "request",
    ]);
    // the stop: reason «Not specified» (nobody said), still down, from the device, the alarm line only
    const [stopRow, fixRow, remarkRow, requestRow] = rows as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(within(stopRow).getByTestId("feed-row-link").textContent).toBe(
      "Machine stopped · Not specified",
    );
    expect(within(stopRow).getByTestId("feed-row-link").getAttribute("href")).toBe(
      "#downtime-title",
    );
    expect(stopRow.textContent).toMatch(/still down/);
    expect(within(stopRow).getByTestId("feed-stop-device").textContent).toBe("From the device");
    expect(within(stopRow).getByTestId("feed-stop-note").textContent).toBe("Alarm E12: overload");
    expect(stopRow.textContent).not.toContain("E40");
    expect(stopRow.getAttribute("data-id")).toBe(stop);
    // the quick fix: «Quick fix · 30 min · name», its work order's number and title below
    expect(within(fixRow).getByTestId("feed-row-link").textContent).toMatch(
      /^Quick fix · 30 min · .+$/,
    );
    expect(within(fixRow).getByTestId("feed-row-link").getAttribute("href")).toBe(
      `/work-orders/${woId}`,
    );
    expect(fixRow.textContent).toContain("Quick fix: Belt squeaks");
    // the remark it answered: its words, who wrote it, and how it ended with the work order's link
    expect(within(remarkRow).getByTestId("feed-row-link").textContent).toBe("Belt squeaks");
    expect(within(remarkRow).getByTestId("feed-row-link").getAttribute("href")).toBe(
      `/requests/${fixedRemark}`,
    );
    expect(remarkRow.textContent).toMatch(/Remark · \S+/);
    expect(remarkRow.textContent).not.toContain("Remark · Someone");
    const answer = within(remarkRow).getByTestId("feed-remark-answer");
    expect(answer.textContent).toMatch(/^Fixed by .+ · .+ — belt tightened · WO-\d+$/);
    expect(within(answer).getByRole("link").getAttribute("href")).toBe(`/work-orders/${woId}`);
    // the request: its number and title, who reported it, its status
    expect(within(requestRow).getByTestId("feed-row-link").textContent).toMatch(
      /^REQ-\d+ · Belt noise$/,
    );
    expect(requestRow.textContent).toContain("Problem reported · Pat");
    expect(within(requestRow).getByTestId("feed-request-state").textContent?.trim()).toBe("New");

    // the open remark is above, with its buttons, and not in the story
    expect(within(landing).getByTestId("landing-remarks").textContent).toContain("Chain noise");
    expect(feed.textContent).not.toContain("Chain noise");
    // All history → the History section of the page
    expect(within(feed).getByTestId("landing-history").getAttribute("href")).toBe(
      "#asset-history-title",
    );
  });

  it("an answered remark leaves the open list and moves into the story; a tap opens its page", async () => {
    const rig = await createRig(1901, "technician");
    const machine = await press(rig);
    // one remark seen but still new, one made into a work order (accepted)
    const seen = await olgasRemark(rig, machine, "Guard loose");
    await seenBy(rig, seen);
    const made = await olgasRemark(rig, machine, "Rattle");
    const { system } = rig.stand;
    const wo = await seed(rig, "work_order", {
      site_id: SITE_1,
      asset_id: machine,
      title: "Rattle",
    });
    await pushAccepted(rig.authority, system, [
      await system.op("request", made, "update", {
        status: "accepted",
        work_order_id: wo,
        triaged_by: system.actor.actor_id,
        triaged_at: rig.clock.now(),
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/assets/${machine}?from=scan`);
    // seen but still new: in the list above (with «Seen by …»), not in the story
    const open = await screen.findByTestId("landing-remarks", {}, SLOW);
    expect(open.textContent).toMatch(/Guard loose/);
    expect(open.textContent).toMatch(/Seen by .+ · /);
    expect(open.textContent).not.toContain("Rattle");
    // accepted into a work order: in the story, with the work order's number
    const feed = await feedOf();
    const rows = rowsIn(feed);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute("data-kind")).toBe("remark");
    expect(rows[0]?.textContent).toContain("Rattle");
    expect(rows[0]?.textContent).not.toContain("Guard loose");
    expect(within(rows[0] as HTMLElement).getByTestId("feed-remark-state").textContent).toMatch(
      /^Accepted as a work order WO-\d+$/,
    );
    fireEvent.click(within(rows[0] as HTMLElement).getByTestId("feed-row-link"));
    await screen.findByRole("heading", { name: "Request page" }, SLOW);
  });

  it("a machine with nothing to tell: the block says so and still links to the History", async () => {
    const rig = await createRig(1902, "technician");
    const machine = await press(rig);
    renderAt(rig, `/assets/${machine}?from=scan`);
    const feed = await feedOf();
    expect(feed.textContent).toContain("Nothing has happened on this asset yet.");
    expect(within(feed).getByTestId("landing-history")).toBeTruthy();
    expect(within(feed).queryAllByTestId("feed-row")).toHaveLength(0);
  });

  it("a viewer has the same story, and no floor-only remark — only the quick fix under its own title", async () => {
    const rig = await createRig(1903, "viewer");
    const machine = await press(rig);
    const floor = await olgasRemark(rig, machine, "Guard is loose", { floor_only: true });
    await quickFixBy(rig, machine, { id: floor, floorOnly: true });
    renderAt(rig, `/assets/${machine}?from=scan`);
    const feed = await feedOf();
    const rows = rowsIn(feed);
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual(["fix"]);
    expect(rows[0]?.textContent).toContain("Quick fix on Press 4");
    expect(feed.textContent).not.toMatch(/Guard|Remark/);
    expect(rig.node.node.get("request", floor)).toBeUndefined();
  });
});

describe("the manager's landing", { timeout: SLOW_MS }, () => {
  it("the story replaces the bare History link; a floor-only remark is not in it, its quick fix is", async () => {
    const rig = await createRig(1904, "manager");
    const machine = await press(rig);
    const ordinary = await olgasRemark(rig, machine, "Belt squeaks");
    const floor = await olgasRemark(rig, machine, "Guard is loose", { floor_only: true });
    await quickFixBy(rig, machine, { id: floor, floorOnly: true });
    await quickFixBy(rig, machine, { id: ordinary, floorOnly: false, title: "Belt squeaks" });
    renderAt(rig, `/assets/${machine}?from=scan`);
    const feed = await feedOf();
    // two fixes and the ordinary remark, once answered; the floor-only remark is not on the device
    await waitFor(() => expect(rowsIn(feed)).toHaveLength(3), SLOW);
    expect(
      rowsIn(feed)
        .map((r) => r.getAttribute("data-kind"))
        .sort(),
    ).toEqual(["fix", "fix", "remark"]);
    expect(feed.textContent).not.toContain("Guard");
    expect(feed.textContent).toContain("Quick fix on Press 4");
    expect(feed.textContent).toContain("Quick fix: Belt squeaks");
    expect(rig.node.node.get("request", floor)).toBeUndefined();
    // one History link, inside the block
    expect(screen.getAllByTestId("landing-history")).toHaveLength(1);
    expect(within(feed).getByTestId("landing-history").textContent).toBe("All history");
    // it follows the counters and the lists, last on the landing
    const landing = screen.getByTestId("scan-landing");
    expect(landing.lastElementChild).toBe(feed);
  });
});

describe("the operator's landing", { timeout: SLOW_MS }, () => {
  it("a colleague's remark once answered, with its outcome; no stop, no request; an open remark only in its own list", async () => {
    const rig = await createRig(1905, "operator");
    const machine = await press(rig);
    const done = await olgasRemark(rig, machine, "Belt squeaks");
    await quickFixBy(rig, machine, { id: done, floorOnly: false, title: "Belt squeaks" });
    await olgasRemark(rig, machine, "Chain noise");
    await seed(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: machine,
      started_at: rig.clock.now() - 3_600_000,
      reported_by: null,
    });
    renderAt(rig, `/assets/${machine}?from=scan`);
    const feed = await feedOf();
    // only the remark: the quick fix's work order is not on an operator's device, the stop is left out
    const rows = rowsIn(feed);
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual(["remark"]);
    expect(within(rows[0] as HTMLElement).getByTestId("feed-row-link").textContent).toBe(
      "Belt squeaks",
    );
    const answer = within(rows[0] as HTMLElement).getByTestId("feed-remark-answer");
    await waitFor(
      () => expect(answer.textContent).toMatch(/^Fixed by Rosa · .+ — belt tightened$/),
      SLOW,
    );
    expect(within(answer).queryByRole("link")).toBeNull(); // no work order to open
    expect(feed.textContent).not.toMatch(/Machine stopped/);
    // the open remark is in its own list above, once
    const open = screen.getByTestId("landing-remarks");
    expect(open.textContent).toContain("Chain noise");
    expect(feed.textContent).not.toContain("Chain noise");
    // the block follows the remarks and comes before the open-reports line
    const landing = screen.getByTestId("scan-landing");
    expect(Boolean(open.compareDocumentPosition(feed) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );
    expect(landing.contains(feed)).toBe(true);
  });

  it("nothing answered yet: no block at all", async () => {
    const rig = await createRig(1906, "operator");
    const machine = await press(rig);
    await olgasRemark(rig, machine, "Chain noise");
    renderAt(rig, `/assets/${machine}?from=scan`);
    await screen.findByTestId("landing-remarks", {}, SLOW);
    expect(screen.queryByTestId("landing-feed")).toBeNull();
  });
});

describe("the History of the machine's page (contracts §167.2)", { timeout: SLOW_MS }, () => {
  it("a Remarks chip lists the remark, the mechanic's Seen and Fixed; a quick fix is one line under Work", async () => {
    const rig = await createRig(1907, "technician");
    const machine = await press(rig);
    const id = await olgasRemark(rig, machine, "Belt squeaks");
    await seenBy(rig, id);
    const woId = await quickFixBy(rig, machine, { id, floorOnly: false, title: "Belt squeaks" });
    renderAt(rig, `/assets/${machine}`);
    const history = await screen.findByTestId("asset-history", {}, SLOW);
    const chips = within(history).getByTestId("history-filters");
    const chip = (name: string) => chips.querySelector(`[data-filter="${name}"]`) as HTMLElement;
    expect(chip("remarks").textContent).toMatch(/^Remarks\d+$/);
    fireEvent.click(chip("remarks"));
    await waitFor(() => {
      const kinds = within(history)
        .getAllByRole("listitem")
        .map((li) => li.getAttribute("data-kind"));
      expect(kinds).toEqual(["remark_fixed", "remark_seen", "remark_created"]);
    }, SLOW);
    const lines = within(history)
      .getAllByRole("listitem")
      .map((li) => li.textContent ?? "");
    expect(lines[0]).toMatch(/^Fixed by .+ · REQ-\d+ · Belt squeaksbelt tightened/);
    expect(lines[1]).toMatch(/^Seen by .+ · REQ-\d+ · Belt squeaks/);
    expect(lines[2]).toMatch(/^Remark · REQ-\d+ · Belt squeaks/);
    expect(within(history).queryByText("Problem reported")).toBeNull();
    // Work: the quick fix once, with its minutes — not «created» and «done»
    fireEvent.click(chip("work"));
    await waitFor(() => {
      const items = within(history).getAllByRole("listitem");
      expect(items.map((li) => li.getAttribute("data-kind"))).toEqual(["quick_fix"]);
      expect(items[0]?.textContent).toMatch(/^Quick fix · WO-\d+ · Quick fix: Belt squeaks30 min/);
      expect(items[0]?.querySelector("a")?.getAttribute("href")).toBe(`/work-orders/${woId}`);
    }, SLOW);
  });
});
