// `/settings/automations/:id` (managers and admins; contracts §119.19): one rule in words — what
// starts it, where, only if, then, who owns it (a warning when its owner can no longer make these
// changes), how many records it is watching — with Edit, Switch on / off and Delete, **Try on a
// record** (a number resolved in the replica: what the rule would do on it, nothing is written), and
// the run log: newest first, filtered by state, a line per action with its reason, the people told
// and the work order made. Online only.

import { Trans, useLingui } from "@lingui/react/macro";
import { AUTOMATION_TRIGGERS, type AutomationEntity, type AutomationRunStatus } from "@lkup/schema";
import { Button, Dialog, EmptyState, Field, Input, PageHeader, StatusBadge } from "@lkup/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import { useAdminApi } from "../../lib/admin.ts";
import {
  type AutomationRule,
  type AutomationRun,
  type AutomationTry,
  refusalReason,
  resolveRecord,
  useAutomationApi,
} from "../../lib/automations.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { useWoLabels } from "../../lib/work-orders.tsx";
import { useLive, useRole } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { AutomationForm } from "./AutomationForm.tsx";
import {
  RuleChip,
  useActionLabels,
  useActionSentence,
  useConditionLines,
  useReasonText,
  useRepeatSentence,
  useRuleFormError,
  useRuleNames,
  useRunStatus,
  useTriggerSentence,
  useWhyText,
  Watching,
} from "./automation-parts.tsx";
import { formatDateTime, RoleGate } from "./shared.tsx";
import "./automations.css";

type Filter = "all" | AutomationRunStatus;

export function AutomationPage() {
  return (
    <RoleGate minimum="manager">
      <AutomationScreen />
    </RoleGate>
  );
}

/** The page of a record a run or a notice names; a stop has none (the machine's page is its asset's). */
function recordPath(entity: string, id: string): string | null {
  switch (entity) {
    case "request":
      return `/requests/${id}`;
    case "work_order":
      return `/work-orders/${id}`;
    case "part":
      return `/parts/${id}`;
    case "purchase_order":
      return `/purchase-orders/${id}`;
    default:
      return null;
  }
}

