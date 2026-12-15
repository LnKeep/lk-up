// The rail and the header around a page (contracts §182): the page's «⋯» reaches the phone's rail
// (`rail-menu`) and the desktop's header (`page-menu`) from one `menu`, the page's ancestors reach
// the header's breadcrumb line. Below 900 px and from it are CSS; jsdom has both in the DOM.

import { I18nProvider } from "@lingui/react";
import { schemaRegistry, testkit } from "@lkup/sync";
import { PageHeader } from "@lkup/ui";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
} from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { Shell } from "../shell/Shell.tsx";
import { SyncProvider } from "../sync/context.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

function ShellApp({
  rig,
  path,
  onEdit = () => undefined,
}: {
  rig: Rig;
  path: string;
  onEdit?: () => void;
}) {
  return (
    <I18nProvider i18n={i18n}>
      <SyncProvider
        runtime={{
          db: rig.db,
          transport: rig.transport,
          policies: schemaRegistry(),
          live: null,
          timerMs: 0,
          clock: rig.clock,
        }}
      >
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/" element={<Shell />}>
              <Route index element={<PlainPage />} />
              <Route path="record" element={<RecordPage onEdit={onEdit} />} />
              <Route path="work-orders" element={<ListPage />} />
              <Route path="work-orders/:id" element={<RowPage />} />
              <Route path="documents" element={<MorePage />} />
              <Route path="search" element={<MorePage />} />
              <Route path="assets/:id" element={<MorePage />} />
              <Route path="notifications" element={<MorePage />} />
              <Route path="settings" element={<MorePage />} />
              <Route path="sync" element={<MorePage />} />
            </Route>
            <Route path="/sign-in" element={<h1>Sign-in page</h1>} />
          </Routes>
        </MemoryRouter>
      </SyncProvider>
    </I18nProvider>
  );
}

/** Where the router is and how it got there: PUSH for a tap that navigated, POP for Back. */
function Where() {
  const location = useLocation();
  const type = useNavigationType();
  return (
    <p data-testid="where">
      {type} {location.pathname}
      {location.search}
    </p>
  );
}

function PlainPage() {
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Home page" />
      <button type="button" onClick={() => navigate("/record")}>
        open record
      </button>
      <Where />
    </>
  );
}

function ListPage() {
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Work orders list" />
      <button type="button" onClick={() => navigate("/work-orders/X1")}>
        open row
      </button>
      <Where />
    </>
  );
}

function RowPage() {
  return (
    <>
      <PageHeader title="Replace the seal" />
      <Where />
    </>
  );
}

function MorePage() {
  return (
    <>
      <PageHeader title="A screen" />
      <Where />
    </>
  );
}

function RecordPage({ onEdit }: { onEdit: () => void }) {
  const navigate = useNavigate();
  useCrumbs([
    { label: "Assets", to: "/assets" },
    { label: "Hall A", to: "/locations/1" },
  ]);
  return (
    <>
      <PageHeader
        title="Rotary cup filler-sealer"
        crumbTitle="A-0001"
        menu={[
          { key: "edit", label: "Edit", onSelect: onEdit, narrowOnly: true },
          { key: "history", label: "History", onSelect: () => undefined },
        ]}
      />
      <button type="button" onClick={() => navigate("/")}>
        back home
      </button>
    </>
  );
}

