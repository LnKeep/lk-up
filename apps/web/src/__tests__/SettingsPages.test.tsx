import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetServerPlatform } from "../components/SetupContinueNote.tsx";
import { activateLocale } from "../i18n.ts";
import { NOTIFY_BANNERS_KEY } from "../lib/notify-alert.ts";
import { clearSessionToken } from "../lib/session.ts";
import { CLIENT_VERSION } from "../lib/version.ts";
import { SettingsPage } from "../pages/SettingsPage.tsx";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { PeoplePage } from "../pages/settings/PeoplePage.tsx";
import { PersonPage } from "../pages/settings/PersonPage.tsx";
import { ServerPage } from "../pages/settings/ServerPage.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { addPerson, createAdminRig, type FakeCall, SITE_1, SITE_2 } from "./admin-rig.tsx";

const ROUTES = (
  <>
    <Route path="/settings" element={<SettingsPage />} />
    <Route path="/settings/server" element={<ServerPage />} />
    <Route path="/settings/organization" element={<OrganizationPage />} />
    <Route path="/settings/people" element={<PeoplePage />} />
    <Route path="/settings/people/:id" element={<PersonPage />} />
  </>
);

/** The person page also loads the account flags, devices and sessions: answer them empty. */
function personPageApi(call: FakeCall): { status: number; body?: unknown } | undefined {
  if (call.method !== "GET") return undefined;
  if (call.path === "/api/admin/people") return { status: 200, body: { people: [] } };
  if (call.path === "/api/admin/nodes") return { status: 200, body: { nodes: [] } };
  if (call.path.startsWith("/api/admin/sessions")) return { status: 200, body: { sessions: [] } };
  return undefined;
}

/** Hands the page's sync context to the test (to run a sync round by hand). */
function SyncProbe({ probe }: { probe: { current: SyncContextValue | null } }) {
  probe.current = useSync();
  return null;
}

function membershipsOf(rig: Awaited<ReturnType<typeof createAdminRig>>, personId: string) {
  return [...rig.authority.store.scan("membership")].filter(
    (m) => m.fields.person_id === personId && !m.fields.deleted_at,
  );
}