function AutomationScreen() {
  const { id = "" } = useParams();
  const { t, i18n } = useLingui();
  const api = useAutomationApi();
  const admin = useAdminApi();
  const online = useOnline();
  const role = useRole();
  const names = useRuleNames();
  const triggerSentence = useTriggerSentence();
  const repeatSentence = useRepeatSentence();
  const conditionLines = useConditionLines(names);
  const actionLabels = useActionLabels();
  const runStatus = useRunStatus();
  const reasonText = useReasonText();
  const formError = useRuleFormError();
  const [rule, setRule] = useState<AutomationRule | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [gone, setGone] = useState(false);
  const [webhooks, setWebhooks] = useState<ReadonlyMap<string, string>>(new Map());
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");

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

  const loadRuns = useCallback(
    async (more: string | null, which: Filter) => {
      const res = await api.runs(id, {
        status: which === "all" ? undefined : which,
        before: more,
      });
      setRuns((old) => (more ? [...old, ...res.runs] : res.runs));
      setNext(res.next);
    },
    [api, id],
  );

  const reload = useCallback(
    async (which: Filter = filter) => {
      if (!online) return;
      setError(null);
      try {
        const found = await api.get(id);
        setRule(found);
        setMissing(false);
        await loadRuns(null, which);
      } catch (e) {
        if (isSyncError(e) && e.status === 404) setMissing(true);
        else setError(fail(e));
      }
    },
    [api, fail, filter, id, loadRuns, online],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: loads on arrival and when the connection returns
  useEffect(() => {
    void reload();
  }, [id, online]);

  // The webhooks' names, for an administrator's rule that posts to one.
  useEffect(() => {
    if (role !== "admin") return;
    let live = true;
    admin
      .listWebhooks()
      .then((res) => {
        if (live) setWebhooks(new Map(res.webhooks.map((w) => [w.id, w.name])));
      })
      .catch(() => {
        // The sentence says «Unknown webhook» until the list can be read.
      });
    return () => {
      live = false;
    };
  }, [admin, role]);

  const actionSentence = useActionSentence(names, webhooks);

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

  const toggle = (): Promise<void> =>
    run(async () => {
      if (!rule) return;
      setRule(await api.update(rule.id, { active: !rule.active }));
    });

  const remove = (): Promise<void> =>
    run(async () => {
      await api.remove(id);
      setDeleting(false);
      setGone(true);
    });

  const changeFilter = (which: Filter): void => {
    setFilter(which);
    void run(() => loadRuns(null, which));
  };

  const spec = rule
    ? AUTOMATION_TRIGGERS.find(
        (s) => s.name === (rule.trigger.kind === "event" ? rule.trigger.event : rule.trigger.wait),
      )
    : undefined;

  if (gone) {
    return (
      <>
        <PageHeader title={t`Rule deleted`} />
      </>
    );
  }

  if (!rule) {
    return (
      <>
        <PageHeader title={t`Rule`} />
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
        {missing ? (
          <EmptyState
            title={<Trans>Rule not found</Trans>}
            description={
              <Trans>It may have been deleted, or it belongs to a site you do not manage.</Trans>
            }
          />
        ) : null}
      </>
    );
  }

  const siteName = rule.site_id === null ? t`All sites` : (names.sites.get(rule.site_id) ?? "—");
  const ownerName = rule.owner_name || t`Its owner`;
  const ruleName = rule.name;
  const lines = conditionLines(rule.conditions);
  const repeat = repeatSentence(rule.trigger);
  const filters: Array<[Filter, string]> = [
    ["all", t`All`],
    ["done", t`Done`],
    ["skipped", t`Skipped`],
    ["failed", t`Failed`],
    ["pending", t`Waiting`],
  ];

  return (
    <>
      <PageHeader title={rule.name} actions={<RuleChip rule={rule} />} />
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
      {!rule.owner_ok ? (
        <p
          className="settings__note automations__owner-warning"
          role="status"
          data-testid="automation-owner-warning"
        >
          <Trans>
            {ownerName} can no longer make the changes this rule makes, so it switches itself off at
            its next run. Edit and save it to become its owner.
          </Trans>
        </p>
      ) : null}

      <section className="settings__section" aria-labelledby="automation-detail-title">
        <h2 id="automation-detail-title" className="settings__title">
          <Trans>The rule</Trans>
        </h2>
        <dl className="automations__facts" data-testid="automation-facts">
          <dt>
            <Trans>When</Trans>
          </dt>
          <dd data-testid="automation-trigger-text">
            {triggerSentence(rule.trigger)}
            {repeat ? ` ${repeat}` : ""}
          </dd>
          <dt>
            <Trans>Site</Trans>
          </dt>
          <dd>{siteName}</dd>
          {rule.works_at ? (
            <>
              <dt>
                <Trans>Works at</Trans>
              </dt>
              <dd data-testid="automation-works-at">
                {rule.works_at.length > 0 ? rule.works_at.map((s) => s.name).join(", ") : "—"}
                {" — "}
                <Trans>the sites where {ownerName} has a role</Trans>
              </dd>
            </>
          ) : null}
          {lines.length > 0 ? (
            <>
              <dt>
                <Trans>Only if</Trans>
              </dt>
              <dd>
                <ul className="automations__list">
                  {lines.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </dd>
            </>
          ) : null}
          <dt>
            <Trans>Then</Trans>
          </dt>
          <dd>
            <ol className="automations__list" data-testid="automation-actions">
              {rule.actions.map((action, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the actions have no ids; their order is the key
                <li key={i}>{actionSentence(action)}</li>
              ))}
            </ol>
          </dd>
          <dt>
            <Trans>Owner</Trans>
          </dt>
          <dd data-testid="automation-owner">{rule.owner_name || "—"}</dd>
          <dt>
            <Trans>Last run</Trans>
          </dt>
          <dd>{formatDateTime(rule.last_run_at, i18n.locale)}</dd>
          {rule.trigger.kind === "wait" ? (
            <>
              <dt>
                <Trans>Watching</Trans>
              </dt>
              <dd data-testid="automation-watching">
                <Watching n={rule.watching} />
              </dd>
            </>
          ) : null}
        </dl>
        {rule.editable ? (
          <div className="automations__actions">
            <Button
              onClick={() => setEditing(true)}
              disabled={busy || !online}
              data-testid="automation-edit"
            >
              <Trans>Edit</Trans>
            </Button>
            <Button
              onClick={() => void toggle()}
              disabled={busy || !online}
              data-testid="automation-toggle"
            >
              {rule.active ? <Trans>Switch off</Trans> : <Trans>Switch on</Trans>}
            </Button>
            <Button
              variant="danger"
              onClick={() => setDeleting(true)}
              disabled={busy || !online}
              data-testid="automation-delete"
            >
              <Trans>Delete</Trans>
            </Button>
          </div>
        ) : (
          <p className="ui-muted settings__note" data-testid="automation-readonly">
            <Trans>An administrator's rule: you can read it, not change it.</Trans>
          </p>
        )}
      </section>

      {spec ? <TryOnRecord rule={rule} entity={spec.entity} /> : null}

      <section className="settings__section" aria-labelledby="automation-log-title">
        <h2 id="automation-log-title" className="settings__title">
          <Trans>Run log</Trans>
        </h2>
        <fieldset className="automations__filters">
          <legend className="ui-visually-hidden">
            <Trans>Show</Trans>
          </legend>
          {filters.map(([value, label]) => (
            <Button
              key={value}
              size="sm"
              variant={filter === value ? "primary" : "secondary"}
              aria-pressed={filter === value}
              onClick={() => changeFilter(value)}
              data-testid={`automation-filter-${value}`}
            >
              {label}
            </Button>
          ))}
        </fieldset>
        {runs.length === 0 ? (
          <p className="ui-muted settings__note" data-testid="automation-log-empty">
            <Trans>Nothing here yet.</Trans>
          </p>
        ) : (
          <ul className="automations__log" data-testid="automation-log">
            {runs.map((r) => {
              const [tone, label] = runStatus[r.status];
              const path = recordPath(r.entity, r.entity_id);
              return (
                <li key={r.id} className="automations__run" data-testid="automation-run">
                  <div className="automations__run-head">
                    <span className="automations__when">
                      {formatDateTime(r.created_at, i18n.locale)}
                    </span>
                    {path && r.record ? (
                      <Link to={path} data-testid="automation-run-record">
                        {r.record}
                      </Link>
                    ) : r.record ? (
                      <span>{r.record}</span>
                    ) : null}
                    <StatusBadge tone={tone} data-testid="automation-run-status">
                      {label}
                    </StatusBadge>
                    {r.status === "skipped" && r.error ? (
                      <span className="ui-muted">{reasonText(r.error)}</span>
                    ) : null}
                  </div>
                  <ul className="automations__run-actions">
                    {r.results.map((res, i) => {
                      const made = res.created
                        ? recordPath(res.created.entity, res.created.id)
                        : null;
                      const action = actionLabels[res.type];
                      const who = res.people.map((p) => names.people.get(p) ?? "—").join(", ");
                      const result =
                        runStatus[
                          res.status === "done"
                            ? "done"
                            : res.status === "failed"
                              ? "failed"
                              : "skipped"
                        ][1];
                      return (
                        // biome-ignore lint/suspicious/noArrayIndexKey: one line per action, in order
                        <li key={i} data-testid="automation-run-action">
                          {action}: {result}
                          {res.reason ? ` — ${reasonText(res.reason)}` : ""}
                          {who ? ` — ${who}` : ""}
                          {made ? (
                            <>
                              {" — "}
                              <Link to={made}>
                                <Trans>work order made</Trans>
                              </Link>
                            </>
                          ) : null}
                        </li>
                      );
                    })}
                    {r.status === "failed" && r.error && r.results.length === 0 ? (
                      <li className="ui-muted">{r.error}</li>
                    ) : null}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}
        {next ? (
          <Button
            onClick={() => void run(() => loadRuns(next, filter))}
            disabled={busy}
            data-testid="automation-load-more"
          >
            <Trans>Load more</Trans>
          </Button>
        ) : null}
      </section>

      {editing ? (
        <AutomationForm
          rule={rule}
          onClose={() => setEditing(false)}
          onSaved={(saved) => {
            setEditing(false);
            setRule(saved);
            void reload();
          }}
        />
      ) : null}
      {deleting ? (
        <Dialog
          title={t`Delete ${ruleName}?`}
          closeLabel={t`Cancel`}
          onClose={() => setDeleting(false)}
          busy={busy}
          data-testid="automation-delete-dialog"
          actions={
            <>
              <Button
                variant="danger"
                onClick={() => void remove()}
                disabled={busy}
                data-testid="automation-delete-confirm"
              >
                <Trans>Delete</Trans>
              </Button>
              <Button onClick={() => setDeleting(false)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The rule and its run log are deleted. What it already did to records stays.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

/** **Try on a record**: a number (or a machine, for a stop) resolved in the replica; the server judges. */
function TryOnRecord({ rule, entity }: { rule: AutomationRule; entity: AutomationEntity }) {
  const { t, i18n } = useLingui();
  const api = useAutomationApi();
  const names = useRuleNames();
  const reasonText = useReasonText();
  const whyText = useWhyText();
  const wo = useWoLabels();
  const records = useLive(entity);
  const assets = useLive("asset");
  const [text, setText] = useState("");
  const [result, setResult] = useState<AutomationTry | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const kind: Record<AutomationEntity, string> = {
    request: t`Request`,
    work_order: t`Work order`,
    downtime_event: t`Machine (its latest stop)`,
    part: t`Part`,
    purchase_order: t`Purchase order`,
  };
  const example: Record<AutomationEntity, string> = {
    request: "REQ-12",
    work_order: "WO-34",
    downtime_event: "A-100",
    part: "P-7",
    purchase_order: "PO-5",
  };

  const sentence = useMemo(
    () =>
      (a: AutomationTry["actions"][number]): string => {
        if (a.would === "skip") {
          const why = reasonText(a.reason);
          return t`Would skip: ${why}`;
        }
        const d = a.detail ?? {};
        switch (a.type) {
          case "set_category": {
            const name = names.categories.get(String(d.category_id)) ?? "—";
            return t`Would set the category ${name}`;
          }
          case "raise_priority": {
            const priority =
              wo.priority[d.priority as keyof typeof wo.priority] ?? String(d.priority);
            return t`Would raise the priority to ${priority}`;
          }
          case "assign": {
            const who = names.people.get(String(d.assignee_id)) ?? "—";
            return t`Would assign to ${who}`;
          }
          case "set_team": {
            const team = names.teams.get(String(d.team_id)) ?? "—";
            return t`Would set the team ${team}`;
          }
          case "set_due":
            return t`Would set the due time`;
          case "create_work_order": {
            const title = String(d.title ?? "");
            return t`Would create the work order ${title}`;
          }
          case "notify": {
            const people = Array.isArray(d.people)
              ? (d.people as Array<{ name: string }>).map((p) => p.name).join(", ")
              : "";
            return t`Would tell ${people}`;
          }
          default:
            return t`Would post to the webhook`;
        }
      },
    [names, reasonText, t, wo],
  );

  async function submit(): Promise<void> {
    setResult(null);
    setProblem(null);
    const found = resolveRecord(entity, text, { records, assets });
    if (found === null) {
      const what = kind[entity];
      setProblem(t`No ${what} with that number in this device's data.`);
      return;
    }
    setBusy(true);
    try {
      setResult(await api.tryOn(rule.id, { entity, id: found }));
    } catch (e) {
      setProblem(
        isSyncError(e) && e.status === 404
          ? t`That record is not available to you.`
          : t`Could not reach the server. Check the connection and try again.`,
      );
    } finally {
      setBusy(false);
    }
  }

  const firesAt = formatDateTime(result?.wait?.fires_at, i18n.locale);
  return (
    <section className="settings__section" aria-labelledby="automation-try-title">
      <h2 id="automation-try-title" className="settings__title">
        <Trans>Try on a record</Trans>
      </h2>
      <p className="ui-muted settings__note">
        <Trans>Shows what the rule would do on a record as it is now. Nothing is changed.</Trans>
      </p>
      <form
        className="automations__try"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        noValidate
      >
        <Field label={kind[entity]} htmlFor="automation-try-input">
          <Input
            id="automation-try-input"
            value={text}
            placeholder={example[entity]}
            autoComplete="off"
            onChange={(e) => setText(e.target.value)}
            data-testid="automation-try-input"
          />
        </Field>
        <Button type="submit" disabled={busy || text.trim() === ""} data-testid="automation-try">
          <Trans>Try</Trans>
        </Button>
      </form>
      {problem ? (
        <p className="ui-field__error" role="alert" data-testid="automation-try-problem">
          {problem}
        </p>
      ) : null}
      {result ? (
        <div className="automations__try-result" data-testid="automation-try-result">
          <p>
            <strong>
              {result.matches ? (
                <Trans>The rule matches this record.</Trans>
              ) : (
                <Trans>The rule does not match this record.</Trans>
              )}
            </strong>
            {result.why ? <> {whyText(result.why)}</> : null}
          </p>
          {result.wait?.fires_at ? (
            <p data-testid="automation-try-fires">
              <Trans>It would first fire at {firesAt}.</Trans>
            </p>
          ) : null}
          {result.actions.length > 0 ? (
            <ol className="automations__list" data-testid="automation-try-actions">
              {result.actions.map((a, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: one line per action, in order
                <li key={i}>{sentence(a)}</li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
