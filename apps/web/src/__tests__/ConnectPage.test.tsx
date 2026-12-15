import { I18nProvider } from "@lingui/react";
import type { CertificateChanged } from "@lkup/mobile";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { authHeaders, clearSessionToken, getSessionToken } from "../lib/session.ts";
import { ConnectPage } from "../pages/ConnectPage.tsx";
import { SignInPage } from "../pages/SignInPage.tsx";
import { createRig, SITE_1 } from "./sync-rig.tsx";

const CA = "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
const OTHER = "sha256:uU0nuZNNPgilLlLX2n2r+sSE7+N6U4DukIj3rOLvzek=";
/** The instance `fetchHealth` answers as below. */
const INSTANCE = "01M3DX0BBPV6TK71Z9D99Q0FPQ";
const OTHER_INSTANCE = "01M3E08H4AFWVQA3HEMXE8YS99";

/** What the phone shell answers, scripted per test; the web tests leave `native` off. */
const shell = vi.hoisted(() => ({
  native: false,
  pinned: null as string | null,
  scanText: null as string | null,
  /** The session token at the moment the pin was cleared: `undefined` until it is. */
  tokenWhenPinCleared: undefined as string | null | undefined,
  changed: null as ((event: CertificateChanged) => void) | null,
}));

vi.mock("@lkup/mobile", async (importOriginal) => {
  const real = await importOriginal<typeof import("@lkup/mobile")>();
  return {
    ...real,
    hasNativeTrust: () => shell.native,
    canScan: () => shell.native,
    scanQrText: async () => shell.scanText,
    getPinned: async () => shell.pinned,
    setPinned: async (fp: string) => {
      shell.pinned = fp;
    },
    clearPinned: async () => {
      const { getSessionToken: token } = await import("../lib/session.ts");
      shell.tokenWhenPinCleared = token();
      shell.pinned = null;
    },
    getPendingPrompt: async () => null,
    onTrustPrompt: () => () => {},
    onCertificateChanged: (listener: (event: CertificateChanged) => void) => {
      shell.changed = listener;
      return () => {
        shell.changed = null;
      };
    },
  };
});

vi.mock("../lib/health.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/health.ts")>();
  return {
    ...real,
    fetchHealth: async () => ({
      version: "0.4.0",
      schema_v: 1,
      instance_id: INSTANCE,
      epoch: "01M3DX0BG2NSFJ42HEH5F4FQZK",
      fingerprint: CA,
      mode: "authority",
    }),
  };
});

/** Stands in for `/sign-in`: shows the query string the connect screen arrived with. */
function SignInProbe() {
  const location = useLocation();
  return <h1 data-testid="signin">Sign-in {location.search}</h1>;
}

