// Settings → Server → Addresses (contracts §51): the extra names and addresses the server's
// certificate covers — a tailnet name, a DNS name the plant gave the PC, the host's address for a
// container. Stored in the server's own config (never synced); saving reissues the certificate,
// the CA and the fingerprint stay, so phones keep their pin. Also the readout: what the
// certificate in use covers and until when, what `LKUP_EXTRA_SANS` adds, what was refused.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useEffect, useId, useState } from "react";
import { type ServerInfo, useAdminApi } from "../../lib/admin.ts";
import { isSyncError } from "../../sync/transport.ts";
import { formatDateTime, useAdminErrorText } from "./shared.tsx";

/** The server swaps the certificate a moment after answering; the readout is fetched again then. */
export const PENDING_RELOAD_MS = 2_000;

export function ServerAddresses({
  info,
  onChanged,
  reload,
}: {
  info: ServerInfo;
  /** The readout the server answered with. */
  onChanged: (next: ServerInfo) => void;
  reload: () => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const stored = info.extra_sans ?? [];
  const [draft, setDraft] = useState<string[]>(stored);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const max = info.extra_sans_max ?? 20;
  const dirty = draft.length !== stored.length || draft.some((v, i) => v !== stored[i]);

  // A fresh readout (Refresh, or the reload after a save) resets an untouched draft.
  const storedKey = stored.join("\n");
  useEffect(() => {
    setDraft(storedKey === "" ? [] : storedKey.split("\n"));
  }, [storedKey]);

  useEffect(() => {
    if (!info.certificate_pending) return;
    const timer = setTimeout(() => {
      reload().catch(() => undefined);
    }, PENDING_RELOAD_MS);
    return () => clearTimeout(timer);
  }, [info.certificate_pending, reload]);

  function add(event?: FormEvent): void {
    event?.preventDefault();
    const value = input.trim();
    if (value.length === 0) return;
    setError(null);
    if (draft.some((v) => v.toLowerCase() === value.toLowerCase())) {
      setError(t`${value} is already in the list.`);
      return;
    }
    if (draft.length >= max) {
      setError(t`At most ${max} extra names and addresses.`);
      return;
    }
    setDraft([...draft, value]);
    setInput("");
  }

  function remove(value: string): void {
    setError(null);
    setDraft(draft.filter((v) => v !== value));
  }

  function explain(e: unknown): string {
    if (isSyncError(e, "invalid_address")) {
      const invalid = Array.isArray(e.body?.invalid) ? (e.body.invalid as string[]) : [];
      const list = invalid.join(", ");
      return t`Not a host name or an IP address: ${list}. Enter a name such as cmms.plant.lan or an address such as 10.0.0.7, without https:// or a port.`;
    }
    if (isSyncError(e, "too_many")) return t`At most ${max} extra names and addresses.`;
    return describe(e);
  }

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const next = await api.setExtraSans(draft);
      onChanged(next);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  function cancel(): void {
    setDraft(stored);
    setInput("");
    setError(null);
  }

  const covered = (info.san ?? []).map((e) => e.value);
  const env = info.extra_sans_env ?? [];
  const refused = info.extra_sans_invalid ?? [];

  return (
    <div className="server__block" data-testid="server-addresses">
      <h3 className="settings__subtitle">
        <Trans>Extra names and addresses</Trans>
      </h3>
      <p className="settings__note">
        <Trans>
          The certificate already covers this PC's name and its LAN addresses. Add a tailnet name
          (Tailscale MagicDNS), a DNS name the plant gave this PC, or the host's address when the
          server runs in a container; browsers on those addresses then trust the server after the
          usual /trust step. Saving reissues the certificate at once. The fingerprint does not
          change, so phones keep working.
        </Trans>
      </p>
      {draft.length === 0 ? (
        <p className="ui-muted" data-testid="addresses-empty">
          <Trans>No extra names or addresses.</Trans>
        </p>
      ) : (
        <ul className="server__addresses" data-testid="addresses-list">
          {draft.map((value) => (
            <li key={value}>
              <code className="ui-mono">{value}</code>
              <Button
                size="sm"
                onClick={() => remove(value)}
                disabled={busy}
                aria-label={t`Remove ${value}`}
              >
                <Trans>Remove</Trans>
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form className="server__address-form" onSubmit={add} noValidate>
        <Field label={t`Name or address`} htmlFor={inputId}>
          <Input
            id={inputId}
            className="ui-mono"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="cmms.tail1234.ts.net"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
          />
        </Field>
        <Button type="submit" disabled={busy || input.trim().length === 0}>
          <Trans>Add</Trans>
        </Button>
      </form>
      {error ? (
        <p className="ui-field__error" role="alert" data-testid="addresses-error">
          {error}
        </p>
      ) : null}
      {dirty ? (
        <div className="settings__form-actions">
          <Button variant="primary" onClick={() => void save()} disabled={busy}>
            <Trans>Save addresses</Trans>
          </Button>
          <Button onClick={cancel} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </div>
      ) : null}
      {info.certificate_pending ? (
        <p className="settings__note server__notice" role="status" data-testid="addresses-pending">
          <Trans>Applying the new certificate… the server switches to it in a moment.</Trans>
        </p>
      ) : null}
      <dl className="server__facts server__certificate">
        <dt>
          <Trans>Certificate covers</Trans>
        </dt>
        <dd className="ui-mono" data-testid="certificate-san">
          {covered.length === 0 ? "—" : covered.join(", ")}
        </dd>
        <dt>
          <Trans>Certificate valid until</Trans>
        </dt>
        <dd className="ui-mono" data-testid="certificate-not-after">
          {info.certificate_not_after === undefined || info.certificate_not_after === null
            ? "—"
            : formatDateTime(info.certificate_not_after, i18n.locale)}
        </dd>
        {env.length > 0 ? (
          <>
            <dt>
              <Trans>Set on the server (LKUP_EXTRA_SANS)</Trans>
            </dt>
            <dd className="ui-mono" data-testid="addresses-env">
              {env.join(", ")}
            </dd>
          </>
        ) : null}
        {refused.length > 0 ? (
          <dd className="ui-field__error" role="alert" data-testid="addresses-refused">
            <Trans>
              Refused by the server (not a host name or an IP address): {refused.join(", ")}
            </Trans>
          </dd>
        ) : null}
      </dl>
    </div>
  );
}
