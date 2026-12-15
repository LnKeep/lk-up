// An operator's remark in the app (contracts §165): the scan landing by role (the operator's second
// tile and the machine's remarks, the technician's list first, the manager's after the counters,
// «Floor only» tags), the form `/remarks/new?asset=` (the Send rule, the title rule, the switch by
// role, a voice note kept until Send and attached after the create, the offline queue), the remark's
// page (eyebrow, no triage bar for any role, the reporter's Edit), the lists that never count a
// remark (Requests, To triage, My requests, the dashboard) and, since I.1b, the Remarks tab of
// Requests (since I.1c an operator's My requests | Remarks switch too) and the machine page's Tell
// the mechanic button, and, since I.2a (§166), the mechanic's
// **Seen** (the button by role, the writer's «Seen by …» line on the page, the landing row and the
// Remarks list); **Fixed…** has its own file, `RemarkFixed.test.tsx`. The in-process authority is the real matrix; the recorder and the microphone are
// faked as in `VoiceRecorder.test.tsx`.

import { type AppendRow, type EntityState, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { parseListQuery, serializeListQuery } from "../lib/list-query.ts";
import {
  firstSeenRows,
  hasSeen,
  REMARK_LIST_SPEC,
  REMARK_TITLE_MAX,
  remarkAnswer,
  remarksListPath,
  remarksOf,
  remarkTitle,
  remarkWords,
  seenName,
} from "../lib/remarks.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { RemarkNewPage } from "../pages/RemarkNewPage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { RequestsPage } from "../pages/RequestsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/remarks/new" element={<RemarkNewPage />} />
        <Route path="/requests" element={<RequestsPage />} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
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

let assetNo = 0;
const asset = (rig: Rig, name = "Press 4") =>
  seed(rig, "asset", { site_id: SITE_1, name, code: `P-${++assetNo}` });

/**
 * A remark written by the system admin ("Rosa") on a machine; `extra` completes or overrides it. A
 * `status` other than `new` is reached by an update, as a create names no decision.
 */
async function remark(
  rig: Rig,
  assetId: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const { status, reject_reason, ...fields } = extra;
  const { system } = rig.stand;
  const id = system.newId();
  const ops = [
    await system.op("request", id, "create", {
      site_id: SITE_1,
      asset_id: assetId,
      kind: "remark",
      floor_only: false,
      title: "Belt squeaks",
      status: "new",
      reporter_id: system.actor.actor_id,
      reporter_name: "Rosa",
      ...fields,
    }),
  ];
  if (status === "rejected") {
    ops.push(await system.op("request", id, "update", { status, reject_reason }));
  }
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

beforeEach(async () => {
  await activateLocale("en");
  // The operator's open-report count asks the server; nothing answers here (the neutral line).
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearSessionToken();
  Reflect.deleteProperty(navigator, "mediaDevices");
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

// ----- the words (contracts §165.1) -----

describe("the words of a remark (contracts §165.1)", () => {
  it("the title is the first line; the whole text is the description when there is more", () => {
    expect(remarkWords("Belt squeaks", "Photo")).toEqual({
      title: "Belt squeaks",
      description: null,
    });
    expect(remarkWords("  Belt squeaks  \n", "Photo")).toEqual({
      title: "Belt squeaks",
      description: null,
    });
    expect(remarkWords("Belt squeaks\nonly when cold", "Photo")).toEqual({
      title: "Belt squeaks",
      description: "Belt squeaks\nonly when cold",
    });
  });

  it("a long first line is cut on a word boundary with an ellipsis, the description keeps it all", () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const out = remarkWords(words, "Photo");
    expect(out.title.endsWith("…")).toBe(true);
    expect(out.title.length).toBeLessThanOrEqual(REMARK_TITLE_MAX + 1);
    expect(out.title.slice(0, -1).split(" ").pop()).toMatch(/^word\d+$/);
    expect(words.startsWith(out.title.slice(0, -1))).toBe(true);
    expect(out.description).toBe(words);
    // no space to cut at: a hard cut
    expect(remarkTitle("x".repeat(300))).toBe(`${"x".repeat(REMARK_TITLE_MAX)}…`);
  });

  it("no text gives the fallback word and no description", () => {
    expect(remarkWords("   ", "Voice note")).toEqual({ title: "Voice note", description: null });
  });
});

// ----- the scan landing by role (contracts §165.7) -----

describe("the scan landing", { timeout: SLOW_MS }, () => {
  it("operator: two tiles, then the machine's remarks of every operator — a colleague's floor-only one with its tag", async () => {
    const rig = await createRig(1650, "operator");
    const press = await asset(rig);
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, press, { title: "Guard is loose", floor_only: true });
    await remark(rig, press, { title: "Handled", status: "rejected", reject_reason: "ok" });
    await seed(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Not mine",
      status: "new",
      reporter_id: null,
    });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("operator");
    const actions = within(landing).getByTestId("landing-actions");
    expect(actions.getAttribute("data-count")).toBe("2");
    expect(within(actions).getByTestId("landing-remark").getAttribute("href")).toBe(
      `/remarks/new?asset=${press}`,
    );
    const list = await within(landing).findByTestId("landing-remarks", {}, SLOW);
    const rows = within(list).getAllByTestId("landing-remark-row");
    // only the `new` remarks of the machine, newest first; a request of a colleague is not here
    expect(rows.map((r) => r.querySelector(".home-row__title")?.textContent)).toEqual([
      "Guard is loose",
      "Belt squeaks",
    ]);
    expect(within(rows[0] as HTMLElement).getByTestId("remark-floor-only").textContent).toBe(
      "Floor only",
    );
    expect(within(rows[1] as HTMLElement).queryByTestId("remark-floor-only")).toBeNull();
    // who, from the snapshot the remark carries (an operator reads no colleague's person row)
    expect(rows[0]?.textContent).toContain("Rosa");
    expect(landing.textContent).not.toContain("Not mine");
    // the tiles come before the list
    expect(actions.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("technician: the remarks come first, above their own work; the open-requests list has none of them", async () => {
    const rig = await createRig(1651, "technician");
    const press = await asset(rig);
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, press, { title: "Guard is loose", floor_only: true });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("technician");
    const list = await within(landing).findByTestId("landing-remarks", {}, SLOW);
    expect(within(list).getAllByTestId("landing-remark-row")).toHaveLength(2);
    expect(within(list).getByTestId("remark-floor-only")).toBeTruthy();
    const mine = within(landing).getByTestId("landing-mine");
    expect(list.compareDocumentPosition(mine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // a remark is not an open report on the machine
    expect(within(landing).queryByTestId("already-reported")).toBeNull();
    // the tile row is the technician's: no Tell the mechanic
    expect(within(landing).queryByTestId("landing-remark")).toBeNull();
    // a remark opens its page
    expect(
      within(list).getAllByRole("link", { name: "Belt squeaks" })[0]?.getAttribute("href"),
    ).toMatch(/^\/requests\//);
  });

  it("viewer: the remarks first as well, without the floor-only ones", async () => {
    const rig = await createRig(1652, "viewer");
    const press = await asset(rig);
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, press, { title: "Guard is loose", floor_only: true });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const list = await within(landing).findByTestId("landing-remarks", {}, SLOW);
    expect(within(list).getAllByTestId("landing-remark-row")).toHaveLength(1);
    expect(landing.textContent).not.toContain("Guard is loose");
  });

  it("manager: the remarks after the counters, which count requests only; a floor-only remark is not here at all", async () => {
    const rig = await createRig(1653, "manager");
    const press = await asset(rig);
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, press, { title: "Guard is loose", floor_only: true });
    await seed(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Caps jam",
      status: "new",
      reporter_id: null,
    });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("manager");
    const list = await within(landing).findByTestId("landing-remarks", {}, SLOW);
    const counters = within(landing).getByTestId("landing-counters");
    expect(counters.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(list).getAllByTestId("landing-remark-row")).toHaveLength(1);
    expect(landing.textContent).not.toContain("Guard is loose");
    // "Open requests" counts the request, not the remark
    const openRequests = within(counters).getByText("Open requests").parentElement;
    expect(openRequests?.textContent).toContain("1");
    expect(openRequests?.textContent).not.toContain("2");
  });

  it("at most five rows and «All remarks» for the rest", async () => {
    const rig = await createRig(1654, "technician");
    const press = await asset(rig);
    for (let i = 0; i < 7; i += 1) await remark(rig, press, { title: `Remark ${i}` });
    renderAt(rig, `/assets/${press}?from=scan`);
    const list = await screen.findByTestId("landing-remarks", {}, SLOW);
    expect(within(list).getAllByTestId("landing-remark-row")).toHaveLength(5);
    expect(within(list).getByTestId("landing-remarks-all").getAttribute("href")).toBe(
      `/requests?kind=remark&asset=${press}`,
    );
    expect(list.textContent).toContain("7");
  });

  it("remarksOf keeps the machine's new remarks, newest first, and nothing else", async () => {
    const rig = await createRig(1655, "technician");
    const press = await asset(rig);
    const other = await asset(rig, "Press 5");
    const a = await remark(rig, press, { title: "Old" });
    const b = await remark(rig, press, { title: "New" });
    await remark(rig, other, { title: "Elsewhere" });
    await remark(rig, press, { title: "Done", status: "rejected", reject_reason: "ok" });
    const states = requestsOf(rig);
    expect(remarksOf(states, press).map((s) => s.entity_id)).toEqual([b, a]);
  });
});

// ----- the form (contracts §165.6) -----

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported(mime: string): boolean {
    return mime === "audio/mp4";
  }
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_stream: unknown, options?: { mimeType?: string }) {
    this.mimeType = options?.mimeType ? `${options.mimeType};codecs=mp4a.40.2` : "audio/webm";
    FakeRecorder.instances.push(this);
  }
  start(): void {
    this.state = "recording";
  }
  stop(): void {
    this.state = "inactive";
    this.ondataavailable?.({
      data: new Blob([new Uint8Array(2000).fill(7)], { type: this.mimeType }),
    });
    this.onstop?.();
  }
}

function stubRecorder(): void {
  const track = { stop: vi.fn(), addEventListener: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: vi.fn(async () => stream) },
    configurable: true,
  });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  let n = 0;
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => `blob:fake/${++n}`),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
}