describe("Settings hub and the admin gate", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("an admin gets the Organization / People / Devices cards", async () => {
    const rig = await createAdminRig(40);
    render(<rig.App path="/settings" routes={ROUTES} />);
    const nav = await screen.findByRole("navigation", { name: "Administration" });
    for (const name of ["Organization", "People", "Devices"]) {
      expect(within(nav).getByRole("link", { name: new RegExp(`^${name}`) })).toBeTruthy();
    }
    // Contracts §115.4: the API card, after Security
    const links = within(nav).getAllByRole("link");
    const api = within(nav).getByRole("link", { name: /^API/ });
    expect(api.getAttribute("href")).toBe("/settings/api");
    expect(api.textContent).toContain("Tokens for other programs: the REST API.");
    const security = within(nav).getByRole("link", { name: /^Security/ });
    expect(links.indexOf(api)).toBe(links.indexOf(security) + 1);
    // Contracts §146.1: the LineKeeper devices card, after Sign-in
    const devices = within(nav).getByRole("link", { name: /^LineKeeper devices/ });
    expect(devices.getAttribute("href")).toBe("/settings/lk-devices");
    expect(devices.textContent).toContain("LineKeeper On devices that send machine stops here.");
    const signIn = within(nav).getByRole("link", { name: /^Sign-in/ });
    expect(links.indexOf(devices)).toBe(links.indexOf(signIn) + 1);
    expect(screen.getByRole("navigation", { name: "Me" }).textContent).toContain("Sync");
  });

  it("a manager sees Organization and People only (plan 5.11); Server is 'Admins only'", async () => {
    const rig = await createAdminRig(41, { role: "manager", sites: [SITE_1] });
    const { unmount } = render(<rig.App path="/settings" routes={ROUTES} />);
    const nav = await screen.findByRole("navigation", { name: "Administration" });
    expect(within(nav).getByRole("link", { name: /^Organization/ })).toBeTruthy();
    expect(within(nav).getByRole("link", { name: /^People/ })).toBeTruthy();
    for (const name of ["Server", "Devices", "Security", "API"]) {
      expect(within(nav).queryByRole("link", { name: new RegExp(`^${name}`) })).toBeNull();
    }
    unmount();

    const people = render(<rig.App path="/settings/people" routes={ROUTES} />);
    expect(await screen.findByRole("table", { name: "People" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add person" })).toBeNull();
    expect(screen.getByText(/Managers see the people of their sites/)).toBeTruthy();
    people.unmount();

    render(<rig.App path="/settings/server" routes={ROUTES} />);
    expect(await screen.findByText("Admins only")).toBeTruthy();
  });

  it("an operator sees the Me rows on the hub, no placeholder, and the gate on the screens", async () => {
    const rig = await createAdminRig(48, { role: "operator", sites: [SITE_1] });
    const { unmount } = render(<rig.App path="/settings" routes={ROUTES} />);
    const me = await screen.findByRole("navigation", { name: "Me" });
    expect(screen.queryByText("Nothing to configure yet")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Administration" })).toBeNull();
    expect(screen.queryByTestId("settings-search")).toBeNull();
    expect(within(me).getByRole("link", { name: /^My notifications/ })).toBeTruthy();
    expect(within(me).getByTestId("settings-language")).toBeTruthy();
    // Contracts §121.12: an operator has no password to secure
    expect(within(me).queryByTestId("settings-my-security-link")).toBeNull();
    unmount();
    render(<rig.App path="/settings/people" routes={ROUTES} />);
    expect(await screen.findByText("Managers and admins only")).toBeTruthy();
  });
});

/** Shows where the router is, so a test reads what the search box wrote into the URL. */
function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

const PROBED = (
  <Route
    path="/settings"
    element={
      <>
        <SettingsPage />
        <LocationProbe />
      </>
    }
  />
);

const hrefs = (nav: HTMLElement) =>
  within(nav)
    .getAllByRole("link")
    .map((link) => link.getAttribute("href"));

describe("Settings by role (contracts §185)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    resetServerPlatform();
    localStorage.removeItem(NOTIFY_BANNERS_KEY);
  });
  afterEach(() => {
    clearSessionToken();
    localStorage.removeItem(NOTIFY_BANNERS_KEY);
  });

  it("a technician gets the Me rows with their values and none of the plant's lists", async () => {
    const rig = await createAdminRig(180, { role: "technician", sites: [SITE_1] });
    render(<rig.App path="/settings" routes={ROUTES} />);
    const me = await screen.findByRole("navigation", { name: "Me" });
    expect(screen.queryByRole("navigation", { name: "Administration" })).toBeNull();
    expect(screen.queryByTestId("settings-search")).toBeNull();
    expect(screen.queryByTestId("settings-setup")).toBeNull();
    expect(screen.queryByText("Nothing to configure yet")).toBeNull();
    // one list, no group label, no description under the title of the page
    expect(within(me).queryByRole("heading", { level: 2 })).toBeNull();
    expect(
      screen.getByRole("heading", { level: 1, name: "Settings" }).closest("header")?.textContent,
    ).not.toContain("Plant, people and roles");
    await waitFor(() => expect(within(me).getByTestId("settings-my-certificates")).toBeTruthy());
    expect(hrefs(me)).toEqual([
      "/settings/my-notifications",
      "/settings/appearance",
      "/settings/my-security",
      `/certificates/${rig.person.actor_id}`,
      "/sync",
      "/settings/about",
    ]);
    const row = (name: RegExp) => within(me).getByRole("link", { name });
    // the label under the title (§182.6): the name and the role word
    expect(document.querySelector("header .ui-label")?.textContent).toMatch(/ · Technician$/);
    // Sync: one word for the state, as the sheet and the menu say it
    expect(row(/^Sync/).textContent).toMatch(/up to date · \d{1,2}:\d{2}|waiting|not synced yet/);
    expect(row(/^My notifications/).textContent).toContain("Banners on");
    expect(row(/^Appearance/).textContent).toContain("Light");
    expect(row(/^About/).textContent).toContain(CLIENT_VERSION);
    expect(row(/^About/).getAttribute("data-testid")).toBe("settings-about-link");
    expect(row(/^Sign-in security/).getAttribute("data-testid")).toBe("settings-my-security-link");
    // Language is a control in its row, not a link
    const language = within(me).getByTestId("settings-language");
    expect(within(language).getByRole("button", { name: "English" })).toBeTruthy();
    expect(within(language).queryByRole("link")).toBeNull();
    // the read-only lists of the plant and the organization's name are gone (mockup G)
    for (const name of ["Teams", "Shifts", "Templates", "Vendors", "Asset templates"]) {
      expect(screen.queryByRole("link", { name: new RegExp(`^${name}`) }), name).toBeNull();
    }
    for (const id of [
      "settings-teams-link",
      "settings-shifts-link",
      "settings-templates-link",
      "settings-vendors-link",
      "settings-asset-templates-link",
    ]) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
  });

  it("the notification row says whether banners are on, from this device's switch", async () => {
    localStorage.setItem(NOTIFY_BANNERS_KEY, "off");
    const rig = await createAdminRig(181, { role: "technician", sites: [SITE_1] });
    render(<rig.App path="/settings" routes={ROUTES} />);
    const me = await screen.findByRole("navigation", { name: "Me" });
    expect(within(me).getByRole("link", { name: /^My notifications/ }).textContent).toContain(
      "Banners off",
    );
  });

  it("an admin's hub is six groups, one row per page, the Me group last", async () => {
    const rig = await createAdminRig(182);
    render(<rig.App path="/settings" routes={ROUTES} />);
    const hub = await screen.findByRole("navigation", { name: "Administration" });
    const groups = within(hub)
      .getAllByRole("region")
      .map((section) => ({
        label: within(section).getByRole("heading", { level: 2 }).textContent,
        hrefs: hrefs(section),
      }));
    expect(groups).toEqual([
      {
        label: "Plant",
        hrefs: [
          "/settings/organization",
          "/settings/modules",
          "/settings/categories",
          "/settings/failure-codes",
          "/settings/downtime-reasons",
          "/settings/custom-fields",
          "/settings/asset-templates",
          "/settings/budgets",
          "/settings/documents",
        ],
      },
      {
        label: "People",
        hrefs: [
          "/settings/people",
          "/settings/roles",
          "/settings/teams",
          "/settings/skills",
          "/settings/shifts",
        ],
      },
      {
        label: "Work",
        hrefs: [
          "/settings/templates",
          "/settings/hold-reasons",
          "/settings/storerooms",
          "/settings/vendors",
          "/settings/automations",
          "/settings/report-schedules",
        ],
      },
      {
        label: "Notifications",
        hrefs: ["/settings/notifications", "/settings/mail-templates", "/settings/webhooks"],
      },
      {
        label: "Server",
        hrefs: [
          "/settings/server",
          "/settings/devices",
          "/settings/security",
          "/settings/api",
          "/settings/sign-in",
          "/settings/lk-devices",
          "/settings/electronic-records",
          "/settings/export",
        ],
      },
    ]);
    expect(hrefs(hub)).toHaveLength(31);
    // Me comes last, in a landmark of its own, with its label
    const me = screen.getByRole("navigation", { name: "Me" });
    expect(within(me).getByRole("heading", { level: 2, name: "Me" })).toBeTruthy();
    expect(hub.compareDocumentPosition(me) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a manager's groups hold what the manager may open: Server is Electronic records and Export, no Notifications", async () => {
    const rig = await createAdminRig(183, { role: "manager", sites: [SITE_1] });
    render(<rig.App path="/settings" routes={ROUTES} />);
    const hub = await screen.findByRole("navigation", { name: "Administration" });
    const labels = within(hub)
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    expect(labels).toEqual(["Plant", "People", "Work", "Server"]);
    const server = within(hub).getByRole("region", { name: "Server" });
    expect(hrefs(server)).toEqual(["/settings/electronic-records", "/settings/export"]);
    expect(screen.getByRole("navigation", { name: "Me" })).toBeTruthy();
  });

  it("the search filters every row by title and description, ignoring case and accents, and writes ?q=", async () => {
    const rig = await createAdminRig(184);
    render(<rig.App path="/settings" routes={PROBED} />);
    const box = (await screen.findByTestId("settings-search")) as HTMLInputElement;
    fireEvent.change(box, { target: { value: "ÉLECTRONIC" } });
    const hub = screen.getByRole("navigation", { name: "Administration" });
    expect(hrefs(hub)).toEqual(["/settings/electronic-records"]);
    expect(within(hub).getAllByRole("heading", { level: 2 })).toHaveLength(1);
    // a group with no match hides; Me is filtered too
    expect(screen.queryByRole("navigation", { name: "Me" })).toBeNull();
    const url = screen.getByTestId("location").textContent ?? "";
    expect(new URLSearchParams(url.split("?")[1]).get("q")).toBe("ÉLECTRONIC");
    expect(url.startsWith("/settings?")).toBe(true);
    // the description is searched as well: the Me row of the language is found by its words
    fireEvent.change(box, { target: { value: "spanish" } });
    expect(screen.queryByRole("navigation", { name: "Administration" })).toBeNull();
    expect(
      within(screen.getByRole("navigation", { name: "Me" })).getByTestId("settings-language"),
    ).toBeTruthy();
    // an empty box takes the filter and the ?q= away
    fireEvent.change(box, { target: { value: "" } });
    expect(screen.getByTestId("location").textContent).toBe("/settings");
    expect(hrefs(screen.getByRole("navigation", { name: "Administration" }))).toHaveLength(31);
  });

  it("a search that matches nothing says so, with the text, and shows no list", async () => {
    const rig = await createAdminRig(185);
    render(<rig.App path="/settings" routes={ROUTES} />);
    fireEvent.change(await screen.findByTestId("settings-search"), { target: { value: "zzqx" } });
    expect(screen.getByTestId("settings-search-empty").textContent).toBe(
      "No setting matches “zzqx”.",
    );
    expect(screen.queryByRole("navigation", { name: "Administration" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Me" })).toBeNull();
  });

  it("opens filtered when the URL carries ?q= (Back from a row finds the list as it was)", async () => {
    const rig = await createAdminRig(186);
    render(<rig.App path="/settings?q=export" routes={ROUTES} />);
    const box = (await screen.findByTestId("settings-search")) as HTMLInputElement;
    expect(box.value).toBe("export");
    expect(hrefs(screen.getByRole("navigation", { name: "Administration" }))).toEqual([
      "/settings/export",
    ]);
  });

  it("an admin sees the setup card while the first-run setup is not finished, and not after", async () => {
    const rig = await createAdminRig(187);
    const first = render(<rig.App path="/settings" routes={ROUTES} />);
    const card = await screen.findByTestId("settings-setup");
    expect(within(card).getByRole("heading", { level: 2, name: "Finish the setup" })).toBeTruthy();
    expect(await within(card).findByTestId("setup-continue")).toBeTruthy();
    // above the search and outside the hub
    expect(card.compareDocumentPosition(screen.getByTestId("settings-search"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(
      within(screen.getByRole("navigation", { name: "Administration" })).queryByTestId(
        "settings-setup",
      ),
    ).toBeNull();
    first.unmount();

    const org = [...rig.authority.store.scan("org")][0];
    await rig.node.localWrite({
      entity: "org",
      entity_id: org?.entity_id ?? "",
      kind: "update",
      payload: { setup_completed_at: 1 },
    });
    await rig.loop.syncNow();
    render(<rig.App path="/settings" routes={ROUTES} />);
    await screen.findByRole("navigation", { name: "Administration" });
    expect(screen.queryByTestId("settings-setup")).toBeNull();
  });

  it("a manager never sees the setup card", async () => {
    const rig = await createAdminRig(188, { role: "manager", sites: [SITE_1] });
    render(<rig.App path="/settings" routes={ROUTES} />);
    await screen.findByRole("navigation", { name: "Administration" });
    expect(screen.queryByTestId("settings-setup")).toBeNull();
  });
});

describe("People", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("lists people with their role per site and adds a person (person + membership ops)", async () => {
    const rig = await createAdminRig(42);
    const tom = await addPerson(rig, "Tom Tech", "technician", SITE_2);
    render(<rig.App path="/settings/people" routes={ROUTES} />);
    const table = await screen.findByRole("table", { name: "People" });
    await waitFor(() => expect(within(table).getByRole("link", { name: "Tom Tech" })).toBeTruthy());
    const tomRow = within(table)
      .getByRole("link", { name: "Tom Tech" })
      .closest("tr") as HTMLElement;
    expect(tomRow.textContent).toContain("Technician · Site 2");
    expect(tomRow.textContent).toContain("Active");
    expect(within(table).getByRole("link", { name: "Tom Tech" }).getAttribute("href")).toBe(
      `/settings/people/${tom}`,
    );

    // search narrows the list
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "nobody" } });
    expect(within(table).getByText("Nobody matches the search.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "" } });

    // Add person
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    const form = await screen.findByTestId("add-person");
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: "Ann Manager" } });
    fireEvent.change(within(form).getByLabelText(/^Email/), {
      target: { value: "ann@example.com" },
    });
    fireEvent.change(within(form).getByLabelText(/^Role/), { target: { value: "manager" } });
    fireEvent.change(within(form).getByLabelText(/^Site/), { target: { value: SITE_1 } });
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.queryByTestId("add-person")).toBeNull());
    const annLink = await within(table).findByRole("link", { name: "Ann Manager" });
    const annRow = annLink.closest("tr") as HTMLElement;
    expect(annRow.textContent).toContain("ann@example.com");
    expect(annRow.textContent).toContain("Manager · Site 1");
    // the two ops reach the in-process authority and the Pending badge goes
    const annId = annLink.getAttribute("href")?.split("/").pop() ?? "";
    await waitFor(() => {
      expect(rig.authority.store.get("person", annId)?.fields).toMatchObject({
        name: "Ann Manager",
        email: "ann@example.com",
      });
      expect(membershipsOf(rig, annId).map((m) => m.fields.role)).toEqual(["manager"]);
    });
    await waitFor(() => expect(annRow.textContent).not.toContain("Pending"));

    // validation: an empty name never leaves the form
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    const again = await screen.findByTestId("add-person");
    fireEvent.click(within(again).getByRole("button", { name: "Add" }));
    expect((await within(again).findByRole("alert")).textContent).toContain("name");
  });
});

