// Contracts §179.3, §179.6 (7c): the card «Push relay» on Settings → Notifications over a scripted
// server. The administrator pastes the relay's address and key (shape checked in words before the
// server is asked), Save, Test, Remove; the key is never shown again, only its id; a manager and
// everyone below reach no card (the page is the administrator's).

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { NotificationSettingsPage } from "../pages/settings/NotificationSettingsPage.tsx";
import { createAdminRig, type FakeCall } from "./admin-rig.tsx";

const KEY = `lkrelay_abcdefghijklmnop.${"A".repeat(43)}`;
const URL_OK = "https://push.example.com";
const OFF = { state: "off", url: null, key_id: null, error: null, last_ok_at: null, devices: 0 };
const TELEGRAM_OFF = { state: "off", reason: null, bot_username: null, linked: 0 };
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

/** The server's side of the card: the setting, and what the next POST or test answers. */
function relayServer() {
  const state = {
    view: { ...OFF } as Record<string, unknown>,
    /** The answer to the next POST: null accepts the key. */
    refuse: null as { status: number; error: string } | null,
    test: { status: 200, body: { ok: true, platforms: ["ios", "android"] } } as {
      status: number;
      body: unknown;
    },
  };
  const api = (call: FakeCall) => {
    if (call.path === "/api/admin/telegram") return { status: 200, body: TELEGRAM_OFF };
    if (call.path === "/api/admin/email") return { status: 200, body: EMAIL_OFF };
    if (call.path === "/api/admin/push-relay/test" && call.method === "POST") return state.test;
    if (call.path !== "/api/admin/push-relay") return undefined;
    if (call.method === "GET") return { status: 200, body: state.view };
    if (call.method === "POST") {
      if (state.refuse) return { status: state.refuse.status, body: { error: state.refuse.error } };
      const body = call.body as { url: string; key: string };
      state.view = {
        state: "ok",
        url: body.url.replace(/\/+$/, ""),
        key_id: body.key.slice("lkrelay_".length, "lkrelay_".length + 16),
        error: null,
        last_ok_at: Date.UTC(2026, 9, 23, 12, 0),
        devices: 2,
      };
      return { status: 200, body: state.view };
    }
    if (call.method === "DELETE") {
      state.view = { ...OFF, devices: 2 };
      return { status: 204 };
    }
    return undefined;
  };
  return { state, api };
}

async function open(s: ReturnType<typeof relayServer>, role: "admin" | "manager" = "admin") {
  const rig = await createAdminRig(2310, { role, api: s.api });
  render(
    <rig.App
      path="/settings/notifications"
      routes={<Route path="/settings/notifications" element={<NotificationSettingsPage />} />}
    />,
  );
  return rig;
}

const card = async () => within(await screen.findByTestId("push-relay-settings"));

