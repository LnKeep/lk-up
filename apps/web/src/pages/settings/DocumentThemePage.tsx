// `/settings/documents` (contracts §135.5): the look of every PDF the server prints — a preset
// (Classic, Modern, Andon, Formal), the primary and the secondary colour, the font — with a live
// sample page from the server (`GET /api/print/theme-preview.pdf`). Managers look; an admin saves
// `org.settings.document_theme` (the other keys ride along). Under the theme, **Machine case sheet**
// holds the plant's cost of a downtime hour (`org.settings.downtime_hour_cost`, contracts §155.3) the
// machine Case PDF multiplies by the breakdown hours; empty = the PDF prints no such line. The
// sample is fetched with the
// session and shown from a blob URL; where the browser cannot show a PDF inline (a phone's shell,
// a test), «Open the sample» hands the file over instead.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  contrastRatio,
  DOC_THEME_DEFAULT,
  DOC_THEME_FONTS,
  DOC_THEME_PRESET_DEFAULTS,
  DOC_THEME_PRESETS,
  DOWNTIME_HOUR_COST_MAX,
  type DocTheme,
  type DocThemeFont,
  type DocThemePreset,
  type DocThemeSetting,
  docThemeOf,
  downtimeHourCostOf,
  isHexColor,
  parseHex,
  resolveDocStyle,
  toHex,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, EmptyState, Field, Input, PageHeader, Select } from "@lkup/ui";
import { useEffect, useId, useMemo, useState } from "react";
import { costText, parsePurchaseCost } from "../../lib/asset-value.ts";
import { canSaveFiles, saveBlob } from "../../lib/download.ts";
import { fetchServerFile } from "../../lib/wo-pdf.ts";
import { useSync } from "../../sync/context.tsx";
import { useLive, usePendingKeys, useRole } from "../../sync/replica.ts";
import { RoleGate, SyncStateBadge } from "./shared.tsx";

