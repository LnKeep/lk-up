// Contracts §158.8: the «Calendar link» section of Settings → My notifications, over a scripted
// server. Not set up → Create calendar link → the address shown once with Copy → the section then
// says only that the link is on (since, last read), never the address; Make a new link and Turn off
// the link ask first; a refusal shows its words; offline the section says it needs the server; a
// server that does not know the route leaves the section out.

import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { CalendarLinkState } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { MyNotificationsPage } from "../pages/settings/MyNotificationsPage.tsx";
import { createAdminRig, type FakeCall, type FakeReply } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const URL_ONE = `https://plant.example:8420/api/calendar/lkup_${"Ab".repeat(21)}C.ics`;
const URL_TWO = `https://plant.example:8420/api/calendar/lkup_${"Cd".repeat(21)}E.ics`;
const MADE = Date.UTC(2026, 9, 4, 15, 0);
const READ = Date.UTC(2026, 9, 5, 9, 30);

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

/** The server's side of the section: one person's link, the notifications page's other call answered. */
function server() {
  const state = {
    link: { active: false, created_at: null, last_used_at: null } as CalendarLinkState,
    next: URL_ONE,
    refuse: null as { status: number; error: string } | null,
  };
  const api = (call: FakeCall): FakeReply => {
    if (call.path === "/api/session/notifications") {
      return {
        status: 200,
        body: {
          telegram: { state: "off", bot_username: null, linked: false, linked_at: null },
          prefs: {},
          email: { state: "off", address: null },
          email_prefs: {},
        },
      };
    }
    if (call.path !== "/api/session/calendar-link") return undefined;
    if (call.method === "GET") return { status: 200, body: state.link };
    if (state.refuse) return { status: state.refuse.status, body: { error: state.refuse.error } };
    if (call.method === "POST") {
      state.link = { active: true, created_at: MADE, last_used_at: null };
      return { status: 201, body: { url: state.next, created_at: MADE } };
    }
    if (call.method === "DELETE") {
      state.link = { active: false, created_at: null, last_used_at: null };
      return { status: 204 };
    }
    return undefined;
  };
  return { state, api };
}

async function open(api: (call: FakeCall) => FakeReply) {
  const rig = await createAdminRig(262, { role: "technician", sites: undefined, api });
  render(
    <rig.App
      path="/settings/my-notifications"
      routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
    />,
  );
  return rig;
}

describe("Settings → My notifications → Calendar link (contracts §158.8)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setOnline(true);
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    setOnline(true);
  });

  it("creates the link, shows the address once with Copy, and afterwards only that it is on", async () => {
    const s = server();
    let copied = "";
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    const rig = await open(s.api);
    fireEvent.click(await screen.findByTestId("calendar-link-create"));
    const field = (await screen.findByTestId("calendar-link-url")) as HTMLInputElement;
    expect(field.value).toBe(URL_ONE);
    expect(field.readOnly).toBe(true);
    expect(screen.getByText(/Shown once\./)).toBeTruthy();
    expect(screen.getByTestId("calendar-link-on").textContent).toBe("Active");
    expect(rig.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
      "/api/session/calendar-link",
    ]);

    fireEvent.click(screen.getByTestId("calendar-link-copy"));
    await waitFor(() =>
      expect(screen.getByTestId("calendar-link-copy").textContent).toBe("Copied"),
    );
    expect(copied).toBe(URL_ONE);

    // Done hides the address; the section only says it is on, with the dates, and offers no address
    fireEvent.click(screen.getByTestId("calendar-link-done"));
    expect(screen.queryByTestId("calendar-link-url")).toBeNull();
    expect(screen.getByTestId("calendar-link-state").textContent).toContain("On since");
    expect(screen.getByTestId("calendar-link-state").textContent).toContain(
      "Not read by a calendar yet.",
    );
    expect(document.body.textContent).not.toContain("lkup_");
    expect(screen.queryByTestId("calendar-link-create")).toBeNull();
  });

  it("shows when the link was last read", async () => {
    const s = server();
    s.state.link = { active: true, created_at: MADE, last_used_at: READ };
    await open(s.api);
    const line = (await screen.findByTestId("calendar-link-state")).textContent ?? "";
    expect(line).toContain("On since");
    expect(line).toContain("Last read");
    expect(line).not.toContain("Not read");
  });

  it("makes a new link only after asking, and shows the new address once", async () => {
    const s = server();
    s.state.link = { active: true, created_at: MADE, last_used_at: null };
    s.state.next = URL_TWO;
    const rig = await open(s.api);
    fireEvent.click(await screen.findByTestId("calendar-link-renew"));
    expect(
      await screen.findByText("The calendar apps that use the old link stop updating."),
    ).toBeTruthy();
    expect(rig.calls.some((c) => c.method === "POST")).toBe(false);
    // Cancel changes nothing
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" }).at(-1) as HTMLElement);
    expect(screen.queryByTestId("calendar-link-confirm")).toBeNull();
    expect(rig.calls.some((c) => c.method === "POST")).toBe(false);

    fireEvent.click(screen.getByTestId("calendar-link-renew"));
    fireEvent.click(await screen.findByTestId("calendar-link-confirm-yes"));
    const field = (await screen.findByTestId("calendar-link-url")) as HTMLInputElement;
    expect(field.value).toBe(URL_TWO);
    expect(screen.queryByTestId("calendar-link-confirm")).toBeNull();
  });

  it("turns the link off only after asking, and goes back to Create", async () => {
    const s = server();
    s.state.link = { active: true, created_at: MADE, last_used_at: READ };
    const rig = await open(s.api);
    fireEvent.click(await screen.findByTestId("calendar-link-off"));
    expect(await screen.findByText(/stop updating\. You can make a new link later\./)).toBeTruthy();
    expect(rig.calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByTestId("calendar-link-confirm-yes"));
    expect(await screen.findByTestId("calendar-link-create")).toBeTruthy();
    expect(rig.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(screen.queryByTestId("calendar-link-on")).toBeNull();
  });

  it("says why a link was refused: a shared tablet, too many links", async () => {
    const s = server();
    s.state.refuse = { status: 403, error: "forbidden" };
    await open(s.api);
    fireEvent.click(await screen.findByTestId("calendar-link-create"));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "A shared tablet has no calendar",
    );
    expect(screen.queryByTestId("calendar-link-url")).toBeNull();

    s.state.refuse = { status: 429, error: "rate_limited" };
    fireEvent.click(screen.getByTestId("calendar-link-create"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Too many new links"),
    );
  });

  it("needs the server: offline it says so and offers nothing", async () => {
    const s = server();
    setOnline(false);
    const rig = await open(s.api);
    expect(await screen.findByTestId("calendar-link-offline")).toBeTruthy();
    expect(screen.queryByTestId("calendar-link-create")).toBeNull();
    expect(rig.calls.some((c) => c.path === "/api/session/calendar-link")).toBe(false);
    // back online it loads
    await act(async () => {
      setOnline(true);
    });
    expect(await screen.findByTestId("calendar-link-create")).toBeTruthy();
  });

  it("leaves the section out on a server that does not know the route", async () => {
    await open((call) =>
      call.path === "/api/session/notifications" ? server().api(call) : undefined,
    );
    await screen.findByText("What also reaches me");
    await waitFor(() => expect(screen.queryByTestId("calendar-link")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
