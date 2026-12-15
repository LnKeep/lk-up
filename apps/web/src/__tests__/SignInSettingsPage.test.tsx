// Settings → Sign-in (contracts §120.13, §120.3, §120.9, §120.11): administrators only; the page
// reads `GET /api/admin/sso` and says «Sign-in settings need the server.» offline; the provider
// form with the secret never shown (only its hint), Save sending what the box holds; the words of
// every refusal of the provider's checks; Test's result; Turn on / off; Require and Delete with
// their confirms; the certificate warning; the linked people with Unlink. The server is emulated
// by a scripted `fetch`; nothing leaves the test.

import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { AdminSso, SsoIdentityInfo, SsoProviderView } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SettingsPage } from "../pages/SettingsPage.tsx";
import { SignInSettingsPage } from "../pages/settings/SignInSettingsPage.tsx";
import { createAdminRig, type FakeCall, type FakeReply, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const T0 = Date.UTC(2026, 9, 4, 15, 0, 0);
const SECRET = "s3cr3t-value-VERY-LONG-0123456789abcdef-wxyz";

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

function provider(over: Partial<SsoProviderView> = {}): SsoProviderView {
  return {
    id: "PRV1",
    kind: "oidc",
    name: "Acme ID",
    issuer: "https://login.acme.example/realms/plant",
    client_id: "lkup-client",
    ca_pem: null,
    redirect_base: "https://plant.acme.example",
    prompt: null,
    allowed_domains: ["acme.example"],
    link_by_email: true,
    auto_create: false,
    auto_create_site_id: null,
    session_days: 30,
    app_enabled: false,
    enabled: false,
    required: false,
    last_test_at: null,
    last_test_error: null,
    secret_hint: SECRET.slice(-4),
    redirect_uri: "https://plant.acme.example/api/sso/callback",
    app_redirect_uri: "https://qr.linekeeper.net/sso/callback",
    redirect_base_in_certificate: true,
    ...over,
  };
}

function identity(over: Partial<SsoIdentityInfo> & Pick<SsoIdentityInfo, "id">): SsoIdentityInfo {
  return {
    person_id: "P1",
    person_name: "Tom Tech",
    email: "tom@acme.example",
    name: "Tom",
    linked_by: "email",
    linked_at: T0 - 86_400_000,
    last_sign_in_at: T0 - 3_600_000,
    ...over,
  };
}

/** The server's admin routes over a mutable state; `refuse` makes one call answer something else. */
function ssoServer(initial: Partial<AdminSso> = {}) {
  const state: AdminSso = {
    provider: null,
    identities: [],
    default_redirect_base: "https://default.acme.example",
    admin_has_password: true,
    ...initial,
  };
  const refuse: Array<(c: FakeCall) => FakeReply> = [];
  const handler = (c: FakeCall): FakeReply => {
    for (const r of refuse) {
      const answer = r(c);
      if (answer) return answer;
    }
    if (c.path === "/api/admin/sso" && c.method === "GET") return { status: 200, body: state };
    if (c.path === "/api/admin/sso/provider" && c.method === "PUT") {
      const b = c.body as Record<string, unknown>;
      const prev = state.provider;
      const next = { ...(prev ?? provider()), ...b } as SsoProviderView & Record<string, unknown>;
      delete (next as Record<string, unknown>).client_secret;
      if (typeof b.client_secret === "string") next.secret_hint = b.client_secret.slice(-4);
      if (typeof b.redirect_base === "string") {
        next.redirect_base = new URL(b.redirect_base).origin;
        next.redirect_uri = `${next.redirect_base}/api/sso/callback`;
      }
      state.provider = next;
      return { status: prev ? 200 : 201, body: { provider: next } };
    }
    if (c.path === "/api/admin/sso/provider" && c.method === "DELETE") {
      state.provider = null;
      state.identities = [];
      return { status: 204 };
    }
    if (c.path.startsWith("/api/admin/sso/identities/") && c.method === "DELETE") {
      const id = c.path.split("/").pop();
      state.identities = state.identities.filter((i) => i.id !== id);
      return { status: 204 };
    }
    return undefined;
  };
  return { state, refuse, handler };
}

type Rig = Awaited<ReturnType<typeof createAdminRig>>;

function page(rig: Rig): void {
  render(
    <rig.App
      path="/settings/sign-in"
      routes={<Route path="/settings/sign-in" element={<SignInSettingsPage />} />}
    />,
  );
}

async function open(server: ReturnType<typeof ssoServer>, seed: number) {
  const rig = await createAdminRig(seed, { api: server.handler });
  page(rig);
  await screen.findByTestId("sso-settings");
  return rig;
}

const input = (id: string) => screen.getByTestId(id) as HTMLInputElement;
const putBodies = (rig: Rig) =>
  rig.calls.filter((c) => c.method === "PUT").map((c) => c.body as Record<string, unknown>);

describe("Settings → Sign-in (contracts §120.13)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setOnline(true);
  });
  afterEach(() => {
    cleanup();
    clearSessionToken();
    vi.unstubAllGlobals();
    setOnline(true);
  });

  it("is for admins only: a manager sees the empty state and no call is made", async () => {
    const rig = await createAdminRig(7101, { role: "manager", sites: [SITE_1] });
    page(rig);
    expect(await screen.findByText("Admins only")).toBeTruthy();
    expect(screen.queryByTestId("sso-settings")).toBeNull();
    expect(rig.calls).toEqual([]);
  });

  it("offline says the settings need the server and asks for nothing", async () => {
    const server = ssoServer();
    const rig = await createAdminRig(7102, { api: server.handler });
    setOnline(false);
    page(rig);
    expect((await screen.findByTestId("sso-offline")).textContent).toBe(
      "Sign-in settings need the server.",
    );
    expect(screen.queryByTestId("sso-settings")).toBeNull();
    expect(rig.calls).toEqual([]);
  });

  it("the Settings index has the Sign-in card after API", async () => {
    const rig = await createAdminRig(7103);
    render(
      <rig.App path="/settings" routes={<Route path="/settings" element={<SettingsPage />} />} />,
    );
    const nav = await screen.findByRole("navigation", { name: "Administration" });
    const links = within(nav).getAllByRole("link");
    const api = links.findIndex((l) => l.getAttribute("href") === "/settings/api");
    const signIn = within(nav).getByRole("link", { name: /^Sign-in/ });
    expect(signIn.getAttribute("href")).toBe("/settings/sign-in");
    expect(signIn.textContent).toContain("Single sign-on with your company accounts.");
    expect(links.indexOf(signIn)).toBe(api + 1);
  });

  it("with no provider the form is empty, the address defaults to the server's, and there is no Test or Turn on", async () => {
    await open(ssoServer(), 7104);
    expect(screen.getByTestId("sso-state").textContent).toBe("Off");
    expect(input("sso-name").value).toBe("");
    expect(input("sso-redirect-base").value).toBe("https://default.acme.example");
    expect(input("sso-redirect-uri").value).toBe("https://default.acme.example/api/sso/callback");
    expect(input("sso-link-email").checked).toBe(true);
    expect(input("sso-auto-create").checked).toBe(false);
    expect((screen.getByTestId("sso-session-days") as HTMLSelectElement).value).toBe("30");
    expect(screen.queryByTestId("sso-test")).toBeNull();
    expect(screen.queryByTestId("sso-enable")).toBeNull();
    expect(screen.queryByTestId("sso-delete")).toBeNull();
    expect(screen.queryByTestId("sso-identities")).toBeNull();
    // the iPhone app's switch belongs to the native pass
    expect(screen.queryByTestId("sso-app")).toBeNull();
    expect(screen.queryByTestId("sso-app-redirect-uri")).toBeNull();
  });

  it("shows the saved provider; the secret is never in the page, only its last four characters", async () => {
    const server = ssoServer({ provider: provider() });
    await open(server, 7105);
    expect(input("sso-name").value).toBe("Acme ID");
    expect(input("sso-issuer").value).toBe("https://login.acme.example/realms/plant");
    expect(input("sso-client-id").value).toBe("lkup-client");
    expect(input("sso-domains").value).toBe("acme.example");
    expect(input("sso-client-secret").value).toBe("");
    expect(input("sso-client-secret").type).toBe("password");
    expect(screen.getByText(`Saved (…${SECRET.slice(-4)}). Leave empty to keep it.`)).toBeTruthy();
    expect(document.body.textContent).not.toContain(SECRET);
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(input("sso-redirect-uri").readOnly).toBe(true);
    expect(input("sso-redirect-uri").value).toBe("https://plant.acme.example/api/sso/callback");
  });

  it("Save sends the form; an empty secret box leaves the secret out, a typed one is sent once and not shown again", async () => {
    const server = ssoServer({ provider: provider() });
    const rig = await open(server, 7106);
    fireEvent.change(input("sso-name"), { target: { value: "  Acme SSO " } });
    fireEvent.change(input("sso-domains"), {
      target: { value: "Acme.example, b.example  c.example" },
    });
    fireEvent.click(screen.getByTestId("sso-save"));
    await waitFor(() => expect(putBodies(rig)).toHaveLength(1));
    const first = putBodies(rig)[0] as Record<string, unknown>;
    expect(first.name).toBe("Acme SSO");
    expect(first.allowed_domains).toEqual(["Acme.example", "b.example", "c.example"]);
    expect("client_secret" in first).toBe(false);
    // neither Turn on nor Require ride along with a Save
    expect("enabled" in first).toBe(false);
    expect("required" in first).toBe(false);
    expect(await screen.findByText("Saved.")).toBeTruthy();

    fireEvent.change(input("sso-client-secret"), { target: { value: SECRET } });
    fireEvent.click(screen.getByTestId("sso-save"));
    await waitFor(() => expect(putBodies(rig)).toHaveLength(2));
    expect((putBodies(rig)[1] as Record<string, unknown>).client_secret).toBe(SECRET);
    await waitFor(() => expect(input("sso-client-secret").value).toBe(""));
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it("the certificate box sends null when empty and the text when filled", async () => {
    const server = ssoServer({ provider: provider() });
    const rig = await open(server, 7107);
    fireEvent.click(screen.getByTestId("sso-save"));
    await waitFor(() => expect(putBodies(rig)).toHaveLength(1));
    expect((putBodies(rig)[0] as Record<string, unknown>).ca_pem).toBeNull();
    const pem = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
    fireEvent.change(input("sso-ca"), { target: { value: `\n${pem}\n` } });
    fireEvent.click(screen.getByTestId("sso-save"));
    await waitFor(() => expect(putBodies(rig)).toHaveLength(2));
    expect((putBodies(rig)[1] as Record<string, unknown>).ca_pem).toBe(pem);
  });

  it("words each refusal of the provider's checks, under its field when the server names one", async () => {
    const server = ssoServer({ provider: provider() });
    await open(server, 7108);
    const refusal = (status: number, body: Record<string, unknown>) => {
      server.refuse.length = 0;
      server.refuse.push((c) => (c.method === "PUT" ? { status, body } : undefined));
    };
    const save = async (text: string | RegExp, scope?: HTMLElement) => {
      fireEvent.click(screen.getByTestId("sso-save"));
      expect(await (scope ? within(scope) : screen).findByText(text)).toBeTruthy();
    };

    refusal(400, { error: "invalid", field: "name" });
    await save("The name needs 1 to 40 characters.");
    refusal(400, { error: "url_scheme", field: "issuer" });
    await save("The issuer must start with https://.");
    refusal(400, { error: "url_self", field: "issuer" });
    await save("That is this server's own address, not a provider.");
    refusal(400, { error: "invalid", field: "client_secret" });
    await save("Type the client secret: up to 1024 visible characters, no spaces.");
    refusal(400, { error: "invalid", field: "redirect_base" });
    await save(/^Type an https address like https:\/\/plant\.example\.com/);
    refusal(400, { error: "invalid", field: "allowed_domains" });
    await save(/^Type host names like example\.com, at most 20\./);
    refusal(400, { error: "ca_invalid", field: "ca_pem", detail: "expired" });
    await save("A certificate has expired.");
    refusal(400, { error: "ca_invalid", field: "ca_pem", detail: "not_certificate" });
    await save(/^Only certificates may be pasted here/);
    refusal(404, { error: "site_not_found" });
    fireEvent.click(input("sso-auto-create"));
    await save("That site is not available any more.");
    fireEvent.click(input("sso-auto-create"));
    refusal(409, { error: "issuer_has_links", count: 3 });
    await save("The issuer cannot change while people are linked to it (3). Unlink them first.");
    refusal(409, { error: "discovery_failed", reason: "issuer_mismatch" });
    await save(/^The provider did not pass the test, so nothing was saved\./);
    refusal(409, { error: "no_admin_password" });
    await save(/^Requiring it needs an administrator who has a password/);
    refusal(503, { error: "busy" });
    await save("The server is busy. Try again in a minute.");
    refusal(500, { error: "internal_error" });
    await save("The server refused the request (internal_error).");
    // a field's refusal is under that field and goes when the field is typed in
    refusal(400, { error: "invalid", field: "name" });
    await save("The name needs 1 to 40 characters.");
    fireEvent.change(input("sso-name"), { target: { value: "Acme" } });
    await waitFor(() =>
      expect(screen.queryByText("The name needs 1 to 40 characters.")).toBeNull(),
    );
  });

  it("making the provider needs the secret: the server's refusal is shown under the box", async () => {
    const server = ssoServer();
    const rig = await open(server, 7109);
    server.refuse.push((c) =>
      c.method === "PUT"
        ? { status: 400, body: { error: "invalid", field: "client_secret" } }
        : undefined,
    );
    fireEvent.change(input("sso-name"), { target: { value: "Acme ID" } });
    fireEvent.change(input("sso-issuer"), { target: { value: "https://login.acme.example" } });
    fireEvent.change(input("sso-client-id"), { target: { value: "cid" } });
    fireEvent.click(screen.getByTestId("sso-save"));
    expect(await screen.findByText(/^Type the client secret/)).toBeTruthy();
    expect(putBodies(rig)).toHaveLength(1);
    expect("client_secret" in (putBodies(rig)[0] as Record<string, unknown>)).toBe(false);
  });

  it("Test shows what the server found, or the words of what failed — never a body", async () => {
    const server = ssoServer({ provider: provider() });
    await open(server, 7110);
    server.refuse.push((c) =>
      c.path === "/api/admin/sso/provider/test"
        ? {
            status: 200,
            body: {
              ok: true,
              issuer: "https://login.acme.example/realms/plant",
              authorization_endpoint: "https://login.acme.example/auth",
              token_endpoint: "https://login.acme.example/token",
              keys: 2,
              algs: ["RS256"],
              auth_method: "client_secret_basic",
            },
          }
        : undefined,
    );
    expect(
      screen.getByText(
        /Checks the issuer, its keys and the connection\. The client secret is checked at the first sign-in\./,
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("sso-test"));
    const ok = await screen.findByTestId("sso-test-result");
    expect(ok.getAttribute("data-ok")).toBe("true");
    expect(ok.textContent).toBe("The provider answered: 2 signing keys found.");

    const failures: Array<[Record<string, unknown>, string]> = [
      [{ error: "discovery_unreachable", detail: "connect" }, "The provider could not be reached."],
      [
        { error: "discovery_unreachable", detail: "timeout" },
        "The provider did not answer in time.",
      ],
      [
        { error: "discovery_unreachable", detail: "tls" },
        "The provider's certificate is not trusted. Paste its certificate authority below if it has its own.",
      ],
      [
        { error: "discovery_http", http_status: 404 },
        "The provider answered 404 for its configuration.",
      ],
      [
        { error: "issuer_mismatch", discovered: "https://other.example" },
        "The provider names itself https://other.example; the issuer must match it exactly.",
      ],
      [{ error: "pkce_unsupported" }, "The provider does not support PKCE (S256)."],
      [{ error: "jwks_invalid" }, "The provider publishes no usable signing key."],
      [{ error: "something_new" }, "The test failed (something_new)."],
    ];
    for (const [body, text] of failures) {
      server.refuse.length = 0;
      server.refuse.push((c) =>
        c.path === "/api/admin/sso/provider/test"
          ? { status: 200, body: { ok: false, ...body } }
          : undefined,
      );
      fireEvent.click(screen.getByTestId("sso-test"));
      await waitFor(() => expect(screen.getByTestId("sso-test-result").textContent).toBe(text));
      expect(screen.getByTestId("sso-test-result").getAttribute("data-ok")).toBe("false");
    }
  });

  it("Test and Turn on wait while the form has changes that are not saved", async () => {
    await open(ssoServer({ provider: provider() }), 7111);
    expect((screen.getByTestId("sso-test") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(input("sso-name"), { target: { value: "Other" } });
    expect((screen.getByTestId("sso-test") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("sso-enable") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/^Save the changes first/)).toBeTruthy();
  });

  it("Turn on sends only enabled; a failed test saves nothing and says why; Turn off also stops requiring", async () => {
    const server = ssoServer({ provider: provider() });
    const rig = await open(server, 7112);
    server.refuse.push((c) =>
      c.method === "PUT" && (c.body as Record<string, unknown>).enabled === true
        ? { status: 409, body: { error: "discovery_failed", reason: "jwks_unreachable" } }
        : undefined,
    );
    fireEvent.click(screen.getByTestId("sso-enable"));
    expect((await screen.findByTestId("sso-error")).textContent).toBe(
      "The provider did not pass the test, so nothing was saved. The provider could not be reached.",
    );
    expect(screen.getByTestId("sso-state").textContent).toBe("Off");
    expect(putBodies(rig)).toEqual([{ enabled: true }]);

    server.refuse.length = 0;
    fireEvent.click(screen.getByTestId("sso-enable"));
    await waitFor(() => expect(screen.getByTestId("sso-state").textContent).toBe("On"));
    expect(screen.getByTestId("sso-enable").textContent).toBe("Turn off");
  });

  it("Turn off while required is one request that sets both, so the provider is never «required» and off", async () => {
    const server = ssoServer({ provider: provider({ enabled: true, required: true }) });
    const rig = await open(server, 7130);
    fireEvent.click(screen.getByTestId("sso-enable"));
    await waitFor(() => expect(putBodies(rig)).toEqual([{ enabled: false, required: false }]));
    await waitFor(() => expect(screen.getByTestId("sso-state").textContent).toBe("Off"));
    expect(screen.queryByTestId("sso-required")).toBeNull();
  });

  it("the state line reads Off, On, and On — required for everyone but administrators", async () => {
    const server = ssoServer({ provider: provider({ enabled: true }) });
    await open(server, 7113);
    expect(screen.getByTestId("sso-state").textContent).toBe("On");
    cleanup();
    const required = ssoServer({ provider: provider({ enabled: true, required: true }) });
    await open(required, 7114);
    expect(screen.getByTestId("sso-state").textContent).toBe(
      "On — required for everyone but administrators",
    );
    expect(screen.getByTestId("sso-required").textContent).toBe("Stop requiring it");
  });

  it("Require asks first, says what it does, sends only required; Stop requiring needs no confirm", async () => {
    const server = ssoServer({ provider: provider({ enabled: true }) });
    const rig = await open(server, 7115);
    fireEvent.click(screen.getByTestId("sso-required"));
    const dialog = await screen.findByTestId("sso-required-dialog");
    expect(dialog.textContent).toContain(
      "People who are not administrators can no longer sign in with a password. Paired devices stay signed in.",
    );
    expect(putBodies(rig)).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("sso-required-dialog")).toBeNull());
    expect(putBodies(rig)).toEqual([]);

    fireEvent.click(screen.getByTestId("sso-required"));
    fireEvent.click(await screen.findByTestId("sso-required-confirm"));
    await waitFor(() => expect(putBodies(rig)).toEqual([{ required: true }]));
    await waitFor(() =>
      expect(screen.getByTestId("sso-state").getAttribute("data-state")).toBe("required"),
    );

    fireEvent.click(screen.getByTestId("sso-required"));
    await waitFor(() => expect(putBodies(rig).at(-1)).toEqual({ required: false }));
    await waitFor(() =>
      expect(screen.getByTestId("sso-state").getAttribute("data-state")).toBe("on"),
    );
  });

  it("Require is refused while no administrator has a password, and the dialog says so beforehand", async () => {
    const server = ssoServer({ provider: provider({ enabled: true }), admin_has_password: false });
    await open(server, 7116);
    server.refuse.push((c) =>
      c.method === "PUT" ? { status: 409, body: { error: "no_admin_password" } } : undefined,
    );
    fireEvent.click(screen.getByTestId("sso-required"));
    const dialog = await screen.findByTestId("sso-required-dialog");
    expect(dialog.textContent).toContain(
      "No administrator has a password, so this will be refused.",
    );
    fireEvent.click(within(dialog).getByTestId("sso-required-confirm"));
    await waitFor(() =>
      expect(within(dialog).getAllByRole("alert").at(-1)?.textContent).toMatch(
        /^Requiring it needs an administrator who has a password/,
      ),
    );
  });

  it("warns when «required» stands and no administrator has a password any more", async () => {
    const server = ssoServer({
      provider: provider({ enabled: true, required: true }),
      admin_has_password: false,
    });
    await open(server, 7117);
    expect(screen.getByTestId("sso-no-admin-password").textContent).toBe(
      "No administrator has a password: if Acme ID fails, nobody can sign in.",
    );
    cleanup();
    await open(ssoServer({ provider: provider({ enabled: true, required: true }) }), 7118);
    expect(screen.queryByTestId("sso-no-admin-password")).toBeNull();
  });

  it("what the page says about linking by email: only an address an administrator wrote, never an administrator", async () => {
    await open(ssoServer({ provider: provider({ enabled: true }) }), 7119);
    const note = screen.getByTestId("sso-link-email-note").textContent ?? "";
    expect(note).toContain("only an address an administrator wrote counts");
    expect(note).toContain("An administrator is never linked by email");
    expect(note).toContain(
      "a link made by email stops working when the person becomes an administrator",
    );
    expect(note).toContain(
      "Turn this off if the provider lets people change their address without verifying it.",
    );
  });

  it("warns when the sign-in address is not in the server's certificate, and not before it is known", async () => {
    const server = ssoServer({ provider: provider({ redirect_base_in_certificate: false }) });
    await open(server, 7120);
    expect(screen.getByTestId("sso-cert-warning").textContent).toBe(
      "This address is not in the server's certificate. Add it in Settings → Server → Addresses.",
    );
    // a typed address is not the saved one: the page does not know about it
    fireEvent.change(input("sso-redirect-base"), {
      target: { value: "https://other.acme.example" },
    });
    expect(screen.queryByTestId("sso-cert-warning")).toBeNull();
    expect(input("sso-redirect-uri").value).toBe("https://other.acme.example/api/sso/callback");
    cleanup();
    await open(ssoServer({ provider: provider() }), 7121);
    expect(screen.queryByTestId("sso-cert-warning")).toBeNull();
  });

  it("Copy puts the redirect URI on the clipboard", async () => {
    await open(ssoServer({ provider: provider() }), 7122);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    fireEvent.click(screen.getByTestId("sso-redirect-copy"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://plant.acme.example/api/sso/callback"),
    );
    expect(await screen.findByText("Copied")).toBeTruthy();
  });

  it("Allow the iPhone app writes app_enabled and the second redirect URI is shown and copyable", async () => {
    const server = ssoServer({ provider: provider() });
    const rig = await open(server, 7140);
    const toggle = input("sso-app-enabled");
    expect(toggle.checked).toBe(false);
    expect(input("sso-app-redirect-uri").value).toBe("https://qr.linekeeper.net/sso/callback");
    expect(input("sso-app-redirect-uri").readOnly).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(putBodies(rig)).toEqual([{ app_enabled: true }]));
    await waitFor(() => expect(input("sso-app-enabled").checked).toBe(true));
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    fireEvent.click(screen.getByTestId("sso-app-redirect-copy"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://qr.linekeeper.net/sso/callback"),
    );
    fireEvent.click(input("sso-app-enabled"));
    await waitFor(() =>
      expect(putBodies(rig)).toEqual([{ app_enabled: true }, { app_enabled: false }]),
    );
  });

  it("without a provider there is no iPhone app switch yet", async () => {
    await open(ssoServer(), 7141);
    expect(screen.queryByTestId("sso-app-enabled")).toBeNull();
    expect(screen.queryByTestId("sso-app-redirect-uri")).toBeNull();
  });

  it("letting new people in shows the site picker and sends the site only then", async () => {
    const server = ssoServer({ provider: provider() });
    const rig = await open(server, 7123);
    expect(screen.queryByTestId("sso-auto-site")).toBeNull();
    fireEvent.click(input("sso-auto-create"));
    const site = screen.getByTestId("sso-auto-site") as HTMLSelectElement;
    expect(
      screen.getByText("Anyone with an address in these domains can sign in and report problems."),
    ).toBeTruthy();
    expect(site.options.length).toBeGreaterThan(1);
    fireEvent.change(site, { target: { value: SITE_1 } });
    fireEvent.click(screen.getByTestId("sso-save"));
    await waitFor(() => expect(putBodies(rig)).toHaveLength(1));
    expect(putBodies(rig)[0]).toMatchObject({ auto_create: true, auto_create_site_id: SITE_1 });
    await waitFor(() => expect(input("sso-auto-create").checked).toBe(true));
    fireEvent.click(input("sso-auto-create"));
    fireEvent.click(screen.getByTestId("sso-save"));
    await waitFor(() => expect(putBodies(rig)).toHaveLength(2));
    expect(putBodies(rig)[1]).toMatchObject({ auto_create: false, auto_create_site_id: null });
  });

  it("sign in again after: Never is sent as null; the account choice as the provider's word", async () => {
    const rig = await open(ssoServer({ provider: provider() }), 7124);
    fireEvent.change(screen.getByTestId("sso-session-days"), { target: { value: "never" } });
    fireEvent.change(screen.getByTestId("sso-prompt"), { target: { value: "select_account" } });
    fireEvent.click(screen.getByTestId("sso-save"));
    await waitFor(() => expect(putBodies(rig)).toHaveLength(1));
    expect(putBodies(rig)[0]).toMatchObject({ session_days: null, prompt: "select_account" });
    await waitFor(() =>
      expect((screen.getByTestId("sso-session-days") as HTMLSelectElement).value).toBe("never"),
    );
    fireEvent.change(screen.getByTestId("sso-session-days"), { target: { value: "90" } });
    fireEvent.change(screen.getByTestId("sso-prompt"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("sso-save"));
    await waitFor(() => expect(putBodies(rig)).toHaveLength(2));
    expect(putBodies(rig)[1]).toMatchObject({ session_days: 90, prompt: null });
  });

  it("Delete asks first with the number of links, then removes the provider and its people", async () => {
    const server = ssoServer({
      provider: provider({ enabled: true }),
      identities: [
        identity({ id: "I1" }),
        identity({ id: "I2", person_id: "P2", person_name: "Pat" }),
      ],
    });
    const rig = await open(server, 7125);
    fireEvent.click(screen.getByTestId("sso-delete"));
    const dialog = await screen.findByTestId("sso-delete-dialog");
    expect(dialog.textContent).toContain(
      "Delete the provider and its 2 links? Nobody is signed out.",
    );
    expect(rig.calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(within(dialog).getByTestId("sso-delete-confirm"));
    await waitFor(() =>
      expect(rig.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
        "/api/admin/sso/provider",
      ]),
    );
    await waitFor(() => expect(screen.queryByTestId("sso-delete")).toBeNull());
    expect(screen.queryByTestId("sso-identities")).toBeNull();
    expect(input("sso-name").value).toBe("");
    expect(screen.getByTestId("sso-state").textContent).toBe("Off");
  });

  it("lists the linked people — how, when, last sign-in — and Unlink asks first", async () => {
    const server = ssoServer({
      provider: provider({ enabled: true }),
      identities: [
        identity({ id: "I1" }),
        identity({
          id: "I2",
          person_id: "P2",
          person_name: "Pat Pilot",
          email: null,
          name: "Pat",
          linked_by: "self",
          last_sign_in_at: null,
        }),
        identity({ id: "I3", person_id: "P3", person_name: "Ann New", linked_by: "created" }),
      ],
    });
    const rig = await open(server, 7126);
    const table = within(screen.getByTestId("sso-identities")).getByRole("table", {
      name: "Linked people",
    });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("Tom Tech");
    expect(rows[0]?.textContent).toContain("tom@acme.example");
    expect(rows[0]?.textContent).toContain("By email");
    expect(rows[1]?.textContent).toContain("Pat Pilot");
    expect(rows[1]?.textContent).toContain("Pat");
    expect(rows[1]?.textContent).toContain("By the person");
    expect(rows[2]?.textContent).toContain("Created");
    expect(
      within(screen.getByTestId("sso-identities")).getByText(
        /A person without a password is linked at their first sign-in, by the email an administrator wrote on their card\./,
      ),
    ).toBeTruthy();

    fireEvent.click(within(rows[0] as HTMLElement).getByTestId("sso-unlink"));
    const dialog = await screen.findByTestId("sso-unlink-dialog");
    expect(dialog.textContent).toContain("Tom Tech can no longer sign in with Acme ID");
    expect(rig.calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(within(dialog).getByTestId("sso-unlink-confirm"));
    await waitFor(() =>
      expect(rig.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
        "/api/admin/sso/identities/I1",
      ]),
    );
    await waitFor(() => expect(screen.getAllByTestId("sso-identity-row")).toHaveLength(2));
    expect(screen.queryByTestId("sso-unlink-dialog")).toBeNull();
  });

  it("an unlink of a link that is already gone reads the page again", async () => {
    const server = ssoServer({
      provider: provider({ enabled: true }),
      identities: [identity({ id: "I1" })],
    });
    await open(server, 7127);
    server.refuse.push((c) =>
      c.method === "DELETE" ? { status: 404, body: { error: "identity_not_found" } } : undefined,
    );
    fireEvent.click(screen.getByTestId("sso-unlink"));
    fireEvent.click(await screen.findByTestId("sso-unlink-confirm"));
    expect(
      (await screen.findAllByText("That is not there any more. The page was read again.")).length,
    ).toBeGreaterThan(0);
  });

  it("says nothing of a client secret beyond the hint: no value in any attribute, even after a refusal", async () => {
    const server = ssoServer({ provider: provider() });
    await open(server, 7128);
    fireEvent.change(input("sso-client-secret"), { target: { value: SECRET } });
    server.refuse.push((c) =>
      c.method === "PUT" ? { status: 400, body: { error: "invalid", field: "issuer" } } : undefined,
    );
    fireEvent.click(screen.getByTestId("sso-save"));
    await screen.findByText("Type the issuer as a full https address.");
    // the box keeps what was typed (so the person can correct the issuer), nothing else shows it
    expect(input("sso-client-secret").value).toBe(SECRET);
    expect(document.body.textContent).not.toContain(SECRET);
    expect(window.location.href).not.toContain(SECRET);
  });
});