export function DocumentThemePage() {
  return (
    <RoleGate minimum="manager">
      <DocumentsScreen />
    </RoleGate>
  );
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

/** The query of the sample page for a theme. */
export function previewPath(theme: DocTheme): string {
  const q = new URLSearchParams({
    preset: theme.preset,
    primary: theme.primary,
    secondary: theme.secondary,
    font: theme.font,
  });
  return `/api/print/theme-preview.pdf?${q.toString()}`;
}

/** What is saved: the preset, and only the colours and the font that differ from it. */
export function settingOf(theme: DocTheme): DocThemeSetting {
  const base = DOC_THEME_PRESET_DEFAULTS[theme.preset];
  return {
    preset: theme.preset,
    ...(theme.primary !== base.primary ? { primary: theme.primary } : {}),
    ...(theme.secondary !== base.secondary ? { secondary: theme.secondary } : {}),
    ...(theme.font !== base.font ? { font: theme.font } : {}),
  };
}

function sameTheme(a: DocTheme, b: DocTheme): boolean {
  return (
    a.preset === b.preset &&
    a.primary === b.primary &&
    a.secondary === b.secondary &&
    a.font === b.font
  );
}

function DocumentsScreen() {
  const { t } = useLingui();
  const org = useLive("org")[0];
  const role = useRole();
  const admin = role === "admin";
  return (
    <>
      <PageHeader
        title={t`Document theme`}
        description={t`The look of every PDF: work orders, lists and reports, purchase orders, the poster.`}
      />
      {org ? (
        <>
          <ThemeForm org={org} disabled={!admin} />
          <CaseSheetForm org={org} disabled={!admin} />
        </>
      ) : (
        <EmptyState
          title={<Trans>No organization yet</Trans>}
          description={<Trans>The server seeds one on its first run; sync and try again.</Trans>}
        />
      )}
    </>
  );
}

function usePresetWords(): Record<DocThemePreset, { name: string; words: string }> {
  const { t } = useLingui();
  return {
    classic: { name: t`Classic`, words: t`Black on white, Helvetica. The ink saver.` },
    modern: { name: t`Modern`, words: t`A coloured band, tinted tables, the accent green.` },
    andon: {
      name: t`Andon`,
      words: t`A dark band with an accent line, as the boards on the floor.`,
    },
    formal: {
      name: t`Formal`,
      words: t`Navy and a serif face, for the papers that go to management.`,
    },
  };
}

function useFontWords(): Record<DocThemeFont, string> {
  const { t } = useLingui();
  return {
    helvetica: t`Helvetica (built in)`,
    source_sans: t`Source Sans`,
    source_serif: t`Source Serif`,
  };
}

function ThemeForm({ org, disabled }: { org: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const pending = usePendingKeys().has(`org/${org.entity_id}`);
  const presets = usePresetWords();
  const fonts = useFontWords();
  const saved = useMemo(() => docThemeOf(org.fields.settings), [org.fields.settings]);
  const [draft, setDraft] = useState<DocTheme | null>(null);
  const theme = draft ?? saved;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { primary: useId(), secondary: useId(), font: useId() };

  // A hex field half typed keeps its own text until it is a colour.
  const [hexText, setHexText] = useState<{ primary: string; secondary: string } | null>(null);
  const shownHex = hexText ?? { primary: theme.primary, secondary: theme.secondary };

  function pick(next: Partial<DocTheme>): void {
    setHexText(null);
    setDraft({ ...theme, ...next });
  }
  function choosePreset(preset: DocThemePreset): void {
    setHexText(null);
    setDraft({ preset, ...DOC_THEME_PRESET_DEFAULTS[preset] });
  }
  function typeHex(key: "primary" | "secondary", value: string): void {
    setHexText({ ...shownHex, [key]: value });
    if (isHexColor(value)) setDraft({ ...theme, [key]: value.trim().toLowerCase() });
  }

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: { ...rawSettings(org), document_theme: settingOf(theme) } },
      });
      setDraft(null);
      setHexText(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const style = resolveDocStyle(theme);
  const paper = parseHex("#ffffff") ?? { r: 1, g: 1, b: 1 };
  const accentContrast = contrastRatio(parseHex(theme.primary) ?? style.primary, paper);
  const paleAccent = theme.preset !== "classic" && accentContrast < 3;
  const isDefault = theme.preset === "modern" && sameTheme(theme, DOC_THEME_DEFAULT);

  return (
    <section className="settings__form documents-theme" aria-label={t`Document theme`}>
      <SyncStateBadge pending={pending} />
      <fieldset className="documents-theme__presets" data-testid="theme-presets">
        <legend className="settings__subtitle">
          <Trans>Preset</Trans>
        </legend>
        {DOC_THEME_PRESETS.map((preset) => (
          <label key={preset} className="documents-theme__preset">
            <input
              type="radio"
              name="document-theme-preset"
              value={preset}
              checked={theme.preset === preset}
              disabled={disabled || busy}
              onChange={() => choosePreset(preset)}
              data-testid={`theme-preset-${preset}`}
            />
            <span>
              <strong>{presets[preset].name}</strong>
              <span className="ui-muted"> · {presets[preset].words}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <div className="documents-theme__colours">
        <Field
          label={t`Primary colour`}
          htmlFor={ids.primary}
          hint={t`The band, the number and the headings.`}
          error={
            paleAccent
              ? t`Too pale for text on white: the titles will print in black; the band keeps it.`
              : undefined
          }
        >
          <div className="documents-theme__colour">
            <input
              type="color"
              value={isHexColor(theme.primary) ? theme.primary : DOC_THEME_DEFAULT.primary}
              disabled={disabled || busy || theme.preset === "classic"}
              onChange={(e) => pick({ primary: e.target.value })}
              aria-label={t`Primary colour`}
              data-testid="theme-primary-picker"
            />
            <Input
              id={ids.primary}
              value={shownHex.primary}
              disabled={disabled || busy || theme.preset === "classic"}
              invalid={!isHexColor(shownHex.primary)}
              onChange={(e) => typeHex("primary", e.target.value)}
              data-testid="theme-primary"
            />
          </div>
        </Field>
        <Field
          label={t`Secondary colour`}
          htmlFor={ids.secondary}
          hint={t`Labels, hairlines and the tint of table rows.`}
        >
          <div className="documents-theme__colour">
            <input
              type="color"
              value={isHexColor(theme.secondary) ? theme.secondary : DOC_THEME_DEFAULT.secondary}
              disabled={disabled || busy || theme.preset === "classic"}
              onChange={(e) => pick({ secondary: e.target.value })}
              aria-label={t`Secondary colour`}
              data-testid="theme-secondary-picker"
            />
            <Input
              id={ids.secondary}
              value={shownHex.secondary}
              disabled={disabled || busy || theme.preset === "classic"}
              invalid={!isHexColor(shownHex.secondary)}
              onChange={(e) => typeHex("secondary", e.target.value)}
              data-testid="theme-secondary"
            />
          </div>
        </Field>
        <Field
          label={t`Font`}
          htmlFor={ids.font}
          hint={t`Source Sans and Source Serif print Cyrillic and Greek names as they are.`}
        >
          <Select
            id={ids.font}
            value={theme.font}
            disabled={disabled || busy}
            onChange={(e) => pick({ font: e.target.value as DocThemeFont })}
            data-testid="theme-font"
          >
            {DOC_THEME_FONTS.map((font) => (
              <option key={font} value={font}>
                {fonts[font]}
              </option>
            ))}
          </Select>
        </Field>
        <p className="ui-muted settings__note" data-testid="theme-swatch">
          <Trans>Band text on the band:</Trans>{" "}
          <span
            className="documents-theme__swatch"
            style={{ background: toHex(style.bandFill), color: toHex(style.bandText) }}
          >
            {org.fields.name as string}
          </span>
        </p>
      </div>

      {disabled ? (
        <p className="ui-muted">
          <Trans>Admins choose the theme; managers see it here.</Trans>
        </p>
      ) : (
        <div className="settings__form-actions">
          <Button
            variant="primary"
            disabled={busy || sameTheme(theme, saved)}
            onClick={() => void save()}
            data-testid="theme-save"
          >
            <Trans>Save</Trans>
          </Button>
          <Button
            disabled={busy || sameTheme(theme, saved)}
            onClick={() => {
              setDraft(null);
              setHexText(null);
            }}
            data-testid="theme-discard"
          >
            <Trans>Discard changes</Trans>
          </Button>
          <Button
            disabled={busy || isDefault}
            onClick={() => choosePreset("modern")}
            data-testid="theme-reset"
          >
            <Trans>Back to the default</Trans>
          </Button>
        </div>
      )}
      {error ? (
        <p className="ui-field__error" role="alert">
          {t`The change could not be saved: ${error}`}
        </p>
      ) : null}

      <Preview theme={theme} />
    </section>
  );
}

/**
 * **Machine case sheet** (contracts §155.3): the cost of a downtime hour, in the plant's currency. An
 * administrator saves it into `org.settings.downtime_hour_cost` (the other keys ride along); an
 * empty box removes the key, and the machine Case PDF then prints no such line.
 */
function CaseSheetForm({ org, disabled }: { org: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const pending = usePendingKeys().has(`org/${org.entity_id}`);
  const id = useId();
  const saved = downtimeHourCostOf(org.fields.settings);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = draft ?? costText(saved);
  const parsed = parsePurchaseCost(shown);
  let problem: string | null = null;
  if ("problem" in parsed) {
    problem =
      parsed.problem === "decimals"
        ? t`At most two decimals.`
        : t`Enter an amount such as 1200 or 1200.50.`;
  } else if (
    parsed.value !== null &&
    (parsed.value <= 0 || parsed.value > DOWNTIME_HOUR_COST_MAX)
  ) {
    problem = t`Enter an amount above zero, or leave the box empty.`;
  }
  const value = "value" in parsed ? parsed.value : null;
  const dirty = problem === null && value !== saved;
  const currency = typeof org.fields.currency === "string" ? org.fields.currency : "";

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const settings = rawSettings(org);
      if (value === null) delete settings.downtime_hour_cost;
      else settings.downtime_hour_cost = value;
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings },
      });
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="settings__form documents-theme"
      aria-label={t`Machine case sheet`}
      data-testid="case-sheet-settings"
    >
      <SyncStateBadge pending={pending} />
      <h2 className="settings__subtitle">
        <Trans>Machine case sheet</Trans>
      </h2>
      <Field
        label={currency ? t`Cost of a downtime hour (${currency})` : t`Cost of a downtime hour`}
        htmlFor={id}
        hint={t`The machine Case PDF multiplies the hours of breakdown by this amount. Leave it empty and that line is not printed.`}
        error={problem ?? undefined}
      >
        <Input
          id={id}
          inputMode="decimal"
          value={shown}
          disabled={disabled || busy}
          invalid={problem !== null}
          onChange={(e) => setDraft(e.target.value)}
          data-testid="case-cost"
        />
      </Field>
      {disabled ? (
        <p className="ui-muted">
          <Trans>Admins set the cost; managers see it here.</Trans>
        </p>
      ) : (
        <div className="settings__form-actions">
          <Button
            variant="primary"
            disabled={busy || !dirty}
            onClick={() => void save()}
            data-testid="case-cost-save"
          >
            <Trans>Save</Trans>
          </Button>
          <Button disabled={busy || draft === null} onClick={() => setDraft(null)}>
            <Trans>Discard changes</Trans>
          </Button>
        </div>
      )}
      {error ? (
        <p className="ui-field__error" role="alert">
          {t`The change could not be saved: ${error}`}
        </p>
      ) : null}
    </section>
  );
}

