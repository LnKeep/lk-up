// Contracts §25 and §42, the two settings screens over a scripted server: Settings → Notifications
// (the admin's bot token: paste, the refusals in words, turn off; the mail server: save, the
// password shown as set, a test message, the last error, turn off) and Settings → My notifications
// (Connect Telegram → the t.me link and its QR → linked once the server says so; the per-kind
// switches of both channels, the Email column disabled until the channel and an address exist;
// Disconnect; a link that names a group asks to connect again, contracts §162) and its first section
// «On this screen» (contracts §175.6): Banners in the app and Sound and vibration, the two switches of
// this screen, on by default and kept in this device's storage.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { NOTIFY_BANNERS_KEY, NOTIFY_SOUND_KEY } from "../lib/notify-alert.ts";
import { notifyStore } from "../lib/notify-banners.ts";
import { clearSessionToken } from "../lib/session.ts";
import { LINK_POLL_MS, MyNotificationsPage } from "../pages/settings/MyNotificationsPage.tsx";
import { NotificationSettingsPage } from "../pages/settings/NotificationSettingsPage.tsx";
import { createAdminRig, type FakeCall } from "./admin-rig.tsx";

const KINDS = {
  wo_assigned: true,
  wo_done: false,
  wo_overdue: true,
  wo_comment: false,
  request_new: true,
  request_accepted: false,
  request_rejected: false,
  pm_generated: false,
};
const NO_EMAIL_KINDS = Object.fromEntries(Object.keys(KINDS).map((k) => [k, false]));

/** `GET /api/admin/email` while nothing is configured. */
const EMAIL_OFF = {
  state: "off",
  reason: null,
  host: null,
  port: null,
  security: null,
  user: null,
  has_password: false,
  from_address: null,
  from_name: null,
  last_sent_at: null,
  last_error: null,
  last_error_at: null,
  queued: 0,
  dropped: 0,
};

/** `GET /api/admin/push-relay` while no relay is set (contracts §179.3); the card has its own spec. */
const PUSH_RELAY_OFF = {
  state: "off",
  url: null,
  key_id: null,
  error: null,
  last_ok_at: null,
  devices: 0,
};

