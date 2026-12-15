// Contracts §92 on screen: Settings → Mail templates. An admin picks a kind and a language, sees
// the kind's placeholders, gets an unknown placeholder refused with that list before anything is
// written, saves a subject and an intro (`org.settings.mail_templates`, the other keys kept),
// previews through the server, and resets to the default (the key pruned). The kinds come from
// `NOTIFICATION_KINDS`; a manager gets the admin gate; the hub shows the card to admins only.

import { mailPlaceholders, NOTIFICATION_KINDS } from "@lkup/schema";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SettingsPage } from "../pages/SettingsPage.tsx";
import { MailTemplatesPage, mailTemplateKindOrder } from "../pages/settings/MailTemplatesPage.tsx";
import { type AdminRig, createAdminRig, type FakeCall, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <>
    <Route path="/settings" element={<SettingsPage />} />
    <Route path="/settings/mail-templates" element={<MailTemplatesPage />} />
  </>
);

function orgSettings(rig: AdminRig): Record<string, unknown> | null {
  const org = [...rig.authority.store.scan("org")][0];
  return (org?.fields.settings as Record<string, unknown> | null | undefined) ?? null;
}

/** The fake server's preview: the subject template with the sample number, else the default. */
function previewApi(call: FakeCall) {
  if (call.method !== "POST" || call.path !== "/api/admin/mail-templates/preview") return undefined;
  const body = call.body as { kind: string; subject?: string; intro?: string };
  const subject = body.subject ? body.subject.replace("{number}", "WO-1042") : "default subject";
  const text = `${body.intro ? `${body.intro}\n\n` : ""}WO-1042 assigned to you\n`;
  return { status: 200, body: { subject, text, placeholders: mailPlaceholders(body.kind) } };
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  clearSessionToken();
});

describe("Settings → Mail templates (contracts §92)", () => {
  it("lists every notification kind once", () => {
    const order = mailTemplateKindOrder();
    expect([...order].sort()).toEqual([...NOTIFICATION_KINDS].sort());
  });

  it("refuses an unknown placeholder with the list, saves, previews and resets", async () => {
    const rig = await createAdminRig(920, { api: previewApi });
    render(<rig.App path="/settings/mail-templates" routes={ROUTES} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Mail templates" })).toBeTruthy();
    // the default preview of the first kind (wo_assigned) arrives from the server
    expect((await screen.findByTestId("mail-preview-subject")).textContent).toBe("default subject");
    expect(screen.getByTestId("mail-template-placeholders").textContent).toBe(
      "Placeholders: {number}{title}{by}",
    );
    expect(screen.getByTestId("mail-template-state").textContent).toContain("Default");

    // an unknown placeholder: refused with the kind's list, nothing written
    fireEvent.change(screen.getByTestId("mail-template-subject"), {
      target: { value: "Job {number} at {site}" },
    });
    fireEvent.click(screen.getByTestId("mail-template-save"));
    expect(
      await screen.findByText(
        "Unknown placeholder {site}. This notification has {number}, {title}, {by}.",
      ),
    ).toBeTruthy();
    expect(await rig.db.outbox()).toHaveLength(0);

    // a good subject and intro: saved into the org's settings, other keys kept
    fireEvent.change(screen.getByTestId("mail-template-subject"), {
      target: { value: "Job {number}" },
    });
    fireEvent.change(screen.getByTestId("mail-template-intro"), {
      target: { value: "Hello {by}." },
    });
    fireEvent.click(screen.getByTestId("mail-template-preview-run"));
    await waitFor(() =>
      expect(screen.getByTestId("mail-preview-subject").textContent).toBe("Job WO-1042"),
    );
    expect(screen.getByTestId("mail-preview-body").textContent).toBe(
      "Hello {by}.\n\nWO-1042 assigned to you\n",
    );
    expect(rig.calls.at(-1)?.body).toEqual({
      kind: "wo_assigned",
      locale: "en",
      subject: "Job {number}",
      intro: "Hello {by}.",
    });
    fireEvent.click(screen.getByTestId("mail-template-save"));
    await waitFor(
      () =>
        expect(orgSettings(rig)?.mail_templates).toEqual({
          wo_assigned: { en: { subject: "Job {number}", intro: "Hello {by}." } },
        }),
      SLOW,
    );
    expect(await screen.findByTestId("mail-template-notice")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId("mail-template-state").textContent).toContain("Changed"),
    );
    const custom = screen.getByTestId("mail-template-custom");
    expect(
      within(custom).getByRole("button", { name: "A work order is assigned to me" }),
    ).toBeTruthy();
    expect(custom.textContent).toContain("English");

    // Spanish of the same kind is still the default; another kind shows its own placeholders
    fireEvent.change(screen.getByTestId("mail-template-locale"), { target: { value: "es" } });
    await waitFor(() =>
      expect((screen.getByTestId("mail-template-subject") as HTMLInputElement).value).toBe(""),
    );
    fireEvent.change(screen.getByTestId("mail-template-kind"), {
      target: { value: "daily_digest" },
    });
    expect(screen.getByTestId("mail-template-placeholders").textContent).toBe(
      "Placeholders: {site}{open}{overdue}{due_today}",
    );

    // back to wo_assigned in English: the stored template, then Reset to default prunes the key
    fireEvent.click(within(custom).getByRole("button", { name: "A work order is assigned to me" }));
    fireEvent.change(screen.getByTestId("mail-template-locale"), { target: { value: "en" } });
    await waitFor(() =>
      expect((screen.getByTestId("mail-template-subject") as HTMLInputElement).value).toBe(
        "Job {number}",
      ),
    );
    fireEvent.click(screen.getByTestId("mail-template-reset"));
    await waitFor(() => expect(orgSettings(rig)?.mail_templates).toBeUndefined(), SLOW);
    await waitFor(() =>
      expect((screen.getByTestId("mail-template-subject") as HTMLInputElement).value).toBe(""),
    );
  }, 30_000);

  it("is the administrator's: a manager gets the gate and no card on the hub", async () => {
    const admin = await createAdminRig(921, { api: previewApi });
    const hub = render(<admin.App path="/settings" routes={ROUTES} />);
    const nav = await screen.findByRole("navigation", { name: "Administration" });
    expect(within(nav).getByRole("link", { name: /^Mail templates/ })).toBeTruthy();
    hub.unmount();
    clearSessionToken();

    const manager = await createAdminRig(922, { role: "manager", sites: [SITE_1] });
    const { unmount } = render(<manager.App path="/settings" routes={ROUTES} />);
    const managerNav = await screen.findByRole("navigation", { name: "Administration" });
    expect(within(managerNav).queryByRole("link", { name: /^Mail templates/ })).toBeNull();
    unmount();
    render(<manager.App path="/settings/mail-templates" routes={ROUTES} />);
    expect(await screen.findByText("Admins only")).toBeTruthy();
  }, 30_000);
});