/** The sample page: fetched with the session, shown inline when the browser can, else handed over. */
function Preview({ theme }: { theme: DocTheme }) {
  const { t } = useLingui();
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "shown" | "unavailable" | "failed">("loading");
  const inline = typeof URL !== "undefined" && typeof URL.createObjectURL === "function";
  const path = previewPath(theme);

  useEffect(() => {
    if (!inline) {
      setState("unavailable");
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    setState("loading");
    const timer = setTimeout(() => {
      fetchServerFile(path, "sample.pdf")
        .then((file) => {
          if (!alive) return;
          objectUrl = URL.createObjectURL(file.blob);
          setUrl(objectUrl);
          setState("shown");
        })
        .catch(() => {
          if (alive) setState("failed");
        });
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, inline]);

  async function open(): Promise<void> {
    try {
      const file = await fetchServerFile(path, "sample.pdf");
      await saveBlob(file.blob, file.name);
    } catch {
      setState("failed");
    }
  }

  return (
    <div className="documents-theme__preview" data-testid="theme-preview" data-state={state}>
      <h3 className="settings__subtitle">
        <Trans>Sample</Trans>
      </h3>
      {state === "shown" && url ? (
        <iframe className="documents-theme__frame" src={url} title={t`Sample work order`} />
      ) : null}
      {state === "loading" ? (
        <p className="ui-muted">
          <Trans>Drawing the sample…</Trans>
        </p>
      ) : null}
      {state === "failed" ? (
        <p className="ui-field__error" role="alert">
          <Trans>The sample could not be drawn. Is the server reachable?</Trans>
        </p>
      ) : null}
      {canSaveFiles() ? (
        <Button onClick={() => void open()} data-testid="theme-open-sample">
          <Trans>Open the sample</Trans>
        </Button>
      ) : null}
    </div>
  );
}
