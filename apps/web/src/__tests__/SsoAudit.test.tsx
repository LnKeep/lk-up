// Settings → Security names the single sign-on events and puts the reason of a refused sign-in in
// words (contracts §120.11, §120.13): `email_self_written` — «The address was entered by the person:
// change it on their card to make it count.» — and two more an administrator can act on; any other
// reason stays the plain «key: value» line.

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SecurityPage } from "../pages/settings/SecurityPage.tsx";
import { createAdminRig, type FakeCall } from "./admin-rig.tsx";

const T0 = Date.UTC(2026, 9, 4, 9, 0, 0);

function event(id: number, what: string, detail: Record<string, unknown> | null) {
  return {
    id: String(id),
    at: T0 - id * 1000,
    who: null,
    what,
    node: null,
    ip: "192.168.1.30",
    detail,
  };
}

const EVENTS = [
  event(1, "sso_provider_saved", { provider_id: "P", created: true, fields: ["name"] }),
  event(2, "sso_provider_tested", { ok: true }),
  event(3, "sso_provider_deleted", { provider_id: "P", identities: 2 }),
  event(4, "sso_linked", { by: "self" }),
  event(5, "sso_unlinked", { by: "admin" }),
  event(6, "sso_sign_in_failed", { error: "not_linked", reason: "email_self_written" }),
  event(7, "sso_sign_in_failed", { error: "not_linked", reason: "email_no_history" }),
  event(8, "sso_sign_in_failed", { error: "not_linked", reason: "admin_must_link" }),
  event(9, "sso_sign_in_failed", { error: "not_linked", reason: "unknown_email" }),
  event(10, "sso_rate_limited", { route: "start" }),
];

describe("Settings → Security: single sign-on events (contracts §120.11, §120.13)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
  });

  it("labels the seven kinds and words the reasons an administrator can act on", async () => {
    const api = (c: FakeCall) => {
      if (c.method === "GET" && c.path === "/api/admin/policy") {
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
      if (c.method === "GET" && c.path === "/api/admin/audit") {
        return { status: 200, body: { events: EVENTS } };
      }
      return undefined;
    };
    const rig = await createAdminRig(7301, { api });
    render(
      <rig.App
        path="/settings/security"
        routes={<Route path="/settings/security" element={<SecurityPage />} />}
      />,
    );
    const table = await screen.findByRole("table", { name: "Audit log" });
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(EVENTS.length + 1));
    const rows = within(table).getAllByRole("row").slice(1);
    const cells = (i: number) => rows[i]?.textContent ?? "";
    expect(cells(0)).toContain("Single sign-on settings saved");
    expect(cells(1)).toContain("Single sign-on tested");
    expect(cells(2)).toContain("Single sign-on removed");
    expect(cells(3)).toContain("Account linked for single sign-on");
    expect(cells(4)).toContain("Single sign-on account unlinked");
    expect(cells(5)).toContain("Single sign-on refused");
    expect(cells(9)).toContain("Single sign-on attempts limited");
    expect(cells(5)).toContain(
      "The address was entered by the person: change it on their card to make it count.",
    );
    expect(cells(6)).toContain("The server does not know who wrote the address on the card");
    expect(cells(7)).toContain("An administrator is never linked by email");
    // a reason with no sentence stays the plain line
    expect(cells(8)).toContain("reason: unknown_email");
  });
});
