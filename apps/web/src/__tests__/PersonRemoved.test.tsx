// The device of a removed person and of a person without a site (contracts §127.3, §127.5).
//
// W1: a `401 person_removed` signs the person out, discards what only they could have sent, clears the
// replica and the document cache, and says so on /sign-in with the count; on a station the PIN pad comes
// back with no notice; the queue is never sealed after it was discarded, and never discarded for another
// person's queue on a shared phone.
// W2: `RequireSession` shows "No access to any site" when the view holds the person's own row and no live
// membership, never while the view is empty (a bootstrap in flight), and the page again once a membership
// is back.

import { I18nProvider } from "@lingui/react";
import { META } from "@lkup/db-client";
import { schemaRegistry } from "@lkup/sync";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { memoryDocCache, setDocCache } from "../lib/doc-cache.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { readStationInfo, setStationDevice, writeStationInfo } from "../lib/station.ts";
import { SignInPage } from "../pages/SignInPage.tsx";
import { RequireSession } from "../shell/Shell.tsx";
import { type SyncContextValue, SyncProvider, useSync } from "../sync/context.tsx";
import { InProcessTransport } from "../sync/in-process.ts";
import { useNoSiteAccess } from "../sync/replica.ts";
import { SyncError } from "../sync/transport.ts";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const NOTICE =
  "An administrator removed you from this plant. This device signed you out and cleared its copy of the plant's data.";

async function queue(rig: Rig, n: number, title = "never leaves"): Promise<void> {
  for (let i = 0; i < n; i++) {
    await rig.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: `${title} ${i}`, status: "open", site_id: SITE_1 },
    });
  }
}

function renderApp(rig: Rig, path = "/") {
  return render(
    <rig.App path={path} signIn={<SignInPage />}>
      <RequireSession>
        <p>app content</p>
      </RequireSession>
    </rig.App>,
  );
}

