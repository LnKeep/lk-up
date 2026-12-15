// Remove person says what really happens (contracts §127.7): the dialog's words, the devices with
// changes not sent yet (not revoked, not forgotten, no station, no token), the line when the admin API
// did not answer, the writes unchanged (W3); Settings → Security words `person_removed` (W4).

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PeoplePage } from "../pages/settings/PeoplePage.tsx";
import { PersonPage, unsentDevices } from "../pages/settings/PersonPage.tsx";
import { SecurityPage } from "../pages/settings/SecurityPage.tsx";
import { addPerson, createAdminRig, type FakeCall, SITE_1 } from "./admin-rig.tsx";

const T0 = Date.UTC(2026, 9, 4, 9, 0, 0);

const ROUTES = (
  <>
    <Route path="/settings/people" element={<PeoplePage />} />
    <Route path="/settings/people/:id" element={<PersonPage />} />
  </>
);

/** An admin API node row. */
function node(id: string, person: string, extra: Record<string, unknown> = {}) {
  return {
    node_id: id,
    person_id: person,
    kind: "phone",
    label: null,
    created_at: T0 - 86_400_000,
    last_seen_at: T0,
    last_unsynced: 0,
    revoked_at: null,
    forgotten_at: null,
    ...extra,
  };
}

const NOTHING_MINTED = { api_tokens: [], webhooks: [], contractor_links: 0, invites_for_others: 0 };

function api(
  nodes: () => unknown[] | "fail",
  minted: () => unknown | "fail" = () => NOTHING_MINTED,
) {
  return (call: FakeCall) => {
    if (call.method === "GET" && call.path.endsWith("/minted")) {
      const list = minted();
      return list === "fail"
        ? { status: 500, body: { error: "internal_error" } }
        : { status: 200, body: list };
    }
    if (call.method !== "GET") return undefined;
    if (call.path === "/api/admin/nodes") {
      const list = nodes();
      return list === "fail"
        ? { status: 500, body: { error: "internal_error" } }
        : { status: 200, body: { nodes: list } };
    }
    if (call.path === "/api/admin/people") return { status: 200, body: { people: [] } };
    if (call.path.startsWith("/api/admin/sessions")) return { status: 200, body: { sessions: [] } };
    return undefined;
  };
}

