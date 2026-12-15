// `/settings/api` (contracts §115.4): the tokens other programs use to read and write LineKeeper Up
// through the REST API. A token acts as one person, with that person's roles and sites. An admin
// makes one (a name, the person it acts as, «Read only» or «Read and write», how long it lasts) and
// sees its secret exactly once, with Copy and a ready `curl`; the table never shows a secret again,
// only its name, the person, the access, who made it and when, when it ends and was last used, and
// its state. **Revoke** is immediate. The tokens live on the server only: the page asks it while
// online and says «Tokens need the server.» otherwise; nothing of it is in the replica. Under the
// table, «AI assistants (MCP)» (contracts §123.10, `ApiMcpBlock`) shows how an assistant uses a token.

import "./api-tokens.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, PageHeader, Select, StatusBadge } from "@lkup/ui";
import { useCallback, useEffect, useId, useState } from "react";
import {
  type AdminPerson,
  type ApiTokenInfo,
  type ApiTokenScope,
  type ApiTokenState,
  type MadeApiToken,
  type NewApiToken,
  useAdminApi,
} from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { getServerBase } from "../../lib/server.ts";
import { fieldString, useReplica } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { ApiMcpBlock, copyText } from "./ApiMcpBlock.tsx";
import { AdminGate, AdminTable, formatDateTime, useAdminErrorText } from "./shared.tsx";

const NAME_MAX = 80;
const EXPIRES = [30, 90, 365, "never"] as const;
type Expires = (typeof EXPIRES)[number];

export function ApiTokensPage() {
  return (
    <AdminGate>
      <ApiTokensScreen />
    </AdminGate>
  );
}

/** `https://host:port` of the server this app talks to (the page's own origin when it is the server). */
function serverOrigin(): string {
  return getServerBase() || globalThis.location?.origin || "";
}

function curlExample(token: string, origin: string): string {
  return `curl --cacert lkup-ca.pem -H "Authorization: Bearer ${token}" ${origin}/api/v1/me`;
}