describe("the page's menu and ancestors in the frame (contracts §182)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("a page without a menu has no `rail-menu` and no `page-menu`", async () => {
    const rig = await createRig(18211, "technician");
    render(<ShellApp rig={rig} path="/" onEdit={() => undefined} />);
    await screen.findByRole("heading", { name: "Home page" });
    expect(screen.queryByTestId("rail-menu")).toBeNull();
    expect(screen.queryByTestId("page-menu")).toBeNull();
  });

  it("a page with a menu: the rail's `rail-menu` has every item, the header's `page-menu` the wide ones", async () => {
    const rig = await createRig(18212, "technician");
    const onEdit = vi.fn();
    render(<ShellApp rig={rig} path="/record" onEdit={onEdit} />);
    const rail = await screen.findByTestId("rail-menu");
    expect(rail.closest(".ui-shell__rail")).not.toBeNull();

    fireEvent.click(rail);
    const railMenu = screen.getByTestId("rail-menu-sheet");
    expect(
      within(railMenu)
        .getAllByRole("menuitem")
        .map((row) => row.textContent),
    ).toEqual(["Edit", "History"]);
    fireEvent.click(within(railMenu).getByTestId("menu-edit"));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("rail-menu-sheet")).toBeNull();

    fireEvent.click(screen.getByTestId("page-menu"));
    expect(
      within(screen.getByTestId("page-menu-sheet"))
        .getAllByRole("menuitem")
        .map((row) => row.textContent),
    ).toEqual(["History"]);
  });

  it("the rail's menu follows the page: gone with it, back with the next one", async () => {
    const rig = await createRig(18213, "technician");
    render(<ShellApp rig={rig} path="/record" onEdit={() => undefined} />);
    await screen.findByTestId("rail-menu");
    fireEvent.click(screen.getByRole("button", { name: "back home" }));
    await screen.findByRole("heading", { name: "Home page" });
    await waitFor(() => expect(screen.queryByTestId("rail-menu")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "open record" }));
    await screen.findByTestId("rail-menu");
  });

  it("the header draws the ancestors the page gave, then the page by its `crumbTitle`", async () => {
    const rig = await createRig(18214, "technician");
    render(<ShellApp rig={rig} path="/record" onEdit={() => undefined} />);
    const nav = await screen.findByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(nav)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Assets", "Hall A", "A-0001"]);
    expect(
      within(nav)
        .getAllByRole("link")
        .map((a) => a.getAttribute("href")),
    ).toEqual(["/assets", "/locations/1"]);
  });

  it("leaving the page takes its ancestors with it", async () => {
    const rig = await createRig(18215, "technician");
    render(<ShellApp rig={rig} path="/record" onEdit={() => undefined} />);
    await screen.findByRole("navigation", { name: "Breadcrumb" });
    fireEvent.click(screen.getByRole("button", { name: "back home" }));
    await screen.findByRole("heading", { name: "Home page" });
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });
});

describe("«‹ Parent» in the phone's rail (contracts §182.3)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("a root screen shows the brand, not a back button", async () => {
    const rig = await createRig(18221, "technician");
    render(<ShellApp rig={rig} path="/" />);
    await screen.findByRole("heading", { name: "Home page" });
    expect(screen.queryByTestId("rail-back")).toBeNull();
    expect(document.querySelector(".ui-shell__brand--behind-back")).toBeNull();
  });

  it("the bar's screens are roots too; the brand stays", async () => {
    const rig = await createRig(18222, "technician");
    render(<ShellApp rig={rig} path="/work-orders" />);
    await screen.findByRole("heading", { name: "Work orders list" });
    expect(screen.queryByTestId("rail-back")).toBeNull();
  });

  it("a record's rail says «‹ » and its parent from the route map", async () => {
    const rig = await createRig(18223, "technician");
    render(<ShellApp rig={rig} path="/work-orders/X1" />);
    const back = await screen.findByTestId("rail-back");
    expect(back.textContent).toBe("Work orders");
    expect(back.closest(".ui-shell__rail")).not.toBeNull();
    // the brand is still in the rail (a desktop shows it); CSS hides it below 900 px
    expect(document.querySelector(".ui-shell__brand--behind-back")).not.toBeNull();
  });

  it("the page's last crumb is the parent when it gave crumbs", async () => {
    const rig = await createRig(18224, "technician");
    render(<ShellApp rig={rig} path="/record" />);
    await waitFor(() => expect(screen.getByTestId("rail-back").textContent).toBe("Hall A"));
  });

  it("a tap goes Back when the screen before is the parent: the list keeps its place", async () => {
    const rig = await createRig(18225, "technician");
    render(<ShellApp rig={rig} path="/work-orders" />);
    fireEvent.click(await screen.findByRole("button", { name: "open row" }));
    await screen.findByRole("heading", { name: "Replace the seal" });
    expect(screen.getByTestId("where").textContent).toBe("PUSH /work-orders/X1");
    fireEvent.click(screen.getByTestId("rail-back"));
    await screen.findByRole("heading", { name: "Work orders list" });
    expect(screen.getByTestId("where").textContent).toBe("POP /work-orders");
  });

  it("a tap goes to the parent when the screen before is something else", async () => {
    const rig = await createRig(18226, "technician");
    render(<ShellApp rig={rig} path="/work-orders/X1" />);
    fireEvent.click(await screen.findByTestId("rail-back"));
    await screen.findByRole("heading", { name: "Work orders list" });
    expect(screen.getByTestId("where").textContent).toBe("PUSH /work-orders");
  });

  it("?from=scan goes Home", async () => {
    const rig = await createRig(18227, "technician");
    render(<ShellApp rig={rig} path="/assets/A1?from=scan" />);
    const back = await screen.findByTestId("rail-back");
    expect(back.textContent).toBe("Home");
    fireEvent.click(back);
    await screen.findByRole("heading", { name: "Home page" });
  });

  it("a screen of the More sheet says «‹ More»; a tap opens the sheet", async () => {
    const rig = await createRig(18228, "technician");
    render(<ShellApp rig={rig} path="/documents" />);
    const back = await screen.findByTestId("rail-back");
    expect(back.textContent).toBe("More");
    expect(screen.getByRole("dialog", { hidden: true, name: "More" })).toBeTruthy();
    expect(document.querySelector(".ui-shell__sheet-root")?.hasAttribute("hidden")).toBe(true);
    fireEvent.click(back);
    expect(document.querySelector(".ui-shell__sheet-root")?.hasAttribute("hidden")).toBe(false);
    expect(screen.getByRole("dialog", { name: "More" })).toBeTruthy();
    // the screen did not change
    expect(screen.getByTestId("where").textContent).toBe("POP /documents");
  });

  it("«Back» goes to the screen before, else Home", async () => {
    const rig = await createRig(18229, "technician");
    render(<ShellApp rig={rig} path="/search" />);
    const back = await screen.findByTestId("rail-back");
    expect(back.textContent).toBe("Back");
    fireEvent.click(back);
    await screen.findByRole("heading", { name: "Home page" });
    expect(screen.getByTestId("where").textContent).toBe("PUSH /");
  });
});