describe("Person", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("changes the role, removes from a site, adds to a site, and removes the person after a confirm", async () => {
    const rig = await createAdminRig(43);
    const tom = await addPerson(rig, "Tom Tech", "technician", SITE_1);
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Tom Tech" })).toBeTruthy();
    const sites = await screen.findByRole("table", { name: "Sites and roles" });
    const roleSelect = within(sites).getByRole("combobox", { name: "Role on Site 1" });
    expect((roleSelect as HTMLSelectElement).value).toBe("technician");
    fireEvent.change(roleSelect, { target: { value: "manager" } });
    await waitFor(() => expect(membershipsOf(rig, tom)[0]?.fields.role).toBe("manager"));

    // add to Site 2
    const add = screen.getByRole("form", { name: "Add to site" });
    fireEvent.change(within(add).getByLabelText(/^Role/), { target: { value: "operator" } });
    fireEvent.click(within(add).getByRole("button", { name: "Add to site" }));
    await waitFor(() =>
      expect(membershipsOf(rig, tom).map((m) => [m.fields.site_id, m.fields.role])).toEqual([
        [SITE_1, "manager"],
        [SITE_2, "operator"],
      ]),
    );
    await waitFor(() => expect(within(sites).getAllByRole("row").slice(1)).toHaveLength(2));
    expect(screen.queryByRole("form", { name: "Add to site" })).toBeNull();

    // remove from Site 2
    const site2Row = within(sites).getByText("Site 2").closest("tr") as HTMLElement;
    fireEvent.click(within(site2Row).getByRole("button", { name: "Remove from site" }));
    await waitFor(() =>
      expect(membershipsOf(rig, tom).map((m) => m.fields.site_id)).toEqual([SITE_1]),
    );

    // profile edit
    const profile = screen.getByRole("form", { name: "Profile" });
    fireEvent.change(within(profile).getByLabelText(/^Email/), {
      target: { value: "tom@example.com" },
    });
    fireEvent.click(within(profile).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(rig.authority.store.get("person", tom)?.fields.email).toBe("tom@example.com"),
    );

    // remove the person: a dialog first, then the soft delete of person + memberships
    fireEvent.click(screen.getByRole("button", { name: "Remove person" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Tom Tech?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove person" }));
    expect(await screen.findByRole("heading", { level: 1, name: "People" })).toBeTruthy();
    await waitFor(() => {
      expect(rig.authority.store.get("person", tom)?.fields.deleted_at).toBeTruthy();
      expect(membershipsOf(rig, tom)).toEqual([]);
    });
    // removed people are hidden until "Show removed"
    const table = screen.getByRole("table", { name: "People" });
    expect(within(table).queryByRole("link", { name: "Tom Tech" })).toBeNull();
    fireEvent.click(screen.getByLabelText("Show removed"));
    const row = within(table).getByRole("link", { name: "Tom Tech" }).closest("tr") as HTMLElement;
    expect(row.textContent).toContain("Removed");
  });

  it("cannot change or remove yourself", async () => {
    const rig = await createAdminRig(44);
    render(<rig.App path={`/settings/people/${rig.person.actor_id}`} routes={ROUTES} />);
    const sites = await screen.findByRole("table", { name: "Sites and roles" });
    await waitFor(() => expect(within(sites).getAllByRole("row").slice(1)).toHaveLength(2));
    expect(screen.queryByRole("button", { name: "Remove person" })).toBeNull();
    expect(screen.getByText(/cannot change your own role/)).toBeTruthy();
    for (const select of within(sites).getAllByRole("combobox")) {
      expect(select.hasAttribute("disabled")).toBe(true);
    }
    for (const button of within(sites).getAllByRole("button", { name: "Remove from site" })) {
      expect(button.hasAttribute("disabled")).toBe(true);
    }
  });

  it("creates an invite, shows the code, lists open invites and revokes one", async () => {
    let invites: Array<{
      id: string;
      person_id: string;
      created_at: number;
      expires_at: number;
      used_at: number | null;
      used_by_node: string | null;
    }> = [];
    const api = (call: FakeCall) => {
      if (call.method === "POST" && call.path === "/api/admin/invites") {
        const body = call.body as { person_id: string; expires_in_s?: number };
        const expires_at = Date.now() + (body.expires_in_s ?? 86_400) * 1000;
        invites = [
          {
            id: `hash-${invites.length + 1}`,
            person_id: body.person_id,
            created_at: Date.now(),
            expires_at,
            used_at: null,
            used_by_node: null,
          },
          ...invites,
        ];
        return { status: 201, body: { code: "ABCD-EFGH", expires_at } };
      }
      if (call.method === "GET" && call.path.startsWith("/api/admin/invites")) {
        const person = new URL(`http://x${call.path}`).searchParams.get("person_id");
        return {
          status: 200,
          body: {
            invites: [
              ...invites.filter((i) => i.person_id === person),
              // an expired and a used one are never shown
              {
                id: "old",
                person_id: person,
                created_at: 0,
                expires_at: 1,
                used_at: null,
                used_by_node: null,
              },
              {
                id: "used",
                person_id: person,
                created_at: 0,
                expires_at: Date.now() + 1e6,
                used_at: 5,
                used_by_node: "n",
              },
            ],
          },
        };
      }
      if (call.method === "DELETE" && call.path.startsWith("/api/admin/invites/")) {
        const id = call.path.split("/").pop();
        invites = invites.filter((i) => i.id !== id);
        return { status: 204 };
      }
      return personPageApi(call);
    };
    const rig = await createAdminRig(45, { api });
    const tom = await addPerson(rig, "Tom Tech", "technician");
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    const table = await screen.findByRole("table", { name: "Open invites" });
    await waitFor(() =>
      expect(within(table).getByText("No open invites. Create one to pair a device.")).toBeTruthy(),
    );
    expect(rig.calls.map((c) => `${c.method} ${c.path}`)).toContain(
      `GET /api/admin/invites?person_id=${tom}`,
    );

    const form = screen.getByRole("form", { name: "Create invite" });
    fireEvent.change(within(form).getByLabelText("Valid for"), { target: { value: "3600" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create invite" }));
    expect((await screen.findByTestId("invite-code")).textContent).toBe("ABCD-EFGH");
    expect(rig.calls.find((c) => c.method === "POST")).toMatchObject({
      method: "POST",
      path: "/api/admin/invites",
      body: { person_id: tom, expires_in_s: 3600 },
    });
    expect(screen.getByText(/enters the code on their phone/).textContent).toContain("Tom Tech");
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(1));
    expect(screen.getByRole("heading", { level: 3, name: "1 open invite" })).toBeTruthy();

    fireEvent.click(within(table).getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(within(table).getByText("No open invites. Create one to pair a device.")).toBeTruthy(),
    );
    expect(
      rig.calls.some((c) => c.method === "DELETE" && c.path === "/api/admin/invites/hash-1"),
    ).toBe(true);
  });

  it("does not offer an invite while the person is still pending, and reports API errors", async () => {
    const rig = await createAdminRig(46, {
      api: (call) =>
        call.method === "GET"
          ? (personPageApi(call) ?? { status: 200, body: { invites: [] } })
          : { status: 404, body: { error: "person_not_found" } },
    });
    rig.flags.offline = true;
    const personId = rig.node.node.newId();
    await rig.node.localWrite({
      entity: "person",
      entity_id: personId,
      kind: "create",
      payload: { name: "New" },
    });
    const probe: { current: SyncContextValue | null } = { current: null };
    render(
      <rig.App
        path={`/settings/people/${personId}`}
        routes={
          <Route
            path="/settings/people/:id"
            element={
              <>
                <PersonPage />
                <SyncProbe probe={probe} />
              </>
            }
          />
        }
      />,
    );
    const button = await screen.findByRole("button", { name: "Create invite" });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Waiting for the sync/)).toBeTruthy();
    rig.flags.offline = false;
    await probe.current?.syncNow();
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toContain("person_not_found");
  });
});

describe("Organization", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("edits the org and adds / edits a site through sync ops", async () => {
    const rig = await createAdminRig(47);
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const org = await screen.findByRole("form", { name: "Organization" });
    const save = within(org).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.change(within(org).getByLabelText("Name"), { target: { value: "Acme Plant" } });
    fireEvent.change(within(org).getByLabelText(/^Currency/), { target: { value: "eur" } });
    fireEvent.click(save);
    const orgState = () => [...rig.authority.store.scan("org")][0];
    await waitFor(() =>
      expect(orgState()?.fields).toMatchObject({ name: "Acme Plant", currency: "EUR" }),
    );

    const sites = screen.getByRole("table", { name: "Sites" });
    expect(within(sites).getAllByRole("row").slice(1)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Add site" }));
    const form = await screen.findByTestId("site-form");
    expect((within(form).getByLabelText(/^Currency/) as HTMLInputElement).value).toBe("EUR");
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: "Site 3" } });
    fireEvent.change(within(form).getByLabelText(/^Code/), { target: { value: "S3" } });
    fireEvent.change(within(form).getByLabelText(/^Time zone/), {
      target: { value: "Europe/Madrid" },
    });
    fireEvent.change(within(form).getByLabelText(/^Locale/), { target: { value: "es-ES" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add site" }));
    await waitFor(() => expect(screen.queryByTestId("site-form")).toBeNull());
    await waitFor(() => expect(within(sites).getAllByRole("row").slice(1)).toHaveLength(3));
    await waitFor(() => {
      const site3 = [...rig.authority.store.scan("site")].find((s) => s.fields.name === "Site 3");
      expect(site3?.fields).toMatchObject({
        org_id: orgState()?.entity_id,
        code: "S3",
        timezone: "Europe/Madrid",
        locale: "es-ES",
        currency: "EUR",
      });
    });

    // edit an existing site's code
    const row = within(sites).getByText("Site 1").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    const edit = await screen.findByRole("form", { name: "Edit site" });
    fireEvent.change(within(edit).getByLabelText(/^Code/), { target: { value: "MAIN" } });
    fireEvent.click(within(edit).getByRole("button", { name: "Save site" }));
    await waitFor(() => expect(rig.authority.store.get("site", SITE_1)?.fields.code).toBe("MAIN"));
  });

  it("shows the numbering hints with the {n} tokens as literal text, in English and Spanish", async () => {
    const rig = await createAdminRig(49);
    const view = render(<rig.App path="/settings/organization" routes={ROUTES} />);
    await screen.findByRole("form", { name: "Organization" });
    expect(
      screen.getByText("Default WO-{n}; {n} is the running number, {n:4} pads it to four digits."),
    ).toBeTruthy();
    expect(
      screen.getByText("Default A-{n:4}; used when an asset is created without a code."),
    ).toBeTruthy();
    view.unmount();

    await activateLocale("es");
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    expect(
      await screen.findByText(
        "Por defecto WO-{n}; {n} es el número correlativo, {n:4} lo rellena a cuatro dígitos.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Por defecto A-{n:4}; se usa cuando un activo se crea sin código."),
    ).toBeTruthy();
  });
});
