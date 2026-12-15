// The pieces Settings → Webhooks shares (contracts §116.14): the words for the event kinds, formats
// and states, the add / edit form, the dialog that shows a secret once, and the wording of the
// refusals the server gives a webhook.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  WEBHOOK_EVENT_KINDS,
  WEBHOOK_FORMATS,
  WEBHOOK_MAX,
  WEBHOOK_NAME_MAX,
  type WebhookDeliveryStatus,
  type WebhookEventKind,
  type WebhookFormat,
  type WebhookLocale,
} from "@lkup/schema";
import { Button, Dialog, Field, Input, Select, StatusBadge, type StatusTone } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { type AdminWebhook, useAdminApi, type WebhookInput } from "../../lib/admin.ts";
import { fieldString, useLive } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { useAdminErrorText } from "./shared.tsx";

/** What the event kinds are called on the page. */
export function useKindLabels(): Record<WebhookEventKind, string> {
  const { t } = useLingui();
  return {
    "work_order.created": t`Work order created`,
    "work_order.status_changed": t`Work order status changed`,
    "work_order.done": t`Work order done`,
    "request.created": t`Request reported`,
    "request.accepted": t`Request accepted`,
    "request.rejected": t`Request rejected`,
    "purchase_order.submitted": t`Purchase order submitted`,
    "purchase_order.approved": t`Purchase order approved`,
    "purchase_order.sent": t`Purchase order sent`,
    "purchase_order.received": t`Purchase order received`,
    "part.below_min": t`Part below its minimum`,
    "downtime.started": t`Machine stopped`,
    "downtime.ended": t`Machine running again`,
    "asset.created": t`Asset created`,
    "meter.reading": t`Meter reading`,
  };
}

/** The kinds in the form's groups, in the catalog's order. */
const GROUPS: ReadonlyArray<{ id: string; kinds: readonly WebhookEventKind[] }> = [
  {
    id: "work_orders",
    kinds: ["work_order.created", "work_order.status_changed", "work_order.done"],
  },
  { id: "requests", kinds: ["request.created", "request.accepted", "request.rejected"] },
  {
    id: "purchasing",
    kinds: [
      "purchase_order.submitted",
      "purchase_order.approved",
      "purchase_order.sent",
      "purchase_order.received",
    ],
  },
  { id: "parts", kinds: ["part.below_min"] },
  { id: "downtime", kinds: ["downtime.started", "downtime.ended"] },
  { id: "assets", kinds: ["asset.created"] },
  { id: "meters", kinds: ["meter.reading"] },
];

export function useKindGroups(): Array<{
  id: string;
  label: string;
  kinds: readonly WebhookEventKind[];
}> {
  const { t } = useLingui();
  const labels: Record<string, string> = {
    work_orders: t`Work orders`,
    requests: t`Requests`,
    purchasing: t`Purchasing`,
    parts: t`Parts`,
    downtime: t`Downtime`,
    assets: t`Assets`,
    meters: t`Meters`,
  };
  return GROUPS.map((g) => ({ ...g, label: labels[g.id] ?? g.id }));
}

export function useFormatLabels(): Record<WebhookFormat, string> {
  const { t } = useLingui();
  return { json: t`JSON`, slack: t`Slack`, teams: t`Microsoft Teams` };
}

/** «Delivered», «Waiting»… with the lamp each takes. */
export function useDeliveryStatus(): Record<WebhookDeliveryStatus, [StatusTone, string]> {
  const { t } = useLingui();
  return {
    pending: ["warn", t`Waiting`],
    delivered: ["run", t`Delivered`],
    failed: ["stop", t`Failed`],
    skipped: ["neutral", t`Skipped`],
  };
}

/** The state of a webhook: active, or paused by an administrator, or by its failing deliveries. */
export function WebhookStateBadge({ webhook }: { webhook: AdminWebhook }) {
  const { t } = useLingui();
  if (webhook.active) {
    return (
      <StatusBadge tone="run" data-testid="webhook-state">
        {t`Active`}
      </StatusBadge>
    );
  }
  return webhook.paused_reason === "failing" ? (
    <StatusBadge tone="stop" data-testid="webhook-state">
      {t`Paused: deliveries kept failing`}
    </StatusBadge>
  ) : (
    <StatusBadge tone="warn" data-testid="webhook-state">
      {t`Paused by an administrator`}
    </StatusBadge>
  );
}