function renderConnect(state?: unknown) {
  return render(
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={[{ pathname: "/connect", state }]}>
        <Routes>
          <Route path="/connect" element={<ConnectPage />} />
          <Route path="/sign-in" element={<SignInProbe />} />
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe("ConnectPage on the web", () => {
  beforeEach(async () => {
    shell.native = false;
    await activateLocale("en");
  });

  it("says the server is this site and links to the probe", () => {
    renderConnect();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Connect");
    expect(screen.getByText("This site is the server")).toBeTruthy();
    expect(screen.getByText(window.location.origin)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Run the connection check" }).getAttribute("href"),
    ).toBe("/probe");
    // No address form outside the phone app.
    expect(screen.queryByLabelText("Server address")).toBeNull();
  });

  it("leads someone signed out on to sign-in, with the invite of the link when it has one", () => {
    const { unmount } = renderConnect();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in");
    unmount();
    render(
      <I18nProvider i18n={i18n}>
        <MemoryRouter
          initialEntries={[
            `/connect?url=${encodeURIComponent("https://plant.local:8420")}&fp=${encodeURIComponent(CA)}&invite=abcd-efgh`,
          ]}
        >
          <Routes>
            <Route path="/connect" element={<ConnectPage />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );
    expect(
      screen
        .getByRole("link", { name: "Sign in with the invite from the QR" })
        .getAttribute("href"),
    ).toBe("/sign-in?code=ABCD-EFGH");
  });
});

describe("ConnectPage in the phone app with the invite QR (contracts §19)", () => {
  beforeEach(async () => {
    shell.native = true;
    shell.pinned = null;
    shell.scanText = null;
    localStorage.clear();
    await activateLocale("en");
  });

  it("scans the invite QR, connects, and goes on to /sign-in?code= by itself", async () => {
    shell.scanText = `lkup://connect?url=${encodeURIComponent("https://plant.local:8420")}&fp=${encodeURIComponent(CA)}&id=01M3DX0BBPV6TK71Z9D99Q0FPQ&invite=abcd-efgh`;
    renderConnect();
    fireEvent.click(await screen.findByRole("button", { name: "Scan plant QR" }));
    expect((await screen.findByTestId("signin")).textContent).toBe("Sign-in ?code=ABCD-EFGH");
    expect(localStorage.getItem("lkup.server_base")).toBe("https://plant.local:8420");
  });

  it("a lkup://connect link the phone camera opened replaces a stale address and signs in", async () => {
    localStorage.setItem("lkup.server_base", "https://192.168.1.50:8420");
    renderConnect({
      connectQr: { url: "https://192.168.1.68:8434", fingerprint: CA, invite: "ABCD-EFGH" },
    });
    expect((await screen.findByTestId("signin")).textContent).toBe("Sign-in ?code=ABCD-EFGH");
    expect(localStorage.getItem("lkup.server_base")).toBe("https://192.168.1.68:8434");
  });

  it("a plain plant QR connects and waits: the Sign in link has no code", async () => {
    shell.scanText = `lkup://connect?url=${encodeURIComponent("https://plant.local:8420")}&fp=${encodeURIComponent(CA)}`;
    renderConnect();
    fireEvent.click(await screen.findByRole("button", { name: "Scan plant QR" }));
    const link = await screen.findByRole("link", { name: "Sign in" });
    expect(link.getAttribute("href")).toBe("/sign-in");
    expect(screen.queryByTestId("signin")).toBeNull();
  });

  it("stays on the warning when the pinned fingerprint differs; the link still carries the invite", async () => {
    shell.pinned = OTHER;
    shell.scanText = `lkup://connect?url=${encodeURIComponent("https://plant.local:8420")}&invite=ABCD-EFGH`;
    renderConnect();
    fireEvent.click(await screen.findByRole("button", { name: "Scan plant QR" }));
    const link = await screen.findByRole("link", { name: "Sign in with the invite from the QR" });
    expect(link.getAttribute("href")).toBe("/sign-in?code=ABCD-EFGH");
    await waitFor(() =>
      expect(screen.getByText(/The pinned fingerprint differs from what the server reports/)),
    );
    expect(screen.queryByTestId("signin")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Connect");
  });
});

describe("ConnectPage in the phone app: the server the QR names", () => {
  beforeEach(async () => {
    shell.native = true;
    shell.pinned = CA;
    shell.scanText = null;
    localStorage.clear();
    await activateLocale("en");
  });

  it("warns and does not sign in by itself when the address answers as another instance", async () => {
    shell.scanText = `lkup://connect?url=${encodeURIComponent("https://plant.local:8420")}&fp=${encodeURIComponent(CA)}&id=${OTHER_INSTANCE}&invite=ABCD-EFGH`;
    renderConnect();
    fireEvent.click(await screen.findByRole("button", { name: "Scan plant QR" }));
    const warning = await screen.findByTestId("instance-mismatch");
    expect(warning.textContent).toBe(
      `This is not the server the QR was made for: the QR names instance ${OTHER_INSTANCE}, the server answers as ${INSTANCE}. Do not sign in before someone explains why.`,
    );
    // The person reads the warning first: the link is there, the automatic sign-in is not.
    expect(
      screen
        .getByRole("link", { name: "Sign in with the invite from the QR" })
        .getAttribute("href"),
    ).toBe("/sign-in?code=ABCD-EFGH");
    expect(screen.queryByTestId("signin")).toBeNull();
  });

  it("says nothing when the instance matches the QR", async () => {
    shell.scanText = `lkup://connect?url=${encodeURIComponent("https://plant.local:8420")}&fp=${encodeURIComponent(CA)}&id=${INSTANCE}`;
    renderConnect();
    fireEvent.click(await screen.findByRole("button", { name: "Scan plant QR" }));
    await screen.findByRole("link", { name: "Sign in" });
    expect(screen.queryByTestId("instance-mismatch")).toBeNull();
  });

  it("a typed address drops what the QR expected of its own address", async () => {
    shell.scanText = `lkup://connect?url=${encodeURIComponent("https://plant.local:8420")}&id=${OTHER_INSTANCE}&invite=ABCD-EFGH`;
    renderConnect();
    fireEvent.click(await screen.findByRole("button", { name: "Scan plant QR" }));
    await screen.findByTestId("instance-mismatch");
    fireEvent.change(screen.getByLabelText("Server address"), {
      target: { value: "https://192.168.1.68:8434" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(screen.queryByTestId("instance-mismatch")).toBeNull());
    expect((await screen.findByRole("link", { name: "Sign in" })).getAttribute("href")).toBe(
      "/sign-in",
    );
    expect(screen.queryByText(/from the QR/)).toBeNull();
  });
});

describe("ConnectPage in the phone app: forgetting the server leaves the session behind", () => {
  const NOTICE =
    "This device forgot the server it was signed in to, so it signed out. Sign in to the server you trust now; changes waiting on this device are kept.";

  beforeEach(async () => {
    shell.native = true;
    shell.pinned = CA;
    shell.scanText = null;
    shell.tokenWhenPinCleared = undefined;
    localStorage.clear();
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    localStorage.clear();
  });

  /** A signed-in phone with one change the old server never received. */
  async function signedInWithQueue(seed: number) {
    const rig = await createRig(seed);
    rig.flags.offline = true;
    const op = await rig.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "written before the certificate changed", status: "open", site_id: SITE_1 },
    });
    localStorage.setItem("lkup.server_base", "https://192.168.1.50:8434");
    return { rig, op };
  }

  it("Forget the old certificate drops the token before the pin, keeps the queue, and /sign-in says why", async () => {
    const { rig, op } = await signedInWithQueue(3410);
    expect(getSessionToken()).not.toBeNull();
    render(
      <rig.App path="/connect" signIn={<SignInPage />}>
        <ConnectPage />
      </rig.App>,
    );
    await screen.findByRole("button", { name: "Connect" });
    await waitFor(() => expect(shell.changed).not.toBeNull());
    act(() => {
      shell.changed?.({ host: "192.168.1.50", port: 8434, fingerprints: [OTHER], pinned: CA });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Forget the old certificate" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, forget the old certificate" }));

    await waitFor(() => expect(shell.tokenWhenPinCleared).toBeNull());
    expect(getSessionToken()).toBeNull();
    expect(authHeaders().Authorization).toBeUndefined();
    expect(localStorage.getItem("lkup.forgotten_notice")).toBe("server_forgotten");
    // Nothing was wiped: the change waits for the sign-in on the server trusted next.
    const pending = (await rig.db.outbox()).filter((r) => r.status === "pending");
    expect(pending.map((r) => r.op_id)).toEqual([op.op_id]);

    fireEvent.click(await screen.findByRole("link", { name: "Sign in" }));
    expect((await screen.findByTestId("forgotten-notice")).textContent).toBe(NOTICE);
  });

  it("Forget this server drops the token too, with the pin and the address", async () => {
    const { rig } = await signedInWithQueue(3411);
    shell.scanText = `lkup://connect?url=${encodeURIComponent("https://192.168.1.50:8434")}&fp=${encodeURIComponent(CA)}&id=${INSTANCE}`;
    render(
      <rig.App path="/connect">
        <ConnectPage />
      </rig.App>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Scan plant QR" }));
    fireEvent.click(await screen.findByRole("button", { name: "Forget this server" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, forget this server" }));

    await waitFor(() => expect(shell.tokenWhenPinCleared).toBeNull());
    expect(getSessionToken()).toBeNull();
    expect(shell.pinned).toBeNull();
    expect(localStorage.getItem("lkup.server_base")).toBeNull();
    expect(localStorage.getItem("lkup.forgotten_notice")).toBe("server_forgotten");
    expect((await rig.db.outbox()).filter((r) => r.status === "pending")).toHaveLength(1);
  });

  it("a phone that never signed in forgets the server without a notice", async () => {
    const { rig } = await signedInWithQueue(3412);
    clearSessionToken();
    shell.scanText = `lkup://connect?url=${encodeURIComponent("https://192.168.1.50:8434")}&fp=${encodeURIComponent(CA)}`;
    render(
      <rig.App path="/connect">
        <ConnectPage />
      </rig.App>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Scan plant QR" }));
    fireEvent.click(await screen.findByRole("button", { name: "Forget this server" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, forget this server" }));
    await waitFor(() => expect(shell.pinned).toBeNull());
    expect(localStorage.getItem("lkup.forgotten_notice")).toBeNull();
  });
});
