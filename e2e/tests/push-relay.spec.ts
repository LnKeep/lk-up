// The push relay in Settings and the channel line (contracts §179, part 7c), against the real server,
// in the smoke project with people of its own: an administrator Ada (a desktop browser), a manager
// Mia and a technician Tom (a phone-sized browser profile). The relay is a fake the spec starts on
// 127.0.0.1 (an `http://` address is allowed to a loopback host only): it answers `GET /health`
// to anyone, `GET /v1/check` to the one key it knows.
//
// 1. Tom's My notifications says «Internet push: not set up»; Mia's, a manager's, adds «Push relay:
//    not set», Tom's (a technician's) has no such line.
// 2. Ada opens Settings → Notifications, the card «Push relay» is Off. A key of another shape and a
//    http:// address are refused in words before the server is asked; a well-formed key the relay
//    does not know is refused by the relay («The relay refused this key»); nothing is kept.
// 3. Ada pastes the fake's address and the key and saves: Working, the key id, 0 phones — and the
//    key nowhere on the page, in the server's answer or in the audit row. Test: the relay answered
//    and the key is accepted, it can push to iPhone and Android; the fake heard `/health` with no
//    key and `/v1/check` with it.
// 4. Tom's page, without a reload, reads «not registered» (the relay works, his browser has no
//    token); the spec registers a fake push device for him through the API; his page reads
//    «registered on this device» and Ada's Test shows «1 phone registered». Mia reads «Push relay: set».
// 5. Ada presses Remove and confirms: Off, the phone is still counted; Tom's page reverts to «not set
//    up»; the audit holds `push_relay_set` (host, key id) and `push_relay_cleared`.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import {
  adminCall,
  browserFor,
  createPerson,
  PHONE,
  sessionToken,
  usePilot,
} from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("PRL", SMOKE_URL, SMOKE_ADMIN_FILE);

const KID = "abcdefghijklmnop";
const RELAY_KEY = `lkrelay_${KID}.${"A".repeat(43)}`;
/** Well-formed, and not the fake's: the relay answers it 401. */
const UNKNOWN_KEY = `lkrelay_qrstuvwxyz234567.${"B".repeat(43)}`;
const FAKE_IOS_TOKEN = "ab".repeat(32);

interface RelayHit {
  path: string;
  authorization: string | null;
}

