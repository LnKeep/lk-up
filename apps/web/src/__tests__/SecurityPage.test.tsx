import { render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SecurityPage } from "../pages/settings/SecurityPage.tsx";
import { addPerson, createAdminRig, type FakeCall } from "./admin-rig.tsx";

const T0 = Date.UTC(2026, 8, 26, 9, 0, 0);

describe("SecurityPage (plan 5.5)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("shows the policy and the audit log with names from the replica", async () => {
    let tom = "";
    const api = (call: FakeCall) => {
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
        return {
          status: 200,
          body: {
            events: [
              {
                id: "3",
                at: T0,
                who: tom,
                what: "sign_in",
                node: "01NODE00000000000000000ABC",
                ip: "192.168.1.30",
                detail: { login: "tom", method: "password" },
              },
              {
                id: "2",
                at: T0 - 60_000,
                who: null,
                what: "sign_in_failed",
                node: null,
                ip: "192.168.1.30",
                detail: { login: "tom", reason: "wrong_password" },
              },
              {
                id: "1",
                at: T0 - 120_000,
                who: null,
                what: "custom_event",
                node: null,
                ip: null,
                detail: null,
              },
              // Contracts §115.4–115.5: the four kinds of the API, labelled
              {
                id: "7",
                at: T0 - 180_000,
                who: null,
                what: "api_rate_limited",
                node: null,
                ip: "10.0.0.9",
                detail: { scope: "address" },
              },
              {
                id: "6",
                at: T0 - 190_000,
                who: null,
                what: "api_token_refused",
                node: null,
                ip: "10.0.0.9",
                detail: { reason: "unknown" },
              },
              {
                id: "5",
                at: T0 - 200_000,
                who: tom,
                what: "api_token_revoked",
                node: null,
                ip: null,
                detail: { token_id: "T1", person_id: tom },
              },
              {
                id: "4",
                at: T0 - 210_000,
                who: tom,
                what: "api_token_created",
                node: null,
                ip: null,
                detail: { token_id: "T1", scope: "read", hint: "AbCd" },
              },
            ],
          },
        };
      }
      return undefined;
    };
    const rig = await createAdminRig(90, { api });
    tom = await addPerson(rig, "Tom Tech", "technician");
    render(
      <rig.App
        path="/settings/security"
        routes={<Route path="/settings/security" element={<SecurityPage />} />}
      />,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Security" })).toBeTruthy();
    const board = screen.getByTestId("policy-board");
    await waitFor(() => expect(within(board).getByText("≥ 8")).toBeTruthy());
    expect(within(board).getByText("30 d")).toBeTruthy();
    expect(within(board).getByText("5 / 5 min")).toBeTruthy();
    expect(within(board).getByText("72 h")).toBeTruthy();

    const table = screen.getByRole("table", { name: "Audit log" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(7));
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows[0]?.textContent).toContain("Signed in");
    expect(rows[0]?.textContent).toContain("Tom Tech");
    expect(rows[0]?.textContent).toContain("192.168.1.30 · 000ABC");
    expect(rows[0]?.textContent).toContain("login: tom · method: password");
    expect(rows[1]?.textContent).toContain("Sign-in refused");
    expect(rows[2]?.textContent).toContain("custom_event");
    expect(rows[3]?.textContent).toContain("API blocked (too many requests)");
    expect(rows[3]?.textContent).toContain("scope: address");
    expect(rows[4]?.textContent).toContain("API token refused");
    expect(rows[4]?.textContent).toContain("reason: unknown");
    expect(rows[5]?.textContent).toContain("API token revoked");
    expect(rows[6]?.textContent).toContain("API token made");
    expect(rows[6]?.textContent).toContain("hint: AbCd");
  });

  // Contracts §146.1: the four audit kinds of the LineKeeper On devices, labelled and with their details
  it("labels the LineKeeper device events and shows their details, never a key", async () => {
    const api = (call: FakeCall) => {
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
        const row = (
          id: string,
          what: string,
          detail: Record<string, unknown>,
          ip: string | null,
        ) => ({
          id,
          at: T0 - Number(id) * 1000,
          who: null,
          what,
          node: null,
          ip,
          detail,
        });
        return {
          status: 200,
          body: {
            events: [
              row("1", "lk_device_refused", { reason: "revoked", link_id: "L1" }, "192.168.1.44"),
              row(
                "2",
                "lk_device_bound",
                { link_id: "L1", device_name: "linekeeper-660d" },
                "192.168.1.44",
              ),
              row(
                "3",
                "lk_device_revoked",
                { link_id: "L0", asset_id: "A1", device_id: null },
                null,
              ),
              row("4", "lk_device_created", { link_id: "L1", name: "Press", hint: "Ab3_" }, null),
            ],
          },
        };
      }
      return undefined;
    };
    const rig = await createAdminRig(91, { api });
    render(
      <rig.App
        path="/settings/security"
        routes={<Route path="/settings/security" element={<SecurityPage />} />}
      />,
    );
    const table = await screen.findByRole("table", { name: "Audit log" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(4));
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows[0]?.textContent).toContain("LineKeeper device refused");
    expect(rows[0]?.textContent).toContain("reason: revoked");
    expect(rows[1]?.textContent).toContain("LineKeeper device connected");
    expect(rows[1]?.textContent).toContain("device_name: linekeeper-660d");
    expect(rows[2]?.textContent).toContain("LineKeeper device link revoked");
    expect(rows[3]?.textContent).toContain("LineKeeper device link made");
    expect(rows[3]?.textContent).toContain("hint: Ab3_");
  });
});

