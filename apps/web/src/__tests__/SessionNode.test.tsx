// Contracts §34 — a session that is not this node's, the cause of the import that waited for good.
// (1) At start: a token in localStorage but a fresh database (storage reset, the OPFS fallback to
// memory) — the server's session names another node, so the app drops the token and asks to sign
// in, saying why. (2) In use: the server refuses this node's pushes as `node_mismatch` without a
// receipt — the app drops the session, keeps the queue, and after the sign-in that pairs this node
// the queue goes out.

import { I18nProvider } from "@lingui/react";
import { MemoryClientDb } from "@lkup/db-client";
import { schemaRegistry, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { clearSessionToken, getSessionToken, setSessionToken } from "../lib/session.ts";
import { SignInPage } from "../pages/SignInPage.tsx";
import { RequireSession } from "../shell/Shell.tsx";
import { SyncProvider } from "../sync/context.tsx";
import { createSignInRig, RIG_INVITE } from "./signin-rig.tsx";
import { createRig, SITE_1 } from "./sync-rig.tsx";

const { createTestNode, enrol } = testkit;

const NOTICE =
  "This device's identity changed (its local storage was reset), so the server does not know it. Sign in again; changes waiting on this device are kept.";

async function signInWithInvite(code: string): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: "Invite code" }));
  const field = screen.getByLabelText("Invite code");
  await waitFor(() => expect(field.hasAttribute("disabled")).toBe(false));
  fireEvent.change(field, { target: { value: code } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("a session made for another node (contracts §34)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    localStorage.removeItem("lkup.forgotten_notice");
  });
  afterEach(() => {
    clearSessionToken();
    localStorage.removeItem("lkup.forgotten_notice");
  });

  it("at start, a token on a fresh database is dropped and /sign-in says why; signing in pairs the new node", async () => {
    const rig = await createSignInRig(3400);
    const pair = await rig.transport.pair({
      code: RIG_INVITE,
      node: { node_id: rig.node.node_id, public_key: rig.node.keys.publicKeyB64, kind: "browser" },
    });
    setSessionToken(pair.token);
    // The app opens a fresh database: a new node, while the token names rig.node.
    const fresh = new MemoryClientDb();
    render(
      <I18nProvider i18n={i18n}>
        <SyncProvider
          runtime={{
            db: fresh,
            transport: rig.transport,
            policies: schemaRegistry(),
            live: null,
            timerMs: 0,
          }}
        >
          <MemoryRouter initialEntries={["/"]}>
            <Routes>
              <Route path="/sign-in" element={<SignInPage />} />
              <Route
                path="*"
                element={
                  <RequireSession>
                    <p>app content</p>
                  </RequireSession>
                }
              />
            </Routes>
          </MemoryRouter>
        </SyncProvider>
      </I18nProvider>,
    );
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(NOTICE);
    expect(getSessionToken()).toBeNull();
    expect(screen.queryByText("app content")).toBeNull();
    expect(localStorage.getItem("lkup.forgotten_notice")).toBe("node_changed");
    const freshNodeId = (await fresh.allMeta()).get("node_id");
    expect(freshNodeId).toBeTruthy();
    expect(freshNodeId).not.toBe(rig.node.node_id);

    // Signing in pairs this node: the session is its own now and the app opens.
    await signInWithInvite(RIG_INVITE);
    await screen.findByText("app content");
    expect(rig.transport.nodeId).toBe(freshNodeId);
    expect(getSessionToken()).not.toBeNull();
    expect(localStorage.getItem("lkup.forgotten_notice")).toBeNull();
  });

  it("in use, pushes refused as node_mismatch drop the session and keep the queue, which goes out after the sign-in", async () => {
    const rig = await createRig(3401);
    rig.flags.offline = true;
    const op = await rig.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "written before the session went wrong", status: "open", site_id: SITE_1 },
    });
    rig.flags.offline = false;
    // The session is rebound to another node of the same person (as a token handed to another
    // device would be): the server now refuses what this node signs.
    const other = await createTestNode({ seed: 3402, actor: rig.person, clock: rig.clock });
    await enrol(rig.stand, other);
    rig.transport.nodeId = other.node_id;
    const logBefore = rig.authority.log.length;
    render(
      <rig.App path="/" signIn={<SignInPage />}>
        <RequireSession>
          <p>app content</p>
        </RequireSession>
      </rig.App>,
    );
    // the provider's first round is refused → the session is dropped, the notice shows
    const notice = await screen.findByTestId("forgotten-notice");
    expect(notice.textContent).toBe(NOTICE);
    expect(getSessionToken()).toBeNull();
    expect(rig.authority.log).toHaveLength(logBefore);
    // nothing was wiped: the queue and the replica are still there for the person's return
    const rows = await rig.db.outbox();
    expect(rows.filter((r) => r.status === "pending").map((r) => r.op_id)).toEqual([op.op_id]);
    expect((await rig.db.states()).length).toBeGreaterThan(0);
    expect(await rig.db.attention()).toEqual([]);

    // Signing in pairs this node again; the queued op goes out and is confirmed.
    await signInWithInvite("INVITE-1");
    await screen.findByText("app content");
    expect(rig.transport.nodeId).toBe(rig.node.node_id);
    await waitFor(async () => {
      const after = await rig.db.outbox();
      expect(after.filter((r) => r.status === "pending")).toEqual([]);
    });
    expect(rig.authority.store.get("work_order", op.entity_id)?.fields.title).toBe(
      "written before the session went wrong",
    );
  });
});
