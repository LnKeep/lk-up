// `/settings/sign-in` (contracts §120.13, §120.3, §120.9, §120.11): single sign-on with the plant's
// company accounts (OIDC). The administrator makes the one provider — name, issuer, client ID and
// secret, an optional certificate authority, the address of this server for sign-in and the
// redirect URI to give the provider — tests it, turns it on, may require it for everyone but the
// administrators, sees who is linked and can unlink them, and can delete the provider. Administrators
// only, online only: the provider lives on the server (its secret is never sent back, only the last
// four characters), nothing of it is in the replica. «Allow the iPhone app» arrives with the
// native pass (contracts §120.14) and is not on this page yet.

import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, PageHeader, Select, StatusBadge, Textarea } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import {
  type AdminSso,
  type SsoLinkedBy,
  type SsoPrompt,
  type SsoProviderInput,
  type SsoProviderView,
  type SsoTestResult,
  useAdminApi,
} from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { fieldString, useLive } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { copyText } from "./ApiMcpBlock.tsx";
import { AdminGate, AdminTable, formatDateTime, useAdminErrorText } from "./shared.tsx";

export function SignInSettingsPage() {
  return (
    <AdminGate>
      <SignInSettingsScreen />
    </AdminGate>
  );
}

/** A refusal worded: under the field it names, at the top of the page, or gone (somebody else was first). */
type Refusal = { field: string | null; text: string } | { gone: string };

/** What the form holds; the secret box starts empty and is never filled from the server. */
interface Form {
  name: string;
  issuer: string;
  client_id: string;
  client_secret: string;
  ca_pem: string;
  redirect_base: string;
  domains: string;
  link_by_email: boolean;
  auto_create: boolean;
  site_id: string;
  session_days: string;
  prompt: string;
}

const EMPTY: Form = {
  name: "",
  issuer: "",
  client_id: "",
  client_secret: "",
  ca_pem: "",
  redirect_base: "",
  domains: "",
  link_by_email: true,
  auto_create: false,
  site_id: "",
  session_days: "30",
  prompt: "",
};

function formOf(provider: SsoProviderView | null, defaultBase: string | null): Form {
  if (!provider) return { ...EMPTY, redirect_base: defaultBase ?? "" };
  return {
    name: provider.name,
    issuer: provider.issuer,
    client_id: provider.client_id,
    client_secret: "",
    ca_pem: provider.ca_pem ?? "",
    redirect_base: provider.redirect_base,
    domains: provider.allowed_domains.join(", "),
    link_by_email: provider.link_by_email,
    auto_create: provider.auto_create,
    site_id: provider.auto_create_site_id ?? "",
    session_days: provider.session_days === null ? "never" : String(provider.session_days),
    prompt: provider.prompt ?? "",
  };
}

/** Host names split by commas, spaces or lines (the server lower-cases, sorts and deduplicates). */
function parseDomains(text: string): string[] {
  return text.split(/[\s,;]+/).filter((d) => d !== "");
}

/** The address the provider is told to send people back to; empty while the address is not valid. */
function redirectUriOf(base: string): string {
  try {
    const url = new URL(base.trim());
    return url.protocol === "https:" ? `${url.origin}/api/sso/callback` : "";
  } catch {
    return "";
  }
}

