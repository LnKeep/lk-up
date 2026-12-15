// The settings gate across a server restore (plan 4.3 item 7): the app empties its replica and
// bootstraps into the new epoch, and for that moment holds no membership at all. The gate keeps
// the role it last saw for the same person through that moment, and only then.

import { I18nProvider } from "@lingui/react";
import type { Role } from "@lkup/schema";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { RoleGate } from "../pages/settings/shared.tsx";

const view = vi.hoisted(() => ({
  role: "admin" as Role | null,
  memberships: 2,
  personId: "01M3DX0BBPV6TK71Z9D99Q0FP1" as string | null,
}));

vi.mock("../sync/replica.ts", () => ({
  useRole: () => view.role,
  useLive: () => Array.from({ length: view.memberships }, (_, i) => ({ entity_id: `m${i}` })),
}));

vi.mock("../sync/context.tsx", () => ({
  useSync: () => ({ personId: view.personId, state: { lastSyncAt: 1, lastError: null } }),
}));

function gate() {
  return (
    <I18nProvider i18n={i18n}>
      <MemoryRouter>
        <RoleGate minimum="admin">
          <p>the server screen</p>
        </RoleGate>
      </MemoryRouter>
    </I18nProvider>
  );
}

describe("RoleGate across an emptied replica", () => {
  beforeEach(async () => {
    await activateLocale("en");
    view.role = "admin";
    view.memberships = 2;
    view.personId = "01M3DX0BBPV6TK71Z9D99Q0FP1";
  });

  it("keeps the screen while the replica holds no membership, closes when the role is gone", () => {
    const { rerender } = render(gate());
    expect(screen.getByText("the server screen")).toBeTruthy();

    // The restore: replica emptied, the bootstrap not back yet.
    view.role = null;
    view.memberships = 0;
    rerender(gate());
    expect(screen.getByText("the server screen")).toBeTruthy();
    expect(screen.queryByText("Admins only")).toBeNull();

    // Back: the same person is still an admin.
    view.role = "admin";
    view.memberships = 2;
    rerender(gate());
    expect(screen.getByText("the server screen")).toBeTruthy();

    // A replica with memberships but none of this person's: the rights are gone.
    view.role = null;
    rerender(gate());
    expect(screen.queryByText("the server screen")).toBeNull();
    expect(screen.getByText("Admins only")).toBeTruthy();
  });

  it("keeps nothing for another person or a gate that never saw the role", () => {
    const { rerender, unmount } = render(gate());
    view.personId = "01M3DX0BBPV6TK71Z9D99Q0FP2";
    view.role = null;
    view.memberships = 0;
    rerender(gate());
    expect(screen.getByText("Admins only")).toBeTruthy();
    unmount();

    render(gate());
    expect(screen.queryByText("the server screen")).toBeNull();
  });
});
