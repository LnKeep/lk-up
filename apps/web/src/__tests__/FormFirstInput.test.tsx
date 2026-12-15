// The first input on a form that has just appeared is kept. The PM and procedure forms follow
// their record while nothing was typed, and that effect also ran once on mount; React runs mount
// effects after the commit, so a change made in between (a tap while a slow device is still busy;
// PmMeter "finding 8a" under load, 2 runs in 40) was overwritten by the form's initial values.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProcedureForm } from "../components/ProcedureForm.tsx";
import { activateLocale } from "../i18n.ts";
import { emptyProcedureForm } from "../lib/procedures.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PmNewPage } from "../pages/PmSchedulePage.tsx";
import { ProcedureNewPage } from "../pages/ProcedurePage.tsx";
import { createRig, SITE_1 } from "./sync-rig.tsx";

/**
 * Renders `page` at `path` and changes the field `label` of the form `name` in the same task as
 * the commit that adds the form: a MutationObserver callback runs right after it, before React's
 * scheduled mount effects. Returns the field once every scheduled effect has run.
 */
async function changeOnAppear(
  seed: number,
  path: string,
  page: ReactNode,
  name: string,
  label: string,
  value: string,
): Promise<HTMLInputElement | HTMLSelectElement> {
  const rig = await createRig(seed, "manager");
  let changed = false;
  const observer = new MutationObserver(() => {
    if (changed) return;
    const form = document.querySelector(`form[aria-label="${name}"]`);
    if (!form) return;
    changed = true;
    fireEvent.change(within(form as HTMLElement).getByLabelText(label), { target: { value } });
  });
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    render(
      <rig.App path={path}>
        <Routes>
          <Route path={path} element={page} />
        </Routes>
      </rig.App>,
    );
    const form = await screen.findByRole("form", { name });
    await waitFor(() => expect(changed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    return within(form).getByLabelText(label) as HTMLInputElement | HTMLSelectElement;
  } finally {
    observer.disconnect();
  }
}

describe("a form's first input", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("PM schedule: Trigger changed the moment the form appears stays changed", async () => {
    const field = await changeOnAppear(
      547,
      "/pm/new",
      <PmNewPage />,
      "PM schedule",
      "Trigger",
      "meter",
    );
    expect(field.value).toBe("meter");
  });

  it("procedure: the title typed the moment the form appears stays typed", async () => {
    const field = await changeOnAppear(
      548,
      "/procedures/new",
      <ProcedureNewPage />,
      "Procedure",
      "Title",
      "Guard check",
    );
    expect(field.value).toBe("Guard check");
  });
});

describe("a form follows its record while nothing was typed", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("the record moves on: an untouched form follows it, a typed one keeps what was typed", async () => {
    const rig = await createRig(549, "manager");
    const form = (title: string) => (
      <rig.App>
        <ProcedureForm
          actor={{ person_id: rig.person.actor_id, role: "manager", site_ids: [SITE_1] }}
          initial={{ ...emptyProcedureForm(), title }}
          submitLabel="Save changes"
          onSubmit={async () => {}}
        />
      </rig.App>
    );
    const view = render(form("Guard check"));
    const title = () => screen.getByLabelText("Title") as HTMLInputElement;
    expect(title().value).toBe("Guard check");
    view.rerender(form("Guard check v2"));
    await waitFor(() => expect(title().value).toBe("Guard check v2"));
    fireEvent.change(title(), { target: { value: "Mine" } });
    view.rerender(form("Guard check v3"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(title().value).toBe("Mine");
  });
});