/** A relay that knows one key: `/health` for anyone, `/v1/check` with the key, the rest refused. */
async function startFakeRelay() {
  const hits: RelayHit[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://relay.test").pathname;
    hits.push({ path, authorization: req.headers.authorization ?? null });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path === "/health") return send(200, { ok: true, platforms: ["ios", "android"] });
    if (req.headers.authorization !== `Bearer ${RELAY_KEY}`) {
      return send(401, { error: "unauthorized" });
    }
    if (path === "/v1/check") return send(200, { kid: KID, platforms: ["ios", "android"] });
    return send(path === "/v1/push" ? 200 : 404, path === "/v1/push" ? { result: "ok" } : {});
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    hits,
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("an administrator connects a push relay in Settings → Notifications; My notifications reads «Internet push» from not set up to registered and back", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const tag = p.tag;
  const relay = await startFakeRelay();
  const adaId = await createPerson(p, `Ada ${tag}`, "admin");
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const ada = await browserFor(browser, p, adaId);
  const mia = await browserFor(browser, p, miaId);
  const tom = await browserFor(browser, p, tomId, PHONE);
  let tomToken: string | null = null;
  try {
    // 1. Not set up: Tom's line; Mia (a manager) also reads the relay's state, Tom (a technician) does not.
    await tom.page.goto("/settings/my-notifications");
    const tomSection = tom.page.getByTestId("notify-channel-section");
    const tomPush = tomSection.getByTestId("notify-push");
    await expect(tomPush).toHaveText("Internet push: not set up", { timeout: 30_000 });
    await expect(tomPush).toHaveAttribute("data-state", "off");
    await expect(tomSection.getByTestId("push-relay-line")).toHaveCount(0);
    await mia.page.goto("/settings/my-notifications");
    const miaLine = mia.page.getByTestId("push-relay-line");
    await expect(miaLine).toHaveText("Push relay: not set", { timeout: 30_000 });
    await expect(miaLine.getByRole("link")).toHaveCount(0); // the page is the administrator's

    // 2. Ada's card: off; slips are named in words, a key the relay does not know is refused.
    await ada.page.goto("/settings/notifications");
    const card = ada.page.getByTestId("push-relay-settings");
    await expect(card.getByRole("heading", { name: "Push relay" })).toBeVisible({
      timeout: 30_000,
    });
    await expect(card.getByTestId("push-relay-state")).toHaveText("Off");
    await expect(card).toContainText("The relay holds the Apple and Google keys");
    const address = card.getByLabel("Relay address");
    const keyBox = card.getByLabel("Relay key", { exact: true });
    const save = card.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeDisabled();
    await address.fill("http://push.example.com");
    await address.blur();
    await keyBox.fill("123456789:AAEnot-a-relay-key");
    await keyBox.blur();
    await expect(card.getByText("The address must start with https://")).toBeVisible();
    await expect(card.getByText("The key looks like lkrelay_…, copied whole.")).toBeVisible();
    await expect(save).toBeDisabled();
    await address.fill(relay.url);
    await keyBox.fill(UNKNOWN_KEY);
    await save.click();
    await expect(card.getByRole("alert")).toContainText("The relay refused this key.");
    await expect(card.getByTestId("push-relay-state")).toHaveText("Off");
    await expect(card.getByRole("button", { name: "Test", exact: true })).toHaveCount(0);

    // 3. The right key: Working, its id, no phones; the key is nowhere.
    await keyBox.fill(RELAY_KEY);
    await save.click();
    await expect(card.getByTestId("push-relay-state")).toHaveText("Working", { timeout: 30_000 });
    await expect(card.getByTestId("push-relay-url")).toHaveText(relay.url);
    await expect(card.getByTestId("push-relay-key-id")).toHaveText(KID);
    await expect(card.getByTestId("push-relay-phones")).toHaveText("0 phones registered");
    await expect(card.getByRole("status")).toContainText("The relay accepted the key.");
    await expect(card.getByLabel("Replace the relay key")).toHaveValue("");
    expect(await ada.page.content(), "the key is not in the page").not.toContain(RELAY_KEY);
    const adaToken = await sessionToken(ada.page);
    const view = await ada.page.request.get("/api/admin/push-relay", {
      headers: { Authorization: `Bearer ${adaToken}` },
    });
    expect(view.status(), "GET /api/admin/push-relay").toBe(200);
    const viewText = await view.text();
    expect(viewText).not.toContain(RELAY_KEY);
    expect(JSON.parse(viewText)).toMatchObject({ state: "ok", url: relay.url, key_id: KID });

    // Test: the relay answers, the key is accepted
    relay.hits.length = 0;
    await card.getByRole("button", { name: "Test", exact: true }).click();
    await expect(card.getByRole("status")).toHaveText(
      "The relay answered and the key is accepted. It can push to: iPhone, Android.",
      { timeout: 30_000 },
    );
    expect(relay.hits.find((h) => h.path === "/health")?.authorization, "/health has no key").toBe(
      null,
    );
    expect(relay.hits.find((h) => h.path === "/v1/check")?.authorization).toBe(
      `Bearer ${RELAY_KEY}`,
    );

    // 4. Tom's page follows without a reload: the relay works, his browser holds no token.
    await expect(tomPush).toHaveText("Internet push: this device is not registered", {
      timeout: 30_000,
    });
    await expect(tomPush).toHaveAttribute("data-state", "unregistered");
    await expect(miaLine).toHaveText("Push relay: set", { timeout: 30_000 });
    // the spec registers a fake push device for his session, as the iPhone app will
    tomToken = await sessionToken(tom.page);
    await p.stand.expect("POST", "/api/session/push-device", {
      token: tomToken ?? "",
      body: { platform: "ios", token: FAKE_IOS_TOKEN },
    });
    await expect(tomPush).toHaveText("Internet push: registered on this device", {
      timeout: 30_000,
    });
    await expect(tomPush).toHaveAttribute("data-state", "registered");
    // the browser line is the browser's own, whatever the relay holds
    await expect(tomSection.getByTestId("notify-channel")).toHaveText(
      "In this browser while it is open",
    );
    const mine = await tom.page.request.get("/api/session/notifications", {
      headers: { Authorization: `Bearer ${tomToken}` },
    });
    const mineText = await mine.text();
    expect(mineText).not.toContain(FAKE_IOS_TOKEN);
    expect(mineText).not.toContain(RELAY_KEY);
    expect(JSON.parse(mineText)).toMatchObject({
      push: { relay: "on", device: { platform: "ios" } },
    });
    // Ada's Test reloads the card: one phone is registered
    await card.getByRole("button", { name: "Test", exact: true }).click();
    await expect(card.getByTestId("push-relay-phones")).toHaveText("1 phone registered", {
      timeout: 30_000,
    });

    // 5. Remove: Off, the phone is still counted by the server, Tom's line reverts.
    await card.getByRole("button", { name: "Remove", exact: true }).click();
    await ada.page.getByRole("button", { name: "Remove relay", exact: true }).click();
    await expect(card.getByTestId("push-relay-state")).toHaveText("Off", { timeout: 30_000 });
    await expect(card.getByRole("status")).toContainText("The push relay is removed.");
    await expect(card.getByRole("button", { name: "Test", exact: true })).toHaveCount(0);
    await expect(tomPush).toHaveText("Internet push: not set up", { timeout: 30_000 });
    await expect(tomPush).toHaveAttribute("data-state", "off");
    await expect(miaLine).toHaveText("Push relay: not set", { timeout: 30_000 });

    // the audit names the host and the key id of the set, and the removal; never the key
    const audit = await adminCall<{
      events: Array<{ what: string; who: string | null; detail: Record<string, unknown> | null }>;
    }>(p, "GET", "/api/admin/audit?limit=1000");
    const mineAudit = audit.events.filter(
      (e) => (e.what === "push_relay_set" || e.what === "push_relay_cleared") && e.who === adaId,
    );
    expect(mineAudit.map((e) => [e.what, e.detail])).toEqual(
      expect.arrayContaining([
        ["push_relay_set", { host: relay.host, key_id: KID }],
        ["push_relay_cleared", null],
      ]),
    );
    expect(JSON.stringify(audit)).not.toContain(RELAY_KEY);
  } finally {
    // leave the smoke server as it was: no relay, no registration
    await adminCall(p, "DELETE", "/api/admin/push-relay").catch(() => undefined);
    if (tomToken) {
      await p.stand
        .call("DELETE", "/api/session/push-device", { token: tomToken })
        .catch(() => undefined);
    }
    await ada.context.close();
    await mia.context.close();
    await tom.context.close();
    await relay.close();
  }
});