function ApiTokensScreen() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const online = useOnline();
  const describe = useAdminErrorText();
  const replicaPeople = useReplica("person");
  const [tokens, setTokens] = useState<ApiTokenInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [revoking, setRevoking] = useState<ApiTokenInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const origin = serverOrigin();
  const base = `${origin}/api/v1`;
  const personName = new Map(replicaPeople.map((p) => [p.entity_id, fieldString(p, "name") ?? ""]));

  const load = useCallback(async () => {
    setError(null);
    try {
      setTokens(await api.listApiTokens());
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    if (online) void load();
  }, [online, load]);

  async function revoke(token: ApiTokenInfo): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.revokeApiToken(token.id);
      setRevoking(null);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const stateLabels: Record<ApiTokenState, [string, "run" | "warn" | "stop" | "neutral"]> = {
    active: [t`Active`, "run"],
    expired: [t`Expired`, "warn"],
    revoked: [t`Revoked`, "stop"],
    person_inactive: [t`No role`, "warn"],
  };
  const scopeLabels: Record<ApiTokenScope, string> = {
    read: t`Read only`,
    write: t`Read and write`,
  };

  return (
    <>
      <PageHeader
        title={t`API`}
        description={t`Other programs read and write LineKeeper Up through the REST API with a token. A token acts as one person, with that person's roles and sites.`}
        actions={
          online && tokens !== null ? (
            <Button variant="primary" onClick={() => setMaking(true)} data-testid="api-token-make">
              <Trans>Make a token</Trans>
            </Button>
          ) : null
        }
      />
      <div className="api-tokens__base">
        <strong>
          <Trans>Base address</Trans>
        </strong>
        <code data-testid="api-base">{base}</code>
        <Button
          size="sm"
          onClick={() => {
            void copyText(base).then(setCopied);
          }}
          data-testid="api-base-copy"
        >
          {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
        </Button>
      </div>
      <p className="api-tokens__links">
        <a
          href={`${base}/openapi.json`}
          target="_blank"
          rel="noreferrer"
          data-testid="api-openapi-link"
        >
          <Trans>API description (OpenAPI 3.1)</Trans>
        </a>
        <a href={`${origin}/api/trust/ca.pem`} download data-testid="api-ca-link">
          <Trans>Server certificate</Trans>
        </a>
      </p>
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      {!online ? (
        <p className="ui-muted settings__note" role="status" data-testid="api-tokens-offline">
          <Trans>Tokens need the server.</Trans>
        </p>
      ) : (
        <section data-testid="api-tokens" aria-label={t`API tokens`}>
          <AdminTable
            caption={t`API tokens`}
            empty={
              tokens === null && !error ? (
                t`Loading…`
              ) : (
                <span data-testid="api-tokens-empty">
                  <Trans>
                    No tokens yet. Make one for the program that needs to read or write.
                  </Trans>
                </span>
              )
            }
            rows={tokens ?? []}
            rowKey={(r) => r.id}
            columns={[
              {
                key: "name",
                header: t`Name`,
                render: (r) => (
                  <span data-testid="api-token-row" data-state={r.state} data-id={r.id}>
                    <strong>{r.name}</strong>
                    <span className="ui-mono api-tokens__sub ui-muted">{`lkup_${r.hint}…`}</span>
                  </span>
                ),
              },
              { key: "person", header: t`Acts as`, render: (r) => r.person_name || r.person_id },
              {
                key: "scope",
                header: t`Access`,
                render: (r) => (
                  <>
                    {scopeLabels[r.scope]}
                    {r.assistant_writes ? (
                      <span
                        className="api-tokens__tag ui-mono"
                        data-testid="api-token-assistant-tag"
                      >
                        <Trans>assistant writes</Trans>
                      </span>
                    ) : null}
                  </>
                ),
              },
              {
                key: "made",
                header: t`Made`,
                render: (r) => {
                  const by = personName.get(r.created_by) ?? "";
                  const at = formatDateTime(r.created_at, i18n.locale);
                  return by ? t`${by}, ${at}` : at;
                },
              },
              {
                key: "expires",
                header: t`Expires`,
                render: (r) =>
                  r.expires_at === null ? t`Never` : formatDateTime(r.expires_at, i18n.locale),
              },
              {
                key: "used",
                header: t`Last used`,
                render: (r) =>
                  r.last_used_at === null
                    ? t`Not used yet`
                    : formatDateTime(r.last_used_at, i18n.locale),
              },
              {
                key: "state",
                header: t`State`,
                phone: "meta",
                render: (r) => {
                  const [label, tone] = stateLabels[r.state] ?? [r.state, "neutral"];
                  return <StatusBadge tone={tone}>{label}</StatusBadge>;
                },
              },
              {
                key: "actions",
                header: t`Actions`,
                actions: true,
                align: "end",
                render: (r) =>
                  r.revoked_at === null ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => setRevoking(r)}
                      data-testid="api-token-revoke"
                    >
                      <Trans>Revoke</Trans>
                    </Button>
                  ) : null,
              },
            ]}
          />
        </section>
      )}
      <h2 className="settings__subtitle">
        <Trans>Try it</Trans>
      </h2>
      <p className="ui-muted settings__note">
        <Trans>
          Download the server certificate once, then call the API with the token. Without
          Idempotency-Key a retried POST makes a second record.
        </Trans>
      </p>
      <code className="api-tokens__curl" data-testid="api-curl-static">
        {curlExample("lkup_…", origin)}
      </code>
      {online ? <ApiMcpBlock origin={origin} /> : null}
      {making ? (
        <MakeDialog
          origin={origin}
          onClose={() => {
            setMaking(false);
            void load();
          }}
        />
      ) : null}
      {revoking ? (
        <Dialog
          title={t`Revoke “${revoking.name}”?`}
          closeLabel={t`Cancel`}
          onClose={() => setRevoking(null)}
          busy={busy}
          data-testid="api-token-revoke-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => void revoke(revoking)}
                data-testid="api-token-revoke-confirm"
              >
                <Trans>Revoke</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setRevoking(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>Programs that use it stop at once.</Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

function MakeDialog({ origin, onClose }: { origin: string; onClose: () => void }) {
  const { t } = useLingui();
  const api = useAdminApi();
  const ids = {
    name: useId(),
    person: useId(),
    scope: useId(),
    assistantHint: useId(),
    assistantLimit: useId(),
    expires: useId(),
    value: useId(),
  };
  const [people, setPeople] = useState<AdminPerson[] | null>(null);
  const [name, setName] = useState("");
  const [personId, setPersonId] = useState("");
  const [scope, setScope] = useState<ApiTokenScope>("read");
  // Contracts §123.12 (4): off unless the admin turns it on, and only a «Read and write» token has it
  const [assistantWrites, setAssistantWrites] = useState(false);
  const [expires, setExpires] = useState<Expires>(365);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<MadeApiToken | null>(null);
  const [copied, setCopied] = useState(false);
  // Decision 11a: a token for an administrator (`role` is the highest role) always expires.
  const mustExpire = (people ?? []).find((p) => p.person_id === personId)?.role === "admin";
  const expiresShown: Expires = mustExpire && expires === "never" ? 365 : expires;

  useEffect(() => {
    let live = true;
    api
      .listPeople()
      .then((all) => {
        if (live) setPeople(all.filter((p) => p.role !== null));
      })
      .catch(() => {
        if (live) setPeople([]);
      });
    return () => {
      live = false;
    };
  }, [api]);

  const errorText = (code: string | null): string => {
    switch (code) {
      case "person_not_eligible":
        return t`That person cannot have a token: only staff with a role can.`;
      case "person_not_found":
        return t`That person is not available any more.`;
      case "too_many_tokens":
        return t`There are 50 active tokens already. Revoke one first.`;
      case null:
        return t`Could not reach the server. Check the connection and try again.`;
      default:
        return t`The server refused the request (${code}).`;
    }
  };

  async function save(): Promise<void> {
    if (busy) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setProblem(t`Give the token a name.`);
      return;
    }
    if (trimmed.length > NAME_MAX) {
      setProblem(t`At most ${NAME_MAX} characters.`);
      return;
    }
    if (personId === "") {
      setProblem(t`Choose the person it acts as.`);
      return;
    }
    setBusy(true);
    setProblem(null);
    const input: NewApiToken = {
      name: trimmed,
      person_id: personId,
      scope,
      ...(scope === "write" ? { assistant_writes: assistantWrites } : {}),
      expires_days: expiresShown === "never" ? null : expiresShown,
    };
    try {
      const created = await api.createApiToken(input);
      setMade(created);
    } catch (e) {
      setProblem(errorText(isSyncError(e) ? e.code : null));
    } finally {
      setBusy(false);
    }
  }

  if (made) {
    const curl = curlExample(made.token, origin);
    return (
      <Dialog
        title={t`The token for “${made.name}”`}
        onClose={onClose}
        closeLabel={t`Close`}
        data-testid="api-token-made"
        actions={
          <>
            <Button
              variant="primary"
              onClick={() => void copyText(made.token).then(setCopied)}
              data-testid="api-token-copy"
            >
              {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
            </Button>
            <Button onClick={onClose} data-testid="api-token-done">
              <Trans>Done</Trans>
            </Button>
          </>
        }
      >
        <Field
          label={t`Token`}
          htmlFor={ids.value}
          hint={t`Shown once. Revoke it and make a new one if it is lost.`}
        >
          <Input
            id={ids.value}
            readOnly
            value={made.token}
            onFocus={(e) => e.currentTarget.select()}
            data-testid="api-token-value"
          />
        </Field>
        <code className="api-tokens__curl" data-testid="api-token-curl">
          {curl}
        </code>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={t`Make a token`}
      onClose={onClose}
      closeLabel={t`Cancel`}
      busy={busy}
      data-testid="api-token-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void save()}
            data-testid="api-token-save"
          >
            <Trans>Make the token</Trans>
          </Button>
          <Button disabled={busy} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <Field label={t`Name`} htmlFor={ids.name} hint={t`What uses it, for example “ERP sync”.`}>
        <Input
          id={ids.name}
          value={name}
          maxLength={NAME_MAX}
          onChange={(e) => setName(e.target.value)}
          data-testid="api-token-name"
        />
      </Field>
      <Field label={t`Acts as`} htmlFor={ids.person}>
        <Select
          id={ids.person}
          value={personId}
          onChange={(e) => {
            setPersonId(e.target.value);
            // an administrator cannot have «Never»: what was chosen becomes a year
            const next = (people ?? []).find((p) => p.person_id === e.target.value);
            if (next?.role === "admin" && expires === "never") setExpires(365);
          }}
          data-testid="api-token-person"
        >
          <option value="">{t`Choose a person`}</option>
          {(people ?? []).map((p) => (
            <option key={p.person_id} value={p.person_id}>
              {p.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Access`} htmlFor={ids.scope}>
        <Select
          id={ids.scope}
          value={scope}
          onChange={(e) => {
            const next = e.target.value as ApiTokenScope;
            setScope(next);
            if (next === "read") setAssistantWrites(false);
          }}
          data-testid="api-token-scope"
        >
          <option value="read">{t`Read only`}</option>
          <option value="write">{t`Read and write`}</option>
        </Select>
      </Field>
      {scope === "write" ? (
        <div className="api-tokens__assistant">
          <label className="settings__check">
            <input
              type="checkbox"
              checked={assistantWrites}
              onChange={(e) => setAssistantWrites(e.target.checked)}
              aria-describedby={`${ids.assistantHint} ${ids.assistantLimit}`}
              data-testid="api-token-assistant-writes"
            />
            <Trans>AI assistants may make changes with this token</Trans>
          </label>
          <p
            className="ui-muted settings__note"
            id={ids.assistantHint}
            data-testid="api-token-assistant-writes-hint"
          >
            <Trans>
              Leave this off for scripts and integrations. With it on, an assistant connected with
              this token can create and change records.
            </Trans>
          </p>
          <p
            className="ui-muted settings__note"
            id={ids.assistantLimit}
            data-testid="api-token-assistant-writes-limit"
          >
            <Trans>
              This only decides which tools an assistant is offered. An assistant that holds a “Read
              and write” token can still write through the REST API if it can run commands; only a
              “Read only” token stops it.
            </Trans>
          </p>
        </div>
      ) : null}
      <Field
        label={t`Expires`}
        htmlFor={ids.expires}
        hint={mustExpire ? t`A token for an administrator always expires.` : undefined}
      >
        <Select
          id={ids.expires}
          value={String(expiresShown)}
          onChange={(e) => {
            const v = e.target.value;
            setExpires(v === "never" ? "never" : (Number(v) as Expires));
          }}
          data-testid="api-token-expires"
        >
          <option value="30">{t`In 30 days`}</option>
          <option value="90">{t`In 90 days`}</option>
          <option value="365">{t`In a year`}</option>
          {mustExpire ? null : <option value="never">{t`Never`}</option>}
        </Select>
      </Field>
      {problem ? (
        <p className="ui-field__error" role="alert">
          {problem}
        </p>
      ) : null}
    </Dialog>
  );
}
