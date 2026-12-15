// Skills and certificates in the app (contracts §87), against the in-process authority on the real
// matrix: Settings → Skills (a manager adds one), the work order form (Required skills, the
// warning under the assignee — and Create still writes: the warning never blocks), My
// certificates (a manager adds their own with a date, the card's warning goes), and a technician
// who reads their own expired certificate and changes nothing.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { CertificatesPage } from "../pages/CertificatesPage.tsx";
import { SkillsPage } from "../pages/settings/SkillsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/settings/skills" element={<SkillsPage />} />
        <Route path="/certificates/:personId" element={<CertificatesPage />} />
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

function live(rig: Rig, entity: string): Array<{ id: string; fields: Record<string, unknown> }> {
  return [...rig.authority.store.scan(entity)]
    .filter((s) => s.cls === "editable" && s.fields.deleted_at == null)
    .map((s) => ({ id: s.entity_id, fields: s.fields }));
}

/** A day `days` from today as `YYYY-MM-DD` (UTC). */
function dayFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("skills and certificates (contracts §87)", { timeout: 60_000 }, () => {
  it("a manager adds a skill, requires it on a work order assigned to themselves — the form warns and Create still writes — then a certificate clears the card's warning", async () => {
    const rig = await createRig(8701, "manager");
    const me = rig.person.actor_id;

    // Settings → Skills: a skill of the whole organization
    let view = renderAt(rig, "/settings/skills");
    fireEvent.click(await screen.findByTestId("skill-new", {}, SLOW));
    const form = await screen.findByTestId("skill-form");
    fireEvent.change(within(form).getByTestId("skill-name"), { target: { value: " Forklift " } });
    fireEvent.click(within(form).getByTestId("skill-save"));
    await waitFor(
      () => expect(live(rig, "skill").map((s) => s.fields.name)).toEqual(["Forklift"]),
      SLOW,
    );
    const skill = live(rig, "skill")[0]?.id ?? "";
    view.unmount();

    // the work order form: Required skills and the warning under the assignee
    view = renderAt(rig, "/work-orders/new");
    const wo = await screen.findByTestId("wo-form", {}, SLOW);
    fireEvent.change(within(wo).getByLabelText("Title"), { target: { value: "Move the pallets" } });
    fireEvent.change(within(wo).getByLabelText(/^Assignee/), { target: { value: me } });
    const box = await within(wo).findByRole("checkbox", { name: "Forklift" }, SLOW);
    fireEvent.click(box);
    const warning = await within(wo).findByTestId("wo-form-skill-warnings");
    expect(warning.textContent).toContain("has no valid Forklift");
    expect(warning.textContent).toContain("You can still assign them.");
    fireEvent.click(within(wo).getByRole("button", { name: "Create work order" }));
    await waitFor(
      () =>
        expect(
          live(rig, "work_order").map((w) => [w.fields.assignee_id, w.fields.required_skill_ids]),
        ).toEqual([[me, [skill]]]),
      SLOW,
    );
    const woId = live(rig, "work_order")[0]?.id ?? "";
    view.unmount();

    // the card warns too, until a certificate is added on My certificates
    view = renderAt(rig, `/work-orders/${woId}`);
    expect((await screen.findByTestId("wo-skills", {}, SLOW)).textContent).toContain("Forklift");
    expect((await screen.findByTestId("wo-skill-warnings")).textContent).toContain(
      "has no valid Forklift",
    );
    view.unmount();

    view = renderAt(rig, `/certificates/${me}`);
    expect(await screen.findByRole("heading", { name: "My certificates" }, SLOW)).toBeTruthy();
    fireEvent.click(await screen.findByTestId("cert-new", {}, SLOW));
    const cert = await screen.findByTestId("cert-form");
    fireEvent.change(within(cert).getByTestId("cert-skill-select"), { target: { value: skill } });
    fireEvent.change(within(cert).getByTestId("cert-until-input"), {
      target: { value: dayFromNow(400) },
    });
    fireEvent.click(within(cert).getByTestId("cert-save"));
    await waitFor(() => expect(live(rig, "person_certification")).toHaveLength(1), SLOW);
    expect(live(rig, "person_certification")[0]?.fields).toMatchObject({
      person_id: me,
      skill_id: skill,
      valid_until: dayFromNow(400),
    });
    expect((await screen.findByTestId("cert-state", {}, SLOW)).textContent).toBe("Valid");
    view.unmount();

    renderAt(rig, `/work-orders/${woId}`);
    await screen.findByTestId("wo-skills", {}, SLOW);
    await waitFor(() => expect(screen.queryByTestId("wo-skill-warnings")).toBeNull(), SLOW);
    await waitFor(async () => expect(await rig.appPending()).toEqual([]), SLOW);
  });

  it("a technician reads their own expired certificate and changes nothing", async () => {
    const rig = await createRig(8702, "technician");
    const me = rig.person.actor_id;
    const { system } = rig.stand;
    const skill = system.newId();
    const cert = system.newId();
    await pushAccepted(rig.authority, system, [
      await system.op("skill", skill, "create", { name: "Welding", site_id: SITE_1 }),
      await system.op("person_certification", cert, "create", {
        person_id: me,
        skill_id: skill,
        valid_until: "2020-01-31",
        note: "Card 77",
      }),
      await system.op("attachment_link", system.newId(), "append", {
        blob_sha: "e".repeat(64),
        entity: "person_certification",
        entity_id: cert,
        kind: "document",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/certificates/${me}`);
    const item = await screen.findByTestId("cert", {}, SLOW);
    expect(within(item).getByTestId("cert-skill").textContent).toBe("Welding");
    expect(within(item).getByTestId("cert-state").textContent).toBe("Expired");
    expect(within(item).getByTestId("cert-until").textContent).toContain("2020");
    expect(item.textContent).toContain("Card 77");
    expect(within(item).getAllByTestId("cert-scan")).toHaveLength(1);
    expect(screen.queryByTestId("cert-new")).toBeNull();
    expect(within(item).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(await rig.db.outbox()).toEqual([]);
  });
});
