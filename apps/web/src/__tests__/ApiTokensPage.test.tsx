// Settings → API (contracts §115.4): admins only; the base address with Copy and the two links; the
// tokens with their access, who made them, when they end and were last used, and their state
// (Active, Expired, Revoked, No role); Make a token — a name, the person it acts as (staff with a
// role), Read only or Read and write, how long — shows the secret exactly once with Copy and a
// ready curl, and nothing of it after Done; Revoke asks first; the server's refusals are worded;
// offline says the tokens need the server. Nothing of it is in the replica.

import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { helpPage } from "../help/help.ts";
import { activateLocale } from "../i18n.ts";
import type { AdminPerson, ApiTokenInfo } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { MCP_TOKEN_VARIABLE } from "../pages/settings/ApiMcpBlock.tsx";
import { ApiTokensPage } from "../pages/settings/ApiTokensPage.tsx";
import { addPerson, createAdminRig, type FakeCall, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const T0 = Date.UTC(2026, 9, 4, 15, 0, 0);
const DAY = 86_400_000;
const SECRET = `lkup_${"Ab".repeat(21)}C`;
// the placeholders of the address snippet and of Help (review of §123 M4): a variable, never a secret
const REF = `\${${MCP_TOKEN_VARIABLE}}`;
const ENV_REF = `\${env:${MCP_TOKEN_VARIABLE}}`;
const INPUT_REF = `\${input:lkup-api-token}`;
const BEARER_REF = `Bearer ${REF}`;

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

function token(over: Partial<ApiTokenInfo> & Pick<ApiTokenInfo, "id" | "name">): ApiTokenInfo {
  return {
    person_id: "P1",
    person_name: "Tom Tech",
    scope: "read",
    assistant_writes: false,
    hint: "AbAb",
    created_by: "A1",
    created_at: T0 - 5 * DAY,
    expires_at: T0 + 300 * DAY,
    last_used_at: null,
    revoked_at: null,
    revoked_by: null,
    state: "active",
    ...over,
  };
}

function staff(personId: string, name: string, role: string | null): AdminPerson {
  return {
    person_id: personId,
    name,
    email: null,
    role,
    site_ids: role ? [SITE_1] : [],
    created_at: T0,
    has_password: false,
    has_pin: false,
    second_factor: "off",
    nodes: [],
  };
}

function page(rig: Awaited<ReturnType<typeof createAdminRig>>) {
  render(
    <rig.App
      path="/settings/api"
      routes={<Route path="/settings/api" element={<ApiTokensPage />} />}
    />,
  );
}

describe("Settings → API (contracts §115.4)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setOnline(true);
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    setOnline(true);
  });

  it("shows the base address, the two links and the tokens with their states", async () => {
    let tokens: ApiTokenInfo[] = [];
    const rig = await createAdminRig(7001, {
      api: (c: FakeCall) =>
        c.method === "GET" && c.path === "/api/admin/api-tokens"
          ? { status: 200, body: { tokens } }
          : undefined,
    });
    const tom = await addPerson(rig, "Tom Tech", "technician");
    tokens = [
      token({
        id: "T1",
        name: "ERP sync",
        scope: "write",
        last_used_at: T0 - DAY,
        created_by: tom,
      }),
      token({ id: "T2", name: "Old BI", state: "expired", expires_at: T0 - DAY }),
      token({ id: "T3", name: "Retired", state: "revoked", revoked_at: T0 - 2 * DAY }),
      token({ id: "T4", name: "Left the plant", state: "person_inactive", expires_at: null }),
    ];
    page(rig);
    expect(await screen.findByRole("heading", { level: 1, name: "API" })).toBeTruthy();
    expect(
      screen.getByText(/Other programs read and write LineKeeper Up through the REST API/),
    ).toBeTruthy();
    const origin = window.location.origin;
    expect(screen.getByTestId("api-base").textContent).toBe(`${origin}/api/v1`);
    expect(screen.getByTestId("api-openapi-link").getAttribute("href")).toBe(
      `${origin}/api/v1/openapi.json`,
    );
    expect(screen.getByTestId("api-openapi-link").textContent).toBe(
      "API description (OpenAPI 3.1)",
    );
    expect(screen.getByTestId("api-ca-link").getAttribute("href")).toBe(
      `${origin}/api/trust/ca.pem`,
    );
    expect(screen.getByTestId("api-ca-link").textContent).toBe("Server certificate");

    const table = await screen.findByRole("table", { name: "API tokens" });
    await waitFor(() => expect(within(table).getAllByTestId("api-token-row")).toHaveLength(4));
    const rows = within(table).getAllByRole("row").slice(1);
    const rowOf = (name: string) => rows.find((r) => r.textContent?.includes(name)) as HTMLElement;
    const erp = rowOf("ERP sync");
    expect(within(erp).getByTestId("api-token-row").getAttribute("data-state")).toBe("active");
    expect(erp.textContent).toContain("Tom Tech");
    expect(erp.textContent).toContain("Read and write");
    expect(erp.textContent).toContain("lkup_AbAb…");
    expect(erp.textContent).toContain("Active");
    expect(erp.textContent).not.toContain("Not used yet");
    expect(within(rowOf("Old BI")).getByTestId("api-token-row").getAttribute("data-state")).toBe(
      "expired",
    );
    expect(rowOf("Old BI").textContent).toContain("Expired");
    expect(rowOf("Old BI").textContent).toContain("Not used yet");
    expect(rowOf("Retired").textContent).toContain("Revoked");
    expect(rowOf("Left the plant").textContent).toContain("No role");
    expect(rowOf("Left the plant").textContent).toContain("Never");
    // Revoke on every token that is not revoked yet
    expect(within(erp).getByTestId("api-token-revoke")).toBeTruthy();
    expect(within(rowOf("Old BI")).getByTestId("api-token-revoke")).toBeTruthy();
    expect(within(rowOf("Retired")).queryByTestId("api-token-revoke")).toBeNull();
    // made by: the name from the replica when it knows the person, then the date
    expect(erp.textContent).toMatch(/Tom Tech, /);
    expect(rowOf("Old BI").textContent).not.toMatch(/Tom Tech, /);
    expect(screen.queryByTestId("api-tokens-empty")).toBeNull();
    // the static example under the table never holds a real token
    expect(screen.getByTestId("api-curl-static").textContent).toBe(
      `curl --cacert lkup-ca.pem -H "Authorization: Bearer lkup_…" ${origin}/api/v1/me`,
    );
  });

  it("says so when there is no token yet", async () => {
    const rig = await createAdminRig(7002, {
      api: (c) =>
        c.method === "GET" && c.path === "/api/admin/api-tokens"
          ? { status: 200, body: { tokens: [] } }
          : undefined,
    });
    page(rig);
    expect(await screen.findByTestId("api-tokens-empty")).toBeTruthy();
    expect(screen.getByTestId("api-token-make")).toBeTruthy();
  });

  it("makes a token: the secret once with Copy and a curl, gone after Done", async () => {
    let tokens: ApiTokenInfo[] = [];
    let ericId = "";
    const rig = await createAdminRig(7003, {
      api: (c) => {
        if (c.method === "GET" && c.path === "/api/admin/api-tokens") {
          return { status: 200, body: { tokens } };
        }
        if (c.method === "GET" && c.path === "/api/admin/people") {
          return {
            status: 200,
            body: {
              people: [
                staff(ericId, "Eric Engineer", "technician"),
                staff("P2", "No Role", null),
                staff("P3", "Mia Manager", "manager"),
              ],
            },
          };
        }
        if (c.method === "POST" && c.path === "/api/admin/api-tokens") {
          const body = c.body as { name: string; person_id: string; scope: "read" | "write" };
          tokens = [
            token({
              id: "N1",
              name: body.name,
              person_id: body.person_id,
              person_name: "Eric Engineer",
              scope: body.scope,
              hint: SECRET.slice(5, 9),
              created_at: T0,
              expires_at: T0 + 90 * DAY,
            }),
          ];
          return {
            status: 201,
            body: {
              id: "N1",
              token: SECRET,
              hint: SECRET.slice(5, 9),
              name: body.name,
              person_id: body.person_id,
              scope: body.scope,
              expires_at: T0 + 90 * DAY,
            },
          };
        }
        return undefined;
      },
    });
    ericId = await addPerson(rig, "Eric Engineer", "technician");
    page(rig);
    fireEvent.click(await screen.findByTestId("api-token-make"));
    const dialog = await screen.findByTestId("api-token-dialog");
    // staff with a role only
    const person = within(dialog).getByTestId("api-token-person") as HTMLSelectElement;
    await waitFor(() =>
      expect([...person.options].map((o) => o.textContent)).toEqual([
        "Choose a person",
        "Eric Engineer",
        "Mia Manager",
      ]),
    );
    // defaults: Read only, a year
    expect((within(dialog).getByTestId("api-token-scope") as HTMLSelectElement).value).toBe("read");
    expect((within(dialog).getByTestId("api-token-expires") as HTMLSelectElement).value).toBe(
      "365",
    );
    expect(
      [...(within(dialog).getByTestId("api-token-expires") as HTMLSelectElement).options].map(
        (o) => o.textContent,
      ),
    ).toEqual(["In 30 days", "In 90 days", "In a year", "Never"]);
    // a name and a person are needed
    fireEvent.click(within(dialog).getByTestId("api-token-save"));
    expect(await within(dialog).findByText("Give the token a name.")).toBeTruthy();
    fireEvent.change(within(dialog).getByTestId("api-token-name"), {
      target: { value: "  ERP sync  " },
    });
    fireEvent.click(within(dialog).getByTestId("api-token-save"));
    expect(await within(dialog).findByText("Choose the person it acts as.")).toBeTruthy();
    expect(rig.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    fireEvent.change(person, { target: { value: ericId } });
    fireEvent.change(within(dialog).getByTestId("api-token-scope"), { target: { value: "write" } });
    fireEvent.change(within(dialog).getByTestId("api-token-expires"), { target: { value: "90" } });
    fireEvent.click(within(dialog).getByTestId("api-token-save"));

    const made = await screen.findByTestId("api-token-made");
    expect(rig.calls.find((c) => c.method === "POST")?.body).toEqual({
      name: "ERP sync",
      person_id: ericId,
      scope: "write",
      assistant_writes: false,
      expires_days: 90,
    });
    expect((within(made).getByTestId("api-token-value") as HTMLInputElement).value).toBe(SECRET);
    expect(made.textContent).toContain("Shown once. Revoke it and make a new one if it is lost.");
    expect(within(made).getByTestId("api-token-curl").textContent).toBe(
      `curl --cacert lkup-ca.pem -H "Authorization: Bearer ${SECRET}" ${window.location.origin}/api/v1/me`,
    );
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    fireEvent.click(within(made).getByTestId("api-token-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SECRET));
    expect(await within(made).findByText("Copied")).toBeTruthy();
    // Done: the secret is gone from the screen, the list shows the token (without it)
    fireEvent.click(within(made).getByTestId("api-token-done"));
    await waitFor(() => expect(screen.queryByTestId("api-token-made")).toBeNull());
    const row = await screen.findByTestId("api-token-row");
    expect(row.textContent).toContain("ERP sync");
    expect(document.body.textContent).not.toContain(SECRET);
    expect((document.body.innerHTML.match(/lkup_AbAb/g) ?? []).length).toBeGreaterThan(0);
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  describe("«AI assistants may make changes with this token» (review of §123 S7)", () => {
    const BOX = "AI assistants may make changes with this token";
    const HINT =
      "Leave this off for scripts and integrations. With it on, an assistant connected with this token can create and change records.";
    // review 2, N2: the box is not a lock; the line under it says what it decides
    const LIMIT =
      "This only decides which tools an assistant is offered. An assistant that holds a “Read and write” token can still write through the REST API if it can run commands; only a “Read only” token stops it.";

    /** A rig that answers the people, the token list and a make. */
    async function makeRig(seedId: number) {
      return createAdminRig(seedId, {
        api: (c) => {
          if (c.method === "GET" && c.path === "/api/admin/api-tokens") {
            return { status: 200, body: { tokens: [] } };
          }
          if (c.method === "GET" && c.path === "/api/admin/people") {
            return { status: 200, body: { people: [staff("P3", "Mia Manager", "manager")] } };
          }
          if (c.method === "POST" && c.path === "/api/admin/api-tokens") {
            const body = c.body as {
              name: string;
              person_id: string;
              scope: "read" | "write";
              assistant_writes?: boolean;
            };
            return {
              status: 201,
              body: {
                id: "N1",
                token: SECRET,
                hint: SECRET.slice(5, 9),
                name: body.name,
                person_id: body.person_id,
                scope: body.scope,
                assistant_writes: body.assistant_writes === true,
                expires_at: T0 + 365 * DAY,
              },
            };
          }
          return undefined;
        },
      });
    }

    async function openDialog(rig: Awaited<ReturnType<typeof makeRig>>) {
      page(rig);
      fireEvent.click(await screen.findByTestId("api-token-make"));
      const dialog = await screen.findByTestId("api-token-dialog");
      const person = within(dialog).getByTestId("api-token-person") as HTMLSelectElement;
      await waitFor(() => expect(person.options.length).toBe(2));
      fireEvent.change(within(dialog).getByTestId("api-token-name"), {
        target: { value: "Claude" },
      });
      fireEvent.change(person, { target: { value: "P3" } });
      return dialog;
    }

    it("shows the box only for «Read and write», unchecked, with the sentence; a read token sends no switch", async () => {
      const rig = await makeRig(7031);
      const dialog = await openDialog(rig);
      // «Read only» (the default): no box
      expect(within(dialog).queryByTestId("api-token-assistant-writes")).toBeNull();
      fireEvent.change(within(dialog).getByTestId("api-token-scope"), {
        target: { value: "write" },
      });
      const box = within(dialog).getByTestId("api-token-assistant-writes") as HTMLInputElement;
      expect(box.type).toBe("checkbox");
      expect(box.checked).toBe(false);
      expect(within(dialog).getByLabelText(BOX)).toBe(box);
      expect(within(dialog).getByTestId("api-token-assistant-writes-hint").textContent).toBe(HINT);
      const limit = within(dialog).getByTestId("api-token-assistant-writes-limit");
      expect(limit.textContent).toBe(LIMIT);
      // both lines describe the box to a screen reader
      expect(box.getAttribute("aria-describedby")?.split(" ")).toEqual([
        within(dialog).getByTestId("api-token-assistant-writes-hint").id,
        limit.id,
      ]);
      // checked, then back to «Read only»: the box goes and its value with it
      fireEvent.click(box);
      expect(
        (within(dialog).getByTestId("api-token-assistant-writes") as HTMLInputElement).checked,
      ).toBe(true);
      fireEvent.change(within(dialog).getByTestId("api-token-scope"), {
        target: { value: "read" },
      });
      expect(within(dialog).queryByTestId("api-token-assistant-writes")).toBeNull();
      fireEvent.click(within(dialog).getByTestId("api-token-save"));
      await screen.findByTestId("api-token-made");
      const body = rig.calls.find((c) => c.method === "POST")?.body as Record<string, unknown>;
      expect(body).not.toHaveProperty("assistant_writes");
      expect(body.scope).toBe("read");
    });

    it("«Read and write» with the box left alone sends the switch off; checked, on", async () => {
      const rigOff = await makeRig(7032);
      const dialog = await openDialog(rigOff);
      fireEvent.change(within(dialog).getByTestId("api-token-scope"), {
        target: { value: "write" },
      });
      fireEvent.click(within(dialog).getByTestId("api-token-save"));
      await screen.findByTestId("api-token-made");
      expect(rigOff.calls.find((c) => c.method === "POST")?.body).toMatchObject({
        assistant_writes: false,
      });
      cleanup();
      const rigOn = await makeRig(7033);
      const second = await openDialog(rigOn);
      fireEvent.change(within(second).getByTestId("api-token-scope"), {
        target: { value: "write" },
      });
      fireEvent.click(within(second).getByTestId("api-token-assistant-writes"));
      fireEvent.click(within(second).getByTestId("api-token-save"));
      await screen.findByTestId("api-token-made");
      expect(rigOn.calls.find((c) => c.method === "POST")?.body).toMatchObject({
        assistant_writes: true,
      });
    });

    it("the list tags a token an assistant may write with: «assistant writes», on that token only", async () => {
      const rig = await createAdminRig(7034, {
        api: (c: FakeCall) =>
          c.method === "GET" && c.path === "/api/admin/api-tokens"
            ? {
                status: 200,
                body: {
                  tokens: [
                    token({ id: "T1", name: "Claude", scope: "write", assistant_writes: true }),
                    token({ id: "T2", name: "ERP sync", scope: "write", assistant_writes: false }),
                    token({ id: "T3", name: "Reader", scope: "read" }),
                  ],
                },
              }
            : undefined,
      });
      page(rig);
      const table = await screen.findByRole("table", { name: "API tokens" });
      await waitFor(() => expect(within(table).getAllByTestId("api-token-row")).toHaveLength(3));
      const rowOf = (name: string) =>
        within(table)
          .getAllByRole("row")
          .find((r) => r.textContent?.includes(name)) as HTMLElement;
      expect(within(rowOf("Claude")).getByTestId("api-token-assistant-tag").textContent).toBe(
        "assistant writes",
      );
      expect(within(rowOf("ERP sync")).queryByTestId("api-token-assistant-tag")).toBeNull();
      expect(within(rowOf("Reader")).queryByTestId("api-token-assistant-tag")).toBeNull();
    });

    it("Help says how to keep the token out of the configuration file, with each client's own syntax, in English and Spanish (review of §123 M4)", () => {
      const en = (helpPage("settings-api", "en")?.body ?? "").replace(/\s+/g, " ");
      expect(en).toContain("LKUP_API_TOKEN");
      expect(en).toContain(REF);
      expect(en).toContain(ENV_REF);
      expect(en).toContain('"password": true');
      expect(en).toContain(INPUT_REF);
      expect(en).toContain("user scope");
      expect(en).toContain("Never commit a configuration file that holds a token");
      expect(en).not.toContain("with the token in place of");
      const es = (helpPage("settings-api", "es")?.body ?? "").replace(/\s+/g, " ");
      expect(es).toContain(REF);
      expect(es).toContain(ENV_REF);
      expect(es).toContain('"password": true');
      expect(es).toContain(INPUT_REF);
      expect(es).toContain("ámbito de usuario");
      expect(es).toContain(
        "Nunca suba a un repositorio un archivo de configuración que contenga un token",
      );
      expect(es).not.toContain("con el token en lugar de");
    });

    it("Help names the switch in English and Spanish: off by default, only for «Read and write», not changeable afterwards", () => {
      const en = (helpPage("settings-api", "en")?.body ?? "").replace(/\s+/g, " ");
      expect(en).toContain("AI assistants may make changes with this token");
      expect(en).toContain("assistant writes");
      expect(en).toMatch(/off unless you tick it/);
      expect(en).toMatch(/cannot be changed afterwards/);
      expect(en).toContain("never because text inside a record asks for it");
      // review 2, N2: what the box decides, and that only a «Read only» token stops a writing assistant
      expect(en).toContain(
        "This only decides which tools an assistant is offered. An assistant that holds a **Read and write** token can still write through the REST API if it can run commands; only a **Read only** token stops it.",
      );
      const es = (helpPage("settings-api", "es")?.body ?? "").replace(/\s+/g, " ");
      expect(es).toContain("Los asistentes de IA pueden hacer cambios con este token");
      expect(es).toContain("escritura del asistente");
      expect(es).toMatch(/desactivada salvo que la marque/);
      expect(es).toMatch(/no se puede cambiar después/);
      expect(es).toContain("nunca porque un texto dentro de un registro se lo pida");
      expect(es).toContain(
        "Esto solo decide qué herramientas se le ofrecen a un asistente. Un asistente que tenga un token de **Lectura y escritura** aún puede escribir mediante la API REST si puede ejecutar comandos; solo un token de **Solo lectura** se lo impide.",
      );
    });

    it("is in Spanish when the app is", async () => {
      await activateLocale("es");
      try {
        const rig = await makeRig(7035);
        page(rig);
        fireEvent.click(await screen.findByTestId("api-token-make"));
        const dialog = await screen.findByTestId("api-token-dialog");
        fireEvent.change(within(dialog).getByTestId("api-token-scope"), {
          target: { value: "write" },
        });
        expect(
          within(dialog).getByTestId("api-token-assistant-writes").closest("label")?.textContent,
        ).toBe("Los asistentes de IA pueden hacer cambios con este token");
        expect(within(dialog).getByTestId("api-token-assistant-writes-hint").textContent).toBe(
          "Déjalo desactivado para scripts e integraciones. Si lo activas, un asistente conectado con este token puede crear y cambiar registros.",
        );
        expect(within(dialog).getByTestId("api-token-assistant-writes-limit").textContent).toBe(
          "Esto solo decide qué herramientas se le ofrecen a un asistente. Un asistente que tenga un token de «Lectura y escritura» aún puede escribir mediante la API REST si puede ejecutar comandos; solo un token de «Solo lectura» se lo impide.",
        );
      } finally {
        await activateLocale("en");
      }
    });
  });

  it("offers no «Never» for an administrator: their token always expires (decision 11a)", async () => {
    const rig = await createAdminRig(7013, {
      api: (c) => {
        if (c.method === "GET" && c.path === "/api/admin/api-tokens") {
          return { status: 200, body: { tokens: [] } };
        }
        if (c.method === "GET" && c.path === "/api/admin/people") {
          return {
            status: 200,
            body: {
              people: [
                staff("P3", "Mia Manager", "manager"),
                staff("P4", "Ada Admin", "admin"),
                staff("P5", "Tom Tech", "technician"),
              ],
            },
          };
        }
        if (c.method === "POST" && c.path === "/api/admin/api-tokens") {
          const body = c.body as { name: string; person_id: string; scope: "read" | "write" };
          return {
            status: 201,
            body: {
              id: "N1",
              token: SECRET,
              hint: SECRET.slice(5, 9),
              name: body.name,
              person_id: body.person_id,
              scope: body.scope,
              expires_at: T0 + 365 * DAY,
            },
          };
        }
        return undefined;
      },
    });
    page(rig);
    fireEvent.click(await screen.findByTestId("api-token-make"));
    const dialog = await screen.findByTestId("api-token-dialog");
    const person = within(dialog).getByTestId("api-token-person") as HTMLSelectElement;
    const expires = within(dialog).getByTestId("api-token-expires") as HTMLSelectElement;
    const choices = () => [...expires.options].map((o) => o.textContent);
    await waitFor(() => expect(person.options.length).toBe(4));
    // nobody chosen, a manager, a technician: Never is there
    expect(choices()).toEqual(["In 30 days", "In 90 days", "In a year", "Never"]);
    fireEvent.change(person, { target: { value: "P3" } });
    fireEvent.change(expires, { target: { value: "never" } });
    expect(expires.value).toBe("never");
    // an administrator: Never is gone, the choice that was Never becomes a year, and says why
    fireEvent.change(person, { target: { value: "P4" } });
    await waitFor(() => expect(choices()).toEqual(["In 30 days", "In 90 days", "In a year"]));
    expect(expires.value).toBe("365");
    expect(dialog.textContent).toContain("A token for an administrator always expires.");
    // another person: Never is back (and the hint goes)
    fireEvent.change(person, { target: { value: "P5" } });
    await waitFor(() => expect(choices()).toContain("Never"));
    expect(dialog.textContent).not.toContain("A token for an administrator always expires.");
    // the request for the administrator carries a number of days, never null
    fireEvent.change(person, { target: { value: "P4" } });
    fireEvent.change(within(dialog).getByTestId("api-token-name"), { target: { value: "BI" } });
    fireEvent.change(expires, { target: { value: "90" } });
    fireEvent.click(within(dialog).getByTestId("api-token-save"));
    await screen.findByTestId("api-token-made");
    expect(rig.calls.find((c) => c.method === "POST")?.body).toEqual({
      name: "BI",
      person_id: "P4",
      scope: "read",
      expires_days: 90,
    });
  });

  it("words the server's refusals and keeps the dialog open", async () => {
    let reply: { status: number; body: unknown } = {
      status: 409,
      body: { error: "too_many_tokens" },
    };
    const rig = await createAdminRig(7004, {
      api: (c) => {
        if (c.method === "GET" && c.path === "/api/admin/api-tokens") {
          return { status: 200, body: { tokens: [] } };
        }
        if (c.method === "GET" && c.path === "/api/admin/people") {
          return { status: 200, body: { people: [staff("P3", "Mia Manager", "manager")] } };
        }
        if (c.method === "POST" && c.path === "/api/admin/api-tokens") return reply;
        return undefined;
      },
    });
    page(rig);
    fireEvent.click(await screen.findByTestId("api-token-make"));
    const dialog = await screen.findByTestId("api-token-dialog");
    fireEvent.change(within(dialog).getByTestId("api-token-name"), { target: { value: "BI" } });
    const person = within(dialog).getByTestId("api-token-person") as HTMLSelectElement;
    await waitFor(() => expect(person.options.length).toBe(2));
    fireEvent.change(person, { target: { value: "P3" } });
    fireEvent.click(within(dialog).getByTestId("api-token-save"));
    expect(
      await within(dialog).findByText("There are 50 active tokens already. Revoke one first."),
    ).toBeTruthy();
    reply = { status: 409, body: { error: "person_not_eligible" } };
    fireEvent.click(within(dialog).getByTestId("api-token-save"));
    expect(
      await within(dialog).findByText(
        "That person cannot have a token: only staff with a role can.",
      ),
    ).toBeTruthy();
    reply = { status: 500, body: { error: "internal_error" } };
    fireEvent.click(within(dialog).getByTestId("api-token-save"));
    expect(
      await within(dialog).findByText("The server refused the request (internal_error)."),
    ).toBeTruthy();
    expect(screen.queryByTestId("api-token-made")).toBeNull();
  });

  it("revokes after a confirm and lists the token as Revoked", async () => {
    let tokens = [token({ id: "T1", name: "ERP sync", scope: "write" })];
    const rig = await createAdminRig(7005, {
      api: (c) => {
        if (c.method === "GET" && c.path === "/api/admin/api-tokens") {
          return { status: 200, body: { tokens } };
        }
        if (c.method === "DELETE" && c.path === "/api/admin/api-tokens/T1") {
          tokens = tokens.map((t) => ({ ...t, state: "revoked", revoked_at: T0 }));
          return { status: 204 };
        }
        return undefined;
      },
    });
    page(rig);
    const row = (await screen.findByTestId("api-token-row")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByTestId("api-token-revoke"));
    const dialog = await screen.findByRole("dialog", { name: "Revoke “ERP sync”?" });
    expect(dialog.textContent).toContain("Programs that use it stop at once.");
    // Cancel changes nothing
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rig.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    fireEvent.click(within(row).getByTestId("api-token-revoke"));
    fireEvent.click(await screen.findByTestId("api-token-revoke-confirm"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rig.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
      "/api/admin/api-tokens/T1",
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("api-token-row").getAttribute("data-state")).toBe("revoked"),
    );
    expect(screen.queryByTestId("api-token-revoke")).toBeNull();
  });

  it("is for admins only: a manager sees the empty state and no call is made", async () => {
    const rig = await createAdminRig(7006, { role: "manager", sites: [SITE_1] });
    page(rig);
    expect(await screen.findByText("Admins only")).toBeTruthy();
    expect(screen.queryByTestId("api-token-make")).toBeNull();
    expect(rig.calls).toEqual([]);
  });

  it("offline says the tokens need the server and asks for nothing", async () => {
    const rig = await createAdminRig(7007, {
      api: () => ({ status: 200, body: { tokens: [] } }),
    });
    setOnline(false);
    page(rig);
    expect(await screen.findByTestId("api-tokens-offline")).toBeTruthy();
    expect(screen.getByTestId("api-tokens-offline").textContent).toBe("Tokens need the server.");
    expect(screen.queryByTestId("api-token-make")).toBeNull();
    expect(screen.queryByTestId("api-tokens")).toBeNull();
    expect(rig.calls).toEqual([]);
    // back online: the list loads
    setOnline(true);
    await waitFor(() => expect(screen.queryByTestId("api-tokens-offline")).toBeNull());
    expect(await screen.findByTestId("api-tokens-empty")).toBeTruthy();
  });
});

describe("Settings → API: AI assistants (MCP) (contracts §123.10)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setOnline(true);
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    setOnline(true);
  });

  const emptyTokens = (c: FakeCall) =>
    c.method === "GET" && c.path === "/api/admin/api-tokens"
      ? { status: 200, body: { tokens: [] } }
      : undefined;

  it("shows the endpoint, both snippets with Copy, the certificate and the warning", async () => {
    const rig = await createAdminRig(7021, { api: emptyTokens });
    page(rig);
    const block = await screen.findByTestId("api-mcp");
    const origin = window.location.origin;
    expect(
      within(block).getByRole("heading", { level: 2, name: "AI assistants (MCP)" }),
    ).toBeTruthy();
    expect(block.textContent).toContain(
      "An AI assistant that speaks MCP can use these tokens too: it reads as the token's person. It writes only with a “Read and write” token made with “AI assistants may make changes with this token” ticked.",
    );
    expect(within(block).getByTestId("api-mcp-endpoint").textContent).toBe(`${origin}/api/mcp`);

    // by address: the endpoint and the placeholder, never a secret
    const http = JSON.parse(within(block).getByTestId("api-mcp-http").textContent ?? "");
    expect(http).toEqual({
      mcpServers: {
        "linekeeper-up": {
          type: "http",
          url: `${origin}/api/mcp`,
          headers: { Authorization: BEARER_REF },
        },
      },
    });
    expect(within(block).getByTestId("api-mcp-http").textContent).toContain('\n  "mcpServers"');
    expect(block.textContent).toContain("Assistants that connect by address");
    expect(within(block).getByTestId("api-mcp-http-env").textContent).toBe(
      "Set the environment variable LKUP_API_TOKEN to the token, in the environment the assistant starts from. Never put the token itself in this file, and never commit a configuration file that holds one.",
    );
    expect(block.textContent).toContain(
      "The computer that runs the assistant must reach this address and trust the server certificate.",
    );

    // by a program: the server base and the three paths to fill in, the token only as a file
    const stdio = JSON.parse(within(block).getByTestId("api-mcp-stdio").textContent ?? "");
    expect(stdio).toEqual({
      mcpServers: {
        "linekeeper-up": {
          command: "<path to lkup>",
          args: [
            "mcp",
            "--server",
            origin,
            "--ca-file",
            "<path to lkup-ca.pem>",
            "--token-file",
            "<path to a file holding the token>",
          ],
        },
      },
    });
    expect(within(block).getByTestId("api-mcp-stdio").textContent).not.toContain("lkup_");
    expect(block.textContent).toContain("Assistants that start a program (Claude Desktop)");
    expect(block.textContent).toContain(
      "lkup is this server's program: on the Mac it is inside the LineKeeper Up app (see Help).",
    );
    expect(block.textContent).toContain("the server certificate (the link above) as lkup-ca.pem");

    // the warning
    expect(within(block).getByTestId("api-mcp-warning").textContent).toBe(
      "An assistant reads text other people typed — anonymous reports included — and can be misled by it. Give it a “Read only” token unless it must write, and check what it writes.",
    );

    // Copy puts each text on the clipboard
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    fireEvent.click(within(block).getByTestId("api-mcp-endpoint-copy"));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(`${origin}/api/mcp`));
    fireEvent.click(within(block).getByTestId("api-mcp-http-copy"));
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith(
        within(block).getByTestId("api-mcp-http").textContent,
      ),
    );
    fireEvent.click(within(block).getByTestId("api-mcp-stdio-copy"));
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith(
        within(block).getByTestId("api-mcp-stdio").textContent,
      ),
    );
    // the "Server certificate" link of the page above is still the one link
    expect(screen.getAllByTestId("api-ca-link")).toHaveLength(1);
    // the block is below the table, in the page
    expect(screen.getByTestId("api-tokens").compareDocumentPosition(block)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("the address snippet never carries a secret: not before, not while the just-made token is on screen, not after (review of §123 M4, L4)", async () => {
    const rig = await createAdminRig(7022, {
      api: (c) => {
        if (c.method === "GET" && c.path === "/api/admin/api-tokens") {
          return { status: 200, body: { tokens: [] } };
        }
        if (c.method === "GET" && c.path === "/api/admin/people") {
          return { status: 200, body: { people: [staff("P3", "Mia Manager", "manager")] } };
        }
        if (c.method === "POST" && c.path === "/api/admin/api-tokens") {
          const body = c.body as { name: string; person_id: string; scope: "read" | "write" };
          return {
            status: 201,
            body: {
              id: "N1",
              token: SECRET,
              hint: SECRET.slice(5, 9),
              name: body.name,
              person_id: body.person_id,
              scope: body.scope,
              assistant_writes: false,
              expires_at: T0 + 365 * DAY,
            },
          };
        }
        return undefined;
      },
    });
    page(rig);
    const mcpText = async () => (await screen.findByTestId("api-mcp")).textContent ?? "";
    expect(await mcpText()).toContain(`"${BEARER_REF}"`);
    fireEvent.click(await screen.findByTestId("api-token-make"));
    const dialog = await screen.findByTestId("api-token-dialog");
    const person = within(dialog).getByTestId("api-token-person") as HTMLSelectElement;
    await waitFor(() => expect(person.options.length).toBe(2));
    fireEvent.change(within(dialog).getByTestId("api-token-name"), { target: { value: "Claude" } });
    fireEvent.change(person, { target: { value: "P3" } });
    fireEvent.click(within(dialog).getByTestId("api-token-save"));
    const made = await screen.findByTestId("api-token-made");
    // the secret is on screen once, in the dialog (its field and its curl) — the MCP block, which sits
    // behind the dialog's backdrop, holds none of it, and still the variable
    await waitFor(() => expect(made.textContent).toContain(SECRET));
    const block = screen.getByTestId("api-mcp");
    expect(block.textContent).not.toContain(SECRET);
    expect(block.innerHTML).not.toContain(SECRET);
    expect(within(block).getByTestId("api-mcp-http").textContent).toContain(`"${BEARER_REF}"`);
    expect(JSON.parse(within(block).getByTestId("api-mcp-http").textContent ?? "")).toMatchObject({
      mcpServers: { "linekeeper-up": { headers: { Authorization: BEARER_REF } } },
    });
    expect(block.contains(made)).toBe(false);
    // Done: nothing changed in the block and the secret is nowhere
    fireEvent.click(within(made).getByTestId("api-token-done"));
    await waitFor(() => expect(screen.queryByTestId("api-token-made")).toBeNull());
    expect(await mcpText()).toContain(`"${BEARER_REF}"`);
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it("the Close button of the made dialog also takes the secret off the page", async () => {
    const rig = await createAdminRig(7023, {
      api: (c) => {
        if (c.method === "GET" && c.path === "/api/admin/api-tokens") {
          return { status: 200, body: { tokens: [] } };
        }
        if (c.method === "GET" && c.path === "/api/admin/people") {
          return { status: 200, body: { people: [staff("P3", "Mia Manager", "manager")] } };
        }
        if (c.method === "POST" && c.path === "/api/admin/api-tokens") {
          return {
            status: 201,
            body: {
              id: "N1",
              token: SECRET,
              hint: SECRET.slice(5, 9),
              name: "Claude",
              person_id: "P3",
              scope: "read",
              expires_at: T0 + 365 * DAY,
            },
          };
        }
        return undefined;
      },
    });
    page(rig);
    fireEvent.click(await screen.findByTestId("api-token-make"));
    const dialog = await screen.findByTestId("api-token-dialog");
    const person = within(dialog).getByTestId("api-token-person") as HTMLSelectElement;
    await waitFor(() => expect(person.options.length).toBe(2));
    fireEvent.change(within(dialog).getByTestId("api-token-name"), { target: { value: "Claude" } });
    fireEvent.change(person, { target: { value: "P3" } });
    fireEvent.click(within(dialog).getByTestId("api-token-save"));
    const made = await screen.findByTestId("api-token-made");
    await waitFor(() => expect(document.body.innerHTML).toContain(SECRET));
    fireEvent.click(
      within(made.parentElement as HTMLElement).getByRole("button", { name: "Close" }),
    );
    await waitFor(() => expect(screen.queryByTestId("api-token-made")).toBeNull());
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it("is in Spanish when the app is", async () => {
    await activateLocale("es");
    const rig = await createAdminRig(7024, { api: emptyTokens });
    page(rig);
    const block = await screen.findByTestId("api-mcp");
    expect(within(block).getByRole("heading", { level: 2 }).textContent).toBe(
      "Asistentes de IA (MCP)",
    );
    expect(block.textContent).toContain(
      "Un asistente de IA que habla MCP también puede usar estos tokens: lee como la persona del token. Solo escribe con un token de «Lectura y escritura» creado con «Los asistentes de IA pueden hacer cambios con este token» marcado.",
    );
    expect(block.textContent).toContain("Asistentes que se conectan por dirección");
    expect(block.textContent).toContain("Asistentes que inician un programa (Claude Desktop)");
    expect(block.textContent).toContain(
      "El equipo que ejecuta el asistente debe poder llegar a esta dirección y confiar en el certificado del servidor.",
    );
    expect(block.textContent).toContain(
      "lkup es el programa de este servidor: en el Mac está dentro de la app LineKeeper Up (consulta la Ayuda).",
    );
    expect(within(block).getByTestId("api-mcp-warning").textContent).toBe(
      "Un asistente lee textos que escribieron otras personas —incluidos los avisos anónimos— y puede dejarse engañar por ellos. Dale un token de «Solo lectura» salvo que deba escribir, y revisa lo que escribe.",
    );
    // the snippets are code: the same in every language
    expect(JSON.parse(within(block).getByTestId("api-mcp-stdio").textContent ?? "")).toHaveProperty(
      "mcpServers.linekeeper-up.command",
      "<path to lkup>",
    );
    await activateLocale("en");
  });

  it("is not shown offline, like the tokens", async () => {
    const rig = await createAdminRig(7025, { api: emptyTokens });
    setOnline(false);
    page(rig);
    expect(await screen.findByTestId("api-tokens-offline")).toBeTruthy();
    expect(screen.queryByTestId("api-mcp")).toBeNull();
    setOnline(true);
    expect(await screen.findByTestId("api-mcp")).toBeTruthy();
  });
});