const requestsOf = (rig: Rig) =>
  [...rig.authority.store.scan("request")].flatMap((s) => (s.cls === "editable" ? [s] : []));

describe("the form «Tell the mechanic»", { timeout: SLOW_MS }, () => {
  it("opens on the machine; without a readable one it says Scan the machine first", async () => {
    const rig = await createRig(1660, "operator");
    const press = await asset(rig);
    const first = renderAt(rig, `/remarks/new?asset=${press}`);
    expect((await screen.findByTestId("remark-target", {}, SLOW)).textContent).toContain("Press 4");
    first.unmount();
    renderAt(rig, "/remarks/new");
    expect(await screen.findByText("Scan the machine first", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("remark-form")).toBeNull();
    expect(screen.getByRole("link", { name: "Scan a machine" }).getAttribute("href")).toBe("/scan");
  });

  it("Send needs text, a photo or a voice note: nothing is written without them", async () => {
    const rig = await createRig(1661, "operator");
    const press = await asset(rig);
    renderAt(rig, `/remarks/new?asset=${press}`);
    const form = await screen.findByTestId("remark-form", {}, SLOW);
    fireEvent.click(within(form).getByRole("button", { name: "Send" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Say what you noticed, or add a photo or a voice note.",
    );
    fireEvent.change(within(form).getByLabelText(/What did you notice/), {
      target: { value: "   " },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Send" }));
    expect(within(form).getByRole("alert")).toBeTruthy();
    expect(requestsOf(rig)).toEqual([]);
    expect(await rig.appPending()).toEqual([]);
  });

  it("text alone: one request create of kind remark, the title from the first line, the words in the description, the writer's name", async () => {
    const rig = await createRig(1662, "operator");
    const press = await asset(rig);
    renderAt(rig, `/remarks/new?asset=${press}`);
    const form = await screen.findByTestId("remark-form", {}, SLOW);
    fireEvent.change(within(form).getByLabelText(/What did you notice/), {
      target: { value: "Belt squeaks\nonly when the line starts cold" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Send" }));
    // the remark's page says it was sent
    expect((await screen.findByTestId("remark-sent", {}, SLOW)).textContent).toBe(
      "Sent to the mechanics",
    );
    await waitFor(() => expect(requestsOf(rig)).toHaveLength(1));
    const made = requestsOf(rig)[0];
    const me = rig.authority.store.get("person", rig.person.actor_id);
    expect(made?.fields).toMatchObject({
      kind: "remark",
      floor_only: false,
      site_id: SITE_1,
      asset_id: press,
      title: "Belt squeaks",
      description: "Belt squeaks\nonly when the line starts cold",
      status: "new",
      reporter_id: rig.person.actor_id,
      reporter_name: me?.cls === "editable" ? me.fields.name : undefined,
    });
    // no priority, no category: the defaults
    expect(made?.fields.priority).toBeUndefined();
    expect(made?.fields.category_id).toBeUndefined();
    expect(screen.getByTestId("remark-eyebrow").textContent).toContain("Remark");
  });

  it("the switch is on offer where the matrix allows a floor-only remark — not to a manager", async () => {
    for (const [seed, role, shown] of [
      [1663, "operator", true],
      [1664, "technician", true],
      [1665, "manager", false],
    ] as const) {
      const rig = await createRig(seed, role);
      const press = await asset(rig);
      const view = renderAt(rig, `/remarks/new?asset=${press}`);
      await screen.findByTestId("remark-form", {}, SLOW);
      expect(!!screen.queryByTestId("remark-floor-switch"), role).toBe(shown);
      if (shown) {
        expect(
          screen.getByText("Operators and mechanics see it. Your administrator can see it too."),
        ).toBeTruthy();
      }
      view.unmount();
    }
  });

  it("Floor only is written once and shown on the remark's page", async () => {
    const rig = await createRig(1666, "operator");
    const press = await asset(rig);
    renderAt(rig, `/remarks/new?asset=${press}`);
    const form = await screen.findByTestId("remark-form", {}, SLOW);
    fireEvent.change(within(form).getByLabelText(/What did you notice/), {
      target: { value: "Guard is loose" },
    });
    fireEvent.click(within(form).getByLabelText(/Floor only/));
    fireEvent.click(within(form).getByRole("button", { name: "Send" }));
    const eyebrow = await screen.findByTestId("remark-eyebrow", {}, SLOW);
    expect(within(eyebrow).getByTestId("remark-floor-only")).toBeTruthy();
    await waitFor(() => expect(requestsOf(rig)[0]?.fields.floor_only).toBe(true));
  });

  it("a photo alone is a remark titled Photo; the photo is attached after the create", async () => {
    const rig = await createRig(1667, "operator");
    const press = await asset(rig);
    renderAt(rig, `/remarks/new?asset=${press}`);
    const form = await screen.findByTestId("remark-form", {}, SLOW);
    // offline: the create and the photo wait in the queue, in this order
    rig.flags.offline = true;
    const input = within(form).getByLabelText(/^Photo/) as HTMLInputElement;
    const file = new File([new Uint8Array(64).fill(3)], "belt.jpg", { type: "image/jpeg" });
    fireEvent.change(input, { target: { files: [file] } });
    expect((await within(form).findByTestId("remark-photos")).textContent).toContain("belt.jpg");
    fireEvent.click(within(form).getByRole("button", { name: "Send" }));
    await screen.findByTestId("remark-sent", {}, SLOW);
    const pending = await rig.appPending();
    expect(pending.map((o) => [o.entity, o.kind])).toEqual([
      ["request", "create"],
      ["attachment_link", "append"],
    ]);
    expect(pending[0]?.payload).toMatchObject({ kind: "remark", title: "Photo", asset_id: press });
    expect(pending[0]?.payload.description).toBeUndefined();
    expect(pending[1]?.payload).toMatchObject({ entity: "request", kind: "photo" });
    expect(pending[1]?.payload.entity_id).toBe(pending[0]?.entity_id);
    expect(await rig.db.pendingBlobs()).toHaveLength(1);
  });

  it("a voice note is kept in the form (player, Remove), written nowhere until Send, then attached after the create", async () => {
    stubRecorder();
    const rig = await createRig(1668, "operator");
    const press = await asset(rig);
    const view = renderAt(rig, `/remarks/new?asset=${press}`);
    const form = await screen.findByTestId("remark-form", {}, SLOW);
    rig.flags.offline = true;
    fireEvent.click(await within(form).findByTestId("voice-record"));
    await within(form).findByTestId("voice-live");
    fireEvent.click(within(form).getByTestId("voice-stop"));
    fireEvent.click(await within(form).findByRole("button", { name: "Save voice note" }));
    // the take is in the form now; the recorder gives way to a player and Remove, nothing is queued
    const kept = await within(form).findByTestId("remark-take");
    expect(within(kept).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(within(form).queryByTestId("voice-recorder")).toBeNull();
    expect(await rig.appPending()).toEqual([]);
    expect(await rig.db.pendingBlobs()).toEqual([]);
    // Remove gives the Record button back
    fireEvent.click(within(kept).getByTestId("remark-take-remove"));
    expect(await within(form).findByTestId("voice-record")).toBeTruthy();
    // record again and send: no text, so the title is Voice note
    fireEvent.click(within(form).getByTestId("voice-record"));
    await within(form).findByTestId("voice-live");
    fireEvent.click(within(form).getByTestId("voice-stop"));
    fireEvent.click(await within(form).findByRole("button", { name: "Save voice note" }));
    await within(form).findByTestId("remark-take");
    fireEvent.click(within(form).getByRole("button", { name: "Send" }));
    await screen.findByTestId("remark-sent", {}, SLOW);
    const pending = await rig.appPending();
    expect(pending.map((o) => [o.entity, o.kind])).toEqual([
      ["request", "create"],
      ["attachment_link", "append"],
    ]);
    expect(pending[0]?.payload).toMatchObject({ kind: "remark", title: "Voice note" });
    expect(pending[1]?.payload).toMatchObject({ entity: "request", kind: "audio" });
    expect(await rig.db.pendingBlobs()).toHaveLength(1);
    // the remark's page plays nothing here: leave before the faked object URLs go
    view.unmount();
  });

  it("a viewer is told they can only look", async () => {
    const rig = await createRig(1669, "viewer");
    const press = await asset(rig);
    renderAt(rig, `/remarks/new?asset=${press}`);
    expect(await screen.findByText("View only", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("remark-form")).toBeNull();
  });
});

// ----- the remark's page (contracts §165.7) -----

describe("the remark's page", { timeout: SLOW_MS }, () => {
  it("manager: the eyebrow, the text and no triage bar; the request next to it keeps Accept, Merge and Reject", async () => {
    const rig = await createRig(1670, "manager");
    const press = await asset(rig);
    const id = await remark(rig, press, {
      title: "Belt squeaks",
      description: "Belt squeaks\nonly when cold",
    });
    const view = renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    expect(within(page).getByTestId("remark-eyebrow").textContent).toContain("Remark");
    expect(page.textContent).toContain("only when cold");
    expect(within(page).queryByText("Priority")).toBeNull();
    // the bar holds no decision: Seen and Fixed… (since I.2, contracts §166) and Edit (what and where)
    // are all a manager has on a remark
    const bar = within(page).getByTestId("req-actions");
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Seen", "Fixed…", "Edit"]);
    for (const name of ["Accept", "Merge", "Reject", "Reopen"]) {
      expect(within(page).queryByRole("button", { name }), name).toBeNull();
    }
    view.unmount();
    const plain = await seed(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Caps jam",
      status: "new",
      reporter_id: null,
    });
    renderAt(rig, `/requests/${plain}`);
    const request = await screen.findByTestId("request", {}, SLOW);
    expect(within(request).getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(within(request).queryByTestId("remark-eyebrow")).toBeNull();
  });

  it("technician: no triage bar either, and the floor-only tag on a floor-only remark", async () => {
    const rig = await createRig(1671, "technician");
    const press = await asset(rig);
    const id = await remark(rig, press, { floor_only: true });
    renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    expect(
      within(within(page).getByTestId("remark-eyebrow")).getByTestId("remark-floor-only"),
    ).toBeTruthy();
    // the bar holds Seen and Fixed… (since I.2, contracts §166) and no decision
    expect(
      within(within(page).getByTestId("req-actions"))
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Seen", "Fixed…"]);
    expect(within(page).queryByRole("button", { name: "Accept" })).toBeNull();
  });

  it("the reporter's Edit offers what and where only", async () => {
    const rig = await createRig(1672, "operator");
    const press = await asset(rig);
    await asset(rig, "Press 5");
    const { entity_id: own } = await rig.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: SITE_1,
        asset_id: press,
        kind: "remark",
        floor_only: false,
        title: "Belt squeaks",
        status: "new",
        reporter_id: rig.person.actor_id,
      },
    });
    await rig.loop.syncNow();
    renderAt(rig, `/requests/${own}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    fireEvent.click(await within(page).findByRole("button", { name: "Edit" }));
    const form = await screen.findByTestId("remark-edit");
    expect(within(form).getByLabelText(/What did you notice/)).toBeTruthy();
    expect(within(form).getByLabelText(/^Asset/)).toBeTruthy();
    expect(within(form).getByLabelText(/^Where/)).toBeTruthy();
    expect(within(form).queryByText("Is the machine stopped?")).toBeNull();
    expect(within(form).queryByText("What kind of problem?")).toBeNull();
    fireEvent.change(within(form).getByLabelText(/What did you notice/), {
      target: { value: "Belt squeals when cold" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const state = rig.authority.store.get("request", own);
      expect(state?.cls === "editable" ? state.fields.title : null).toBe("Belt squeals when cold");
    });
  });
});

// ----- the lists that never count a remark (contracts §165.7) -----

describe("a remark is never in the request lists or counters", { timeout: SLOW_MS }, () => {
  it("manager: To triage and the New tab hold the request, not the remarks", async () => {
    const rig = await createRig(1680, "manager");
    const press = await asset(rig);
    await remark(rig, press, { title: "Belt squeaks" });
    await seed(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Caps jam",
      status: "new",
      reporter_id: null,
    });
    renderAt(rig, "/requests");
    const tabs = await screen.findByRole("tablist", { name: "Request status" }, SLOW);
    const table = await screen.findByRole("table", { name: "Requests" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("Caps jam");
    expect(table.textContent).not.toContain("Belt squeaks");
    expect(within(tabs).getByRole("tab", { name: /^New/ }).textContent).toContain("1");
  });

  it("manager: the dashboard's New requests counter and To triage list leave remarks out", async () => {
    const rig = await createRig(1681, "manager");
    const press = await asset(rig);
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, press, { title: "Handrail", asset_id: press });
    renderAt(rig, "/");
    const counters = await screen.findByTestId("home-counters", {}, SLOW);
    const cell = within(counters).getByText("New requests").parentElement;
    expect(cell?.textContent).toContain("0");
    expect(screen.queryByText("Belt squeaks")).toBeNull();
  });

  it("operator: My requests lists their own requests, not their remark nor a colleague's", async () => {
    const rig = await createRig(1682, "operator");
    const press = await asset(rig);
    await remark(rig, press, { title: "Colleague's remark" });
    await rig.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: SITE_1,
        asset_id: press,
        title: "Caps jam",
        status: "new",
        reporter_id: rig.person.actor_id,
      },
    });
    await rig.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: SITE_1,
        asset_id: press,
        kind: "remark",
        floor_only: false,
        title: "My own remark",
        status: "new",
        reporter_id: rig.person.actor_id,
      },
    });
    await rig.loop.syncNow();
    renderAt(rig, "/requests");
    const table = await screen.findByRole("table", { name: "My requests" }, SLOW);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("Caps jam");
    expect(table.textContent).not.toContain("remark");
  });
});

// ----- the Remarks tab and the machine page's button (contracts §165.7, task I.1b) -----

describe("the Remarks list of Requests", { timeout: SLOW_MS }, () => {
  const rowTitles = (table: HTMLElement) =>
    within(table)
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.querySelector(".wo-list__title")?.textContent);

  it("the query is `kind=remark` and the machine, as the other lists keep it", () => {
    expect(remarksListPath()).toBe("/requests?kind=remark");
    expect(remarksListPath("01J9Z3M4Q8R2T6V0W5X7Y9ZZZZ")).toBe(
      "/requests?kind=remark&asset=01J9Z3M4Q8R2T6V0W5X7Y9ZZZZ",
    );
    const q = parseListQuery("?asset=A1&kind=remark&status=new", REMARK_LIST_SPEC);
    expect(serializeListQuery(q, REMARK_LIST_SPEC)).toBe("kind=remark&asset=A1");
    expect(parseListQuery("?kind=request", REMARK_LIST_SPEC).filters.kind).toBeUndefined();
  });

  it("manager: a Remarks tab after Rejected, no count; the list is every status, newest first, the floor-only one is not on the device", async () => {
    const rig = await createRig(1690, "manager");
    const press = await asset(rig);
    const lathe = await asset(rig, "Lathe 2");
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, lathe, { title: "Guard is loose", floor_only: true });
    await remark(rig, press, { title: "Handled", status: "rejected", reject_reason: "ok" });
    await remark(rig, lathe, { title: "Door sticks" });
    const caps = await seed(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Caps jam",
      status: "new",
      reporter_id: null,
    });
    renderAt(rig, "/requests");
    const tabs = await screen.findByRole("tablist", { name: "Request status" }, SLOW);
    // the status tabs count requests only; Remarks comes last and has no count
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((t) => t.textContent),
    ).toEqual(["New1", "Accepted0", "Merged0", "Rejected0", "Remarks"]);
    fireEvent.click(within(tabs).getByRole("tab", { name: "Remarks" }));
    const table = await screen.findByRole("table", { name: "Remarks" }, SLOW);
    expect(screen.queryByRole("table", { name: "Requests" })).toBeNull();
    expect(
      within(screen.getByRole("tablist", { name: "Request status" }))
        .getByRole("tab", { name: "Remarks" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    // newest first, a rejected one too; nothing floor-only, and not the request
    expect(rowTitles(table)).toEqual(["Door sticks", "Handled", "Belt squeaks"]);
    expect(table.textContent).not.toContain("Guard is loose");
    expect(table.textContent).not.toContain("Caps jam");
    expect(within(table).queryByTestId("remark-floor-only")).toBeNull();
    const first = within(table).getAllByRole("row")[1] as HTMLElement;
    expect(first.textContent).toContain("Lathe 2");
    expect(first.textContent).not.toContain("Someone");
    expect(first.textContent).toContain("New");
    expect(within(table).getAllByRole("row")[2]?.textContent).toContain("Rejected");
    expect(within(first).getByRole("link", { name: "Door sticks" }).getAttribute("href")).toMatch(
      /^\/requests\/[0-9A-Z]{26}$/,
    );
    // back to the status tabs: the request is there, the remarks are not
    fireEvent.click(within(screen.getByRole("tablist")).getByRole("tab", { name: /^New/ }));
    const requests = await screen.findByRole("table", { name: "Requests" }, SLOW);
    expect(rowTitles(requests)).toEqual(["Caps jam"]);
    expect(within(requests).getByRole("link", { name: "Caps jam" }).getAttribute("href")).toBe(
      `/requests/${caps}`,
    );
  });

  it("technician: a Requests | Remarks switch; a floor-only remark shows with its tag and no remark is in Requests", async () => {
    const rig = await createRig(1691, "technician");
    const press = await asset(rig);
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, press, { title: "Guard is loose", floor_only: true });
    await seed(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Caps jam",
      status: "new",
      reporter_id: null,
    });
    renderAt(rig, "/requests");
    const switcher = await screen.findByRole("tablist", { name: "Requests or remarks" }, SLOW);
    expect(
      within(switcher)
        .getAllByRole("tab")
        .map((t) => t.textContent),
    ).toEqual(["Requests", "Remarks"]);
    const requests = await screen.findByRole("table", { name: "Requests" });
    expect(rowTitles(requests)).toEqual(["Caps jam"]);
    fireEvent.click(within(switcher).getByRole("tab", { name: "Remarks" }));
    const table = await screen.findByRole("table", { name: "Remarks" }, SLOW);
    expect(rowTitles(table)).toEqual(["Guard is loose", "Belt squeaks"]);
    expect(within(table).getAllByTestId("remark-floor-only")).toHaveLength(1);
    expect(
      within(within(table).getAllByRole("row")[1] as HTMLElement).getByTestId("remark-floor-only"),
    ).toBeTruthy();
    // and back
    fireEvent.click(
      within(screen.getByRole("tablist", { name: "Requests or remarks" })).getByRole("tab", {
        name: "Requests",
      }),
    );
    expect(await screen.findByRole("table", { name: "Requests" }, SLOW)).toBeTruthy();
  });

  it("operator: a My requests | Remarks switch; Remarks lists the site's remarks (a colleague's too), My requests requests only", async () => {
    const rig = await createRig(1692, "operator");
    const press = await asset(rig);
    await remark(rig, press, { title: "Colleague's remark" });
    await remark(rig, press, { title: "Colleague's floor-only remark", floor_only: true });
    await rig.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: SITE_1,
        asset_id: press,
        title: "Caps jam",
        status: "new",
        reporter_id: rig.person.actor_id,
      },
    });
    await rig.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: SITE_1,
        asset_id: press,
        kind: "remark",
        floor_only: false,
        title: "My own remark",
        status: "new",
        reporter_id: rig.person.actor_id,
      },
    });
    await rig.loop.syncNow();
    renderAt(rig, "/requests");
    await screen.findByRole("heading", { level: 1, name: "My requests" }, SLOW);
    const switcher = screen.getByRole("tablist", { name: "Requests or remarks" });
    expect(
      within(switcher)
        .getAllByRole("tab")
        .map((t) => t.textContent),
    ).toEqual(["My requests", "Remarks"]);
    expect(
      within(switcher).getByRole("tab", { name: "My requests" }).getAttribute("aria-selected"),
    ).toBe("true");
    // My requests: requests only
    const mine = await screen.findByRole("table", { name: "My requests" }, SLOW);
    expect(rowTitles(mine)).toEqual(["Caps jam"]);
    // Remarks: the site's remarks, each with its state and the name it carries; floor-only tagged
    fireEvent.click(within(switcher).getByRole("tab", { name: "Remarks" }));
    const table = await screen.findByRole("table", { name: "Remarks" }, SLOW);
    expect(screen.getByRole("heading", { level: 1, name: "Remarks" })).toBeTruthy();
    expect(screen.queryByRole("table", { name: "My requests" })).toBeNull();
    expect(rowTitles(table).sort()).toEqual([
      "Colleague's floor-only remark",
      "Colleague's remark",
      "My own remark",
    ]);
    expect(table.textContent).not.toContain("Caps jam");
    expect(table.textContent).toContain("Rosa");
    expect(table.textContent).not.toContain("Someone");
    for (const row of within(table).getAllByRole("row").slice(1)) {
      expect(row.textContent).toContain("New");
    }
    expect(within(table).getAllByTestId("remark-floor-only")).toHaveLength(1);
    expect(
      within(screen.getByRole("tablist", { name: "Requests or remarks" }))
        .getByRole("tab", { name: "Remarks" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    // and back
    fireEvent.click(
      within(screen.getByRole("tablist", { name: "Requests or remarks" })).getByRole("tab", {
        name: "My requests",
      }),
    );
    expect(rowTitles(await screen.findByRole("table", { name: "My requests" }, SLOW))).toEqual([
      "Caps jam",
    ]);
  });

  it("operator: «All remarks» of a machine opens the list, narrowed to it, with the switch back to My requests", async () => {
    const rig = await createRig(1693, "operator");
    const press = await asset(rig);
    const lathe = await asset(rig, "Lathe 2");
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, press, { title: "Guard is loose", floor_only: true });
    await remark(rig, lathe, { title: "Door sticks" });
    renderAt(rig, remarksListPath(press));
    const table = await screen.findByRole("table", { name: "Remarks" }, SLOW);
    expect(rowTitles(table)).toEqual(["Guard is loose", "Belt squeaks"]);
    // an operator reads a colleague's floor-only remark, and the name it carries (no person row to read)
    expect(within(table).getAllByTestId("remark-floor-only")).toHaveLength(1);
    expect(table.textContent).toContain("Rosa");
    expect(table.textContent).not.toContain("Someone");
    const switcher = screen.getByRole("tablist", { name: "Requests or remarks" });
    expect(
      within(switcher)
        .getAllByRole("tab")
        .map((t) => t.textContent),
    ).toEqual(["My requests", "Remarks"]);
    expect(screen.getByTestId("asset-filter").textContent).toContain("Press 4");
    // the way back keeps the machine
    fireEvent.click(within(switcher).getByRole("tab", { name: "My requests" }));
    await screen.findByRole("heading", { level: 1, name: "My requests" }, SLOW);
    expect(screen.getByTestId("asset-filter").textContent).toContain("Press 4");
    expect(screen.queryByRole("table", { name: "Remarks" })).toBeNull();
  });

  it("technician: the machine's remarks only, and Show all keeps the list on remarks", async () => {
    const rig = await createRig(1694, "technician");
    const press = await asset(rig);
    const lathe = await asset(rig, "Lathe 2");
    await remark(rig, press, { title: "Belt squeaks" });
    await remark(rig, lathe, { title: "Door sticks" });
    renderAt(rig, remarksListPath(press));
    const table = await screen.findByRole("table", { name: "Remarks" }, SLOW);
    expect(rowTitles(table)).toEqual(["Belt squeaks"]);
    const all = within(screen.getByTestId("asset-filter")).getByRole("link", { name: "Show all" });
    expect(all.getAttribute("href")).toBe("/requests?kind=remark");
    fireEvent.click(all);
    await waitFor(() => {
      expect(rowTitles(screen.getByRole("table", { name: "Remarks" }))).toEqual([
        "Door sticks",
        "Belt squeaks",
      ]);
    });
  });

  it("an empty site says so", async () => {
    const rig = await createRig(1695, "manager");
    renderAt(rig, "/requests?kind=remark");
    expect(await screen.findByText("No remarks to show.", {}, SLOW)).toBeTruthy();
  });
});

describe("the machine page's Tell the mechanic button", { timeout: SLOW_MS }, () => {
  it("everyone who may report has it, beside Report a problem — in the bar or in its ⋯; a viewer has no bar", async () => {
    // Contracts §183.4: from 900 px the bar shows the first three buttons; the rest are in ⋯
    for (const [seedNo, role, inBar] of [
      [1696, "operator", true],
      [1697, "technician", false],
      [1698, "manager", false],
      [1699, "viewer", null],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const press = await asset(rig);
      const view = renderAt(rig, `/assets/${press}`);
      await screen.findByRole("heading", { level: 1, name: "Press 4" }, SLOW);
      const bar = screen.queryByTestId("asset-actions");
      if (inBar === null) {
        expect(bar, role).toBeNull();
        view.unmount();
        continue;
      }
      const report = within(bar as HTMLElement).getByRole("link", { name: "Report a problem" });
      expect(report.getAttribute("href"), role).toBe(`/requests/new?asset=${press}`);
      if (inBar) {
        expect(
          within(bar as HTMLElement)
            .getByTestId("asset-remark")
            .getAttribute("href"),
          role,
        ).toBe(`/remarks/new?asset=${press}`);
      } else {
        expect(within(bar as HTMLElement).queryByTestId("asset-remark"), role).toBeNull();
        fireEvent.click(within(bar as HTMLElement).getByTestId("asset-more"));
        expect(
          within(screen.getByTestId("asset-more-sheet")).getByTestId("asset-remark").textContent,
          role,
        ).toBe("Tell the mechanic");
      }
      view.unmount();
    }
  });
});

// ----- the mechanic's «Seen» (contracts §166) -----

/**
 * A remark written by another operator ("Olga", a node of her own), so that neither the rig's
 * person nor the stand's system admin ("Rosa") is its writer and both may mark it Seen.
 */
async function olgasRemark(
  rig: Rig,
  assetId: string,
  title = "Belt squeaks",
  seed = 1,
): Promise<string> {
  const olga = await testkit.createTestNode({
    seed: 9000 + seed + commentsSeed++,
    actor: testkit.actor(`olga${seed}${commentsSeed}`, "operator", [SITE_1]),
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
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}
let commentsSeed = 0;

/** A «Seen» appended by the stand's system admin ("Rosa", an administrator) on a remark. */
async function seenByRosa(rig: Rig, remarkId: string, name = "Rosa"): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("comment", id, "append", {
      entity: "request",
      entity_id: remarkId,
      body: "Seen",
      kind: "seen",
      by_name: name,
      by: system.actor.actor_id,
      at: rig.clock.now(),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const commentsOf = (rig: Rig) =>
  [...rig.authority.store.scan("comment")].flatMap((s) => (s.cls === "row" ? [s] : []));

/** A comment row as the replica holds it, for the pure helpers. */
function row(id: string, by: string, at: number, extra: Record<string, unknown> = {}): AppendRow {
  return {
    cls: "row",
    entity: "comment",
    entity_id: id,
    op_id: `op-${id}`,
    hlc: String(at),
    actor_id: by,
    fields: {
      entity: "request",
      entity_id: "REMARK",
      body: "Seen",
      kind: "seen",
      by,
      at,
      ...extra,
    },
    retracted_by: null,
  };
}

/** An operator's own remark on `assetId`, written by the rig person and synced. */
async function ownRemark(rig: Rig, assetId: string, title = "Belt squeaks"): Promise<string> {
  const { entity_id } = await rig.node.localWrite({
    entity: "request",
    kind: "create",
    payload: {
      site_id: SITE_1,
      asset_id: assetId,
      kind: "remark",
      floor_only: false,
      title,
      status: "new",
      reporter_id: rig.person.actor_id,
    },
  });
  await rig.loop.syncNow();
  return entity_id;
}

describe("reading the answer (contracts §166.1, §166.6)", () => {
  const names = new Map([["tom", "Tom"]]);

  it("each person's first «Seen» counts, a repeat by the same person adds nothing", () => {
    const rows: EntityState[] = [
      row("c3", "mia", 3000, { by_name: "Mia" }),
      row("c1", "tom", 1000),
      row("c2", "tom", 2000),
    ];
    expect(firstSeenRows(rows, "REMARK").map((r) => r.entity_id)).toEqual(["c1", "c3"]);
    expect(hasSeen(rows, "REMARK", "tom")).toBe(true);
    expect(hasSeen(rows, "REMARK", "zed")).toBe(false);
    expect(hasSeen(rows, "REMARK", null)).toBe(false);
    expect(remarkAnswer("REMARK", "new", rows, names)).toEqual({
      kind: "seen",
      name: "Tom",
      at: 1000,
      more: 1,
    });
  });

  it("the name is the person's row, else the row's own snapshot, else none; nothing for another remark, a retracted row or a plain comment", () => {
    const rows: EntityState[] = [row("c1", "mia", 1000, { by_name: "Mia" })];
    expect(remarkAnswer("REMARK", "new", rows, names)?.name).toBe("Mia");
    expect(seenName(row("c2", "zed", 1, { by_name: undefined }), names)).toBeNull();
    expect(seenName(row("c2", "zed", 1, { by_name: "" }), names)).toBeNull();
    expect(remarkAnswer("OTHER", "new", rows, names)).toBeNull();
    const retracted = { ...row("c1", "tom", 1000), retracted_by: "c9" } as EntityState;
    expect(remarkAnswer("REMARK", "new", [retracted], names)).toBeNull();
    const plain = row("c1", "tom", 1000, { kind: undefined });
    expect(remarkAnswer("REMARK", "new", [plain], names)).toBeNull();
    // only a new remark carries the line; the page's status says the rest
    expect(remarkAnswer("REMARK", "rejected", rows, names)).toBeNull();
    expect(remarkAnswer("REMARK", "accepted", rows, names)).toBeNull();
  });
});

describe("the Seen button on the remark's page", { timeout: SLOW_MS }, () => {
  it("technician: one tap writes one «Seen» comment with their name, the button reads pressed, a second tap writes nothing", async () => {
    const rig = await createRig(1700, "technician");
    const press = await asset(rig);
    const id = await remark(rig, press, { title: "Belt squeaks" });
    renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    const bar = within(page).getByTestId("req-actions");
    const button = within(bar).getByRole("button", { name: "Seen" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    // no triage bar: Seen and Fixed… are all a technician has on someone's remark
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Seen", "Fixed…"]);
    fireEvent.click(button);
    await waitFor(() => expect(commentsOf(rig)).toHaveLength(1), SLOW);
    const me = rig.authority.store.get("person", rig.person.actor_id);
    const mine = me?.cls === "editable" ? me.fields.name : undefined;
    expect(commentsOf(rig)[0]?.fields).toMatchObject({
      entity: "request",
      entity_id: id,
      body: "Seen",
      kind: "seen",
      by: rig.person.actor_id,
      ...(typeof mine === "string" ? { by_name: mine } : {}),
    });
    await waitFor(() => {
      expect(
        within(screen.getByTestId("req-actions"))
          .getByRole("button", { name: "Seen" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    }, SLOW);
    // pressed is final: the button is off, a click changes nothing
    const pressed = within(screen.getByTestId("req-actions")).getByRole("button", { name: "Seen" });
    expect((pressed as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(pressed);
    await rig.loop.syncNow();
    expect(commentsOf(rig)).toHaveLength(1);
    // the line under the header, and the history draws it as a line of its own, not as a comment
    expect(screen.getByTestId("remark-answer-line").textContent).toMatch(/^Seen by .+ · .+/);
    expect(screen.getByTestId("req-history").textContent).toMatch(/ saw it/);
  });

  it("the buttons by role: a mechanic and a manager have it; a viewer and a colleague operator have not", async () => {
    for (const [seedNo, role, has] of [
      [1701, "technician", true],
      [1702, "manager", true],
      [1703, "viewer", false],
      [1704, "operator", false],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const press = await asset(rig);
      const id = await remark(rig, press);
      const view = renderAt(rig, `/requests/${id}`);
      const page = await screen.findByTestId("request", {}, SLOW);
      if (has) expect(within(page).getByRole("button", { name: "Seen" })).toBeTruthy();
      else expect(within(page).queryByRole("button", { name: "Seen" }), role).toBeNull();
      view.unmount();
    }
  });

  it("the writer of a remark has no Seen on it, a mechanic's own remark included", async () => {
    const rig = await createRig(1705, "technician");
    const press = await asset(rig);
    const own = await ownRemark(rig, press, "Mine");
    renderAt(rig, `/requests/${own}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    expect(within(page).queryByRole("button", { name: "Seen" })).toBeNull();
  });

  it("once the remark is answered the button is gone", async () => {
    const rig = await createRig(1708, "technician");
    const press = await asset(rig);
    const id = await remark(rig, press, { status: "rejected", reject_reason: "ok" });
    renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    expect(within(page).queryByRole("button", { name: "Seen" })).toBeNull();
  });

  it("the writer of the remark: «Seen by …» under the header (from the mechanic's name on the row), the history line once, no button", async () => {
    const rig = await createRig(1706, "operator");
    const press = await asset(rig);
    const own = await ownRemark(rig, press);
    await seenByRosa(rig, own, "Tomas");
    // the same mechanic's second press: still one line
    await seenByRosa(rig, own, "Tomas");
    renderAt(rig, `/requests/${own}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    const line = await screen.findByTestId("remark-answer-line", {}, SLOW);
    expect(line.textContent).toMatch(/^Seen by Tomas · /);
    expect(line.textContent).not.toContain("more");
    expect(within(page).queryByRole("button", { name: "Seen" })).toBeNull();
    expect(screen.getByTestId("req-history").textContent?.match(/Tomas saw it/g)).toHaveLength(1);
  });

  it("a second mechanic adds «and 1 more»", async () => {
    const rig = await createRig(1707, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press);
    await seenByRosa(rig, id, "Rosa");
    renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    expect((await screen.findByTestId("remark-answer-line", {}, SLOW)).textContent).toMatch(
      /^Seen by .+ · .+/,
    );
    fireEvent.click(within(page).getByRole("button", { name: "Seen" }));
    await waitFor(() => {
      expect(screen.getByTestId("remark-answer-line").textContent).toMatch(/ and 1 more$/);
    }, SLOW);
  });
});

describe("«Seen» on the scan landing and in the Remarks list", { timeout: SLOW_MS }, () => {
  it("technician: the row has Seen; a tap turns it into «Seen by …» on the row", async () => {
    const rig = await createRig(1710, "technician");
    const press = await asset(rig);
    await remark(rig, press, { title: "Belt squeaks" });
    renderAt(rig, `/assets/${press}?from=scan`);
    const list = await screen.findByTestId("landing-remarks", {}, SLOW);
    const rowEl = within(list).getByTestId("landing-remark-row");
    expect(within(rowEl).queryByTestId("landing-remark-answer")).toBeNull();
    fireEvent.click(within(rowEl).getByTestId("landing-remark-seen"));
    await waitFor(() => {
      expect(within(rowEl).getByTestId("landing-remark-answer").textContent).toMatch(
        /^Seen by .+ · /,
      );
    }, SLOW);
    expect(within(rowEl).getByTestId("landing-remark-seen").getAttribute("aria-pressed")).toBe(
      "true",
    );
    await waitFor(() => expect(commentsOf(rig)).toHaveLength(1), SLOW);
  });

  it("operator: a colleague's remark has no button; their own remark reads who saw it", async () => {
    const rig = await createRig(1711, "operator");
    const press = await asset(rig);
    await remark(rig, press, { title: "Colleague's" });
    const own = await ownRemark(rig, press, "Mine");
    await seenByRosa(rig, own, "Tomas");
    renderAt(rig, `/assets/${press}?from=scan`);
    const list = await screen.findByTestId("landing-remarks", {}, SLOW);
    expect(within(list).queryByTestId("landing-remark-seen")).toBeNull();
    const rows = within(list).getAllByTestId("landing-remark-row");
    const mine = rows.find((r) => r.textContent?.includes("Mine"));
    expect(within(mine as HTMLElement).getByTestId("landing-remark-answer").textContent).toMatch(
      /^Seen by Tomas · /,
    );
    const other = rows.find((r) => r.textContent?.includes("Colleague's"));
    expect(within(other as HTMLElement).queryByTestId("landing-remark-answer")).toBeNull();
  });

  it("the Remarks list says «Seen by …» beside the status of a new remark", async () => {
    const rig = await createRig(1712, "manager");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press, "Belt squeaks");
    await olgasRemark(rig, press, "Not yet seen");
    await seenByRosa(rig, id, "Tomas");
    renderAt(rig, "/requests?kind=remark");
    const table = await screen.findByRole("table", { name: "Remarks" }, SLOW);
    const notes = within(table).getAllByTestId("remark-row-answer");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.closest("tr")?.textContent).toContain("Belt squeaks");
  });
});
