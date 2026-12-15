// Contracts §44: Settings → Organization holds the four number formats (work order, request,
// asset, part) with live validation (`numberFormatValid`, the check the schema and the authority
// share) and an example each; an invalid one is refused by the form and the old setting stays;
// a saved format numbers the next record the authority accepts.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { createAdminRig, SITE_1 } from "./admin-rig.tsx";

const ROUTES = <Route path="/settings/organization" element={<OrganizationPage />} />;

const INVALID = "Must contain {n} exactly once ({n:4} pads to four digits), 1–32 characters.";

describe("Settings → Organization: number formats (contracts §44)", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("shows the four fields with examples, refuses a bad format, saves the good ones, and the authority numbers with them", async () => {
    const rig = await createAdminRig(250);
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const org = await screen.findByRole("form", { name: "Organization" });
    const example = (key: string) => screen.getByTestId(`${key}-example`).textContent;
    // the defaults, as examples
    expect(example("wo_number_format")).toBe("Example: WO-1042");
    expect(example("request_number_format")).toBe("Example: REQ-1042");
    expect(example("asset_code_format")).toBe("Example: A-0042");
    expect(example("part_code_format")).toBe("Example: P-0042");
    expect(screen.getByTestId("formats-note").textContent).toContain("created after the change");
    const save = within(org).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);

    // a typed format changes its example live
    const woField = within(org).getByLabelText(/^Work order number format/) as HTMLInputElement;
    fireEvent.change(woField, { target: { value: "M-{n:3}" } });
    expect(example("wo_number_format")).toBe("Example: M-1042");
    expect(save.hasAttribute("disabled")).toBe(false);

    // an invalid one: the error under the field, no example, Save off, submit refused
    const reqField = within(org).getByLabelText(/^Request number format/) as HTMLInputElement;
    fireEvent.change(reqField, { target: { value: "REQ-" } });
    expect(within(org).getByText(INVALID)).toBeTruthy();
    expect(reqField.getAttribute("aria-invalid")).toBe("true");
    expect(screen.queryByTestId("request_number_format-example")).toBeNull();
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.submit(org);
    expect(await within(org).findByText("Fix the number formats first.")).toBeTruthy();
    const settings = () => [...rig.authority.store.scan("org")][0]?.fields.settings;
    expect(settings()).toBeUndefined();
    for (const bad of ["{n}{n}", "{n:0}", "x".repeat(31)]) {
      fireEvent.change(reqField, { target: { value: bad } });
      expect(within(org).getByText(INVALID)).toBeTruthy();
      expect(save.hasAttribute("disabled")).toBe(true);
    }

    // fixed: the good ones save together, empty ones stay the default (no key)
    fireEvent.change(reqField, { target: { value: "R{n:2}" } });
    expect(within(org).queryByText(INVALID)).toBeNull();
    expect(example("request_number_format")).toBe("Example: R1042");
    fireEvent.change(within(org).getByLabelText(/^Part code format/), {
      target: { value: " SP-{n} " },
    });
    expect(example("part_code_format")).toBe("Example: SP-42");
    expect(save.hasAttribute("disabled")).toBe(false);
    fireEvent.click(save);
    await waitFor(() =>
      expect(settings()).toEqual({
        wo_number_format: "M-{n:3}",
        request_number_format: "R{n:2}",
        part_code_format: "SP-{n}",
      }),
    );
    rig.clock.advance(1000);

    // the next work order the authority accepts carries the new format
    const id = rig.node.node.newId();
    await rig.node.localWrite({
      entity: "work_order",
      entity_id: id,
      kind: "create",
      payload: { site_id: SITE_1, title: "Belt", priority: "medium" },
    });
    await rig.loop.syncNow();
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", id)?.fields.number).toBe("M-001"),
    );

    // clearing a field removes its key; the others and the count stay
    fireEvent.change(woField, { target: { value: "" } });
    expect(example("wo_number_format")).toBe("Example: WO-1042");
    fireEvent.click(save);
    await waitFor(() =>
      expect(settings()).toEqual({ request_number_format: "R{n:2}", part_code_format: "SP-{n}" }),
    );
    rig.clock.advance(1000);
    const id2 = rig.node.node.newId();
    await rig.node.localWrite({
      entity: "work_order",
      entity_id: id2,
      kind: "create",
      payload: { site_id: SITE_1, title: "Belt again", priority: "medium" },
    });
    await rig.loop.syncNow();
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", id2)?.fields.number).toBe("WO-2"),
    );
    expect(rig.authority.store.get("work_order", id)?.fields.number).toBe("M-001");
  });

  it("a manager sees the fields but cannot edit them", async () => {
    const rig = await createAdminRig(251, { role: "manager", sites: [SITE_1] });
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const org = await screen.findByRole("form", { name: "Organization" });
    for (const label of [
      /^Work order number format/,
      /^Request number format/,
      /^Asset code format/,
      /^Part code format/,
    ]) {
      expect((within(org).getByLabelText(label) as HTMLInputElement).disabled).toBe(true);
    }
    expect(screen.getByTestId("request_number_format-example").textContent).toBe(
      "Example: REQ-1042",
    );
  });

  it("speaks Spanish: labels, the example and the validation text", async () => {
    await activateLocale("es");
    const rig = await createAdminRig(252);
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const org = await screen.findByRole("form", { name: "Organización" });
    const part = within(org).getByLabelText(/^Formato del código de repuesto/);
    expect(screen.getByTestId("part_code_format-example").textContent).toBe("Ejemplo: P-0042");
    fireEvent.change(part, { target: { value: "SP-" } });
    expect(
      within(org).getByText(
        "Debe contener {n} exactamente una vez ({n:4} lo rellena a cuatro dígitos), de 1 a 32 caracteres.",
      ),
    ).toBeTruthy();
    expect(within(org).getByLabelText(/^Formato del número de solicitud/)).toBeTruthy();
  });
});