describe("Settings → Notifications (admin, contracts §25)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("turns Telegram on with a token, says why a token is refused, and turns it off", async () => {
    let state: Record<string, unknown> = {
      state: "off",
      reason: null,
      bot_username: null,
      linked: 0,
    };
    const api = (call: FakeCall) => {
      if (call.path === "/api/admin/email") return { status: 200, body: EMAIL_OFF };
      if (call.path === "/api/admin/push-relay") return { status: 200, body: PUSH_RELAY_OFF };
      if (call.path !== "/api/admin/telegram") return undefined;
      if (call.method === "GET") return { status: 200, body: state };
      if (call.method === "POST") {
        const token = (call.body as { token: string }).token;
        if (token === "123:bad") return { status: 400, body: { error: "telegram_token_rejected" } };
        if (token === "123:offline")
          return { status: 502, body: { error: "telegram_unreachable" } };
        state = { state: "ok", reason: null, bot_username: "plant_bot", linked: 0 };
        return { status: 200, body: state };
      }
      if (call.method === "DELETE") {
        state = { state: "off", reason: null, bot_username: null, linked: 0 };
        return { status: 204 };
      }
      return undefined;
    };
    const rig = await createAdminRig(260, { api });
    render(
      <rig.App
        path="/settings/notifications"
        routes={<Route path="/settings/notifications" element={<NotificationSettingsPage />} />}
      />,
    );
    expect((await screen.findByTestId("telegram-state")).textContent).toContain("Off");
    expect(screen.getByText("In Telegram, open @BotFather and send /newbot.")).toBeTruthy();

    const field = screen.getByLabelText("Bot token");
    const submit = screen.getByRole("button", { name: "Turn on Telegram" });
    fireEvent.change(field, { target: { value: "123:bad" } });
    fireEvent.click(submit);
    expect((await screen.findByRole("alert")).textContent).toContain("Telegram refused this token");
    fireEvent.change(field, { target: { value: "123:offline" } });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("cannot reach api.telegram.org"),
    );

    fireEvent.change(field, { target: { value: "  123456789:AAgood  " } });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(screen.getByTestId("telegram-state").textContent).toContain("Working · @plant_bot"),
    );
    const posts = rig.calls.filter((c) => c.method === "POST");
    expect(posts.at(-1)?.body).toEqual({ token: "123456789:AAgood" });
    expect((screen.getByLabelText("Replace the bot token") as HTMLInputElement).value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Turn off Telegram" }));
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(screen.getByTestId("telegram-state").textContent).toContain("Off"));
    expect(rig.calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("sets up the mail server, says the password is set, sends a test message, shows the last error, turns it off (contracts §42)", async () => {
    let email: Record<string, unknown> = { ...EMAIL_OFF };
    let refuse: string | null = null;
    const api = (call: FakeCall) => {
      if (call.path === "/api/admin/telegram") {
        return { status: 200, body: { state: "off", reason: null, bot_username: null, linked: 0 } };
      }
      if (call.path === "/api/admin/push-relay") return { status: 200, body: PUSH_RELAY_OFF };
      if (call.path === "/api/admin/email") {
        if (call.method === "GET") return { status: 200, body: email };
        if (call.method === "PUT") {
          const body = call.body as Record<string, unknown>;
          if (body.port === 0) return { status: 400, body: { error: "invalid", detail: "port" } };
          email = {
            ...email,
            state: "ok",
            reason: null,
            host: body.host,
            port: body.port,
            security: body.security,
            user: body.user || null,
            has_password: "password" in body ? body.password !== "" : email.has_password,
            from_address: body.from_address,
            from_name: body.from_name || null,
          };
          return { status: 200, body: email };
        }
        if (call.method === "DELETE") {
          email = { ...EMAIL_OFF };
          return { status: 204 };
        }
      }
      if (call.path === "/api/admin/email/test" && call.method === "POST") {
        if (refuse) {
          email = {
            ...email,
            state: "error",
            reason: refuse,
            last_error: refuse,
            last_error_at: 1,
          };
          return { status: 502, body: { error: "smtp_failed", reason: refuse } };
        }
        email = { ...email, last_sent_at: Date.UTC(2026, 8, 27, 12, 0) };
        return { status: 200, body: { ...email, sent_to: "admin@plant.example" } };
      }
      return undefined;
    };
    const rig = await createAdminRig(263, { api });
    render(
      <rig.App
        path="/settings/notifications"
        routes={<Route path="/settings/notifications" element={<NotificationSettingsPage />} />}
      />,
    );
    const section = await screen.findByTestId("email-settings");
    expect((await within(section).findByTestId("email-state")).textContent).toBe("Off");
    fireEvent.change(within(section).getByLabelText("Host"), {
      target: { value: "mail.plant.example" },
    });
    fireEvent.change(within(section).getByLabelText("Port"), { target: { value: "0" } });
    fireEvent.change(within(section).getByLabelText(/^User/), { target: { value: "lkup" } });
    fireEvent.change(within(section).getByLabelText(/^Password/), { target: { value: "s3cret" } });
    fireEvent.change(within(section).getByLabelText("From address"), {
      target: { value: "cmms@plant.example" },
    });
    fireEvent.change(within(section).getByLabelText(/^From name/), {
      target: { value: "LineKeeper Up" },
    });
    const turnOn = within(section).getByRole("button", { name: "Turn on email" });
    fireEvent.click(turnOn);
    expect((await within(section).findByRole("alert")).textContent).toBe("Check the Port field.");
    fireEvent.change(within(section).getByLabelText("Port"), { target: { value: "587" } });
    fireEvent.click(turnOn);
    await waitFor(() =>
      expect(within(section).getByTestId("email-state").textContent).toBe("Working"),
    );
    const put = rig.calls.find(
      (c) =>
        c.method === "PUT" &&
        c.path === "/api/admin/email" &&
        (c.body as { port: number }).port === 587,
    );
    expect(put?.body).toEqual({
      host: "mail.plant.example",
      port: 587,
      security: "starttls",
      user: "lkup",
      password: "s3cret",
      from_address: "cmms@plant.example",
      from_name: "LineKeeper Up",
    });
    // the password is never shown again: the box is empty and the hint says "Set"
    expect((within(section).getByLabelText(/^Password/) as HTMLInputElement).value).toBe("");
    expect(section.textContent).toContain("Set. Kept on the server only");
    expect(within(section).getByTestId("email-facts").textContent).toContain("Nothing sent yet");

    // saving again without touching the password keeps it (no password key in the PUT)
    fireEvent.click(within(section).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(rig.calls.filter((c) => c.method === "PUT").length).toBe(3));
    const last = rig.calls.at(-1);
    expect(last !== undefined && "password" in (last.body as object)).toBe(false);

    fireEvent.click(within(section).getByTestId("email-test"));
    expect((await within(section).findByRole("status")).textContent).toBe(
      "Test message sent to admin@plant.example.",
    );
    expect(within(section).getByTestId("email-facts").textContent).not.toContain(
      "Nothing sent yet",
    );

    refuse = "EAUTH 535: Invalid login";
    fireEvent.click(within(section).getByTestId("email-test"));
    await waitFor(() =>
      expect(within(section).getByRole("alert").textContent).toBe(
        "The mail server refused the message: EAUTH 535: Invalid login",
      ),
    );
    await waitFor(() =>
      expect(within(section).getByTestId("email-state").textContent).toContain("Not working"),
    );
    expect(within(section).getByTestId("email-facts").textContent).toContain(
      "EAUTH 535: Invalid login",
    );

    fireEvent.click(within(section).getByRole("button", { name: "Turn off email" }));
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(within(section).getByTestId("email-state").textContent).toBe("Off"));
    expect(rig.calls.some((c) => c.method === "DELETE" && c.path === "/api/admin/email")).toBe(
      true,
    );
  });
});

