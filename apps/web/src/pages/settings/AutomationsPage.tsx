// `/settings/automations` (managers and admins; contracts §119.19): the rules that route requests,
// assign work and escalate what waits. One row per rule in the order they are tried — Up and Down
// for the rules the person may change, the name, the site, the trigger in words, how many actions,
// the switch, a chip with the state, the last run and how many records it is watching. A manager
// sees an administrator's organization-wide rule without controls. New rule, and From a preset.
// The rules are server-only rows: the page works online, offline it says so.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, EmptyState, PageHeader } from "@lkup/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { WebhookReader } from "../../lib/admin.ts";
import {
  type AutomationRule,
  type AutomationRuleInput,
  PRESET_IDS,
  type PresetId,
  presetInput,
  refusalReason,
  useAutomationApi,
} from "../../lib/automations.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { useSync } from "../../sync/context.tsx";
import { isSyncError } from "../../sync/transport.ts";
import { AutomationForm } from "./AutomationForm.tsx";
import {
  RuleChip,
  usePresetNames,
  useRuleFormError,
  useRuleNames,
  useTriggerSentence,
  Watching,
} from "./automation-parts.tsx";
import { AdminTable, formatDateTime, RoleGate } from "./shared.tsx";
import { ReaderNotice } from "./WebhooksPage.tsx";
import "./automations.css";

/** «3 actions». */
function ActionCount({ n }: { n: number }) {
  return <Plural value={n} one="# action" other="# actions" />;
}

export function AutomationsPage() {
  return (
    <RoleGate minimum="manager">
      <AutomationsScreen />
    </RoleGate>
  );
}