/** The words for a failed test and for a `discovery_failed` reason (contracts §120.4): the code and its facts. */
function useTestFailureText(): (res: {
  error: string;
  http_status?: number;
  detail?: string;
  discovered?: string;
  which?: string;
}) => string {
  const { t } = useLingui();
  return (res) => {
    const status = res.http_status ?? 0;
    const discovered = res.discovered ?? "";
    const which = res.which ?? "";
    switch (res.error) {
      case "url_invalid":
        return t`The issuer must be a full https address.`;
      case "url_scheme":
        return t`The issuer must start with https://.`;
      case "url_credentials":
        return t`The issuer must not contain a user name or a password.`;
      case "url_self":
        return t`That is this server's own address, not a provider.`;
      case "url_link_local":
        return t`A link-local address cannot be a provider.`;
      case "discovery_unreachable":
      case "jwks_unreachable":
        return res.detail === "timeout"
          ? t`The provider did not answer in time.`
          : res.detail === "tls"
            ? t`The provider's certificate is not trusted. Paste its certificate authority below if it has its own.`
            : t`The provider could not be reached.`;
      case "discovery_http":
        return t`The provider answered ${status} for its configuration.`;
      case "jwks_http":
        return t`The provider answered ${status} for its keys.`;
      case "discovery_redirect":
      case "jwks_redirect":
        return t`The provider answered with a redirect, which is not followed.`;
      case "discovery_invalid":
        return t`The provider's configuration is not a valid OpenID Connect document.`;
      case "issuer_mismatch":
        return t`The provider names itself ${discovered}; the issuer must match it exactly.`;
      case "endpoint_invalid":
        return t`The provider's ${which} address is not allowed: it must be https, not this server and not link-local.`;
      case "pkce_unsupported":
        return t`The provider does not support PKCE (S256).`;
      case "alg_unsupported":
        return t`The provider signs with no algorithm LineKeeper Up accepts (RS256 or ES256).`;
      case "auth_method_unsupported":
        return t`The provider accepts no way of sending the client secret that LineKeeper Up uses.`;
      case "jwks_invalid":
        return t`The provider publishes no usable signing key.`;
      default: {
        const code = res.error;
        return t`The test failed (${code}).`;
      }
    }
  };
}