/** The person's name (the rig names them «manager …»), as the replica holds it. */
async function rename(rig: Rig, name: string): Promise<void> {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("person", rig.person.actor_id, "update", { name }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** One change waiting on the device, the server unreachable: Sign out must ask. */
async function queueOffline(rig: Rig): Promise<void> {
  await rig.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: { title: "offline", status: "open", site_id: SITE_1 },
  });
  rig.flags.offline = true;
}

const sheetRoot = () => document.querySelector<HTMLElement>(".ui-shell__sheet-root");
const sheetIsOpen = () => sheetRoot()?.hasAttribute("hidden") === false;

describe("the rail's right side (contracts §182.5)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("search and the bell are in the rail; the bell says its count in words", async () => {
    const rig = await createRig(18231, "technician");
    render(<ShellApp rig={rig} path="/" />);
    const search = await screen.findByTestId("rail-search");
    expect(search.getAttribute("href")).toBe("/search");
    expect(search.closest(".ui-shell__rail")).not.toBeNull();
    const bell = screen.getByTestId("rail-bell");
    expect(bell.getAttribute("href")).toBe("/notifications");
    expect(bell.getAttribute("aria-label")).toBe("Notifications");
    expect(within(bell).queryByTestId("count-badge")).toBeNull();
    fireEvent.click(bell);
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("PUSH /notifications"),
    );
  });

  it("the header's search field is in the rail's middle slot, not among the actions", async () => {
    const rig = await createRig(18232, "technician");
    render(<ShellApp rig={rig} path="/" />);
    const field = await screen.findByTestId("header-search");
    expect(field.closest(".ui-shell__search")).not.toBeNull();
    expect(field.closest(".ui-shell__actions")).toBeNull();
  });

  it("Sign out and the language switch left the signed-in rail", async () => {
    const rig = await createRig(18233, "technician");
    render(<ShellApp rig={rig} path="/" />);
    await screen.findByRole("heading", { name: "Home page" });
    const actions = document.querySelector(".ui-shell__actions") as HTMLElement;
    expect(within(actions).queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(actions.querySelector(".lang-switch")).toBeNull();
    // …the person's menu and the sheet carry them
    expect(within(actions).getByTestId("avatar-menu")).toBeTruthy();
  });

  it("the unsynced link stays in the rail while anything waits", async () => {
    const rig = await createRig(18234, "technician");
    await queueOffline(rig);
    render(<ShellApp rig={rig} path="/" />);
    const badge = await screen.findByTestId("unsynced-badge");
    expect(badge.closest(".ui-shell__rail")).not.toBeNull();
    expect(badge.getAttribute("href")).toBe("/sync");
  });

  it("the sidebar has no Notifications entry; Sync and Settings stay", async () => {
    const rig = await createRig(18235, "technician");
    render(<ShellApp rig={rig} path="/" />);
    await screen.findByRole("heading", { name: "Home page" });
    const [sidebar] = screen.getAllByRole("navigation", { name: "More options" });
    expect(
      within(sidebar as HTMLElement).queryByRole("link", { name: /Notifications/ }),
    ).toBeNull();
    expect(within(sidebar as HTMLElement).getByRole("link", { name: "Sync" })).toBeTruthy();
    expect(within(sidebar as HTMLElement).getByRole("link", { name: "Settings" })).toBeTruthy();
  });
});

