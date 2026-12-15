// The shell's link opener (plan 5.8): a label link the phone's own camera handed to the app opens
// the machine through the same resolver as the Scan screen, once the app can; what it cannot open
// goes to the Scan screen with the text; a connect link goes to /connect. Over the sync rig, with
// `onAppLink` of `@lkup/mobile` replaced by a hook the test pulls.

import type { AppLink } from "@lkup/mobile";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { NativeConnectGate } from "../shell/NativeConnectGate.tsx";
import { createRig, SITE_1 } from "./sync-rig.tsx";

const links = vi.hoisted(() => ({ listener: null as ((link: AppLink) => void) | null }));

vi.mock("@lkup/mobile", async (importOriginal) => {
  const real = await importOriginal<typeof import("@lkup/mobile")>();
  return {
    ...real,
    onAppLink: (listener: (link: AppLink) => void) => {
      links.listener = listener;
      return () => {
        if (links.listener === listener) links.listener = null;
      };
    },
  };
});

const HERE = "01M3DX0BBPV6TK71Z9D99Q0FPQ";
const ELSEWHERE = "01M3DX0BBPV6TK71Z9D99Q0AAA";
const UNKNOWN = "01J9AAAAAAAAAAAAAAAAAAAAAA";

vi.mock("../lib/health.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/health.ts")>();
  return {
    ...real,
    fetchHealth: async () => ({
      version: "0.9.0",
      schema_v: 1,
      instance_id: HERE,
      epoch: "01M3DX0BG2NSFJ42HEH5F4FQZK",
      fingerprint: "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
      mode: "authority",
    }),
  };
});

function Where() {
  const location = useLocation();
  return (
    <p data-testid="where">
      {location.pathname}
      {location.search}|{JSON.stringify(location.state)}
    </p>
  );
}

function deliver(link: AppLink): void {
  act(() => {
    links.listener?.(link);
  });
}

async function whereIs(): Promise<string> {
  return screen.getByTestId("where").textContent ?? "";
}

describe("NativeConnectGate: label links from the phone's camera", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("opens a machine of this server on its page with from=scan", async () => {
    const rig = await createRig(60);
    const op = await rig.node.localWrite({
      entity: "asset",
      kind: "create",
      payload: { site_id: SITE_1, name: "Press 1", code: "A-0042" },
    });
    await rig.loop.syncNow();
    render(
      <rig.App path="/">
        <NativeConnectGate />
        <Where />
      </rig.App>,
    );
    await waitFor(() => expect(links.listener).not.toBeNull());
    deliver({ kind: "label", url: `https://qr.linekeeper.net/a/${op.entity_id}?s=${HERE}` });
    await waitFor(async () =>
      expect(await whereIs()).toBe(`/assets/${op.entity_id}?from=scan|null`),
    );
  });

  it("sends a label of another server to the Scan screen with the text, for its message", async () => {
    const rig = await createRig(61);
    await rig.loop.syncNow();
    render(
      <rig.App path="/">
        <NativeConnectGate />
        <Where />
      </rig.App>,
    );
    await waitFor(() => expect(links.listener).not.toBeNull());
    const url = `https://qr.linekeeper.net/a/${UNKNOWN}?s=${ELSEWHERE}`;
    deliver({ kind: "label", url });
    await waitFor(async () =>
      expect(await whereIs()).toBe(`/scan|${JSON.stringify({ scanned: url })}`),
    );
  });

  it("sends a label this device has not synced to the Scan screen once the first sync is in", async () => {
    const rig = await createRig(62);
    render(
      <rig.App path="/">
        <NativeConnectGate />
        <Where />
      </rig.App>,
    );
    await waitFor(() => expect(links.listener).not.toBeNull());
    const url = `https://qr.linekeeper.net/a/${UNKNOWN}?s=${HERE}`;
    deliver({ kind: "label", url });
    await waitFor(async () =>
      expect(await whereIs()).toBe(`/scan|${JSON.stringify({ scanned: url })}`),
    );
    expect(rig.loop.state.lastSyncAt).not.toBeNull();
  });

  it("takes a connect link to /connect with the parsed QR", async () => {
    const rig = await createRig(63);
    render(
      <rig.App path="/">
        <NativeConnectGate />
        <Where />
      </rig.App>,
    );
    await waitFor(() => expect(links.listener).not.toBeNull());
    const qr = { url: "https://192.168.1.68:8434", instanceId: HERE, invite: "ABCD-EFGH" };
    deliver({ kind: "connect", qr });
    await waitFor(async () =>
      expect(await whereIs()).toBe(`/connect|${JSON.stringify({ connectQr: qr })}`),
    );
  });
});
