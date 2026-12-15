// `/report` (plan 4.1, 4.2, 4.3 item 2a; contracts §22): the public problem report, reached from
// an asset QR code or the link on the floor, without signing in. Phone first, in English or
// Spanish (the switch in the layout). What is wrong, details, "Is the machine stopped?"
// (→ `critical`, and a downtime of the asset on the server, contracts §29), up to three photos
// from the camera, a name and a way to reach the reporter
// (both optional) → `POST /api/report` → "Sent — REQ-12". `?a=<asset id>` names the asset.
// Contracts §65: «What kind of problem?» when the org has work-order categories, and the request
// fields the administrator shows here (a required one blocks the send; the server says which).
// Contracts §66.4: the poster's QR opens `/report?s=<site>&l=<location>` — the site is chosen
// (still changeable when there are several) and the location is named and sent with the report.
// Contracts §66.6: the org's logo above the heading, from `GET /api/report/logo` (never `/blobs`:
// the page has no session); a failed load hides it.

import { Trans, useLingui } from "@lingui/react/macro";
import type { CustomFieldKind, CustomValue } from "@lkup/schema";
import { Button, Field, Input, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { RequestFieldInputs } from "../components/RequestFieldInputs.tsx";
import {
  type CustomDraft,
  type CustomFieldDef,
  missingRequired,
  valueFromDraft,
} from "../lib/custom-fields.ts";
import { useDraftProblemText } from "../lib/custom-fields.tsx";
import {
  fetchReportContext,
  photoProblem,
  REPORT_DESCRIPTION_MAX,
  REPORT_FIELD_MAX,
  REPORT_PHOTOS_MAX,
  type ReportContext,
  ReportError,
  type ReportSent,
  sendReport,
} from "../lib/report.ts";
import { apiUrl } from "../lib/server.ts";
import { getSessionToken } from "../lib/session.ts";

type Phase =
  | { kind: "loading" }
  | { kind: "ready"; context: ReportContext }
  | { kind: "disabled" }
  | { kind: "unreachable" };

/** Wording for a refused or failed report; a hook because the lingui macro binds `t`. */
function useReportErrorText(): (e: unknown) => string {
  const { t } = useLingui();
  return useCallback(
    (e: unknown) => {
      if (!(e instanceof ReportError)) {
        return t`Could not reach the server. Check the connection and try again.`;
      }
      switch (e.code) {
        case "network":
          return t`Could not reach the server. Check the connection and try again.`;
        case "reports_disabled":
          return t`Reports without sign-in are turned off here. Tell maintenance in person.`;
        case "too_many_reports": {
          const minutes = Math.max(1, Math.ceil((e.retryAfterS ?? 60) / 60));
          return t`Too many reports from this device. Try again in ${minutes} min.`;
        }
        case "too_large":
          return t`The photos are too large: at most 10 MB each.`;
        case "invalid":
          return t`Something in the form was not accepted. Check it and try again.`;
        case "field_required":
          return t`Fill in the required fields.`;
        default:
          return t`The server refused the report (${e.code}).`;
      }
    },
    [t],
  );
}

/** The org's logo (contracts §66.6): decorative, the org name stays in the text; hidden on error. */
function ReportLogo({ path }: { path: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <img
      className="report-logo"
      data-testid="report-logo"
      src={apiUrl(path)}
      alt=""
      height={48}
      onError={() => setFailed(true)}
    />
  );
}

export function ReportPage() {
  const [params] = useSearchParams();
  const assetParam = params.get("a");
  const siteParam = params.get("s");
  const locationParam = params.get("l");
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [sent, setSent] = useState<ReportSent | null>(null);

  const load = useCallback(
    (isCancelled: () => boolean = () => false) => {
      setPhase({ kind: "loading" });
      fetchReportContext(assetParam, undefined, locationParam)
        .then((context) => {
          if (!isCancelled()) setPhase({ kind: "ready", context });
        })
        .catch((e: unknown) => {
          if (isCancelled()) return;
          const off = e instanceof ReportError && e.code === "reports_disabled";
          setPhase({ kind: off ? "disabled" : "unreachable" });
        });
    },
    [assetParam, locationParam],
  );

  useEffect(() => {
    let cancelled = false;
    load(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [load]);

  return (
    <div className="report" data-testid="report">
      {sent ? (
        <SentNotice sent={sent} onAnother={() => setSent(null)} />
      ) : (
        <>
          <header className="report__head">
            {phase.kind === "ready" && phase.context.logo ? (
              <ReportLogo key={phase.context.logo} path={phase.context.logo} />
            ) : null}
            <h1 className="ui-headline">
              <Trans>Report a problem</Trans>
            </h1>
            <p className="report__lead">
              {phase.kind === "ready" && phase.context.org_name ? (
                <Trans>
                  Tell maintenance at {phase.context.org_name} what is wrong. No sign-in needed; a
                  photo helps the technician.
                </Trans>
              ) : (
                <Trans>
                  Tell maintenance what is wrong. No sign-in needed; a photo helps the technician.
                </Trans>
              )}
            </p>
          </header>
          <SignedInHint assetId={assetParam} />
          {phase.kind === "loading" ? (
            <p className="ui-muted" aria-live="polite">
              <Trans>Loading…</Trans>
            </p>
          ) : phase.kind === "disabled" ? (
            <div className="report__form" role="status" data-testid="report-disabled">
              <p>
                <Trans>
                  Reports without sign-in are turned off here. Tell maintenance in person, or sign
                  in to the app to report the problem.
                </Trans>
              </p>
            </div>
          ) : phase.kind === "unreachable" ? (
            <div className="report__form" role="alert">
              <p>
                <Trans>Could not reach the server. Check the connection and try again.</Trans>
              </p>
              <Button onClick={() => load()}>
                <Trans>Try again</Trans>
              </Button>
            </div>
          ) : (
            <ReportForm context={phase.context} siteParam={siteParam} onSent={setSent} />
          )}
        </>
      )}
    </div>
  );
}

/** A signed-in person reports in the app instead, so the request is theirs. */
function SignedInHint({ assetId }: { assetId: string | null }) {
  if (!getSessionToken()) return null;
  const to = assetId ? `/requests/new?asset=${encodeURIComponent(assetId)}` : "/requests/new";
  return (
    <p className="report__hint">
      <Trans>
        You are signed in on this device. <Link to={to}>Report it in the app</Link> to follow it
        under your name.
      </Trans>
    </p>
  );
}

function SentNotice({ sent, onAnother }: { sent: ReportSent; onAnother: () => void }) {
  const { t } = useLingui();
  const number = sent.number ?? "—";
  return (
    <div className="report__sent" role="status" data-testid="report-sent">
      <h1 className="ui-headline">{t`Sent — ${number}`}</h1>
      <p className="report__lead">
        <Trans>
          Maintenance has your report. Keep the number if you want to ask about it later.
        </Trans>
      </p>
      <Button variant="primary" block onClick={onAnother}>
        <Trans>Report another problem</Trans>
      </Button>
    </div>
  );
}

function ReportForm({
  context,
  siteParam,
  onSent,
}: {
  context: ReportContext;
  /** Contracts §66.4: `?s=`, the site the poster was printed for. */
  siteParam: string | null;
  onSent: (sent: ReportSent) => void;
}) {
  const { t } = useLingui();
  const errorText = useReportErrorText();
  const ids = {
    title: useId(),
    details: useId(),
    stopped: useId(),
    site: useId(),
    photo: useId(),
    name: useId(),
    contact: useId(),
    category: useId(),
  };
  const [title, setTitle] = useState("");
  const [details, setDetails] = useState("");
  const [stopped, setStopped] = useState(false);
  // Contracts §66.4: the poster's location, unless an asset of another site is named too.
  const location =
    context.location && (!context.asset || context.asset.site_id === context.location.site_id)
      ? context.location
      : undefined;
  const presetSite =
    location?.site_id ?? (context.sites.some((s) => s.id === siteParam) ? siteParam : null);
  const [siteId, setSiteId] = useState(presetSite ?? "");
  const [photos, setPhotos] = useState<File[]>([]);
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const askSite = !context.asset && !location && context.sites.length > 1;
  // Contracts §65: the kind of problem and the request fields shown here (by key).
  const categories = context.categories ?? [];
  const [categoryId, setCategoryId] = useState("");
  const defs = useMemo(() => (context.fields ?? []).map(reportFieldDef), [context.fields]);
  const [drafts, setDrafts] = useState<Record<string, CustomDraft>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const draftProblemText = useDraftProblemText();

  function addPhoto(file: File | undefined): void {
    if (!file) return;
    const problem = photoProblem(file);
    if (problem === "type") {
      setPhotoError(t`Only photos can be attached.`);
    } else if (problem === "size") {
      setPhotoError(t`That photo is larger than 10 MB.`);
    } else {
      setPhotoError(null);
      setPhotos((list) => [...list, file].slice(0, REPORT_PHOTOS_MAX));
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (title.trim() === "") return setError(t`Say what is wrong.`);
    if (askSite && siteId === "") return setError(t`Choose the site.`);
    const custom: Record<string, CustomValue> = {};
    const found: Record<string, string> = {};
    for (const def of defs) {
      const parsed = valueFromDraft(def, drafts[def.id] ?? "");
      if (!parsed.ok) found[def.id] = draftProblemText(parsed.problem);
      else custom[def.key] = parsed.value;
    }
    for (const def of missingRequired(defs, drafts)) found[def.id] ??= t`Required.`;
    setFieldErrors(found);
    if (Object.keys(found).length > 0) return setError(t`Fill in the required fields.`);
    setBusy(true);
    setError(null);
    try {
      onSent(
        await sendReport({
          title,
          description: details,
          priority: stopped ? "critical" : "medium",
          stopped,
          asset_id: context.asset?.id,
          location_id: location?.id,
          site_id: askSite ? siteId : undefined,
          name,
          contact,
          photos,
          category_id: categoryId || undefined,
          custom,
        }),
      );
    } catch (e) {
      if (e instanceof ReportError && e.code === "field_required" && e.field) {
        setFieldErrors({ [e.field]: t`Required.` });
      }
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <form className="report__form" onSubmit={onSubmit} noValidate aria-label={t`Report a problem`}>
      {context.asset ? (
        <p className="report__asset" data-testid="report-asset">
          <span className="ui-muted">{t`Machine`}</span>{" "}
          <strong className="ui-mono">{context.asset.code ?? ""}</strong> {context.asset.name}
        </p>
      ) : null}
      {location ? (
        <p className="report__asset" data-testid="report-location">
          <span className="ui-muted">{t`Place`}</span> <strong>{location.name}</strong>
        </p>
      ) : null}
      <Field label={t`What is wrong?`} htmlFor={ids.title}>
        <Input
          id={ids.title}
          value={title}
          maxLength={200}
          placeholder={t`e.g. Conveyor belt slipping`}
          onChange={(e) => setTitle(e.target.value)}
        />
      </Field>
      <Field label={t`Details`} htmlFor={ids.details} optional={t`optional`}>
        <Textarea
          id={ids.details}
          rows={4}
          value={details}
          maxLength={REPORT_DESCRIPTION_MAX}
          onChange={(e) => setDetails(e.target.value)}
        />
      </Field>
      <label className="settings__check" htmlFor={ids.stopped}>
        <input
          id={ids.stopped}
          type="checkbox"
          checked={stopped}
          onChange={(e) => setStopped(e.target.checked)}
        />
        <Trans>Is the machine stopped?</Trans>
      </label>
      {askSite ? (
        <Field label={t`Site`} htmlFor={ids.site}>
          <Select id={ids.site} value={siteId} onChange={(e) => setSiteId(e.target.value)}>
            <option value="">{t`Choose a site`}</option>
            {context.sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {categories.length > 0 ? (
        <Field label={t`What kind of problem?`} htmlFor={ids.category} optional={t`optional`}>
          <Select
            id={ids.category}
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
          >
            <option value="">{t`Not sure`}</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <RequestFieldInputs
        defs={defs}
        drafts={drafts}
        errors={fieldErrors}
        disabled={busy}
        onChange={(key, draft) => {
          setDrafts((d) => ({ ...d, [key]: draft }));
          setFieldErrors(({ [key]: _gone, ...rest }) => rest);
        }}
      />
      <Field
        label={t`Photo`}
        htmlFor={ids.photo}
        optional={t`optional`}
        hint={t`Up to three photos, 10 MB each.`}
        error={photoError}
      >
        {photos.length < REPORT_PHOTOS_MAX ? (
          <Input
            id={ids.photo}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => {
              addPhoto(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        ) : null}
      </Field>
      {photos.length > 0 ? (
        <ul className="report__photos" data-testid="report-photos">
          {photos.map((p, index) => (
            <li key={`${p.name}-${p.size}-${p.lastModified}-${String(index)}`}>
              <span className="report__photo-name">{p.name || t`Photo ${index + 1}`}</span>
              <Button
                size="sm"
                onClick={() => setPhotos((list) => list.filter((_, i) => i !== index))}
              >
                <Trans>Remove</Trans>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <Field label={t`Your name`} htmlFor={ids.name} optional={t`optional`}>
        <Input
          id={ids.name}
          autoComplete="name"
          value={name}
          maxLength={REPORT_FIELD_MAX}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field
        label={t`Phone or email`}
        htmlFor={ids.contact}
        optional={t`optional`}
        hint={t`Only if you want maintenance to get back to you. With an email, we also ask whether the fix helped.`}
      >
        <Input
          id={ids.contact}
          value={contact}
          maxLength={REPORT_FIELD_MAX}
          onChange={(e) => setContact(e.target.value)}
        />
      </Field>
      <div className="report__actions">
        <Button type="submit" variant="primary" block disabled={busy}>
          {busy ? <Trans>Sending…</Trans> : <Trans>Send report</Trans>}
        </Button>
        {error ? (
          <p className="ui-field__error report__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </form>
  );
}

const KINDS: readonly string[] = ["text", "number", "date", "boolean", "select"];

/** A field of the context as the shared inputs take it: the key is its id (contracts §65.2). */
function reportFieldDef(field: NonNullable<ReportContext["fields"]>[number]): CustomFieldDef {
  return {
    id: field.key,
    entity: "request",
    key: field.key,
    label: field.label,
    kind: (KINDS.includes(field.kind) ? field.kind : "text") as CustomFieldKind,
    options: field.options,
    required_on_close: false,
    position: 0,
    deleted: false,
    on_report: true,
    required: field.required,
  };
}