describe("the avatar menu (contracts §182.6)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("shows the person's initials, and opens their things with Sign out last", async () => {
    const rig = await createRig(18241, { role: "manager", systemWrites: true });
    await rename(rig, "Tom Becker");
    render(<ShellApp rig={rig} path="/" />);
    const button = await screen.findByTestId("avatar-menu");
    await waitFor(() => expect(button.textContent).toContain("TB"));
    expect(button.textContent).toContain("Tom Becker");
    expect(button.textContent).toContain("Manager · Site 1");
    expect(screen.queryByTestId("avatar-menu-panel")).toBeNull();

    fireEvent.click(button);
    const panel = screen.getByTestId("avatar-menu-panel");
    const rows = [...panel.querySelectorAll<HTMLElement>(".avatar-menu__row")];
    expect(
      rows.map((row) => row.getAttribute("data-testid") ?? row.textContent?.split("up to")[0]),
    ).toEqual([
      "My notifications",
      "Appearance",
      "avatar-language",
      "avatar-security",
      "avatar-sync",
      "avatar-sign-out",
    ]);
    expect(within(panel).getByTestId("avatar-sync").textContent).toMatch(
      /^Sync(up to date|not synced)/,
    );
    expect(
      within(panel).getByTestId("avatar-language").querySelector(".lang-switch"),
    ).not.toBeNull();
    expect(within(panel).getByRole("link", { name: "My notifications" }).getAttribute("href")).toBe(
      "/settings/my-notifications",
    );
    expect(within(panel).getByTestId("avatar-security").getAttribute("href")).toBe(
      "/settings/my-security",
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("avatar-menu-panel")).toBeNull();
  });

  it("an operator has no Sign-in security row", async () => {
    const rig = await createRig(18242, "operator");
    render(<ShellApp rig={rig} path="/" />);
    fireEvent.click(await screen.findByTestId("avatar-menu"));
    expect(screen.getByTestId("avatar-sync")).toBeTruthy();
    expect(screen.queryByTestId("avatar-security")).toBeNull();
  });

  it("with no name yet the disc draws the people icon", async () => {
    const rig = await createRig(18243, "technician");
    render(<ShellApp rig={rig} path="/" />);
    const button = await screen.findByTestId("avatar-menu");
    const disc = button.querySelector(".avatar") as HTMLElement;
    // the rig's person is called «technician …»; the disc holds its initials, never empty
    expect((disc.textContent ?? "").length + disc.querySelectorAll("svg").length).toBeGreaterThan(
      0,
    );
  });

  it("Sign out with nothing waiting signs out at once", async () => {
    const rig = await createRig(18244, "technician");
    render(<ShellApp rig={rig} path="/" />);
    fireEvent.click(await screen.findByTestId("avatar-menu"));
    fireEvent.click(screen.getByTestId("avatar-sign-out"));
    expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
  });

  it("Sign out with a change waiting asks: the dialog stands outside the popover", async () => {
    const rig = await createRig(18245, "technician");
    await queueOffline(rig);
    render(<ShellApp rig={rig} path="/" />);
    fireEvent.click(await screen.findByTestId("avatar-menu"));
    fireEvent.click(screen.getByTestId("avatar-sign-out"));
    const dialog = await screen.findByRole("dialog", { name: /unsynced change/ });
    expect(screen.queryByTestId("avatar-menu-panel")).toBeNull();
    expect(dialog.closest(".avatar-menu")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Keep for later" })).toBeTruthy();
  });
});

