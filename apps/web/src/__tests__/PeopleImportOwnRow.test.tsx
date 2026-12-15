// The people import and the importing administrator's own row (contracts §127.8, review2 N6): the
// server refuses to lower one's own role, so the plan leaves the role of the importer's own row
// alone and says so; the other columns of the row still import, and nothing reaches Needs attention.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PeopleImportPage } from "../pages/settings/PeopleImportPage.tsx";
import { createAdminRig, SITE_1, SITE_2 } from "./admin-rig.tsx";

const SLOW = { timeout: 10_000 };

beforeEach(async () => {
  await activateLocale("en");
  // the import runner asks the server's health before it writes
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.17.0",
          schema_v: 1,
          instance_id: "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT",
          epoch: "e",
          fingerprint: "sha256:x",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("people import: the importer's own row (review2 N6)", { timeout: 60_000 }, () => {
  it("a file that lowers the administrator's own role is noted, the role is not written, the name is", async () => {
    const rig = await createAdminRig(12460, { role: "admin", sites: [SITE_1, SITE_2] });
    const me = rig.person.actor_id;
    await rig.node.localWrite({
      entity: "person",
      entity_id: me,
      kind: "update",
      payload: { email: "root@plant.example" },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    rig.clock.advance(1000);
    const roles = () =>
      [...rig.authority.store.scan("membership")]
        .filter((m) => m.cls === "editable" && m.fields.person_id === me && !m.fields.deleted_at)
        .map((m) => m.fields.role);
    expect(roles()).toEqual(["admin", "admin"]);

    render(
      <rig.App
        path="/settings/people/import"
        routes={<Route path="/settings/people/import" element={<PeopleImportPage />} />}
      />,
    );
    fireEvent.change(await screen.findByLabelText("Or paste the rows", {}, SLOW), {
      target: { value: "name,email,role\nRoot Admin,root@plant.example,viewer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
    fireEvent.click(await screen.findByLabelText("Update it from the file"));
    await waitFor(
      () =>
        expect(screen.getByTestId("import-actions").textContent).toBe(
          "0 new, 1 updated, 0 unchanged, 0 problems",
        ),
      SLOW,
    );
    expect(screen.getByTestId("import-note").textContent).toBe(
      "Your own row: the role is not changed here.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Import 1 person" }));
    const summary = await screen.findByTestId("import-summary", {}, SLOW);
    await waitFor(
      () =>
        expect(within(summary).getByTestId("import-server").textContent).toBe(
          "The server has confirmed everything.",
        ),
      SLOW,
    );
    expect(rig.authority.store.get("person", me)).toMatchObject({ fields: { name: "Root Admin" } });
    expect(roles()).toEqual(["admin", "admin"]);
    expect(rig.node.attention()).toEqual([]);
  });
});
