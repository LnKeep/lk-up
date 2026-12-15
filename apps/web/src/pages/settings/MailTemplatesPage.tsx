// `/settings/mail-templates` (admin; contracts §92): the subject and an opening paragraph of the
// emails the server sends, per notification kind and language. Placeholders come from the kind's
// own params (`{number}`, `{title}`, …; the list is generated from the kind's sentences and
// shown under the fields); anything else in braces is refused with that list, here before saving
// and by the schema on every device and the server. The body's facts, the link and the sign-off
// stay generated. The templates are `org.settings.mail_templates` (saved through sync like every
// organization setting, the other keys ride along); the preview asks the server to build the
// real message for sample data. «Reset to default» removes the kind's template in that language.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  checkMailTemplate,
  MAIL_INTRO_MAX,
  MAIL_SUBJECT_MAX,
  type MailTemplateCheck,
  type MailTemplateLocale,
  mailPlaceholders,
  mailTemplateKinds,
  mailTemplateOf,
  NOTIFICATION_KINDS,
  type NotificationKind,
  withMailTemplate,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import {
  Button,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  StatusBadge,
  Textarea,
} from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { type MailPreview, useAdminApi } from "../../lib/admin.ts";
import { KIND_ORDER, useNotificationKindLabels } from "../../lib/notifications.tsx";
import { useSync } from "../../sync/context.tsx";
import { useLive, usePendingKeys } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { AdminGate, SyncStateBadge, useAdminErrorText } from "./shared.tsx";

/** Every notification kind, in the order of My notifications; a kind it lacks goes last. */
export function mailTemplateKindOrder(): NotificationKind[] {
  const known = KIND_ORDER.filter((k) => (NOTIFICATION_KINDS as readonly string[]).includes(k));
  return [...known, ...NOTIFICATION_KINDS.filter((k) => !known.includes(k))];
}

const braces = (names: readonly string[]): string => names.map((n) => `{${n}}`).join(", ");

export function MailTemplatesPage() {
  return (
    <AdminGate>
      <MailTemplatesScreen />
    </AdminGate>
  );
}

function MailTemplatesScreen() {
  const { t } = useLingui();
  const org = useLive("org")[0];
  const pending = usePendingKeys();
  return (
    <>
      <PageHeader
        title={t`Mail templates`}
        description={t`The subject and an opening paragraph of each email, per notification and language. The facts, the link and the sign-off under them stay as the server writes them.`}
      />
      {org ? (
        <MailTemplateEditor org={org} pending={pending.has(`org/${org.entity_id}`)} />
      ) : (
        <EmptyState
          title={<Trans>Nothing to configure yet</Trans>}
          description={<Trans>Settings open once the server has a plant and people.</Trans>}
        />
      )}
    </>
  );
}