/** `erp.plant.example:8080` of a URL; the path (a Slack URL's secret) is never shown in a list. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

type FieldName = "name" | "url" | "kinds" | "site" | "form";

/** The field a refusal belongs under, and its words. */
export function useWebhookError(): (e: unknown) => { field: FieldName; text: string } {
  const { t } = useLingui();
  const describe = useAdminErrorText();
  return (e) => {
    if (!isSyncError(e)) return { field: "form", text: describe(e) };
    const detail = typeof e.body?.detail === "string" ? e.body.detail : null;
    switch (e.code) {
      case "url_invalid":
        return { field: "url", text: t`Enter a full address such as https://erp.example/hook.` };
      case "url_scheme":
        return { field: "url", text: t`The address must start with http:// or https://.` };
      case "url_credentials":
        return { field: "url", text: t`Leave the user name and password out of the address.` };
      case "url_self":
        return { field: "url", text: t`That is the address of this server itself.` };
      case "url_link_local":
        return {
          field: "url",
          text: t`Link-local addresses (169.254.x.x, fe80::) are not allowed.`,
        };
      case "site_unknown":
        return { field: "site", text: t`Choose a site from the list.` };
      case "too_many":
        return {
          field: "form",
          text: t`There are already ${WEBHOOK_MAX} webhooks. Delete one first.`,
        };
      case "invalid":
        if (detail === "name") {
          return { field: "name", text: t`Enter a name of up to ${WEBHOOK_NAME_MAX} characters.` };
        }
        if (detail === "kinds") return { field: "kinds", text: t`Choose at least one event.` };
        return { field: "form", text: describe(e) };
      default:
        return { field: "form", text: describe(e) };
    }
  };
}

/** The label for how many events a webhook asks for. */
export function EventCount({ n }: { n: number }) {
  return <Plural value={n} one="# event" other="# events" />;
}

/**
 * The add / edit form in a dialog (contracts §116.14): name, address, format, site, language and the
 * events, grouped. Errors stand under their field; the server's words for a refused address are
 * translated. `onSaved` gets the webhook and, after an add, its secret — shown once.
 */
