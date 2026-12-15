import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearPendingAccess } from "../lib/access-request.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { SignInPage } from "../pages/SignInPage.tsx";
import { SyncError } from "../sync/transport.ts";
import { createSignInRig, RIG_INVITE, RIG_LOGIN, RIG_PASSWORD } from "./signin-rig.tsx";
import { createRig } from "./sync-rig.tsx";

/** What the phone shell answers for the scanner (contracts §136.2); the web tests leave `native` off. */
const shell = vi.hoisted(() => ({ native: false, scanText: null as string | null }));

vi.mock("@lkup/mobile", async (importOriginal) => {
  const real = await importOriginal<typeof import("@lkup/mobile")>();
  return {
    ...real,
    canScan: () => shell.native,
    scanQrText: async () => shell.scanText,
  };
});

describe("SignInPage (plan 5.5, 5.8)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("signs in with email and password on the web by default", async () => {
    const rig = await createSignInRig(60);
    render(<rig.App />);
    const login = await screen.findByLabelText("Email or name");
    await waitFor(() => expect(login.hasAttribute("disabled")).toBe(false));
    expect(screen.getByRole("button", { name: "Password" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.change(login, { target: { value: RIG_LOGIN } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: RIG_PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
    expect(await rig.db.meta("active_actor")).toBe(rig.person.actor_id);
    expect(rig.authority.getNode(rig.node.node_id)?.actor_id).toBe(rig.person.actor_id);
  });

  it("says 'Wrong login or password' and, after too many attempts, how long to wait", async () => {
    const rig = await createSignInRig(61, { signInAttempts: 1 });
    render(<rig.App />);
    const login = await screen.findByLabelText("Email or name");
    await waitFor(() => expect(login.hasAttribute("disabled")).toBe(false));
    fireEvent.change(login, { target: { value: RIG_LOGIN } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "nope nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Wrong login or password.");
    expect(getSessionToken()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "Too many attempts. Wait 5 minutes and try again.",
      ),
    );
  });

  it("switches to the invite code and pairs with it", async () => {
    const rig = await createSignInRig(62);
    render(<rig.App />);
    await screen.findByLabelText("Email or name");
    fireEvent.click(screen.getByRole("button", { name: "Invite code" }));
    const code = screen.getByLabelText("Invite code");
    await waitFor(() => expect(code.hasAttribute("disabled")).toBe(false));
    expect(localStorage.getItem("lkup.signin_mode")).toBe("code");
    fireEvent.change(code, { target: { value: RIG_INVITE } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
  });

  it("?code= in the address signs in by itself and lands at home", async () => {
    const rig = await createSignInRig(63);
    render(<rig.App path={`/sign-in?code=${RIG_INVITE}`} />);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
  });

  it("a bad code in the address stays in the field with the reason", async () => {
    const rig = await createSignInRig(64);
    render(<rig.App path="/sign-in?code=ZZZZ-ZZZZ" />);
    expect((await screen.findByRole("alert")).textContent).toContain("not valid");
    expect((screen.getByLabelText("Invite code") as HTMLInputElement).value).toBe("ZZZZ-ZZZZ");
    expect(getSessionToken()).toBeNull();
  });
});

describe("SignInPage: ask for access without an invite (contracts §26)", () => {
  const STORED = "lkup.access_request";

  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    clearPendingAccess();
  });

  async function openAskForm(rig: Awaited<ReturnType<typeof createSignInRig>>) {
    render(<rig.App />);
    const login = await screen.findByLabelText("Email or name");
    await waitFor(() => expect(login.hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Ask for access" }));
    expect(await screen.findByRole("heading", { name: "Ask for access" })).toBeTruthy();
  }

  it("sends the name and note, waits, and lands signed in once the request is approved", async () => {
    const rig = await createSignInRig(70, { accessPollMs: 20 });
    await openAskForm(rig);
    const send = screen.getByRole("button", { name: "Send request" });
    expect(send.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "  Tom Tech " } });
    fireEvent.change(screen.getByLabelText(/^Note for the administrator/), {
      target: { value: "night shift" },
    });
    fireEvent.click(send);

    expect(await screen.findByRole("heading", { name: "Waiting for approval…" })).toBeTruthy();
    const waiting = screen.getByTestId("access-waiting");
    expect(waiting.textContent).toContain("Tom Tech");
    expect(within(waiting).getByRole("status").textContent).toBe("Waiting for approval…");
    const [request] = rig.transport.accessRequests;
    expect(request).toMatchObject({
      name: "Tom Tech",
      note: "night shift",
      status: "pending",
      node: { node_id: rig.node.node_id, public_key: rig.node.keys.publicKeyB64 },
    });
    const stored = JSON.parse(localStorage.getItem(STORED) ?? "null");
    expect(stored).toMatchObject({
      request_id: "req-1",
      poll_token: "poll-1",
      node_id: rig.node.node_id,
      name: "Tom Tech",
    });
    // it keeps asking while nobody decided
    const before = rig.transport.calls;
    await waitFor(() => expect(rig.transport.calls).toBeGreaterThan(before + 1));
    expect(getSessionToken()).toBeNull();

    rig.transport.decideAccess("req-1", "approved");
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
    expect(await rig.db.meta("active_actor")).toBe(rig.person.actor_id);
    expect(localStorage.getItem(STORED)).toBeNull();
    expect(rig.transport.accessRequests[0]?.status).toBe("claimed");
  });

  it("a reload keeps waiting; a rejection ends it with the reason", async () => {
    const rig = await createSignInRig(71, { accessPollMs: 20 });
    const ticket = await rig.transport.requestAccess({
      node: { node_id: rig.node.node_id, public_key: rig.node.keys.publicKeyB64, kind: "browser" },
      name: "Ana",
    });
    localStorage.setItem(
      STORED,
      JSON.stringify({ ...ticket, node_id: rig.node.node_id, name: "Ana" }),
    );
    render(<rig.App />);
    expect(await screen.findByRole("heading", { name: "Waiting for approval…" })).toBeTruthy();
    expect(screen.getByTestId("access-waiting").textContent).toContain("Ana");

    rig.transport.decideAccess(ticket.request_id, "rejected");
    expect((await screen.findByTestId("access-outcome")).textContent).toBe(
      "An administrator declined this request. Ask them for an invite code.",
    );
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(localStorage.getItem(STORED)).toBeNull();
    expect(getSessionToken()).toBeNull();
  });

  it("an expired request says so; another node's stored request is ignored", async () => {
    const rig = await createSignInRig(72, { accessPollMs: 20 });
    localStorage.setItem(
      STORED,
      JSON.stringify({
        request_id: "req-9",
        poll_token: "poll-9",
        expires_at: Date.now() + 1000,
        node_id: "01OTHERNODE000000000000000",
        name: "Old",
      }),
    );
    await openAskForm(rig);
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Tom" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByTestId("access-waiting");
    rig.transport.decideAccess("req-1", "expired");
    expect((await screen.findByTestId("access-outcome")).textContent).toBe(
      "Nobody approved the request in time. Ask again, or use an invite code.",
    );
  });

  it("Cancel withdraws the request on the server, forgets it and goes back to the sign-in forms", async () => {
    const rig = await createSignInRig(73, { accessPollMs: 20 });
    await openAskForm(rig);
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Tom" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByTestId("access-waiting");
    expect(localStorage.getItem(STORED)).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(localStorage.getItem(STORED)).toBeNull();
    expect(screen.queryByTestId("access-outcome")).toBeNull();
    // contracts §32: the server's copy is cancelled, not left to expire
    await waitFor(() => expect(rig.transport.accessRequests[0]?.status).toBe("cancelled"));
    // "Back to sign-in" leaves the form without sending anything
    fireEvent.click(screen.getByRole("button", { name: "Ask for access" }));
    fireEvent.click(await screen.findByRole("button", { name: "Back to sign-in" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(rig.transport.accessRequests).toHaveLength(1);
  });

  it("Cancel while offline still forgets the request here; the server's copy waits to expire", async () => {
    let offline = false;
    const rig = await createSignInRig(75, { accessPollMs: 20, offline: () => offline });
    await openAskForm(rig);
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Tom" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByTestId("access-waiting");
    const cancels: string[] = [];
    const cancelAccess = rig.transport.cancelAccess.bind(rig.transport);
    rig.transport.cancelAccess = (ticket) => {
      cancels.push(ticket.request_id);
      return cancelAccess(ticket);
    };
    offline = true;
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(localStorage.getItem(STORED)).toBeNull();
    // it tried, the network refused, nothing is shown for that
    await waitFor(() => expect(cancels).toEqual(["req-1"]));
    expect(rig.transport.accessRequests[0]?.status).toBe("pending");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("access-outcome")).toBeNull();
  });

  it("a known device is told to sign in another way; the rate limit says how long to wait", async () => {
    let refusal: SyncError | null = new SyncError(403, "node_known");
    const rig = await createSignInRig(74, { accessRefusal: () => refusal });
    await openAskForm(rig);
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Tom" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This device is already registered with this server. Sign in with your password or an invite code.",
    );
    expect(screen.queryByTestId("access-waiting")).toBeNull();
    refusal = new SyncError(429, "too_many_attempts", undefined, {
      error: "too_many_attempts",
      retry_after_s: 600,
    });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "Too many attempts. Wait 10 minutes and try again.",
      ),
    );
    expect(localStorage.getItem(STORED)).toBeNull();
  });
});

describe("SignInPage: Scan the invite QR in the phone app (contracts §136.2)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    shell.native = true;
    shell.scanText = null;
  });
  afterEach(() => {
    shell.native = false;
    clearSessionToken();
  });

  it("hands a scanned invite QR to Connect, which checks the address and comes back with the code", async () => {
    const rig = await createSignInRig(66);
    // an invite code as the macOS app prints it (contracts §2.1), not the rig's token-like one
    shell.scanText = "lkup://connect?url=https%3A%2F%2Fplant.local%3A8420&invite=ABCD-EFGH";
    render(<rig.App />);
    // the rig is no Capacitor shell: switch to the invite form as the phone app opens on it
    await screen.findByLabelText("Email or name");
    fireEvent.click(screen.getByRole("button", { name: "Invite code" }));
    const code = screen.getByLabelText("Invite code");
    await waitFor(() => expect(code.hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByTestId("signin-scan"));
    expect((await screen.findByRole("heading", { name: /^Connect / })).textContent).toBe(
      "Connect https://plant.local:8420 ABCD-EFGH",
    );
  });

  it("a bare https URL is a server sticker: Connect without an invite", async () => {
    const rig = await createSignInRig(67);
    shell.scanText = "https://example.com/not-a-plant";
    render(<rig.App />);
    await screen.findByLabelText("Email or name");
    fireEvent.click(screen.getByRole("button", { name: "Invite code" }));
    const code = screen.getByLabelText("Invite code");
    await waitFor(() => expect(code.hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByTestId("signin-scan"));
    // a bare https URL is a hand-written server sticker: it goes to Connect without an invite
    expect((await screen.findByRole("heading", { name: /^Connect/ })).textContent).toBe(
      "Connect https://example.com -",
    );
  });

  it("the web has no scan button", async () => {
    shell.native = false;
    localStorage.removeItem("lkup.signin_mode");
    const web = await createSignInRig(68);
    render(<web.App />);
    await screen.findByLabelText("Email or name");
    fireEvent.click(screen.getByRole("button", { name: "Invite code" }));
    expect(screen.queryByTestId("signin-scan")).toBeNull();
  });

  it("words a scanner refusal under the code field", async () => {
    const rig = await createSignInRig(69);
    shell.scanText = "not a url at all";
    render(<rig.App />);
    await screen.findByLabelText("Email or name");
    fireEvent.click(screen.getByRole("button", { name: "Invite code" }));
    const code = screen.getByLabelText("Invite code");
    await waitFor(() => expect(code.hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByTestId("signin-scan"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That code is not a LineKeeper Up invite or plant QR.",
    );
  });
});

describe("SignInPage: an invite opened while signed in (contracts §136.3)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("asks first — Keep working goes home, the code is not tried", async () => {
    const rig = await createRig(70);
    const pair = vi.spyOn(rig.transport, "pair");
    render(
      <rig.App path="/sign-in?code=INVITE-1" signIn={<SignInPage />}>
        <h1>Home</h1>
      </rig.App>,
    );
    const notice = await screen.findByTestId("signin-already");
    expect(notice.textContent).toContain("already signed in");
    expect(screen.queryByRole("heading", { name: "Home" })).toBeNull();
    fireEvent.click(screen.getByTestId("signin-keep"));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`);
    expect(pair).not.toHaveBeenCalled();
  });

  it("Sign out from the notice signs out and the same address then uses the code by itself", async () => {
    const rig = await createRig(71);
    render(
      <rig.App path="/sign-in?code=INVITE-1" signIn={<SignInPage />}>
        <h1>Home</h1>
      </rig.App>,
    );
    const notice = await screen.findByTestId("signin-already");
    fireEvent.click(within(notice).getByRole("button", { name: "Sign out" }));
    // signed out, then paired again with the invite from the address: home, with a session
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    await waitFor(() => expect(getSessionToken()).toBe(`tok-${rig.node.node_id}`));
    expect(await rig.db.meta("active_actor")).toBe(rig.person.actor_id);
  });
});
