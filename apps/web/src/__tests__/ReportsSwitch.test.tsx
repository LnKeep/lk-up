// Contracts §22: Settings → Organization turns anonymous reports on and off
// (`org.settings.anonymous_reports`) without losing the numbering formats in the same JSON, and
// the numbering form keeps the switch.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { createAdminRig, SITE_1 } from "./admin-rig.tsx";

const ROUTES = <Route path="/settings/organization" element={<OrganizationPage />} />;

describe("Settings → Organization: reports without sign-in", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("an admin turns them off and on; the formats survive both ways", async () => {
    const rig = await createAdminRig(230);
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const org = await screen.findByRole("form", { name: "Organization" });
    fireEvent.change(within(org).getByLabelText(/^Work order number format/), {
      target: { value: "WO-{n:5}" },
    });
    fireEvent.click(within(org).getByRole("button", { name: "Save" }));
    const settings = () => [...rig.authority.store.scan("org")][0]?.fields.settings;
    await waitFor(() => expect(settings()).toEqual({ wo_number_format: "WO-{n:5}" }));
    rig.clock.advance(1000);

    const box = screen.getByLabelText("Accept problem reports without sign-in") as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() =>
      expect(settings()).toEqual({ wo_number_format: "WO-{n:5}", anonymous_reports: false }),
    );
    expect(screen.getByTestId("reports-switch").textContent).toContain("page is off");
    rig.clock.advance(1000);

    // the numbering form writes the whole JSON back and keeps the switch
    fireEvent.change(within(org).getByLabelText(/^Asset code format/), {
      target: { value: "M-{n:3}" },
    });
    fireEvent.click(within(org).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(settings()).toEqual({
        wo_number_format: "WO-{n:5}",
        asset_code_format: "M-{n:3}",
        anonymous_reports: false,
      }),
    );
    rig.clock.advance(1000);
    fireEvent.click(screen.getByLabelText("Accept problem reports without sign-in"));
    await waitFor(() =>
      expect((settings() as Record<string, unknown>).anonymous_reports).toBe(true),
    );
  });

  it("a manager sees the switch but cannot change it", async () => {
    const rig = await createAdminRig(231, { role: "manager", sites: [SITE_1] });
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const box = (await screen.findByLabelText(
      "Accept problem reports without sign-in",
    )) as HTMLInputElement;
    expect(box.disabled).toBe(true);
  });
});