describe("Settings → Notifications → Push relay (contracts §179.6)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
  });

  it("starts off, says what a relay is for and what a plant without one has; Save waits for an address and a key of the right shape", async () => {
    const s = relayServer();
    await open(s);
    const c = await card();
    expect((await c.findByTestId("push-relay-state")).textContent).toBe("Off");
    expect(c.getByRole("heading", { name: "Push relay" })).toBeTruthy();
    const text = c.getByRole("form", { name: "Push relay" }).closest("section")?.textContent ?? "";
    expect(text).toContain("The relay holds the Apple and Google keys");
    expect(text).toContain(
      "Without a relay, phones are reached on the plant's Wi-Fi and in the app only",
    );
    expect(text).toContain("passes through the relay and Apple or Google");
    // nothing set: no Test, no Remove
    expect(c.queryByRole("button", { name: "Test" })).toBeNull();
    expect(c.queryByRole("button", { name: "Remove" })).toBeNull();

    const save = c.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const url = c.getByLabelText("Relay address");
    const key = c.getByLabelText("Relay key");
    // an http:// address that is not loopback, and a key of another shape: said in words once left
    fireEvent.change(url, { target: { value: "http://push.example.com" } });
    fireEvent.blur(url);
    fireEvent.change(key, { target: { value: "123456789:AAE-a-telegram-token" } });
    fireEvent.blur(key);
    expect((await c.findAllByRole("alert")).map((a) => a.textContent)).toEqual([
      "The address must start with https://",
      "The key looks like lkrelay_…, copied whole.",
    ]);
    expect(save.disabled).toBe(true);
    fireEvent.change(url, { target: { value: URL_OK } });
    expect(save.disabled).toBe(true);
    fireEvent.change(key, { target: { value: KEY } });
    expect(save.disabled).toBe(false);
    expect(c.queryAllByRole("alert")).toHaveLength(0);
    // the key box hides what is pasted; it is a secret
    expect((key as HTMLInputElement).type).toBe("password");
    // nothing was sent to the server by any of that
    expect(s.state.view).toEqual(OFF);
  });

  it("Save sends the trimmed address and key, shows the relay with its key id and the number of phones — and never the key again", async () => {
    const s = relayServer();
    const rig = await open(s);
    const c = await card();
    await c.findByTestId("push-relay-state");
    fireEvent.change(c.getByLabelText("Relay address"), { target: { value: `  ${URL_OK}/  ` } });
    fireEvent.change(c.getByLabelText("Relay key"), { target: { value: `  ${KEY}\n` } });
    fireEvent.click(c.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.getByTestId("push-relay-state").textContent).toBe("Working"));
    const post = rig.calls.find((x) => x.method === "POST" && x.path === "/api/admin/push-relay");
    expect(post?.body).toEqual({ url: URL_OK, key: KEY });
    expect(c.getByTestId("push-relay-url").textContent).toBe(URL_OK);
    expect(c.getByTestId("push-relay-key-id").textContent).toBe("abcdefghijklmnop");
    expect(c.getByTestId("push-relay-phones").textContent).toBe("2 phones registered");
    expect((await c.findByRole("status")).textContent).toContain("The relay accepted the key");
    // the box is empty and the key is nowhere on the page
    expect((c.getByLabelText("Replace the relay key") as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain(KEY);
    expect((c.getByLabelText("Relay address") as HTMLInputElement).value).toBe(URL_OK);
    // set: Test and Remove appear
    expect(c.getByRole("button", { name: "Test" })).toBeTruthy();
    expect(c.getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("says in words why the server refused: the key, the relay, the shape", async () => {
    const s = relayServer();
    await open(s);
    const c = await card();
    await c.findByTestId("push-relay-state");
    fireEvent.change(c.getByLabelText("Relay address"), { target: { value: URL_OK } });
    fireEvent.change(c.getByLabelText("Relay key"), { target: { value: KEY } });
    const save = c.getByRole("button", { name: "Save" });
    for (const [refusal, words] of [
      [
        { status: 400, error: "relay_key_rejected" },
        "The relay refused this key. Ask whoever runs the relay for a new one.",
      ],
      [
        { status: 502, error: "relay_unreachable" },
        "The server cannot reach the relay. Check the address, and that the server has internet.",
      ],
      [{ status: 400, error: "invalid" }, "That does not look right."],
    ] as const) {
      s.state.refuse = refusal;
      fireEvent.click(save);
      await waitFor(() => expect(c.getByRole("alert").textContent).toContain(words));
    }
    // refused: the card is still off and keeps what was typed
    expect(c.getByTestId("push-relay-state").textContent).toBe("Off");
    expect((c.getByLabelText("Relay key") as HTMLInputElement).value).toBe(KEY);
  });

  it("Test asks the server and says what the relay can push to; a refused key and an unreachable relay are said in words, and the card follows the server's state", async () => {
    const s = relayServer();
    s.state.view = {
      state: "ok",
      url: URL_OK,
      key_id: "abcdefghijklmnop",
      error: null,
      last_ok_at: Date.UTC(2026, 9, 23, 12, 0),
      devices: 1,
    };
    const rig = await open(s);
    const c = await card();
    await waitFor(() => expect(c.getByTestId("push-relay-state").textContent).toBe("Working"));
    expect(c.getByTestId("push-relay-phones").textContent).toBe("1 phone registered");
    fireEvent.click(c.getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(c.getByRole("status").textContent).toBe(
        "The relay answered and the key is accepted. It can push to: iPhone, Android.",
      ),
    );
    const tests = rig.calls.filter((x) => x.path === "/api/admin/push-relay/test");
    expect(tests.map((x) => [x.method, x.body])).toEqual([["POST", undefined]]);

    s.state.test = { status: 200, body: { ok: true, platforms: [] } };
    fireEvent.click(c.getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(c.getByRole("status").textContent).toBe(
        "The relay answered, but it has no phone platform set up yet.",
      ),
    );

    s.state.test = { status: 502, body: { error: "relay_unreachable" } };
    fireEvent.click(c.getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(c.getByRole("alert").textContent).toContain("The server cannot reach the relay"),
    );

    // the relay stopped accepting the key: the words, and the badge follows the view the server now reports
    s.state.test = { status: 400, body: { error: "relay_key_rejected" } };
    s.state.view = { ...s.state.view, state: "error", error: "relay_key_rejected" };
    fireEvent.click(c.getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(c.getByRole("alert").textContent).toContain("no longer accepts this key"),
    );
    await waitFor(() =>
      expect(c.getByTestId("push-relay-state").textContent).toBe(
        "Not working: the relay refuses the key",
      ),
    );
  });

  it("Remove asks first, then forgets the relay; the phones stay counted", async () => {
    const s = relayServer();
    s.state.view = {
      state: "ok",
      url: URL_OK,
      key_id: "abcdefghijklmnop",
      error: null,
      last_ok_at: null,
      devices: 2,
    };
    const rig = await open(s);
    const c = await card();
    await waitFor(() => expect(c.getByTestId("push-relay-state").textContent).toBe("Working"));
    fireEvent.click(c.getByRole("button", { name: "Remove" }));
    // the dialog: Cancel leaves it alone
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(rig.calls.some((x) => x.method === "DELETE")).toBe(false);
    fireEvent.click(c.getByRole("button", { name: "Remove" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove relay" }));
    await waitFor(() => expect(c.getByTestId("push-relay-state").textContent).toBe("Off"));
    expect(rig.calls.some((x) => x.method === "DELETE" && x.path === "/api/admin/push-relay")).toBe(
      true,
    );
    expect((await c.findByRole("status")).textContent).toContain("The push relay is removed");
    expect((c.getByLabelText("Relay address") as HTMLInputElement).value).toBe("");
    expect(c.queryByRole("button", { name: "Test" })).toBeNull();
  });

  it("is the administrator's: a manager meets «Admins only» and the server is not asked for the relay", async () => {
    const s = relayServer();
    const rig = await open(s, "manager");
    expect(await screen.findByText("Admins only")).toBeTruthy();
    expect(screen.queryByTestId("push-relay-settings")).toBeNull();
    expect(rig.calls.filter((x) => x.path.startsWith("/api/admin/push-relay"))).toEqual([]);
  });
});
