// Forget device (tails §10): a `403 node_forgotten` from any call wipes the database, drops the
// session and shows the notice on /sign-in; the runtime comes back with a new node identity. A
// `403 node_revoked` does the same when nothing is waiting to be pushed — the revoked key can never
// pair again, so the device would otherwise sit "signed in" with every call refused.

import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { SignInPage } from "../pages/SignInPage.tsx";
import { RequireSession } from "../shell/Shell.tsx";
import { createRig, SITE_1 } from "./sync-rig.tsx";

describe("node_forgotten", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("wipes the device, clears the session and tells the person once on /sign-in", async () => {
    const rig = await createRig(50);
    rig.flags.offline = true;
    await rig.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "never leaves", status: "open", site_id: SITE_1 },
    });
    expect(await rig.db.outbox()).toHaveLength(1);
    expect((await rig.db.states()).length).toBeGreaterThan(0);
    const oldNodeId = rig.node.node_id;
    rig.flags.offline = false;
    rig.flags.forgotten = true; // the administrator forgot this node
    render(
      <rig.App path="/" signIn={<SignInPage />}>
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    // the provider's first round is refused → wipe → no session → /sign-in with the notice
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(
      "This device was removed by an administrator. Its local data was erased.",
    );
    expect(screen.queryByText("app content")).toBeNull();
    expect(getSessionToken()).toBeNull();
    expect(await rig.db.outbox()).toEqual([]);
    expect(await rig.db.states()).toEqual([]);
    expect(await rig.db.held()).toEqual([]);
    expect(await rig.db.attention()).toEqual([]);
    // the runtime reopened on the same database with a fresh identity
    await waitFor(async () => {
      const meta = await rig.db.allMeta();
      expect(meta.get("node_id")).toBeTruthy();
      expect(meta.get("node_id")).not.toBe(oldNodeId);
      expect(meta.has("active_actor")).toBe(false);
      expect(meta.has("last_contact_at")).toBe(false);
    });
    expect(localStorage.getItem("lkup.forgotten_notice")).toBe("forgotten");
  });
});

describe("node_revoked", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("with nothing unsynced starts over as a fresh node and says why on /sign-in", async () => {
    const rig = await createRig(50);
    const oldNodeId = rig.node.node_id;
    rig.flags.revoked = true;
    render(
      <rig.App path="/" signIn={<SignInPage />}>
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(
      "An administrator revoked this device's access, so it has started over. Sign in again.",
    );
    expect(screen.queryByText("app content")).toBeNull();
    expect(getSessionToken()).toBeNull();
    await waitFor(async () => {
      const meta = await rig.db.allMeta();
      expect(meta.get("node_id")).toBeTruthy();
      expect(meta.get("node_id")).not.toBe(oldNodeId);
    });
    expect(localStorage.getItem("lkup.forgotten_notice")).toBe("revoked");
  });

  it("keeps a device that still has ops to push", async () => {
    const rig = await createRig(50);
    rig.flags.offline = true;
    await rig.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "still queued", status: "open", site_id: SITE_1 },
    });
    rig.flags.offline = false;
    rig.flags.revoked = true;
    render(
      <rig.App path="/" signIn={<SignInPage />}>
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    expect(await screen.findByText("app content")).toBeTruthy();
    // a few rounds are refused, nothing is wiped
    await new Promise((r) => setTimeout(r, 300));
    expect(await rig.db.outbox()).toHaveLength(1);
    expect(screen.queryByTestId("forgotten-notice")).toBeNull();
  });
});