function SignInSettingsScreen() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const online = useOnline();
  const describe = useAdminErrorText();
  const testFailure = useTestFailureText();
  const sites = useLive("site").filter((s) => !s.fields.deleted_at);
  const ids = {
    name: useId(),
    issuer: useId(),
    clientId: useId(),
    secret: useId(),
    ca: useId(),
    base: useId(),
    uri: useId(),
    appUri: useId(),
    domains: useId(),
    site: useId(),
    days: useId(),
    prompt: useId(),
  };
  const [sso, setSso] = useState<AdminSso | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; text: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<SsoTestResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [appCopied, setAppCopied] = useState(false);
  const [confirmRequire, setConfirmRequire] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [unlinking, setUnlinking] = useState<AdminSso["identities"][number] | null>(null);

  const provider = sso?.provider ?? null;

  const load = useCallback(async () => {
    try {
      const next = await api.getSso();
      setSso(next);
      setForm(formOf(next.provider, next.default_redirect_base));
      setError(null);
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    if (online) void load();
  }, [online, load]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setNotice(null);
    if (fieldError?.field === key) setFieldError(null);
  };

  /** The words of a refusal and where they go: under a field (`field`), at the top, or the thing is gone. */
  function refusalOf(e: unknown): Refusal {
    if (!isSyncError(e)) return { field: null, text: describe(e) };
    const body = e.body ?? {};
    const field = typeof body.field === "string" ? body.field : "";
    const on = (key: string, text: string): Refusal => ({ field: key, text });
    const top = (text: string): Refusal => ({ field: null, text });
    const detail = typeof body.detail === "string" ? body.detail : "";
    switch (e.code) {
      case "invalid":
        switch (field) {
          case "name":
            return on(field, t`The name needs 1 to 40 characters.`);
          case "issuer":
            return on(field, t`Type the issuer as a full https address.`);
          case "client_id":
            return on(field, t`The client ID needs 1 to 255 visible characters, no spaces.`);
          case "client_secret":
            return on(field, t`Type the client secret: up to 1024 visible characters, no spaces.`);
          case "redirect_base":
            return on(
              field,
              t`Type an https address like https://plant.example.com, with nothing after the host.`,
            );
          case "allowed_domains":
            return on(
              field,
              t`Type host names like example.com, at most 20. Letting new people in needs at least one.`,
            );
          case "auto_create_site_id":
            return form.auto_create
              ? on("site_id", t`Choose the site new people join.`)
              : top(t`Choose the site new people join.`);
          case "required":
            return top(t`Turn single sign-on on first.`);
          default:
            return top(describe(e));
        }
      case "url_invalid":
      case "url_scheme":
      case "url_credentials":
      case "url_self":
      case "url_link_local":
        return on("issuer", testFailure({ error: e.code }));
      case "ca_invalid":
        return on(
          "ca_pem",
          detail === "too_long"
            ? t`The certificate text is too long.`
            : detail === "no_certificate"
              ? t`No certificate found. Paste PEM text that starts with -----BEGIN CERTIFICATE-----.`
              : detail === "too_many"
                ? t`At most 10 certificates.`
                : detail === "not_certificate"
                  ? t`Only certificates may be pasted here: remove anything else, such as a private key.`
                  : detail === "expired"
                    ? t`A certificate has expired.`
                    : t`A certificate could not be read.`,
        );
      case "site_not_found":
        return form.auto_create
          ? on("site_id", t`That site is not available any more.`)
          : top(t`That site is not available any more.`);
      case "issuer_has_links": {
        const count = typeof body.count === "number" ? body.count : 0;
        return on(
          "issuer",
          t`The issuer cannot change while people are linked to it (${count}). Unlink them first.`,
        );
      }
      case "no_admin_password":
        return top(
          t`Requiring it needs an administrator who has a password. Set one under Settings → People first.`,
        );
      case "discovery_failed": {
        const reason = typeof body.reason === "string" ? body.reason : "";
        const why = testFailure({ error: reason });
        return top(t`The provider did not pass the test, so nothing was saved. ${why}`);
      }
      case "busy":
      case "restoring":
        return top(t`The server is busy. Try again in a minute.`);
      case "provider_not_found":
      case "identity_not_found":
        // Somebody else was first: the page is read again and says so.
        return { gone: t`That is not there any more. The page was read again.` };
      default:
        return top(describe(e));
    }
  }

  function refuse(e: unknown): void {
    setNotice(null);
    setFieldError(null);
    const refusal = refusalOf(e);
    if ("gone" in refusal) {
      setUnlinking(null);
      setConfirmDelete(false);
      setConfirmRequire(false);
      // a load clears the error line: the words come after it
      void load().then(() => setError(refusal.gone));
    } else if (refusal.field === null) {
      setError(refusal.text);
    } else {
      setError(null);
      setFieldError({ field: refusal.field, text: refusal.text });
    }
  }

  async function run(work: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setFieldError(null);
    setNotice(null);
    try {
      await work();
    } catch (e) {
      refuse(e);
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    await run(async () => {
      const input: SsoProviderInput = {
        name: form.name.trim(),
        issuer: form.issuer.trim(),
        client_id: form.client_id.trim(),
        // An empty box keeps the saved secret (and refuses a first save without one).
        ...(form.client_secret === "" ? {} : { client_secret: form.client_secret }),
        ca_pem: form.ca_pem.trim() === "" ? null : form.ca_pem.trim(),
        redirect_base: form.redirect_base.trim(),
        prompt: form.prompt === "" ? null : (form.prompt as SsoPrompt),
        allowed_domains: parseDomains(form.domains),
        link_by_email: form.link_by_email,
        auto_create: form.auto_create,
        auto_create_site_id: form.auto_create && form.site_id !== "" ? form.site_id : null,
        session_days: form.session_days === "never" ? null : (Number(form.session_days) as 7),
      };
      await api.saveSsoProvider(input);
      setTest(null);
      await load();
      setNotice(t`Saved.`);
    });
  }

  async function runTest(): Promise<void> {
    if (busy || testing) return;
    setTesting(true);
    setError(null);
    setFieldError(null);
    setNotice(null);
    try {
      setTest(await api.testSsoProvider());
    } catch (e) {
      setTest(null);
      refuse(e);
    } finally {
      setTesting(false);
    }
  }

  const enable = (on: boolean) =>
    run(async () => {
      // Off also stops requiring it: «required» exists only while the provider is on (contracts §120.3).
      await api.saveSsoProvider(on ? { enabled: true } : { enabled: false, required: false });
      setTest(null);
      await load();
    });

  const setAppEnabled = (on: boolean) =>
    run(async () => {
      await api.saveSsoProvider({ app_enabled: on });
      await load();
    });

  const setRequired = (on: boolean) =>
    run(async () => {
      await api.saveSsoProvider({ required: on });
      setConfirmRequire(false);
      await load();
    });

  const deleteProvider = () =>
    run(async () => {
      await api.deleteSsoProvider();
      setConfirmDelete(false);
      setTest(null);
      await load();
    });

  const unlink = (id: string) =>
    run(async () => {
      await api.unlinkSsoIdentity(id);
      setUnlinking(null);
      await load();
    });

  // ----- derived -----
  const dirty =
    JSON.stringify(form) !== JSON.stringify(formOf(provider, sso?.default_redirect_base ?? null));
  const redirectUri = redirectUriOf(form.redirect_base);
  const savedBase = provider?.redirect_base ?? null;
  const showCertWarning =
    provider !== null &&
    !provider.redirect_base_in_certificate &&
    savedBase !== null &&
    redirectUriOf(form.redirect_base) === `${savedBase}/api/sso/callback`;
  const on = provider?.enabled === true;
  const required = on && provider?.required === true;
  const howLabels: Record<SsoLinkedBy, string> = {
    email: t`By email`,
    self: t`By the person`,
    created: t`Created`,
  };
  const prompts: Array<[string, string]> = [
    ["", t`The provider decides`],
    ["select_account", t`Always ask which account`],
    ["login", t`Always ask for the password`],
  ];
  const stateLabel = required
    ? t`On — required for everyone but administrators`
    : on
      ? t({ message: "On", context: "single sign-on" })
      : t({ message: "Off", context: "single sign-on" });
  const providerName = provider?.name ?? "";
  const links = sso?.identities.length ?? 0;

  return (
    <>
      <PageHeader title={t`Sign-in`} description={t`Single sign-on with your company accounts.`} />
      {error ? (
        <p className="ui-field__error settings__note" role="alert" data-testid="sso-error">
          {error}
        </p>
      ) : null}
      {!online ? (
        <p className="ui-muted settings__note" role="status" data-testid="sso-offline">
          <Trans>Sign-in settings need the server.</Trans>
        </p>
      ) : sso === null ? (
        error ? null : (
          <p className="ui-muted" role="status">
            <Trans>Loading…</Trans>
          </p>
        )
      ) : (
        <>
          <section
            className="settings__section"
            aria-labelledby="sso-title"
            data-testid="sso-settings"
          >
            <div className="settings__section-head">
              <h2 id="sso-title" className="settings__title">
                <Trans>Single sign-on</Trans>
              </h2>
              <StatusBadge tone={required ? "warn" : on ? "run" : "neutral"}>
                <span
                  data-testid="sso-state"
                  data-state={required ? "required" : on ? "on" : "off"}
                >
                  {stateLabel}
                </span>
              </StatusBadge>
            </div>
            <p className="settings__note">
              <Trans>
                People sign in at your provider (Microsoft Entra ID, Google, Keycloak, Authentik)
                and come back signed in. Passwords keep working for administrators, always.
              </Trans>
            </p>
            {required && !sso.admin_has_password ? (
              <p
                className="ui-field__error settings__note"
                role="alert"
                data-testid="sso-no-admin-password"
              >
                <Trans>
                  No administrator has a password: if {providerName} fails, nobody can sign in.
                </Trans>
              </p>
            ) : null}
            {notice ? (
              <p className="settings__note" role="status">
                {notice}
              </p>
            ) : null}
            <form
              className="settings__form settings__panel"
              aria-label={t`Provider`}
              onSubmit={(e) => void save(e)}
              noValidate
            >
              <Field
                label={t`Name`}
                htmlFor={ids.name}
                hint={t`Shown on the button: “Sign in with …”.`}
                error={fieldError?.field === "name" ? fieldError.text : undefined}
              >
                <Input
                  id={ids.name}
                  value={form.name}
                  maxLength={40}
                  autoComplete="off"
                  onChange={(e) => set("name", e.target.value)}
                  invalid={fieldError?.field === "name"}
                  data-testid="sso-name"
                />
              </Field>
              <Field
                label={t`Issuer URL`}
                htmlFor={ids.issuer}
                hint={t`The provider's address, https only. Help shows the value for Entra, Google and Keycloak.`}
                error={fieldError?.field === "issuer" ? fieldError.text : undefined}
              >
                <Input
                  id={ids.issuer}
                  value={form.issuer}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => set("issuer", e.target.value)}
                  invalid={fieldError?.field === "issuer"}
                  data-testid="sso-issuer"
                />
              </Field>
              <Field
                label={t`Client ID`}
                htmlFor={ids.clientId}
                error={fieldError?.field === "client_id" ? fieldError.text : undefined}
              >
                <Input
                  id={ids.clientId}
                  value={form.client_id}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => set("client_id", e.target.value)}
                  invalid={fieldError?.field === "client_id"}
                  data-testid="sso-client-id"
                />
              </Field>
              <Field
                label={t`Client secret`}
                htmlFor={ids.secret}
                hint={
                  provider
                    ? t`Saved (…${provider.secret_hint}). Leave empty to keep it.`
                    : t`Kept on the server only; it is never shown again.`
                }
                error={fieldError?.field === "client_secret" ? fieldError.text : undefined}
              >
                <Input
                  id={ids.secret}
                  type="password"
                  value={form.client_secret}
                  autoComplete="new-password"
                  spellCheck={false}
                  onChange={(e) => set("client_secret", e.target.value)}
                  invalid={fieldError?.field === "client_secret"}
                  data-testid="sso-client-secret"
                />
              </Field>
              <Field
                label={t`Certificate authority`}
                htmlFor={ids.ca}
                optional={t`optional`}
                hint={t`PEM text. Only for a provider on your network with its own certificate.`}
                error={fieldError?.field === "ca_pem" ? fieldError.text : undefined}
              >
                <Textarea
                  id={ids.ca}
                  rows={4}
                  className="ui-mono"
                  value={form.ca_pem}
                  spellCheck={false}
                  onChange={(e) => set("ca_pem", e.target.value)}
                  invalid={fieldError?.field === "ca_pem"}
                  data-testid="sso-ca"
                />
              </Field>
              <Field
                label={t`Address of this server for sign-in`}
                htmlFor={ids.base}
                hint={t`People open LineKeeper Up at this address to sign in with the provider.`}
                error={fieldError?.field === "redirect_base" ? fieldError.text : undefined}
              >
                <Input
                  id={ids.base}
                  value={form.redirect_base}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => set("redirect_base", e.target.value)}
                  invalid={fieldError?.field === "redirect_base"}
                  data-testid="sso-redirect-base"
                />
              </Field>
              <Field
                label={t`Redirect URI`}
                htmlFor={ids.uri}
                hint={t`Give this to the provider as the address people return to.`}
              >
                <div className="settings__inline">
                  <Input
                    id={ids.uri}
                    readOnly
                    className="ui-mono"
                    value={redirectUri}
                    onFocus={(e) => e.currentTarget.select()}
                    data-testid="sso-redirect-uri"
                  />
                  <Button
                    disabled={redirectUri === ""}
                    onClick={() => {
                      void copyText(redirectUri).then(setCopied);
                    }}
                    data-testid="sso-redirect-copy"
                  >
                    {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
                  </Button>
                </div>
              </Field>
              {showCertWarning ? (
                <p className="ui-field__error settings__note" data-testid="sso-cert-warning">
                  <Trans>
                    This address is not in the server's certificate. Add it in Settings → Server →
                    Addresses.
                  </Trans>
                </p>
              ) : null}
              {provider ? (
                <>
                  <div>
                    <label className="settings__check">
                      <input
                        type="checkbox"
                        checked={provider.app_enabled}
                        disabled={busy}
                        onChange={(e) => void setAppEnabled(e.target.checked)}
                        data-testid="sso-app-enabled"
                      />
                      <Trans>Allow the iPhone app</Trans>
                    </label>
                    <p className="ui-muted settings__note">
                      <Trans>
                        The iPhone app signs in through the system sheet, because some providers,
                        Google among them, refuse sign-in inside an app's own window.
                      </Trans>
                    </p>
                  </div>
                  <Field
                    label={t`Redirect URI for the iPhone app`}
                    htmlFor={ids.appUri}
                    hint={t`Register this second address at the provider too, next to the first one, or the iPhone app cannot sign in.`}
                  >
                    <div className="settings__inline">
                      <Input
                        id={ids.appUri}
                        readOnly
                        className="ui-mono"
                        value={provider.app_redirect_uri}
                        onFocus={(e) => e.currentTarget.select()}
                        data-testid="sso-app-redirect-uri"
                      />
                      <Button
                        disabled={provider.app_redirect_uri === ""}
                        onClick={() => {
                          void copyText(provider.app_redirect_uri).then(setAppCopied);
                        }}
                        data-testid="sso-app-redirect-copy"
                      >
                        {appCopied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
                      </Button>
                    </div>
                  </Field>
                </>
              ) : null}
              <Field
                label={t`Allowed email domains`}
                htmlFor={ids.domains}
                optional={t`optional`}
                hint={t`Only people whose email is in one of these domains can sign in. Separate them with commas, for example example.com, example.org.`}
                error={fieldError?.field === "allowed_domains" ? fieldError.text : undefined}
              >
                <Input
                  id={ids.domains}
                  value={form.domains}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => set("domains", e.target.value)}
                  invalid={fieldError?.field === "allowed_domains"}
                  data-testid="sso-domains"
                />
              </Field>
              <div>
                <label className="settings__check">
                  <input
                    type="checkbox"
                    checked={form.link_by_email}
                    onChange={(e) => set("link_by_email", e.target.checked)}
                    data-testid="sso-link-email"
                  />
                  <Trans>Link people by verified email</Trans>
                </label>
                <p className="ui-muted settings__note" data-testid="sso-link-email-note">
                  <Trans>
                    At the first sign-in a person is linked by the email on their card, but only an
                    address an administrator wrote counts: an address the person typed themselves
                    never links. An administrator is never linked by email: they link their own
                    account on their person page, and a link made by email stops working when the
                    person becomes an administrator. Turn this off if the provider lets people
                    change their address without verifying it.
                  </Trans>
                </p>
              </div>
              <div>
                <label className="settings__check">
                  <input
                    type="checkbox"
                    checked={form.auto_create}
                    onChange={(e) => set("auto_create", e.target.checked)}
                    data-testid="sso-auto-create"
                  />
                  <Trans>Let new people in as operators</Trans>
                </label>
                <p className="ui-muted settings__note">
                  <Trans>
                    Anyone with an address in these domains can sign in and report problems.
                  </Trans>
                </p>
              </div>
              {form.auto_create ? (
                <Field
                  label={t`Site for new people`}
                  htmlFor={ids.site}
                  error={fieldError?.field === "site_id" ? fieldError.text : undefined}
                >
                  <Select
                    id={ids.site}
                    value={form.site_id}
                    onChange={(e) => set("site_id", e.target.value)}
                    invalid={fieldError?.field === "site_id"}
                    data-testid="sso-auto-site"
                  >
                    <option value="">{t`Choose a site`}</option>
                    {sites.map((s) => (
                      <option key={s.entity_id} value={s.entity_id}>
                        {fieldString(s, "name") ?? s.entity_id}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <div className="settings__inline">
                <Field label={t`Sign in again after`} htmlFor={ids.days}>
                  <Select
                    id={ids.days}
                    value={form.session_days}
                    onChange={(e) => set("session_days", e.target.value)}
                    data-testid="sso-session-days"
                  >
                    <option value="7">{t`7 days`}</option>
                    <option value="30">{t`30 days`}</option>
                    <option value="90">{t`90 days`}</option>
                    <option value="never">{t`Never`}</option>
                  </Select>
                </Field>
                <Field label={t`Account choice`} htmlFor={ids.prompt}>
                  <Select
                    id={ids.prompt}
                    value={form.prompt}
                    onChange={(e) => set("prompt", e.target.value)}
                    data-testid="sso-prompt"
                  >
                    {prompts.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              <div className="settings__form-actions">
                <Button type="submit" variant="primary" disabled={busy} data-testid="sso-save">
                  <Trans>Save</Trans>
                </Button>
                {provider ? (
                  <>
                    <Button
                      disabled={busy || testing || dirty}
                      onClick={() => void runTest()}
                      data-testid="sso-test"
                    >
                      <Trans>Test</Trans>
                    </Button>
                    <Button
                      variant={on ? "secondary" : "primary"}
                      disabled={busy || dirty}
                      onClick={() => void enable(!on)}
                      data-testid="sso-enable"
                    >
                      {on ? <Trans>Turn off</Trans> : <Trans>Turn on</Trans>}
                    </Button>
                    <Button
                      variant="danger"
                      disabled={busy}
                      onClick={() => setConfirmDelete(true)}
                      data-testid="sso-delete"
                    >
                      <Trans>Delete</Trans>
                    </Button>
                  </>
                ) : null}
              </div>
              {provider && dirty ? (
                <p className="ui-muted settings__note">
                  <Trans>Save the changes first: Test and Turn on use the saved provider.</Trans>
                </p>
              ) : null}
            </form>
            {provider ? (
              <>
                <p className="ui-muted settings__note">
                  <Trans>
                    Checks the issuer, its keys and the connection. The client secret is checked at
                    the first sign-in.
                  </Trans>
                </p>
                {test ? (
                  <p
                    className={test.ok ? "settings__note" : "ui-field__error settings__note"}
                    role="status"
                    data-testid="sso-test-result"
                    data-ok={test.ok ? "true" : "false"}
                  >
                    {test.ok
                      ? t`The provider answered: ${plural(test.keys, { one: "# signing key found", other: "# signing keys found" })}.`
                      : testFailure(test)}
                  </p>
                ) : null}
              </>
            ) : null}
            {provider && on ? (
              <div className="settings__panel">
                <p>
                  <Button
                    variant={required ? "secondary" : "primary"}
                    disabled={busy || dirty}
                    onClick={() => (required ? void setRequired(false) : setConfirmRequire(true))}
                    data-testid="sso-required"
                  >
                    {required ? (
                      <Trans>Stop requiring it</Trans>
                    ) : (
                      <Trans>Require for everyone but administrators</Trans>
                    )}
                  </Button>
                </p>
                <p className="ui-muted settings__note">
                  <Trans>
                    Administrators keep signing in with their password. Invites, access requests,
                    station PINs and devices that are already signed in work as before. Turning
                    single sign-on off also stops requiring it.
                  </Trans>
                </p>
              </div>
            ) : null}
          </section>

          {provider ? (
            <section
              className="settings__section"
              aria-labelledby="sso-people-title"
              data-testid="sso-identities"
            >
              <h2 id="sso-people-title" className="settings__title">
                <Trans>Linked people</Trans>
              </h2>
              <p className="ui-muted settings__note">
                <Trans>
                  A person links their own account on their person page, after typing their
                  password. A person without a password is linked at their first sign-in, by the
                  email an administrator wrote on their card.
                </Trans>
              </p>
              <AdminTable
                caption={t`Linked people`}
                empty={t`Nobody is linked yet.`}
                rows={sso.identities}
                rowKey={(r) => r.id}
                columns={[
                  {
                    key: "person",
                    header: t`Person`,
                    render: (r) => (
                      <strong data-testid="sso-identity-row" data-id={r.id} data-by={r.linked_by}>
                        {r.person_name || r.person_id}
                      </strong>
                    ),
                  },
                  {
                    key: "account",
                    header: t`Account`,
                    render: (r) => r.email ?? r.name ?? "—",
                  },
                  {
                    key: "how",
                    header: t`How`,
                    render: (r) => howLabels[r.linked_by] ?? r.linked_by,
                  },
                  {
                    key: "linked",
                    header: t`Linked`,
                    render: (r) => formatDateTime(r.linked_at, i18n.locale),
                  },
                  {
                    key: "last",
                    header: t`Last sign-in`,
                    render: (r) => formatDateTime(r.last_sign_in_at, i18n.locale),
                  },
                  {
                    key: "actions",
                    header: t`Actions`,
                    actions: true,
                    align: "end",
                    render: (r) => (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => setUnlinking(r)}
                        data-testid="sso-unlink"
                      >
                        <Trans>Unlink</Trans>
                      </Button>
                    ),
                  },
                ]}
              />
            </section>
          ) : null}
        </>
      )}

      {confirmRequire ? (
        <Dialog
          title={t`Require ${providerName} for everyone but administrators?`}
          closeLabel={t`Cancel`}
          onClose={() => setConfirmRequire(false)}
          busy={busy}
          data-testid="sso-required-dialog"
          actions={
            <>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void setRequired(true)}
                data-testid="sso-required-confirm"
              >
                <Trans>Require</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setConfirmRequire(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              People who are not administrators can no longer sign in with a password. Paired
              devices stay signed in.
            </Trans>
          </p>
          {sso && !sso.admin_has_password ? (
            <p className="ui-field__error" role="alert">
              <Trans>
                No administrator has a password, so this will be refused. Set one under Settings →
                People first.
              </Trans>
            </p>
          ) : null}
          {error ? (
            <p className="ui-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </Dialog>
      ) : null}
      {confirmDelete ? (
        <Dialog
          title={t`Delete the provider?`}
          closeLabel={t`Cancel`}
          onClose={() => setConfirmDelete(false)}
          busy={busy}
          data-testid="sso-delete-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => void deleteProvider()}
                data-testid="sso-delete-confirm"
              >
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setConfirmDelete(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            {t`Delete the provider and its ${plural(links, { one: "# link", other: "# links" })}? Nobody is signed out.`}
          </p>
          {error ? (
            <p className="ui-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </Dialog>
      ) : null}
      {unlinking ? (
        <UnlinkDialog
          person={unlinking.person_name || unlinking.person_id}
          busy={busy}
          error={error}
          onCancel={() => setUnlinking(null)}
          onConfirm={() => void unlink(unlinking.id)}
          providerName={providerName}
        />
      ) : null}
    </>
  );
}

function UnlinkDialog({
  person,
  providerName,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  person: string;
  providerName: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useLingui();
  return (
    <Dialog
      title={t`Unlink ${person}?`}
      closeLabel={t`Cancel`}
      onClose={onCancel}
      busy={busy}
      data-testid="sso-unlink-dialog"
      actions={
        <>
          <Button
            variant="danger"
            disabled={busy}
            onClick={onConfirm}
            data-testid="sso-unlink-confirm"
          >
            <Trans>Unlink</Trans>
          </Button>
          <Button disabled={busy} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p>
        <Trans>
          {person} can no longer sign in with {providerName} until they are linked again. Their
          password and the devices that are signed in stay as they are.
        </Trans>
      </p>
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