export function WebhookForm({
  webhook,
  onClose,
  onSaved,
}: {
  webhook: AdminWebhook | null;
  onClose: () => void;
  onSaved: (webhook: AdminWebhook, secret: string | null) => void;
}) {
  const { t } = useLingui();
  const api = useAdminApi();
  const explain = useWebhookError();
  const ids = useId();
  const groups = useKindGroups();
  const kindLabels = useKindLabels();
  const formats = useFormatLabels();
  const sites = useLive("site");
  const siteChoices = useMemo(
    () =>
      sites
        .filter((s) => s.fields.deleted_at == null)
        .map((s) => ({ id: s.entity_id, name: fieldString(s, "name") ?? "" }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [sites],
  );
  const [name, setName] = useState(webhook?.name ?? "");
  const [url, setUrl] = useState(webhook?.url ?? "");
  const [format, setFormat] = useState<WebhookFormat>(webhook?.format ?? "json");
  const [site, setSite] = useState(webhook?.site_id ?? "");
  const [locale, setLocale] = useState<string>(webhook?.locale ?? "");
  const [kinds, setKinds] = useState<ReadonlySet<WebhookEventKind>>(
    new Set(webhook?.kinds ?? ["work_order.created", "work_order.done"]),
  );
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [busy, setBusy] = useState(false);

  const all = kinds.size === WEBHOOK_EVENT_KINDS.length;
  const toggle = (kind: WebhookEventKind, on: boolean): void => {
    const next = new Set(kinds);
    if (on) next.add(kind);
    else next.delete(kind);
    setKinds(next);
  };

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const found: Partial<Record<FieldName, string>> = {};
    if (name.trim() === "") found.name = t`Enter a name.`;
    if (url.trim() === "") found.url = t`Enter the address to post to.`;
    if (kinds.size === 0) found.kinds = t`Choose at least one event.`;
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const input: WebhookInput = {
      name: name.trim(),
      url: url.trim(),
      kinds: WEBHOOK_EVENT_KINDS.filter((k) => kinds.has(k)),
      site_id: site === "" ? null : site,
      format,
      locale: locale === "" ? null : (locale as WebhookLocale),
    };
    setBusy(true);
    try {
      if (webhook) onSaved(await api.updateWebhook(webhook.id, input), null);
      else {
        const made = await api.createWebhook(input);
        onSaved(made.webhook, made.secret);
      }
    } catch (e) {
      const { field, text } = explain(e);
      setErrors({ [field]: text });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={webhook ? t`Edit webhook` : t`Add webhook`}
      closeLabel={t`Cancel`}
      onClose={onClose}
      busy={busy}
      className="webhooks__dialog"
      data-testid="webhook-form"
      actions={
        <>
          <Button
            variant="primary"
            type="submit"
            form={`${ids}-form`}
            disabled={busy}
            data-testid="webhook-save"
          >
            {webhook ? <Trans>Save</Trans> : <Trans>Add webhook</Trans>}
          </Button>
          <Button onClick={onClose} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <form id={`${ids}-form`} onSubmit={(e) => void submit(e)} noValidate>
        <Field label={t`Name`} htmlFor={`${ids}-name`} error={errors.name}>
          <Input
            id={`${ids}-name`}
            value={name}
            maxLength={WEBHOOK_NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            data-testid="webhook-name"
          />
        </Field>
        <Field
          label={t`Address`}
          htmlFor={`${ids}-url`}
          hint={t`http:// or https://. An address on the plant's network is fine.`}
          error={errors.url}
        >
          <Input
            id={`${ids}-url`}
            value={url}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setUrl(e.target.value)}
            data-testid="webhook-url"
          />
        </Field>
        <Field label={t`Format`} htmlFor={`${ids}-format`}>
          <Select
            id={`${ids}-format`}
            value={format}
            onChange={(e) => setFormat(e.target.value as WebhookFormat)}
            data-testid="webhook-format"
          >
            {WEBHOOK_FORMATS.map((f) => (
              <option key={f} value={f}>
                {formats[f]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Site`} htmlFor={`${ids}-site`} error={errors.site}>
          <Select
            id={`${ids}-site`}
            value={site}
            onChange={(e) => setSite(e.target.value)}
            data-testid="webhook-site"
          >
            <option value="">{t`All sites`}</option>
            {siteChoices.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Language`} htmlFor={`${ids}-locale`}>
          <Select
            id={`${ids}-locale`}
            value={locale}
            onChange={(e) => setLocale(e.target.value)}
            data-testid="webhook-locale"
          >
            <option value="">{t`The site's language`}</option>
            <option value="en">English</option>
            <option value="es">Español</option>
          </Select>
        </Field>
        <fieldset className="webhooks__events" data-testid="webhook-events">
          <legend>
            <Trans>Events</Trans>
          </legend>
          <Button
            size="sm"
            onClick={() =>
              setKinds(all ? new Set() : new Set<WebhookEventKind>(WEBHOOK_EVENT_KINDS))
            }
            data-testid="webhook-select-all"
          >
            {all ? <Trans>Clear all</Trans> : <Trans>Select all</Trans>}
          </Button>
          {groups.map((group) => (
            <div key={group.id} className="webhooks__group">
              <h3 className="settings__subtitle">{group.label}</h3>
              <ul className="settings__close-list">
                {group.kinds.map((kind) => (
                  <li key={kind}>
                    <label className="settings__check" htmlFor={`${ids}-${kind}`}>
                      <input
                        id={`${ids}-${kind}`}
                        type="checkbox"
                        checked={kinds.has(kind)}
                        onChange={(e) => toggle(kind, e.target.checked)}
                        data-kind={kind}
                      />
                      {kindLabels[kind]}
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {errors.kinds ? (
            <p className="ui-field__error" role="alert">
              {errors.kinds}
            </p>
          ) : null}
        </fieldset>
        {errors.form ? (
          <p className="ui-field__error" role="alert">
            {errors.form}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

/** The secret, shown once after an add or a rotation: Copy, and what it is for. */
export function SecretDialog({
  name,
  secret,
  onClose,
}: {
  name: string;
  secret: string;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [copied, setCopied] = useState(false);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Dialog
      title={t`Secret of ${name}`}
      closeLabel={t`Done`}
      onClose={onClose}
      data-testid="webhook-secret"
      actions={
        <>
          <Button variant="primary" onClick={() => void copy()} data-testid="webhook-secret-copy">
            {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
          </Button>
          <Button onClick={onClose} data-testid="webhook-secret-done">
            <Trans>Done</Trans>
          </Button>
        </>
      }
    >
      <p>
        <code className="webhooks__secret ui-mono" data-testid="webhook-secret-value">
          {secret}
        </code>
      </p>
      <p>
        <Trans>Shown only now. Use it to check the X-LKUP-Signature header.</Trans>
      </p>
      <p className="ui-muted">
        <Trans>The Help (?) of this page shows how to check it.</Trans>
      </p>
    </Dialog>
  );
}