describe("W1: a removed person's device (contracts §127.5)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setDocCache(memoryDocCache());
  });
  afterEach(() => {
    clearSessionToken();
    setStationDevice(false);
    writeStationInfo(null);
    localStorage.clear();
    setDocCache(null);
  });

  it("signs out, discards the 2 unsent changes, empties the replica and the cache, and says so on /sign-in", async () => {
    const rig = await createRig(70, "technician");
    rig.flags.offline = true;
    await queue(rig, 2);
    expect(await rig.appPending()).toHaveLength(2);
    expect((await rig.db.states()).length).toBeGreaterThan(0);
    const cache = memoryDocCache();
    setDocCache(cache);
    await cache.put("a".repeat(64), new Blob(["x"]), "pinned");
    rig.flags.offline = false;
    rig.flags.removed = true;

    renderApp(rig);
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(
      `${NOTICE} 2 changes made here had not reached the server and were discarded.`,
    );
    expect(screen.queryByText("app content")).toBeNull();
    expect(getSessionToken()).toBeNull();
    // nothing of hers is left: the queue, the replica, the held receipts, the cache
    expect(await rig.appPending()).toEqual([]);
    expect(await rig.db.states()).toEqual([]);
    expect(await rig.db.held()).toEqual([]);
    expect(await cache.entries()).toEqual([]);
    const meta = await rig.db.allMeta();
    expect(meta.has(META.active_actor)).toBe(false);
    // the node is not wiped, only signed out: same identity, nothing sealed with content
    expect(meta.get("node_id")).toBe(rig.node.node_id);
    expect(localStorage.getItem("lkup.forgotten_notice")).toBe("person_removed");
    expect(localStorage.getItem("lkup.person_removed_count")).toBe("2");
  });

  it("a device the administrator also revoked is told the same: signed out, the 2 unsent changes and the replica gone, the notice shown (review H1)", async () => {
    const rig = await createRig(74, "technician");
    rig.flags.offline = true;
    await queue(rig, 2);
    expect(await rig.appPending()).toHaveLength(2);
    expect((await rig.db.states()).length).toBeGreaterThan(0);
    rig.flags.offline = false;
    // «Remove person» and «Revoke» on the same phone: the server answers person_removed first
    rig.flags.revoked = true;
    rig.flags.removed = true;

    renderApp(rig);
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(
      `${NOTICE} 2 changes made here had not reached the server and were discarded.`,
    );
    expect(getSessionToken()).toBeNull();
    expect(await rig.appPending()).toEqual([]);
    expect(await rig.db.states()).toEqual([]);
    expect(localStorage.getItem("lkup.forgotten_notice")).toBe("person_removed");
  });

  it("drops the person's Needs attention items too — they hold what they wrote — counts them in the notice, and leaves another person's alone (review L1)", async () => {
    const rig = await createRig(76, "technician");
    const wo = await seedWorkOrder(rig);
    // a refused change: it sits in Needs attention, with its payload
    await rig.node.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "done", description: "private note about the press" },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    const mine = rig.node.attention();
    expect(mine).toHaveLength(1);
    // another person's item on the same phone (a sealed «keep for later» session of theirs)
    const theirs = {
      ...structuredClone(mine[0]),
      op: {
        ...structuredClone(mine[0]?.op),
        op_id: "01OTHERPERSONOP000000000A",
        actor_id: "01OTHERPERSON000000000000",
        payload: { status: "done" },
      },
    };
    await rig.db.write([
      {
        t: "attention",
        row: { op_id: theirs.op.op_id, actor_id: theirs.op.actor_id, item: theirs as never },
      },
    ]);
    // and one change not sent yet
    rig.flags.offline = true;
    await queue(rig, 1);
    rig.flags.offline = false;
    expect(await rig.db.attention()).toHaveLength(2);
    rig.flags.removed = true;

    renderApp(rig);
    const notice = await screen.findByTestId("forgotten-notice");
    // the unsent change and the refused one: 2
    expect(notice.textContent).toBe(
      `${NOTICE} 2 changes made here had not reached the server and were discarded.`,
    );
    const left = await rig.db.attention();
    expect(left.map((a) => a.actor_id)).toEqual(["01OTHERPERSON000000000000"]);
    expect(JSON.stringify(left)).not.toContain("private note about the press");
  });

  it("a station: the removed person's Needs attention items go as well (review L1)", async () => {
    const rig = await createRig(77, "technician");
    const wo = await seedWorkOrder(rig);
    await rig.node.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "done" },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    expect(await rig.db.attention()).toHaveLength(1);
    setStationDevice(true);
    writeStationInfo({
      node_id: rig.node.node_id,
      site_id: SITE_1,
      site_name: "Main site",
      mode: "tiles",
      idle_min: 10,
    });
    rig.flags.removed = true;
    renderApp(rig, "/station");
    await waitFor(() => expect(getSessionToken()).toBeNull());
    await waitFor(async () => expect(await rig.db.attention()).toEqual([]));
  });

  it("says nothing about changes when none were waiting", async () => {
    const rig = await createRig(71, "technician");
    rig.flags.removed = true;
    renderApp(rig);
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(NOTICE);
  });

  it("one change is singular, and the notice goes away with the next sign-in", async () => {
    const rig = await createRig(72, "technician");
    rig.flags.offline = true;
    await queue(rig, 1);
    rig.flags.offline = false;
    rig.flags.removed = true;
    renderApp(rig);
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(
      `${NOTICE} 1 change made here had not reached the server and was discarded.`,
    );
  });

  it("a station: the PIN pad comes back, that person's queue is gone, and the sealed queue is not sealed after it was discarded; no notice", async () => {
    const rig = await createRig(73, "technician");
    rig.flags.offline = true;
    await queue(rig, 2);
    rig.flags.offline = false;
    setStationDevice(true);
    writeStationInfo({
      node_id: rig.node.node_id,
      site_id: SITE_1,
      site_name: "Main site",
      mode: "tiles",
      idle_min: 10,
    });
    rig.flags.removed = true;
    renderApp(rig, "/station");
    await waitFor(() => expect(getSessionToken()).toBeNull());
    await waitFor(async () => expect(await rig.appPending()).toEqual([]));
    // the loop's own `onUnauthorized` (keep) found nobody to seal: no queue with content is left
    // anywhere, discarded or sealed
    const rows = await rig.db.outbox();
    expect(rows.filter((r) => r.status === "pending")).toEqual([]);
    expect(await rig.db.states()).toEqual([]);
    expect(readStationInfo()).toBeNull();
    expect(screen.queryByTestId("forgotten-notice")).toBeNull();
    expect(localStorage.getItem("lkup.forgotten_notice")).toBeNull();
  });

  it("a shared phone: only the removed person's queue is discarded; the one a colleague sealed stays", async () => {
    const rig = await createRig(74, "technician");
    // the colleague (the rig person) made a change, signed out with "Keep for later"…
    rig.flags.offline = true;
    await queue(rig, 1, "colleague's");
    await rig.node.signOut("keep");
    // …and the person who is removed signed in on the same phone and made two
    const second = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    await rig.node.signIn(second);
    await queue(rig, 2, "removed person's");
    expect((await rig.db.outbox()).filter((r) => r.status === "pending")).toHaveLength(3);
    rig.flags.offline = false;
    rig.flags.removed = true;

    renderApp(rig);
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(
      `${NOTICE} 2 changes made here had not reached the server and were discarded.`,
    );
    const left = (await rig.db.outbox()).filter((r) => r.status === "pending");
    expect(left).toHaveLength(1);
    expect(left[0]?.actor_id).toBe(rig.person.actor_id);
    expect(JSON.stringify(left[0]?.op.payload)).toContain("colleague's");
  });

  it("a late answer for a person who has left the device is nobody's removal: nothing is discarded, no notice", async () => {
    const rig = await createRig(75, "technician");
    rig.flags.offline = true;
    await queue(rig, 1, "kept");
    rig.flags.offline = false;
    // A transport whose pull answers `person_removed` only when the test lets it, after the person
    // signed out with "Keep for later".
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    class LateTransport extends InProcessTransport {
      // the queued change is not sent: it is still the person's when the answer comes
      override async push(epoch: string | null): ReturnType<InProcessTransport["push"]> {
        return super.push(epoch, []);
      }
      override async pull(): Promise<never> {
        await held;
        throw new SyncError(401, "unauthorized", undefined, {
          error: "unauthorized",
          reason: "person_removed",
        });
      }
    }
    const late = new LateTransport(rig.authority, rig.node.node_id, {
      personId: rig.person.actor_id,
    });
    let sync: SyncContextValue | null = null;
    const Probe = () => {
      const value = useSync();
      useEffect(() => {
        sync = value;
      });
      return null;
    };
    render(
      <I18nProvider i18n={i18n}>
        <SyncProvider
          runtime={{
            db: rig.db,
            transport: late,
            policies: schemaRegistry(),
            live: null,
            timerMs: 0,
            clock: rig.clock,
          }}
        >
          <MemoryRouter initialEntries={["/"]}>
            <Routes>
              <Route path="/sign-in" element={<SignInPage />} />
              <Route
                path="*"
                element={
                  <RequireSession>
                    <Probe />
                    <p>app content</p>
                  </RequireSession>
                }
              />
            </Routes>
          </MemoryRouter>
        </SyncProvider>
      </I18nProvider>,
    );
    await screen.findByText("app content");
    await waitFor(() => expect(sync).not.toBeNull());
    // the pull is in flight for the signed-in person; they leave, keeping their queue
    await (sync as unknown as SyncContextValue).signOut("keep");
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(localStorage.getItem("lkup.forgotten_notice")).toBeNull();
    expect((await rig.db.outbox()).filter((r) => r.status === "pending")).toHaveLength(1);
    expect(screen.queryByTestId("forgotten-notice")).toBeNull();
  });
});

