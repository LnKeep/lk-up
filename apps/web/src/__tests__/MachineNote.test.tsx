// The machine's pinned note (contracts §153) against the in-process authority on the real matrix:
// the note sits first on the asset page, above the scan landing, for every role; a technician and a
// manager add, edit and clear it (one update, the trimmed text or null; an unchanged text writes
// nothing; offline the write queues and shows at once); an operator and a viewer read it and are
// offered nothing; a machine without a note shows a quiet button to the roles that write, and
// nothing to the others.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const NOTE = "Belt slips cold.\nRun it empty for two minutes first.";

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

/** An asset created by the stand's system admin (someone else), pulled into the rig. */
async function seedAsset(rig: Rig, extra: Record<string, unknown> = {}): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("asset", id, "create", {
      site_id: SITE_1,
      name: "Filler",
      code: "F-1",
      ...extra,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** Only what the operator's landing asks of the server: the health probe and an unreachable count. */
function fakeServer(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.9.0",
          schema_v: 1,
          instance_id: INSTANCE,
          epoch: "e",
          fingerprint: "sha256:x",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  });
}

const noteOf = (rig: Rig, id: string): unknown =>
  rig.authority.store.get("asset", id)?.fields.machine_note ?? null;

const pendingOps = async (rig: Rig) =>
  (await rig.db.outbox()).filter((r) => r.status === "pending");

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the note first, per role (contracts §153.4)", { timeout: 30_000 }, () => {
  it("a technician: the note above the landing, line breaks kept, Edit note saves one update", async () => {
    const rig = await createRig(1530, "technician");
    fakeServer();
    const press = await seedAsset(rig, { machine_note: NOTE });
    renderAt(rig, `/assets/${press}?from=scan`);
    const note = await screen.findByTestId("machine-note", {}, SLOW);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    // first: before the landing, which comes before the facts
    expect(note.compareDocumentPosition(landing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      screen.getByTestId("asset").querySelector(".machine-note + .scan-landing"),
    ).not.toBeNull();
    expect(within(note).getByRole("heading", { name: "Machine note" })).toBeTruthy();
    expect(within(note).getByTestId("machine-note-text").textContent).toBe(NOTE);

    fireEvent.click(within(note).getByTestId("machine-note-edit"));
    const input = within(note).getByTestId("machine-note-input") as HTMLTextAreaElement;
    expect(input.value).toBe(NOTE);
    expect(input.maxLength).toBe(2000);
    expect(input.placeholder).toBe("What misbehaves, what to do before start");
    fireEvent.change(input, { target: { value: "  Belt slips cold. Run it empty first.  " } });
    fireEvent.click(within(note).getByTestId("machine-note-save"));
    await waitFor(
      () => expect(noteOf(rig, press)).toBe("Belt slips cold. Run it empty first."),
      SLOW,
    );
    // the editor closed and shows the new text; nothing else of the asset moved
    await waitFor(() =>
      expect(within(note).getByTestId("machine-note-text").textContent).toBe(
        "Belt slips cold. Run it empty first.",
      ),
    );
    expect(within(note).queryByTestId("machine-note-input")).toBeNull();
    expect(rig.authority.store.get("asset", press)?.fields.name).toBe("Filler");
  });

  it("an unchanged text and Cancel write nothing; an empty text clears the note", async () => {
    const rig = await createRig(1531, "technician");
    fakeServer();
    const press = await seedAsset(rig, { machine_note: "Check the guard." });
    renderAt(rig, `/assets/${press}`);
    const note = await screen.findByTestId("machine-note", {}, SLOW);
    // unchanged (even with stray spaces): closes, no op
    fireEvent.click(within(note).getByTestId("machine-note-edit"));
    fireEvent.change(within(note).getByTestId("machine-note-input"), {
      target: { value: "  Check the guard.  " },
    });
    fireEvent.click(within(note).getByTestId("machine-note-save"));
    await waitFor(() => expect(within(note).queryByTestId("machine-note-input")).toBeNull());
    // Cancel throws the draft away
    fireEvent.click(within(note).getByTestId("machine-note-edit"));
    fireEvent.change(within(note).getByTestId("machine-note-input"), {
      target: { value: "Other" },
    });
    fireEvent.click(within(note).getByRole("button", { name: "Cancel" }));
    expect(within(note).getByTestId("machine-note-text").textContent).toBe("Check the guard.");
    expect(await pendingOps(rig)).toEqual([]);
    expect(noteOf(rig, press)).toBe("Check the guard.");

    // an empty text clears it: null, and the block is the quiet button only
    fireEvent.click(within(note).getByTestId("machine-note-edit"));
    fireEvent.change(within(note).getByTestId("machine-note-input"), { target: { value: "   " } });
    fireEvent.click(within(note).getByTestId("machine-note-save"));
    await waitFor(() => expect(noteOf(rig, press)).toBeNull(), SLOW);
    // Contracts §183.1: with no note, the quiet button moves down to the Details row.
    const empty = await screen.findByTestId("machine-note");
    await waitFor(() => expect(empty.getAttribute("data-empty")).toBe("true"));
    expect(within(empty).queryByTestId("machine-note-text")).toBeNull();
    expect(within(empty).getByRole("button", { name: "Add a machine note" })).toBeTruthy();
    expect(screen.getByTestId("asset-section-details").contains(empty)).toBe(true);
  });

  it("no note yet: a technician sees Add a machine note on the asset page and adds one", async () => {
    const rig = await createRig(1532, "technician");
    fakeServer();
    const press = await seedAsset(rig);
    renderAt(rig, `/assets/${press}`);
    const note = await screen.findByTestId("machine-note", {}, SLOW);
    expect(note.getAttribute("data-empty")).toBe("true");
    expect(within(note).queryByRole("heading")).toBeNull();
    // Contracts §183.1: no note written yet, so the button sits under the facts in Details.
    expect(screen.getByTestId("asset-section-details").contains(note)).toBe(true);
    fireEvent.click(within(note).getByRole("button", { name: "Add a machine note" }));
    fireEvent.change(within(note).getByTestId("machine-note-input"), {
      target: { value: "Greased on Mondays." },
    });
    fireEvent.click(within(note).getByTestId("machine-note-save"));
    await waitFor(() => expect(noteOf(rig, press)).toBe("Greased on Mondays."), SLOW);
    // a written note stays first (§153): it moves above the rows
    await waitFor(() => {
      const written = screen.getByTestId("machine-note");
      expect(written.getAttribute("data-empty")).toBeNull();
      expect(screen.getByTestId("asset-section-details").contains(written)).toBe(false);
      expect(within(written).getByRole("button", { name: "Edit note" })).toBeTruthy();
    });
  });

  it("a manager edits it too, and the manager's landing stays below the note", async () => {
    const rig = await createRig(1533, "manager");
    fakeServer();
    const press = await seedAsset(rig, { machine_note: "Old text" });
    renderAt(rig, `/assets/${press}?from=scan`);
    const note = await screen.findByTestId("machine-note", {}, SLOW);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("manager");
    expect(note.compareDocumentPosition(landing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(note).getByRole("button", { name: "Edit note" }));
    fireEvent.change(within(note).getByTestId("machine-note-input"), {
      target: { value: "New text" },
    });
    fireEvent.click(within(note).getByTestId("machine-note-save"));
    await waitFor(() => expect(noteOf(rig, press)).toBe("New text"), SLOW);
  });

  it("an operator reads it above Report a problem and is offered nothing to edit", async () => {
    const rig = await createRig(1534, "operator");
    fakeServer();
    const press = await seedAsset(rig, { machine_note: NOTE });
    renderAt(rig, `/assets/${press}?from=scan`);
    const note = await screen.findByTestId("machine-note", {}, SLOW);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("operator");
    expect(within(note).getByTestId("machine-note-text").textContent).toBe(NOTE);
    expect(note.compareDocumentPosition(landing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(landing).getByRole("link", { name: "Report a problem" })).toBeTruthy();
    expect(within(note).queryByRole("button")).toBeNull();
  });

  it("a viewer reads it, read-only; a machine without a note shows no block to an operator or a viewer", async () => {
    const viewer = await createRig(1535, "viewer");
    fakeServer();
    const press = await seedAsset(viewer, { machine_note: "Wear gloves." });
    renderAt(viewer, `/assets/${press}`);
    const note = await screen.findByTestId("machine-note", {}, SLOW);
    expect(within(note).getByTestId("machine-note-text").textContent).toBe("Wear gloves.");
    expect(within(note).queryByRole("button")).toBeNull();
  });

  it("no note, no right to write it: no block at all", async () => {
    for (const [seed, role] of [
      [1536, "operator"],
      [1537, "viewer"],
    ] as const) {
      const rig = await createRig(seed, role);
      fakeServer();
      const press = await seedAsset(rig);
      const view = renderAt(rig, `/assets/${press}`);
      expect(await screen.findByRole("heading", { level: 1, name: "Filler" }, SLOW)).toBeTruthy();
      expect(screen.queryByTestId("machine-note")).toBeNull();
      view.unmount();
      vi.restoreAllMocks();
    }
  });

  it("offline: the save queues, the note shows at once, and it reaches the server on the next sync", async () => {
    const rig = await createRig(1538, "technician");
    fakeServer();
    const press = await seedAsset(rig);
    renderAt(rig, `/assets/${press}?from=scan`);
    const note = await screen.findByTestId("machine-note", {}, SLOW);
    rig.flags.offline = true;
    fireEvent.click(within(note).getByRole("button", { name: "Add a machine note" }));
    fireEvent.change(within(note).getByTestId("machine-note-input"), {
      target: { value: "Offline note" },
    });
    fireEvent.click(within(note).getByTestId("machine-note-save"));
    // the written note moves above the rows (a new element), at once
    await waitFor(() =>
      expect(screen.getByTestId("machine-note-text").textContent).toBe("Offline note"),
    );
    expect(noteOf(rig, press)).toBeNull();
    await waitFor(async () => expect(await pendingOps(rig)).toHaveLength(1));
    // back online: the page's own sync loop pushes the queued update
    rig.flags.offline = false;
    rig.clock.advance(1000);
    globalThis.dispatchEvent(new Event("online"));
    await waitFor(() => expect(noteOf(rig, press)).toBe("Offline note"), SLOW);
  });
});
