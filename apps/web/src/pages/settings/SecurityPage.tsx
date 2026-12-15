// `/settings/security` (plan 5.5): the policy the server enforces (password length, session
// life, sign-in limit) and the audit log — sign-ins and refusals, pairing, passwords and PINs,
// invites, devices, backups, restricted documents (contracts §50) — newest first, with the
// person's name from the replica.

import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Board, Button, Cell, PageHeader } from "@lkup/ui";
import { useCallback, useEffect, useState } from "react";
import { type AuditEvent, type Policy, useAdminApi } from "../../lib/admin.ts";
import { fieldString, useReplica } from "../../sync/replica.ts";
import { useAutomationAuditText } from "./automation-audit.tsx";
import { SecondFactorSettings } from "./SecondFactorSettings.tsx";
import { AdminGate, AdminTable, detailText, formatDateTime, useAdminErrorText } from "./shared.tsx";
import { useSsoAuditText } from "./sso-audit.ts";

export function SecurityPage() {
  return (
    <AdminGate>
      <SecurityScreen />
    </AdminGate>
  );
}

function SecurityScreen() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const automationText = useAutomationAuditText();
  const ssoText = useSsoAuditText();
  const people = useReplica("person");
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [p, e] = await Promise.all([api.policy(), api.listAudit()]);
      setPolicy(p);
      setEvents(e);
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  const personName = new Map(people.map((p) => [p.entity_id, fieldString(p, "name") ?? ""]));
  const whatLabels: Record<string, string> = {
    sign_in: t`Signed in`,
    sign_in_failed: t`Sign-in refused`,
    sign_in_rate_limited: t`Sign-in blocked (too many attempts)`,
    pair: t`Device paired`,
    pair_failed: t`Pairing refused`,
    pair_requested: t`Access requested`,
    pair_approved: t`Access approved`,
    pair_rejected: t`Access rejected`,
    pair_cancelled: t`Access request cancelled`,
    sign_out: t`Signed out`,
    session_revoked: t`Session revoked`,
    password_set: t`Password set`,
    password_cleared: t`Password cleared`,
    // Contracts §65.1: "Forgot password?" asked (sent or not) and a password set through the link.
    password_reset_requested: t`Password reset requested`,
    password_reset: t`Password reset by email link`,
    pin_set: t`PIN set`,
    pin_cleared: t`PIN cleared`,
    person_created: t`Person created`,
    invite_created: t`Invite created`,
    invite_deleted: t`Invite revoked`,
    node_revoked: t`Device revoked`,
    node_forgotten: t`Device forgotten`,
    snapshot: t`Backup`,
    export: t({ message: "Data exported", context: "audit event" }),
    restore: t`Restore`,
    restore_failed: t`Restore failed`,
    // Contracts §128.4: a restore cut off by a crash was undone at the next start.
    restore_rolled_back: t`Restore rolled back`,
    telegram_token_set: t`Telegram bot set`,
    telegram_token_cleared: t`Telegram bot removed`,
    telegram_linked: t`Telegram chat linked`,
    telegram_unlinked: t`Telegram chat unlinked`,
    telegram_group_link_stopped: t`Telegram link to a group stopped`,
    email_settings_set: t`Mail server set`,
    email_settings_cleared: t`Mail server removed`,
    email_test_sent: t`Test email sent`,
    // Contracts §179.3: the push relay set (the details name its host and key id) and removed.
    push_relay_set: t`Push relay set`,
    push_relay_cleared: t`Push relay removed`,
    addresses_set: t`Server addresses changed`,
    document_opened: t`Restricted document opened`,
    document_refused: t`Restricted document refused`,
    document_created: t`Restricted document added`,
    document_updated: t`Document edited`,
    document_revision_added: t`Restricted revision uploaded`,
    document_access_set: t`Document access changed`,
    document_grant_added: t`Document access granted`,
    document_grant_revoked: t`Document access revoked`,
    // Contracts §90: stations — the person who pressed, on the station's device.
    station_made: t`Device made a station`,
    station_removed: t`Station mode stopped`,
    station_sign_in: t`Signed in on a station (PIN)`,
    station_sign_in_failed: t`Station PIN refused`,
    station_rate_limited: t`Station PIN blocked (too many attempts)`,
    station_sign_out: t`Signed out on a station`,
    // Contracts §99.6: contractor links — made and revoked by a manager; opened, used, refused.
    contractor_link_created: t`Contractor link made`,
    contractor_link_revoked: t`Contractor link revoked`,
    contractor_link_opened: t`Contractor link opened`,
    contractor_link_used: t`Change through a contractor link`,
    contractor_link_refused: t`Contractor link refused`,
    contractor_link_rate_limited: t`Contractor link blocked (too many attempts)`,
    // Contracts §107.4: the requester's survey link.
    survey_link_created: t`«Did it help?» link mailed`,
    survey_link_answered: t`«Did it help?» answered by email`,
    survey_link_refused: t`«Did it help?» link refused`,
    survey_link_rate_limited: t`«Did it help?» link blocked (too many attempts)`,
    // Contracts §115.4–115.5: API tokens — made and revoked by an admin; a token refused (the
    // reason in the details) and a rate limit hit (an address or a token).
    api_token_created: t`API token made`,
    api_token_revoked: t`API token revoked`,
    api_token_refused: t`API token refused`,
    api_rate_limited: t`API blocked (too many requests)`,
    // Contracts §146.1: LineKeeper On devices — a link made and revoked by an admin, the device's first
    // hello, a call refused (the reason in the details, never the key).
    lk_device_created: t`LineKeeper device link made`,
    lk_device_revoked: t`LineKeeper device link revoked`,
    lk_device_bound: t`LineKeeper device connected`,
    lk_device_refused: t`LineKeeper device refused`,
    // Contracts §160.2: wall boards — made and revoked by an admin, a screen's secret refused (the reason in
    // the details, never the secret).
    board_created: t`Wall board made`,
    board_revoked: t`Wall board revoked`,
    board_refused: t`Wall board refused`,
    // Contracts §116.13: the outgoing webhooks.
    webhook_created: t`Webhook added`,
    webhook_updated: t`Webhook changed`,
    webhook_deleted: t`Webhook deleted`,
    webhook_paused: t`Webhook paused`,
    webhook_resumed: t`Webhook resumed`,
    webhook_secret_rotated: t`Webhook secret replaced`,
    webhook_test_sent: t`Webhook test event sent`,
    webhook_redelivered: t`Webhook delivery sent again`,
    // Contracts §118.11: custom roles made, changed or removed; a role given to a membership.
    custom_role_saved: t`Custom role saved`,
    custom_role_removed: t`Custom role removed`,
    role_assigned: t`Role assigned`,
    // Contracts §119.17 e: automation rules made, changed, deleted and reordered; a rule that
    // switched itself off (no person did it).
    automation_created: t`Automation rule made`,
    automation_updated: t`Automation rule changed`,
    automation_deleted: t`Automation rule deleted`,
    automation_reordered: t`Automation rules reordered`,
    automation_paused: t`Automation rule switched itself off`,
    // Contracts §121.11: two-step sign-in — asked, set up, turned off, reset, refused, blocked.
    second_factor_asked: t`Two-step sign-in asked`,
    second_factor_enrolled: t`Two-step sign-in set up`,
    second_factor_removed: t`Two-step sign-in turned off`,
    second_factor_reset: t`Two-step sign-in reset`,
    second_factor_failed: t`Two-step code refused`,
    second_factor_locked: t`Two-step codes blocked`,
    recovery_code_used: t`Recovery code used`,
    passkey_added: t`Passkey added`,
    passkey_removed: t`Passkey removed`,
    passkey_refused: t`Passkey refused`,
    recovery_codes_made: t`New recovery codes`,
    second_factor_policy_set: t`Two-step policy changed`,
    second_factor_failed_notice: t`Two-step warning mailed`,
    // Contracts §120.11: single sign-on — the provider set up, tested and removed; accounts linked and
    // unlinked; a sign-in refused (the reason in the details); attempts limited.
    sso_provider_saved: t`Single sign-on settings saved`,
    sso_provider_tested: t`Single sign-on tested`,
    sso_provider_deleted: t`Single sign-on removed`,
    sso_linked: t`Account linked for single sign-on`,
    sso_unlinked: t`Single sign-on account unlinked`,
    sso_sign_in_failed: t`Single sign-on refused`,
    sso_rate_limited: t`Single sign-on attempts limited`,
    // Contracts §127.4: a person removed, with what ended with them.
    person_removed: t`Person removed`,
  };
  /** Contracts §127.7: «Person removed: Pat, 3 sessions ended, 1 API token revoked». */
  const removedText = (what: string, detail: Record<string, unknown> | null): string | null => {
    if (what !== "person_removed" || !detail) return null;
    const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const sessions = count(detail.sessions_ended) + count(detail.station_sessions_ended);
    const tokens = count(detail.tokens_revoked);
    const id = typeof detail.person_id === "string" ? detail.person_id : "";
    const who = personName.get(id) ?? id.slice(-6);
    return t`Person removed: ${who}, ${plural(sessions, { one: "# session ended", other: "# sessions ended" })}, ${plural(tokens, { one: "# API token revoked", other: "# API tokens revoked" })}`;
  };
  const days = (s: number) => Math.round(s / 86_400);

  return (
    <>
      <PageHeader
        title={t`Security`}
        description={t`The rules the server enforces, and who did what.`}
        actions={
          <Button onClick={() => void load()}>
            <Trans>Refresh</Trans>
          </Button>
        }
      />
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      <SecondFactorSettings />
      <section className="settings__section" aria-labelledby="policy-title">
        <h2 id="policy-title" className="settings__title">
          <Trans>Policy</Trans>
        </h2>
        <Board columns="repeat(auto-fit, minmax(160px, 1fr))" data-testid="policy-board">
          <Cell
            label={t`Password`}
            value={policy ? <span className="ui-mono">≥ {policy.min_password_length}</span> : "—"}
            note={t`characters; technicians, managers and admins`}
          />
          <Cell
            label={t`PIN`}
            value={
              policy ? (
                <span className="ui-mono">
                  {policy.pin_digits[0]}–{policy.pin_digits[1]}
                </span>
              ) : (
                "—"
              )
            }
            note={t`digits; operators and technicians, to sign in on a station`}
          />
          <Cell
            label={t`Sessions`}
            value={policy ? <span className="ui-mono">{days(policy.session_ttl_s)} d</span> : "—"}
            note={t`sliding; revoke one under People`}
          />
          <Cell
            label={t`Sign-in attempts`}
            value={
              policy ? (
                <span className="ui-mono">
                  {policy.sign_in_attempts} / {Math.round(policy.sign_in_window_s / 60)} min
                </span>
              ) : (
                "—"
              )
            }
            note={t`per login and per address`}
          />
          <Cell
            label={t`Invites`}
            value={
              policy ? (
                <span className="ui-mono">{Math.round(policy.invite_ttl_s / 3600)} h</span>
              ) : (
                "—"
              )
            }
            note={policy ? t`default; up to ${days(policy.invite_max_ttl_s)} days` : null}
          />
          <Cell
            label={t`Offline limit`}
            value={
              policy ? (
                <span className="ui-mono">{Math.round(policy.offline_limit_s / 3600)} h</span>
              ) : (
                "—"
              )
            }
            note={t`a device signs in again after that long without contact`}
          />
        </Board>
      </section>
      <section className="settings__section" aria-labelledby="audit-title">
        <h2 id="audit-title" className="settings__title">
          <Trans>Audit log</Trans>
        </h2>
        <p className="settings__note">
          <Trans>
            The last {policy?.audit_limit ?? 200} events, newest first. The log lives on the server
            only and is never synced.
          </Trans>
        </p>
        <AdminTable
          caption={t`Audit log`}
          empty={events === null && !error ? t`Loading…` : t`Nothing recorded yet.`}
          rows={events ?? []}
          rowKey={(e) => e.id}
          columns={[
            {
              key: "at",
              header: t`When`,
              mono: true,
              render: (e) => formatDateTime(e.at, i18n.locale),
            },
            {
              key: "what",
              header: t`Event`,
              render: (e) => whatLabels[e.what] ?? e.what,
            },
            {
              key: "who",
              header: t`Who`,
              render: (e) => (e.who === null ? "—" : (personName.get(e.who) ?? e.who.slice(-6))),
            },
            {
              key: "where",
              header: t`From`,
              mono: true,
              render: (e) =>
                [e.ip, e.node ? e.node.slice(-6) : null].filter(Boolean).join(" · ") || "—",
            },
            {
              key: "detail",
              header: t`Details`,
              render: (e) => (
                <span className="security__detail">
                  {automationText(e.what, e.detail) ??
                    removedText(e.what, e.detail) ??
                    ssoText(e.what, e.detail) ??
                    detailText(e.detail)}
                </span>
              ),
            },
          ]}
        />
      </section>
    </>
  );
}