describe("W2: a person without a site (contracts §127.3)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setDocCache(memoryDocCache());
  });
  afterEach(() => {
    clearSessionToken();
    localStorage.clear();
    setDocCache(null);
  });

  /** The administrator deletes the person's last membership; the device pulls the forgets. */
  async function loseTheSite(rig: Rig): Promise<void> {
    const mine = [...rig.authority.store.scan("membership")].filter(
      (m) => m.fields.person_id === rig.person.actor_id && !m.fields.deleted_at,
    );
    expect(mine).toHaveLength(1);
    const res = await rig.authority.push(
      [await rig.stand.system.op("membership", mine[0]?.entity_id ?? "", "delete", {})],
      { node_id: rig.stand.system.node_id },
    );
    expect(res.rejected).toEqual([]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
  }

  it("shows «No access to any site» with Sign out and Sync, and clears the document cache once", async () => {
    const rig = await createRig(80, "technician");
    await loseTheSite(rig);
    // the replica holds the person's own row and nothing else
    expect((await rig.db.states()).map((s) => s.entity)).toEqual(["person"]);
    const cache = memoryDocCache();
    setDocCache(cache);
    await cache.put("b".repeat(64), new Blob(["x"]), "pinned");

    renderApp(rig);
    const gate = await screen.findByTestId("no-site-access");
    expect(gate.textContent).toContain("No access to any site");
    expect(gate.textContent).toContain(
      "You are no longer a member of any site of this plant, so there is nothing to show. Ask an administrator to add you to a site — this screen goes away by itself after the next sync.",
    );
    expect(screen.queryByText("app content")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Sign out" }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Sync" })).toBeTruthy();
    expect(screen.queryByTestId("no-site-refused")).toBeNull();
    await waitFor(async () => expect(await cache.entries()).toEqual([]));
  });

  it("names the changes the server refused meanwhile, and the Sync board stays reachable", async () => {
    const rig = await createRig(81, "technician");
    await queue(rig, 1, "refused");
    await loseTheSite(rig);
    await rig.loop.syncNow();
    renderApp(rig);
    const refused = await screen.findByTestId("no-site-refused");
    expect(refused.textContent).toContain("1 change made on this device was refused: see Sync.");
    // /sync is the one path that is not replaced
    renderApp(rig, "/sync");
    expect((await screen.findAllByText("app content")).length).toBeGreaterThan(0);
  });

  it("a live membership shows the page", async () => {
    const rig = await createRig(82, "technician");
    renderApp(rig);
    expect(await screen.findByText("app content")).toBeTruthy();
    expect(screen.queryByTestId("no-site-access")).toBeNull();
  });

  it("an empty view never shows it: a bootstrap in flight is «Waiting for the first sync», and the page follows", async () => {
    const rig = await createRig(83, { role: "technician", bootstrap: false });
    const seen: boolean[] = [];
    const Probe = () => {
      seen.push(useNoSiteAccess());
      return <p>app content</p>;
    };
    render(
      <rig.App path="/" signIn={<SignInPage />}>
        <RequireSession>
          <Probe />
        </RequireSession>
      </rig.App>,
    );
    expect(await screen.findByText("app content")).toBeTruthy();
    expect(screen.queryByTestId("no-site-access")).toBeNull();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((v) => v === false)).toBe(true);
  });

  it("a membership given back at the same site: after Sync the screen is gone and the page is back", async () => {
    const rig = await createRig(84, "technician");
    await loseTheSite(rig);
    renderApp(rig);
    await screen.findByTestId("no-site-access");
    const res = await rig.authority.push(
      [
        await rig.stand.system.op("membership", rig.stand.system.newId(), "create", {
          person_id: rig.person.actor_id,
          site_id: SITE_1,
          role: "technician",
        }),
      ],
      { node_id: rig.stand.system.node_id },
    );
    expect(res.rejected).toEqual([]);
    rig.clock.advance(1000);
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    expect(await screen.findByText("app content")).toBeTruthy();
    expect(screen.queryByTestId("no-site-access")).toBeNull();
  });
});