describe("Settings → My notifications (everyone, contracts §25)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.useRealTimers();
  });

  it("connects Telegram with a one-time link and QR, then shows it linked; switches save one by one", async () => {
    let linked = false;
    const prefs: Record<string, boolean> = { ...KINDS };
    const emailPrefs: Record<string, boolean> = { ...NO_EMAIL_KINDS };
    const mine = () => ({
      telegram: {
        state: "ok",
        bot_username: "plant_bot",
        linked,
        linked_at: linked ? Date.UTC(2026, 8, 26, 10, 0) : null,
      },
      prefs,
      email: { state: "ok", address: "tom@plant.example" },
      email_prefs: emailPrefs,
    });
    const api = (call: FakeCall) => {
      if (call.path === "/api/session/notifications" && call.method === "GET") {
        return { status: 200, body: mine() };
      }
      if (call.path === "/api/session/notifications/telegram" && call.method === "POST") {
        return {
          status: 201,
          body: {
            code: "c0de",
            url: "https://t.me/plant_bot?start=c0de",
            expires_at: Date.now() + 15 * 60_000,
          },
        };
      }
      if (call.path === "/api/session/notifications/telegram" && call.method === "DELETE") {
        linked = false;
        return { status: 204 };
      }
      if (call.path === "/api/session/notifications/prefs" && call.method === "PUT") {
        const body = call.body as { prefs: Record<string, boolean>; channel?: string };
        Object.assign(body.channel === "email" ? emailPrefs : prefs, body.prefs);
        return { status: 200, body: mine() };
      }
      return undefined;
    };
    const rig = await createAdminRig(261, { role: "technician", sites: undefined, api });
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect Telegram" }));
    const panel = await screen.findByTestId("telegram-link");
    expect(screen.getByRole("link", { name: "Open Telegram" }).getAttribute("href")).toBe(
      "https://t.me/plant_bot?start=c0de",
    );
    expect(panel.querySelector("[data-qr]")?.getAttribute("data-qr")).toBe(
      "https://t.me/plant_bot?start=c0de",
    );
    const connect = rig.calls.find((c) => c.method === "POST");
    expect(connect?.body).toEqual({ locale: "en" });

    // the person taps Start in Telegram; the page's next check sees the link
    linked = true;
    await act(async () => {
      await new Promise((r) => setTimeout(r, LINK_POLL_MS + 200));
    });
    expect((await screen.findByTestId("telegram-linked")).textContent).toContain("Linked");
    expect(screen.getByText(/Messages come from @plant_bot/)).toBeTruthy();

    // a technician gets no "new request" switch; a toggle saves just that kind
    expect(screen.queryByLabelText("A new request is reported in my site on Telegram")).toBeNull();
    const comment = screen.getByLabelText(
      "Someone comments on my work order on Telegram",
    ) as HTMLInputElement;
    expect(comment.checked).toBe(false);
    fireEvent.click(comment);
    await waitFor(() => expect(prefs.wo_comment).toBe(true));
    const puts = rig.calls.filter((c) => c.method === "PUT");
    expect(puts.map((c) => c.body)).toEqual([{ prefs: { wo_comment: true } }]);
    expect(
      (screen.getByLabelText("Someone comments on my work order on Telegram") as HTMLInputElement)
        .checked,
    ).toBe(true);
    // the Email column (contracts §42): off for every kind, a toggle saves that channel alone
    expect(screen.getByTestId("email-column-note").textContent).toBe(
      "Email goes to tom@plant.example.",
    );
    const byEmail = screen.getByLabelText(
      "A work order is assigned to me by email",
    ) as HTMLInputElement;
    expect(byEmail.checked).toBe(false);
    expect(byEmail.disabled).toBe(false);
    fireEvent.click(byEmail);
    await waitFor(() => expect(emailPrefs.wo_assigned).toBe(true));
    expect(rig.calls.filter((c) => c.method === "PUT").at(-1)?.body).toEqual({
      prefs: { wo_assigned: true },
      channel: "email",
    });
    expect(prefs.wo_assigned).toBe(true); // Telegram untouched

    fireEvent.click(screen.getByRole("button", { name: "Disconnect Telegram" }));
    expect(await screen.findByRole("button", { name: "Connect Telegram" })).toBeTruthy();
  }, 15_000);

  it("a link that names a group says so, offers Connect and no Disconnect, and clears once the private chat is linked (contracts §162.3)", async () => {
    let state: "group" | "private" = "group";
    const mine = () => ({
      telegram: {
        state: "ok",
        bot_username: "plant_bot",
        linked: state === "private",
        linked_at: state === "private" ? Date.UTC(2026, 9, 21, 10, 0) : null,
        needs_reconnect: state === "group",
      },
      prefs: KINDS,
      email: { state: "off", address: null },
      email_prefs: NO_EMAIL_KINDS,
    });
    const api = (call: FakeCall) => {
      if (call.path === "/api/session/notifications" && call.method === "GET") {
        return { status: 200, body: mine() };
      }
      if (call.path === "/api/session/notifications/telegram" && call.method === "POST") {
        return {
          status: 201,
          body: {
            code: "c0de",
            url: "https://t.me/plant_bot?start=c0de",
            expires_at: Date.now() + 15 * 60_000,
          },
        };
      }
      return undefined;
    };
    const rig = await createAdminRig(265, { role: "technician", sites: undefined, api });
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    expect((await screen.findByTestId("telegram-reconnect")).textContent).toContain(
      "Needs reconnect",
    );
    expect(screen.getByTestId("telegram-reconnect-note").textContent).toContain(
      "linked from a group chat",
    );
    expect(screen.queryByTestId("telegram-linked")).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnect Telegram" })).toBeNull();

    // Connect gives the usual link; once the private chat is linked the state is gone
    fireEvent.click(screen.getByRole("button", { name: "Connect Telegram" }));
    await screen.findByTestId("telegram-link");
    state = "private";
    await act(async () => {
      await new Promise((r) => setTimeout(r, LINK_POLL_MS + 200));
    });
    expect((await screen.findByTestId("telegram-linked")).textContent).toContain("Linked");
    expect(screen.queryByTestId("telegram-reconnect")).toBeNull();
    expect(screen.queryByTestId("telegram-reconnect-note")).toBeNull();
  }, 15_000);

  it("an older server (no needs_reconnect) shows the plain Connect page", async () => {
    const api = (call: FakeCall) =>
      call.path === "/api/session/notifications"
        ? {
            status: 200,
            body: {
              telegram: { state: "ok", bot_username: "plant_bot", linked: false, linked_at: null },
              prefs: KINDS,
              email: { state: "off", address: null },
              email_prefs: NO_EMAIL_KINDS,
            },
          }
        : undefined;
    const rig = await createAdminRig(266, { role: "technician", sites: undefined, api });
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    expect(await screen.findByRole("button", { name: "Connect Telegram" })).toBeTruthy();
    expect(screen.queryByTestId("telegram-reconnect")).toBeNull();
    expect(screen.getByText(/Link your Telegram chat once/)).toBeTruthy();
  });

  it("says Telegram is not set up when the server has no bot, and disables the Email column without the channel", async () => {
    const api = (call: FakeCall) =>
      call.path === "/api/session/notifications"
        ? {
            status: 200,
            body: {
              telegram: { state: "off", bot_username: null, linked: false, linked_at: null },
              prefs: KINDS,
              email: { state: "off", address: null },
              email_prefs: NO_EMAIL_KINDS,
            },
          }
        : undefined;
    const rig = await createAdminRig(262, { role: "manager", api });
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    expect(await screen.findByText("Telegram is not set up on this server")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect Telegram" })).toBeNull();
    // managers do get the "new request" switch
    expect(screen.getByLabelText("A new request is reported in my site on Telegram")).toBeTruthy();
    // no mail server: the Email boxes are there but disabled, and the note says why
    expect(screen.getByTestId("email-column-note").textContent).toContain(
      "Email is not set up on this server yet",
    );
    expect(
      (screen.getByLabelText("A new request is reported in my site by email") as HTMLInputElement)
        .disabled,
    ).toBe(true);
  });

  it("disables the Email column for a person without an address even when the channel is on", async () => {
    const api = (call: FakeCall) =>
      call.path === "/api/session/notifications"
        ? {
            status: 200,
            body: {
              telegram: { state: "off", bot_username: null, linked: false, linked_at: null },
              prefs: KINDS,
              email: { state: "ok", address: null },
              email_prefs: NO_EMAIL_KINDS,
            },
          }
        : undefined;
    const rig = await createAdminRig(264, { role: "technician", api });
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    expect((await screen.findByTestId("email-column-note")).textContent).toContain(
      "Your person has no email address yet",
    );
    expect(
      (screen.getByLabelText("A work order is assigned to me by email") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByLabelText("A work order is assigned to me on Telegram") as HTMLInputElement)
        .disabled,
    ).toBe(false);
  });

  it("has two switches for this screen, on by default, that write their own keys and nothing on the server (contracts §175.6)", async () => {
    const api = (call: FakeCall) =>
      call.path === "/api/session/notifications"
        ? {
            status: 200,
            body: {
              telegram: { state: "off", bot_username: null, linked: false, linked_at: null },
              prefs: KINDS,
              email: { state: "off", address: null },
              email_prefs: NO_EMAIL_KINDS,
            },
          }
        : undefined;
    const rig = await createAdminRig(265, { role: "technician", api });
    const view = render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    const section = (await screen.findByRole("heading", { name: "On this screen" })).closest(
      "section",
    ) as HTMLElement;
    // the first section of the page
    expect(section.parentElement?.querySelector("section")).toBe(section);
    const banners = within(section).getByRole("checkbox", {
      name: "Banners in the app",
    }) as HTMLInputElement;
    const sound = within(section).getByRole("checkbox", {
      name: "Sound and vibration",
    }) as HTMLInputElement;
    expect(banners.checked).toBe(true);
    expect(sound.checked).toBe(true);
    expect(banners.getAttribute("aria-describedby")).toBeTruthy();
    expect(
      within(section).getByText(
        "A banner at the top when a notification arrives while the app is open.",
      ),
    ).toBeTruthy();
    expect(
      within(section).getByText(
        "A short chime, and a vibration on a phone. The phone's silent switch mutes the chime.",
      ),
    ).toBeTruthy();
    expect(within(section).getByText("These switches are for this screen only.")).toBeTruthy();

    // a banner on show goes when Banners is switched off
    notifyStore.receive({ id: "n-1", title: null, text: "One", link: null }, true);
    fireEvent.click(banners);
    expect(localStorage.getItem(NOTIFY_BANNERS_KEY)).toBe("off");
    expect(localStorage.getItem(NOTIFY_SOUND_KEY)).toBeNull();
    expect(notifyStore.getSnapshot().banners).toHaveLength(0);
    fireEvent.click(sound);
    expect(localStorage.getItem(NOTIFY_SOUND_KEY)).toBe("off");

    // the page reads them back as they were left
    view.unmount();
    render(
      <rig.App
        path="/settings/my-notifications"
        routes={<Route path="/settings/my-notifications" element={<MyNotificationsPage />} />}
      />,
    );
    const again = await screen.findByRole("checkbox", { name: "Banners in the app" });
    expect((again as HTMLInputElement).checked).toBe(false);
    expect(
      (screen.getByRole("checkbox", { name: "Sound and vibration" }) as HTMLInputElement).checked,
    ).toBe(false);

    // on again: the keys are gone, the default is back; the server heard nothing of it
    fireEvent.click(again);
    fireEvent.click(screen.getByRole("checkbox", { name: "Sound and vibration" }));
    expect(localStorage.getItem(NOTIFY_BANNERS_KEY)).toBeNull();
    expect(localStorage.getItem(NOTIFY_SOUND_KEY)).toBeNull();
    expect(rig.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});
