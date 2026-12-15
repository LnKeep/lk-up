// Contracts §47 in the app: the composer offers the site's people after `@` and stores the pick
// as `@[Name](person id)`; a comment renders its mentions as chips (a work order's timeline, a
// location's comments); every notification kind is offered to some role in My notifications, the
// stock switches to managers and the pending-device switch to admins only; the pure helpers of
// the composer.

import { NOTIFICATION_KINDS, ROLES } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { insertMention, matchPeople, mentionQueryAt, withMentionMarkup } from "../lib/mentions.ts";
import { KIND_ORDER, kindsForRole } from "../lib/notifications.tsx";
import { clearSessionToken } from "../lib/session.ts";
import { LocationDetailPage } from "../pages/LocationDetailPage.tsx";
import { MyNotificationsPage } from "../pages/settings/MyNotificationsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createAdminRig, type FakeCall } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

/** A colleague with a membership in the site, written by the stand's system and pulled. */
async function seedColleague(rig: Rig, name: string, role = "manager"): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("person", id, "create", { name }),
    await system.op("membership", system.newId(), "create", {
      person_id: id,
      site_id: SITE_1,
      role,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

async function seedLocation(rig: Rig, name: string): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("location", id, "create", { site_id: SITE_1, name }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

async function seedComment(
  rig: Rig,
  entity: string,
  entityId: string,
  body: string,
): Promise<void> {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("comment", system.newId(), "append", {
      entity,
      entity_id: entityId,
      body,
      by: system.actor.actor_id,
      at: rig.clock.now(),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

function commentsOf(rig: Rig, entityId: string): string[] {
  return [...rig.authority.store.scan("comment")]
    .filter((s) => s.cls === "row" && s.fields.entity_id === entityId)
    .map((s) => String(s.fields.body));
}

describe("the mention picker in the composer (contracts §47)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("offers the site's people after @, the pick becomes @Name in the text and markup in the body; the timeline shows a chip", async () => {
    const rig = await createRig(471, "technician");
    const mia = await seedColleague(rig, "Mia Manager");
    await seedColleague(rig, "Mike Mechanic", "technician");
    const id = await seedWorkOrder(rig, {
      title: "Guard sensor",
      status: "in_progress",
      assignee_id: rig.person.actor_id,
    });
    render(
      <rig.App path={`/work-orders/${id}`}>
        <Routes>
          <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        </Routes>
      </rig.App>,
    );
    const composer = await screen.findByTestId("wo-composer");
    const box = within(composer).getByLabelText("Add a comment") as HTMLTextAreaElement;
    expect(screen.queryByTestId("mention-picker")).toBeNull();

    // `@m` matches both (names that start with it first; the stand's "admin …" after them);
    // ↓ moves to the second, ↑ back, Enter picks the first
    fireEvent.change(box, { target: { value: "Ping @m" } });
    const picker = await screen.findByTestId("mention-picker");
    expect(
      within(picker)
        .getAllByRole("option")
        .map((o) => o.textContent)
        .slice(0, 2),
    ).toEqual(["@Mia Manager", "@Mike Mechanic"]);
    expect(box.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(within(picker).getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(box, { key: "ArrowUp" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("Ping @Mia Manager ");
    expect(screen.queryByTestId("mention-picker")).toBeNull();

    // an address is not a mention; Escape hides the list for that `@`
    fireEvent.change(box, { target: { value: "Ping @Mia Manager mail me@mi" } });
    expect(screen.queryByTestId("mention-picker")).toBeNull();
    fireEvent.change(box, { target: { value: "Ping @Mia Manager mail me @mi" } });
    expect(await screen.findByTestId("mention-picker")).toBeTruthy();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByTestId("mention-picker")).toBeNull();
    // a tap picks too
    fireEvent.change(box, { target: { value: "Ping @Mia Manager, also @mik" } });
    fireEvent.click(await screen.findByRole("option", { name: "@Mike Mechanic" }));
    expect(box.value).toBe("Ping @Mia Manager, also @Mike Mechanic ");

    rig.clock.advance(1000);
    fireEvent.click(within(composer).getByRole("button", { name: "Add comment" }));
    await waitFor(() => expect(commentsOf(rig, id)).toHaveLength(1));
    const [body] = commentsOf(rig, id);
    expect(body).toMatch(
      new RegExp(
        `^Ping @\\[Mia Manager\\]\\(${mia}\\), also @\\[Mike Mechanic\\]\\([0-9A-Z]{26}\\)$`,
      ),
    );
    // the timeline renders the mentions as chips
    const timeline = await screen.findByTestId("wo-timeline");
    const chips = await within(timeline).findAllByTestId("mention-chip");
    expect(chips.map((c) => c.textContent)).toEqual(["@Mia Manager", "@Mike Mechanic"]);
    expect(chips[0]?.getAttribute("data-person-id")).toBe(mia);
    expect(box.value).toBe("");
  });

  it("a location lists its comments with chips and takes a new one", async () => {
    // A technician: an operator's replica holds no colleagues (the read matrix), so their picker
    // offers nobody.
    const rig = await createRig(472, "technician");
    const mia = await seedColleague(rig, "Mia Manager");
    const loc = await seedLocation(rig, "Line 3");
    await seedComment(rig, "location", loc, `Ask @[Mia Manager](${mia}) about the guard`);
    render(
      <rig.App path={`/locations/${loc}`}>
        <Routes>
          <Route path="/locations/:id" element={<LocationDetailPage />} />
        </Routes>
      </rig.App>,
    );
    const section = await screen.findByTestId("comments");
    const list = await within(section).findByTestId("comments-list");
    expect(within(list).getByTestId("mention-chip").textContent).toBe("@Mia Manager");
    expect(list.textContent).toContain("about the guard");

    const form = within(section).getByRole("form", { name: "Add a comment" });
    const box = within(form).getByLabelText("Comment") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Done, @mia" } });
    fireEvent.click(await screen.findByRole("option", { name: "@Mia Manager" }));
    expect(box.value).toBe("Done, @Mia Manager ");
    rig.clock.advance(1000);
    fireEvent.click(within(form).getByRole("button", { name: "Add comment" }));
    await waitFor(() => expect(commentsOf(rig, loc)).toHaveLength(2));
    expect(commentsOf(rig, loc)[1]).toBe(`Done, @[Mia Manager](${mia})`);
    await waitFor(() =>
      expect(
        within(list)
          .getAllByTestId("mention-chip")
          .map((c) => c.textContent),
      ).toEqual(["@Mia Manager", "@Mia Manager"]),
    );
  });

  it("pure helpers: the query under the caret, the matches, the insertion, the markup", () => {
    expect(mentionQueryAt("hi @to", 6)).toEqual({ start: 3, query: "to" });
    expect(mentionQueryAt("hi @to", 4)).toEqual({ start: 3, query: "" });
    expect(mentionQueryAt("me@to", 5)).toBeNull();
    expect(mentionQueryAt("hi @to\nmore", 11)).toBeNull();
    expect(mentionQueryAt("hi to", 5)).toBeNull();
    const people = [
      { person_id: "A", name: "Ada" },
      { person_id: "B", name: "Bo Adams" },
      { person_id: "C", name: "Cy" },
    ];
    expect(matchPeople(people, "ad").map((p) => p.name)).toEqual(["Ada", "Bo Adams"]);
    expect(matchPeople(people, "").map((p) => p.name)).toEqual(["Ada", "Bo Adams", "Cy"]);
    expect(matchPeople(people, "zz")).toEqual([]);
    expect(insertMention("hi @ad there", 3, 6, "Ada")).toEqual({
      text: "hi @Ada  there",
      caret: 8,
    });
    const picked = [
      { name: "Ada", person_id: "01K00000000000000000000P01" },
      { name: "Bo Adams", person_id: "01K00000000000000000000P02" },
    ];
    expect(withMentionMarkup("@Ada and @Bo Adams, not @Adam nor x@Ada", picked)).toBe(
      "@[Ada](01K00000000000000000000P01) and @[Bo Adams](01K00000000000000000000P02), not @Adam nor x@Ada",
    );
    // a name typed but never picked stays text
    expect(withMentionMarkup("@Cy hi", picked)).toBe("@Cy hi");
  });
});

describe("the switches of My notifications (contracts §47)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("every kind is offered to some role; the request switch from managers, the device switch to admins only", () => {
    expect([...KIND_ORDER].sort()).toEqual([...NOTIFICATION_KINDS].sort());
    const offered = new Set(ROLES.flatMap((role) => kindsForRole(role)));
    expect([...offered].sort()).toEqual([...NOTIFICATION_KINDS].sort());
    expect(kindsForRole("operator")).not.toContain("request_new");
    expect(kindsForRole("technician")).not.toContain("stock_low");
    expect(kindsForRole("manager")).toContain("stock_low");
    expect(kindsForRole("manager")).toContain("stock_negative");
    expect(kindsForRole("manager")).not.toContain("device_pending");
    expect(kindsForRole("admin")).toContain("device_pending");
    expect(kindsForRole(null)).toContain("mention");
    expect(kindsForRole(null)).not.toContain("request_new");
  });

  it("a manager sees the two stock switches and no device switch; an admin sees the device switch", async () => {
    const prefs = Object.fromEntries(NOTIFICATION_KINDS.map((k) => [k, false]));
    const api = (call: FakeCall) =>
      call.path === "/api/session/notifications"
        ? {
            status: 200,
            body: {
              telegram: { state: "off", bot_username: null, linked: false, linked_at: null },
              prefs,
              email: { state: "off", address: null },
              email_prefs: prefs,
            },
          }
        : undefined;
    const route = <Route path="/settings/my-notifications" element={<MyNotificationsPage />} />;
    const manager = await createAdminRig(473, { role: "manager", api });
    const view = render(<manager.App path="/settings/my-notifications" routes={route} />);
    expect(
      await screen.findByLabelText("A part's stock in my site goes below zero on Telegram"),
    ).toBeTruthy();
    expect(
      screen.getByLabelText("A part in my site falls below its minimum on Telegram"),
    ).toBeTruthy();
    expect(screen.getByLabelText("Someone mentions me in a comment on Telegram")).toBeTruthy();
    expect(screen.queryByLabelText("A device asks for access on Telegram")).toBeNull();
    view.unmount();
    clearSessionToken();

    const admin = await createAdminRig(474, { role: "admin", api });
    render(<admin.App path="/settings/my-notifications" routes={route} />);
    expect(await screen.findByLabelText("A device asks for access on Telegram")).toBeTruthy();
    expect(screen.getByLabelText("A device asks for access by email")).toBeTruthy();
  });
});