describe("the automation audit in words (contracts §119.17 e; review J)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  const RULE = "01K00000000000000000000R01";
  const policy = {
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
  };

  async function open(events: (people: { tom: string; mia: string }) => unknown[]) {
    const people = { tom: "", mia: "" };
    const api = (call: FakeCall) => {
      if (call.method === "GET" && call.path === "/api/admin/policy") {
        return { status: 200, body: policy };
      }
      if (call.method === "GET" && call.path === "/api/admin/audit") {
        return { status: 200, body: { events: events(people) } };
      }
      return undefined;
    };
    const rig = await createAdminRig(91, { api });
    people.tom = await addPerson(rig, "Tom Tech", "technician");
    people.mia = await addPerson(rig, "Mia Manager", "manager");
    render(
      <rig.App
        path="/settings/security"
        routes={<Route path="/settings/security" element={<SecurityPage />} />}
      />,
    );
    const table = await screen.findByRole("table", {
      name: i18n.locale === "es" ? "Registro de auditoría" : "Audit log",
    });
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBeGreaterThan(1));
    return within(table).getAllByRole("row").slice(1);
  }

  const saved = {
    rule_id: RULE,
    name: "Route requests",
    site_id: null,
    trigger: { kind: "event", event: "request.created" },
    conditions: { priorities: ["high", "critical"] },
    actions: [
      { type: "raise_priority", priority: "critical" },
      { type: "notify", to: [{ role: "site_managers" }], note: "Look at {number}" },
    ],
  };

  it("a rule made says what it was made to do: where, when, only if, then", async () => {
    const rows = await open(() => [
      {
        id: "1",
        at: T0,
        who: null,
        what: "automation_created",
        node: null,
        ip: null,
        detail: saved,
      },
    ]);
    const text = rows[0]?.textContent ?? "";
    expect(text).toContain("Automation rule made");
    expect(text).toContain(
      "Route requests · All sites · When a request is created · Only if: Priority: High, Critical · Then: Raise the priority to Critical; Notify The site's managers: “Look at {number}”",
    );
    // not the raw object
    expect(text).not.toContain("conditions:");
  });

  it("a rule changed says what changed, before → after, and the change of owner; switching on a rule that switched itself off says what it had been", async () => {
    const rows = await open((p) => [
      {
        id: "3",
        at: T0,
        who: p.mia,
        what: "automation_updated",
        node: null,
        ip: null,
        detail: {
          rule_id: RULE,
          name: "Route requests",
          fields: ["active", "paused_reason"],
          changes: { active: [false, true], paused_reason: ["flood", null] },
        },
      },
      {
        id: "2",
        at: T0 - 1000,
        who: p.mia,
        what: "automation_updated",
        node: null,
        ip: null,
        detail: {
          rule_id: RULE,
          name: "Route requests",
          fields: ["conditions", "actions"],
          changes: {
            conditions: [{}, { priorities: ["high"] }],
            actions: [
              [{ type: "raise_priority", priority: "high" }],
              [{ type: "raise_priority", priority: "critical" }],
            ],
          },
          owner: [p.tom, p.mia],
        },
      },
      {
        id: "1",
        at: T0 - 2000,
        who: p.mia,
        what: "automation_updated",
        node: null,
        ip: null,
        detail: {
          rule_id: RULE,
          name: "Escalate",
          fields: ["name", "site_id", "trigger"],
          changes: {
            name: ["Route requests", "Escalate"],
            site_id: [null, "S-gone"],
            trigger: [
              { kind: "event", event: "request.created" },
              { kind: "wait", wait: "request.new", after_min: 30, repeat_min: null, repeat_max: 0 },
            ],
          },
        },
      },
    ]);
    expect(rows[0]?.textContent).toContain(
      "Route requests · State: Switched off: it fired too often → On",
    );
    expect(rows[1]?.textContent).toContain(
      "Route requests · Only if: — → Priority: High · Then: Raise the priority to High → Raise the priority to Critical · Owner: Tom Tech → Mia Manager",
    );
    expect(rows[2]?.textContent).toContain(
      "Escalate · Name: Route requests → Escalate · Site: All sites → Unknown site · When: When a request is created → When a request has been new for 30 min",
    );
  });

  it("in Spanish", async () => {
    await activateLocale("es");
    const rows = await open(() => [
      {
        id: "1",
        at: T0,
        who: null,
        what: "automation_created",
        node: null,
        ip: null,
        detail: saved,
      },
    ]);
    const text = rows[0]?.textContent ?? "";
    expect(text).toContain("Regla de automatización creada");
    expect(text).toContain(
      "Route requests · Todos los sitios · Cuando se crea una solicitud · Solo si: ",
    );
    expect(text).toContain(" · Entonces: ");
    expect(text).not.toContain("Only if");
    expect(text).not.toContain("Then:");
  });
});