describe("W3: the Remove person dialog (contracts §127.7)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("says what really happens and lists the unsent changes of the devices that can still lose them", async () => {
    let tom = "";
    let ann = "";
    const rows = () => [
      node("N1", tom, { label: "Tom's phone", last_unsynced: 2 }),
      // listed although revoked: the removal discards it as well (review H1)
      node("N3", tom, { label: "Old phone", last_unsynced: 4, revoked_at: T0 - 1000 }),
      // not listed: nothing unsent, forgotten, a station, an API token, someone else's
      node("N2", tom, { label: "Tom's PC", last_unsynced: 0 }),
      node("N4", tom, { label: "Wiped phone", last_unsynced: 4, forgotten_at: T0 - 1000 }),
      node("N5", tom, { label: "Line 1 tablet", last_unsynced: 3, station_site_id: SITE_1 }),
      node("N6", tom, { label: "ERP", kind: "api_token", last_unsynced: 1 }),
      node("N7", ann, { label: "Ann's phone", last_unsynced: 9 }),
      node("N8", tom, { label: null, last_unsynced: 1 }),
    ];
    const rig = await createAdminRig(110, { api: api(rows) });
    tom = await addPerson(rig, "Tom Tech", "technician");
    ann = await addPerson(rig, "Ann Other", "technician");
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Tom Tech" });
    fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Tom Tech?" });
    expect(dialog.textContent).toContain(
      "Tom Tech is signed out on all their devices and their API tokens stop for good. Each device clears its copy of the plant's data the next time it reaches the server.",
    );
    expect(dialog.textContent).toContain(
      'Work orders, comments and history stay as they are. A removed person cannot be added back; they stay listed under "Show removed".',
    );
    // a mistaken removal cannot be taken back by restoring a backup (review S7)
    expect(dialog.textContent).toContain(
      "This cannot be undone. Changes on their devices that were not sent yet are lost, even if a backup is restored later.",
    );
    // the old promise is gone: nothing about «lose access on the next sync»
    expect(dialog.textContent).not.toContain("lose access to every site");
    const unsent = await within(dialog).findByTestId("remove-unsent");
    expect(unsent.textContent).toContain("Changes not sent yet from their devices will be lost:");
    const lines = within(unsent)
      .getAllByRole("listitem")
      .map((li) => li.textContent ?? "");
    expect(lines).toHaveLength(3);
    // the count is the device's whole queue (other people's sealed changes included): «up to»
    expect(lines[0]).toMatch(/^Tom's phone — up to 2 changes, last seen .*2026.*\.$/);
    // a revoked device is listed too: the removal discards what it holds (review H1)
    expect(lines[1]).toMatch(/^Old phone — up to 4 changes, last seen /);
    // a device without a label is named by its kind; a single change is singular
    expect(lines[2]).toMatch(/^Phone — up to 1 change, last seen /);
    expect(within(dialog).queryByTestId("remove-unsent-unknown")).toBeNull();
  });

  it("with nothing unsent there is no list; the writes stay: the memberships, then the person", async () => {
    let tom = "";
    const rig = await createAdminRig(111, {
      api: api(() => [node("N1", tom, { label: "Tom's phone", last_unsynced: 0 })]),
    });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Tom Tech" });
    fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Tom Tech?" });
    await waitFor(() =>
      expect(rig.calls.filter((c) => c.path === "/api/admin/nodes").length).toBeGreaterThan(1),
    );
    expect(within(dialog).queryByTestId("remove-unsent")).toBeNull();
    expect(within(dialog).queryByTestId("remove-unsent-unknown")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove person" }));
    expect(await screen.findByRole("heading", { level: 1, name: "People" })).toBeTruthy();
    await waitFor(() => {
      expect(rig.authority.store.get("person", tom)?.fields.deleted_at).toBeTruthy();
      expect(
        [...rig.authority.store.scan("membership")].filter(
          (m) => m.fields.person_id === tom && !m.fields.deleted_at,
        ),
      ).toEqual([]);
    });
    // the page writes ops and nothing else: no route removes a person (the server's rule does the rest)
    expect(rig.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("when the admin API did not answer it says the devices could not be checked, and still removes", async () => {
    let tom = "";
    const rig = await createAdminRig(112, { api: api(() => "fail") });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Tom Tech" });
    fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Tom Tech?" });
    const note = await within(dialog).findByTestId("remove-unsent-unknown");
    expect(note.textContent).toBe("Their devices could not be checked for unsent changes.");
    expect(within(dialog).queryByTestId("remove-unsent")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove person" }));
    await waitFor(() =>
      expect(rig.authority.store.get("person", tom)?.fields.deleted_at).toBeTruthy(),
    );
  });

  it("warns when the person's devices include the server's own Mac app (it pairs as a station), and only then (review L6)", async () => {
    const WARNING =
      "This person's devices include the server's own Mac app. After the removal open the Mac app and connect it again, or its automatic backups stop.";
    let tom = "";
    let ann = "";
    const rows = () => [
      node("M1", ann, { kind: "station", label: "Studio Mac (LineKeeper Up app)" }), // someone else's
      node("N1", tom, { label: "Tom's phone" }),
      node("N2", tom, { kind: "phone", label: "Line 1 tablet", station_site_id: SITE_1 }), // a tablet
    ];
    const rig = await createAdminRig(118, { api: api(rows) });
    tom = await addPerson(rig, "Tom Tech", "technician");
    ann = await addPerson(rig, "Ann Other", "technician");
    const open = async (path: string) => {
      const view = render(<rig.App path={path} routes={ROUTES} />);
      await screen.findByRole("heading", { level: 1, name: /Tom Tech|Ann Other/ });
      fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
      const dialog = await screen.findByRole("dialog", { name: /^Remove / });
      await waitFor(() =>
        expect(rig.calls.filter((c) => c.path === "/api/admin/nodes").length).toBeGreaterThan(0),
      );
      return { view, dialog };
    };
    const tomsDialog = await open(`/settings/people/${tom}`);
    expect(within(tomsDialog.dialog).queryByTestId("remove-mac-app")).toBeNull();
    tomsDialog.view.unmount();
    const annsDialog = await open(`/settings/people/${ann}`);
    const warning = await within(annsDialog.dialog).findByTestId("remove-mac-app");
    expect(warning.textContent).toBe(WARNING);
  });

  it("lists what the person made for others: the API tokens by name with a checked box, the webhooks with a link, the contractor links", async () => {
    let tom = "";
    const rig = await createAdminRig(114, {
      api: api(
        () => [],
        () => ({
          api_tokens: [
            { id: "T1", name: "ERP sync" },
            { id: "T2", name: "Dashboard" },
          ],
          webhooks: [{ id: "W1", name: "Slack alerts" }],
          contractor_links: 3,
        }),
      ),
    });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Tom Tech" });
    fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Tom Tech?" });
    const tokens = await within(dialog).findByTestId("remove-minted-tokens");
    expect(tokens.textContent).toContain("API tokens this person created (2)");
    expect(tokens.textContent).toContain("ERP sync");
    expect(tokens.textContent).toContain("Dashboard");
    const box = within(tokens).getByRole("checkbox", { name: "Revoke these tokens too" });
    expect((box as HTMLInputElement).checked).toBe(true);
    const hooks = within(dialog).getByTestId("remove-minted-webhooks");
    expect(hooks.textContent).toContain(
      "Webhooks this person set up (1) keep sending — review them",
    );
    expect(hooks.textContent).toContain("Slack alerts");
    expect(
      within(hooks).getByRole("link", { name: "Settings → Webhooks" }).getAttribute("href"),
    ).toBe("/settings/webhooks");
    expect(within(dialog).getByTestId("remove-minted-links").textContent).toBe(
      "Contractor links this person issued (3) stay valid until they expire.",
    );
    expect(within(dialog).queryByTestId("remove-minted-unknown")).toBeNull();
  });

  it("review2 N3: says how many unused invites the person made for others stop working — singular for one, no line for none", async () => {
    let tom = "";
    const minted = (n: number) => ({
      api_tokens: [],
      webhooks: [],
      contractor_links: 0,
      invites_for_others: n,
    });
    const text = new Map<number, string | null>();
    for (const [seed, n] of [
      [120, 3],
      [121, 1],
      [122, 0],
    ] as const) {
      const rig = await createAdminRig(seed, {
        api: api(
          () => [],
          () => minted(n),
        ),
      });
      tom = await addPerson(rig, "Tom Tech", "technician");
      const view = render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
      await screen.findByRole("heading", { level: 1, name: "Tom Tech" });
      fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
      const dialog = await screen.findByRole("dialog", { name: "Remove Tom Tech?" });
      if (n > 0) {
        text.set(n, (await within(dialog).findByTestId("remove-minted-invites")).textContent);
      } else {
        // the answer has come (the unsent check, made at the same time, has too), and says nothing
        await waitFor(() =>
          expect(rig.calls.filter((c) => c.path.endsWith("/minted")).length).toBeGreaterThan(0),
        );
        await waitFor(() =>
          expect(rig.calls.filter((c) => c.path === "/api/admin/nodes").length).toBeGreaterThan(0),
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        text.set(n, within(dialog).queryByTestId("remove-minted-invites")?.textContent ?? null);
      }
      view.unmount();
    }
    expect(text.get(3)).toBe("3 unused invites this person made for others stop working.");
    expect(text.get(1)).toBe("1 unused invite this person made for others stops working.");
    expect(text.get(0)).toBeNull();
  });

  it("Remove with the box checked revokes each listed token first (the route audits it); unchecked, it revokes none", async () => {
    for (const keep of [false, true]) {
      let tom = "";
      const minted = {
        api_tokens: [
          { id: "T1", name: "ERP sync" },
          { id: "T2", name: "Dashboard" },
        ],
        webhooks: [],
        contractor_links: 0,
      };
      const handler = api(
        () => [],
        () => minted,
      );
      const rig = await createAdminRig(keep ? 116 : 115, {
        api: (call) => (call.method === "DELETE" ? { status: 204 } : handler(call)),
      });
      tom = await addPerson(rig, "Tom Tech", "technician");
      const view = render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
      await screen.findByRole("heading", { level: 1, name: "Tom Tech" });
      fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
      const dialog = await screen.findByRole("dialog", { name: "Remove Tom Tech?" });
      const box = await within(dialog).findByRole("checkbox", { name: "Revoke these tokens too" });
      if (keep) fireEvent.click(box);
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove person" }));
      expect(await screen.findByRole("heading", { level: 1, name: "People" })).toBeTruthy();
      await waitFor(() =>
        expect(rig.authority.store.get("person", tom)?.fields.deleted_at).toBeTruthy(),
      );
      expect(
        rig.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`),
      ).toEqual(keep ? [] : ["DELETE /api/admin/api-tokens/T1", "DELETE /api/admin/api-tokens/T2"]);
      view.unmount();
    }
  });

  it("when what the person made could not be read it says so, and still removes", async () => {
    let tom = "";
    const rig = await createAdminRig(117, {
      api: api(
        () => [],
        () => "fail",
      ),
    });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Tom Tech" });
    fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Tom Tech?" });
    const note = await within(dialog).findByTestId("remove-minted-unknown");
    expect(note.textContent).toBe(
      "What this person made for others (API tokens, webhooks, contractor links) could not be checked.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove person" }));
    await waitFor(() =>
      expect(rig.authority.store.get("person", tom)?.fields.deleted_at).toBeTruthy(),
    );
  });

  it("unsentDevices: only this person's devices with unsent changes that are not forgotten, stations or tokens — a revoked device stays (review H1)", () => {
    const rows = [
      node("A", "p1", { last_unsynced: 1 }),
      node("B", "p1", { last_unsynced: null }),
      node("C", "p1", { last_unsynced: 1, revoked_at: 1 }),
      node("D", "p1", { last_unsynced: 1, forgotten_at: 1 }),
      node("E", "p1", { last_unsynced: 1, station_site_id: "S" }),
      node("F", "p1", { last_unsynced: 1, kind: "station" }),
      node("G", "p1", { last_unsynced: 1, kind: "api_token" }),
      node("H", "p2", { last_unsynced: 1 }),
      node("I", "p1", { last_unsynced: 7, kind: "browser" }),
    ] as unknown as Parameters<typeof unsentDevices>[0];
    expect(unsentDevices(rows, "p1").map((n) => n.node_id)).toEqual(["A", "C", "I"]);
  });
});

describe("W4: Security words person_removed (contracts §127.7)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("labels the event, names the person and words its counts", async () => {
    let admin = "";
    let pat = "";
    const handler = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/policy") {
        return {
          status: 200,
          body: {
            min_password_length: 8,
            max_password_length: 200,
            pin_digits: [4, 6],
            session_ttl_s: 30 * 86_400,
            invite_ttl_s: 86_400,
            invite_max_ttl_s: 30 * 86_400,
            sign_in_attempts: 5,
            sign_in_window_s: 300,
            offline_limit_s: 72 * 3600,
            audit_limit: 200,
          },
        };
      }
      if (call.method === "GET" && call.path === "/api/admin/audit") {
        const row = (id: string, detail: Record<string, unknown>) => ({
          id,
          at: T0,
          who: admin,
          what: "person_removed",
          node: "01NODE00000000000000000ABC",
          ip: null,
          detail,
        });
        return {
          status: 200,
          body: {
            events: [
              row("2", {
                person_id: pat,
                sessions_ended: 2,
                station_sessions_ended: 1,
                tokens_revoked: 1,
                invites_deleted: 1,
              }),
              row("1", {
                person_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
                sessions_ended: 1,
                station_sessions_ended: 0,
                tokens_revoked: 0,
                invites_deleted: 0,
              }),
            ],
          },
        };
      }
      return undefined;
    };
    const rig = await createAdminRig(113, { api: handler });
    admin = rig.person.actor_id;
    pat = await addPerson(rig, "Pat Gone", "technician");
    // the removal: Pat is soft-deleted, the replica still names them
    await rig.node.localWrite({ entity: "person", entity_id: pat, kind: "delete", payload: {} });
    render(
      <rig.App
        path="/settings/security"
        routes={<Route path="/settings/security" element={<SecurityPage />} />}
      />,
    );
    const table = await screen.findByRole("table", { name: "Audit log" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(2));
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows[0]?.textContent).toContain("Person removed");
    expect(rows[0]?.textContent).toContain(
      "Person removed: Pat Gone, 3 sessions ended, 1 API token revoked",
    );
    // a person the replica does not hold is named by the end of their id, as «who» is
    expect(rows[1]?.textContent).toContain(
      "Person removed: 9G5FAV, 1 session ended, 0 API tokens revoked",
    );
    // never the raw detail object
    expect(rows[0]?.textContent).not.toContain("sessions_ended");
  });
});

describe("review2 N8: one spelling of «removed» (contracts §127.4)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("a person deleted by a hand-made op with deleted_at 0 is removed on the list and on the page, as the server says", async () => {
    const rig = await createAdminRig(119, { api: api(() => []) });
    const tom = await addPerson(rig, "Tom Tech", "technician");
    await rig.node.localWrite({
      entity: "person",
      entity_id: tom,
      kind: "delete",
      payload: { deleted_at: 0 },
    });
    await rig.loop.syncNow();
    expect(rig.authority.store.get("person", tom)).toMatchObject({ fields: { deleted_at: 0 } });
    // the list hides a removed person until «Show removed» …
    const list = render(<rig.App path="/settings/people" routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "People" });
    expect(screen.queryByText("Tom Tech")).toBeNull();
    fireEvent.click(screen.getByLabelText("Show removed"));
    expect(await screen.findByText("Tom Tech")).toBeTruthy();
    list.unmount();
    // … and the page shows the removed state, with no Remove button
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Tom Tech" });
    expect(screen.getByText("Removed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove person" })).toBeNull();
  });
});
