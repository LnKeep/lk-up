// Contracts §128.3: the five calls that open a session — the invite (`/api/pair`), the password,
// the factor step, the set-up step and the provider's finish — each carry `node_proof`, the device's
// signature over the server's instance id (`transport.instanceId()`, "in-process" on the rig), its
// node id and the (corrected) clock, made by the node's own key. The server asks
// for it only when a sign-in would hand the device to another person; the web always sends it.
// Over the sign-in rig; the transport's methods are spied on to read what the provider handed them.

import { nodeProofMessage, verifyBytes } from "@lkup/sync";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SSO_FLOW_KEY, tabBinding } from "../lib/sso.ts";
import type { InProcessSecondFactor } from "../sync/in-process.ts";
import type { NodeProof } from "../sync/transport.ts";
import { createSignInRig, RIG_INVITE, RIG_LOGIN, RIG_PASSWORD } from "./signin-rig.tsx";

const TICKET = "TICKET-0123456789";
const SECRET = "tab-secret-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

type Rig = Awaited<ReturnType<typeof createSignInRig>>;

/** Whether `proof` is the rig's node's signature over its id and `proof.at`. */
async function verifies(rig: Rig, proof: NodeProof | undefined): Promise<boolean> {
  if (!proof) return false;
  return verifyBytes(
    rig.node.keys.publicKey,
    nodeProofMessage("in-process", rig.node.node_id, proof.at),
    proof.sig,
  );
}

function factor(over: Partial<InProcessSecondFactor> = {}): InProcessSecondFactor {
  return {
    step: "second_factor",
    code: "123456",
    recoveryCodes: ["RRRR-RRRR-RRRR"],
    setup: {
      secret: TOTP_SECRET,
      otpauth_uri: "otpauth://totp/x",
      code: "654321",
      recovery_codes: ["AAAA-BBBB-CC00"],
    },
    ...over,
  };
}

async function passwordStep(rig: Rig): Promise<void> {
  render(<rig.App />);
  const login = await screen.findByLabelText("Email or name");
  await waitFor(() => expect(login.hasAttribute("disabled")).toBe(false));
  fireEvent.change(login, { target: { value: RIG_LOGIN } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: RIG_PASSWORD } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByTestId("sf-step", {}, { timeout: 5000 });
}

describe("every call that opens a session carries the node's proof (contracts §128.3)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    localStorage.clear();
    sessionStorage.clear();
  });
  afterEach(() => {
    clearSessionToken();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("the invite: /api/pair", async () => {
    const rig = await createSignInRig(710);
    const pair = vi.spyOn(rig.transport, "pair");
    render(<rig.App path={`/sign-in?code=${RIG_INVITE}`} />);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(pair).toHaveBeenCalledTimes(1);
    expect(await verifies(rig, pair.mock.calls[0]?.[0].node_proof)).toBe(true);
  });

  it("the password step, and the factor step after it", async () => {
    const rig = await createSignInRig(711, { secondFactor: factor() });
    const password = vi.spyOn(rig.transport, "signInWithPassword");
    const second = vi.spyOn(rig.transport, "signInFactor");
    await passwordStep(rig);
    expect(await verifies(rig, password.mock.calls[0]?.[0].node_proof)).toBe(true);
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("sf-verify"));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(second).toHaveBeenCalledTimes(1);
    expect(await verifies(rig, second.mock.calls[0]?.[0].node_proof)).toBe(true);
  });

  it("the set-up step: /api/sign-in/enroll/confirm", async () => {
    const rig = await createSignInRig(712, { secondFactor: factor({ step: "enroll" }) });
    const confirm = vi.spyOn(rig.transport, "signInEnrollConfirm");
    await passwordStep(rig);
    await screen.findByTestId("sf-qr", {}, { timeout: 5000 });
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "654321" } });
    fireEvent.click(screen.getByTestId("sf-confirm"));
    await screen.findByTestId("sf-codes");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await verifies(rig, confirm.mock.calls[0]?.[0].node_proof)).toBe(true);
  });

  it("the provider's finish: /api/sso/finish", async () => {
    const rig = await createSignInRig(713, { sso: { ticket: TICKET } });
    await rig.transport.ssoStart({
      node: { node_id: rig.node.node_id, public_key: rig.node.keys.publicKeyB64, kind: "browser" },
      tab_binding: await tabBinding(SECRET),
      client: "web",
    });
    const finish = vi.spyOn(rig.transport, "ssoFinish");
    sessionStorage.setItem(
      SSO_FLOW_KEY,
      JSON.stringify({
        flow_id: "flow-1",
        tab_secret: SECRET,
        purpose: "sign_in",
        return_to: "/",
        name: "Acme ID",
      }),
    );
    window.history.replaceState(null, "", `/sign-in/sso#ticket=${TICKET}`);
    render(<rig.App path="/sign-in/sso" />);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeTruthy();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(await verifies(rig, finish.mock.calls[0]?.[0].node_proof)).toBe(true);
  });
});