function AutomationsScreen() {
  const { t, i18n } = useLingui();
  const api = useAutomationApi();
  const online = useOnline();
  const sync = useSync();
  const names = useRuleNames();
  const sentence = useTriggerSentence();
  const presetNames = usePresetNames();
  const formError = useRuleFormError();
  const [rules, setRules] = useState<AutomationRule[] | null>(null);
  const [reader, setReader] = useState<WebhookReader | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ start: AutomationRuleInput | null } | null>(null);
  const [choosing, setChoosing] = useState(false);

  const fail = useCallback(
    (e: unknown): string => {
      if (isSyncError(e)) {
        const reason = refusalReason(e);
        return formError(e.status, e.code, reason);
      }
      return t`Could not reach the server. Check the connection and try again.`;
    },
    [formError, t],
  );

  // The wording is rebuilt every render; the load must not be, or it would run again after each one.
  const failRef = useRef(fail);
  failRef.current = fail;
  const load = useCallback(async () => {
    if (!online) return;
    setError(null);
    try {
      const res = await api.list();
      setRules(res.rules);
      setReader(res.reader);
    } catch (e) {
      setError(failRef.current(e));
    }
  }, [api, online]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(fail(e));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (rule: AutomationRule): Promise<void> =>
    run(async () => {
      await api.update(rule.id, { active: !rule.active });
      await load();
    });

  /** Moves a rule one place among the rules the person may change; the others keep their places. */
  const move = (rule: AutomationRule, by: -1 | 1): Promise<void> =>
    run(async () => {
      const mine = (rules ?? []).filter((r) => r.editable).map((r) => r.id);
      const at = mine.indexOf(rule.id);
      const to = at + by;
      if (at < 0 || to < 0 || to >= mine.length) return;
      const next = [...mine];
      next.splice(at, 1);
      next.splice(to, 0, rule.id);
      setRules(await api.order(next));
    });

  const now = Date.now() + sync.clockOffsetMs;
  const siteName = (siteId: string | null): string =>
    siteId === null ? t`All sites` : (names.sites.get(siteId) ?? "—");
  const mine = (rules ?? []).filter((r) => r.editable).map((r) => r.id);

  function startPreset(id: PresetId): void {
    setChoosing(false);
    // The form picks the site: all sites for an administrator, the first site a manager leads.
    setEditing({ start: presetInput(id, presetNames[id].name, null) });
  }

  return (
    <>
      <PageHeader
        title={t`Automations`}
        description={t`Rules that route requests, assign work and escalate what waits.`}
        actions={
          <>
            <Button
              variant="primary"
              onClick={() => setEditing({ start: null })}
              disabled={!online}
              data-testid="automation-new"
            >
              <Trans>New rule</Trans>
            </Button>
            <Button
              onClick={() => setChoosing(true)}
              disabled={!online}
              data-testid="automation-preset"
            >
              <Trans>From a preset</Trans>
            </Button>
          </>
        }
      />
      {!online ? (
        <p className="ui-muted settings__note" data-testid="automations-offline">
          <Trans>Automations are kept on the server: connect to see or change them.</Trans>
        </p>
      ) : null}
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      {reader ? <ReaderNotice reader={reader} now={now} /> : null}
      {rules ? (
        <AdminTable
          caption={t`Automations`}
          rows={rules}
          rowKey={(r) => r.id}
          empty={
            <EmptyState
              title={<Trans>No rules yet</Trans>}
              description={
                <Trans>
                  A rule watches for something to happen, or for something to wait too long, and
                  then sets a category, assigns work, raises a priority or tells people.
                </Trans>
              }
            />
          }
          columns={[
            {
              key: "order",
              header: t`Order`,
              phone: "hide",
              render: (r) => {
                const ruleName = r.name;
                return r.editable ? (
                  <span className="automations__order">
                    <Button
                      size="sm"
                      aria-label={t`Move ${ruleName} up`}
                      disabled={busy || mine.indexOf(r.id) <= 0}
                      onClick={() => void move(r, -1)}
                      data-testid="automation-up"
                    >
                      ↑
                    </Button>
                    <Button
                      size="sm"
                      aria-label={t`Move ${ruleName} down`}
                      disabled={busy || mine.indexOf(r.id) === mine.length - 1}
                      onClick={() => void move(r, 1)}
                      data-testid="automation-down"
                    >
                      ↓
                    </Button>
                  </span>
                ) : (
                  <span className="ui-muted" data-testid="automation-readonly">
                    <Trans>An administrator's rule</Trans>
                  </span>
                );
              },
            },
            {
              key: "name",
              header: t`Name`,
              phone: "title",
              render: (r) => (
                <Link to={`/settings/automations/${r.id}`} data-testid="automation-row">
                  {r.name}
                </Link>
              ),
            },
            {
              key: "site",
              header: t`Site`,
              render: (r) => {
                const ownerName = r.owner_name || t`its owner`;
                return (
                  <>
                    {siteName(r.site_id)}
                    {r.site_id === null && !r.works_everywhere ? (
                      <small
                        className="ui-muted automations__scope"
                        data-testid="automation-scope-note"
                      >
                        <Trans>Only where {ownerName} has a role</Trans>
                      </small>
                    ) : null}
                  </>
                );
              },
            },
            {
              key: "trigger",
              header: t`When`,
              render: (r) => sentence(r.trigger),
            },
            {
              key: "actions",
              header: t`Then`,
              render: (r) => <ActionCount n={r.actions.length} />,
            },
            {
              key: "state",
              header: t`State`,
              phone: "meta",
              render: (r) => {
                const ruleName = r.name;
                return (
                  <span className="settings__badges">
                    <RuleChip rule={r} />
                    {r.editable ? (
                      <label className="settings__check">
                        <input
                          type="checkbox"
                          checked={r.active}
                          disabled={busy}
                          aria-label={t`Switch ${ruleName} on or off`}
                          onChange={() => void toggle(r)}
                          data-testid="automation-switch"
                        />
                      </label>
                    ) : null}
                  </span>
                );
              },
            },
            {
              key: "last",
              header: t`Last run`,
              render: (r) => formatDateTime(r.last_run_at, i18n.locale),
            },
            {
              key: "watching",
              header: t`Watching`,
              render: (r) =>
                r.trigger.kind === "wait" ? (
                  <span data-testid="automation-watching">
                    <Watching n={r.watching} />
                  </span>
                ) : (
                  "—"
                ),
            },
          ]}
        />
      ) : null}
      {choosing ? (
        <Dialog
          title={t`From a preset`}
          closeLabel={t`Cancel`}
          onClose={() => setChoosing(false)}
          data-testid="automation-presets"
          actions={
            <Button onClick={() => setChoosing(false)}>
              <Trans>Cancel</Trans>
            </Button>
          }
        >
          <p className="ui-muted">
            <Trans>A preset fills in the form. Nothing is saved until you press Add rule.</Trans>
          </p>
          <ul className="automations__presets">
            {PRESET_IDS.map((id) => (
              <li key={id}>
                <Button
                  className="automations__preset"
                  onClick={() => startPreset(id)}
                  data-testid={`automation-preset-${id}`}
                >
                  <strong>{presetNames[id].name}</strong>
                  <span className="ui-muted">{presetNames[id].hint}</span>
                </Button>
              </li>
            ))}
          </ul>
        </Dialog>
      ) : null}
      {editing ? (
        <AutomationForm
          rule={null}
          start={editing.start}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      ) : null}
    </>
  );
}
