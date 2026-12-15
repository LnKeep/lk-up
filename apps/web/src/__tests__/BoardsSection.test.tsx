// Contracts §160.6: the «Wall boards» block of Settings → Devices, over a scripted server. The list
// (name, hint, site, last contact, state — never a secret), Add a board (name and site) → the address
// shown once with Copy → gone after Done, Revoke asks first, a refusal shows its words, offline the
// block says it needs the server, and a server that does not know the route leaves the block out.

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
import { activateLocale } from "../i18n.ts";
import type { BoardInfo } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { BoardsSection } from "../pages/settings/BoardsSection.tsx";
import { createAdminRig, type FakeCall, type FakeReply, SITE_1, SITE_2 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const MIN = 60_000;
const SECRET = `lkboard_${"Ab3_-".repeat(8)}xyz`;
const ADDRESS = `https://plant.example:8420/board#t=${SECRET}`;
const SITES = [
  { id: SITE_1, name: "Main site" },
  { id: SITE_2, name: "Plant B" },
];

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

function board(over: Partial<BoardInfo> & Pick<BoardInfo, "id" | "name">): BoardInfo {
  return {
    site_id: SITE_1,
    site_name: "Main site",
    hint: "Ab3_",
    created_by: "A1",
    created_at: Date.now() - 60 * MIN,
    last_seen_at: null,
    revoked_at: null,
    revoked_by: null,
    ...over,
  };
}

/** The server's side of the block: the list, a make that appends, a revoke. */
function server(initial: BoardInfo[]) {
  const state = {
    boards: initial,
    refuse: null as { status: number; error: string } | null,
  };
  const api = (call: FakeCall): FakeReply => {
    if (call.path === "/api/admin/boards" && call.method === "GET") {
      return { status: 200, body: { boards: state.boards } };
    }
    if (state.refuse && call.method !== "GET") {
      return { status: state.refuse.status, body: { error: state.refuse.error } };
    }
    if (call.path === "/api/admin/boards" && call.method === "POST") {
      const body = call.body as { site_id: string; name: string };
      const made = board({
        id: "B-new",
        name: body.name,
        site_id: body.site_id,
        site_name: SITES.find((s) => s.id === body.site_id)?.name ?? null,
      });
      state.boards = [made, ...state.boards];
      return { status: 201, body: { board: made, url: ADDRESS } };
    }
    const del = /^\/api\/admin\/boards\/([^/]+)$/.exec(call.path);
    if (del && call.method === "DELETE") {
      state.boards = state.boards.map((b) =>
        b.id === del[1] ? { ...b, revoked_at: Date.now(), revoked_by: "A1" } : b,
      );
      return { status: 204 };
    }
    return undefined;
  };
  return { state, api };
}

async function open(api: (call: FakeCall) => FakeReply) {
  const rig = await createAdminRig(7601, { api });
  render(
    <rig.App
      path="/boards"
      routes={<Route path="/boards" element={<BoardsSection sites={SITES} />} />}
    />,
  );
  return rig;
}

beforeEach(async () => {
  await activateLocale("en");
  setOnline(true);
});
afterEach(() => {
  cleanup();
  clearSessionToken();
  setOnline(true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Settings → Devices → Wall boards (contracts §160.6)", () => {
  it("lists the boards with the site, the last contact and the state, and never a secret", async () => {
    const now = Date.now();
    const s = server([
      board({ id: "B4", name: "Hall A wall", last_seen_at: now - 30_000 }),
      board({ id: "B3", name: "Waiting wall", site_id: SITE_2, site_name: "Plant B" }),
      board({ id: "B2", name: "Quiet wall", last_seen_at: now - 20 * MIN }),
      board({ id: "B1", name: "Old wall", revoked_at: now - 10 * MIN, revoked_by: "A1" }),
    ]);
    await open(s.api);
    const rows = await screen.findAllByTestId("board-row");
    expect(rows.map((r) => [r.getAttribute("data-id"), r.getAttribute("data-state")])).toEqual([
      ["B4", "connected"],
      ["B3", "waiting"],
      ["B2", "silent"],
      ["B1", "revoked"],
    ]);
    const row = (name: string) =>
      screen.getAllByRole("row").find((r) => r.textContent?.includes(name)) as HTMLElement;
    expect(row("Hall A wall").textContent).toContain("Connected");
    expect(row("Hall A wall").textContent).toContain("Main site");
    expect(row("Hall A wall").textContent).toContain("lkboard_Ab3_…");
    expect(row("Waiting wall").textContent).toContain("Waiting for a screen");
    expect(row("Waiting wall").textContent).toContain("No contact yet");
    expect(row("Waiting wall").textContent).toContain("Plant B");
    expect(row("Quiet wall").textContent).toContain("Not heard from lately");
    expect(row("Old wall").textContent).toContain("Revoked");
    // a revoked board has no Revoke; the others have
    expect(within(row("Old wall")).queryByTestId("board-revoke")).toBeNull();
    expect(screen.getAllByTestId("board-revoke")).toHaveLength(3);
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it("says there are no boards yet", async () => {
    await open(server([]).api);
    expect((await screen.findByTestId("boards-empty")).textContent).toBe("No boards yet.");
  });

  it("Add a board needs a name and a site, then shows the address once with Copy, and not again after Done", async () => {
    const written: string[] = [];
    vi.stubGlobal("navigator", {
      ...window.navigator,
      onLine: true,
      clipboard: {
        writeText: async (text: string) => {
          written.push(text);
        },
      },
    });
    const s = server([]);
    const rig = await open(s.api);
    fireEvent.click(await screen.findByTestId("board-add"));
    const dialog = await screen.findByTestId("board-add-dialog");
    const confirm = within(dialog).getByTestId("board-add-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByTestId("board-name"), {
      target: { value: "  Hall A wall " },
    });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByTestId("board-site"), { target: { value: SITE_2 } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    const issued = await screen.findByTestId("board-issued");
    expect((within(issued).getByTestId("board-url") as HTMLInputElement).value).toBe(ADDRESS);
    expect(issued.textContent).toContain("Open it once on the screen. It is not shown again");
    expect(rig.calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body])).toEqual([
      ["/api/admin/boards", { site_id: SITE_2, name: "Hall A wall" }],
    ]);
    // the list was read again and shows the new board, with its hint, not the address
    await waitFor(() => expect(screen.getAllByTestId("board-row")).toHaveLength(1));
    expect(screen.getByTestId("board-row").textContent).toContain("Hall A wall");
    // Copy puts the whole address on the clipboard
    fireEvent.click(within(issued).getByTestId("board-copy"));
    await waitFor(() => expect(written).toEqual([ADDRESS]));
    expect((await within(issued).findByTestId("board-copy")).textContent).toBe("Copied");
    // Done: the address is gone from the page for good
    fireEvent.click(within(issued).getByTestId("board-done"));
    expect(screen.queryByTestId("board-issued")).toBeNull();
    expect(document.body.textContent).not.toContain(SECRET);
    expect(
      (screen.getByTestId("boards").querySelector("input") as HTMLInputElement | null)?.value ?? "",
    ).not.toContain(SECRET);
  });

  it("offers the only site without asking and words a refusal", async () => {
    const s = server([]);
    s.state.refuse = { status: 400, error: "invalid" };
    const rig = await createAdminRig(7602, { api: s.api });
    render(
      <rig.App
        path="/boards"
        routes={
          <Route
            path="/boards"
            element={<BoardsSection sites={[{ id: SITE_1, name: "Main site" }]} />}
          />
        }
      />,
    );
    fireEvent.click(await screen.findByTestId("board-add"));
    const dialog = await screen.findByTestId("board-add-dialog");
    expect((within(dialog).getByTestId("board-site") as HTMLSelectElement).value).toBe(SITE_1);
    fireEvent.change(within(dialog).getByTestId("board-name"), { target: { value: "Wall" } });
    fireEvent.click(within(dialog).getByTestId("board-add-confirm"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The server refused the request (invalid).",
    );
    expect(screen.queryByTestId("board-issued")).toBeNull();
  });

  it("Revoke asks first; cancel changes nothing; confirming revokes and reads the list again", async () => {
    const s = server([board({ id: "B1", name: "Hall A wall", last_seen_at: Date.now() })]);
    const rig = await open(s.api);
    fireEvent.click(await screen.findByTestId("board-revoke"));
    const dialog = await screen.findByTestId("board-revoke-dialog");
    expect(within(dialog).getByRole("heading").textContent).toBe("Revoke “Hall A wall”?");
    expect(dialog.textContent).toContain("“not authorised”");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("board-revoke-dialog")).toBeNull();
    expect(rig.calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByTestId("board-revoke"));
    fireEvent.click(await screen.findByTestId("board-revoke-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("board-row").getAttribute("data-state")).toBe("revoked"),
    );
    expect(screen.queryByTestId("board-revoke")).toBeNull();
    expect(rig.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
      "/api/admin/boards/B1",
    ]);
  });

  it("words a refusal of Revoke", async () => {
    const s = server([board({ id: "B1", name: "Hall A wall" })]);
    s.state.refuse = { status: 404, error: "not_found" };
    await open(s.api);
    fireEvent.click(await screen.findByTestId("board-revoke"));
    fireEvent.click(await screen.findByTestId("board-revoke-confirm"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The server refused the request (not_found).",
    );
  });

  it("offline, says the block needs the server and asks for nothing", async () => {
    setOnline(false);
    const rig = await createAdminRig(7603);
    render(
      <rig.App
        path="/boards"
        routes={<Route path="/boards" element={<BoardsSection sites={SITES} />} />}
      />,
    );
    expect((await screen.findByTestId("boards-offline")).textContent).toBe(
      "Boards need the server.",
    );
    expect(screen.queryByTestId("board-add")).toBeNull();
    expect(rig.calls).toEqual([]);
  });

  it("leaves the block out when the server does not know the route (an older server)", async () => {
    const rig = await open(() => undefined);
    await waitFor(() => expect(rig.calls.length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.queryByTestId("boards")).toBeNull());
  });
});
