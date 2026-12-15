// `/settings/devices` (plan 5.5, 5.8, 5.11; contracts §10, §26, §32): first the devices waiting for
// approval — phones and browsers that asked for access without an invite — with Approve (for an
// existing person or a new one) and Reject, and under them the recent decisions (a request the
// device withdrew is "Cancelled by the device"); then every node the server knows — phones, browsers,
// stations, the server itself — with its person, last contact and the unsynced count it
// reported. Revoke ends its sessions; Forget also wipes the device on its next contact, so the
// dialog says what would be lost. This browser's own node cannot be forgotten from itself.
// Contracts §90: any paired device — this one too — can be made a station of a site («Make this a
// station»), and back; the Stations block sets what a station shows and its idle sign-out.
// Contracts §160.6: under it, Wall boards — the screens on the shop floor that need no sign-in.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ROLES, type Role } from "@lkup/schema";
import {
  Button,
  Dialog,
  Field,
  Input,
  PageHeader,
  Select,
  StatusBadge,
  type StatusTone,
} from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  type AdminNode,
  type AdminNodeKind,
  type AdminPairRequest,
  type PairApproval,
  type PairRequestStatus,
  useAdminApi,
} from "../../lib/admin.ts";
import { useModuleEnabled } from "../../lib/modules.ts";
import { useSync } from "../../sync/context.tsx";
import { fieldString, isRole, useLive, usePendingKeys, useReplica } from "../../sync/replica.ts";
import { BoardsSection } from "./BoardsSection.tsx";
import { StationSetting } from "./StationSetting.tsx";
import {
  AdminGate,
  AdminTable,
  formatDateTime,
  useAdminErrorText,
  useRoleLabels,
  useViewerHint,
} from "./shared.tsx";

type Action = { kind: "revoke" | "forget"; node: AdminNode };

export function DevicesPage() {
  return (
    <AdminGate>
      <DevicesScreen />
    </AdminGate>
  );
}