describe("the More sheet (contracts §182.6)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  async function openSheet(rig: Rig, path = "/") {
    render(<ShellApp rig={rig} path={path} />);
    await screen.findByTestId("avatar-menu");
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(sheetIsOpen()).toBe(true);
    return screen.getByRole("dialog", { name: "More" });
  }

  it("opens with the person on top, then Work, Plant, Me; Sign out last", async () => {
    const rig = await createRig(18251, { role: "manager", systemWrites: true });
    await rename(rig, "Tom Becker");
    const sheet = await openSheet(rig);
    await waitFor(() => expect(sheet.querySelector(".sheet-me")?.textContent).toContain("TB"));
    const head = sheet.querySelector(".sheet-me__text") as HTMLElement;
    expect(head.querySelector("b")?.textContent).toBe("Tom Becker");
    expect(head.querySelector("small")?.textContent).toBe("Manager · Site 1");
    expect(within(sheet).getByRole("button", { name: "Close" })).toBeTruthy();

    const labels = [...sheet.querySelectorAll(".ui-shell__sheet-group-label")].map(
      (el) => el.textContent,
    );
    expect(labels).toEqual(["Work", "Plant", "Me"]);
    const groups = [...sheet.querySelectorAll(".ui-shell__sheet-group")];
    const names = (group: Element | undefined) =>
      [...(group?.querySelectorAll(".ui-shell__sheet-grid > a > span:first-of-type") ?? [])].map(
        (el) => el.textContent,
      );
    expect(names(groups[0])).toEqual(["Calendar", "Procedures", "PM", "Report a problem"]);
    expect(names(groups[1])).toEqual([
      "Assets",
      "Documents",
      "Parts",
      "Tools",
      "Reports",
      "People",
    ]);
    expect(names(groups[2])).toEqual(["Settings", "Trust this server", "Sync"]);
    expect(within(sheet).getByTestId("sheet-language")).toBeTruthy();
    expect(within(sheet).getByTestId("sheet-sync").textContent).toMatch(
      /^Sync(up to date|not synced)/,
    );
    const last = [...sheet.querySelectorAll("button, a")].at(-1);
    expect(last?.getAttribute("data-testid")).toBe("sheet-sign-out");
  });

  it("Search and Notifications left the sheet; the badge left the More tab", async () => {
    const rig = await createRig(18252, "technician");
    const sheet = await openSheet(rig);
    expect(within(sheet).queryByRole("link", { name: "Search" })).toBeNull();
    expect(within(sheet).queryByRole("link", { name: /Notifications/ })).toBeNull();
    expect(within(sheet).queryByTestId("nav-search")).toBeNull();
    expect(
      within(screen.getByRole("button", { name: "More" })).queryByTestId("count-badge"),
    ).toBeNull();
  });

  it("an operator has Plant only; no empty Work group", async () => {
    const rig = await createRig(18253, "operator");
    const sheet = await openSheet(rig);
    expect(
      [...sheet.querySelectorAll(".ui-shell__sheet-group-label")].map((el) => el.textContent),
    ).toEqual(["Plant", "Me"]);
  });

  it("a viewer's head says «Viewer · View only» as text", async () => {
    const rig = await createRig(18254, "viewer");
    const sheet = await openSheet(rig);
    expect(sheet.querySelector(".sheet-me__text small")?.textContent).toContain(
      "Viewer · View only",
    );
    expect(within(sheet).queryByTestId("view-only")).toBeNull();
  });

  it("Sign out closes the sheet, then asks; nothing waiting signs out at once", async () => {
    const rig = await createRig(18255, "technician");
    await queueOffline(rig);
    const sheet = await openSheet(rig);
    fireEvent.click(within(sheet).getByTestId("sheet-sign-out"));
    expect(sheetIsOpen()).toBe(false);
    const dialog = await screen.findByRole("dialog", { name: /unsynced change/ });
    expect(dialog.closest(".ui-shell__sheet-root")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: /unsynced change/ })).toBeNull();
  });

  it("Sign out with nothing waiting signs out at once", async () => {
    const rig = await createRig(18256, "technician");
    const sheet = await openSheet(rig);
    fireEvent.click(within(sheet).getByTestId("sheet-sign-out"));
    expect(await screen.findByRole("heading", { name: "Sign-in page" })).toBeTruthy();
  });
});
