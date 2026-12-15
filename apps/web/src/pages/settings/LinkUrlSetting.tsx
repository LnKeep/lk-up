// Settings → Organization → Address for links (contracts §32): the `https://host[:port]` that links
// in messages (Telegram) point at, kept in `org.settings.link_url`. The administrator picks one of
// the server's own addresses (from `GET /api/admin/server`) or types one — say a DNS name the plant
// set up; empty means automatic: the server picks a plant-network address by itself. A manager sees
// the choice without changing it. The other keys of `settings` ride along unchanged.

import { Trans, useLingui } from "@lingui/react/macro";
import { isLinkUrl, linkUrlSetting } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Select } from "@lkup/ui";
import { type FormEvent, useEffect, useId, useState } from "react";
import { type ServerInfo, useAdminApi } from "../../lib/admin.ts";
import { useSync } from "../../sync/context.tsx";
import { SyncStateBadge } from "./shared.tsx";

/** The select's value for "type another address". */
const OTHER = "other";

/** `https://host:port/` → `https://host:port`, the form the setting keeps. */
function trimAddress(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/** Addresses a phone could open: the server's own, without loopback. */
function serverChoices(info: ServerInfo | null): string[] {
  const out: string[] = [];
  for (const address of info?.addresses ?? []) {
    const url = trimAddress(address);
    if (!isLinkUrl(url) || /^https:\/\/(127\.|localhost|\[::1\])/i.test(url)) continue;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

export function LinkUrlSetting({
  org,
  pending,
  disabled,
}: {
  org: EditableState;
  pending: boolean;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const api = useAdminApi();
  const ids = { choice: useId(), typed: useId() };
  const current = linkUrlSetting(org.fields.settings);
  const [info, setInfo] = useState<ServerInfo | null>(null);
  // Only an administrator reads the server's addresses (the endpoint is admin-only).
  useEffect(() => {
    if (disabled) return;
    let alive = true;
    api
      .serverInfo()
      .then((next) => {
        if (alive) setInfo(next);
      })
      .catch(() => {
        // offline or an older server: the address can still be typed
      });
    return () => {
      alive = false;
    };
  }, [api, disabled]);
  const choices = serverChoices(info);

  const [choice, setChoice] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Until the person picks something, the form shows what the org has.
  const shownChoice =
    choice ?? (current === null ? "" : choices.includes(current) ? current : OTHER);
  const shownTyped = typed ?? (current !== null && !choices.includes(current) ? current : "");
  const next =
    shownChoice === "" ? null : trimAddress(shownChoice === OTHER ? shownTyped : shownChoice);
  const changed = next !== current;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (next !== null && !isLinkUrl(next)) {
      setError(
        t`Enter an address like https://192.168.1.44:8434: https, a host and an optional port, nothing after it.`,
      );
      return;
    }
    const settings = rawSettings(org);
    delete settings.link_url;
    if (next !== null) settings.link_url = next;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: Object.keys(settings).length > 0 ? settings : null },
      });
      setChoice(null);
      setTyped(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const automatic = info?.link_url_automatic ?? null;
  return (
    <form
      className="settings__form settings__links"
      onSubmit={onSubmit}
      noValidate
      aria-label={t`Address for links`}
      data-testid="link-url"
    >
      <Field
        label={t`Address for links`}
        htmlFor={ids.choice}
        hint={t`Telegram messages link to records at this address. Choose one that phones on the plant network can open.`}
      >
        <Select
          id={ids.choice}
          value={shownChoice}
          disabled={disabled || busy}
          onChange={(e) => {
            setChoice(e.target.value);
            setError(null);
          }}
        >
          <option value="">{automatic ? t`Automatic (${automatic})` : t`Automatic`}</option>
          {choices.map((url) => (
            <option key={url} value={url}>
              {url}
            </option>
          ))}
          <option value={OTHER}>{t`Another address…`}</option>
        </Select>
      </Field>
      {shownChoice === OTHER ? (
        <Field
          label={t`Address`}
          htmlFor={ids.typed}
          hint={t`For example https://cmms.plant.example:8434`}
        >
          <Input
            id={ids.typed}
            className="ui-mono"
            value={shownTyped}
            inputMode="url"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={300}
            disabled={disabled || busy}
            onChange={(e) => {
              setTyped(e.target.value);
              setError(null);
            }}
          />
        </Field>
      ) : null}
      {disabled ? null : (
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy || !changed}>
            <Trans>Save</Trans>
          </Button>
          <SyncStateBadge pending={pending} />
          {error ? (
            <span className="ui-field__error" role="alert">
              {error}
            </span>
          ) : null}
        </div>
      )}
    </form>
  );
}