function DevicesScreen() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const sync = useSync();
  const people = useReplica("person");
  const [nodes, setNodes] = useState<AdminNode[] | null>(null);
  const [requests, setRequests] = useState<AdminPairRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [approving, setApproving] = useState<AdminPairRequest | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ownId = sync.node?.node_id ?? null;
  // Contracts §90: the device being made a station, and the site picked for it.
  const [making, setMaking] = useState<AdminNode | null>(null);
  const [stationSite, setStationSite] = useState("");
  const stationsOn = useModuleEnabled("stations");
  const sites = useLive("site");
  const orgs = useLive("org");
  const pendingKeys = usePendingKeys();
  const siteName = new Map(sites.map((s) => [s.entity_id, fieldString(s, "name") ?? ""]));

  // Both lists at once; one message for the page when either fails (the server is one).
  const load = useCallback(async () => {
    setError(null);
    const [pairs, all] = await Promise.allSettled([api.listPairRequests(), api.listNodes()]);
    if (pairs.status === "fulfilled") setRequests(pairs.value);
    if (all.status === "fulfilled") setNodes(all.value);
    const failed = [pairs, all].find((r) => r.status === "rejected");
    if (failed) setError(describe(failed.reason));
  }, [api, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  const kindLabels: Record<AdminNodeKind, string> = {
    phone: t`Phone`,
    browser: t`Browser`,
    station: t`Station`,
    server: t`Server`,
    cloud: t`Cloud`,
    signer: t`Contractor links`,
    // Contracts §115.1: the node of an API token; revoked on Settings → API only.
    api_token: t`API token`,
  };
  const personName = new Map(people.map((p) => [p.entity_id, fieldString(p, "name") ?? ""]));

  function label(node: AdminNode): string {
    return node.label ?? kindLabels[node.kind] ?? node.kind;
  }

  async function confirm(): Promise<void> {
    if (!action) return;
    setBusy(true);
    setError(null);
    try {
      if (action.kind === "revoke") await api.revokeNode(action.node.node_id);
      else await api.forgetNode(action.node.node_id);
      setAction(null);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const rows = [...(nodes ?? [])].sort((a, b) => {
    const seen = (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0);
    return seen !== 0 ? seen : b.created_at - a.created_at;
  });
  const pending = (requests ?? []).filter((r) => r.status === "pending");
  const decided = (requests ?? []).filter((r) => r.status !== "pending");
  const now = Date.now() + sync.clockOffsetMs;
  const outcomes: Record<Exclude<PairRequestStatus, "pending">, [StatusTone, string]> = {
    approved: ["warn", t`Approved, waiting for the device`],
    claimed: ["run", t`Approved and signed in`],
    rejected: ["stop", t`Rejected`],
    expired: ["neutral", t`Expired`],
    cancelled: ["neutral", t`Cancelled by the device`],
  };

  async function makeStation(): Promise<void> {
    if (!making || stationSite === "") return;
    setBusy(true);
    setError(null);
    try {
      await api.makeStation(making.node_id, stationSite);
      if (making.node_id === ownId) {
        // This device's session has just ended: the session check answers `node_station`, and
        // the provider switches the device to the station screen.
        await sync.checkConnection().catch(() => undefined);
        return;
      }
      const name = label(making);
      setMaking(null);
      setNotice(t`${name} is a station now. People of the site sign in on it with their PIN.`);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function stopStation(node: AdminNode): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.removeStation(node.node_id);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function rejectRequest(request: AdminPairRequest): Promise<void> {
    setBusy(true);
    setNotice(null);
    let failure: string | null = null;
    try {
      await api.rejectPairRequest(request.id);
      setNotice(t`Request from ${request.name} rejected.`);
    } catch (e) {
      failure = describe(e);
    } finally {
      setBusy(false);
    }
    await load();
    if (failure) setError(failure);
  }

  return (
    <>
      <PageHeader
        title={t`Devices`}
        description={t`Phones and browsers paired with this server, and what they still have to send.`}
        actions={
          <Button onClick={() => void load()} disabled={busy}>
            <Trans>Refresh</Trans>
          </Button>
        }
      />
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      <section
        className="settings__section"
        aria-labelledby="pending-devices-title"
        data-testid="pending-devices"
      >
        <h2 id="pending-devices-title" className="settings__title">
          <Trans>Pending devices</Trans>
        </h2>
        <p className="ui-muted settings__note">
          <Trans>
            Phones and browsers that asked for access without an invite. Approve one for a person
            and it signs in by itself; reject the ones you do not know.
          </Trans>
        </p>
        {notice ? (
          <p className="settings__note" role="status">
            {notice}
          </p>
        ) : null}
        <AdminTable
          caption={t`Pending devices`}
          empty={
            requests !== null ? t`No devices are waiting for approval.` : error ? "—" : t`Loading…`
          }
          rows={pending}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "name",
              header: t`Name`,
              render: (r) => (
                <span className="pending__who">
                  <strong>{r.name}</strong>
                  {r.note ? <span className="ui-muted">{r.note}</span> : null}
                </span>
              ),
            },
            {
              key: "device",
              header: t`Device`,
              phone: "meta",
              render: (r) => r.label ?? kindLabels[r.kind] ?? r.kind,
            },
            { key: "ip", header: t`Address`, mono: true, render: (r) => r.ip ?? "—" },
            {
              key: "age",
              header: t`Asked`,
              render: (r) => (
                <span title={formatDateTime(r.created_at, i18n.locale)}>
                  {formatAge(r.created_at, now, i18n.locale)}
                </span>
              ),
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              align: "end",
              render: (r) => (
                <span className="settings__row-actions">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => {
                      setNotice(null);
                      setApproving(r);
                    }}
                  >
                    <Trans>Approve</Trans>
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => void rejectRequest(r)}
                  >
                    <Trans>Reject</Trans>
                  </Button>
                </span>
              ),
            },
          ]}
        />
        {decided.length > 0 ? (
          <details className="fold" data-testid="decided-requests">
            <summary>
              <Trans>Recent decisions</Trans>
            </summary>
            <AdminTable
              caption={t`Recent decisions`}
              empty="—"
              rows={decided}
              rowKey={(r) => r.id}
              columns={[
                { key: "name", header: t`Name`, render: (r) => <strong>{r.name}</strong> },
                {
                  key: "device",
                  header: t`Device`,
                  render: (r) => r.label ?? kindLabels[r.kind] ?? r.kind,
                },
                {
                  key: "outcome",
                  header: t`Outcome`,
                  phone: "meta",
                  render: (r) => {
                    const [tone, text] = outcomes[r.status as keyof typeof outcomes] ?? [
                      "neutral",
                      r.status,
                    ];
                    return <StatusBadge tone={tone}>{text}</StatusBadge>;
                  },
                },
                {
                  key: "when",
                  header: t`When`,
                  phone: "end",
                  render: (r) => {
                    const at = r.decided_at ?? r.expires_at;
                    return (
                      <span title={formatDateTime(at, i18n.locale)}>
                        {formatAge(at, now, i18n.locale)}
                      </span>
                    );
                  },
                },
              ]}
            />
          </details>
        ) : null}
      </section>
      <h2 className="settings__title">
        <Trans>Paired devices</Trans>
      </h2>
      <AdminTable
        caption={t`Devices`}
        empty={nodes === null && !error ? t`Loading…` : t`No devices yet.`}
        rows={rows}
        rowKey={(n) => n.node_id}
        columns={[
          {
            key: "device",
            header: t`Device`,
            render: (n) => (
              <span className="settings__badges">
                {label(n)}
                {n.node_id === ownId ? (
                  <StatusBadge tone="run">{t`This device`}</StatusBadge>
                ) : null}
              </span>
            ),
          },
          {
            key: "kind",
            header: t`Kind`,
            render: (n) =>
              n.station_site_id ? (
                <StatusBadge tone="run" data-testid="station-badge">
                  {t`Station · ${siteName.get(n.station_site_id) ?? ""}`}
                </StatusBadge>
              ) : (
                (kindLabels[n.kind] ?? n.kind)
              ),
          },
          {
            key: "person",
            header: t`Person`,
            phone: "meta",
            render: (n) =>
              n.person_id === null ? "—" : (personName.get(n.person_id) ?? n.person_id.slice(-6)),
          },
          {
            key: "seen",
            header: t`Last contact`,
            mono: true,
            render: (n) => formatDateTime(n.last_seen_at, i18n.locale),
          },
          {
            key: "unsynced",
            header: t`Unsynced`,
            mono: true,
            align: "end",
            render: (n) => String(n.last_unsynced ?? 0),
          },
          {
            key: "state",
            header: t`State`,
            phone: "end",
            render: (n) =>
              n.forgotten_at !== null ? (
                <StatusBadge tone="stop">{t`Forgotten`}</StatusBadge>
              ) : n.revoked_at !== null ? (
                <StatusBadge tone="warn">{t`Revoked`}</StatusBadge>
              ) : (
                <StatusBadge tone="run">{t`Active`}</StatusBadge>
              ),
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            align: "end",
            render: (n) =>
              // Contracts §99.1: the signer node is the server's, like its own node; an API token's
              // node (§115.1) has no buttons either: tokens are revoked on Settings → API.
              n.kind === "server" ||
              n.kind === "cloud" ||
              n.kind === "signer" ||
              n.kind === "api_token" ||
              n.forgotten_at !== null ? null : (
                <span className="settings__row-actions">
                  {/* Contracts §90: a station and back; this device too. */}
                  {/* Contracts §95.1: making a station waits for the Stations module; a station
                      that exists can always stop. */}
                  {n.revoked_at !== null ? null : n.station_site_id ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void stopStation(n)}
                      data-testid="station-stop"
                    >
                      <Trans>Stop station mode</Trans>
                    </Button>
                  ) : !stationsOn ? null : (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        setNotice(null);
                        setStationSite(sites.length === 1 ? (sites[0]?.entity_id ?? "") : "");
                        setMaking(n);
                      }}
                      data-testid="station-make"
                    >
                      {n.node_id === ownId ? (
                        <Trans>Make this a station</Trans>
                      ) : (
                        <Trans>Make a station</Trans>
                      )}
                    </Button>
                  )}
                  {n.node_id === ownId ? null : (
                    <>
                      {n.revoked_at === null ? (
                        <Button size="sm" onClick={() => setAction({ kind: "revoke", node: n })}>
                          <Trans>Revoke</Trans>
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => setAction({ kind: "forget", node: n })}
                      >
                        <Trans>Forget</Trans>
                      </Button>
                    </>
                  )}
                </span>
              ),
          },
        ]}
      />
      {orgs[0] && stationsOn ? (
        <section className="settings__section" aria-labelledby="stations-title">
          <h2 id="stations-title" className="settings__title">
            <Trans>Stations</Trans>
          </h2>
          <p className="ui-muted settings__note">
            <Trans>
              A station is a shared tablet at a line: people of its site sign in with their PIN, one
              at a time, and see only their work at that site. It needs the server to sign someone
              in.
            </Trans>
          </p>
          <StationSetting org={orgs[0]} pending={pendingKeys.has(`org/${orgs[0].entity_id}`)} />
        </section>
      ) : null}
      {/* Contracts §160.6: the screens on the shop floor that need no sign-in. */}
      <BoardsSection
        sites={sites.map((site) => ({
          id: site.entity_id,
          name: siteName.get(site.entity_id) ?? "",
        }))}
      />
      {making ? (
        <Dialog
          title={t`Make ${label(making)} a station?`}
          closeLabel={t`Cancel`}
          onClose={() => setMaking(null)}
          busy={busy}
          data-testid="station-dialog"
          actions={
            <>
              <Button
                variant="primary"
                onClick={() => void makeStation()}
                disabled={busy || stationSite === ""}
                data-testid="station-confirm"
              >
                <Trans>Make a station</Trans>
              </Button>
              <Button onClick={() => setMaking(null)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <Field label={t`Site`} htmlFor="station-site">
            <Select
              id="station-site"
              value={stationSite}
              onChange={(e) => setStationSite(e.target.value)}
              data-testid="station-site-select"
            >
              <option value="">{t`Choose a site`}</option>
              {sites.map((site) => (
                <option key={site.entity_id} value={site.entity_id}>
                  {siteName.get(site.entity_id)}
                </option>
              ))}
            </Select>
          </Field>
          <p>
            {making.node_id === ownId ? (
              <Trans>
                You are signed out on this device now. It shows the station screen, where people of
                the site sign in with their PIN.
              </Trans>
            ) : (
              <Trans>
                Whoever is signed in on it is signed out now. Operators and technicians of the site
                sign in on it with their PIN.
              </Trans>
            )}
          </p>
        </Dialog>
      ) : null}
      {approving ? (
        <ApproveDialog
          request={approving}
          deviceLabel={approving.label ?? kindLabels[approving.kind] ?? approving.kind}
          onClose={() => setApproving(null)}
          onApproved={(personName) => {
            setApproving(null);
            setNotice(
              t`Approved: ${personName} is signed in on that device as soon as it checks in.`,
            );
            void load();
          }}
        />
      ) : null}
      {action?.kind === "revoke" ? (
        <Dialog
          title={t`Revoke ${label(action.node)}?`}
          closeLabel={t`Cancel`}
          onClose={() => setAction(null)}
          busy={busy}
          data-testid="revoke-dialog"
          actions={
            <>
              <Button variant="danger" onClick={() => void confirm()} disabled={busy}>
                <Trans>Revoke</Trans>
              </Button>
              <Button onClick={() => setAction(null)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              Its sessions end now and it can no longer sync. The device keeps its local data and
              can pair again with a new invite.
            </Trans>
          </p>
        </Dialog>
      ) : null}
      {action?.kind === "forget" ? (
        <Dialog
          title={t`Forget ${label(action.node)}?`}
          closeLabel={t`Cancel`}
          onClose={() => setAction(null)}
          busy={busy}
          data-testid="forget-dialog"
          actions={
            <>
              <Button variant="danger" onClick={() => void confirm()} disabled={busy}>
                <Trans>Forget device</Trans>
              </Button>
              <Button onClick={() => setAction(null)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              Last contact: {formatDateTime(action.node.last_seen_at, i18n.locale)}. It reported{" "}
              <Plural
                value={action.node.last_unsynced ?? 0}
                one="# unsynced change"
                other="# unsynced changes"
              />
              , which will be lost: on its next contact the device erases its local data.
            </Trans>
          </p>
          <p>
            <Trans>
              It cannot come back with the same identity; a new invite is needed to pair it again.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

/** "5 minutes ago" in the viewer's language; the server's clock is `now`. */
function formatAge(at: number, now: number, locale: string): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (seconds < 60) return rtf.format(-seconds, "second");
  if (seconds < 3600) return rtf.format(-Math.floor(seconds / 60), "minute");
  if (seconds < 86_400) return rtf.format(-Math.floor(seconds / 3600), "hour");
  return rtf.format(-Math.floor(seconds / 86_400), "day");
}

/** The value of the person picker that means "create a new person". */
const NEW_PERSON = "";

/**
 * Approve a request (contracts §26): sign the device in as an existing person — preselected when
 * someone has exactly the name the device sent — or as a new one (name, role, site), created on
 * the server through the same instance-signed ops as `POST /api/admin/people`.
 */
function ApproveDialog({
  request,
  deviceLabel,
  onClose,
  onApproved,
}: {
  request: AdminPairRequest;
  deviceLabel: string;
  onClose: () => void;
  onApproved: (personName: string) => void;
}) {
  const { t } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const roleLabels = useRoleLabels();
  const viewerHint = useViewerHint();
  const people = useLive("person");
  const memberships = useLive("membership");
  const sites = useLive("site");
  const ids = { who: useId(), name: useId(), role: useId(), site: useId() };

  // People who can sign in: alive, with at least one membership (their highest role shown).
  const candidates = useMemo(() => {
    const list: Array<{ id: string; name: string; role: Role }> = [];
    for (const p of people) {
      const roles = memberships
        .filter((m) => m.fields.person_id === p.entity_id && isRole(m.fields.role))
        .map((m) => m.fields.role as Role);
      if (roles.length === 0) continue;
      const role = roles.reduce((a, b) => (ROLES.indexOf(b) > ROLES.indexOf(a) ? b : a));
      list.push({ id: p.entity_id, name: fieldString(p, "name") ?? "", role });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [people, memberships]);
  const match = candidates.filter(
    (c) => c.name.trim().toLowerCase() === request.name.trim().toLowerCase(),
  );

  const [who, setWho] = useState<string>(match.length === 1 ? (match[0]?.id ?? "") : NEW_PERSON);
  const [name, setName] = useState(request.name);
  const [role, setRole] = useState<Role>("technician");
  const [site, setSite] = useState("");
  const chosenSite = site || sites[0]?.entity_id || "";
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    let approval: PairApproval;
    let personName: string;
    if (who === NEW_PERSON) {
      const trimmed = name.trim();
      if (trimmed === "") return setError(t`The name cannot be empty.`);
      if (!sites.some((s) => s.entity_id === chosenSite)) return setError(t`Choose a site.`);
      approval = { person: { name: trimmed, role, site_id: chosenSite } };
      personName = trimmed;
    } else {
      approval = { person_id: who };
      personName = candidates.find((c) => c.id === who)?.name ?? request.name;
    }
    setBusy(true);
    setError(null);
    try {
      await api.approvePairRequest(request.id, approval);
      onApproved(personName);
    } catch (e) {
      setError(describe(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t`Approve ${request.name}?`}
      closeLabel={t`Cancel`}
      onClose={onClose}
      busy={busy}
      data-testid="approve-dialog"
      actions={
        <>
          <Button variant="primary" type="submit" form="approve-form" disabled={busy}>
            <Trans>Approve</Trans>
          </Button>
          <Button onClick={onClose} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p>
        {deviceLabel}
        {request.ip ? ` · ${request.ip}` : ""}
      </p>
      {request.note ? <p className="pending__note">{request.note}</p> : null}
      <form id="approve-form" className="settings__form" onSubmit={submit} noValidate>
        <Field label={t`Sign in as`} htmlFor={ids.who}>
          <Select id={ids.who} value={who} onChange={(e) => setWho(e.target.value)}>
            <option value={NEW_PERSON}>{t`A new person`}</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} · {roleLabels[c.role]}
              </option>
            ))}
          </Select>
        </Field>
        {who === NEW_PERSON ? (
          <>
            <Field label={t`Name`} htmlFor={ids.name}>
              <Input
                id={ids.name}
                value={name}
                maxLength={200}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field
              label={t`Role`}
              htmlFor={ids.role}
              hint={role === "viewer" ? viewerHint : undefined}
            >
              <Select id={ids.role} value={role} onChange={(e) => setRole(e.target.value as Role)}>
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {roleLabels[r]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t`Site`} htmlFor={ids.site}>
              <Select id={ids.site} value={chosenSite} onChange={(e) => setSite(e.target.value)}>
                {sites.map((s) => (
                  <option key={s.entity_id} value={s.entity_id}>
                    {fieldString(s, "name")}
                  </option>
                ))}
              </Select>
            </Field>
          </>
        ) : null}
        {error ? (
          <p className="ui-field__error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