function MailTemplateEditor({ org, pending }: { org: EditableState; pending: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const labels = useNotificationKindLabels();
  const kinds = useMemo(mailTemplateKindOrder, []);
  const ids = { kind: useId(), locale: useId(), subject: useId(), intro: useId() };
  const settings = org.fields.settings;
  const [kind, setKind] = useState<NotificationKind>(kinds[0] ?? "wo_assigned");
  const [locale, setLocale] = useState<MailTemplateLocale>("en");
  const stored = mailTemplateOf(settings, kind, locale);
  const [typed, setTyped] = useState<{ subject: string | null; intro: string | null }>({
    subject: null,
    intro: null,
  });
  const subject = typed.subject ?? stored?.subject ?? "";
  const intro = typed.intro ?? stored?.intro ?? "";
  const changed = subject !== (stored?.subject ?? "") || intro !== (stored?.intro ?? "");
  const custom = mailTemplateKinds(settings);
  const placeholders = mailPlaceholders(kind);
  const [errors, setErrors] = useState<{ subject?: string; intro?: string; save?: string }>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<MailPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const problem = useCallback(
    (check: MailTemplateCheck): string | undefined => {
      if (check.ok) return undefined;
      const allowed = braces(check.allowed);
      if (check.error === "brace") return t`Braces go only around a placeholder: ${allowed}.`;
      const unknown = braces(check.unknown);
      return t`Unknown placeholder ${unknown}. This notification has ${allowed}.`;
    },
    [t],
  );

  /** The field errors of the texts as typed; empty when both are fine. */
  const checkTexts = (values: { subject: string; intro: string }) => {
    const next: { subject?: string; intro?: string } = {};
    if (values.subject.trim() !== "")
      next.subject = problem(checkMailTemplate(kind, values.subject));
    if (values.intro.trim() !== "") next.intro = problem(checkMailTemplate(kind, values.intro));
    return next;
  };

  const runPreview = useCallback(
    async (values: { subject: string; intro: string }) => {
      setPreviewError(null);
      try {
        const body: { kind: string; locale: MailTemplateLocale; subject?: string; intro?: string } =
          { kind, locale };
        if (values.subject.trim() !== "") body.subject = values.subject;
        if (values.intro.trim() !== "") body.intro = values.intro;
        setPreview(await api.previewMailTemplate(body));
      } catch (e) {
        setPreview(null);
        if (isSyncError(e, "unknown_placeholder") || isSyncError(e, "brace")) {
          setPreviewError(t`The server refused a placeholder; check the fields above.`);
        } else setPreviewError(describe(e));
      }
    },
    [api, describe, kind, locale, t],
  );

  // A new kind or language: forget what was typed and preview what is stored.
  const storedSubject = stored?.subject ?? "";
  const storedIntro = stored?.intro ?? "";
  useEffect(() => {
    void runPreview({ subject: storedSubject, intro: storedIntro });
  }, [runPreview, storedSubject, storedIntro]);

  function pick(nextKind: NotificationKind, nextLocale: MailTemplateLocale): void {
    setKind(nextKind);
    setLocale(nextLocale);
    setTyped({ subject: null, intro: null });
    setErrors({});
    setNotice(null);
  }

  async function write(text: { subject: string; intro: string } | null, done: string) {
    setBusy(true);
    setErrors({});
    setNotice(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: withMailTemplate(settings, kind, locale, text) },
      });
      setTyped({ subject: null, intro: null });
      setNotice(done);
    } catch (e) {
      setErrors({ save: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function onSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const found = checkTexts({ subject, intro });
    if (found.subject || found.intro) {
      setErrors(found);
      return;
    }
    await write({ subject, intro }, t`Saved. The next emails of this kind use it.`);
  }

  function onPreview(): void {
    const found = checkTexts({ subject, intro });
    setErrors(found);
    if (found.subject || found.intro) return;
    void runPreview({ subject, intro });
  }

  const languages: Array<[MailTemplateLocale, string]> = [
    ["en", t`English`],
    ["es", t`Spanish`],
  ];
  return (
    <>
      {custom.length > 0 ? (
        <section className="settings__section" aria-labelledby="mail-custom-title">
          <h2 id="mail-custom-title" className="settings__subtitle">
            <Trans>Changed from the default</Trans>
          </h2>
          <ul className="mail-templates__custom" data-testid="mail-template-custom">
            {custom.map((k) => (
              <li key={k}>
                <button
                  type="button"
                  className="mail-templates__link"
                  onClick={() => pick(k, locale)}
                >
                  {labels[k]}
                </button>{" "}
                <span className="ui-muted">
                  {languages
                    .filter(([l]) => mailTemplateOf(settings, k, l))
                    .map(([, name]) => name)
                    .join(", ")}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <form
        className="settings__form settings__panel"
        aria-label={t`Mail template`}
        onSubmit={(e) => void onSave(e)}
        noValidate
        data-testid="mail-template-form"
      >
        <div className="mail-templates__pick">
          <Field label={t`Notification`} htmlFor={ids.kind}>
            <Select
              id={ids.kind}
              value={kind}
              onChange={(e) => pick(e.target.value as NotificationKind, locale)}
              data-testid="mail-template-kind"
            >
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {custom.includes(k) ? t`${labels[k]} (changed)` : labels[k]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t`Language`} htmlFor={ids.locale}>
            <Select
              id={ids.locale}
              value={locale}
              onChange={(e) => pick(kind, e.target.value as MailTemplateLocale)}
              data-testid="mail-template-locale"
            >
              {languages.map(([l, name]) => (
                <option key={l} value={l}>
                  {name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <p
          className="settings__note mail-templates__placeholders"
          data-testid="mail-template-placeholders"
        >
          <Trans>Placeholders:</Trans>{" "}
          {placeholders.map((p) => (
            <code key={p} className="mail-templates__placeholder">{`{${p}}`}</code>
          ))}
        </p>
        <Field
          label={t`Subject`}
          htmlFor={ids.subject}
          hint={t`Empty: the default subject.`}
          error={errors.subject}
        >
          <Input
            id={ids.subject}
            value={subject}
            maxLength={MAIL_SUBJECT_MAX}
            invalid={errors.subject !== undefined}
            disabled={busy}
            onChange={(e) => {
              setTyped((prev) => ({ ...prev, subject: e.target.value.replace(/[\r\n]+/g, " ") }));
              setErrors((prev) => ({ ...prev, subject: undefined }));
            }}
            data-testid="mail-template-subject"
          />
        </Field>
        <Field
          label={t`Opening paragraph`}
          htmlFor={ids.intro}
          hint={t`Above the notification's own line, the link and the sign-off. Empty: none.`}
          error={errors.intro}
        >
          <Textarea
            id={ids.intro}
            value={intro}
            rows={4}
            maxLength={MAIL_INTRO_MAX}
            invalid={errors.intro !== undefined}
            disabled={busy}
            onChange={(e) => {
              setTyped((prev) => ({ ...prev, intro: e.target.value }));
              setErrors((prev) => ({ ...prev, intro: undefined }));
            }}
            data-testid="mail-template-intro"
          />
        </Field>
        {errors.save ? (
          <p className="ui-field__error" role="alert">
            {errors.save}
          </p>
        ) : null}
        {notice ? (
          <p className="settings__note" role="status" data-testid="mail-template-notice">
            {notice}
          </p>
        ) : null}
        <div className="settings__form-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !changed}
            data-testid="mail-template-save"
          >
            <Trans>Save</Trans>
          </Button>
          <Button
            type="button"
            disabled={busy}
            onClick={onPreview}
            data-testid="mail-template-preview-run"
          >
            <Trans>Preview</Trans>
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy || stored === null}
            onClick={() => void write(null, t`Back to the default.`)}
            data-testid="mail-template-reset"
          >
            <Trans>Reset to default</Trans>
          </Button>
          <StatusBadge tone={stored ? "warn" : "neutral"} data-testid="mail-template-state">
            {stored ? t`Changed` : t`Default`}
          </StatusBadge>
          <SyncStateBadge pending={pending} />
        </div>
      </form>

      <section className="settings__section" aria-labelledby="mail-preview-title">
        <h2 id="mail-preview-title" className="settings__subtitle">
          <Trans>Preview with sample data</Trans>
        </h2>
        {previewError ? (
          <p
            className="ui-field__error settings__note"
            role="alert"
            data-testid="mail-preview-error"
          >
            {previewError}
          </p>
        ) : null}
        {preview ? (
          <div className="mail-preview" data-testid="mail-template-preview">
            <p className="mail-preview__subject">
              <span className="ui-muted">
                <Trans>Subject:</Trans>
              </span>{" "}
              <strong data-testid="mail-preview-subject">{preview.subject}</strong>
            </p>
            <pre className="mail-preview__body" data-testid="mail-preview-body">
              {preview.text}
            </pre>
          </div>
        ) : null}
      </section>
    </>
  );
}
